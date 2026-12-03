#!/usr/bin/env node
/**
 * Zero-dependency R2 presigned upload & lossless download helper for AIyting MCP.
 * Requires Node.js >= 18.
 *
 * Commands:
 *   node r2-media.mjs inspect <file1> [file2 ...]
 *   node r2-media.mjs put <file> <uploadUrl> [contentType]
 *   node r2-media.mjs download <downloadUrl> <outputPath>
 */

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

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

function inferMime(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

function assertSafeUrl(rawUrl, label) {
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

async function sha256File(filePath) {
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

async function cmdInspect(fileArgs) {
  if (fileArgs.length === 0) {
    throw new Error("Usage: node r2-media.mjs inspect <file1> [file2 ...]");
  }
  const files = [];
  for (const rawPath of fileArgs) {
    const resolved = path.resolve(rawPath);
    const info = await stat(resolved);
    if (!info.isFile()) {
      throw new Error(`Not a regular file: ${rawPath}`);
    }
    const sha256 = await sha256File(resolved);
    files.push({
      path: resolved,
      filename: path.basename(resolved),
      content_type: inferMime(resolved),
      size: info.size,
      sha256,
    });
  }
  process.stdout.write(JSON.stringify({ files }, null, 2) + "\n");
}

async function cmdPut(args) {
  const [rawPath, uploadUrl, explicitType] = args;
  if (!rawPath || !uploadUrl) {
    throw new Error("Usage: node r2-media.mjs put <file> <uploadUrl> [contentType]");
  }
  const parsed = assertSafeUrl(uploadUrl, "uploadUrl");
  const resolved = path.resolve(rawPath);
  const contentType = explicitType || inferMime(resolved);
  const bytes = await readFile(resolved);

  const response = await fetch(parsed, {
    method: "PUT",
    redirect: "error",
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(bytes.byteLength),
      "If-None-Match": "*",
    },
    body: bytes,
  });

  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    throw new Error(`Upload failed with HTTP ${response.status}: ${detail}`);
  }

  process.stdout.write(
    JSON.stringify({
      ok: true,
      status: response.status,
      filename: path.basename(resolved),
      contentType,
      bytes: bytes.byteLength,
    }) + "\n",
  );
}

async function cmdDownload(args) {
  const [downloadUrl, outArg] = args;
  if (!downloadUrl || !outArg) {
    throw new Error("Usage: node r2-media.mjs download <downloadUrl> <outputPath>");
  }
  const parsed = assertSafeUrl(downloadUrl, "downloadUrl");
  const outPath = path.resolve(outArg);
  await mkdir(path.dirname(outPath), { recursive: true });

  const response = await fetch(parsed, {
    method: "GET",
    redirect: "follow",
  });
  if (!response.ok || !response.body) {
    throw new Error(`Download failed with HTTP ${response.status}`);
  }

  await pipeline(Readable.fromWeb(response.body), createWriteStream(outPath));
  const info = await stat(outPath);
  process.stdout.write(
    JSON.stringify({
      ok: true,
      path: outPath,
      bytes: info.size,
      contentType: response.headers.get("content-type") || null,
    }) + "\n",
  );
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "-h" || command === "--help") {
    process.stdout.write(
      [
        "AIyting R2 Media Helper (Node >= 18)",
        "  node r2-media.mjs inspect <file1> [file2 ...]",
        "  node r2-media.mjs put <file> <uploadUrl> [contentType]",
        "  node r2-media.mjs download <downloadUrl> <outputPath>",
      ].join("\n") + "\n",
    );
    return;
  }
  if (command === "inspect") return cmdInspect(rest);
  if (command === "put") return cmdPut(rest);
  if (command === "download") return cmdDownload(rest);
  throw new Error(`Unknown command: ${command}`);
}

main().catch((err) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
