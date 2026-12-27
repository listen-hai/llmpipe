import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import * as acp from '@agentclientprotocol/sdk';
import type { AppConfig } from '../config.js';
import { isSameDir } from '../config.js';
import { killProcessGroup, sanitizeChildEnv, trackChildProcess } from '../runtime/process.js';
import { RunningSemaphore } from '../runtime/semaphore.js';
import type { TelemetryHub } from '../runtime/telemetry.js';
import {
  GatewayError,
  type AgentPermissionMode,
  type AgentRunInput,
  type AgentRunResult,
  type BackendQuota,
  type BackendStatus,
  type ModelInfo,
  type NormalizedUsage,
} from '../types.js';

const execFileAsync = promisify(execFile);

interface ActiveAgyPrompt {
  text: string;
  reasoning: string;
  cwd: string;
  permissionMode: AgentPermissionMode;
}

function isPathInsideDir(rootDir: string, candidatePath: string): boolean {
  if (!candidatePath) return false;
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(rootDir);
  } catch {
    return false;
  }
  const abs = path.isAbsolute(candidatePath) ? path.resolve(candidatePath) : path.resolve(realRoot, candidatePath);
  // Resolve existing file or walk up to nearest existing parent directory (for new file creations)
  let check = abs;
  let suffix = '';
  while (true) {
    try {
      const realExisting = fs.realpathSync(check);
      const finalPath = suffix ? path.join(realExisting, suffix) : realExisting;
      const rel = path.relative(realRoot, finalPath);
      return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
    } catch {
      const parent = path.dirname(check);
      if (parent === check) return false;
      suffix = suffix ? path.join(path.basename(check), suffix) : path.basename(check);
      check = parent;
    }
  }
}

function isSafeWorkspaceEditRequest(
  toolCall: { kind?: string; locations?: Array<{ path?: string }> } | undefined,
  cwd: string,
): boolean {
  if (!toolCall || toolCall.kind !== 'edit') return false;
  const locs = toolCall.locations;
  if (!Array.isArray(locs) || locs.length === 0) return false;
  return locs.every((loc) => typeof loc?.path === 'string' && isPathInsideDir(cwd, loc.path));
}

export function parseAgyModelsOutput(raw: string): ModelInfo[] {
  const out: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.includes('\t')) continue;
    const slug = (line.trim().split('\t')[0] || '').trim();
    if (!slug || /\s/.test(slug)) continue;
    const id = slug.startsWith('agy/') ? slug : `agy/${slug}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, backend: 'agy', ownedBy: 'google-antigravity', modes: ['agent'] });
  }
  return out;
}

export function parseAgyUsageOutput(raw: string): Record<string, unknown> | null {
  const gemini: Record<string, unknown> = {};
  const claudeGpt: Record<string, unknown> = {};
  for (const line of raw.split(/\r?\n/)) {
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const group = cols[0]!.toLowerCase();
    const win = cols[1]!.toLowerCase();
    const val = cols[2]!;
    const reset = cols[3] || '';
    const target = group.includes('gemini')
      ? gemini
      : group.includes('claude') || group.includes('gpt')
        ? claudeGpt
        : null;
    if (!target) continue;
    const prefix = win.includes('five hour') || win.includes('5h') ? 'five_hour' : win.includes('weekly') ? 'weekly' : null;
    if (!prefix) continue;
    const pct = val.endsWith('%') ? Number.parseFloat(val.slice(0, -1)) : Number.NaN;
    target[`${prefix}_remaining_percent`] = Number.isFinite(pct) ? pct : null;
    if (reset) target[`${prefix}_resets_at`] = reset;
  }
  const root: Record<string, unknown> = {};
  if (Object.keys(gemini).length > 0) root.gemini = gemini;
  if (Object.keys(claudeGpt).length > 0) root.claude_gpt = claudeGpt;
  return Object.keys(root).length > 0 ? root : null;
}

/**
 * P1-13: Only select `allow_once` (NEVER `allow_always`) when `workspace-write` is requested.
 */
function pickPermissionOption(
  options: Array<{ optionId?: string; kind?: string }> | undefined,
  allow: boolean,
): Record<string, unknown> {
  if (!allow || !options || options.length === 0) {
    return { outcome: { outcome: 'cancelled' } };
  }
  const hit = options.find((o) => o.kind === 'allow_once' && o.optionId);
  if (hit?.optionId) {
    return { outcome: { outcome: 'selected', optionId: hit.optionId } };
  }
  return { outcome: { outcome: 'cancelled' } };
}

/**
 * Race any ACP RPC promise against an AbortSignal and a hard timeout so no RPC
 * (`initialize`, `session/new`, `session/load`, `set_config_option`, `session/prompt`)
 * can ever wedge the single Agy permit forever (P0-C).
 */
function raceWithAbortAndTimeout<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeoutMs: number,
  label: string,
): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new GatewayError(499, 'cancelled', `Aborted before ${label}`));
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      reject(new GatewayError(504, 'acp_timeout', `agy ACP timeout on ${label} (${timeoutMs}ms)`));
    }, timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new GatewayError(499, 'cancelled', `agy ACP aborted during ${label}`));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Antigravity ACP adapter (Mode B — Native Agent Only).
 * Uses official `@agentclientprotocol/sdk` over persistent `agy acp` stdio process.
 */
export class AgyAdapter {
  private readonly cfg: AppConfig;
  private readonly semaphore: RunningSemaphore;
  private readonly telemetry?: TelemetryHub;

  private proc: ChildProcess | null = null;
  private conn: acp.ClientConnection | null = null;
  private startPromise: Promise<void> | null = null;

  private installed = false;
  private cliVersion: string | null = null;
  private loggedIn = false;
  private models: ModelInfo[] = [];
  private quota: BackendQuota | null = null;

  private readonly activePrompts = new Map<string, ActiveAgyPrompt>();
  private readonly knownSessions = new Map<string, { cwd: string; model: string }>();

  constructor(cfg: AppConfig, telemetry?: TelemetryHub) {
    this.cfg = cfg;
    this.telemetry = telemetry;
    this.semaphore = new RunningSemaphore(1);
  }

  get isAvailable(): boolean {
    return this.installed && !this.cfg.skipAgy;
  }

  async probe(): Promise<void> {
    if (this.cfg.skipAgy || !this.cfg.agyBin) {
      this.installed = false;
      return;
    }
    try {
      const { stdout } = await execFileAsync(this.cfg.agyBin, ['--version'], {
        timeout: 10_000,
        env: sanitizeChildEnv(),
      });
      this.cliVersion = stdout.trim();
      this.installed = true;
      await this.refreshMetadata().catch((err) => {
        console.error('[agy] initial metadata refresh failed:', err instanceof Error ? err.message : err);
      });
    } catch (err) {
      this.installed = false;
      console.error('[agy] probe failed:', err instanceof Error ? err.message : err);
    }
  }

  async refreshMetadata(): Promise<void> {
    if (!this.isAvailable || !this.cfg.agyBin) return;
    const env = sanitizeChildEnv();
    const [modelsOut, usageOut] = await Promise.all([
      execFileAsync(this.cfg.agyBin, ['models'], { timeout: 15_000, env }).catch(() => null),
      execFileAsync(this.cfg.agyBin, ['usage'], { timeout: 15_000, env }).catch(() => null),
    ]);
    if (modelsOut?.stdout) {
      const parsed = parseAgyModelsOutput(modelsOut.stdout);
      if (parsed.length > 0) {
        this.models = parsed;
        this.loggedIn = true;
      }
    }
    if (usageOut?.stdout) {
      const u = parseAgyUsageOutput(usageOut.stdout);
      if (u) {
        this.quota = { updatedAt: new Date().toISOString(), raw: u };
        this.loggedIn = true;
        this.telemetry?.notifyQuotaUpdated('agy', u);
      }
    }
  }

  getModels(): ModelInfo[] {
    return [...this.models];
  }

  getStatus(): BackendStatus {
    return {
      backend: 'agy',
      installed: this.installed,
      version: this.cliVersion,
      loggedIn: this.loggedIn,
      modeAEnabled: false,
      modeBEnabled: this.isAvailable && this.loggedIn,
      running: this.semaphore.active,
      suspended: 0,
      modelsCount: this.models.length,
      quota: this.quota,
      note: 'Mode B (Native ACP Agent) only; uses user Antigravity login via `agy acp`.',
    };
  }

  private killAndResetChild(target: ChildProcess | null): void {
    if (!target) return;
    if (target.pid) killProcessGroup(target.pid, 'SIGKILL');
    if (this.proc === target) {
      this.proc = null;
      this.conn = null;
      this.knownSessions.clear();
      this.activePrompts.clear();
    }
  }

  private async ensureConnection(signal: AbortSignal, rpcTimeoutMs: number): Promise<{ conn: acp.ClientConnection; child: ChildProcess }> {
    if (this.startPromise) {
      await raceWithAbortAndTimeout(this.startPromise, signal, rpcTimeoutMs, 'ensureConnection');
    }
    if (this.conn && this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return { conn: this.conn, child: this.proc };
    }
    this.startPromise = this.spawnAcp(signal, rpcTimeoutMs).finally(() => {
      this.startPromise = null;
    });
    await this.startPromise;
    if (!this.conn || !this.proc) {
      throw new GatewayError(502, 'spawn_failed', 'Failed to establish agy acp connection', true);
    }
    return { conn: this.conn, child: this.proc };
  }

  private async spawnAcp(signal: AbortSignal, rpcTimeoutMs: number): Promise<void> {
    if (!this.cfg.agyBin) {
      throw new GatewayError(501, 'backend_unavailable', 'agy binary is not installed');
    }
    const child = spawn(this.cfg.agyBin, ['acp'], {
      cwd: this.cfg.emptyCwd,
      env: sanitizeChildEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    trackChildProcess(child);
    this.proc = child;

    child.on('error', (err) => {
      console.error('[agy-acp error]', err.message);
      this.killAndResetChild(child);
    });
    child.stdin?.on('error', (err) => {
      console.error('[agy-acp stdin error]', err.message);
      this.killAndResetChild(child);
    });
    child.stderr?.on('data', (chunk) => {
      const s = chunk.toString('utf8').trim();
      if (s) console.error(`[agy-acp stderr] ${s.slice(0, 300)}`);
    });
    child.once('exit', () => {
      if (this.proc === child) {
        this.proc = null;
        this.conn = null;
        this.knownSessions.clear();
        this.activePrompts.clear();
      }
    });

    const stream = acp.ndJsonStream(Writable.toWeb(child.stdin!), Readable.toWeb(child.stdout!));

    const app = acp
      .client()
      .onRequest('session/request_permission', async (ctx) => {
        const p = ctx.params as unknown as {
          sessionId?: string;
          toolCall?: { kind?: string; locations?: Array<{ path?: string }> };
          options?: Array<{ optionId?: string; kind?: string }>;
        };
        const active = p.sessionId ? this.activePrompts.get(p.sessionId) : undefined;
        // P0-2: Only `yolo` auto-approves arbitrary requests; `workspace-write` approves ONLY verified in-workspace file edits!
        const allow =
          active?.permissionMode === 'yolo' ||
          (active?.permissionMode === 'workspace-write' && isSafeWorkspaceEditRequest(p.toolCall, active.cwd));
        return pickPermissionOption(p.options, allow) as never;
      })
      .onNotification('session/update', async (ctx) => {
        const p = ctx.params as unknown as {
          sessionId?: string;
          update?: { sessionUpdate?: string; content?: { type?: string; text?: string } };
        };
        const active = p.sessionId ? this.activePrompts.get(p.sessionId) : undefined;
        if (!active || !p.update) return;
        const kind = p.update.sessionUpdate;
        const txt = p.update.content?.text;
        if (!txt) return;
        if (kind === 'agent_message_chunk') {
          active.text += txt;
        } else if (kind === 'agent_thought_chunk') {
          active.reasoning += txt;
        }
      });

    const conn = app.connect(stream);
    try {
      await raceWithAbortAndTimeout(
        conn.agent.request('initialize', {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: { name: 'llmpipe', version: '2.0.0' },
        }),
        signal,
        Math.min(rpcTimeoutMs, 30_000),
        'initialize',
      );
      this.conn = conn;
    } catch (err) {
      this.killAndResetChild(child);
      throw err;
    }
  }

  /**
   * Mode B: Native Antigravity coding agent over ACP.
   * Fixes P0-C: `ensureConnection()` inside semaphore, ALL RPCs abortable+timed,
   * grace-kill timer bound to specific `targetChild` and ALWAYS cleared in outer `finally`.
   */
  async runAgent(input: AgentRunInput, signal: AbortSignal): Promise<AgentRunResult> {
    if (!this.isAvailable) {
      throw new GatewayError(501, 'backend_unavailable', 'agy backend is not installed');
    }
    if (signal.aborted) throw new GatewayError(499, 'cancelled', 'Agent run cancelled');

    if (input.sessionId) {
      const existing = this.knownSessions.get(input.sessionId);
      if (existing && !isSameDir(existing.cwd, input.cwd)) {
        throw new GatewayError(409, 'session_cwd_mismatch', 'Cannot continue agy session in a different workspace cwd');
      }
    }

    const release = await this.semaphore.acquire(signal);
    const t0 = Date.now();
    const totalTimeoutMs = input.timeoutMs ?? this.cfg.requestTimeoutMs;
    const setupTimeoutMs = Math.min(totalTimeoutMs, 30_000);

    let sessionId = input.sessionId || '';
    const permissionMode = input.permissionMode ?? 'read-only';
    let targetChild: ChildProcess | null = null;
    let conn: acp.ClientConnection | null = null;
    let graceKillTimer: NodeJS.Timeout | null = null;
    let aborted = false;

    const onAbort = () => {
      aborted = true;
      if (conn && sessionId) {
        conn.agent.notify('session/cancel', { sessionId } as never).catch(() => {});
      }
      // P0-C: Kill ONLY the specific `targetChild` (never a newly spawned successor!)
      const capturedChild = targetChild;
      if (capturedChild && !graceKillTimer) {
        graceKillTimer = setTimeout(() => {
          if (this.proc === capturedChild) {
            this.killAndResetChild(capturedChild);
          }
        }, 5_000);
      }
    };

    try {
      if (signal.aborted) throw new GatewayError(499, 'cancelled', 'Agent run cancelled');
      signal.addEventListener('abort', onAbort, { once: true });

      const established = await this.ensureConnection(signal, setupTimeoutMs);
      conn = established.conn;
      targetChild = established.child;

      let resolvedModel = input.model || 'gemini-4-neon';
      if (sessionId && !this.knownSessions.has(sessionId)) {
        await raceWithAbortAndTimeout(
          conn.agent.request('session/load', { sessionId, cwd: input.cwd, mcpServers: [] } as never),
          signal,
          setupTimeoutMs,
          'session/load',
        );
      } else if (!sessionId) {
        const created = (await raceWithAbortAndTimeout(
          conn.agent.request('session/new', { cwd: input.cwd, mcpServers: [] }),
          signal,
          setupTimeoutMs,
          'session/new',
        )) as unknown as { sessionId: string; models?: { currentModelId?: string } };
        sessionId = created.sessionId;
        resolvedModel = created.models?.currentModelId || resolvedModel;
      }

      this.knownSessions.set(sessionId, { cwd: input.cwd, model: resolvedModel });

      // P0-9: Permission mode enforcement MUST fail-closed
      const acpMode =
        permissionMode === 'yolo'
          ? 'auto'
          : permissionMode === 'workspace-write'
            ? 'accept-edits'
            : 'plan';
      try {
        await raceWithAbortAndTimeout(
          conn.agent.request('session/set_config_option', { sessionId, configId: 'mode', value: acpMode } as never),
          signal,
          setupTimeoutMs,
          'session/set_config_option(mode)',
        );
      } catch (err) {
        if (err instanceof GatewayError) throw err;
        throw new GatewayError(
          502,
          'mode_enforcement_failed',
          `Failed to enforce agy ACP mode "${acpMode}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // P1-14: Fail-closed if explicit model override fails (do not lie about model!)
      if (input.model) {
        try {
          await raceWithAbortAndTimeout(
            conn.agent.request('session/set_config_option', { sessionId, configId: 'model', value: input.model } as never),
            signal,
            setupTimeoutMs,
            'session/set_config_option(model)',
          );
          resolvedModel = input.model;
        } catch (err) {
          if (err instanceof GatewayError) throw err;
          throw new GatewayError(
            400,
            'invalid_model',
            `Failed to select agy model "${input.model}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (input.effort) {
        await raceWithAbortAndTimeout(
          conn.agent.request('session/set_config_option', { sessionId, configId: 'thought_level', value: input.effort } as never),
          signal,
          setupTimeoutMs,
          'session/set_config_option(thought_level)',
        ).catch(() => {});
        if (signal.aborted) throw new GatewayError(499, 'cancelled', 'Agent run cancelled');
      }

      const active: ActiveAgyPrompt = { text: '', reasoning: '', cwd: input.cwd, permissionMode };
      this.activePrompts.set(sessionId, active);

      const remainingMs = Math.max(1_000, totalTimeoutMs - (Date.now() - t0));
      const res = (await raceWithAbortAndTimeout(
        conn.agent.request('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: input.prompt }],
        }),
        signal,
        remainingMs,
        'session/prompt',
      )) as unknown as {
        stopReason?: string;
        usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number; thoughtTokens?: number };
      };

      let usage: NormalizedUsage | undefined;
      if (res.usage) {
        const p = Number(res.usage.inputTokens || 0);
        const c = Number(res.usage.outputTokens || 0);
        const t = Number(res.usage.totalTokens || p + c);
        usage = {
          prompt_tokens: p,
          completion_tokens: c,
          total_tokens: t,
          ...(res.usage.thoughtTokens
            ? { completion_tokens_details: { reasoning_tokens: Number(res.usage.thoughtTokens) } }
            : {}),
        };
      }

      return {
        sessionId,
        backend: 'agy',
        model: resolvedModel,
        text: active.text,
        reasoning: active.reasoning,
        stopReason: res.stopReason || 'end_turn',
        usage,
        durationMs: Date.now() - t0,
      };
    } catch (err) {
      // If an RPC timed out or aborted mid-flight, tear down `targetChild` immediately so the next run gets a clean daemon!
      if ((aborted || (err instanceof GatewayError && err.status === 504)) && targetChild) {
        this.killAndResetChild(targetChild);
      }
      throw err;
    } finally {
      if (graceKillTimer) {
        clearTimeout(graceKillTimer);
        graceKillTimer = null;
      }
      signal.removeEventListener('abort', onAbort);
      if (sessionId) this.activePrompts.delete(sessionId);
      release();
    }
  }

  async cancelAgent(sessionId: string): Promise<boolean> {
    if (!this.conn || !this.activePrompts.has(sessionId)) return false;
    await this.conn.agent.notify('session/cancel', { sessionId } as never).catch(() => {});
    return true;
  }

  async shutdown(): Promise<void> {
    this.killAndResetChild(this.proc);
  }
}
