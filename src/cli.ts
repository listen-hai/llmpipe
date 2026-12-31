#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import {
  expandHome,
  isBackendDisabled,
  loadConfig,
  loadUserConfig,
  normalizeDisabledBackends,
  saveUserConfig,
  VERSION,
} from './config.js';
import { createGatewayRuntime, startGatewayServer } from './http/server.js';
import { hasActiveSignalOwner, killAllTrackedChildren } from './runtime/process.js';
import {
  canonicalWorkspacePath,
  detectInstallMethod,
  disableAutostart,
  enableAutostart,
  findRunningGatewayProcesses,
  formatCliVersion,
  getAutostartStatus,
  getBackendBinPath,
  listBackendCliVersions,
  performCleanUninstall,
  performSelfUpdate,
  restartAutostartService,
  stopGatewayService,
  upgradeBackendCli,
} from './runtime/service.js';
import { parseBackendModel } from './routing.js';
import { BACKEND_IDS, type BackendId } from './types.js';

function printHelp(): void {
  console.log(`llmpipe v${VERSION} — Local SDK & ACP Gateway

Usage:
  llmpipe serve [--tui] [--port N]  Start local HTTP/MCP gateway on 127.0.0.1:<port> (auto-attaches TUI if already running)
  llmpipe tui [--url U]             Attach interactive Ink TUI monitor & manager to a running gateway
  llmpipe stop                      Stop running background/autostart gateway cleanly
  llmpipe restart                   Restart background autostart gateway service
  llmpipe autostart <on|off|status|restart>  Manage login auto-start (launchd / systemd --user)
  llmpipe update [--check]          Check or update llmpipe to latest release (safe on dirty repos)
  llmpipe init                      Interactive setup (writes ~/.llmpipe/config.json)
  llmpipe provider ...              Manage providers (list | disable <name...> | enable <name...|all> | versions [--check] | upgrade <name>)
  llmpipe workspace ...             Hot-manage Coding Agent workspaces (list | add <dir|*> | remove <dir|*> | clear)
  llmpipe status [--json]           Show gateway status, run mode, autostart, quotas & traffic summary
  llmpipe quotas                    Query normalized quotas & estimated spend across backends
  llmpipe models                    List advertised OpenAI Model API models
  llmpipe doctor                    Probe local codex, claude, agy, opencode, and grok binaries & logins directly
  llmpipe uninstall [--yes]         Remove all llmpipe files & autostart cleanly (never touches ~/.codex or ~/.claude)
  llmpipe --version                 Print version

Key Environment Variables (override ~/.llmpipe/config.json):
  LLMPIPE_PORT=42069                      Loopback bind port
  LLMPIPE_HOME=~/.llmpipe                 Gateway state & config root
  LLMPIPE_LANG=en|zh                      TUI display language (auto-detected from LANG)
  LLMPIPE_TOKEN=<secret>                  Optional Bearer auth token for all endpoints
  LLMPIPE_MODEL=codex/gpt-6.2-sol         Default Model API model
  LLMPIPE_DISABLED_BACKENDS=codex,grok    Comma-separated list of providers to disable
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
  console.log('Probing local backends (reusing your existing codex, claude, agy, grok, and opencode logins)...');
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
  const grokSt = runtime.grok.getStatus();

  const fmt = (st: typeof codexSt) =>
    isBackendDisabled(cfg, st.backend)
      ? `⊘ ${st.backend.padEnd(9)} disabled by config`
      : !st.installed
        ? `✕ ${st.backend.padEnd(9)} not installed`
        : st.loggedIn
          ? `✓ ${st.backend.padEnd(9)} ${(st.version || 'installed').slice(0, 22).padEnd(23)} ready (${st.modelsCount} models)`
          : `○ ${st.backend.padEnd(9)} ${(st.version || 'installed').slice(0, 22).padEnd(23)} not logged in — ${st.note || ''}`;

  console.log(`  ${fmt(agySt)}`);
  console.log(`  ${fmt(claudeSt)}`);
  console.log(`  ${fmt(codexSt)}`);
  console.log(`  ${fmt(grokSt)}`);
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
      ...existing,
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
  console.log(`  • ${llmpipeHome}/{releases,current,app,cwd,config.json,agent-token,gateway.log} (+ empty parent dir)`);
  console.log(`  • ${localBin}  (if present)`);
  console.log('  • Global npm/pnpm "llmpipe" package (if installed)');
  console.log('\nYour personal ~/.codex, ~/.claude, Antigravity, Grok, and OpenCode logins are NEVER touched.\n');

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
    const nonPersistedEnvVars = [
      'LLMPIPE_TOKEN',
      'LLMPIPE_PORT',
      'LLMPIPE_MODEL',
      'LLMPIPE_DISABLED_BACKENDS',
      'LLMPIPE_ALLOWED_WORKSPACES',
      'LLMPIPE_ALLOW_YOLO',
      'LLMPIPE_DISABLE_CLAUDE_MODE_A',
      'LLMPIPE_MCP_SERVER_NAME',
    ].filter((name) => process.env[name] !== undefined && process.env[name] !== '');
    if (nonPersistedEnvVars.length > 0) {
      console.log(
        `Note: Env var(s) not persisted into the autostart service file: ${nonPersistedEnvVars.join(', ')} (configure ~/.llmpipe/config.json instead).`,
      );
      if (process.env.LLMPIPE_TOKEN) {
        console.log(
          'Note: Without LLMPIPE_TOKEN in the background service, Model API (/v1/chat/completions, /v1/responses, /status, /v1/logs) runs unauthenticated on 127.0.0.1 while Coding Agent endpoints use ~/.llmpipe/agent-token.',
        );
      }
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

async function runProviderCommand(subArgs: string[]): Promise<void> {
  const cfg = loadConfig();
  const action = (subArgs[0] || 'list').toLowerCase();
  const { config: existing } = loadUserConfig(cfg.home);
  const savedDisabled = normalizeDisabledBackends(existing.disabledBackends ?? []);
  const validSet = new Set<string>(BACKEND_IDS);

  const notifyRunningGateway = async (refresh: boolean): Promise<'ok' | 'auth_or_http_error' | 'unreachable'> => {
    try {
      const headers: Record<string, string> = {};
      if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;
      const url = `http://${cfg.host}:${cfg.port}${refresh ? '/status/refresh' : '/status'}`;
      const res = await fetch(url, {
        method: refresh ? 'POST' : 'GET',
        headers,
        signal: AbortSignal.timeout(refresh ? 3_500 : 1_500),
      });
      return res.ok ? 'ok' : 'auth_or_http_error';
    } catch {
      return 'unreachable';
    }
  };

  const printReloadNote = (gwStatus: 'ok' | 'auth_or_http_error' | 'unreachable') => {
    if (cfg.disabledBackendsFromEnv) {
      console.log('Note: LLMPIPE_DISABLED_BACKENDS is currently set in env and overrides config.json.');
    } else if (gwStatus === 'ok') {
      console.log('Applied immediately to running gateway (no restart needed).');
    } else if (gwStatus === 'auth_or_http_error') {
      console.log(
        `Saved to ${cfg.configPath}, but could not confirm live reload on http://${cfg.host}:${cfg.port} (check LLMPIPE_TOKEN).`,
      );
    } else {
      console.log(`Saved to ${cfg.configPath} (gateway not currently listening on http://${cfg.host}:${cfg.port}).`);
    }
  };

  if (action === 'list' || action === 'ls') {
    const activeDisabled = new Set(cfg.disabledBackends);
    const detected = BACKEND_IDS.filter((id) => Boolean(getBackendBinPath(cfg, id)) || activeDisabled.has(id));
    if (cfg.disabledBackendsFromEnv) {
      console.log('Active provider status (overridden by LLMPIPE_DISABLED_BACKENDS env):');
    } else {
      console.log(`Detected providers (${cfg.configPath}):`);
    }
    if (detected.length === 0) {
      console.log('  (none detected — install claude, codex, agy, grok, or opencode)');
      return;
    }
    for (const id of detected) {
      const off = activeDisabled.has(id);
      console.log(`  ${off ? '⊘' : '✓'} ${id.padEnd(9)} ${off ? 'disabled' : 'enabled'}`);
    }
    return;
  }

  if (action === 'disable' || action === 'off') {
    const rawTargets = subArgs.slice(1).map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (rawTargets.length === 0) {
      throw new Error(`Usage: llmpipe provider disable <${BACKEND_IDS.join('|')}|all> [...]`);
    }
    let next: BackendId[];
    let disabledNames: string[];
    if (rawTargets.includes('all')) {
      if (rawTargets.length > 1) {
        throw new Error('Cannot combine "all" with other provider names');
      }
      next = [...BACKEND_IDS];
      disabledNames = ['all'];
    } else {
      for (const name of rawTargets) {
        if (!validSet.has(name)) {
          throw new Error(`Unknown provider "${name}" (valid: ${BACKEND_IDS.join(', ')}, or "all")`);
        }
      }
      next = normalizeDisabledBackends([...savedDisabled, ...rawTargets]);
      disabledNames = rawTargets;
    }
    saveUserConfig(cfg.home, { ...existing, disabledBackends: next });
    const gwStatus = await notifyRunningGateway(false);
    console.log(`✓ Disabled provider(s): ${disabledNames.join(', ')}`);
    const defaultBackend = parseBackendModel(cfg.defaultModel).backend;
    if (next.includes(defaultBackend)) {
      console.log(
        `Warning: defaultModel "${cfg.defaultModel}" uses disabled provider "${defaultBackend}". Update defaultModel if needed.`,
      );
    }
    printReloadNote(gwStatus);
    return;
  }

  if (action === 'enable' || action === 'on') {
    const rawTargets = subArgs.slice(1).map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (rawTargets.length === 0) {
      throw new Error(`Usage: llmpipe provider enable <${BACKEND_IDS.join('|')}|all> [...]`);
    }
    let next: BackendId[];
    if (rawTargets.includes('all')) {
      if (rawTargets.length > 1) {
        throw new Error('Cannot combine "all" with other provider names');
      }
      next = [];
    } else {
      for (const name of rawTargets) {
        if (!validSet.has(name)) {
          throw new Error(`Unknown provider "${name}" (valid: ${BACKEND_IDS.join(', ')}, or "all")`);
        }
      }
      const removeSet = new Set(rawTargets);
      next = savedDisabled.filter((b) => !removeSet.has(b));
    }
    saveUserConfig(cfg.home, { ...existing, disabledBackends: next });
    const gwStatus = await notifyRunningGateway(true);
    console.log(`✓ Enabled provider(s): ${rawTargets.includes('all') ? 'all' : rawTargets.join(', ')}`);
    printReloadNote(gwStatus);
    return;
  }

  if (action === 'versions' || action === 'version' || action === 'v') {
    const rest = subArgs.slice(1);
    for (const arg of rest) {
      if (arg !== '--check' && arg !== '--json' && arg !== '--all') {
        throw new Error(`Unknown argument "${arg}" for \`llmpipe provider versions\` (expected: --check, --json, --all)`);
      }
    }
    const checkLatest = rest.includes('--check');
    const asJson = rest.includes('--json');
    const showAll = rest.includes('--all');
    const fullList = await listBackendCliVersions(cfg, { checkLatest });
    if (asJson) {
      // R13 P2-10: Keep --json output stable (always includes all backends with installed boolean)
      console.log(JSON.stringify(fullList, null, 2));
      return;
    }
    const list = showAll ? fullList : fullList.filter((item) => item.installed);
    const disabledSet = new Set(cfg.disabledBackends);
    console.log('\nDetected Backend CLI Versions:');
    if (list.length === 0) {
      console.log('  (none detected — install claude, codex, agy, grok, or opencode)');
    }
    for (const item of list) {
      const isOff = disabledSet.has(item.backend);
      const dot = isOff ? '⊘' : item.installed ? '✓' : '✕';
      const ver = !item.installed ? 'not installed' : item.currentVersion ? formatCliVersion(item.currentVersion) : 'unknown';
      const updateTag = !checkLatest
        ? ''
        : item.checkStatus === 'ok'
          ? item.updateAvailable === true
            ? `  [update available${item.latestVersion ? `: ${item.latestVersion}` : ''}]`
            : item.updateAvailable === false
              ? '  [up to date]'
              : item.latestVersion
                ? `  [latest: ${item.latestVersion}]`
                : ''
          : item.checkStatus === 'failed'
            ? '  [check failed]'
            : '';
      const offTag = isOff ? '  (disabled)' : '';
      const pathPart = item.binPath
        ? item.resolvedPath && item.resolvedPath !== item.binPath
          ? `${item.binPath} -> ${item.resolvedPath}`
          : item.binPath
        : '-';
      console.log(`  ${dot} ${item.backend.padEnd(9)} ${ver.padEnd(15)} ${item.upgradeCommand.padEnd(17)}${updateTag}${offTag}`);
      if (item.binPath) {
        console.log(`      bin: ${pathPart}`);
      }
    }
    const missing = fullList.filter((item) => !item.installed).map((item) => item.backend);
    if (!showAll && missing.length > 0) {
      console.log(`\nNot installed: ${missing.join(', ')} (pass --all to show)`);
    }
    console.log('\nUpgrade one provider via its official CLI updater:\n  llmpipe provider upgrade <name>\n');
    return;
  }

  if (action === 'upgrade' || action === 'update') {
    const rest = subArgs.slice(1);
    const badFlag = rest.find((a) => a.startsWith('-'));
    if (badFlag) {
      throw new Error(
        `Unknown option "${badFlag}" for \`llmpipe provider upgrade\` (to check versions without upgrading, run \`llmpipe provider versions --check\`)`,
      );
    }
    const rawTargets = rest.map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (rawTargets.length !== 1 || rawTargets[0] === 'all') {
      throw new Error(
        `Select one provider at a time: llmpipe provider upgrade <${BACKEND_IDS.join('|')}>`,
      );
    }
    const target = rawTargets[0]!;
    if (!validSet.has(target)) {
      throw new Error(`Unknown provider "${target}" (valid: ${BACKEND_IDS.join(', ')})`);
    }
    const res = await upgradeBackendCli(target as BackendId, cfg, { log: console.log });
    const icon = res.status === 'unchanged' ? '-' : '✓';
    console.log(`${icon} ${res.message}`);
    if (res.status === 'upgraded') {
      console.log('Tip: restart running gateway (`llmpipe autostart restart`) to switch persistent daemons.');
    }
    return;
  }

  throw new Error(`Unknown provider action "${action}" (expected: list, disable, enable, versions, upgrade)`);
}

function formatUptimeSec(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

async function runStatusCommand(subArgs: string[]): Promise<void> {
  const asJson = subArgs.includes('--json');
  const cfg = loadConfig();
  const userHome = process.env.HOME || os.homedir();
  const localBin = path.join(userHome, '.local', 'bin', 'llmpipe');
  const url = `http://${cfg.host}:${cfg.port}`;
  const autostart = getAutostartStatus();
  const install = detectInstallMethod(cfg.home);
  const procs = findRunningGatewayProcesses(cfg.home, localBin);

  let gateway: Record<string, unknown> | null = null;
  let probeError: string | null = null;
  try {
    const headers: Record<string, string> = {};
    if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;
    const res = await fetch(`${url}/status`, { headers, signal: AbortSignal.timeout(2_500) });
    if (res.ok) {
      gateway = (await res.json()) as Record<string, unknown>;
    } else {
      probeError = `HTTP ${res.status}`;
    }
  } catch (err) {
    probeError = err instanceof Error ? err.message : String(err);
  }

  const running = gateway !== null;
  const runMode = !running
    ? 'stopped'
    : autostart.running
      ? 'autostart-service'
      : procs.some((p) => p.embeddedTui)
        ? 'embedded-tui'
        : 'manual-process';

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          version: VERSION,
          running,
          runMode,
          url,
          pids: procs.map((p) => p.pid),
          autostart,
          install,
          ...(probeError && !running ? { error: probeError } : {}),
          gateway,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`\nllmpipe v${VERSION} — Status`);
  console.log('───────────────────────');
  if (running && gateway) {
    const summary = gateway.summary as {
      uptimeSec: number;
      totalRequests: number;
      inFlightRequests: number;
      errorRequests: number;
      liveOrCachedHits: number;
      totalPromptTokens: number;
      totalCompletionTokens: number;
      totalEstimatedCostUsd: number;
    };
    const modeDesc =
      runMode === 'autostart-service'
        ? `background service (${autostart.label}) — persists when TUI closes`
        : runMode === 'embedded-tui'
          ? 'embedded TUI (`llmpipe serve --tui`) — stops when TUI closes'
          : 'manual process (`llmpipe serve`) — persists when TUI closes';
    const pidStr = procs.length > 0 ? ` · pid ${procs.map((p) => p.pid).join(', ')}` : '';
    const hitRate =
      summary.totalRequests > 0 ? Math.round((summary.liveOrCachedHits / summary.totalRequests) * 100) : 0;
    const costStr =
      summary.totalEstimatedCostUsd > 0 && summary.totalEstimatedCostUsd < 0.005
        ? '<$0.01'
        : `~$${(summary.totalEstimatedCostUsd || 0).toFixed(2)}`;
    const ws = (gateway.allowed_workspaces as string[]) ?? [];
    const disabledList = (gateway.disabled_backends as string[]) ?? [];

    console.log(`Gateway:    ● running — ${url} (up ${formatUptimeSec(summary.uptimeSec)})`);
    console.log(`Run mode:   ${modeDesc}${pidStr}`);
    console.log(
      `Autostart:  ${
        !autostart.supported
          ? 'unsupported OS'
          : autostart.installed
            ? `${autostart.running ? 'ON (running)' : 'ON (starts on login)'} — ${autostart.servicePath}`
            : 'OFF'
      }`,
    );
    console.log(`Install:    ${install.method} (${install.installRoot})`);
    console.log(
      `Config:     default=${String(gateway.default_model)} · yolo=${gateway.allow_yolo ? 'ON' : 'off'} · workspaces=${
        ws.length > 0 ? ws.join(', ') : '(none)'
      }${disabledList.length > 0 ? ` · disabled=${disabledList.join(',')}` : ''}`,
    );
    console.log(
      `Traffic:    ${summary.totalRequests} req (${summary.inFlightRequests} active, ${summary.errorRequests} err, ${hitRate}% live) · in:${formatCompactTokens(summary.totalPromptTokens)} out:${formatCompactTokens(summary.totalCompletionTokens)} · ${costStr} est.`,
    );

    const backends = gateway.backends as Record<
      string,
      {
        installed: boolean;
        binPath?: string | null;
        loggedIn: boolean;
        disabled?: boolean;
        modeAEnabled: boolean;
        modeBEnabled: boolean;
        modelsCount: number;
        note?: string;
      }
    >;
    const quotas = gateway.quotas as Record<
      string,
      { windows: Array<{ name: string; remainingPercent: number | null }> }
    >;

    const detectedNames = BACKEND_IDS.filter((name) => {
      const b = backends[name];
      return Boolean(b && (b.installed || b.binPath || b.disabled));
    });
    console.log('\nBackends:');
    if (detectedNames.length === 0) {
      console.log('  (none detected — install claude, codex, agy, grok, or opencode and refresh)');
    }
    for (const name of detectedNames) {
      const b = backends[name]!;
      if (b.disabled) {
        console.log(`  ⊘ ${name.padEnd(8)}  disabled   disabled by config (re-enable: \`llmpipe provider enable ${name}\`)`);
        continue;
      }
      const dot = !b.installed ? '✕' : b.loggedIn ? '●' : '○';
      const access =
        b.modeAEnabled && b.modeBEnabled
          ? 'API+Agent'
          : b.modeBEnabled
            ? 'Agent    '
            : b.modeAEnabled
              ? 'API      '
              : 'off      ';
      const wins = quotas[name]?.windows ?? [];
      const qStr =
        wins.length > 0
          ? wins
              .slice(0, 3)
              .map((w) => `${w.name} ${w.remainingPercent === null ? 'n/a' : `${Math.round(w.remainingPercent)}%`}`)
              .join('  ')
          : !b.installed
            ? 'not installed'
            : b.loggedIn
              ? name === 'opencode'
                ? `${b.modelsCount} models via opencode acp`
                : 'no quota telemetry yet'
              : 'not logged in';
      console.log(`  ${dot} ${name.padEnd(8)}  ${access}  ${qStr}`);
    }
    console.log('\nTip: run `llmpipe tui` to attach monitor, or `llmpipe status --json` for raw JSON.\n');
  } else {
    console.log(`Gateway:    ○ stopped (not listening on ${url})`);
    console.log(
      `Autostart:  ${
        !autostart.supported
          ? 'unsupported OS'
          : autostart.installed
            ? `${autostart.running ? 'ON (running on another port?)' : 'ON (starts on login)'} — ${autostart.servicePath}`
            : 'OFF'
      }`,
    );
    console.log(`Install:    ${install.method} (${install.installRoot})`);
    console.log(
      `Config:     default=${cfg.defaultModel} · yolo=${cfg.allowYolo ? 'ON' : 'off'} · workspaces=${
        cfg.allowedWorkspaces.length > 0 ? cfg.allowedWorkspaces.join(', ') : '(none)'
      }${cfg.disabledBackends.length > 0 ? ` · disabled=${cfg.disabledBackends.join(',')}` : ''}`,
    );
    console.log(`Data dir:   ${cfg.home}`);
    console.log('\nStart with `llmpipe serve --tui` (foreground) or `llmpipe autostart on` (background).\n');
  }
}

type GatewayProbeResult =
  | { kind: 'llmpipe'; version: string }
  | { kind: 'auth-required' }
  | { kind: 'other' }
  | { kind: 'unreachable' };

async function probeExistingGateway(baseUrl: string, token?: string | null): Promise<GatewayProbeResult> {
  // R16 P2: Probe unauthenticated `/healthz` FIRST so we never send Bearer tokens to an unknown process
  try {
    const hz = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(1_500) });
    if (!hz.ok) {
      return hz.status === 401 || hz.status === 403 ? { kind: 'auth-required' } : { kind: 'other' };
    }
    const text = (await hz.text()).trim();
    if (text !== 'ok') return { kind: 'other' };
  } catch {
    return { kind: 'unreachable' };
  }

  try {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}/status`, { headers, signal: AbortSignal.timeout(1_500) });
    if (res.status === 401 || res.status === 403) return { kind: 'auth-required' };
    if (!res.ok) return { kind: 'other' };
    const data = (await res.json()) as { version?: unknown; backends?: unknown };
    if (typeof data?.version === 'string' && Boolean(data?.backends && typeof data.backends === 'object')) {
      return { kind: 'llmpipe', version: data.version };
    }
    return { kind: 'other' };
  } catch {
    return { kind: 'other' };
  }
}

async function runAttachedTui(cfg: ReturnType<typeof loadConfig>, baseUrl: string): Promise<void> {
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

  if (cmd === 'stop') {
    if (args.length > 1) {
      throw new Error(`Unexpected argument "${args[1]}" for \`llmpipe stop\` (stops the local llmpipe gateway)`);
    }
    const cfg = loadConfig();
    const res = await stopGatewayService(cfg);
    console.log(`${res.stopped && !res.portStillInUse ? '✓' : '-'} ${res.message}`);
    if (res.stopped && res.autostartStillEnabled) {
      console.log('Note: login auto-start is still enabled; run `llmpipe autostart off` to disable on login, or `llmpipe restart` to start it again.');
    }
    if (res.portStillInUse) process.exit(1);
    return;
  }

  if (cmd === 'restart') {
    if (args.length > 1) {
      throw new Error(`Unexpected argument "${args[1]}" for \`llmpipe restart\` (restarts the autostart gateway service)`);
    }
    const cfg = loadConfig();
    const auto = getAutostartStatus();
    if (!auto.installed) {
      throw new Error(
        'Autostart service is not enabled. If running manually, use `llmpipe stop` then `llmpipe serve` (or enable background service with `llmpipe autostart on`).',
      );
    }
    const ok = await restartAutostartService(cfg.host, cfg.port);
    if (!ok) {
      throw new Error(
        'Could not restart background service (another process may be holding the port). Run `llmpipe status` or `llmpipe stop`.',
      );
    }
    console.log(`✓ Restarted background llmpipe service (http://${cfg.host}:${cfg.port})`);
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

  if (cmd === 'provider' || cmd === 'providers') {
    await runProviderCommand(args.slice(1));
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
    const baseUrl = `http://${cfg.host}:${cfg.port}`;

    // Seamless UX: if an llmpipe gateway is already running on this port, `serve --tui` auto-attaches!
    if (withTui) {
      const preProbe = await probeExistingGateway(baseUrl, cfg.token);
      if (preProbe.kind === 'llmpipe') {
        if (preProbe.version !== VERSION) {
          console.error(
            `[llmpipe] Attaching TUI to running gateway v${preProbe.version} on ${baseUrl} (CLI is v${VERSION}; run \`llmpipe restart\` to switch to v${VERSION}).`,
          );
        }
        await runAttachedTui(cfg, baseUrl);
        return;
      }
      if (preProbe.kind === 'auth-required') {
        throw new Error(
          `Service on ${baseUrl} requires authentication (if this is llmpipe with a different LLMPIPE_TOKEN, set matching LLMPIPE_TOKEN or run \`llmpipe stop\`).`,
        );
      }
    }

    let active: Awaited<ReturnType<typeof startGatewayServer>>;
    try {
      active = await startGatewayServer(cfg, { registerSignalHandlers: !withTui });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EADDRINUSE') {
        let probe: GatewayProbeResult = { kind: 'unreachable' };
        for (let attempt = 0; attempt < 2; attempt++) {
          if (attempt > 0) await new Promise((r) => setTimeout(r, 300));
          probe = await probeExistingGateway(baseUrl, cfg.token);
          if (probe.kind !== 'unreachable') break;
        }
        if (probe.kind === 'llmpipe' && withTui) {
          await runAttachedTui(cfg, baseUrl);
          return;
        }
        if (probe.kind === 'llmpipe') {
          throw new Error(
            `llmpipe gateway v${probe.version} is already running on ${baseUrl} (run \`llmpipe tui\` to attach, \`llmpipe status\`, or \`llmpipe stop\`).`,
          );
        }
        if (probe.kind === 'auth-required') {
          throw new Error(
            `Service on ${baseUrl} requires authentication (check LLMPIPE_TOKEN, run \`llmpipe status\`, or \`llmpipe stop\`).`,
          );
        }
        throw new Error(
          `Port ${cfg.port} is already in use by another process (use \`llmpipe serve --port <N>\` to choose another port).`,
        );
      }
      throw err;
    }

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
      active.runtime.agy.getStatus(),
      active.runtime.claude.getStatus(),
      active.runtime.codex.getStatus(),
      active.runtime.grok.getStatus(),
      active.runtime.opencode.getStatus(),
    ]) {
      const disabled = isBackendDisabled(cfg, st.backend);
      if (disabled) {
        console.log(`[llmpipe] backend=${st.backend} status=disabled`);
        continue;
      }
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
    await runAttachedTui(cfg, baseUrl);
    return;
  }

  if (cmd === 'status') {
    await runStatusCommand(args.slice(1));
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
      const mask = (id: BackendId, st: ReturnType<typeof runtime.agy.getStatus>) =>
        isBackendDisabled(cfg, id)
          ? { ...st, disabled: true, modeAEnabled: false, modeBEnabled: false, note: 'disabled by user config' }
          : { ...st, disabled: false };
      console.log(
        JSON.stringify(
          {
            version: VERSION,
            node: process.version,
            home: cfg.home,
            configFile: cfg.hasConfigFile ? cfg.configPath : null,
            disabledBackends: cfg.disabledBackends,
            autostart: getAutostartStatus(),
            backends: {
              agy: mask('agy', runtime.agy.getStatus()),
              claude: mask('claude', runtime.claude.getStatus()),
              codex: mask('codex', runtime.codex.getStatus()),
              grok: mask('grok', runtime.grok.getStatus()),
              opencode: mask('opencode', runtime.opencode.getStatus()),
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

// R18 P2-7 / R19 P2-2: Clean up detached child process groups on Ctrl+C / SIGTERM when no command owns the signal
for (const [sig, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
] as const) {
  process.on(sig, () => {
    if (hasActiveSignalOwner()) return;
    killAllTrackedChildren();
    process.exit(code);
  });
}

main().catch((err) => {
  console.error('[llmpipe] fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
