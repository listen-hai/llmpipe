import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, saveUserConfig } from '../src/config.js';
import { createGatewayRuntime } from '../src/http/server.js';
import { GatewayError, type ModelTurnEvent } from '../src/types.js';

describe('HTTP gateway security, CSRF, fallback, and admin routes', () => {
  it('blocks DNS rebinding, CSRF Origin, text/plain POSTs, and requires Mode B auth (P0-1)', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'llmpipe-http-test-'));
    try {
      const cfg = loadConfig({
        HOME: os.homedir(),
        LLMPIPE_HOME: tmpHome,
        LLMPIPE_SKIP_CLAUDE: '1',
        LLMPIPE_SKIP_CODEX: '1',
        LLMPIPE_SKIP_AGY: '1',
        LLMPIPE_SKIP_OPENCODE: '1',
        LLMPIPE_ALLOWED_WORKSPACES: tmpHome,
      });
      const rt = createGatewayRuntime(cfg);

      // healthz works on loopback
      const hz = await rt.app.request('/healthz', { headers: { host: '127.0.0.1:42069' } });
      expect(hz.status).toBe(200);

      // Non-loopback Host is rejected with 403
      const badHost = await rt.app.request('/healthz', { headers: { host: 'evil.attacker.com:42069' } });
      expect(badHost.status).toBe(403);

      // P0-1 regression: Browser CSRF with Origin: https://evil.example is rejected with 403
      const csrfOrigin = await rt.app.request('/v1/agents/run', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:42069',
          origin: 'https://evil.example',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ backend: 'codex', cwd: tmpHome, prompt: 'rm -rf' }),
      });
      expect(csrfOrigin.status).toBe(403);

      // P0-1 regression: Origin: null is rejected with 403
      const nullOrigin = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:42069',
          origin: 'null',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(nullOrigin.status).toBe(403);

      // P0-1 regression: text/plain simple request is rejected with 415
      const textPlain = await rt.app.request('/v1/agents/run', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:42069',
          'content-type': 'text/plain',
        },
        body: JSON.stringify({ backend: 'codex', cwd: tmpHome, prompt: 'hi' }),
      });
      expect(textPlain.status).toBe(415);

      // P0-1 regression: Mode B requires auto-generated Bearer token even when LLMPIPE_TOKEN is unset
      const noAgentToken = await rt.app.request('/v1/agents/run', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:42069',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ backend: 'codex', cwd: tmpHome, prompt: 'hi' }),
      });
      expect(noAgentToken.status).toBe(401);
      expect(cfg.agentToken).toBeTruthy();

      // Malformed OpenAI payload returns 400 (not 500)
      const malformed = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { host: '127.0.0.1:42069', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 123, messages: [{ role: 'bogus' }] }),
      });
      expect(malformed.status).toBe(400);

      // Unsupported response_format returns explicit 400 (P1 #19)
      const badRespFmt = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { host: '127.0.0.1:42069', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          messages: [{ role: 'user', content: 'hi' }],
          response_format: { type: 'json_object' },
        }),
      });
      expect(badRespFmt.status).toBe(400);

      // permission_mode='yolo' MUST be rejected with 403 unless LLMPIPE_ALLOW_YOLO=1
      const yoloDenied = await rt.app.request('/v1/agents/run', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:42069',
          'content-type': 'application/json',
          authorization: `Bearer ${cfg.agentToken}`,
        },
        body: JSON.stringify({ backend: 'codex', cwd: tmpHome, prompt: 'hi', permission_mode: 'yolo' }),
      });
      expect(yoloDenied.status).toBe(403);
      const yoloBody = (await yoloDenied.json()) as { error: { code: string } };
      expect(yoloBody.error.code).toBe('yolo_disabled');

      // /status exposes allow_yolo=false and mcp_tool_prefix='mcp__llmpipe__'
      const statusRes = await rt.app.request('/status', { headers: { host: '127.0.0.1:42069' } });
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as { allow_yolo: boolean; mcp_tool_prefix: string };
      expect(statusJson.allow_yolo).toBe(false);
      expect(statusJson.mcp_tool_prefix).toBe('mcp__llmpipe__');

      await rt.shutdown();
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('returns clean non-200 on pre-content streaming errors and preserves sticky tool owner on Step 2', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'llmpipe-stream-test-'));
    try {
      const cfg = loadConfig({
        HOME: os.homedir(),
        LLMPIPE_HOME: tmpHome,
        LLMPIPE_SKIP_CLAUDE: '1',
        LLMPIPE_SKIP_CODEX: '1',
        LLMPIPE_SKIP_AGY: '1',
        LLMPIPE_SKIP_OPENCODE: '1',
      });
      const rt = createGatewayRuntime(cfg);

      // Mock Claude failing with 429 before emitting content -> MUST return HTTP 429 JSON (not 200 SSE)
      rt.claude.runModelTurn = async (_model, _req, onEvent) => {
        onEvent({
          type: 'error',
          code: 'rate_limit_exceeded',
          status: 429,
          message: 'Claude rate limited',
          retryable: true,
        });
        await new Promise((r) => setTimeout(r, 15));
        throw new GatewayError(429, 'rate_limit_exceeded', 'Claude rate limited', true);
      };

      const errRes = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { host: '127.0.0.1:42069', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude/sonnet',
          stream: true,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(errRes.status).toBe(429);

      // Mock Codex returning a tool call on Step 1, then verifying sticky ownership on Step 2
      const codexSeenModels: string[] = [];
      rt.codex.runModelTurn = async (model, _req, onEvent: (ev: ModelTurnEvent) => void) => {
        codexSeenModels.push(model);
        onEvent({ type: 'meta', sessionMode: 'live' });
        if (codexSeenModels.length === 1) {
          rt.ledger.registerPendingToolCalls({
            backend: 'codex',
            model,
            sessionKey: 'th_fake',
            callIds: ['call_sticky_1'],
          });
          onEvent({
            type: 'tool_calls',
            calls: [{ id: 'call_sticky_1', type: 'function', function: { name: 'ping', arguments: '{}' } }],
          });
          onEvent({ type: 'done', finishReason: 'tool_calls' });
          return { sessionMode: 'live' };
        }
        onEvent({ type: 'text_delta', text: 'Sticky tool continuation ok!' });
        onEvent({ type: 'done', finishReason: 'stop' });
        return { sessionMode: 'live' };
      };

      const r1 = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { host: '127.0.0.1:42069', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          stream: true,
          messages: [{ role: 'user', content: 'run ping' }],
          tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object', properties: {} } } }],
        }),
      });
      expect(r1.status).toBe(200);
      expect(r1.headers.get('x-llmpipe-backend')).toBe('codex');
      const sse1 = await r1.text();
      expect(sse1).toContain('call_sticky_1');
      expect(sse1).toContain('[DONE]');

      // Step 2: tool owner stays sticky to codex/gpt-6.2-sol even if caller passes another model string
      const r2 = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { host: '127.0.0.1:42069', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude/sonnet',
          messages: [
            { role: 'user', content: 'run ping' },
            {
              role: 'assistant',
              tool_calls: [{ id: 'call_sticky_1', type: 'function', function: { name: 'ping', arguments: '{}' } }],
            },
            { role: 'tool', tool_call_id: 'call_sticky_1', content: '{"ok":true}' },
          ],
          tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object', properties: {} } } }],
        }),
      });
      expect(r2.status).toBe(200);
      expect(r2.headers.get('x-llmpipe-backend')).toBe('codex');
      expect(r2.headers.get('x-llmpipe-model')).toBe('gpt-6.2-sol');
      expect(codexSeenModels).toEqual(['gpt-6.2-sol', 'gpt-6.2-sol']);

      await rt.shutdown();
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('enforces disabledBackends hot-reload across Model API, Responses API, Coding Agent, /v1/models, and /status', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'llmpipe-disable-test-'));
    try {
      saveUserConfig(tmpHome, {
        allowedWorkspaces: [tmpHome],
        disabledBackends: ['codex'],
      });
      const cfg = loadConfig({
        HOME: os.homedir(),
        LLMPIPE_HOME: tmpHome,
        LLMPIPE_SKIP_CLAUDE: '1',
        LLMPIPE_SKIP_CODEX: '1',
        LLMPIPE_SKIP_AGY: '1',
        LLMPIPE_SKIP_OPENCODE: '1',
        LLMPIPE_SKIP_GROK: '1',
      });
      const rt = createGatewayRuntime(cfg);

      // Stub models & runModelTurn on codex and claude
      rt.codex.getModels = () => [
        { id: 'codex/gpt-6.2-sol', backend: 'codex', rawModel: 'gpt-6.2-sol', ownedBy: 'openai', modes: ['model', 'agent'] },
      ];
      rt.claude.getModels = () => [
        { id: 'claude/sonnet', backend: 'claude', rawModel: 'sonnet', ownedBy: 'anthropic', modes: ['model', 'agent'] },
      ];
      rt.codex.runModelTurn = async (_m, _req, onEvent: (ev: ModelTurnEvent) => void) => {
        onEvent({ type: 'meta', sessionMode: 'live' });
        onEvent({ type: 'text_delta', text: 'codex-ok' });
        onEvent({ type: 'done', finishReason: 'stop' });
        return { sessionMode: 'live' };
      };

      // 1. /v1/models hides disabled codex, keeps claude
      const models1 = await rt.app.request('/v1/models', { headers: { host: '127.0.0.1:42069' } });
      expect(models1.status).toBe(200);
      const models1Json = (await models1.json()) as { data: Array<{ id: string }> };
      expect(models1Json.data.map((m) => m.id)).toEqual(['claude/sonnet']);

      // 2. /status reports codex disabled: true, disabled_backends: ['codex'], and empty codex backend_models
      const st1 = await rt.app.request('/status', { headers: { host: '127.0.0.1:42069' } });
      const st1Json = (await st1.json()) as {
        disabled_backends: string[];
        disabled_backends_from_env: boolean;
        backend_models: { codex: string[]; claude: string[] };
        backends: { codex: { disabled?: boolean; modeAEnabled: boolean; modeBEnabled: boolean } };
      };
      expect(st1Json.disabled_backends).toEqual(['codex']);
      expect(st1Json.disabled_backends_from_env).toBe(false);
      expect(st1Json.backend_models.codex).toEqual([]);
      expect(st1Json.backend_models.claude).toEqual(['claude/sonnet']);
      expect(st1Json.backends.codex.disabled).toBe(true);
      expect(st1Json.backends.codex.modeAEnabled).toBe(false);
      expect(st1Json.backends.codex.modeBEnabled).toBe(false);

      // R11 P2-1: MCP gateway_quotas reflects disabled_backends and disabled flag
      const mcpQuotas = (await rt.agents.getQuotaSnapshot(false)) as {
        disabled_backends: string[];
        quotas: { codex: { disabled: boolean }; claude: { disabled: boolean } };
      };
      expect(mcpQuotas.disabled_backends).toEqual(['codex']);
      expect(mcpQuotas.quotas.codex.disabled).toBe(true);
      expect(mcpQuotas.quotas.claude.disabled).toBe(false);

      // 3. /v1/chat/completions (non-streaming & streaming) rejects codex with 403 backend_disabled
      const chatDenied = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { host: '127.0.0.1:42069', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(chatDenied.status).toBe(403);
      const chatDeniedJson = (await chatDenied.json()) as { error: { code: string } };
      expect(chatDeniedJson.error.code).toBe('backend_disabled');

      const streamDenied = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { host: '127.0.0.1:42069', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(streamDenied.status).toBe(403);

      // 4. /v1/responses rejects codex with 403 backend_disabled
      const respDenied = await rt.app.request('/v1/responses', {
        method: 'POST',
        headers: { host: '127.0.0.1:42069', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'hi' }),
      });
      expect(respDenied.status).toBe(403);
      const respDeniedJson = (await respDenied.json()) as { error: { code: string } };
      expect(respDeniedJson.error.code).toBe('backend_disabled');

      // 5. /v1/agents/run & agent_start reject codex with 403 backend_disabled
      const agentDenied = await rt.app.request('/v1/agents/run', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:42069',
          'content-type': 'application/json',
          authorization: `Bearer ${cfg.agentToken}`,
        },
        body: JSON.stringify({ backend: 'codex', cwd: tmpHome, prompt: 'hi' }),
      });
      expect(agentDenied.status).toBe(403);
      const agentDeniedJson = (await agentDenied.json()) as { error: { code: string } };
      expect(agentDeniedJson.error.code).toBe('backend_disabled');

      expect(() =>
        rt.agents.startBackground({ backend: 'codex', cwd: tmpHome, prompt: 'hi', permissionMode: 'read-only' }),
      ).toThrow(/disabled/);

      // 6. R11 P1-3: Calling /v1/models FIRST after config.json hot-change STILL notifies SSE status subscribers once!
      let statusEvents = 0;
      const unsub = rt.telemetry.subscribe((ev) => {
        if (ev.type === 'status') statusEvents += 1;
      });
      saveUserConfig(tmpHome, {
        allowedWorkspaces: [tmpHome],
        disabledBackends: [],
      });

      const models2 = await rt.app.request('/v1/models', { headers: { host: '127.0.0.1:42069' } });
      const models2Json = (await models2.json()) as { data: Array<{ id: string }> };
      expect(models2Json.data.map((m) => m.id)).toEqual(['claude/sonnet', 'codex/gpt-6.2-sol']);
      await rt.app.request('/status', { headers: { host: '127.0.0.1:42069' } });
      unsub();
      expect(statusEvents).toBe(1);

      // 7. Works immediately with Idempotency-Key + previous_response_id; disabling again blocks BOTH replay & continuation!
      const chatOk = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:42069',
          'content-type': 'application/json',
          'idempotency-key': 'idem-disable-check',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(chatOk.status).toBe(200);
      const chatOkJson = (await chatOk.json()) as { choices: Array<{ message: { content: string } }> };
      expect(chatOkJson.choices[0]?.message.content).toBe('codex-ok');

      const respOk = await rt.app.request('/v1/responses', {
        method: 'POST',
        headers: { host: '127.0.0.1:42069', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', input: 'hi' }),
      });
      expect(respOk.status).toBe(200);
      const respOkJson = (await respOk.json()) as { id: string };

      // Re-disable codex -> R11 P2-2 idempotency replay AND previous_response_id MUST both return 403!
      saveUserConfig(tmpHome, {
        allowedWorkspaces: [tmpHome],
        disabledBackends: ['codex'],
      });
      const replayDenied = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:42069',
          'content-type': 'application/json',
          'idempotency-key': 'idem-disable-check',
        },
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(replayDenied.status).toBe(403);

      const prevRespDenied = await rt.app.request('/v1/responses', {
        method: 'POST',
        headers: { host: '127.0.0.1:42069', 'content-type': 'application/json' },
        body: JSON.stringify({ previous_response_id: respOkJson.id, input: 'follow up' }),
      });
      expect(prevRespDenied.status).toBe(403);

      await rt.shutdown();
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('lazily probes a startup-disabled backend upon re-enable even during an active refresh (R11 P1-4)', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'llmpipe-lazyprobe-'));
    try {
      saveUserConfig(tmpHome, { disabledBackends: ['codex', 'grok'] });
      const cfg = loadConfig({
        HOME: os.homedir(),
        LLMPIPE_HOME: tmpHome,
        LLMPIPE_SKIP_CLAUDE: '1',
        LLMPIPE_SKIP_AGY: '1',
        LLMPIPE_SKIP_OPENCODE: '1',
      });
      const rt = createGatewayRuntime(cfg);

      const probed: string[] = [];
      let releaseFirstProbe!: () => void;
      const firstProbeGate = new Promise<void>((r) => {
        releaseFirstProbe = r;
      });
      rt.codex.probe = async () => {
        probed.push('codex');
        await firstProbeGate;
      };
      rt.grok.probe = async () => {
        probed.push('grok');
      };

      // Startup probeAll skips both disabled backends
      await rt.probeAll();
      expect(probed).toEqual([]);

      // Re-enable codex -> triggers lazy probe (blocks on firstProbeGate)
      saveUserConfig(tmpHome, { disabledBackends: ['grok'] });
      rt.syncPolicy();
      expect(probed).toEqual(['codex']);

      // While codex probe is STILL in flight, re-enable grok -> queued via pendingLazyProbe!
      saveUserConfig(tmpHome, { disabledBackends: [] });
      rt.syncPolicy();
      releaseFirstProbe();
      await new Promise((r) => setTimeout(r, 30));
      expect(probed).toEqual(['codex', 'grok']);

      await rt.shutdown();
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('POST /status/refresh re-probes providers installed or logged in after startup', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'llmpipe-post-login-'));
    try {
      const cfg = loadConfig({
        HOME: os.homedir(),
        LLMPIPE_HOME: tmpHome,
        LLMPIPE_SKIP_CLAUDE: '1',
        LLMPIPE_SKIP_AGY: '1',
        LLMPIPE_SKIP_OPENCODE: '1',
        LLMPIPE_SKIP_GROK: '1',
      });
      // Pretend codex was missing / logged out at startup
      cfg.codexBin = null;
      const rt = createGatewayRuntime(cfg);

      let installed = false;
      let loggedIn = false;
      let probeCount = 0;
      rt.codex.getStatus = () => ({
        backend: 'codex',
        installed,
        version: installed ? 'codex-cli 0.180.0' : null,
        loggedIn,
        modeAEnabled: installed && loggedIn,
        modeBEnabled: installed && loggedIn,
        running: 0,
        suspended: 0,
        modelsCount: installed && loggedIn ? 1 : 0,
        quota: null,
      });
      rt.codex.probe = async () => {
        probeCount += 1;
        if (probeCount >= 2) {
          installed = true;
          loggedIn = true;
        }
      };

      // Startup probeAll sees missing/unauthenticated codex
      await rt.probeAll();
      expect(probeCount).toBe(1);
      expect(rt.codex.getStatus().installed).toBe(false);

      // User later installs & logs in, then triggers POST /status/refresh -> re-probes and becomes available!
      const res = await rt.app.request('/status/refresh', {
        method: 'POST',
        headers: { host: '127.0.0.1:42069' },
      });
      expect(res.status).toBe(200);
      expect(probeCount).toBe(2);
      const body = (await res.json()) as {
        backends: { codex: { installed: boolean; loggedIn: boolean; modeAEnabled: boolean; modeBEnabled: boolean } };
      };
      expect(body.backends.codex).toMatchObject({
        installed: true,
        loggedIn: true,
        modeAEnabled: true,
        modeBEnabled: true,
      });

      await rt.shutdown();
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
