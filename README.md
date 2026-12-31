# llmpipe

[English](README.md) | [简体中文](README.zh-CN.md)

**Local TypeScript SDK & ACP gateway for your personal Codex, Claude Code, Antigravity, OpenCode, and Grok logins** — exposing native OpenAI Chat Completions, OpenAI Responses API, Streamable HTTP MCP coding agent delegation, normalized quota & token cost monitoring, and a lazy-loaded Ink TUI (English / 中文).

---

## Supported Backends & Access

`llmpipe` communicates strictly through **official SDKs and native protocols** — zero monkey patches, zero OAuth token extraction, and zero XML prompt-wrapping hacks:

| Backend | OpenAI Model API<br>`/v1/chat/completions` & `/v1/responses` | Coding Agent Delegation<br>`/mcp` & `/v1/agents/run` | Official Protocol / SDK |
| --- | --- | --- | --- |
| **Antigravity** (`agy/*`) | Not exposed by design (see [COMPLIANCE.md](COMPLIANCE.md)) | **Full** (persistent `agy acp`, model/effort switching, workspace-scoped permissions) | `agy acp` + `@agentclientprotocol/sdk` |
| **Claude** (`claude/*`) | **Full** (in-process raw JSON Schema MCP server, parallel `toolu_*` calls, base64 images & PDFs) | **Full** (full `claude_code` preset, native tools, session resume) | `@anthropic-ai/claude-agent-sdk` |
| **Codex** (`codex/*`) | **Full** (`isolatedDynamicTools`, `dynamicTools`, `thread/inject_items`, native `outputSchema`, images) | **Full** (`thread/start`, `thread/resume`, per-turn `sandboxPolicy`) | `codex app-server` (JSON-RPC) |
| **Grok** (`grok/*`) | Not exposed by design (ACP coding agent only) | **Full** (persistent `grok agent --no-leader stdio`, `read-only` plan mode or explicit `yolo`, JSON quota telemetry) | `grok agent stdio` + `@agentclientprotocol/sdk` |
| **OpenCode** (`opencode/*`) | Not exposed by design (ACP coding agent only) | **Full** (persistent `opencode acp`, ask-by-default permissions, all configured OpenCode providers) | `opencode acp` + `@agentclientprotocol/sdk` |

---

## Prerequisites

- **Node.js >= 22** (Bun 1.3+ also works for running)
- Sign in to whichever official CLIs you already use (`llmpipe` reuses your existing local logins directly — never extracts OAuth tokens):
  - `codex login`
  - `claude`
  - `agy login`
  - `opencode` (optional; reuses your configured providers)
  - `grok` (optional; free tier & X/Grok subscriptions supported via `grok login`)

---

## Install

### Option 1: One-line zero-sudo installer (macOS / Linux)

Downloads a pre-bundled ~1 MB release tarball from GitHub Releases (verified via SHA-256, no `git`, `pnpm`, or local build required), extracts into `~/.llmpipe/releases/`, and symlinks `~/.local/bin/llmpipe` without touching `~/.zshrc` or `~/.bashrc`:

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
# 1. Start the gateway with the interactive live Ink TUI (Model API works immediately with zero config)
llmpipe serve --tui

# 2. Optional: enable login auto-start, or stop/restart the background gateway anytime
llmpipe autostart on
llmpipe status
llmpipe stop
llmpipe restart

# 3. Optional: interactive setup, workspace management, or hot-toggling providers (no restart needed)
llmpipe init
llmpipe workspace add ~/Workspace/my-repo
llmpipe provider disable codex
llmpipe provider enable codex

# 4. Check & update llmpipe or upgrade a single backend CLI via its official updater
llmpipe update
llmpipe provider versions --check
llmpipe provider upgrade codex

# 5. Or run headless daemon (custom port supported) + attach TUI anytime
llmpipe serve --port 42069
llmpipe tui
```

### Interactive TUI (`llmpipe tui` / `llmpipe serve --tui`)

Lazy-loaded via dynamic `import()` so headless `llmpipe serve` pays **0ms startup and 0MB RAM** for React/Ink. Supports **English & 中文** (`[l]` or click `[EN/中文]`, auto-detected from `LANG`) plus full keyboard and mouse clicks/wheel (hold `Option`/`Shift` to drag-select text):
- **`[1] Monitor`**: Live 5-hour & weekly quota bars + real-time scrolling traffic log with token counts and **estimated equivalent API cost** (click or `↑↓`/`wheel` + `Enter` detail drawer, click or `[f]` filter, `[r]` refresh, `[c]` clear).
- **`[2] Models & Access`**: Per-backend access matrix (`API+Agent` vs `Agent`), allowed workspace allowlist, YOLO status, and advertised Model API models.
- **`[3] Connect`**: Compact URL & token summary plus an endpoints & access table (click or `[y]` copy Base URL, `[t]` copy Agent token, `[s]` toggle mask).
- **`[4] Manage`**: Local-only control center (never exposed over HTTP) — toggle login auto-start, enable/disable individual providers live, upgrade a selected backend CLI via its official updater, edit port/default model/YOLO/workspaces, rotate Agent token, check & update `llmpipe`, restart gateway, reset defaults, or run confirmed zero-residue uninstall.

---

## API Overview

All endpoints bind strictly to `127.0.0.1:42069` (loopback only, Host + Origin CSRF guard, `Content-Type: application/json` required on writes).

### OpenAI-Compatible Model API

- **`POST /v1/chat/completions`**: Streaming & non-streaming, native parallel function calling, reasoning deltas (`reasoning_content`), `response_format: { type: "json_schema" }` (Codex), multimodal base64 images & PDFs (Claude & Codex), `Idempotency-Key` replay.
- **`POST /v1/responses`**: OpenAI Responses API with `previous_response_id` state continuation, monotonic `sequence_number` SSE, native `function_call` / `function_call_output`, `text.format: { type: "json_schema" }` (Codex), and `input_image` / `input_file`.
- **`GET /v1/models`**: Lists available OpenAI Model API models.

```bash
curl http://127.0.0.1:42069/v1/responses \
  -H "Content-Type: application/json" \
  -d '{
    "model": "codex/gpt-6.2-sol",
    "instructions": "Be concise.",
    "input": "Explain TCP three-way handshake in 2 sentences."
  }'
```

### Native Coding Agent Delegation (`/mcp` & `/v1/agents/*`)

Always protected by Bearer auth (`~/.llmpipe/agent-token`, mode `0600`, or `LLMPIPE_TOKEN`) and explicit directory allowlisting (`LLMPIPE_ALLOWED_WORKSPACES`).

- **MCP Streamable HTTP (`POST /mcp`)** exposes:
  - `agent_run` — synchronous native coding agent turn (`backend: "codex" | "claude" | "agy" | "opencode" | "grok"`, `permission_mode: "read-only" | "workspace-write" | "yolo"`)
  - `agent_start` / `agent_result` / `agent_cancel` / `agent_list` — non-blocking background runs for long tasks
  - `gateway_quotas` — read-only normalized remaining quotas & estimated spend summary
- **REST mirror**: `POST /v1/agents/run`, `POST /v1/agents/cancel`, `GET /v1/agents`

### Monitoring & Quota APIs

- **`GET /v1/quotas`** (`?refresh=1` optional) / **`llmpipe quotas`** — unified normalized 5h & weekly quota windows + token/spend summary
- **`GET /v1/logs?limit=100`** / **`DELETE /v1/logs`** — metadata-only ring buffer with token & estimated cost breakdown (never stores prompt/response bodies)
- **`GET /v1/events/stream`** — real-time SSE stream (`snapshot`, `request`, `quota`, `status`, `logs_cleared`)
- **`GET /status`** / **`POST /status/refresh`**

---

## Configuration

Settings follow the precedence: **Environment Variables > `~/.llmpipe/config.json` > Safe Defaults**.

| Environment Variable | Default | Description |
| --- | --- | --- |
| `LLMPIPE_PORT` | `42069` | Loopback listen port (`127.0.0.1` only) |
| `LLMPIPE_HOME` | `~/.llmpipe` | All gateway state (`config.json`, `agent-token`, `cwd/`) |
| `LLMPIPE_LANG` | *(auto)* | TUI language (`en` or `zh`; auto-detected from `LANG`) |
| `LLMPIPE_MODEL` | `codex/gpt-6.2-sol` | Default OpenAI Model API model |
| `LLMPIPE_DISABLED_BACKENDS` | *(empty)* | Comma-separated providers to disable (e.g. `codex,grok`); overrides `config.json` |
| `LLMPIPE_TOKEN` | *(unset)* | Optional Bearer token protecting all endpoints (Coding Agent always uses `agent-token` if unset) |
| `LLMPIPE_ALLOWED_WORKSPACES` | *(empty)* | Comma-separated absolute roots for Coding Agent (or `*` for any directory) |
| `LLMPIPE_ALLOW_YOLO` | `0` | Set `1` to opt into Coding Agent `permission_mode="yolo"` |
| `LLMPIPE_MCP_SERVER_NAME` | `llmpipe` | Internal MCP tool prefix for Claude Model API (`mcp__<name>__*`) |
| `LLMPIPE_DISABLE_CLAUDE_MODE_A` | `0` | Set `1` to keep Claude as Coding Agent only |

---

## Clean Uninstall (Zero Residue)

Everything `llmpipe` creates lives inside `~/.llmpipe/` (plus `~/.local/bin/llmpipe` if installed via `install.sh`). Your `~/.codex`, `~/.claude`, Antigravity, and OpenCode logins are never modified.

```bash
# Built-in CLI uninstaller
llmpipe uninstall

# Or via the install script
curl -fsSL https://raw.githubusercontent.com/listen-hai/llmpipe/main/scripts/install.sh | bash -s -- --uninstall
```

---

## Contributing

Contributions are welcome! To develop locally:

```bash
pnpm install
pnpm typecheck && pnpm build && pnpm test
```

Adding a new ACP-compatible coding agent backend is straightforward — subclass `AcpAdapter` in `src/adapters/acp.ts` (see `src/adapters/agy.ts` and `src/adapters/opencode.ts` as minimal examples). Please keep all backends strictly on official SDKs / protocols (see [COMPLIANCE.md](COMPLIANCE.md)).

---

## Compliance & License

Please read [COMPLIANCE.md](COMPLIANCE.md) before operating `llmpipe`. MIT License — see [LICENSE](LICENSE).
