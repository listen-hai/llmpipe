import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  expandHome,
  loadUserConfig,
  saveUserConfig,
  writeAtomicFile,
  type AppConfig,
  type UserConfig,
} from '../config.js';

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
  const here = path.dirname(fileURLToPath(import.meta.url));
  const distCli = path.resolve(here, '..', 'cli.js');
  try {
    return fs.realpathSync(distCli);
  } catch {
    return distCli;
  }
}

function buildServicePathEnv(userHome: string): string {
  const parts = [
    path.dirname(resolveStableNodeBin()),
    path.dirname(process.execPath),
    path.join(userHome, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    ...(process.env.PATH ? process.env.PATH.split(path.delimiter) : []),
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

  const cliScript = resolveCliEntrypoint();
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
      return {
        ok: true,
        servicePath,
        startedNow: true,
        message: `Autostart enabled & started (${servicePath})`,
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
  return {
    ok: true,
    servicePath,
    startedNow: shouldLoadNow,
    portBusy,
    message: shouldLoadNow
      ? `Autostart enabled & started (${servicePath})`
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

/** Match only node/bun processes actually executing llmpipe's CLI script (never editors/tail). */
export function stopRunningGatewayProcesses(llmpipeHome: string, localBin: string): number[] {
  const appCli = path.join(llmpipeHome, 'app', 'dist', 'cli.js');
  const res = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 3_000 });
  if (res.status !== 0 || !res.stdout) return [];
  const stopped: number[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number.parseInt(m[1]!, 10);
    const cmd = m[2]!;
    if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid || pid === process.ppid) continue;
    const tokens = cmd.split(/\s+/);
    const exe = path.basename(tokens[0] || '');
    const isJsRuntime = exe === 'node' || exe === 'bun';
    const matchesApp = isJsRuntime && tokens.some((tok) => tok === appCli || tok === localBin);
    const matchesDirect = tokens[0] === localBin;
    if (!matchesApp && !matchesDirect) continue;
    try {
      process.kill(pid, 'SIGTERM');
      stopped.push(pid);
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

  // 5. P1-4: Verify `app` is actually llmpipe before recursive delete; remove only llmpipe-owned entries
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
  for (const file of ['config.json', 'routing.json', 'agent-token', 'gateway.log']) {
    const target = path.join(llmpipeHome, file);
    if (fs.existsSync(target)) {
      fs.rmSync(target, { force: true });
      log(`✓ Removed ${target}`);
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
