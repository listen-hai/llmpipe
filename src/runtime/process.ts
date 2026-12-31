import type { ChildProcess } from 'node:child_process';

const trackedPids = new Set<number>();
let shutdownInstalled = false;
let activeSignalOwners = 0;

/**
 * Explicitly claim SIGINT/SIGTERM ownership (e.g. long-running HTTP server or active Ink TUI).
 * Prevents default CLI cleanup handlers from racing active commands while avoiding brittle
 * `process.listenerCount` checks (Ink's `signal-exit` leaves a listener after unmount).
 */
export function acquireSignalOwnership(): () => void {
  activeSignalOwners += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeSignalOwners = Math.max(0, activeSignalOwners - 1);
  };
}

export function hasActiveSignalOwner(): boolean {
  return activeSignalOwners > 0;
}

/**
 * Strip gateway secrets, provider API keys, and cloud routing overrides by default (P1-12).
 * `CLAUDE_CODE_OAUTH_TOKEN` is also stripped by default and explicitly passed ONLY to Claude.
 */
const STRIPPED_CHILD_ENV_KEYS = new Set([
  'LLMPIPE_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
]);

export function sanitizeChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (STRIPPED_CHILD_ENV_KEYS.has(k)) continue;
    out[k] = v;
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) {
      delete out[k];
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already exited
    }
  }
}

export function trackChildProcess(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  trackedPids.add(pid);
  child.once('exit', () => {
    trackedPids.delete(pid);
  });
  installShutdownHook();
}

export function killAllTrackedChildren(): void {
  for (const pid of [...trackedPids]) {
    killProcessGroup(pid, 'SIGKILL');
    trackedPids.delete(pid);
  }
}

function installShutdownHook(): void {
  if (shutdownInstalled) return;
  shutdownInstalled = true;
  process.once('exit', () => {
    killAllTrackedChildren();
  });
}
