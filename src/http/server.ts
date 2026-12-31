import { serve, type ServerType } from '@hono/node-server';
import { Hono } from 'hono';
import { AgyAdapter } from '../adapters/agy.js';
import { ClaudeAdapter } from '../adapters/claude.js';
import { CodexAdapter } from '../adapters/codex.js';
import { GrokAdapter } from '../adapters/grok.js';
import { OpenCodeAdapter } from '../adapters/opencode.js';
import {
  ensureDirectories,
  isBackendDisabled,
  refreshDiscoveredBins,
  reloadRuntimePolicy,
  type AppConfig,
} from '../config.js';
import { NativeLedger } from '../ledger.js';
import { AgentDelegationService, handleMcpHttpRequest } from '../mcp/server.js';
import { killAllTrackedChildren } from '../runtime/process.js';
import { acquireSignalOwnership } from '../runtime/process.js';
import { TelemetryHub } from '../runtime/telemetry.js';
import { TurnRunner } from '../runtime/turnRunner.js';
import { securityMiddleware } from '../security.js';
import type { BackendId, BackendStatus } from '../types.js';
import { registerAdminRoutes } from './admin.js';
import { handleChatCompletions } from './openai.js';
import { handleResponses } from './responses.js';

export interface GatewayRuntime {
  app: Hono;
  cfg: AppConfig;
  ledger: NativeLedger;
  telemetry: TelemetryHub;
  runner: TurnRunner;
  codex: CodexAdapter;
  claude: ClaudeAdapter;
  agy: AgyAdapter;
  opencode: OpenCodeAdapter;
  grok: GrokAdapter;
  agents: AgentDelegationService;
  syncPolicy: () => boolean;
  probeAll: () => Promise<void>;
  shutdown: () => Promise<void>;
}

interface ProbeableAdapter {
  getStatus: () => BackendStatus;
  probe: () => Promise<void>;
  refreshMetadata?: () => Promise<void>;
}

export function createGatewayRuntime(cfg: AppConfig): GatewayRuntime {
  ensureDirectories(cfg);

  const ledger = new NativeLedger();
  const telemetry = new TelemetryHub();
  const codex = new CodexAdapter(cfg, ledger, telemetry);
  const claude = new ClaudeAdapter(cfg, ledger, telemetry);
  const agy = new AgyAdapter(cfg, telemetry);
  const opencode = new OpenCodeAdapter(cfg, telemetry);
  const grok = new GrokAdapter(cfg, telemetry);

  const adapterEntries: Array<[BackendId, ProbeableAdapter]> = [
    ['agy', agy],
    ['claude', claude],
    ['codex', codex],
    ['grok', grok],
    ['opencode', opencode],
  ];

  const isSkippedOrDisabled = (id: BackendId): boolean => {
    if (isBackendDisabled(cfg, id)) return true;
    if (id === 'agy') return cfg.skipAgy;
    if (id === 'claude') return cfg.skipClaude;
    if (id === 'codex') return cfg.skipCodex;
    if (id === 'grok') return cfg.skipGrok;
    if (id === 'opencode') return cfg.skipOpencode;
    return false;
  };

  // Track probed backends so missing CLIs don't defeat the 2s refresh cooldown (P2-3)
  // while re-enabled backends skipped at startup still get lazily probed (P1-4).
  const probedBackends = new Set<BackendId>();
  let inFlightRefresh: Promise<void> | null = null;
  let pendingLazyProbe = false;
  let lastRefreshAt = 0;

  const probeOnce = async (id: BackendId, adapter: ProbeableAdapter): Promise<void> => {
    if (isSkippedOrDisabled(id)) return;
    probedBackends.add(id);
    await adapter.probe();
  };

  const runLazyProbe = (): Promise<void> => {
    if (inFlightRefresh) {
      pendingLazyProbe = true;
      return inFlightRefresh;
    }
    const toProbe = adapterEntries.filter(([id]) => !isSkippedOrDisabled(id) && !probedBackends.has(id));
    if (toProbe.length === 0) return Promise.resolve();
    inFlightRefresh = Promise.allSettled(toProbe.map(([id, adapter]) => probeOnce(id, adapter)))
      .then(() => {
        telemetry.notifyStatusChanged();
      })
      .finally(() => {
        inFlightRefresh = null;
        if (pendingLazyProbe) {
          pendingLazyProbe = false;
          void runLazyProbe();
        }
      });
    return inFlightRefresh;
  };

  // P1-3 + P1-4: Single shared policy sync that ALWAYS notifies SSE immediately on change
  // and schedules lazy probing for any newly re-enabled backend that was skipped at startup.
  const syncPolicy = (): boolean => {
    const changed = reloadRuntimePolicy(cfg);
    if (changed) {
      telemetry.notifyStatusChanged();
      const hasUnprobedEnabled = adapterEntries.some(([id]) => !isSkippedOrDisabled(id) && !probedBackends.has(id));
      if (hasUnprobedEnabled) {
        void runLazyProbe();
      }
    }
    return changed;
  };

  // P1-8: Single-flight quota refresh shared across HTTP & MCP with allSettled resilience.
  // Also re-discovers binaries installed after startup and re-probes backends that were missing or logged out.
  const refreshQuotas = (): Promise<void> => {
    syncPolicy();
    const unprobedEnabled = adapterEntries.filter(([id]) => !isSkippedOrDisabled(id) && !probedBackends.has(id));
    if (inFlightRefresh) {
      if (unprobedEnabled.length > 0) pendingLazyProbe = true;
      return inFlightRefresh;
    }
    if (unprobedEnabled.length === 0 && Date.now() - lastRefreshAt < 2_000) return Promise.resolve();

    refreshDiscoveredBins(cfg);

    const refreshOrProbe = (id: BackendId, adapter: ProbeableAdapter): Promise<void> => {
      if (isSkippedOrDisabled(id)) return Promise.resolve();
      const st = adapter.getStatus();
      if (!probedBackends.has(id) || !st.installed || !st.loggedIn) return probeOnce(id, adapter);
      return adapter.refreshMetadata ? adapter.refreshMetadata() : Promise.resolve();
    };
    inFlightRefresh = Promise.allSettled(adapterEntries.map(([id, adapter]) => refreshOrProbe(id, adapter)))
      .then(() => {
        lastRefreshAt = Date.now();
        telemetry.notifyStatusChanged();
      })
      .finally(() => {
        inFlightRefresh = null;
        if (pendingLazyProbe) {
          pendingLazyProbe = false;
          void runLazyProbe();
        }
      });
    return inFlightRefresh;
  };

  const runner = new TurnRunner({ cfg, ledger, codex, claude, syncPolicy });
  const agents = new AgentDelegationService({
    cfg,
    codex,
    claude,
    agy,
    opencode,
    grok,
    telemetry,
    syncPolicy,
    refreshQuotas,
  });

  const app = new Hono();
  app.use('*', securityMiddleware(cfg));

  registerAdminRoutes(app, { cfg, codex, claude, agy, opencode, grok, agents, telemetry, syncPolicy, refreshQuotas });

  app.post('/v1/chat/completions', (c) => handleChatCompletions(c, { cfg, runner, telemetry, syncPolicy }));
  app.post('/v1/responses', (c) => handleResponses(c, { cfg, ledger, runner, telemetry, syncPolicy }));

  // Coding Agent: Streamable HTTP MCP Delegation Server
  app.all('/mcp', async (c) => handleMcpHttpRequest(c.req.raw, agents));

  // P1-7: Idempotent shutdown Promise so concurrent signal/TUI exits never double-close or truncate cleanup
  let shutdownPromise: Promise<void> | null = null;

  return {
    app,
    cfg,
    ledger,
    telemetry,
    runner,
    codex,
    claude,
    agy,
    opencode,
    grok,
    agents,
    syncPolicy,
    probeAll: async () => {
      await Promise.all(
        adapterEntries
          .filter(([id]) => !isSkippedOrDisabled(id))
          .map(([id, adapter]) => probeOnce(id, adapter)),
      );
    },
    shutdown: () => {
      if (!shutdownPromise) {
        shutdownPromise = Promise.allSettled([
          codex.shutdown(),
          claude.shutdown(),
          agy.shutdown(),
          opencode.shutdown(),
          grok.shutdown(),
        ]).then(() => {
          killAllTrackedChildren();
        });
      }
      return shutdownPromise;
    },
  };
}

export async function startGatewayServer(
  cfg: AppConfig,
  opts?: { registerSignalHandlers?: boolean },
): Promise<{ server: ServerType; runtime: GatewayRuntime }> {
  const runtime = createGatewayRuntime(cfg);
  await runtime.probeAll();

  let server: ServerType;
  try {
    server = await new Promise<ServerType>((resolve, reject) => {
      const s = serve({
        fetch: runtime.app.fetch,
        hostname: cfg.host,
        port: cfg.port,
      });
      s.once('listening', () => resolve(s));
      s.once('error', (err) => reject(err));
    });
  } catch (err) {
    await runtime.shutdown().catch(() => {});
    throw err;
  }

  if (opts?.registerSignalHandlers !== false) {
    acquireSignalOwnership();
    const onSignal = async (sig: string) => {
      console.log(`\n[llmpipe] received ${sig}, shutting down...`);
      server.close();
      await runtime.shutdown();
      process.exit(0);
    };
    process.once('SIGINT', () => void onSignal('SIGINT'));
    process.once('SIGTERM', () => void onSignal('SIGTERM'));
    process.once('SIGHUP', () => void onSignal('SIGHUP'));
  }

  return { server, runtime };
}
