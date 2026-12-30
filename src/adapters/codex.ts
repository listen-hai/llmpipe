import { spawn, execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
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

const ALLOWED_MODE_A_ITEMS = new Set([
  'userMessage',
  'agentMessage',
  'reasoning',
  'dynamicToolCall',
  'contextCompaction',
]);

interface PendingRpc {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface PendingDynamicCall {
  rpcId: number | string;
  callId: string;
  tool: string;
  argumentsJson: string;
}

interface ActiveStepSink {
  onEvent: (ev: ModelTurnEvent) => void;
  onToolBatchReady?: (calls: OpenAIToolCall[]) => void;
  onTurnCompleted: (status: string, err?: GatewayError) => void;
  collectedText: string;
  collectedReasoning: string;
  lastUsage?: NormalizedUsage;
}

interface CodexThreadState {
  threadId: string;
  daemonGen: number;
  mode: 'model' | 'agent';
  turnId: string | null;
  status: 'running' | 'suspended' | 'claimed' | 'cancelling' | 'closed';
  model: string;
  effort: string;
  systemHash: string;
  toolsHash: string;
  bufferedCalls: Map<string, PendingDynamicCall>;
  awaitingCalls: Map<string, PendingDynamicCall>;
  lateCalls: Map<string, PendingDynamicCall>;
  lastUsage?: NormalizedUsage;
  batchTimer: NodeJS.Timeout | null;
  ttlTimer: NodeJS.Timeout | null;
  sink: ActiveStepSink | null;
  cancelResolvers: Array<() => void>;
  lastActiveAt: number;
}

interface IdleCodexSession {
  daemonGen: number;
  lastActiveAt: number;
}

function messageContentToText(content: OpenAIMessage['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (part.type === 'text' && typeof part.text === 'string') return part.text;
      if (part.type === 'input_text' && typeof part.text === 'string') return part.text;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function extractImageUrl(part: Record<string, unknown>): string {
  const raw = part.image_url;
  if (typeof raw === 'string') return raw.trim();
  if (raw && typeof raw === 'object' && typeof (raw as { url?: unknown }).url === 'string') {
    return (raw as { url: string }).url.trim();
  }
  return '';
}

function messageToTurnInputs(msg: OpenAIMessage): Array<Record<string, unknown>> {
  const inputs: Array<Record<string, unknown>> = [];
  if (typeof msg.content === 'string') {
    if (msg.content.length > 0) inputs.push({ type: 'text', text: msg.content });
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if ((part.type === 'text' || part.type === 'input_text') && typeof part.text === 'string') {
        inputs.push({ type: 'text', text: part.text });
      } else if (part.type === 'image_url' || part.type === 'input_image') {
        const url = extractImageUrl(part);
        if (!url) throw new GatewayError(400, 'invalid_image_url', 'image_url part must include a non-empty url');
        inputs.push({ type: 'image', url });
      } else if (part.type === 'file' || part.type === 'input_file') {
        throw new GatewayError(
          400,
          'unsupported_input_part',
          'File/PDF inputs are not supported on codex/* Mode A (use claude/* for base64 PDFs)',
        );
      } else {
        throw new GatewayError(
          400,
          'unsupported_input_part',
          `Unsupported input content part type "${String(part.type)}" on codex/* Mode A`,
        );
      }
    }
  }
  if (inputs.length === 0) inputs.push({ type: 'text', text: '' });
  return inputs;
}

export function buildCodexInjectItems(messages: OpenAIMessage[]): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    if (m.role === 'user') {
      const content: Array<Record<string, unknown>> = [];
      if (typeof m.content === 'string') {
        content.push({ type: 'input_text', text: m.content });
      } else if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if ((p.type === 'text' || p.type === 'input_text') && typeof p.text === 'string') {
            content.push({ type: 'input_text', text: p.text });
          } else if (p.type === 'image_url' || p.type === 'input_image') {
            const url = extractImageUrl(p);
            if (!url) throw new GatewayError(400, 'invalid_image_url', 'image_url part must include a non-empty url');
            content.push({ type: 'input_image', image_url: url });
          } else if (p.type === 'file' || p.type === 'input_file') {
            throw new GatewayError(
              400,
              'unsupported_input_part',
              'File/PDF inputs are not supported on codex/* Mode A (use claude/* for base64 PDFs)',
            );
          } else {
            throw new GatewayError(
              400,
              'unsupported_input_part',
              `Unsupported input content part type "${String(p.type)}" on codex/* Mode A`,
            );
          }
        }
      }
      if (content.length === 0) content.push({ type: 'input_text', text: '' });
      items.push({ type: 'message', role: 'user', content });
    } else if (m.role === 'assistant') {
      const text = messageContentToText(m.content);
      if (text) {
        items.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
      }
      if (m.tool_calls && m.tool_calls.length > 0) {
        for (const tc of m.tool_calls) {
          items.push({
            type: 'function_call',
            call_id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments || '{}',
          });
        }
      }
    } else if (m.role === 'tool') {
      items.push({
        type: 'function_call_output',
        call_id: m.tool_call_id || '',
        output: messageContentToText(m.content),
      });
    }
  }
  return items;
}

function toCodexDynamicTools(tools: OpenAIToolDefinition[] | undefined): Array<Record<string, unknown>> {
  if (!tools || tools.length === 0) return [];
  return tools.map((t) => ({
    type: 'function',
    name: t.function.name,
    description: t.function.description ?? '',
    inputSchema: t.function.parameters ?? { type: 'object', properties: {} },
  }));
}

function normalizeCodexEffort(effort: string | undefined): string | undefined {
  if (!effort) return undefined;
  const lc = effort.trim().toLowerCase();
  if (['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(lc)) return lc;
  if (lc === 'max') return 'xhigh';
  return undefined;
}

function classifyCodexTurnError(errMsg: string | undefined, errCode: string | undefined): GatewayError {
  const text = errMsg || 'codex turn failed';
  const lc = `${errCode || ''} ${text}`.toLowerCase();
  if (lc.includes('429') || lc.includes('rate_limit') || lc.includes('usage_limit') || lc.includes('quota')) {
    return new GatewayError(429, 'rate_limit_exceeded', text, true);
  }
  if (lc.includes('401') || lc.includes('unauthorized') || lc.includes('authentication')) {
    return new GatewayError(401, 'invalid_api_key', text, true);
  }
  if (lc.includes('context_length') || lc.includes('context window')) {
    return new GatewayError(400, 'context_length_exceeded', text, false);
  }
  return new GatewayError(502, 'upstream_error', text, false);
}

export class CodexAdapter {
  private readonly cfg: AppConfig;
  private readonly ledger: NativeLedger;
  private readonly semaphore: RunningSemaphore;
  private readonly telemetry?: TelemetryHub;

  private proc: ChildProcess | null = null;
  private daemonReady = false;
  private daemonGen = 0;
  private startPromise: Promise<void> | null = null;
  private nextRpcId = 1;
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private readonly threads = new Map<string, CodexThreadState>();
  private readonly idleSessions = new Map<string, IdleCodexSession>();
  private readonly agentSessions = new Map<string, { threadId: string; cwd: string; model: string }>();
  // P0-B: Synchronous exclusivity & quarantine sets for Mode B sessions
  private readonly busyAgentSessions = new Set<string>();
  private readonly quarantinedAgentSessions = new Set<string>();

  private installed = false;
  private cliVersion: string | null = null;
  private models: ModelInfo[] = [];
  private quota: BackendQuota | null = null;

  constructor(cfg: AppConfig, ledger: NativeLedger, telemetry?: TelemetryHub) {
    this.cfg = cfg;
    this.ledger = ledger;
    this.telemetry = telemetry;
    this.semaphore = new RunningSemaphore(cfg.maxConcurrentRunning);
  }

  get isAvailable(): boolean {
    return this.installed && !this.cfg.skipCodex;
  }

  isLoggedIn(): boolean {
    return fs.existsSync(path.join(this.cfg.codexHome, 'auth.json'));
  }

  private get suspendedCount(): number {
    let n = 0;
    for (const t of this.threads.values()) {
      if (t.status === 'suspended') n++;
    }
    return n;
  }

  async probe(): Promise<void> {
    if (this.cfg.skipCodex || !this.cfg.codexBin) {
      this.installed = false;
      return;
    }
    try {
      const { stdout } = await execFileAsync(this.cfg.codexBin, ['--version'], {
        timeout: 10_000,
        env: sanitizeChildEnv(process.env, { CODEX_HOME: this.cfg.codexHome }),
      });
      this.cliVersion = stdout.trim();
      this.installed = true;
      if (this.isLoggedIn()) {
        await this.refreshMetadata().catch((err) => {
          console.error('[codex] initial metadata refresh failed:', err instanceof Error ? err.message : err);
        });
      }
    } catch (err) {
      this.installed = false;
      console.error('[codex] probe failed:', err instanceof Error ? err.message : err);
    }
  }

  async refreshMetadata(): Promise<void> {
    if (!this.isAvailable || !this.isLoggedIn()) return;
    await this.ensureDaemon();
    const [modelsRes, rateLimitsRes] = await Promise.all([
      this.rpcRequest<{ data?: Array<Record<string, unknown>> }>('model/list', { limit: 100 }).catch(() => null),
      this.rpcRequest<Record<string, unknown>>('account/rateLimits/read', {}).catch(() => null),
    ]);
    if (modelsRes?.data && Array.isArray(modelsRes.data)) {
      const parsed: ModelInfo[] = [];
      const seen = new Set<string>();
      for (const m of modelsRes.data) {
        if (m.hidden === true) continue;
        const slug = String(m.model || m.id || '').trim();
        if (!slug) continue;
        const id = slug.startsWith('codex/') ? slug : `codex/${slug}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const ctx = typeof m.contextWindow === 'number' ? m.contextWindow : undefined;
        parsed.push({
          id,
          backend: 'codex',
          contextLength: ctx,
          ownedBy: 'openai-codex',
          modes: ['model', 'agent'],
        });
      }
      if (parsed.length > 0) this.models = parsed;
    }
    if (rateLimitsRes) {
      this.quota = { updatedAt: new Date().toISOString(), raw: rateLimitsRes };
      this.telemetry?.notifyQuotaUpdated('codex', rateLimitsRes);
    }
  }

  getModels(): ModelInfo[] {
    return [...this.models];
  }

  getStatus(): BackendStatus {
    return {
      backend: 'codex',
      installed: this.installed,
      version: this.cliVersion,
      loggedIn: this.isLoggedIn(),
      modeAEnabled: this.isAvailable && this.isLoggedIn(),
      modeBEnabled: this.isAvailable && this.isLoggedIn(),
      running: this.semaphore.active,
      suspended: this.suspendedCount,
      modelsCount: this.models.length,
      quota: this.quota,
      note: !this.isLoggedIn() ? 'Run `codex login` to authenticate' : undefined,
    };
  }

  private async ensureDaemon(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    if (this.daemonReady && this.proc && !this.proc.killed && this.proc.exitCode === null) return;
    this.startPromise = this.spawnDaemon().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private cleanupOnDaemonDeath(reason: string): void {
    this.daemonReady = false;
    this.proc = null;
    const err = new GatewayError(502, 'upstream_error', reason, true);
    for (const [id, p] of this.pendingRpcs.entries()) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pendingRpcs.delete(id);
    }
    for (const [tid, st] of this.threads.entries()) {
      this.closeThreadState(st, false, err);
      this.threads.delete(tid);
    }
    this.idleSessions.clear();
    this.agentSessions.clear();
    this.quarantinedAgentSessions.clear();
  }

  private async spawnDaemon(): Promise<void> {
    if (!this.cfg.codexBin) {
      throw new GatewayError(501, 'backend_unavailable', 'codex binary is not installed');
    }
    this.daemonGen++;
    const child = spawn(this.cfg.codexBin, ['app-server'], {
      cwd: this.cfg.emptyCwd,
      env: sanitizeChildEnv(process.env, { CODEX_HOME: this.cfg.codexHome }),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    trackChildProcess(child);
    this.proc = child;
    this.daemonReady = false;

    child.on('error', (err) => {
      console.error('[codex-daemon error]', err.message);
      if (this.proc === child) this.cleanupOnDaemonDeath(`codex spawn/runtime error: ${err.message}`);
    });
    child.stdin?.on('error', (err) => {
      console.error('[codex-daemon stdin error]', err.message);
      if (this.proc === child) this.cleanupOnDaemonDeath(`codex stdin error: ${err.message}`);
    });

    const rl = readline.createInterface({ input: child.stdout! });
    rl.on('line', (line) => this.handleLine(line));
    child.stderr?.on('data', (chunk) => {
      const msg = chunk.toString('utf8').trim();
      if (msg) console.error(`[codex-daemon stderr] ${msg.slice(0, 400)}`);
    });

    child.once('exit', (code, signal) => {
      if (this.proc === child) {
        this.cleanupOnDaemonDeath(`codex app-server exited (code=${code}, signal=${signal})`);
      }
    });

    try {
      await this.rpcRequest('initialize', {
        clientInfo: { name: 'llmpipe', version: VERSION },
        capabilities: { experimentalApi: true },
      });
      this.sendRaw({ jsonrpc: '2.0', method: 'initialized', params: {} });
      this.daemonReady = true;
    } catch (err) {
      if (child.pid) killProcessGroup(child.pid, 'SIGKILL');
      this.cleanupOnDaemonDeath(`codex initialize failed: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }

  private sendRaw(msg: Record<string, unknown>): void {
    if (!this.proc?.stdin?.writable) {
      throw new GatewayError(502, 'write_failed', 'codex app-server stdin is not writable', true);
    }
    this.proc.stdin.write(JSON.stringify(msg) + '\n');
  }

  private rpcRequest<T = unknown>(method: string, params: Record<string, unknown>, timeoutMs = 60_000): Promise<T> {
    const id = this.nextRpcId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new GatewayError(504, 'upstream_timeout', `codex RPC timeout on ${method}`, true));
      }, timeoutMs);
      this.pendingRpcs.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
        timer,
      });
      try {
        this.sendRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        reject(err);
      }
    });
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.id !== undefined && !msg.method) {
      const p = this.pendingRpcs.get(Number(msg.id));
      if (p) {
        this.pendingRpcs.delete(Number(msg.id));
        if (msg.error) {
          const errObj = msg.error as { message?: string; code?: number };
          const text = errObj.message || JSON.stringify(msg.error);
          const isAuth = /401|unauthorized|not logged in|authentication/i.test(text);
          const isRate = /429|rate.?limit|quota/i.test(text);
          p.reject(
            new GatewayError(
              isAuth ? 401 : isRate ? 429 : 502,
              isAuth ? 'invalid_api_key' : isRate ? 'rate_limit_exceeded' : 'upstream_error',
              text,
              isRate || (!isAuth && !/invalid|required/i.test(text)),
            ),
          );
        } else {
          p.resolve(msg.result);
        }
      }
      return;
    }

    if (msg.id !== undefined && typeof msg.method === 'string') {
      this.handleServerRequest(msg.id as number | string, msg.method, (msg.params ?? {}) as Record<string, unknown>);
      return;
    }

    if (typeof msg.method === 'string') {
      this.handleNotification(msg.method, (msg.params ?? {}) as Record<string, unknown>);
    }
  }

  private scheduleBatchFlush(st: CodexThreadState): void {
    if (st.batchTimer) clearTimeout(st.batchTimer);
    st.batchTimer = setTimeout(() => {
      st.batchTimer = null;
      if (st.status !== 'running' || !st.sink || st.bufferedCalls.size === 0) return;

      const batch = new Map(st.bufferedCalls);
      st.bufferedCalls.clear();
      st.awaitingCalls = batch;
      st.status = 'suspended';
      st.lastActiveAt = Date.now();

      const calls: OpenAIToolCall[] = [...batch.values()].map((c) => ({
        id: c.callId,
        type: 'function',
        function: { name: c.tool, arguments: c.argumentsJson },
      }));
      const sink = st.sink;
      st.sink = null;
      sink.onToolBatchReady?.(calls);
    }, 25);
  }

  private handleServerRequest(rpcId: number | string, method: string, params: Record<string, unknown>): void {
    const threadId = String(params.threadId || '');
    const st = this.threads.get(threadId);

    if (method === 'item/tool/call' && st?.mode === 'model') {
      if (typeof params.turnId === 'string' && params.turnId) st.turnId = params.turnId;
      const callId = String(params.callId || `call_${rpcId}`);
      const tool = String(params.tool || '');
      const argsJson =
        typeof params.arguments === 'string' ? params.arguments : JSON.stringify(params.arguments ?? {});
      const callObj: PendingDynamicCall = { rpcId, callId, tool, argumentsJson: argsJson };

      if (st.status === 'running' && st.sink) {
        st.bufferedCalls.set(callId, callObj);
        this.scheduleBatchFlush(st);
      } else if (st.status === 'suspended' || st.status === 'claimed') {
        st.lateCalls.set(callId, callObj);
      } else {
        try {
          this.sendRaw({
            jsonrpc: '2.0',
            id: rpcId,
            result: { success: false, errorMessage: 'Thread is already closed' },
          });
        } catch {
          // ignore
        }
      }
      return;
    }

    if (st?.mode === 'model') {
      try {
        this.sendRaw({
          jsonrpc: '2.0',
          id: rpcId,
          error: { code: -32001, message: `Refused unexpected server request in Mode A: ${method}` },
        });
      } catch {
        // ignore
      }
      const refused = new GatewayError(
        502,
        'agent_action_refused',
        `codex attempted disallowed server request: ${method}`,
        false,
      );
      st.sink?.onEvent({
        type: 'error',
        code: refused.code,
        status: refused.status,
        message: refused.message,
        retryable: false,
      });
      void this.interruptTurn(threadId, st.turnId);
      const sink = st.sink;
      st.sink = null;
      sink?.onTurnCompleted('failed', refused);
      return;
    }

    try {
      this.sendRaw({
        jsonrpc: '2.0',
        id: rpcId,
        error: { code: -32001, message: `Unhandled server request: ${method}` },
      });
    } catch {
      // ignore
    }
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method === 'account/rateLimits/updated') {
      this.quota = { updatedAt: new Date().toISOString(), raw: params };
      this.telemetry?.notifyQuotaUpdated('codex', params);
      return;
    }

    const threadId = String(params.threadId || (params.thread as { id?: string } | undefined)?.id || '');
    const st = this.threads.get(threadId);
    if (!st) return;

    const notifTurnId =
      typeof params.turnId === 'string'
        ? params.turnId
        : typeof (params.turn as { id?: string } | undefined)?.id === 'string'
          ? (params.turn as { id: string }).id
          : null;

    if (method === 'turn/started') {
      if (notifTurnId) st.turnId = notifTurnId;
      return;
    }

    // P0-B: Ignore stale turn events belonging to an earlier turn id
    if (notifTurnId && st.turnId && notifTurnId !== st.turnId) {
      return;
    }

    const sink = st.sink;

    if (method === 'item/agentMessage/delta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (delta && sink) {
        sink.collectedText += delta;
        sink.onEvent({ type: 'text_delta', text: delta });
      }
      return;
    }

    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (delta && sink) {
        sink.collectedReasoning += delta;
        sink.onEvent({ type: 'reasoning_delta', text: delta });
      }
      return;
    }

    if (method === 'item/started' || method === 'item/completed') {
      const item = params.item as { type?: string; text?: string } | undefined;
      const itemType = item?.type || '';
      if (st.mode === 'model' && itemType && !ALLOWED_MODE_A_ITEMS.has(itemType)) {
        const refused = new GatewayError(
          502,
          'agent_action_refused',
          `codex attempted disallowed item in Mode A: ${itemType}`,
          false,
        );
        sink?.onEvent({
          type: 'error',
          code: refused.code,
          status: refused.status,
          message: refused.message,
          retryable: false,
        });
        void this.interruptTurn(threadId, st.turnId);
        st.sink = null;
        sink?.onTurnCompleted('failed', refused);
        return;
      }
      if (method === 'item/completed' && itemType === 'agentMessage' && typeof item?.text === 'string') {
        if (sink && !sink.collectedText && item.text) {
          sink.collectedText = item.text;
          sink.onEvent({ type: 'text_delta', text: item.text });
        }
      }
      return;
    }

    if (method === 'thread/tokenUsage/updated') {
      const last = (params.tokenUsage as { last?: Record<string, number> } | undefined)?.last;
      if (last) {
        const prompt = Number(last.inputTokens || 0);
        const completion = Number(last.outputTokens || 0);
        const cached = Number(last.cachedInputTokens || 0);
        const reasoning = Number(last.reasoningOutputTokens || 0);
        const usage: NormalizedUsage = {
          prompt_tokens: prompt,
          completion_tokens: completion,
          total_tokens: prompt + completion,
          ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
          ...(reasoning > 0 ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
        };
        // P1-10: Persist usage on thread state even while suspended
        st.lastUsage = usage;
        if (sink) {
          sink.lastUsage = usage;
          sink.onEvent({ type: 'usage', usage });
        }
      }
      return;
    }

    if (method === 'turn/completed') {
      const turn = params.turn as { status?: string; error?: { message?: string; codexErrorInfo?: unknown } } | undefined;
      const status = turn?.status || 'completed';
      const errMsg = turn?.error?.message;
      const errCode = turn?.error?.codexErrorInfo ? JSON.stringify(turn.error.codexErrorInfo) : undefined;

      if (st.batchTimer) {
        clearTimeout(st.batchTimer);
        st.batchTimer = null;
      }

      // Resolve any waiters awaiting cancellation completion (P0-B)
      for (const r of st.cancelResolvers) r();
      st.cancelResolvers.length = 0;

      if (!sink) {
        this.closeThreadState(st, false);
        this.threads.delete(threadId);
        return;
      }

      st.status = 'closed';
      st.turnId = null;
      st.sink = null;
      this.threads.delete(threadId);

      if (status !== 'completed') {
        const gwErr =
          status === 'interrupted'
            ? new GatewayError(499, 'turn_interrupted', errMsg || 'codex turn interrupted', false)
            : classifyCodexTurnError(errMsg, errCode);
        sink.onEvent({
          type: 'error',
          code: gwErr.code,
          status: gwErr.status,
          message: gwErr.message,
          retryable: gwErr.retryable,
        });
        sink.onTurnCompleted(status, gwErr);
      } else {
        sink.onTurnCompleted(status);
      }
    }
  }

  private async interruptTurn(threadId: string, turnId: string | null): Promise<boolean> {
    if (!turnId) {
      console.error(`[codex] cannot interrupt thread ${threadId}: turnId not yet known`);
      return false;
    }
    try {
      await this.rpcRequest('turn/interrupt', { threadId, turnId }, 10_000);
      return true;
    } catch (err) {
      console.error(
        `[codex] turn/interrupt failed (thread=${threadId}, turn=${turnId}):`,
        err instanceof Error ? err.message : err,
      );
      return false;
    }
  }

  private closeThreadState(st: CodexThreadState, sendInterrupt: boolean, err?: GatewayError): void {
    if (st.batchTimer) {
      clearTimeout(st.batchTimer);
      st.batchTimer = null;
    }
    if (st.ttlTimer) {
      clearTimeout(st.ttlTimer);
      st.ttlTimer = null;
    }
    st.status = 'closed';
    this.ledger.clearPendingToolCalls([...st.awaitingCalls.keys()]);
    const allPending = [...st.awaitingCalls.values(), ...st.bufferedCalls.values(), ...st.lateCalls.values()];
    st.awaitingCalls.clear();
    st.bufferedCalls.clear();
    st.lateCalls.clear();
    const reason = err?.message || 'Session cancelled or timed out waiting for tool output';
    for (const c of allPending) {
      try {
        this.sendRaw({
          jsonrpc: '2.0',
          id: c.rpcId,
          result: { success: false, errorMessage: reason },
        });
      } catch {
        // daemon gone
      }
    }
    if (sendInterrupt && st.turnId) {
      void this.interruptTurn(st.threadId, st.turnId);
    }
    for (const r of st.cancelResolvers) r();
    st.cancelResolvers.length = 0;

    if (st.sink) {
      const sink = st.sink;
      st.sink = null;
      // P1-3: Preserve original GatewayError (including retryable: true on daemon crash/timeout)
      sink.onTurnCompleted('failed', err ?? new GatewayError(502, 'upstream_error', reason, false));
    }
  }

  private enforceSuspendedCap(excludeThreadId?: string): void {
    while (this.suspendedCount > this.cfg.maxSuspendedCodex) {
      let oldest: CodexThreadState | null = null;
      for (const st of this.threads.values()) {
        if (st.threadId === excludeThreadId) continue;
        if (st.status === 'suspended' && (!oldest || st.lastActiveAt < oldest.lastActiveAt)) {
          oldest = st;
        }
      }
      if (!oldest) break;
      this.closeThreadState(oldest, true, new GatewayError(503, 'session_evicted', 'Suspended session evicted by cap', false));
      this.threads.delete(oldest.threadId);
    }
  }

  /**
   * Mode A: High-fidelity OpenAI Chat Completions over `codex app-server`.
   */
  async runModelTurn(
    model: string,
    req: ChatCompletionRequest,
    onEvent: (ev: ModelTurnEvent) => void,
    signal: AbortSignal,
  ): Promise<{ sessionMode: SessionMode; usage?: NormalizedUsage }> {
    if (!this.isAvailable) {
      throw new GatewayError(501, 'backend_unavailable', 'codex backend is not available', true);
    }
    if (!this.isLoggedIn()) {
      throw new GatewayError(
        401,
        'invalid_api_key',
        `codex is not logged in. Run: CODEX_HOME="${this.cfg.codexHome}" codex login`,
        true,
      );
    }

    await this.ensureDaemon();
    if (signal.aborted) throw new GatewayError(499, 'client_closed', 'Client disconnected');

    const effort = normalizeCodexEffort(req.reasoning_effort) ?? '';
    const { systemPrompt, nonSystem } = extractSystemPrompt(req.messages);
    const systemHash = sha256(systemPrompt);
    const effectiveTools = req.tool_choice === 'none' ? undefined : req.tools;
    const toolsHash = hashTools(effectiveTools);
    const oneShot = isOneShotRequest(req.messages, effectiveTools);

    // P0-8: Synchronously claim suspended session BEFORE `await semaphore.acquire()`
    const trailingTools = extractTrailingToolResults(nonSystem);
    let claimedThread: CodexThreadState | null = null;
    let claimedCalls: Map<string, PendingDynamicCall> | null = null;
    if (trailingTools.length > 0) {
      const owner = this.ledger.findToolOwner(trailingTools.map((t) => t.callId));
      if (owner && owner.backend === 'codex') {
        const candidate = this.threads.get(owner.sessionKey);
        if (
          candidate &&
          candidate.status === 'suspended' &&
          candidate.daemonGen === this.daemonGen &&
          candidate.model === model &&
          candidate.toolsHash === toolsHash &&
          candidate.systemHash === systemHash &&
          candidate.effort === effort
        ) {
          const allPresent = [...candidate.awaitingCalls.keys()].every((cid) =>
            trailingTools.some((t) => t.callId === cid),
          );
          if (allPresent) {
            candidate.status = 'claimed';
            if (candidate.ttlTimer) {
              clearTimeout(candidate.ttlTimer);
              candidate.ttlTimer = null;
            }
            claimedCalls = new Map(candidate.awaitingCalls);
            candidate.awaitingCalls.clear();
            this.ledger.clearPendingToolCalls([...claimedCalls.keys()]);
            claimedThread = candidate;
          } else {
            this.closeThreadState(candidate, true, new GatewayError(400, 'tool_mismatch', 'Mismatched tool result set'));
            this.threads.delete(candidate.threadId);
          }
        }
      }
    }

    let releaseRunning: () => void;
    try {
      releaseRunning = await this.semaphore.acquire(signal);
    } catch (err) {
      if (claimedThread) {
        if (claimedCalls) {
          for (const [k, v] of claimedCalls) claimedThread.awaitingCalls.set(k, v);
        }
        this.closeThreadState(claimedThread, true, new GatewayError(499, 'client_closed', 'Aborted while waiting for slot'));
        this.threads.delete(claimedThread.threadId);
      }
      throw new GatewayError(499, 'client_closed', err instanceof Error ? err.message : 'Aborted');
    }

    // P1-1: Re-verify claimedThread survived semaphore wait on the same daemon generation!
    if (claimedThread && (claimedThread.status !== 'claimed' || claimedThread.daemonGen !== this.daemonGen)) {
      claimedThread = null;
      claimedCalls = null;
    }

    let sessionMode: SessionMode = oneShot ? 'one-shot' : 'live';
    let currentThread: CodexThreadState | null = claimedThread;

    try {
      reloadRuntimePolicy(this.cfg);
      if (isBackendDisabled(this.cfg, 'codex')) {
        if (currentThread) {
          if (claimedCalls) {
            for (const [k, v] of claimedCalls) currentThread.awaitingCalls.set(k, v);
          }
          this.closeThreadState(currentThread, true, backendDisabledError('codex'));
          this.threads.delete(currentThread.threadId);
          currentThread = null;
        }
        throw backendDisabledError('codex');
      }
      try {
        await this.ensureDaemon();
        if (signal.aborted) throw new GatewayError(499, 'client_closed', 'Client disconnected');
      } catch (err) {
        if (claimedThread) {
          if (claimedCalls) {
            for (const [k, v] of claimedCalls) claimedThread.awaitingCalls.set(k, v);
          }
          this.closeThreadState(
            claimedThread,
            true,
            err instanceof GatewayError ? err : new GatewayError(502, 'upstream_error', String(err), true),
          );
          this.threads.delete(claimedThread.threadId);
        }
        throw err;
      }

      const turnPromise = new Promise<{
        finished: 'completed' | 'tool_calls';
        usage?: NormalizedUsage;
      }>((resolve, reject) => {
        const onAbort = () => {
          if (currentThread) {
            this.closeThreadState(currentThread, true, new GatewayError(499, 'client_closed', 'Client disconnected'));
            this.threads.delete(currentThread.threadId);
          }
          reject(new GatewayError(499, 'client_closed', 'Client disconnected'));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        const cleanupAbort = () => signal.removeEventListener('abort', onAbort);

        const attachSink = (st: CodexThreadState) => {
          st.status = 'running';
          // P0-A: Capture `sink` directly in closure (never read `st.sink` after it's cleared!)
          const sink: ActiveStepSink = {
            onEvent,
            collectedText: '',
            collectedReasoning: '',
            lastUsage: st.lastUsage,
            onToolBatchReady: (calls) => {
              cleanupAbort();
              this.enforceSuspendedCap(st.threadId);
              st.ttlTimer = setTimeout(() => {
                if (st.status === 'suspended') {
                  this.closeThreadState(st, true, new GatewayError(504, 'tool_timeout', 'Tool wait timeout exceeded'));
                  this.threads.delete(st.threadId);
                }
              }, this.cfg.toolWaitTimeoutMs);

              this.ledger.registerPendingToolCalls({
                backend: 'codex',
                model,
                sessionKey: st.threadId,
                callIds: calls.map((c) => c.id),
              });

              const usage = sink.lastUsage ?? st.lastUsage;
              onEvent({ type: 'tool_calls', calls });
              onEvent({ type: 'done', finishReason: 'tool_calls' });
              resolve({ finished: 'tool_calls', usage });
            },
            onTurnCompleted: (status, err) => {
              cleanupAbort();
              if (status !== 'completed') {
                reject(err ?? new GatewayError(502, 'upstream_error', `codex turn ${status}`));
                return;
              }
              const finalText = sink.collectedText;
              const finalUsage = sink.lastUsage ?? st.lastUsage;
              if (!oneShot) {
                this.ledger.deleteCheckpointsForSession(st.threadId);
                this.idleSessions.set(st.threadId, {
                  daemonGen: st.daemonGen,
                  lastActiveAt: Date.now(),
                });
                const assistantMsg: OpenAIMessage = { role: 'assistant', content: finalText };
                const prefixHash = hashMessagesPrefix([...req.messages, assistantMsg]);
                this.ledger.saveCheckpoint({
                  backend: 'codex',
                  sessionId: st.threadId,
                  model,
                  effort,
                  systemHash,
                  toolsHash,
                  prefixHash,
                  updatedAt: Date.now(),
                });
              }
              onEvent({ type: 'done', finishReason: 'stop' });
              resolve({ finished: 'completed', usage: finalUsage });
            },
          };
          st.sink = sink;
        };

        (async () => {
          if (claimedThread && claimedCalls) {
            sessionMode = 'live';
            onEvent({ type: 'meta', sessionMode });
            attachSink(claimedThread);

            const byId = new Map(trailingTools.map((t) => [t.callId, t.content]));
            for (const call of claimedCalls.values()) {
              const outputText = byId.get(call.callId) ?? '';
              this.sendRaw({
                jsonrpc: '2.0',
                id: call.rpcId,
                result: {
                  success: true,
                  contentItems: [{ type: 'inputText', text: outputText }],
                },
              });
            }

            if (claimedThread.lateCalls.size > 0) {
              for (const [k, v] of claimedThread.lateCalls) {
                claimedThread.bufferedCalls.set(k, v);
              }
              claimedThread.lateCalls.clear();
              this.scheduleBatchFlush(claimedThread);
            }
            return;
          }

          // Case 2: Idle warm thread continuation
          const lastMsg = nonSystem[nonSystem.length - 1];
          if (!oneShot && lastMsg?.role === 'user' && nonSystem.length > 1) {
            const prevPrefixHash = hashMessagesPrefix(req.messages.slice(0, -1));
            const cp = this.ledger.findCheckpoint('codex', model, effort, systemHash, toolsHash, prevPrefixHash);
            const idle = cp ? this.idleSessions.get(cp.sessionId) : undefined;
            if (cp && idle && idle.daemonGen === this.daemonGen) {
              this.ledger.deleteCheckpointsForSession(cp.sessionId);
              this.idleSessions.delete(cp.sessionId);
              sessionMode = 'live';
              onEvent({ type: 'meta', sessionMode });

              const st: CodexThreadState = {
                threadId: cp.sessionId,
                daemonGen: this.daemonGen,
                mode: 'model',
                turnId: null,
                status: 'running',
                model,
                effort,
                systemHash,
                toolsHash,
                bufferedCalls: new Map(),
                awaitingCalls: new Map(),
                lateCalls: new Map(),
                batchTimer: null,
                ttlTimer: null,
                sink: null,
                cancelResolvers: [],
                lastActiveAt: Date.now(),
              };
              currentThread = st;
              this.threads.set(st.threadId, st);
              attachSink(st);

              const turnRes = await this.rpcRequest<{ turn?: { id?: string } }>('turn/start', {
                threadId: st.threadId,
                ...(effort ? { effort } : {}),
                ...(req.output_schema ? { outputSchema: req.output_schema } : {}),
                input: messageToTurnInputs(lastMsg),
              });
              if (turnRes?.turn?.id) st.turnId = turnRes.turn.id;
              if (signal.aborted) {
                this.closeThreadState(st, true, new GatewayError(499, 'client_closed', 'Aborted after turn/start'));
                this.threads.delete(st.threadId);
              }
              return;
            }
          }

          // Case 3: Fresh isolated thread (+ native thread/inject_items if multi-turn)
          const dynamicTools = toCodexDynamicTools(effectiveTools);
          const baseInstructions = systemPrompt || 'You are a helpful AI assistant.';
          const developerInstructions =
            dynamicTools.length > 0
              ? 'Use the declared dynamic tools directly when needed.'
              : 'Answer the user directly and concisely.';

          const started = await this.rpcRequest<{ thread: { id: string } }>('thread/start', {
            model,
            ephemeral: true,
            isolatedDynamicTools: true,
            baseInstructions,
            developerInstructions,
            config: {},
            environments: [],
            selectedCapabilityRoots: [],
            ...(dynamicTools.length > 0 ? { dynamicTools } : {}),
          });
          if (signal.aborted) return;

          const tid = started.thread.id;
          if (nonSystem.length > 1) {
            sessionMode = 'injected-native';
            const prior = lastMsg?.role === 'user' ? nonSystem.slice(0, -1) : nonSystem;
            const injectItems = buildCodexInjectItems(prior);
            if (injectItems.length > 0) {
              await this.rpcRequest('thread/inject_items', { threadId: tid, items: injectItems });
              if (signal.aborted) return;
            }
          }

          onEvent({ type: 'meta', sessionMode });
          const st: CodexThreadState = {
            threadId: tid,
            daemonGen: this.daemonGen,
            mode: 'model',
            turnId: null,
            status: 'running',
            model,
            effort,
            systemHash,
            toolsHash,
            bufferedCalls: new Map(),
            awaitingCalls: new Map(),
            lateCalls: new Map(),
            batchTimer: null,
            ttlTimer: null,
            sink: null,
            cancelResolvers: [],
            lastActiveAt: Date.now(),
          };
          currentThread = st;
          this.threads.set(tid, st);
          attachSink(st);

          let turnInput: Array<Record<string, unknown>>;
          if (lastMsg?.role === 'user') {
            turnInput = messageToTurnInputs(lastMsg);
          } else if (lastMsg?.role === 'tool') {
            turnInput = [{ type: 'text', text: 'Continue based on the tool results above.' }];
          } else {
            turnInput = [{ type: 'text', text: 'Continue.' }];
          }

          const turnRes = await this.rpcRequest<{ turn?: { id?: string } }>('turn/start', {
            threadId: tid,
            ...(effort ? { effort } : {}),
            ...(req.output_schema ? { outputSchema: req.output_schema } : {}),
            input: turnInput,
          });
          if (turnRes?.turn?.id) st.turnId = turnRes.turn.id;
          if (signal.aborted) {
            this.closeThreadState(st, true, new GatewayError(499, 'client_closed', 'Aborted after turn/start'));
            this.threads.delete(tid);
          }
        })().catch((err) => {
          cleanupAbort();
          const gwErr =
            err instanceof GatewayError
              ? err
              : new GatewayError(502, 'upstream_error', err instanceof Error ? err.message : String(err), true);
          if (currentThread) {
            this.closeThreadState(currentThread, true, gwErr);
            this.threads.delete(currentThread.threadId);
          }
          reject(gwErr);
        });
      });

      const outcome = await turnPromise;
      return { sessionMode, usage: outcome.usage };
    } finally {
      releaseRunning();
      this.pruneIdleSessions();
    }
  }

  /**
   * Mode B: Full native Codex coding agent inside an allowlisted workspace.
   * Fixes P0-A (closure-captured sink), P0-B (sync session reservation + cancel drain/quarantine + turnId check), and P0-9.
   */
  async runAgent(input: AgentRunInput, signal: AbortSignal): Promise<AgentRunResult> {
    if (!this.isAvailable || !this.isLoggedIn()) {
      throw new GatewayError(501, 'backend_unavailable', 'codex backend is not available or not logged in');
    }
    if (signal.aborted) throw new GatewayError(499, 'cancelled', 'Agent run cancelled');

    // P0-B: Synchronous session exclusivity & quarantine check BEFORE any await!
    let reservedKey: string | null = null;
    if (input.sessionId) {
      if (this.quarantinedAgentSessions.has(input.sessionId)) {
        throw new GatewayError(
          409,
          'session_quarantined',
          `Codex agent session ${input.sessionId} did not terminate cleanly after cancel and is quarantined`,
        );
      }
      const existing = this.agentSessions.get(input.sessionId);
      if (existing && !isSameDir(existing.cwd, input.cwd)) {
        throw new GatewayError(409, 'session_cwd_mismatch', 'Cannot continue agent session in a different workspace cwd');
      }
      if (this.busyAgentSessions.has(input.sessionId) || this.threads.has(input.sessionId)) {
        throw new GatewayError(409, 'session_busy', `Codex agent session ${input.sessionId} already has an active turn`);
      }
      this.busyAgentSessions.add(input.sessionId);
      reservedKey = input.sessionId;
    }

    let release: (() => void) | null = null;
    let activeThread: CodexThreadState | null = null;
    let aborted = false;

    try {
      release = await this.semaphore.acquire(signal);
      if (signal.aborted) throw new GatewayError(499, 'cancelled', 'Agent run cancelled');
      reloadRuntimePolicy(this.cfg);
      if (isBackendDisabled(this.cfg, 'codex')) throw backendDisabledError('codex');
      await this.ensureDaemon();

      const t0 = Date.now();
      let threadId: string;
      let resolvedModel = input.model || 'gpt-6.2-sol';
      const sandbox =
        input.permissionMode === 'yolo'
          ? 'danger-full-access'
          : input.permissionMode === 'workspace-write'
            ? 'workspace-write'
            : 'read-only';
      const sandboxPolicy =
        input.permissionMode === 'yolo'
          ? { type: 'dangerFullAccess' }
          : input.permissionMode === 'workspace-write'
            ? { type: 'workspaceWrite', writableRoots: [input.cwd] }
            : { type: 'readOnly' };

      if (input.sessionId && this.agentSessions.has(input.sessionId)) {
        const existing = this.agentSessions.get(input.sessionId)!;
        if (input.model && input.model !== existing.model) {
          throw new GatewayError(
            400,
            'model_change_on_resume',
            `Cannot change Codex agent model from "${existing.model}" to "${input.model}" while resuming session ${input.sessionId}`,
          );
        }
        threadId = existing.threadId;
        resolvedModel = existing.model;
      } else if (input.sessionId) {
        const resumed = await this.rpcRequest<{ thread: { id: string }; model?: string }>('thread/resume', {
          threadId: input.sessionId,
          cwd: input.cwd,
          ...(input.model ? { model: input.model } : {}),
          sandbox,
          approvalPolicy: 'never',
        });
        threadId = resumed.thread.id;
        resolvedModel = resumed.model || resolvedModel;
      } else {
        const started = await this.rpcRequest<{ thread: { id: string }; model?: string }>('thread/start', {
          cwd: input.cwd,
          model: resolvedModel,
          sandbox,
          approvalPolicy: 'never',
        });
        threadId = started.thread.id;
        resolvedModel = started.model || resolvedModel;
        this.busyAgentSessions.add(threadId);
        reservedKey = threadId;
      }

      if (signal.aborted) throw new GatewayError(499, 'cancelled', 'Agent run cancelled');
      this.agentSessions.set(threadId, { threadId, cwd: input.cwd, model: resolvedModel });

      const st: CodexThreadState = {
        threadId,
        daemonGen: this.daemonGen,
        mode: 'agent',
        turnId: null,
        status: 'running',
        model: resolvedModel,
        effort: input.effort || '',
        systemHash: '',
        toolsHash: '',
        bufferedCalls: new Map(),
        awaitingCalls: new Map(),
        lateCalls: new Map(),
        batchTimer: null,
        ttlTimer: null,
        sink: null,
        cancelResolvers: [],
        lastActiveAt: Date.now(),
      };
      activeThread = st;
      this.threads.set(threadId, st);

      const result = await new Promise<AgentRunResult>((resolve, reject) => {
        // P0-A: Capture local `sink` directly so `collectedText`/`collectedReasoning`/`lastUsage` are NEVER lost!
        const sink: ActiveStepSink = {
          onEvent: () => {},
          collectedText: '',
          collectedReasoning: '',
          onTurnCompleted: (status, err) => {
            signal.removeEventListener('abort', onAbort);
            if (status !== 'completed') {
              reject(err ?? new GatewayError(502, 'agent_failed', `codex agent turn ${status}`));
              return;
            }
            resolve({
              sessionId: threadId,
              backend: 'codex',
              model: resolvedModel,
              text: sink.collectedText,
              reasoning: sink.collectedReasoning,
              stopReason: status,
              usage: sink.lastUsage ?? st.lastUsage,
              durationMs: Date.now() - t0,
            });
          },
        };
        st.sink = sink;

        const onAbort = () => {
          aborted = true;
          st.status = 'cancelling';
          st.sink = null;
          void this.interruptTurn(threadId, st.turnId);
          reject(new GatewayError(499, 'cancelled', 'Agent run cancelled'));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });

        const effort = normalizeCodexEffort(input.effort);
        this.rpcRequest<{ turn?: { id?: string } }>('turn/start', {
          threadId,
          cwd: input.cwd,
          sandboxPolicy,
          ...(effort ? { effort } : {}),
          input: [{ type: 'text', text: input.prompt }],
        })
          .then((res) => {
            if (res?.turn?.id) st.turnId = res.turn.id;
            if (signal.aborted) {
              void this.interruptTurn(threadId, st.turnId);
            }
          })
          .catch((err) => {
            signal.removeEventListener('abort', onAbort);
            st.sink = null;
            this.threads.delete(threadId);
            reject(err);
          });
      });

      return result;
    } finally {
      // P0-B: If cancelled, wait up to 10s for turn/completed before releasing exclusivity; else quarantine!
      if (aborted && activeThread && this.threads.has(activeThread.threadId)) {
        const st = activeThread;
        const settled = await Promise.race([
          new Promise<boolean>((r) => {
            st.cancelResolvers.push(() => r(true));
          }),
          new Promise<boolean>((r) => setTimeout(() => r(false), 10_000)),
        ]);
        if (!settled) {
          this.quarantinedAgentSessions.add(st.threadId);
          this.threads.delete(st.threadId);
        }
      }
      if (reservedKey) this.busyAgentSessions.delete(reservedKey);
      if (release) release();
    }
  }

  async cancelAgent(sessionId: string): Promise<boolean> {
    const st = this.threads.get(sessionId);
    if (!st || st.mode !== 'agent') return false;
    return this.interruptTurn(sessionId, st.turnId);
  }

  private pruneIdleSessions(): void {
    const now = Date.now();
    for (const [id, s] of this.idleSessions.entries()) {
      if (now - s.lastActiveAt > this.cfg.idleSessionTtlMs) {
        this.idleSessions.delete(id);
        this.ledger.deleteCheckpointsForSession(id);
      }
    }
  }

  async shutdown(): Promise<void> {
    for (const st of [...this.threads.values()]) {
      this.closeThreadState(st, false, new GatewayError(503, 'shutdown', 'Gateway shutting down', false));
    }
    this.threads.clear();
    if (this.proc?.pid) {
      killProcessGroup(this.proc.pid, 'SIGKILL');
      this.proc = null;
      this.daemonReady = false;
    }
  }
}
