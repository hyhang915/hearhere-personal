import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { ROOT } from "../tools/read-protocol.mjs";
import { AppError, Protocol, uniqueId, privateRoot } from "./protocol.mjs";
import { readConfig, configFile } from "./config.mjs";

const messages = {
  starting: "正在准备二维码", waiting_for_scan: "请用微信扫一扫",
  pending: "等待扫码", scanned: "已扫码，请在微信中确认",
  authorized: "授权已确认，正在登录", provider_callback: "正在验证微信授权",
  verifying: "正在核对登录状态",
  login_ticket: "正在建立登录连接", mini_program_code: "正在登录小程序",
  hearhere_login: "正在验证学生账号", student_session_verified: "登录成功",
  tasks_read: "登录成功", expired: "二维码已过期，请刷新",
  cancelled: "扫码已取消，请刷新", failed: "登录失败，请刷新二维码后重试",
};

export class LoginManager {
  constructor(protocol, { storage = privateRoot, onChanged = () => {} } = {}) {
    this.protocol = protocol;
    this.storage = storage;
    this.onChanged = onChanged;
    this.state = null;
    this.child = null;
    this.persistence = Promise.resolve();
    this.pointer = { loggedOut: true };
  }

  async restore() {
    try {
      const pointer = JSON.parse(await fs.readFile(path.join(this.storage, "session.json"), "utf8"));
      this.pointer = pointer;
      if (pointer.loggedOut) {
        this.protocol.tokenFile = path.join(this.storage, "logged-out.token");
      } else if (/^[0-9a-f-]{36}$/.test(pointer.loginId)) {
        this.protocol.tokenFile = path.join(this.storage, "logins", pointer.loginId, "token.txt");
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  snapshot() {
    if (!this.state) return null;
    const { qrFile, tokenFile, ...result } = this.state;
    return { ...result, message: messages[result.status] || "正在等待微信确认",
      qrReady: Boolean(qrFile) };
  }

  async start() {
    try { await readConfig(); }
    catch { throw new AppError("请先按 README 运行 npm run configure，生成本机私有配置", 503); }
    const helper = path.resolve(ROOT, process.env.HEARHERE_LOGIN_HELPER ||
      `tools/yyb_login_helper/yyb_login_helper${process.platform === "win32" ? ".exe" : ""}`);
    try { await fs.access(helper, fs.constants.X_OK); }
    catch { throw new AppError("扫码组件尚未构建，请先按 README 构建 Go helper", 503); }
    this.cancel();
    await this.persistence;
    const id = uniqueId();
    const tokenFile = path.join(this.storage, "logins", id, "token.txt");
    this.state = { id, status: "starting", qrFile: null, tokenFile };
    const child = spawn(process.env.HEARHERE_PYTHON || "python3", [
      "-u", "-B", path.join(ROOT, "tools/qr-login.py"),
      "--helper", helper, "--config", configFile(), "--token-file", tokenFile,
    ], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    let buffer = "";
    let finishing = false;
    child.stdout.on("data", chunk => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop().slice(-16384);
      for (const line of lines) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (this.state?.id !== id) continue;
        if (event.qr_output && path.resolve(event.qr_output).startsWith(path.join(ROOT, ".private/qr-login") + path.sep)) {
          this.state.qrFile = event.qr_output;
        }
        if (event.expires_at) this.state.expiresAt = event.expires_at * 1000;
        if (!finishing && !["student_session_verified", "tasks_read"].includes(event.status)) {
          this.state.status = event.status;
        }
        if (["authorized", "expired", "cancelled", "failed"].includes(event.status)) {
          this.state.qrFile = null;
        }
        if (event.status === "student_session_verified" && !finishing) {
          finishing = true;
          this.state.status = "verifying";
          this.install(id, tokenFile).catch(() => {
            if (this.state?.id === id) this.state.status = "failed";
          });
        }
      }
    });
    // Provider stderr can contain credential-bearing URLs; never expose it.
    child.stderr.resume();
    child.on("error", () => { if (this.state?.id === id) this.state.status = "failed"; });
    child.on("exit", () => {
      if (this.state?.id === id && !finishing &&
          !["expired", "cancelled"].includes(this.state.status)) this.state.status = "failed";
      if (this.child === child) this.child = null;
      if (!finishing) fs.rm(tokenFile, { force: true }).catch(() => {});
    });
    return this.snapshot();
  }

  async install(id, tokenFile) {
    const candidate = new Protocol({ tokenFile, fetchImpl: this.protocol.fetch });
    await candidate.account();
    await candidate.request("Student/HomePage");
    if (this.state?.id !== id) { await fs.rm(tokenFile, { force: true }); return; }
    await this.persist({ loginId: id }, () => this.state?.id === id);
    if (this.state?.id !== id) { await fs.rm(tokenFile, { force: true }); return; }
    const previous = this.protocol.tokenFile;
    this.protocol.tokenFile = tokenFile;
    this.onChanged();
    this.state.status = "student_session_verified";
    this.state.qrFile = null;
    if (previous && previous !== tokenFile &&
        previous.startsWith(path.join(this.storage, "logins") + path.sep)) {
      await fs.rm(previous, { force: true });
    }
  }

  persist(value, isCurrent = () => true) {
    const next = this.persistence.catch(() => {}).then(async () => {
      if (!isCurrent()) return;
      await fs.mkdir(this.storage, { recursive: true, mode: 0o700 });
      const temporary = path.join(this.storage, `session-${uniqueId()}.tmp`);
      await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
      if (!isCurrent()) { await fs.rm(temporary, { force: true }); return; }
      await fs.rename(temporary, path.join(this.storage, "session.json"));
      if (!isCurrent()) {
        await fs.writeFile(temporary, JSON.stringify(this.pointer), { mode: 0o600, flag: "wx" });
        await fs.rename(temporary, path.join(this.storage, "session.json"));
        return;
      }
      this.pointer = value;
    });
    this.persistence = next;
    return next;
  }

  async image() {
    if (!this.state?.qrFile) throw new AppError("二维码尚未生成或已经失效", 404);
    return fs.readFile(this.state.qrFile);
  }

  cancel() {
    this.state = null;
    this.child?.kill("SIGINT");
    this.child = null;
  }

  async logout() {
    this.cancel();
    const previous = this.protocol.tokenFile;
    this.protocol.tokenFile = path.join(this.storage, "logged-out.token");
    await this.persist({ loggedOut: true });
    this.onChanged();
    if (previous && previous.startsWith(path.join(this.storage, "logins") + path.sep)) {
      await fs.rm(previous, { force: true });
    }
  }
}
