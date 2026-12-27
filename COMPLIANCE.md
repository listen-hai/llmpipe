# Compliance & Usage Boundaries

This document explains how `llmpipe` v2 interacts with OpenAI Codex, Anthropic Claude Code, and Google Antigravity, and the boundaries operators should hold. Not legal advice — provider terms evolve and enforcement criteria are not published.

## Architectural Principles in v2

1. **Official binaries and SDKs only — zero monkey-patching, zero credential scraping.**
   - **Codex:** Communicates with the unmodified official `codex` binary via `codex app-server` JSON-RPC (`isolatedDynamicTools`, `dynamicTools`, `thread/inject_items`, `turn/start`).
   - **Claude:** Uses the official `@anthropic-ai/claude-agent-sdk` driving the unmodified `claude` binary.
   - **Antigravity (`agy`):** Uses the official `@agentclientprotocol/sdk` driving the unmodified `agy acp` binary.
   - `llmpipe` **never** reads, extracts, forwards, or stores OAuth tokens, cookies, or refresh tokens from any provider. Each official CLI uses its own existing local login.

2. **Antigravity (`agy`) is strictly Mode B (Native Agent) — never Mode A.**
   - Google Antigravity terms prohibit repurposing personal Google AI Pro/Ultra subscriptions as a generic raw-model OpenAI proxy.
   - `llmpipe` intentionally disables `agy` on Mode A (`/v1/chat/completions`, `/v1/responses`) and exposes `agy` exclusively through its official Agent Client Protocol (`agy acp`) as a native coding agent in Mode B (`/mcp` & `/v1/agents/run`).
   - If you need raw Gemini model completions, use the official Gemini API (`GEMINI_API_KEY`) or Vertex AI directly.

3. **Single-operator local loopback only.**
   - Binds strictly to `127.0.0.1` with Host and Origin CSRF validation and `Content-Type: application/json` enforcement.
   - Concurrency is capped (`maxConcurrentRunning=4` default) to reflect ordinary single-person interactive use.
   - Mode B endpoints (`/mcp`, `/v1/agents/*`) always require Bearer token authentication (`~/.llmpipe/agent-token`, mode `0600`, or `LLMPIPE_TOKEN`) and explicit workspace allowlisting (`LLMPIPE_ALLOWED_WORKSPACES`).
   - Unsandboxed `permission_mode="yolo"` is disabled by default and requires explicit opt-in (`LLMPIPE_ALLOW_YOLO=1` or `allowYolo: true` in `~/.llmpipe/config.json`).

## Boundaries to Hold

1. **Never expose `llmpipe` on `0.0.0.0`, a LAN interface, or a public tunnel.** Serving other users' traffic violates consumer subscription terms across all three providers.
2. **Keep concurrency low.** Treat `llmpipe` as a personal local bridge for one operator, not a high-throughput batch worker.
3. **Monitor quotas and overage signals.** Use `GET /v1/quotas`, `llmpipe tui`, or the `x-llmpipe-overage` response header to watch rolling 5-hour / weekly utilization and verify requests stay within ordinary plan usage.
4. **Optional Claude Mode A kill-switch.** If you prefer to use Claude strictly as a full native coding agent (Mode B only), set `LLMPIPE_DISABLE_CLAUDE_MODE_A=1` (or `claudeModeAEnabled: false` in `~/.llmpipe/config.json`).
