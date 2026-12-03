#!/usr/bin/env node
/**
 * Zero-dependency MCP App + stdio <-> Streamable HTTP bridge for AIyting.
 *
 * Features:
 *   1. Native Antigravity MCP App sidebar ("AIyting") & aux-pane entrypoints.
 *   2. Direct account + password sign-in via POST /api/auth/plugin/password-login
 *      (passwords are never stored locally; only the issued scoped credential is saved).
 *   3. Local credential store (~/.aiyting/credentials.json, 0600) with AIYTING_API_KEY env fallback.
 *   4. Full Streamable HTTP JSON-RPC 2.0 proxy (JSON + SSE) to https://aiyting.com/api/mcp.
 */

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { buildFastToolDefinitions, createFastWorkflow } from "./fast-workflow.mjs";

const BRIDGE_VERSION = "1.7.0";
const DEFAULT_ENDPOINT = "https://aiyting.com/api/mcp";
const DEFAULT_PROTOCOL_VERSION = "2025-11-25";
const REQUEST_TIMEOUT_MS = 135_000;
const AUTH_TIMEOUT_MS = 15_000;
const USER_AGENT = `aiyting-agent-plugin/${BRIDGE_VERSION}`;
const CLIENT_ID = "aiyting-agent-plugin";
const STUDIO_UI_URI = "ui://aiyting/studio.html";
const STUDIO_UI_MIME = "text/html;profile=mcp-app";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(SCRIPT_DIR, "..");
const DEFAULT_UI_HTML_PATH = path.join(PLUGIN_ROOT, "ui", "studio.html");

function resolveEndpoint() {
  const raw = (process.env.AIYTING_MCP_URL || DEFAULT_ENDPOINT).trim();
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Invalid AIYTING_MCP_URL.");
  }
  const isLocal =
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]");
  if (parsed.protocol !== "https:" && !isLocal) {
    throw new Error("AIYTING_MCP_URL must use HTTPS (except localhost for development).");
  }
  return parsed.toString();
}

function getOrigin(endpoint) {
  return new URL(endpoint).origin;
}

function getCredentialsPath() {
  const home = process.env.AIYTING_HOME || homedir();
  return path.join(home, ".aiyting", "credentials.json");
}

function normalizeToken(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/^Bearer\s+/i, "").trim();
}

function readStoredCredential() {
  const credPath = getCredentialsPath();
  if (!existsSync(credPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(credPath, "utf8"));
    const token = normalizeToken(parsed?.apiKey || parsed?.token);
    if (!token) return null;
    return {
      token,
      source: typeof parsed?.source === "string" ? parsed.source : "file",
    };
  } catch {
    return null;
  }
}

function saveStoredCredential(token, endpoint, source = "password-login") {
  const credPath = getCredentialsPath();
  mkdirSync(path.dirname(credPath), { recursive: true, mode: 0o700 });
  const payload = JSON.stringify(
    {
      version: 1,
      endpoint,
      apiKey: normalizeToken(token),
      source,
      updatedAt: new Date().toISOString(),
    },
    null,
    2,
  );
  writeFileSync(credPath, payload + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(credPath, 0o600);
  } catch {
    // Windows ignores POSIX chmod; best effort.
  }
}

function clearStoredCredential() {
  const credPath = getCredentialsPath();
  if (existsSync(credPath)) {
    rmSync(credPath, { force: true });
  }
}

function resolveAuth() {
  const stored = readStoredCredential();
  if (stored?.token) {
    return { token: stored.token, source: stored.source };
  }
  const fromEnv = normalizeToken(process.env.AIYTING_API_KEY);
  if (fromEnv) {
    return { token: fromEnv, source: "env" };
  }
  return { token: "", source: null };
}

function writeMessage(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function makeRpcError(id, code, message, data) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

function makeToolResult(data, textSummary, isError = false) {
  return {
    content: [{ type: "text", text: textSummary || JSON.stringify(data) }],
    structuredContent: data,
    ...(isError ? { isError: true } : {}),
  };
}

function parseSseFrames(text) {
  const messages = [];
  const blocks = text.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const raw = dataLines.join("\n").trim();
    if (!raw || raw === "[DONE]") continue;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) messages.push(...parsed);
      else messages.push(parsed);
    } catch {
      // Ignore non-JSON SSE comments.
    }
  }
  return messages;
}

function parseToolJsonText(rpcResult) {
  const content = rpcResult?.content;
  if (!Array.isArray(content)) return null;
  for (const item of content) {
    if (item && item.type === "text" && typeof item.text === "string") {
      try {
        return JSON.parse(item.text);
      } catch {
        // Not JSON text
      }
    }
  }
  return null;
}

function readUiHtml() {
  const htmlPath = process.env.AIYTING_APP_HTML ? path.resolve(process.env.AIYTING_APP_HTML) : DEFAULT_UI_HTML_PATH;
  if (!existsSync(htmlPath)) {
    throw new Error(`AIyting UI bundle missing at ${htmlPath}`);
  }
  return readFileSync(htmlPath, "utf8");
}

async function postAuthApi(origin, subPath, body, timeoutMs = AUTH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(new URL(`/api/auth/plugin/${subPath}`, origin), {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: `invalid_response_${response.status}` };
    }
    return { ok: response.ok, status: response.status, data };
  } finally {
    clearTimeout(timer);
  }
}

function buildLocalTools() {
  return [
    {
      name: "aiyting_studio",
      title: "AIyting",
      description:
        "打开 AIyting 侧边栏工作台：使用账号密码直接登录、查看点数余额与当前开放的生图/生视频模型目录。",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      _meta: {
        ui: { resourceUri: STUDIO_UI_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "global", title: "AIyting" },
            { type: "aux_pane", title: "AIyting" },
          ],
        },
      },
    },
    {
      name: "aiyting_app_status",
      title: "AIyting Status",
      description: "Internal app-only status check for AIyting Studio UI.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "aiyting_app_password_login",
      title: "Sign In With Password",
      description: "Internal app-only account + password sign-in for AIyting Studio UI.",
      inputSchema: {
        type: "object",
        properties: {
          account: { type: "string" },
          password: { type: "string" },
        },
        required: ["account", "password"],
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "aiyting_app_logout",
      title: "Sign Out AIyting",
      description: "Internal app-only sign-out for AIyting Studio UI.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "aiyting_app_models",
      title: "List AIyting Models for UI",
      description: "Internal app-only model directory fetch for AIyting Studio UI.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      _meta: { ui: { visibility: ["app"] } },
    },
  ];
}

const LOCAL_TOOL_NAMES = new Set(buildLocalTools().map((t) => t.name));
const FAST_TOOLS = buildFastToolDefinitions();
const FAST_TOOL_NAMES = new Set(FAST_TOOLS.map((t) => t.name));

function extractMinCredits(model) {
  const routes = Array.isArray(model?.routes) ? model.routes : [];
  let best = null;
  for (const r of routes) {
    for (const key of ["fromCredits", "minCredits", "startingCredits", "unitCredits", "credits"]) {
      const val = r?.[key];
      if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
        best = best === null ? val : Math.min(best, val);
      }
    }
  }
  return best;
}

async function runBridge() {
  const endpoint = resolveEndpoint();
  const origin = getOrigin(endpoint);
  let protocolVersion = DEFAULT_PROTOCOL_VERSION;
  let pending = 0;
  let stdinEnded = false;
  let cachedRemoteTools = [];

  const maybeExit = () => {
    if (stdinEnded && pending === 0) process.exit(0);
  };

  function getAccountCacheKey() {
    const token = resolveAuth().token;
    return token ? createHash("sha256").update(token).digest("hex").slice(0, 16) : "anon";
  }

  function notifyToolsChanged() {
    writeMessage({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  }

  function isRetryableRpcPayload(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    if (payload.method !== "tools/call") return true;
    const toolName = payload.params?.name;
    if (toolName === "aiyting_generate") {
      // Safe to retry only when an explicit client_request_id guarantees server idempotency
      return typeof payload.params?.arguments?.client_request_id === "string" && payload.params.arguments.client_request_id.trim().length > 0;
    }
    return true;
  }

  async function remoteRpc(payload, { timeoutMs = REQUEST_TIMEOUT_MS, tokenOverride } = {}) {
    const token = tokenOverride !== undefined ? normalizeToken(tokenOverride) : resolveAuth().token;
    if (!token) {
      return {
        ok: false,
        status: 401,
        errorCode: -32001,
        errorMessage: "尚未登录 AIyting 账号。请点击左侧边栏「AIyting」使用账号密码登录。",
      };
    }

    const maxAttempts = isRetryableRpcPayload(payload) ? 3 : 1;
    let lastResult = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${token}`,
            "MCP-Protocol-Version": protocolVersion,
            "User-Agent": USER_AGENT,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        const serverProto = response.headers.get("mcp-protocol-version");
        if (serverProto) protocolVersion = serverProto;

        if (response.status === 202 || response.status === 204) {
          return { ok: true, status: response.status, messages: [] };
        }

        if ((response.status === 502 || response.status === 503 || response.status === 504) && attempt < maxAttempts) {
          await response.text().catch(() => "");
          await new Promise((r) => setTimeout(r, 400 * attempt * attempt));
          continue;
        }

        const contentType = (response.headers.get("content-type") || "").toLowerCase();
        const text = await response.text();

        if (!text.trim()) {
          return response.ok
            ? { ok: true, status: response.status, messages: [] }
            : { ok: false, status: response.status, errorCode: -32000, errorMessage: `AIyting MCP HTTP ${response.status}` };
        }

        if (contentType.includes("text/event-stream")) {
          return { ok: response.ok, status: response.status, messages: parseSseFrames(text) };
        }

        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          return { ok: false, status: response.status, errorCode: -32000, errorMessage: `Unexpected response (HTTP ${response.status})` };
        }

        const messages = Array.isArray(parsed) ? parsed : [parsed];
        return { ok: response.ok, status: response.status, messages };
      } catch (error) {
        const isAbort = error && typeof error === "object" && error.name === "AbortError";
        lastResult = {
          ok: false,
          status: 0,
          errorCode: -32000,
          errorMessage: isAbort
            ? "AIyting 请求超时，请稍后重试。"
            : `网络连接异常：${error instanceof Error ? error.message : String(error)}`,
        };
        if (isAbort || attempt >= maxAttempts) {
          return lastResult;
        }
        await new Promise((r) => setTimeout(r, 400 * attempt * attempt));
      } finally {
        clearTimeout(timer);
      }
    }
    return lastResult || { ok: false, status: 0, errorCode: -32000, errorMessage: "网络连接异常，请稍后重试。" };
  }

  async function fetchRemoteTools() {
    const auth = resolveAuth();
    if (!auth.token) {
      cachedRemoteTools = [];
      return [];
    }
    const res = await remoteRpc({ jsonrpc: "2.0", id: "bridge-tools-list", method: "tools/list", params: {} }, { timeoutMs: 15_000 });
    const tools = res.messages?.[0]?.result?.tools;
    if (Array.isArray(tools)) {
      cachedRemoteTools = tools.filter((t) => t && typeof t.name === "string" && !LOCAL_TOOL_NAMES.has(t.name) && !FAST_TOOL_NAMES.has(t.name));
      return cachedRemoteTools;
    }
    return cachedRemoteTools;
  }

  const fastWorkflow = createFastWorkflow({
    remoteRpc,
    origin,
    getAccountCacheKey,
    makeToolResult,
  });

  async function getStatusSnapshot() {
    const auth = resolveAuth();
    if (!auth.token) {
      cachedRemoteTools = [];
      return {
        loggedIn: false,
        authSource: null,
        account: null,
        accountError: "",
        endpoint,
        remoteToolCount: 0,
      };
    }

    const res = await remoteRpc(
      {
        jsonrpc: "2.0",
        id: "bridge-balance",
        method: "tools/call",
        params: { name: "aiyting_get_balance", arguments: {} },
      },
      { timeoutMs: 15_000 },
    );

    const first = res.messages?.[0];
    if (res.status === 401 || first?.error?.code === -32001) {
      cachedRemoteTools = [];
      return {
        loggedIn: false,
        authSource: auth.source,
        account: null,
        accountError: "当前登录凭据已失效或已在官网撤销，请重新登录。",
        endpoint,
        remoteToolCount: 0,
      };
    }

    const parsed = parseToolJsonText(first?.result);
    const account = parsed
      ? {
          username: typeof parsed.username === "string" ? parsed.username : null,
          balanceCredits: typeof parsed.balanceCredits === "number" ? parsed.balanceCredits : null,
          dailyLimitCredits: typeof parsed.dailyLimitCredits === "number" ? parsed.dailyLimitCredits : null,
          todaySpentCredits: typeof parsed.todaySpentCredits === "number" ? parsed.todaySpentCredits : null,
        }
      : null;

    if (cachedRemoteTools.length === 0) {
      await fetchRemoteTools().catch(() => undefined);
    }

    return {
      loggedIn: true,
      authSource: auth.source,
      account,
      accountError: first?.result?.isError || !res.ok ? first?.error?.message || res.errorMessage || "暂时无法读取余额" : "",
      endpoint,
      remoteToolCount: cachedRemoteTools.length,
    };
  }

  async function handleLocalTool(name, args) {
    if (name === "aiyting_studio" || name === "aiyting_app_status") {
      const snapshot = await getStatusSnapshot();
      const summary = snapshot.loggedIn
        ? `AIyting 已连接${snapshot.account?.username ? `（@${snapshot.account.username}）` : ""}，当前可用点数：${snapshot.account?.balanceCredits ?? "未知"}。`
        : "AIyting 尚未登录。请点击左侧边栏「AIyting」面板，输入 AIyting 官网账号密码登录。";
      return makeToolResult(snapshot, summary);
    }

    if (name === "aiyting_app_password_login") {
      const account = typeof args?.account === "string" ? args.account.trim() : "";
      const password = typeof args?.password === "string" ? args.password : "";
      if (!account || !password) {
        return makeToolResult({ error: "请输入账号和密码。" }, "请输入账号和密码。", true);
      }
      if (password.length > 1024) {
        return makeToolResult({ error: "密码长度超出限制。" }, "密码长度超出限制。", true);
      }

      const res = await postAuthApi(origin, "password-login", {
        account,
        password,
        client_id: CLIENT_ID,
      });

      if (res.status === 404 || res.status === 405) {
        const msg = "主站尚未上线插件账号密码登录接口（/api/auth/plugin/password-login），请先在主站开通后再登录。";
        return makeToolResult({ error: msg }, msg, true);
      }

      const apiKey = typeof res.data?.api_key === "string" ? res.data.api_key.trim() : "";
      if (!res.ok || !apiKey) {
        const msg =
          typeof res.data?.message === "string" && res.data.message
            ? res.data.message
            : typeof res.data?.error === "string" && res.data.error
              ? res.data.error
              : res.status === 429
                ? "登录尝试过于频繁，请稍后再试。"
                : res.status === 401
                  ? "账号或密码错误，请检查后重试。"
                  : `登录失败（HTTP ${res.status || "网络错误"}）。`;
        return makeToolResult({ error: msg }, msg, true);
      }

      saveStoredCredential(apiKey, endpoint, "password-login");
      await fetchRemoteTools().catch(() => undefined);
      notifyToolsChanged();
      const status = await getStatusSnapshot();
      return makeToolResult({ ok: true, status, account: status.account }, "登录成功");
    }

    if (name === "aiyting_app_logout") {
      clearStoredCredential();
      cachedRemoteTools = [];
      notifyToolsChanged();
      const stillEnvLoggedIn = Boolean(normalizeToken(process.env.AIYTING_API_KEY));
      const status = await getStatusSnapshot();
      return makeToolResult({ ok: true, stillEnvLoggedIn, status }, "已退出登录");
    }

    if (name === "aiyting_app_models") {
      try {
        const specs = await fastWorkflow.fetchCompactSpecs({ media_type: "all" });
        const models = (specs?.models || []).map((m) => ({
          id: String(m.model_id || ""),
          name: String(m.name || m.model_id || ""),
          mediaType: m.type === "video" ? "video" : "image",
          routeCount: Number(m.routeCount) || 0,
          minCredits: typeof m.fromCredits === "number" ? m.fromCredits : null,
        }));
        return makeToolResult({ models }, `共读取 ${models.length} 个模型`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "读取模型列表失败";
        return makeToolResult({ models: [], error: msg }, msg);
      }
    }

    return makeToolResult({ error: `Unknown local tool: ${name}` }, `Unknown local tool: ${name}`, true);
  }

  async function handleSingleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return makeRpcError(msg?.id ?? null, -32600, 'Invalid Request: jsonrpc must be "2.0"');
    }
    const isNotification = !Object.prototype.hasOwnProperty.call(msg, "id");
    const id = msg.id;
    const method = msg.method;
    const params = msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params : {};

    if (isNotification) return null;

    if (method === "initialize") {
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      if (requested) protocolVersion = requested;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: protocolVersion || DEFAULT_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: true },
            resources: { listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: { name: "aiyting", title: "AIyting", version: BRIDGE_VERSION },
          instructions:
            "AIyting 插件已内置本地一步到位工具，禁止自己开终端写脚本算哈希/传图/下载/解析线路：① 查规格用 aiyting_model_specs({query})；② 本地传图+查余额+报价一步调 aiyting_quick_quote({model_id, prompt, local_images, ratio, resolution, count_per_route})；③ 用户确认报价后一步调 aiyting_run_quote({quote_id, output_dir}) 自动提交、等待并无损保存原图；未出完用 aiyting_save_results 续等落盘。未登录时引导用户点左侧边栏「AIyting」用官网账号密码登录。",
        },
      };
    }

    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };

    if (method === "resources/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: STUDIO_UI_URI,
              name: "AIyting Studio",
              description: "AIyting 账号密码登录、点数账本与开放模型目录工作台",
              mimeType: STUDIO_UI_MIME,
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        },
      };
    }

    if (method === "resources/read") {
      const uri = typeof params.uri === "string" ? params.uri : "";
      if (uri !== STUDIO_UI_URI) {
        return makeRpcError(id, -32602, `Unknown resource URI: ${uri}`);
      }
      try {
        const html = readUiHtml();
        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri: STUDIO_UI_URI,
                mimeType: STUDIO_UI_MIME,
                text: html,
                _meta: { ui: { prefersBorder: false } },
              },
            ],
          },
        };
      } catch (error) {
        return makeRpcError(id, -32603, error instanceof Error ? error.message : String(error));
      }
    }

    if (method === "tools/list") {
      const localTools = buildLocalTools();
      const remoteTools = await fetchRemoteTools().catch(() => []);
      const activeFastTools = resolveAuth().token ? FAST_TOOLS : [];
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: [...activeFastTools, ...localTools, ...remoteTools],
        },
      };
    }

    if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      const toolArgs = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
      if (LOCAL_TOOL_NAMES.has(toolName)) {
        try {
          return { jsonrpc: "2.0", id, result: await handleLocalTool(toolName, toolArgs) };
        } catch (error) {
          return {
            jsonrpc: "2.0",
            id,
            result: makeToolResult(
              { error: error instanceof Error ? error.message : String(error) },
              error instanceof Error ? error.message : String(error),
              true,
            ),
          };
        }
      }
      if (FAST_TOOL_NAMES.has(toolName)) {
        const progressToken = params?._meta?.progressToken;
        const emitProgress =
          progressToken !== undefined && progressToken !== null
            ? (progress, total, message) => {
                writeMessage({
                  jsonrpc: "2.0",
                  method: "notifications/progress",
                  params: {
                    progressToken,
                    progress,
                    ...(typeof total === "number" ? { total } : {}),
                    ...(typeof message === "string" && message ? { message } : {}),
                  },
                });
              }
            : null;
        try {
          return { jsonrpc: "2.0", id, result: await fastWorkflow.handleFastTool(toolName, toolArgs, { emitProgress }) };
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return {
            jsonrpc: "2.0",
            id,
            result: makeToolResult({ error: msg }, msg, true),
          };
        }
      }
      let forwardMsg = msg;
      if (toolName === "aiyting_list_media" && toolArgs.limit === undefined) {
        forwardMsg = {
          ...msg,
          params: {
            ...params,
            arguments: { ...toolArgs, limit: 10 },
          },
        };
      }
      const res = await remoteRpc(forwardMsg);
      const first = res.messages?.[0];
      if (first) {
        if (first.error && first.id == null) return { ...first, id };
        return first;
      }
      return makeRpcError(id, res.errorCode || -32000, res.errorMessage || "AIyting 服务调用失败");
    }

    if (method === "prompts/list") {
      const auth = resolveAuth();
      if (!auth.token) return { jsonrpc: "2.0", id, result: { prompts: [] } };
      const res = await remoteRpc(msg);
      return res.messages?.[0] || { jsonrpc: "2.0", id, result: { prompts: [] } };
    }

    const res = await remoteRpc(msg);
    const first = res.messages?.[0];
    if (first) {
      if (first.error && first.id == null) return { ...first, id };
      return first;
    }
    return makeRpcError(id, res.errorCode || -32601, res.errorMessage || `Method not found: ${method}`);
  }

  async function onLine(rawLine) {
    const line = rawLine.trim();
    if (!line) return;
    let payload;
    try {
      payload = JSON.parse(line);
    } catch {
      writeMessage(makeRpcError(null, -32700, "Parse error: invalid JSON on stdio"));
      return;
    }
    if (Array.isArray(payload)) {
      const results = [];
      for (const item of payload) {
        const reply = await handleSingleMessage(item);
        if (reply) results.push(reply);
      }
      if (results.length > 0) writeMessage(results);
      return;
    }
    const reply = await handleSingleMessage(payload);
    if (reply) writeMessage(reply);
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    pending += 1;
    onLine(line)
      .catch((err) => {
        process.stderr.write(`[aiyting-mcp-bridge] ${err instanceof Error ? err.message : String(err)}\n`);
      })
      .finally(() => {
        pending -= 1;
        maybeExit();
      });
  });

  rl.on("close", () => {
    stdinEnded = true;
    maybeExit();
  });
}

const cmd = process.argv[2];
if (cmd === "--help" || cmd === "-h") {
  process.stdout.write(
    [
      `AIyting MCP App & Bridge v${BRIDGE_VERSION}`,
      "Usage:",
      "  node scripts/mcp-bridge.mjs          Start MCP stdio server (with Antigravity sidebar UI)",
      "  node scripts/mcp-bridge.mjs logout   Remove local saved credential",
      "  node scripts/mcp-bridge.mjs status   Show whether local credential or env key is configured",
    ].join("\n") + "\n",
  );
  process.exit(0);
} else if (cmd === "logout") {
  clearStoredCredential();
  process.stdout.write("已清除本机保存的 AIyting 登录凭据。\n");
  process.exit(0);
} else if (cmd === "status") {
  const auth = resolveAuth();
  process.stdout.write(
    JSON.stringify({ loggedIn: Boolean(auth.token), source: auth.source, credentialsPath: getCredentialsPath() }, null, 2) + "\n",
  );
  process.exit(0);
} else {
  runBridge().catch((err) => {
    process.stderr.write(`[aiyting-mcp-bridge] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
