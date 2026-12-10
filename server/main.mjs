import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { ROOT } from "./config.mjs";
import { normalizeAnswers } from "../tools/activity-submit.mjs";
import { AppError } from "./protocol.mjs";
import { Service } from "./service.mjs";

async function bodyJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 256 * 1024) throw new AppError("请求内容过大", 413);
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
  catch { throw new AppError("JSON 格式无效"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new AppError("请求内容必须是 JSON 对象");
  return body;
}

export function createApp(options = {}) {
  const service = new Service(options);
  const { protocol, jobs, login, imports } = service;
  const sessions = new Map();
  const ttl = 12 * 60 * 60 * 1000;
  const server = http.createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' https://wetestoss.sflep.com https://qrres.sflep.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const reply = (data, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(data));
    };
    try {
      const port = server.address()?.port;
      const host = req.headers.host;
      if (![ `127.0.0.1:${port}`, `localhost:${port}` ].includes(host)) {
        throw new AppError("个人版仅接受本机访问", 403);
      }
      if ((req.headers.origin && req.headers.origin !== `http://${host}`) ||
          req.headers["sec-fetch-site"] === "cross-site") {
        throw new AppError("来源不受支持", 403);
      }
      const pathname = new URL(req.url, `http://${host}`).pathname;
      const method = req.method;
      if (pathname === "/api/admin" || pathname.startsWith("/api/admin/")) {
        throw new AppError("接口不存在", 404);
      }
      if (pathname.startsWith("/api/")) {
        await service.ready;
        const name = `hearhere_personal_${port}`;
        const cookies = Object.fromEntries((req.headers.cookie || "").split(";").map(part => {
          const index = part.indexOf("=");
          return index < 0 ? ["", ""] : [part.slice(0, index).trim(), part.slice(index + 1)];
        }));
        let id = cookies[name];
        let session = sessions.get(id);
        if (session && session.expires <= Date.now()) { sessions.delete(id); session = null; }
        if (method === "GET" && pathname === "/api/session") {
          if (!session) {
            id = randomBytes(32).toString("hex");
            session = { csrf: randomBytes(32).toString("hex"), expires: Date.now() + ttl };
            sessions.set(id, session);
          }
          session.expires = Date.now() + ttl;
          res.setHeader("Set-Cookie", `${name}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`);
        }
        if (!session) {
          const error = new AppError("请刷新页面重新连接个人工作台", 401);
          error.code = "LOCAL_SESSION_CHANGED";
          throw error;
        }
        const csrf = session.csrf;
        if (method !== "GET" && (req.headers["x-csrf-token"] !== csrf ||
            !req.headers["content-type"]?.startsWith("application/json"))) {
          throw new AppError("请求校验失败，请刷新页面", 403);
        }
        if (pathname === "/api/session" && method === "GET") {
          try {
            const account = await protocol.account();
            const profile = await protocol.request("Student/HomePage");
            return reply({ authenticated: true, name: profile.name || "同学", csrf,
              account: account.fingerprint.slice(0, 16), job: jobs.snapshot(), personal: true });
          } catch (error) {
            if (!(error instanceof AppError) || error.status !== 401) throw error;
            return reply({ authenticated: false, csrf, personal: true });
          }
        }
        if (pathname === "/api/login" && method === "POST") return reply(await service.changeLogin("start"));
        if (pathname === "/api/login" && method === "GET") return reply(login.snapshot());
        if (pathname === "/api/login/qr" && method === "GET") {
          const image = await login.image();
          res.writeHead(200, { "Content-Type": "image/jpeg" });
          res.end(image);
          return;
        }
        if (pathname === "/api/logout" && method === "POST") {
          await service.changeLogin("logout");
          return reply({ ok: true });
        }
        await protocol.account();
        if (pathname === "/api/tasks" && method === "GET") return reply({ items: await protocol.tasks() });
        const match = pathname.match(/^\/api\/tasks\/([1-9]\d*)\/(paper|deep|deep-retry|import)$/);
        if (match) {
          const taskId = Number(match[1]);
          const action = match[2];
          if (method === "GET" && action === "paper") {
            const { raw, answers, choices, ...view } = await protocol.paper(taskId);
            return reply({ ...view, imported: imports.has(taskId) });
          }
          if (method === "GET" && action === "deep") return reply(await protocol.deep(taskId));
          if (method === "GET" && action === "deep-retry") {
            const { nextOperation, ...status } = await protocol.deepRetryStatus(taskId);
            return reply(status);
          }
          if (method === "POST" && action === "import") {
            if (jobs.active() || service.starting || service.changingLogin) throw new AppError("运行中不能更换答案", 409);
            const input = await bodyJson(req);
            if (input.taskId !== taskId) throw new AppError("导入文件须包含匹配的 taskId 和 answers 数组");
            const account = await protocol.account();
            const paper = await protocol.paper(taskId);
            if (jobs.active() || service.starting || service.changingLogin ||
                (await protocol.account()).fingerprint !== account.fingerprint) {
              throw new AppError("账号或执行状态已变化，请重新导入", 409);
            }
            let selections;
            try { selections = normalizeAnswers(paper.raw, input, taskId); }
            catch { throw new AppError("答案校验失败：请检查题号、选项以及是否缺题或重复"); }
            imports.set(taskId, input);
            return reply({ count: selections.length, letters: selections.map(item => item.letter) });
          }
        }
        if (pathname === "/api/jobs" && method === "GET") return reply(jobs.snapshot());
        if (pathname === "/api/jobs" && method === "POST") {
          const input = await bodyJson(req);
          if (input.confirm !== true) throw new AppError("请确认所选任务后开始");
          return reply(await service.start(input), 202);
        }
        if (pathname === "/api/jobs/stop" && method === "POST") return reply(jobs.stop());
        throw new AppError("接口不存在", 404);
      }
      if (method !== "GET" && method !== "HEAD") throw new AppError("方法不支持", 405);
      const asset = {
        "/": ["web/index.html", "text/html; charset=utf-8"],
        "/login": ["web/index.html", "text/html; charset=utf-8"],
        "/app.js": ["web/app.js", "text/javascript; charset=utf-8"],
        "/styles.css": ["web/styles.css", "text/css; charset=utf-8"],
        "/brand.svg": ["web/brand.svg", "image/svg+xml"],
        "/license": ["LICENSE", "text/plain; charset=utf-8"],
      }[pathname];
      if (!Array.isArray(asset)) throw new AppError("页面不存在", 404);
      const bytes = await fs.readFile(path.join(ROOT, asset[0]));
      res.writeHead(200, { "Content-Type": asset[1] });
      res.end(method === "HEAD" ? undefined : bytes);
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      const known = error instanceof AppError;
      reply({ error: known ? error.message : "操作未完成，请刷新后重试",
        code: known ? error.code : undefined }, known ? error.status : 500);
    }
  });
  const sweep = setInterval(() => {
    for (const [id, session] of sessions) if (session.expires <= Date.now()) sessions.delete(id);
  }, 60000);
  sweep.unref();
  server.on("close", () => { clearInterval(sweep); service.close(); });
  return { server, protocol, jobs, login, service };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = createApp();
  await app.service.ready;
  const port = Number(process.env.PORT || 8766);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
  app.server.listen(port, "127.0.0.1", () => {
    console.log(`听力随身练个人版：http://127.0.0.1:${port}`);
  });
  app.server.on("error", error => {
    console.error(error.code === "EADDRINUSE" ? `端口 ${port} 已占用，请设置 PORT 后启动` : "服务启动失败");
    process.exitCode = 1;
  });
  const shutdown = () => { app.service.close(); app.server.close(); };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
