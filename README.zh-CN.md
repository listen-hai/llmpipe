# llmpipe v2

[English](README.md) | [简体中文](README.zh-CN.md)

**面向个人 Codex、Claude Code 与 Antigravity 订阅的本地 TypeScript SDK & ACP 网关** —— 提供原生 OpenAI Chat Completions、OpenAI Responses API、Streamable HTTP MCP 子 Agent 委托、归一化三家配额可观测 API，以及懒加载的 Ink 终端监控台。

> 如需查看早期的 v0.1.0 Rust + SwiftUI 菜单栏版本，请切换到 [`v0.1-legacy`](https://github.com/listen-hai/llmpipe/tree/v0.1-legacy) 分支。

---

## 为什么推倒重写 v2？

v1 通过把多轮工具对话压平成纯文本 + 注入 XML `<tool_call>` 提示词来包装 CLI，会导致模型降智、工具 Schema 失真和缓存失效。

**v2 彻底改用官方 SDK 与原生协议直连**（零补丁、零 OAuth Token 提取、零 XML 工具拼装）：

| 后端 | Mode A — 纯模型 API<br>`/v1/chat/completions` & `/v1/responses` | Mode B — 原生 Coding Agent<br>`/mcp` & `/v1/agents/run` | 底层官方协议 / SDK |
| --- | --- | --- | --- |
| **Codex** (`codex/*`) | **主力支持**（`isolatedDynamicTools`、`dynamicTools`、`thread/inject_items`、原生 `outputSchema`、图片） | **完整原生 Agent**（`thread/start`、`thread/resume`、按轮强制 `sandboxPolicy`） | `codex app-server`（JSON-RPC） |
| **Claude** (`claude/*`) | **支持**（进程内原始 JSON Schema MCP 服务、并行 `toolu_*` 调用、原生 base64 图片与 PDF） | **完整原生 Agent**（完整 `claude_code` preset、原生工具、会话恢复） | `@anthropic-ai/claude-agent-sdk` |
| **Antigravity** (`agy/*`) | 刻意不开放（不做去壳模型代理，避免降智与合规风险，详见 [COMPLIANCE.md](COMPLIANCE.md)） | **完整原生 Agent**（常驻 `agy acp`、模型/思考深度切换、工作区范围权限校验） | `agy acp` + `@agentclientprotocol/sdk` |
| **OpenCode** (`opencode/*`) | 刻意不开放（走 Mode B 原生 ACP Agent） | **完整原生 Agent**（常驻 `opencode acp`、`plan`/`build` 模式、复用已配好的 OpenCode providers） | `opencode acp` + `@agentclientprotocol/sdk` |

---

## 前置条件

- **Node.js >= 22**（也兼容 Bun 1.3+ 运行）
- 已在本地用官方 CLI 登录你想使用的后端（`llmpipe` 绝不提取任何 OAuth Token，直接复用你已有的本机登录态）：
  - `codex login`
  - `claude`
  - `agy login`

---

## 安装

### 方式 1：一键零 sudo 脚本安装（macOS / Linux）

全部收口安装在 `~/.llmpipe/app`，软链到 `~/.local/bin/llmpipe`，**绝不偷偷修改 `~/.zshrc` / `~/.bashrc`**：

```bash
curl -fsSL https://raw.githubusercontent.com/listen-hai/llmpipe/main/scripts/install.sh | bash
```

### 方式 2：通过 npm 从 GitHub 安装

```bash
npm i -g github:listen-hai/llmpipe
```

### 方式 3：从源码运行

```bash
git clone https://github.com/listen-hai/llmpipe.git
cd llmpipe
pnpm install && pnpm build
pnpm link --global
```

---

## 快速上手

```bash
# 1. 前台启动网关并直接进入实时 Ink TUI（Mode A 零配置即用，自动复用本机登录态）
llmpipe serve --tui

# 2. 可选：20 秒交互式配置 Mode B 工作区白名单与默认模型
llmpipe init

# 3. 运行期随时热增删 Mode B 白名单目录（无需重启网关！）
llmpipe workspace add ~/Workspace/my-repo
llmpipe workspace list

# 4. 也可以后台跑网关，另开终端（或 SSH 上去）随时 attach 监控台
llmpipe serve
llmpipe tui
```

### 终端监控台（`llmpipe tui` / `llmpipe serve --tui`）

采用动态懒加载，纯后台运行 `llmpipe serve` 时 **0ms 启动开销、0MB React/Ink 内存占用**：
- **`[1] Monitor`**：三家（Codex / Claude / Agy）5 小时 & 周配额进度条 + 实时滚动请求流（`↑↓` + `Enter` 展开详情抽屉、`[f]` 过滤、`[r]` 刷新配额、`[c]` 清屏）。
- **`[2] Models & Routing`**：已发现的模型列表、`aliases` / `fallbacks` 规则、允许工作区与安全状态。
- **`[3] Connect`**：极简连接信息（Base URL / MCP URL / Token）+ 一眼看清的接口与能力对照表（`[y]` 复制 Base URL、`[t]` 复制 Mode B Token、`[s]` 显隐）。

---

## 接口总览

所有接口严格绑定在 `127.0.0.1:42069`（仅本机回环、Host + Origin CSRF 拦截、写请求强制 `Content-Type: application/json`）。

### Mode A — OpenAI 兼容模型接口

- **`POST /v1/chat/completions`**：流式与非流式、原生并行工具调用、思考过程（`reasoning_content`）、`response_format: { type: "json_schema" }`（Codex）、原生 base64 图片与 PDF（Claude & Codex）、`Idempotency-Key` 幂等重放、别名与 Fallback 链。
- **`POST /v1/responses`**：原生 OpenAI Responses API，支持 `previous_response_id` 多轮续传、单调递增 `sequence_number` SSE、原生 `function_call` / `function_call_output`、`text.format: { type: "json_schema" }`（Codex）以及 `input_image` / `input_file`。
- **`GET /v1/models`**：列出当前可用的 Mode A 模型与别名。

### Mode B — 原生 Coding Agent 委托（`/mcp` & `/v1/agents/*`）

始终受 Bearer Token（自动生成的 `~/.llmpipe/agent-token`，权限 `0600`，或 `LLMPIPE_TOKEN`）和目录白名单（`LLMPIPE_ALLOWED_WORKSPACES`）保护。

- **MCP Streamable HTTP（`POST /mcp`）** 提供：
  - `agent_run` — 同步调用原生编码 Agent（`backend: "codex" | "claude" | "agy"`，`permission_mode: "read-only" | "workspace-write" | "yolo"`）
  - `agent_start` / `agent_result` / `agent_cancel` / `agent_list` — 异步后台长任务控制
  - `gateway_quotas` — 只读工具，让接入 MCP 的 Agent 自己直接查询三家剩余配额
- **REST 镜像**：`POST /v1/agents/run`、`POST /v1/agents/cancel`、`GET /v1/agents`

### 可观测、配额与路由接口

- **`GET /v1/quotas`**（支持 `?refresh=1`）/ **`llmpipe quotas`** — 归一化后的三家 5h / 周剩余配额
- **`GET /v1/logs?limit=100`** / **`DELETE /v1/logs`** — 仅记录元数据的 500 条环形日志（绝不存正文）
- **`GET /v1/events/stream`** — 实时 SSE 事件流（`snapshot`、`request`、`quota`、`status`、`logs_cleared`）
- **`GET /status`** / **`POST /status/refresh`**
- **`GET /routing`** / **`PUT /routing`** — 原子持久化别名与 Fallback 链到 `~/.llmpipe/routing.json`

---

## 配置项

优先级：**环境变量 > `~/.llmpipe/config.json` > 安全默认值**。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LLMPIPE_PORT` | `42069` | 本地回环端口（仅 `127.0.0.1`） |
| `LLMPIPE_HOME` | `~/.llmpipe` | 网关数据根目录（`config.json`、`routing.json`、`agent-token`、`cwd/`） |
| `LLMPIPE_MODEL` | `codex/gpt-6.2-sol` | 默认 Mode A 模型 |
| `LLMPIPE_TOKEN` | *(空)* | 可选全局 Bearer 鉴权（未设时 Mode B 仍强制使用 `agent-token`） |
| `LLMPIPE_ALLOWED_WORKSPACES` | *(空)* | Mode B 目录白名单，逗号分隔（设 `*` 允许任意目录） |
| `LLMPIPE_ALLOW_YOLO` | `0` | 设 `1` 显式允许 Mode B 传入 `permission_mode="yolo"` |
| `LLMPIPE_MCP_SERVER_NAME` | `llmpipe` | Claude Mode A 内部工具前缀（`mcp__<name>__*`） |
| `LLMPIPE_DISABLE_CLAUDE_MODE_A` | `0` | 设 `1` 禁用 Claude Mode A（仅保留 Mode B） |

---

## 零残留彻底卸载

`llmpipe` 产生的所有文件全部收口在 `~/.llmpipe/`（以及脚本安装时的 `~/.local/bin/llmpipe`），绝不碰你的 `~/.codex`、`~/.claude` 和 Antigravity 登录数据。

```bash
# 内置一键卸载
llmpipe uninstall

# 或通过安装脚本卸载
curl -fsSL https://raw.githubusercontent.com/listen-hai/llmpipe/main/scripts/install.sh | bash -s -- --uninstall
```

---

## 合规说明与开源协议

使用前请阅读 [COMPLIANCE.md](COMPLIANCE.md)。本项目基于 MIT 协议开源，详见 [LICENSE](LICENSE)。
