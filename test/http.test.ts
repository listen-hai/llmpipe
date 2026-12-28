import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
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

  it('isolates streaming fallback attempts and preserves fallback model on tool-loop Step 2 (P0-5 & P0-6)', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'llmpipe-fb-test-'));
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
      rt.routing.update({
        aliases: {},
        fallbacks: { 'claude/*': ['codex/gpt-6.2-sol'] },
      });

      // Mock Claude failing with 429 after emitting error event + async rejection (exact P0-5 trigger!)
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

      // Mock Codex succeeding with tool call on Step 1, then verifying model='gpt-6.2-sol' on Step 2 (P0-6!)
      const codexSeenModels: string[] = [];
      rt.codex.runModelTurn = async (model, _req, onEvent: (ev: ModelTurnEvent) => void) => {
        codexSeenModels.push(model);
        onEvent({ type: 'meta', sessionMode: 'live' });
        if (codexSeenModels.length === 1) {
          rt.ledger.registerPendingToolCalls({
            backend: 'codex',
            model,
            sessionKey: 'th_fake',
            callIds: ['call_fb_1'],
          });
          onEvent({
            type: 'tool_calls',
            calls: [{ id: 'call_fb_1', type: 'function', function: { name: 'ping', arguments: '{}' } }],
          });
          onEvent({ type: 'done', finishReason: 'tool_calls' });
          return { sessionMode: 'live' };
        }
        onEvent({ type: 'text_delta', text: 'Recovered via fallback!' });
        onEvent({ type: 'done', finishReason: 'stop' });
        return { sessionMode: 'live' };
      };

      // Step 1: Streaming request asks for claude/sonnet -> falls back to codex/gpt-6.2-sol cleanly
      const r1 = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { host: '127.0.0.1:42069', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude/sonnet',
          stream: true,
          messages: [{ role: 'user', content: 'run ping' }],
          tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object', properties: {} } } }],
        }),
      });
      expect(r1.status).toBe(200);
      expect(r1.headers.get('x-llmpipe-backend')).toBe('codex');
      expect(r1.headers.get('x-llmpipe-model')).toBe('gpt-6.2-sol');
      expect(r1.headers.get('x-llmpipe-fallback-from')).toBe('claude/sonnet');
      const sse1 = await r1.text();
      expect(sse1).toContain('call_fb_1');
      expect(sse1).toContain('[DONE]');
      expect(sse1).not.toContain('Claude rate limited');

      // Step 2: Caller sends tool result still naming original model `claude/sonnet`
      // P0-6: Gateway MUST route to backend=codex AND model=gpt-6.2-sol (NOT model=sonnet!)
      const r2 = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { host: '127.0.0.1:42069', 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude/sonnet',
          messages: [
            { role: 'user', content: 'run ping' },
            {
              role: 'assistant',
              tool_calls: [{ id: 'call_fb_1', type: 'function', function: { name: 'ping', arguments: '{}' } }],
            },
            { role: 'tool', tool_call_id: 'call_fb_1', content: '{"ok":true}' },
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
});
