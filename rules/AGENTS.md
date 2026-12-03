# AIyting MCP Usage Rules (Direct Fast Path)

Use the AIyting fast tools directly on turn 1—do **NOT** read `SKILL.md`, inspect low-level upload/download schemas, or write shell scripts to hash, PUT, download, or parse model JSON when these fast tools are available:

1. **Inspect model specs & prices in ONE cached call (<4KB, free)**:
   - Call `aiyting_model_specs({})` (or `{ media_type: "image" | "video" }`) to get ALL models with `fromCredits`, `fromYuan`, `cheapestRoute`, and `creditRate` (`100 点 = ¥1.00`) in one ~1s call (5-min local cache, <1ms on repeat).
   - Pass `aiyting_model_specs({ query: "<model_id>" })` to get per-route ratios, resolutions, durations, and price tiers instantly from cache. Never write scripts to parse `aiyting_list_models`.
2. **Upload local images + live quote in ONE call (free, mandatory before spending)**:
   - Call `aiyting_quick_quote({ model_id, prompt, local_images: ["path/a.jpg", ...], local_mask?, reference_images?, ratio?, resolution?, count_per_route?, route_names?, items? })`.
   - It hashes, parallel-uploads to R2 (with persistent local SHA-256 cache—including freshly downloaded outputs, so follow-up edits skip re-upload automatically), checks balance, and returns `{ quote_id, chargedCredits, chargedYuan, balanceCredits }`.
   - Always show the exact credit quote and wait for explicit user approval before spending (unless the user already asked to generate immediately).
3. **Generate + auto-save lossless 2K/4K originals in ONE call (paid)**:
   - After approval, call `aiyting_run_quote({ quote_id, output_dir: "<target_dir>", filename_prefix?: "..." })`.
   - If any task is still running after the wait window, finish with `aiyting_save_results({ batch_ids, output_dir })`.
4. **Image edits & retouching**:
   - For short edit requests (白底图、去水印/文字、抠图、扩图、换背景、高清放大、图片翻译), fetch the prompt via `aiyting_list_presets` / `aiyting_apply_preset` or `aiyting_quick_tool` first, then pass that prompt + `local_images` into `aiyting_quick_quote`. Do not substitute local pixel-manipulation scripts (PIL/OpenCV/Canvas/ImageMagick) as generated output.
5. **Protect credentials**: Never expose `AIYTING_API_KEY`, `Authorization` headers, or presigned URLs in chat output, logs, or committed files.
