# AIyting MCP Server & Multi-Agent Plugin — Multi-Model AI Image & Video Generation

[![AIyting MCP connector](https://glama.ai/mcp/connectors/io.github.liangyu112212/aiyting-mcp/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.liangyu112212/aiyting-mcp)

中文文档: [README.md](./README.md) · Official Website: [https://aiyting.com](https://aiyting.com) · LLM Reference: [llms-full.txt](https://aiyting.com/llms-full.txt)

> **Overview**: This repository distributes both the official **AIyting Remote Streamable HTTP MCP Server** (`https://aiyting.com/api/mcp`) and a **cross-client Agent Plugin bundle** for **Antigravity, Claude Code, Cursor, and OpenAI Codex**. It packages MCP connectivity, mandatory quote-before-spend guardrails, the `aiyting-studio` creative workflow skill, and zero-dependency R2 lossless upload/download helpers across **GPT Image, Gemini, Seedream, Nano Banana, Kling, Seedance, Veo, and MiniMax**.

---

## 1. Install as a Multi-Agent Plugin (Recommended)

### Prerequisite: Sign In

- **Antigravity (sidebar account & password sign-in, no manual key)**: After installing, click **AIyting** in the left sidebar and sign in with your AIyting email/username and password. Passwords are verified directly against `https://aiyting.com` and never stored locally; only a revocable scoped credential is saved to `~/.aiyting/credentials.json`.
- **Claude Code / Cursor / Codex (`AIYTING_API_KEY` env var)**: Sign in at [https://aiyting.com/home](https://aiyting.com/home) -> **MCP / API Access** to create a key and export `AIYTING_API_KEY`:

```bash
# macOS / Linux
export AIYTING_API_KEY="your_aiyting_api_key"
```

```powershell
# Windows PowerShell (persistent user env var)
[Environment]::SetEnvironmentVariable("AIYTING_API_KEY", "your_aiyting_api_key", "User")
```

> For Antigravity and Codex, the bundled bridge also accepts `{"apiKey": "your_aiyting_api_key"}` in `~/.aiyting/credentials.json`.

### Client Installation

| Client | Native Plugin Files | How to Install |
| :--- | :--- | :--- |
| **Claude Code** | `.claude-plugin/marketplace.json` + `.claude-plugin/plugin.json` + `.mcp.json` | Run in Claude Code:<br>`/plugin marketplace add liangyu112212/aiyting-mcp`<br>`/plugin install aiyting@aiyting` |
| **Antigravity** | `.antigravity-plugin/plugin.json` + `mcp.json` / `mcp_config.json` + `rules/AGENTS.md` + `skills/` | Clone into `~/.gemini/config/plugins/aiyting` (or workspace `.agents/plugins/aiyting`).<br>*(If you already added a manual `aiyting` entry in global `mcp_config.json`, remove the duplicate entry.)* |
| **Cursor** | `.cursor-plugin/plugin.json` + `.cursor-plugin/mcp.json` + `.cursor-plugin/rules/aiyting.mdc` + `skills/` | Load this repository as a Cursor plugin, or reuse `.cursor-plugin/mcp.json` (`${env:AIYTING_API_KEY}`). |
| **OpenAI Codex** | `plugin.json` + `mcp.json` (Agent Plugins 1.0.0) + `skills/` | Install via Codex plugins, or configure `bearer_token_env_var = "AIYTING_API_KEY"` using [`examples/codex-config.toml`](./examples/codex-config.toml). |

> **Transport note**: Claude Code and Cursor connect directly to remote Streamable HTTP with zero local runtime. Antigravity and Agent Plugins 1.0.0 (Codex) use the bundled zero-dependency Node.js >= 18 bridge (`scripts/mcp-bridge.mjs`) so `AIYTING_API_KEY` is read safely from your environment without hardcoding secrets in JSON.

---

## 2. Direct Remote MCP Configuration (No Plugin / Zero Local Runtime)

* **Server Name**: `aiyting`
* **Transport**: `Streamable HTTP` (disable OAuth if prompted; use Bearer header)
* **Endpoint**: `https://aiyting.com/api/mcp`
* **Header**: `Authorization: Bearer <YOUR_AIYTING_API_KEY>`

```bash
# Claude Code CLI
claude mcp add --transport http aiyting https://aiyting.com/api/mcp \
  --header "Authorization: Bearer <YOUR_AIYTING_API_KEY>"
```

See [`examples/mcp.json`](./examples/mcp.json), [`examples/antigravity-mcp.json`](./examples/antigravity-mcp.json), and [`examples/codex-config.toml`](./examples/codex-config.toml) for client snippets.

---

## 3. Available MCP Tools (16 Tools)

| Tool | Scope | Description |
| :--- | :--- | :--- |
| `aiyting_list_models` | `catalog:read` | List active image & video models, routes, ratios, resolutions, durations, and reference limits |
| `aiyting_list_presets` | `catalog:read` | Browse or search built-in commercial visual presets (product retouching, local edits, portraits, scenes, e-commerce, image-to-video) |
| `aiyting_apply_preset` | `catalog:read` | Render a preset with fidelity constraints, lighting instructions, and routing hints |
| `aiyting_quick_tool` | `catalog:read` | Fetch exact prompt instructions for the 8 quick tools (`expand`, `erase`, `cutout`, `upscale`, `remove-text`, `background`, `resize`, `translate`) |
| `aiyting_estimate_cost` | `catalog:read` | Preview exact credit cost for single or batch (`items`, up to 16) requests at **zero charge** |
| `aiyting_generate` | `generation:write` | Submit single or batch image/video generation jobs (quote first with `aiyting_estimate_cost`; 30-min idempotency window) |
| `aiyting_get_task` | `task:read` | Inspect single or batch job status, credits charged/refunded, lossless R2 `downloadUrl`, and reusable `mediaId` |
| `aiyting_wait_for_task` | `task:read` | Long-poll single or batch progress (up to 120s per call) with percentage and ETA |
| `aiyting_cancel_task` | `generation:write` | Cancel queued child tasks not yet dispatched upstream and refund unused credits |
| `aiyting_create_upload_url` | `generation:write` | Request presigned R2 PUT URLs for local HD images (single or batch `files` up to 10, zero base64 overhead) |
| `aiyting_complete_upload` | `generation:write` | Verify SHA-256 hash and decode uploaded R2 files into reusable `aiyting-media:...` IDs |
| `aiyting_get_download_url` | `account:read` | Mint or renew 15-minute unauthenticated lossless R2 download links (single or batch `media_ids`) |
| `aiyting_upload_media` | `generation:write` | Base64 upload for small images or whitelisted URL fetch (up to 4 files, max 10 MB each) |
| `aiyting_list_media` | `account:read` | List uploaded/persisted media on the current account (includes 15-min R2 `downloadUrl`) |
| `aiyting_delete_media` | `generation:write` | Delete a previously uploaded media asset |
| `aiyting_get_balance` | `account:read` | Read current available account credit balance |

---

## 4. Local Validation

Run the self-contained validator (checks all client manifests, asset paths, script syntax, R2 helper, and loopback stdio bridge without needing an API key):

```bash
node scripts/validate-plugin.mjs
```

## Pricing & Official Links

Base rate: **1 CNY = 100 Points (1 Point = 0.01 CNY)**. Confirmed upstream technical failures are automatically refunded.

* Website: [https://aiyting.com](https://aiyting.com) · Images: [ai-shengtu](https://aiyting.com/ai-shengtu) · Videos: [ai-shengshipin](https://aiyting.com/ai-shengshipin) · Pricing: [pricing](https://aiyting.com/pricing)

## License

Plugin manifests, helper scripts, configuration templates, and documentation in this repository are released under the [MIT License](./LICENSE). Service usage is governed by the [AIyting Terms of Service](https://aiyting.com/legal).
