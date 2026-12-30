import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import * as acp from '@agentclientprotocol/sdk';
import { backendDisabledError, isBackendDisabled, isSameDir, reloadRuntimePolicy, VERSION, type AppConfig } from '../config.js';
import { killProcessGroup, sanitizeChildEnv, trackChildProcess } from '../runtime/process.js';
import { RunningSemaphore } from '../runtime/semaphore.js';
import type { TelemetryHub } from '../runtime/telemetry.js';
import {
  GatewayError,
  type AgentPermissionMode,
  type AgentRunInput,
  type AgentRunResult,
  type BackendId,
  type BackendQuota,
  type BackendStatus,
  type ModelInfo,
  type NormalizedUsage,
} from '../types.js';

const execFileAsync = promisify(execFile);

export interface AcpMetadataRefreshResult {
  models?: ModelInfo[];
  quota?: Record<string, unknown> | null;
  loggedIn?: boolean;
}

/**
 * Driver profile describing an official ACP-compatible coding agent CLI
 * (e.g. `agy acp`, `grok agent stdio`, `muse acp`).
 */
export interface AcpBackendProfile {
  backend: BackendId;
  bin: string | null;
  acpArgs: string[];
  versionArgs?: string[];
  skip: boolean;
  defaultModel: string;
  /** Config option id for permission mode (`session/set_config_option`); omit if using `useSetModeRpc`. */
  modeConfigId?: string;
  /** Use standard ACP `session/set_mode` RPC (`{ sessionId, modeId }`) instead of `session/set_config_option`. */
  useSetModeRpc?: boolean;
  /** Optional pre-flight permission policy check (e.g. fail-closed when backend lacks per-tool permission prompts). */
  validatePermissionMode?: (mode: AgentPermissionMode, allowYolo: boolean) => void;
  /** Require session/load to return a verifiable matching cwd (or reject unknown sessions after restart). */
  verifyLoadedSessionCwd?: boolean;
  /** Config option id for model override (`session/set_config_option`); omit if unsupported. */
  modelConfigId?: string;
  /** Config option id for reasoning effort (`session/set_config_option`); omit if unsupported. */
  effortConfigId?: string;
  /** Strip leading `<backend>/` prefix from requested model IDs before passing to ACP (default: true). */
  stripBackendPrefix?: boolean;
  mapPermissionMode: (mode: AgentPermissionMode) => string;
  /** Optional extra env overrides passed to spawned ACP child (merged after sanitizeChildEnv). */
  envOverrides?: () => Record<string, string | undefined>;
  note?: string;
  /** Optional backend-specific metadata/quota probe (CLI commands or API). */
  refreshMetadata?: (bin: string) => Promise<AcpMetadataRefreshResult>;
}

interface ActiveAcpPrompt {
  text: string;
  reasoning: string;
  cwd: string;
  permissionMode: AgentPermissionMode;
  expectedMode?: string;
  modeViolation?: string;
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
  let check = abs;
  let suffix = '';
  while (true) {
    try {
      const realExisting = fs.realpathSync(check);
      const finalPath = suffix ? path.join(realExisting, suffix) : realExisting;
      const rel = path.relative(realRoot, finalPath);
      return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
      // Reject dangling symlinks (e.g., workspace/foo -> /outside/new-file) so writes can never escape
      if (fs.lstatSync(check, { throwIfNoEntry: false })) return false;
      const parent = path.dirname(check);
      if (parent === check) return false;
      suffix = suffix ? path.join(path.basename(check), suffix) : path.basename(check);
      check = parent;
    }
  }
}

export function isSafeWorkspaceEditRequest(
  toolCall: { kind?: string; locations?: Array<{ path?: string }> } | undefined,
  cwd: string,
): boolean {
  if (!toolCall || toolCall.kind !== 'edit') return false;
  const locs = toolCall.locations;
  if (!Array.isArray(locs) || locs.length === 0) return false;
  return locs.every((loc) => typeof loc?.path === 'string' && isPathInsideDir(cwd, loc.path));
}

/**
 * Allow: prefer `allow_once` (NEVER `allow_always` unless YOLO explicitly falls back).
 * Deny: prefer `reject_once` so the agent receives a clean per-tool denial without
 * falsely aborting the entire turn; fall back to `cancelled` only if absent.
 */
export function pickPermissionOption(
  options: Array<{ optionId?: string; kind?: string }> | undefined,
  allow: boolean,
  allowAlwaysFallback = false,
): Record<string, unknown> {
  if (!options || options.length === 0) {
    return { outcome: { outcome: 'cancelled' } };
  }
  if (!allow) {
    const reject = options.find((o) => o.kind === 'reject_once' && o.optionId);
    if (reject?.optionId) {
      return { outcome: { outcome: 'selected', optionId: reject.optionId } };
    }
    return { outcome: { outcome: 'cancelled' } };
  }
  const hit =
    options.find((o) => o.kind === 'allow_once' && o.optionId) ??
    (allowAlwaysFallback ? options.find((o) => o.kind === 'allow_always' && o.optionId) : undefined);
  if (hit?.optionId) {
    return { outcome: { outcome: 'selected', optionId: hit.optionId } };
  }
  return { outcome: { outcome: 'cancelled' } };
}

function mapAcpRpcError(err: unknown, backend: BackendId, label: string): GatewayError {
  if (err instanceof GatewayError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  const lc = msg.toLowerCase();
  if (
    label === 'session/load' ||
    /session.*not\s*found|unknown\s+session|invalid\s+session|no\s+such\s+session/.test(lc)
  ) {
    return new GatewayError(404, 'session_not_found', `${backend} session not found: ${msg}`, false);
  }
  if (/auth_required|unauthenticated|unauthorized|not\s+logged\s+in|login\s+required/.test(lc)) {
    return new GatewayError(401, 'auth_required', `${backend} authentication required: ${msg}`, false);
  }
  return new GatewayError(502, 'upstream_error', `${backend} ACP ${label} failed: ${msg}`, true);
}

/**
 * Race any ACP RPC promise against an AbortSignal and a hard timeout so no RPC
 * can ever wedge the single ACP permit forever.
 */
function raceWithAbortAndTimeout<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeoutMs: number,
  backend: BackendId,
  label: string,
): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new GatewayError(499, 'cancelled', `Aborted before ${label}`));
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      reject(new GatewayError(504, 'acp_timeout', `${backend} ACP timeout on ${label} (${timeoutMs}ms)`));
    }, timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new GatewayError(499, 'cancelled', `${backend} ACP aborted during ${label}`));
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
 * Generic Mode B ACP (Agent Client Protocol) adapter over `@agentclientprotocol/sdk`.
 * Drives any official ACP stdio agent (`agy acp`, `grok agent stdio`, `muse acp`, etc.)
 * with fail-closed workspace permissions, single-permit serialization, and abort/timeout recovery.
 */
export class AcpAdapter {
  protected readonly cfg: AppConfig;
  protected readonly profile: AcpBackendProfile;
  protected readonly telemetry?: TelemetryHub;
  private readonly semaphore: RunningSemaphore;

  private proc: ChildProcess | null = null;
  private conn: acp.ClientConnection | null = null;
  private startPromise: Promise<void> | null = null;

  private installed = false;
  private cliVersion: string | null = null;
  private loggedIn = false;
  private models: ModelInfo[] = [];
  private quota: BackendQuota | null = null;

  private readonly activePrompts = new Map<string, ActiveAcpPrompt>();
  /** Sessions currently loaded in the live child process (cleared when child exits). */
  private readonly loadedSessions = new Map<string, { cwd: string; model: string }>();
  /** Authoritative session -> cwd binding preserved across child restarts (Round-10 P0 #6). */
  private readonly sessionCwds = new Map<string, string>();

  constructor(cfg: AppConfig, profile: AcpBackendProfile, telemetry?: TelemetryHub) {
    this.cfg = cfg;
    this.profile = profile;
    this.telemetry = telemetry;
    this.semaphore = new RunningSemaphore(1);
  }

  get isAvailable(): boolean {
    return this.installed && !this.profile.skip;
  }

  private resolveBin(): string | null {
    if (this.profile.bin && fs.existsSync(this.profile.bin)) return this.profile.bin;
    const fromCfg =
      this.profile.backend === 'agy'
        ? this.cfg.agyBin
        : this.profile.backend === 'grok'
          ? this.cfg.grokBin
          : this.profile.backend === 'opencode'
            ? this.cfg.opencodeBin
            : null;
    if (fromCfg && fs.existsSync(fromCfg)) {
      this.profile.bin = fromCfg;
      return fromCfg;
    }
    return this.profile.bin;
  }

  private buildChildEnv(): NodeJS.ProcessEnv {
    return sanitizeChildEnv(process.env, this.profile.envOverrides?.());
  }

  async probe(): Promise<void> {
    const bin = this.resolveBin();
    if (this.profile.skip || !bin) {
      this.installed = false;
      this.loggedIn = false;
      this.cliVersion = null;
      return;
    }
    try {
      const { stdout } = await execFileAsync(bin, this.profile.versionArgs ?? ['--version'], {
        timeout: 10_000,
        env: this.buildChildEnv(),
      });
      this.cliVersion = stdout.trim();
      this.installed = true;
      if (this.profile.refreshMetadata) {
        await this.refreshMetadata().catch((err) => {
          console.error(
            `[${this.profile.backend}] initial metadata refresh failed:`,
            err instanceof Error ? err.message : err,
          );
        });
      } else {
        this.loggedIn = true;
      }
    } catch (err) {
      this.installed = false;
      this.loggedIn = false;
      console.error(`[${this.profile.backend}] probe failed:`, err instanceof Error ? err.message : err);
    }
  }

  async refreshMetadata(): Promise<void> {
    const bin = this.resolveBin();
    if (!this.isAvailable || !bin || !this.profile.refreshMetadata) return;
    const res = await this.profile.refreshMetadata(bin);
    if (res.models && res.models.length > 0) {
      this.models = res.models;
    }
    if (res.quota) {
      this.quota = { updatedAt: new Date().toISOString(), raw: res.quota };
      this.telemetry?.notifyQuotaUpdated(this.profile.backend, res.quota);
    }
    if (res.loggedIn !== undefined) {
      this.loggedIn = res.loggedIn;
    }
  }

  getModels(): ModelInfo[] {
    return [...this.models];
  }

  getStatus(): BackendStatus {
    return {
      backend: this.profile.backend,
      installed: this.installed,
      version: this.cliVersion,
      loggedIn: this.loggedIn,
      modeAEnabled: false,
      modeBEnabled: this.isAvailable && this.loggedIn,
      running: this.semaphore.active,
      suspended: 0,
      modelsCount: this.models.length,
      quota: this.quota,
      ...(this.profile.note ? { note: this.profile.note } : {}),
    };
  }

  private killAndResetChild(target: ChildProcess | null): void {
    if (!target) return;
    if (target.pid) killProcessGroup(target.pid, 'SIGKILL');
    if (this.proc === target) {
      this.proc = null;
      this.conn = null;
      this.loadedSessions.clear();
      this.activePrompts.clear();
    }
  }

  private async ensureConnection(
    signal: AbortSignal,
    rpcTimeoutMs: number,
  ): Promise<{ conn: acp.ClientConnection; child: ChildProcess }> {
    if (this.startPromise) {
      await raceWithAbortAndTimeout(this.startPromise, signal, rpcTimeoutMs, this.profile.backend, 'ensureConnection');
    }
    if (this.conn && this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return { conn: this.conn, child: this.proc };
    }
    this.startPromise = this.spawnAcp(signal, rpcTimeoutMs).finally(() => {
      this.startPromise = null;
    });
    await this.startPromise;
    if (!this.conn || !this.proc) {
      throw new GatewayError(502, 'spawn_failed', `Failed to establish ${this.profile.backend} ACP connection`, true);
    }
    return { conn: this.conn, child: this.proc };
  }

  private async spawnAcp(signal: AbortSignal, rpcTimeoutMs: number): Promise<void> {
    const bin = this.resolveBin();
    if (!bin) {
      throw new GatewayError(501, 'backend_unavailable', `${this.profile.backend} binary is not installed`);
    }
    const child = spawn(bin, this.profile.acpArgs, {
      cwd: this.cfg.emptyCwd,
      env: this.buildChildEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    trackChildProcess(child);
    this.proc = child;

    child.on('error', (err) => {
      console.error(`[${this.profile.backend}-acp error]`, err.message);
      this.killAndResetChild(child);
    });
    child.stdin?.on('error', (err) => {
      console.error(`[${this.profile.backend}-acp stdin error]`, err.message);
      this.killAndResetChild(child);
    });
    child.stderr?.on('data', (chunk) => {
      const s = chunk.toString('utf8').trim();
      if (s) console.error(`[${this.profile.backend}-acp stderr] ${s.slice(0, 300)}`);
    });
    child.once('exit', () => {
      if (this.proc === child) {
        this.proc = null;
        this.conn = null;
        this.loadedSessions.clear();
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
        const isYolo = active?.permissionMode === 'yolo';
        const allow =
          isYolo ||
          (active?.permissionMode === 'workspace-write' && isSafeWorkspaceEditRequest(p.toolCall, active.cwd));
        return pickPermissionOption(p.options, allow, isYolo) as never;
      })
      .onNotification('session/update', async (ctx) => {
        const p = ctx.params as unknown as {
          sessionId?: string;
          update?: { sessionUpdate?: string; currentModeId?: string; content?: { type?: string; text?: string } };
        };
        const active = p.sessionId ? this.activePrompts.get(p.sessionId) : undefined;
        if (!active || !p.update) return;
        const kind = p.update.sessionUpdate;
        // Round-10 #5 defense-in-depth: abort immediately if a non-yolo session drifts out of expected mode mid-turn
        if (
          kind === 'current_mode_update' &&
          active.permissionMode !== 'yolo' &&
          active.expectedMode &&
          typeof p.update.currentModeId === 'string' &&
          p.update.currentModeId !== active.expectedMode
        ) {
          active.modeViolation = `Unexpected ACP mode change from "${active.expectedMode}" to "${p.update.currentModeId}"`;
          if (p.sessionId && this.conn) {
            this.conn.agent.notify('session/cancel', { sessionId: p.sessionId } as never).catch(() => {});
          }
          this.killAndResetChild(child);
          return;
        }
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
          clientInfo: { name: 'llmpipe', version: VERSION },
        }),
        signal,
        Math.min(rpcTimeoutMs, 30_000),
        this.profile.backend,
        'initialize',
      );
      this.conn = conn;
    } catch (err) {
      this.killAndResetChild(child);
      throw err;
    }
  }

  async runAgent(input: AgentRunInput, signal: AbortSignal): Promise<AgentRunResult> {
    const backend = this.profile.backend;
    if (!this.isAvailable) {
      throw new GatewayError(501, 'backend_unavailable', `${backend} backend is not installed`);
    }
    if (signal.aborted) throw new GatewayError(499, 'cancelled', 'Agent run cancelled');

    const requestedPermMode = input.permissionMode ?? 'read-only';
    this.profile.validatePermissionMode?.(requestedPermMode, this.cfg.allowYolo);

    if (input.sessionId) {
      const boundCwd = this.sessionCwds.get(input.sessionId) ?? this.loadedSessions.get(input.sessionId)?.cwd;
      if (boundCwd && !isSameDir(boundCwd, input.cwd)) {
        throw new GatewayError(
          409,
          'session_cwd_mismatch',
          `Cannot continue ${backend} session in a different workspace cwd`,
        );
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
    let aborted = false;
    let promptPromise: Promise<unknown> | null = null;

    const onAbort = () => {
      aborted = true;
      if (conn && sessionId) {
        conn.agent.notify('session/cancel', { sessionId } as never).catch(() => {});
      }
    };

    try {
      if (signal.aborted) throw new GatewayError(499, 'cancelled', 'Agent run cancelled');
      reloadRuntimePolicy(this.cfg);
      if (isBackendDisabled(this.cfg, backend)) throw backendDisabledError(backend);
      signal.addEventListener('abort', onAbort, { once: true });

      // Re-verify session cwd after acquiring semaphore (preserved across child restarts)
      if (sessionId) {
        const queuedBoundCwd = this.sessionCwds.get(sessionId) ?? this.loadedSessions.get(sessionId)?.cwd;
        if (queuedBoundCwd && !isSameDir(queuedBoundCwd, input.cwd)) {
          throw new GatewayError(
            409,
            'session_cwd_mismatch',
            `Cannot continue ${backend} session in a different workspace cwd`,
          );
        }
      }

      const established = await this.ensureConnection(signal, setupTimeoutMs);
      conn = established.conn;
      targetChild = established.child;

      const stripPrefix = this.profile.stripBackendPrefix !== false;
      const requestedModel =
        input.model && stripPrefix && input.model.startsWith(`${backend}/`)
          ? input.model.slice(backend.length + 1)
          : input.model;

      const loadedExisting = sessionId ? this.loadedSessions.get(sessionId) : undefined;
      let resolvedModel = requestedModel || loadedExisting?.model || this.profile.defaultModel;
      if (sessionId && !loadedExisting) {
        type LoadedSessionRes = {
          cwd?: string;
          _meta?: { 'x.ai/sessionDetail'?: { cwd?: string } };
        };
        let loadedRes: LoadedSessionRes | null = null;
        try {
          loadedRes = (await raceWithAbortAndTimeout(
            conn.agent.request('session/load', { sessionId, cwd: input.cwd, mcpServers: [] } as never),
            signal,
            setupTimeoutMs,
            backend,
            'session/load',
          )) as unknown as LoadedSessionRes;
        } catch (err) {
          throw mapAcpRpcError(err, backend, 'session/load');
        }
        // Round-10 P0 #6: Verify the restored session's actual cwd matches the allowlisted input.cwd
        const reportedCwd = loadedRes?._meta?.['x.ai/sessionDetail']?.cwd ?? loadedRes?.cwd;
        if (reportedCwd) {
          this.sessionCwds.set(sessionId, reportedCwd);
          if (!isSameDir(reportedCwd, input.cwd)) {
            throw new GatewayError(
              409,
              'session_cwd_mismatch',
              `Cannot continue ${backend} session in a different workspace cwd`,
            );
          }
        } else if (this.profile.verifyLoadedSessionCwd && !this.sessionCwds.has(sessionId)) {
          throw new GatewayError(
            409,
            'session_cwd_unverified',
            `Cannot verify workspace cwd for ${backend} session "${sessionId}" after restart`,
          );
        }
      } else if (!sessionId) {
        let created: {
          sessionId: string;
          models?: { currentModelId?: string };
          configOptions?: Array<{ id?: string; currentValue?: string }>;
        };
        try {
          created = (await raceWithAbortAndTimeout(
            conn.agent.request('session/new', { cwd: input.cwd, mcpServers: [] }),
            signal,
            setupTimeoutMs,
            backend,
            'session/new',
          )) as unknown as typeof created;
        } catch (err) {
          throw mapAcpRpcError(err, backend, 'session/new');
        }
        sessionId = created.sessionId;
        const optModel = this.profile.modelConfigId
          ? created.configOptions?.find((c) => c.id === this.profile.modelConfigId)?.currentValue
          : undefined;
        resolvedModel = created.models?.currentModelId || optModel || resolvedModel;
      }

      if (requestedModel && this.profile.modelConfigId) {
        try {
          await raceWithAbortAndTimeout(
            conn.agent.request('session/set_config_option', {
              sessionId,
              configId: this.profile.modelConfigId,
              value: requestedModel,
            } as never),
            signal,
            setupTimeoutMs,
            backend,
            `session/set_config_option(${this.profile.modelConfigId})`,
          );
          resolvedModel = requestedModel;
        } catch (err) {
          if (err instanceof GatewayError) throw err;
          throw new GatewayError(
            400,
            'invalid_model',
            `Failed to select ${backend} model "${requestedModel}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (input.effort && this.profile.effortConfigId) {
        await raceWithAbortAndTimeout(
          conn.agent.request('session/set_config_option', {
            sessionId,
            configId: this.profile.effortConfigId,
            value: input.effort,
          } as never),
          signal,
          setupTimeoutMs,
          backend,
          `session/set_config_option(${this.profile.effortConfigId})`,
        ).catch(() => {});
        if (signal.aborted) throw new GatewayError(499, 'cancelled', 'Agent run cancelled');
      }

      // Round-10 #5: Enforce permission mode as the FINAL step right before session/prompt
      let expectedMode: string | undefined;
      if (this.profile.useSetModeRpc) {
        const acpMode = this.profile.mapPermissionMode(permissionMode);
        expectedMode = acpMode;
        try {
          await raceWithAbortAndTimeout(
            conn.agent.request('session/set_mode', {
              sessionId,
              modeId: acpMode,
            } as never),
            signal,
            setupTimeoutMs,
            backend,
            `session/set_mode(${acpMode})`,
          );
        } catch (err) {
          if (err instanceof GatewayError) throw err;
          throw new GatewayError(
            502,
            'mode_enforcement_failed',
            `Failed to enforce ${backend} ACP mode "${acpMode}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else if (this.profile.modeConfigId) {
        const acpMode = this.profile.mapPermissionMode(permissionMode);
        expectedMode = acpMode;
        try {
          await raceWithAbortAndTimeout(
            conn.agent.request('session/set_config_option', {
              sessionId,
              configId: this.profile.modeConfigId,
              value: acpMode,
            } as never),
            signal,
            setupTimeoutMs,
            backend,
            `session/set_config_option(${this.profile.modeConfigId})`,
          );
        } catch (err) {
          if (err instanceof GatewayError) throw err;
          throw new GatewayError(
            502,
            'mode_enforcement_failed',
            `Failed to enforce ${backend} ACP mode "${acpMode}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      this.loadedSessions.set(sessionId, { cwd: input.cwd, model: resolvedModel });
      if (!this.sessionCwds.has(sessionId)) {
        this.sessionCwds.set(sessionId, input.cwd);
      }

      const active: ActiveAcpPrompt = {
        text: '',
        reasoning: '',
        cwd: input.cwd,
        permissionMode,
        ...(expectedMode ? { expectedMode } : {}),
      };
      this.activePrompts.set(sessionId, active);

      const remainingMs = Math.max(1_000, totalTimeoutMs - (Date.now() - t0));
      promptPromise = conn.agent.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: input.prompt }],
      });
      type RawAcpUsage = {
        inputTokens?: number;
        outputTokens?: number;
        totalTokens?: number;
        thoughtTokens?: number;
        reasoningTokens?: number;
        cachedReadTokens?: number;
      };
      let res: {
        stopReason?: string;
        usage?: RawAcpUsage;
        _meta?: RawAcpUsage & { usage?: RawAcpUsage };
      };
      try {
        res = (await raceWithAbortAndTimeout(
          promptPromise,
          signal,
          remainingMs,
          backend,
          'session/prompt',
        )) as unknown as typeof res;
      } catch (err) {
        if (active.modeViolation) {
          throw new GatewayError(403, 'mode_violation', active.modeViolation, false);
        }
        throw mapAcpRpcError(err, backend, 'session/prompt');
      }
      if (active.modeViolation) {
        throw new GatewayError(403, 'mode_violation', active.modeViolation, false);
      }

      let usage: NormalizedUsage | undefined;
      const rawUsage = res.usage ?? res._meta?.usage ?? (res._meta?.inputTokens !== undefined ? res._meta : undefined);
      if (rawUsage) {
        const p = Number(rawUsage.inputTokens || 0);
        const c = Number(rawUsage.outputTokens || 0);
        const t = Number(rawUsage.totalTokens || p + c);
        const cached = Number(rawUsage.cachedReadTokens || 0);
        const reasoningToks = Number(rawUsage.thoughtTokens ?? rawUsage.reasoningTokens ?? 0);
        usage = {
          prompt_tokens: p,
          completion_tokens: c,
          total_tokens: t,
          ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
          ...(reasoningToks > 0 ? { completion_tokens_details: { reasoning_tokens: reasoningToks } } : {}),
        };
      }

      return {
        sessionId,
        backend,
        model: resolvedModel,
        text: active.text,
        reasoning: active.reasoning,
        stopReason: res.stopReason || 'end_turn',
        usage,
        durationMs: Date.now() - t0,
      };
    } catch (err) {
      const isTimeout = err instanceof GatewayError && err.status === 504;
      if ((aborted || isTimeout) && targetChild) {
        // Send session/cancel (including on timeout) and give the agent up to 2s to cleanly tear down child tools before SIGKILL
        if (conn && sessionId) {
          await conn.agent.notify('session/cancel', { sessionId } as never).catch(() => {});
        }
        let settledCleanly = false;
        if (promptPromise) {
          const grace = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 2_000));
          const outcome = await Promise.race([
            promptPromise.then(
              () => 'settled' as const,
              () => 'settled' as const,
            ),
            grace,
          ]);
          settledCleanly = outcome === 'settled';
        }
        if (!settledCleanly) {
          this.killAndResetChild(targetChild);
        }
      }
      throw err;
    } finally {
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
