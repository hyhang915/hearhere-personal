const $ = selector => document.querySelector(selector);
const state = {
  csrf: "", tasks: [], selected: new Set(), filter: "all", job: null,
  preview: null, previewTab: "paper", pending: [], runningRequest: false,
  session: null, previewRequest: 0, loginPolling: false, pollBusy: false,
  executionMode: "direct", jobReceivedAt: 0,
  loginStarting: false,
  retryDeep: null, confirmRequest: 0,
};
const escape = value => String(value ?? "").replace(/[&<>"']/g, char =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const plain = value => {
  const document = new DOMParser().parseFromString(String(value || ""), "text/html");
  return document.body.textContent || "";
};
const stars = flag => [1, 2, 4].filter(bit => flag & bit).length;
const complete = task => (task.progressFlag & 7) === 7;
const taskTime = value => Date.parse(/(?:Z|[+-]\d\d:\d\d)$/.test(value || "") ? value : value + "+08:00");
const runnable = task => !complete(task) && taskTime(task.startTime) <= Date.now() && taskTime(task.endTime) > Date.now();
const active = () => ["running", "stopping"].includes(state.job?.status);
const modeLabel = mode => mode === "timed" ? "等待音频时长后提交" : "直接提交";
const minutes = milliseconds => {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  return `${Math.floor(seconds / 60).toString().padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`;
};
const dateLabel = value => new Date(taskTime(value)).toLocaleString("zh-CN", {
  timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});
const safeAudio = value => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password &&
      ["qrres.sflep.com", "wetestoss.sflep.com"].includes(url.hostname) ? escape(url.href) : "";
  } catch { return ""; }
};

async function api(route, options = {}, reconnected = false) {
  const response = await fetch(`/api${route}`, {
    ...options,
    headers: { "Content-Type": "application/json", "X-CSRF-Token": state.csrf, ...options.headers },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json();
  if (!response.ok) {
    if (data.code === "LOCAL_SESSION_CHANGED" && !reconnected &&
        (!options.method || options.method === "GET")) {
      const connection = await api("/session");
      state.csrf = connection.csrf;
      return api(route, options, true);
    }
    if (response.status === 401 && route !== "/session") {
      state.session = null;
      showView("login");
    }
    throw new Error(data.error || `请求失败（${response.status}）`);
  }
  return data;
}

function notice(text, error = false) {
  $("#notice").textContent = text;
  $("#notice").classList.toggle("error", error);
  $("#notice").hidden = !text;
}

function showView(view) {
  $("#boot").hidden = true;
  $("#login-view").hidden = view !== "login";
  $("#tasks-view").hidden = view !== "tasks";
  $("#account").hidden = view !== "tasks";
}

async function session() {
  const data = await api("/session");
  state.csrf = data.csrf;
  state.session = data.authenticated ? data : null;
  if (data.authenticated) {
    $("#account-name").textContent = data.name;
    showView("tasks");
    state.job = data.job;
    state.jobReceivedAt = Date.now();
    renderJob();
    await loadTasks();
  } else {
    showView("login");
    const login = await api("/login");
    if (login && !["expired", "failed", "cancelled", "student_session_verified", "tasks_read"].includes(login.status)) {
      state.loginPolling = true;
      await pollLogin();
    } else {
      state.loginPolling = false;
      $("#qr-loader").hidden = true;
      $("#qr-image").hidden = true;
      $("#login-status").textContent = "点击下方按钮生成二维码";
      $("#qr-refresh").textContent = "生成二维码";
    }
  }
}

async function loadTasks() {
  const button = $("#refresh");
  button.disabled = true;
  try {
    const { items } = await api("/tasks");
    state.tasks = items.sort((a, b) => a.id - b.id);
    state.selected = new Set([...state.selected].filter(id => items.some(t => t.id === id && runnable(t))));
    renderTasks();
  } finally { button.disabled = false; }
}

function visibleTasks() {
  return state.tasks.filter(task => state.filter === "all" ||
    (state.filter === "complete" ? complete(task) : !complete(task)));
}

function taskCard(task) {
  const done = complete(task);
  const expired = taskTime(task.endTime) <= Date.now();
  const waiting = taskTime(task.startTime) > Date.now();
  const running = active() && state.job.currentTaskId === task.id;
  const label = done ? "已完成" : running ? "执行中" : expired ? "已截止" : waiting ? "未开始" :
    (task.progressFlag & 2) ? "待完成精听" : (task.progressFlag & 1) ? "待订正" : "未作答";
  const title = done ? "查看结果" : task.progressFlag ? "继续完成" : "开始任务";
  return `<article class="task-card ${state.selected.has(task.id) ? "selected" : ""} ${running ? "running" : ""}" data-id="${task.id}">
    <div class="task-top">
      <input type="checkbox" data-select="${task.id}" aria-label="选择 ${escape(task.name)}" ${state.selected.has(task.id) ? "checked" : ""} ${!runnable(task) || active() ? "disabled" : ""}>
      <div class="task-info"><h2>${escape(task.name)}</h2><div class="task-meta"><span class="task-badge ${done ? "complete" : expired ? "expired" : ""}">${label}</span><span>截止 ${dateLabel(task.endTime)}</span><span>班级活动</span></div></div>
      <div class="task-actions"><button class="text-button" data-detail="${task.id}">查看题目</button><button class="button ${done ? "button-secondary" : "button-primary"}" ${done ? `data-detail="${task.id}"` : `data-run="${task.id}"`} ${!done && (!runnable(task) || active()) ? "disabled" : ""}>${title}</button></div>
    </div>
    <div class="task-steps">${["答题", "订正", "精听"].map((name, index) => {
      const passed = task.progressFlag & (1 << index);
      return `<span class="task-step ${passed ? "done" : ""}"><span class="step-dot" aria-hidden="true">${passed ? "✓" : index + 1}</span>${name}</span>`;
    }).join("")}<span class="star-count">${stars(task.progressFlag)} / 3 星</span></div>
  </article>`;
}

function renderTasks() {
  const count = state.tasks.filter(complete).length;
  $("#count-all").textContent = state.tasks.length;
  $("#count-pending").textContent = state.tasks.length - count;
  $("#count-complete").textContent = count;
  $("#tasks-subtitle").textContent = `${state.tasks.length} 项班级任务，${count} 项已完成。选择任务，查看每一步进度。`;
  const visible = visibleTasks();
  $("#task-list").innerHTML = visible.length ? visible.map(taskCard).join("") :
    `<div class="empty">${state.filter === "complete" ? "暂时没有达到 3 星的任务" : "这里没有任务"}</div>`;
  const available = visible.filter(runnable);
  $("#select-all").checked = available.length > 0 && available.every(t => state.selected.has(t.id));
  $("#select-all").indeterminate = !$("#select-all").checked && available.some(t => state.selected.has(t.id));
  $("#select-all").disabled = active() || !available.length;
  $("#selection-count").textContent = state.selected.size ? `已选择 ${state.selected.size} 项任务` : "未选择任务";
  $("#run-selected").disabled = active() || !state.selected.size;
  $("#run-all").disabled = active() || !state.tasks.some(runnable);
  $("#logout").disabled = active();
}

function renderJob() {
  const job = state.job;
  $("#job").hidden = !job;
  if (!job) return;
  const labels = { running: "执行中", stopping: "正在停止", succeeded: "已完成", failed: "需要处理", stopped: "已停止" };
  $("#job").dataset.status = job.status;
  $("#job-state").textContent = labels[job.status] || job.status;
  $("#job-title").textContent = job.stage;
  $("#job-mode").textContent = `执行模式：${modeLabel(job.mode)}`;
  $("#job-message").textContent = job.message;
  const done = job.tasks.filter(t => t.status === "succeeded").length;
  $("#job-progress").max = job.tasks.length;
  $("#job-progress").value = done;
  $("#job-count").textContent = `${done} / ${job.tasks.length} 项完成`;
  $("#stop").hidden = !active();
  $("#stop").disabled = job.status === "stopping";
  $("#job-events").innerHTML = job.events.slice(-100).map(event =>
    `<li><time>${new Date(event.at).toLocaleTimeString("zh-CN", { hour12: false })}</time>${escape(event.message)}</li>`).join("");
  tick();
}

function tick() {
  const waiting = state.job?.status === "running" && Number.isFinite(state.job.waitUntil);
  $("#countdown").hidden = !waiting;
  if (!waiting) return;
  const elapsed = Math.max(0, Date.now() - state.jobReceivedAt);
  const remaining = state.job.waitUntil - state.job.serverNow - elapsed;
  const description = state.job.stage === "等待音频时长"
    ? "按音频时长在后台计时，不自动播放音频"
    : "缓冲结束后继续执行";
  $("#countdown").textContent = remaining > 0
    ? `剩余 ${minutes(remaining)} · ${description}`
    : "计时结束，正在核对并继续执行";
}

function renderExecutionMode() {
  document.querySelectorAll('input[name="execution-mode"]').forEach(input => {
    input.checked = input.value === state.executionMode;
  });
  if (state.retryDeep) {
    $("#execution-note").textContent = state.executionMode === "timed"
      ? "本次仅重试精听，按每题音频时长计时，再缓冲 5 秒后提交。提交前会再次核对状态；已完成步骤保持不变。"
      : "本次仅重试精听，核对题目后缓冲 5 秒，再提交一次。提交前会再次核对状态；已完成步骤保持不变。";
    return;
  }
  const note = state.executionMode === "timed"
    ? "按音频时长在后台计时，不自动播放音频。计时结束后提交；已完成步骤自动跳过。执行会写入正式学习记录。"
    : "使用参考答案或已导入答案，直接提交，再完成订正和精听。执行会写入正式学习记录。";
  $("#execution-note").textContent = `${note} 精听提交前和批量任务之间均缓冲 5 秒。`;
}

async function confirmRun(ids) {
  if (active()) return notice("已有任务运行，请等待或停止后续步骤", true);
  const request = ++state.confirmRequest;
  state.pending = ids;
  state.retryDeep = null;
  const tasks = ids.map(id => state.tasks.find(task => task.id === id)).filter(Boolean);
  const button = $("#confirm-start");
  button.disabled = true;
  button.textContent = "确认并开始";
  $("#confirm-title").textContent = `执行 ${tasks.length} 项任务`;
  $("#confirm-description").textContent = "将依次完成以下任务的未完成步骤：";
  $("#confirm-tasks").innerHTML = tasks.map(task => `<li>${escape(task.name)}</li>`).join("");
  renderExecutionMode();
  $("#confirm").showModal();
  try {
    if (tasks.length === 1 && (tasks[0].progressFlag & 3) === 3) {
      $("#confirm-description").textContent = "正在核对服务端精听状态和上次提交记录…";
      const retry = await api(`/tasks/${tasks[0].id}/deep-retry`);
      if (request !== state.confirmRequest || !$("#confirm").open) return;
      $("#confirm-description").textContent = retry.message;
      if (retry.state === "blocked" || retry.state === "complete") {
        if (retry.state === "complete") await loadTasks();
        return;
      }
      if (retry.state === "retryable") {
        state.retryDeep = { taskId: retry.taskId, attemptId: retry.attemptId };
        $("#confirm-title").textContent = "重试精听";
        button.textContent = "确认并重试精听";
        renderExecutionMode();
      }
    }
    if (request === state.confirmRequest && $("#confirm").open) button.disabled = false;
  } catch (error) {
    if (request === state.confirmRequest && $("#confirm").open) {
      $("#confirm-description").textContent = error.message;
    }
  }
}

async function startJob() {
  const button = $("#confirm-start");
  button.disabled = true;
  const modeInputs = document.querySelectorAll('input[name="execution-mode"]');
  modeInputs.forEach(input => { input.disabled = true; });
  try {
    state.job = await api("/jobs", { method: "POST",
      body: { taskIds: state.pending, mode: state.executionMode, confirm: true,
        ...(state.retryDeep ? { retryDeep: state.retryDeep } : {}) } });
    state.jobReceivedAt = Date.now();
    $("#confirm").close();
    $("#preview").close();
    renderJob();
    renderTasks();
    notice("");
    $("#job").scrollIntoView({ behavior: "smooth", block: "center" });
  } finally {
    button.disabled = false;
    modeInputs.forEach(input => { input.disabled = false; });
  }
}

function paperHtml(paper) {
  const correct = paper.last?.items?.filter(item => item.initCorrect).length;
  return `${paper.last ? `<div class="result-note">首次作答 ${correct}/${paper.questions.length} 正确 · 当前 ${stars(paper.last.progressFlag)} 星</div>` : ""}
    <div class="audio-panel"><p>试卷音频 · 约 ${minutes(paper.durationMs)} · 可播放、暂停与定位</p><audio controls preload="none" src="${safeAudio(paper.audioUrl)}"></audio></div>
    ${paper.questions.map(question => `<section class="question">
      <p class="question-meta">${escape(question.section)} · ${escape(question.group)}</p>
      <h3>${question.qNo}. ${escape((question.prompt?.text || []).map(plain).join("\n"))}</h3>
      <ol class="choices">${question.choices.map((choice, index) => `<li class="choice ${index === question.answer.choiceIndex ? "correct" : ""}"><b>${String.fromCharCode(65 + index)}</b><span>${escape(plain(choice.text))}</span>${index === question.answer.choiceIndex ? "<em>参考答案</em>" : ""}</li>`).join("")}</ol>
      <details><summary>答案解析与原文</summary><p>${escape(plain(question.explanation)) || "暂无解析"}</p><p>${escape(plain(question.transcript))}</p></details>
    </section>`).join("")}`;
}

function deepHtml(deep) {
  return `<div class="result-note">本轮 ${deep.items.length} 题 · 已完成 ${deep.times} 轮 · 参考答案由练习接口提供</div>
    ${deep.items.map(item => `<section class="question">
      <p class="question-meta">第 ${item.number} 题 · ${{ 1: "选词填空", 2: "单词拼写", 3: "词义选择", 4: "词义选择" }[item.type]} · ${escape(item.sectionTitle)} ${escape(item.assessmentTitle)}</p>
      <p class="deep-sentence">${escape(item.sentence)}</p>
      <div class="answer-words" aria-label="参考答案">${item.solution.map(word => `<span>${escape(word)}</span>`).join("")}</div>
      ${safeAudio(item.audio) ? `<audio controls preload="none" src="${safeAudio(item.audio)}"></audio>` : ""}
    </section>`).join("")}`;
}

async function openPreview(id) {
  state.preview = null;
  state.previewTab = "paper";
  const version = ++state.previewRequest;
  $("#preview-title").textContent = "正在读取题目";
  $("#preview-subtitle").textContent = "";
  $("#preview-content").innerHTML = '<div class="empty"><span class="loader"></span>正在读取试卷与参考答案</div>';
  $("#preview-run").disabled = true;
  $("#download-template").disabled = true;
  $("#import-button").disabled = true;
  updatePreviewTabs();
  if (!$("#preview").open) $("#preview").showModal();
  try {
    const paper = await api(`/tasks/${id}/paper`);
    if (version !== state.previewRequest) return;
    state.preview = paper;
    $("#preview-title").textContent = paper.title;
    $("#preview-subtitle").textContent = `${paper.questions.length} 题 · 截止 ${dateLabel(paper.task.endTime)}${paper.imported ? " · 已导入自定义答案" : ""}`;
    $("#preview-content").innerHTML = paperHtml(paper);
    $("#preview-run").disabled = active() || !runnable(paper.task);
    $("#preview-run").textContent = complete(paper.task) ? "已完成" : paper.last ? "完成剩余步骤" : "执行此任务";
    $("#download-template").disabled = false;
    $("#import-button").disabled = active() || Boolean(paper.last);
  } catch (error) {
    $("#preview-content").innerHTML = `<div class="empty">${escape(error.message)}</div>`;
  }
}

function updatePreviewTabs() {
  document.querySelectorAll("[data-preview]").forEach(button => {
    const selected = button.dataset.preview === state.previewTab;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-selected", String(selected));
  });
}

async function previewTab(tab) {
  if (!state.preview) return;
  state.previewTab = tab;
  updatePreviewTabs();
  if (tab === "paper") {
    $("#preview-content").innerHTML = paperHtml(state.preview);
    return;
  }
  const id = state.preview.task.id;
  const version = state.previewRequest;
  $("#preview-content").innerHTML = '<div class="empty"><span class="loader"></span>正在读取精听练习</div>';
  try {
    const deep = state.preview.deep || await api(`/tasks/${id}/deep`);
    if (version !== state.previewRequest || state.previewTab !== "deep") return;
    state.preview.deep = deep;
    $("#preview-content").innerHTML = deepHtml(deep);
  } catch (error) {
    if (version === state.previewRequest && state.previewTab === "deep") {
      $("#preview-content").innerHTML = `<div class="empty">${escape(error.message)}</div>`;
    }
  }
}

function downloadTemplate() {
  if (!state.preview) return;
  const content = {
    taskId: state.preview.task.id,
    answers: state.preview.questions.map(item => ({ qNo: item.qNo, answer: "" })),
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(content, null, 2)], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `听力答案-${content.taskId}.json`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importAnswers(file) {
  if (!file || !state.preview) return;
  if (file.size > 256 * 1024) throw new Error("答案文件不能大于 256 KB");
  let input;
  try { input = JSON.parse(await file.text()); } catch { throw new Error("请选择有效的 JSON 答案文件"); }
  const result = await api(`/tasks/${state.preview.task.id}/import`, { method: "POST", body: input });
  state.preview.imported = true;
  $("#preview-subtitle").textContent = `已导入 ${result.count} 题：${result.letters.join(" ")}`;
}

async function startLogin() {
  if (state.loginStarting) return;
  state.loginStarting = true;
  $("#qr-refresh").disabled = true;
  $("#qr-image").hidden = true;
  $("#qr-loader").hidden = false;
  $("#login-status").textContent = "正在准备二维码";
  try {
    await api("/login", { method: "POST", body: {} });
    state.loginPolling = true;
  } catch (error) {
    state.loginPolling = false;
    $("#qr-loader").hidden = true;
    $("#login-status").textContent = error.message;
    throw error;
  } finally {
    state.loginStarting = false;
    $("#qr-refresh").disabled = false;
    $("#qr-refresh").textContent = "刷新二维码";
  }
}

async function pollLogin() {
  const login = await api("/login");
  if (!login) return;
  $("#login-status").textContent = login.message;
  $("#qr-loader").hidden = login.qrReady || ["expired", "failed", "cancelled"].includes(login.status);
  if (login.qrReady) {
    const src = `/api/login/qr?id=${login.id}`;
    if ($("#qr-image").getAttribute("src") !== src) $("#qr-image").src = src;
    $("#qr-image").hidden = false;
  } else $("#qr-image").hidden = true;
  if (["student_session_verified", "tasks_read"].includes(login.status)) {
    state.loginPolling = false;
    await session();
    notice("登录成功，已读取你的班级任务");
  }
  if (["expired", "failed", "cancelled"].includes(login.status)) state.loginPolling = false;
  if (login.status === "expired") await startLogin();
}

async function poll() {
  if (state.pollBusy) return;
  state.pollBusy = true;
  try {
    if (state.loginPolling) await pollLogin();
    if (state.session) {
      const previous = state.job;
      state.job = await api("/jobs");
      state.jobReceivedAt = Date.now();
      renderJob();
      if (previous?.status !== state.job?.status || previous?.currentTaskId !== state.job?.currentTaskId) {
        await loadTasks();
      }
    }
  } catch (error) {
    notice(error.message, true);
  } finally { state.pollBusy = false; }
}

function safely(fn) {
  return (...args) => Promise.resolve().then(() => fn(...args)).catch(error => {
    notice(error.message, true);
    if ($("#confirm").open) {
      $("#confirm-description").textContent = error.message;
    } else if ($("#preview").open) {
      $("#preview-subtitle").textContent = error.message;
    }
  });
}

$("#refresh").addEventListener("click", safely(loadTasks));
$("#task-list").addEventListener("click", safely(event => {
  const detail = event.target.closest("[data-detail]");
  const run = event.target.closest("[data-run]");
  if (detail) return openPreview(Number(detail.dataset.detail));
  if (run) confirmRun([Number(run.dataset.run)]);
}));
$("#task-list").addEventListener("change", event => {
  const id = Number(event.target.dataset.select);
  if (!id) return;
  event.target.checked ? state.selected.add(id) : state.selected.delete(id);
  renderTasks();
});
$("#select-all").addEventListener("change", event => {
  for (const task of visibleTasks().filter(runnable)) {
    event.target.checked ? state.selected.add(task.id) : state.selected.delete(task.id);
  }
  renderTasks();
});
document.querySelectorAll("[data-filter]").forEach(button => button.addEventListener("click", () => {
  state.filter = button.dataset.filter;
  document.querySelectorAll("[data-filter]").forEach(tab => {
    const selected = tab === button;
    tab.classList.toggle("active", selected);
    tab.setAttribute("aria-selected", String(selected));
  });
  renderTasks();
}));
$("#run-selected").addEventListener("click", () => confirmRun([...state.selected]));
$("#run-all").addEventListener("click", () => confirmRun(state.tasks.filter(runnable).map(t => t.id)));
$("#confirm-close").addEventListener("click", () => $("#confirm").close());
$("#confirm-cancel").addEventListener("click", () => $("#confirm").close());
$("#confirm-start").addEventListener("click", safely(startJob));
document.querySelectorAll('input[name="execution-mode"]').forEach(input =>
  input.addEventListener("change", () => {
    state.executionMode = input.value;
    renderExecutionMode();
  }));
$("#stop").addEventListener("click", safely(async () => {
  state.job = await api("/jobs/stop", { method: "POST", body: {} });
  state.jobReceivedAt = Date.now();
  renderJob();
}));
$("#preview-close").addEventListener("click", () => $("#preview").close());
$("#preview").addEventListener("close", () => {
  ++state.previewRequest;
  $("#preview-content").querySelectorAll("audio").forEach(audio => audio.pause());
});
document.querySelectorAll("[data-preview]").forEach(button =>
  button.addEventListener("click", safely(() => previewTab(button.dataset.preview))));
$("#preview-run").addEventListener("click", () => {
  if (state.preview) confirmRun([state.preview.task.id]);
});
$("#download-template").addEventListener("click", downloadTemplate);
$("#import-button").addEventListener("click", () => $("#import-file").click());
$("#import-file").addEventListener("change", safely(async event => {
  try { await importAnswers(event.target.files[0]); } finally { event.target.value = ""; }
}));
$("#qr-refresh").addEventListener("click", safely(startLogin));
$("#logout").addEventListener("click", safely(async () => {
  await api("/logout", { method: "POST", body: {} });
  state.selected.clear();
  state.job = null;
  state.tasks = [];
  await session();
}));
setInterval(tick, 1000);
setInterval(poll, 2500);
safely(session)();
