# llmpipe v2

[English](README.md) | [简体中文](README.zh-CN.md)

**Local TypeScript SDK & ACP gateway for your personal Codex, Claude Code, and Antigravity logins** — with native OpenAI Chat Completions, OpenAI Responses API, Streamable HTTP MCP agent delegation, normalized quota telemetry, and a lazy-loaded Ink TUI.

> Looking for the archived v0.1.0 Rust + SwiftUI menu bar app? See the [`v0.1-legacy`](https://github.com/listen-hai/llmpipe/tree/v0.1-legacy) branch.

---

## Why v2?

v1 wrapped CLIs by flattening multi-turn tool histories into plain text and injecting XML `<tool_call>` prompts — degrading reasoning, breaking native tool schemas, and wasting prompt cache.

**v2 talks strictly to official SDKs and native protocols** (zero patches, zero token extraction, zero XML tool hacks):

| Backend | Mode A — Model API<br>`/v1/chat/completions` & `/v1/responses` | Mode B — Native Agent<br>`/mcp` & `/v1/agents/run` | Underlying Official Protocol / SDK |
| --- | --- | --- | --- |
| **Codex** (`codex/*`) | **Primary** (`isolatedDynamicTools`, `dynamicTools`, `thread/inject_items`, native `outputSchema`, images) | **Full Agent** (`thread/start`, `thread/resume`, per-turn `sandboxPolicy`) | `codex app-server` (JSON-RPC) |
| **Claude** (`claude/*`) | **Supported** (in-process raw JSON Schema MCP server, parallel `toolu_*` calls, base64 images & PDFs) | **Full Agent** (full `claude_code` preset, native tools, session resume) | `@anthropic-ai/claude-agent-sdk` |
| **Antigravity** (`agy/*`) | Disabled by design (no stripped raw-model proxy; see [COMPLIANCE.md](COMPLIANCE.md)) | **Full Agent** (persistent `agy acp`, model/effort switching, workspace-scoped permissions) | `agy acp` + `@agentclientprotocol/sdk` |
| **OpenCode** (`opencode/*`) | Disabled by design (use Mode B native ACP agent) | **Full Agent** (persistent `opencode acp`, `plan`/`build` modes, all configured OpenCode providers) | `opencode acp` + `@agentclientprotocol/sdk` |

---

## Prerequisites

- **Node.js >= 22** (Bun 1.3+ also works for running)
- Sign in to whichever official CLIs you already use (no OAuth token extraction — `llmpipe` reuses your existing local logins directly):
  - `codex login`
  - `claude`
  - `agy login`

---

## Install

### Option 1: One-line zero-sudo installer (macOS / Linux)

Installs cleanly under `~/.llmpipe/app` and symlinks `~/.local/bin/llmpipe` without touching `~/.zshrc` or `~/.bashrc`:

```bash
curl -fsSL https://raw.githubusercontent.com/listen-hai/llmpipe/main/scripts/install.sh | bash
```

### Option 2: Install via npm / GitHub

```bash
npm i -g github:listen-hai/llmpipe
```

### Option 3: From source

```bash
git clone https://github.com/listen-hai/llmpipe.git
cd llmpipe
pnpm install && pnpm build
pnpm link --global
```

---

## Quick Start

```bash
# 1. Start the gateway with the interactive live Ink TUI (Mode A works immediately with zero config!)
llmpipe serve --tui

# 2. Optional: 20-second interactive setup for Mode B allowed workspaces & defaults
llmpipe init

# 3. Hot-add or remove Mode B workspaces at runtime (no gateway restart needed!)
llmpipe workspace add ~/Workspace/my-repo
llmpipe workspace list

# 4. Or run headless daemon + attach TUI from another terminal (or over SSH)
llmpipe serve
llmpipe tui
```

### Interactive TUI (`llmpipe tui` / `llmpipe serve --tui`)

Lazy-loaded via dynamic `import()` so headless `llmpipe serve` pays **0ms startup and 0MB RAM** for React/Ink:
- **`[1] Monitor`**: Live 5-hour & weekly quota bars for Codex, Claude, and Agy + real-time scrolling traffic log (`↑↓` + `Enter` detail drawer, `[f]` filter, `[r]` refresh, `[c]` clear).
- **`[2] Models & Routing`**: Advertised models, aliases, fallback chains, and active workspace/security settings.
- **`[3] Connect`**: Clean URL & token summary plus a compact endpoints & capabilities table (`[y]` copy Base URL, `[t]` copy Mode B token, `[s]` toggle mask).

---

## API Overview

All endpoints bind strictly to `127.0.0.1:42069` (loopback only, Host + Origin CSRF guard, `Content-Type: application/json` required on writes).

### Mode A — OpenAI-Compatible Model APIs

- **`POST /v1/chat/completions`**: Streaming & non-streaming, native parallel function calling, reasoning deltas (`reasoning_content`), `response_format: { type: "json_schema" }` (Codex), multimodal base64 images & PDFs (Claude & Codex), `Idempotency-Key` replay, alias & fallback chains.
- **`POST /v1/responses`**: OpenAI Responses API with `previous_response_id` state continuation, monotonic `sequence_number` SSE, native `function_call` / `function_call_output`, `text.format: { type: "json_schema" }` (Codex), and `input_image` / `input_file`.
- **`GET /v1/models`**: Lists advertised Mode A models and configured aliases.

```bash
curl http://127.0.0.1:42069/v1/responses \
  -H "Content-Type: application/json" \
  -d '{
    "model": "codex/gpt-6.2-sol",
    "instructions": "Be concise.",
    "input": "Explain TCP three-way handshake in 2 sentences."
  }'
```

### Mode B — Native Coding Agent Delegation (`/mcp` & `/v1/agents/*`)

Always protected by Bearer auth (`~/.llmpipe/agent-token`, mode `0600`, or `LLMPIPE_TOKEN`) and explicit directory allowlisting (`LLMPIPE_ALLOWED_WORKSPACES`).

- **MCP Streamable HTTP (`POST /mcp`)** exposes:
  - `agent_run` — synchronous native coding agent turn (`backend: "codex" | "claude" | "agy"`, `permission_mode: "read-only" | "workspace-write" | "yolo"`)
  - `agent_start` / `agent_result` / `agent_cancel` / `agent_list` — non-blocking background runs for long tasks
  - `gateway_quotas` — read-only normalized remaining quotas across all 3 backends so agents can inspect usage directly
- **REST mirror**: `POST /v1/agents/run`, `POST /v1/agents/cancel`, `GET /v1/agents`

### Telemetry, Quotas & Routing APIs

- **`GET /v1/quotas`** (`?refresh=1` optional) / **`llmpipe quotas`** — unified normalized 5h & weekly quota windows across Codex, Claude, and Agy
- **`GET /v1/logs?limit=100`** / **`DELETE /v1/logs`** — metadata-only ring buffer (never stores prompt/response bodies)
- **`GET /v1/events/stream`** — real-time SSE stream (`snapshot`, `request`, `quota`, `status`, `logs_cleared`)
- **`GET /status`** / **`POST /status/refresh`**
- **`GET /routing`** / **`PUT /routing`** — atomic alias & fallback chain updates persisted to `~/.llmpipe/routing.json`

---

## Configuration

Settings follow the precedence: **Environment Variables > `~/.llmpipe/config.json` > Safe Defaults**.

| Environment Variable | Default | Description |
| --- | --- | --- |
| `LLMPIPE_PORT` | `42069` | Loopback listen port (`127.0.0.1` only) |
| `LLMPIPE_HOME` | `~/.llmpipe` | All gateway state (`config.json`, `routing.json`, `agent-token`, `cwd/`) |
| `LLMPIPE_MODEL` | `codex/gpt-6.2-sol` | Default Mode A model |
| `LLMPIPE_TOKEN` | *(unset)* | Optional Bearer token protecting all endpoints (Mode B always uses `agent-token` if unset) |
| `LLMPIPE_ALLOWED_WORKSPACES` | *(empty)* | Comma-separated absolute roots for Mode B (or `*` for any directory) |
| `LLMPIPE_ALLOW_YOLO` | `0` | Set `1` to opt into Mode B `permission_mode="yolo"` |
| `LLMPIPE_MCP_SERVER_NAME` | `llmpipe` | Internal MCP tool prefix for Claude Mode A (`mcp__<name>__*`) |
| `LLMPIPE_DISABLE_CLAUDE_MODE_A` | `0` | Set `1` to keep Claude in Mode B only |

---

## Clean Uninstall (Zero Residue)

Everything `llmpipe` creates lives inside `~/.llmpipe/` (plus `~/.local/bin/llmpipe` if installed via `install.sh`). Your `~/.codex`, `~/.claude`, and Antigravity logins are never modified.

```bash
# Built-in CLI uninstaller
llmpipe uninstall

# Or via the install script
curl -fsSL https://raw.githubusercontent.com/listen-hai/llmpipe/main/scripts/install.sh | bash -s -- --uninstall
```

---

## Compliance & License

Please read [COMPLIANCE.md](COMPLIANCE.md) before operating `llmpipe`. MIT License — see [LICENSE](LICENSE).
