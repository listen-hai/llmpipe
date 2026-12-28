#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { expandHome, loadConfig, loadUserConfig, saveUserConfig, VERSION } from './config.js';
import { createGatewayRuntime, startGatewayServer } from './http/server.js';

function printHelp(): void {
  console.log(`llmpipe v${VERSION} — Local SDK & ACP Gateway

Usage:
  llmpipe serve [--tui]  Start the local HTTP/MCP gateway on 127.0.0.1:<port> (default 42069)
  llmpipe tui [--url U]  Attach interactive Ink TUI monitor to a running gateway
  llmpipe init           Interactive 20-second setup (writes ~/.llmpipe/config.json)
  llmpipe workspace ...  Hot-manage Coding Agent workspaces (list | add <dir|*> | remove <dir|*> | clear)
  llmpipe status         Query the running gateway's /status endpoint
  llmpipe quotas         Query normalized quotas & estimated spend across backends
  llmpipe models         List advertised OpenAI Model API models
  llmpipe doctor         Probe local codex, claude, agy, and opencode binaries & logins directly
  llmpipe uninstall      Remove all llmpipe files cleanly (never touches ~/.codex or ~/.claude)
  llmpipe --version      Print version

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
  console.log('Probing local backends (reusing your existing codex, claude, and agy logins)...');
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

function stopRunningGatewayProcesses(llmpipeHome: string, localBin: string): void {
  const patterns = [path.join(llmpipeHome, 'app', 'dist', 'cli.js'), localBin];
  const res = spawnSync('pgrep', ['-f', `${patterns[0]}|${patterns[1]}`], { encoding: 'utf8', timeout: 3_000 });
  if (res.status !== 0 || !res.stdout) return;
  const pids = res.stdout
    .split(/\s+/)
    .map((s) => Number.parseInt(s, 10))
    .filter((pid) => Number.isFinite(pid) && pid > 0 && pid !== process.pid && pid !== process.ppid);
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
      console.log(`✓ Stopped running gateway process (pid ${pid})`);
    } catch {
      // already exited
    }
  }
}

async function runUninstall(autoYes: boolean): Promise<void> {
  const userHome = process.env.HOME || os.homedir();
  const llmpipeHome = expandHome(process.env.LLMPIPE_HOME?.trim() || path.join(userHome, '.llmpipe'), userHome);
  const localBin = path.join(userHome, '.local', 'bin', 'llmpipe');

  console.log('\nllmpipe — Clean Uninstall');
  console.log('The following llmpipe-owned entries will be removed:');
  console.log(`  • ${llmpipeHome}/{app,cwd,config.json,routing.json,agent-token} (+ empty parent dir)`);
  console.log(`  • ${localBin}  (if present)`);
  console.log('  • Global npm/pnpm "llmpipe" package (if installed)');
  console.log('\nYour personal ~/.codex, ~/.claude, and Antigravity logins are NEVER touched.\n');

  if (!autoYes) {
    if (!process.stdin.isTTY) {
      throw new Error('Pass `--yes` to confirm non-interactive uninstall');
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const ans = (await rl.question('Proceed with clean uninstall? (y/N): ')).trim().toLowerCase();
      if (ans !== 'y' && ans !== 'yes') {
        console.log('Cancelled.');
        return;
      }
    } finally {
      rl.close();
    }
  }

  // P1-2: Stop any running gateway processes first so they don't keep serving or recreate files
  stopRunningGatewayProcesses(llmpipeHome, localBin);
  await new Promise((r) => setTimeout(r, 300));

  // 1. Remove ~/.local/bin/llmpipe symlink if present (separate existence check from unlink error)
  let binExists = false;
  try {
    fs.lstatSync(localBin);
    binExists = true;
  } catch {
    binExists = false;
  }
  if (binExists) {
    fs.rmSync(localBin, { force: true });
    console.log(`✓ Removed ${localBin}`);
  } else {
    console.log(`- Not present: ${localBin}`);
  }

  // 2. Uninstall global npm / pnpm package if installed
  for (const [pm, pmArgs] of [
    ['pnpm', ['remove', '-g', 'llmpipe']],
    ['npm', ['uninstall', '-g', 'llmpipe']],
  ] as const) {
    const res = spawnSync(pm, [...pmArgs], { stdio: 'ignore', timeout: 15_000 });
    if (res.status === 0) {
      console.log(`✓ Checked/removed global ${pm} package`);
    }
  }

  // 3. P0-1: Remove ONLY llmpipe-owned entries inside llmpipeHome, then rmdir if empty!
  for (const sub of ['app', 'cwd']) {
    const target = path.join(llmpipeHome, sub);
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
      console.log(`✓ Removed ${target}`);
    }
  }
  for (const file of ['config.json', 'routing.json', 'agent-token']) {
    const target = path.join(llmpipeHome, file);
    if (fs.existsSync(target)) {
      fs.rmSync(target, { force: true });
      console.log(`✓ Removed ${target}`);
    }
  }
  if (fs.existsSync(llmpipeHome)) {
    try {
      fs.rmdirSync(llmpipeHome);
      console.log(`✓ Removed empty directory ${llmpipeHome}`);
    } catch {
      console.log(`- Kept ${llmpipeHome} (contains unrelated files)`);
    }
  }

  console.log('\n✓ llmpipe has been cleanly removed.\n');
}

function canonicalWorkspacePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '*') return '*';
  const abs = expandHome(trimmed);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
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

  // Only treat `--tui` as shorthand for `serve --tui`; reject unknown leading flags cleanly!
  if (first && first.startsWith('-') && first !== '--tui') {
    console.error(`Unknown option: ${first}`);
    printHelp();
    process.exit(1);
  }
  const cmd = !first || first === '--tui' ? 'serve' : first;

  if (cmd === 'init') {
    await runInitWizard();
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
    const cfg = loadConfig();
    const { server, runtime } = await startGatewayServer(cfg, { registerSignalHandlers: !withTui });

    if (withTui) {
      try {
        const { runTuiApp } = await import('./tui/app.js');
        await runTuiApp({
          baseUrl: `http://${cfg.host}:${cfg.port}`,
          token: cfg.token,
          agentToken: cfg.agentToken,
          ownsServer: true,
        });
      } finally {
        server.close();
        await runtime.shutdown();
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
      runtime.codex.getStatus(),
      runtime.claude.getStatus(),
      runtime.agy.getStatus(),
      runtime.opencode.getStatus(),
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
    await runTuiApp({
      baseUrl,
      token: cfg.token,
      agentToken: cfg.agentToken,
      ownsServer: false,
    });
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
