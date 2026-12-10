import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { Service } from "./service.mjs";
import { Protocol, AppError } from "./protocol.mjs";
import { LoginManager } from "./login.mjs";
import { createApp } from "./main.mjs";

const syntheticToken = () => [
  "fixture",
  Buffer.from(JSON.stringify({
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier": "synthetic-student",
    iss: "fixture", aud: "fixture", exp: Math.floor(Date.now() / 1000) + 3600,
  })).toString("base64url"),
  "fixture",
].join(".");

async function temporary(t) {
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), "personal-login-"));
  t.after(() => fs.rm(storage, { recursive: true, force: true }));
  return storage;
}

test("personal login persists, restores, and deletes the current token on logout", async t => {
  const storage = await temporary(t);
  const protocol = new Protocol({ storage,
    fetchImpl: async () => Response.json({ code: 0, data: { name: "Fixture" } }) });
  let changes = 0;
  const login = new LoginManager(protocol, { storage, onChanged: () => changes++ });
  const id = randomUUID();
  const tokenFile = path.join(storage, "logins", id, "token.txt");
  await fs.mkdir(path.dirname(tokenFile), { recursive: true });
  await fs.writeFile(tokenFile, syntheticToken());
  login.state = { id, status: "verifying", tokenFile };
  await login.install(id, tokenFile);
  assert.equal(changes, 1);
  assert.equal(login.snapshot().status, "student_session_verified");
  assert.ok(!JSON.stringify(login.snapshot()).includes(tokenFile));
  const restoredProtocol = new Protocol({ storage });
  const restored = new LoginManager(restoredProtocol, { storage });
  await restored.restore();
  assert.equal((await restoredProtocol.account()).uid, "synthetic-student");
  await login.logout();
  assert.equal(changes, 2);
  await assert.rejects(fs.access(tokenFile), { code: "ENOENT" });
  await restored.restore();
  await assert.rejects(restoredProtocol.account(), error => error.status === 401);
});

test("late verification from cancelled login cannot resurrect a session", async t => {
  const storage = await temporary(t);
  let release;
  const protocol = new Protocol({ storage, fetchImpl: () => new Promise(resolve => {
    release = () => resolve(Response.json({ code: 0, data: {} }));
  }) });
  const login = new LoginManager(protocol, { storage });
  const id = randomUUID();
  const tokenFile = path.join(storage, "logins", id, "token.txt");
  await fs.mkdir(path.dirname(tokenFile), { recursive: true });
  await fs.writeFile(tokenFile, syntheticToken());
  login.state = { id };
  const install = login.install(id, tokenFile);
  while (!release) await new Promise(resolve => setImmediate(resolve));
  await login.logout();
  release();
  await install;
  assert.equal(JSON.parse(await fs.readFile(path.join(storage, "session.json"))).loggedOut, true);
  await assert.rejects(protocol.account(), error => error.status === 401);
  await assert.rejects(fs.access(tokenFile), { code: "ENOENT" });
});

test("personal queue prevents login changes while starting or executing", async () => {
  let release;
  let changed = 0;
  const service = new Service({
    protocol: {},
    jobs: { active: () => false, start: () => new Promise(resolve => { release = resolve; }), stop() {} },
    login: { snapshot: () => null, start: async () => { changed++; }, logout: async () => { changed++; } },
  });
  const running = service.start({ taskIds: [1], mode: "timed" });
  await assert.rejects(service.changeLogin("start"), error => error.status === 409);
  await assert.rejects(service.changeLogin("logout"), error => error.status === 409);
  await assert.rejects(service.start({ taskIds: [1] }), error => error.status === 409);
  assert.equal(changed, 0);
  release({ status: "running" });
  await running;
  await service.changeLogin("logout");
  assert.equal(changed, 1);
});

test("all browsers share one personal account, with no admin or private file routes", async t => {
  let authenticated = true;
  const app = createApp({
    protocol: {
      account: async () => {
        if (!authenticated) throw new AppError("logged out", 401);
        return { fingerprint: "fixture" };
      },
      request: async () => ({ name: "Fixture" }),
      tasks: async () => [],
    },
    jobs: { active: () => false, snapshot: () => null, stop() {} },
    login: { snapshot: () => null, logout: async () => { authenticated = false; } },
  });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  t.after(() => app.server.close());
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const first = await fetch(origin + "/api/session");
  const cookie = first.headers.get("set-cookie").split(";")[0];
  const { csrf } = await first.json();
  const second = await fetch(origin + "/api/session");
  assert.equal((await second.json()).authenticated, true);
  assert.notEqual(second.headers.get("set-cookie").split(";")[0], cookie);
  const logout = await fetch(origin + "/api/logout", { method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: "{}" });
  assert.equal(logout.status, 200);
  assert.equal((await (await fetch(origin + "/api/session")).json()).authenticated, false);
  for (const route of ["/admin", "/admin.js", "/api/admin/session", "/api/admin/dashboard",
    "/.private/config.json", "/tools/qr_provider.py", "/server/main.mjs"]) {
    assert.equal((await fetch(origin + route)).status, 404, route);
  }
  const invalidHostStatus = await new Promise((resolve, reject) => {
    http.get(origin + "/api/session", { headers: { Host: "unexpected.invalid" } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject);
  });
  assert.equal(invalidHostStatus, 403);
  const shell = await (await fetch(origin)).text();
  assert.doesNotMatch(shell, /href="\/admin/);
  assert.match(shell, /个人版/);
});
