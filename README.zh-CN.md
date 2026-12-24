<div align="center">

# llmpipe

**用一个本地 OpenAI 兼容网关，统一封装你的 `claude`、`codex` 和 `agy` CLI 订阅。**

[![CI & Release](https://github.com/listen-hai/llmpipe/actions/workflows/release.yml/badge.svg)](https://github.com/listen-hai/llmpipe/actions/workflows/release.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/rust-1.87%2B-orange.svg)](Cargo.toml)
[![macOS](https://img.shields.io/badge/macOS-13%2B%20Apple%20Silicon-black.svg)](https://github.com/listen-hai/llmpipe/releases)

[English](README.md) · **简体中文**

</div>

---

`llmpipe` 把本机已登录的编程代理 CLI（`claude`、`codex`、`agy`）封装成一个统一的本地 OpenAI 兼容 HTTP 端点（`http://127.0.0.1:42069/v1`），并附带原生 macOS 桌面与菜单栏应用（`LLMPipeBar`）。

它专为个人本机 **BYOS（Bring Your Own Subscription）** 场景设计：让你在尽量降低风险的前提下，把已经付费的 CLI 订阅灵活接入各类本地聊天工具与 Agent 框架——仅调用官方无头 CLI（不逆向私有接口、不做多账号池）、独立配置目录隔离、仅限 loopback 监听，以及 fail-closed 零工具沙箱。

> **什么时候不需要 `llmpipe`：** 如果你本来就打算按 token 买官方 API Key，请直接调官方 API——直连更快、参数语义零损耗。`llmpipe` 只为一件事存在：让本地工具复用你已经付费的 CLI 订阅。

```mermaid
flowchart LR
    C["OpenAI / OpenRouter 客户端<br/>(Open WebUI, Hermes, SDK)"] -->|POST /v1/chat/completions| G["llmpipe (127.0.0.1:42069)<br/>模型别名 · 自动回退 · Fail-Closed"]
    G -->|"claude/* 或无前缀"| CL["claude CLI<br/>(独立 ~/.llmpipe/claude)"]
    G -->|"codex/*"| CX["codex CLI<br/>(独立 ~/.llmpipe/codex)"]
    G -->|"agy/*"| AG["agy CLI<br/>(--project llmpipe)"]
```

## 核心特性

- **单端口 OpenRouter 风格路由**：一个本地端口（`:42069`）同时路由 `claude/<model>`、`codex/<model>`、`agy/<model>`。
- **Fail-Closed 零工具沙箱**：关闭 CLI 内置工具；一旦后端尝试执行任何工具或代理动作，立即强杀整个子进程组（`killpg`）并返回 `502`（`agent_action_refused`）。
- **模型别名与自动回退链**：支持把客户端写死的模型名（如 `gpt-4o`）映射到任意后端，并配置按顺序自动回退（如 `claude/* -> codex/gpt-6.2-sol`）；在首字节吐出前的可重试故障（`429`、`401`、`502`、`503`）自动切换，流式与非流式均支持。
- **会话复用与提示词裁剪**：Claude 基于 fork 复用前缀会话（21K token 4 轮实测费用从 **$0.392 降至 $0.031**）；Codex / Agy 内置并发防冲突的会话缓存；自动裁剪 Codex 模型目录（输入 token 从 ~5.1K 降至 ~1.7K）。
- **多模态与工具调用**：支持 base64 `image_url`（Claude、Codex）、UTF-8 文本文件（全后端）、PDF 原生透传（Claude）或 `pdftotext` 文本抽取（Codex、Agy），完整支持 OpenAI `tools` / `tool_choice` 及各后端 `reasoning_effort`。
- **原生 macOS 桌面与菜单栏 App**：零第三方依赖的 SwiftUI 应用（`LLMPipeBar.app`），内置三步引导向导、配额与低配额提醒、按需刷新、5 MB 轮转实时日志、自定义数据目录（支持外接硬盘）以及实时 Routing 编辑器。
- **仅限本机的安全边界**：仅绑定 `127.0.0.1`，拒绝非 loopback 的 `Host` 头（防御 DNS rebinding），支持可选恒定时间校验的 Bearer Token，凭据文件权限严格为 `0600`，卸载做到 100% 零残留。

---

## 快速开始

### 方式一：macOS 安装包（DMG — 推荐）

系统要求：**macOS 13+（Apple Silicon）**（Intel Mac 或 Linux 请见下方源码安装）。

1. 前往 [GitHub Releases](https://github.com/listen-hai/llmpipe/releases) 下载 `LLMPipe-<version>-arm64.dmg`，将 `LLMPipeBar.app` 拖入 `/Applications`。
2. 由于 Release 采用 ad-hoc 签名（无 Apple Developer 公证），首次打开前清除一次隔离属性：

   ```bash
   xattr -cr /Applications/LLMPipeBar.app
   open /Applications/LLMPipeBar.app
   ```

3. 跟着 **Setup Wizard** 连接本机已安装的 CLI（`claude`、`codex`、`agy`），应用会自动将内置的 `llmpipe` 二进制安装到 `~/.local/bin/llmpipe` 并注册后台 LaunchAgent。

### 方式二：从源码编译（macOS & Linux）

打包独立的 macOS `.app` 与 `.dmg`：

```bash
./scripts/build-dmg.sh
# 产物：dist/LLMPipeBar.app、dist/LLMPipe-<version>-<arch>.dmg 及 .sha256
```

或直接安装 Rust 后台守护进程（macOS `launchd` / Linux `systemd --user`）：

```bash
claude setup-token     # 为 llmpipe 签发独立 OAuth token（不碰你日常的 ~/.claude）
./llmpipectl install   # 编译安装到 ~/.local/bin/llmpipe 并启动服务
llmpipe status
```

日常更新执行 `./llmpipectl update`；一键彻底卸载执行 `./llmpipectl uninstall`。

---

## 接入客户端

在任意兼容 OpenAI 的客户端填写：

- **Base URL**：`http://127.0.0.1:42069/v1`
- **API Key**：*（未设置 `LLMPIPE_TOKEN` 时填任意非空字符串即可；设置后填写对应 token）*

```bash
curl http://127.0.0.1:42069/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{
    "model": "codex/gpt-6.2-sol",
    "messages": [{"role": "user", "content": "用一句话打个招呼。"}]
  }'
```

**Python（`openai` SDK）：**

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:42069/v1", api_key="local")
resp = client.chat.completions.create(
    model="codex/gpt-6.2-sol",
    messages=[{"role": "user", "content": "用一句话打个招呼。"}],
)
print(resp.choices[0].message.content)
```

**TypeScript（`openai` SDK）：**

```ts
import OpenAI from "openai";

const client = new OpenAI({ baseURL: "http://127.0.0.1:42069/v1", apiKey: "local" });
const resp = await client.chat.completions.create({
  model: "claude-sonnet-5",
  messages: [{ role: "user", content: "用一句话打个招呼。" }],
});
console.log(resp.choices[0].message.content);
```

查看当前可用模型（按 CLI 版本缓存在本地，仅在点击刷新或调用 `POST /status/refresh` 时更新）：

```bash
curl -s http://127.0.0.1:42069/v1/models | jq -r '.data[].id'
```

---

## 后端与路由

### 支持的后端

| 模型前缀 / 名称 | 底层 CLI | 认证与隔离方式 | 输入模态 |
| --- | --- | --- | --- |
| `claude/<model>` 或无前缀（如 `claude-sonnet-5`、`sonnet`） | `claude` | `CLAUDE_CODE_OAUTH_TOKEN`（独立目录 `<LLMPIPE_HOME>/claude`） | `text`、`image`、`file`（原生 PDF） |
| `codex/<model>`（如 `codex/gpt-6.2-sol`） | `codex` | `CODEX_HOME="<LLMPIPE_HOME>/codex" codex login` | `text`、`image`、`file`（`pdftotext`） |
| `agy/<model>`（如 `agy/gemini-4-carbon-medium`） | `agy` | `agy login`（`--project llmpipe`；写入 `~/.gemini/config/agents/llmpipe.md`，卸载时自动删除） | `text`、`file`（`pdftotext`） |

- 所有后端均为可选：未安装的 CLI 只对对应前缀返回 `501`，不影响其他后端。设置 `LLMPIPE_SKIP_CLAUDE=1` 可不配置 Claude Token 仅运行 `codex` / `agy`。
- `/v1/models` 仅用于向客户端宣告已知模型、别名和参数能力，不做白名单拦截；任何未列出的模型名都会原样透传给对应 CLI。

### 模型别名与自动回退（`GET /routing`、`PUT /routing`）

可直接在 **LLMPipeBar -> Settings -> Routing** 中可视化编辑，或通过 HTTP 热更新（以 `0600` 权限原子写入 `<LLMPIPE_HOME>/routing.json`，无需重启网关）：

```bash
curl -X PUT http://127.0.0.1:42069/routing \
  -H 'content-type: application/json' \
  -d '{
    "aliases": {
      "gpt-4o": "codex/gpt-6.2-sol"
    },
    "fallbacks": {
      "claude/*": ["codex/gpt-6.2-sol", "agy/gemini-4-carbon-medium"]
    }
  }'
```

- **回退匹配优先级**：解析后的精确模型名 → 请求原名 → `<backend>/*` → `*`。
- **触发条件**：仅在尚未向客户端输出正文前的可重试错误（`backend_unavailable`、`spawn_failed`、`write_failed`、`rate_limit_exceeded`、`invalid_api_key`、`unavailable`、`upstream_error`）触发。遇到 `400`、`agent_action_refused` 或已经开始流式输出正文后绝不重试。

### 诊断响应头

所有 `/v1/chat/completions` 响应都会附带标准诊断 HTTP 头，不污染 OpenAI JSON 或 SSE 数据流：

- `x-llmpipe-request-id`：与响应体 `id` 及 `llmpipe.log` 日志行一一对应
- `x-llmpipe-backend`：实际处理本次请求的后端（`claude`、`codex`、`agy`）
- `x-llmpipe-model`：实际执行的模型名
- `x-llmpipe-fallback-from`：仅在发生自动回退时出现，标明原本的目标模型

---

## 接口与环境变量

| 接口 | 说明 |
| --- | --- |
| `POST /v1/chat/completions` | OpenAI 兼容对话补全（流式/非流式、工具调用、多模态、`reasoning_effort`） |
| `GET /v1/models` | 返回缓存的模型列表与别名（纯只读，不启动子进程） |
| `GET /status` | 返回各后端安装/登录态、并发占用与 5h/7d 缓存配额（纯只读） |
| `POST /status/refresh` | 按需刷新各 CLI 模型目录与配额 |
| `GET /routing` / `PUT /routing` | 读取或原子更新模型别名与回退链 |
| `GET /healthz` | 健康检查（`ok`） |

CLI 子命令：`llmpipe serve | install | uninstall | start | stop | restart | status | clean | reset`。

### 环境变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `LLMPIPE_HOME` | `~/.llmpipe` | 数据根目录（存放 `claude/`、`codex/`、`cwd/`、`models-cache.json`、`routing.json`、`llmpipe.log`，可指向外接硬盘） |
| `LLMPIPE_PORT` | `42069` | 本机监听端口 |
| `LLMPIPE_MAX_CONCURRENT` | `4` | 单后端最大并发数（`agy` 固定串行为 `1` 以避免本地存储死锁） |
| `LLMPIPE_TOKEN` | *(空)* | 可选的 Bearer 鉴权 Token，保护 `/v1/*`、`/status*` 和 `/routing` |
| `LLMPIPE_MODEL` | `sonnet` | 请求未传 `model` 时的默认模型 |
| `LLMPIPE_TIMEOUT_SECS` | `600` | 单次请求总超时（秒） |
| `LLMPIPE_KEEP_SESSIONS_SECS` | `86400` | 启动清理和 `llmpipe clean` 的冷会话保留时长 |
| `LLMPIPE_CWD` | `<LLMPIPE_HOME>/cwd` | 供子 CLI 使用的空工作目录 |
| `LLMPIPE_CODEX_HOME` | `<LLMPIPE_HOME>/codex` | 隔离的 `CODEX_HOME`（拒绝指向个人 `~/.codex`） |
| `LLMPIPE_AGY_PROJECT` | `llmpipe` | 隔离 `agy/` 对话记录的 `--project` 名称 |
| `LLMPIPE_SKIP_CLAUDE` | *(空)* | 设为 `1` 可不配置 Claude Token 仅使用 `codex` / `agy` |

---

## 目录结构

```text
llmpipe/
├── src/
│   ├── main.rs                      # 入口、并发槽位 BackendSlots、State、Axum 路由
│   ├── service.rs                   # launchd/systemd 生命周期、数据根目录、日志轮转、reset/uninstall
│   ├── session.rs                   # 会话复用缓存与冷会话清理
│   ├── providers/                   # 模型后端（扩充新 provider = 新增 1 个文件 + 1 行 BackendSpec）
│   │   ├── mod.rs                   # Backend 枚举、BackendSpec 能力表、route()、ModelCache、Out、Proc
│   │   ├── routing.rs               # 别名、回退链与原子 routing.json 存储
│   │   ├── claude.rs
│   │   ├── codex.rs
│   │   └── agy.rs
│   └── protocol/                    # OpenAI 协议层、多模态、工具哨兵、Prompt 封装
│       ├── mod.rs
│       ├── openai.rs
│       ├── multimodal.rs
│       ├── sentinel.rs
│       └── transcript.rs
├── app/                             # 原生 macOS SwiftUI 桌面与菜单栏应用（LLMPipeBar）
│   └── Sources/LLMPipeBar/
│       ├── App/                     # 入口、单实例保护、MenuBarExtra
│       ├── Models/                  # 配置、状态、配额、告警、路由数据模型
│       ├── Controllers/             # 生命周期、认证、轮询与路由 API 控制层
│       └── Views/                   # 主窗口、总览、Providers、实时日志、设置、引导向导
├── scripts/                         # build-app.sh、build-dmg.sh
└── llmpipectl                       # 源码构建安装/更新/卸载脚本
```

## 扩展新的 Provider（欢迎贡献）

`llmpipe` 的后端层采用表驱动设计，接入一个新的本地无头 CLI 非常轻量：

1. 在 `src/providers/mod.rs` 为 `Backend` 新增枚举项、加入 `Backend::ALL`，并补充一行 `BackendSpec` 能力描述（默认上下文、输入模态、推理档位、并发上限）。
2. 新增 `src/providers/<name>.rs`，实现 `probe`、`spawn`、`parse` 和 `discover_models`，将输出统一归约为 `providers::Out`（对任何工具/代理动作 fail-closed 拒绝）。
3. 在 `src/providers/mod.rs` 接入 `Backend::spawn` / `Backend::parse`，并在 `src/main.rs` 启动时调用 `probe`。

欢迎提交新 Provider、Bug 修复与测试 PR。提交前请确保通过 `cargo test --locked`、`cargo clippy --all-targets --locked -- -D warnings` 与 `swift build --package-path app -Xswiftc -warnings-as-errors`。

## 已知限制与合规提示

- `temperature`、`top_p`、`max_tokens`、`stop`、`seed`、`n`、`logprobs` 在底层 CLI 中无对应参数，会被忽略（也不会在 `supported_parameters` 中谎报支持）。
- 工具调用通过 `<tool_call>{...}</tool_call>` 哨兵解析，需缓存至闭合标签后输出 OpenAI `tool_calls`，参数不逐字流式吐出。
- 每次请求约有 ~1.3s 的进程启动开销；单个 `claude` 进程约占 200–400 MB 内存。
- 上游 CLI 属于非版本化契约，所有 CLI 适配细节均隔离在 `src/providers/` 内。
- 将个人消费级订阅通过本地网关提供给第三方客户端可能处于部分服务商条款的灰色地带，请在评估自身账号条款后再使用。

## 开源协议

[MIT](LICENSE)
