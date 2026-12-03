---
name: aiyting-studio
description: Generate and edit images or videos with AIyting MCP (GPT Image, Gemini, Seedream, Nano Banana, Kling, Seedance, Veo, MiniMax), including e-commerce presets, quick tools, mask inpainting, batch jobs, live zero-charge cost quotes, and lossless R2 upload/download. Use whenever the user asks to generate, retouch, restyle, upscale, outpaint, translate, remove objects/text, swap backgrounds, or animate images/videos through AIyting.
---

# AIyting Studio Workflow

## 0. Fast Path (Always Prefer When Available — Zero Shell Scripts!)

When running with the AIyting plugin bridge (Antigravity / Codex), **do NOT write shell scripts to hash, PUT, download, or parse model catalogs**:

1. **Model specs (<2KB)**: `aiyting_model_specs({ query: "nano-banana-2.1" })`
2. **Upload local images + live quote in ONE call (free)**:
   `aiyting_quick_quote({ model_id, prompt, local_images: ["./a.jpg", "./b.jpg"], local_mask?, ratio?, resolution?, count_per_route?, items? })`
   -> Returns `{ quote_id, chargedCredits, balanceCredits }`. Show quote and wait for user approval.
3. **Generate + wait + save lossless 2K/4K originals in ONE call (paid)**:
   `aiyting_run_quote({ quote_id, output_dir: "./out", filename_prefix?: "result" })`
   -> If still running after the wait window, finish with `aiyting_save_results({ batch_ids, output_dir })`.

Only fall back to the manual steps below on pure remote HTTP clients (Claude Code / Cursor) where `aiyting_quick_quote` is not present.

## 1. Standard Creation Flow (Remote HTTP Fallback)

1. **Discover models & routes (free)**: Call `aiyting_list_models` (`compact` by default; pass `media_type="all"` for both image and video; pass `model_id` + `detail="routes"` to inspect exact ratios, resolutions, durations, and pricing tiers).
   - If the user did not choose a model: GPT Image (`gpt-image-*`) excels at layout and structured typography; Gemini / Nano Banana (`gemini-*`, `nano-banana*`) excel at commercial lighting, photorealism, and text rendering. State your choice briefly.
2. **Prepare prompts with presets or quick tools (free)**:
   - For short requests like "white background", "remove watermark", "ID photo", "retouch", or "product video", call `aiyting_list_presets(query=...)` -> `aiyting_apply_preset(preset_id, values, extra, has_mask)` instead of improvising prompts.
   - For the 8 homepage quick tools (`expand`, `erase`, `cutout`, `upscale`, `remove-text`, `background`, `resize`, `translate`), call `aiyting_quick_tool`. Send the returned `prompt` verbatim to `aiyting_generate`. Note that `resize` is a free local crop specification, not a paid redraw.
   - Never submit while `missingSlots` is non-empty; ask only for missing details that affect the result.
3. **Quote before spending (free, mandatory)**: Call `aiyting_estimate_cost` (single `prompt` or batch `items` up to 16) and show the exact total credits (`1 CNY = 100 credits`) to the user.
4. **Submit after approval (paid)**: Only call `aiyting_generate` after explicit user confirmation (unless the user already asked to generate directly).
   - Omitting `client_request_id` uses a 30-minute server fingerprint to prevent accidental double-charging on retries; pass a fresh `client_request_id` when intentionally regenerating the exact same request.
5. **Wait & deliver**: Poll with `aiyting_wait_for_task` (up to 120s per call; safe to repeat on timeout) or `aiyting_get_task`. Use `aiyting_cancel_task` immediately if parameters were wrong (only queued child tasks not yet dispatched upstream can be cancelled).

## 2. Masks & Multi-Reference Images

- Pass reference images in `reference_images` in exact prompt order (`image 1`, `image 2`, ...).
- For localized mask editing, place the source image first and the black-and-white mask second as `{ "media_id": "...", "role": "mask" }` (white = edit region, black = protected region), and set `has_mask: true` in `aiyting_apply_preset` / `aiyting_quick_tool`.

## 3. Lossless Local Upload & Download (R2 Presigned Flow)

Use the bundled zero-dependency Node 18+ helper script `scripts/r2-media.mjs` (relative to this skill directory) to avoid base64 bloat, image corruption, and Windows `curl.exe` / PowerShell TLS revocation failures.

### Upload local HD images (recommended for >1 MB or batch sets)

```bash
# 1) Compute exact byte size, sha256, and content_type
node scripts/r2-media.mjs inspect ./product.png ./mask.png
```

Pass the resulting `files` array to `aiyting_create_upload_url` (up to 10 files at once), then PUT each file to its returned `uploadUrl`:

```bash
# 2) Upload raw bytes directly to R2 (adds Content-Type and If-None-Match: *)
node scripts/r2-media.mjs put ./product.png "<UPLOAD_URL>" image/png
```

Finally call `aiyting_complete_upload(session_id / session_ids)` to verify hashes and receive reusable `aiyting-media:...` IDs. (Reserve `aiyting_upload_media` for tiny images or whitelisted URL fetches.)

### Save lossless 2K / 4K outputs

- Prefer `media[].downloadUrl` returned by `aiyting_get_task` / `aiyting_wait_for_task` (15-minute unauthenticated R2 direct link). Do not deliver compressed inline previews (`include_images=true`) as lossless originals.
- If a result is not yet persisted to R2, call `aiyting_get_task` with `persist_media="new"`. If a link expired, renew it with `aiyting_get_download_url`.

```bash
node scripts/r2-media.mjs download "<DOWNLOAD_URL>" ./out/result-4k.png
```

## 4. Batch Sets & Failure Recovery

- For multi-shot e-commerce sets, use batch parameters (`files` on `aiyting_create_upload_url`, `session_ids` on `aiyting_complete_upload`, `items` on `aiyting_estimate_cost` / `aiyting_generate`, `batch_ids` on `aiyting_wait_for_task`).
- When a task fails, inspect `failureCategory` and `suggestedAction` before retrying (e.g., fix a corrupt reference image, adjust prompt moderation issues, or switch route rather than blindly retrying).
