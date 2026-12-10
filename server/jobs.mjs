import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { saveJson } from "../tools/read-protocol.mjs";
import { AppError, uniqueId, privateRoot, taskWindow } from "./protocol.mjs";

const BUFFER_MS = 5000;

export class JobRunner {
  constructor(protocol, { clock = Date.now, wait = delay, storage = privateRoot,
    onUpdate = async () => {} } = {}) {
    this.protocol = protocol;
    this.clock = clock;
    this.wait = wait;
    this.storage = storage;
    this.onUpdate = onUpdate;
    this.current = null;
    this.done = Promise.resolve();
    this.starting = false;
  }

  active() {
    return ["running", "stopping"].includes(this.current?.status);
  }

  snapshot() {
    if (!this.current) return null;
    const { controller, identity, imports, retryDeep, ...publicState } = this.current;
    return structuredClone({ ...publicState, serverNow: this.clock() });
  }

  async start(ids, imports = new Map(), mode = "direct", retryDeep) {
    if (this.active() || this.starting) throw new AppError("已有任务正在运行", 409);
    this.starting = true;
    try {
      return await this.startValidated(ids, imports, mode, retryDeep);
    } finally {
      this.starting = false;
    }
  }

  async startValidated(ids, imports, mode, retryDeep) {
    if (!["direct", "timed"].includes(mode)) throw new AppError("请选择有效的执行模式");
    if (!Array.isArray(ids) || !ids.length || ids.length > 50 ||
        ids.some(id => !Number.isSafeInteger(id)) || new Set(ids).size !== ids.length) {
      throw new AppError("请选择有效且不重复的任务");
    }
    if (retryDeep !== undefined && (!retryDeep || typeof retryDeep !== "object" ||
        Array.isArray(retryDeep) || ids.length !== 1 || retryDeep.taskId !== ids[0] ||
        typeof retryDeep.attemptId !== "string" || !/^[a-f0-9]{64}$/.test(retryDeep.attemptId))) {
      throw new AppError("请单独选择需要重试精听的任务并重新核对");
    }
    const tasks = await this.protocol.tasks();
    for (const id of ids) {
      const task = tasks.find(item => item.id === id);
      if (!task) throw new AppError("存在不属于当前账号的任务");
      if ((task.progressFlag & 7) === 7) throw new AppError("所选任务已全部完成，请刷新列表");
      taskWindow(task, this.clock());
    }
    const account = await this.protocol.account();
    this.current = {
      id: uniqueId(), status: "running", mode, createdAt: this.clock(),
      currentTaskId: null, stage: "准备开始", message: "正在读取任务",
      questionProgress: null, waitUntil: null, events: [],
      tasks: ids.map(id => ({ id, name: tasks.find(item => item.id === id).name, status: "queued" })),
      controller: new AbortController(), imports: new Map(imports),
      retryDeep: retryDeep ? { taskId: retryDeep.taskId, attemptId: retryDeep.attemptId } : undefined,
      identity: account.fingerprint,
    };
    this.done = this.run();
    return this.snapshot();
  }

  async checkpoint() {
    if (this.current.controller.signal.aborted) throw new AppError("已停止后续步骤");
    if ((await this.protocol.account()).fingerprint !== this.current.identity) {
      throw new AppError("登录账号发生变化，执行已停止");
    }
  }

  async event(stage, message, extra = {}) {
    Object.assign(this.current, { stage, message, ...extra });
    const event = {
      at: this.clock(), taskId: this.current.currentTaskId, stage, message,
      mode: this.current.mode, waitUntil: this.current.waitUntil,
    };
    this.current.events.push(event);
    await saveJson(path.join(this.storage, "jobs", this.current.id,
      `${String(this.current.events.length).padStart(4, "0")}.json`), event);
    await this.onUpdate(this.snapshot(), this.current.identity);
  }

  stop() {
    if (!this.active()) return this.snapshot();
    this.current.status = "stopping";
    this.current.message = "正在停止后续步骤，已发送的提交会先核对结果";
    this.current.controller.abort();
    return this.snapshot();
  }

  audioWaitMs(durationMs) {
    if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > 4 * 60 * 60 * 1000) {
      throw new AppError("无法确定有效音频时长，已停止等待模式；不会改为直接提交");
    }
    return Math.ceil(durationMs / 1000) * 1000;
  }

  async waitForAudio(task, durationMs, message, extra = {}) {
    return this.waitFor(task, this.audioWaitMs(durationMs), "等待音频时长", message, extra);
  }

  async waitFor(task, waitMs, stage, message, extra = {}) {
    await this.checkpoint();
    taskWindow(task, this.clock() + waitMs);
    await this.event(stage, message, {
      ...extra, waitUntil: this.clock() + waitMs,
    });
    try {
      await this.wait(waitMs, undefined, { signal: this.current.controller.signal });
    } finally {
      this.current.waitUntil = null;
    }
    await this.checkpoint();
  }

  async run() {
    const job = this.current;
    try {
      for (const [index, entry] of job.tasks.entries()) {
        await this.checkpoint();
        entry.status = "running";
        job.currentTaskId = entry.id;
        await this.event("检查任务状态", `正在检查「${entry.name}」的已完成步骤`,
          { questionProgress: null });
        const state = await this.protocol.taskState(entry.id);
        await this.checkpoint();
        if (job.retryDeep && (!state.extra.commitInfo.existing ||
            ![3, 7].includes(state.last?.progressFlag))) {
          throw new AppError("当前答题或订正状态已变化，已停止精听重试，请刷新核对", 409);
        }
        if (index > 0 && (state.last?.progressFlag & 7) !== 7) {
          await this.waitFor(state.task, BUFFER_MS, "任务间隔",
            "上一项任务已完成，缓冲 5 秒后继续下一项");
        }
        let paper;
        let last = state.last;
        if (!state.extra.commitInfo.existing) {
          await this.event("读取试卷", `正在读取「${entry.name}」`);
          paper = await this.protocol.paper(entry.id);
          await this.checkpoint();
          last = paper.last;
        }
        if (paper && !paper.extra.commitInfo.existing) {
          if (job.mode === "timed") {
            await this.waitForAudio(paper.task, paper.durationMs,
              `答案已准备，共 ${paper.questions.length} 题；按整卷音频时长计时后提交`);
          }
          await this.event("提交答案", job.mode === "timed"
            ? "音频时长计时结束，正在提交并核对正式作答记录"
            : `共 ${paper.questions.length} 题，直接提交并核对正式作答记录`);
          await this.checkpoint();
          const result = await this.protocol.submit(paper, job.imports.get(entry.id));
          last = result.last || await this.protocol.last(entry.id);
          entry.correct = result.correct;
          entry.questionCount = paper.questions.length;
          await this.event("答案已确认", result.skipped ? "检测到已提交记录，跳过答题" :
            `答题记录已确认，首次作答 ${result.correct}/${paper.questions.length} 正确`);
        } else {
          await this.event("答题已完成", "已有正式作答记录，跳过答题");
        }
        await this.checkpoint();
        if (!(last.progressFlag & 2)) {
          await this.event("检查订正", "正在读取参考答案并订正错题");
          paper ||= await this.protocol.paper(entry.id);
          await this.checkpoint();
          last = await this.protocol.correct(paper);
        } else {
          await this.event("订正已完成", "订正记录已确认，跳过订正");
        }
        await this.checkpoint();
        if (!(last.progressFlag & 4)) {
          await this.event("读取精听", "正在读取本轮精听题目与参考答案");
          const deep = await this.protocol.deep(entry.id);
          let deepTask;
          if (job.mode === "timed") {
            const totalWaitMs = deep.items.reduce((total, item) => total +
              this.audioWaitMs(typeof item.len === "number" ? item.len * 1000 : NaN), 0);
            deepTask = await this.protocol.task(entry.id);
            taskWindow(deepTask, this.clock() + totalWaitMs + BUFFER_MS);
          }
          for (const item of deep.items) {
            await this.checkpoint();
            if (job.mode === "timed") {
              await this.waitForAudio(deepTask, item.len * 1000,
                `精听第 ${item.number}/${deep.items.length} 题；按本题音频时长计时`,
                { questionProgress: { done: item.number - 1, total: deep.items.length } });
            }
            await this.event("核对精听答案", `第 ${item.number}/${deep.items.length} 题：${item.solution.join(" / ")}`,
              { questionProgress: { done: item.number, total: deep.items.length } });
          }
          await this.waitFor(deepTask || state.task, BUFFER_MS, "缓冲等待",
            "精听答案已核对，缓冲 5 秒后提交完成状态");
          await this.event("提交精听", "正在提交精听完成状态并查询轮次");
          await this.checkpoint();
          await this.protocol.finishDeep(deep, {
            retryAttemptId: job.retryDeep?.attemptId,
            onVerify: async ({ attempt, total }) => this.event("核对精听结果",
              `正在核对精听完成状态（${attempt}/${total}），仅查询，不重复提交`),
          });
        }
        await this.checkpoint();
        last = await this.protocol.last(entry.id);
        if ((last.progressFlag & 7) !== 7) throw new AppError("任务尚未达到 3 星，请刷新查看");
        entry.status = "succeeded";
        entry.progressFlag = last.progressFlag;
        await this.event("任务完成", `「${entry.name}」已确认 3 星`, { questionProgress: null });
      }
      job.status = "succeeded";
      await this.event("执行完成", `${job.tasks.length} 项任务已核对完成`);
    } catch (error) {
      // Keep only diagnostic categories; exception messages may contain credentials or URLs.
      const errorCode = [error?.code, error?.cause?.code, error?.cause?.cause?.code]
        .find(code => typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code));
      const details = Object.fromEntries(
        ["submitResult", "progressFlag", "times", "verificationAttempts"]
          .filter(key => Number.isSafeInteger(error?.details?.[key]))
          .map(key => [key, error.details[key]]),
      );
      await saveJson(path.join(this.storage, "jobs", job.id, "failure.json"), {
        at: this.clock(), taskId: job.currentTaskId, stage: job.stage, mode: job.mode,
        type: error instanceof AppError ? "AppError" :
          error instanceof TypeError ? "TypeError" : "Error",
        code: errorCode,
        ...(Object.keys(details).length ? { details } : {}),
      }).catch(() => {});
      const stopped = job.controller.signal.aborted;
      job.status = stopped ? "stopped" : "failed";
      const active = job.tasks.find(item => item.status === "running");
      if (active) active.status = stopped ? "stopped" : "failed";
      for (const item of job.tasks.filter(item => item.status === "queued")) item.status = "skipped";
      const message = stopped ? "已停止后续步骤。已完成的作答和精听记录会保留。" :
        error instanceof AppError ? error.message : "执行遇到异常，已停止后续任务，请刷新核对";
      await this.event(stopped ? "已停止" : "执行中断", message).catch(() => {});
    } finally {
      job.waitUntil = null;
      job.finishedAt = this.clock();
      await saveJson(path.join(this.storage, "jobs", job.id, "result.json"), this.snapshot()).catch(() => {});
      await this.onUpdate(this.snapshot(), job.identity).catch(() => {});
    }
  }
}
