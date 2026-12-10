import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { JobRunner } from "./jobs.mjs";
import { AppError, Protocol } from "./protocol.mjs";

const now = Date.parse("2026-12-10T12:00:00+08:00");
const task = id => ({
  id, name: `Task ${id}`, unitKey: 94 + id, progressFlag: 0,
  startTime: "2026-12-01T00:00:00", endTime: "2026-12-31T00:00:00",
});

function fakeProtocol({ existing = false, corrected = true, fail = false, submittedProgress = 3 } = {}) {
  const events = [];
  const flags = new Map([1, 2].map(id => [id, existing ? (corrected ? 3 : 1) : 0]));
  const state = id => ({
    task: task(id), extra: { commitInfo: { existing: flags.get(id) > 0 } },
    last: flags.get(id) ? { progressFlag: flags.get(id), items: [] } : null,
  });
  const protocol = {
    events,
    account: async () => ({ fingerprint: "test-account" }),
    tasks: async () => [task(1), task(2)],
    task: async id => task(id),
    taskState: async id => state(id),
    paper: async id => {
      events.push(`paper:${id}`);
      return { ...state(id), durationMs: 2500, questions: [{ qNo: 1 }] };
    },
    submit: async paper => {
      events.push(`submit:${paper.task.id}`);
      if (fail) throw new Error("simulated upstream failure");
      flags.set(paper.task.id, submittedProgress);
      return { correct: 1, last: { progressFlag: submittedProgress, items: [] } };
    },
    correct: async paper => {
      events.push(`correct:${paper.task.id}`);
      flags.set(paper.task.id, 3);
      return { progressFlag: 3 };
    },
    deep: async id => {
      events.push(`deep:${id}`);
      return { taskId: id, items: [{ number: 1, len: 0.25, solution: ["answer"] }] };
    },
    finishDeep: async deep => {
      events.push(`finish:${deep.taskId}`);
      flags.set(deep.taskId, 7);
      return { progressFlag: 7, times: 1 };
    },
    last: async id => ({ progressFlag: flags.get(id) || 0 }),
  };
  return protocol;
}

async function temporary(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "hearhere-test-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test("direct batch buffers before deep submission and between tasks", async t => {
  const protocol = fakeProtocol();
  const runner = new JobRunner(protocol, {
    storage: await temporary(t), clock: () => now,
    wait: async ms => {
      assert.equal(runner.snapshot().waitUntil, now + ms);
      protocol.events.push(`wait:${ms}`);
    },
  });
  await runner.start([1, 2]);
  await runner.done;
  assert.deepEqual(protocol.events, [
    "paper:1", "submit:1", "deep:1", "wait:5000", "finish:1",
    "wait:5000", "paper:2", "submit:2", "deep:2", "wait:5000", "finish:2",
  ]);
  assert.equal(runner.snapshot().status, "succeeded");
  assert.equal(runner.snapshot().mode, "direct");
  assert.equal(runner.snapshot().tasks.filter(row => row.status === "succeeded").length, 2);
});

test("timed batch waits for each paper and deep audio before writing", async t => {
  const protocol = fakeProtocol();
  let clock = now;
  const runner = new JobRunner(protocol, {
    storage: await temporary(t), clock: () => clock,
    wait: async ms => {
      assert.equal(runner.snapshot().waitUntil, clock + ms);
      assert.equal(runner.snapshot().mode, "timed");
      protocol.events.push(`wait:${ms}`);
      clock += ms;
    },
  });
  await runner.start([1, 2], new Map(), "timed");
  await runner.done;
  assert.deepEqual(protocol.events, [
    "paper:1", "wait:3000", "submit:1", "deep:1", "wait:1000", "wait:5000", "finish:1",
    "wait:5000", "paper:2", "wait:3000", "submit:2", "deep:2", "wait:1000", "wait:5000", "finish:2",
  ]);
  assert.equal(runner.snapshot().status, "succeeded");
  assert.equal(runner.snapshot().waitUntil, null);
});

test("timed mode skips the paper wait for existing answers but still waits for deep audio", async t => {
  const protocol = fakeProtocol({ existing: true });
  const runner = new JobRunner(protocol, {
    storage: await temporary(t), clock: () => now,
    wait: async ms => protocol.events.push(`wait:${ms}`),
  });
  await runner.start([1], new Map(), "timed");
  await runner.done;
  assert.deepEqual(protocol.events, ["deep:1", "wait:1000", "wait:5000", "finish:1"]);
  assert.equal(runner.snapshot().status, "succeeded");
});

for (const mode of ["direct", "timed"]) {
  test(`${mode} mode completes deep-only tasks even when the paper CDN is unavailable`, async t => {
    const protocol = fakeProtocol({ existing: true });
    protocol.paper = async () => { throw new AppError("试卷资源连接超时", 502); };
    const runner = new JobRunner(protocol, {
      storage: await temporary(t), clock: () => now,
      wait: async ms => protocol.events.push(`wait:${ms}`),
    });
    await runner.start([1], new Map(), mode);
    await runner.done;
    assert.equal(runner.snapshot().status, "succeeded");
    assert.deepEqual(protocol.events, mode === "timed"
      ? ["deep:1", "wait:1000", "wait:5000", "finish:1"] : ["deep:1", "wait:5000", "finish:1"]);
  });
}

test("existing answers with unfinished correction still load the reference answers", async t => {
  const protocol = fakeProtocol({ existing: true, corrected: false });
  const runner = new JobRunner(protocol, {
    storage: await temporary(t), clock: () => now,
    wait: async ms => protocol.events.push(`wait:${ms}`),
  });
  await runner.start([1]);
  await runner.done;
  assert.equal(runner.snapshot().status, "succeeded");
  assert.deepEqual(protocol.events, ["paper:1", "correct:1", "deep:1", "wait:5000", "finish:1"]);
});

test("new answers with errors use the loaded paper for correction", async t => {
  const protocol = fakeProtocol({ submittedProgress: 1 });
  const runner = new JobRunner(protocol, { storage: await temporary(t), clock: () => now, wait: async () => {} });
  await runner.start([1]);
  await runner.done;
  assert.equal(runner.snapshot().status, "succeeded");
  assert.deepEqual(protocol.events, ["paper:1", "submit:1", "correct:1", "deep:1", "finish:1"]);
});

test("a task completed after queue validation is verified without loading or writing", async t => {
  const protocol = fakeProtocol({ existing: true });
  const readState = protocol.taskState;
  protocol.taskState = async id => {
    const state = await readState(id);
    state.last.progressFlag = 7;
    return state;
  };
  protocol.last = async () => ({ progressFlag: 7 });
  const runner = new JobRunner(protocol, { storage: await temporary(t), clock: () => now });
  await runner.start([1]);
  await runner.done;
  assert.equal(runner.snapshot().status, "succeeded");
  assert.deepEqual(protocol.events, []);
});

test("answers appearing during paper loading skip submission and its timed wait", async t => {
  const protocol = fakeProtocol();
  const readPaper = protocol.paper;
  protocol.paper = async id => {
    const paper = await readPaper(id);
    paper.extra.commitInfo.existing = true;
    paper.last = { progressFlag: 3, items: [] };
    return paper;
  };
  const runner = new JobRunner(protocol, {
    storage: await temporary(t), clock: () => now,
    wait: async ms => protocol.events.push(`wait:${ms}`),
  });
  await runner.start([1], new Map(), "timed");
  await runner.done;
  assert.equal(runner.snapshot().status, "succeeded");
  assert.deepEqual(protocol.events, ["paper:1", "deep:1", "wait:1000", "wait:5000", "finish:1"]);
});

for (const existing of [false, true]) {
  test(`stop cancels ${existing ? "deep" : "paper"} audio wait without the pending write`, async t => {
    const protocol = fakeProtocol({ existing });
    const entered = Promise.withResolvers();
    const runner = new JobRunner(protocol, {
      storage: await temporary(t), clock: () => now,
      wait: async (_ms, _value, { signal }) => {
        entered.resolve();
        await new Promise((resolve, reject) => {
          if (signal.aborted) reject(new Error("aborted"));
          else signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    });
    await runner.start([1, 2], new Map(), "timed");
    await entered.promise;
    assert.ok(runner.snapshot().waitUntil > now);
    runner.stop();
    await runner.done;
    assert.equal(runner.snapshot().status, "stopped");
    assert.equal(runner.snapshot().waitUntil, null);
    assert.deepEqual(protocol.events, existing ? ["deep:1"] : ["paper:1"]);
    assert.equal(runner.snapshot().tasks[1].status, "skipped");
  });
}

test("invalid modes are rejected before accessing task data", async t => {
  const protocol = fakeProtocol();
  protocol.tasks = async () => assert.fail("invalid mode must fail before reading tasks");
  const runner = new JobRunner(protocol, { storage: await temporary(t), clock: () => now });
  for (const mode of ["", "fast", null, {}, false]) {
    await assert.rejects(runner.start([1], new Map(), mode), /执行模式/);
    assert.equal(runner.snapshot(), null);
  }
});

test("timed mode stops on unknown duration instead of falling back to direct submission", async t => {
  const protocol = fakeProtocol();
  const readPaper = protocol.paper;
  protocol.paper = async id => ({ ...await readPaper(id), durationMs: 0 });
  const runner = new JobRunner(protocol, {
    storage: await temporary(t), clock: () => now, wait: async () => assert.fail("invalid duration"),
  });
  await runner.start([1], new Map(), "timed");
  await runner.done;
  assert.equal(runner.snapshot().status, "failed");
  assert.match(runner.snapshot().message, /不会改为直接提交/);
  assert.deepEqual(protocol.events, ["paper:1"]);
});

test("timed mode validates all deep durations before waiting or finishing", async t => {
  const protocol = fakeProtocol({ existing: true });
  protocol.deep = async () => ({
    items: [{ number: 1, len: 5, solution: ["a"] }, { number: 2, solution: ["b"] }],
  });
  const runner = new JobRunner(protocol, {
    storage: await temporary(t), clock: () => now, wait: async () => assert.fail("invalid duration"),
  });
  await runner.start([1], new Map(), "timed");
  await runner.done;
  assert.equal(runner.snapshot().status, "failed");
  assert.deepEqual(protocol.events, []);
});

test("timed mode rejects a wait that would reach the deadline", async t => {
  const protocol = fakeProtocol();
  const shortTask = { ...task(1), endTime: new Date(now + 2000).toISOString() };
  protocol.tasks = async () => [shortTask];
  const readPaper = protocol.paper;
  protocol.paper = async id => ({ ...await readPaper(id), task: shortTask });
  const runner = new JobRunner(protocol, {
    storage: await temporary(t), clock: () => now, wait: async () => assert.fail("deadline reached"),
  });
  await runner.start([1], new Map(), "timed");
  await runner.done;
  assert.equal(runner.snapshot().status, "failed");
  assert.match(runner.snapshot().message, /截止/);
  assert.deepEqual(protocol.events, ["paper:1"]);
});

test("previously submitted task skips answer submission", async t => {
  const protocol = fakeProtocol({ existing: true });
  const runner = new JobRunner(protocol, {
    storage: await temporary(t), clock: () => now, wait: async () => {},
  });
  await runner.start([1]);
  await runner.done;
  assert.deepEqual(protocol.events, ["deep:1", "finish:1"]);
  assert.equal(runner.snapshot().status, "succeeded");
});

test("stopping during paper loading prevents submission and skips remaining batch tasks", async t => {
  const protocol = fakeProtocol();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const readPaper = protocol.paper;
  protocol.paper = async id => {
    const paper = await readPaper(id);
    entered.resolve();
    await release.promise;
    return paper;
  };
  const runner = new JobRunner(protocol, {
    storage: await temporary(t), clock: () => now,
  });
  await runner.start([1, 2]);
  await entered.promise;
  runner.stop();
  release.resolve();
  await runner.done;
  assert.equal(runner.snapshot().status, "stopped");
  assert.deepEqual(protocol.events, ["paper:1"]);
  assert.equal(runner.snapshot().tasks[1].status, "skipped");
});

test("stopping an in-flight submission waits for verification and prevents later writes", async t => {
  const protocol = fakeProtocol();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const submit = protocol.submit;
  protocol.submit = async paper => {
    const result = await submit(paper);
    entered.resolve();
    await release.promise;
    return result;
  };
  const runner = new JobRunner(protocol, { storage: await temporary(t), clock: () => now });
  await runner.start([1, 2]);
  await entered.promise;
  assert.equal(runner.stop().status, "stopping");
  release.resolve();
  await runner.done;
  assert.equal(runner.snapshot().status, "stopped");
  assert.deepEqual(protocol.events, ["paper:1", "submit:1"]);
  assert.equal(runner.snapshot().tasks[0].correct, 1);
  assert.equal(runner.snapshot().tasks[1].status, "skipped");
});

test("audio duration does not block direct submission, but the deadline still does", async t => {
  const protocol = fakeProtocol();
  const readPaper = protocol.paper;
  protocol.paper = async id => ({ ...await readPaper(id), durationMs: 0 });
  const runner = new JobRunner(protocol, { storage: await temporary(t), clock: () => now, wait: async () => {} });
  await runner.start([1]);
  await runner.done;
  assert.equal(runner.snapshot().status, "succeeded");
  protocol.events.length = 0;
  const expired = new JobRunner(protocol, {
    storage: await temporary(t), clock: () => Date.parse("2026-12-31T00:00:00+08:00"),
  });
  await assert.rejects(expired.start([2]), /截止/);
  assert.deepEqual(protocol.events, []);
});

test("failed write stops the batch without retries or advancing", async t => {
  const protocol = fakeProtocol({ fail: true });
  const runner = new JobRunner(protocol, {
    storage: await temporary(t), clock: () => now,
  });
  await runner.start([1, 2]);
  await runner.done;
  assert.equal(runner.snapshot().status, "failed");
  assert.deepEqual(protocol.events, ["paper:1", "submit:1"]);
});

test("unexpected errors save diagnostic categories without leaking exception text", async t => {
  const storage = await temporary(t);
  const protocol = fakeProtocol();
  protocol.paper = async () => {
    throw new TypeError("secret-token-must-stay-private", {
      cause: Object.assign(new Error("private-request-url"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
    });
  };
  const runner = new JobRunner(protocol, { storage, clock: () => now });
  await runner.start([1, 2]);
  await runner.done;
  const snapshot = runner.snapshot();
  const diagnostic = await fs.readFile(path.join(storage, "jobs", snapshot.id, "failure.json"), "utf8");
  assert.deepEqual(JSON.parse(diagnostic), {
    at: now, taskId: 1, stage: "读取试卷", mode: "direct",
    type: "TypeError", code: "UND_ERR_CONNECT_TIMEOUT",
  });
  assert.doesNotMatch(diagnostic + JSON.stringify(snapshot), /secret-token|private-request/);
  assert.equal(snapshot.status, "failed");
  assert.equal(snapshot.tasks[1].status, "skipped");
  assert.deepEqual(protocol.events, []);
});

test("paper resource errors display the actionable message and stop the batch", async t => {
  const protocol = fakeProtocol();
  protocol.paper = async () => { throw new AppError("试卷资源 iv.txt 连接或读取超时，请稍后重试", 502); };
  const runner = new JobRunner(protocol, { storage: await temporary(t), clock: () => now });
  await runner.start([1, 2]);
  await runner.done;
  assert.equal(runner.snapshot().status, "failed");
  assert.match(runner.snapshot().message, /iv.txt.*超时/);
  assert.equal(runner.snapshot().tasks[1].status, "skipped");
  assert.deepEqual(protocol.events, []);
});

test("concurrent start calls create only one queue", async t => {
  const protocol = fakeProtocol({ existing: true });
  const runner = new JobRunner(protocol, {
    storage: await temporary(t), clock: () => now, wait: async () => {},
  });
  const results = await Promise.allSettled([runner.start([1]), runner.start([1])]);
  await runner.done;
  assert.equal(results.filter(row => row.status === "fulfilled").length, 1);
  assert.equal(protocol.events.filter(row => row === "finish:1").length, 1);
});

test("persistent attempt record blocks a duplicate network write after timeout", async t => {
  const storage = await temporary(t);
  const protocol = new Protocol({ storage });
  protocol.account = async () => ({ fingerprint: "test-account", token: "hidden" });
  let calls = 0;
  protocol.request = async () => { calls++; throw new Error("timeout"); };
  const options = { method: "POST", data: { taskId: 1 } };
  await assert.rejects(protocol.writeOnce(1, "answers", "fixture", options), /timeout/);
  await assert.rejects(protocol.writeOnce(1, "answers", "fixture", options), /此前提交尝试/);
  assert.equal(calls, 1);
});

for (const mode of ["direct", "timed"]) {
  test(`${mode} mode can stop the final buffer without submitting deep completion`, async t => {
    const protocol = fakeProtocol({ existing: true });
    const entered = Promise.withResolvers();
    const runner = new JobRunner(protocol, {
      storage: await temporary(t), clock: () => now,
      wait: async (_ms, _value, { signal }) => {
        if (runner.snapshot().stage !== "缓冲等待") return;
        entered.resolve();
        await new Promise((resolve, reject) => {
          if (signal.aborted) reject(new Error("aborted"));
          else signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    });
    await runner.start([1, 2], new Map(), mode);
    await entered.promise;
    assert.equal(runner.snapshot().waitUntil, now + 5000);
    runner.stop();
    await runner.done;
    assert.equal(runner.snapshot().status, "stopped");
    assert.equal(runner.snapshot().waitUntil, null);
    assert.equal(runner.snapshot().tasks[1].status, "skipped");
    assert.deepEqual(protocol.events, ["deep:1"]);
  });
}

test("stopping between tasks preserves the completed task and prevents the next write", async t => {
  const protocol = fakeProtocol();
  const entered = Promise.withResolvers();
  const runner = new JobRunner(protocol, {
    storage: await temporary(t), clock: () => now,
    wait: async (_ms, _value, { signal }) => {
      if (runner.snapshot().stage !== "任务间隔") return;
      entered.resolve();
      await new Promise((resolve, reject) => {
        if (signal.aborted) reject(new Error("aborted"));
        else signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  });
  await runner.start([1, 2]);
  await entered.promise;
  runner.stop();
  await runner.done;
  assert.equal(runner.snapshot().status, "stopped");
  assert.deepEqual(runner.snapshot().tasks.map(entry => entry.status), ["succeeded", "stopped"]);
  assert.deepEqual(protocol.events, ["paper:1", "submit:1", "deep:1", "finish:1"]);
});

test("buffer refuses a deadline overrun without sending deep completion", async t => {
  const protocol = fakeProtocol({ existing: true });
  const readState = protocol.taskState;
  protocol.taskState = async id => ({
    ...await readState(id), task: { ...task(id), endTime: new Date(now + 4999).toISOString() },
  });
  const runner = new JobRunner(protocol, {
    storage: await temporary(t), clock: () => now,
    wait: async () => assert.fail("no wait beyond the deadline"),
  });
  await runner.start([1]);
  await runner.done;
  assert.equal(runner.snapshot().status, "failed");
  assert.match(runner.snapshot().message, /截止/);
  assert.deepEqual(protocol.events, ["deep:1"]);
});

test("account changes during the buffer stop before deep submission", async t => {
  const protocol = fakeProtocol({ existing: true });
  const runner = new JobRunner(protocol, {
    storage: await temporary(t), clock: () => now,
    wait: async () => { protocol.account = async () => ({ fingerprint: "different-account" }); },
  });
  await runner.start([1]);
  await runner.done;
  assert.equal(runner.snapshot().status, "failed");
  assert.match(runner.snapshot().message, /账号发生变化/);
  assert.deepEqual(protocol.events, ["deep:1"]);
});

test("deep failure preserves numeric diagnostics and stops the remaining batch", async t => {
  const storage = await temporary(t);
  const protocol = fakeProtocol({ existing: true });
  protocol.finishDeep = async (_deep, { onVerify }) => {
    await onVerify({ attempt: 4, total: 4 });
    const error = new AppError("精听未被服务端记为完成", 409);
    error.code = "DEEP_NOT_CONFIRMED";
    error.details = { submitResult: 0, progressFlag: 3, times: 0, verificationAttempts: 4,
      token: "private-token", ignored: 42 };
    throw error;
  };
  const runner = new JobRunner(protocol, { storage, clock: () => now, wait: async () => {} });
  await runner.start([1, 2]);
  await runner.done;
  const snapshot = runner.snapshot();
  const diagnostic = JSON.parse(await fs.readFile(path.join(storage, "jobs", snapshot.id, "failure.json"), "utf8"));
  assert.equal(diagnostic.stage, "核对精听结果");
  assert.deepEqual(diagnostic.details, { submitResult: 0, progressFlag: 3, times: 0, verificationAttempts: 4 });
  assert.doesNotMatch(JSON.stringify(diagnostic), /private-token|ignored/);
  assert.equal(snapshot.status, "failed");
  assert.equal(snapshot.tasks[1].status, "skipped");
  assert.deepEqual(protocol.events, ["deep:1"]);
});

test("manual retry passes its attempt to deep completion and never resubmits answers or correction", async t => {
  const protocol = fakeProtocol({ existing: true });
  const retryDeep = { taskId: 1, attemptId: "a".repeat(64) };
  const finish = protocol.finishDeep;
  protocol.finishDeep = async (deep, options) => {
    assert.equal(options.retryAttemptId, retryDeep.attemptId);
    return finish(deep);
  };
  const runner = new JobRunner(protocol, {
    storage: await temporary(t), clock: () => now,
    wait: async ms => protocol.events.push(`wait:${ms}`),
  });
  await runner.start([1], new Map(), "direct", retryDeep);
  await runner.done;
  assert.equal(runner.snapshot().status, "succeeded");
  assert.equal(runner.snapshot().retryDeep, undefined);
  assert.deepEqual(protocol.events, ["deep:1", "wait:5000", "finish:1"]);
});

test("retry confirmation is restricted to one matching task and a valid attempt identifier", async t => {
  const protocol = fakeProtocol();
  protocol.tasks = async () => assert.fail("invalid retry must stop before reading tasks");
  const runner = new JobRunner(protocol, { storage: await temporary(t), clock: () => now });
  for (const [ids, retry] of [
    [[1, 2], { taskId: 1, attemptId: "a".repeat(64) }],
    [[1], { taskId: 2, attemptId: "a".repeat(64) }],
    [[1], { taskId: 1, attemptId: "../record" }],
    [[1], null],
    [[1], []],
  ]) {
    await assert.rejects(runner.start(ids, new Map(), "direct", retry), /单独选择/);
    assert.equal(runner.snapshot(), null);
  }
});

test("retry stops if answer or correction state changes instead of doing other work", async t => {
  for (const existing of [false, true]) {
    const protocol = fakeProtocol({ existing, corrected: false });
    const runner = new JobRunner(protocol, {
      storage: await temporary(t), clock: () => now,
      wait: async () => assert.fail("no waiting after invalid retry state"),
    });
    await runner.start([1], new Map(), "direct", { taskId: 1, attemptId: "a".repeat(64) });
    await runner.done;
    assert.equal(runner.snapshot().status, "failed");
    assert.match(runner.snapshot().message, /状态已变化/);
    assert.deepEqual(protocol.events, []);
  }
});
