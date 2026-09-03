# Backend evaluation

What a CLI must provide to sit behind llmpipe's OpenAI-compatible surface, and
how far `codex` and `agy` get. `claude` is the reference: everything in the
Requirement column is something it does, measured.

Nothing here is implemented for codex or agy — this is the record of what an
implementation would have to overcome.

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

## `codex` — measured so far

```
codex exec --json --ignore-user-config --skip-git-repo-check   # prompt on stdin
```

NDJSON: `thread.started` → `turn.started` → `item.completed` (`item.type`
`agent_message`, text in `.text`) → `turn.completed` (usage).

| | |
|---|---|
| baseline overhead | **13,795** input tokens (21× claude's) |
| cross-process cache | **11,136 `cached_input_tokens` on a fresh process** |
| result field | `item.agent_message.text` |

Open questions are the whole of requirements 1-5; a research pass is in flight.
One finding to verify carefully: trimming the prompt to ~4,360 tokens reportedly
drove `cached_input_tokens` to **0**, making the trimmed version net *more*
expensive — the default prefix appears to be shared and kept warm globally.
If true, minimizing tokens is the wrong objective here.

## `agy` — measured so far

```
agy --output-format json --disable-slash-commands -p='prompt'
```

Go-style flags: `-p` takes the prompt attached with `=`, and every other flag
must precede it. `echo p | agy -p --output-format json` is parsed as `-p` taking
`--output-format` as its value.

Returns a single JSON object, not a stream: `{conversation_id, status, response,
duration_seconds, num_turns, usage{input_tokens, output_tokens, thinking_tokens,
cache_read_tokens, total_tokens}}`.

| | |
|---|---|
| baseline overhead | **15,237** input tokens (23× claude's) |
| cache | `cache_read_tokens: 0` |
| result field | `response` |

Docs: https://antigravity.google/docs/cli/headless

Same open questions; research in flight. The one already-suspected blocker is
requirement 2: the built-in persona appears to be append-only, so the model may
keep identifying as a Google agent no matter what framing is added.

## Why the overhead gap matters

`claude` costs 664 tokens per request after framing because `--system-prompt`
replaces the persona outright. codex and agy start 20× higher. That is a fixed
tax on every request, and under stateless serving it is paid every turn. It
matters less if requirement 4 is achievable, since a cached prefix costs 0.1×.
