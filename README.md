# llmpipe

Serves a local OpenAI-compatible HTTP API backed by your already-authenticated
`claude`, `codex`, and `agy` CLIs. Local agent frameworks (Hermes, Pi,
Antigravity) point at `http://127.0.0.1:42069/v1` and get a plain model: text
and multimodal inputs in, text or `tool_calls` out, executed by *them*.

**If you have API keys and want to pay per token, don't use this.** Calling
provider APIs directly is faster and semantically lossless. llmpipe exists for
one reason: spending existing CLI subscriptions instead of paying per token
again.

## Quick Start

### Option 1: macOS App (DMG — no Rust or repo required)

Prerequisites: macOS 13+ on Apple Silicon (for Intel Macs or Linux, build from
source below).

1. Download `LLMPipe-<version>-<arch>.dmg` from GitHub Releases and drag
   `LLMPipeBar.app` to `/Applications`.
2. Because releases are ad-hoc signed (no Apple Developer notarization), clear
   macOS quarantine once before first launch:

   ```bash
   xattr -cr /Applications/LLMPipeBar.app
   open /Applications/LLMPipeBar.app
   ```

3. Follow the Setup Wizard to connect whichever CLIs (`claude`, `codex`, `agy`)
   are installed on your Mac. This copies the bundled `llmpipe` binary to
   `~/.local/bin/llmpipe` and registers the LaunchAgent. Ensure `~/.local/bin`
   is on your `PATH` (or run `~/.local/bin/llmpipe status` directly).

### Option 2: Build from Source

Build a self-contained macOS `.app` and `.dmg`:

```bash
./scripts/build-dmg.sh
# produces dist/LLMPipeBar.app, dist/LLMPipe-<version>-<arch>.dmg, and .sha256
```

Or install the CLI/daemon directly (macOS and Linux):

```bash
claude setup-token    # long-lived subscription token for the daemon's own use
./llmpipectl install  # cargo install --locked into ~/.local/bin, prompt for token, register service
llmpipe status
```

`./llmpipectl update` rebuilds and restarts; `./llmpipectl uninstall` is a
one-command full removal (unregisters the service, deletes all llmpipe-owned
state under `~/.llmpipe/` and `~/.gemini/config/agents/llmpipe.md`, and removes
the binary). Without the wrapper, run `cargo install --path . --root ~/.local
--locked` followed by `CLAUDE_CODE_OAUTH_TOKEN=<token> llmpipe install`.

```bash
curl http://127.0.0.1:42069/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"claude-sonnet-5","messages":[{"role":"user","content":"hi"}]}'
```

## Backends & Model Routing

| Prefix / Model | CLI Backend | Auth |
| --- | --- | --- |
| `claude/<model>` or unprefixed (e.g. `sonnet`, `claude-sonnet-5`) | `claude` | `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` (isolated `~/.llmpipe/claude`) |
| `codex/<model>` (e.g. `codex/gpt-6.2-sol`) | `codex` | `CODEX_HOME="$HOME/.llmpipe/codex" codex login` (isolated from `~/.codex`) |
| `agy/<model>` (e.g. `agy/gemini-4-carbon-medium`) | `agy` | `agy login` (isolated via `--project <LLMPIPE_AGY_PROJECT>`, default `llmpipe`; writes `~/.gemini/config/agents/llmpipe.md`, removed on uninstall) |

- `/v1/models` advertises supported parameters (`tools`, `tool_choice`, `stream`,
  `reasoning_effort`) and known models, but is not a gate: any model name is
  forwarded to its routed CLI unchanged. An empty `model` falls back to
  `LLMPIPE_MODEL` (default `sonnet`).
- `codex` and `agy` are optional: if their startup `--version` probe fails,
  requests to `codex/` or `agy/` return `501`.

## Protocol Features

- **Session reuse**:
  - `claude`: A request whose prefix was served before forks that session and
    sends only the new messages; anything else replays in full. The session id
    is the prefix hash, so the transcripts under `~/.llmpipe/claude/projects`
    are the index. Forking avoids concurrent-resume transcript interleaving.
    Measured over 4 turns of a 21K-token conversation: **$0.392 -> $0.031**.
  - `codex` and `agy`: In-memory prefix cache (`ThreadCache`) with a concurrency
    conflict guard that falls back to a fresh run rather than interleaving into
    an in-flight thread or conversation.
- **Tool calling & `tool_choice`**:
  - Tool calls are emitted as `<tool_call>{...}</tool_call>` sentinels and
    parsed into OpenAI `tool_calls` for the client to execute.
  - `tool_choice` supports `none` (strips tools), `auto`, `required`, and
    `{"type": "function", "function": {"name": "..."}}` (filters to the named
    tool; returns `400` `invalid_tool_choice` if the name is missing or not in
    `tools`).
- **Reasoning effort**:
  - `reasoning_effort` (or OpenRouter-style `reasoning.effort`) accepts `low`,
    `medium`, `high`, `xhigh`, `max` on `claude` (`--effort`), `none`,
    `minimal`, `low`, `medium`, `high`, `xhigh`, `max` on `codex`
    (`-c model_reasoning_effort=...`), and `none`, `low`, `medium`, `high`,
    `xhigh`, `max` on `agy` (`--effort`). Unsupported values for the routed
    backend return `400` (`invalid_reasoning_effort`).
- **Multimodal inputs**:
  - `messages[].content[]` accepts base64 `data:` URLs (20 MiB decoded cap):
    - `image_url` (`image/png`, `image/jpeg`, `image/webp`, `image/gif`):
      forwarded natively to `claude` (`--input-format stream-json`) and `codex`
      (per-request temp files via `-i`, cleaned up on drop); returns `400`
      (`unsupported_modality`) on `agy`.
    - `file`: inlines UTF-8 text files into `<file name="...">...</file>` on all
      backends, sends PDFs natively to `claude`, and extracts PDF text via
      `pdftotext` on `codex` and `agy`.
    - Remote `http(s)://` media URLs, `input_audio`, `video_url`, `input_video`,
      and unknown part types return `400` (`unsupported_modality`) instead of
      being silently dropped.
- **Status & Quota (`GET /status`, `POST /status/refresh`)**:
  - Loopback-only endpoints (using the same optional Bearer token as `/v1/models`)
    returning JSON with `port`, `max_concurrent`, per-backend installation,
    login, active concurrency (`in_use`/`max_concurrent`), and 5h/weekly quota
    windows for `claude`, `codex`, and `agy` (both `gemini` and `claude_gpt`
    groups). `GET /status` and `GET /v1/models` are strictly read-only;
    `POST /status/refresh` triggers an on-demand model and quota refresh.
- **Model Aliases & Automatic Fallbacks (`GET /routing`, `PUT /routing`)**:
  - Persisted at `<LLMPIPE_HOME>/routing.json` (`0600`) and hot-reloaded without
    restarting the daemon. `aliases` maps custom names (advertised in
    `/v1/models`) to target model strings; `fallbacks` maps exact models,
    backend wildcards (`claude/*`, `codex/*`, `agy/*`), or `*` to ordered
    fallback targets used on retryable failures (`backend_unavailable`,
    `spawn_failed`, `write_failed`, `rate_limit_exceeded`, `unavailable`,
    `upstream_error`) for both streaming and non-streaming requests.
- **Diagnostic Response Headers**:
  - `/v1/chat/completions` responses include `x-llmpipe-request-id` (matching
    the completion `id` and log line), `x-llmpipe-backend`, `x-llmpipe-model`,
    and `x-llmpipe-fallback-from` whenever a fallback target served the request.

## Daemon, Auth & Maintenance

Subcommands: `install` `uninstall` `start` `stop` `restart` `status` `clean`
`reset` `serve`.

- **Auth isolation**: Spawned `claude` runs with `~/.llmpipe/claude` and
  `CLAUDE_CODE_OAUTH_TOKEN`, never touching your interactive `~/.claude` login
  (whose refresh tokens are single-use). Spawned `agy` uses
  `--project <LLMPIPE_AGY_PROJECT>` and writes a minimal agent prompt at
  `~/.gemini/config/agents/llmpipe.md` (removed on uninstall). The service unit — a LaunchAgent plist
  at `~/Library/LaunchAgents/dev.llmpipe.gateway.plist` on macOS, or a systemd
  user unit at `~/.config/systemd/user/llmpipe.service` on Linux — stores the
  token with mode `0600`. See [docs/AUTH.md](docs/AUTH.md) for details.
- **`llmpipe clean`**: Truncates the log and sweeps cold session transcripts
  older than `LLMPIPE_KEEP_SESSIONS_SECS` (default 24h).
- **`llmpipe reset`**: Clears all session transcripts
  (`~/.llmpipe/claude/projects`), isolated codex rollouts (`$CODEX_HOME/sessions`,
  never `~/.codex`), `~/.llmpipe/cwd`, and truncates the log while preserving
  logins, the service unit, and `~/.local/bin/llmpipe`.
- **`llmpipe uninstall`**: Unregisters the service and deletes the unit, log,
  `~/.llmpipe/claude`, isolated codex home (never `~/.codex`), `~/.llmpipe/cwd`,
  `~/.gemini/config/agents/llmpipe.md`, and `~/.llmpipe` if empty. Note that
  revoking a minted Claude OAuth token server-side is done at `claude.ai ->
  Settings -> Claude Code -> revoke`.

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `LLMPIPE_HOME` | `~/.llmpipe` | Root data directory for `claude/`, `codex/`, `cwd/`, and `llmpipe.log` (can point to an external drive such as `/Volumes/SSD/llmpipe`; best set at install time) |
| `LLMPIPE_PORT` | `42069` | Localhost HTTP bind port |
| `LLMPIPE_MAX_CONCURRENT` | `4` | Max concurrent requests per backend (isolated so one busy backend cannot starve others) |
| `LLMPIPE_TOKEN` | *(unset)* | Optional Bearer auth token for `/v1/*` and `/status` |
| `LLMPIPE_MODEL` | `sonnet` | Default model when request omits `model` |
| `LLMPIPE_TIMEOUT_SECS` | `600` | Per-request timeout in seconds |
| `LLMPIPE_KEEP_SESSIONS_SECS` | `86400` | Startup sweep cutoff for cold session transcripts |
| `LLMPIPE_CWD` | `~/.llmpipe/cwd` | Dedicated empty working directory for spawned CLIs |
| `LLMPIPE_CODEX_HOME` | `~/.llmpipe/codex` | Isolated `CODEX_HOME` for `codex/` models |
| `LLMPIPE_AGY_PROJECT` | `llmpipe` | `--project` name isolating `agy/` conversations |
| `LLMPIPE_SKIP_CLAUDE` | *(unset)* | Set to `1` to install and run without a Claude OAuth token (`codex`/`agy` only) |

## Design & Known Limits

Each backend CLI is wrapped strictly as a model, not an agent: built-in tools are
disabled, a framing prompt instructs the model that it cannot execute actions,
and `codex`/`agy` parsers fail closed by killing the child process group and
returning `agent_action_refused` on any unexpected tool/action event. All CLI
outputs reduce to one shared `providers::Out` event stream.

- `temperature`, `top_p`, `max_tokens`, `stop`, `seed`, `n`, `logprobs` have no
  CLI equivalent and are ignored.
- Sentinel-parsed tool calls buffer until the closing `</tool_call>` tag, so
  tool call arguments do not stream incrementally.
- ~1.3s process floor per request; each `claude` process is 200-400 MB of Node.
- Upstream CLIs are unversioned contracts; all binary-specific integration is
  isolated in `src/providers/claude.rs`, `src/providers/codex.rs`, and
  `src/providers/agy.rs`.
- Measurements and design rationale are documented in
  [docs/FINDINGS.md](docs/FINDINGS.md).
- Using a consumer subscription to back third-party agent frameworks may be a
  grey area under provider terms of service; review your plan's terms before
  relying on this.

## Repository Layout

- `src/` — Rust gateway (`main.rs`, `session.rs`, `service.rs`,
  `src/providers/{claude,codex,agy}.rs`, `src/protocol/`)
- `app/` — macOS SwiftUI menu bar app
  (`app/Sources/LLMPipeBar/{App,Models,Controllers,Views}/`)
- `scripts/` — `build-app.sh` and `build-dmg.sh`
- `docs/` — [AUTH.md](docs/AUTH.md) and [FINDINGS.md](docs/FINDINGS.md)
- `llmpipectl` — source-build install/update/uninstall helper

## License

[MIT](LICENSE)
