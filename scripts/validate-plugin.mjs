#!/usr/bin/env node
/**
 * Validates multi-client plugin manifests, UI bundle, scripts, and executes
 * an end-to-end loopback test of the MCP App sidebar & password login flow.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readJson(relPath) {
  const full = path.join(ROOT, relPath);
  assert.ok(existsSync(full), `Missing file: ${relPath}`);
  return JSON.parse(readFileSync(full, "utf8"));
}

function assertFile(relPath) {
  const full = path.join(ROOT, relPath);
  assert.ok(existsSync(full), `Referenced path does not exist: ${relPath}`);
}

function checkManifests() {
  const rootPlugin = readJson("plugin.json");
  const allowedRootKeys = new Set([
    "$schema",
    "name",
    "version",
    "description",
    "author",
    "homepage",
    "repository",
    "license",
    "keywords",
    "extensions",
  ]);
  for (const key of Object.keys(rootPlugin)) {
    assert.ok(allowedRootKeys.has(key), `plugin.json has disallowed Agent Plugins 1.0.0 key: ${key}`);
  }
  assert.equal(rootPlugin.$schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
  assert.equal(rootPlugin.name, "aiyting");
  assertFile(rootPlugin.extensions?.["com.openai"]?.presentation?.icon);

  const rootMcp = readJson("mcp.json");
  assert.equal(rootMcp.$schema, "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json");
  assert.equal(rootMcp.mcpServers?.aiyting?.type, "stdio");
  assertFile(rootMcp.mcpServers.aiyting.args[0]);

  const agyPlugin = readJson(".antigravity-plugin/plugin.json");
  assert.equal(agyPlugin.name, "aiyting");
  assertFile(agyPlugin.logo);
  assert.ok(Array.isArray(agyPlugin.suggestedPrompts) && agyPlugin.suggestedPrompts.length <= 3);
  const agyMcp = readJson("mcp_config.json");
  assert.equal(agyMcp.mcpServers?.aiyting?.command, "node");
  assertFile(agyMcp.mcpServers.aiyting.args[0]);
  assertFile("rules/AGENTS.md");
  const agyRules = readFileSync(path.join(ROOT, "rules/AGENTS.md"), "utf8");
  assert.ok(!agyRules.startsWith("---"), "Antigravity rules/AGENTS.md must not have YAML frontmatter");

  const claudePlugin = readJson(".claude-plugin/plugin.json");
  assert.equal(claudePlugin.name, "aiyting");
  const claudeMarket = readJson(".claude-plugin/marketplace.json");
  assert.equal(claudeMarket.plugins?.[0]?.source, "./");
  const claudeMcp = readJson(".mcp.json");
  assert.equal(claudeMcp.mcpServers?.aiyting?.type, "http");
  assert.equal(claudeMcp.mcpServers?.aiyting?.url, "https://aiyting.com/api/mcp");
  assert.match(claudeMcp.mcpServers?.aiyting?.headers?.Authorization || "", /\$\{AIYTING_API_KEY\}/);

  const cursorPlugin = readJson(".cursor-plugin/plugin.json");
  assert.equal(cursorPlugin.name, "aiyting");
  assertFile(cursorPlugin.logo);
  assertFile(cursorPlugin.mcpServers);
  assertFile(cursorPlugin.rules);
  assertFile(cursorPlugin.skills);
  const cursorMcp = readJson(".cursor-plugin/mcp.json");
  assert.equal(cursorMcp.mcpServers?.aiyting?.url, "https://aiyting.com/api/mcp");
  assert.match(cursorMcp.mcpServers?.aiyting?.headers?.Authorization || "", /\$\{env:AIYTING_API_KEY\}/);
  assertFile(".cursor-plugin/rules/aiyting.mdc");

  const registry = readJson("server.json");
  assert.equal(registry.remotes?.[0]?.url, "https://aiyting.com/api/mcp");
  const glama = readJson("glama.json");
  assert.ok(Array.isArray(glama.maintainers) && glama.maintainers.length > 0);

  assertFile("ui/studio.html");
  const uiSize = statSync(path.join(ROOT, "ui/studio.html")).size;
  assert.ok(uiSize > 1000 && uiSize < 10 * 1024 * 1024, `Unexpected ui/studio.html size: ${uiSize}`);
  assertFile("skills/aiyting-studio/SKILL.md");
  assertFile("skills/aiyting-studio/scripts/r2-media.mjs");
  assertFile("assets/logo.svg");
  assertFile("examples/mcp.json");
  assertFile("examples/codex-config.toml");
  assertFile("examples/antigravity-mcp.json");

  execFileSync(process.execPath, ["--check", path.join(ROOT, "scripts/mcp-bridge.mjs")]);
  execFileSync(process.execPath, ["--check", path.join(ROOT, "skills/aiyting-studio/scripts/r2-media.mjs")]);
}

function startInteractiveBridge(env) {
  const child = spawn(process.execPath, [path.join(ROOT, "scripts/mcp-bridge.mjs")], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const queue = [];
  const waiters = [];
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else queue.push(msg);
    }
  });
  const nextMessage = (timeoutMs = 5000) =>
    new Promise((resolve, reject) => {
      if (queue.length > 0) return resolve(queue.shift());
      const timer = setTimeout(() => reject(new Error("Timed out waiting for bridge message")), timeoutMs);
      waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  const request = async (msg) => {
    child.stdin.write(JSON.stringify(msg) + "\n");
    while (true) {
      const reply = await nextMessage();
      if (reply.id === msg.id) return reply;
    }
  };
  return { child, request };
}

async function testBridgeAndR2() {
  const inspectRaw = execFileSync(
    process.execPath,
    [path.join(ROOT, "skills/aiyting-studio/scripts/r2-media.mjs"), "inspect", path.join(ROOT, "assets/logo.svg")],
    { encoding: "utf8" },
  );
  const inspected = JSON.parse(inspectRaw);
  assert.equal(inspected.files.length, 1);
  assert.match(inspected.files[0].sha256, /^[0-9a-f]{64}$/);

  const tempHome = mkdtempSync(path.join(os.tmpdir(), "aiyting-plugin-test-"));

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const data = body ? JSON.parse(body) : {};
      if (req.url === "/api/auth/plugin/password-login") {
        if (data.account === "demo@aiyting.com" && data.password === "secret123") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, api_key: "sk_live_mock_token_999" }));
        } else {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: false, error: "账号或密码错误" }));
        }
        return;
      }
      if (req.url === "/api/mcp") {
        assert.equal(req.headers.authorization, "Bearer sk_live_mock_token_999");
        if (data.method === "tools/list") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: data.id,
              result: {
                tools: [
                  { name: "aiyting_get_balance", description: "Balance", inputSchema: { type: "object" } },
                  { name: "aiyting_estimate_cost", description: "Quote", inputSchema: { type: "object" } },
                ],
              },
            }),
          );
          return;
        }
        if (data.method === "tools/call" && data.params?.name === "aiyting_get_balance") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: data.id,
              result: {
                content: [{ type: "text", text: JSON.stringify({ username: "tester", balanceCredits: 1250 }) }],
              },
            }),
          );
          return;
        }
        if (data.method === "tools/call" && data.params?.name === "aiyting_list_models") {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: data.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      models: [
                        { modelId: "gpt-image-1", displayName: "GPT Image 1", type: "image", routeCount: 2, routes: [{ fromCredits: 12 }] },
                      ],
                    }),
                  },
                ],
              },
            })}\n\n`,
          );
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const bridge = startInteractiveBridge({
      AIYTING_API_KEY: "",
      AIYTING_HOME: tempHome,
      AIYTING_MCP_URL: `http://127.0.0.1:${port}/api/mcp`,
    });

    const init = await bridge.request({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
    assert.equal(init.result?.capabilities?.tools?.listChanged, true);
    assert.ok(init.result?.capabilities?.resources);

    const resRead = await bridge.request({ jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri: "ui://aiyting/studio.html" } });
    assert.match(resRead.result?.contents?.[0]?.text || "", /<!doctype html>/i);

    const badLogin = await bridge.request({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "aiyting_app_password_login", arguments: { account: "demo@aiyting.com", password: "wrong" } },
    });
    assert.equal(badLogin.result?.isError, true);

    const goodLogin = await bridge.request({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "aiyting_app_password_login", arguments: { account: "demo@aiyting.com", password: "secret123" } },
    });
    assert.equal(goodLogin.result?.structuredContent?.ok, true);
    assert.equal(goodLogin.result?.structuredContent?.account?.username, "tester");
    assert.equal(goodLogin.result?.structuredContent?.account?.balanceCredits, 1250);

    const credPath = path.join(tempHome, ".aiyting", "credentials.json");
    assert.ok(existsSync(credPath));
    const savedText = readFileSync(credPath, "utf8");
    assert.ok(!savedText.includes("secret123"), "Password must never be stored in credentials.json");

    const toolsAfter = await bridge.request({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} });
    assert.ok(toolsAfter.result?.tools?.some((t) => t.name === "aiyting_estimate_cost"));

    const logoutRes = await bridge.request({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "aiyting_app_logout", arguments: {} } });
    assert.equal(logoutRes.result?.structuredContent?.ok, true);
    assert.equal(existsSync(credPath), false);

    bridge.child.stdin.end();
    await new Promise((resolve) => bridge.child.on("close", resolve));
  } finally {
    server.close();
    rmSync(tempHome, { recursive: true, force: true });
  }
}

async function main() {
  checkManifests();
  await testBridgeAndR2();
  console.log("All AIyting multi-agent plugin & password-login MCP App checks passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
