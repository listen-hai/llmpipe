import { serve, type ServerType } from '@hono/node-server';
import { Hono } from 'hono';
import { AgyAdapter } from '../adapters/agy.js';
import { ClaudeAdapter } from '../adapters/claude.js';
import { CodexAdapter } from '../adapters/codex.js';
import { OpenCodeAdapter } from '../adapters/opencode.js';
import { ensureDirectories, type AppConfig } from '../config.js';
import { NativeLedger } from '../ledger.js';
import { AgentDelegationService, handleMcpHttpRequest } from '../mcp/server.js';
import { RoutingStore } from '../routing.js';
import { killAllTrackedChildren } from '../runtime/process.js';
import { TelemetryHub } from '../runtime/telemetry.js';
import { TurnRunner } from '../runtime/turnRunner.js';
import { securityMiddleware } from '../security.js';
import { registerAdminRoutes } from './admin.js';
import { handleChatCompletions } from './openai.js';
import { handleResponses } from './responses.js';

export interface GatewayRuntime {
  app: Hono;
  cfg: AppConfig;
  routing: RoutingStore;
  ledger: NativeLedger;
  telemetry: TelemetryHub;
  runner: TurnRunner;
  codex: CodexAdapter;
  claude: ClaudeAdapter;
  agy: AgyAdapter;
  opencode: OpenCodeAdapter;
  agents: AgentDelegationService;
  probeAll: () => Promise<void>;
  shutdown: () => Promise<void>;
}

export function createGatewayRuntime(cfg: AppConfig): GatewayRuntime {
  ensureDirectories(cfg);

  const routing = new RoutingStore(cfg.home);
  const ledger = new NativeLedger();
  const telemetry = new TelemetryHub();
  const codex = new CodexAdapter(cfg, ledger, telemetry);
  const claude = new ClaudeAdapter(cfg, ledger, telemetry);
  const agy = new AgyAdapter(cfg, telemetry);
  const opencode = new OpenCodeAdapter(cfg, telemetry);

  // P1-8: Single-flight quota refresh shared across HTTP & MCP with allSettled resilience
  let inFlightRefresh: Promise<void> | null = null;
  let lastRefreshAt = 0;
  const refreshQuotas = (): Promise<void> => {
    if (inFlightRefresh) return inFlightRefresh;
    if (Date.now() - lastRefreshAt < 2_000) return Promise.resolve();
    inFlightRefresh = Promise.allSettled([codex.refreshMetadata(), agy.refreshMetadata(), opencode.refreshMetadata()])
      .then(() => {
        lastRefreshAt = Date.now();
        telemetry.notifyStatusChanged();
      })
      .finally(() => {
        inFlightRefresh = null;
      });
    return inFlightRefresh;
  };

  const runner = new TurnRunner({ cfg, routing, ledger, codex, claude });
  const agents = new AgentDelegationService({ cfg, codex, claude, agy, opencode, telemetry, refreshQuotas });

  const app = new Hono();
  app.use('*', securityMiddleware(cfg));

  registerAdminRoutes(app, { cfg, routing, codex, claude, agy, opencode, agents, telemetry, refreshQuotas });

  app.post('/v1/chat/completions', (c) => handleChatCompletions(c, { cfg, runner, telemetry }));
  app.post('/v1/responses', (c) => handleResponses(c, { cfg, ledger, runner, telemetry }));

  // Mode B: Streamable HTTP MCP Delegation Server
  app.all('/mcp', async (c) => handleMcpHttpRequest(c.req.raw, agents));

  // P1-7: Idempotent shutdown Promise so concurrent signal/TUI exits never double-close or truncate cleanup
  let shutdownPromise: Promise<void> | null = null;

  return {
    app,
    cfg,
    routing,
    ledger,
    telemetry,
    runner,
    codex,
    claude,
    agy,
    opencode,
    agents,
    probeAll: async () => {
      await Promise.all([codex.probe(), claude.probe(), agy.probe(), opencode.probe()]);
    },
    shutdown: () => {
      if (!shutdownPromise) {
        shutdownPromise = Promise.allSettled([
          codex.shutdown(),
          claude.shutdown(),
          agy.shutdown(),
          opencode.shutdown(),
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

  const server = await new Promise<ServerType>((resolve, reject) => {
    const s = serve({
      fetch: runtime.app.fetch,
      hostname: cfg.host,
      port: cfg.port,
    });
    s.once('listening', () => resolve(s));
    s.once('error', (err) => reject(err));
  });

  if (opts?.registerSignalHandlers !== false) {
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
