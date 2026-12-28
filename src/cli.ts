#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { expandHome, loadConfig, loadUserConfig, saveUserConfig, VERSION } from './config.js';
import { createGatewayRuntime, startGatewayServer } from './http/server.js';
import {
  canonicalWorkspacePath,
  disableAutostart,
  enableAutostart,
  getAutostartStatus,
  performCleanUninstall,
  performSelfUpdate,
  restartAutostartService,
} from './runtime/service.js';

function printHelp(): void {
  console.log(`llmpipe v${VERSION} — Local SDK & ACP Gateway

Usage:
  llmpipe serve [--tui] [--port N]  Start local HTTP/MCP gateway on 127.0.0.1:<port> (default 42069)
  llmpipe tui [--url U]             Attach interactive Ink TUI monitor & manager to a running gateway
  llmpipe autostart <on|off|status|restart>  Manage login auto-start (launchd / systemd --user)
  llmpipe update [--check]          Check or update llmpipe to latest main (safe on dirty repos)
  llmpipe init                      Interactive setup (writes ~/.llmpipe/config.json)
  llmpipe workspace ...             Hot-manage Coding Agent workspaces (list | add <dir|*> | remove <dir|*> | clear)
  llmpipe status                    Query the running gateway's /status endpoint
  llmpipe quotas                    Query normalized quotas & estimated spend across backends
  llmpipe models                    List advertised OpenAI Model API models
  llmpipe doctor                    Probe local codex, claude, agy, and opencode binaries & logins directly
  llmpipe uninstall [--yes]         Remove all llmpipe files & autostart cleanly (never touches ~/.codex or ~/.claude)
  llmpipe --version                 Print version

Key Environment Variables (override ~/.llmpipe/config.json):
  LLMPIPE_PORT=42069                      Loopback bind port
  LLMPIPE_HOME=~/.llmpipe                 Gateway state & config root
  LLMPIPE_LANG=en|zh                      TUI display language (auto-detected from LANG)
  LLMPIPE_TOKEN=<secret>                  Optional Bearer auth token for all endpoints
  LLMPIPE_MODEL=codex/gpt-6.2-sol         Default Model API model
  LLMPIPE_ALLOWED_WORKSPACES=/path1,...   Allowlisted roots for Coding Agent (or "*" for any directory)
  LLMPIPE_ALLOW_YOLO=1                    Opt-in to enable Coding Agent permission_mode="yolo"
  LLMPIPE_MCP_SERVER_NAME=llmpipe         Internal MCP tool prefix for Claude Model API (default: llmpipe)
  LLMPIPE_DISABLE_CLAUDE_MODE_A=1         Disable Claude Model API (keep Claude as Coding Agent only)
`);
}

async function fetchGateway(endpoint: string): Promise<unknown> {
  const cfg = loadConfig();
  const headers: Record<string, string> = {};
  if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;
  const res = await fetch(`http://${cfg.host}:${cfg.port}${endpoint}`, { headers });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${text}`);
  }
  return JSON.parse(text);
}

function getFlagValue(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  const prefix = `${name}=`;
  const hit = args.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

async function runInitWizard(): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('`llmpipe init` requires an interactive TTY terminal');
  }
  const cfg = loadConfig();
  const { config: existing } = loadUserConfig(cfg.home);

  console.log(`\nllmpipe v${VERSION} — Interactive Setup\n`);
  console.log('Probing local backends (reusing your existing codex, claude, agy, and opencode logins)...');
  const runtime = createGatewayRuntime(cfg);
  try {
    await runtime.probeAll();
  } finally {
    await runtime.shutdown();
  }

  const codexSt = runtime.codex.getStatus();
  const claudeSt = runtime.claude.getStatus();
  const agySt = runtime.agy.getStatus();
  const opencodeSt = runtime.opencode.getStatus();

  const fmt = (st: typeof codexSt) =>
    !st.installed
      ? `✕ ${st.backend.padEnd(9)} not installed`
      : st.loggedIn
        ? `✓ ${st.backend.padEnd(9)} ${(st.version || 'installed').slice(0, 22).padEnd(23)} ready (${st.modelsCount} models)`
        : `○ ${st.backend.padEnd(9)} ${(st.version || 'installed').slice(0, 22).padEnd(23)} not logged in — ${st.note || ''}`;

  console.log(`  ${fmt(codexSt)}`);
  console.log(`  ${fmt(claudeSt)}`);
  console.log(`  ${fmt(agySt)}`);
  console.log(`  ${fmt(opencodeSt)}\n`);

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const defaultWs =
      existing.allowedWorkspaces && existing.allowedWorkspaces.length > 0
        ? existing.allowedWorkspaces.join(',')
        : fs.existsSync(path.join(os.homedir(), 'Workspace'))
          ? '~/Workspace'
          : '';
    const wsPrompt = defaultWs
      ? `Coding Agent allowed workspace roots (comma-separated, "*" for any, "none" to disable) [${defaultWs}]: `
      : `Coding Agent allowed workspace roots (comma-separated, "*" for any, Enter to disable): `;
    const wsAns = (await rl.question(wsPrompt)).trim();
    let allowedWorkspaces: string[];
    if (!wsAns) {
      allowedWorkspaces = defaultWs
        ? defaultWs
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
            .map((p) => (p === '*' ? '*' : expandHome(p)))
        : [];
    } else if (wsAns.toLowerCase() === 'none') {
      allowedWorkspaces = [];
    } else {
      allowedWorkspaces = wsAns
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((p) => (p === '*' ? '*' : expandHome(p)));
    }

    let allowYolo = false;
    if (allowedWorkspaces.length > 0) {
      const yoloDefault = existing.allowYolo ? 'Y/n' : 'y/N';
      const yoloAns = (await rl.question(`Allow opt-in Coding Agent "yolo" permission mode? (${yoloDefault}): `)).trim().toLowerCase();
      allowYolo = yoloAns === '' ? Boolean(existing.allowYolo) : yoloAns === 'y' || yoloAns === 'yes';
    }

    const suggestedModel =
      existing.defaultModel ||
      runtime.codex.getModels()[0]?.id ||
      (claudeSt.loggedIn ? 'claude/sonnet' : 'codex/gpt-6.2-sol');
    const modelAns = (await rl.question(`Default Model API model [${suggestedModel}]: `)).trim();
    const defaultModel = modelAns || suggestedModel;

    const currentPort = existing.port ?? 42069;
    const portAns = (await rl.question(`Loopback port [${currentPort}]: `)).trim();
    const parsedPort = portAns ? Number.parseInt(portAns, 10) : currentPort;
    const port = Number.isFinite(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : currentPort;

    const savedPath = saveUserConfig(cfg.home, {
      port,
      defaultModel,
      allowedWorkspaces,
      allowYolo,
      mcpServerName: existing.mcpServerName ?? 'llmpipe',
      claudeModeAEnabled: existing.claudeModeAEnabled ?? true,
    });

    console.log(`\n✓ Saved configuration to ${savedPath} (mode 0600)`);
    console.log(`✓ Coding Agent Bearer token: ${path.join(cfg.home, 'agent-token')} (mode 0600)`);
    console.log(`\nNext step:\n  llmpipe serve --tui\n`);
  } finally {
    rl.close();
  }
}

async function runUninstall(autoYes: boolean): Promise<void> {
  const userHome = process.env.HOME || os.homedir();
  const llmpipeHome = expandHome(process.env.LLMPIPE_HOME?.trim() || path.join(userHome, '.llmpipe'), userHome);
  const localBin = path.join(userHome, '.local', 'bin', 'llmpipe');
  const autoSt = getAutostartStatus(process.platform, userHome);

  console.log('\nllmpipe — Clean Uninstall');
  console.log('The following llmpipe-owned entries will be removed:');
  if (autoSt.servicePath) {
    console.log(`  • ${autoSt.servicePath}  (autostart service, if present)`);
  }
  console.log(`  • ${llmpipeHome}/{app,cwd,config.json,agent-token,gateway.log} (+ empty parent dir)`);
  console.log(`  • ${localBin}  (if present)`);
  console.log('  • Global npm/pnpm "llmpipe" package (if installed)');
  console.log('\nYour personal ~/.codex, ~/.claude, Antigravity, and OpenCode logins are NEVER touched.\n');

  if (!autoYes) {
    if (!process.stdin.isTTY) {
      throw new Error('Pass `--yes` to confirm non-interactive uninstall');
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const ans = (await rl.question('Proceed with uninstall? (y/N): ')).trim().toLowerCase();
      if (ans !== 'y' && ans !== 'yes') {
        console.log('Aborted.');
        return;
      }
    } finally {
      rl.close();
    }
  }

  await performCleanUninstall(console.log);
  console.log('\n✓ llmpipe has been cleanly removed.\n');
}

async function runAutostartCommand(subArgs: string[]): Promise<void> {
  const cfg = loadConfig();
  const action = subArgs[0] || 'status';

  if (action === 'status') {
    const st = getAutostartStatus();
    console.log(JSON.stringify(st, null, 2));
    return;
  }
  if (action === 'on' || action === 'enable') {
    const res = await enableAutostart(cfg, { loadNow: !subArgs.includes('--no-start') });
    console.log(`✓ ${res.message}`);
    if (process.env.LLMPIPE_TOKEN) {
      console.log('Note: LLMPIPE_TOKEN env var is not persisted to the service file; background service uses ~/.llmpipe/agent-token.');
    }
    return;
  }
  if (action === 'off' || action === 'disable') {
    const res = disableAutostart();
    console.log(
      res.removed
        ? `✓ Disabled autostart and removed ${res.servicePath}`
        : '- Autostart was not enabled',
    );
    return;
  }
  if (action === 'restart') {
    const ok = await restartAutostartService(cfg.host, cfg.port);
    if (!ok) {
      throw new Error(
        'Could not restart background service (either autostart is not enabled or another process is holding the port).',
      );
    }
    console.log('✓ Restarted background llmpipe service');
    return;
  }
  throw new Error(`Unknown autostart action "${action}" (expected: status, on, off, restart)`);
}

function runWorkspaceCommand(subArgs: string[]): void {
  const cfg = loadConfig();
  const action = subArgs[0] || 'list';
  const { config: existing } = loadUserConfig(cfg.home);
  const current = [...(existing.allowedWorkspaces ?? [])];

  const printReloadNote = () => {
    if (cfg.allowedWorkspacesFromEnv) {
      console.log('Note: LLMPIPE_ALLOWED_WORKSPACES is currently set in env and overrides config.json.');
    } else {
      console.log('Takes effect immediately on running gateways (no restart needed).');
    }
  };

  if (action === 'list' || action === 'ls') {
    if (cfg.allowedWorkspacesFromEnv) {
      console.log('Active workspaces (overridden by LLMPIPE_ALLOWED_WORKSPACES env):');
      for (const w of cfg.allowedWorkspaces) console.log(`  • ${w}`);
      if (cfg.allowedWorkspaces.length === 0) console.log('  (none)');
      console.log(`\nSaved in ${cfg.configPath}:`);
    } else {
      console.log(`Allowed Coding Agent workspaces (${cfg.configPath}):`);
    }
    if (current.length === 0) {
      console.log('  (none)');
    } else {
      for (const w of current) console.log(`  • ${w}`);
    }
    return;
  }

  if (action === 'add') {
    const rawTarget = subArgs[1]?.trim();
    if (!rawTarget) {
      throw new Error('Usage: llmpipe workspace add <path | "*">');
    }
    let normalized: string;
    if (rawTarget === '*') {
      normalized = '*';
    } else {
      const abs = expandHome(rawTarget);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        throw new Error(`Directory does not exist: ${abs}`);
      }
      normalized = fs.realpathSync(abs);
    }
    const alreadyExists = current.some((w) => canonicalWorkspacePath(w) === normalized);
    if (!alreadyExists) {
      current.push(normalized);
      saveUserConfig(cfg.home, { ...existing, allowedWorkspaces: current });
      console.log(`✓ Added workspace: ${normalized}`);
    } else {
      console.log(`- Already allowed: ${normalized}`);
    }
    printReloadNote();
    return;
  }

  if (action === 'remove' || action === 'rm') {
    const rawTarget = subArgs[1]?.trim();
    if (!rawTarget) {
      throw new Error('Usage: llmpipe workspace remove <path | "*">');
    }
    const targetCanonical = canonicalWorkspacePath(rawTarget);
    const next = current.filter((w) => w.trim() !== rawTarget && canonicalWorkspacePath(w) !== targetCanonical);
    if (next.length === current.length) {
      console.log(`- Not in allowlist: ${rawTarget}`);
      return;
    }
    saveUserConfig(cfg.home, { ...existing, allowedWorkspaces: next });
    console.log(`✓ Removed workspace: ${targetCanonical}`);
    printReloadNote();
    return;
  }

  if (action === 'clear') {
    saveUserConfig(cfg.home, { ...existing, allowedWorkspaces: [] });
    console.log('✓ Cleared all saved Coding Agent workspaces.');
    printReloadNote();
    return;
  }

  throw new Error(`Unknown workspace action "${action}" (expected: list, add, remove, clear)`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const first = args[0];
  if (first === '-v' || first === '--version') {
    console.log(VERSION);
    return;
  }
  if (args.includes('-h') || args.includes('--help') || first === 'help') {
    printHelp();
    return;
  }

  if (first && first.startsWith('-') && first !== '--tui' && first !== '--port' && !first.startsWith('--port=')) {
    console.error(`Unknown option: ${first}`);
    printHelp();
    process.exit(1);
  }
  const cmd = !first || first.startsWith('-') ? 'serve' : first;

  if (cmd === 'init') {
    await runInitWizard();
    return;
  }

  if (cmd === 'autostart') {
    await runAutostartCommand(args.slice(1));
    return;
  }

  if (cmd === 'update' || cmd === 'upgrade') {
    const cfg = loadConfig();
    const checkOnly = args.includes('--check');
    const res = await performSelfUpdate(cfg, { checkOnly, log: console.log });
    console.log(`✓ ${res.message}`);
    return;
  }

  if (cmd === 'workspace' || cmd === 'workspaces') {
    runWorkspaceCommand(args.slice(1));
    return;
  }

  if (cmd === 'uninstall') {
    await runUninstall(args.includes('--yes') || args.includes('-y'));
    return;
  }

  if (cmd === 'serve') {
    let withTui = args.includes('--tui');
    if (withTui && (!process.stdin.isTTY || !process.stdout.isTTY)) {
      console.error('[llmpipe] --tui requires an interactive TTY; falling back to headless serve mode.');
      withTui = false;
    }
    if (withTui) {
      process.env.LLMPIPE_TUI_MODE = '1';
    }
    const portFlag = getFlagValue(args, '--port');
    const envWithPort = portFlag ? { ...process.env, LLMPIPE_PORT: portFlag } : process.env;
    let cfg = loadConfig(envWithPort);
    let active = await startGatewayServer(cfg, { registerSignalHandlers: !withTui });

    if (withTui) {
      let exitResult: { requestUninstall?: boolean } = {};
      try {
        const { runTuiApp } = await import('./tui/app.js');
        exitResult = await runTuiApp({
          baseUrl: `http://${cfg.host}:${cfg.port}`,
          homeDir: cfg.home,
          token: cfg.token,
          agentToken: cfg.agentToken,
          ownsServer: true,
          portFlagOverride: Boolean(portFlag),
          onRestartEmbedded: async () => {
            const old = active;
            const prevCfg = cfg;
            if ('closeAllConnections' in old.server && typeof old.server.closeAllConnections === 'function') {
              old.server.closeAllConnections();
            }
            old.server.close();
            try {
              await old.runtime.shutdown();
              const nextCfg = loadConfig(portFlag ? { ...process.env, LLMPIPE_PORT: portFlag } : process.env);
              const nextActive = await startGatewayServer(nextCfg, { registerSignalHandlers: false });
              cfg = nextCfg;
              active = nextActive;
              return {
                baseUrl: `http://${nextCfg.host}:${nextCfg.port}`,
                token: nextCfg.token,
                agentToken: nextCfg.agentToken,
              };
            } catch (err) {
              // P1-3 / R9 P2-9: Roll back to previous working config if shutdown or startup fails
              const recovered = await startGatewayServer(prevCfg, { registerSignalHandlers: false }).catch(() => null);
              if (recovered) {
                active = recovered;
                cfg = prevCfg;
              }
              throw err;
            }
          },
        });
      } finally {
        if ('closeAllConnections' in active.server && typeof active.server.closeAllConnections === 'function') {
          active.server.closeAllConnections();
        }
        active.server.close();
        await active.runtime.shutdown();
      }
      if (exitResult.requestUninstall) {
        console.log('\nllmpipe — Clean Uninstall');
        await performCleanUninstall(console.log);
        console.log('\n✓ llmpipe has been cleanly removed.\n');
      }
      process.exit(0);
    }

    console.log(`[llmpipe] v${VERSION} listening on http://${cfg.host}:${cfg.port}`);
    console.log(
      `[llmpipe] Model API:    http://${cfg.host}:${cfg.port}/v1/chat/completions  &  /v1/responses`,
    );
    console.log(
      `[llmpipe] Coding Agent: http://${cfg.host}:${cfg.port}/mcp (allowed workspaces: ${
        cfg.allowedWorkspaces.length > 0 ? cfg.allowedWorkspaces.join(', ') : 'none configured'
      }, yolo: ${cfg.allowYolo ? 'ENABLED' : 'disabled'})`,
    );
    console.log(
      `[llmpipe] Monitor API:  http://${cfg.host}:${cfg.port}/v1/quotas  &  /v1/events/stream  (run 'llmpipe tui' to monitor)`,
    );
    if (!cfg.hasConfigFile && cfg.allowedWorkspaces.length === 0) {
      console.log(`[llmpipe] Tip: run 'llmpipe init' to configure Coding Agent workspaces and defaults.`);
    }
    if (!cfg.token) {
      console.log(`[llmpipe] Agent Bearer token stored at: ${cfg.home}/agent-token (mode 0600)`);
    }
    for (const st of [
      active.runtime.codex.getStatus(),
      active.runtime.claude.getStatus(),
      active.runtime.agy.getStatus(),
      active.runtime.opencode.getStatus(),
    ]) {
      const access =
        st.modeAEnabled && st.modeBEnabled
          ? 'api+agent'
          : st.modeBEnabled
            ? 'agent-only'
            : st.modeAEnabled
              ? 'api-only'
              : 'off';
      console.log(
        `[llmpipe] backend=${st.backend} installed=${st.installed} loggedIn=${st.loggedIn} access=${access} models=${st.modelsCount}${
          st.version ? ` (${st.version})` : ''
        }`,
      );
    }
    return;
  }

  if (cmd === 'tui') {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error('`llmpipe tui` requires an interactive TTY terminal');
    }
    const cfg = loadConfig();
    const customUrl = getFlagValue(args, '--url');
    const baseUrl = (customUrl || `http://${cfg.host}:${cfg.port}`).replace(/\/+$/, '');
    const { runTuiApp } = await import('./tui/app.js');
    const exitResult = await runTuiApp({
      baseUrl,
      homeDir: cfg.home,
      token: cfg.token,
      agentToken: cfg.agentToken,
      ownsServer: false,
    });
    if (exitResult.requestUninstall) {
      console.log('\nllmpipe — Clean Uninstall');
      await performCleanUninstall(console.log);
      console.log('\n✓ llmpipe has been cleanly removed.\n');
    }
    return;
  }

  if (cmd === 'status') {
    const data = await fetchGateway('/status');
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (cmd === 'quotas') {
    const refresh = args.includes('--refresh') ? '?refresh=1' : '';
    const data = await fetchGateway(`/v1/quotas${refresh}`);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (cmd === 'models') {
    const data = (await fetchGateway('/v1/models')) as { data?: Array<{ id: string; owned_by?: string }> };
    for (const m of data.data ?? []) {
      console.log(`${m.id}\t${m.owned_by ?? ''}`);
    }
    return;
  }

  if (cmd === 'doctor') {
    const cfg = loadConfig();
    const runtime = createGatewayRuntime(cfg);
    try {
      await runtime.probeAll();
      console.log(
        JSON.stringify(
          {
            version: VERSION,
            node: process.version,
            home: cfg.home,
            configFile: cfg.hasConfigFile ? cfg.configPath : null,
            autostart: getAutostartStatus(),
            backends: {
              codex: runtime.codex.getStatus(),
              claude: runtime.claude.getStatus(),
              agy: runtime.agy.getStatus(),
              opencode: runtime.opencode.getStatus(),
            },
          },
          null,
          2,
        ),
      );
    } finally {
      await runtime.shutdown();
    }
    return;
  }

  console.error(`Unknown subcommand: ${cmd}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error('[llmpipe] fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
