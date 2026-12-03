#!/usr/bin/env node
/**
 * Validates multi-client plugin manifests, UI bundle, scripts, and runs
 * fault-injection loopback tests covering:
 *   1. Mid-download TCP truncation -> HTTP/1.1 Range 206 resume -> atomic .part rename
 *   2. Persistent download outage -> preserves batchIds/mediaIds, leaves NO corrupt file,
 *      and idempotent re-call of aiyting_run_quote resumes WITHOUT re-charging aiyting_generate
 *   3. Transient HTTP 502 / network hiccup auto-retry on MCP RPCs
 *   4. aiyting_list_media default limit=10 and aiyting_model_specs split catalog + fromCredits
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { readImageDimensions } from "./fast-workflow.mjs";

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
  assertFile("scripts/fast-workflow.mjs");
  assertFile("assets/logo.svg");
  assertFile("examples/mcp.json");
  assertFile("examples/codex-config.toml");
  assertFile("examples/antigravity-mcp.json");

  execFileSync(process.execPath, ["--check", path.join(ROOT, "scripts/mcp-bridge.mjs")]);
  execFileSync(process.execPath, ["--check", path.join(ROOT, "scripts/fast-workflow.mjs")]);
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
  const nextMessage = (timeoutMs = 20000) =>
    new Promise((resolve, reject) => {
      if (queue.length > 0) return resolve(queue.shift());
      const timer = setTimeout(() => reject(new Error("Timed out waiting for bridge message")), timeoutMs);
      waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  const notifications = [];
  const request = async (msg) => {
    child.stdin.write(JSON.stringify(msg) + "\n");
    while (true) {
      const reply = await nextMessage();
      if (reply.id === msg.id) return reply;
      if (reply.method) notifications.push(reply);
    }
  };
  return { child, request, notifications };
}

function checkImageDimensionParser() {
  // PNG 1536x1024
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(1536, 16);
  png.writeUInt32BE(1024, 20);
  assert.deepEqual(readImageDimensions(png), { width: 1536, height: 1024 });

  // JPEG SOF0 1536x1536
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x06, 0x00, 0x06, 0x00, 0x03, 0x01, 0x11, 0x00]);
  assert.deepEqual(readImageDimensions(jpg), { width: 1536, height: 1536 });

  // GIF89a 800x600
  const gif = Buffer.alloc(10);
  gif.write("GIF89a", 0, "ascii");
  gif.writeUInt16LE(800, 6);
  gif.writeUInt16LE(600, 8);
  assert.deepEqual(readImageDimensions(gif), { width: 800, height: 600 });

  // WebP VP8X 1920x1080
  const webp = Buffer.alloc(30);
  webp.write("RIFF", 0, "ascii");
  webp.write("WEBP", 8, "ascii");
  webp.write("VP8X", 12, "ascii");
  webp.writeUIntLE(1920 - 1, 24, 3);
  webp.writeUIntLE(1080 - 1, 27, 3);
  assert.deepEqual(readImageDimensions(webp), { width: 1920, height: 1080 });
}

async function testFaultTolerantWorkflow() {
  const tempHome = mkdtempSync(path.join(os.tmpdir(), "aiyting-plugin-v17-"));
  const fixtureImg = path.join(tempHome, "product.png");
  const outDir1 = path.join(tempHome, "out-resume");
  const outDir2 = path.join(tempHome, "out-recover");
  // Build deterministic 200 KB input and DIFFERENT 200 KB JPEG (1536x1536 SOF0) output payloads
  const bigImage = Buffer.alloc(200 * 1024);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bigImage, 0);
  bigImage.writeUInt32BE(1024, 16);
  bigImage.writeUInt32BE(1024, 20);
  for (let i = 24; i < bigImage.length; i += 1) bigImage[i] = (i * 31) & 0xff;
  writeFileSync(fixtureImg, bigImage);

  const resultImage = Buffer.alloc(200 * 1024);
  const jpegHeader = Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0 len=4
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x06, 0x00, 0x06, 0x00, 0x03, 0x01, 0x11, 0x00, // SOF0: 1536x1536
  ]);
  jpegHeader.copy(resultImage, 0);
  for (let i = jpegHeader.length; i < resultImage.length; i += 1) resultImage[i] = (i * 17 + 9) & 0xff;

  let serverPort = 0;
  let r2PutCalls = 0;
  let catalogHits = 0;
  let generateCalls = 0;
  let waitPollCalls = 0;
  let balanceFlakeOnce = true;
  let downloadMode = "drop-once"; // "drop-once" | "always-500" | "ok"
  let downloadHits = 0;
  let lastListMediaLimit = null;

  const mockPublicCatalog = {
    catalogVersion: "mock-v16",
    models: [
      {
        modelId: "gpt-image-2.6-flare",
        displayName: "GPT Image 2.6 Flare",
        type: "image",
        routes: [
          {
            routeId: "rt_flare_1",
            publicName: "C线路-1.5k",
            summary: "特价 GPT Image 线路，仅支持 1.5K 图片",
            availability: "available",
            capabilities: {
              modes: [
                {
                  mode: "text-to-image",
                  maxReferenceImages: 16,
                  defaults: { ratio: "1:1", resolution: "1K" },
                  allowedVariants: [{ ratio: "1:1", resolution: "1K" }, { ratio: "3:4", resolution: "1K" }],
                },
              ],
            },
            displayPricing: {
              billingUnit: "request",
              variants: [{ match: { resolution: "1K" }, unitPriceMicros: "3000000" }],
            },
          },
          {
            routeId: "rt_flare_2",
            publicName: "C线路",
            availability: "available",
            capabilities: { modes: [{ mode: "image-to-image", maxReferenceImages: 4, allowedVariants: [{ ratio: "3:4", resolution: "2K" }] }] },
            displayPricing: { billingUnit: "request", variants: [{ match: { resolution: "2K" }, unitPriceMicros: "12000000" }] },
          },
        ],
      },
      {
        modelId: "Doubao-Seedream-5.5",
        displayName: "Doubao Seedream 5.5",
        type: "image",
        routes: [
          {
            routeId: "rt_sd_1",
            publicName: "T线路",
            availability: "available",
            capabilities: { modes: [{ mode: "text-to-image", allowedVariants: [{ ratio: "1:1", resolution: "2K" }] }] },
            displayPricing: { billingUnit: "request", variants: [{ match: { resolution: "2K" }, unitPriceMicros: "2600000" }] },
          },
        ],
      },
      {
        modelId: "nano-banana-2.1",
        displayName: "Nano Banana 2.1",
        type: "image",
        routes: [
          {
            routeId: "rt_nb_1",
            publicName: "C线路",
            recommended: true,
            availability: "available",
            capabilities: {
              modes: [
                { mode: "text-to-image", maxReferenceImages: 0, allowedVariants: [{ ratio: "1:1", resolution: "1K" }, { ratio: "3:4", resolution: "2K" }] },
                { mode: "image-to-image", maxReferenceImages: 14, allowedVariants: [{ ratio: "1:1", resolution: "2K" }] },
              ],
            },
            displayPricing: {
              billingUnit: "request",
              variants: [
                { match: { resolution: "1K" }, unitPriceMicros: "10000000" },
                { match: { resolution: "2K" }, unitPriceMicros: "13000000" },
              ],
            },
          },
        ],
      },
      {
        modelId: "minimax-h3",
        displayName: "MiniMax H3",
        type: "video",
        routes: [
          {
            routeId: "rt_mm_1",
            publicName: "MiniMax H3",
            availability: "available",
            capabilities: {
              modes: [
                {
                  mode: "text-to-video",
                  variantSpace: {
                    dimensions: {
                      ratio: { type: "enum", values: ["16:9", "9:16"] },
                      resolution: { type: "enum", values: ["768p", "1080p"] },
                      duration: { type: "integer_range", min: 10, max: 15, step: 1 },
                    },
                  },
                },
              ],
            },
            displayPricing: {
              billingUnit: "second",
              variants: [{ match: { resolution: "480P" }, unitPriceMicros: "15000000" }],
            },
          },
        ],
      },
    ],
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const rawBuf = Buffer.concat(chunks);

      if (req.method === "GET" && req.url === "/api/generation-catalog") {
        catalogHits += 1;
        const gz = gzipSync(Buffer.from(JSON.stringify(mockPublicCatalog), "utf8"));
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Encoding": "gzip",
          ETag: 'W/"mock-cat-v16"',
        });
        res.end(gz);
        return;
      }

      if (req.method === "PUT" && req.url === "/r2/upload-1") {
        r2PutCalls += 1;
        assert.equal(req.headers["if-none-match"], "*");
        assert.equal(rawBuf.equals(bigImage), true);
        res.writeHead(200);
        res.end();
        return;
      }

      if (req.method === "GET" && req.url === "/r2/result-4k.jpg") {
        downloadHits += 1;
        if (downloadMode === "always-500") {
          res.writeHead(500);
          res.end("r2 outage");
          return;
        }
        const range = req.headers.range;
        if (downloadMode === "drop-once" && downloadHits === 1) {
          // Send Content-Length for full 200KB, write only 64KB, then abruptly destroy TCP socket!
          res.writeHead(200, {
            "Content-Type": "image/jpeg",
            "Content-Length": String(resultImage.length),
            "Accept-Ranges": "bytes",
          });
          res.write(resultImage.subarray(0, 65536), () => {
            res.socket.destroy();
          });
          return;
        }
        if (range) {
          const m = range.match(/^bytes=(\d+)-$/);
          const start = m ? Number(m[1]) : 0;
          const slice = resultImage.subarray(start);
          res.writeHead(206, {
            "Content-Type": "image/jpeg",
            "Content-Length": String(slice.length),
            "Content-Range": `bytes ${start}-${resultImage.length - 1}/${resultImage.length}`,
            "Accept-Ranges": "bytes",
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, {
          "Content-Type": "image/jpeg",
          "Content-Length": String(resultImage.length),
          "Accept-Ranges": "bytes",
        });
        res.end(resultImage);
        return;
      }

      const data = rawBuf.length ? JSON.parse(rawBuf.toString("utf8")) : {};
      if (req.url === "/api/auth/plugin/password-login") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, api_key: "sk_live_mock_token_v15" }));
        return;
      }

      if (req.url === "/api/mcp") {
        assert.equal(req.headers.authorization, "Bearer sk_live_mock_token_v15");
        const reply = (result) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: data.id, result }));
        };
        if (data.method === "tools/list") {
          return reply({
            tools: [
              { name: "aiyting_get_balance", description: "Balance", inputSchema: { type: "object" } },
              { name: "aiyting_list_media", description: "Media", inputSchema: { type: "object" } },
            ],
          });
        }
        if (data.method === "tools/call") {
          const tool = data.params?.name;
          const tArgs = data.params?.arguments || {};

          // Test 502 transient retry on aiyting_get_balance
          if (tool === "aiyting_get_balance") {
            if (balanceFlakeOnce) {
              balanceFlakeOnce = false;
              res.writeHead(502);
              res.end("bad gateway");
              return;
            }
            return reply({ content: [{ type: "text", text: JSON.stringify({ username: "tester", balanceCredits: 2000 }) }] });
          }

          if (tool === "aiyting_list_media") {
            lastListMediaLimit = tArgs.limit;
            return reply({ content: [{ type: "text", text: JSON.stringify({ items: [], limit: tArgs.limit }) }] });
          }

          if (tool === "aiyting_list_models") {
            const isVideo = tArgs.media_type === "video";
            const models = isVideo
              ? [{ modelId: "seedance-2.0", displayName: "Seedance 2.0", type: "video", routes: [{ routeNumber: 1, publicName: "A线路", fromCredits: 80 }] }]
              : [
                  {
                    modelId: "nano-banana-2.1",
                    displayName: "Nano Banana 2.1",
                    type: "image",
                    routes: [
                      {
                        routeNumber: 1,
                        routeId: "rt_1",
                        publicName: "C线路",
                        recommended: true,
                        modes: [{ mode: "image-to-image", ratios: ["1:1", "3:4"], resolutions: ["1K", "2K"] }],
                        pricing: { billingUnit: "request", variants: [{ unitPriceCredits: 20 }, { unitPriceCredits: 40 }] },
                      },
                    ],
                  },
                ];
            return reply({ content: [{ type: "text", text: JSON.stringify({ models }) }] });
          }

          if (tool === "aiyting_create_upload_url") {
            return reply({
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    uploads: [
                      {
                        index: 0,
                        filename: "product.png",
                        sessionId: "11111111-1111-4111-8111-111111111111",
                        status: "pending",
                        uploadUrl: `http://127.0.0.1:${serverPort}/r2/upload-1`,
                        headers: { "Content-Type": "image/png", "If-None-Match": "*" },
                      },
                    ],
                  }),
                },
              ],
            });
          }
          if (tool === "aiyting_complete_upload") {
            return reply({
              content: [{ type: "text", text: JSON.stringify({ sessionId: "11111111-1111-4111-8111-111111111111", mediaId: "aiyting-media:m1" }) }],
            });
          }
          if (tool === "aiyting_estimate_cost") {
            return reply({
              content: [{ type: "text", text: JSON.stringify({ modelId: "nano-banana-2.1", totalResults: 1, chargedCredits: 20, balanceCredits: 2000, sufficientBalance: true }) }],
            });
          }
          if (tool === "aiyting_generate") {
            generateCalls += 1;
            assert.ok(typeof tArgs.client_request_id === "string" && tArgs.client_request_id.startsWith("agt_qt_"));
            return reply({
              content: [{ type: "text", text: JSON.stringify({ batchId: `batch_${generateCalls}`, chargedCredits: 20, remainingCredits: 1980 }) }],
            });
          }
          if (tool === "aiyting_wait_for_task") {
            waitPollCalls += 1;
            const bid = tArgs.batch_id || tArgs.batch_ids?.[0] || "batch_1";
            if (waitPollCalls === 1) {
              return reply({
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      batchId: bid,
                      terminal: false,
                      status: "processing",
                      children: [{ taskId: "c1", status: "processing" }],
                    }),
                  },
                ],
              });
            }
            return reply({
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    batchId: bid,
                    terminal: true,
                    status: "completed",
                    children: [
                      {
                        taskId: "c1",
                        status: "completed",
                        media: [
                          {
                            mediaId: "aiyting-media:out_4k",
                            downloadUrl: `http://127.0.0.1:${serverPort}/r2/result-4k.jpg`,
                            mimeType: "image/jpeg",
                          },
                        ],
                      },
                    ],
                  }),
                },
              ],
            });
          }
        }
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    serverPort = server.address().port;
    const bridge = startInteractiveBridge({
      AIYTING_API_KEY: "",
      AIYTING_HOME: tempHome,
      AIYTING_MCP_URL: `http://127.0.0.1:${serverPort}/api/mcp`,
    });

    await bridge.request({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
    // Login triggers aiyting_get_balance which flakes with 502 once -> must transparently retry & succeed!
    const login = await bridge.request({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "aiyting_app_password_login", arguments: { account: "demo", password: "pw" } },
    });
    assert.equal(login.result?.structuredContent?.ok, true);
    assert.equal(login.result?.structuredContent?.account?.balanceCredits, 2000);

    // Test aiyting_list_media defaults limit to 10
    await bridge.request({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "aiyting_list_media", arguments: {} },
    });
    assert.equal(lastListMediaLimit, 10);

    // Test aiyting_model_specs with no query fetches gzipped /api/generation-catalog ONCE with RMB prices
    const allSpecs = await bridge.request({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "aiyting_model_specs", arguments: {} },
    });
    const allSpecsData = allSpecs.result?.structuredContent;
    assert.equal(allSpecsData?.source, "catalog-live");
    assert.equal(catalogHits, 1);
    assert.ok(String(allSpecsData?.creditRate || "").includes("100 点 = ¥1.00"));
    const flare = allSpecsData?.models?.find((m) => m.model_id === "gpt-image-2.6-flare");
    assert.equal(flare?.fromCredits, 3);
    assert.equal(flare?.fromYuan, "¥0.03");
    assert.equal(flare?.cheapestRoute, "C线路-1.5k");
    assert.equal(flare?.cheapestNote, "特价 GPT Image 线路，仅支持 1.5K 图片");
    assert.equal(flare?.defaultSpec, "1:1/1K");
    assert.deepEqual(flare?.resolutions, ["1K"]);
    assert.equal(flare?.ratios, "1:1,3:4");
    assert.equal(flare?.maxRef, 16);
    const seedream = allSpecsData?.models?.find((m) => m.model_id === "Doubao-Seedream-5.5");
    assert.equal(seedream?.fromCredits, 2.6);
    assert.equal(seedream?.fromYuan, "¥0.026");
    const minimax = allSpecsData?.models?.find((m) => m.model_id === "minimax-h3");
    assert.equal(minimax?.fromCredits, 15);
    assert.equal(minimax?.fromYuan, "¥0.15/秒");
    assert.equal(minimax?.billingUnit, "second");
    assert.equal(minimax?.durations, "10-15s");

    // Follow-up single-model specs MUST hit 5-min in-memory catalog cache (catalogHits stays 1) and include route summary
    const flareSpecs = await bridge.request({
      jsonrpc: "2.0",
      id: 40,
      method: "tools/call",
      params: { name: "aiyting_model_specs", arguments: { query: "gpt-image-2.6-flare" } },
    });
    assert.equal(flareSpecs.result?.structuredContent?.models?.[0]?.routes?.[0]?.summary, "特价 GPT Image 线路，仅支持 1.5K 图片");

    const nbSpecs = await bridge.request({
      jsonrpc: "2.0",
      id: 41,
      method: "tools/call",
      params: { name: "aiyting_model_specs", arguments: { query: "nano-banana-2.1" } },
    });
    const nbData = nbSpecs.result?.structuredContent;
    assert.equal(nbData?.source, "catalog-cache");
    assert.equal(catalogHits, 1, "Single-model specs must hit local catalog cache");
    const nbRoute = nbData?.models?.[0]?.routes?.[0];
    assert.equal(nbRoute?.fromCredits, 10);
    assert.equal(nbRoute?.fromYuan, "¥0.10");
    assert.equal(nbRoute?.recommended, true);
    assert.equal(nbRoute?.maxReferenceImages, 14);
    assert.ok(nbRoute?.priceTiers?.length >= 2);

    // Video variantSpace.dimensions (integer_range) extraction
    const mmSpecs = await bridge.request({
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      params: { name: "aiyting_model_specs", arguments: { query: "minimax-h3" } },
    });
    assert.deepEqual(mmSpecs.result?.structuredContent?.models?.[0]?.routes?.[0]?.durations, [10, 11, 12, 13, 14, 15]);
    assert.equal(catalogHits, 1);

    // Test 1: Quote returns expiresAt + validForMinutes=30; Run emits progress notifications + extracts 1536x1536 JPEG dimensions!
    const q1 = await bridge.request({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "aiyting_quick_quote", arguments: { model_id: "nano-banana-2.1", prompt: "test1", local_images: [fixtureImg] } },
    });
    const q1Data = q1.result?.structuredContent;
    assert.equal(q1Data?.validForMinutes, 30);
    assert.ok(typeof q1Data?.expiresAt === "string" && Date.parse(q1Data.expiresAt) > Date.now() + 20 * 60 * 1000);
    assert.equal(existsSync(path.join(tempHome, ".aiyting", "recent-quotes.json")), true);

    bridge.notifications.length = 0;
    const run1 = await bridge.request({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "aiyting_run_quote",
        arguments: { quote_id: q1Data.quote_id, output_dir: outDir1, filename_prefix: "shot" },
        _meta: { progressToken: "tok-run-1" },
      },
    });
    const run1Data = run1.result?.structuredContent;
    assert.equal(run1Data?.status, "completed");
    assert.equal(run1Data?.savedFiles?.length, 1);
    assert.equal(run1Data.savedFiles[0].attempts, 2);
    assert.equal(run1Data.savedFiles[0].width, 1536);
    assert.equal(run1Data.savedFiles[0].height, 1536);
    assert.equal(run1Data.savedFiles[0].dimensions, "1536x1536");
    assert.ok(typeof run1Data?.timings?.totalSeconds === "number");
    assert.equal(readFileSync(run1Data.savedFiles[0].path).equals(resultImage), true);
    assert.deepEqual(readdirSync(outDir1), ["shot-01.jpg"]);
    assert.equal(generateCalls, 1);
    assert.equal(r2PutCalls, 1);

    const progressMsgs = bridge.notifications
      .filter((n) => n.method === "notifications/progress" && n.params?.progressToken === "tok-run-1")
      .map((n) => ({ p: n.params.progress, msg: n.params.message }));
    assert.ok(progressMsgs.some((x) => x.msg.includes("提交")), "Must emit submitting progress");
    assert.ok(progressMsgs.some((x) => x.msg.includes("渲染生成中")), "Must emit rendering progress");
    assert.ok(progressMsgs.some((x) => x.msg.includes("1536x1536")), "Must emit saved dimensions progress");
    assert.ok(progressMsgs.some((x) => x.p === 100), "Must emit 100% completion progress");

    // Test 1b: Immediate follow-up image-to-image passing freshly downloaded shot-01.jpg MUST hit SHA-256 reuse cache!
    const qEdit = await bridge.request({
      jsonrpc: "2.0",
      id: 61,
      method: "tools/call",
      params: {
        name: "aiyting_quick_quote",
        arguments: { model_id: "nano-banana-2.1", prompt: "edit generated output", local_images: [run1Data.savedFiles[0].path] },
      },
    });
    const qEditData = qEdit.result?.structuredContent;
    assert.equal(qEditData?.uploadedCount, 0, "Freshly downloaded output must NOT re-upload");
    assert.equal(qEditData?.reusedCount, 1, "Freshly downloaded output must reuse cloud mediaId via SHA-256 cache");
    assert.deepEqual(qEditData?.mediaIds, ["aiyting-media:out_4k"]);
    assert.equal(r2PutCalls, 1, "Zero new R2 PUTs for freshly downloaded output");
    assert.equal(existsSync(path.join(tempHome, ".aiyting", "upload-cache.json")), true);

    // Test 2: Persistent R2 outage -> MUST preserve batchIds/mediaIds, leave NO final .jpg,
    // and re-calling aiyting_run_quote MUST NOT double-call aiyting_generate!
    downloadMode = "always-500";
    const q2 = await bridge.request({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "aiyting_quick_quote", arguments: { model_id: "nano-banana-2.1", prompt: "test2", local_images: [fixtureImg] } },
    });
    assert.equal(r2PutCalls, 1, "SHA-256 cache must avoid re-uploading fixtureImg");
    const q2Id = q2.result.structuredContent.quote_id;

    const run2Fail = await bridge.request({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "aiyting_run_quote", arguments: { quote_id: q2Id, output_dir: outDir2, filename_prefix: "recover" } },
    });
    const failData = run2Fail.result?.structuredContent;
    assert.equal(failData?.status, "download_incomplete");
    assert.equal(failData?.cloudSucceeded, true);
    assert.deepEqual(failData?.batchIds, ["batch_2"]);
    assert.deepEqual(failData?.mediaIds, ["aiyting-media:out_4k"]);
    assert.equal(failData?.failedDownloads?.length, 1);
    assert.equal(existsSync(path.join(outDir2, "recover-01.jpg")), false, "Must never leave corrupt final .jpg");
    assert.equal(generateCalls, 2);

    // Now R2 recovers -> re-calling aiyting_run_quote on SAME q2Id resumes download with ZERO new generate call!
    downloadMode = "ok";
    const run2Resume = await bridge.request({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "aiyting_run_quote", arguments: { quote_id: q2Id, output_dir: outDir2, filename_prefix: "recover" } },
    });
    const resumeData = run2Resume.result?.structuredContent;
    assert.equal(resumeData?.status, "completed");
    assert.equal(resumeData?.reusedSubmission, true);
    assert.equal(generateCalls, 2, "Idempotent quote_id must NEVER re-charge aiyting_generate");
    assert.equal(readFileSync(resumeData.savedFiles[0].path).equals(resultImage), true);

    bridge.child.stdin.end();
    await new Promise((resolve) => bridge.child.on("close", resolve));
  } finally {
    server.close();
    rmSync(tempHome, { recursive: true, force: true });
  }
}

async function main() {
  checkManifests();
  checkImageDimensionParser();
  await testFaultTolerantWorkflow();
  console.log("All AIyting v1.7.0 progress, dimensions, quote-expiry, summary-specs & fault-tolerant checks passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
