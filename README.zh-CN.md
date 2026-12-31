# llmpipe

[English](README.md) | [简体中文](README.zh-CN.md)

**面向个人 Codex、Claude Code、Antigravity、OpenCode 与 Grok 登录态的本地 TypeScript SDK & ACP 网关** —— 提供原生 OpenAI Chat Completions、OpenAI Responses API、Streamable HTTP MCP 编码代理委托、归一化配额与估算花费监控，以及中英双语懒加载 Ink 终端监控台。

---

## 支持的后端与访问方式

`llmpipe` 严格通过**官方 SDK 与原生协议直连** —— 零补丁、零 OAuth Token 提取、零 XML 提示词拼装：

| 后端 | OpenAI 模型接口<br>`/v1/chat/completions` & `/v1/responses` | Coding Agent 代理委托<br>`/mcp` & `/v1/agents/run` | 底层官方协议 / SDK |
| --- | --- | --- | --- |
| **Antigravity** (`agy/*`) | 刻意不开放（详见 [COMPLIANCE.md](COMPLIANCE.md)） | **完整支持**（常驻 `agy acp`、模型/思考深度切换、工作区范围权限校验） | `agy acp` + `@agentclientprotocol/sdk` |
| **Claude** (`claude/*`) | **完整支持**（进程内原始 JSON Schema MCP 服务、并行 `toolu_*` 调用、原生 base64 图片与 PDF） | **完整支持**（完整 `claude_code` preset、原生工具、会话恢复） | `@anthropic-ai/claude-agent-sdk` |
| **Codex** (`codex/*`) | **完整支持**（`isolatedDynamicTools`、`dynamicTools`、`thread/inject_items`、原生 `outputSchema`、图片） | **完整支持**（`thread/start`、`thread/resume`、按轮强制 `sandboxPolicy`） | `codex app-server`（JSON-RPC） |
| **Grok** (`grok/*`) | 刻意不开放（仅开放 ACP 原生代理） | **完整支持**（常驻 `grok agent --no-leader stdio`、`read-only` plan 模式或显式 `yolo`、结构化配额） | `grok agent stdio` + `@agentclientprotocol/sdk` |
| **OpenCode** (`opencode/*`) | 刻意不开放（仅开放 ACP 原生代理） | **完整支持**（常驻 `opencode acp`、默认逐项询问权限、复用已配好的 OpenCode providers） | `opencode acp` + `@agentclientprotocol/sdk` |

---

## 前置条件

- **Node.js >= 22**（也兼容 Bun 1.3+ 运行）
- 已在本地用官方 CLI 登录你想使用的后端（`llmpipe` 绝不提取任何 OAuth Token，直接复用你已有的本机登录态）：
  - `codex login`
  - `claude`
  - `agy login`
  - `opencode`（可选，复用已配置的 provider）
  - `grok`（可选，支持免费档与 X/Grok 订阅）

---

## 安装

### 方式 1：一键零 sudo 脚本安装（macOS / Linux）

默认直接从 GitHub Releases 下载预打包的 ~1 MB 精简包（SHA-256 校验，**无需 `git`、无需 `npm install`、无需本地编译**），原子安装到 `~/.llmpipe/releases/` 并软链到 `~/.local/bin/llmpipe`，**绝不偷偷修改 `~/.zshrc` / `~/.bashrc`**：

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
# 1. 前台启动网关并直接进入实时 Ink TUI（模型接口零配置即用，自动复用本机登录态）
llmpipe serve --tui

# 2. 可选：注册开机自启后台常驻，或随时查看状态 / 停止 / 重启
llmpipe autostart on
llmpipe status
llmpipe stop
llmpipe restart

# 3. 可选：交互式初始化、热增删工作区白名单或热开关指定 Provider（均无需重启网关）
llmpipe init
llmpipe workspace add ~/Workspace/my-repo
llmpipe provider disable codex
llmpipe provider enable codex

# 4. 随时更新 llmpipe 自身，或单选升级某个后端 CLI（走官方原生更新命令）
llmpipe update
llmpipe provider versions --check
llmpipe provider upgrade codex

# 5. 也可以自定义端口后台跑网关，另开终端（或 SSH 上去）随时 attach 监控台
llmpipe serve --port 42069
llmpipe tui
```

### 终端监控台（`llmpipe tui` / `llmpipe serve --tui`）

采用动态懒加载，纯后台运行 `llmpipe serve` 时 **0ms 启动开销、0MB React/Ink 内存占用**；支持**中英文切换**（按 `[l]` 或点击右上角 `[EN/中文]`，默认自动跟随系统 `LANG`）与键盘 + 鼠标点击/滚轮（终端内划选文字请按住 `Option`/`Shift`）：
- **`[1] 监控`**：实时 5 小时 & 周配额进度条 + 实时滚动请求流，汇总展示 Token 用量与**估算等值 API 花费**（点击或 `↑↓`/滚轮 + `Enter` 展开详情抽屉、点击或 `[f]` 筛选、`[r]` 刷新、`[c]` 清屏）。
- **`[2] 模型`**：各后端支持的访问方式（`API+Agent` vs `仅Agent`）、允许的工作区白名单、YOLO 状态与 OpenAI 模型接口可用列表。
- **`[3] 接入`**：极简连接信息（OpenAI Base URL / MCP URL / Token）+ 接口与访问方式对照表（点击或 `[y]` 复制地址、`[t]` 复制 Token、`[s]` 显隐）。
- **`[4] 管理`**：纯本地控制中心（不暴露任何 HTTP 接口）—— 一键开关开机自启、实时启用/禁用指定后端 Provider、单选通过官方命令升级后端 CLI、修改端口/默认模型/YOLO/工作区、重置 Token、一键更新、重启网关、重置默认配置、二次确认彻底卸载。

---

## 接口总览

所有接口严格绑定在 `127.0.0.1:42069`（仅本机回环、Host + Origin CSRF 拦截、写请求强制 `Content-Type: application/json`）。

### OpenAI 兼容模型接口

- **`POST /v1/chat/completions`**：流式与非流式、原生并行工具调用、思考过程（`reasoning_content`）、`response_format: { type: "json_schema" }`（Codex）、原生 base64 图片与 PDF（Claude & Codex）、`Idempotency-Key` 幂等重放。
- **`POST /v1/responses`**：原生 OpenAI Responses API，支持 `previous_response_id` 多轮续传、单调递增 `sequence_number` SSE、原生 `function_call` / `function_call_output`、`text.format: { type: "json_schema" }`（Codex）以及 `input_image` / `input_file`。
- **`GET /v1/models`**：列出当前可用的 OpenAI 模型接口列表。

### 原生 Coding Agent 委托（`/mcp` & `/v1/agents/*`）

始终受 Bearer Token（自动生成的 `~/.llmpipe/agent-token`，权限 `0600`，或 `LLMPIPE_TOKEN`）和目录白名单（`LLMPIPE_ALLOWED_WORKSPACES`）保护。

- **MCP Streamable HTTP（`POST /mcp`）** 提供：
  - `agent_run` — 同步调用原生编码 Agent（`backend: "codex" | "claude" | "agy" | "opencode" | "grok"`，`permission_mode: "read-only" | "workspace-write" | "yolo"`）
  - `agent_start` / `agent_result` / `agent_cancel` / `agent_list` — 异步后台长任务控制
  - `gateway_quotas` — 只读工具，让接入 MCP 的 Agent 直接查询各后端剩余配额与估算花费
- **REST 镜像**：`POST /v1/agents/run`、`POST /v1/agents/cancel`、`GET /v1/agents`

### 监控与配额接口

- **`GET /v1/quotas`**（支持 `?refresh=1`）/ **`llmpipe quotas`** — 归一化后的 5h / 周剩余配额与 Token/花费统计
- **`GET /v1/logs?limit=100`** / **`DELETE /v1/logs`** — 仅记录元数据的 500 条环形日志与单笔估算花费（绝不存正文）
- **`GET /v1/events/stream`** — 实时 SSE 事件流（`snapshot`、`request`、`quota`、`status`、`logs_cleared`）
- **`GET /status`** / **`POST /status/refresh`**

---

## 配置项

优先级：**环境变量 > `~/.llmpipe/config.json` > 安全默认值**。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LLMPIPE_PORT` | `42069` | 本地回环端口（仅 `127.0.0.1`） |
| `LLMPIPE_HOME` | `~/.llmpipe` | 网关数据根目录（`config.json`、`agent-token`、`cwd/`） |
| `LLMPIPE_LANG` | *(自动)* | TUI 界面语言（`zh` 或 `en`，默认自动跟随系统 `LANG`） |
| `LLMPIPE_MODEL` | `codex/gpt-6.2-sol` | 默认模型接口模型 |
| `LLMPIPE_DISABLED_BACKENDS` | *(空)* | 逗号分隔的禁用后端列表（如 `codex,grok`），覆盖 `config.json` |
| `LLMPIPE_TOKEN` | *(空)* | 可选全局 Bearer 鉴权（未设时 Coding Agent 仍强制使用 `agent-token`） |
| `LLMPIPE_ALLOWED_WORKSPACES` | *(空)* | Coding Agent 目录白名单，逗号分隔（设 `*` 允许任意目录） |
| `LLMPIPE_ALLOW_YOLO` | `0` | 设 `1` 显式允许传入 `permission_mode="yolo"` |
| `LLMPIPE_MCP_SERVER_NAME` | `llmpipe` | Claude 模型接口内部工具前缀（`mcp__<name>__*`） |
| `LLMPIPE_DISABLE_CLAUDE_MODE_A` | `0` | 设 `1` 禁用 Claude 模型接口（仅保留 Coding Agent） |

---

## 零残留彻底卸载

`llmpipe` 产生的所有文件全部收口在 `~/.llmpipe/`（以及脚本安装时的 `~/.local/bin/llmpipe`），绝不碰你的 `~/.codex`、`~/.claude`、Antigravity 和 OpenCode 登录数据。

```bash
# 内置一键卸载
llmpipe uninstall

# 或通过安装脚本卸载
curl -fsSL https://raw.githubusercontent.com/listen-hai/llmpipe/main/scripts/install.sh | bash -s -- --uninstall
```

---

## 参与贡献

欢迎提交 Issue 和 PR！本地开发验证只需：

```bash
pnpm install
pnpm typecheck && pnpm build && pnpm test
```

想接入新的 ACP 协议 Agent 后端？只需继承 `src/adapters/acp.ts` 中的 `AcpAdapter` 并提供配置即可（可参考 `src/adapters/agy.ts` 与 `src/adapters/opencode.ts`）。请遵守仅使用官方 SDK / 协议的原则（见 [COMPLIANCE.md](COMPLIANCE.md)）。

---

## 合规说明与开源协议

使用前请阅读 [COMPLIANCE.md](COMPLIANCE.md)。本项目基于 MIT 协议开源，详见 [LICENSE](LICENSE)。
