import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { z } from 'zod';
import { BACKEND_IDS, GatewayError, type BackendId } from './types.js';

declare const __LLMPIPE_BUILD_VERSION__: string | undefined;

export const VERSION = typeof __LLMPIPE_BUILD_VERSION__ === 'string' ? __LLMPIPE_BUILD_VERSION__ : '1.0.4';

const BackendIdInputSchema = z.preprocess(
  (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
  z.enum(BACKEND_IDS),
);

export const UserConfigSchema = z.object({
  port: z.number().int().min(1).max(65535).optional(),
  defaultModel: z.string().trim().min(1).optional(),
  allowedWorkspaces: z.array(z.string().trim().min(1)).optional(),
  allowYolo: z.boolean().optional(),
  disabledBackends: z.array(BackendIdInputSchema).optional(),
  mcpServerName: z.string().trim().min(1).max(16).optional(),
  claudeModeAEnabled: z.boolean().optional(),
});

export type UserConfig = z.infer<typeof UserConfigSchema>;

export interface AppConfig {
  home: string;
  configPath: string;
  hasConfigFile: boolean;
  port: number;
  host: '127.0.0.1';
  token: string | null;
  agentToken: string;
  defaultModel: string;
  maxConcurrentRunning: number;
  maxSuspendedClaude: number;
  maxSuspendedCodex: number;
  requestTimeoutMs: number;
  toolWaitTimeoutMs: number;
  idleSessionTtlMs: number;
  /** Optional explicit override (`CLAUDE_CONFIG_DIR` / `LLMPIPE_CLAUDE_CONFIG_DIR`); null uses default `~/.claude`. */
  claudeConfigDir: string | null;
  /** Codex home directory (`LLMPIPE_CODEX_HOME` / `CODEX_HOME`, defaults to `~/.codex`). */
  codexHome: string;
  emptyCwd: string;
  claudeBin: string | null;
  codexBin: string | null;
  agyBin: string | null;
  opencodeBin: string | null;
  grokBin: string | null;
  claudeModeAEnabled: boolean;
  skipClaude: boolean;
  skipCodex: boolean;
  skipAgy: boolean;
  skipOpencode: boolean;
  skipGrok: boolean;
  allowedWorkspaces: string[];
  allowYolo: boolean;
  disabledBackends: BackendId[];
  allowedWorkspacesFromEnv: boolean;
  allowYoloFromEnv: boolean;
  disabledBackendsFromEnv: boolean;
  mcpServerName: string;
}

export function normalizeDisabledBackends(
  list: readonly string[],
  opts?: { warnUnknown?: boolean },
): BackendId[] {
  const valid = new Set<string>(BACKEND_IDS);
  const out = new Set<BackendId>();
  const unknown: string[] = [];
  for (const item of list) {
    const lc = item.trim().toLowerCase();
    if (!lc) continue;
    if (valid.has(lc)) out.add(lc as BackendId);
    else unknown.push(item.trim());
  }
  if (opts?.warnUnknown && unknown.length > 0) {
    console.warn(
      `[config] Ignoring unknown provider name(s) in LLMPIPE_DISABLED_BACKENDS: ${unknown.join(', ')} (valid: ${BACKEND_IDS.join(', ')})`,
    );
  }
  return BACKEND_IDS.filter((b) => out.has(b));
}

export function isBackendDisabled(cfg: AppConfig, backend: BackendId): boolean {
  return cfg.disabledBackends.includes(backend);
}

export function backendDisabledError(backend: BackendId): GatewayError {
  return new GatewayError(
    403,
    'backend_disabled',
    `Provider "${backend}" is disabled (re-enable via \`llmpipe provider enable ${backend}\` or TUI [4] Manage).`,
    false,
  );
}

export function expandHome(raw: string, userHome = os.homedir()): string {
  if (raw === '~') return userHome;
  if (raw.startsWith('~/')) return path.join(userHome, raw.slice(2));
  return path.resolve(raw);
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseBoolOptional(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const lc = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(lc)) return true;
  if (['0', 'false', 'no', 'off'].includes(lc)) return false;
  return undefined;
}

function whichBinary(name: string, override?: string, userHome = os.homedir()): string | null {
  if (override && override.trim()) {
    const p = override.trim();
    return fs.existsSync(p) ? p : null;
  }
  try {
    const out = execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (out) return out;
  } catch {
    // fallback below
  }
  const extraCandidates = [
    ...(name === 'opencode' ? [path.join(userHome, '.opencode', 'bin', 'opencode')] : []),
    path.join(userHome, '.local', 'bin', name),
    path.join('/opt/homebrew/bin', name),
    path.join('/usr/local/bin', name),
  ];
  for (const candidate of extraCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Re-discover backend CLI binaries that were missing at startup (or removed from disk)
 * without clobbering existing valid paths or explicit env overrides.
 */
export function refreshDiscoveredBins(cfg: AppConfig, env: NodeJS.ProcessEnv = process.env): void {
  const userHome = env.HOME || os.homedir();
  const refreshOne = (current: string | null, name: string, override?: string): string | null => {
    if (current && fs.existsSync(current)) return current;
    return whichBinary(name, override, userHome);
  };
  if (!cfg.skipAgy) cfg.agyBin = refreshOne(cfg.agyBin, 'agy', env.LLMPIPE_AGY_BIN);
  if (!cfg.skipClaude) cfg.claudeBin = refreshOne(cfg.claudeBin, 'claude', env.LLMPIPE_CLAUDE_BIN);
  if (!cfg.skipCodex) cfg.codexBin = refreshOne(cfg.codexBin, 'codex', env.LLMPIPE_CODEX_BIN);
  if (!cfg.skipGrok) cfg.grokBin = refreshOne(cfg.grokBin, 'grok', env.LLMPIPE_GROK_BIN);
  if (!cfg.skipOpencode) cfg.opencodeBin = refreshOne(cfg.opencodeBin, 'opencode', env.LLMPIPE_OPENCODE_BIN);
}

export function isSameDir(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

/**
 * Load `~/.llmpipe/config.json` fail-closed: if the file exists and is malformed,
 * throw an actionable error instead of silently reverting security settings (P1-3).
 */
export function loadUserConfig(home: string): { config: UserConfig; exists: boolean } {
  const filePath = path.join(home, 'config.json');
  if (!fs.existsSync(filePath)) return { config: {}, exists: false };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Failed to parse ${filePath}: ${err instanceof Error ? err.message : String(err)}. Fix or remove the file to continue.`,
    );
  }
  const parsed = UserConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? issue.path.join('.') : 'root';
    throw new Error(`Invalid configuration in ${filePath} (${where}): ${issue?.message ?? 'schema mismatch'}`);
  }
  return { config: parsed.data, exists: true };
}

export function saveUserConfig(home: string, config: UserConfig): string {
  const validated = UserConfigSchema.parse(config);
  const filePath = path.join(home, 'config.json');
  writeAtomicFile(filePath, JSON.stringify(validated, null, 2) + '\n', 0o600);
  return filePath;
}

function loadOrCreateAgentToken(home: string): string {
  const tokenPath = path.join(home, 'agent-token');
  try {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing.length >= 16) return existing;
  } catch {
    // create below
  }
  const generated = crypto.randomBytes(24).toString('hex');
  writeAtomicFile(tokenPath, generated + '\n', 0o600);
  return generated;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const userHome = env.HOME || os.homedir();
  const home = expandHome(env.LLMPIPE_HOME?.trim() || path.join(userHome, '.llmpipe'), userHome);
  const emptyCwd = expandHome(env.LLMPIPE_CWD?.trim() || path.join(home, 'cwd'), userHome);
  const configPath = path.join(home, 'config.json');
  const { config: saved, exists: hasConfigFile } = loadUserConfig(home);

  const codexHome = expandHome(
    env.LLMPIPE_CODEX_HOME?.trim() || env.CODEX_HOME?.trim() || path.join(userHome, '.codex'),
    userHome,
  );
  const explicitClaudeDir = env.LLMPIPE_CLAUDE_CONFIG_DIR?.trim() || env.CLAUDE_CONFIG_DIR?.trim() || '';
  const claudeConfigDir = explicitClaudeDir ? expandHome(explicitClaudeDir, userHome) : null;

  const allowedWorkspacesFromEnv = env.LLMPIPE_ALLOWED_WORKSPACES !== undefined;
  const allowedWorkspaces = allowedWorkspacesFromEnv
    ? env.LLMPIPE_ALLOWED_WORKSPACES!.split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((p) => (p === '*' ? '*' : expandHome(p, userHome)))
    : (saved.allowedWorkspaces ?? [])
        .map((s) => s.trim())
        .filter(Boolean)
        .map((p) => (p === '*' ? '*' : expandHome(p, userHome)));

  const rawPort = parsePositiveInt(env.LLMPIPE_PORT, saved.port ?? 42069);
  const port = rawPort >= 1 && rawPort <= 65535 ? rawPort : 42069;
  const token = env.LLMPIPE_TOKEN?.trim() || null;

  const envYolo = parseBoolOptional(env.LLMPIPE_ALLOW_YOLO);
  const allowYoloFromEnv = envYolo !== undefined;
  const allowYolo = allowYoloFromEnv ? envYolo : (saved.allowYolo ?? false);

  const disabledBackendsFromEnv = env.LLMPIPE_DISABLED_BACKENDS !== undefined;
  const disabledBackends = disabledBackendsFromEnv
    ? normalizeDisabledBackends(env.LLMPIPE_DISABLED_BACKENDS!.split(','), { warnUnknown: true })
    : normalizeDisabledBackends(saved.disabledBackends ?? []);

  const rawMcpName = (env.LLMPIPE_MCP_SERVER_NAME?.trim() || saved.mcpServerName || 'llmpipe').replace(
    /[^A-Za-z0-9_-]/g,
    '_',
  );
  const mcpServerName = rawMcpName.slice(0, 16) || 'llmpipe';
  const agentToken = token ?? loadOrCreateAgentToken(home);

  const envDisableClaudeModeA = parseBoolOptional(env.LLMPIPE_DISABLE_CLAUDE_MODE_A);
  const claudeModeAEnabled =
    envDisableClaudeModeA !== undefined ? !envDisableClaudeModeA : (saved.claudeModeAEnabled ?? true);

  return {
    home,
    configPath,
    hasConfigFile,
    port,
    host: '127.0.0.1',
    token,
    agentToken,
    defaultModel: env.LLMPIPE_MODEL?.trim() || saved.defaultModel || 'codex/gpt-6.2-sol',
    maxConcurrentRunning: Math.min(parsePositiveInt(env.LLMPIPE_MAX_CONCURRENT, 4), 16),
    maxSuspendedClaude: Math.min(parsePositiveInt(env.LLMPIPE_MAX_SUSPENDED_CLAUDE, 6), 16),
    maxSuspendedCodex: Math.min(parsePositiveInt(env.LLMPIPE_MAX_SUSPENDED_CODEX, 16), 64),
    requestTimeoutMs: parsePositiveInt(env.LLMPIPE_TIMEOUT_SECS, 600) * 1000,
    toolWaitTimeoutMs: parsePositiveInt(env.LLMPIPE_TOOL_WAIT_SECS, 600) * 1000,
    idleSessionTtlMs: parsePositiveInt(env.LLMPIPE_IDLE_TTL_SECS, 900) * 1000,
    claudeConfigDir,
    codexHome,
    emptyCwd,
    claudeBin: whichBinary('claude', env.LLMPIPE_CLAUDE_BIN, userHome),
    codexBin: whichBinary('codex', env.LLMPIPE_CODEX_BIN, userHome),
    agyBin: whichBinary('agy', env.LLMPIPE_AGY_BIN, userHome),
    opencodeBin: whichBinary('opencode', env.LLMPIPE_OPENCODE_BIN, userHome),
    grokBin: whichBinary('grok', env.LLMPIPE_GROK_BIN, userHome),
    claudeModeAEnabled,
    skipClaude: parseBoolOptional(env.LLMPIPE_SKIP_CLAUDE) ?? false,
    skipCodex: parseBoolOptional(env.LLMPIPE_SKIP_CODEX) ?? false,
    skipAgy: parseBoolOptional(env.LLMPIPE_SKIP_AGY) ?? false,
    skipOpencode: parseBoolOptional(env.LLMPIPE_SKIP_OPENCODE) ?? false,
    skipGrok: parseBoolOptional(env.LLMPIPE_SKIP_GROK) ?? false,
    allowedWorkspaces,
    allowYolo,
    disabledBackends,
    allowedWorkspacesFromEnv,
    allowYoloFromEnv,
    disabledBackendsFromEnv,
    mcpServerName,
  };
}

const configStatCache = new WeakMap<AppConfig, string>();

/**
 * Hot-reload runtime policy (`allowedWorkspaces`, `allowYolo`, `disabledBackends`) from `~/.llmpipe/config.json`
 * when modified on disk (e.g. via `llmpipe workspace` / `llmpipe provider`), without restarting the gateway.
 * Env overrides remain sticky; malformed edits fail-closed (keeping last known-good policy).
 */
export function reloadRuntimePolicy(cfg: AppConfig): boolean {
  if (cfg.allowedWorkspacesFromEnv && cfg.allowYoloFromEnv && cfg.disabledBackendsFromEnv) return false;

  let statKey = 'missing';
  try {
    const st = fs.statSync(cfg.configPath);
    statKey = `${st.mtimeMs}:${st.ino}:${st.size}`;
  } catch {
    statKey = 'missing';
  }
  const prevKey = configStatCache.get(cfg);
  if (prevKey !== undefined && prevKey === statKey) return false;

  let loaded: { config: UserConfig; exists: boolean };
  try {
    loaded = loadUserConfig(cfg.home);
  } catch (err) {
    // Cache statKey even on failure so identical malformed files don't spam stderr on every request
    configStatCache.set(cfg, statKey);
    console.error(
      `[config] hot-reload skipped (keeping previous policy): ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }

  configStatCache.set(cfg, statKey);

  let changed = false;
  cfg.hasConfigFile = loaded.exists;

  if (!cfg.allowedWorkspacesFromEnv) {
    const nextWs = (loaded.config.allowedWorkspaces ?? [])
      .map((s) => s.trim())
      .filter(Boolean)
      .map((p) => (p === '*' ? '*' : expandHome(p)));
    if (JSON.stringify(nextWs) !== JSON.stringify(cfg.allowedWorkspaces)) {
      cfg.allowedWorkspaces = nextWs;
      changed = true;
    }
  }
  if (!cfg.allowYoloFromEnv) {
    const nextYolo = loaded.config.allowYolo ?? false;
    if (nextYolo !== cfg.allowYolo) {
      cfg.allowYolo = nextYolo;
      changed = true;
    }
  }
  if (!cfg.disabledBackendsFromEnv) {
    const nextDisabled = normalizeDisabledBackends(loaded.config.disabledBackends ?? []);
    if (JSON.stringify(nextDisabled) !== JSON.stringify(cfg.disabledBackends)) {
      cfg.disabledBackends = nextDisabled;
      changed = true;
    }
  }
  return changed;
}

export function ensureDirectories(cfg: AppConfig): void {
  for (const dir of [cfg.home, cfg.emptyCwd]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

export function writeAtomicFile(filePath: string, data: string | Buffer, mode = 0o600): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  fs.renameSync(tmp, filePath);
}
