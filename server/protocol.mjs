import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  ROOT, API, readToken, saveJson, resourceKey, decryptJson,
} from "../tools/read-protocol.mjs";
import { identity, signingKey, makeSign, normalizeAnswers } from "../tools/activity-submit.mjs";

export class AppError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const privateRoot = path.join(ROOT, ".private/web");
export const hash = value => createHash("sha256").update(value).digest("hex");
export const localDate = value => Date.parse(
  /(?:Z|[+-]\d\d:\d\d)$/.test(value || "") ? value : value + "+08:00",
);

export function taskWindow(task, now) {
  const start = localDate(task.startTime);
  const end = localDate(task.endTime);
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw new AppError("任务时间格式不支持");
  if (now < start) throw new AppError("任务尚未开始");
  if (now >= end) throw new AppError("任务已截止");
}

export function paperView(paper, answers) {
  const selections = normalizeAnswers(paper, answers, 0);
  const times = [];
  const visit = item => {
    if (!item || typeof item !== "object") return;
    if (Number.isFinite(item.time) && Number.isFinite(item.durationMilli)) {
      times.push(item.time + item.durationMilli);
    }
    Object.values(item).forEach(visit);
  };
  visit(paper);
  const timelineMs = Math.max(0, ...times);
  return {
    // The original activity player adds a 3.578-second closing clip.
    durationMs: timelineMs > 0 ? timelineMs + 3578 : 0,
    timelineMs,
    questions: paper.flatMap(section => section.assessmentItems.flatMap(group =>
      group.questions.map(question => ({
        ...question, section: section.title, group: group.title,
        answer: selections.find(row => row.qNo === question.qNo),
        explanation: answers.find(row => row.qNo === question.qNo)?.tip || "",
        transcript: answers.find(row => row.qNo === question.qNo)?.transcript || "",
      })),
    )),
    choices: selections.map(row => row.choiceIndex),
  };
}

export function solveDeepQuiz(items) {
  if (!Array.isArray(items) || !items.length) throw new AppError("精听没有返回题目");
  return items.map((item, index) => {
    if (![1, 2, 3, 4].includes(item.type) || !Array.isArray(item.option) ||
        !Array.isArray(item.answer) || !item.answer.length ||
        !Array.isArray(item.position) || typeof item.sentence !== "string") {
      throw new AppError(`第 ${index + 1} 道精听题的格式不支持`);
    }
    const selected = item.type === 2 ? item.option.slice() : item.answer.map(n => {
      if (!Number.isInteger(n) || n < 0 || n >= item.option.length) {
        throw new AppError("精听答案索引无效");
      }
      return item.option[n];
    });
    if (selected.some(word => typeof word !== "string" || !word) ||
        selected.length !== item.answer.length) throw new AppError("精听答案不完整");
    if (item.type <= 2 && item.position.length !== selected.length) {
      throw new AppError("精听空格数量与答案不一致");
    }
    return { ...item, number: index + 1, solution: selected };
  });
}

export class Protocol {
  constructor({ tokenFile, tokenProvider, fetchImpl = fetch, storage = privateRoot,
    wait = delay } = {}) {
    this.tokenFile = tokenFile;
    this.tokenProvider = tokenProvider;
    this.fetch = fetchImpl;
    this.storage = storage;
    this.wait = wait;
    this.papers = new Map();
  }

  async account() {
    let token;
    try {
      token = this.tokenProvider ? await this.tokenProvider() : await readToken(this.tokenFile);
      return { token, ...identity(token) };
    } catch {
      throw new AppError("登录已失效，请重新扫码", 401);
    }
  }

  async request(route, { method = "GET", data, form = false, account } = {}) {
    const login = account || await this.account();
    const headers = { Accept: "application/json", Authorization: `Bearer ${login.token}` };
    let body;
    if (data) {
      headers["Content-Type"] = form
        ? "application/x-www-form-urlencoded" : "application/json";
      body = form ? new URLSearchParams(data).toString() : JSON.stringify(data);
    }
    let response;
    try {
      response = await this.fetch(API + route, {
        method, headers, body, redirect: "error", signal: AbortSignal.timeout(25000),
      });
    } catch {
      throw new AppError(method === "GET" ? "服务连接超时，请刷新重试" :
        "提交结果暂未确认，请刷新状态；系统不会自动重发", 502);
    }
    if (response.status === 401) throw new AppError("登录已过期，请重新扫码", 401);
    if (!response.ok) throw new AppError(`服务返回 HTTP ${response.status}`, 502);
    let result;
    try { result = await response.json(); } catch {
      throw new AppError("服务返回格式异常，请刷新状态", 502);
    }
    if (result.code !== 0) {
      throw new AppError(`服务拒绝请求（${result.code ?? "未知"}）：${String(result.msg || "请稍后检查任务状态").slice(0, 160)}`, 422);
    }
    return result.data;
  }

  async tasks() {
    const result = await this.request("Student/MyActiveClassTasks");
    if (!Array.isArray(result.items)) throw new AppError("任务列表格式异常", 502);
    return result.items.filter(task => task.resourceType === 8);
  }

  async task(taskId) {
    if (!Number.isSafeInteger(taskId) || taskId <= 0) throw new AppError("任务编号无效");
    const task = (await this.tasks()).find(item => item.id === taskId);
    if (!task) throw new AppError("该任务不在当前账号的活动列表中", 404);
    return task;
  }

  async info(taskId) {
    return this.request(`ClassTask/ExtraInfo/${taskId}`);
  }

  async last(taskId) {
    return this.request(`ClassTaskActivity/AnswerUserLastCommit?taskId=${taskId}`);
  }

  async taskState(taskId) {
    const task = await this.task(taskId);
    return { task, ...await this.commitState(taskId) };
  }

  async commitState(taskId) {
    const extra = await this.info(taskId);
    if (extra?.commitInfo?.syncing) throw new AppError("上次作答仍在处理中，请稍后刷新");
    if (typeof extra?.commitInfo?.existing !== "boolean") {
      throw new AppError("无法确认提交状态，请刷新核对", 502);
    }
    const last = extra.commitInfo.existing ? await this.last(taskId) : null;
    if (extra.commitInfo.existing && (!Number.isInteger(last?.progressFlag) ||
        last.progressFlag < 1 || last.progressFlag > 7 || !(last.progressFlag & 1) ||
        !Array.isArray(last.items))) {
      throw new AppError("作答记录尚未同步或格式异常，请刷新核对", 502);
    }
    return { extra, last };
  }

  async asset(randomName, name) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(randomName) ||
        !["iv.txt", "paper.e.json", "answer.e.json"].includes(name)) {
      throw new AppError("资源路径无效");
    }
    try {
      const response = await this.fetch(
        `https://qrres.sflep.com/hearhere/activity/papers/${randomName}/${name}`,
        { redirect: "error", signal: AbortSignal.timeout(25000) },
      );
      if (!response.ok) throw new AppError(`无法读取试卷资源（HTTP ${response.status}）`, 502);
      const parts = [];
      let total = 0;
      for await (const part of response.body) {
        total += part.byteLength;
        if (total > 16 * 1024 * 1024) throw new AppError("试卷资源过大");
        parts.push(part);
      }
      return Buffer.concat(parts);
    } catch (error) {
      if (error instanceof AppError) throw error;
      const codes = [error?.code, error?.cause?.code];
      const timeout = error?.name === "TimeoutError" ||
        codes.some(code => ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT",
          "UND_ERR_BODY_TIMEOUT"].includes(code));
      const failure = new AppError(timeout
        ? `试卷资源 ${name} 连接或读取超时，请稍后重试`
        : `试卷资源 ${name} 下载失败，请检查网络后重试`, 502);
      failure.cause = error;
      throw failure;
    }
  }

  async paper(taskId) {
    const task = await this.task(taskId);
    const info = await this.request(`ClassTaskActivity/PaperInfo?taskId=${taskId}`);
    if (info.id !== task.unitKey) throw new AppError("任务与试卷不匹配");
    const cacheKey = `${info.id}:${info.randomName}`;
    let content = this.papers.get(cacheKey);
    if (!content) {
      const iv = await this.asset(info.randomName, "iv.txt");
      const paper = decryptJson(await this.asset(info.randomName, "paper.e.json"), await resourceKey("activity"), iv);
      const answers = decryptJson(await this.asset(info.randomName, "answer.e.json"), await resourceKey("activity"), iv);
      content = { raw: paper, answers, ...paperView(paper, answers) };
      this.papers.set(cacheKey, content);
    }
    const { extra, last } = await this.commitState(taskId);
    return {
      task, paperId: info.id, title: info.name, randomName: info.randomName,
      audioUrl: `https://wetestoss.sflep.com/resource/sound/${info.randomName}.mp3`,
      ...content, extra, last,
    };
  }

  async deep(taskId) {
    const task = await this.task(taskId);
    const extra = await this.info(taskId);
    if (!extra.commitInfo?.existing) throw new AppError("先完成答题和订正，再开始精听");
    const last = await this.last(taskId);
    if (!(last.progressFlag & 2)) throw new AppError("请先订正所有错题");
    const query = `PaperId=${task.unitKey}&TaskId=${taskId}`;
    const times = await this.request(`ClassTaskActivity/DeepListenTimes?${query}`);
    const items = solveDeepQuiz(await this.request(`ClassTaskActivity/DeepListenQuiz?${query}`));
    return { taskId, paperId: task.unitKey, times, items };
  }

  async validateWindow(taskId) {
    const task = await this.task(taskId);
    const now = await this.request("Config/SystemTime");
    if (!Number.isFinite(now) || Math.abs(now - Date.now()) > 60000) {
      throw new AppError("本机与服务器时间相差超过一分钟，请先校准");
    }
    taskWindow(task, now);
    return task;
  }

  async latestDeepAttempt(taskId) {
    const account = await this.account();
    const directory = path.join(this.storage, "attempts", account.fingerprint, String(taskId));
    let names;
    try { names = await fs.readdir(directory); } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    const retries = names.map(name => name.match(/^deep-listen\.retry-(\d+)\.json$/))
      .filter(Boolean).map(match => Number(match[1])).filter(Number.isSafeInteger);
    if (!names.includes("deep-listen.json")) {
      if (retries.length) throw new AppError("精听提交记录不完整，请先核对记录", 409);
      return null;
    }
    const number = Math.max(0, ...retries);
    const operation = number ? `deep-listen.retry-${number}` : "deep-listen";
    const bytes = await fs.readFile(path.join(directory, `${operation}.json`), "utf8");
    let result;
    try {
      result = JSON.parse(await fs.readFile(path.join(directory, `${operation}.result.json`), "utf8")).result;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return { attemptId: hash(bytes), number, result };
  }

  async deepRetryStatus(taskId) {
    const state = await this.taskState(taskId);
    const flag = state.last?.progressFlag;
    const times = await this.request(
      `ClassTaskActivity/DeepListenTimes?PaperId=${state.task.unitKey}&TaskId=${taskId}`,
    );
    if (!Number.isSafeInteger(times) || times < 0) {
      throw new AppError("无法确认精听轮次，请刷新核对", 502);
    }
    if (flag === 7 && times > 0) {
      return { taskId, state: "complete", message: "服务端已确认精听完成，无需重试。" };
    }
    if (flag !== 3 || times !== 0) {
      return { taskId, state: "blocked", message: "当前状态不支持重试精听，请先刷新核对答题、订正和精听进度。" };
    }
    taskWindow(state.task, Date.now());
    const previous = await this.latestDeepAttempt(taskId);
    if (!previous) return { taskId, state: "new", message: "尚未提交精听，可继续完成。" };
    if (previous.result !== 0) {
      return { taskId, state: "blocked", message: "上次精听提交结果仍不明确，暂不能重发；请先在小程序核对。" };
    }
    return {
      taskId, state: "retryable", attemptId: previous.attemptId,
      nextOperation: `deep-listen.retry-${previous.number + 1}`,
      message: "上次精听返回 0，服务端当前仍为 0 次。本次只重试精听，保留已完成的答题和订正。",
    };
  }

  async writeOnce(taskId, operation, route, options, { retryOf } = {}) {
    const account = await this.account();
    const directory = path.join(this.storage, "attempts", account.fingerprint, String(taskId));
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, `${operation}.json`);
    try {
      await saveJson(file, {
        taskId, operation, at: new Date().toISOString(), request: options.data,
        ...(retryOf ? { retryOf } : {}),
      });
    } catch (error) {
      if (error.code === "EEXIST") {
        throw new AppError(operation.startsWith("deep-listen")
          ? "检测到此前提交尝试，请单独点击该任务的「继续完成」核对并手动重试精听"
          : "检测到此前提交尝试，请先刷新任务核对结果；不会重复提交", 409);
      }
      throw error;
    }
    const result = await this.request(route, { ...options, account });
    await saveJson(path.join(directory, `${operation}.result.json`), {
      at: new Date().toISOString(), result,
    });
    return result;
  }

  async submit(paper, imported) {
    const task = await this.validateWindow(paper.task.id);
    if (task.unitKey !== paper.paperId) throw new AppError("试卷已变化，请重新加载");
    const fresh = await this.request(`ClassTaskActivity/PaperInfo?taskId=${task.id}`);
    if (fresh.randomName !== paper.randomName || fresh.id !== paper.paperId) {
      throw new AppError("试卷内容已更新，请重新加载");
    }
    const extra = await this.info(task.id);
    if (extra.commitInfo?.syncing) throw new AppError("上次作答仍在处理中");
    if (extra.commitInfo?.existing) return { skipped: true, last: await this.last(task.id) };
    if (extra.commitInfo?.existing !== false) throw new AppError("无法确认提交状态");
    const selections = normalizeAnswers(paper.raw, imported || paper.answers, task.id);
    const choices = selections.map(item => item.choiceIndex);
    const account = await this.account();
    try {
      await this.writeOnce(task.id, "answers", "ClassTaskActivity/CommitAnswers", {
        method: "POST", data: {
          paperId: paper.paperId, taskId: task.id, choices,
          sign: makeSign(choices, account.uid, paper.paperId, await signingKey()),
        },
      });
    } catch (error) {
      const check = await this.info(task.id).catch(() => null);
      if (!check?.commitInfo?.existing) throw error;
    }
    const last = await this.last(task.id);
    if (!Array.isArray(last.items) || last.items.length !== choices.length ||
        last.items.some(item => item.latestChoice !== choices[item.qNo - 1])) {
      throw new AppError("提交记录尚未与本次答案一致，请刷新核对；不会重复发送", 409);
    }
    return { last, correct: last.items.filter(row => row.initCorrect).length };
  }

  async correct(paper) {
    await this.validateWindow(paper.task.id);
    const last = await this.last(paper.task.id);
    if (last.progressFlag & 2) return last;
    if (!Array.isArray(last.items)) throw new AppError("没有可订正的作答记录");
    for (const item of last.items.filter(row => !row.isCorrectedOnce)) {
      const answer = paper.answers.find(row => row.qNo === item.qNo);
      if (!answer) throw new AppError("缺少订正答案");
      await this.writeOnce(paper.task.id, `correct-${item.id}`, "ClassTaskActivity/CorrectAnswerSheetCommit", {
        method: "PUT", form: true,
        data: { taskId: paper.task.id, CommitId: item.id, Choice: answer.key },
      });
    }
    const updated = await this.last(paper.task.id);
    if (!(updated.progressFlag & 2)) throw new AppError("订正状态尚未完成，请刷新核对");
    return updated;
  }

  async finishDeep(deep, { onVerify = async () => {}, retryAttemptId } = {}) {
    const task = await this.validateWindow(deep.taskId);
    const before = await this.last(deep.taskId);
    if (before.progressFlag & 4) return { skipped: true, progressFlag: before.progressFlag };
    if (!(before.progressFlag & 2)) throw new AppError("必须先完成答题和订正");
    solveDeepQuiz(deep.items);
    let operation = "deep-listen";
    if (retryAttemptId !== undefined) {
      if (task?.unitKey !== deep.paperId) throw new AppError("试卷已变化，请重新打开任务核对", 409);
      if (typeof retryAttemptId !== "string" || !/^[a-f0-9]{64}$/.test(retryAttemptId)) {
        throw new AppError("重试记录无效，请重新打开任务核对", 409);
      }
      const retry = await this.deepRetryStatus(deep.taskId);
      if (retry.state === "complete") return { skipped: true, progressFlag: 7 };
      if (retry.state !== "retryable") throw new AppError(retry.message, 409);
      if (retry.attemptId !== retryAttemptId) {
        throw new AppError("提交记录已经变化，请重新打开任务核对后再重试", 409);
      }
      operation = retry.nextOperation;
    }
    let result;
    let writeError;
    try {
      result = await this.writeOnce(deep.taskId, operation, "ClassTaskActivity/DeepListenFinished", {
        method: "POST", form: true, data: { PaperId: deep.paperId, TaskId: deep.taskId },
      }, { retryOf: retryAttemptId });
    } catch (error) {
      writeError = error;
    }

    // Reconcile the write with read-only requests; never resend an uncertain submission.
    const waits = [0, 1000, 2000, 3000];
    let observed;
    let readError;
    for (const [index, waitMs] of waits.entries()) {
      await onVerify({ attempt: index + 1, total: waits.length });
      if (waitMs) await this.wait(waitMs);
      try {
        const last = await this.last(deep.taskId);
        const times = await this.request(`ClassTaskActivity/DeepListenTimes?PaperId=${deep.paperId}&TaskId=${deep.taskId}`);
        if (!Number.isInteger(last?.progressFlag) || last.progressFlag < 0 || last.progressFlag > 7 ||
            !Number.isSafeInteger(times) || times < 0) {
          throw new AppError("精听状态返回格式异常", 502);
        }
        observed = { progressFlag: last.progressFlag, times };
        readError = null;
        if ((last.progressFlag & 7) === 7 && times > 0) return observed;
      } catch (error) {
        if (error.status === 401) throw error;
        readError = error;
      }
    }
    if (writeError) throw writeError;
    const resultNote = Number.isSafeInteger(result) ? `接口返回 ${result}，` : "";
    const error = new AppError(readError
      ? "精听结果暂未确认：状态查询失败，请刷新核对；不会重复提交"
      : observed.progressFlag & 4
        ? "精听完成标记与轮次不一致，请刷新核对；不会重复提交"
        : `精听未被服务端记为完成（${resultNote}完成 ${observed.times} 次）；答题和订正已保留。可单独点击「继续完成」核对并手动重试精听，不会自动重发`,
    readError ? 502 : 409);
    error.code = readError ? "DEEP_VERIFY_UNAVAILABLE" : "DEEP_NOT_CONFIRMED";
    error.details = {
      submitResult: Number.isSafeInteger(result) ? result : undefined,
      ...observed, verificationAttempts: waits.length,
    };
    throw error;
  }
}

export const uniqueId = () => randomUUID();
