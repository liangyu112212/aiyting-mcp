/**
 * Local fast-path orchestrator for AIyting MCP Agent Plugin (v1.7.0).
 *
 * Key reliability & speed guarantees:
 * 1. HTTP/1.1 Range-resumable lossless downloads writing to `.part` temp files
 *    and atomically renaming ONLY after exact Content-Length / Content-Range
 *    byte verification (never leaves corrupt half-downloaded images), plus
 *    zero-dependency pixel dimension inspection (width/height for PNG/JPEG/WebP/GIF).
 * 2. Idempotent quote_id execution with deterministic client_request_id, persistent
 *    30-min quote store (~/.aiyting/recent-quotes.json) with explicit expiresAt, and
 *    a local submission ledger (~/.aiyting/recent-submissions.json): re-calling
 *    aiyting_run_quote resumes downloading WITHOUT ever re-submitting or double-charging.
 * 3. Live MCP notifications/progress updates (submitting -> queued/rendering -> downloading -> done)
 *    with 12s poll windows and phase timings; download errors NEVER swallow batchIds/mediaIds.
 * 4. Parallel local SHA-256 + R2 presigned PUT uploads with 3x retry & persistent
 *    disk cache (~/.aiyting/upload-cache.json); downloaded outputs also populate
 *    the SHA-256 -> mediaId cache immediately so follow-up edits skip re-upload.
 * 5. Direct gzip+ETag public catalog fetch (/api/generation-catalog) with 5-min
 *    cache and MCP fallback, returning fromCredits, fromYuan, cheapestRoute, default
 *    ratios/resolutions, and creditRate in a single ~1s cold / <1ms cached call.
 */

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { homedir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";

const MAX_UPLOAD_CHUNK = 10;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const QUOTE_TTL_MS = 30 * 60 * 1000;
const QUOTE_VALID_MINUTES = 30;
const POLL_CHUNK_SECONDS = 12;
const SUBMISSION_TTL_MS = 24 * 60 * 60 * 1000;
const UPLOAD_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_QUOTES_CACHED = 64;
const MAX_SUBMISSIONS_LEDGER = 50;
const MAX_UPLOAD_CACHE_ENTRIES = 200;
const SPEC_CACHE_TTL_MS = 5 * 60 * 1000;
const CATALOG_TIMEOUT_MS = 15_000;
const CATALOG_MAX_ATTEMPTS = 3;
const DOWNLOAD_MAX_ATTEMPTS = 6;
const DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;
const UPLOAD_MAX_ATTEMPTS = 3;
const UPLOAD_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 5;
const CREDIT_RATE_NOTE = "100 点 = ¥1.00（1 点 = ¥0.01）";
const COMMON_RATIOS_ORDER = ["1:1", "16:9", "9:16", "3:4", "4:3", "3:2", "2:3"];

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};

const EXT_BY_MIME = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function inferMime(filePath) {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] || "image/png";
}

function inferExtFromResponse(contentType, url) {
  const cleanMime = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (EXT_BY_MIME[cleanMime]) return EXT_BY_MIME[cleanMime];
  try {
    const ext = path.extname(new URL(url).pathname).toLowerCase();
    if (MIME_BY_EXT[ext]) return ext;
  } catch {
    // Ignore invalid URL pathname
  }
  return ".png";
}

function assertSafeHttpUrl(rawUrl, label) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ${label} URL.`);
  }
  const isLocal =
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]");
  if (parsed.protocol !== "https:" && !isLocal) {
    throw new Error(`${label} must use HTTPS.`);
  }
  return parsed;
}

function parseContentRange(header) {
  if (typeof header !== "string") return null;
  // bytes 0-999/2000  OR  bytes */2000
  const m = header.trim().match(/^bytes\s+(?:(\d+)-(\d+)|\*)\/(\d+|\*)$/i);
  if (!m) return null;
  return {
    start: m[1] !== undefined ? Number(m[1]) : null,
    end: m[2] !== undefined ? Number(m[2]) : null,
    total: m[3] !== "*" ? Number(m[3]) : null,
  };
}

/**
 * Low-level HTTP/1.1 PUT with strict HTTPS validation and 3x transient retry.
 * Uses node:https / node:http directly to avoid undici stream flake on Windows.
 */
async function putBytesWithRetry(rawUrl, headers, bytes, label) {
  const parsed = assertSafeHttpUrl(rawUrl, label);
  const transport = parsed.protocol === "https:" ? https : http;
  let lastErr = null;

  for (let attempt = 1; attempt <= UPLOAD_MAX_ATTEMPTS; attempt += 1) {
    try {
      const result = await new Promise((resolve, reject) => {
        const req = transport.request(
          parsed,
          {
            method: "PUT",
            headers: {
              ...headers,
              "Content-Length": String(bytes.byteLength),
              Connection: "close",
            },
            timeout: UPLOAD_TIMEOUT_MS,
          },
          (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => {
              resolve({
                status: res.statusCode || 0,
                body: Buffer.concat(chunks).toString("utf8").slice(0, 240),
              });
            });
            res.on("error", reject);
          },
        );
        req.on("timeout", () => {
          req.destroy(new Error("PUT upload timed out"));
        });
        req.on("error", reject);
        req.end(bytes);
      });

      if (result.status >= 200 && result.status < 300) {
        return { ok: true, status: result.status };
      }
      // If an earlier PUT actually succeeded before the socket dropped, R2 responds
      // 412 Precondition Failed due to If-None-Match: *. Let complete_upload verify SHA-256.
      if (attempt > 1 && result.status === 412) {
        return { ok: true, status: 412, alreadyUploaded: true };
      }
      const retryable = result.status === 408 || result.status === 429 || result.status >= 500;
      lastErr = new Error(`直传失败（HTTP ${result.status}）：${result.body}`);
      if (!retryable || attempt === UPLOAD_MAX_ATTEMPTS) throw lastErr;
    } catch (error) {
      lastErr = error instanceof Error ? error : new Error(String(error));
      if (attempt === UPLOAD_MAX_ATTEMPTS) throw lastErr;
    }
    await sleep(400 * attempt);
  }
  throw lastErr || new Error("上传失败");
}

/**
 * Low-level HTTP/1.1 GET JSON with gzip + ETag support and 3x transient retry.
 * Used for /api/generation-catalog so full pricing & routes load in ~1s (1ms cached).
 */
async function fetchJsonWithRetry(rawUrl, extraHeaders = {}, timeoutMs = CATALOG_TIMEOUT_MS) {
  const parsed = assertSafeHttpUrl(rawUrl, "catalogUrl");
  const transport = parsed.protocol === "https:" ? https : http;
  let lastErr = null;

  for (let attempt = 1; attempt <= CATALOG_MAX_ATTEMPTS; attempt += 1) {
    try {
      const result = await new Promise((resolve, reject) => {
        const req = transport.request(
          parsed,
          {
            method: "GET",
            headers: {
              Accept: "application/json",
              "Accept-Encoding": "gzip",
              Connection: "close",
              ...extraHeaders,
            },
            timeout: timeoutMs,
          },
          (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => {
              resolve({
                status: res.statusCode || 0,
                etag: typeof res.headers.etag === "string" ? res.headers.etag : null,
                encoding: String(res.headers["content-encoding"] || "").toLowerCase(),
                body: Buffer.concat(chunks),
              });
            });
            res.on("error", reject);
          },
        );
        req.on("timeout", () => req.destroy(new Error("目录请求超时")));
        req.on("error", reject);
        req.end();
      });

      if (result.status === 304) {
        return { ok: true, status: 304, etag: result.etag, data: null };
      }
      if (result.status >= 200 && result.status < 300) {
        const rawBytes = result.encoding.includes("gzip") ? gunzipSync(result.body) : result.body;
        const data = JSON.parse(rawBytes.toString("utf8"));
        return { ok: true, status: result.status, etag: result.etag, data };
      }
      const retryable = result.status === 408 || result.status === 429 || result.status >= 500;
      lastErr = new Error(`目录请求失败（HTTP ${result.status}）`);
      if (!retryable || attempt === CATALOG_MAX_ATTEMPTS) {
        return { ok: false, status: result.status, etag: result.etag, data: null, error: lastErr.message };
      }
    } catch (error) {
      lastErr = error instanceof Error ? error : new Error(String(error));
      if (attempt === CATALOG_MAX_ATTEMPTS) {
        return { ok: false, status: 0, etag: null, data: null, error: lastErr.message };
      }
    }
    await sleep(300 * attempt);
  }
  return { ok: false, status: 0, etag: null, data: null, error: lastErr?.message || "目录请求失败" };
}

/**
 * HTTP/1.1 Range-resumable download into a `.part` temp file with exact byte
 * verification and atomic rename. Never leaves a corrupt final file on disk.
 */
export async function downloadWithResume(rawUrl, targetDir, baseNameNoExt, fallbackMime = null) {
  await mkdir(targetDir, { recursive: true });
  const partPath = path.join(targetDir, `${baseNameNoExt}.part`);
  let currentUrl = assertSafeHttpUrl(rawUrl, "downloadUrl").toString();
  let expectedTotal = null;
  let detectedContentType = fallbackMime;
  let lastError = null;

  for (let attempt = 1; attempt <= DOWNLOAD_MAX_ATTEMPTS; attempt += 1) {
    let existingSize = 0;
    try {
      const st = await stat(partPath);
      if (st.isFile() && st.size > 0) existingSize = st.size;
    } catch {
      existingSize = 0;
    }

    if (expectedTotal !== null && expectedTotal > 0 && existingSize === expectedTotal) {
      const ext = inferExtFromResponse(detectedContentType, currentUrl);
      const finalPath = path.join(targetDir, `${baseNameNoExt}${ext}`);
      await rename(partPath, finalPath);
      return { path: finalPath, bytes: existingSize, contentType: detectedContentType, attempts: attempt - 1 };
    }

    try {
      const step = await fetchRangeChunk(currentUrl, partPath, existingSize, expectedTotal, 0);
      if (step.finalUrl) currentUrl = step.finalUrl;
      if (step.contentType) detectedContentType = step.contentType;
      if (step.expectedTotal !== null) expectedTotal = step.expectedTotal;

      if (step.restartFromZero) {
        await rm(partPath, { force: true }).catch(() => undefined);
        expectedTotal = null;
        continue;
      }

      const finalStat = await stat(partPath).catch(() => null);
      const gotBytes = finalStat?.size || 0;
      const complete =
        step.streamComplete &&
        gotBytes > 0 &&
        (expectedTotal === null ? true : gotBytes === expectedTotal);

      if (complete) {
        const ext = inferExtFromResponse(detectedContentType, currentUrl);
        const finalPath = path.join(targetDir, `${baseNameNoExt}${ext}`);
        await rename(partPath, finalPath);
        return { path: finalPath, bytes: gotBytes, contentType: detectedContentType, attempts: attempt };
      }

      lastError = new Error(
        `下载未完整（已收 ${gotBytes} 字节${expectedTotal !== null ? ` / 共 ${expectedTotal} 字节` : ""}）`,
      );
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }

    if (attempt < DOWNLOAD_MAX_ATTEMPTS) {
      await sleep(Math.min(4000, 500 * attempt));
    }
  }

  throw lastError || new Error("原图下载失败");
}

function fetchRangeChunk(rawUrl, partPath, existingSize, knownTotal, redirectCount) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = assertSafeHttpUrl(rawUrl, "downloadUrl");
    } catch (err) {
      return reject(err);
    }
    const transport = parsed.protocol === "https:" ? https : http;
    const reqHeaders = {
      Connection: "close",
      "Accept-Encoding": "identity",
      ...(existingSize > 0 ? { Range: `bytes=${existingSize}-` } : {}),
    };

    const req = transport.request(
      parsed,
      { method: "GET", headers: reqHeaders },
      (res) => {
        const status = res.statusCode || 0;
        const location = res.headers.location;

        if ([301, 302, 303, 307, 308].includes(status) && location) {
          res.resume();
          if (redirectCount >= MAX_REDIRECTS) {
            return reject(new Error("下载重定向次数过多"));
          }
          const nextUrl = new URL(location, parsed).toString();
          return fetchRangeChunk(nextUrl, partPath, existingSize, knownTotal, redirectCount + 1).then(resolve, reject);
        }

        const contentType = typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : null;

        if (status === 416) {
          res.resume();
          const cr = parseContentRange(res.headers["content-range"]);
          if (cr?.total && existingSize === cr.total) {
            return resolve({
              finalUrl: parsed.toString(),
              contentType,
              expectedTotal: cr.total,
              streamComplete: true,
              restartFromZero: false,
            });
          }
          return resolve({
            finalUrl: parsed.toString(),
            contentType,
            expectedTotal: null,
            streamComplete: false,
            restartFromZero: true,
          });
        }

        if (status !== 200 && status !== 206) {
          res.resume();
          return reject(new Error(`下载失败（HTTP ${status}）`));
        }

        let flags = "w";
        let expectedTotal = knownTotal;

        if (status === 206) {
          const cr = parseContentRange(res.headers["content-range"]);
          if (!cr || cr.start !== existingSize) {
            res.resume();
            return resolve({
              finalUrl: parsed.toString(),
              contentType,
              expectedTotal: null,
              streamComplete: false,
              restartFromZero: true,
            });
          }
          flags = "a";
          if (cr.total !== null) expectedTotal = cr.total;
          else if (cr.end !== null) expectedTotal = cr.end + 1;
        } else {
          // 200 OK: full body from byte 0
          flags = "w";
          const cl = Number(res.headers["content-length"]);
          if (Number.isFinite(cl) && cl > 0) expectedTotal = cl;
        }

        const out = createWriteStream(partPath, { flags });
        let settled = false;
        let idleTimer = null;

        const armIdle = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            const err = new Error("下载数据流超时中断");
            res.destroy(err);
            out.destroy(err);
          }, DOWNLOAD_IDLE_TIMEOUT_MS);
        };
        const clearIdle = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = null;
        };
        const finish = (err, value) => {
          if (settled) return;
          settled = true;
          clearIdle();
          if (err) reject(err);
          else resolve(value);
        };

        armIdle();
        res.on("data", () => armIdle());
        res.on("error", (err) => {
          out.destroy();
          finish(err);
        });
        out.on("error", (err) => {
          res.destroy();
          finish(err);
        });
        res.on("aborted", () => {
          out.end(() => finish(new Error("下载连接被远端提前中断")));
        });
        out.on("finish", () => {
          finish(null, {
            finalUrl: parsed.toString(),
            contentType,
            expectedTotal,
            streamComplete: Boolean(res.complete),
            restartFromZero: false,
          });
        });

        res.pipe(out);
      },
    );

    req.setTimeout(DOWNLOAD_IDLE_TIMEOUT_MS, () => {
      req.destroy(new Error("下载连接超时"));
    });
    req.on("error", reject);
    req.end();
  });
}

function parseRpcToolJson(rpcRes) {
  const first = rpcRes?.messages?.[0];
  if (!first) {
    return {
      ok: false,
      isError: true,
      error: rpcRes?.errorMessage || "AIyting 远端服务无响应",
      data: null,
    };
  }
  if (first.error) {
    return {
      ok: false,
      isError: true,
      error: first.error.message || "AIyting RPC 调用失败",
      data: first.error.data || null,
    };
  }
  const result = first.result;
  let parsed = null;
  let rawText = "";
  if (Array.isArray(result?.content)) {
    for (const item of result.content) {
      if (item && item.type === "text" && typeof item.text === "string") {
        rawText = rawText ? `${rawText}\n${item.text}` : item.text;
        if (parsed === null) {
          try {
            parsed = JSON.parse(item.text);
          } catch {
            // Non-JSON text
          }
        }
      }
    }
  }
  const isError = Boolean(result?.isError);
  return {
    ok: !isError,
    isError,
    error: isError ? parsed?.message || parsed?.error?.message || parsed?.error || rawText || "远端工具执行失败" : "",
    data: parsed,
    rawText,
  };
}

function uniqueStrings(list) {
  return Array.from(new Set(list.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim())));
}

function sanitizePrefix(prefix) {
  const clean = String(prefix || "aiyting")
    .trim()
    .replace(/[^a-zA-Z0-9_\-\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return clean || "aiyting";
}

function microsToCredits(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  try {
    const n = typeof raw === "bigint" ? Number(raw) : Number(BigInt(String(raw).trim()));
    if (!Number.isFinite(n)) return null;
    return Number((n / 1_000_000).toFixed(6));
  } catch {
    const f = Number(raw);
    return Number.isFinite(f) ? Number((f / 1_000_000).toFixed(6)) : null;
  }
}

function formatYuan(credits, billingUnit = "request", perTokens = null) {
  if (typeof credits !== "number" || !Number.isFinite(credits)) return null;
  const yuan = credits / 100;
  const fixed2 = yuan.toFixed(2);
  const base =
    Math.abs(yuan - Number(fixed2)) < 1e-9
      ? `¥${fixed2}`
      : `¥${yuan.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
  if (billingUnit === "second") return `${base}/秒`;
  if (billingUnit === "token") {
    const unitLabel = perTokens === 1_000_000 ? "百万tokens" : perTokens ? `${perTokens}tokens` : "tokens";
    return `${base}/${unitLabel}`;
  }
  return base;
}

function extractModeDimension(mode, pluralKey, singularKey) {
  const out = [];
  if (Array.isArray(mode?.[pluralKey])) {
    out.push(...mode[pluralKey]);
  }
  if (Array.isArray(mode?.allowedVariants)) {
    for (const v of mode.allowedVariants) {
      if (v && v[singularKey] !== undefined && v[singularKey] !== null && v[singularKey] !== "") {
        out.push(v[singularKey]);
      }
    }
  }
  const dim = mode?.variantSpace?.dimensions?.[singularKey];
  if (dim && typeof dim === "object") {
    if (dim.type === "enum" && Array.isArray(dim.values)) {
      out.push(...dim.values);
    } else if (dim.type === "fixed" && dim.value !== undefined) {
      out.push(dim.value);
    } else if (dim.type === "integer_range" && typeof dim.min === "number" && typeof dim.max === "number") {
      const step = typeof dim.step === "number" && dim.step > 0 ? dim.step : 1;
      for (let val = dim.min, count = 0; val <= dim.max && count < 64; val += step, count += 1) {
        out.push(val);
      }
    }
  }
  return out;
}

function formatPriceTiers(variants, billingUnit, perTokens) {
  if (!Array.isArray(variants) || variants.length <= 1) return [];
  const tiers = [];
  const seen = new Set();
  for (const v of variants) {
    const credits =
      v?.unitPriceMicros !== undefined
        ? microsToCredits(v.unitPriceMicros)
        : typeof v?.unitPriceCredits === "number"
          ? v.unitPriceCredits
          : typeof v?.credits === "number"
            ? v.credits
            : null;
    if (credits === null) continue;
    const matchParts =
      v?.match && typeof v.match === "object"
        ? Object.entries(v.match)
            .filter(([, val]) => val !== undefined && val !== null && val !== "")
            .map(([k, val]) => (typeof val === "boolean" ? `${k}=${val}` : String(val)))
        : [];
    const label = matchParts.length > 0 ? matchParts.join("/") : "默认";
    const yuan = formatYuan(credits, billingUnit, perTokens);
    const text = `${label}: ${credits}点(${yuan})`;
    if (!seen.has(text)) {
      seen.add(text);
      tiers.push(text);
      if (tiers.length >= 8) break;
    }
  }
  return tiers;
}

/**
 * Zero-dependency pixel dimension reader for PNG, JPEG, WebP (VP8/VP8L/VP8X), and GIF.
 * Returns { width, height } or null if format is unrecognized (e.g. MP4 video).
 */
export function readImageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return null;
  const valid = (w, h) => (w > 0 && h > 0 && w <= 65536 && h <= 65536 ? { width: w, height: h } : null);

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width@16, height@20
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return valid(buf.readUInt32BE(16), buf.readUInt32BE(20));
  }

  // GIF87a / GIF89a: width@6, height@8 (LE)
  const head6 = buf.toString("ascii", 0, 6);
  if (head6 === "GIF87a" || head6 === "GIF89a") {
    return valid(buf.readUInt16LE(6), buf.readUInt16LE(8));
  }

  // WebP: RIFF....WEBP
  if (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buf.length >= 30) {
      return valid(1 + buf.readUIntLE(24, 3), 1 + buf.readUIntLE(27, 3));
    }
    if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      return valid(buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff);
    }
    if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      return valid((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
    }
  }

  // JPEG: FF D8 ... scan for SOF0..SOF15 (excluding DHT=C4, JPG=C8, DAC=CC)
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= buf.length) {
      if (buf[offset] !== 0xff) break;
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      if (offset >= buf.length) break;
      const marker = buf[offset];
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue; // Standalone markers
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        return valid(buf.readUInt16BE(offset + 5), buf.readUInt16BE(offset + 3));
      }
      offset += segLen;
    }
  }
  return null;
}

function formatCompactRatios(ratios, compact) {
  if (!Array.isArray(ratios) || ratios.length === 0) return "";
  if (!compact || ratios.length <= 6) return ratios.join(",");
  const picked = [];
  for (const r of COMMON_RATIOS_ORDER) {
    if (ratios.includes(r) && !picked.includes(r)) picked.push(r);
    if (picked.length >= 6) break;
  }
  for (const r of ratios) {
    if (picked.length >= 6) break;
    if (!picked.includes(r)) picked.push(r);
  }
  return `${picked.join(",")} 等${ratios.length}种`;
}

function formatCompactDurations(durations) {
  if (!Array.isArray(durations) || durations.length === 0) return "";
  if (durations.length > 3) {
    let contiguous = true;
    for (let i = 1; i < durations.length; i += 1) {
      if (durations[i] - durations[i - 1] !== 1) {
        contiguous = false;
        break;
      }
    }
    if (contiguous) return `${durations[0]}-${durations[durations.length - 1]}s`;
  }
  return durations.map((d) => `${d}s`).join(",");
}

function distillRoute(route, index, { includePriceTiers = false } = {}) {
  const modes = Array.isArray(route?.capabilities?.modes)
    ? route.capabilities.modes
    : Array.isArray(route?.modes)
      ? route.modes
      : [];
  const ratios = uniqueStrings([
    ...(Array.isArray(route?.ratios) ? route.ratios : []),
    ...(Array.isArray(route?.supportedRatios) ? route.supportedRatios : []),
    ...modes.flatMap((m) => extractModeDimension(m, "ratios", "ratio").map((v) => String(v))),
  ]);
  const resolutions = uniqueStrings([
    ...(Array.isArray(route?.resolutions) ? route.resolutions : []),
    ...(Array.isArray(route?.supportedResolutions) ? route.supportedResolutions : []),
    ...modes.flatMap((m) => extractModeDimension(m, "resolutions", "resolution").map((v) => String(v))),
  ]);
  const durations = Array.from(
    new Set(
      [
        ...(Array.isArray(route?.durations) ? route.durations : []),
        ...modes.flatMap((m) => extractModeDimension(m, "durations", "duration").map((v) => Number(v))),
      ].filter((d) => typeof d === "number" && Number.isFinite(d)),
    ),
  ).sort((a, b) => a - b);

  const dp = route?.displayPricing || null;
  const pricing = route?.pricing || null;
  const billingUnit = dp?.billingUnit || pricing?.billingUnit || route?.billingUnit || "request";
  const perTokens = dp?.perTokens ?? pricing?.perTokens ?? route?.perTokens ?? null;

  let fromCredits = null;
  const consider = (c) => {
    if (typeof c === "number" && Number.isFinite(c)) {
      fromCredits = fromCredits === null ? c : Math.min(fromCredits, c);
    }
  };

  if (Array.isArray(dp?.variants)) {
    for (const v of dp.variants) consider(microsToCredits(v?.unitPriceMicros));
  }
  if (Array.isArray(pricing?.variants)) {
    for (const v of pricing.variants) consider(v?.unitPriceCredits ?? v?.credits ?? v?.unitCredits);
  }
  for (const key of ["fromCredits", "minCredits", "startingCredits", "unitPriceCredits", "unitCredits", "credits"]) {
    consider(route?.[key]);
    consider(pricing?.[key]);
  }

  const maxRefCandidates = [
    ...(typeof route?.maxReferenceImages === "number" ? [route.maxReferenceImages] : []),
    ...(typeof route?.capabilities?.maxReferenceImages === "number" ? [route.capabilities.maxReferenceImages] : []),
    ...modes.map((m) => (typeof m?.maxReferenceImages === "number" ? m.maxReferenceImages : 0)),
  ];
  const maxReferenceImages = maxRefCandidates.length > 0 ? Math.max(...maxRefCandidates) : 0;

  const modeNames = uniqueStrings(modes.map((m) => m?.mode));
  const fromYuan = fromCredits !== null ? formatYuan(fromCredits, billingUnit, perTokens) : null;
  const priceTiers = includePriceTiers
    ? formatPriceTiers(dp?.variants || pricing?.variants || [], billingUnit, perTokens)
    : [];

  const summaryText = typeof route?.summary === "string" ? route.summary.trim() : "";

  return {
    routeNumber: typeof route?.routeNumber === "number" ? route.routeNumber : index + 1,
    routeId: route?.routeId || undefined,
    routeName: route?.publicName || route?.routeName || route?.name || `线路${index + 1}`,
    ...(route?.recommended ? { recommended: true } : {}),
    ...(includePriceTiers && summaryText ? { summary: summaryText } : {}),
    ...(fromCredits !== null ? { fromCredits } : {}),
    ...(fromYuan ? { fromYuan } : {}),
    ...(billingUnit && billingUnit !== "request" ? { billingUnit } : {}),
    ...(billingUnit === "token" && perTokens ? { perTokens } : {}),
    ...(priceTiers.length > 0 ? { priceTiers } : {}),
    ...(modeNames.length ? { modes: modeNames } : {}),
    ...(ratios.length ? { ratios } : {}),
    ...(resolutions.length ? { resolutions } : {}),
    ...(durations.length ? { durations } : {}),
    ...(maxReferenceImages > 0 ? { maxReferenceImages } : {}),
  };
}

function collectMediaItemsFromTask(payload) {
  const items = [];
  const seen = new Set();

  function pushMedia(m, batchId, childIndex) {
    if (!m || typeof m !== "object") return;
    const downloadUrl = typeof m.downloadUrl === "string" && m.downloadUrl ? m.downloadUrl : null;
    const url = typeof m.url === "string" && /^https?:\/\//.test(m.url) ? m.url : null;
    const mediaId = typeof m.mediaId === "string" && m.mediaId ? m.mediaId : null;
    const key = downloadUrl || mediaId || url;
    if (!key || seen.has(key)) return;
    seen.add(key);
    items.push({
      batchId,
      childIndex,
      mediaId,
      downloadUrl,
      url,
      mimeType: typeof m.mimeType === "string" ? m.mimeType : null,
    });
  }

  function walkBatch(batch) {
    if (!batch || typeof batch !== "object") return;
    const batchId = String(batch.batchId || "");
    const children = Array.isArray(batch.children) ? batch.children : [];
    children.forEach((child, idx) => {
      if (Array.isArray(child?.media)) {
        for (const m of child.media) pushMedia(m, batchId, idx);
      }
      if (Array.isArray(child?.results)) {
        for (const m of child.results) pushMedia(m, batchId, idx);
      }
      if (typeof child?.resultUrl === "string") {
        pushMedia({ url: child.resultUrl, mediaId: child.mediaId, downloadUrl: child.downloadUrl }, batchId, idx);
      }
    });
    if (Array.isArray(batch.media)) {
      for (const m of batch.media) pushMedia(m, batchId, 0);
    }
  }

  if (Array.isArray(payload?.batches)) {
    for (const b of payload.batches) walkBatch(b);
  } else if (Array.isArray(payload?.summaries)) {
    for (const b of payload.summaries) walkBatch(b);
  } else {
    walkBatch(payload);
  }
  return items;
}

function extractBatchStatus(payload, requestedBatchIds) {
  const list = Array.isArray(payload?.batches)
    ? payload.batches
    : Array.isArray(payload?.summaries)
      ? payload.summaries
      : payload?.batchId
        ? [payload]
        : [];
  const pendingBatchIds = [];
  const failures = [];
  for (const b of list) {
    const id = String(b?.batchId || "");
    if (!b?.terminal && id) pendingBatchIds.push(id);
    if (b?.failure) failures.push({ batchId: id, ...b.failure });
    if (Array.isArray(b?.children)) {
      for (const c of b.children) {
        if (c?.status === "failed" || c?.error) {
          failures.push({
            batchId: id,
            taskId: c.taskId,
            routeName: c.routeName,
            error: c.error,
            failureCategory: c.failureCategory,
            suggestedAction: c.suggestedAction,
          });
        }
      }
    }
  }
  const allTerminal = list.length >= requestedBatchIds.length && pendingBatchIds.length === 0;
  return { allTerminal, pendingBatchIds, failures, batches: list };
}

function getLedgerPath() {
  const home = process.env.AIYTING_HOME || homedir();
  return path.join(home, ".aiyting", "recent-submissions.json");
}

function readSubmissionLedger() {
  const ledgerPath = getLedgerPath();
  if (!existsSync(ledgerPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(ledgerPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeSubmissionLedger(record) {
  const ledgerPath = getLedgerPath();
  const now = Date.now();
  const pruned = {};
  const entries = Object.entries(record)
    .filter(([, v]) => v && typeof v.createdAt === "number" && now - v.createdAt <= SUBMISSION_TTL_MS)
    .sort((a, b) => b[1].createdAt - a[1].createdAt)
    .slice(0, MAX_SUBMISSIONS_LEDGER);
  for (const [k, v] of entries) pruned[k] = v;
  try {
    mkdirSync(path.dirname(ledgerPath), { recursive: true, mode: 0o700 });
    writeFileSync(ledgerPath, JSON.stringify(pruned, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(ledgerPath, 0o600);
    } catch {
      // Windows ignores POSIX chmod
    }
  } catch {
    // Non-fatal: in-memory map still guards the active process
  }
}

function getUploadCachePath() {
  const home = process.env.AIYTING_HOME || homedir();
  return path.join(home, ".aiyting", "upload-cache.json");
}

function readUploadCacheDisk() {
  const cachePath = getUploadCachePath();
  if (!existsSync(cachePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeUploadCacheDisk(record) {
  const cachePath = getUploadCachePath();
  const now = Date.now();
  const pruned = {};
  const entries = Object.entries(record)
    .filter(
      ([, v]) =>
        v &&
        typeof v.mediaId === "string" &&
        v.mediaId &&
        typeof v.updatedAt === "number" &&
        now - v.updatedAt <= UPLOAD_CACHE_TTL_MS,
    )
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, MAX_UPLOAD_CACHE_ENTRIES);
  for (const [k, v] of entries) pruned[k] = v;
  try {
    mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o700 });
    writeFileSync(cachePath, JSON.stringify(pruned, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(cachePath, 0o600);
    } catch {
      // Windows ignores POSIX chmod
    }
  } catch {
    // Non-fatal: in-memory cache still serves the active process
  }
}

function getQuoteStorePath() {
  const home = process.env.AIYTING_HOME || homedir();
  return path.join(home, ".aiyting", "recent-quotes.json");
}

function readQuoteStoreDisk() {
  const storePath = getQuoteStorePath();
  if (!existsSync(storePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(storePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeQuoteStoreDisk(record) {
  const storePath = getQuoteStorePath();
  const now = Date.now();
  const pruned = {};
  const entries = Object.entries(record)
    .filter(([, v]) => v && typeof v.expiresAtMs === "number" && v.expiresAtMs > now)
    .sort((a, b) => b[1].createdAt - a[1].createdAt)
    .slice(0, MAX_QUOTES_CACHED);
  for (const [k, v] of entries) pruned[k] = v;
  try {
    mkdirSync(path.dirname(storePath), { recursive: true, mode: 0o700 });
    writeFileSync(storePath, JSON.stringify(pruned, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(storePath, 0o600);
    } catch {
      // Windows ignores POSIX chmod
    }
  } catch {
    // Non-fatal: in-memory quoteStore still serves the active process
  }
}

export function buildFastToolDefinitions() {
  return [
    {
      name: "aiyting_model_specs",
      title: "速查全量模型起价与线路规格（极简+缓存）",
      description:
        "1 次调用极速返回 AIyting 全部模型的起价（同时含点数 fromCredits、人民币 fromYuan、最便宜线路 cheapestRoute 与 100点=¥1.00 换算，内置 5 分钟本地缓存）；传 query: \"<model_id>\" 可秒查该模型每条线路的比例、分辨率、时长与分档价格，不扣费。",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "可选关键词或模型 ID，例如 nano-banana-2.1、gpt-image、seedance、kling；传具体模型名时返回完整线路、比例、分辨率与分档价" },
          media_type: { type: "string", enum: ["image", "video", "all"], description: "默认 all" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    {
      name: "aiyting_quick_quote",
      title: "一步上传本地参考图 + 精准报价（不扣费）",
      description:
        "推荐首选！直接传本地图片路径（local_images / local_mask）或已有云端 reference_images（mediaId）+ 模型 + 提示词，插件自动算哈希、带重试并发无损直传 R2（同图及刚生成落盘的原图自动命中本地缓存免重传）并返回精确点数、人民币、余额与 quote_id。支持单图或批量 items。不扣费；请展示报价获用户确认后再调用 aiyting_run_quote。",
      inputSchema: {
        type: "object",
        properties: {
          model_id: { type: "string", description: "模型 ID，例如 nano-banana-2.1、gpt-image-2、seedance-2.0" },
          media_type: { type: "string", enum: ["image", "video"], description: "默认 image" },
          prompt: { type: "string", description: "单任务提示词（与 items 二选一）" },
          local_images: {
            type: "array",
            items: { type: "string" },
            maxItems: 16,
            description: "本地参考图文件路径列表（按图1、图2顺序），插件自动无损直传 R2",
          },
          local_mask: { type: "string", description: "可选：本地黑白遮罩文件路径（自动作为图2并标记 role=mask）" },
          reference_images: {
            type: "array",
            maxItems: 16,
            description: "可选：已有的 media_id 或 https 图片直链（将追加在 local_images 之后）",
          },
          ratio: { type: "string", description: "画面比例，如 1:1、3:4、16:9" },
          resolution: { type: "string", description: "分辨率，如 1K、2K、4K、720p" },
          quality: { type: "string", enum: ["low", "medium", "high"] },
          output_format: { type: "string", enum: ["png", "jpeg", "webp", "svg"] },
          duration: { type: "integer", minimum: 1, description: "视频时长（秒）" },
          count_per_route: { type: "integer", minimum: 1, maximum: 16, description: "每条线路出图数量，默认 1" },
          route_ids: { type: "array", items: { type: "string" }, maxItems: 16 },
          route_numbers: { type: "array", items: { type: "integer", minimum: 1 }, maxItems: 16 },
          route_names: { type: "array", items: { type: "string" }, maxItems: 16 },
          items: {
            type: "array",
            maxItems: 16,
            description: "批量套图模式（最多 16 组），每组可自带 prompt、local_images、local_mask、ratio、resolution、count_per_route 等，缺省继承顶层参数",
            items: {
              type: "object",
              properties: {
                prompt: { type: "string" },
                local_images: { type: "array", items: { type: "string" }, maxItems: 16 },
                local_mask: { type: "string" },
                reference_images: { type: "array", maxItems: 16 },
                model_id: { type: "string" },
                media_type: { type: "string", enum: ["image", "video"] },
                ratio: { type: "string" },
                resolution: { type: "string" },
                quality: { type: "string", enum: ["low", "medium", "high"] },
                output_format: { type: "string", enum: ["png", "jpeg", "webp", "svg"] },
                duration: { type: "integer", minimum: 1 },
                count_per_route: { type: "integer", minimum: 1, maximum: 16 },
                route_ids: { type: "array", items: { type: "string" }, maxItems: 16 },
                route_numbers: { type: "array", items: { type: "integer", minimum: 1 }, maxItems: 16 },
                route_names: { type: "array", items: { type: "string" }, maxItems: 16 },
              },
              required: ["prompt"],
            },
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    {
      name: "aiyting_run_quote",
      title: "确认报价并一步生成 + 断点续传保存原图（幂等防重扣）",
      description:
        "在用户明确确认 aiyting_quick_quote 报价后调用。内置幂等锁（同一 quote_id 重复调用只续等/续下原图，绝不二次扣费）和 HTTP/1.1 .part + Range 断点续传校验；即使下载中断也会完整返回 batchIds 和 mediaIds。",
      inputSchema: {
        type: "object",
        properties: {
          quote_id: { type: "string", description: "来自 aiyting_quick_quote 返回的 quote_id" },
          output_dir: { type: "string", description: "可选：无损原图保存目录；提供后自动断点续传校验落盘" },
          filename_prefix: { type: "string", description: "可选：保存文件名前缀，默认 aiyting" },
          wait: { type: "boolean", description: "是否自动等待任务结束并下载，默认 true" },
          max_wait_seconds: { type: "integer", minimum: 10, maximum: 300, description: "最多等待秒数，默认 180" },
          client_request_id: { type: "string", description: "可选幂等键（仅首次提交时生效）" },
        },
        required: ["quote_id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    {
      name: "aiyting_save_results",
      title: "续等任务并断点续传保存无损原图到本地",
      description:
        "等待已有 batch_id / batch_ids 完成，并通过 HTTP/1.1 .part + Range 断点续传校验把 R2 无损 2K/4K 原图或视频保存到本地 output_dir。",
      inputSchema: {
        type: "object",
        properties: {
          batch_id: { type: "string", description: "单个批次 ID（与 batch_ids 二选一）" },
          batch_ids: { type: "array", items: { type: "string" }, maxItems: 16, description: "批量批次 ID" },
          output_dir: { type: "string", description: "本地保存目录路径" },
          filename_prefix: { type: "string", description: "可选文件名前缀，默认 aiyting" },
          max_wait_seconds: { type: "integer", minimum: 5, maximum: 300, description: "最多等待秒数，默认 180" },
        },
        required: ["output_dir"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
  ];
}

export function createFastWorkflow({ remoteRpc, origin = "", getAccountCacheKey, makeToolResult }) {
  const uploadCache = new Map();
  const quoteStore = new Map();
  const specCache = new Map();
  let publicCatalogCache = null;

  function lookupUploadCache(accountKey, sha256) {
    const cacheKey = `${accountKey}:${sha256}`;
    const now = Date.now();
    const mem = uploadCache.get(cacheKey);
    if (mem?.mediaId && (!mem.updatedAt || now - mem.updatedAt <= UPLOAD_CACHE_TTL_MS)) {
      return { cacheKey, entry: mem };
    }
    const disk = readUploadCacheDisk()[cacheKey];
    if (disk?.mediaId && typeof disk.updatedAt === "number" && now - disk.updatedAt <= UPLOAD_CACHE_TTL_MS) {
      uploadCache.set(cacheKey, disk);
      return { cacheKey, entry: disk };
    }
    return null;
  }

  function rememberUploadCache(accountKey, sha256, entry) {
    if (!sha256 || !entry?.mediaId) return;
    const cacheKey = `${accountKey}:${sha256}`;
    const item = {
      mediaId: entry.mediaId,
      filename: entry.filename || "",
      size: typeof entry.size === "number" ? entry.size : 0,
      mimeType: entry.mimeType || "",
      updatedAt: Date.now(),
    };
    uploadCache.set(cacheKey, item);
    const disk = readUploadCacheDisk();
    disk[cacheKey] = item;
    writeUploadCacheDisk(disk);
  }

  function evictUploadCache(cacheKeys) {
    if (!Array.isArray(cacheKeys) || cacheKeys.length === 0) return;
    const disk = readUploadCacheDisk();
    let changed = false;
    for (const key of cacheKeys) {
      uploadCache.delete(key);
      if (Object.prototype.hasOwnProperty.call(disk, key)) {
        delete disk[key];
        changed = true;
      }
    }
    if (changed) writeUploadCacheDisk(disk);
  }

  function pruneQuotes() {
    const now = Date.now();
    for (const [id, entry] of quoteStore.entries()) {
      if (now - entry.createdAt > QUOTE_TTL_MS && !entry.submittedBatchIds) {
        quoteStore.delete(id);
      }
    }
    while (quoteStore.size > MAX_QUOTES_CACHED) {
      const oldest = quoteStore.keys().next().value;
      if (!oldest) break;
      quoteStore.delete(oldest);
    }
  }

  function recordSubmittedQuote(quoteId, accountKey, data) {
    const ledger = readSubmissionLedger();
    ledger[quoteId] = {
      accountKey,
      createdAt: Date.now(),
      batchIds: data.batchIds,
      chargedCredits: data.chargedCredits ?? null,
      remainingCredits: data.remainingCredits ?? null,
    };
    writeSubmissionLedger(ledger);
  }

  function lookupSubmittedQuote(quoteId, accountKey) {
    const mem = quoteStore.get(quoteId);
    if (mem && mem.accountKey === accountKey && Array.isArray(mem.submittedBatchIds) && mem.submittedBatchIds.length > 0) {
      return {
        batchIds: mem.submittedBatchIds,
        chargedCredits: mem.submittedChargedCredits ?? mem.chargedCredits ?? null,
        remainingCredits: mem.submittedRemainingCredits ?? null,
      };
    }
    const ledger = readSubmissionLedger();
    const disk = ledger[quoteId];
    if (disk && disk.accountKey === accountKey && Array.isArray(disk.batchIds) && disk.batchIds.length > 0) {
      return {
        batchIds: disk.batchIds,
        chargedCredits: disk.chargedCredits ?? null,
        remainingCredits: disk.remainingCredits ?? null,
      };
    }
    return null;
  }

  async function callRemoteTool(name, args, timeoutMs = 120_000) {
    const res = await remoteRpc(
      {
        jsonrpc: "2.0",
        id: `fast-${name}-${randomBytes(4).toString("hex")}`,
        method: "tools/call",
        params: { name, arguments: args },
      },
      { timeoutMs },
    );
    return parseRpcToolJson(res);
  }

  async function inspectLocalFile(rawPath) {
    const resolved = path.resolve(rawPath);
    const info = await stat(resolved).catch(() => null);
    if (!info || !info.isFile()) {
      throw new Error(`找不到本地文件：${rawPath}`);
    }
    if (info.size <= 0 || info.size > MAX_UPLOAD_BYTES) {
      throw new Error(`文件大小超出限制（需 1B ~ 10MB）：${rawPath}（当前 ${info.size} 字节）`);
    }
    const bytes = await readFile(resolved);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return {
      rawPath,
      resolved,
      filename: path.basename(resolved),
      mimeType: inferMime(resolved),
      size: bytes.byteLength,
      sha256,
      bytes,
    };
  }

  async function uploadLocalFiles(rawPaths) {
    const uniquePaths = uniqueStrings(rawPaths);
    if (uniquePaths.length === 0) {
      return { byPath: new Map(), uploadedCount: 0, reusedCount: 0, reusedCacheKeys: [] };
    }
    const accountKey = getAccountCacheKey();
    const byPath = new Map();
    const localPaths = [];
    let reusedCount = 0;
    const reusedCacheKeys = [];

    for (const p of uniquePaths) {
      if (/^(aiyting-media:|https?:\/\/)/i.test(p)) {
        byPath.set(p, p);
        reusedCount += 1;
      } else {
        localPaths.push(p);
      }
    }

    const inspected = await Promise.all(localPaths.map((p) => inspectLocalFile(p)));
    const toUpload = [];

    for (const file of inspected) {
      const hit = lookupUploadCache(accountKey, file.sha256);
      if (hit?.entry?.mediaId) {
        byPath.set(file.rawPath, hit.entry.mediaId);
        reusedCacheKeys.push(hit.cacheKey);
        reusedCount += 1;
      } else {
        toUpload.push(file);
      }
    }

    let uploadedCount = 0;
    for (let offset = 0; offset < toUpload.length; offset += MAX_UPLOAD_CHUNK) {
      const chunk = toUpload.slice(offset, offset + MAX_UPLOAD_CHUNK);
      const reqFiles = chunk.map((f) => ({
        filename: f.filename,
        mime_type: f.mimeType,
        size: f.size,
        sha256: f.sha256,
      }));
      const prepared = await callRemoteTool("aiyting_create_upload_url", { files: reqFiles }, 30_000);
      if (!prepared.ok || !Array.isArray(prepared.data?.uploads)) {
        throw new Error(`申请 R2 直传地址失败：${prepared.error || "服务端返回格式异常"}`);
      }

      const uploads = prepared.data.uploads;
      const pendingPairs = [];

      for (let i = 0; i < chunk.length; i += 1) {
        const file = chunk[i];
        const slot = uploads.find((u) => u.index === i) || uploads[i];
        if (!slot) throw new Error(`缺少第 ${i + 1} 张图的上传会话信息：${file.filename}`);

        if (slot.status === "completed" && typeof slot.mediaId === "string" && slot.mediaId) {
          rememberUploadCache(accountKey, file.sha256, {
            mediaId: slot.mediaId,
            filename: file.filename,
            size: file.size,
            mimeType: file.mimeType,
          });
          byPath.set(file.rawPath, slot.mediaId);
          reusedCount += 1;
        } else if (slot.status === "pending" && slot.uploadUrl && slot.sessionId) {
          pendingPairs.push({ file, slot });
        } else {
          throw new Error(`文件 ${file.filename} 上传会话状态异常：${slot.status || "unknown"}`);
        }
      }

      if (pendingPairs.length > 0) {
        await Promise.all(
          pendingPairs.map(async ({ file, slot }) => {
            const headers = {
              "Content-Type": file.mimeType,
              "If-None-Match": "*",
              ...(slot.headers && typeof slot.headers === "object" ? slot.headers : {}),
            };
            await putBytesWithRetry(slot.uploadUrl, headers, file.bytes, `uploadUrl(${file.filename})`);
          }),
        );

        const sessionIds = pendingPairs.map((p) => p.slot.sessionId);
        const completed = await callRemoteTool(
          "aiyting_complete_upload",
          sessionIds.length === 1 ? { session_id: sessionIds[0] } : { session_ids: sessionIds },
          45_000,
        );
        if (!completed.ok) {
          throw new Error(`校验上传图片失败：${completed.error}`);
        }

        const outcomes = Array.isArray(completed.data?.outcomes)
          ? completed.data.outcomes
          : completed.data?.mediaId
            ? [{ sessionId: completed.data.sessionId || sessionIds[0], ok: true, mediaId: completed.data.mediaId }]
            : [];

        for (const { file, slot } of pendingPairs) {
          const hit = outcomes.find((o) => String(o.sessionId).toLowerCase() === String(slot.sessionId).toLowerCase());
          if (!hit || hit.ok === false || !hit.mediaId) {
            const errMsg = hit?.error?.message || "服务端校验未通过（请确认图片未损坏）";
            throw new Error(`图片 ${file.filename} 入库失败：${errMsg}`);
          }
          rememberUploadCache(accountKey, file.sha256, {
            mediaId: hit.mediaId,
            filename: file.filename,
            size: file.size,
            mimeType: file.mimeType,
          });
          byPath.set(file.rawPath, hit.mediaId);
          uploadedCount += 1;
        }
      }
    }

    return { byPath, uploadedCount, reusedCount, reusedCacheKeys };
  }

  function buildReferenceImages({ local_images, local_mask, reference_images }, byPath) {
    const out = [];
    const localList = Array.isArray(local_images) ? local_images : [];
    const resolvedLocal = localList
      .map((p) => (typeof p === "string" ? byPath.get(p.trim()) : null))
      .filter(Boolean);

    if (resolvedLocal.length > 0) {
      out.push(resolvedLocal[0]);
      if (typeof local_mask === "string" && local_mask.trim()) {
        const maskId = byPath.get(local_mask.trim());
        if (maskId) out.push({ media_id: maskId, role: "mask" });
      }
      for (let i = 1; i < resolvedLocal.length; i += 1) {
        out.push(resolvedLocal[i]);
      }
    } else if (typeof local_mask === "string" && local_mask.trim()) {
      const maskId = byPath.get(local_mask.trim());
      if (maskId) out.push({ media_id: maskId, role: "mask" });
    }

    if (Array.isArray(reference_images)) {
      for (const ref of reference_images) out.push(ref);
    }
    return out;
  }

  function formatCatalogModel(fullModel, { includeRoutes = false, compactList = false } = {}) {
    const rawRoutes = Array.isArray(fullModel?.routes) ? fullModel.routes : [];
    const routes = rawRoutes.map((rt, idx) => distillRoute(rt, idx, { includePriceTiers: includeRoutes }));

    const availablePairs = rawRoutes
      .map((raw, idx) => ({ raw, route: routes[idx] }))
      .filter((pair) => typeof pair.route?.fromCredits === "number");
    const preferredPairs = availablePairs.filter(
      (pair) => pair.raw?.availability !== "unavailable" && pair.raw?.availability !== "disabled",
    );
    const pool = preferredPairs.length > 0 ? preferredPairs : availablePairs;

    let bestPair = null;
    for (const pair of pool) {
      if (!bestPair || pair.route.fromCredits < bestPair.route.fromCredits) {
        bestPair = pair;
      }
    }
    const bestRoute = bestPair?.route || routes[0] || null;
    const bestRaw = bestPair?.raw || rawRoutes[0] || null;

    const modelFromCredits =
      bestPair !== null
        ? bestPair.route.fromCredits
        : typeof fullModel?.fromCredits === "number"
          ? fullModel.fromCredits
          : null;
    const modelBillingUnit = bestPair?.route?.billingUnit || fullModel?.billingUnit || "request";
    const modelPerTokens = bestPair?.route?.perTokens ?? fullModel?.perTokens ?? null;
    const modelFromYuan =
      bestPair?.route?.fromYuan ||
      (modelFromCredits !== null ? formatYuan(modelFromCredits, modelBillingUnit, modelPerTokens) : null);
    const cheapestRoute = bestPair?.route?.routeName || null;
    const routeCount = typeof fullModel?.routeCount === "number" ? fullModel.routeCount : routes.length;
    const modelModes =
      Array.isArray(fullModel?.modes) && fullModel.modes.length > 0
        ? fullModel.modes
        : uniqueStrings(routes.flatMap((r) => (Array.isArray(r.modes) ? r.modes : [])));

    const displayName = fullModel.displayName || fullModel.modelId;
    const omitRedundantName = compactList && displayName === fullModel.modelId;

    // Compact summary specs of the cheapest route so model selection works in 1 round-trip
    let summarySpecs = {};
    if (!includeRoutes && bestRoute) {
      const ratiosStr = formatCompactRatios(bestRoute.ratios, compactList);
      const durationsStr = formatCompactDurations(bestRoute.durations);
      const rawNote = typeof bestRaw?.summary === "string" ? bestRaw.summary.trim() : "";
      const cheapestNote = rawNote ? rawNote.slice(0, 40) : "";
      const mode0Defaults = bestRaw?.capabilities?.modes?.[0]?.defaults;
      const defParts = [];
      if (mode0Defaults?.ratio) defParts.push(String(mode0Defaults.ratio));
      if (mode0Defaults?.resolution) defParts.push(String(mode0Defaults.resolution));
      if (mode0Defaults?.duration) defParts.push(`${mode0Defaults.duration}s`);
      summarySpecs = {
        ...(cheapestNote ? { cheapestNote } : {}),
        ...(defParts.length > 0 ? { defaultSpec: defParts.join("/") } : {}),
        ...(Array.isArray(bestRoute.resolutions) && bestRoute.resolutions.length > 0
          ? { resolutions: bestRoute.resolutions }
          : {}),
        ...(ratiosStr ? { ratios: ratiosStr } : {}),
        ...(durationsStr ? { durations: durationsStr } : {}),
        ...(typeof bestRoute.maxReferenceImages === "number" && bestRoute.maxReferenceImages > 0
          ? { maxRef: bestRoute.maxReferenceImages }
          : {}),
      };
    }

    return {
      model_id: fullModel.modelId,
      ...(!omitRedundantName ? { name: displayName } : {}),
      type: fullModel.type,
      ...(routeCount > 0 ? { routeCount } : {}),
      ...(modelFromCredits !== null ? { fromCredits: modelFromCredits } : {}),
      ...(modelFromYuan ? { fromYuan: modelFromYuan } : {}),
      ...(modelBillingUnit && modelBillingUnit !== "request" ? { billingUnit: modelBillingUnit } : {}),
      ...(modelBillingUnit === "token" && modelPerTokens ? { perTokens: modelPerTokens } : {}),
      ...(cheapestRoute ? { cheapestRoute } : {}),
      ...(modelModes.length > 0 ? { modes: modelModes } : {}),
      ...summarySpecs,
      ...(fullModel.bestFor ? { bestFor: fullModel.bestFor } : {}),
      ...(includeRoutes && routes.length > 0 ? { routes } : {}),
    };
  }

  async function loadPublicCatalog() {
    if (!origin) return null;
    const now = Date.now();
    if (publicCatalogCache && publicCatalogCache.expiresAt > now) {
      return { models: publicCatalogCache.models, fromCache: true };
    }
    const headers = publicCatalogCache?.etag ? { "If-None-Match": publicCatalogCache.etag } : {};
    const res = await fetchJsonWithRetry(`${origin}/api/generation-catalog`, headers, CATALOG_TIMEOUT_MS);
    if (res.ok && res.status === 304 && publicCatalogCache) {
      publicCatalogCache.expiresAt = Date.now() + SPEC_CACHE_TTL_MS;
      return { models: publicCatalogCache.models, fromCache: true };
    }
    if (res.ok && Array.isArray(res.data?.models) && res.data.models.length > 0) {
      publicCatalogCache = {
        expiresAt: Date.now() + SPEC_CACHE_TTL_MS,
        etag: res.etag || null,
        models: res.data.models,
      };
      return { models: publicCatalogCache.models, fromCache: false };
    }
    return null;
  }

  async function fetchCompactSpecs({ query = "", media_type = "all" } = {}) {
    const qRaw = String(query || "").trim();
    const q = qRaw.toLowerCase();

    // Primary ultra-fast path: single gzip + ETag public catalog fetch (~1s cold, <1ms cached)
    const catalog = await loadPublicCatalog();
    if (catalog && Array.isArray(catalog.models) && catalog.models.length > 0) {
      const scoped = catalog.models.filter((m) => {
        if (media_type === "image") return m.type === "image";
        if (media_type === "video") return m.type === "video";
        return m.type === "image" || m.type === "video";
      });

      let matched = scoped;
      if (q) {
        const exact = scoped.filter(
          (m) => String(m.modelId || "").toLowerCase() === q || String(m.displayName || "").toLowerCase() === q,
        );
        matched =
          exact.length > 0
            ? exact
            : scoped.filter((m) => `${m.modelId || ""} ${m.displayName || ""}`.toLowerCase().includes(q));
      }

      const includeRoutes = Boolean(q && matched.length > 0 && matched.length <= 3);
      const compactList = !includeRoutes && matched.length > 15;
      return {
        creditRate: CREDIT_RATE_NOTE,
        source: catalog.fromCache ? "catalog-cache" : "catalog-live",
        matched: matched.length,
        ...(includeRoutes
          ? {}
          : { hint: "列表已附带最便宜线路的默认规格/分辨率/比例；传 query: \"<model_id>\" 可秒查该模型全部线路与分档价（走本地缓存）。" }),
        models: matched.slice(0, 40).map((m) => formatCatalogModel(m, { includeRoutes, compactList })),
      };
    }

    // Fallback path: MCP aiyting_list_models (used for custom endpoints / mock servers without /api/generation-catalog)
    const cacheKey = `${getAccountCacheKey()}:${media_type}:${q}`;
    const cached = specCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }

    if (qRaw && /^[a-zA-Z0-9._-]+$/.test(qRaw)) {
      const direct = await callRemoteTool(
        "aiyting_list_models",
        { model_id: qRaw, media_type, detail: "routes" },
        20_000,
      );
      if (direct.ok && Array.isArray(direct.data?.models) && direct.data.models.length > 0) {
        const value = {
          creditRate: CREDIT_RATE_NOTE,
          source: "mcp-fallback",
          matched: direct.data.models.length,
          models: direct.data.models.map((m) => formatCatalogModel(m, { includeRoutes: true })),
        };
        specCache.set(cacheKey, { expiresAt: Date.now() + SPEC_CACHE_TTL_MS, value });
        return value;
      }
    }

    let rawModels = [];
    if (media_type === "all") {
      const [imgRes, vidRes] = await Promise.all([
        callRemoteTool("aiyting_list_models", { media_type: "image", detail: "compact" }, 20_000),
        callRemoteTool("aiyting_list_models", { media_type: "video", detail: "compact" }, 20_000),
      ]);
      if (!imgRes.ok && !vidRes.ok) {
        throw new Error(imgRes.error || vidRes.error || "查询模型目录失败");
      }
      if (imgRes.ok && Array.isArray(imgRes.data?.models)) rawModels.push(...imgRes.data.models);
      if (vidRes.ok && Array.isArray(vidRes.data?.models)) rawModels.push(...vidRes.data.models);
    } else {
      const mcpCatalog = await callRemoteTool("aiyting_list_models", { media_type, detail: "compact" }, 20_000);
      if (!mcpCatalog.ok) {
        throw new Error(mcpCatalog.error || "查询模型目录失败");
      }
      rawModels = Array.isArray(mcpCatalog.data?.models) ? mcpCatalog.data.models : [];
    }

    const matched = q
      ? rawModels.filter((m) => `${m.modelId || ""} ${m.displayName || ""}`.toLowerCase().includes(q))
      : rawModels;

    let value;
    if (q && matched.length > 0 && matched.length <= 3) {
      const detailed = await Promise.all(
        matched.map(async (m) => {
          const r = await callRemoteTool(
            "aiyting_list_models",
            { model_id: m.modelId, media_type: m.type === "video" ? "video" : "image", detail: "routes" },
            20_000,
          );
          const fullModel = r.ok && Array.isArray(r.data?.models) ? r.data.models[0] : m;
          return formatCatalogModel(fullModel, { includeRoutes: true });
        }),
      );
      value = { creditRate: CREDIT_RATE_NOTE, source: "mcp-fallback", matched: detailed.length, models: detailed };
    } else {
      value = {
        creditRate: CREDIT_RATE_NOTE,
        source: "mcp-fallback",
        matched: matched.length,
        hint: "传 query: \"<model_id>\" 可直接查看该模型每条线路的完整比例、分辨率与起价。",
        models: matched.slice(0, 40).map((m) => formatCatalogModel(m, { includeRoutes: false })),
      };
    }

    specCache.set(cacheKey, { expiresAt: Date.now() + SPEC_CACHE_TTL_MS, value });
    return value;
  }

  function describeBatchProgress(batches, elapsedSec) {
    let totalChildren = 0;
    let doneChildren = 0;
    let hasRunning = false;
    let hasQueued = false;
    for (const b of batches || []) {
      const bStatus = String(b?.status || "").toLowerCase();
      if (bStatus === "running" || bStatus === "processing") hasRunning = true;
      if (bStatus === "queued" || bStatus === "pending") hasQueued = true;
      if (Array.isArray(b?.children) && b.children.length > 0) {
        totalChildren += b.children.length;
        for (const c of b.children) {
          const st = String(c?.status || "").toLowerCase();
          if (st === "completed" || st === "succeeded") doneChildren += 1;
          else if (st === "running" || st === "processing") hasRunning = true;
          else if (st === "queued" || st === "pending") hasQueued = true;
        }
      }
    }
    const stage = hasRunning ? "渲染生成中" : hasQueued ? "排队中" : "云端处理中";
    const countNote = totalChildren > 1 ? `，已完成 ${doneChildren}/${totalChildren}` : "";
    return `${stage}（已等待 ${elapsedSec} 秒${countNote}）`;
  }

  async function waitAndDownload({ batchIds, outputDir, filenamePrefix, maxWaitSeconds = 180, emitProgress = null }) {
    const notify = (progress, message) => {
      if (typeof emitProgress === "function") {
        try {
          emitProgress(progress, 100, message);
        } catch {
          // Never interrupt generation on notification error
        }
      }
    };

    const waitStartedAt = Date.now();
    const maxSec = Math.min(300, Math.max(5, Number(maxWaitSeconds) || 180));
    const deadline = waitStartedAt + maxSec * 1000;
    let lastPayload = null;
    let statusInfo = { allTerminal: false, pendingBatchIds: [...batchIds], failures: [], batches: [] };
    let pollRound = 0;

    while (true) {
      const remainingSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      const chunkSec = Math.min(POLL_CHUNK_SECONDS, remainingSec);
      const pollArgs =
        batchIds.length === 1
          ? { batch_id: batchIds[0], timeout_seconds: chunkSec, include_images: false, persist_media: "new" }
          : { batch_ids: batchIds, wait_mode: "all", timeout_seconds: chunkSec, include_images: false, persist_media: "new" };

      const polled = await callRemoteTool("aiyting_wait_for_task", pollArgs, (chunkSec + 25) * 1000);
      if (!polled.ok) {
        return {
          allTerminal: false,
          pendingBatchIds: batchIds,
          failures: [{ error: `轮询状态异常：${polled.error}` }],
          savedFiles: [],
          failedDownloads: [],
          mediaIds: [],
          mediaCount: 0,
          timings: { waitMs: Date.now() - waitStartedAt, downloadMs: 0 },
        };
      }
      lastPayload = polled.data;
      statusInfo = extractBatchStatus(lastPayload, batchIds);
      pollRound += 1;
      if (statusInfo.allTerminal || Date.now() >= deadline) break;

      const elapsedSec = Math.max(1, Math.round((Date.now() - waitStartedAt) / 1000));
      const pct = Math.min(82, 18 + Math.round((elapsedSec / Math.max(30, maxSec * 0.6)) * 64));
      notify(pct, describeBatchProgress(statusInfo.batches, elapsedSec));
    }

    const waitMs = Date.now() - waitStartedAt;
    const mediaItems = collectMediaItemsFromTask(lastPayload);
    const mediaIds = uniqueStrings(mediaItems.map((m) => m.mediaId));
    const savedFiles = [];
    const failedDownloads = [];
    const downloadStartedAt = Date.now();

    if (outputDir && mediaItems.length > 0) {
      notify(86, `云端已出图（共 ${mediaItems.length} 个文件），正在校验并无损下载原图...`);
      const targetDir = path.resolve(outputDir);
      await mkdir(targetDir, { recursive: true });
      const prefix = sanitizePrefix(filenamePrefix);

      const needRenew = mediaItems.filter((m) => !m.downloadUrl && m.mediaId);
      if (needRenew.length > 0) {
        const renewed = await callRemoteTool(
          "aiyting_get_download_url",
          needRenew.length === 1
            ? { media_id: needRenew[0].mediaId }
            : { media_ids: needRenew.map((m) => m.mediaId) },
          20_000,
        );
        if (renewed.ok && renewed.data) {
          const list = Array.isArray(renewed.data.items)
            ? renewed.data.items
            : renewed.data.downloadUrl
              ? [renewed.data]
              : [];
          for (const entry of list) {
            const match = needRenew.find((m) => m.mediaId === entry.mediaId);
            if (match && entry.downloadUrl) match.downloadUrl = entry.downloadUrl;
          }
        }
      }

      let finishedFiles = 0;
      await Promise.all(
        mediaItems.map(async (item, index) => {
          const fetchUrl = item.downloadUrl || item.url;
          if (!fetchUrl) {
            failedDownloads.push({ index: index + 1, batchId: item.batchId, mediaId: item.mediaId, error: "缺少可下载直链" });
            return;
          }
          const idxStr = String(index + 1).padStart(2, "0");
          try {
            const dl = await downloadWithResume(fetchUrl, targetDir, `${prefix}-${idxStr}`, item.mimeType);
            let dims = null;
            if (dl.bytes > 0 && dl.bytes <= 30 * 1024 * 1024) {
              try {
                const downloadedBytes = await readFile(dl.path);
                dims = readImageDimensions(downloadedBytes);
                if (item.mediaId) {
                  const sha256 = createHash("sha256").update(downloadedBytes).digest("hex");
                  rememberUploadCache(getAccountCacheKey(), sha256, {
                    mediaId: item.mediaId,
                    filename: path.basename(dl.path),
                    size: dl.bytes,
                    mimeType: dl.contentType || item.mimeType || inferMime(dl.path),
                  });
                }
              } catch {
                // Best-effort metadata & cache warm; never fail a completed download
              }
            }
            const fileRecord = {
              path: dl.path,
              bytes: dl.bytes,
              ...(dims ? { width: dims.width, height: dims.height, dimensions: `${dims.width}x${dims.height}` } : {}),
              mimeType: dl.contentType || item.mimeType || null,
              attempts: dl.attempts,
              mediaId: item.mediaId,
              batchId: item.batchId,
            };
            savedFiles.push(fileRecord);
            finishedFiles += 1;
            const sizeMb = (dl.bytes / (1024 * 1024)).toFixed(2);
            const dimLabel = dims ? `${dims.width}x${dims.height}，` : "";
            notify(
              86 + Math.round((finishedFiles / mediaItems.length) * 12),
              `已保存 ${finishedFiles}/${mediaItems.length}：${path.basename(dl.path)}（${dimLabel}${sizeMb} MB）`,
            );
          } catch (error) {
            failedDownloads.push({
              index: index + 1,
              batchId: item.batchId,
              mediaId: item.mediaId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }),
      );
      savedFiles.sort((a, b) => a.path.localeCompare(b.path));
    }

    const downloadMs = outputDir && mediaItems.length > 0 ? Date.now() - downloadStartedAt : 0;
    if (statusInfo.allTerminal && failedDownloads.length === 0) {
      notify(100, savedFiles.length > 0 ? `已完成，共保存 ${savedFiles.length} 个无损原图文件` : "云端任务已完成");
    }

    return {
      allTerminal: statusInfo.allTerminal,
      pendingBatchIds: statusInfo.pendingBatchIds,
      failures: statusInfo.failures,
      savedFiles,
      failedDownloads,
      mediaIds,
      mediaCount: mediaItems.length,
      timings: { waitMs, downloadMs, pollRounds: pollRound },
    };
  }

  async function handleFastTool(name, args, context = {}) {
    const emitProgress = typeof context?.emitProgress === "function" ? context.emitProgress : null;
    if (name === "aiyting_model_specs") {
      const specs = await fetchCompactSpecs({
        query: args?.query,
        media_type: args?.media_type || "all",
      });
      return makeToolResult(specs);
    }

    if (name === "aiyting_quick_quote") {
      pruneQuotes();
      const allPaths = [];
      const collectPaths = (obj) => {
        if (!obj || typeof obj !== "object") return;
        if (Array.isArray(obj.local_images)) {
          for (const p of obj.local_images) if (typeof p === "string" && p.trim()) allPaths.push(p.trim());
        }
        if (typeof obj.local_mask === "string" && obj.local_mask.trim()) {
          allPaths.push(obj.local_mask.trim());
        }
      };
      collectPaths(args);
      if (Array.isArray(args?.items)) {
        for (const item of args.items) collectPaths(item);
      }

      let { byPath, uploadedCount, reusedCount, reusedCacheKeys } = await uploadLocalFiles(allPaths);

      const passKeys = [
        "model_id",
        "media_type",
        "prompt",
        "ratio",
        "resolution",
        "quality",
        "output_format",
        "duration",
        "count_per_route",
        "route_ids",
        "route_numbers",
        "route_names",
      ];
      const buildEstimateArgs = (resolvedMap) => {
        const outArgs = {};
        for (const k of passKeys) {
          if (args?.[k] !== undefined) outArgs[k] = args[k];
        }
        const topRefs = buildReferenceImages(args || {}, resolvedMap);
        if (topRefs.length > 0) outArgs.reference_images = topRefs;
        if (Array.isArray(args?.items) && args.items.length > 0) {
          outArgs.items = args.items.map((item) => {
            const out = {};
            for (const k of passKeys) {
              if (item?.[k] !== undefined) out[k] = item[k];
            }
            const itemRefs = buildReferenceImages(item || {}, resolvedMap);
            if (itemRefs.length > 0) out.reference_images = itemRefs;
            return out;
          });
        }
        return outArgs;
      };

      let estimateArgs = buildEstimateArgs(byPath);
      let quoteRes = await callRemoteTool("aiyting_estimate_cost", estimateArgs, 30_000);

      // Self-heal if a cached mediaId was deleted/expired on cloud: evict and cleanly re-upload once
      if (
        !quoteRes.ok &&
        reusedCacheKeys.length > 0 &&
        /media|not found|不存在|已删除|失效|无权访问/i.test(String(quoteRes.error || ""))
      ) {
        evictUploadCache(reusedCacheKeys);
        const retryUpload = await uploadLocalFiles(allPaths);
        byPath = retryUpload.byPath;
        uploadedCount = retryUpload.uploadedCount;
        reusedCount = retryUpload.reusedCount;
        estimateArgs = buildEstimateArgs(byPath);
        quoteRes = await callRemoteTool("aiyting_estimate_cost", estimateArgs, 30_000);
      }
      if (!quoteRes.ok) {
        let availableSpecs = null;
        if (typeof args?.model_id === "string" && args.model_id.trim()) {
          availableSpecs = await fetchCompactSpecs({
            query: args.model_id.trim(),
            media_type: args.media_type || "all",
          }).catch(() => null);
        }
        return makeToolResult(
          {
            ok: false,
            error: quoteRes.error,
            uploadedCount,
            reusedCount,
            ...(availableSpecs ? { availableSpecs } : {}),
          },
          `报价失败：${quoteRes.error}`,
          true,
        );
      }

      const q = quoteRes.data || {};
      const chargedCredits = typeof q.chargedCredits === "number" ? q.chargedCredits : null;
      const balanceCredits = typeof q.balanceCredits === "number" ? q.balanceCredits : null;
      const quoteId = `qt_${randomBytes(5).toString("hex")}`;
      const createdAt = Date.now();
      const expiresAtMs = createdAt + QUOTE_TTL_MS;
      const expiresAt = new Date(expiresAtMs).toISOString();
      const quoteEntry = {
        createdAt,
        expiresAtMs,
        expiresAt,
        accountKey: getAccountCacheKey(),
        generateArgs: estimateArgs,
        clientRequestId: `agt_${quoteId}`,
        chargedCredits,
        modelId: q.modelId || args?.model_id || null,
        submittedBatchIds: null,
        submittedChargedCredits: null,
        submittedRemainingCredits: null,
      };
      quoteStore.set(quoteId, quoteEntry);
      const diskQuotes = readQuoteStoreDisk();
      diskQuotes[quoteId] = quoteEntry;
      writeQuoteStoreDisk(diskQuotes);

      const compact = {
        quote_id: quoteId,
        expiresAt,
        validForMinutes: QUOTE_VALID_MINUTES,
        model_id: q.modelId || args?.model_id || null,
        totalResults: q.totalResults ?? null,
        chargedCredits,
        chargedYuan: formatYuan(chargedCredits),
        balanceCredits,
        sufficientBalance:
          q.sufficientBalance ?? (balanceCredits !== null && chargedCredits !== null ? balanceCredits >= chargedCredits : null),
        uploadedCount,
        reusedCount,
        mediaIds: Array.from(byPath.values()),
        routes: Array.isArray(q.routes) ? q.routes : undefined,
        items: Array.isArray(q.items)
          ? q.items.map((it) => ({
              index: it.index,
              modelId: it.modelId,
              chargedCredits: it.chargedCredits,
              totalResults: it.totalResults,
              normalizedParams: it.normalizedParams,
            }))
          : undefined,
        normalizedParams: q.normalizedParams,
        next: `请向用户确认报价（${chargedCredits ?? "?"} 点${formatYuan(chargedCredits) ? ` / ${formatYuan(chargedCredits)}` : ""}，当前余额 ${balanceCredits ?? "?"} 点，报价 ${QUOTE_VALID_MINUTES} 分钟内有效至 ${expiresAt}）；用户同意后调用 aiyting_run_quote({ quote_id: "${quoteId}", output_dir: "<输出目录>" })。`,
      };
      return makeToolResult(compact);
    }

    if (name === "aiyting_run_quote") {
      pruneQuotes();
      const startedAt = Date.now();
      const notifyRun = (progress, message) => {
        if (emitProgress) {
          try {
            emitProgress(progress, 100, message);
          } catch {
            // Ignore progress error
          }
        }
      };
      const quoteId = typeof args?.quote_id === "string" ? args.quote_id.trim() : "";
      const accountKey = getAccountCacheKey();
      const existingSub = quoteId ? lookupSubmittedQuote(quoteId, accountKey) : null;

      let batchIds = [];
      let chargedCredits = null;
      let remainingCredits = null;
      let reusedSubmission = false;
      let submitMs = 0;

      if (existingSub) {
        // Idempotent resume: already paid & submitted — NEVER call aiyting_generate again!
        batchIds = existingSub.batchIds;
        chargedCredits = existingSub.chargedCredits;
        remainingCredits = existingSub.remainingCredits;
        reusedSubmission = true;
        notifyRun(15, "检测到该报价已提交，正在续等并下载原图（不重复扣费）...");
      } else {
        let saved = quoteId ? quoteStore.get(quoteId) : null;
        if (!saved && quoteId) {
          const diskEntry = readQuoteStoreDisk()[quoteId];
          if (diskEntry && diskEntry.accountKey === accountKey && typeof diskEntry.expiresAtMs === "number" && diskEntry.expiresAtMs > Date.now()) {
            saved = diskEntry;
            quoteStore.set(quoteId, saved);
          }
        }
        if (!saved || saved.accountKey !== accountKey || (typeof saved.expiresAtMs === "number" && saved.expiresAtMs <= Date.now())) {
          return makeToolResult(
            { error: `quote_id 不存在或已过期（报价 ${QUOTE_VALID_MINUTES} 分钟有效），请先重新调用 aiyting_quick_quote 获取最新报价。` },
            "quote_id 不存在或已过期",
            true,
          );
        }

        notifyRun(5, "正在向 AIyting 云端提交生成任务...");
        const genArgs = {
          ...saved.generateArgs,
          client_request_id:
            typeof args?.client_request_id === "string" && args.client_request_id.trim()
              ? args.client_request_id.trim()
              : saved.clientRequestId,
        };

        const submitStartedAt = Date.now();
        const genRes = await callRemoteTool("aiyting_generate", genArgs, 45_000);
        submitMs = Date.now() - submitStartedAt;
        if (!genRes.ok) {
          return makeToolResult({ error: genRes.error, details: genRes.data }, `提交生成失败：${genRes.error}`, true);
        }

        const g = genRes.data || {};
        batchIds = Array.isArray(g.batchIds)
          ? g.batchIds.filter((id) => typeof id === "string" && id)
          : typeof g.batchId === "string" && g.batchId
            ? [g.batchId]
            : [];

        if (batchIds.length === 0) {
          return makeToolResult({ error: "提交成功但未返回 batchId", raw: g }, "未返回 batchId", true);
        }

        chargedCredits = g.totalChargedCredits ?? g.chargedCredits ?? saved.chargedCredits;
        remainingCredits = g.remainingCredits ?? null;
        saved.submittedBatchIds = batchIds;
        saved.submittedChargedCredits = chargedCredits;
        saved.submittedRemainingCredits = remainingCredits;
        recordSubmittedQuote(quoteId, accountKey, { batchIds, chargedCredits, remainingCredits });
        notifyRun(15, "云端已受理任务，正在排队/渲染中...");
      }

      const shouldWait = args?.wait !== false;
      if (!shouldWait) {
        return makeToolResult({
          status: "submitted",
          reusedSubmission,
          batchIds,
          chargedCredits,
          remainingCredits,
          next: `稍后可调用 aiyting_run_quote({ quote_id: "${quoteId}", output_dir: "<输出目录>" }) 或 aiyting_save_results({ batch_ids: ${JSON.stringify(batchIds)}, output_dir: "<输出目录>" }) 续等并保存无损原图（不会重复扣费）。`,
        });
      }

      const done = await waitAndDownload({
        batchIds,
        outputDir: args?.output_dir,
        filenamePrefix: args?.filename_prefix,
        maxWaitSeconds: args?.max_wait_seconds ?? 180,
        emitProgress,
      });

      const hasDlFailure = done.failedDownloads.length > 0;
      const cloudSucceeded = done.mediaCount > 0;
      const status = !done.allTerminal
        ? "running"
        : hasDlFailure
          ? "download_incomplete"
          : done.failures.length > 0 && !cloudSucceeded
            ? "failed"
            : "completed";

      return makeToolResult({
        status,
        cloudSucceeded,
        reusedSubmission,
        quote_id: quoteId,
        batchIds,
        mediaIds: done.mediaIds,
        chargedCredits,
        remainingCredits,
        savedFiles: done.savedFiles,
        failedDownloads: done.failedDownloads,
        mediaCount: done.mediaCount,
        pendingBatchIds: done.pendingBatchIds,
        failures: done.failures,
        timings: {
          submitMs,
          waitMs: done.timings?.waitMs ?? 0,
          downloadMs: done.timings?.downloadMs ?? 0,
          totalSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
        },
        ...(hasDlFailure
          ? {
              next: `云端已扣费并出图成功（切勿重新生成），仅本地下载未完成。请直接重调 aiyting_run_quote({ quote_id: "${quoteId}", output_dir: ${JSON.stringify(args?.output_dir || ".")} }) 或 aiyting_save_results({ batch_ids: ${JSON.stringify(batchIds)}, output_dir: ${JSON.stringify(args?.output_dir || ".")} }) 断点续传下载原图，不会重复扣费。`,
            }
          : !done.allTerminal
            ? {
                next: `仍有任务在进行中（已扣费），请直接重调 aiyting_run_quote({ quote_id: "${quoteId}", output_dir: ${JSON.stringify(args?.output_dir || ".")} }) 或 aiyting_save_results({ batch_ids: ${JSON.stringify(done.pendingBatchIds)}, output_dir: ${JSON.stringify(args?.output_dir || ".")} }) 续等落盘，不会重复扣费。`,
              }
            : {}),
      });
    }

    if (name === "aiyting_save_results") {
      const startedAt = Date.now();
      const batchIds = Array.isArray(args?.batch_ids)
        ? uniqueStrings(args.batch_ids)
        : typeof args?.batch_id === "string" && args.batch_id.trim()
          ? [args.batch_id.trim()]
          : [];
      if (batchIds.length === 0) {
        return makeToolResult({ error: "请提供 batch_id 或 batch_ids。" }, "缺少 batch_id", true);
      }
      if (typeof args?.output_dir !== "string" || !args.output_dir.trim()) {
        return makeToolResult({ error: "请提供本地保存目录 output_dir。" }, "缺少 output_dir", true);
      }

      const done = await waitAndDownload({
        batchIds,
        outputDir: args.output_dir,
        filenamePrefix: args?.filename_prefix,
        maxWaitSeconds: args?.max_wait_seconds ?? 180,
        emitProgress,
      });

      return makeToolResult({
        status: !done.allTerminal ? "running" : done.failedDownloads.length > 0 ? "download_incomplete" : "completed",
        cloudSucceeded: done.mediaCount > 0,
        batchIds,
        mediaIds: done.mediaIds,
        savedFiles: done.savedFiles,
        failedDownloads: done.failedDownloads,
        mediaCount: done.mediaCount,
        pendingBatchIds: done.pendingBatchIds,
        failures: done.failures,
        timings: {
          waitMs: done.timings?.waitMs ?? 0,
          downloadMs: done.timings?.downloadMs ?? 0,
          totalSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
        },
      });
    }

    return makeToolResult({ error: `Unknown fast tool: ${name}` }, `Unknown fast tool: ${name}`, true);
  }

  return {
    fastToolNames: new Set(buildFastToolDefinitions().map((t) => t.name)),
    handleFastTool,
    fetchCompactSpecs,
  };
}
