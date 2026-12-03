# AIyting MCP Server & Multi-Agent Plugin — 多模型 AI 生图、AI 生视频与电商精修

[![AIyting MCP connector](https://glama.ai/mcp/connectors/io.github.liangyu112212/aiyting-mcp/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.liangyu112212/aiyting-mcp)

English Documentation: [README.en.md](./README.en.md) · 官方网站: [https://aiyting.com](https://aiyting.com) · 完整 AI 索引: [llms-full.txt](https://aiyting.com/llms-full.txt)

> **一句话简介**：本仓库既是 **AIyting 远程 MCP 服务**（`https://aiyting.com/api/mcp`）的官方接入与注册表仓库，也是一个开箱即用的**多端 Agent 插件包**，原生兼容 **Antigravity、Claude Code、Cursor、OpenAI Codex**。内含 MCP 配置、先报价后扣费安全规则、`aiyting-studio` 创作技能以及零依赖 R2 无损原图上传/下载脚本，一站调用 **GPT Image、Gemini、Seedream、Nano Banana、Kling（可灵）、Seedance、Veo、MiniMax**。

---

## 一、作为多端 Agent 插件安装（推荐）

插件版相比裸接 MCP，额外内置了 **计费护栏规则**（强制先查价确认再扣费）、**电商预设与选型技能**（`skills/aiyting-studio`）以及 **R2 无损原图收发脚本**（绕开 base64 膨胀和 Windows 证书吊销坑）。

### 前置准备：登录账号

- **Antigravity 用户（侧边栏账号密码直登，无需密钥）**：装好插件后，直接在左侧边栏点击 **「AIyting」**，输入官网邮箱/用户名和密码即可登录；密码仅直连 `https://aiyting.com` 验证，绝不在本地保存明文，仅在 `~/.aiyting/credentials.json` 保存可随时撤销的设备凭据。
- **Claude Code / Cursor / Codex（环境变量方式）**：访问 [https://aiyting.com/home](https://aiyting.com/home) → 左侧 **「MCP / API 接入」** 创建密钥并设置环境变量 `AIYTING_API_KEY`（请勿将密钥写入 Git 仓库）：

```bash
# macOS / Linux
export AIYTING_API_KEY="your_aiyting_api_key"
```

```powershell
# Windows PowerShell（永久写入用户环境变量）
[Environment]::SetEnvironmentVariable("AIYTING_API_KEY", "your_aiyting_api_key", "User")
```

> Antigravity / Codex 桥接脚本也支持将 `{"apiKey": "your_aiyting_api_key"}` 保存到 `~/.aiyting/credentials.json`，免配系统环境变量。

### 各客户端安装方式

| 客户端 | 识别的清单文件 | 安装方式 |
| :--- | :--- | :--- |
| **Claude Code** | `.claude-plugin/marketplace.json` + `.claude-plugin/plugin.json` + `.mcp.json` | 在 Claude Code 中执行：<br>`/plugin marketplace add liangyu112212/aiyting-mcp`<br>`/plugin install aiyting@aiyting` |
| **Antigravity** | `.antigravity-plugin/plugin.json` + `mcp.json` / `mcp_config.json` + `rules/AGENTS.md` + `skills/` | 克隆本仓库到 `~/.gemini/config/plugins/aiyting`（或在项目的 `.agents/plugins/aiyting`）即可自动发现。<br>*(若此前已在全局 `mcp_config.json` 手动配置过同名 `aiyting`，建议删除旧条目避免冲突。)* |
| **Cursor** | `.cursor-plugin/plugin.json` + `.cursor-plugin/mcp.json` + `.cursor-plugin/rules/aiyting.mdc` + `skills/` | 通过 Cursor 插件/自定义目录加载本仓库，或参考 `.cursor-plugin/mcp.json` 配置（使用 `${env:AIYTING_API_KEY}`）。 |
| **OpenAI Codex** | `plugin.json` + `mcp.json`（Agent Plugins 1.0.0 标准）+ `skills/` | 通过 Codex 插件目录安装本仓库，或直接复用下方 `examples/codex-config.toml` 配置 `bearer_token_env_var = "AIYTING_API_KEY"`。 |

> **说明**：Claude Code 与 Cursor 插件直接连接远程 Streamable HTTP，无需本地 Node.js；Antigravity 与 Codex 插件内置零依赖 `scripts/mcp-bridge.mjs`（需 Node.js >= 18）负责安全读取 `AIYTING_API_KEY` 并转发到 `https://aiyting.com/api/mcp`。如不希望依赖 Node，可改用下方手动远程配置。

---

## 二、纯远程 MCP 手动接入（零本地依赖）

如果你只需要裸连远程 Streamable HTTP 服务，无需安装插件：

* **服务名称**：`aiyting`
* **传输协议**：`Streamable HTTP`（若客户端提供 OAuth 开关请关闭，改用下方 Bearer Header）
* **服务地址**：`https://aiyting.com/api/mcp`
* **认证请求头**：`Authorization: Bearer <YOUR_AIYTING_API_KEY>`

* **Claude Code CLI**：
  ```bash
  claude mcp add --transport http aiyting https://aiyting.com/api/mcp \
    --header "Authorization: Bearer <YOUR_AIYTING_API_KEY>"
  ```
* **Cursor / 通用 `mcp.json`**：见 [`examples/mcp.json`](./examples/mcp.json)
* **Antigravity 直连配置**：见 [`examples/antigravity-mcp.json`](./examples/antigravity-mcp.json)
* **OpenAI Codex (`~/.codex/config.toml`)**：见 [`examples/codex-config.toml`](./examples/codex-config.toml)

---

## 三、MCP 工具全览（16 个标准工具）

| 工具名称 | 权限范围 | 功能说明 |
| :--- | :--- | :--- |
| `aiyting_list_models` | `catalog:read` | 查询当前开放的图片/视频模型、线路、可用比例、分辨率、时长与参考图上限 |
| `aiyting_list_presets` | `catalog:read` | 列出或按意图匹配内置专业视觉预设（产品精修、局部编辑、人像写真、场景光影、电商投放、图生视频） |
| `aiyting_apply_preset` | `catalog:read` | 将用户简短需求渲染为包含防变形硬约束、光影布光与路由建议的完整提示词 |
| `aiyting_quick_tool` | `catalog:read` | 获取与网站首页同源的 8 个快捷修图指令（`expand`、`erase`、`cutout`、`upscale`、`remove-text`、`background`、`resize`、`translate`） |
| `aiyting_estimate_cost` | `catalog:read` | **0 扣费**精确计算单条或批量（最多 16 组）生成所需的总点数 |
| `aiyting_generate` | `generation:write` | 提交文生图、图生图、文生视频或图生视频任务（支持批量 `items` 与 30 分钟窗口自动幂等防重复扣费） |
| `aiyting_get_task` | `task:read` | 查询单条或批量任务状态、进度、扣点/退点明细、R2 无损原图直链 `downloadUrl` 及可复用 `mediaId` |
| `aiyting_wait_for_task` | `task:read` | 长轮询等待单条或批量任务推进（单次最长 120 秒），返回进度百分比与预计剩余耗时（ETA） |
| `aiyting_cancel_task` | `generation:write` | 取消尚未提交至上游供应商的排队子任务并按规则退还对应点数 |
| `aiyting_create_upload_url` | `generation:write` | 为本地高清原图申请 R2 预签名直传地址（支持单张或 `files` 批量最多 10 张，零 base64 膨胀） |
| `aiyting_complete_upload` | `generation:write` | 校验已直传文件的哈希并解码验证，返回可复用的 `aiyting-media:...` ID |
| `aiyting_get_download_url` | `account:read` | 为已固化到 R2 的媒体续签 15 分钟有效的免鉴权无损原图下载直链（支持 `media_ids` 批量） |
| `aiyting_upload_media` | `generation:write` | 小图 base64 上传或白名单 URL 代抓（单次最多 4 张、单张 ≤ 10 MB） |
| `aiyting_list_media` | `account:read` | 列出本账号已上传/固化的可复用媒体（R2 媒体自动附带 15 分钟无损 `downloadUrl`） |
| `aiyting_delete_media` | `generation:write` | 删除本账号指定的已上传参考媒体 |
| `aiyting_get_balance` | `account:read` | 查询当前账户可用点数余额（账本实时口径） |

---

## 四、仓库结构与本地自检

```text
aiyting-mcp/
├── plugin.json                     # Agent Plugins 1.0.0 通用插件清单（Codex / 开放标准 / Antigravity）
├── mcp.json                        # Agent Plugins 1.0.0 MCP 配置（stdio 零依赖桥接）
├── mcp_config.json                 # Antigravity 原生 MCP 配置（stdio 零依赖桥接）
├── .mcp.json                       # Claude Code 远程 Streamable HTTP 配置
├── .claude-plugin/                 # Claude Code 插件清单与自托管 Marketplace 清单
├── .cursor-plugin/                 # Cursor 插件清单、远程 MCP 配置与 .mdc 安全规则
├── rules/AGENTS.md                 # Antigravity / 通用始终生效计费与使用规则
├── skills/aiyting-studio/          # 跨四端创作技能（SKILL.md + R2 预签名收发脚本 r2-media.mjs）
├── scripts/mcp-bridge.mjs          # 零依赖 Node 18+ MCP App + stdio <-> Streamable HTTP 桥接
├── scripts/validate-plugin.mjs     # 插件清单、界面包与本地回环桥接自检脚本
├── ui/studio.html                  # 预打包零依赖侧边栏工作台（源码在 ui/src/studio.js）
├── assets/logo.svg                 # AIyting 官方正方形矢量 Logo（亮暗双主题适配）
├── server.json / glama.json        # Official MCP Registry 与 Glama 分发清单
└── examples/                       # 各客户端手动接入配置示例
```

在本地运行完整校验（无需联网和真实 API Key）：

```bash
node scripts/validate-plugin.mjs
```

---

## 五、计费透明与相关链接

1. **基础兑换比例**：`1 元人民币 = 100 点`（`1 点 = 0.01 元人民币`）。
2. **先报价后执行**：先调用 `aiyting_estimate_cost` 展示点数，获用户确认后再调用 `aiyting_generate`。
3. **价格快照与失败退点**：提交瞬间锁定价格，技术失败按平台规则自动退点，详见 [计费说明](https://aiyting.com/pricing) 与 [服务与退款规则](https://aiyting.com/legal#credits-refunds)。

* 官方网站：[https://aiyting.com](https://aiyting.com) · 生图：[ai-shengtu](https://aiyting.com/ai-shengtu) · 生视频：[ai-shengshipin](https://aiyting.com/ai-shengshipin) · 工作流：[workflows](https://aiyting.com/workflows) · 快捷修图：[tools](https://aiyting.com/tools)

## License

本仓库中的插件清单、辅助脚本、配置示例与文档采用 [MIT License](./LICENSE) 开源发布。AIyting 平台服务、品牌名称与商标权利归 AIyting 所有，在线调用遵循 [AIyting 服务条款](https://aiyting.com/legal)。
