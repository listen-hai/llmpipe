import os from 'node:os';
import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import type { AgyAdapter } from '../adapters/agy.js';
import type { ClaudeAdapter } from '../adapters/claude.js';
import type { CodexAdapter } from '../adapters/codex.js';
import type { GrokAdapter } from '../adapters/grok.js';
import type { OpenCodeAdapter } from '../adapters/opencode.js';
import { isBackendDisabled, VERSION, type AppConfig } from '../config.js';
import type { AgentDelegationService } from '../mcp/server.js';
import { getBackendBinPath } from '../runtime/service.js';
import type { TelemetryHub } from '../runtime/telemetry.js';
import { GatewayError, type BackendId, type BackendStatus } from '../types.js';

export interface AdminDeps {
  cfg: AppConfig;
  codex: CodexAdapter;
  claude: ClaudeAdapter;
  agy: AgyAdapter;
  opencode: OpenCodeAdapter;
  grok: GrokAdapter;
  agents: AgentDelegationService;
  telemetry: TelemetryHub;
  syncPolicy: () => boolean;
  refreshQuotas: () => Promise<void>;
}

const AgentRunBodySchema = z.object({
  backend: z.enum(['codex', 'claude', 'agy', 'opencode', 'grok']),
  cwd: z.string(),
  prompt: z.string(),
  model: z.string().optional(),
  effort: z.string().optional(),
  permission_mode: z.enum(['read-only', 'workspace-write', 'default', 'yolo']).optional(),
  session_id: z.string().optional(),
  timeout_ms: z.number().int().positive().optional(),
});

const AgentCancelBodySchema = z.object({
  backend: z.enum(['codex', 'claude', 'agy', 'opencode', 'grok']),
  session_id: z.string(),
});

export function registerAdminRoutes(app: Hono, deps: AdminDeps): void {
  app.get('/healthz', (c) => c.text('ok'));

  const formatDisplayBinPath = (id: BackendId): string | null => {
    const raw = getBackendBinPath(deps.cfg, id);
    if (!raw) return null;
    const home = os.homedir();
    return home && raw.startsWith(`${home}/`) ? `~${raw.slice(home.length)}` : raw;
  };

  const maskIfDisabled = (id: BackendId, st: BackendStatus): BackendStatus =>
    isBackendDisabled(deps.cfg, id)
      ? {
          ...st,
          binPath: formatDisplayBinPath(id),
          disabled: true,
          modeAEnabled: false,
          modeBEnabled: false,
          note: 'disabled by user config',
        }
      : { ...st, binPath: formatDisplayBinPath(id), disabled: false };

  const getEffectiveBackends = (): Record<BackendId, BackendStatus> => ({
    agy: maskIfDisabled('agy', deps.agy.getStatus()),
    claude: maskIfDisabled('claude', deps.claude.getStatus()),
    codex: maskIfDisabled('codex', deps.codex.getStatus()),
    grok: maskIfDisabled('grok', deps.grok.getStatus()),
    opencode: maskIfDisabled('opencode', deps.opencode.getStatus()),
  });

  // `/v1/models` advertises OpenAI Model API models (codex + claude, excluding disabled providers)
  app.get('/v1/models', (c) => {
    deps.syncPolicy();
    const models = [
      ...(isBackendDisabled(deps.cfg, 'claude') ? [] : deps.claude.getModels()),
      ...(isBackendDisabled(deps.cfg, 'codex') ? [] : deps.codex.getModels()),
    ]
      .filter((m) => m.modes.includes('model'))
      .sort((a, b) => a.id.localeCompare(b.id));
    const now = Math.floor(Date.now() / 1000);
    const data: Array<Record<string, unknown>> = models.map((m) => ({
      id: m.id,
      object: 'model',
      created: now,
      owned_by: m.ownedBy,
      ...(m.contextLength ? { context_length: m.contextLength } : {}),
      llmpipe_modes: m.modes,
    }));

    return c.json({ object: 'list', data });
  });

  const getBackendModels = (): Record<BackendId, string[]> => {
    const pick = (id: BackendId, raw: Array<{ id: string }>): string[] =>
      isBackendDisabled(deps.cfg, id)
        ? []
        : raw
            .map((m) => m.id)
            .sort((a, b) => a.localeCompare(b))
            .slice(0, 48);
    return {
      agy: pick('agy', deps.agy.getModels()),
      claude: pick('claude', deps.claude.getModels()),
      codex: pick('codex', deps.codex.getModels()),
      grok: pick('grok', deps.grok.getModels()),
      opencode: pick('opencode', deps.opencode.getModels()),
    };
  };

  const buildStatusPayload = (sync = true) => {
    if (sync) {
      deps.syncPolicy();
    }
    const backends = getEffectiveBackends();
    return {
      version: VERSION,
      home: deps.cfg.home,
      host: deps.cfg.host,
      port: deps.cfg.port,
      default_model: deps.cfg.defaultModel,
      allowed_workspaces: deps.cfg.allowedWorkspaces,
      allowed_workspaces_from_env: deps.cfg.allowedWorkspacesFromEnv,
      allow_yolo: deps.cfg.allowYolo,
      disabled_backends: deps.cfg.disabledBackends,
      disabled_backends_from_env: deps.cfg.disabledBackendsFromEnv,
      mcp_tool_prefix: `mcp__${deps.cfg.mcpServerName}__`,
      agent_auth_required: Boolean(deps.cfg.token || deps.cfg.agentToken),
      summary: deps.telemetry.getSummary(),
      quotas: deps.telemetry.buildNormalizedQuotas(backends),
      backends,
      backend_models: getBackendModels(),
    };
  };

  app.get('/status', (c) => c.json(buildStatusPayload(true)));

  app.post('/status/refresh', async (c) => {
    await deps.refreshQuotas();
    const payload = buildStatusPayload(true);
    return c.json({ ok: true, backends: payload.backends, quotas: payload.quotas });
  });

  app.get('/v1/quotas', async (c) => {
    const refresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
    if (refresh) {
      // Guard GET side-effect against cross-site subresource requests (`<img src="...">`)
      const fetchSite = c.req.header('sec-fetch-site')?.toLowerCase();
      if (!fetchSite || fetchSite === 'same-origin' || fetchSite === 'none') {
        await deps.refreshQuotas();
      }
    }
    deps.syncPolicy();
    const backends = getEffectiveBackends();
    return c.json({
      updated_at: new Date().toISOString(),
      disabled_backends: deps.cfg.disabledBackends,
      summary: deps.telemetry.getSummary(),
      quotas: deps.telemetry.buildNormalizedQuotas(backends),
    });
  });

  app.get('/v1/logs', (c) => {
    const rawLimit = Number.parseInt(c.req.query('limit') || '100', 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 100;
    return c.json({
      summary: deps.telemetry.getSummary(),
      logs: deps.telemetry.getLogs(limit),
    });
  });

  app.delete('/v1/logs', (c) => {
    deps.telemetry.clearLogs();
    return c.json({ ok: true });
  });

  // Subscribe BEFORE taking snapshot, capture signal eagerly, bound queue at 256, zero per-loop listeners
  app.get('/v1/events/stream', (c) => {
    const signal = c.req.raw.signal;
    return streamSSE(c, async (stream) => {
      let closed = false;
      let wake: (() => void) | null = null;
      const queue: Array<{ event: string; data: string }> = [];

      const stop = () => {
        closed = true;
        if (wake) {
          const fn = wake;
          wake = null;
          fn();
        }
      };

      const push = (event: string, dataObj: unknown) => {
        if (closed) return;
        if (queue.length >= 256) {
          stop();
          stream.abort();
          return;
        }
        queue.push({ event, data: JSON.stringify(dataObj) });
        if (wake) {
          const fn = wake;
          wake = null;
          fn();
        }
      };

      stream.onAbort(stop);
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted || stream.aborted) stop();

      // Subscribe FIRST so no request transitions between snapshot and subscribe are ever missed
      const unsub = deps.telemetry.subscribe((ev) => {
        if (ev.type === 'request') {
          push('request', { entry: ev.entry, summary: deps.telemetry.getSummary() });
        } else if (ev.type === 'logs_cleared') {
          push('logs_cleared', { ts: ev.ts, summary: deps.telemetry.getSummary() });
        } else if (ev.type === 'quota' || ev.type === 'status') {
          const snap = buildStatusPayload(false);
          push(ev.type, {
            backends: snap.backends,
            backend_models: snap.backend_models,
            quotas: snap.quotas,
            summary: snap.summary,
            allowed_workspaces: snap.allowed_workspaces,
            allowed_workspaces_from_env: snap.allowed_workspaces_from_env,
            allow_yolo: snap.allow_yolo,
            disabled_backends: snap.disabled_backends,
            disabled_backends_from_env: snap.disabled_backends_from_env,
          });
        }
      });

      // Push initial snapshot right onto the front of the queue (before any buffered events)
      queue.unshift({
        event: 'snapshot',
        data: JSON.stringify({
          status: buildStatusPayload(false),
          logs: deps.telemetry.getLogs(100),
        }),
      });

      const keepalive = setInterval(() => {
        push('ping', { ts: new Date().toISOString() });
      }, 15_000);

      try {
        while (!closed && !signal.aborted) {
          const msg = queue.shift();
          if (msg) {
            await stream.writeSSE(msg);
          } else {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        }
      } finally {
        closed = true;
        clearInterval(keepalive);
        unsub();
        signal.removeEventListener('abort', stop);
      }
    });
  });

  // Coding Agent REST mirror alongside `/mcp`
  app.get('/v1/agents', (c) => c.json({ sessions: deps.agents.listSessions() }));

  app.post('/v1/agents/run', async (c) => {
    try {
      const raw = await c.req.json();
      const parsed = AgentRunBodySchema.parse(raw);
      const result = await deps.agents.run(
        {
          backend: parsed.backend,
          cwd: parsed.cwd,
          prompt: parsed.prompt,
          model: parsed.model,
          effort: parsed.effort,
          permissionMode: parsed.permission_mode ?? 'read-only',
          sessionId: parsed.session_id,
          timeoutMs: parsed.timeout_ms,
        },
        [c.req.raw.signal],
      );
      return c.json(result);
    } catch (err) {
      if (err instanceof GatewayError) {
        return c.json(
          { error: { message: err.message, code: err.code } },
          err.status as 400 | 401 | 403 | 404 | 409 | 500 | 501 | 502 | 504,
        );
      }
      if (err instanceof z.ZodError || err instanceof SyntaxError) {
        return c.json(
          { error: { message: err.message, code: 'invalid_request' } },
          400,
        );
      }
      return c.json(
        { error: { message: err instanceof Error ? err.message : String(err), code: 'upstream_error' } },
        502,
      );
    }
  });

  app.post('/v1/agents/cancel', async (c) => {
    try {
      const parsed = AgentCancelBodySchema.parse(await c.req.json());
      const cancelled = await deps.agents.cancel(parsed.backend, parsed.session_id);
      return c.json({ cancelled });
    } catch (err) {
      return c.json(
        { error: { message: err instanceof Error ? err.message : String(err), code: 'invalid_request' } },
        400,
      );
    }
  });
}
