import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppError, Protocol, paperView, solveDeepQuiz, taskWindow } from "./protocol.mjs";

const paper = [{
  title: "Section A",
  assessmentItems: [{
    title: "News Item 1",
    questions: [{
      qNo: 1,
      prompt: { text: ["Choose the answer."] },
      choices: [{ id: 1, text: "First" }, { id: 2, text: "Second" }],
    }],
  }],
}];

test("paper view exposes official answer without changing source question data", () => {
  const view = paperView(paper, [{ qNo: 1, key: 1, transcript: "read", tip: "reason" }]);
  assert.equal(view.questions[0].answer.letter, "B");
  assert.equal(view.questions[0].answer.choiceId, 2);
  assert.equal(view.questions[0].transcript, "read");
  assert.equal(view.questions[0].explanation, "reason");
  assert.equal(view.choices[0], 1);
});

test("paper duration includes the original player's closing audio clip", () => {
  const timed = structuredClone(paper);
  timed[0].assessmentItems[0].questions[0].pause = { time: 584725, durationMilli: 15047 };
  const view = paperView(timed, [{ qNo: 1, key: 0 }]);
  assert.equal(view.timelineMs, 599772);
  assert.equal(view.durationMs, 603350);
});

test("deep quiz solves selection and spelling answers from the API payload", () => {
  const items = solveDeepQuiz([
    {
      type: 1, option: ["a", "new", "study"], answer: [1, 2],
      position: [[0, 1], [2, 3]], sentence: "A new study.",
    },
    {
      type: 2, option: ["diversity", "lower"], answer: [0, 1],
      position: [[0, 1], [2, 3]], sentence: "Diversity is lower.",
    },
  ]);
  assert.deepEqual(items.map(item => item.solution), [["new", "study"], ["diversity", "lower"]]);
  assert.throws(() => solveDeepQuiz([{
    type: 1, option: ["a"], answer: [4], position: [[0, 1]], sentence: "a",
  }]));
});

test("task window treats unzoned service times as Shanghai local time", () => {
  const task = { startTime: "2026-12-10T00:00:00", endTime: "2026-12-12T00:00:00" };
  assert.doesNotThrow(() => taskWindow(task, Date.parse("2026-12-10T12:00:00+08:00")));
  assert.throws(() => taskWindow(task, Date.parse("2026-12-12T00:00:00+08:00")), /截止/);
});

test("task state reads only ownership, commit status and the latest answer record", async () => {
  const protocol = new Protocol({ fetchImpl: async () => assert.fail("no CDN requests") });
  const routes = [];
  protocol.request = async route => {
    routes.push(route);
    if (route === "Student/MyActiveClassTasks") return { items: [{ id: 1, resourceType: 8 }] };
    if (route === "ClassTask/ExtraInfo/1") return { commitInfo: { existing: true, syncing: false } };
    if (route === "ClassTaskActivity/AnswerUserLastCommit?taskId=1") {
      return { progressFlag: 3, items: [] };
    }
    assert.fail(`Unexpected route: ${route}`);
  };
  const state = await protocol.taskState(1);
  assert.equal(state.last.progressFlag, 3);
  assert.deepEqual(routes, [
    "Student/MyActiveClassTasks", "ClassTask/ExtraInfo/1",
    "ClassTaskActivity/AnswerUserLastCommit?taskId=1",
  ]);
  protocol.info = async () => ({ commitInfo: { existing: false } });
  protocol.last = async () => assert.fail("unsubmitted tasks have no answer record");
  assert.equal((await protocol.taskState(1)).last, null);
});

test("uncertain or syncing task status fails before proceeding", async () => {
  const protocol = new Protocol();
  protocol.task = async () => ({ id: 1 });
  protocol.last = async () => assert.fail("must stop before reading last commit");
  for (const extra of [null, {}, { commitInfo: { existing: "false" } }]) {
    protocol.info = async () => extra;
    await assert.rejects(protocol.taskState(1), /无法确认提交状态/);
  }
  protocol.info = async () => ({ commitInfo: { existing: true, syncing: true } });
  await assert.rejects(protocol.taskState(1), /处理中/);
  protocol.info = async () => ({ commitInfo: { existing: true } });
  for (const last of [null, {}, { progressFlag: 0, items: [] }, { progressFlag: 2, items: [] },
    { progressFlag: "3", items: [] }, { progressFlag: 3 }]) {
    protocol.last = async () => last;
    await assert.rejects(protocol.taskState(1), /作答记录/);
  }
});

test("paper returns the fresh commit status after loading its content", async () => {
  const protocol = new Protocol({ fetchImpl: async () => assert.fail("cached paper needs no CDN") });
  let existing = false;
  protocol.task = async () => ({ id: 1, unitKey: 94 });
  protocol.info = async () => ({ commitInfo: { existing } });
  protocol.last = async () => ({ progressFlag: 3, items: [] });
  protocol.request = async () => {
    existing = true;
    return { id: 94, randomName: "fixture", name: "Fixture" };
  };
  protocol.papers.set("94:fixture", { questions: [] });
  const paper = await protocol.paper(1);
  assert.equal(paper.extra.commitInfo.existing, true);
  assert.equal(paper.last.progressFlag, 3);
});

test("asset connection timeouts become actionable errors without a retry", async () => {
  let calls = 0;
  const protocol = new Protocol({ fetchImpl: async () => {
    calls++;
    throw new TypeError("fetch failed", {
      cause: Object.assign(new Error("private-url"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
    });
  } });
  await assert.rejects(protocol.asset("fixture", "iv.txt"), error =>
    error instanceof AppError && error.status === 502 &&
    /iv.txt.*超时/.test(error.message) && !error.message.includes("private-url"));
  assert.equal(calls, 1);
});

test("asset stream failures become actionable errors", async () => {
  const protocol = new Protocol({ fetchImpl: async () => ({
    ok: true,
    body: (async function* () {
      yield Buffer.from("partial");
      throw Object.assign(new Error("stream failed"), { code: "ECONNRESET" });
    })(),
  }) });
  await assert.rejects(protocol.asset("fixture", "paper.e.json"), error =>
    error instanceof AppError && error.status === 502 && /paper.e.json.*下载失败/.test(error.message));
});

test("asset errors preserve HTTP and size checks, and valid bodies still read", async () => {
  const protocol = new Protocol({ fetchImpl: async () => new Response("unavailable", { status: 503 }) });
  await assert.rejects(protocol.asset("fixture", "iv.txt"), /HTTP 503/);
  protocol.fetch = async () => new Response(Buffer.alloc(16 * 1024 * 1024 + 1));
  await assert.rejects(protocol.asset("fixture", "paper.e.json"), /过大/);
  protocol.fetch = async () => new Response("iv-fixture");
  assert.equal((await protocol.asset("fixture", "iv.txt")).toString(), "iv-fixture");
});

test("completed correction does not send writes even if individual item markers are unset", async () => {
  const protocol = new Protocol();
  protocol.validateWindow = async () => ({ unitKey: 94 });
  protocol.last = async () => ({ progressFlag: 3, items: [{ isCorrectedOnce: false }] });
  protocol.writeOnce = async () => assert.fail("correction is already complete");
  assert.equal((await protocol.correct({ task: { id: 1 } })).progressFlag, 3);
});

const deepFixture = {
  taskId: 1, paperId: 94,
  items: [{ type: 1, option: ["word"], answer: [0], position: [[0, 4]], sentence: "word" }],
};

async function deepProtocol(t, { states = [{ progressFlag: 7, times: 1 }], result = 7,
  writeError } = {}) {
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), "hearhere-deep-test-"));
  t.after(() => fs.rm(storage, { recursive: true, force: true }));
  const calls = { writes: 0, checks: 0, waits: [] };
  let verifying = false;
  const current = () => states[Math.min(calls.checks, states.length - 1)];
  const protocol = new Protocol({ storage, wait: async ms => calls.waits.push(ms) });
  protocol.account = async () => ({ fingerprint: "fixture" });
  protocol.validateWindow = async () => ({ unitKey: 94 });
  protocol.taskState = async id => ({
    task: { id, unitKey: 94, startTime: "2020-01-01T00:00:00", endTime: "2099-01-01T00:00:00" },
    extra: { commitInfo: { existing: true, syncing: false } },
    last: { progressFlag: current().progressFlag, items: [] },
  });
  protocol.last = async () => {
    if (!verifying) return { progressFlag: 3 };
    const state = current();
    if (state.error) { calls.checks++; throw state.error; }
    return { progressFlag: state.progressFlag };
  };
  protocol.request = async (route, options = {}) => {
    if (route === "ClassTaskActivity/DeepListenFinished") {
      assert.equal(options.method, "POST");
      assert.deepEqual(options.data, { PaperId: 94, TaskId: 1 });
      calls.writes++;
      verifying = true;
      if (writeError) throw writeError;
      return typeof result === "function" ? result() : result;
    }
    assert.equal(route, "ClassTaskActivity/DeepListenTimes?PaperId=94&TaskId=1");
    assert.equal(options.method || "GET", "GET");
    const times = current().times;
    calls.checks++;
    return times;
  };
  return { protocol, calls, storage };
}

test("deep completion waits for both progress and round count without resubmitting", async t => {
  const { protocol, calls } = await deepProtocol(t, {
    states: [{ progressFlag: 3, times: 0 }, { progressFlag: 7, times: 0 }, { progressFlag: 7, times: 1 }],
  });
  const progress = [];
  assert.deepEqual(await protocol.finishDeep(deepFixture, {
    onVerify: async value => progress.push(value),
  }), { progressFlag: 7, times: 1 });
  assert.deepEqual(calls, { writes: 1, checks: 3, waits: [1000, 2000] });
  assert.deepEqual(progress, [{ attempt: 1, total: 4 }, { attempt: 2, total: 4 }, { attempt: 3, total: 4 }]);
});

test("zero result with unchanged progress fails accurately and retains the duplicate-write guard", async t => {
  const { protocol, calls, storage } = await deepProtocol(t, {
    result: 0, states: [{ progressFlag: 3, times: 0 }],
  });
  await assert.rejects(protocol.finishDeep(deepFixture), error => {
    assert.equal(error.code, "DEEP_NOT_CONFIRMED");
    assert.equal(error.status, 409);
    assert.match(error.message, /未被服务端记为完成.*接口返回 0.*完成 0 次/);
    assert.doesNotMatch(error.message, /尚未同步|太快|限速/);
    assert.deepEqual(error.details, { submitResult: 0, progressFlag: 3, times: 0, verificationAttempts: 4 });
    return true;
  });
  assert.deepEqual(calls, { writes: 1, checks: 4, waits: [1000, 2000, 3000] });
  const attemptFile = path.join(storage, "attempts/fixture/1/deep-listen.json");
  const attempt = await fs.readFile(attemptFile, "utf8");
  await assert.rejects(protocol.finishDeep(deepFixture), /此前提交尝试/);
  assert.equal(calls.writes, 1);
  assert.equal(await fs.readFile(attemptFile, "utf8"), attempt);
});

test("live completed state takes precedence over a zero submission result", async t => {
  const { protocol, calls } = await deepProtocol(t, { result: 0 });
  assert.deepEqual(await protocol.finishDeep(deepFixture), { progressFlag: 7, times: 1 });
  assert.deepEqual(calls, { writes: 1, checks: 1, waits: [] });
});

test("a write timeout can be reconciled by reads without a second write", async t => {
  const { protocol, calls } = await deepProtocol(t, {
    writeError: new AppError("提交结果暂未确认", 502),
    states: [{ progressFlag: 3, times: 0 }, { progressFlag: 7, times: 1 }],
  });
  assert.equal((await protocol.finishDeep(deepFixture)).progressFlag, 7);
  assert.equal(calls.writes, 1);
  assert.equal(calls.checks, 2);
});

test("transient verification failures recover through read-only checks", async t => {
  const { protocol, calls } = await deepProtocol(t, {
    states: [{ error: new AppError("查询超时", 502) }, { progressFlag: 7, times: 1 }],
  });
  assert.equal((await protocol.finishDeep(deepFixture)).times, 1);
  assert.deepEqual(calls, { writes: 1, checks: 2, waits: [1000] });
});

test("failed or invalid verification reads never claim the submission failed or succeeded", async t => {
  for (const state of [
    { error: new AppError("查询超时", 502) },
    { progressFlag: 7, times: "1" },
    { progressFlag: "7", times: 1 },
  ]) {
    const { protocol, calls } = await deepProtocol(t, { states: [state] });
    await assert.rejects(protocol.finishDeep(deepFixture), error =>
      error.code === "DEEP_VERIFY_UNAVAILABLE" && error.status === 502 &&
      /状态查询失败/.test(error.message));
    assert.equal(calls.writes, 1);
    assert.equal(calls.checks, 4);
  }
});

test("a completion flag without a round count stays unconfirmed", async t => {
  const { protocol, calls } = await deepProtocol(t, {
    states: [{ progressFlag: 7, times: 0 }],
  });
  await assert.rejects(protocol.finishDeep(deepFixture), /完成标记与轮次不一致/);
  assert.equal(calls.writes, 1);
  assert.equal(calls.checks, 4);
});

test("an expired session ends verification immediately", async t => {
  const { protocol, calls } = await deepProtocol(t, {
    states: [{ error: new AppError("登录已过期", 401) }],
  });
  await assert.rejects(protocol.finishDeep(deepFixture), error => error.status === 401);
  assert.deepEqual(calls, { writes: 1, checks: 1, waits: [] });
});

test("manual deep retry preserves old attempts and writes once after checking incomplete state", async t => {
  const states = [{ progressFlag: 3, times: 0 }];
  let submitted = 0;
  const { protocol, calls, storage } = await deepProtocol(t, {
    states, result: () => {
      if (++submitted === 1) return 0;
      states[0] = { progressFlag: 7, times: 1 };
      return 7;
    },
  });
  await assert.rejects(protocol.finishDeep(deepFixture), /未被服务端记为完成/);
  const directory = path.join(storage, "attempts/fixture/1");
  const original = await fs.readFile(path.join(directory, "deep-listen.json"), "utf8");
  const originalResult = await fs.readFile(path.join(directory, "deep-listen.result.json"), "utf8");
  const retry = await protocol.deepRetryStatus(1);
  assert.equal(retry.state, "retryable");
  assert.equal(calls.writes, 1);
  assert.equal((await protocol.finishDeep(deepFixture, { retryAttemptId: retry.attemptId })).progressFlag, 7);
  assert.equal(calls.writes, 2);
  assert.equal(await fs.readFile(path.join(directory, "deep-listen.json"), "utf8"), original);
  assert.equal(await fs.readFile(path.join(directory, "deep-listen.result.json"), "utf8"), originalResult);
  const attempt = JSON.parse(await fs.readFile(path.join(directory, "deep-listen.retry-1.json"), "utf8"));
  assert.equal(attempt.retryOf, retry.attemptId);
  assert.equal(JSON.parse(await fs.readFile(path.join(directory, "deep-listen.retry-1.result.json"), "utf8")).result, 7);
  assert.equal((await protocol.deepRetryStatus(1)).state, "complete");
  await protocol.finishDeep(deepFixture, { retryAttemptId: retry.attemptId });
  assert.equal(calls.writes, 2);
});

test("a manual retry confirmation cannot be reused when the new attempt also returns zero", async t => {
  const { protocol, calls } = await deepProtocol(t, { result: 0, states: [{ progressFlag: 3, times: 0 }] });
  await assert.rejects(protocol.finishDeep(deepFixture), /未被服务端记为完成/);
  const first = await protocol.deepRetryStatus(1);
  await assert.rejects(protocol.finishDeep(deepFixture, { retryAttemptId: first.attemptId }), /未被服务端记为完成/);
  assert.equal(calls.writes, 2);
  await assert.rejects(protocol.finishDeep(deepFixture, { retryAttemptId: first.attemptId }), /记录已经变化/);
  assert.equal(calls.writes, 2);
  const second = await protocol.deepRetryStatus(1);
  assert.equal(second.state, "retryable");
  assert.notEqual(first.attemptId, second.attemptId);
  assert.equal(second.nextOperation, "deep-listen.retry-2");
});

test("unknown, successful but inconsistent, and in-progress requests cannot be manually retried", async t => {
  for (const config of [
    { result: 7 },
    { result: null },
    { writeError: new AppError("提交结果暂未确认", 502) },
  ]) {
    const { protocol, calls } = await deepProtocol(t, { ...config, states: [{ progressFlag: 3, times: 0 }] });
    await assert.rejects(protocol.finishDeep(deepFixture));
    const retry = await protocol.deepRetryStatus(1);
    assert.equal(retry.state, "blocked");
    assert.equal(retry.attemptId, undefined);
    await assert.rejects(protocol.finishDeep(deepFixture, { retryAttemptId: "a".repeat(64) }), /结果仍不明确/);
    assert.equal(calls.writes, 1);
  }
});

test("retry requires matching account history, paper and valid task ownership", async t => {
  const { protocol, calls } = await deepProtocol(t, { result: 0, states: [{ progressFlag: 3, times: 0 }] });
  await assert.rejects(protocol.finishDeep(deepFixture));
  const retry = await protocol.deepRetryStatus(1);
  await assert.rejects(protocol.finishDeep({ ...deepFixture, paperId: 999 }, {
    retryAttemptId: retry.attemptId,
  }), /试卷已变化/);
  protocol.account = async () => ({ fingerprint: "another-fixture" });
  assert.equal((await protocol.deepRetryStatus(1)).state, "new");
  await assert.rejects(protocol.finishDeep(deepFixture, { retryAttemptId: retry.attemptId }));
  protocol.taskState = async () => { throw new AppError("该任务不在当前账号的活动列表中", 404); };
  await assert.rejects(protocol.deepRetryStatus(1), error => error.status === 404);
  assert.equal(calls.writes, 1);
});

test("syncing, expired and inconsistent states block retry before a write", async t => {
  const states = [{ progressFlag: 3, times: 0 }];
  const { protocol, calls } = await deepProtocol(t, { result: 0, states });
  await assert.rejects(protocol.finishDeep(deepFixture));
  const retry = await protocol.deepRetryStatus(1);
  states[0].times = 1;
  assert.equal((await protocol.deepRetryStatus(1)).state, "blocked");
  await assert.rejects(protocol.finishDeep(deepFixture, { retryAttemptId: retry.attemptId }), /不支持重试/);
  states[0].times = 0;
  const taskState = protocol.taskState;
  protocol.taskState = async () => { throw new AppError("上次作答仍在处理中"); };
  await assert.rejects(protocol.deepRetryStatus(1), /处理中/);
  protocol.taskState = async id => {
    const state = await taskState(id);
    state.task.endTime = "2020-01-02T00:00:00";
    return state;
  };
  await assert.rejects(protocol.deepRetryStatus(1), /截止/);
  assert.equal(calls.writes, 1);
});

test("concurrent confirmations for one failed attempt permit only one new write", async t => {
  const { protocol, calls } = await deepProtocol(t, { result: 0, states: [{ progressFlag: 3, times: 0 }] });
  await assert.rejects(protocol.finishDeep(deepFixture));
  const retry = await protocol.deepRetryStatus(1);
  const status = protocol.deepRetryStatus.bind(protocol);
  const barrier = Promise.withResolvers();
  let entered = 0;
  protocol.deepRetryStatus = async id => {
    const value = await status(id);
    if (++entered === 2) barrier.resolve();
    await barrier.promise;
    return value;
  };
  const results = await Promise.allSettled([
    protocol.finishDeep(deepFixture, { retryAttemptId: retry.attemptId }),
    protocol.finishDeep(deepFixture, { retryAttemptId: retry.attemptId }),
  ]);
  assert.equal(calls.writes, 2);
  assert.equal(results.filter(result => result.status === "rejected").length, 2);
});
