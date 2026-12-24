<div align="center">

# llmpipe

**One local OpenAI-compatible gateway over your `claude`, `codex`, and `agy` CLI subscriptions.**

[![CI & Release](https://github.com/listen-hai/llmpipe/actions/workflows/release.yml/badge.svg)](https://github.com/listen-hai/llmpipe/actions/workflows/release.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Rust](https://img.shields.io/badge/rust-1.87%2B-orange.svg)](Cargo.toml)
[![macOS](https://img.shields.io/badge/macOS-13%2B%20Apple%20Silicon-black.svg)](https://github.com/listen-hai/llmpipe/releases)

**English** · [简体中文](README.zh-CN.md)

</div>

---

`llmpipe` wraps your already-authenticated coding-agent CLIs (`claude`, `codex`, `agy`) behind a single local OpenAI-compatible HTTP endpoint (`http://127.0.0.1:42069/v1`) with a native macOS Desktop & Menu Bar app (`LLMPipeBar`).

It is built for personal, local-only **Bring-Your-Own-Subscription (BYOS)** use: letting your local chat apps and agent frameworks flexibly use the CLI subscriptions you already pay for while keeping risk minimal — official headless CLIs only (no private API reverse engineering, no account pooling), isolated config directories, loopback-only networking, and a fail-closed zero-tool sandbox.

> **When not to use `llmpipe`:** If you already pay per token via official API keys, call provider APIs directly. Direct APIs are faster and semantically lossless. `llmpipe` exists strictly to route local tools through CLI subscriptions you already pay for.

```mermaid
flowchart LR
    C["OpenAI / OpenRouter Client<br/>(Open WebUI, Hermes, SDKs)"] -->|POST /v1/chat/completions| G["llmpipe (127.0.0.1:42069)<br/>Aliases · Fallbacks · Fail-Closed"]
    G -->|"claude/* or bare"| CL["claude CLI<br/>(isolated ~/.llmpipe/claude)"]
    G -->|"codex/*"| CX["codex CLI<br/>(isolated ~/.llmpipe/codex)"]
    G -->|"agy/*"| AG["agy CLI<br/>(--project llmpipe)"]
```

## Highlights

- **Single endpoint, OpenRouter-style routing** — Route to `claude/<model>`, `codex/<model>`, or `agy/<model>` on one local port (`:42069`).
- **Fail-closed, model-only sandbox** — Built-in agent tools are disabled; any unexpected tool or action event kills the entire child process group (`killpg`) and returns `502` (`agent_action_refused`).
- **Model aliases & automatic fallbacks** — Map custom model names (e.g. `gpt-4o -> codex/gpt-6.2-sol`) and define ordered fallback chains (`claude/* -> codex/gpt-6.2-sol`) for retryable failures (`429`, `401`, `502`, `503`) across both streaming and non-streaming requests.
- **Session reuse & prompt trimming** — Fork-based session caching for Claude (measured 4-turn 21K-token cost drop: **$0.392 -> $0.031**), thread/conversation caching for Codex and Agy, and trimmed Codex model catalogs (~5.1K -> ~1.7K prompt tokens).
- **Multimodal & tool calling** — Base64 `image_url` (Claude & Codex), UTF-8 text files (all backends), native PDF (Claude) / `pdftotext` extraction (Codex & Agy), full OpenAI `tools` + `tool_choice`, and per-backend `reasoning_effort`.
- **Native macOS Desktop & Menu Bar App** — Zero-dependency SwiftUI app (`LLMPipeBar.app`) with a 3-step Setup Wizard, live quota & low-quota alerts, on-demand refresh, live rotated logs, custom data root (external drive support), and a live Routing editor.
- **Loopback-only security** — Binds `127.0.0.1`, rejects non-loopback `Host` headers (DNS rebinding defense), supports optional constant-time Bearer auth, and keeps credentials isolated with `0600` permissions.

---

## Quick Start

### Option 1: macOS App (DMG — Recommended)

Requires **macOS 13+ on Apple Silicon** (for Intel Macs or Linux, see [Build from Source](#option-2-build-from-source)).

1. Download `LLMPipe-<version>-arm64.dmg` from [GitHub Releases](https://github.com/listen-hai/llmpipe/releases) and drag `LLMPipeBar.app` into `/Applications`.
2. Because releases are ad-hoc signed (no Apple Developer notarization), clear macOS quarantine once before first launch:

   ```bash
   xattr -cr /Applications/LLMPipeBar.app
   open /Applications/LLMPipeBar.app
   ```

3. Complete the **Setup Wizard** to connect whichever CLIs (`claude`, `codex`, `agy`) are installed on your machine. The app installs the bundled `llmpipe` binary to `~/.local/bin/llmpipe` and registers the LaunchAgent automatically.

### Option 2: Build from Source (macOS & Linux)

Build the self-contained macOS `.app` and `.dmg`:

```bash
./scripts/build-dmg.sh
# Outputs: dist/LLMPipeBar.app, dist/LLMPipe-<version>-<arch>.dmg, and .sha256
```

Or install the Rust daemon directly (macOS `launchd` / Linux `systemd --user`):

```bash
claude setup-token     # Mint a dedicated OAuth token for llmpipe (never touches ~/.claude)
./llmpipectl install   # Build, install to ~/.local/bin/llmpipe, and start service
llmpipe status
```

Use `./llmpipectl update` to rebuild and restart, or `./llmpipectl uninstall` for a clean one-command removal.

---

## Connecting Clients

Configure any OpenAI-compatible client with:

- **Base URL:** `http://127.0.0.1:42069/v1`
- **API Key:** *(any non-empty string if `LLMPIPE_TOKEN` is unset, or your `LLMPIPE_TOKEN`)*

```bash
curl http://127.0.0.1:42069/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{
    "model": "codex/gpt-6.2-sol",
    "messages": [{"role": "user", "content": "Say hello in one sentence."}]
  }'
```

**Python (`openai` SDK):**

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:42069/v1", api_key="local")
resp = client.chat.completions.create(
    model="codex/gpt-6.2-sol",
    messages=[{"role": "user", "content": "Say hello in one sentence."}],
)
print(resp.choices[0].message.content)
```

**TypeScript (`openai` SDK):**

```ts
import OpenAI from "openai";

const client = new OpenAI({ baseURL: "http://127.0.0.1:42069/v1", apiKey: "local" });
const resp = await client.chat.completions.create({
  model: "claude-sonnet-5",
  messages: [{ role: "user", content: "Say hello in one sentence." }],
});
console.log(resp.choices[0].message.content);
```

List discovered models (cached on disk per CLI version; refreshed on demand via `POST /status/refresh` or the app's Refresh button):

```bash
curl -s http://127.0.0.1:42069/v1/models | jq -r '.data[].id'
```

---

## Providers & Routing

### Backends

| Prefix / Model | CLI | Auth & Isolation | Modalities |
| --- | --- | --- | --- |
| `claude/<model>` or bare (e.g. `claude-sonnet-5`, `sonnet`) | `claude` | `CLAUDE_CODE_OAUTH_TOKEN` in isolated `<LLMPIPE_HOME>/claude` | `text`, `image`, `file` (native PDF) |
| `codex/<model>` (e.g. `codex/gpt-6.2-sol`) | `codex` | `CODEX_HOME="<LLMPIPE_HOME>/codex" codex login` | `text`, `image`, `file` (`pdftotext`) |
| `agy/<model>` (e.g. `agy/gemini-4-carbon-medium`) | `agy` | `agy login` (`--project llmpipe`; writes `~/.gemini/config/agents/llmpipe.md`, removed on uninstall) | `text`, `file` (`pdftotext`) |

- All backends are optional: missing CLIs return `501` for their prefix without affecting others. Set `LLMPIPE_SKIP_CLAUDE=1` to run with `codex`/`agy` only.
- `/v1/models` advertises known models, aliases, context lengths, and supported parameters, but any unlisted model string is passed through to its routed CLI unchanged.

### Model Aliases & Automatic Fallbacks (`GET /routing`, `PUT /routing`)

Edit live from **LLMPipeBar -> Settings -> Routing** or via HTTP (persisted atomically to `<LLMPIPE_HOME>/routing.json` with mode `0600`, hot-reloaded with zero restart):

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

- **Fallback precedence:** exact resolved model -> exact requested name -> `<backend>/*` -> `*`.
- **When fallback triggers:** only on pre-content retryable errors (`backend_unavailable`, `spawn_failed`, `write_failed`, `rate_limit_exceeded`, `invalid_api_key`, `unavailable`, `upstream_error`). Never retries on `400`, `agent_action_refused`, or mid-stream after content has been sent.

### Diagnostic Response Headers

Every `/v1/chat/completions` response includes clean observability headers without polluting OpenAI JSON or SSE streams:

- `x-llmpipe-request-id` — matches the completion `id` and `llmpipe.log` entry
- `x-llmpipe-backend` — backend that actually served the request (`claude`, `codex`, `agy`)
- `x-llmpipe-model` — resolved model that served the request
- `x-llmpipe-fallback-from` — present when a fallback target handled the request

---

## Endpoints & CLI Subcommands

| Endpoint | Description |
| --- | --- |
| `POST /v1/chat/completions` | OpenAI-compatible chat completions (streaming & non-streaming, tools, multimodal, `reasoning_effort`) |
| `GET /v1/models` | Advertised models & aliases (read-only, served from memory/disk cache) |
| `GET /status` | Backend installation, login state, active concurrency, and cached 5h/weekly quota windows (read-only) |
| `POST /status/refresh` | On-demand refresh of CLI model catalogs and quota windows |
| `GET /routing` / `PUT /routing` | Read or atomically update model aliases and fallback chains |
| `GET /healthz` | Lightweight liveness check (`ok`) |

Daemon subcommands: `llmpipe serve | install | uninstall | start | stop | restart | status | clean | reset`.

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `LLMPIPE_HOME` | `~/.llmpipe` | Root data directory (`claude/`, `codex/`, `cwd/`, `models-cache.json`, `routing.json`, `llmpipe.log`); can point to an external drive |
| `LLMPIPE_PORT` | `42069` | Localhost HTTP bind port |
| `LLMPIPE_MAX_CONCURRENT` | `4` | Max concurrent requests per backend (`agy` is serialized to `1` to prevent CLI store deadlocks) |
| `LLMPIPE_TOKEN` | *(unset)* | Optional Bearer auth token for `/v1/*`, `/status*`, and `/routing` |
| `LLMPIPE_MODEL` | `sonnet` | Default model when request omits `model` |
| `LLMPIPE_TIMEOUT_SECS` | `600` | Total per-request timeout in seconds |
| `LLMPIPE_KEEP_SESSIONS_SECS` | `86400` | Session transcript retention window for startup sweep and `llmpipe clean` |
| `LLMPIPE_CWD` | `<LLMPIPE_HOME>/cwd` | Dedicated empty working directory for spawned CLIs |
| `LLMPIPE_CODEX_HOME` | `<LLMPIPE_HOME>/codex` | Isolated `CODEX_HOME` for `codex/` models (personal `~/.codex` is refused) |
| `LLMPIPE_AGY_PROJECT` | `llmpipe` | `--project` name isolating `agy/` conversations |
| `LLMPIPE_SKIP_CLAUDE` | *(unset)* | Set to `1` to run without a Claude OAuth token (`codex`/`agy` only) |

---

## Repository Layout

```text
llmpipe/
├── src/
│   ├── main.rs                      # CLI entrypoint, BackendSlots, State, Axum router
│   ├── service.rs                   # launchd/systemd lifecycle, data root, log rotation, reset/uninstall
│   ├── session.rs                   # Session caching & transcript sweeping
│   ├── providers/                   # Model backends (add a provider = 1 file + 1 BackendSpec row)
│   │   ├── mod.rs                   # Backend enum, BackendSpec, route(), ModelCache, Out, Proc
│   │   ├── routing.rs               # Aliases, fallback chains, atomic routing.json store
│   │   ├── claude.rs
│   │   ├── codex.rs
│   │   └── agy.rs
│   └── protocol/                    # OpenAI wire protocol, multimodal, tool sentinels, framing
│       ├── mod.rs
│       ├── openai.rs
│       ├── multimodal.rs
│       ├── sentinel.rs
│       └── transcript.rs
├── app/                             # Native macOS SwiftUI Desktop & Menu Bar app (LLMPipeBar)
│   └── Sources/LLMPipeBar/
│       ├── App/                     # Entrypoint, single-instance guard, MenuBarExtra
│       ├── Models/                  # Config, status, quota, alerts, routing types
│       ├── Controllers/             # Gateway lifecycle, auth, polling, routing API
│       └── Views/                   # MainWindow, Overview, Providers, Logs, Settings, SetupWizard
├── scripts/                         # build-app.sh, build-dmg.sh
└── llmpipectl                       # Source-build install/update/uninstall helper
```

## Adding a New Provider (Contributing)

`llmpipe` is structured so adding another headless CLI provider stays small and isolated:

1. Add a variant to `Backend`, append it to `Backend::ALL`, and declare its `BackendSpec` row (default context, modalities, reasoning efforts, concurrency cap) in `src/providers/mod.rs`.
2. Add `src/providers/<name>.rs` implementing `probe`, `spawn`, `parse`, and `discover_models` reducing output to `providers::Out` (fail-closed on any tool/action event).
3. Wire `Backend::spawn` / `Backend::parse` in `src/providers/mod.rs` and probe startup in `src/main.rs`.

PRs for new local CLI providers, bug fixes, and tests are welcome. Run `cargo test --locked`, `cargo clippy --all-targets --locked -- -D warnings`, and `swift build --package-path app -Xswiftc -warnings-as-errors` before opening a PR.

## Known Limits & Compliance

- `temperature`, `top_p`, `max_tokens`, `stop`, `seed`, `n`, and `logprobs` have no CLI equivalent and are ignored (not advertised in `supported_parameters`).
- Tool calls are parsed via `<tool_call>{...}</tool_call>` sentinels and buffer until the closing tag before emitting OpenAI `tool_calls`.
- Each request incurs a ~1.3s CLI startup floor; each `claude` process uses ~200–400 MB of Node memory.
- Upstream CLIs are unversioned contracts; all binary-specific integration is isolated under `src/providers/`.
- Routing consumer coding subscriptions through a local gateway for third-party clients may fall in a grey area under provider terms of service; review your plan's terms before relying on it.

## License

[MIT](LICENSE)
