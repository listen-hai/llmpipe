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
`~/.claude/projects` are the index.

Measured over 4 turns of a 21K-token conversation: **$0.392 -> $0.031**. After
the first turn each turn writes ~72 tokens and reads back the whole history.

Resuming forks rather than continuing the parent, because two processes
resuming one session id interleave into a single transcript and get a synthetic
"Continue from where you left off." turn injected — silently, exit 0 both times.

## Run

```bash
cargo build --release && cp target/release/llmpipe ~/.local/bin/
llmpipe install     # register with launchd, start now and at login
llmpipe status
```

`install` `uninstall` `start` `stop` `restart` `status` `clean` `serve` — supervision,
restart-on-crash and logging are launchd's; these subcommands only write the
plist and call `launchctl`. `serve` runs in the foreground instead.

```bash
curl localhost:42069/v1/chat/completions -H 'content-type: application/json' \
  -d '{"model":"claude-sonnet-5","messages":[{"role":"user","content":"hi"}]}'
```

`install` carries LLMPIPE_TOKEN, LLMPIPE_MAX_CONCURRENT, LLMPIPE_CWD,
LLMPIPE_MODEL and LLMPIPE_TIMEOUT_SECS from the installing shell into the
plist, along with its PATH.

One request leaves one transcript, and they are the session index rather than
logs. Cold ones are swept at startup — past the cache TTL a transcript can no
longer earn a hit, so nothing resumable is touched. `LLMPIPE_KEEP_SESSIONS_SECS`
sets the cutoff (default 24h).

`status` also reports how long the CLI's OAuth is good for, read from the login
keychain — llmpipe never uses those values, the CLI holds and refreshes them
itself. `llmpipe clean` empties the log and does the same sweep on demand; `status`
reports the size of both. `uninstall` drops everything, since neither the log
nor the transcripts outlive the service.

macOS only — `install` writes a LaunchAgent. `serve` runs anywhere.

`LLMPIPE_PORT` (42069) · `LLMPIPE_MAX_CONCURRENT` (4) · `LLMPIPE_TOKEN` (bearer
auth, off by default) · `LLMPIPE_CWD` (`~/.llmpipe/cwd`)

## Design

Wrapped as a model, not an agent: `--tools ""` removes Claude Code's own tools
and a framing system prompt tells it it cannot execute anything. Either alone
fails — with tools removed but no framing, it hallucinates tool calls and
fabricates their output.

Tool calls come back as `<tool_call>{...}</tool_call>` sentinels and are parsed
into OpenAI `tool_calls` for the client to execute. Measurements and the
reasoning behind each choice are in FINDINGS.md.

## Known limits

- `temperature`, `top_p`, `max_tokens`, `stop`, `seed`, `n`, `logprobs` have no
  CLI equivalent and are ignored; `/v1/models` advertises only what works.
- Sentinel-parsed tool calls are less reliable than native function calling, and
  buffer until the closing tag, so a call does not stream incrementally.
- Text only — image parts are dropped.
- ~1.3s process floor per request; each `claude` is 200-400MB of node.
- The CLI is an unversioned contract (`--restricted` already diverges from its
  own docs). Verified against 2.1.259; all CLI contact is in `src/cli.rs`.
- Using a subscription to back third-party agent frameworks is a grey area under
  Anthropic's consumer terms. Read them before relying on this.

## Layout

`cli.rs` the only module touching the binary · `transcript.rs` messages -> prompt
· `sentinel.rs` incremental tool_call parser · `openai.rs` protocol surface
