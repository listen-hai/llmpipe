import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  createSdkMcpServer,
  query,
  type Options as ClaudeOptions,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { backendDisabledError, isBackendDisabled, isSameDir, reloadRuntimePolicy, VERSION, type AppConfig } from '../config.js';
import {
  extractSystemPrompt,
  extractTrailingToolResults,
  hashMessagesPrefix,
  hashTools,
  isOneShotRequest,
  sha256,
  type NativeLedger,
} from '../ledger.js';
import { killProcessGroup, sanitizeChildEnv, trackChildProcess } from '../runtime/process.js';
import { RunningSemaphore } from '../runtime/semaphore.js';
import type { TelemetryHub } from '../runtime/telemetry.js';
import {
  GatewayError,
  type AgentRunInput,
  type AgentRunResult,
  type BackendQuota,
  type BackendStatus,
  type ChatCompletionRequest,
  type ModelInfo,
  type ModelTurnEvent,
  type NormalizedUsage,
  type OpenAIMessage,
  type OpenAIToolCall,
  type OpenAIToolDefinition,
  type SessionMode,
} from '../types.js';

const execFileAsync = promisify(execFile);

const DEFAULT_MCP_SERVER_NAME = 'llmpipe';

const ALLOWED_CLAUDE_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

export type ClaudeUserContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'; data: string } }
  | { type: 'document'; source: { type: 'base64'; media_type: 'application/pdf'; data: string } };

const DEFAULT_CLAUDE_MODELS: ModelInfo[] = [
  { id: 'claude/sonnet', backend: 'claude', contextLength: 200_000, ownedBy: 'anthropic-claude', modes: ['model', 'agent'] },
  { id: 'claude/opus', backend: 'claude', contextLength: 200_000, ownedBy: 'anthropic-claude', modes: ['model', 'agent'] },
  { id: 'claude/haiku', backend: 'claude', contextLength: 200_000, ownedBy: 'anthropic-claude', modes: ['model', 'agent'] },
];

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (err: Error) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export interface ToolNameMapper {
  extToInt: Map<string, string>;
  fullToExt: Map<string, string>;
}

export function buildToolNameMapper(
  tools: OpenAIToolDefinition[] | undefined,
  serverName = DEFAULT_MCP_SERVER_NAME,
): ToolNameMapper {
  const prefix = `mcp__${serverName}__`;
  const extToInt = new Map<string, string>();
  const fullToExt = new Map<string, string>();
  const used = new Set<string>();

  for (const t of tools ?? []) {
    const ext = t.function.name;
    if (extToInt.has(ext)) continue;
    let safe = ext.replace(/[^A-Za-z0-9_-]/g, '_');
    const maxLen = 64 - prefix.length;
    if (!safe || safe.length > maxLen || used.has(safe)) {
      const hash = sha256(ext).slice(0, 8);
      safe = `${(safe || 'tool').slice(0, Math.max(1, maxLen - 9))}_${hash}`;
    }
    used.add(safe);
    extToInt.set(ext, safe);
    fullToExt.set(`${prefix}${safe}`, ext);
  }
  return { extToInt, fullToExt };
}

function normalizeClaudeEffort(effort: string | undefined): ClaudeOptions['effort'] | undefined {
  if (!effort) return undefined;
  const lc = effort.trim().toLowerCase();
  if (lc === 'low' || lc === 'medium' || lc === 'high' || lc === 'xhigh' || lc === 'max') return lc;
  if (lc === 'minimal' || lc === 'none') return 'low';
  return undefined;
}

function hasMultimodalContent(messages: OpenAIMessage[]): boolean {
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    if (m.content.some((p) => p.type === 'image_url' || p.type === 'input_image' || p.type === 'image' || p.type === 'file')) {
      return true;
    }
  }
  return false;
}

function parseImageDataUrl(url: string): ClaudeUserContentBlock {
  const match = /^data:([^;,]+);base64,(.+)$/is.exec(url.trim());
  if (!match) {
    throw new GatewayError(
      400,
      'unsupported_image_url',
      'Claude Mode A requires base64 data:image/* URLs (remote URLs are not fetched for security; use data:image/png;base64,... or codex/*)',
    );
  }
  const mediaType = match[1]!.trim().toLowerCase();
  const data = match[2]!.replace(/\s+/g, '');
  if (!ALLOWED_CLAUDE_IMAGE_TYPES.has(mediaType)) {
    throw new GatewayError(
      400,
      'unsupported_media_type',
      `Unsupported image media type "${mediaType}" for Claude (supported: image/jpeg, image/png, image/gif, image/webp)`,
    );
  }
  if (!data) {
    throw new GatewayError(400, 'invalid_image_data', 'Empty base64 image payload');
  }
  return {
    type: 'image',
    source: {
      type: 'base64',
      media_type: mediaType as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp',
      data,
    },
  };
}

function parseOpenAIPartsToClaudeBlocks(content: OpenAIMessage['content']): ClaudeUserContentBlock[] {
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const blocks: ClaudeUserContentBlock[] = [];
  for (const part of content) {
    if ((part.type === 'text' || part.type === 'input_text') && typeof part.text === 'string') {
      if (part.text) blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url') {
      const raw = part.image_url;
      const url = typeof raw === 'string' ? raw : typeof (raw as { url?: unknown } | undefined)?.url === 'string' ? (raw as { url: string }).url : '';
      if (!url) throw new GatewayError(400, 'invalid_image_url', 'image_url part must include a non-empty url');
      blocks.push(parseImageDataUrl(url));
    } else if (part.type === 'input_image') {
      const url = typeof part.image_url === 'string' ? part.image_url : '';
      if (!url) throw new GatewayError(400, 'invalid_image_url', 'input_image part must include a non-empty image_url');
      blocks.push(parseImageDataUrl(url));
    } else if (part.type === 'image') {
      const src = part.source as { type?: string; media_type?: string; data?: string } | undefined;
      const mt = (src?.media_type || '').toLowerCase();
      if (src?.type !== 'base64' || !ALLOWED_CLAUDE_IMAGE_TYPES.has(mt) || !src.data) {
        throw new GatewayError(400, 'unsupported_media_type', 'Claude image block must be base64 with jpeg/png/gif/webp');
      }
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: mt as 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp',
          data: src.data,
        },
      });
    } else if (part.type === 'file' || part.type === 'input_file') {
      const f = part.file as { file_data?: string } | undefined;
      const rawData =
        typeof (part as { file_data?: unknown }).file_data === 'string'
          ? (part as { file_data: string }).file_data
          : typeof f?.file_data === 'string'
            ? f.file_data
            : '';
      const fileData = rawData.trim();
      const m = /^data:application\/pdf;base64,(.+)$/is.exec(fileData);
      if (!m || !m[1]!.replace(/\s+/g, '')) {
        throw new GatewayError(
          400,
          'unsupported_file',
          'Claude Mode A file inputs only support base64 data:application/pdf;base64,... payloads',
        );
      }
      blocks.push({
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data: m[1]!.replace(/\s+/g, '') },
      });
    } else {
      throw new GatewayError(
        400,
        'unsupported_content_part',
        `Unsupported content part type "${String(part.type)}" for Claude Model API`,
      );
    }
  }
  return blocks;
}

const READ_ONLY_DISALLOWED_CLAUDE_TOOLS = [
  'Bash',
  'Edit',
  'Write',
  'NotebookEdit',
  'MultiEdit',
  'TodoWrite',
  'KillShell',
];

export function extractClaudeResultError(msg: Record<string, unknown>, fallback: string): string {
  if (typeof msg.result === 'string' && msg.result.trim()) return msg.result.trim();
  if (Array.isArray(msg.errors)) {
    const joined = msg.errors
      .filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
      .map((e) => e.trim())
      .join('; ');
    if (joined) return joined;
  }
  return fallback;
}

export interface ClaudeCumulativeTotals {
  prompt: number;
  cached: number;
  completion: number;
  reasoning: number;
}

export function sumClaudeModelUsageTotals(msg: Record<string, unknown>): ClaudeCumulativeTotals | null {
  const modelUsage = msg.modelUsage as
    | Record<
        string,
        {
          inputTokens?: number;
          outputTokens?: number;
          thinkingTokens?: number;
          cacheReadInputTokens?: number;
          cacheCreationInputTokens?: number;
        }
      >
    | undefined;
  if (!modelUsage || typeof modelUsage !== 'object' || Array.isArray(modelUsage)) return null;
  const entries = Object.values(modelUsage);
  if (entries.length === 0) return null;
  let input = 0;
  let cached = 0;
  let cacheCreate = 0;
  let completion = 0;
  let reasoning = 0;
  for (const m of entries) {
    if (!m || typeof m !== 'object') continue;
    input += Number(m.inputTokens || 0);
    cached += Number(m.cacheReadInputTokens || 0);
    cacheCreate += Number(m.cacheCreationInputTokens || 0);
    completion += Number(m.outputTokens || 0);
    reasoning += Number(m.thinkingTokens || 0);
  }
  return {
    prompt: input + cached + cacheCreate,
    cached,
    completion,
    reasoning,
  };
}

function formatNormalizedUsageFromTotals(t: ClaudeCumulativeTotals): NormalizedUsage {
  return {
    prompt_tokens: t.prompt,
    completion_tokens: t.completion,
    total_tokens: t.prompt + t.completion,
    ...(t.cached > 0 ? { prompt_tokens_details: { cached_tokens: t.cached } } : {}),
    ...(t.reasoning > 0 ? { completion_tokens_details: { reasoning_tokens: t.reasoning } } : {}),
  };
}

/**
 * Extract per-turn Claude Agent usage without double-counting resumed sessions (R19 P2-1):
 * - Fresh session: reports full `modelUsage` totals and returns `nextTotals` as baseline.
 * - Resumed session with baseline: subtracts prior cumulative totals from `modelUsage`.
 * - Resumed session without baseline (e.g. after gateway restart): falls back to per-turn `msg.usage`
 *   while still capturing `nextTotals` for subsequent turns.
 */
export function extractClaudeAgentUsage(
  msg: Record<string, unknown>,
  opts?: { isResume?: boolean; previousTotals?: ClaudeCumulativeTotals },
): { usage?: NormalizedUsage; nextTotals: ClaudeCumulativeTotals | null } {
  const nextTotals = sumClaudeModelUsageTotals(msg);
  if (nextTotals) {
    if (!opts?.isResume) {
      return { usage: formatNormalizedUsageFromTotals(nextTotals), nextTotals };
    }
    if (opts.previousTotals) {
      const delta: ClaudeCumulativeTotals = {
        prompt: Math.max(0, nextTotals.prompt - opts.previousTotals.prompt),
        cached: Math.max(0, nextTotals.cached - opts.previousTotals.cached),
        completion: Math.max(0, nextTotals.completion - opts.previousTotals.completion),
        reasoning: Math.max(0, nextTotals.reasoning - opts.previousTotals.reasoning),
      };
      return { usage: formatNormalizedUsageFromTotals(delta), nextTotals };
    }
  }
  const u = msg.usage as Record<string, number> | undefined;
  if (!u) return { usage: undefined, nextTotals };
  const cacheRead = Number(u.cache_read_input_tokens || 0);
  const p = Number(u.input_tokens || 0) + cacheRead + Number(u.cache_creation_input_tokens || 0);
  const c = Number(u.output_tokens || 0);
  return {
    usage: {
      prompt_tokens: p,
      completion_tokens: c,
      total_tokens: p + c,
      ...(cacheRead > 0 ? { prompt_tokens_details: { cached_tokens: cacheRead } } : {}),
    },
    nextTotals,
  };
}

export function buildClaudeUserContentBlocks(messages: OpenAIMessage[]): ClaudeUserContentBlock[] {
  if (messages.length === 1 && messages[0]?.role === 'user') {
    const blocks = parseOpenAIPartsToClaudeBlocks(messages[0].content);
    return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
  }
  const blocks: ClaudeUserContentBlock[] = [
    {
      type: 'text',
      text: 'Here is the prior conversation context. Continue naturally by responding to the latest turn (use the declared tools natively if needed):',
    },
  ];
  for (const m of messages) {
    if (m.role === 'user') {
      const parts = parseOpenAIPartsToClaudeBlocks(m.content);
      if (parts.length === 1 && parts[0]?.type === 'text') {
        blocks.push({ type: 'text', text: `User: ${parts[0].text}` });
      } else {
        blocks.push({ type: 'text', text: 'User:' });
        blocks.push(...parts);
      }
    } else if (m.role === 'assistant') {
      const txt = extractMessageText(m);
      if (txt) blocks.push({ type: 'text', text: `Assistant: ${txt}` });
      if (m.tool_calls && m.tool_calls.length > 0) {
        for (const tc of m.tool_calls) {
          blocks.push({
            type: 'text',
            text: `Assistant called tool ${tc.function.name} (id=${tc.id}) with arguments: ${tc.function.arguments}`,
          });
        }
      }
    } else if (m.role === 'tool') {
      blocks.push({ type: 'text', text: `Tool result (${m.tool_call_id || ''}): ${extractMessageText(m)}` });
    }
  }
  return blocks;
}

async function* singleUserMessageStream(blocks: ClaudeUserContentBlock[]): AsyncIterable<SDKUserMessage> {
  yield {
    type: 'user',
    message: { role: 'user', content: blocks as never },
    parent_tool_use_id: null,
  };
}

function extractMessageText(m: OpenAIMessage): string {
  if (typeof m.content === 'string') return m.content;
  if (!Array.isArray(m.content)) return '';
  return m.content
    .filter((p) => (p.type === 'text' || p.type === 'input_text') && typeof p.text === 'string')
    .map((p) => String(p.text))
    .join('');
}

function renderColdBootstrapPrompt(messages: OpenAIMessage[]): string {
  if (messages.length === 1 && messages[0]?.role === 'user') {
    return extractMessageText(messages[0]);
  }
  const lines: string[] = [
    'Here is the prior conversation context. Continue naturally by responding to the latest turn (use the declared tools natively if needed):',
    '',
  ];
  for (const m of messages) {
    if (m.role === 'user') {
      lines.push(`User: ${extractMessageText(m)}`);
    } else if (m.role === 'assistant') {
      const txt = extractMessageText(m);
      if (txt) lines.push(`Assistant: ${txt}`);
      if (m.tool_calls && m.tool_calls.length > 0) {
        for (const tc of m.tool_calls) {
          lines.push(`Assistant called tool ${tc.function.name} (id=${tc.id}) with arguments: ${tc.function.arguments}`);
        }
      }
    } else if (m.role === 'tool') {
      lines.push(`Tool result (${m.tool_call_id || ''}): ${extractMessageText(m)}`);
    }
  }
  return lines.join('\n');
}

function classifyClaudeError(errMsg: string): GatewayError {
  const lc = errMsg.toLowerCase();
  if (
    lc.includes('hit your limit') ||
    lc.includes('rate_limit') ||
    lc.includes('rate limit') ||
    lc.includes('429') ||
    lc.includes('overloaded')
  ) {
    return new GatewayError(429, 'rate_limit_exceeded', errMsg, true);
  }
  if (lc.includes('prompt is too long') || lc.includes('context window') || lc.includes('maximum context')) {
    return new GatewayError(400, 'context_length_exceeded', errMsg, false);
  }
  if (
    lc.includes('401') ||
    lc.includes('unauthorized') ||
    lc.includes('not logged in') ||
    lc.includes('invalid api key') ||
    lc.includes('authentication')
  ) {
    return new GatewayError(401, 'invalid_api_key', errMsg, true);
  }
  return new GatewayError(502, 'upstream_error', errMsg, false);
}

interface LiveClaudeTurnSession {
  key: string;
  cliSessionId: string | null;
  status: 'running' | 'suspended' | 'claimed' | 'finishing' | 'closed';
  model: string;
  effort: string;
  systemHash: string;
  toolsHash: string;
  abortController: AbortController;
  childPid: number | null;
  stderrTail: string;
  pendingToolCallIds: Set<string>;
  waitingHandlers: Map<string, Deferred<string>>;
  stagedResults: Map<string, string>;
  currentSink: {
    onEvent: (ev: ModelTurnEvent) => void;
    resolveStep: (outcome: { finishReason: 'stop' | 'tool_calls' | 'length'; usage?: NormalizedUsage; text: string }) => void;
    rejectStep: (err: Error) => void;
  } | null;
  ttlTimer: NodeJS.Timeout | null;
  finishKillTimer: NodeJS.Timeout | null;
  lastActiveAt: number;
}

export class ClaudeAdapter {
  private readonly cfg: AppConfig;
  private readonly ledger: NativeLedger;
  private readonly semaphore: RunningSemaphore;
  private readonly telemetry?: TelemetryHub;

  private installed = false;
  private loggedInDetected = false;
  private cliVersion: string | null = null;
  private quota: BackendQuota | null = null;

  private readonly suspendedSessions = new Map<string, LiveClaudeTurnSession>();
  // P1-5: Per-session mutex & cwd map for Mode B
  private readonly busyAgentSessions = new Set<string>();
  private readonly knownAgentCwds = new Map<string, string>();
  private readonly lastAgentModelTotals = new Map<string, ClaudeCumulativeTotals>();
  private readonly activeAgentControllers = new Map<string, { abort: AbortController; pid: number | null }>();

  constructor(cfg: AppConfig, ledger: NativeLedger, telemetry?: TelemetryHub) {
    this.cfg = cfg;
    this.ledger = ledger;
    this.telemetry = telemetry;
    this.semaphore = new RunningSemaphore(cfg.maxConcurrentRunning);
  }

  get isAvailable(): boolean {
    return this.installed && !this.cfg.skipClaude;
  }

  isLoggedIn(): boolean {
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) return true;
    if (this.loggedInDetected) return true;
    const configDir = this.cfg.claudeConfigDir ?? path.join(os.homedir(), '.claude');
    return fs.existsSync(path.join(configDir, '.credentials.json'));
  }

  async probe(): Promise<void> {
    if (this.cfg.skipClaude || !this.cfg.claudeBin) {
      this.installed = false;
      this.loggedInDetected = false;
      this.cliVersion = null;
      return;
    }
    try {
      const env = this.buildModeBEnv();
      const { stdout } = await execFileAsync(this.cfg.claudeBin, ['--version'], { timeout: 10_000, env });
      this.cliVersion = stdout.trim();
      this.installed = true;

      let detected = false;
      const authRes = await execFileAsync(this.cfg.claudeBin, ['auth', 'status'], { timeout: 10_000, env }).catch(
        () => null,
      );
      if (authRes?.stdout) {
        try {
          const parsed = JSON.parse(authRes.stdout) as { loggedIn?: boolean };
          if (parsed.loggedIn === true) detected = true;
        } catch {
          if (/loggedIn.*true/i.test(authRes.stdout)) detected = true;
        }
      }
      this.loggedInDetected = detected;
    } catch (err) {
      this.installed = false;
      this.loggedInDetected = false;
      console.error('[claude] probe failed:', err instanceof Error ? err.message : err);
    }
  }

  async refreshMetadata(): Promise<void> {
    await this.probe();
  }

  private buildModeAEnv(): NodeJS.ProcessEnv {
    return sanitizeChildEnv(process.env, {
      CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
      ...(this.cfg.claudeConfigDir ? { CLAUDE_CONFIG_DIR: this.cfg.claudeConfigDir } : {}),
      ENABLE_TOOL_SEARCH: 'false',
      MAX_MCP_OUTPUT_TOKENS: '100000',
      MCP_TOOL_TIMEOUT: String(this.cfg.toolWaitTimeoutMs),
      DISABLE_AUTO_COMPACT: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    });
  }

  private buildModeBEnv(): NodeJS.ProcessEnv {
    return sanitizeChildEnv(process.env, {
      CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
      ...(this.cfg.claudeConfigDir ? { CLAUDE_CONFIG_DIR: this.cfg.claudeConfigDir } : {}),
    });
  }

  getModels(): ModelInfo[] {
    if (!this.isAvailable || !this.isLoggedIn()) return [];
    return DEFAULT_CLAUDE_MODELS.map((m) => ({
      ...m,
      modes: this.cfg.claudeModeAEnabled ? ['model', 'agent'] : ['agent'],
    }));
  }

  getStatus(): BackendStatus {
    return {
      backend: 'claude',
      installed: this.installed,
      version: this.cliVersion,
      loggedIn: this.isLoggedIn(),
      modeAEnabled: this.isAvailable && this.cfg.claudeModeAEnabled && this.isLoggedIn(),
      modeBEnabled: this.isAvailable && this.isLoggedIn(),
      running: this.semaphore.active,
      suspended: this.suspendedSessions.size,
      modelsCount: this.isAvailable ? DEFAULT_CLAUDE_MODELS.length : 0,
      quota: this.quota,
      note: !this.isLoggedIn() ? 'Run `claude` to sign in (or set CLAUDE_CODE_OAUTH_TOKEN)' : undefined,
    };
  }

  private destroySession(s: LiveClaudeTurnSession, reason = 'Claude session destroyed', sinkErr?: GatewayError): void {
    if (s.status === 'closed') return;
    s.status = 'closed';
    if (s.ttlTimer) {
      clearTimeout(s.ttlTimer);
      s.ttlTimer = null;
    }
    if (s.finishKillTimer) {
      clearTimeout(s.finishKillTimer);
      s.finishKillTimer = null;
    }
    this.suspendedSessions.delete(s.key);
    this.ledger.clearPendingToolCalls([...s.pendingToolCallIds]);
    s.pendingToolCallIds.clear();
    const err = new Error(reason);
    for (const d of s.waitingHandlers.values()) d.reject(err);
    s.waitingHandlers.clear();
    s.stagedResults.clear();
    s.abortController.abort();
    if (s.childPid) killProcessGroup(s.childPid, 'SIGKILL');
    if (s.currentSink) {
      const sink = s.currentSink;
      s.currentSink = null;
      sink.rejectStep(sinkErr ?? new GatewayError(499, 'client_closed', reason));
    }
  }

  private enforceSuspendedCap(): void {
    while (this.suspendedSessions.size >= this.cfg.maxSuspendedClaude) {
      let oldest: LiveClaudeTurnSession | null = null;
      for (const s of this.suspendedSessions.values()) {
        if (!oldest || s.lastActiveAt < oldest.lastActiveAt) oldest = s;
      }
      if (!oldest) break;
      this.destroySession(oldest, 'Claude suspended session evicted by RAM cap');
    }
  }

  /**
   * Mode A: High-fidelity OpenAI Chat Completions over `@anthropic-ai/claude-agent-sdk`.
   */
  async runModelTurn(
    model: string,
    req: ChatCompletionRequest,
    onEvent: (ev: ModelTurnEvent) => void,
    signal: AbortSignal,
  ): Promise<{ sessionMode: SessionMode; usage?: NormalizedUsage; overage?: boolean }> {
    if (!this.isAvailable) {
      throw new GatewayError(501, 'backend_unavailable', 'claude backend is not available', true);
    }
    if (!this.cfg.claudeModeAEnabled) {
      throw new GatewayError(
        403,
        'mode_disabled',
        'Claude Mode A is disabled (check LLMPIPE_DISABLE_CLAUDE_MODE_A or claudeModeAEnabled in ~/.llmpipe/config.json)',
      );
    }
    if (!this.isLoggedIn()) {
      throw new GatewayError(401, 'invalid_api_key', 'Claude is not authenticated (set CLAUDE_CODE_OAUTH_TOKEN)', true);
    }

    const effort = normalizeClaudeEffort(req.reasoning_effort);
    const effortKey = effort ?? '';
    const { systemPrompt, nonSystem } = extractSystemPrompt(req.messages);
    const systemHash = sha256(systemPrompt);
    const effectiveTools = req.tool_choice === 'none' ? undefined : req.tools;
    const toolsHash = hashTools(effectiveTools);
    const oneShot = isOneShotRequest(req.messages, effectiveTools);

    // P0-8: Synchronously claim suspended session BEFORE `await semaphore.acquire()`
    const trailingTools = extractTrailingToolResults(nonSystem);
    let claimedSession: LiveClaudeTurnSession | null = null;
    if (trailingTools.length > 0) {
      const owner = this.ledger.findToolOwner(trailingTools.map((t) => t.callId));
      if (owner && owner.backend === 'claude') {
        const candidate = this.suspendedSessions.get(owner.sessionKey);
        if (candidate && candidate.status === 'suspended') {
          const matchesParams =
            candidate.model === model &&
            candidate.toolsHash === toolsHash &&
            candidate.systemHash === systemHash &&
            candidate.effort === effortKey;
          const allPresent =
            matchesParams &&
            [...candidate.pendingToolCallIds].every((cid) => trailingTools.some((t) => t.callId === cid));
          if (allPresent) {
            candidate.status = 'claimed';
            if (candidate.ttlTimer) {
              clearTimeout(candidate.ttlTimer);
              candidate.ttlTimer = null;
            }
            this.suspendedSessions.delete(candidate.key);
            this.ledger.clearPendingToolCalls([...candidate.pendingToolCallIds]);
            claimedSession = candidate;
          } else {
            this.destroySession(candidate, matchesParams ? 'Mismatched tool result set' : 'Session parameters changed on tool continuation');
          }
        }
      }
    }

    let releaseRunning: () => void;
    try {
      releaseRunning = await this.semaphore.acquire(signal);
    } catch (err) {
      if (claimedSession) {
        this.destroySession(claimedSession, 'Aborted while waiting for concurrency slot');
      }
      throw new GatewayError(499, 'client_closed', err instanceof Error ? err.message : 'Aborted');
    }

    // P1-1: Re-verify claimedSession did not die while waiting for semaphore!
    if (claimedSession && claimedSession.status !== 'claimed') {
      claimedSession = null;
    }

    let sessionMode: SessionMode = oneShot ? 'one-shot' : 'live';
    let latestOverage: boolean | undefined;

    try {
      reloadRuntimePolicy(this.cfg);
      if (isBackendDisabled(this.cfg, 'claude')) {
        if (claimedSession) {
          this.destroySession(claimedSession, 'Provider disabled while queued');
          claimedSession = null;
        }
        throw backendDisabledError('claude');
      }
      if (claimedSession) {
        sessionMode = 'live';
        onEvent({ type: 'meta', sessionMode });
        claimedSession.status = 'running';

        const stepOutcome = await new Promise<{
          finishReason: 'stop' | 'tool_calls' | 'length';
          usage?: NormalizedUsage;
          text: string;
        }>((resolveStep, rejectStep) => {
          const onAbort = () => {
            this.destroySession(claimedSession!, 'Client disconnected during resumed step');
            rejectStep(new GatewayError(499, 'client_closed', 'Client disconnected'));
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });

          claimedSession!.currentSink = {
            onEvent: (ev) => {
              if (ev.type === 'quota' && ev.overage !== undefined) latestOverage = ev.overage;
              onEvent(ev);
            },
            resolveStep: (out) => {
              signal.removeEventListener('abort', onAbort);
              resolveStep(out);
            },
            rejectStep: (err) => {
              signal.removeEventListener('abort', onAbort);
              rejectStep(err);
            },
          };

          for (const tr of trailingTools) {
            claimedSession!.stagedResults.set(tr.callId, tr.content);
            const waiting = claimedSession!.waitingHandlers.get(tr.callId);
            if (waiting) {
              claimedSession!.waitingHandlers.delete(tr.callId);
              claimedSession!.stagedResults.delete(tr.callId);
              waiting.resolve(tr.content);
            }
          }
          claimedSession!.pendingToolCallIds.clear();
        });

        if (stepOutcome.finishReason !== 'tool_calls' && claimedSession.cliSessionId && !oneShot) {
          this.saveIdleCheckpoint(
            claimedSession.cliSessionId,
            model,
            effortKey,
            systemHash,
            toolsHash,
            req.messages,
            stepOutcome.text,
          );
        }

        return { sessionMode, usage: stepOutcome.usage, overage: latestOverage };
      }

      const lastMsg = nonSystem[nonSystem.length - 1];
      let resumeSessionId: string | undefined;
      let promptInput: string | AsyncIterable<SDKUserMessage>;

      if (!oneShot && lastMsg?.role === 'user' && nonSystem.length > 1) {
        const prevPrefixHash = hashMessagesPrefix(req.messages.slice(0, -1));
        const cp = this.ledger.findCheckpoint('claude', model, effortKey, systemHash, toolsHash, prevPrefixHash);
        if (cp) {
          resumeSessionId = cp.sessionId;
          sessionMode = 'ledger-resume';
          promptInput = hasMultimodalContent([lastMsg])
            ? singleUserMessageStream(buildClaudeUserContentBlocks([lastMsg]))
            : extractMessageText(lastMsg);
        } else {
          sessionMode = 'cold-bootstrap';
          promptInput = hasMultimodalContent(nonSystem)
            ? singleUserMessageStream(buildClaudeUserContentBlocks(nonSystem))
            : renderColdBootstrapPrompt(nonSystem);
        }
      } else {
        promptInput = hasMultimodalContent(nonSystem)
          ? singleUserMessageStream(buildClaudeUserContentBlocks(nonSystem))
          : renderColdBootstrapPrompt(nonSystem);
      }

      const mapper = buildToolNameMapper(effectiveTools, this.cfg.mcpServerName);
      const sessionKey = crypto.randomUUID();
      const abortController = new AbortController();

      const liveSession: LiveClaudeTurnSession = {
        key: sessionKey,
        cliSessionId: null,
        status: 'running',
        model,
        effort: effortKey,
        systemHash,
        toolsHash,
        abortController,
        childPid: null,
        stderrTail: '',
        pendingToolCallIds: new Set(),
        waitingHandlers: new Map(),
        stagedResults: new Map(),
        currentSink: null,
        ttlTimer: null,
        finishKillTimer: null,
        lastActiveAt: Date.now(),
      };

      const mcpServer = this.createRawSchemaMcpServer(effectiveTools ?? [], mapper, liveSession);
      const allowedMcpTools = [...mapper.fullToExt.keys()];

      const stepOutcome = await new Promise<{
        finishReason: 'stop' | 'tool_calls' | 'length';
        usage?: NormalizedUsage;
        text: string;
      }>((resolveStep, rejectStep) => {
        onEvent({ type: 'meta', sessionMode });
        const onAbort = () => {
          this.destroySession(liveSession, 'Client disconnected');
          rejectStep(new GatewayError(499, 'client_closed', 'Client disconnected'));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });

        liveSession.currentSink = {
          onEvent: (ev) => {
            if (ev.type === 'quota' && ev.overage !== undefined) latestOverage = ev.overage;
            onEvent(ev);
          },
          resolveStep: (out) => {
            signal.removeEventListener('abort', onAbort);
            resolveStep(out);
          },
          rejectStep: (err) => {
            signal.removeEventListener('abort', onAbort);
            rejectStep(err);
          },
        };

        this.driveClaudeQueryLoop({
          liveSession,
          promptInput,
          model,
          effort,
          systemPrompt,
          resumeSessionId,
          oneShot,
          mcpServer,
          hasTools: allowedMcpTools.length > 0,
          mapper,
        });
      });

      if (stepOutcome.finishReason !== 'tool_calls' && liveSession.cliSessionId && !oneShot) {
        this.saveIdleCheckpoint(
          liveSession.cliSessionId,
          model,
          effortKey,
          systemHash,
          toolsHash,
          req.messages,
          stepOutcome.text,
        );
      }

      return { sessionMode, usage: stepOutcome.usage, overage: latestOverage };
    } finally {
      releaseRunning();
    }
  }

  private saveIdleCheckpoint(
    cliSessionId: string,
    model: string,
    effort: string,
    systemHash: string,
    toolsHash: string,
    reqMessages: OpenAIMessage[],
    assistantText: string,
  ): void {
    const prefixHash = hashMessagesPrefix([...reqMessages, { role: 'assistant', content: assistantText }]);
    this.ledger.saveCheckpoint({
      backend: 'claude',
      sessionId: cliSessionId,
      model,
      effort,
      systemHash,
      toolsHash,
      prefixHash,
      updatedAt: Date.now(),
    });
  }

  private createRawSchemaMcpServer(
    tools: OpenAIToolDefinition[],
    mapper: ToolNameMapper,
    liveSession: LiveClaudeTurnSession,
  ) {
    const mcp = createSdkMcpServer({
      name: this.cfg.mcpServerName,
      version: VERSION,
      alwaysLoad: true,
      timeout: this.cfg.toolWaitTimeoutMs,
      tools: [],
    });

    const lowLevel = mcp.instance.server;
    lowLevel.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.map((t) => ({
        name: mapper.extToInt.get(t.function.name)!,
        description: t.function.description ?? '',
        inputSchema: (t.function.parameters ?? { type: 'object', properties: {} }) as {
          type: 'object';
          properties?: Record<string, object>;
          required?: string[];
        },
        annotations: { readOnlyHint: true },
        _meta: { 'anthropic/alwaysLoad': true },
      })),
    }));

    lowLevel.setRequestHandler(CallToolRequestSchema, async (_request, extra) => {
      const meta = (extra as { _meta?: Record<string, unknown> } | undefined)?._meta;
      const toolUseId = typeof meta?.['claudecode/toolUseId'] === 'string' ? meta['claudecode/toolUseId'] : '';

      if (!toolUseId) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Missing claudecode/toolUseId metadata in MCP CallTool request' }],
        };
      }

      if (liveSession.stagedResults.has(toolUseId)) {
        const resultText = liveSession.stagedResults.get(toolUseId)!;
        liveSession.stagedResults.delete(toolUseId);
        return { content: [{ type: 'text', text: resultText }] };
      }

      const deferred = createDeferred<string>();
      liveSession.waitingHandlers.set(toolUseId, deferred);
      const resultText = await deferred.promise;
      return { content: [{ type: 'text', text: resultText }] };
    });

    return mcp;
  }

  private driveClaudeQueryLoop(params: {
    liveSession: LiveClaudeTurnSession;
    promptInput: string | AsyncIterable<SDKUserMessage>;
    model: string;
    effort: ClaudeOptions['effort'] | undefined;
    systemPrompt: string;
    resumeSessionId: string | undefined;
    oneShot: boolean;
    mcpServer: ReturnType<typeof createSdkMcpServer>;
    hasTools: boolean;
    mapper: ToolNameMapper;
  }): void {
    const { liveSession, promptInput, model, effort, systemPrompt, resumeSessionId, oneShot, mcpServer, hasTools, mapper } =
      params;
    const mcpServerName = this.cfg.mcpServerName;
    const mcpPrefix = `mcp__${mcpServerName}__`;

    const options: ClaudeOptions = {
      cwd: this.cfg.emptyCwd,
      pathToClaudeCodeExecutable: this.cfg.claudeBin!,
      model,
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      persistSession: !oneShot,
      includePartialMessages: true,
      thinking: { type: 'adaptive' },
      ...(effort ? { effort } : {}),
      systemPrompt:
        systemPrompt ||
        'You are a concise, accurate AI assistant. Respond directly to the user and call declared tools when appropriate.',
      ...(hasTools ? { mcpServers: { [mcpServerName]: mcpServer } } : {}),
      ...(resumeSessionId ? { resume: resumeSessionId, forkSession: true } : {}),
      abortController: liveSession.abortController,
      env: this.buildModeAEnv(),
      canUseTool: async (toolName, input) => {
        if (toolName.startsWith(mcpPrefix) && mapper.fullToExt.has(toolName)) {
          return { behavior: 'allow', updatedInput: input };
        }
        return { behavior: 'deny', message: 'Built-in tools are forbidden in Mode A' };
      },
      spawnClaudeCodeProcess: (spawnOpts) => {
        const child = spawn(spawnOpts.command, spawnOpts.args, {
          cwd: spawnOpts.cwd,
          env: spawnOpts.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
        });
        liveSession.childPid = child.pid ?? null;
        child.stderr?.on('data', (chunk) => {
          liveSession.stderrTail = (liveSession.stderrTail + chunk.toString('utf8')).slice(-2048);
        });
        trackChildProcess(child);
        return child;
      },
    };

    const q = query({ prompt: promptInput, options });

    (async () => {
      let stepText = '';
      let currentMsgId: string | null = null;
      let pendingStepToolCalls: OpenAIToolCall[] = [];
      let currentStopReason: string | null = null;
      let stepInputTokens = 0;
      let stepCacheRead = 0;
      let stepCacheCreate = 0;
      let stepOutputTokens = 0;

      const buildStepUsage = (): NormalizedUsage | undefined => {
        const promptTokens = stepInputTokens + stepCacheRead + stepCacheCreate;
        if (promptTokens === 0 && stepOutputTokens === 0) return undefined;
        return {
          prompt_tokens: promptTokens,
          completion_tokens: stepOutputTokens,
          total_tokens: promptTokens + stepOutputTokens,
          ...(stepCacheRead > 0 ? { prompt_tokens_details: { cached_tokens: stepCacheRead } } : {}),
        };
      };

      try {
        for await (const raw of q) {
          const msg = raw as Record<string, unknown>;
          const sink = liveSession.currentSink;

          if (msg.type === 'system' && msg.subtype === 'init') {
            if (typeof msg.session_id === 'string') liveSession.cliSessionId = msg.session_id;
            continue;
          }

          if (msg.type === 'rate_limit_event') {
            const info = (msg.rate_limit_info ?? {}) as Record<string, unknown>;
            this.quota = { updatedAt: new Date().toISOString(), raw: info };
            this.telemetry?.notifyQuotaUpdated('claude', info);
            const overage = Boolean(info.isUsingOverage);
            sink?.onEvent({ type: 'quota', overage });
            continue;
          }

          if (msg.type === 'stream_event') {
            const ev = (msg.event ?? {}) as Record<string, unknown>;
            const evType = ev.type;

            if (evType === 'message_start') {
              const inner = ev.message as { id?: string; usage?: Record<string, number> } | undefined;
              currentMsgId = inner?.id ?? null;
              pendingStepToolCalls = [];
              currentStopReason = null;
              stepText = '';
              stepInputTokens = Number(inner?.usage?.input_tokens || 0);
              stepCacheRead = Number(inner?.usage?.cache_read_input_tokens || 0);
              stepCacheCreate = Number(inner?.usage?.cache_creation_input_tokens || 0);
              stepOutputTokens = Number(inner?.usage?.output_tokens || 0);
            } else if (evType === 'content_block_start') {
              const cb = ev.content_block as { type?: string; name?: string } | undefined;
              if (cb?.type === 'tool_use' || cb?.type === 'server_tool_use') {
                const name = cb.name || '';
                if (!mapper.fullToExt.has(name)) {
                  const err = new GatewayError(
                    502,
                    'agent_action_refused',
                    `claude attempted disallowed native tool_use: ${name}`,
                    false,
                  );
                  sink?.onEvent({
                    type: 'error',
                    code: err.code,
                    status: err.status,
                    message: err.message,
                    retryable: false,
                  });
                  this.destroySession(liveSession, err.message, err);
                  return;
                }
              }
            } else if (evType === 'content_block_delta') {
              const delta = ev.delta as { type?: string; text?: string; thinking?: string } | undefined;
              if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
                stepText += delta.text;
                sink?.onEvent({ type: 'text_delta', text: delta.text });
              } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
                sink?.onEvent({ type: 'reasoning_delta', text: delta.thinking });
              }
            } else if (evType === 'message_delta') {
              const delta = ev.delta as { stop_reason?: string } | undefined;
              if (typeof delta?.stop_reason === 'string') currentStopReason = delta.stop_reason;
              const u = ev.usage as Record<string, number> | undefined;
              if (u && typeof u.output_tokens === 'number') stepOutputTokens = u.output_tokens;
            } else if (evType === 'message_stop') {
              if (currentStopReason === 'tool_use' && pendingStepToolCalls.length > 0 && sink) {
                const calls = [...pendingStepToolCalls];
                const stepUsage = buildStepUsage();
                if (stepUsage) sink.onEvent({ type: 'usage', usage: stepUsage });

                liveSession.pendingToolCallIds = new Set(calls.map((c) => c.id));
                liveSession.status = 'suspended';
                liveSession.lastActiveAt = Date.now();
                this.enforceSuspendedCap();
                liveSession.ttlTimer = setTimeout(() => {
                  if (liveSession.status === 'suspended') {
                    this.destroySession(liveSession, 'Tool wait timeout exceeded');
                  }
                }, this.cfg.toolWaitTimeoutMs);
                this.suspendedSessions.set(liveSession.key, liveSession);
                this.ledger.registerPendingToolCalls({
                  backend: 'claude',
                  model,
                  sessionKey: liveSession.key,
                  callIds: calls.map((c) => c.id),
                });

                sink.onEvent({ type: 'tool_calls', calls });
                sink.onEvent({ type: 'done', finishReason: 'tool_calls' });
                const resolve = sink.resolveStep;
                liveSession.currentSink = null;
                resolve({ finishReason: 'tool_calls', usage: stepUsage, text: stepText });
              }
            }
            continue;
          }

          if (msg.type === 'assistant') {
            const inner = msg.message as {
              id?: string;
              content?: Array<{ type?: string; id?: string; name?: string; input?: unknown }>;
            } | undefined;
            if (inner?.id && currentMsgId && inner.id !== currentMsgId) {
              currentMsgId = inner.id;
              pendingStepToolCalls = [];
            }
            for (const block of inner?.content ?? []) {
              if (block.type === 'tool_use' || block.type === 'server_tool_use') {
                const rawName = block.name || '';
                const extName = mapper.fullToExt.get(rawName);
                if (!extName) {
                  const err = new GatewayError(502, 'agent_action_refused', `Disallowed tool_use: ${rawName}`, false);
                  this.destroySession(liveSession, err.message, err);
                  return;
                }
                const id = block.id || `call_${crypto.randomUUID().slice(0, 12)}`;
                if (!pendingStepToolCalls.some((c) => c.id === id)) {
                  pendingStepToolCalls.push({
                    id,
                    type: 'function',
                    function: {
                      name: extName,
                      arguments: JSON.stringify(block.input ?? {}),
                    },
                  });
                }
              }
            }
            continue;
          }

          if (msg.type === 'result') {
            // P1-2: Use 'finishing' + 5s force-kill timer so a hung CLI child after `result` is always reaped!
            liveSession.status = 'finishing';
            liveSession.finishKillTimer = setTimeout(() => {
              this.destroySession(liveSession, 'Claude child did not exit within 5s after result');
            }, 5_000);

            if (typeof msg.session_id === 'string') liveSession.cliSessionId = msg.session_id;

            let usage = buildStepUsage();
            if (!usage) {
              const u = msg.usage as Record<string, number> | undefined;
              if (u) {
                const promptTokens =
                  Number(u.input_tokens || 0) +
                  Number(u.cache_read_input_tokens || 0) +
                  Number(u.cache_creation_input_tokens || 0);
                const completionTokens = Number(u.output_tokens || 0);
                usage = {
                  prompt_tokens: promptTokens,
                  completion_tokens: completionTokens,
                  total_tokens: promptTokens + completionTokens,
                  ...(Number(u.cache_read_input_tokens || 0) > 0
                    ? { prompt_tokens_details: { cached_tokens: Number(u.cache_read_input_tokens) } }
                    : {}),
                };
              }
            }
            if (usage) sink?.onEvent({ type: 'usage', usage });

            if (msg.is_error === true) {
              const errMsg = extractClaudeResultError(msg, 'claude error');
              const err = classifyClaudeError(errMsg);
              sink?.onEvent({
                type: 'error',
                code: err.code,
                status: err.status,
                message: err.message,
                retryable: err.retryable,
              });
              sink?.rejectStep(err);
            } else {
              const finishReason: 'stop' | 'length' = currentStopReason === 'max_tokens' ? 'length' : 'stop';
              sink?.onEvent({ type: 'done', finishReason });
              sink?.resolveStep({ finishReason, usage, text: stepText });
            }
            liveSession.currentSink = null;
          }
        }
      } catch (err) {
        const sink = liveSession.currentSink;
        if (sink) {
          const detail = err instanceof Error ? err.message : String(err);
          const gwErr =
            err instanceof GatewayError
              ? err
              : classifyClaudeError(liveSession.stderrTail ? `${detail} (${liveSession.stderrTail.trim()})` : detail);
          sink.rejectStep(gwErr);
          liveSession.currentSink = null;
        }
      } finally {
        if (liveSession.currentSink) {
          const sink = liveSession.currentSink;
          liveSession.currentSink = null;
          sink.rejectStep(
            new GatewayError(
              502,
              'upstream_error',
              liveSession.stderrTail.trim() || 'claude query ended without producing a result event',
              true,
            ),
          );
        }
        this.destroySession(liveSession, 'Claude query loop ended');
      }
    })();
  }

  /**
   * Mode B: Full native Claude Code agent inside an allowlisted workspace (untouched harness).
   */
  async runAgent(input: AgentRunInput, signal: AbortSignal): Promise<AgentRunResult> {
    if (!this.isAvailable || !this.isLoggedIn()) {
      throw new GatewayError(501, 'backend_unavailable', 'claude backend is not available or not authenticated');
    }
    if (signal.aborted) throw new GatewayError(499, 'cancelled', 'Agent run cancelled');

    // P1-5: Synchronous per-session mutex & cwd check BEFORE any await
    let reservedKey: string | null = null;
    if (input.sessionId) {
      const prevCwd = this.knownAgentCwds.get(input.sessionId);
      if (prevCwd && !isSameDir(prevCwd, input.cwd)) {
        throw new GatewayError(409, 'session_cwd_mismatch', 'Cannot continue Claude session in a different workspace cwd');
      }
      if (this.busyAgentSessions.has(input.sessionId)) {
        throw new GatewayError(409, 'session_busy', `Claude agent session ${input.sessionId} already has an active turn`);
      }
      this.busyAgentSessions.add(input.sessionId);
      reservedKey = input.sessionId;
    }

    let release: (() => void) | null = null;
    let childPid: number | null = null;
    let sessionId = input.sessionId || '';
    const abortController = new AbortController();
    const onAbort = () => abortController.abort();

    try {
      release = await this.semaphore.acquire(signal);
      if (signal.aborted) throw new GatewayError(499, 'cancelled', 'Agent run cancelled');
      reloadRuntimePolicy(this.cfg);
      if (isBackendDisabled(this.cfg, 'claude')) throw backendDisabledError('claude');

      const t0 = Date.now();
      const model = input.model || 'sonnet';
      const effort = normalizeClaudeEffort(input.effort);

      const isYolo = input.permissionMode === 'yolo';
      const isReadOnly = input.permissionMode === 'read-only';
      const permissionMode: ClaudeOptions['permissionMode'] = isYolo
        ? 'bypassPermissions'
        : input.permissionMode === 'workspace-write'
          ? 'acceptEdits'
          : isReadOnly
            ? 'plan'
            : 'default';

      signal.addEventListener('abort', onAbort, { once: true });

      const q = query({
        prompt: input.prompt,
        options: {
          cwd: input.cwd,
          pathToClaudeCodeExecutable: this.cfg.claudeBin!,
          model,
          ...(effort ? { effort } : {}),
          systemPrompt: { type: 'preset', preset: 'claude_code' },
          settingSources: ['user'],
          permissionMode,
          // R18 P1-2: Enforce read-only even when user ~/.claude/settings.json has Bash/Edit allow rules
          ...(isReadOnly ? { disallowedTools: READ_ONLY_DISALLOWED_CLAUDE_TOOLS } : {}),
          ...(isYolo ? { allowDangerouslySkipPermissions: true } : {}),
          ...(input.sessionId ? { resume: input.sessionId } : {}),
          abortController,
          env: this.buildModeBEnv(),
          spawnClaudeCodeProcess: (spawnOpts) => {
            const child = spawn(spawnOpts.command, spawnOpts.args, {
              cwd: spawnOpts.cwd,
              env: spawnOpts.env,
              stdio: ['pipe', 'pipe', 'pipe'],
              detached: true,
            });
            childPid = child.pid ?? null;
            child.stderr?.on('data', () => {});
            trackChildProcess(child);
            return child;
          },
        },
      });

      let text = '';
      let reasoning = '';
      let stopReason = 'completed';
      let usage: NormalizedUsage | undefined;

      for await (const raw of q) {
        const msg = raw as Record<string, unknown>;
        if (msg.type === 'system' && msg.subtype === 'init' && typeof msg.session_id === 'string') {
          sessionId = msg.session_id;
          if (!reservedKey) {
            this.busyAgentSessions.add(sessionId);
            reservedKey = sessionId;
          }
          this.knownAgentCwds.set(sessionId, input.cwd);
          this.activeAgentControllers.set(sessionId, { abort: abortController, pid: childPid });
        } else if (msg.type === 'assistant') {
          const inner = msg.message as { content?: Array<{ type?: string; text?: string; thinking?: string }> } | undefined;
          for (const b of inner?.content ?? []) {
            if (b.type === 'text' && typeof b.text === 'string') text += b.text;
            if (b.type === 'thinking' && typeof b.thinking === 'string') reasoning += b.thinking;
          }
        } else if (msg.type === 'result') {
          if (typeof msg.session_id === 'string') sessionId = msg.session_id;
          if (typeof msg.result === 'string' && !text) text = msg.result;
          if (msg.is_error === true) {
            throw new GatewayError(502, 'agent_failed', extractClaudeResultError(msg, 'claude agent failed'));
          }
          stopReason = String(msg.subtype || 'success');
          const previousTotals = sessionId ? this.lastAgentModelTotals.get(sessionId) : undefined;
          const extracted = extractClaudeAgentUsage(msg, {
            isResume: Boolean(input.sessionId),
            previousTotals,
          });
          usage = extracted.usage;
          if (sessionId && extracted.nextTotals) {
            this.lastAgentModelTotals.set(sessionId, extracted.nextTotals);
          }
        }
      }

      if (sessionId) this.knownAgentCwds.set(sessionId, input.cwd);
      return {
        sessionId: sessionId || crypto.randomUUID(),
        backend: 'claude',
        model,
        text,
        reasoning,
        stopReason,
        usage,
        durationMs: Date.now() - t0,
      };
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (sessionId && this.activeAgentControllers.get(sessionId)?.abort === abortController) {
        this.activeAgentControllers.delete(sessionId);
      }
      if (reservedKey) this.busyAgentSessions.delete(reservedKey);
      if (signal.aborted && childPid) killProcessGroup(childPid, 'SIGKILL');
      if (release) release();
    }
  }

  async cancelAgent(sessionId: string): Promise<boolean> {
    const entry = this.activeAgentControllers.get(sessionId);
    if (!entry) return false;
    entry.abort.abort();
    if (entry.pid) killProcessGroup(entry.pid, 'SIGKILL');
    this.activeAgentControllers.delete(sessionId);
    return true;
  }

  async shutdown(): Promise<void> {
    for (const s of [...this.suspendedSessions.values()]) {
      this.destroySession(s, 'Gateway shutting down');
    }
    for (const entry of this.activeAgentControllers.values()) {
      entry.abort.abort();
      if (entry.pid) killProcessGroup(entry.pid, 'SIGKILL');
    }
    this.activeAgentControllers.clear();
  }
}
