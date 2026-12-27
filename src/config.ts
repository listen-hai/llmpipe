import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { z } from 'zod';

export const UserConfigSchema = z.object({
  port: z.number().int().min(1).max(65535).optional(),
  defaultModel: z.string().min(1).optional(),
  allowedWorkspaces: z.array(z.string()).optional(),
  allowYolo: z.boolean().optional(),
  mcpServerName: z.string().min(1).max(16).optional(),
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
  claudeModeAEnabled: boolean;
  skipClaude: boolean;
  skipCodex: boolean;
  skipAgy: boolean;
  allowedWorkspaces: string[];
  allowYolo: boolean;
  mcpServerName: string;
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

function parseBool(raw: string | undefined, fallback = false): boolean {
  if (raw === undefined) return fallback;
  const lc = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(lc)) return true;
  if (['0', 'false', 'no', 'off'].includes(lc)) return false;
  return fallback;
}

function whichBinary(name: string, override?: string): string | null {
  if (override && override.trim()) {
    const p = override.trim();
    return fs.existsSync(p) ? p : null;
  }
  try {
    const out = execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function isSameDir(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

export function loadUserConfig(home: string): { config: UserConfig; exists: boolean } {
  const filePath = path.join(home, 'config.json');
  if (!fs.existsSync(filePath)) return { config: {}, exists: false };
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return { config: UserConfigSchema.parse(raw), exists: true };
  } catch {
    return { config: {}, exists: true };
  }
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

  const allowedWorkspaces =
    env.LLMPIPE_ALLOWED_WORKSPACES !== undefined
      ? env.LLMPIPE_ALLOWED_WORKSPACES.split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((p) => (p === '*' ? '*' : expandHome(p, userHome)))
      : (saved.allowedWorkspaces ?? []).map((p) => (p === '*' ? '*' : expandHome(p, userHome)));

  const rawPort = parsePositiveInt(env.LLMPIPE_PORT, saved.port ?? 42069);
  const port = rawPort >= 1 && rawPort <= 65535 ? rawPort : 42069;
  const token = env.LLMPIPE_TOKEN?.trim() || null;
  const allowYolo =
    env.LLMPIPE_ALLOW_YOLO !== undefined ? parseBool(env.LLMPIPE_ALLOW_YOLO, false) : (saved.allowYolo ?? false);
  const rawMcpName = (env.LLMPIPE_MCP_SERVER_NAME?.trim() || saved.mcpServerName || 'llmpipe').replace(
    /[^A-Za-z0-9_-]/g,
    '_',
  );
  const mcpServerName = rawMcpName.slice(0, 16) || 'llmpipe';
  const agentToken = token ?? loadOrCreateAgentToken(home);
  const claudeModeAEnabled =
    env.LLMPIPE_DISABLE_CLAUDE_MODE_A !== undefined
      ? !parseBool(env.LLMPIPE_DISABLE_CLAUDE_MODE_A, false)
      : (saved.claudeModeAEnabled ?? true);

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
    claudeBin: whichBinary('claude', env.LLMPIPE_CLAUDE_BIN),
    codexBin: whichBinary('codex', env.LLMPIPE_CODEX_BIN),
    agyBin: whichBinary('agy', env.LLMPIPE_AGY_BIN),
    claudeModeAEnabled,
    skipClaude: parseBool(env.LLMPIPE_SKIP_CLAUDE, false),
    skipCodex: parseBool(env.LLMPIPE_SKIP_CODEX, false),
    skipAgy: parseBool(env.LLMPIPE_SKIP_AGY, false),
    allowedWorkspaces,
    allowYolo,
    mcpServerName,
  };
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
