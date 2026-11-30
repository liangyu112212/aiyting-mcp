# AIyting MCP Server — Remote Multi-Model AI Image & Video Generation via Streamable HTTP

[![AIyting MCP connector](https://glama.ai/mcp/connectors/io.github.liangyu112212/aiyting-mcp/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.liangyu112212/aiyting-mcp)

中文文档: [README.md](./README.md) · Official Website: [https://aiyting.com](https://aiyting.com) · LLM Reference: [llms-full.txt](https://aiyting.com/llms-full.txt)

> **Overview**: **AIyting MCP** (`https://aiyting.com/api/mcp`) is a zero-install remote **Streamable HTTP** Model Context Protocol (MCP) server provided by [AIyting](https://aiyting.com). With a single Bearer API key, AI coding and creative agents—including **Claude Code, Cursor, OpenAI Codex, OpenCode, Windsurf, and Cline**—can discover live capabilities, get zero-charge cost quotes, upload reference/mask images, and generate studio-grade images and videos across **GPT Image, Gemini, Seedream, Nano Banana, Kling, Seedance, Veo, and MiniMax**.

---

## Key Highlights

* **Zero Local Setup**: Native remote `Streamable HTTP` endpoint (`https://aiyting.com/api/mcp`). No local Python, Node.js, ComfyUI, or GPU required.
* **Unified Multi-Model Catalog**: Switch seamlessly between flagship text-to-image, reference image-to-image, mask inpainting, text-to-video, and image-to-video models under one account.
* **Transparent Pay-As-You-Go Pricing**: Base conversion rate is **1 CNY = 100 Points (1 Point = 0.01 CNY)** with no mandatory monthly subscription.
* **Built-In Cost & Safety Guardrails**:
  * Always preview exact point costs for free with `aiyting_estimate_cost` before calling `aiyting_generate`.
  * Per-key **daily credit spend limits** and **read-only vs. generation scopes** (`catalog:read`, `task:read`, `account:read`, `generation:write`).
  * Automatic 30-minute request idempotency window and automatic credit refunds on confirmed upstream failures.
* **E-Commerce & Editing Presets**: Includes structured prompt presets and quick tools (`expand`, `erase`, `cutout`, `upscale`, `remove-text`, `background`, `translate`) engineered to preserve product geometry, colors, and printed label typography.

---

## Quick Start

### 1. Create an API Key

1. Sign in at [https://aiyting.com/home](https://aiyting.com/home).
2. Open **MCP / API Access (`MCP / API 接入`)** in the workspace sidebar.
3. Generate a new API key, configure an optional daily credit cap, and choose whether to grant `generation:write` or read-only scopes.

### 2. Connect Your MCP Client

* **Server Name**: `aiyting`
* **Transport**: `Streamable HTTP` (disable OAuth if prompted; authenticate with the `Authorization` header below)
* **Endpoint**: `https://aiyting.com/api/mcp`
* **Header**: `Authorization: Bearer <YOUR_AIYTING_API_KEY>`

#### Claude Code CLI

```bash
claude mcp add --transport http aiyting https://aiyting.com/api/mcp \
  --header "Authorization: Bearer <YOUR_AIYTING_API_KEY>"
```

#### Cursor / Standard `mcp.json`

```json
{
  "mcpServers": {
    "aiyting": {
      "type": "http",
      "url": "https://aiyting.com/api/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_AIYTING_API_KEY>"
      }
    }
  }
}
```

#### OpenAI Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.aiyting]
url = "https://aiyting.com/api/mcp"
http_headers = { Authorization = "Bearer <YOUR_AIYTING_API_KEY>" }
```

---

## Available MCP Tools (`tools/list`)

| Tool | Scope | Description |
| :--- | :--- | :--- |
| `aiyting_list_models` | `catalog:read` | List active image and video models, routes, aspect ratios, resolutions, durations, and reference limits |
| `aiyting_list_presets` | `catalog:read` | Browse or match structured visual presets across product retouching, local edits, portraits, scenes, e-commerce, and image-to-video |
| `aiyting_apply_preset` | `catalog:read` | Render a preset with product-fidelity guardrails, lighting constraints, and routing hints |
| `aiyting_quick_tool` | `generation:write` | Run quick editing operations (`expand`, `erase`, `cutout`, `upscale`, `remove-text`, `background`, `translate`) |
| `aiyting_estimate_cost` | `catalog:read` | Preview the exact credit cost for a model, route, resolution, count, or video duration at **zero charge** |
| `aiyting_generate` | `generation:write` | Submit image or video generation batches (quote first with `aiyting_estimate_cost` and confirm user approval) |
| `aiyting_get_task` | `task:read` | Inspect batch/child status, charged/refunded credits, output URLs, and reusable `mediaId` handles |
| `aiyting_wait_for_task` | `task:read` | Long-poll task progress (up to 120s per call) with stage status, percentage, and estimated remaining seconds |
| `aiyting_cancel_task` | `generation:write` | Cancel queued child tasks not yet dispatched upstream |
| `aiyting_upload_media` | `generation:write` | Upload up to 4 reference or black/white mask images (max 10 MB each) and receive reusable `aiyting-media:` IDs |
| `aiyting_list_media` | `account:read` | List uploaded reference media on the current account |
| `aiyting_delete_media` | `generation:write` | Delete a previously uploaded reference media object |
| `aiyting_get_balance` | `account:read` | Read current available account credits |

---

## Official Links

* Website & Inspiration Gallery: [https://aiyting.com](https://aiyting.com)
* AI Image Generation: [https://aiyting.com/ai-shengtu](https://aiyting.com/ai-shengtu)
* AI Video Generation: [https://aiyting.com/ai-shengshipin](https://aiyting.com/ai-shengshipin)
* Commercial Creative Workflows: [https://aiyting.com/workflows](https://aiyting.com/workflows)
* Online Quick Image Tools: [https://aiyting.com/tools](https://aiyting.com/tools)
* Pricing & Live Reference Rates: [https://aiyting.com/pricing](https://aiyting.com/pricing)
* LLM Discovery Docs: [llms.txt](https://aiyting.com/llms.txt) · [llms-full.txt](https://aiyting.com/llms-full.txt)

## License

Documentation and configuration templates in this repository are released under the [MIT License](./LICENSE). Service usage is governed by the [AIyting Terms of Service](https://aiyting.com/legal).
