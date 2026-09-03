# Backend evaluation

What a CLI must provide to sit behind llmpipe's OpenAI-compatible surface, and
how far `codex` and `agy` get. `claude` is the reference: everything in the
Requirement column is something it does, measured.

**Status: parked.** Neither backend is implemented and neither is being worked
on. `claude` is the only shipped path. This file is the record of what an
implementation would face if either is picked up later — the measurements are
real, so a future attempt starts from evidence rather than from scratch.

Before writing any code for these, the one open question is requirement 5 for
codex: whether `codex exec` draws on a ChatGPT subscription or on API credits.
That decides whether it is worth building at all, and it is a half-hour test.

## The five requirements

A backend is usable if it can do all of 1-3. Items 4-5 decide whether it is
worth using rather than the API directly.

| # | Requirement | Why it is load-bearing |
|---|---|---|
| 1 | **Suppress the agent** | The CLI must stop executing tools locally and return text. Without it the gateway is not a model — the client's tool loop never gets a turn. |
| 2 | **Replace the persona** | With tools removed but the agent identity intact, `claude` hallucinated tool calls and fabricated their output. Capability removal alone is not enough. |
| 3 | **Emit tool calls, then stop** | The model must produce a call and yield, never invent the result. Multi-turn requires it to accept a returned result as fact. |
| 4 | **Reuse sessions for cache** | Stateless replay rewrites the whole prefix every turn. On `claude` this is the difference between $0.392 and $0.031 over four turns. |
| 5 | **Bill to the subscription** | The entire economic case. If a backend spends API credits, use the API. |

## `claude` — the reference implementation

| # | How | Measured |
|---|---|---|
| 1 | `--tools ""` | `--restricted` is NOT enough; Bash and WebFetch survive it |
| 2 | `--system-prompt` (replaces, ~6600 tokens of persona) | With framing: "I don't have access to tools..."; without: fabricated `HELLO` output |
| 3 | `<tool_call>{...}</tool_call>` sentinel | 8 cases + real hermes loops; 12-call loop all correct |
| 4 | `--resume <parent> --fork-session --session-id <prefix hash>` | 4 turns $0.392 → $0.031; concurrent forks each hit cache, parent uncontaminated |
| 5 | Real binary, real identity | session window 61% → 63% over 238k tokens |

Fixed overhead after framing: **664 tokens**.

## `codex` — meets requirements 1-4, measured

```
codex exec --json --ignore-user-config --skip-git-repo-check \
  --disable shell_tool --disable unified_exec \
  -c model_instructions_file=<framing.md>              # prompt on stdin
```

NDJSON: `thread.started` -> `turn.started` -> `item.completed` (`item.type`
`agent_message`, text in `.text`) -> `turn.completed` (usage).

| # | result |
|---|---|
| 1 suppress the agent | **yes**. Default runs the command — the stream carries `command_execution` items and the reply is the real `AGENT_TEST`. `--disable shell_tool --disable unified_exec` removes it: no `command_execution`, and the model says it could not execute. |
| 2 replace the persona | **yes**, `-c model_instructions_file=<path>` replaces rather than appends: 27,501 -> 9,711 input tokens. Needed — with tools removed but the persona intact it still fabricated the output ("would print exactly: AGENT_TEST"). |
| 3 sentinel, then stop | **yes**. Emitted `<tool_call>{"name":"get_weather","arguments":{"city":"Osaka"}}</tool_call>` and nothing else. |
| 4 session reuse | **yes**. `codex exec resume <thread_id>` recalled across processes with `cached_input_tokens: 9472 / 9685` — a 98% hit. |

### The trimming trade

Replacing the persona costs the shared cache. Measured, twice each:

| config | raw input | cached | effective (uncached + cached x 0.1) |
|---|---|---|---|
| default persona | 27,501 | 13,056 | 15,751 |
| trimmed + replaced | 9,711 | **0** | **9,711** |

The default prefix is kept warm globally; a custom one is not, and re-running
the trimmed config gives `cached_input_tokens: 0` again. An earlier note
claimed this made trimming net *more* expensive — it does not: 9,711 beats
15,751. But the gap is much smaller than the raw token drop suggests, and
resume is what recovers the cache, not trimming.

## `agy` — meets 1-3, fails 4

```
agy --output-format json --disable-slash-commands --agent=<name> -p='<prompt>'
```

Go-style flags: the prompt attaches to `-p` with `=`, every other flag precedes
it. `echo p | agy -p --output-format json` parses `--output-format` as `-p`'s
value. Returns one JSON object, not a stream: `{conversation_id, status,
response, usage{input_tokens, output_tokens, thinking_tokens, cache_read_tokens}}`.

| # | result |
|---|---|
| 1 suppress the agent | **already suppressed**. Even with no custom agent it answered "I cannot run shell commands because I do not have access to a terminal" — no fabrication, unlike codex. |
| 2 replace the persona | **partly**. A custom agent's markdown body is the framing: 15,286 -> 4,057 input tokens (-73%) and the behaviour is right. Whether the Google persona is fully gone or merely outweighed is unverified. |
| 3 sentinel, then stop | **yes**, and it survives trimming: emitted the call and stopped at 4,170 input tokens. |
| 4 session reuse | **no cache**. `--conversation <id>` recalls correctly across processes, but `cache_read_tokens` stayed **0** and input grew 4,170 -> 8,424 as history accumulated. Resume buys memory, not cost. |

The agent file, at `~/.gemini/config/agents/<name>.md`:

```
---
name: lpmodel
description: Plain text model with no tools, for gateway use
tools: []
mainAgent: true
subagent: false
---

You are a model served over an OpenAI-compatible API. You are NOT an agent...
```

### Thinking tokens are the hidden cost

Every reply carries a large reasoning tail: 4,834 output tokens of which
**4,812 were thinking**, for a one-sentence answer. Even trimmed it was 1,257 /
1,230. Whether `--effort low` reduces it is untested.

## Where each lands

| | claude | codex | agy |
|---|---|---|---|
| 1 suppress agent | `--tools ""` | `--disable shell_tool` | default |
| 2 replace persona | `--system-prompt` | `model_instructions_file` | agent body, partly |
| 3 sentinel + stop | yes | yes | yes |
| 4 session cache | yes, 4 turns $0.392 -> $0.031 | yes, 98% hit on resume | **no, cache always 0** |
| 5 subscription | verified, 61% -> 63% | untested | untested |
| framed overhead | **664** | 9,711 | 4,057 |

**codex is implementable.** All four mechanical requirements hold, and resume
recovers the cache that replacing the persona costs. The open question is
requirement 5 — whether `codex exec` draws on a ChatGPT subscription or on API
credits. That decides whether it is worth building, not whether it can be built.

**agy is implementable but has no cost story.** It clears 1-3 more easily than
codex, and its framed overhead is the lower of the two, but `cache_read_tokens`
never left 0 and the reasoning tail is large. Without session caching every turn
of a long conversation pays full price for the whole history — the O(n^2) shape
the claude backend exists to avoid.

Neither is written. This records what an implementation would face.
