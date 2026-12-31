import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import type { AgyAdapter } from '../adapters/agy.js';
import type { ClaudeAdapter } from '../adapters/claude.js';
import type { CodexAdapter } from '../adapters/codex.js';
import type { GrokAdapter } from '../adapters/grok.js';
import type { OpenCodeAdapter } from '../adapters/opencode.js';
import { backendDisabledError, isBackendDisabled, reloadRuntimePolicy, VERSION, type AppConfig } from '../config.js';
import type { TelemetryHub } from '../runtime/telemetry.js';
import { assertWorkspaceAllowed } from '../security.js';
import { BACKEND_IDS, GatewayError, type AgentRunInput, type AgentRunResult, type BackendId, type BackendStatus } from '../types.js';

export interface AgentOrchestratorDeps {
  cfg: AppConfig;
  codex: CodexAdapter;
  claude: ClaudeAdapter;
  agy: AgyAdapter;
  opencode: OpenCodeAdapter;
  grok: GrokAdapter;
  telemetry: TelemetryHub;
  syncPolicy?: () => boolean;
  refreshQuotas: () => Promise<void>;
}

export interface StoredAgentSession {
  runId: string;
  sessionId: string | null;
  backend: BackendId;
  cwd: string;
  model: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  startedAt: string;
  updatedAt: string;
  result?: AgentRunResult;
  error?: string;
}

interface ActiveRunHandle {
  runId: string;
  backend: BackendId;
  abort: AbortController;
  sessionId: string | null;
}

const MAX_STORED_SESSIONS = 256;

export function normalizeAgentModelForBackend(backend: BackendId, rawModel?: string): string | undefined {
  if (!rawModel) return undefined;
  const trimmed = rawModel.trim();
  if (!trimmed) return undefined;
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx > 0) {
    const prefix = trimmed.slice(0, slashIdx).toLowerCase();
    if (prefix === backend) {
      const stripped = trimmed.slice(slashIdx + 1).trim();
      if (!stripped) return undefined;
      // R19 P1: OpenCode has its own built-in `opencode/*` provider (e.g. `opencode/big-pickle`),
      // so only strip a leading `opencode/` wrapper when the remainder still has a provider/model slash.
      if (backend === 'opencode' && !stripped.includes('/')) {
        return trimmed;
      }
      return stripped;
    }
    if ((BACKEND_IDS as readonly string[]).includes(prefix)) {
      throw new GatewayError(
        400,
        'invalid_model',
        `Model "${trimmed}" targets backend "${prefix}", which does not match requested backend "${backend}"`,
      );
    }
  }
  return trimmed;
}

export class AgentDelegationService {
  private readonly deps: AgentOrchestratorDeps;
  private readonly sessions = new Map<string, StoredAgentSession>();
  private readonly activeRuns = new Map<string, ActiveRunHandle>();

  constructor(deps: AgentOrchestratorDeps) {
    this.deps = deps;
  }

  private pruneSessions(): void {
    if (this.sessions.size <= MAX_STORED_SESSIONS) return;
    const finished = [...this.sessions.entries()]
      .filter(([, s]) => s.status !== 'running')
      .sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));
    const excess = this.sessions.size - MAX_STORED_SESSIONS;
    for (let i = 0; i < excess && i < finished.length; i++) {
      this.sessions.delete(finished[i]![0]);
    }
  }

  private syncRuntimePolicy(): void {
    if (this.deps.syncPolicy) {
      this.deps.syncPolicy();
    } else if (reloadRuntimePolicy(this.deps.cfg)) {
      this.deps.telemetry.notifyStatusChanged();
    }
  }

  private assertPermissionAllowed(mode: AgentRunInput['permissionMode']): void {
    if (mode === 'yolo' && !this.deps.cfg.allowYolo) {
      throw new GatewayError(
        403,
        'yolo_disabled',
        'permission_mode="yolo" requires LLMPIPE_ALLOW_YOLO=1 or allowYolo: true in ~/.llmpipe/config.json (run `llmpipe init`)',
      );
    }
  }

  private assertBackendEnabled(backend: BackendId): void {
    if (isBackendDisabled(this.deps.cfg, backend)) {
      throw backendDisabledError(backend);
    }
  }

  /**
   * P1-7: Non-blocking start for long-running tasks (returns `runId` immediately).
   * Callers can poll `getRun(runId)` or cancel via `cancel(backend, runId)`.
   */
  startBackground(input: AgentRunInput): { runId: string; status: 'running' } {
    this.syncRuntimePolicy();
    this.assertBackendEnabled(input.backend);
    this.assertPermissionAllowed(input.permissionMode);
    const validatedCwd = assertWorkspaceAllowed(input.cwd, this.deps.cfg.allowedWorkspaces);
    const runId = `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const runAbort = new AbortController();
    const timeoutMs =
      input.timeoutMs && input.timeoutMs > 0
        ? Math.min(input.timeoutMs, this.deps.cfg.requestTimeoutMs)
        : this.deps.cfg.requestTimeoutMs;

    const timer = setTimeout(() => {
      runAbort.abort(new GatewayError(504, 'agent_timeout', `Agent run timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const t0 = Date.now();
    const now = new Date(t0).toISOString();
    const handle: ActiveRunHandle = {
      runId,
      backend: input.backend,
      abort: runAbort,
      sessionId: input.sessionId ?? null,
    };
    this.activeRuns.set(runId, handle);
    this.sessions.set(runId, {
      runId,
      sessionId: input.sessionId ?? null,
      backend: input.backend,
      cwd: validatedCwd,
      model: input.model ?? 'default',
      status: 'running',
      startedAt: now,
      updatedAt: now,
    });
    this.deps.telemetry.recordRequestStart({
      id: runId,
      api: 'mcp',
      backend: input.backend,
      model: input.model ?? 'default',
      stream: false,
    });

    this.dispatch({ ...input, cwd: validatedCwd, timeoutMs }, runAbort.signal)
      .then((result) => {
        handle.sessionId = result.sessionId;
        this.sessions.set(runId, {
          runId,
          sessionId: result.sessionId,
          backend: result.backend,
          cwd: validatedCwd,
          model: result.model,
          status: 'completed',
          startedAt: now,
          updatedAt: new Date().toISOString(),
          result,
        });
        this.deps.telemetry.recordRequestFinish({
          id: runId,
          api: 'mcp',
          backend: result.backend,
          model: result.model,
          sessionMode: 'agent',
          stream: false,
          status: 200,
          durationMs: Date.now() - t0,
          usage: result.usage,
          finishReason: result.stopReason,
        });
      })
      .catch((err) => {
        const isTimeout = runAbort.signal.reason instanceof GatewayError && runAbort.signal.reason.status === 504;
        const cancelled = runAbort.signal.aborted && !isTimeout;
        const msg =
          runAbort.signal.reason instanceof Error
            ? runAbort.signal.reason.message
            : err instanceof Error
              ? err.message
              : String(err);
        this.sessions.set(runId, {
          runId,
          sessionId: handle.sessionId,
          backend: input.backend,
          cwd: validatedCwd,
          model: input.model ?? 'default',
          status: cancelled ? 'cancelled' : 'failed',
          startedAt: now,
          updatedAt: new Date().toISOString(),
          error: msg,
        });
        const status =
          runAbort.signal.reason instanceof GatewayError
            ? runAbort.signal.reason.status
            : err instanceof GatewayError
              ? err.status
              : cancelled
                ? 499
                : 502;
        this.deps.telemetry.recordRequestFinish({
          id: runId,
          api: 'mcp',
          backend: input.backend,
          model: input.model ?? 'default',
          sessionMode: 'agent',
          stream: false,
          status,
          durationMs: Date.now() - t0,
          error: msg,
        });
      })
      .finally(() => {
        clearTimeout(timer);
        this.activeRuns.delete(runId);
        this.pruneSessions();
      });

    return { runId, status: 'running' };
  }

  getRun(runId: string): StoredAgentSession | null {
    return this.sessions.get(runId) ?? null;
  }

  async run(
    input: AgentRunInput,
    callerSignals: AbortSignal[],
    apiSource: 'mcp' | 'agent' = 'agent',
  ): Promise<AgentRunResult & { runId: string }> {
    this.syncRuntimePolicy();
    this.assertBackendEnabled(input.backend);
    this.assertPermissionAllowed(input.permissionMode);
    const validatedCwd = assertWorkspaceAllowed(input.cwd, this.deps.cfg.allowedWorkspaces);
    const runId = `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const runAbort = new AbortController();
    const timeoutMs =
      input.timeoutMs && input.timeoutMs > 0
        ? Math.min(input.timeoutMs, this.deps.cfg.requestTimeoutMs)
        : this.deps.cfg.requestTimeoutMs;

    const timer = setTimeout(() => {
      runAbort.abort(new GatewayError(504, 'agent_timeout', `Agent run timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const onCallerAbort = () => runAbort.abort(new GatewayError(499, 'cancelled', 'Caller disconnected'));
    for (const sig of callerSignals) {
      if (sig.aborted) {
        clearTimeout(timer);
        throw new GatewayError(499, 'cancelled', 'Caller already disconnected');
      }
      sig.addEventListener('abort', onCallerAbort, { once: true });
    }

    const t0 = Date.now();
    const now = new Date(t0).toISOString();
    const handle: ActiveRunHandle = {
      runId,
      backend: input.backend,
      abort: runAbort,
      sessionId: input.sessionId ?? null,
    };
    this.activeRuns.set(runId, handle);
    this.sessions.set(runId, {
      runId,
      sessionId: input.sessionId ?? null,
      backend: input.backend,
      cwd: validatedCwd,
      model: input.model ?? 'default',
      status: 'running',
      startedAt: now,
      updatedAt: now,
    });
    this.deps.telemetry.recordRequestStart({
      id: runId,
      api: apiSource,
      backend: input.backend,
      model: input.model ?? 'default',
      stream: false,
    });

    try {
      const normalizedInput: AgentRunInput = { ...input, cwd: validatedCwd, timeoutMs };
      const result = await this.dispatch(normalizedInput, runAbort.signal);
      handle.sessionId = result.sessionId;
      this.sessions.set(runId, {
        runId,
        sessionId: result.sessionId,
        backend: result.backend,
        cwd: validatedCwd,
        model: result.model,
        status: 'completed',
        startedAt: now,
        updatedAt: new Date().toISOString(),
        result,
      });
      this.deps.telemetry.recordRequestFinish({
        id: runId,
        api: apiSource,
        backend: result.backend,
        model: result.model,
        sessionMode: 'agent',
        stream: false,
        status: 200,
        durationMs: Date.now() - t0,
        usage: result.usage,
        finishReason: result.stopReason,
      });
      return { ...result, runId };
    } catch (err) {
      const isTimeout = runAbort.signal.reason instanceof GatewayError && runAbort.signal.reason.status === 504;
      const cancelled = runAbort.signal.aborted && !isTimeout;
      const msg = err instanceof Error ? err.message : String(err);
      this.sessions.set(runId, {
        runId,
        sessionId: handle.sessionId,
        backend: input.backend,
        cwd: validatedCwd,
        model: input.model ?? 'default',
        status: cancelled ? 'cancelled' : 'failed',
        startedAt: now,
        updatedAt: new Date().toISOString(),
        error: msg,
      });
      const finalErr = runAbort.signal.reason instanceof GatewayError ? runAbort.signal.reason : err;
      const status = finalErr instanceof GatewayError ? finalErr.status : cancelled ? 499 : 502;
      this.deps.telemetry.recordRequestFinish({
        id: runId,
        api: apiSource,
        backend: input.backend,
        model: input.model ?? 'default',
        sessionMode: 'agent',
        stream: false,
        status,
        durationMs: Date.now() - t0,
        error: finalErr instanceof Error ? finalErr.message : msg,
      });
      throw finalErr;
    } finally {
      clearTimeout(timer);
      for (const sig of callerSignals) {
        sig.removeEventListener('abort', onCallerAbort);
      }
      this.activeRuns.delete(runId);
      this.pruneSessions();
    }
  }

  async cancel(backend: BackendId, id: string): Promise<boolean> {
    const byRun = this.activeRuns.get(id);
    if (byRun && byRun.backend === backend) {
      byRun.abort.abort(new GatewayError(499, 'cancelled', 'Cancelled by caller'));
      return true;
    }
    for (const h of this.activeRuns.values()) {
      if (h.backend === backend && h.sessionId === id) {
        h.abort.abort(new GatewayError(499, 'cancelled', 'Cancelled by caller'));
        return true;
      }
    }
    if (backend === 'codex') return this.deps.codex.cancelAgent(id);
    if (backend === 'claude') return this.deps.claude.cancelAgent(id);
    if (backend === 'agy') return this.deps.agy.cancelAgent(id);
    if (backend === 'opencode') return this.deps.opencode.cancelAgent(id);
    if (backend === 'grok') return this.deps.grok.cancelAgent(id);
    return false;
  }

  listSessions(): StoredAgentSession[] {
    return [...this.sessions.values()];
  }

  async getQuotaSnapshot(refresh = false): Promise<Record<string, unknown>> {
    this.syncRuntimePolicy();
    if (refresh) {
      await this.deps.refreshQuotas();
    }
    const mask = (id: BackendId, st: BackendStatus): BackendStatus =>
      isBackendDisabled(this.deps.cfg, id)
        ? { ...st, disabled: true, modeAEnabled: false, modeBEnabled: false, note: 'disabled by user config' }
        : { ...st, disabled: false };
    const statuses: Record<BackendId, BackendStatus> = {
      agy: mask('agy', this.deps.agy.getStatus()),
      claude: mask('claude', this.deps.claude.getStatus()),
      codex: mask('codex', this.deps.codex.getStatus()),
      grok: mask('grok', this.deps.grok.getStatus()),
      opencode: mask('opencode', this.deps.opencode.getStatus()),
    };
    const normalized = this.deps.telemetry.buildNormalizedQuotas(statuses);
    // Strip verbose `raw` payloads for MCP agent context hygiene
    const compactQuotas = Object.fromEntries(
      Object.entries(normalized).map(([k, v]) => {
        const { raw: _omit, ...rest } = v;
        return [k, { ...rest, disabled: Boolean(statuses[k as BackendId]?.disabled) }];
      }),
    );
    return {
      updated_at: new Date().toISOString(),
      disabled_backends: this.deps.cfg.disabledBackends,
      summary: this.deps.telemetry.getSummary(),
      quotas: compactQuotas,
    };
  }

  private async dispatch(input: AgentRunInput, signal: AbortSignal) {
    const normalizedModel = normalizeAgentModelForBackend(input.backend, input.model);
    const normalizedInput: AgentRunInput = normalizedModel === input.model ? input : { ...input, model: normalizedModel };
    if (normalizedInput.backend === 'codex') return this.deps.codex.runAgent(normalizedInput, signal);
    if (normalizedInput.backend === 'claude') return this.deps.claude.runAgent(normalizedInput, signal);
    if (normalizedInput.backend === 'agy') return this.deps.agy.runAgent(normalizedInput, signal);
    if (normalizedInput.backend === 'opencode') return this.deps.opencode.runAgent(normalizedInput, signal);
    if (normalizedInput.backend === 'grok') return this.deps.grok.runAgent(normalizedInput, signal);
    throw new GatewayError(400, 'invalid_backend', `Unknown backend: ${String(input.backend)}`);
  }
}

export function createAgentMcpServer(service: AgentDelegationService, httpSignal?: AbortSignal): McpServer {
  const server = new McpServer({
    name: 'llmpipe-agents',
    version: VERSION,
  });

  const agentInputShape = {
    backend: z.enum(['codex', 'claude', 'agy', 'opencode', 'grok']).describe('Target native agent backend'),
    cwd: z.string().describe('Absolute path to workspace (must be inside LLMPIPE_ALLOWED_WORKSPACES)'),
    prompt: z.string().describe('Task prompt for the agent'),
    model: z.string().optional().describe('Optional model override'),
    effort: z.string().optional().describe('Optional reasoning effort (low|medium|high|xhigh)'),
    permission_mode: z
      .enum(['read-only', 'workspace-write', 'default', 'yolo'])
      .optional()
      .describe('Sandbox/permission policy (defaults to read-only; yolo requires LLMPIPE_ALLOW_YOLO=1)'),
    session_id: z.string().optional().describe('Optional existing session_id to continue'),
    timeout_ms: z.number().int().positive().optional().describe('Optional per-run timeout in milliseconds'),
  };

  server.registerTool(
    'agent_run',
    {
      description:
        'Delegate a task synchronously to a native coding agent (codex, claude, agy, opencode, or grok) inside an allowlisted workspace. For long tasks (>60s), prefer agent_start + agent_result.',
      inputSchema: agentInputShape,
    },
    async (args, extra) => {
      const signals: AbortSignal[] = [];
      if (extra.signal) signals.push(extra.signal);
      if (httpSignal) signals.push(httpSignal);
      const result = await service.run(
        {
          backend: args.backend,
          cwd: args.cwd,
          prompt: args.prompt,
          model: args.model,
          effort: args.effort,
          permissionMode: args.permission_mode ?? 'read-only',
          sessionId: args.session_id,
          timeoutMs: args.timeout_ms,
        },
        signals,
        'mcp',
      );
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.registerTool(
    'agent_start',
    {
      description:
        'Start a native coding agent task asynchronously and return run_id immediately (ideal for long tasks with MCP clients that have 60s request timeouts).',
      inputSchema: agentInputShape,
    },
    async (args) => {
      const started = service.startBackground({
        backend: args.backend,
        cwd: args.cwd,
        prompt: args.prompt,
        model: args.model,
        effort: args.effort,
        permissionMode: args.permission_mode ?? 'read-only',
        sessionId: args.session_id,
        timeoutMs: args.timeout_ms,
      });
      return { content: [{ type: 'text', text: JSON.stringify(started, null, 2) }] };
    },
  );

  server.registerTool(
    'agent_result',
    {
      description: 'Fetch the current status and result of an async agent run by run_id.',
      inputSchema: {
        run_id: z.string().describe('run_id returned by agent_start'),
      },
    },
    async (args) => {
      const rec = service.getRun(args.run_id);
      if (!rec) {
        return { isError: true, content: [{ type: 'text', text: `Unknown run_id: ${args.run_id}` }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify(rec, null, 2) }] };
    },
  );

  server.registerTool(
    'agent_cancel',
    {
      description: 'Cancel an active native agent turn by backend and run_id or session_id.',
      inputSchema: {
        backend: z.enum(['codex', 'claude', 'agy', 'opencode', 'grok']),
        session_id: z.string().describe('run_id or session_id to cancel'),
      },
    },
    async (args) => {
      const cancelled = await service.cancel(args.backend, args.session_id);
      return { content: [{ type: 'text', text: JSON.stringify({ cancelled }) }] };
    },
  );

  server.registerTool(
    'agent_list',
    {
      description: 'List active and recent native coding agent runs/sessions managed by llmpipe.',
      inputSchema: {},
    },
    async () => {
      return { content: [{ type: 'text', text: JSON.stringify({ sessions: service.listSessions() }, null, 2) }] };
    },
  );

  server.registerTool(
    'gateway_quotas',
    {
      description:
        'Read normalized remaining quota windows (5h / weekly), backend availability, and request telemetry summary across codex, claude, agy, opencode, and grok.',
      inputSchema: {
        refresh: z.boolean().optional().describe('Set true to actively refresh backend quota & model metadata before returning'),
      },
    },
    async (args) => {
      const snap = await service.getQuotaSnapshot(args.refresh === true);
      return { content: [{ type: 'text', text: JSON.stringify(snap, null, 2) }] };
    },
  );

  return server;
}

/**
 * P1-6: Stateless Streamable HTTP MCP handler.
 * Rejects GET/DELETE with 405 Method Not Allowed so MCP clients never enter SSE reconnect loops.
 */
export async function handleMcpHttpRequest(
  rawRequest: Request,
  service: AgentDelegationService,
): Promise<Response> {
  if (rawRequest.method !== 'POST') {
    return new Response(
      JSON.stringify({ error: { message: 'Stateless MCP endpoint accepts POST only', code: 'method_not_allowed' } }),
      {
        status: 405,
        headers: { 'content-type': 'application/json', allow: 'POST' },
      },
    );
  }
  const server = createAgentMcpServer(service, rawRequest.signal);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(rawRequest);
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}
