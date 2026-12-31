import crypto from 'node:crypto';
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify, stripVTControlCharacters } from 'node:util';
import {
  expandHome,
  loadUserConfig,
  saveUserConfig,
  VERSION,
  writeAtomicFile,
  type AppConfig,
  type UserConfig,
} from '../config.js';
import { BACKEND_IDS, type BackendId } from '../types.js';
import { killProcessGroup, sanitizeChildEnv, trackChildProcess } from './process.js';

const execFileAsync = promisify(execFile);

export const LAUNCHD_LABEL = 'com.llmpipe.gateway';
export const SYSTEMD_UNIT = 'llmpipe.service';

export interface AutostartStatus {
  supported: boolean;
  platform: 'darwin' | 'linux' | 'other';
  installed: boolean;
  running: boolean;
  servicePath: string | null;
  label: string;
}

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function getServiceFilePath(
  platform: NodeJS.Platform = process.platform,
  userHome: string = process.env.HOME || os.homedir(),
): string | null {
  if (platform === 'darwin') {
    return path.join(userHome, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
  }
  if (platform === 'linux') {
    return path.join(userHome, '.config', 'systemd', 'user', SYSTEMD_UNIT);
  }
  return null;
}

/**
 * P1-6: Prefer stable Homebrew / system symlinks (`/opt/homebrew/bin/node`, `/usr/local/bin/node`)
 * over versioned Cellar paths so `brew upgrade node` never breaks autostart.
 */
export function resolveStableNodeBin(execPath: string = process.execPath): string {
  let realExec = execPath;
  try {
    realExec = fs.realpathSync(execPath);
  } catch {
    return execPath;
  }
  for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
    try {
      if (fs.existsSync(candidate) && fs.realpathSync(candidate) === realExec) {
        return candidate;
      }
    } catch {
      // ignore
    }
  }
  return execPath;
}

function resolveCliEntrypoint(): string {
  const hereFile = fileURLToPath(import.meta.url);
  const hereDir = path.dirname(hereFile);
  // R15 P0-2: With esbuild code-splitting, service.ts may live in `chunks/chunk-*.mjs`,
  // so walk up to find the bundled release root (`cli.mjs` + llmpipe `package.json`).
  let dir = hereDir;
  for (let depth = 0; depth < 3; depth++) {
    const bundledCli = path.join(dir, 'cli.mjs');
    if (fs.existsSync(bundledCli) && isLlmpipeOwnedAppDir(dir)) {
      try {
        return fs.realpathSync(bundledCli);
      } catch {
        return bundledCli;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const candidate = path.resolve(hereDir, '..', 'cli.js');
  try {
    return fs.realpathSync(candidate);
  } catch {
    return candidate;
  }
}

/**
 * For autostart services (`launchd` / `systemd`), prefer the stable `~/.llmpipe/current/cli.mjs`
 * symlink on `release-bundle` installs so version upgrades never require rewriting service files.
 */
function resolveStableServiceCliEntrypoint(llmpipeHome: string): string {
  const actual = resolveCliEntrypoint();
  const currentLink = path.join(llmpipeHome, 'current', 'cli.mjs');
  const releasesRoot = path.join(llmpipeHome, 'releases');
  if (fs.existsSync(currentLink) && isDirInside(releasesRoot, path.dirname(actual))) {
    return currentLink;
  }
  return actual;
}

function buildServicePathEnv(userHome: string): string {
  // Preserve user's PATH precedence first (e.g. ~/.opencode/bin, ~/.local/bin, shims) before system fallbacks
  const parts = [
    ...(process.env.PATH ? process.env.PATH.split(path.delimiter) : []),
    path.dirname(resolveStableNodeBin()),
    path.dirname(process.execPath),
    path.join(userHome, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ].filter(Boolean);
  return [...new Set(parts)].join(path.delimiter);
}

export function buildLaunchdPlist(params: {
  nodeBin: string;
  cliScript: string;
  llmpipeHome: string;
  userHome: string;
  pathEnv: string;
}): string {
  const logFile = path.join(params.llmpipeHome, 'gateway.log');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(LAUNCHD_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(params.nodeBin)}</string>
    <string>${escapeXml(params.cliScript)}</string>
    <string>serve</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${escapeXml(params.userHome)}</string>
    <key>LLMPIPE_HOME</key>
    <string>${escapeXml(params.llmpipeHome)}</string>
    <key>PATH</key>
    <string>${escapeXml(params.pathEnv)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logFile)}</string>
</dict>
</plist>
`;
}

export function buildSystemdUnit(params: {
  nodeBin: string;
  cliScript: string;
  llmpipeHome: string;
  userHome: string;
  pathEnv: string;
}): string {
  const escEnv = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
  const escExec = (s: string) =>
    `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, () => '$$')}"`;
  return `[Unit]
Description=llmpipe Local SDK & ACP Gateway
After=network-online.target

[Service]
Type=simple
ExecStart=${escExec(params.nodeBin)} ${escExec(params.cliScript)} serve
Restart=on-failure
RestartSec=3
Environment=HOME=${escEnv(params.userHome)}
Environment=LLMPIPE_HOME=${escEnv(params.llmpipeHome)}
Environment=PATH=${escEnv(params.pathEnv)}

[Install]
WantedBy=default.target
`;
}

function getUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : 0;
}

export function isLocalPortListening(host: string, port: number, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let settled = false;
    const done = (val: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(val);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

async function waitForLocalPort(host: string, port: number, maxWaitMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (await isLocalPortListening(host, port, 250)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

export function getAutostartStatus(
  platform: NodeJS.Platform = process.platform,
  userHome: string = process.env.HOME || os.homedir(),
): AutostartStatus {
  const servicePath = getServiceFilePath(platform, userHome);
  if (platform === 'darwin' && servicePath) {
    const installed = fs.existsSync(servicePath);
    let running = false;
    if (installed) {
      const res = spawnSync('launchctl', ['print', `gui/${getUid()}/${LAUNCHD_LABEL}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3_000,
      });
      running = res.status === 0 && /state\s*=\s*running/i.test(res.stdout || '');
    }
    return { supported: true, platform: 'darwin', installed, running, servicePath, label: LAUNCHD_LABEL };
  }
  if (platform === 'linux' && servicePath) {
    const installed = fs.existsSync(servicePath);
    let running = false;
    if (installed) {
      const res = spawnSync('systemctl', ['--user', 'is-active', '--quiet', SYSTEMD_UNIT], {
        stdio: 'ignore',
        timeout: 3_000,
      });
      running = res.status === 0;
    }
    return { supported: true, platform: 'linux', installed, running, servicePath, label: SYSTEMD_UNIT };
  }
  return { supported: false, platform: 'other', installed: false, running: false, servicePath: null, label: '' };
}

export async function enableAutostart(
  cfg: Pick<AppConfig, 'home' | 'host' | 'port'>,
  opts?: { loadNow?: boolean },
): Promise<{ ok: boolean; servicePath: string; startedNow: boolean; portBusy?: boolean; message: string }> {
  const userHome = process.env.HOME || os.homedir();
  const servicePath = getServiceFilePath(process.platform, userHome);
  if (!servicePath) {
    throw new Error(`Autostart is supported on macOS (launchd) and Linux (systemd --user) only.`);
  }

  const cliScript = resolveStableServiceCliEntrypoint(cfg.home);
  if (!fs.existsSync(cliScript)) {
    throw new Error(`Built CLI entrypoint not found at ${cliScript} (run \`pnpm build\` first).`);
  }
  fs.mkdirSync(cfg.home, { recursive: true, mode: 0o700 });
  const pathEnv = buildServicePathEnv(userHome);
  const nodeBin = resolveStableNodeBin();

  // P1-5: Avoid crash-looping a second daemon when an unmanaged process already holds the target port
  const prevStatus = getAutostartStatus();
  let shouldLoadNow = opts?.loadNow !== false;
  let portBusy = false;
  if (shouldLoadNow && !prevStatus.running) {
    const busy = await isLocalPortListening(cfg.host, cfg.port);
    if (busy) {
      shouldLoadNow = false;
      portBusy = true;
    }
  }

  if (process.platform === 'darwin') {
    const plist = buildLaunchdPlist({
      nodeBin,
      cliScript,
      llmpipeHome: cfg.home,
      userHome,
      pathEnv,
    });
    fs.mkdirSync(path.dirname(servicePath), { recursive: true, mode: 0o755 });
    writeAtomicFile(servicePath, plist, 0o644);

    const domain = `gui/${getUid()}`;
    spawnSync('launchctl', ['enable', `${domain}/${LAUNCHD_LABEL}`], { stdio: 'ignore', timeout: 5_000 });
    if (shouldLoadNow) {
      spawnSync('launchctl', ['bootout', `${domain}/${LAUNCHD_LABEL}`], { stdio: 'ignore', timeout: 5_000 });
      // Brief retry loop handles macOS bootout -> bootstrap asynchronous teardown race
      let lastErr = '';
      let bootstrapped = false;
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, 200));
        const boot = spawnSync('launchctl', ['bootstrap', domain, servicePath], {
          encoding: 'utf8',
          timeout: 8_000,
        });
        if (boot.status === 0) {
          bootstrapped = true;
          break;
        }
        lastErr = (boot.stderr || boot.stdout || '').trim() || `exit ${boot.status}`;
      }
      if (!bootstrapped) {
        throw new Error(`launchctl bootstrap failed: ${lastErr}`);
      }
      const ready = await waitForLocalPort(cfg.host, cfg.port, 10_000);
      return {
        ok: true,
        servicePath,
        startedNow: true,
        message: ready
          ? `Autostart enabled & running on http://${cfg.host}:${cfg.port} (${servicePath})`
          : `Autostart enabled & starting in background (${servicePath}; check \`llmpipe status\` in a few seconds)`,
      };
    }
    return {
      ok: true,
      servicePath,
      startedNow: false,
      portBusy,
      message: portBusy
        ? `Autostart registered (${servicePath}); port ${cfg.port} is currently in use so service will start on next login or after stopping the manual server`
        : `Autostart registered (${servicePath}); will launch automatically on login`,
    };
  }

  // Linux systemd --user
  const unit = buildSystemdUnit({
    nodeBin,
    cliScript,
    llmpipeHome: cfg.home,
    userHome,
    pathEnv,
  });
  fs.mkdirSync(path.dirname(servicePath), { recursive: true, mode: 0o755 });
  writeAtomicFile(servicePath, unit, 0o644);
  spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore', timeout: 5_000 });
  const args = shouldLoadNow ? ['--user', 'enable', '--now', SYSTEMD_UNIT] : ['--user', 'enable', SYSTEMD_UNIT];
  const res = spawnSync('systemctl', args, { encoding: 'utf8', timeout: 8_000 });
  if (res.status !== 0) {
    throw new Error(`systemctl failed: ${(res.stderr || res.stdout || '').trim() || `exit ${res.status}`}`);
  }
  const ready = shouldLoadNow ? await waitForLocalPort(cfg.host, cfg.port, 10_000) : false;
  return {
    ok: true,
    servicePath,
    startedNow: shouldLoadNow,
    portBusy,
    message: shouldLoadNow
      ? ready
        ? `Autostart enabled & running on http://${cfg.host}:${cfg.port} (${servicePath})`
        : `Autostart enabled & starting in background (${servicePath}; check \`llmpipe status\` in a few seconds)`
      : portBusy
        ? `Autostart registered (${servicePath}); port ${cfg.port} is in use so service will start once freed`
        : `Autostart registered (${servicePath}); will launch automatically on login`,
  };
}

export function disableAutostart(
  platform: NodeJS.Platform = process.platform,
  userHome: string = process.env.HOME || os.homedir(),
): { removed: boolean; servicePath: string | null } {
  const servicePath = getServiceFilePath(platform, userHome);
  if (!servicePath) return { removed: false, servicePath: null };

  const existed = fs.existsSync(servicePath);
  if (platform === 'darwin') {
    const domain = `gui/${getUid()}`;
    spawnSync('launchctl', ['bootout', `${domain}/${LAUNCHD_LABEL}`], { stdio: 'ignore', timeout: 5_000 });
    spawnSync('launchctl', ['disable', `${domain}/${LAUNCHD_LABEL}`], { stdio: 'ignore', timeout: 5_000 });
    if (existed) fs.rmSync(servicePath, { force: true });
    return { removed: existed, servicePath };
  }
  if (platform === 'linux') {
    spawnSync('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT], { stdio: 'ignore', timeout: 5_000 });
    if (existed) fs.rmSync(servicePath, { force: true });
    spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore', timeout: 5_000 });
    return { removed: existed, servicePath };
  }
  return { removed: false, servicePath: null };
}

export async function restartAutostartService(host = '127.0.0.1', port = 42069): Promise<boolean> {
  const st = getAutostartStatus();
  if (!st.supported || !st.installed || !st.servicePath) return false;
  // P1-5: If service is not currently running and another manual server holds the port, do not crash-loop
  if (!st.running && (await isLocalPortListening(host, port))) {
    return false;
  }
  if (st.platform === 'darwin') {
    const domain = `gui/${getUid()}`;
    const kick = spawnSync('launchctl', ['kickstart', '-k', `${domain}/${LAUNCHD_LABEL}`], {
      stdio: 'ignore',
      timeout: 8_000,
    });
    if (kick.status === 0) return true;
    const boot = spawnSync('launchctl', ['bootstrap', domain, st.servicePath], {
      stdio: 'ignore',
      timeout: 8_000,
    });
    return boot.status === 0;
  }
  if (st.platform === 'linux') {
    const res = spawnSync('systemctl', ['--user', 'restart', SYSTEMD_UNIT], {
      stdio: 'ignore',
      timeout: 8_000,
    });
    return res.status === 0;
  }
  return false;
}

export interface StopGatewayResult {
  stopped: boolean;
  stoppedService: boolean;
  stoppedPids: number[];
  autostartStillEnabled: boolean;
  portStillInUse: boolean;
  message: string;
}

async function waitForPortClosed(host: string, port: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isLocalPortListening(host, port, 200))) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return !(await isLocalPortListening(host, port, 200));
}

function isAutostartServiceLoaded(platform: 'darwin' | 'linux' | 'other'): boolean {
  if (platform === 'darwin') {
    const res = spawnSync('launchctl', ['print', `gui/${getUid()}/${LAUNCHD_LABEL}`], {
      stdio: 'ignore',
      timeout: 3_000,
    });
    return res.status === 0;
  }
  if (platform === 'linux') {
    const res = spawnSync('systemctl', ['--user', 'show', '-p', 'ActiveState', '--value', SYSTEMD_UNIT], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3_000,
    });
    if (res.status !== 0) return false;
    const state = (res.stdout || '').trim().toLowerCase();
    return state !== '' && state !== 'inactive' && state !== 'failed';
  }
  return false;
}

/**
 * Stop a running llmpipe gateway cleanly (autostart service and/or manual `llmpipe serve` process),
 * without deleting login autostart configuration (`llmpipe autostart off` removes the service file).
 */
export async function stopGatewayService(
  cfg: Pick<AppConfig, 'home' | 'host' | 'port'>,
  userHome: string = process.env.HOME || os.homedir(),
): Promise<StopGatewayResult> {
  const localBin = path.join(userHome, '.local', 'bin', 'llmpipe');
  const auto = getAutostartStatus(process.platform, userHome);
  let stoppedService = false;
  let serviceStillLoaded = false;

  // R16 P1-1: Check loaded state (not just `running`) so KeepAlive jobs in throttle/restart are also booted out
  if (auto.installed && isAutostartServiceLoaded(auto.platform)) {
    if (auto.platform === 'darwin') {
      const domain = `gui/${getUid()}`;
      spawnSync('launchctl', ['bootout', `${domain}/${LAUNCHD_LABEL}`], {
        stdio: 'ignore',
        timeout: 8_000,
      });
    } else if (auto.platform === 'linux') {
      spawnSync('systemctl', ['--user', 'stop', SYSTEMD_UNIT], {
        stdio: 'ignore',
        timeout: 8_000,
      });
    }
    // Verify service actually unloaded so launchd KeepAlive cannot respawn after we return success
    const unloadDeadline = Date.now() + 4_000;
    while (Date.now() < unloadDeadline) {
      if (!isAutostartServiceLoaded(auto.platform)) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    serviceStillLoaded = isAutostartServiceLoaded(auto.platform);
    stoppedService = !serviceStillLoaded;
  }

  if (stoppedService) {
    await waitForPortClosed(cfg.host, cfg.port, 1_500);
  }

  const stoppedPids = serviceStillLoaded ? [] : stopRunningGatewayProcesses(cfg.home, localBin);
  const closed =
    stoppedService || stoppedPids.length > 0
      ? await waitForPortClosed(cfg.host, cfg.port, 3_000)
      : !(await isLocalPortListening(cfg.host, cfg.port, 200));
  const portStillInUse = !closed || serviceStillLoaded;
  const stopped = (stoppedService || stoppedPids.length > 0) && !serviceStillLoaded;

  let message: string;
  if (serviceStillLoaded) {
    message = `Background service (${auto.label}) is still loaded after stop attempt — run \`llmpipe autostart off\` or check launchctl/systemctl`;
  } else if (stopped && !portStillInUse) {
    const parts: string[] = [];
    if (stoppedService) parts.push(`background service (${auto.label})`);
    if (stoppedPids.length > 0) parts.push(`process pid ${stoppedPids.join(', ')}`);
    message = `Stopped llmpipe ${parts.join(' & ')}`;
  } else if (stopped && portStillInUse) {
    message = `Signaled llmpipe to stop, but http://${cfg.host}:${cfg.port} is still listening (check \`llmpipe status\`)`;
  } else if (portStillInUse) {
    message = `Port ${cfg.port} is in use by another process that does not match this llmpipe installation`;
  } else {
    message = `llmpipe gateway is not running (nothing listening on http://${cfg.host}:${cfg.port})`;
  }

  return {
    stopped,
    stoppedService,
    stoppedPids,
    autostartStillEnabled: auto.installed,
    portStillInUse,
    message,
  };
}

export function rotateAgentToken(homeDir: string): string {
  const generated = crypto.randomBytes(24).toString('hex');
  writeAtomicFile(path.join(homeDir, 'agent-token'), generated + '\n', 0o600);
  return generated;
}

export function updateGatewaySettings(homeDir: string, patch: Partial<UserConfig>): UserConfig {
  const { config: existing } = loadUserConfig(homeDir);
  const next: UserConfig = { ...existing, ...patch };
  saveUserConfig(homeDir, next);
  return next;
}

export function resetGatewayConfig(homeDir: string): { newAgentToken: string } {
  const cfgPath = path.join(homeDir, 'config.json');
  if (fs.existsSync(cfgPath)) {
    fs.rmSync(cfgPath, { force: true });
  }
  const newAgentToken = rotateAgentToken(homeDir);
  return { newAgentToken };
}

export function canonicalWorkspacePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '*') return '*';
  const abs = expandHome(trimmed);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

/** P1-4: Verify `appDir` actually contains llmpipe's own package.json before deleting. */
export function isLlmpipeOwnedAppDir(appDir: string): boolean {
  try {
    const pkgPath = path.join(appDir, 'package.json');
    if (!fs.existsSync(pkgPath)) return false;
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: unknown };
    return parsed.name === 'llmpipe';
  } catch {
    return false;
  }
}

export interface RunningGatewayProcess {
  pid: number;
  cmd: string;
  embeddedTui: boolean;
}

function tryRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

const VALUE_TAKING_CLI_FLAGS = new Set(['--port', '-p', '--url', '--host']);

/** Extract first positional subcommand after CLI script path, skipping flag values like `--port 5000`. */
export function extractCliSubcommand(afterScript: string[]): string | undefined {
  for (let i = 0; i < afterScript.length; i++) {
    const tok = afterScript[i]!;
    if (VALUE_TAKING_CLI_FLAGS.has(tok)) {
      i += 1; // skip value token
      continue;
    }
    if (tok.startsWith('-')) continue;
    return tok;
  }
  return undefined;
}

/** Find node/bun processes actually executing llmpipe's CLI `serve` (never editors/tail). */
export function findRunningGatewayProcesses(llmpipeHome: string, localBin: string): RunningGatewayProcess[] {
  const appCli = path.join(llmpipeHome, 'app', 'dist', 'cli.js');
  const currentLinkCli = path.join(llmpipeHome, 'current', 'cli.mjs');
  const releasesPrefix = path.join(llmpipeHome, 'releases') + path.sep;
  const realReleasesPrefix = tryRealpath(path.join(llmpipeHome, 'releases')) + path.sep;
  const currentCli = resolveCliEntrypoint();
  const knownPaths = new Set<string>([
    appCli,
    tryRealpath(appCli),
    currentCli,
    tryRealpath(currentCli),
    currentLinkCli,
    tryRealpath(currentLinkCli),
    localBin,
    tryRealpath(localBin),
  ]);
  const res = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 3_000 });
  if (res.status !== 0 || !res.stdout) return [];
  const matchesCliToken = (tok: string): boolean => {
    if (knownPaths.has(tok)) return true;
    if (tok.startsWith(releasesPrefix) && tok.endsWith(`${path.sep}cli.mjs`)) return true;
    if (tok.startsWith(path.sep)) {
      const real = tryRealpath(tok);
      if (knownPaths.has(real)) return true;
      if (real.startsWith(realReleasesPrefix) && real.endsWith(`${path.sep}cli.mjs`)) return true;
    }
    return false;
  };
  const found: RunningGatewayProcess[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number.parseInt(m[1]!, 10);
    const cmd = m[2]!;
    if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid || pid === process.ppid) continue;
    const tokens = cmd.split(/\s+/);
    const exe = path.basename(tokens[0] || '');
    const isJsRuntime = exe === 'node' || exe === 'bun';
    const matchesScript = isJsRuntime && tokens.some(matchesCliToken);
    const matchesDirect = Boolean(tokens[0] && matchesCliToken(tokens[0]));
    if (!matchesScript && !matchesDirect) continue;
    // Ignore non-gateway subcommands like `llmpipe tui` or `llmpipe status`
    const subIdx = tokens.findIndex(matchesCliToken);
    const afterScript = subIdx >= 0 ? tokens.slice(subIdx + 1) : [];
    const firstArg = extractCliSubcommand(afterScript);
    if (firstArg && firstArg !== 'serve') continue;
    found.push({
      pid,
      cmd,
      embeddedTui: afterScript.includes('--tui'),
    });
  }
  return found;
}

/** Match only node/bun processes actually executing llmpipe's CLI script (never editors/tail). */
export function stopRunningGatewayProcesses(llmpipeHome: string, localBin: string): number[] {
  const procs = findRunningGatewayProcesses(llmpipeHome, localBin);
  const stopped: number[] = [];
  for (const p of procs) {
    try {
      process.kill(p.pid, 'SIGTERM');
      stopped.push(p.pid);
    } catch {
      // already exited
    }
  }
  return stopped;
}

export async function performCleanUninstall(log: (line: string) => void = console.log): Promise<void> {
  const userHome = process.env.HOME || os.homedir();
  const llmpipeHome = expandHome(process.env.LLMPIPE_HOME?.trim() || path.join(userHome, '.llmpipe'), userHome);
  const localBin = path.join(userHome, '.local', 'bin', 'llmpipe');

  // 1. Remove autostart service (macOS LaunchAgent / Linux systemd --user)
  const auto = disableAutostart(process.platform, userHome);
  if (auto.removed && auto.servicePath) {
    log(`✓ Removed autostart service ${auto.servicePath}`);
  }

  // 2. Stop any running gateway processes so they don't keep serving or recreate files
  const stopped = stopRunningGatewayProcesses(llmpipeHome, localBin);
  for (const pid of stopped) {
    log(`✓ Stopped running gateway process (pid ${pid})`);
  }
  if (stopped.length > 0 || auto.removed) {
    await new Promise((r) => setTimeout(r, 300));
  }

  // 3. Remove ~/.local/bin/llmpipe symlink if present
  let binExists = false;
  try {
    fs.lstatSync(localBin);
    binExists = true;
  } catch {
    binExists = false;
  }
  if (binExists) {
    fs.rmSync(localBin, { force: true });
    log(`✓ Removed ${localBin}`);
  } else {
    log(`- Not present: ${localBin}`);
  }

  // 4. Uninstall global npm / pnpm package if installed
  for (const [pm, pmArgs] of [
    ['pnpm', ['remove', '-g', 'llmpipe']],
    ['npm', ['uninstall', '-g', 'llmpipe']],
  ] as const) {
    const res = spawnSync(pm, [...pmArgs], { stdio: 'ignore', timeout: 15_000 });
    if (res.status === 0) {
      log(`✓ Checked/removed global ${pm} package`);
    }
  }

  // 5. P1-4: Verify llmpipe-owned dirs before recursive delete; remove only llmpipe-owned entries
  const currentLink = path.join(llmpipeHome, 'current');
  try {
    if (fs.lstatSync(currentLink).isSymbolicLink()) {
      fs.rmSync(currentLink, { force: true });
      log(`✓ Removed ${currentLink}`);
    }
  } catch {
    // not present
  }
  const releasesDir = path.join(llmpipeHome, 'releases');
  if (fs.existsSync(releasesDir)) {
    for (const entry of fs.readdirSync(releasesDir)) {
      const full = path.join(releasesDir, entry);
      if (isLlmpipeOwnedAppDir(full)) {
        fs.rmSync(full, { recursive: true, force: true });
        log(`✓ Removed ${full}`);
      }
    }
    try {
      fs.rmdirSync(releasesDir);
      log(`✓ Removed empty ${releasesDir}`);
    } catch {
      log(`- Kept ${releasesDir} (contains non-llmpipe entries)`);
    }
  }
  const appTarget = path.join(llmpipeHome, 'app');
  if (fs.existsSync(appTarget)) {
    if (isLlmpipeOwnedAppDir(appTarget)) {
      fs.rmSync(appTarget, { recursive: true, force: true });
      log(`✓ Removed ${appTarget}`);
    } else {
      log(`- Skipped ${appTarget} (not a verified llmpipe installation)`);
    }
  }
  const cwdTarget = path.join(llmpipeHome, 'cwd');
  if (fs.existsSync(cwdTarget)) {
    try {
      fs.rmdirSync(cwdTarget);
      log(`✓ Removed empty ${cwdTarget}`);
    } catch {
      log(`- Kept ${cwdTarget} (non-empty)`);
    }
  }
  for (const file of ['config.json', 'routing.json', 'agent-token', 'gateway.log', 'update.lock']) {
    const target = path.join(llmpipeHome, file);
    if (fs.existsSync(target)) {
      fs.rmSync(target, { force: true });
      log(`✓ Removed ${target}`);
    }
  }
  // R15 P2-13: Clean up any interrupted install/update temp staging directories
  if (fs.existsSync(llmpipeHome)) {
    for (const entry of fs.readdirSync(llmpipeHome)) {
      if (entry.startsWith('.install-tmp.') || entry.startsWith('.update-tmp-') || entry.startsWith('upgrade-')) {
        const full = path.join(llmpipeHome, entry);
        fs.rmSync(full, { recursive: true, force: true });
        log(`✓ Removed ${full}`);
      }
    }
  }
  if (fs.existsSync(llmpipeHome)) {
    try {
      fs.rmdirSync(llmpipeHome);
      log(`✓ Removed empty directory ${llmpipeHome}`);
    } catch {
      log(`- Kept ${llmpipeHome} (contains unrelated files)`);
    }
  }
}

export type InstallMethod = 'release-bundle' | 'managed-git' | 'source-git' | 'global-npm' | 'global-pnpm' | 'unknown';

export interface InstallInfo {
  method: InstallMethod;
  installRoot: string;
}

export interface SelfUpdateResult {
  status: 'up-to-date' | 'update-available' | 'updated';
  method: InstallMethod;
  installRoot: string;
  previousCommit?: string;
  currentCommit?: string;
  previousVersion?: string;
  currentVersion?: string;
  restartedService?: boolean;
  message: string;
}

function isDirInside(parentDir: string, childDir: string): boolean {
  try {
    const realParent = fs.realpathSync(parentDir);
    const realChild = fs.realpathSync(childDir);
    const rel = path.relative(realParent, realChild);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

function queryGlobalRoot(pm: 'npm' | 'pnpm'): string | null {
  const res = spawnSync(pm, ['root', '-g'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 4_000,
  });
  if (res.status !== 0) return null;
  const out = (res.stdout || '').trim();
  return out || null;
}

export function detectInstallMethod(
  homeDir: string,
  cliScriptPath: string = resolveCliEntrypoint(),
  opts?: { npmGlobalRoot?: string | null; pnpmGlobalRoot?: string | null },
): InstallInfo {
  const isBundledEntry = path.basename(cliScriptPath) === 'cli.mjs';
  const installRoot = isBundledEntry ? path.dirname(cliScriptPath) : path.resolve(path.dirname(cliScriptPath), '..');
  const releasesDir = path.join(homeDir, 'releases');

  if (isBundledEntry && isDirInside(releasesDir, installRoot) && isLlmpipeOwnedAppDir(installRoot)) {
    return { method: 'release-bundle', installRoot };
  }

  const managedAppDir = path.join(homeDir, 'app');

  // P1-3: Never treat a symlinked `~/.llmpipe/app -> dev-repo` as managed-git (avoids reset --hard on dev repos)
  let isManagedDir = false;
  try {
    const st = fs.lstatSync(managedAppDir);
    if (!st.isSymbolicLink()) {
      isManagedDir = fs.realpathSync(installRoot) === fs.realpathSync(managedAppDir);
    }
  } catch {
    isManagedDir = false;
  }

  const hasGit = fs.existsSync(path.join(installRoot, '.git')) && isLlmpipeOwnedAppDir(installRoot);
  if (hasGit && isManagedDir) {
    return { method: 'managed-git', installRoot };
  }
  if (hasGit) {
    return { method: 'source-git', installRoot };
  }

  // P1-2: Distinguish global-pnpm vs global-npm vs unknown non-git installs via realpath roots
  const pnpmRoot = opts?.pnpmGlobalRoot !== undefined ? opts.pnpmGlobalRoot : queryGlobalRoot('pnpm');
  if (pnpmRoot && isDirInside(pnpmRoot, installRoot)) {
    return { method: 'global-pnpm', installRoot };
  }
  const npmRoot = opts?.npmGlobalRoot !== undefined ? opts.npmGlobalRoot : queryGlobalRoot('npm');
  if (npmRoot && isDirInside(npmRoot, installRoot)) {
    return { method: 'global-npm', installRoot };
  }
  return { method: 'unknown', installRoot };
}

export function compareSemver(a: string, b: string): number {
  const parse = (raw: string) => {
    const cleaned = raw.trim().replace(/^v/i, '');
    const dashIdx = cleaned.indexOf('-');
    const core = dashIdx === -1 ? cleaned : cleaned.slice(0, dashIdx);
    const pre = dashIdx === -1 ? null : cleaned.slice(dashIdx + 1).split('+')[0]!;
    const nums = core.split('+')[0]!.split('.').map((n) => Number.parseInt(n, 10) || 0);
    return { major: nums[0] ?? 0, minor: nums[1] ?? 0, patch: nums[2] ?? 0, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  // R15 P2-16: Compare prerelease dot-separated identifiers per SemVer 2.0.0 (numeric < lexical)
  const partsA = pa.pre.split('.');
  const partsB = pb.pre.split('.');
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const xa = partsA[i];
    const xb = partsB[i];
    if (xa === undefined) return -1;
    if (xb === undefined) return 1;
    if (xa === xb) continue;
    const na = /^\d+$/.test(xa) ? Number.parseInt(xa, 10) : null;
    const nb = /^\d+$/.test(xb) ? Number.parseInt(xb, 10) : null;
    if (na !== null && nb !== null) return na > nb ? 1 : -1;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return xa < xb ? -1 : 1;
  }
  return 0;
}

const RELEASE_TAG_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function parseSha256Sums(raw: string, filename: string): string | null {
  for (const line of raw.split(/\r?\n/)) {
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line.trim());
    if (!m) continue;
    const file = path.basename(m[2]!.trim());
    if (file === filename) return m[1]!.toLowerCase();
  }
  return null;
}

export async function fetchLatestGithubReleaseTag(repoSlug = 'listen-hai/llmpipe'): Promise<string> {
  // Primary: follow HTTP 302 redirect on `/releases/latest` (zero GitHub API rate-limit impact!)
  try {
    const webRes = await fetch(`https://github.com/${repoSlug}/releases/latest`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    const location = webRes.headers.get('location') || '';
    await webRes.body?.cancel().catch(() => {});
    const tagMatch = /\/releases\/tag\/([^/?#]+)$/.exec(location);
    if (tagMatch?.[1]) {
      const tag = decodeURIComponent(tagMatch[1]);
      if (RELEASE_TAG_RE.test(tag)) return tag;
    }
  } catch {
    // R18 P2-11: Fall through to GitHub REST API on transient primary fetch failure
  }

  // Fallback: GitHub REST API
  const apiRes = await fetch(`https://api.github.com/repos/${repoSlug}/releases/latest`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': `llmpipe/${VERSION}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!apiRes.ok) {
    throw new Error(`Failed to check latest GitHub release (HTTP ${apiRes.status})`);
  }
  const data = (await apiRes.json()) as { tag_name?: unknown };
  const tag = typeof data.tag_name === 'string' ? data.tag_name.trim() : '';
  if (!RELEASE_TAG_RE.test(tag)) {
    throw new Error(`Unexpected release tag "${tag}" from GitHub`);
  }
  return tag;
}

function readInstalledReleaseVersion(installRoot: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(installRoot, 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {
    // fallback below
  }
  return VERSION;
}

function atomicSwapSymlink(linkPath: string, targetPath: string): void {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  const tmpLink = `${linkPath}.tmp.${process.pid}.${Date.now()}`;
  fs.rmSync(tmpLink, { force: true });
  fs.symlinkSync(targetPath, tmpLink);
  fs.renameSync(tmpLink, linkPath);
}

function servicePointsToCurrentRelease(servicePath: string | null, homeDir: string): 'current' | 'old-release' | 'other' {
  if (!servicePath || !fs.existsSync(servicePath)) return 'other';
  try {
    const content = fs.readFileSync(servicePath, 'utf8');
    const currentCli = path.join(homeDir, 'current', 'cli.mjs');
    if (content.includes(currentCli)) return 'current';
    const releasesPrefix = path.join(homeDir, 'releases') + path.sep;
    if (content.includes(releasesPrefix)) return 'old-release';
    return 'other';
  } catch {
    return 'other';
  }
}

function validateGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || !/^[A-Za-z0-9._/-]+$/.test(trimmed)) {
    throw new Error(`Invalid git ref "${ref}"`);
  }
  return trimmed;
}

async function commandExists(cmd: string): Promise<boolean> {
  try {
    await execFileAsync('which', [cmd], { timeout: 3_000 });
    return true;
  } catch {
    return false;
  }
}

function formatSingleLineError(err: unknown): string {
  const e = err as { message?: string; stderr?: string; stdout?: string };
  const extra = (e?.stderr || e?.stdout || '').trim();
  const raw = extra || e?.message || String(err);
  return raw.replace(/\s+/g, ' ').trim().slice(0, 180);
}

/** P1-4: Cross-process lockfile preventing concurrent CLI + TUI updates. */
function acquireUpdateLock(homeDir: string): () => void {
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(homeDir, 'update.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, `${process.pid}\n`);
      fs.closeSync(fd);
      return () => {
        try {
          fs.rmSync(lockPath, { force: true });
        } catch {
          // ignore
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
      // Check if lock holder PID is still alive
      let alive = false;
      try {
        const pid = Number.parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
        if (Number.isFinite(pid) && pid > 0) {
          process.kill(pid, 0);
          alive = true;
        }
      } catch {
        alive = false;
      }
      if (alive || attempt > 0) {
        throw new Error('Another `llmpipe update` is already running.');
      }
      fs.rmSync(lockPath, { force: true });
    }
  }
  throw new Error('Another `llmpipe update` is already running.');
}

function serviceBelongsToRoot(servicePath: string | null, installRoot: string): boolean {
  if (!servicePath || !fs.existsSync(servicePath)) return false;
  try {
    const content = fs.readFileSync(servicePath, 'utf8');
    const cliPath = path.join(installRoot, 'dist', 'cli.js');
    const realCli = fs.existsSync(cliPath) ? fs.realpathSync(cliPath) : cliPath;
    return content.includes(cliPath) || content.includes(realCli);
  } catch {
    return false;
  }
}

/**
 * Non-blocking self-update across supported install styles:
 * - `managed-git` (`~/.llmpipe/app` from install.sh): pending marker + reset + install/build + rollback on failure
 * - `source-git` (developer checkout): refuses dirty trees, strict fast-forward merge, ahead-of-origin aware
 * - `global-npm` / `global-pnpm`: reinstalls via matching package manager & refreshes autostart service path
 */
export async function performSelfUpdate(
  cfg: Pick<AppConfig, 'home' | 'host' | 'port'>,
  opts?: {
    checkOnly?: boolean;
    cliScriptPath?: string;
    ownsServer?: boolean;
    npmGlobalRoot?: string | null;
    pnpmGlobalRoot?: string | null;
    repoSlug?: string;
    log?: (line: string) => void;
    /** Test hook: override install+build step to verify failure rollback & pending marker recovery. */
    installAndBuildOverride?: (dir: string) => Promise<void>;
    /** Test hook: override GitHub release discovery & asset fetching for release-bundle tests. */
    releaseClientOverride?: {
      fetchLatestTag: () => Promise<string>;
      fetchAsset: (tag: string, filename: string) => Promise<Buffer>;
    };
  },
): Promise<SelfUpdateResult> {
  const log = opts?.log ?? (() => {});
  const info = detectInstallMethod(cfg.home, opts?.cliScriptPath, {
    npmGlobalRoot: opts?.npmGlobalRoot,
    pnpmGlobalRoot: opts?.pnpmGlobalRoot,
  });

  if (info.method === 'unknown') {
    throw new Error(
      `Cannot auto-update non-git install at ${info.installRoot}. Re-run install.sh or reinstall via npm/pnpm.`,
    );
  }

  if (info.method === 'release-bundle') {
    const repoSlug = opts?.repoSlug || 'listen-hai/llmpipe';
    const currentVer = readInstalledReleaseVersion(info.installRoot);
    log(`Checking latest release for ${repoSlug}...`);
    const latestTag = opts?.releaseClientOverride
      ? await opts.releaseClientOverride.fetchLatestTag()
      : await fetchLatestGithubReleaseTag(repoSlug);
    if (!RELEASE_TAG_RE.test(latestTag)) {
      throw new Error(`Invalid release tag "${latestTag}"`);
    }
    const latestVer = latestTag.replace(/^v/i, '');
    const normalizedTag = latestTag.startsWith('v') ? latestTag : `v${latestTag}`;

    if (compareSemver(latestVer, currentVer) <= 0) {
      return {
        status: 'up-to-date',
        method: 'release-bundle',
        installRoot: info.installRoot,
        previousVersion: currentVer,
        currentVersion: currentVer,
        message: `Already up to date (v${currentVer})`,
      };
    }

    if (opts?.checkOnly) {
      return {
        status: 'update-available',
        method: 'release-bundle',
        installRoot: info.installRoot,
        previousVersion: currentVer,
        currentVersion: latestVer,
        message: `Update available: v${currentVer} → v${latestVer} (run \`llmpipe update\`)`,
      };
    }

    const releaseLock = acquireUpdateLock(cfg.home);
    const tmpBase = path.join(cfg.home, `.update-tmp-${process.pid}-${Date.now()}`);
    try {
      // R15 P2-8: Re-check `current` version AFTER acquiring lock so a concurrent process never overwrites active release
      const currentLink = path.join(cfg.home, 'current');
      if (fs.existsSync(currentLink)) {
        const activeVer = readInstalledReleaseVersion(currentLink);
        if (compareSemver(latestVer, activeVer) <= 0) {
          return {
            status: 'up-to-date',
            method: 'release-bundle',
            installRoot: fs.realpathSync(currentLink),
            previousVersion: activeVer,
            currentVersion: activeVer,
            message: `Already up to date (v${activeVer})`,
          };
        }
      }

      fs.mkdirSync(tmpBase, { recursive: true, mode: 0o700 });
      const tarName = `llmpipe-${normalizedTag}.tar.gz`;
      const fetchAsset =
        opts?.releaseClientOverride?.fetchAsset ??
        (async (tag: string, filename: string): Promise<Buffer> => {
          const url = `https://github.com/${repoSlug}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(filename)}`;
          const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
          if (!res.ok) throw new Error(`Failed to download ${filename} (HTTP ${res.status})`);
          return Buffer.from(await res.arrayBuffer());
        });

      log(`Downloading ${tarName} and SHA256SUMS.txt...`);
      const [tarBuf, sumsBuf] = await Promise.all([
        fetchAsset(latestTag, tarName),
        fetchAsset(latestTag, 'SHA256SUMS.txt'),
      ]);

      const expectedSha = parseSha256Sums(sumsBuf.toString('utf8'), tarName);
      if (!expectedSha) {
        throw new Error(`SHA256SUMS.txt does not contain an entry for ${tarName}`);
      }
      const actualSha = crypto.createHash('sha256').update(tarBuf).digest('hex');
      if (actualSha !== expectedSha) {
        throw new Error(
          `SHA-256 verification failed for ${tarName} (expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
        );
      }

      const tarPath = path.join(tmpBase, tarName);
      const stageDir = path.join(tmpBase, 'stage');
      fs.mkdirSync(stageDir, { recursive: true, mode: 0o755 });
      fs.writeFileSync(tarPath, tarBuf, { mode: 0o600 });

      log(`Verifying and extracting ${tarName}...`);
      // R15 P2-15: `-o` avoids preserving archive uid/gid when invoked as root
      await execFileAsync('tar', ['-xzof', tarPath, '-C', stageDir], { timeout: 30_000 });

      const stagedCli = path.join(stageDir, 'cli.mjs');
      let cliIsRegularFile = false;
      try {
        cliIsRegularFile = fs.lstatSync(stagedCli).isFile();
      } catch {
        cliIsRegularFile = false;
      }
      if (!cliIsRegularFile || !isLlmpipeOwnedAppDir(stageDir)) {
        throw new Error(`Extracted ${tarName} is missing cli.mjs or valid llmpipe package.json`);
      }
      fs.chmodSync(stagedCli, 0o755);

      const releasesDir = path.join(cfg.home, 'releases');
      fs.mkdirSync(releasesDir, { recursive: true, mode: 0o755 });
      const finalDir = path.join(releasesDir, normalizedTag);
      fs.rmSync(finalDir, { recursive: true, force: true });
      fs.renameSync(stageDir, finalDir);

      // Atomic symlink flip: ~/.llmpipe/current -> ~/.llmpipe/releases/vX.Y.Z
      atomicSwapSymlink(currentLink, finalDir);

      // R15 P2-11: Only update ~/.local/bin/llmpipe if it is a symlink pointing inside llmpipeHome
      const userHome = process.env.HOME || os.homedir();
      const localBin = path.join(userHome, '.local', 'bin', 'llmpipe');
      try {
        const binStat = fs.lstatSync(localBin);
        if (binStat.isSymbolicLink() && isDirInside(cfg.home, path.dirname(fs.realpathSync(localBin)))) {
          atomicSwapSymlink(localBin, path.join(currentLink, 'cli.mjs'));
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }

      // Prune older releases (keep new current + previous version for quick rollback)
      const prevDirName = path.basename(info.installRoot);
      for (const entry of fs.readdirSync(releasesDir)) {
        if (entry === normalizedTag || entry === prevDirName) continue;
        const candidate = path.join(releasesDir, entry);
        if (isLlmpipeOwnedAppDir(candidate)) {
          fs.rmSync(candidate, { recursive: true, force: true });
        }
      }

      // R15 P2-10: Restart background service if it points to `current/cli.mjs` (or rewrite if pointing to old release)
      const autostart = getAutostartStatus();
      let restartedService = false;
      let restartFailedNote = '';
      const svcKind = servicePointsToCurrentRelease(autostart.servicePath, cfg.home);
      if (autostart.installed && svcKind === 'old-release') {
        await enableAutostart(cfg, { loadNow: autostart.running }).catch(() => {});
      }
      if (autostart.running && (svcKind === 'current' || svcKind === 'old-release')) {
        restartedService = await restartAutostartService(cfg.host, cfg.port);
        if (!restartedService) {
          restartFailedNote = ' (service restart failed; run `llmpipe autostart restart`)';
        }
      }

      const span = `v${currentVer} → v${latestVer}`;
      return {
        status: 'updated',
        method: 'release-bundle',
        installRoot: finalDir,
        previousVersion: currentVer,
        currentVersion: latestVer,
        restartedService,
        message: restartedService
          ? `Updated ${span} and restarted background service`
          : opts?.ownsServer
            ? `Updated ${span} — quit & re-run \`llmpipe serve --tui\` to load new version${restartFailedNote}`
            : `Updated ${span} — restart llmpipe to load new version${restartFailedNote}`,
      };
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
      releaseLock();
    }
  }

  if (info.method === 'global-npm' || info.method === 'global-pnpm') {
    const installedVersion = readInstalledReleaseVersion(info.installRoot);
    const fetchLatestTag = opts?.releaseClientOverride?.fetchLatestTag ?? fetchLatestGithubReleaseTag;
    log('Checking latest GitHub Release...');
    const latestTag = await fetchLatestTag();
    const latestVersion = latestTag.replace(/^v/i, '');
    if (compareSemver(latestVersion, installedVersion) <= 0) {
      return {
        status: 'up-to-date',
        method: info.method,
        installRoot: info.installRoot,
        previousVersion: installedVersion,
        currentVersion: installedVersion,
        message: `Already up to date (v${installedVersion})`,
      };
    }
    if (opts?.checkOnly) {
      return {
        status: 'update-available',
        method: info.method,
        installRoot: info.installRoot,
        previousVersion: installedVersion,
        currentVersion: latestVersion,
        message: `Update available: v${installedVersion} → v${latestVersion} (run \`llmpipe update\`)`,
      };
    }
    const releaseLock = acquireUpdateLock(cfg.home);
    try {
      const pm = info.method === 'global-pnpm' ? 'pnpm' : 'npm';
      const targetSpec = `github:listen-hai/llmpipe#${latestTag}`;
      const pmArgs = info.method === 'global-pnpm' ? ['add', '-g', targetSpec] : ['install', '-g', targetSpec];
      log(`Updating via ${pm} (${pmArgs.join(' ')})...`);
      await execFileAsync(pm, pmArgs, { timeout: 180_000 });

      const autostart = getAutostartStatus();
      let restartedService = false;
      if (autostart.installed && autostart.running) {
        // Re-register plist/unit in case global pnpm/npm realpath changed
        await enableAutostart(cfg, { loadNow: true }).catch(() => {});
        restartedService = await restartAutostartService(cfg.host, cfg.port);
      }
      const span = `v${installedVersion} → v${latestVersion}`;
      return {
        status: 'updated',
        method: info.method,
        installRoot: info.installRoot,
        previousVersion: installedVersion,
        currentVersion: latestVersion,
        restartedService,
        message: restartedService
          ? `Updated ${span} (${info.method}) and restarted background service`
          : opts?.ownsServer
            ? `Updated ${span} (${info.method}) — quit & re-run \`llmpipe serve --tui\` to load new version`
            : `Updated ${span} (${info.method}) — restart llmpipe to load new version`,
      };
    } catch (err) {
      throw new Error(formatSingleLineError(err));
    } finally {
      releaseLock();
    }
  }

  const dir = info.installRoot;
  // P2-6: Prevent git/ssh from hanging on /dev/tty credential prompts inside TUI
  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -oBatchMode=yes',
  };
  const git = (args: string[], timeout = 60_000) =>
    execFileAsync('git', ['-C', dir, ...args], { timeout, env: gitEnv });

  const targetRef =
    info.method === 'managed-git'
      ? validateGitRef(process.env.LLMPIPE_REF || 'main')
      : validateGitRef((await git(['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim());

  if (targetRef === 'HEAD') {
    throw new Error(`Detached HEAD in ${dir}; checkout a branch (e.g. main) before updating.`);
  }

  const markerRel = (await git(['rev-parse', '--git-path', 'llmpipe-update-pending'])).stdout.trim();
  const markerPath = path.resolve(dir, markerRel);
  const hasPendingMarker = fs.existsSync(markerPath);

  const prevSha = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  const prevShort = prevSha.slice(0, 7);

  // P1-3: Only pass --depth 1 when repo is already shallow
  const isShallow = (await git(['rev-parse', '--is-shallow-repository'])).stdout.trim() === 'true';

  log(`Checking origin/${targetRef} in ${dir}...`);
  const fetchArgs = isShallow
    ? ['fetch', '--depth', '1', 'origin', targetRef]
    : ['fetch', 'origin', targetRef];
  await git(fetchArgs, 60_000);
  // P2-7: Dereference annotated tags to commit SHA
  const nextSha = (await git(['rev-parse', 'FETCH_HEAD^{commit}'])).stdout.trim();
  const nextShort = nextSha.slice(0, 7);

  // P2-2: In source-git, if FETCH_HEAD is already an ancestor of HEAD (local commits ahead), report up-to-date
  let alreadyContainsRemote = prevSha === nextSha;
  if (!alreadyContainsRemote && info.method === 'source-git') {
    try {
      await git(['merge-base', '--is-ancestor', nextSha, 'HEAD']);
      alreadyContainsRemote = true;
    } catch {
      alreadyContainsRemote = false;
    }
  }

  if (alreadyContainsRemote && !hasPendingMarker) {
    return {
      status: 'up-to-date',
      method: info.method,
      installRoot: dir,
      previousCommit: prevShort,
      currentCommit: prevShort,
      message: `Already up to date (${prevShort})`,
    };
  }

  if (opts?.checkOnly) {
    return {
      status: 'update-available',
      method: info.method,
      installRoot: dir,
      previousCommit: prevShort,
      currentCommit: nextShort,
      message: hasPendingMarker
        ? `Previous build incomplete at ${prevShort} — run \`llmpipe update\` to finish`
        : `Update available: ${prevShort} → ${nextShort} (run \`llmpipe update\`)`,
    };
  }

  const releaseLock = acquireUpdateLock(cfg.home);
  try {
    // Always refuse to overwrite uncommitted tracked changes before mutating working tree
    const dirtyArgs =
      info.method === 'managed-git' ? ['status', '--porcelain', '--untracked-files=no'] : ['status', '--porcelain'];
    const dirtyOut = (await git(dirtyArgs)).stdout.trim();
    if (dirtyOut.length > 0) {
      throw new Error(`Uncommitted changes in ${dir}; commit or stash them before updating.`);
    }

    const installAndBuild =
      opts?.installAndBuildOverride ??
      (async (targetDir: string) => {
        const usePnpm = fs.existsSync(path.join(targetDir, 'pnpm-lock.yaml')) && (await commandExists('pnpm'));
        if (usePnpm) {
          log('Installing dependencies & building with pnpm...');
          await execFileAsync('pnpm', ['install', '--frozen-lockfile'], { cwd: targetDir, timeout: 180_000 });
          await execFileAsync('pnpm', ['run', 'build'], { cwd: targetDir, timeout: 120_000 });
        } else {
          log('Installing dependencies & building with npm...');
          // P2-1: --no-package-lock avoids generating an untracked package-lock.json
          await execFileAsync('npm', ['install', '--no-package-lock'], { cwd: targetDir, timeout: 180_000 });
          await execFileAsync('npm', ['run', 'build'], { cwd: targetDir, timeout: 120_000 });
        }
        const builtCli = path.join(targetDir, 'dist', 'cli.js');
        if (fs.existsSync(builtCli)) {
          fs.chmodSync(builtCli, 0o755);
        }
      });

    // P1-1: Write pending marker BEFORE moving HEAD; roll back on install/build failure
    fs.writeFileSync(markerPath, `${prevSha}\n`, { mode: 0o600 });
    try {
      if (prevSha !== nextSha) {
        log(`Updating ${prevShort} → ${nextShort}...`);
        if (info.method === 'managed-git') {
          await git(['reset', '--hard', nextSha]);
        } else {
          await git(['merge', '--ff-only', nextSha]);
        }
      }
      await installAndBuild(dir);
      fs.rmSync(markerPath, { force: true });
    } catch (err) {
      if (prevSha !== nextSha) {
        await git(['reset', '--keep', prevSha]).catch(() => {});
        await installAndBuild(dir)
          .then(() => fs.rmSync(markerPath, { force: true }))
          .catch(() => {});
      }
      throw new Error(formatSingleLineError(err));
    }

    const finalSha = (await git(['rev-parse', 'HEAD'])).stdout.trim().slice(0, 7);

    // P2-4: Only restart autostart service if it actually runs this install root
    const autostart = getAutostartStatus();
    let restartedService = false;
    let restartFailedNote = '';
    if (autostart.running && serviceBelongsToRoot(autostart.servicePath, dir)) {
      restartedService = await restartAutostartService(cfg.host, cfg.port);
      if (!restartedService) {
        restartFailedNote = ' (service restart failed; run `llmpipe autostart restart`)';
      }
    }

    const versionSpan = prevShort === finalSha ? `${finalSha} (rebuilt)` : `${prevShort} → ${finalSha}`;
    return {
      status: 'updated',
      method: info.method,
      installRoot: dir,
      previousCommit: prevShort,
      currentCommit: finalSha,
      restartedService,
      message: restartedService
        ? `Updated ${versionSpan} and restarted background service`
        : opts?.ownsServer
          ? `Updated ${versionSpan} — quit & re-run \`llmpipe serve --tui\` to load new build${restartFailedNote}`
          : `Updated ${versionSpan} — restart llmpipe to load new build${restartFailedNote}`,
    };
  } finally {
    releaseLock();
  }
}

export type UpstreamLatestSource =
  | { kind: 'text-url'; url: string }
  | { kind: 'json-path'; url: string; path: string[] }
  | { kind: 'npm'; packageName: string; distTag?: string }
  | { kind: 'github-release'; repoSlug: string };

export interface BackendCliSpec {
  backend: BackendId;
  versionArgs: string[];
  upgradeArgs: string[];
  checkArgs?: string[];
  upstreamSources?: UpstreamLatestSource[];
  displayCommand: string;
}

export const BACKEND_CLI_SPECS: Record<BackendId, BackendCliSpec> = {
  agy: {
    backend: 'agy',
    versionArgs: ['--version'],
    upgradeArgs: ['update'],
    upstreamSources: [
      {
        kind: 'json-path',
        url: 'https://antigravity.google/api/releases.json',
        path: ['latest', 'cli', 'version'],
      },
    ],
    displayCommand: 'agy update',
  },
  claude: {
    backend: 'claude',
    versionArgs: ['--version'],
    upgradeArgs: ['update'],
    displayCommand: 'claude update',
  },
  codex: {
    backend: 'codex',
    versionArgs: ['--version'],
    upgradeArgs: ['update'],
    upstreamSources: [
      { kind: 'npm', packageName: '@openai/codex' },
      { kind: 'github-release', repoSlug: 'openai/codex' },
    ],
    displayCommand: 'codex update',
  },
  grok: {
    backend: 'grok',
    versionArgs: ['--version'],
    upgradeArgs: ['update'],
    checkArgs: ['update', '--check', '--json'],
    displayCommand: 'grok update',
  },
  opencode: {
    backend: 'opencode',
    versionArgs: ['--version'],
    upgradeArgs: ['upgrade'],
    upstreamSources: [{ kind: 'github-release', repoSlug: 'anomalyco/opencode' }],
    displayCommand: 'opencode upgrade',
  },
};

export interface BackendCliVersionInfo {
  backend: BackendId;
  installed: boolean;
  binPath: string | null;
  resolvedPath: string | null;
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean | null;
  checkStatus?: 'ok' | 'failed';
  upgradeCommand: string;
}

export interface BackendCliUpgradeResult {
  backend: BackendId;
  status: 'upgraded' | 'up-to-date' | 'unchanged';
  binPath: string;
  resolvedPath: string;
  previousVersion: string | null;
  currentVersion: string | null;
  upgradeCommand: string;
  outputSummary: string | null;
  message: string;
}

type CliExecFn = (
  file: string,
  args: string[],
  opts: { cwd: string; timeout: number; env: NodeJS.ProcessEnv; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

export function getBackendBinPath(
  cfg: Pick<AppConfig, 'agyBin' | 'claudeBin' | 'codexBin' | 'grokBin' | 'opencodeBin'>,
  backend: BackendId,
): string | null {
  if (backend === 'agy') return cfg.agyBin;
  if (backend === 'claude') return cfg.claudeBin;
  if (backend === 'codex') return cfg.codexBin;
  if (backend === 'grok') return cfg.grokBin;
  if (backend === 'opencode') return cfg.opencodeBin;
  return null;
}

function buildBackendCliEnv(
  cfg: Pick<AppConfig, 'codexHome' | 'claudeConfigDir'>,
  backend: BackendId,
  binPath?: string | null,
): NodeJS.ProcessEnv {
  const extra: Record<string, string | undefined> = {};
  if (backend === 'codex') extra.CODEX_HOME = cfg.codexHome;
  if (backend === 'claude' && cfg.claudeConfigDir) extra.CLAUDE_CONFIG_DIR = cfg.claudeConfigDir;
  if (binPath) {
    const binDir = path.dirname(binPath);
    const curPath = process.env.PATH || '';
    const parts = [binDir, ...curPath.split(path.delimiter).filter((p) => p && p !== binDir)];
    extra.PATH = parts.join(path.delimiter);
  }
  return sanitizeChildEnv(process.env, extra);
}

function stripControlChars(raw: string): string {
  return stripVTControlCharacters(raw).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

const SEMVER_RE =
  /(?:^|[^\w.])[vV]?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?![\w-]|\.\w)/;

function parseFirstVersionLine(raw: string): string | null {
  const lines = stripControlChars(raw)
    .split(/\r\n|\r|\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const semverLine = lines.find((l) => SEMVER_RE.test(l));
  return (semverLine ?? lines[0]!).slice(0, 80);
}

/** Extract clean semver (without leading `v`) from CLI version strings like `opencode v2.6.7` or `grok 2.0.31 (6601fc1d2)`. */
export function extractStrictSemver(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = SEMVER_RE.exec(stripControlChars(raw));
  return m?.[1] ?? null;
}

/** Format a CLI version string cleanly for UI/CLI display (prefers pure semver; falls back to trimmed raw string). */
export function formatCliVersion(raw: string | null | undefined): string {
  if (!raw) return '-';
  const cleaned = stripControlChars(raw).trim();
  if (!cleaned) return '-';
  return extractStrictSemver(cleaned) ?? cleaned;
}

function extractSemverToken(versionLine: string | null): string | null {
  if (!versionLine) return null;
  return extractStrictSemver(versionLine) ?? versionLine;
}

const UPSTREAM_CHECK_TIMEOUT_MS = 6_000;
const MAX_TEXT_VERSION_BYTES = 256;
const MAX_JSON_VERSION_BYTES = 512 * 1024;

function buildFetchSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(UPSTREAM_CHECK_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string | null> {
  if (!res.body) {
    const text = await res.text();
    return Buffer.byteLength(text, 'utf8') <= maxBytes ? text : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
}

function resolveClaudeUpdateChannel(claudeConfigDir: string | null | undefined): 'latest' | 'stable' {
  try {
    const baseDir = claudeConfigDir || path.join(os.homedir(), '.claude');
    const settingsPath = path.join(baseDir, 'settings.json');
    if (!fs.existsSync(settingsPath)) return 'latest';
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { autoUpdatesChannel?: unknown };
    return parsed?.autoUpdatesChannel === 'stable' ? 'stable' : 'latest';
  } catch {
    return 'latest';
  }
}

function resolveUpstreamSources(
  backend: BackendId,
  spec: BackendCliSpec,
  cfg: Pick<AppConfig, 'claudeConfigDir'>,
): UpstreamLatestSource[] | undefined {
  if (backend === 'claude') {
    const channel = resolveClaudeUpdateChannel(cfg.claudeConfigDir);
    return [
      {
        kind: 'text-url',
        url: `https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases/${channel}`,
      },
      { kind: 'npm', packageName: '@anthropic-ai/claude-code', distTag: channel },
    ];
  }
  return spec.upstreamSources;
}

async function fetchLatestFromUpstreamSource(
  source: UpstreamLatestSource,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) return null;
  if (source.kind === 'text-url') {
    const res = await fetchFn(source.url, { signal: buildFetchSignal(signal) });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const raw = await readBoundedResponseText(res, MAX_TEXT_VERSION_BYTES);
    if (!raw) return null;
    const firstLine = raw.trim().split(/\r?\n/)[0]?.trim() ?? '';
    return extractStrictSemver(firstLine);
  }
  if (source.kind === 'json-path') {
    const res = await fetchFn(source.url, {
      headers: { accept: 'application/json', 'user-agent': `llmpipe/${VERSION}` },
      signal: buildFetchSignal(signal),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const raw = await readBoundedResponseText(res, MAX_JSON_VERSION_BYTES);
    if (!raw) return null;
    let cur: unknown = JSON.parse(raw);
    for (const key of source.path) {
      if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return null;
      cur = (cur as Record<string, unknown>)[key];
    }
    return typeof cur === 'string' ? extractStrictSemver(cur) : null;
  }
  if (source.kind === 'npm') {
    const tag = source.distTag || 'latest';
    const res = await fetchFn(`https://registry.npmjs.org/${source.packageName}/${tag}`, {
      headers: { accept: 'application/json', 'user-agent': `llmpipe/${VERSION}` },
      signal: buildFetchSignal(signal),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const raw = await readBoundedResponseText(res, MAX_JSON_VERSION_BYTES);
    if (!raw) return null;
    const data = JSON.parse(raw) as { version?: unknown };
    return typeof data?.version === 'string' ? extractStrictSemver(data.version) : null;
  }
  if (source.kind === 'github-release') {
    // Primary: zero-rate-limit HTTP 302 redirect on /releases/latest
    try {
      const webRes = await fetchFn(`https://github.com/${source.repoSlug}/releases/latest`, {
        redirect: 'manual',
        signal: buildFetchSignal(signal),
      });
      const location = webRes.headers.get('location') || '';
      await webRes.body?.cancel().catch(() => {});
      const tagMatch = /\/releases\/tag\/([^/?#]+)$/.exec(location);
      if (tagMatch?.[1]) {
        const semver = extractStrictSemver(decodeURIComponent(tagMatch[1]));
        if (semver) return semver;
      }
    } catch {
      if (signal?.aborted) return null;
      // fall through to GitHub REST API
    }
    if (signal?.aborted) return null;
    const apiRes = await fetchFn(`https://api.github.com/repos/${source.repoSlug}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': `llmpipe/${VERSION}` },
      signal: buildFetchSignal(signal),
    });
    if (!apiRes.ok) {
      await apiRes.body?.cancel().catch(() => {});
      return null;
    }
    const raw = await readBoundedResponseText(apiRes, MAX_JSON_VERSION_BYTES);
    if (!raw) return null;
    const data = JSON.parse(raw) as { tag_name?: unknown };
    return typeof data?.tag_name === 'string' ? extractStrictSemver(data.tag_name) : null;
  }
  return null;
}

async function fetchUpstreamLatestCliVersion(
  sources: UpstreamLatestSource[],
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<string | null> {
  for (const src of sources) {
    if (signal?.aborted) return null;
    try {
      const ver = await fetchLatestFromUpstreamSource(src, fetchFn, signal);
      if (ver) return ver;
    } catch {
      // try next fallback source
    }
  }
  return null;
}

function extractCompactOutputSummary(stdout: string, stderr: string): string | null {
  const pickLast = (s: string): string | null => {
    const lines = stripControlChars(s)
      .split(/\r\n|\r|\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return lines.length > 0 ? lines[lines.length - 1]!.slice(0, 140) : null;
  };
  return pickLast(stdout) ?? pickLast(stderr);
}

function parseCheckUpdateJson(raw: string): { latestVersion: string | null; updateAvailable: boolean | null } | null {
  const cleaned = stripControlChars(raw).trim();
  const candidates = [cleaned];
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(cleaned.slice(firstBrace, lastBrace + 1));
  }
  for (const text of candidates) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const rawLatest =
        typeof parsed.latestVersion === 'string'
          ? parsed.latestVersion
          : typeof parsed.latest === 'string'
            ? parsed.latest
            : typeof parsed.availableVersion === 'string'
              ? parsed.availableVersion
              : null;
      // R17 P2-10: Sanitize after JSON.parse so escaped `\u001b` cannot survive into terminal output
      const latest = rawLatest ? stripControlChars(rawLatest).trim().slice(0, 64) || null : null;
      const avail =
        typeof parsed.updateAvailable === 'boolean'
          ? parsed.updateAvailable
          : typeof parsed.hasUpdate === 'boolean'
            ? parsed.hasUpdate
            : typeof parsed.outdated === 'boolean'
              ? parsed.outdated
              : null;
      return { latestVersion: latest, updateAvailable: avail };
    } catch {
      // try next candidate
    }
  }
  return null;
}

/**
 * Spawn a CLI subprocess with closed stdin (`ignore`) and its own process group (`detached: true`)
 * so interactive prompts never hang and timeouts/Ctrl+C cleanly terminate the entire process tree.
 */
function runDetachedCliProcess(
  file: string,
  args: string[],
  opts: { cwd: string; timeout: number; env: NodeJS.ProcessEnv; maxBytes?: number; signal?: AbortSignal },
): Promise<{ stdout: string; stderr: string }> {
  const maxBytes = opts.maxBytes ?? 4 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const child = spawn(file, args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    trackChildProcess(child);

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;

    const appendChunk = (chunk: Buffer, target: 'out' | 'err') => {
      if (target === 'out') {
        if (stdoutBytes >= maxBytes) return;
        const slice = chunk.subarray(0, maxBytes - stdoutBytes);
        stdoutBytes += slice.length;
        stdout += slice.toString('utf8');
      } else {
        if (stderrBytes >= maxBytes) return;
        const slice = chunk.subarray(0, maxBytes - stderrBytes);
        stderrBytes += slice.length;
        stderr += slice.toString('utf8');
      }
    };

    child.stdout?.on('data', (c: Buffer) => appendChunk(c, 'out'));
    child.stderr?.on('data', (c: Buffer) => appendChunk(c, 'err'));

    let killTimer: NodeJS.Timeout | null = null;
    const terminateChild = (graceMs: number) => {
      if (child.pid) {
        killProcessGroup(child.pid, 'SIGTERM');
        killTimer = setTimeout(() => {
          if (child.pid) killProcessGroup(child.pid, 'SIGKILL');
        }, graceMs);
        killTimer.unref();
      }
    };
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateChild(3_000);
    }, opts.timeout);
    timeoutTimer.unref();

    const onAbort = () => {
      terminateChild(1_000);
      finish(new Error('aborted'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve({ stdout, stderr });
    };

    child.once('error', (err) => {
      if (killTimer) clearTimeout(killTimer);
      finish(err);
    });
    child.once('close', (code, sig) => {
      // R18 P2-6: Only cancel SIGKILL escalation once the child actually exits
      if (killTimer) clearTimeout(killTimer);
      if (timedOut) {
        const secs = Math.round(opts.timeout / 1000);
        finish(new Error(`timed out after ${secs}s; installation may be incomplete`));
        return;
      }
      if (code === 0) {
        finish(null);
        return;
      }
      const err = new Error(
        extractCompactOutputSummary(stderr, stdout) ||
          `exited with ${code !== null ? `code ${code}` : `signal ${sig ?? 'unknown'}`}`,
      ) as Error & { stdout?: string; stderr?: string; code?: number | null };
      err.stdout = stdout;
      err.stderr = stderr;
      err.code = code;
      finish(err);
    });
  });
}

function acquireBackendUpgradeLock(homeDir: string, backend: BackendId): () => void {
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(homeDir, `upgrade-${backend}.lock`);
  const nonce = crypto.randomBytes(8).toString('hex');
  const payload = JSON.stringify({ pid: process.pid, nonce });

  const tryCreate = () => {
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, `${payload}\n`);
    } finally {
      fs.closeSync(fd);
    }
  };

  try {
    tryCreate();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
    let stale = false;
    try {
      const stat = fs.statSync(lockPath);
      const raw = fs.readFileSync(lockPath, 'utf8').trim();
      // Fresh empty lock (<5s) may still be mid-write by another process: treat as occupied
      if (!raw) {
        stale = Date.now() - stat.mtimeMs > 5_000;
      } else {
        let pid = Number.NaN;
        try {
          const parsed = JSON.parse(raw) as { pid?: number };
          pid = typeof parsed.pid === 'number' ? parsed.pid : Number.NaN;
        } catch {
          pid = Number.parseInt(raw, 10);
        }
        if (!Number.isFinite(pid) || pid <= 0) {
          stale = true;
        } else {
          try {
            process.kill(pid, 0);
          } catch (killErr) {
            if ((killErr as NodeJS.ErrnoException)?.code === 'ESRCH') stale = true;
          }
        }
      }
    } catch {
      stale = false;
    }
    if (!stale) {
      throw new Error(`An upgrade for "${backend}" is already in progress (lock: ${lockPath}).`);
    }
    // Reclaim stale lock safely: unlink and re-attempt exclusive creation (never clobber a concurrent winner)
    try {
      fs.rmSync(lockPath, { force: true });
      tryCreate();
    } catch {
      throw new Error(`An upgrade for "${backend}" is already in progress (lock: ${lockPath}).`);
    }
  }

  return () => {
    try {
      const cur = fs.readFileSync(lockPath, 'utf8').trim();
      if (cur === payload) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch {
      // already gone
    }
  };
}

/**
 * Inspect installed version & resolved binary path for one backend CLI (Orca-style read-only check).
 */
export async function inspectBackendCliVersion(
  backend: BackendId,
  cfg: Pick<AppConfig, 'emptyCwd' | 'codexHome' | 'claudeConfigDir' | 'agyBin' | 'claudeBin' | 'codexBin' | 'grokBin' | 'opencodeBin'>,
  opts?: { checkLatest?: boolean; execOverride?: CliExecFn; fetchOverride?: typeof fetch; signal?: AbortSignal },
): Promise<BackendCliVersionInfo> {
  const spec = BACKEND_CLI_SPECS[backend];
  const binPath = getBackendBinPath(cfg, backend);
  if (!binPath) {
    return {
      backend,
      installed: false,
      binPath: null,
      resolvedPath: null,
      currentVersion: null,
      latestVersion: null,
      updateAvailable: null,
      upgradeCommand: spec.displayCommand,
    };
  }
  let resolvedPath = binPath;
  try {
    resolvedPath = fs.realpathSync(binPath);
  } catch {
    resolvedPath = binPath;
  }

  const execFn: CliExecFn =
    opts?.execOverride ??
    ((file, args, execOpts) => runDetachedCliProcess(file, args, { ...execOpts, maxBytes: 1024 * 1024 }));
  const fetchFn: typeof fetch = opts?.fetchOverride ?? fetch;

  const env = buildBackendCliEnv(cfg, backend, binPath);
  const cwd = fs.existsSync(cfg.emptyCwd) ? cfg.emptyCwd : os.tmpdir();
  let currentVersion: string | null = null;
  try {
    const out = await execFn(binPath, spec.versionArgs, { cwd, timeout: 10_000, env, signal: opts?.signal });
    currentVersion = parseFirstVersionLine(out.stdout) ?? parseFirstVersionLine(out.stderr);
  } catch {
    currentVersion = null;
  }

  let latestVersion: string | null = null;
  let updateAvailable: boolean | null = null;
  let checkStatus: 'ok' | 'failed' | undefined;
  if (opts?.checkLatest) {
    const currentSemver = extractStrictSemver(currentVersion);
    const upstreamSources = resolveUpstreamSources(backend, spec, cfg);
    if (opts.signal?.aborted) {
      checkStatus = 'failed';
    } else if (spec.checkArgs) {
      let parsed: { latestVersion: string | null; updateAvailable: boolean | null } | null = null;
      try {
        const checkOut = await execFn(binPath, spec.checkArgs, { cwd, timeout: 15_000, env, signal: opts?.signal });
        parsed = parseCheckUpdateJson(checkOut.stdout);
      } catch (err) {
        const errStdout =
          typeof (err as { stdout?: unknown })?.stdout === 'string' ? (err as { stdout: string }).stdout : '';
        parsed = errStdout ? parseCheckUpdateJson(errStdout) : null;
      }
      if (parsed) {
        const normalizedLatest = extractStrictSemver(parsed.latestVersion) ?? parsed.latestVersion;
        latestVersion = normalizedLatest;
        if (parsed.updateAvailable !== null) {
          updateAvailable = parsed.updateAvailable;
        } else if (currentSemver && normalizedLatest && extractStrictSemver(normalizedLatest)) {
          updateAvailable = compareSemver(normalizedLatest, currentSemver) > 0;
        } else {
          updateAvailable = null;
        }
        checkStatus = 'ok';
      } else {
        checkStatus = 'failed';
      }
    } else if (upstreamSources && upstreamSources.length > 0) {
      const latest = await fetchUpstreamLatestCliVersion(upstreamSources, fetchFn, opts?.signal);
      if (latest) {
        latestVersion = latest;
        updateAvailable = currentSemver ? compareSemver(latest, currentSemver) > 0 : null;
        checkStatus = 'ok';
      } else {
        checkStatus = 'failed';
      }
    } else {
      checkStatus = 'failed';
    }
  }

  return {
    backend,
    installed: true,
    binPath,
    resolvedPath,
    currentVersion,
    latestVersion,
    updateAvailable,
    ...(checkStatus ? { checkStatus } : {}),
    upgradeCommand: spec.displayCommand,
  };
}

export async function listBackendCliVersions(
  cfg: Pick<AppConfig, 'emptyCwd' | 'codexHome' | 'claudeConfigDir' | 'agyBin' | 'claudeBin' | 'codexBin' | 'grokBin' | 'opencodeBin'>,
  opts?: { checkLatest?: boolean; execOverride?: CliExecFn; fetchOverride?: typeof fetch; backends?: BackendId[]; signal?: AbortSignal },
): Promise<BackendCliVersionInfo[]> {
  const targets = opts?.backends ?? BACKEND_IDS;
  return Promise.all(targets.map((b) => inspectBackendCliVersion(b, cfg, opts)));
}

/**
 * Upgrade ONE selected backend CLI strictly via its official native update subcommand
 * (`agy update`, `claude update`, `codex update`, `grok update`, `opencode upgrade`).
 * Never guesses package managers or mutates binaries directly.
 */
export async function upgradeBackendCli(
  backend: BackendId,
  cfg: Pick<AppConfig, 'home' | 'emptyCwd' | 'codexHome' | 'claudeConfigDir' | 'agyBin' | 'claudeBin' | 'codexBin' | 'grokBin' | 'opencodeBin'>,
  opts?: { execOverride?: CliExecFn; log?: (msg: string) => void },
): Promise<BackendCliUpgradeResult> {
  const spec = BACKEND_CLI_SPECS[backend];
  const binPath = getBackendBinPath(cfg, backend);
  if (!binPath) {
    throw new Error(`Provider "${backend}" CLI is not installed on PATH.`);
  }

  const execFn: CliExecFn =
    opts?.execOverride ??
    ((file, args, execOpts) => runDetachedCliProcess(file, args, { ...execOpts, maxBytes: 4 * 1024 * 1024 }));

  const releaseLock = acquireBackendUpgradeLock(cfg.home, backend);
  try {
    const before = await inspectBackendCliVersion(backend, cfg, { execOverride: execFn });
    const env = buildBackendCliEnv(cfg, backend, binPath);
    const cwd = fs.existsSync(cfg.emptyCwd) ? cfg.emptyCwd : os.tmpdir();
    opts?.log?.(`Running \`${spec.displayCommand}\` (${binPath})...`);

    let stdout = '';
    let stderr = '';
    try {
      const res = await execFn(binPath, spec.upgradeArgs, { cwd, timeout: 180_000, env });
      stdout = res.stdout;
      stderr = res.stderr;
    } catch (err) {
      throw new Error(`\`${spec.displayCommand}\` failed: ${formatSingleLineError(err)}`);
    }

    const after = await inspectBackendCliVersion(backend, cfg, { execOverride: execFn });
    const outputSummary = extractCompactOutputSummary(stdout, stderr);
    const prev = before.currentVersion;
    const curr = after.currentVersion;

    if (prev && !curr) {
      throw new Error(
        `\`${spec.displayCommand}\` exited 0, but \`${backend} --version\` failed afterward (previous: ${prev}).`,
      );
    }

    const prevSemver = extractSemverToken(prev);
    const currSemver = extractSemverToken(curr);
    const versionChanged = Boolean(currSemver && prevSemver && currSemver !== prevSemver);
    const explicitlyUpToDate =
      !outputSummary ||
      /already\s+(?:up[- ]to[- ]date|installed|(?:(?:on|at|using|running)\s+(?:the\s+)?)?latest)|no\s+updates?\s+available|\bup[- ]to[- ]date\b/i.test(
        outputSummary,
      );

    let status: 'upgraded' | 'up-to-date' | 'unchanged';
    let message: string;
    if (versionChanged) {
      status = 'upgraded';
      message = `${backend}: ${prev} → ${curr}`;
    } else if (curr && explicitlyUpToDate) {
      status = 'up-to-date';
      message = outputSummary
        ? `${backend}: ${curr} (${outputSummary})`
        : `${backend}: already up to date (${curr})`;
    } else {
      status = 'unchanged';
      message = curr
        ? `${backend}: unchanged (${curr}${outputSummary ? ` — ${outputSummary}` : ''})`
        : `${backend}: completed \`${spec.displayCommand}\`${outputSummary ? ` (${outputSummary})` : ''}`;
    }

    return {
      backend,
      status,
      binPath,
      resolvedPath: after.resolvedPath ?? binPath,
      previousVersion: prev,
      currentVersion: curr,
      upgradeCommand: spec.displayCommand,
      outputSummary,
      message,
    };
  } finally {
    releaseLock();
  }
}
