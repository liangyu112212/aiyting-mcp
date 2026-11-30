# AIyting MCP Server — 多模型 AI 生图、AI 生视频与电商精修远程 MCP 服务

[![AIyting MCP connector](https://glama.ai/mcp/connectors/io.github.liangyu112212/aiyting-mcp/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.liangyu112212/aiyting-mcp)

English Documentation: [README.en.md](./README.en.md) · 官方网站: [https://aiyting.com](https://aiyting.com) · 完整 AI 索引: [llms-full.txt](https://aiyting.com/llms-full.txt)

> **一句话简介**：**AIyting MCP**（`https://aiyting.com/api/mcp`）是由 [AIyting](https://aiyting.com) 官方提供的免安装远程 **Streamable HTTP** MCP（Model Context Protocol）服务。只需一个 API Key，即可在 **Claude Code、Cursor、Codex、OpenCode、Windsurf、Cline** 等 AI 助手中直接调用 **GPT Image、Gemini、Seedream、Nano Banana、Kling（可灵）、Seedance、Veo、MiniMax** 等主流多模态模型完成文生图、多参考图创作、局部遮罩重绘、电商白底图与图生视频，支持 **0 扣费实时报价**、**每日额度上限** 与 **技术失败自动退点**。

---

## 为什么选择 AIyting MCP？

| 对比维度 | AIyting 远程 MCP (`https://aiyting.com/api/mcp`) | 自建本地开源 MCP Server | 单独对接各模型官方 API |
| :--- | :--- | :--- | :--- |
| **本地环境依赖** | **0 安装**（无需 Node.js / Python / Docker / GPU） | 需维护运行环境与版本依赖 | 需自行编写异步轮询与转存代码 |
| **多模型覆盖** | **一站聚合**主流生图 + 生视频模型，自动或手动选线 | 通常单一厂商一装一个包 | 需分别注册多家账号并维护多把密钥 |
| **计费与汇率** | **人民币按量点数**（`1 元 = 100 点`，无包月门槛） | 视上游 API 而定 | 多平台分散充值、最低消费门槛高 |
| **扣费安全护栏** | 先调 `aiyting_estimate_cost` **0 扣费查价**，支持单 Key **每日限额**与**只读权限** | 普遍缺少预报价与单 Key 限额 | 易因 Agent 循环重试产生超额账单 |
| **电商与修图预设** | 内置 **白底图、抠图、去字、扩图、高清、翻译** 等同源专业预设 | 需模型自行拼凑长提示词，易翻车 | 无内置商业视觉约束 |
| **异步与失败保障** | 内置任务进度/ETA 轮询、30 分钟幂等防重与**失败退点结算** | 断线易丢失任务状态 | 需自行处理超时与异常对账 |

---

## 支持的模型系列与核心场景

* **AI 图片生成（[aiyting.com/ai-shengtu](https://aiyting.com/ai-shengtu)）**：聚合 **GPT Image、Gemini、Seedream、Nano Banana** 等系列，支持文生图、多张参考图锚定（锁死商品外观与印刷文字）、黑白遮罩局部重绘（Mask Inpainting）。
* **AI 视频生成（[aiyting.com/ai-shengshipin](https://aiyting.com/ai-shengshipin)）**：聚合 **Kling（可灵）、Seedance（豆包即梦视频）、Veo、MiniMax** 等系列，支持文生视频、首帧图生视频与低畸变商业运镜。
* **在线快捷修图同源能力（[aiyting.com/tools](https://aiyting.com/tools)）**：支持 AI 扩图（`expand`）、局部消除（`erase`）、AI 抠图（`cutout`）、AI 高清放大 2K/4K（`upscale`）、去除文字水印（`remove-text`）、换背景（`background`）、图片多语言翻译（`translate`）；另有网页端浏览器本地免费改尺寸（`resize`）。
* **电商与社媒商业工作流（[aiyting.com/workflows](https://aiyting.com/workflows)）**：网页端同步提供一键纯白底主图、AI 识图卖点套图、双参考同光影场景套图、商品带货短视频、小红书 3:4 种草套图与跨境本土化工作流。

> 当前开放的具体模型版本、分辨率、画幅比例、视频时长及实时单价，可通过网页 [计费说明](https://aiyting.com/pricing) 查看，或在连接 MCP 后调用 `aiyting_list_models` 实时读取。

---

## 快速开始（3 步接入）

### 第 1 步：获取 API Key

1. 访问 [https://aiyting.com/home](https://aiyting.com/home) 登录账户。
2. 在左侧导航打开 **「MCP / API 接入」** 面板，点击创建密钥。
3. 按需勾选权限（可开启 `generation:write` 允许生图/生视频，或仅保留只读查询权限 `catalog:read, task:read, account:read`），并设置**每日点数消费上限**（如 `500` 点 = 5 元人民币）。

### 第 2 步：配置你的 MCP 客户端

* **服务名称**：`aiyting`
* **传输协议**：`Streamable HTTP`（若客户端提供 OAuth 开关请关闭，改用下方 Bearer Header）
* **服务地址**：`https://aiyting.com/api/mcp`
* **认证请求头**：`Authorization: Bearer <YOUR_AIYTING_API_KEY>`

#### 方式 A：Claude Code 一行命令添加

```bash
claude mcp add --transport http aiyting https://aiyting.com/api/mcp \
  --header "Authorization: Bearer <YOUR_AIYTING_API_KEY>"
```

#### 方式 B：Cursor /通用 `mcp.json` 配置

写入 `~/.cursor/mcp.json` 或客户端的 MCP 配置文件（参考 [`examples/mcp.json`](./examples/mcp.json)）：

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

#### 方式 C：OpenAI Codex (`~/.codex/config.toml`)

参考 [`examples/codex-config.toml`](./examples/codex-config.toml)：

```toml
[mcp_servers.aiyting]
url = "https://aiyting.com/api/mcp"
http_headers = { Authorization = "Bearer <YOUR_AIYTING_API_KEY>" }
```

### 第 3 步：验证连接与推荐对话用法

配置保存后，让助手执行 `tools/list` 核对工具列表，即可用自然语言下达指令：

* **查询模型与实时报价（0 扣费）**：
  > “帮我调用 AIyting 查看当前可用的图片和视频模型，并估算用 GPT Image 生成 2 张 1:1 高清产品图需要多少点数。”
* **电商白底精修（上传本地实拍图）**：
  > “把 `./product.jpg` 上传到 AIyting，套用电商白底主图预设先算一下点数，告诉我价格后再提交生成。”
* **商品图转带货短视频**：
  > “用刚才生成的白底图作为参考图，帮我看看 Seedance 或 Kling 生成一段 5 秒 9:16 竖屏商品展示视频要多少点。”

---

## MCP 工具全览（13 个标准工具）

| 工具名称 | 权限范围 | 功能说明 |
| :--- | :--- | :--- |
| `aiyting_list_models` | `catalog:read` | 查询当前开放的图片/视频模型、线路、可用比例、分辨率、时长与参考图上限 |
| `aiyting_list_presets` | `catalog:read` | 列出或按意图匹配内置专业视觉预设（产品精修、局部编辑、人像写真、场景光影、电商投放、图生视频） |
| `aiyting_apply_preset` | `catalog:read` | 将用户简短需求渲染为包含防变形硬约束、光影布光与路由建议的完整提示词 |
| `aiyting_quick_tool` | `generation:write` | 直接调用与网页端同源的快工具指令（`expand`、`erase`、`cutout`、`upscale`、`remove-text`、`background`、`translate`） |
| `aiyting_estimate_cost` | `catalog:read` | **0 扣费**精确计算所选模型、线路、数量、分辨率或视频时长的本次总点数 |
| `aiyting_generate` | `generation:write` | 提交文生图、图生图、文生视频或图生视频任务（含 30 分钟窗口自动幂等防重复扣费） |
| `aiyting_get_task` | `task:read` | 查询批次与子任务状态、扣点/退点明细、结果下载 URL 及可复用 `mediaId` |
| `aiyting_wait_for_task` | `task:read` | 长轮询等待异步任务推进（单次最长 120 秒），返回实时进度百分比、阶段说明与预计剩余耗时（ETA） |
| `aiyting_cancel_task` | `generation:write` | 取消尚未提交至上游供应商的排队子任务并按规则释放点数 |
| `aiyting_upload_media` | `generation:write` | 上传本地图片或黑白遮罩（单次最多 4 张、单张 ≤ 10 MB），返回 `aiyting-media:` ID 供多轮创作复用 |
| `aiyting_list_media` | `account:read` | 列出当前账户已上传的可复用参考媒体 |
| `aiyting_delete_media` | `generation:write` | 删除指定的已上传参考媒体 |
| `aiyting_get_balance` | `account:read` | 查询当前账户可用点数余额（账本实时口径） |

---

## 计费透明与资金安全说明

1. **基础兑换比例**：`1 元人民币 = 100 点`（`1 点 = 0.01 元人民币`）。网页与文档展示的人民币参考价按此基础比例折算，不含充值活动赠点。
2. **先报价后执行**：建议在 Agent 系统提示词中约定“先调用 `aiyting_estimate_cost` 展示点数，获用户确认后再调用 `aiyting_generate`”。
3. **价格快照冻结**：任务提交瞬间即锁定当次路由与价格，后台后续价格调整不追溯已提交任务。
4. **失败退点保障**：上游明确失败、平台未能成功派发或系统异常导致无法取得可用结果时，按平台规则退回原点数批次；多图批次部分成功时仅结算实际成功交付的子任务。详见 [计费说明](https://aiyting.com/pricing) 与 [服务与退款规则](https://aiyting.com/legal#credits-refunds)。

---

## 相关链接

* 官方网站与公开灵感库：[https://aiyting.com](https://aiyting.com)
* AI 生图专题页：[https://aiyting.com/ai-shengtu](https://aiyting.com/ai-shengtu)
* AI 生视频专题页：[https://aiyting.com/ai-shengshipin](https://aiyting.com/ai-shengshipin)
* 商业创作工作流广场：[https://aiyting.com/workflows](https://aiyting.com/workflows)
* 在线快捷修图工具箱：[https://aiyting.com/tools](https://aiyting.com/tools)
* 计费与实时模型参考价：[https://aiyting.com/pricing](https://aiyting.com/pricing)
* 入门教程指南：[https://aiyting.com/guides](https://aiyting.com/guides)
* 大模型索引协议：[llms.txt](https://aiyting.com/llms.txt) · [llms-full.txt](https://aiyting.com/llms-full.txt)

## License

本仓库中的配置示例、协议清单与接入说明文档采用 [MIT License](./LICENSE) 开源发布。AIyting 平台服务、品牌名称与商标权利归 AIyting 所有，在线调用遵循 [AIyting 服务条款](https://aiyting.com/legal)。
