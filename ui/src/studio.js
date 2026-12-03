import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const app = new App({ name: "AIyting Studio", version: "1.3.0" }, {});

const state = {
  loading: true,
  busy: false,
  loggedIn: false,
  authSource: null,
  account: null,
  accountError: "",
  endpoint: "https://aiyting.com/api/mcp",
  remoteToolCount: 0,
  models: null, // { loading, error, filter, query, items }
  notice: null, // { kind: "ok" | "err" | "info", text: string }
  canSendMessage: false,
  form: {
    account: "",
    password: "",
    showPassword: false,
  },
  switchMode: false,
};

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatCredits(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return Number.isInteger(value) ? value.toLocaleString("zh-CN") : value.toFixed(2).replace(/\.?0+$/, "");
}

function formatYuan(credits) {
  if (typeof credits !== "number" || !Number.isFinite(credits)) return "";
  return `≈ ¥${(credits / 100).toFixed(2)}`;
}

function parseToolPayload(result) {
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent;
  }
  const text = (result.content || [])
    .filter((item) => item && item.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n")
    .trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text };
  }
}

function applySnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return;
  state.loading = false;
  if (typeof snapshot.loggedIn === "boolean") state.loggedIn = snapshot.loggedIn;
  if ("authSource" in snapshot) state.authSource = snapshot.authSource || null;
  if ("account" in snapshot) state.account = snapshot.account || null;
  if ("accountError" in snapshot) state.accountError = snapshot.accountError || "";
  if ("endpoint" in snapshot && snapshot.endpoint) state.endpoint = snapshot.endpoint;
  if (typeof snapshot.remoteToolCount === "number") state.remoteToolCount = snapshot.remoteToolCount;
  if (state.loggedIn) {
    state.switchMode = false;
    state.form.password = "";
  }
  render();
  if (state.loggedIn && !state.models) {
    void loadModels();
  }
}

async function callAppTool(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  const data = parseToolPayload(res);
  if (res.isError) {
    throw new Error(data?.error || data?.message || `调用 ${name} 失败`);
  }
  return data;
}

async function openExternal(url) {
  if (!url) return;
  try {
    const res = await app.openLink({ url });
    if (res && res.isError) {
      state.notice = { kind: "info", text: `未能自动打开浏览器，请手动访问：${url}` };
      render();
    }
  } catch {
    state.notice = { kind: "info", text: `未能自动打开浏览器，请手动访问：${url}` };
    render();
  }
}

async function refreshStatus({ silent = false } = {}) {
  if (!silent) {
    state.busy = true;
    state.notice = null;
    render();
  }
  try {
    const data = await callAppTool("aiyting_app_status");
    applySnapshot(data);
  } catch (error) {
    state.loading = false;
    state.notice = { kind: "err", text: error instanceof Error ? error.message : String(error) };
  } finally {
    state.busy = false;
    render();
  }
}

async function loadModels() {
  state.models = {
    loading: true,
    error: "",
    filter: state.models?.filter || "all",
    query: state.models?.query || "",
    items: state.models?.items || [],
  };
  render();
  try {
    const data = await callAppTool("aiyting_app_models");
    state.models = {
      loading: false,
      error: data?.error || "",
      filter: state.models?.filter || "all",
      query: state.models?.query || "",
      items: Array.isArray(data?.models) ? data.models : [],
    };
  } catch (error) {
    state.models = {
      loading: false,
      error: error instanceof Error ? error.message : String(error),
      filter: state.models?.filter || "all",
      query: state.models?.query || "",
      items: [],
    };
  }
  render();
}

async function submitPasswordLogin() {
  const account = state.form.account.trim();
  const password = state.form.password;
  if (!account) {
    state.notice = { kind: "err", text: "请输入 AIyting 账号（邮箱或用户名）。" };
    render();
    return;
  }
  if (!password) {
    state.notice = { kind: "err", text: "请输入登录密码。" };
    render();
    return;
  }

  state.busy = true;
  state.notice = null;
  render();
  try {
    const data = await callAppTool("aiyting_app_password_login", { account, password });
    state.form.password = "";
    state.models = null;
    state.switchMode = false;
    state.notice = { kind: "ok", text: "登录成功，AIyting 全部生图与生视频工具已就绪。" };
    applySnapshot(data?.status || { loggedIn: true, account: data?.account });
  } catch (error) {
    state.notice = { kind: "err", text: error instanceof Error ? error.message : String(error) };
  } finally {
    state.busy = false;
    render();
  }
}

async function logout() {
  state.busy = true;
  state.notice = null;
  render();
  try {
    const data = await callAppTool("aiyting_app_logout");
    state.models = null;
    state.switchMode = false;
    state.form.password = "";
    state.notice = {
      kind: "info",
      text: data?.stillEnvLoggedIn
        ? "已清除本机登录凭据，但系统环境变量 AIYTING_API_KEY 仍在生效。"
        : "已退出 AIyting 账号。",
    };
    applySnapshot(data?.status || { loggedIn: Boolean(data?.stillEnvLoggedIn), account: null });
  } catch (error) {
    state.notice = { kind: "err", text: error instanceof Error ? error.message : String(error) };
  } finally {
    state.busy = false;
    render();
  }
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    state.notice = { kind: "ok", text: `已复制${label}` };
  } catch {
    state.notice = { kind: "info", text };
  }
  render();
}

async function triggerPrompt(promptText) {
  if (state.canSendMessage) {
    try {
      await app.sendMessage({
        role: "user",
        content: [{ type: "text", text: promptText }],
      });
      state.notice = { kind: "ok", text: "已发送到当前对话。" };
      render();
      return;
    } catch {
      // Fallback to copy
    }
  }
  await copyText(promptText, "提示词，粘贴到任意对话即可使用");
}

const EYE_OPEN = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`;
const EYE_OFF = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c6.5 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3.5 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>`;

function renderTopbar() {
  const badgeClass = state.loggedIn && !state.switchMode ? "ok" : "muted";
  const badgeText = state.loggedIn && !state.switchMode ? "已连接" : "未登录";
  return `
    <header class="masthead">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">${window.__AIYTING_LOGO_SVG__ || "AI"}</div>
        <span class="brand-name">AIyting</span>
        <span class="brand-tag">Studio</span>
      </div>
      <nav class="nav-actions">
        <button class="link-btn" data-action="open-url" data-url="https://aiyting.com/pricing">价目表</button>
        <button class="link-btn" data-action="open-url" data-url="https://aiyting.com/home">官网工作台</button>
        <span class="pill ${badgeClass}"><span class="pill-dot"></span>${badgeText}</span>
      </nav>
    </header>
  `;
}

function renderAuthStage() {
  return `
    <main class="auth-stage">
      <div class="editorial-col">
        <div class="eyebrow">AIYTING MULTIMODAL STUDIO</div>
        <h1 class="hero-title">
          在对话里直接调度<br />
          <span class="accent-text">旗舰生图与商业视频</span>
        </h1>
        <p class="hero-copy">
          一站连接 GPT Image、Gemini、Seedream、可灵、Seedance 与 Veo。内置电商精修预设、实时预报价护栏与 R2 原图无损直传。
        </p>

        <div class="spec-list">
          <div class="spec-row">
            <span class="spec-num">01</span>
            <div class="spec-body">
              <strong>先报价，确认后再扣点</strong>
              <span>每次生成前 0 扣费算清点数，上游技术失败自动原路退点。</span>
            </div>
          </div>
          <div class="spec-row">
            <span class="spec-num">02</span>
            <div class="spec-body">
              <strong>电商与商业精修同源预设</strong>
              <span>纯白底主图、局部遮罩重绘、去文字水印、AI 抠图与 4K 高清直出。</span>
            </div>
          </div>
          <div class="spec-row">
            <span class="spec-num">03</span>
            <div class="spec-body">
              <strong>服务端云端执行与风控</strong>
              <span>模型路由、计费账本与预设全部云端热更新，本地零 GPU 依赖。</span>
            </div>
          </div>
        </div>
      </div>

      <section class="auth-panel" aria-label="AIyting 账号登录">
        <div class="panel-head">
          <h2>${state.switchMode ? "切换 AIyting 账号" : "登录 AIyting 账号"}</h2>
          <p>输入官网账号密码，直接同步余额与 16 项云端能力</p>
        </div>

        ${state.notice ? `<div class="notice ${esc(state.notice.kind)}">${esc(state.notice.text)}</div>` : ""}

        <form id="login-form" class="auth-form" autocomplete="on">
          <label class="field">
            <span class="field-label">邮箱或用户名</span>
            <input
              id="input-account"
              class="input"
              type="text"
              name="username"
              autocomplete="username"
              placeholder="请输入注册邮箱或用户名"
              value="${esc(state.form.account)}"
              ${state.busy ? "disabled" : ""}
              required
            />
          </label>

          <label class="field">
            <div class="field-label-row">
              <span class="field-label">登录密码</span>
              <button type="button" class="inline-link" data-action="open-url" data-url="https://aiyting.com/forgot-password">忘记密码？</button>
            </div>
            <div class="input-wrap">
              <input
                id="input-password"
                class="input has-icon"
                type="${state.form.showPassword ? "text" : "password"}"
                name="password"
                autocomplete="current-password"
                placeholder="请输入登录密码"
                value="${esc(state.form.password)}"
                ${state.busy ? "disabled" : ""}
                required
              />
              <button
                type="button"
                class="icon-btn"
                data-action="toggle-password"
                aria-label="${state.form.showPassword ? "隐藏密码" : "显示密码"}"
              >${state.form.showPassword ? EYE_OFF : EYE_OPEN}</button>
            </div>
          </label>

          <button class="btn primary full" type="submit" ${state.busy ? "disabled" : ""}>
            ${state.busy ? "正在验证登录…" : "立即登录"}
          </button>

          ${
            state.switchMode
              ? `<button class="btn ghost full" type="button" data-action="cancel-switch">返回当前账号</button>`
              : ""
          }
        </form>

        <div class="panel-footer">
          <span>还没有 AIyting 账号？</span>
          <button type="button" class="inline-link strong" data-action="open-url" data-url="https://aiyting.com/register">前往官网注册 ↗</button>
        </div>
        <div class="security-note">
          密码仅通过 HTTPS 直连 <code>aiyting.com</code> 验证，绝不在本机明文保存。
        </div>
      </section>
    </main>
  `;
}

function renderWorkspace() {
  const acct = state.account;
  const credits = acct?.balanceCredits;
  const todaySpent = acct?.todaySpentCredits;
  const dailyLimit = acct?.dailyLimitCredits;
  const sourceLabel =
    state.authSource === "env"
      ? "环境变量"
      : state.authSource === "password-login"
        ? "账号密码登录"
        : "本机安全凭据";

  const m = state.models;
  const filter = m?.filter || "all";
  const query = (m?.query || "").trim().toLowerCase();
  const allItems = m?.items || [];
  const filtered = allItems.filter((item) => {
    if (filter !== "all" && item.mediaType !== filter) return false;
    if (query && !`${item.name} ${item.id}`.toLowerCase().includes(query)) return false;
    return true;
  });

  const presets = [
    {
      title: "电商纯白底主图",
      desc: "保留商品纹理与印刷文字，三点棚拍布光",
      prompt: "把我的本地产品图做成电商纯白底主图，先用 aiyting_estimate_cost 报价等我确认再生成",
    },
    {
      title: "商品图转带货短视频",
      desc: "Seedance / Kling 5 秒竖屏商业运镜",
      prompt: "用 Seedance 或 Kling 把这张商品图转成 5 秒 9:16 带货短视频，先报价给我选线路",
    },
    {
      title: "高清 4K 放大与去字",
      desc: "一键清除文字水印并无损拉高清晰度",
      prompt: "先去除这张图上的文字水印，再做 4K 高清放大，先算好总点数告诉我",
    },
    {
      title: "查看全部主力模型报价",
      desc: "快速对比 GPT Image / Gemini / 可灵起价",
      prompt: "帮我调用 AIyting 列出当前主力生图和生视频模型及参考单价",
    },
  ];

  let modelsBody = "";
  if (!m || m.loading) {
    modelsBody = `<div class="empty">正在同步云端开放模型目录…</div>`;
  } else if (m.error) {
    modelsBody = `<div class="notice err">${esc(m.error)}</div>`;
  } else if (filtered.length === 0) {
    modelsBody = `<div class="empty">没有匹配的模型。</div>`;
  } else {
    modelsBody = `<div class="model-grid">${filtered
      .slice(0, 36)
      .map(
        (item) => `
        <div class="model-tile">
          <div class="model-top">
            <span class="kind-dot ${item.mediaType === "video" ? "video" : "image"}"></span>
            <strong class="model-name" title="${esc(item.name || item.id)}">${esc(item.name || item.id)}</strong>
          </div>
          <div class="model-bottom">
            <span class="model-meta">${item.mediaType === "video" ? "视频" : "图片"} · ${item.routeCount || 1} 条线路</span>
            <span class="model-price">${item.minCredits != null ? `${esc(formatCredits(item.minCredits))} 点起` : "实时计价"}</span>
          </div>
        </div>`,
      )
      .join("")}</div>`;
  }

  return `
    <main class="workspace">
      ${state.notice ? `<div class="notice ${esc(state.notice.kind)}">${esc(state.notice.text)}</div>` : ""}
      ${state.accountError ? `<div class="notice err">${esc(state.accountError)}</div>` : ""}

      <div class="overview-grid">
        <section class="surface ledger-card">
          <div class="ledger-head">
            <div>
              <div class="eyebrow small">ACCOUNT LEDGER</div>
              <div class="account-title">${acct?.username ? `@${esc(acct.username)}` : "AIyting 账号已连接"}</div>
              <div class="meta-line">${esc(sourceLabel)} · ${state.remoteToolCount || 16} 项云端能力在线</div>
            </div>
            <div class="compact-actions">
              <button class="btn subtle sm" data-action="refresh" ${state.busy ? "disabled" : ""}>刷新</button>
              <button class="btn subtle sm" data-action="enter-switch">切换账号</button>
              <button class="btn ghost sm" data-action="logout" ${state.busy ? "disabled" : ""}>退出</button>
            </div>
          </div>

          <div class="ledger-metrics">
            <div class="metric-primary">
              <span class="metric-label">可用点数</span>
              <div class="metric-value-row">
                <span class="metric-value">${esc(formatCredits(credits))}</span>
                <span class="metric-unit">点</span>
              </div>
              <span class="metric-sub">${esc(formatYuan(credits)) || "基础比例 1 元 = 100 点"}</span>
            </div>
            <div class="metric-secondary">
              <span class="metric-label">今日已消耗</span>
              <div class="metric-value-sm">${esc(formatCredits(todaySpent))} 点</div>
              <span class="metric-sub">${dailyLimit != null ? `单日上限 ${esc(formatCredits(dailyLimit))} 点` : "当前设备未设单日上限"}</span>
            </div>
          </div>

          <div class="ledger-footer">
            <button class="btn primary sm" data-action="open-url" data-url="https://aiyting.com/recharge?client=agent-plugin">前往官网充值</button>
            <button class="btn subtle sm" data-action="open-url" data-url="https://aiyting.com/home?view=apiKeys">管理授权设备</button>
          </div>
        </section>

        <section class="surface presets-card">
          <div class="section-head">
            <div>
              <div class="eyebrow small">QUICK WORKFLOWS</div>
              <h3>常用商业指令</h3>
            </div>
            <span class="hint-text">${state.canSendMessage ? "点击直发当前对话" : "点击复制提示词"}</span>
          </div>
          <div class="preset-list">
            ${presets
              .map(
                (p) => `
                <button class="preset-item" data-action="prompt" data-prompt="${esc(p.prompt)}">
                  <div class="preset-title">${esc(p.title)}</div>
                  <div class="preset-desc">${esc(p.desc)}</div>
                </button>`,
              )
              .join("")}
          </div>
        </section>
      </div>

      <section class="surface catalog-card">
        <div class="section-head wrap">
          <div>
            <div class="eyebrow small">LIVE CATALOG</div>
            <h3>当前开放模型（${allItems.length}）</h3>
          </div>
          <div class="catalog-controls">
            <input
              id="model-search"
              class="search-input"
              type="search"
              placeholder="筛选模型…"
              value="${esc(m?.query || "")}"
            />
            <div class="segmented">
              <button class="seg-btn ${filter === "all" ? "active" : ""}" data-action="filter" data-filter="all">全部</button>
              <button class="seg-btn ${filter === "image" ? "active" : ""}" data-action="filter" data-filter="image">生图</button>
              <button class="seg-btn ${filter === "video" ? "active" : ""}" data-action="filter" data-filter="video">生视频</button>
            </div>
          </div>
        </div>
        ${modelsBody}
      </section>
    </main>
  `;
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;

  const activeElId = document.activeElement?.id || "";
  const selStart = document.activeElement?.selectionStart;

  const body = state.loading
    ? `<main class="loading-stage"><div class="loading-pill">正在连接 AIyting Studio…</div></main>`
    : state.loggedIn && !state.switchMode
      ? renderWorkspace()
      : renderAuthStage();

  root.innerHTML = `<div class="page">${renderTopbar()}${body}</div>`;

  if (activeElId) {
    const el = document.getElementById(activeElId);
    if (el && typeof el.focus === "function") {
      el.focus();
      if (typeof selStart === "number" && typeof el.setSelectionRange === "function") {
        try {
          el.setSelectionRange(selStart, selStart);
        } catch {
          // Ignore non-selectable input types
        }
      }
    }
  }
}

document.addEventListener("input", (event) => {
  const el = event.target;
  if (!(el instanceof HTMLInputElement)) return;
  if (el.id === "input-account") state.form.account = el.value;
  else if (el.id === "input-password") state.form.password = el.value;
  else if (el.id === "model-search" && state.models) {
    state.models.query = el.value;
    render();
  }
});

document.addEventListener("submit", (event) => {
  if (event.target instanceof HTMLFormElement && event.target.id === "login-form") {
    event.preventDefault();
    void submitPasswordLogin();
  }
});

document.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target.closest("[data-action]") : null;
  if (!target) return;
  const action = target.getAttribute("data-action");
  if (action === "toggle-password") {
    state.form.showPassword = !state.form.showPassword;
    render();
  } else if (action === "enter-switch") {
    state.switchMode = true;
    state.notice = null;
    render();
  } else if (action === "cancel-switch") {
    state.switchMode = false;
    state.form.password = "";
    state.notice = null;
    render();
  } else if (action === "refresh") {
    state.models = null;
    void refreshStatus();
  } else if (action === "logout") {
    void logout();
  } else if (action === "open-url") {
    void openExternal(target.getAttribute("data-url") || "");
  } else if (action === "filter" && state.models) {
    state.models.filter = target.getAttribute("data-filter") || "all";
    render();
  } else if (action === "prompt") {
    void triggerPrompt(target.getAttribute("data-prompt") || "");
  }
});

function applyHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

app.ontoolresult = (result) => {
  const payload = parseToolPayload(result);
  if (payload) applySnapshot(payload);
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

async function boot() {
  render();
  try {
    await app.connect();
    applyHostContext(app.getHostContext());
    const caps = app.getHostCapabilities() || {};
    state.canSendMessage = Boolean(caps.message);
    if (state.loading) {
      await refreshStatus({ silent: true });
    }
  } catch (error) {
    state.loading = false;
    state.notice = { kind: "err", text: `界面初始化失败：${error instanceof Error ? error.message : String(error)}` };
    render();
  }
}

void boot();
