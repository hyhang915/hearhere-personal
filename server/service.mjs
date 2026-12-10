import { Protocol, AppError } from "./protocol.mjs";
import { LoginManager } from "./login.mjs";
import { JobRunner } from "./jobs.mjs";

export class Service {
  constructor({ protocol = new Protocol(), jobs, login } = {}) {
    this.protocol = protocol;
    this.jobs = jobs || new JobRunner(protocol);
    this.imports = new Map();
    this.starting = false;
    this.changingLogin = false;
    this.login = login || new LoginManager(protocol, {
      onChanged: () => {
        this.jobs.current = null;
        this.imports.clear();
        protocol.papers.clear();
      },
    });
    this.ready = Promise.resolve(this.login.restore?.());
  }

  async changeLogin(action) {
    if (this.changingLogin || this.starting || this.jobs.active()) {
      throw new AppError("请先停止当前执行，或等待登录操作完成", 409);
    }
    this.changingLogin = true;
    try {
      const result = await this.login[action]();
      this.imports.clear();
      return result;
    } finally { this.changingLogin = false; }
  }

  async start(input) {
    if (this.starting || this.changingLogin || this.jobs.active()) {
      throw new AppError("已有操作正在进行", 409);
    }
    this.starting = true;
    try {
      const status = this.login.snapshot()?.status;
      if (status && !["failed", "cancelled", "expired", "student_session_verified", "tasks_read"].includes(status)) {
        throw new AppError("正在切换登录账号，请先完成扫码", 409);
      }
      return await this.jobs.start(input.taskIds, this.imports, input.mode, input.retryDeep);
    } finally { this.starting = false; }
  }

  close() {
    this.jobs.stop();
    this.login.cancel?.();
  }
}
