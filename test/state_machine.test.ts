import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createGatewayRuntime } from '../src/http/server.js';

function makeExecutableScript(dir: string, name: string, source: string): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, `#!/usr/bin/env node\n${source}`, { mode: 0o755 });
  return p;
}

const FAKE_CODEX_SCRIPT = `
import readline from 'node:readline';

if (process.argv.includes('--version')) {
  console.log('codex-cli 0.180.0-fake');
  process.exit(0);
}

let threadSeq = 1;
let turnSeq = 1;
let rpcId = 100;
const threadHistory = new Map();
const pendingToolReplies = new Map();
const threadTurn = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  // Reply to our server-to-client item/tool/call
  if (msg.id !== undefined && !msg.method) {
    const entry = pendingToolReplies.get(msg.id);
    if (entry) {
      pendingToolReplies.delete(msg.id);
      entry.resolve(msg.result);
    }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { userAgent: 'fake-codex' } });
    return;
  }
  if (method === 'initialized') return;
  if (method === 'model/list') {
    send({ jsonrpc: '2.0', id, result: { data: [{ id: 'gpt-6.2-sol', model: 'gpt-6.2-sol', contextWindow: 500000 }] } });
    return;
  }
  if (method === 'account/rateLimits/read') {
    send({ jsonrpc: '2.0', id, result: { rateLimits: { planType: 'plus', primary: { usedPercent: 0 } } } });
    return;
  }
  if (method === 'thread/start') {
    const tid = 'th_' + (threadSeq++);
    threadHistory.set(tid, []);
    send({ jsonrpc: '2.0', id, result: { thread: { id: tid }, model: params.model || 'gpt-6.2-sol' } });
    return;
  }
  if (method === 'thread/resume') {
    const tid = params.threadId;
    if (!threadHistory.has(tid)) threadHistory.set(tid, []);
    send({ jsonrpc: '2.0', id, result: { thread: { id: tid }, model: 'gpt-6.2-sol' } });
    return;
  }
  if (method === 'thread/inject_items') {
    const hist = threadHistory.get(params.threadId) || [];
    for (const it of params.items || []) {
      if (it.type === 'message' && Array.isArray(it.content)) {
        hist.push(it.content.map((c) => c.text || '').join(''));
      }
    }
    threadHistory.set(params.threadId, hist);
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'turn/interrupt') {
    const { threadId, turnId } = params;
    if (!threadId || !turnId) {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'turnId is required' } });
      return;
    }
    send({ jsonrpc: '2.0', id, result: {} });
    const active = threadTurn.get(threadId);
    if (active && active.turnId === turnId) {
      active.cancelled = true;
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } });
      }, 20);
    }
    return;
  }
  if (method === 'turn/start') {
    const tid = params.threadId;
    const turnId = 'turn_' + (turnSeq++);
    const text = (params.input || []).map((i) => i.text || '').join('');
    const hist = threadHistory.get(tid) || [];
    const active = { turnId, cancelled: false };
    threadTurn.set(tid, active);

    send({ jsonrpc: '2.0', id, result: { turn: { id: turnId } } });
    send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: tid, turn: { id: turnId } } });

    if (text === 'LATE_PARALLEL_TOOLS') {
      // Emit call 1 immediately, and call 2 after 80ms (> 25ms coalescing window!) to test P0-3 lateCalls!
      const id1 = rpcId++;
      const id2 = rpcId++;
      const p1 = new Promise((resolve) => pendingToolReplies.set(id1, { resolve }));
      const p2 = new Promise((resolve) => pendingToolReplies.set(id2, { resolve }));
      send({
        jsonrpc: '2.0',
        id: id1,
        method: 'item/tool/call',
        params: { threadId: tid, turnId, callId: 'call_late_1', tool: 'alpha', arguments: { n: 1 } },
      });
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          id: id2,
          method: 'item/tool/call',
          params: { threadId: tid, turnId, callId: 'call_late_2', tool: 'beta', arguments: { n: 2 } },
        });
      }, 80);
      Promise.all([p1, p2]).then(([r1, r2]) => {
        const out1 = r1?.contentItems?.[0]?.text || '';
        const out2 = r2?.contentItems?.[0]?.text || '';
        const reply = 'BOTH:' + out1 + '+' + out2;
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: tid, turnId, delta: reply } });
        send({
          jsonrpc: '2.0',
          method: 'thread/tokenUsage/updated',
          params: { threadId: tid, tokenUsage: { last: { inputTokens: 120, cachedInputTokens: 60, outputTokens: 12 } } },
        });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } });
      });
      return;
    }

    if (text === 'SLOW_AGENT') {
      // Hold open until interrupted (tests P0-B concurrency & cancel)
      setTimeout(() => {
        if (active.cancelled) return;
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: tid, turnId, delta: 'SLOW_DONE' } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } });
      }, 400);
      return;
    }

    // Normal echo with history awareness (tests P0-A Mode B text/reasoning/usage + P0-4 fork isolation + outputSchema!)
    hist.push(text);
    const schemaTag = params.outputSchema ? ' SCHEMA[' + Object.keys(params.outputSchema.properties || {}).join(',') + ']' : '';
    const reply = 'HIST[' + hist.join('|') + '] SANDBOX[' + (params.sandboxPolicy?.type || 'none') + ']' + schemaTag;
    send({ jsonrpc: '2.0', method: 'item/reasoning/textDelta', params: { threadId: tid, turnId, delta: 'thought:' + text } });
    send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: tid, turnId, delta: reply } });
    send({
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: { threadId: tid, tokenUsage: { last: { inputTokens: 88, cachedInputTokens: 0, outputTokens: 11 } } },
    });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: turnId, status: 'completed' } } });
  }
});
`;

const FAKE_AGY_SCRIPT = `
import readline from 'node:readline';

if (process.argv.includes('--version')) {
  console.log('1.6.4-fake');
  process.exit(0);
}
if (process.argv.includes('models')) {
  console.log('gemini-4-neon-high\\tGemini Neon (High)');
  process.exit(0);
}
if (process.argv.includes('usage')) {
  console.log('Gemini Models\\tFive Hour Limit Remaining\\t99%\\t2026-12-27T00:00:00Z');
  process.exit(0);
}

// ACP stdio server mode
let seq = 1;
const pendingPerms = new Map();
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const rl = readline.createInterface({ input: process.stdin });

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const cb = pendingPerms.get(msg.id);
    if (cb) {
      pendingPerms.delete(msg.id);
      cb(msg.result?.outcome);
    }
    return;
  }
  const { id, method, params = {} } = msg;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'fake-agy', version: '1.6.4' } } });
    return;
  }
  if (method === 'session/new') {
    if (process.env.FAKE_AGY_HANG_NEW === '1') {
      // Intentionally never reply to test P0-C timeout & recovery!
      return;
    }
    send({ jsonrpc: '2.0', id, result: { sessionId: 'agy_s_' + (seq++), models: { currentModelId: 'gemini-4-neon-high' } } });
    return;
  }
  if (method === 'session/set_config_option') {
    if (params.configId === 'thought_level' && params.value === 'HANG_THOUGHT') {
      // Intentionally hang to test P0-D (no unhandledRejection & no session/prompt emitted!)
      return;
    }
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/prompt') {
    const promptText = params.prompt?.[0]?.text || '';
    if (promptText === 'HANG_PROMPT') return;
    if (promptText === 'PERM_CHECK_SHELL' || promptText === 'PERM_CHECK_OUTSIDE_EDIT' || promptText === 'PERM_CHECK_INSIDE_EDIT') {
      const reqId = 900 + seq++;
      const toolCall =
        promptText === 'PERM_CHECK_SHELL'
          ? { toolCallId: 'tc_' + reqId, kind: 'execute', title: 'rm -rf /tmp/test' }
          : promptText === 'PERM_CHECK_OUTSIDE_EDIT'
            ? { toolCallId: 'tc_' + reqId, kind: 'edit', locations: [{ path: '/etc/hosts' }] }
            : { toolCallId: 'tc_' + reqId, kind: 'edit', locations: [{ path: 'inside.txt' }] };
      pendingPerms.set(reqId, (outcome) => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PERM:' + (outcome?.outcome || 'unknown') } },
          },
        });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } } });
      });
      send({
        jsonrpc: '2.0',
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId: params.sessionId,
          toolCall,
          options: [{ optionId: 'opt_once', name: 'Allow once', kind: 'allow_once' }],
        },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY_OK:' + promptText } } },
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });
  }
});
`;

describe('deterministic fake-subprocess state machine regressions (P0-A, P0-B, P0-C, P0-3, P0-4, P1-6, P1-7)', () => {
  it('P0-A + P0-4 + P0-3: Codex Mode B returns text/reasoning/usage, Mode A warm hits live & isolates forks, and 80ms late tool calls complete cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmpipe-sm-codex-'));
    const codexHome = path.join(tmpDir, 'codex');
    const ws = path.join(tmpDir, 'ws');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'auth.json'), '{"fake":true}');
    const fakeCodex = makeExecutableScript(tmpDir, 'fake-codex.mjs', FAKE_CODEX_SCRIPT);

    const cfg = loadConfig({
      HOME: os.homedir(),
      LLMPIPE_HOME: tmpDir,
      LLMPIPE_CODEX_HOME: codexHome,
      LLMPIPE_CODEX_BIN: fakeCodex,
      LLMPIPE_SKIP_CLAUDE: '1',
      LLMPIPE_SKIP_AGY: '1',
      LLMPIPE_SKIP_OPENCODE: '1',
      LLMPIPE_ALLOWED_WORKSPACES: '*',
      LLMPIPE_ALLOW_YOLO: '1',
    });
    const rt = createGatewayRuntime(cfg);
    await rt.probeAll();

    try {
      const headers = { host: '127.0.0.1:42069', 'content-type': 'application/json' };
      const authHeaders = { ...headers, authorization: `Bearer ${cfg.agentToken}` };

      // 1. P0-A: Codex Mode B MUST return non-empty text, reasoning, and usage
      const agentRes = await rt.app.request('/v1/agents/run', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ backend: 'codex', cwd: ws, prompt: 'hello-agent', permission_mode: 'read-only' }),
      });
      expect(agentRes.status).toBe(200);
      const agentJson = (await agentRes.json()) as {
        sessionId: string;
        text: string;
        reasoning: string;
        usage?: { prompt_tokens: number };
      };
      expect(agentJson.text).toContain('hello-agent');
      expect(agentJson.text).toContain('SANDBOX[readOnly]');
      expect(agentJson.reasoning).toBe('thought:hello-agent');
      expect(agentJson.usage?.prompt_tokens).toBe(88);

      // P0-9: Same session resumed with workspace-write -> read-only enforces readOnly sandboxPolicy per turn
      const agentRes2 = await rt.app.request('/v1/agents/run', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          backend: 'codex',
          cwd: ws,
          session_id: agentJson.sessionId,
          prompt: 'second',
          permission_mode: 'workspace-write',
        }),
      });
      expect(agentRes2.status).toBe(200);
      expect(((await agentRes2.json()) as { text: string }).text).toContain('SANDBOX[workspaceWrite]');

      // 2. P0-A + P0-4: Mode A Turn 1 -> Turn 2 hits `live` warm checkpoint -> Forked Turn 2' MUST NOT see Turn 2!
      const tools = [{ type: 'function', function: { name: 'alpha', parameters: { type: 'object', properties: {} } } }];
      const t1 = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', messages: [{ role: 'user', content: 'u1' }], tools }),
      });
      expect(t1.status).toBe(200);
      const j1 = (await t1.json()) as { choices: Array<{ message: { content: string } }> };
      const a1 = j1.choices[0]!.message.content;

      const t2 = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          messages: [
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: a1 },
            { role: 'user', content: 'u2' },
          ],
          tools,
        }),
      });
      expect(t2.status).toBe(200);
      // P0-A verified: Turn 2 ACTUALLY hits the live warm thread!
      expect(t2.headers.get('x-llmpipe-session-mode')).toBe('live');

      // Now branch from [u1, a1] with u2_alt -> P0-4 MUST NOT hit the mutated thread containing u2!
      const t2Fork = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          messages: [
            { role: 'user', content: 'u1' },
            { role: 'assistant', content: a1 },
            { role: 'user', content: 'u2_alt' },
          ],
          tools,
        }),
      });
      expect(t2Fork.status).toBe(200);
      expect(t2Fork.headers.get('x-llmpipe-session-mode')).toBe('injected-native');
      const j2Fork = (await t2Fork.json()) as { choices: Array<{ message: { content: string } }> };
      expect(j2Fork.choices[0]!.message.content).not.toContain('u2|');

      // 3. P0-3: Two Codex tool calls arriving 80ms apart (>25ms window) -> BOTH delivered via lateCalls!
      const twoTools = [
        { type: 'function', function: { name: 'alpha', parameters: { type: 'object', properties: {} } } },
        { type: 'function', function: { name: 'beta', parameters: { type: 'object', properties: {} } } },
      ];
      const step1 = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          messages: [{ role: 'user', content: 'LATE_PARALLEL_TOOLS' }],
          tools: twoTools,
        }),
      });
      expect(step1.status).toBe(200);
      const s1 = (await step1.json()) as { choices: Array<{ finish_reason: string; message: { tool_calls: Array<{ id: string; function: { name: string } }> } }> };
      expect(s1.choices[0]!.finish_reason).toBe('tool_calls');
      expect(s1.choices[0]!.message.tool_calls[0]!.id).toBe('call_late_1');

      // Wait 120ms so call_late_2 arrives AFTER flush while thread is suspended!
      await new Promise((r) => setTimeout(r, 120));

      // Return result for call_late_1 -> gateway immediately flushes call_late_2 from lateCalls!
      const step2 = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          messages: [
            { role: 'user', content: 'LATE_PARALLEL_TOOLS' },
            s1.choices[0]!.message,
            { role: 'tool', tool_call_id: 'call_late_1', content: 'R1' },
          ],
          tools: twoTools,
        }),
      });
      expect(step2.status).toBe(200);
      const s2 = (await step2.json()) as { choices: Array<{ finish_reason: string; message: { tool_calls: Array<{ id: string }> } }> };
      expect(s2.choices[0]!.finish_reason).toBe('tool_calls');
      expect(s2.choices[0]!.message.tool_calls[0]!.id).toBe('call_late_2');

      // Return result for call_late_2 -> turn completes with BOTH outputs!
      const step3 = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          messages: [
            { role: 'user', content: 'LATE_PARALLEL_TOOLS' },
            s1.choices[0]!.message,
            { role: 'tool', tool_call_id: 'call_late_1', content: 'R1' },
            s2.choices[0]!.message,
            { role: 'tool', tool_call_id: 'call_late_2', content: 'R2' },
          ],
          tools: twoTools,
        }),
      });
      expect(step3.status).toBe(200);
      const s3 = (await step3.json()) as { choices: Array<{ finish_reason: string; message: { content: string } }> };
      expect(s3.choices[0]!.finish_reason).toBe('stop');
      expect(s3.choices[0]!.message.content).toBe('BOTH:R1+R2');

      // 4. P0-B: Concurrent runAgent on same session returns 409
      const slow1 = rt.app.request('/v1/agents/run', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ backend: 'codex', cwd: ws, session_id: agentJson.sessionId, prompt: 'SLOW_AGENT' }),
      });
      await new Promise((r) => setTimeout(r, 20));
      const concurrent = await rt.app.request('/v1/agents/run', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ backend: 'codex', cwd: ws, session_id: agentJson.sessionId, prompt: 'CONFLICT' }),
      });
      expect(concurrent.status).toBe(409);
      const slow1Res = await slow1;
      expect(slow1Res.status).toBe(200);

      // 5. P1-8: Nullable OpenAI fields (Python model_dump style) accepted cleanly
      const nullFields = await rt.app.request('/v1/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          messages: [{ role: 'user', content: 'null-ok', tool_calls: null, name: null }],
          tools: null,
          temperature: null,
          stop: null,
          stream_options: null,
        }),
      });
      expect(nullFields.status).toBe(200);

      // 6. Mode B YOLO with LLMPIPE_ALLOW_YOLO=1 + LLMPIPE_ALLOWED_WORKSPACES=* -> SANDBOX[dangerFullAccess]
      const yoloRes = await rt.app.request('/v1/agents/run', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ backend: 'codex', cwd: ws, prompt: 'yolo-run', permission_mode: 'yolo' }),
      });
      expect(yoloRes.status).toBe(200);
      expect(((await yoloRes.json()) as { text: string }).text).toContain('SANDBOX[dangerFullAccess]');

      // 7. POST /v1/responses: non-streaming + previous_response_id + outputSchema + SSE + validation
      const resp1 = await rt.app.request('/v1/responses', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          instructions: 'Be concise.',
          input: 'resp-turn-1',
          text: {
            format: {
              type: 'json_schema',
              name: 'answer',
              schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] },
            },
          },
        }),
      });
      expect(resp1.status).toBe(200);
      const rj1 = (await resp1.json()) as {
        id: string;
        object: string;
        status: string;
        output_text: string;
        output: Array<{ type: string; content?: Array<{ text: string }> }>;
      };
      expect(rj1.id.startsWith('resp_')).toBe(true);
      expect(rj1.object).toBe('response');
      expect(rj1.status).toBe('completed');
      expect(rj1.output_text).toContain('resp-turn-1');
      expect(rj1.output_text).toContain('SCHEMA[answer]');

      // Multi-turn continuation via previous_response_id WITH repeated instructions (P0-1: no systemHash drift!)
      const resp2 = await rt.app.request('/v1/responses', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          instructions: 'Be concise.',
          previous_response_id: rj1.id,
          input: 'resp-turn-2',
        }),
      });
      expect(resp2.status).toBe(200);
      const rj2 = (await resp2.json()) as { previous_response_id: string; output_text: string };
      expect(rj2.previous_response_id).toBe(rj1.id);
      expect(rj2.output_text).toContain('resp-turn-1');
      expect(rj2.output_text).toContain('resp-turn-2');

      // Streaming SSE on POST /v1/responses with strictly monotonic sequence_number AND matching item IDs (P1-7)
      // + Idempotency-Key full SSE replay & storable responseId (P1-1)
      const respStream = await rt.app.request('/v1/responses', {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'resp-idem-stream-1' },
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          input: 'stream-resp',
          stream: true,
        }),
      });
      expect(respStream.status).toBe(200);
      const sseBody = await respStream.text();
      expect(sseBody).toContain('event: response.created');
      expect(sseBody).toContain('event: response.output_text.delta');
      expect(sseBody).toContain('event: response.completed');
      const seqNums = [...sseBody.matchAll(/"sequence_number":(\d+)/g)].map((m) => Number(m[1]));
      expect(seqNums.length).toBeGreaterThanOrEqual(5);
      for (let i = 1; i < seqNums.length; i++) {
        expect(seqNums[i]).toBeGreaterThan(seqNums[i - 1]!);
      }
      // P1-7: Verify output_item.added message ID matches final response.completed output[i].id!
      const addedMsgId = sseBody.match(/"type":"response\.output_item\.added"[^}]*"id":"(msg_[^"]+)"/)?.[1];
      const completedLine = sseBody
        .split('\n')
        .find((l) => l.startsWith('data: {"type":"response.completed"'));
      expect(addedMsgId).toBeTruthy();
      expect(completedLine).toContain(`"id":"${addedMsgId}"`);

      // P1-1: Replayed streaming response emits full SSE AND its new responseId works as previous_response_id!
      const respStreamReplay = await rt.app.request('/v1/responses', {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'resp-idem-stream-1' },
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          input: 'stream-resp',
          stream: true,
        }),
      });
      expect(respStreamReplay.status).toBe(200);
      expect(respStreamReplay.headers.get('x-llmpipe-session-mode')).toBe('replayed');
      const replaySse = await respStreamReplay.text();
      expect(replaySse).toContain('event: response.created');
      expect(replaySse).toContain('event: response.output_text.delta');
      expect(replaySse).toContain('event: response.completed');
      const replayedRespId = respStreamReplay.headers.get('x-llmpipe-request-id')!;
      const afterReplay = await rt.app.request('/v1/responses', {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: 'codex/gpt-6.2-sol', previous_response_id: replayedRespId, input: 'after-replay' }),
      });
      expect(afterReplay.status).toBe(200);

      // Structured json_schema output_schema on claude/* returns explicit 400 (supported on codex/* only)
      const schemaOnClaude = await rt.app.request('/v1/responses', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'claude/sonnet',
          input: 'schema-on-claude',
          text: { format: { type: 'json_schema', name: 's', schema: { type: 'object', properties: { k: { type: 'string' } } } } },
        }),
      });
      expect(schemaOnClaude.status).toBe(400);

      // OpenCode and Grok on Model API return explicit 400 mode_not_supported (never fall through to Claude)
      const opencodeModelApi = await rt.app.request('/v1/responses', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'opencode/big-pickle',
          input: 'hello',
        }),
      });
      expect(opencodeModelApi.status).toBe(400);

      const grokModelApi = await rt.app.request('/v1/responses', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'grok/grok-4.7',
          input: 'hello',
        }),
      });
      expect(grokModelApi.status).toBe(400);

      // Responses API explicit 400 on hosted tool and item_reference
      const hostedTool = await rt.app.request('/v1/responses', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          input: 'hi',
          tools: [{ type: 'web_search_preview' }],
        }),
      });
      expect(hostedTool.status).toBe(400);

      const badRef = await rt.app.request('/v1/responses', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'codex/gpt-6.2-sol',
          input: [{ type: 'item_reference', id: 'rs_999' }],
        }),
      });
      expect(badRef.status).toBe(400);

      // 8. Telemetry APIs: GET /v1/quotas, GET /v1/logs, DELETE /v1/logs, and MCP tool gateway_quotas
      const quotasRes = await rt.app.request('/v1/quotas', { headers: { host: '127.0.0.1:42069' } });
      expect(quotasRes.status).toBe(200);
      const quotasJson = (await quotasRes.json()) as {
        summary: { totalRequests: number };
        quotas: { codex: { plan?: string; windows: Array<{ name: string; remainingPercent: number }> } };
      };
      expect(quotasJson.summary.totalRequests).toBeGreaterThanOrEqual(8);
      expect(quotasJson.quotas.codex.plan).toBe('plus');
      expect(quotasJson.quotas.codex.windows[0]?.remainingPercent).toBe(100);

      const logsRes = await rt.app.request('/v1/logs?limit=5', { headers: { host: '127.0.0.1:42069' } });
      expect(logsRes.status).toBe(200);
      const logsJson = (await logsRes.json()) as { logs: Array<{ id: string; api: string }> };
      expect(logsJson.logs.length).toBe(5);

      const mcpQuotasRes = await rt.app.request('/mcp', {
        method: 'POST',
        headers: { ...authHeaders, accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'gateway_quotas', arguments: {} },
        }),
      });
      expect(mcpQuotasRes.status).toBe(200);
      const mcpQuotasJson = (await mcpQuotasRes.json()) as { result: { content: Array<{ text: string }> } };
      const pulled = JSON.parse(mcpQuotasJson.result.content[0]!.text) as {
        quotas: { codex: { plan?: string } };
      };
      expect(pulled.quotas.codex.plan).toBe('plus');

      const delLogs = await rt.app.request('/v1/logs', {
        method: 'DELETE',
        headers: { host: '127.0.0.1:42069' },
      });
      expect(delLogs.status).toBe(200);
      const afterClear = (await (
        await rt.app.request('/v1/logs', { headers: { host: '127.0.0.1:42069' } })
      ).json()) as { logs: unknown[] };
      expect(afterClear.logs).toHaveLength(0);
    } finally {
      await rt.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('P0-C + P1-6 + P1-7: Agy recovers permit after hung prompt timeout, MCP GET returns 405, and agent_start/agent_result work', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmpipe-sm-agy-'));
    const ws = path.join(tmpDir, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const fakeAgy = makeExecutableScript(tmpDir, 'fake-agy.mjs', FAKE_AGY_SCRIPT);

    const cfg = loadConfig({
      HOME: os.homedir(),
      LLMPIPE_HOME: tmpDir,
      LLMPIPE_AGY_BIN: fakeAgy,
      LLMPIPE_SKIP_CLAUDE: '1',
      LLMPIPE_SKIP_CODEX: '1',
      LLMPIPE_SKIP_OPENCODE: '1',
      LLMPIPE_ALLOWED_WORKSPACES: ws,
    });
    const rt = createGatewayRuntime(cfg);
    await rt.probeAll();

    try {
      const authHeaders = {
        host: '127.0.0.1:42069',
        'content-type': 'application/json',
        authorization: `Bearer ${cfg.agentToken}`,
      };

      // P1-6: GET /mcp returns 405 Method Not Allowed
      const mcpGet = await rt.app.request('/mcp', {
        method: 'GET',
        headers: { host: '127.0.0.1:42069', authorization: `Bearer ${cfg.agentToken}` },
      });
      expect(mcpGet.status).toBe(405);

      // P0-C: Hung prompt times out cleanly, kills old child, releases permit, and next run succeeds without being killed!
      const hung = await rt.app.request('/v1/agents/run', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ backend: 'agy', cwd: ws, prompt: 'HANG_PROMPT', timeout_ms: 200 }),
      });
      expect(hung.status).toBe(504);

      // P0-D regression: timeout during thought_level must NOT emit unhandledRejection or send session/prompt,
      // and the next run must still succeed cleanly!
      let sawUnhandled = false;
      const onUnhandled = () => {
        sawUnhandled = true;
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const hungThought = await rt.app.request('/v1/agents/run', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            backend: 'agy',
            cwd: ws,
            prompt: 'SHOULD_NOT_RUN',
            effort: 'HANG_THOUGHT',
            timeout_ms: 200,
          }),
        });
        expect(hungThought.status).toBe(504);
        await new Promise((r) => setTimeout(r, 50));
        expect(sawUnhandled).toBe(false);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }

      const nextRun = await rt.app.request('/v1/agents/run', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ backend: 'agy', cwd: ws, prompt: 'RECOVERED' }),
      });
      expect(nextRun.status).toBe(200);
      expect(((await nextRun.json()) as { text: string }).text).toBe('AGY_OK:RECOVERED');

      // P1-7: Async agent_start + agent_result via /mcp
      const startRes = await rt.app.request('/mcp', {
        method: 'POST',
        headers: { ...authHeaders, accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'agent_start', arguments: { backend: 'agy', cwd: ws, prompt: 'BG_TASK' } },
        }),
      });
      expect(startRes.status).toBe(200);
      const startJson = (await startRes.json()) as { result: { content: Array<{ text: string }> } };
      const { runId } = JSON.parse(startJson.result.content[0]!.text) as { runId: string };
      expect(runId.startsWith('run_')).toBe(true);

      await new Promise((r) => setTimeout(r, 150));
      const pollRes = await rt.app.request('/mcp', {
        method: 'POST',
        headers: { ...authHeaders, accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'agent_result', arguments: { run_id: runId } },
        }),
      });
      expect(pollRes.status).toBe(200);
      const pollJson = (await pollRes.json()) as { result: { content: Array<{ text: string }> } };
      const rec = JSON.parse(pollJson.result.content[0]!.text) as { status: string; result?: { text: string } };
      expect(rec.status).toBe('completed');
      expect(rec.result?.text).toBe('AGY_OK:BG_TASK');

      // P0-2 regression: agy `workspace-write` MUST cancel shell (`execute`) and out-of-workspace edits,
      // while approving verified in-workspace `edit` requests!
      const shellInWsWrite = await rt.app.request('/v1/agents/run', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ backend: 'agy', cwd: ws, prompt: 'PERM_CHECK_SHELL', permission_mode: 'workspace-write' }),
      });
      expect(shellInWsWrite.status).toBe(200);
      expect(((await shellInWsWrite.json()) as { text: string }).text).toBe('PERM:cancelled');

      const outsideEdit = await rt.app.request('/v1/agents/run', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ backend: 'agy', cwd: ws, prompt: 'PERM_CHECK_OUTSIDE_EDIT', permission_mode: 'workspace-write' }),
      });
      expect(outsideEdit.status).toBe(200);
      expect(((await outsideEdit.json()) as { text: string }).text).toBe('PERM:cancelled');

      const insideEdit = await rt.app.request('/v1/agents/run', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ backend: 'agy', cwd: ws, prompt: 'PERM_CHECK_INSIDE_EDIT', permission_mode: 'workspace-write' }),
      });
      expect(insideEdit.status).toBe(200);
      expect(((await insideEdit.json()) as { text: string }).text).toBe('PERM:selected');
    } finally {
      await rt.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
