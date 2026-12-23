# Auth

How the spawned `claude` authenticates, and why it no longer shares the
user's login. Diagnosed 2026-09-04 on macOS, Claude Code 2.1.260.

## Two kinds of credential

`/login` stores a pair in the login keychain (`Claude Code-credentials`):

- an **access token**, sent on every request, good for 8 hours (read from the
  keychain entry's `expiresAt`);
- a **refresh token**, exchanged for a new pair when the access token lapses.
  It is single-use: each refresh issues a new pair and voids the old refresh
  token. (Stated in Hermes' `anthropic_credentials.py`; not verified against the
  server, which would cost a token.)

So a login is not a value but a chain: every 8 hours someone has to spend the
current refresh token, and anyone holding an older one gets `invalid_grant`,
shown as `Login expired · Please run /login`. Claude Code serialises its own
processes on `.oauth_refresh.lock`, re-reads the store after taking the lock,
and skips rather than forces a refresh on lock timeout (strings in the 2.1.260
binary). Any number of `claude` processes from one binary and one store form
one chain.

`claude setup-token` issues a different thing: a long-lived access token
(about a year) with no refresh token, scoped to inference only. Handed to the
CLI as `CLAUDE_CODE_OAUTH_TOKEN`, it bypasses the keychain entirely: no read,
no refresh, no write. It is still the subscription — same account, same quota,
same billing as `/login` — it just does not rotate.

## What llmpipe does

Every spawned `claude` gets `CLAUDE_CONFIG_DIR=~/.llmpipe/claude` (`src/providers/claude.rs`),
which moves its transcripts, `.claude.json`, and the keychain entry it would
derive from that path out of `~/.claude`. `install` carries
`CLAUDE_CODE_OAUTH_TOKEN` into the plist (`service.rs`), and the child inherits
it, and `install` refuses to register without it. Result: the daemon's
processes are outside the user's refresh chain in both directions. `status`
reports whether the plist carries the token; `serve` reports its own
environment.

Verified: a request through the new binary with no token fails with an HTTP
502 carrying `Not logged in`, writes its transcript under
`~/.llmpipe/claude/projects/`, and touches nothing in `~/.claude`.

## Shared login vs static token

| | children share `/login` | `CLAUDE_CODE_OAUTH_TOKEN` |
| --- | --- | --- |
| relation to the chain | participants; any of them may be the one refreshing | outside it |
| interactive `claude` | coupled: a fault on either side logs out the other | independent |
| failure modes | keychain write fails → plaintext fallback → split chain; a third party refreshes; version skew | token expiry or revocation |
| upkeep | none | re-run `setup-token` + `install` yearly |
| exposure | keychain | plaintext in the plist, readable by the user's account |
| scope | full | inference only, all llmpipe needs |
| quota | shared | shared; not a second pool |

The one real cost is the plaintext token in
`~/Library/LaunchAgents/dev.llmpipe.gateway.plist`. It is the same trust level
as `LLMPIPE_TOKEN` there: anyone running as your user already can. The CLI
cannot list or revoke a minted token (`setup-token` only mints; requests for a
revoke subcommand were closed "not planned"), and `/logout` does not touch it,
since it was never stored. Removing it from the plist (`uninstall`, or
`install` without the variable) only removes the local copy. Server-side
revocation is claude.ai → Settings → Claude Code, one "revoke" per
authorization; users report it does not always take effect immediately.
Rotation is `claude setup-token` again followed by `./llmpipectl install`.

## The incident that motivated this

Symptom: the interactive CLI needed `/login` roughly daily; the Hermes gateway
log showed llmpipe's children failing with `OAuth session expired and could not
be refreshed` twice ~7h apart, matching an 8h access token on a dead chain.
Both `~/.claude/.credentials.json` and the keychain entry existed, holding two
different pairs issued minutes apart: two chains where there should be one.

Ruled out: version skew (the LaunchAgent and the shell resolve the same
`~/.local/bin/claude`), and llmpipe's concurrency on its own (lock-serialised,
see above). Not identified: who wrote the file. Candidates are a `claude`
whose keychain write failed and fell back to the file, or an external tool
that reads the keychain, refreshes, and writes only the file. Hermes has such
a path, but in this deployment (`provider: custom` → llmpipe) every one of its
refresh triggers is gated on `provider == "anthropic"`, so it is unproven.

Isolation was chosen because it covers both hypotheses: whoever splits the
chain, llmpipe is no longer on it.

## Checks

```bash
llmpipe status                     # auth: static token in plist / NONE
ls ~/.claude/.credentials.json     # on macOS, existing at all means something fell back to the file
ls ~/.llmpipe/claude/projects      # where the daemon's transcripts now live
```
