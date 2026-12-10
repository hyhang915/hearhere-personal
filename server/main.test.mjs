import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./main.mjs";

class FakeProtocol {
  constructor() {
    this.tokenFile = "fake";
    this.items = [{
      id: 101, name: "测试任务", resourceType: 8, progressFlag: 0,
      startTime: "2026-12-01T00:00:00", endTime: "2026-12-31T00:00:00",
      unitKey: 94,
    }];
  }
  async account() { return { token: "fake", fingerprint: "fingerprint", uid: "uid" }; }
  async request(route) {
    if (route === "Student/HomePage") return { name: "测试同学" };
    if (route === "Config/SystemTime") return Date.now();
    throw new Error(`unexpected route ${route}`);
  }
  async tasks() { return this.items; }
}

function setup() {
  const protocol = new FakeProtocol();
  const jobs = {
    active: () => false,
    snapshot: () => null,
    start: async (ids, _imports, mode = "direct") =>
      ({ id: "job", status: "running", mode, tasks: ids.map(id => ({ id })) }),
    stop: () => null,
  };
  const login = {
    start: async () => ({ id: "login", status: "pending" }),
    snapshot: () => ({ id: "login", status: "student_session_verified" }),
    image: async () => Buffer.from("jpg"),
    logout: async () => {},
  };
  const app = createApp({ protocol, jobs, login });
  return { app, protocol };
}

test("local web shell creates a same-origin session and serves tasks", async t => {
  const { app } = setup();
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  t.after(() => app.server.close());
  const port = app.server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const first = await fetch(`${origin}/api/session`);
  assert.equal(first.status, 200);
  const cookie = first.headers.get("set-cookie").split(";", 1)[0];
  const session = await first.json();
  assert.equal(session.authenticated, true);
  const tasks = await fetch(`${origin}/api/tasks`, { headers: { Cookie: cookie } });
  assert.deepEqual((await tasks.json()).items.map(item => item.id), [101]);
});

test("web API forwards the selected execution mode and defaults to direct", async t => {
  const { app } = setup();
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  t.after(() => app.server.close());
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const response = await fetch(origin + "/api/session");
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const { csrf } = await response.json();
  for (const mode of [undefined, "direct", "timed"]) {
    const started = await fetch(origin + "/api/jobs", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({ taskIds: [101], confirm: true, mode }),
    });
    assert.equal(started.status, 202);
    assert.equal((await started.json()).mode, mode || "direct");
  }
});

test("web API rejects unknown execution modes without starting a queue", async t => {
  const app = createApp({ protocol: new FakeProtocol() });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  t.after(() => app.server.close());
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const response = await fetch(origin + "/api/session");
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const { csrf } = await response.json();
  const started = await fetch(origin + "/api/jobs", {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: JSON.stringify({ taskIds: [101], confirm: true, mode: "unknown" }),
  });
  assert.equal(started.status, 400);
  assert.equal(app.jobs.snapshot(), null);
});

test("web API rejects requests without the local session cookie", async t => {
  const { app } = setup();
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  t.after(() => app.server.close());
  const port = app.server.address().port;
  const response = await fetch(`http://127.0.0.1:${port}/api/tasks`);
  assert.equal(response.status, 401);
});

test("mutations require a session, CSRF token, same origin, and explicit selection", async t => {
  const { app } = setup();
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  t.after(() => app.server.close());
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const sessionResponse = await fetch(origin + "/api/session");
  const cookie = sessionResponse.headers.get("set-cookie").split(";", 1)[0];
  const { csrf } = await sessionResponse.json();
  const request = headers => fetch(origin + "/api/jobs", {
    method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ taskIds: [101], confirm: true }),
  });
  assert.equal((await request({})).status, 403);
  assert.equal((await request({ "X-CSRF-Token": csrf, Origin: "https://unrelated.invalid" })).status, 403);
  const accepted = await request({ "X-CSRF-Token": csrf, Origin: origin });
  assert.equal(accepted.status, 202);
  assert.equal((await accepted.json()).tasks[0].id, 101);
  const privateFile = await fetch(origin + "/.private/token.txt");
  assert.equal(privateFile.status, 404);
  const unconfirmed = await fetch(origin + "/api/jobs", {
    method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: JSON.stringify({ taskIds: [101] }),
  });
  assert.equal(unconfirmed.status, 400);
});

test("retry inspection is read-only and a confirmed retry reaches the runner through the API", async t => {
  const { app, protocol } = setup();
  let inspected = 0;
  protocol.deepRetryStatus = async id => {
    inspected++;
    return { taskId: id, state: "retryable", attemptId: "a".repeat(64),
      nextOperation: "deep-listen.retry-1", message: "Retry available" };
  };
  let received;
  app.jobs.start = async (ids, _imports, mode, retryDeep) => {
    received = { ids, mode, retryDeep };
    return { status: "running" };
  };
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  t.after(() => app.server.close());
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  assert.equal((await fetch(origin + "/api/tasks/101/deep-retry")).status, 401);
  const sessionResponse = await fetch(origin + "/api/session");
  const cookie = sessionResponse.headers.get("set-cookie").split(";")[0];
  const { csrf } = await sessionResponse.json();
  const previewResponse = await fetch(origin + "/api/tasks/101/deep-retry", { headers: { Cookie: cookie } });
  const preview = await previewResponse.json();
  assert.equal(preview.state, "retryable");
  assert.equal(preview.nextOperation, undefined);
  assert.equal(inspected, 1);
  assert.equal(received, undefined);
  const body = { taskIds: [101], mode: "direct",
    retryDeep: { taskId: 101, attemptId: preview.attemptId } };
  const headers = { Cookie: cookie, "Content-Type": "application/json", "X-CSRF-Token": csrf };
  assert.equal((await fetch(origin + "/api/jobs", {
    method: "POST", headers, body: JSON.stringify(body),
  })).status, 400);
  assert.equal(received, undefined);
  assert.equal((await fetch(origin + "/api/jobs", {
    method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, confirm: true }),
  })).status, 403);
  const response = await fetch(origin + "/api/jobs", {
    method: "POST", headers, body: JSON.stringify({ ...body, confirm: true }),
  });
  assert.equal(response.status, 202);
  assert.deepEqual(received, { ids: [101], mode: "direct", retryDeep: body.retryDeep });
});
