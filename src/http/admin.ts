import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import type { AgyAdapter } from '../adapters/agy.js';
import type { ClaudeAdapter } from '../adapters/claude.js';
import type { CodexAdapter } from '../adapters/codex.js';
import type { OpenCodeAdapter } from '../adapters/opencode.js';
import { reloadRuntimePolicy, VERSION, type AppConfig } from '../config.js';
import type { AgentDelegationService } from '../mcp/server.js';
import type { RoutingStore } from '../routing.js';
import type { TelemetryHub } from '../runtime/telemetry.js';
import { GatewayError } from '../types.js';

export interface AdminDeps {
  cfg: AppConfig;
  routing: RoutingStore;
  codex: CodexAdapter;
  claude: ClaudeAdapter;
  agy: AgyAdapter;
  opencode: OpenCodeAdapter;
  agents: AgentDelegationService;
  telemetry: TelemetryHub;
  refreshQuotas: () => Promise<void>;
}

const AgentRunBodySchema = z.object({
  backend: z.enum(['codex', 'claude', 'agy', 'opencode']),
  cwd: z.string(),
  prompt: z.string(),
  model: z.string().optional(),
  effort: z.string().optional(),
  permission_mode: z.enum(['read-only', 'workspace-write', 'default', 'yolo']).optional(),
  session_id: z.string().optional(),
  timeout_ms: z.number().int().positive().optional(),
});

const AgentCancelBodySchema = z.object({
  backend: z.enum(['codex', 'claude', 'agy', 'opencode']),
  session_id: z.string(),
});

export function registerAdminRoutes(app: Hono, deps: AdminDeps): void {
  app.get('/healthz', (c) => c.text('ok'));

  // `/v1/models` advertises Mode A chat-completion models (codex + claude); Mode B agy models are on `/status`
  app.get('/v1/models', (c) => {
    const models = [...deps.codex.getModels(), ...deps.claude.getModels()].filter((m) =>
      m.modes.includes('model'),
    );
    const aliases = deps.routing.get().aliases;
    const now = Math.floor(Date.now() / 1000);
    const data: Array<Record<string, unknown>> = models.map((m) => ({
      id: m.id,
      object: 'model',
      created: now,
      owned_by: m.ownedBy,
      ...(m.contextLength ? { context_length: m.contextLength } : {}),
      llmpipe_modes: m.modes,
    }));

    for (const [alias, target] of Object.entries(aliases)) {
      const resolved = deps.routing.resolve(target);
      data.push({
        id: alias,
        object: 'model',
        created: now,
        owned_by: `alias:${target}`,
        llmpipe_modes: resolved.backend === 'agy' || resolved.backend === 'opencode' ? ['agent'] : ['model'],
      });
    }

    return c.json({ object: 'list', data });
  });

  const buildStatusPayload = () => {
    reloadRuntimePolicy(deps.cfg);
    const backends = {
      codex: deps.codex.getStatus(),
      claude: deps.claude.getStatus(),
      agy: deps.agy.getStatus(),
      opencode: deps.opencode.getStatus(),
    };
    return {
      version: VERSION,
      home: deps.cfg.home,
      host: deps.cfg.host,
      port: deps.cfg.port,
      default_model: deps.cfg.defaultModel,
      allowed_workspaces: deps.cfg.allowedWorkspaces,
      allow_yolo: deps.cfg.allowYolo,
      mcp_tool_prefix: `mcp__${deps.cfg.mcpServerName}__`,
      agent_auth_required: Boolean(deps.cfg.token || deps.cfg.agentToken),
      summary: deps.telemetry.getSummary(),
      quotas: deps.telemetry.buildNormalizedQuotas(backends),
      backends,
      routing: deps.routing.get(),
    };
  };

  app.get('/status', (c) => c.json(buildStatusPayload()));

  app.post('/status/refresh', async (c) => {
    await deps.refreshQuotas();
    const payload = buildStatusPayload();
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
    const backends = {
      codex: deps.codex.getStatus(),
      claude: deps.claude.getStatus(),
      agy: deps.agy.getStatus(),
      opencode: deps.opencode.getStatus(),
    };
    return c.json({
      updated_at: new Date().toISOString(),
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

  // P1-4: Subscribe BEFORE taking snapshot, capture signal eagerly, bound queue at 256, zero per-loop listeners!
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
          const snap = buildStatusPayload();
          push(ev.type, {
            backends: snap.backends,
            quotas: snap.quotas,
            routing: snap.routing,
            summary: snap.summary,
          });
        }
      });

      // Push initial snapshot right onto the front of the queue (before any buffered events)
      queue.unshift({
        event: 'snapshot',
        data: JSON.stringify({
          status: buildStatusPayload(),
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

  app.get('/routing', (c) => c.json(deps.routing.get()));

  app.put('/routing', async (c) => {
    try {
      const body = await c.req.json();
      const updated = deps.routing.update(body);
      deps.telemetry.notifyStatusChanged();
      return c.json(updated);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = err instanceof GatewayError ? err.status : 400;
      return c.json({ error: { message: msg, code: 'invalid_routing' } }, status as 400);
    }
  });

  // Mode B REST mirror alongside `/mcp`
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
          err.status as 400 | 401 | 403 | 409 | 500 | 501 | 502 | 504,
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
