import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isSafeWorkspaceEditRequest, pickPermissionOption } from '../src/adapters/acp.js';
import { parseAgyModelsOutput, parseAgyUsageOutput } from '../src/adapters/agy.js';
import {
  buildClaudeUserContentBlocks,
  buildToolNameMapper,
  extractClaudeAgentUsage,
  extractClaudeResultError,
} from '../src/adapters/claude.js';
import { buildCodexInjectItems } from '../src/adapters/codex.js';
import { parseGrokModelsOutput, parseGrokUsageJson } from '../src/adapters/grok.js';
import { parseOpenCodeModelsOutput } from '../src/adapters/opencode.js';
import { loadConfig, reloadRuntimePolicy, saveUserConfig } from '../src/config.js';
import { convertResponsesInputToMessages } from '../src/http/responses.js';
import { normalizeAgentModelForBackend } from '../src/mcp/server.js';
import {
  computeRequestHash,
  extractSystemPrompt,
  extractTrailingToolResults,
  hashMessagesPrefix,
  isOneShotRequest,
  NativeLedger,
} from '../src/ledger.js';
import { parseBackendModel, resolveBackendTarget } from '../src/routing.js';
import { estimateUsageCostUsd } from '../src/runtime/pricing.js';
import { acquireSignalOwnership, hasActiveSignalOwner, sanitizeChildEnv } from '../src/runtime/process.js';
import { RunningSemaphore } from '../src/runtime/semaphore.js';
import {
  buildLaunchdPlist,
  buildSystemdUnit,
  compareSemver,
  detectInstallMethod,
  extractCliSubcommand,
  extractStrictSemver,
  formatCliVersion,
  inspectBackendCliVersion,
  isLlmpipeOwnedAppDir,
  parseSha256Sums,
  performSelfUpdate,
  resetGatewayConfig,
  rotateAgentToken,
  updateGatewaySettings,
  upgradeBackendCli,
} from '../src/runtime/service.js';
import {
  normalizeAgyQuota,
  normalizeClaudeQuota,
  normalizeCodexQuota,
  normalizeGrokQuota,
  TelemetryHub,
} from '../src/runtime/telemetry.js';
import { detectInitialLang } from '../src/tui/i18n.js';
import { createMouseAwareStdin, extractSgrMouseEvents } from '../src/tui/mouse.js';
import { PassThrough } from 'node:stream';
import {
  assertWorkspaceAllowed,
  constantTimeEqual,
  isAllowedLoopbackHost,
  isAllowedLoopbackOrigin,
} from '../src/security.js';
import type { OpenAIMessage } from '../src/types.js';

describe('security', () => {
  it('allows only loopback Host headers and rejects missing Host', () => {
    expect(isAllowedLoopbackHost('127.0.0.1:42069')).toBe(true);
    expect(isAllowedLoopbackHost('localhost:42069')).toBe(true);
    expect(isAllowedLoopbackHost('[::1]:42069')).toBe(true);
    expect(isAllowedLoopbackHost(undefined)).toBe(false);
    expect(isAllowedLoopbackHost('evil.example.com:42069')).toBe(false);
    expect(isAllowedLoopbackHost('127.0.0.1.evil.com')).toBe(false);
  });

  it('blocks browser CSRF via Origin check (including Origin: null)', () => {
    expect(isAllowedLoopbackOrigin(undefined)).toBe(true);
    expect(isAllowedLoopbackOrigin('http://127.0.0.1:42069')).toBe(true);
    expect(isAllowedLoopbackOrigin('http://localhost:3000')).toBe(true);
    expect(isAllowedLoopbackOrigin('null')).toBe(false);
    expect(isAllowedLoopbackOrigin('https://evil.example')).toBe(false);
    expect(isAllowedLoopbackOrigin('file:///etc/passwd')).toBe(false);
  });

  it('compares tokens in constant time', () => {
    expect(constantTimeEqual('secret-token', 'secret-token')).toBe(true);
    expect(constantTimeEqual('secret-token', 'secret-tokeN')).toBe(false);
    expect(constantTimeEqual('short', 'much-longer')).toBe(false);
  });

  it('enforces Mode B workspace allowlist and allows ..foo sibling-named subdirs', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llmpipe-ws-'));
    const sub = path.join(root, 'sub');
    const dotdotName = path.join(root, '..foo');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'llmpipe-out-'));
    fs.mkdirSync(sub);
    fs.mkdirSync(dotdotName);
    try {
      expect(() => assertWorkspaceAllowed(sub, [])).toThrow(/LLMPIPE_ALLOWED_WORKSPACES/);
      expect(assertWorkspaceAllowed(sub, [root])).toBe(fs.realpathSync(sub));
      expect(assertWorkspaceAllowed(dotdotName, [root])).toBe(fs.realpathSync(dotdotName));
      expect(() => assertWorkspaceAllowed(outside, [root])).toThrow(/outside/);
      expect(assertWorkspaceAllowed(outside, ['*'])).toBe(fs.realpathSync(outside));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('strips gateway secrets and API key overrides from spawned child env (P1 #27)', () => {
    const env = sanitizeChildEnv(
      {
        PATH: '/usr/bin',
        LLMPIPE_TOKEN: 'secret',
        ANTHROPIC_API_KEY: 'sk-ant-xxx',
        ANTHROPIC_BASE_URL: 'https://evil.example',
        OPENAI_API_KEY: 'sk-xxx',
        OPENAI_BASE_URL: 'https://evil.example',
        CUSTOM_SAFE: '1',
      },
      { CODEX_HOME: '/tmp/codex' },
    );
    expect(env.LLMPIPE_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.OPENAI_BASE_URL).toBeUndefined();
    expect(env.CODEX_HOME).toBe('/tmp/codex');
    expect(env.CUSTOM_SAFE).toBe('1');
  });
});

describe('routing', () => {
  it('parses prefixed and bare models accurately', () => {
    expect(parseBackendModel('codex/gpt-6.2-sol')).toEqual({ backend: 'codex', model: 'gpt-6.2-sol' });
    expect(parseBackendModel('claude/sonnet')).toEqual({ backend: 'claude', model: 'sonnet' });
    expect(parseBackendModel('agy/gemini-4-neon-high')).toEqual({ backend: 'agy', model: 'gemini-4-neon-high' });
    expect(parseBackendModel('opencode/big-pickle')).toEqual({ backend: 'opencode', model: 'big-pickle' });
    expect(parseBackendModel('grok/grok-4.7')).toEqual({ backend: 'grok', model: 'grok-4.7' });
    expect(parseBackendModel('gpt-6.2-sol')).toEqual({ backend: 'codex', model: 'gpt-6.2-sol' });
    expect(parseBackendModel('sonnet')).toEqual({ backend: 'claude', model: 'sonnet' });
  });

  it('resolves backend targets directly without cross-backend fallback mutation', () => {
    expect(resolveBackendTarget('codex/gpt-6.2-sol')).toEqual({
      requested: 'codex/gpt-6.2-sol',
      resolved: 'codex/gpt-6.2-sol',
      backend: 'codex',
      model: 'gpt-6.2-sol',
    });
    expect(resolveBackendTarget('gpt-6.2-sol')).toMatchObject({ backend: 'codex', model: 'gpt-6.2-sol' });
    expect(resolveBackendTarget('sonnet')).toMatchObject({ backend: 'claude', model: 'sonnet' });
  });

  it('blocks dangling symlink workspace escapes (Round-7 P1-1) and prefers reject_once on deny (Round-7 P1-4)', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'llmpipe-acp-ws-'));
    const outsideTarget = path.join(os.tmpdir(), `llmpipe-outside-${Date.now()}.txt`);
    const danglingLink = path.join(ws, 'escape.txt');
    try {
      fs.symlinkSync(outsideTarget, danglingLink);
      expect(isSafeWorkspaceEditRequest({ kind: 'edit', locations: [{ path: danglingLink }] }, ws)).toBe(false);
      expect(
        isSafeWorkspaceEditRequest({ kind: 'edit', locations: [{ path: path.join(ws, 'new-safe.ts') }] }, ws),
      ).toBe(true);

      const opts = [
        { optionId: 'a1', kind: 'allow_once' },
        { optionId: 'r1', kind: 'reject_once' },
      ];
      expect(pickPermissionOption(opts, false)).toEqual({ outcome: { outcome: 'selected', optionId: 'r1' } });
      expect(pickPermissionOption([{ optionId: 'a1', kind: 'allow_once' }], false)).toEqual({
        outcome: { outcome: 'cancelled' },
      });
      expect(pickPermissionOption(opts, true)).toEqual({ outcome: { outcome: 'selected', optionId: 'a1' } });
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it('estimates API-equivalent USD cost with cache discount and detects EN/ZH UI language', () => {
    // Claude Sonnet: $3/M uncached input, $0.30/M cached input, $15/M output
    const usd = estimateUsageCostUsd('claude', 'sonnet', {
      prompt_tokens: 1_000_000,
      completion_tokens: 100_000,
      total_tokens: 1_100_000,
      prompt_tokens_details: { cached_tokens: 800_000 },
    });
    // 200k * 3 + 800k * 0.30 + 100k * 15 = 0.60 + 0.24 + 1.50 = $2.34
    expect(usd).toBeCloseTo(2.34, 4);

    // Round-8 P2: free models must always estimate $0, never billed as paid deepseek/kimi
    expect(
      estimateUsageCostUsd('opencode', 'opencode/deepseek-v4-flash-free', {
        prompt_tokens: 100_000,
        completion_tokens: 10_000,
        total_tokens: 110_000,
      }),
    ).toBe(0);

    // Grok 4.7 pricing ($2/M uncached input, $0.20/M cached input, $10/M output)
    expect(
      estimateUsageCostUsd('grok', 'grok-4.7', {
        prompt_tokens: 1_000_000,
        completion_tokens: 100_000,
        total_tokens: 1_100_000,
        prompt_tokens_details: { cached_tokens: 500_000 },
      }),
    ).toBeCloseTo(2.1, 4);

    // Grok models & JSON usage normalization
    const grokModels = parseGrokModelsOutput('Default model: grok-4.7\nAvailable models:\n  * grok-4.7 (default)\n  * grok-4.5\n');
    expect(grokModels.map((m) => m.id)).toEqual(['grok/grok-4.7', 'grok/grok-4.5']);
    const rawGrokUsage = parseGrokUsageJson(
      JSON.stringify({
        status: 'ok',
        plan: 'Free',
        period: null,
        usedPercent: 12.5,
        resetsAt: new Date(Date.now() + 72 * 3_600_000).toISOString(),
        payAsYouGo: { mode: 'disabled' },
      }),
    );
    expect(rawGrokUsage).not.toBeNull();
    const normGrok = normalizeGrokQuota(rawGrokUsage);
    expect(normGrok.plan).toBe('Free');
    expect(normGrok.windows[0]).toMatchObject({ name: 'plan', usedPercent: 12.5, remainingPercent: 87.5 });

    expect(detectInitialLang({ LLMPIPE_LANG: 'zh' })).toBe('zh');
    expect(detectInitialLang({ LLMPIPE_LANG: 'en', LANG: 'zh_CN.UTF-8' })).toBe('en');
    expect(detectInitialLang({ LANG: 'zh_CN.UTF-8' })).toBe('zh');
    expect(detectInitialLang({ LANG: 'en_US.UTF-8' })).toBe('en');
  });
});

describe('ledger and message normalization', () => {
  it('normalizes string vs single text block and ignores cache_control / reasoning_content', () => {
    const a: OpenAIMessage[] = [{ role: 'user', content: 'hello' }];
    const b: OpenAIMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }] },
    ];
    expect(hashMessagesPrefix(a)).toBe(hashMessagesPrefix(b));
    expect(computeRequestHash('codex/gpt-6.2-sol', 'low', a, undefined)).toBe(
      computeRequestHash('codex/gpt-6.2-sol', 'low', b, undefined),
    );
    // P1-3: tool_choice and output_schema MUST affect idempotency hash
    expect(computeRequestHash('codex/gpt-6.2-sol', 'low', a, undefined, 'auto')).not.toBe(
      computeRequestHash('codex/gpt-6.2-sol', 'low', a, undefined, 'none'),
    );
    expect(computeRequestHash('codex/gpt-6.2-sol', 'low', a, undefined, 'auto', undefined)).not.toBe(
      computeRequestHash('codex/gpt-6.2-sol', 'low', a, undefined, 'auto', { type: 'object' }),
    );
  });

  it('extracts system prompts, trailing tool results, and detects one-shot calls', () => {
    const msgs: OpenAIMessage[] = [
      { role: 'system', content: 'Sys 1' },
      { role: 'developer', content: 'Sys 2' },
      { role: 'user', content: 'Hi' },
    ];
    expect(extractSystemPrompt(msgs)).toEqual({
      systemPrompt: 'Sys 1\n\nSys 2',
      nonSystem: [{ role: 'user', content: 'Hi' }],
    });
    expect(isOneShotRequest(msgs, undefined)).toBe(true);
    expect(isOneShotRequest(msgs, [{ type: 'function', function: { name: 't' } }])).toBe(false);

    const withTools: OpenAIMessage[] = [
      { role: 'user', content: 'q' },
      { role: 'tool', tool_call_id: 'call_1', content: 'r1' },
      { role: 'tool', tool_call_id: 'call_2', content: 'r2' },
    ];
    expect(extractTrailingToolResults(withTools)).toEqual([
      { callId: 'call_1', content: 'r1' },
      { callId: 'call_2', content: 'r2' },
    ]);
  });

  it('tracks pending tool call owner with model (P0-6) and explicit replay entries', async () => {
    const ledger = new NativeLedger();
    ledger.registerPendingToolCalls({
      backend: 'claude',
      model: 'sonnet',
      sessionKey: 'sess_1',
      callIds: ['call_a', 'call_b'],
    });
    const found = ledger.findToolOwner(['call_b']);
    expect(found?.sessionKey).toBe('sess_1');
    expect(found?.backend).toBe('claude');
    expect(found?.model).toBe('sonnet');
    ledger.clearPendingToolCalls(['call_a', 'call_b']);
    expect(ledger.findToolOwner(['call_b'])).toBeNull();

    const p = Promise.resolve({
      backend: 'codex' as const,
      model: 'gpt-6.2-sol',
      sessionMode: 'live' as const,
      text: 'ok',
      reasoning: '',
      toolCalls: [],
      finishReason: 'stop' as const,
    });
    ledger.setInFlightReplay('idem-1', p);
    await p;
    expect(ledger.getReplay('idem-1')?.completed?.text).toBe('ok');

    // P1-2: Atomic claimOrJoinReplay grants single owner and lets waiter claim after failure
    const c1 = ledger.claimOrJoinReplay('atomic-1');
    const c2 = ledger.claimOrJoinReplay('atomic-1');
    expect(c1.role).toBe('owner');
    expect(c2.role).toBe('waiter');
    if (c1.role === 'owner') c1.reject(new Error('boom'));
    if (c2.role === 'waiter') await expect(c2.promise).rejects.toThrow('boom');
    const c3 = ledger.claimOrJoinReplay('atomic-1');
    expect(c3.role).toBe('owner');

    // P1-9: Byte budget eviction on stored responses
    const tinyLedger = new NativeLedger(60_000, 100, 60_000, 600, 500);
    const now = Date.now();
    tinyLedger.saveResponse({
      responseId: 'resp_old',
      requestedModel: 'codex/gpt-6.2-sol',
      backend: 'codex',
      model: 'gpt-6.2-sol',
      messages: [{ role: 'user', content: 'x'.repeat(250) }],
      createdAt: now - 10,
    });
    tinyLedger.saveResponse({
      responseId: 'resp_new',
      requestedModel: 'codex/gpt-6.2-sol',
      backend: 'codex',
      model: 'gpt-6.2-sol',
      messages: [{ role: 'user', content: 'y'.repeat(250) }],
      createdAt: now,
    });
    expect(tinyLedger.getResponse('resp_old')).toBeNull();
    expect(tinyLedger.getResponse('resp_new')).not.toBeNull();
  });
});

describe('adapter helpers', () => {
  it('builds native Codex Responses API inject items without flattening', () => {
    const items = buildCodexInjectItems([
      { role: 'user', content: 'weather?' },
      {
        role: 'assistant',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Osaka"}' } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: '{"temp":31}' },
      { role: 'assistant', content: 'It is 31C.' },
    ]);
    expect(items).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'weather?' }] },
      { type: 'function_call', call_id: 'c1', name: 'get_weather', arguments: '{"city":"Osaka"}' },
      { type: 'function_call_output', call_id: 'c1', output: '{"temp":31}' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It is 31C.' }] },
    ]);
  });

  it('maps OpenAI tool names bidirectionally within Claude MCP 64-char limit (default llmpipe + custom prefix)', () => {
    const longName = 'a_very_long_tool_name_that_exceeds_sixty_four_characters_when_prefixed_by_mcp_llmpipe';
    const mapper = buildToolNameMapper([
      { type: 'function', function: { name: 'get_weather' } },
      { type: 'function', function: { name: longName } },
      { type: 'function', function: { name: 'ns.dot:tool' } },
    ]);
    for (const [full, ext] of mapper.fullToExt.entries()) {
      expect(full.length).toBeLessThanOrEqual(64);
      expect(full.startsWith('mcp__llmpipe__')).toBe(true);
      expect(mapper.extToInt.has(ext)).toBe(true);
    }
    expect(mapper.fullToExt.get('mcp__llmpipe__get_weather')).toBe('get_weather');

    const custom = buildToolNameMapper([{ type: 'function', function: { name: 'ping' } }], 'sdk');
    expect(custom.fullToExt.get('mcp__sdk__ping')).toBe('ping');
  });

  it('builds Claude multimodal base64 image & PDF blocks and rejects remote/unsupported URLs', () => {
    const blocks = buildClaudeUserContentBlocks([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is in this image?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
          { type: 'file', file: { file_data: 'data:application/pdf;base64,JVBERi0=' } },
        ],
      },
    ]);
    expect(blocks).toEqual([
      { type: 'text', text: 'What is in this image?' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } },
    ]);

    expect(() =>
      buildClaudeUserContentBlocks([
        { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/pic.png' } }] },
      ]),
    ).toThrow(/base64 data:image/);

    expect(() =>
      buildClaudeUserContentBlocks([
        { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/svg+xml;base64,PHN2Zz4=' } }] },
      ]),
    ).toThrow(/Unsupported image media type/);
  });

  it('converts OpenAI Responses API input items to canonical messages and rejects item_reference', () => {
    const msgs = convertResponsesInputToMessages(
      [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'check image' },
            { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
          ],
        },
        { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'done' },
      ],
      'Be terse.',
    );
    expect(msgs).toEqual([
      { role: 'system', content: 'Be terse.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'check image' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'done' },
    ]);

    expect(() => convertResponsesInputToMessages([{ type: 'item_reference', id: 'rs_123' }], undefined)).toThrow(
      /item_reference/,
    );

    // P1-8 & P2-5: input_file with file_data passes through; unsupported file_id & missing call_id reject with 400
    const pdfMsgs = convertResponsesInputToMessages(
      [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_file', file_data: 'data:application/pdf;base64,JVBERi0=' }],
        },
      ],
      undefined,
    );
    expect(pdfMsgs[0]?.content).toEqual([{ type: 'file', file: { file_data: 'data:application/pdf;base64,JVBERi0=' } }]);

    expect(() =>
      convertResponsesInputToMessages(
        [{ type: 'message', role: 'user', content: [{ type: 'input_image', file_id: 'file_123' }] }],
        undefined,
      ),
    ).toThrow(/image_url/);

    expect(() =>
      convertResponsesInputToMessages([{ type: 'function_call_output', output: 'orphan' }], undefined),
    ).toThrow(/call_id/);
  });

  it('parses agy models and usage tables', () => {
    const models = parseAgyModelsOutput(
      'Fetching...\ngemini-4-neon-high\tGemini Neon (High)\nclaude-opus-5-5-high\tClaude Opus\n',
    );
    expect(models.map((m) => m.id)).toEqual(['agy/gemini-4-neon-high', 'agy/claude-opus-5-5-high']);

    const ocModels = parseOpenCodeModelsOutput(
      'opencode/big-pickle\nopenrouter/anthropic/claude-sonnet-4.5\nnot-a-model\n',
    );
    expect(ocModels.map((m) => m.id)).toEqual(['opencode/big-pickle', 'openrouter/anthropic/claude-sonnet-4.5']);

    const usage = parseAgyUsageOutput(
      'Gemini Models\tWeekly Limit Remaining\t99%\t2026-12-27T00:00:00Z\nGemini Models\tFive Hour Limit Remaining\t95%\t2026-12-26T22:00:00Z\n',
    );
    expect(usage).toEqual({
      gemini: {
        weekly_remaining_percent: 99,
        weekly_resets_at: '2026-12-27T00:00:00Z',
        five_hour_remaining_percent: 95,
        five_hour_resets_at: '2026-12-26T22:00:00Z',
      },
    });
  });

  it('RunningSemaphore hands off permits directly without allowing barging above max (P1 #13)', async () => {
    const sem = new RunningSemaphore(1);
    const r1 = await sem.acquire();
    let maxObserved = sem.active;
    const p2 = sem.acquire().then((r) => {
      maxObserved = Math.max(maxObserved, sem.active);
      return r;
    });
    // Release r1 and synchronously try to barge with a 3rd caller
    r1();
    let p3Acquired = false;
    const p3 = sem.acquire().then((r) => {
      p3Acquired = true;
      maxObserved = Math.max(maxObserved, sem.active);
      return r;
    });
    const r2 = await p2;
    expect(maxObserved).toBe(1);
    expect(p3Acquired).toBe(false);
    r2();
    const r3 = await p3;
    expect(p3Acquired).toBe(true);
    expect(maxObserved).toBe(1);
    r3();
    expect(sem.active).toBe(0);
  });

  it('normalizes codex, claude, and agy quotas and bounds TelemetryHub ring buffer', () => {
    const futureSec = Math.floor((Date.now() + 3_600_000) / 1000);
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const codexQ = normalizeCodexQuota({
      rateLimits: {
        planType: 'plus',
        primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: futureSec },
        secondary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: futureSec + 86_400 },
      },
    });
    expect(codexQ.plan).toBe('plus');
    expect(codexQ.windows).toHaveLength(2);
    expect(codexQ.windows[0]).toMatchObject({ name: '5h', usedPercent: 18, remainingPercent: 82 });
    // Round-5 P1-2: usedPercent: 1 MUST stay 1% used (99% remaining), NOT 100%!
    expect(codexQ.windows[1]).toMatchObject({ name: 'weekly', usedPercent: 1, remainingPercent: 99 });

    // Round-5 P1-1 + P1-2 + P1-3: unifiedWindows, utilization > 1, rejected w/o utilization, distinct opus/sonnet, expired resetsAt
    const claudeQ1 = normalizeClaudeQuota({
      status: 'allowed',
      isUsingOverage: false,
      unifiedWindows: {
        five_hour: { utilization: 0.25, resetsAt: new Date(Date.now() + 60_000).toISOString() },
        seven_day_opus: { utilization: 1.02, resetsAt: new Date(Date.now() + 60_000).toISOString() },
        seven_day_sonnet: { utilization: 0.4, resetsAt: pastIso },
      },
    });
    expect(claudeQ1.overage).toBe(false);
    expect(claudeQ1.windows.find((w) => w.name === '5h')).toMatchObject({ usedPercent: 25, remainingPercent: 75 });
    expect(claudeQ1.windows.find((w) => w.name === 'weekly-opus')).toMatchObject({ usedPercent: 100, remainingPercent: 0 });
    expect(claudeQ1.windows.find((w) => w.name === 'weekly-sonnet')).toMatchObject({
      usedPercent: null,
      remainingPercent: null,
    });
    const claudeRej = normalizeClaudeQuota({ rateLimitType: 'five_hour', status: 'rejected' });
    expect(claudeRej.windows[0]).toMatchObject({ name: '5h', usedPercent: 100, remainingPercent: 0 });

    const agyQ = normalizeAgyQuota({
      gemini: { five_hour_remaining_percent: 95, weekly_remaining_percent: 99 },
      claude_gpt: { five_hour_remaining_percent: 80 },
    });
    expect(agyQ.windows.map((w) => [w.name, w.remainingPercent])).toEqual([
      ['gemini-5h', 95],
      ['gemini-weekly', 99],
      ['claude/gpt-5h', 80],
    ]);

    const hub = new TelemetryHub(2);
    const seen: string[] = [];
    const unsub = hub.subscribe((ev) => seen.push(ev.type));
    hub.recordRequestStart({ id: 'r1', api: 'chat', backend: 'codex', model: 'gpt-6.2-sol', stream: false });
    hub.recordRequestFinish({
      id: 'r1',
      api: 'chat',
      backend: 'codex',
      model: 'gpt-6.2-sol',
      sessionMode: 'live',
      stream: false,
      status: 200,
      durationMs: 120,
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 80 } },
    });
    hub.recordRequestFinish({
      id: 'r2',
      api: 'responses',
      backend: 'claude',
      model: 'sonnet',
      sessionMode: 'one-shot',
      stream: true,
      status: 200,
      durationMs: 250,
    });
    hub.recordRequestFinish({
      id: 'r3',
      api: 'mcp',
      backend: 'agy',
      model: 'gemini-4-neon',
      sessionMode: 'agent',
      stream: false,
      status: 502,
      durationMs: 500,
      error: 'boom',
    });
    unsub();
    expect(hub.getLogs(10).map((l) => l.id)).toEqual(['r2', 'r3']);
    expect(hub.getSummary()).toMatchObject({
      totalRequests: 3,
      errorRequests: 1,
      liveOrCachedHits: 1,
      totalPromptTokens: 100,
      totalCachedTokens: 80,
      totalCompletionTokens: 20,
    });
    expect(seen.filter((t) => t === 'request').length).toBe(4);
  });

  it('loads config.json fail-closed on malformed JSON and respects saved claudeModeAEnabled=false (Round-6 P1-3/P1-4)', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'llmpipe-cfg-'));
    try {
      saveUserConfig(tmpHome, {
        port: 43000,
        claudeModeAEnabled: false,
        allowedWorkspaces: [tmpHome],
      });
      // Empty / unrecognized env override MUST NOT flip claudeModeAEnabled back to true!
      const cfg = loadConfig({ HOME: os.homedir(), LLMPIPE_HOME: tmpHome, LLMPIPE_DISABLE_CLAUDE_MODE_A: '' });
      expect(cfg.port).toBe(43000);
      expect(cfg.claudeModeAEnabled).toBe(false);

      // Malformed config.json MUST throw instead of silently falling back
      fs.writeFileSync(path.join(tmpHome, 'config.json'), '{ invalid json');
      expect(() => loadConfig({ HOME: os.homedir(), LLMPIPE_HOME: tmpHome })).toThrow(/Failed to parse/);

      // Empty workspace entry in config.json MUST throw (not resolve to process.cwd()!)
      fs.writeFileSync(path.join(tmpHome, 'config.json'), JSON.stringify({ allowedWorkspaces: [''] }));
      expect(() => loadConfig({ HOME: os.homedir(), LLMPIPE_HOME: tmpHome })).toThrow(/Invalid configuration/);

      // Runtime hot-reload: picks up newly added workspaces & disabledBackends live, keeps last good policy if malformed!
      const ws2 = fs.mkdtempSync(path.join(os.tmpdir(), 'llmpipe-ws2-'));
      try {
        saveUserConfig(tmpHome, { allowedWorkspaces: [tmpHome], allowYolo: false, disabledBackends: [] });
        const liveCfg = loadConfig({ HOME: os.homedir(), LLMPIPE_HOME: tmpHome });
        expect(liveCfg.allowedWorkspaces).toEqual([tmpHome]);
        expect(liveCfg.disabledBackends).toEqual([]);
        expect(reloadRuntimePolicy(liveCfg)).toBe(false);

        // Update config.json (add ws2 + enable yolo + disable codex & grok)
        saveUserConfig(tmpHome, {
          allowedWorkspaces: [tmpHome, ws2],
          allowYolo: true,
          disabledBackends: ['grok', 'codex'],
        });
        expect(reloadRuntimePolicy(liveCfg)).toBe(true);
        expect(liveCfg.allowedWorkspaces).toEqual([tmpHome, ws2]);
        expect(liveCfg.allowYolo).toBe(true);
        expect(liveCfg.disabledBackends).toEqual(['codex', 'grok']);

        // Env override LLMPIPE_DISABLED_BACKENDS stays sticky over config.json
        const envCfg = loadConfig({
          HOME: os.homedir(),
          LLMPIPE_HOME: tmpHome,
          LLMPIPE_DISABLED_BACKENDS: 'agy, unknown, claude',
        });
        expect(envCfg.disabledBackends).toEqual(['agy', 'claude']);
        expect(envCfg.disabledBackendsFromEnv).toBe(true);

        // Case-insensitive disabledBackends in config.json loads cleanly (R11 P2-6)
        fs.writeFileSync(
          liveCfg.configPath,
          JSON.stringify({ allowedWorkspaces: [tmpHome, ws2], allowYolo: true, disabledBackends: ['Codex', ' GROK '] }),
        );
        const futureCase = new Date(Date.now() + 2000);
        fs.utimesSync(liveCfg.configPath, futureCase, futureCase);
        expect(loadConfig({ HOME: os.homedir(), LLMPIPE_HOME: tmpHome }).disabledBackends).toEqual(['codex', 'grok']);

        // Malformed edit MUST fail-closed (retain previous valid policy!)
        fs.writeFileSync(liveCfg.configPath, '{ broken');
        const future2 = new Date(Date.now() + 4000);
        fs.utimesSync(liveCfg.configPath, future2, future2);
        expect(reloadRuntimePolicy(liveCfg)).toBe(false);
        expect(liveCfg.allowedWorkspaces).toEqual([tmpHome, ws2]);
        expect(liveCfg.disabledBackends).toEqual(['codex', 'grok']);
      } finally {
        fs.rmSync(ws2, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('extracts SGR mouse clicks, wheels, and preserves non-mouse keys and split chunks', () => {
    const res1 = extractSgrMouseEvents('a\x1b[<0;42;2M\x1b[<0;42;2m\x1b[<64;10;15M\x1b[<65;10;15Mb\x1b[<0;5');
    expect(res1.passthrough).toBe('ab');
    expect(res1.remainder).toBe('\x1b[<0;5');
    expect(res1.events).toEqual([
      { kind: 'press', button: 0, col: 42, row: 2 },
      { kind: 'release', button: 0, col: 42, row: 2 },
      { kind: 'wheel-up', button: 0, col: 10, row: 15 },
      { kind: 'wheel-down', button: 1, col: 10, row: 15 },
    ]);

    const res2 = extractSgrMouseEvents(res1.remainder + ';14M');
    expect(res2.passthrough).toBe('');
    expect(res2.remainder).toBe('');
    expect(res2.events).toEqual([{ kind: 'press', button: 0, col: 5, row: 14 }]);
  });

  it('flushes standalone Esc key within 30ms without swallowing or merging (Round-8 P1-1)', async () => {
    const src = new PassThrough() as unknown as NodeJS.ReadStream;
    const out = new PassThrough() as unknown as NodeJS.WriteStream;
    const ctl = createMouseAwareStdin(src, out, () => {});
    const chunks: string[] = [];
    ctl.stdin.on('data', (c) => chunks.push(String(c)));
    (src as unknown as PassThrough).write('\x1b');
    expect(chunks).toEqual([]);
    await new Promise((r) => setTimeout(r, 60));
    expect(chunks.join('')).toBe('\x1b');
    ctl.dispose();
  });

  it('escapes launchd/systemd service definitions safely and supports settings/token/reset lifecycle', () => {
    const plist = buildLaunchdPlist({
      nodeBin: '/opt/node & bin/node',
      cliScript: '/Users/me/<test>/cli.js',
      llmpipeHome: '/Users/me/.llmpipe',
      userHome: '/Users/me',
      pathEnv: '/usr/bin:/bin',
    });
    expect(plist).toContain('&amp;');
    expect(plist).toContain('&lt;test&gt;');
    expect(plist).toContain('<key>RunAtLoad</key>');
    expect(plist).toContain('gateway.log');

    const unit = buildSystemdUnit({
      nodeBin: '/usr/bin/node',
      cliScript: '/home/u/dir "1"%$2/cli.js',
      llmpipeHome: '/home/u/.llmpipe',
      userHome: '/home/u',
      pathEnv: '/usr/bin:/bin',
    });
    expect(unit).toContain('ExecStart="/usr/bin/node" "/home/u/dir \\"1\\"%%$$2/cli.js" serve');

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'llmpipe-svc-'));
    try {
      // Round-8 P1-4: Only treat app dir as llmpipe-owned when package.json declares name="llmpipe"
      const fakeApp = path.join(tmpHome, 'app');
      fs.mkdirSync(fakeApp, { recursive: true });
      fs.writeFileSync(path.join(fakeApp, 'package.json'), JSON.stringify({ name: 'other-project' }));
      expect(isLlmpipeOwnedAppDir(fakeApp)).toBe(false);
      fs.writeFileSync(path.join(fakeApp, 'package.json'), JSON.stringify({ name: 'llmpipe' }));
      expect(isLlmpipeOwnedAppDir(fakeApp)).toBe(true);

      updateGatewaySettings(tmpHome, { port: 43210, allowYolo: true });
      const loaded = loadConfig({ HOME: os.homedir(), LLMPIPE_HOME: tmpHome });
      expect(loaded.port).toBe(43210);
      expect(loaded.allowYolo).toBe(true);

      const tok1 = rotateAgentToken(tmpHome);
      const tok2 = rotateAgentToken(tmpHome);
      expect(tok1).toHaveLength(48);
      expect(tok2).toHaveLength(48);
      expect(tok1).not.toBe(tok2);

      const { newAgentToken } = resetGatewayConfig(tmpHome);
      expect(newAgentToken).toHaveLength(48);
      expect(newAgentToken).not.toBe(tok2);
      expect(fs.existsSync(path.join(tmpHome, 'config.json'))).toBe(false);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('detects install methods (managed/source/symlink/pnpm/npm/unknown), handles build rollback & pending recovery, and blocks dirty trees (Round-9 P1-1/2/3)', async () => {
    const { execFileSync } = await import('node:child_process');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llmpipe-upd-'));
    const homeDir = path.join(tmpRoot, 'home');
    const symHomeDir = path.join(tmpRoot, 'sym-home');
    const remoteDir = path.join(tmpRoot, 'remote.git');
    const appDir = path.join(homeDir, 'app');
    const srcDir = path.join(tmpRoot, 'src-repo');
    const npmRoot = path.join(tmpRoot, 'npm-global');
    const pnpmRoot = path.join(tmpRoot, 'pnpm-global');
    const unknownDir = path.join(tmpRoot, 'unknown-copy');
    try {
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(symHomeDir, { recursive: true });
      fs.mkdirSync(path.join(npmRoot, 'llmpipe', 'dist'), { recursive: true });
      fs.mkdirSync(path.join(pnpmRoot, 'llmpipe', 'dist'), { recursive: true });
      fs.mkdirSync(path.join(unknownDir, 'dist'), { recursive: true });

      // P1-2: Distinguish global-npm vs global-pnpm vs unknown
      expect(
        detectInstallMethod(homeDir, path.join(npmRoot, 'llmpipe', 'dist', 'cli.js'), {
          npmGlobalRoot: npmRoot,
          pnpmGlobalRoot: pnpmRoot,
        }).method,
      ).toBe('global-npm');
      expect(
        detectInstallMethod(homeDir, path.join(pnpmRoot, 'llmpipe', 'dist', 'cli.js'), {
          npmGlobalRoot: npmRoot,
          pnpmGlobalRoot: pnpmRoot,
        }).method,
      ).toBe('global-pnpm');
      expect(
        detectInstallMethod(homeDir, path.join(unknownDir, 'dist', 'cli.js'), {
          npmGlobalRoot: npmRoot,
          pnpmGlobalRoot: pnpmRoot,
        }).method,
      ).toBe('unknown');
      await expect(
        performSelfUpdate(
          { home: homeDir, host: '127.0.0.1', port: 42069 },
          {
            checkOnly: false,
            cliScriptPath: path.join(unknownDir, 'dist', 'cli.js'),
            npmGlobalRoot: npmRoot,
            pnpmGlobalRoot: pnpmRoot,
          },
        ),
      ).rejects.toThrow(/Cannot auto-update/);

      execFileSync('git', ['init', '--bare', remoteDir], { stdio: 'ignore' });
      execFileSync('git', ['clone', remoteDir, srcDir], { stdio: 'ignore' });
      execFileSync('git', ['-C', srcDir, 'config', 'user.email', 'test@example.com']);
      execFileSync('git', ['-C', srcDir, 'config', 'user.name', 'Test']);
      fs.writeFileSync(path.join(srcDir, 'package.json'), JSON.stringify({ name: 'llmpipe', version: '1.0.0' }));
      fs.writeFileSync(path.join(srcDir, '.gitignore'), 'dist/\n');
      fs.mkdirSync(path.join(srcDir, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(srcDir, 'dist', 'cli.js'), '#!/usr/bin/env node\n');
      execFileSync('git', ['-C', srcDir, 'add', 'package.json', '.gitignore'], { stdio: 'ignore' });
      execFileSync('git', ['-C', srcDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
      execFileSync('git', ['-C', srcDir, 'branch', '-M', 'main'], { stdio: 'ignore' });
      execFileSync('git', ['-C', srcDir, 'push', '-u', 'origin', 'main'], { stdio: 'ignore' });

      // P1-3: Symlinked `~/.llmpipe/app -> srcDir` MUST be classified as source-git (never managed-git!)
      fs.symlinkSync(srcDir, path.join(symHomeDir, 'app'));
      expect(detectInstallMethod(symHomeDir, path.join(srcDir, 'dist', 'cli.js')).method).toBe('source-git');

      // Clone into real managed `~/.llmpipe/app`
      execFileSync('git', ['clone', '--branch', 'main', remoteDir, appDir], { stdio: 'ignore' });
      fs.mkdirSync(path.join(appDir, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(appDir, 'dist', 'cli.js'), '#!/usr/bin/env node\n');
      expect(detectInstallMethod(homeDir, path.join(appDir, 'dist', 'cli.js')).method).toBe('managed-git');
      expect(detectInstallMethod(homeDir, path.join(srcDir, 'dist', 'cli.js')).method).toBe('source-git');

      // Up-to-date check succeeds cleanly
      const upToDate = await performSelfUpdate(
        { home: homeDir, host: '127.0.0.1', port: 42069 },
        { checkOnly: true, cliScriptPath: path.join(appDir, 'dist', 'cli.js') },
      );
      expect(upToDate.status).toBe('up-to-date');

      // Push a new commit to remote -> checkOnly detects update-available
      fs.writeFileSync(path.join(srcDir, 'README.md'), 'v2\n');
      execFileSync('git', ['-C', srcDir, 'add', 'README.md'], { stdio: 'ignore' });
      execFileSync('git', ['-C', srcDir, 'commit', '-m', 'update'], { stdio: 'ignore' });
      execFileSync('git', ['-C', srcDir, 'push', 'origin', 'main'], { stdio: 'ignore' });

      // P2-2: Local commit ahead of origin on source-git reports up-to-date (not false update)
      fs.writeFileSync(path.join(srcDir, 'LOCAL.md'), 'ahead\n');
      execFileSync('git', ['-C', srcDir, 'add', 'LOCAL.md'], { stdio: 'ignore' });
      execFileSync('git', ['-C', srcDir, 'commit', '-m', 'local-ahead'], { stdio: 'ignore' });
      const aheadRes = await performSelfUpdate(
        { home: homeDir, host: '127.0.0.1', port: 42069 },
        { checkOnly: true, cliScriptPath: path.join(srcDir, 'dist', 'cli.js') },
      );
      expect(aheadRes.status).toBe('up-to-date');

      const avail = await performSelfUpdate(
        { home: homeDir, host: '127.0.0.1', port: 42069 },
        { checkOnly: true, cliScriptPath: path.join(appDir, 'dist', 'cli.js') },
      );
      expect(avail.status).toBe('update-available');
      expect(avail.previousCommit).not.toBe(avail.currentCommit);

      // P1-1: Build failure rolls HEAD back; subsequent retry succeeds instead of falsely saying up-to-date
      const shaBeforeFail = execFileSync('git', ['-C', appDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      await expect(
        performSelfUpdate(
          { home: homeDir, host: '127.0.0.1', port: 42069 },
          {
            checkOnly: false,
            cliScriptPath: path.join(appDir, 'dist', 'cli.js'),
            installAndBuildOverride: async () => {
              throw new Error('simulated build failure');
            },
          },
        ),
      ).rejects.toThrow(/simulated build failure/);
      const shaAfterFail = execFileSync('git', ['-C', appDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      expect(shaAfterFail).toBe(shaBeforeFail);

      // Retry with working build succeeds cleanly and clears pending marker
      const recovered = await performSelfUpdate(
        { home: homeDir, host: '127.0.0.1', port: 42069 },
        {
          checkOnly: false,
          cliScriptPath: path.join(appDir, 'dist', 'cli.js'),
          installAndBuildOverride: async () => {},
        },
      );
      expect(recovered.status).toBe('updated');
      expect(fs.existsSync(path.join(appDir, '.git', 'llmpipe-update-pending'))).toBe(false);

      // Dirty tracked file MUST refuse update
      fs.writeFileSync(path.join(appDir, 'package.json'), '{"name":"llmpipe","dirty":true}');
      fs.writeFileSync(path.join(srcDir, 'README.md'), 'v3\n');
      execFileSync('git', ['-C', srcDir, 'add', 'README.md'], { stdio: 'ignore' });
      execFileSync('git', ['-C', srcDir, 'commit', '-m', 'update2'], { stdio: 'ignore' });
      execFileSync('git', ['-C', srcDir, 'push', 'origin', 'main'], { stdio: 'ignore' });
      await expect(
        performSelfUpdate(
          { home: homeDir, host: '127.0.0.1', port: 42069 },
          { checkOnly: false, cliScriptPath: path.join(appDir, 'dist', 'cli.js') },
        ),
      ).rejects.toThrow(/Uncommitted changes/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('inspects backend CLI versions and upgrades a single provider via its official native command', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llmpipe-cli-upg-'));
    const homeDir = path.join(tmpRoot, 'home');
    const fakeBin = path.join(tmpRoot, 'fake-codex');
    const fakeGrok = path.join(tmpRoot, 'fake-grok');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(fakeGrok, '#!/bin/sh\n', { mode: 0o755 });
    try {
      const cfgStub = {
        home: homeDir,
        emptyCwd: tmpRoot,
        codexHome: path.join(tmpRoot, '.codex'),
        claudeConfigDir: null,
        agyBin: null,
        claudeBin: null,
        codexBin: fakeBin,
        grokBin: fakeGrok,
        opencodeBin: null,
      };

      // Missing CLI reports installed=false and upgrade rejects cleanly
      const missing = await inspectBackendCliVersion('agy', cfgStub);
      expect(missing.installed).toBe(false);
      await expect(upgradeBackendCli('agy', cfgStub)).rejects.toThrow(/not installed/);

      // Grok --check parses JSON update status
      const grokInfo = await inspectBackendCliVersion('grok', cfgStub, {
        checkLatest: true,
        execOverride: async (_file, args) => {
          if (args[0] === '--version') return { stdout: 'grok 2.0.31\n', stderr: '' };
          if (args[0] === 'update' && args.includes('--check')) {
            return { stdout: JSON.stringify({ updateAvailable: true, latestVersion: '2.0.32' }), stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      });
      expect(grokInfo.installed).toBe(true);
      expect(grokInfo.currentVersion).toBe('grok 2.0.31');
      expect(grokInfo.updateAvailable).toBe(true);
      expect(grokInfo.latestVersion).toBe('2.0.32');

      // Single-provider upgrade captures before -> after version diff using native `update` arg
      let codexVer = 'codex-cli 0.180.0';
      const seenCalls: string[][] = [];
      const res1 = await upgradeBackendCli('codex', cfgStub, {
        execOverride: async (_file, args) => {
          seenCalls.push(args);
          if (args[0] === '--version') return { stdout: `${codexVer}\n`, stderr: '' };
          if (args[0] === 'update') {
            codexVer = 'codex-cli 0.181.0';
            return { stdout: 'Updated codex-cli to 0.181.0\n', stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      });
      expect(seenCalls).toEqual([['--version'], ['update'], ['--version']]);
      expect(res1.status).toBe('upgraded');
      expect(res1.previousVersion).toBe('codex-cli 0.180.0');
      expect(res1.currentVersion).toBe('codex-cli 0.181.0');
      expect(res1.message).toContain('0.180.0 → codex-cli 0.181.0');

      // Re-running when already up to date reports status='up-to-date' (stdout wins over stderr warnings!)
      const res2 = await upgradeBackendCli('codex', cfgStub, {
        execOverride: async (_file, args) => {
          if (args[0] === '--version') return { stdout: `${codexVer}\n`, stderr: '' };
          return { stdout: 'Already up to date\n', stderr: 'npm notice New minor version of npm available\n' };
        },
      });
      expect(res2.status).toBe('up-to-date');
      expect(res2.outputSummary).toBe('Already up to date');

      // Agy / vendor wording ("You are already on the latest version." / "up-to-date") also reports 'up-to-date'
      const resAgyUpToDate = await upgradeBackendCli('codex', cfgStub, {
        execOverride: async (_file, args) => {
          if (args[0] === '--version') return { stdout: `${codexVer}\n`, stderr: '' };
          return { stdout: '✓ You are already on the latest version.\n', stderr: '' };
        },
      });
      expect(resAgyUpToDate.status).toBe('up-to-date');

      // Package-manager notice with unchanged version reports status='unchanged' (not falsely 'up-to-date')
      const res3 = await upgradeBackendCli('codex', cfgStub, {
        execOverride: async (_file, args) => {
          if (args[0] === '--version') return { stdout: `${codexVer}\n`, stderr: '' };
          return { stdout: 'Installed via Homebrew; run `brew upgrade codex`\n', stderr: '' };
        },
      });
      expect(res3.status).toBe('unchanged');
      expect(res3.outputSummary).toContain('brew upgrade');

      // Post-upgrade broken binary (`--version` fails after exit 0) MUST throw instead of reporting up-to-date!
      let verCall = 0;
      await expect(
        upgradeBackendCli('codex', cfgStub, {
          execOverride: async (_file, args) => {
            if (args[0] === '--version') {
              verCall += 1;
              if (verCall === 1) return { stdout: `${codexVer}\n`, stderr: '' };
              throw new Error('ENOENT');
            }
            return { stdout: 'ok\n', stderr: '' };
          },
        }),
      ).rejects.toThrow(/failed afterward/);

      // Non-zero check exit that still prints JSON on stdout is parsed cleanly
      const grokNonZero = await inspectBackendCliVersion('grok', cfgStub, {
        checkLatest: true,
        execOverride: async (_file, args) => {
          if (args[0] === '--version') return { stdout: 'grok 2.0.31\n', stderr: '' };
          const err = new Error('exit 1') as Error & { stdout?: string };
          err.stdout = JSON.stringify({ updateAvailable: true, latestVersion: '2.0.99' });
          throw err;
        },
      });
      expect(grokNonZero.checkStatus).toBe('ok');
      expect(grokNonZero.updateAvailable).toBe(true);
      expect(grokNonZero.latestVersion).toBe('2.0.99');

      // Clean semver extraction handles v-prefixed, suffix-decorated, punctuation, and GitHub tag formats
      expect(extractStrictSemver('1.6.6')).toBe('1.6.6');
      expect(extractStrictSemver('V1.2.3')).toBe('1.2.3');
      expect(extractStrictSemver('Version 1.2.3.')).toBe('1.2.3');
      expect(extractStrictSemver('1.2.3-beta.')).toBe('1.2.3-beta');
      expect(extractStrictSemver('2.1.358 (Claude Code)')).toBe('2.1.358');
      expect(extractStrictSemver('codex-cli 0.180.0')).toBe('0.180.0');
      expect(extractStrictSemver('grok 2.0.31 (6601fc1d2)')).toBe('2.0.31');
      expect(extractStrictSemver('opencode v2.6.7')).toBe('2.6.7');
      expect(extractStrictSemver('rust-v0.180.0')).toBe('0.180.0');
      expect(extractStrictSemver('0.181.0-alpha.10')).toBe('0.181.0-alpha.10');
      expect(extractStrictSemver('1.2.3.4')).toBeNull();
      expect(formatCliVersion('grok 2.0.31 (6601fc1d2)')).toBe('2.0.31');
      expect(formatCliVersion('opencode v2.6.7')).toBe('2.6.7');
      expect(formatCliVersion(null)).toBe('-');

      // Upstream latest-version checks across text-url, npm, github-release (302 + API fallback), and unsupported
      const claudeCfgDir = path.join(tmpRoot, '.claude-stable');
      fs.mkdirSync(claudeCfgDir, { recursive: true });
      const fullCfgStub = {
        ...cfgStub,
        agyBin: fakeBin,
        claudeBin: fakeBin,
        opencodeBin: fakeBin,
      };
      const makeResp = (status: number, body: string, headers: Record<string, string> = {}) =>
        new Response(body, { status, headers });

      // agy checks official https://antigravity.google/api/releases.json -> latest.cli.version
      const agyUpdateCheck = await inspectBackendCliVersion('agy', fullCfgStub, {
        checkLatest: true,
        execOverride: async () => ({ stdout: '1.6.5\n', stderr: '' }),
        fetchOverride: (async (url: string | URL) => {
          if (String(url) === 'https://antigravity.google/api/releases.json') {
            return makeResp(200, JSON.stringify({ latest: { cli: { version: '1.6.6' } } }));
          }
          return makeResp(404, '');
        }) as unknown as typeof fetch,
      });
      expect(agyUpdateCheck.checkStatus).toBe('ok');
      expect(agyUpdateCheck.latestVersion).toBe('1.6.6');
      expect(agyUpdateCheck.updateAvailable).toBe(true);

      // agy local ahead of published releases.json reports up-to-date
      const agyAheadCheck = await inspectBackendCliVersion('agy', fullCfgStub, {
        checkLatest: true,
        execOverride: async () => ({ stdout: '1.6.7\n', stderr: '' }),
        fetchOverride: (async () =>
          makeResp(200, JSON.stringify({ latest: { cli: { version: '1.6.6' } } }))) as unknown as typeof fetch,
      });
      expect(agyAheadCheck.checkStatus).toBe('ok');
      expect(agyAheadCheck.latestVersion).toBe('1.6.6');
      expect(agyAheadCheck.updateAvailable).toBe(false);

      // claude falls back from GCS 503 to npm registry
      const claudeCheck = await inspectBackendCliVersion('claude', fullCfgStub, {
        checkLatest: true,
        execOverride: async () => ({ stdout: '2.1.358 (Claude Code)\n', stderr: '' }),
        fetchOverride: (async (url: string | URL) => {
          const u = String(url);
          if (u.includes('storage.googleapis.com')) return makeResp(503, 'unavailable');
          if (u.includes('registry.npmjs.org/@anthropic-ai/claude-code/latest')) {
            return makeResp(200, JSON.stringify({ version: '2.1.360' }));
          }
          return makeResp(404, '');
        }) as unknown as typeof fetch,
      });
      expect(claudeCheck.checkStatus).toBe('ok');
      expect(claudeCheck.latestVersion).toBe('2.1.360');
      expect(claudeCheck.updateAvailable).toBe(true);

      // R17 P2-5: claude stable channel respects settings.json autoUpdatesChannel="stable"
      fs.writeFileSync(path.join(claudeCfgDir, 'settings.json'), JSON.stringify({ autoUpdatesChannel: 'stable' }));
      const stableUrls: string[] = [];
      const claudeStable = await inspectBackendCliVersion(
        'claude',
        { ...fullCfgStub, claudeConfigDir: claudeCfgDir },
        {
          checkLatest: true,
          execOverride: async () => ({ stdout: '2.1.352 (Claude Code)\n', stderr: '' }),
          fetchOverride: (async (url: string | URL) => {
            const u = String(url);
            stableUrls.push(u);
            if (u.endsWith('/claude-code-releases/stable')) return makeResp(200, '2.1.352\n');
            return makeResp(404, '');
          }) as unknown as typeof fetch,
        },
      );
      expect(stableUrls[0]).toContain('/claude-code-releases/stable');
      expect(claudeStable.checkStatus).toBe('ok');
      expect(claudeStable.latestVersion).toBe('2.1.352');
      expect(claudeStable.updateAvailable).toBe(false);

      // codex npm up-to-date + fallback to GitHub 302 redirect (rust-v tag) + prerelease comparison
      const codexUpToDate = await inspectBackendCliVersion('codex', fullCfgStub, {
        checkLatest: true,
        execOverride: async () => ({ stdout: 'codex-cli 0.180.0\n', stderr: '' }),
        fetchOverride: (async () => makeResp(200, JSON.stringify({ version: '0.180.0' }))) as unknown as typeof fetch,
      });
      expect(codexUpToDate.checkStatus).toBe('ok');
      expect(codexUpToDate.latestVersion).toBe('0.180.0');
      expect(codexUpToDate.updateAvailable).toBe(false);

      const codexAhead = await inspectBackendCliVersion('codex', fullCfgStub, {
        checkLatest: true,
        execOverride: async () => ({ stdout: 'codex-cli 0.181.0-alpha.10\n', stderr: '' }),
        fetchOverride: (async () =>
          makeResp(200, JSON.stringify({ version: '0.181.0-alpha.2' }))) as unknown as typeof fetch,
      });
      expect(codexAhead.checkStatus).toBe('ok');
      expect(codexAhead.updateAvailable).toBe(false);

      const codexGhFallback = await inspectBackendCliVersion('codex', fullCfgStub, {
        checkLatest: true,
        execOverride: async () => ({ stdout: 'codex-cli 0.180.0\n', stderr: '' }),
        fetchOverride: (async (url: string | URL) => {
          const u = String(url);
          if (u.includes('registry.npmjs.org')) return makeResp(500, 'err');
          if (u.includes('github.com/openai/codex/releases/latest')) {
            return makeResp(302, '', { location: 'https://github.com/openai/codex/releases/tag/rust-v0.181.0' });
          }
          return makeResp(404, '');
        }) as unknown as typeof fetch,
      });
      expect(codexGhFallback.checkStatus).toBe('ok');
      expect(codexGhFallback.latestVersion).toBe('0.181.0');
      expect(codexGhFallback.updateAvailable).toBe(true);

      // opencode GitHub 302 redirect + GitHub REST API fallback when 302 fails + unparseable local version
      const opencodeCheck = await inspectBackendCliVersion('opencode', fullCfgStub, {
        checkLatest: true,
        execOverride: async () => ({ stdout: 'opencode v2.6.7\n', stderr: '' }),
        fetchOverride: (async (url: string | URL) => {
          if (String(url).includes('github.com/anomalyco/opencode/releases/latest')) {
            return makeResp(302, '', { location: 'https://github.com/anomalyco/opencode/releases/tag/v2.7.0' });
          }
          return makeResp(404, '');
        }) as unknown as typeof fetch,
      });
      expect(opencodeCheck.checkStatus).toBe('ok');
      expect(opencodeCheck.latestVersion).toBe('2.7.0');
      expect(opencodeCheck.updateAvailable).toBe(true);

      const opencodeApiFallback = await inspectBackendCliVersion('opencode', fullCfgStub, {
        checkLatest: true,
        execOverride: async () => ({ stdout: 'opencode dev-snapshot\n', stderr: '' }),
        fetchOverride: (async (url: string | URL) => {
          const u = String(url);
          if (u.includes('github.com/anomalyco/opencode/releases/latest')) return makeResp(502, 'bad gateway');
          if (u.includes('api.github.com/repos/anomalyco/opencode/releases/latest')) {
            return makeResp(200, JSON.stringify({ tag_name: 'v2.7.1' }));
          }
          return makeResp(404, '');
        }) as unknown as typeof fetch,
      });
      expect(opencodeApiFallback.checkStatus).toBe('ok');
      expect(opencodeApiFallback.latestVersion).toBe('2.7.1');
      expect(opencodeApiFallback.updateAvailable).toBeNull();

      // R17 P2-9: Oversized text response (>256B) and invalid JSON fail safely
      const oversizedCheck = await inspectBackendCliVersion('claude', fullCfgStub, {
        checkLatest: true,
        execOverride: async () => ({ stdout: '2.1.358\n', stderr: '' }),
        fetchOverride: (async (url: string | URL) => {
          if (String(url).includes('storage.googleapis.com')) return makeResp(200, '2.1.999\n' + 'x'.repeat(512));
          return makeResp(200, '{invalid json');
        }) as unknown as typeof fetch,
      });
      expect(oversizedCheck.checkStatus).toBe('failed');
      expect(oversizedCheck.latestVersion).toBeNull();

      // R17 P2-10: Escaped ANSI control chars inside grok JSON are stripped post-parse, and version-only / bool-only work
      const grokEscapedAnsi = await inspectBackendCliVersion('grok', fullCfgStub, {
        checkLatest: true,
        execOverride: async (_file, args) => {
          if (args[0] === '--version') return { stdout: 'grok 2.0.31\n', stderr: '' };
          return { stdout: '{"latestVersion":"\\u001b[31mweird-channel\\u001b[0m","updateAvailable":true}', stderr: '' };
        },
      });
      expect(grokEscapedAnsi.checkStatus).toBe('ok');
      expect(grokEscapedAnsi.latestVersion).toBe('weird-channel');
      expect(grokEscapedAnsi.latestVersion).not.toContain('\x1b');

      const grokVersionOnly = await inspectBackendCliVersion('grok', fullCfgStub, {
        checkLatest: true,
        execOverride: async (_file, args) => {
          if (args[0] === '--version') return { stdout: 'grok 2.0.31\n', stderr: '' };
          return { stdout: '{"latestVersion":"v2.0.35"}', stderr: '' };
        },
      });
      expect(grokVersionOnly.checkStatus).toBe('ok');
      expect(grokVersionOnly.latestVersion).toBe('2.0.35');
      expect(grokVersionOnly.updateAvailable).toBe(true);

      // R17 P2-3: Aborted signal short-circuits version checks cleanly
      const abortCtrl = new AbortController();
      abortCtrl.abort();
      const abortedCheck = await inspectBackendCliVersion('opencode', fullCfgStub, {
        checkLatest: true,
        signal: abortCtrl.signal,
        execOverride: async () => ({ stdout: 'opencode v2.6.7\n', stderr: '' }),
        fetchOverride: (async () => {
          throw new Error('should not fetch when aborted');
        }) as unknown as typeof fetch,
      });
      expect(abortedCheck.checkStatus).toBe('failed');

      // Network failure across all sources sets checkStatus='failed' cleanly
      const opencodeFailed = await inspectBackendCliVersion('opencode', fullCfgStub, {
        checkLatest: true,
        execOverride: async () => ({ stdout: 'opencode v2.6.7\n', stderr: '' }),
        fetchOverride: (async () => {
          throw new Error('offline');
        }) as unknown as typeof fetch,
      });
      expect(opencodeFailed.checkStatus).toBe('failed');
      expect(opencodeFailed.latestVersion).toBeNull();
      expect(opencodeFailed.updateAvailable).toBeNull();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports release-bundle detection, semver comparison, SHA-256 verification, and atomic symlink self-update', async () => {
    const crypto = await import('node:crypto');
    const { execFileSync } = await import('node:child_process');
    expect(compareSemver('v1.0.1', '1.0.0')).toBe(1);
    expect(compareSemver('1.0.0', 'v1.0.0')).toBe(0);
    expect(compareSemver('1.0.0-beta.1', '1.0.0')).toBe(-1);
    expect(compareSemver('1.0.0-beta.10', '1.0.0-beta.2')).toBe(1);
    expect(compareSemver('1.0.0-beta-3', '1.0.0-beta-2')).toBe(1);
    expect(
      parseSha256Sums(
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  llmpipe-v1.1.0.tar.gz\n',
        'llmpipe-v1.1.0.tar.gz',
      ),
    ).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llmpipe-rel-upd-'));
    const homeDir = path.join(tmpRoot, 'home');
    const relOld = path.join(homeDir, 'releases', 'v0.9.0');
    const relV1 = path.join(homeDir, 'releases', 'v1.0.0');
    const currentLink = path.join(homeDir, 'current');
    try {
      for (const [dir, ver] of [
        [relOld, '0.9.0'],
        [relV1, '1.0.0'],
      ] as const) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'llmpipe', version: ver }));
        fs.writeFileSync(path.join(dir, 'cli.mjs'), '#!/usr/bin/env node\n', { mode: 0o755 });
      }
      fs.symlinkSync(relV1, currentLink);

      const cliV1 = path.join(relV1, 'cli.mjs');
      expect(detectInstallMethod(homeDir, cliV1).method).toBe('release-bundle');

      // Up-to-date check
      const upToDate = await performSelfUpdate(
        { home: homeDir, host: '127.0.0.1', port: 42069 },
        {
          checkOnly: true,
          cliScriptPath: cliV1,
          releaseClientOverride: {
            fetchLatestTag: async () => 'v1.0.0',
            fetchAsset: async () => Buffer.alloc(0),
          },
        },
      );
      expect(upToDate.status).toBe('up-to-date');

      // Build a real v1.1.0 tarball for atomic update & SHA-256 tests
      const pkgStage = path.join(tmpRoot, 'pkg-v1.1.0');
      fs.mkdirSync(pkgStage, { recursive: true });
      fs.writeFileSync(path.join(pkgStage, 'package.json'), JSON.stringify({ name: 'llmpipe', version: '1.1.0' }));
      fs.writeFileSync(path.join(pkgStage, 'cli.mjs'), '#!/usr/bin/env node\nconsole.log("1.1.0");\n', { mode: 0o755 });
      const tarPath = path.join(tmpRoot, 'llmpipe-v1.1.0.tar.gz');
      execFileSync('tar', ['-czf', tarPath, '-C', pkgStage, '.']);
      const tarBuf = fs.readFileSync(tarPath);
      const validSha = crypto.createHash('sha256').update(tarBuf).digest('hex');

      // Bad SHA-256 MUST fail closed without touching `current`
      await expect(
        performSelfUpdate(
          { home: homeDir, host: '127.0.0.1', port: 42069 },
          {
            checkOnly: false,
            cliScriptPath: cliV1,
            releaseClientOverride: {
              fetchLatestTag: async () => 'v1.1.0',
              fetchAsset: async (_tag, file) =>
                file === 'SHA256SUMS.txt'
                  ? Buffer.from(`${'0'.repeat(64)}  llmpipe-v1.1.0.tar.gz\n`)
                  : tarBuf,
            },
          },
        ),
      ).rejects.toThrow(/SHA-256 verification failed/);
      expect(fs.realpathSync(currentLink)).toBe(fs.realpathSync(relV1));

      // Valid SHA-256 updates atomically, flips `current` -> v1.1.0, keeps v1.0.0, prunes v0.9.0
      const updated = await performSelfUpdate(
        { home: homeDir, host: '127.0.0.1', port: 42069 },
        {
          checkOnly: false,
          cliScriptPath: cliV1,
          releaseClientOverride: {
            fetchLatestTag: async () => 'v1.1.0',
            fetchAsset: async (_tag, file) =>
              file === 'SHA256SUMS.txt' ? Buffer.from(`${validSha}  llmpipe-v1.1.0.tar.gz\n`) : tarBuf,
          },
        },
      );
      expect(updated.status).toBe('updated');
      expect(updated.currentVersion).toBe('1.1.0');
      expect(fs.realpathSync(currentLink)).toBe(fs.realpathSync(path.join(homeDir, 'releases', 'v1.1.0')));
      expect(fs.existsSync(relV1)).toBe(true);
      expect(fs.existsSync(relOld)).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('covers Round 18 audit regressions (agent model prefix, Claude parts/errors/usage, replay spend, CLI subcommand)', () => {
    // P1-1 + R19 P1: Coding Agent model prefix normalization (preserves opencode/* built-in provider models)
    expect(normalizeAgentModelForBackend('codex', 'codex/gpt-6.2-sol')).toBe('gpt-6.2-sol');
    expect(normalizeAgentModelForBackend('claude', 'claude/sonnet')).toBe('sonnet');
    expect(normalizeAgentModelForBackend('opencode', 'opencode/big-pickle')).toBe('opencode/big-pickle');
    expect(normalizeAgentModelForBackend('opencode', 'opencode/opencode/big-pickle')).toBe('opencode/big-pickle');
    expect(normalizeAgentModelForBackend('opencode', 'opencode/anthropic/claude-sonnet-4')).toBe('anthropic/claude-sonnet-4');
    expect(normalizeAgentModelForBackend('opencode', 'anthropic/claude-sonnet-4')).toBe('anthropic/claude-sonnet-4');
    expect(normalizeAgentModelForBackend('codex', 'codex/')).toBeUndefined();
    expect(normalizeAgentModelForBackend('opencode', 'opencode/')).toBeUndefined();
    expect(() => normalizeAgentModelForBackend('codex', 'claude/sonnet')).toThrow(/does not match/);

    // P2-4: Claude Model API accepts input_file PDF and rejects unsupported content part types
    const pdfBlocks = buildClaudeUserContentBlocks([
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'summarize' },
          { type: 'input_file', file_data: 'data:application/pdf;base64,JVBERi0xLjQ=' },
        ],
      },
    ]);
    expect(pdfBlocks).toHaveLength(2);
    expect(pdfBlocks[1]?.type).toBe('document');
    expect(() =>
      buildClaudeUserContentBlocks([
        {
          role: 'user',
          content: [{ type: 'input_audio', input_audio: { data: 'abc', format: 'wav' } }],
        },
      ]),
    ).toThrow(/Unsupported content part type/);

    // P2-5: SDKResultError falls back to errors[]
    expect(extractClaudeResultError({ is_error: true, errors: ['quota exceeded', 'retry later'] }, 'fallback')).toBe(
      'quota exceeded; retry later',
    );
    expect(extractClaudeResultError({ is_error: true, result: 'explicit error', errors: ['ignored'] }, 'fallback')).toBe(
      'explicit error',
    );

    // P2-3 + R19 P2-1: Claude agent usage prefers modelUsage with cached_tokens + reasoning_tokens,
    // emits deltas on resumed sessions, and falls back to per-turn msg.usage when resuming without baseline
    const turn1 = extractClaudeAgentUsage({
      modelUsage: {
        'claude-sonnet': {
          inputTokens: 100,
          cacheReadInputTokens: 400,
          cacheCreationInputTokens: 50,
          outputTokens: 80,
          thinkingTokens: 30,
        },
        'claude-haiku': {
          inputTokens: 20,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          outputTokens: 10,
        },
      },
    });
    expect(turn1.usage).toEqual({
      prompt_tokens: 570,
      completion_tokens: 90,
      total_tokens: 660,
      prompt_tokens_details: { cached_tokens: 400 },
      completion_tokens_details: { reasoning_tokens: 30 },
    });

    const turn2Delta = extractClaudeAgentUsage(
      {
        modelUsage: {
          'claude-sonnet': {
            inputTokens: 140,
            cacheReadInputTokens: 900,
            cacheCreationInputTokens: 50,
            outputTokens: 130,
            thinkingTokens: 45,
          },
          'claude-haiku': {
            inputTokens: 20,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            outputTokens: 10,
          },
        },
      },
      { isResume: true, previousTotals: turn1.nextTotals! },
    );
    expect(turn2Delta.usage).toEqual({
      prompt_tokens: 540,
      completion_tokens: 50,
      total_tokens: 590,
      prompt_tokens_details: { cached_tokens: 500 },
      completion_tokens_details: { reasoning_tokens: 15 },
    });

    const coldResume = extractClaudeAgentUsage(
      {
        modelUsage: {
          'claude-sonnet': { inputTokens: 5000, cacheReadInputTokens: 10000, cacheCreationInputTokens: 0, outputTokens: 2000 },
        },
        usage: { input_tokens: 60, cache_read_input_tokens: 240, cache_creation_input_tokens: 0, output_tokens: 40 },
      },
      { isResume: true },
    );
    expect(coldResume.usage).toEqual({
      prompt_tokens: 300,
      completion_tokens: 40,
      total_tokens: 340,
      prompt_tokens_details: { cached_tokens: 240 },
    });
    expect(coldResume.nextTotals?.prompt).toBe(15000);

    // R19 P2-2: Explicit signal ownership ref-counting
    expect(hasActiveSignalOwner()).toBe(false);
    const releaseSig = acquireSignalOwnership();
    expect(hasActiveSignalOwner()).toBe(true);
    releaseSig();
    releaseSig(); // idempotent
    expect(hasActiveSignalOwner()).toBe(false);

    // P2-2: Idempotent cache replays never double-count tokens or spend
    const hub = new TelemetryHub();
    hub.recordRequestFinish({
      id: 'req-1',
      api: 'chat',
      backend: 'claude',
      model: 'sonnet',
      sessionMode: 'live',
      stream: false,
      status: 200,
      durationMs: 120,
      usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 },
    });
    const afterLive = hub.getSummary();
    hub.recordRequestFinish({
      id: 'req-2',
      api: 'chat',
      backend: 'claude',
      model: 'sonnet',
      sessionMode: 'replayed',
      stream: false,
      status: 200,
      durationMs: 2,
      usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 },
    });
    const afterReplay = hub.getSummary();
    expect(afterReplay.totalRequests).toBe(2);
    expect(afterReplay.totalPromptTokens).toBe(afterLive.totalPromptTokens);
    expect(afterReplay.totalCompletionTokens).toBe(afterLive.totalCompletionTokens);
    expect(afterReplay.totalEstimatedCostUsd).toBe(afterLive.totalEstimatedCostUsd);

    // P2-8: CLI subcommand parser skips flag values like `--port 5000`
    expect(extractCliSubcommand(['--port', '5000'])).toBeUndefined();
    expect(extractCliSubcommand(['--port', '5000', '--tui'])).toBeUndefined();
    expect(extractCliSubcommand(['--port', '5000', 'tui'])).toBe('tui');
    expect(extractCliSubcommand(['serve', '--port', '5000'])).toBe('serve');
  });
});
