# llmpipe

Serves an OpenAI-compatible HTTP API backed by your already-authenticated
`claude` CLI. Local agent frameworks (Hermes, Pi, Antigravity) point at it and
get a plain model: text in, text or `tool_calls` out, executed by *them*.

**If you have an `ANTHROPIC_API_KEY`, don't use this.** Calling the API directly
is faster, cheaper per token, and semantically lossless. llmpipe exists for one
reason: spending a Claude Code subscription instead of paying per token again.

## Session reuse

A request whose prefix was served before resumes that session and sends only
the new messages; anything else replays in full. The session id IS the prefix
hash, so there is no table to keep in sync — the transcript files under
`~/.llmpipe/claude/projects` are the index.

Measured over 4 turns of a 21K-token conversation: **$0.392 -> $0.031**. After
the first turn each turn writes ~72 tokens and reads back the whole history.

Resuming forks rather than continuing the parent, because two processes
resuming one session id interleave into a single transcript and get a synthetic
"Continue from where you left off." turn injected — silently, exit 0 both times.

## Run

```bash
claude setup-token    # a long-lived subscription token for the daemon's own use
./llmpipectl install  # cargo install into ~/.local/bin, prompt for the token, register with launchd
llmpipe status
```

`./llmpipectl update` rebuilds and restarts; `./llmpipectl uninstall` is a
one-command full removal (unregisters the service, deletes all llmpipe-owned
state under `~/.llmpipe/` and `~/.gemini/config/agents/llmpipe.md`, and removes
the binary). Without the wrapper that is `cargo install --path . --root
~/.local` followed by `CLAUDE_CODE_OAUTH_TOKEN=<token> llmpipe install`.

The spawned `claude` runs with its own config dir, `~/.llmpipe/claude`, and
authenticates with that token. It never reads or refreshes the login in your
`~/.claude`: Anthropic's refresh tokens are single-use, so a daemon sharing your
interactive login would log it out (or be logged out by it) every 8 hours.
The token is subscription-scoped, not an API key — it bills the same plan as
`/login`, it just doesn't rotate. It is the daemon's only credential, so
`install` refuses to register without one. The mechanism and the incident
behind it are in AUTH.md.

Upgrading from a version that shared `~/.claude`: the old transcripts under
`~/.claude/projects/-…--llmpipe-cwd/` are no longer read or swept; delete that
directory yourself. The old plist has no token, so the first upgrade is
`./llmpipectl install`, not `update`.

`install` `uninstall` `start` `stop` `restart` `status` `clean` `reset` `serve` — supervision,
restart-on-crash and logging are launchd's; these subcommands only write the
plist and call `launchctl`. `serve` runs in the foreground instead.

```bash
curl localhost:42069/v1/chat/completions -H 'content-type: application/json' \
  -d '{"model":"claude-sonnet-5","messages":[{"role":"user","content":"hi"}]}'
```

`install` carries LLMPIPE_TOKEN, LLMPIPE_MAX_CONCURRENT, LLMPIPE_CWD,
LLMPIPE_MODEL, LLMPIPE_TIMEOUT_SECS, LLMPIPE_CODEX_HOME, LLMPIPE_AGY_PROJECT and
CLAUDE_CODE_OAUTH_TOKEN from the installing shell into the service unit, along
with its PATH. The unit — a
LaunchAgent plist at `~/Library/LaunchAgents/dev.llmpipe.gateway.plist` on
macOS, a systemd user unit at `~/.config/systemd/user/llmpipe.service` on
Linux — is what the supervisor reads to start the daemon, and it is the only
place the token lives, in plain text with mode 0600; keep it out of your shell
rc or it will also take over your interactive `claude`. `uninstall` deletes the
unit, which removes the local copy of the token and nothing more: the token
stays valid server-side for a year from minting. No CLI or API can revoke it;
that is claude.ai → Settings → Claude Code → revoke, and it is on you after
`uninstall`.

One request leaves one transcript, and they are the session index rather than
logs. Cold ones are swept at startup — past the cache TTL a transcript can no
longer earn a hit, so nothing resumable is touched. `LLMPIPE_KEEP_SESSIONS_SECS`
sets the cutoff (default 24h).

`status` also reports whether the plist carries the token; it cannot tell a
revoked one from a live one, only a request can. `llmpipe clean` empties the
log and does the same sweep on demand; `llmpipe reset` clears all session
transcripts (`~/.llmpipe/claude/projects`), codex rollouts
(`$CODEX_HOME/sessions`, never `~/.codex`), `~/.llmpipe/cwd`, and truncates the
log while keeping logins, the service unit, and `~/.local/bin/llmpipe` intact.
`GET /status` (loopback-only, same optional Bearer auth as `/v1/models`) returns
JSON with `port`, per-backend installation/login/concurrency usage, and
5h/weekly quota for `claude`, `codex`, and `agy`. `status` reports the size of
both log and transcripts. `uninstall` removes the log, `~/.llmpipe/claude`, the
isolated codex home (never `~/.codex`), `~/.llmpipe/cwd`,
`~/.gemini/config/agents/llmpipe.md`, and `~/.llmpipe` if empty, since nothing
in them outlives the service.

macOS and Linux — `install` writes a LaunchAgent or a systemd user unit and
enables it. On Linux, user units stop at logout unless you run
`loginctl enable-linger $USER`. `serve` runs anywhere.

`LLMPIPE_PORT` (42069) · `LLMPIPE_MAX_CONCURRENT` (4, enforced per backend so a
busy or wedged backend cannot starve the others) · `LLMPIPE_TOKEN` (bearer
auth, off by default) · `LLMPIPE_CWD` (`~/.llmpipe/cwd`) · `LLMPIPE_MODEL`
(`sonnet`, used when a request names no model) · `LLMPIPE_CODEX_HOME`
(`~/.llmpipe/codex`, isolated `CODEX_HOME` for `codex/` models) ·
`LLMPIPE_AGY_PROJECT` (`llmpipe`, `--project` name isolating `agy/` conversations)

`LLMPIPE_CWD` is the spawned CLI's working directory, and it stays empty: nothing
is ever written there. It exists for two properties. Fixed, because the CLI
buckets transcripts by working directory and session resume only looks in that
one bucket. Empty, because the CLI reads the working directory as a project —
CLAUDE.md, `.claude/`, git state, the tree — and all of it would enter the
model's context. Your home or the config dir would both be scanned; a dedicated
empty directory scans to nothing. Point it elsewhere if you like, but at
another empty directory.

## Design

Wrapped as a model, not an agent: `--tools ""` removes Claude Code's own tools
and a framing system prompt tells it it cannot execute anything. Either alone
fails — with tools removed but no framing, it hallucinates tool calls and
fabricates their output.

`codex/<model>` runs `codex exec --json` the same way: `-c
model_instructions_file` replaces its persona with the same framing, `-c
model_catalog_json` loads a trimmed catalog generated from `codex debug models`
with built-in tool metadata stripped, `-c approval_policy="never"` silences
non-interactive approval warnings, its tool and agent features are `--disable`d,
and the sandbox is read-only. The hard
guarantee is the parser, not the flags: any stream item other than
`agent_message`, `reasoning` or `error` (a `command_execution`, `file_change`,
`web_search`, ...) kills codex's whole process group, so a command it already
launched dies with it, and fails the request with
`agent_action_refused`. Each CLI's output is reduced to one event type
(`backend::Out`), so streaming, tool-call parsing, usage and errors are shared.

`agy/<model>` runs `agy --output-format stream-json --disable-slash-commands
--project <LLMPIPE_AGY_PROJECT>` (default `llmpipe`) with a dedicated no-tool
agent definition written at startup (`~/.gemini/config/agents/llmpipe.md`,
`tools: []`, `commandExecutionPolicy: off`) carrying the same framing prompt. As
with codex, the parser is fail-closed: any `step_update` outside `user_input`,
`system_message`, `agent_response` or `thinking` — or any unexpected top-level
event — kills the process group and fails the request with
`agent_action_refused`.

Both `codex/` and `agy/` reuse sessions in place via an in-memory prefix cache
(`ThreadCache`) with a concurrency conflict guard: if a matching thread or
conversation is already in flight, concurrent requests fall back to a fresh run
instead of interleaving into one session. Cold codex rollouts under
`$CODEX_HOME/sessions` are swept at startup using `LLMPIPE_KEEP_SESSIONS_SECS`.

Tool calls come back as `<tool_call>{...}</tool_call>` sentinels and are parsed
into OpenAI `tool_calls` for the client to execute. Measurements and the
reasoning behind each choice are in FINDINGS.md.

## Known limits

- `temperature`, `top_p`, `max_tokens`, `stop`, `seed`, `n`, `logprobs` have no
  CLI equivalent and are ignored; `/v1/models` advertises only what works.
- `reasoning_effort` (or OpenRouter-style `reasoning.effort`) accepts `low`,
  `medium`, `high`, `xhigh`, `max` on `claude` (forwarded to `--effort`),
  `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` on `codex`
  (forwarded to `-c model_reasoning_effort=...`), and `none`, `low`, `medium`,
  `high`, `xhigh`, `max` on `agy` (forwarded to `--effort`); any other value
  for the routed backend returns 400 (`invalid_reasoning_effort`).
- `/v1/models` is an advertisement, not a gate: a `model` it doesn't list is
  passed to the CLI unchanged (any alias it knows, any full model id), so a new
  model needs no change here. A name the CLI rejects comes back as an error
  rather than a silent fallback; an empty `model` means `LLMPIPE_MODEL`, or
  `sonnet` if that is unset.
- Sentinel-parsed tool calls are less reliable than native function calling, and
  buffer until the closing tag, so a call does not stream incrementally.
- Multimodal `messages[].content[]` inputs accept base64 `data:` URLs (20 MiB
  decoded cap): `image_url` (`image/png`, `image/jpeg`, `image/webp`,
  `image/gif`) is forwarded natively to `claude` (`--input-format stream-json`)
  and `codex` (per-request temp files via `-i`, cleaned up on drop), and
  rejected with 400 (`unsupported_modality`) on `agy`; `file` inlines UTF-8
  text files into `<file name="...">...</file>` on all backends, sends PDFs
  natively to `claude`, and extracts PDF text via `pdftotext` on `codex` and
  `agy`. Remote `http(s)://` media URLs, `input_audio`, `video_url`,
  `input_video`, and unknown part types return 400 (`unsupported_modality`)
  instead of being silently dropped.
- `codex/` runs with an isolated `CODEX_HOME` (`LLMPIPE_CODEX_HOME`, default
  `~/.llmpipe/codex`), separate from your interactive `~/.codex`; authenticate
  it with `CODEX_HOME="$HOME/.llmpipe/codex" codex login` (or your custom
  `LLMPIPE_CODEX_HOME` path). Session reuse is in-memory (`ThreadCache`) with
  cold rollouts swept at startup, on top of ~1.7K tokens of fixed overhead on
  `gpt-6.2-sol` (codex-cli 0.179.0, after `TRIM` and the trimmed model
  catalog). Both `codex` and `agy` are optional: if their startup `--version`
  probe fails, `codex/` or `agy/` models answer 501. Neither reports quota, so
  their responses carry no `x-llmpipe-quota`. Verified against codex-cli
  0.179.0; all codex contact is in `src/codex.rs` and all agy contact is in
  `src/agy.rs`.
- ~1.3s process floor per request; each `claude` is 200-400MB of node.
- The CLI is an unversioned contract (`--restricted` already diverges from its
  own docs). Verified against 2.1.259; all CLI contact is in `src/cli.rs`.
- Using a subscription to back third-party agent frameworks is a grey area under
  Anthropic's consumer terms. Read them before relying on this.

## Menu Bar App (macOS)

A lightweight native SwiftUI menu bar app (`LLMPipeBar.app`, macOS 13+) controls
the local gateway (start/stop/restart, port and environment settings, Launch at
Login, reset/uninstall) and displays live per-backend status and 5h/weekly
quotas for Claude, Codex, and Agy (Gemini).

```bash
./menubar/build-app.sh && open menubar/dist/LLMPipeBar.app
```

## Layout

`backend.rs` the `Out` event type every CLI reduces to · `cli.rs` / `codex.rs` / `agy.rs`
the only modules touching each binary · `transcript.rs` messages -> prompt
· `sentinel.rs` incremental tool_call parser · `openai.rs` protocol surface
