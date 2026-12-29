import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AppConfig } from '../config.js';
import { sanitizeChildEnv } from '../runtime/process.js';
import type { TelemetryHub } from '../runtime/telemetry.js';
import { GatewayError, type ModelInfo } from '../types.js';
import { AcpAdapter } from './acp.js';

const execFileAsync = promisify(execFile);

/**
 * Parse `grok models` output, e.g.:
 *   Default model: grok-4.7
 *   Available models:
 *     * grok-4.7 (default)
 */
export function parseGrokModelsOutput(raw: string): ModelInfo[] {
  const out: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const m = /^\s*(?:[*•-]\s+|Default model:\s*)([a-zA-Z0-9][a-zA-Z0-9._:/-]*)/i.exec(line);
    if (!m) continue;
    const slug = m[1]!.trim();
    if (!slug || slug.toLowerCase() === 'available') continue;
    const id = slug.startsWith('grok/') ? slug : `grok/${slug}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, backend: 'grok', ownedBy: 'xai', modes: ['agent'] });
  }
  return out;
}

/**
 * Parse structured JSON returned by `grok usage --json`:
 * { status: "ok", plan: "Free", period: null, usedPercent: 2.0, resetsAt: "..." }
 */
export function parseGrokUsageJson(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.status === 'string' && parsed.status.toLowerCase() !== 'ok') return null;
    if (typeof parsed.usedPercent !== 'number' && !parsed.plan) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * xAI Grok Build ACP adapter (Coding Agent Only).
 * Thin driver profile over generic `AcpAdapter` driving `grok agent --no-leader stdio`.
 *
 * Security note (empirically verified on grok 2.0.31):
 * - `plan` mode strictly blocks shell commands and file writes (`read-only`).
 * - `default` (Agent) mode auto-executes shell/writes without ACP `session/request_permission` callbacks,
 *   so `workspace-write` / `default` are fail-closed unless caller explicitly opts into `yolo` (`LLMPIPE_ALLOW_YOLO=1`).
 */
export class GrokAdapter extends AcpAdapter {
  constructor(cfg: AppConfig, telemetry?: TelemetryHub) {
    super(
      cfg,
      {
        backend: 'grok',
        bin: cfg.grokBin,
        acpArgs: ['agent', '--no-leader', 'stdio'],
        skip: cfg.skipGrok,
        defaultModel: 'grok-4.7',
        useSetModeRpc: true,
        verifyLoadedSessionCwd: true,
        modelConfigId: 'model',
        stripBackendPrefix: true,
        validatePermissionMode: (mode) => {
          if (mode === 'workspace-write' || mode === 'default') {
            throw new GatewayError(
              403,
              'unsupported_permission_mode',
              'grok agent stdio executes shell/writes without per-tool ACP permission callbacks in Agent mode; use permission_mode="read-only" (plan) or explicitly enable YOLO (LLMPIPE_ALLOW_YOLO=1) with permission_mode="yolo".',
              false,
            );
          }
        },
        mapPermissionMode: (mode) => (mode === 'yolo' ? 'default' : 'plan'),
        note: 'Coding Agent (ACP) via `grok agent --no-leader stdio` (read-only=plan, yolo=Agent).',
        refreshMetadata: async (bin) => {
          const env = sanitizeChildEnv();
          const execOpts = { timeout: 15_000, cwd: cfg.emptyCwd, env };
          const [whoamiOut, modelsOut, usageOut] = await Promise.all([
            execFileAsync(bin, ['whoami'], execOpts).catch(() => null),
            execFileAsync(bin, ['models'], execOpts).catch(() => null),
            execFileAsync(bin, ['usage', '--json'], execOpts).catch(() => null),
          ]);
          const models = modelsOut?.stdout ? parseGrokModelsOutput(modelsOut.stdout) : [];
          const quota = usageOut?.stdout ? parseGrokUsageJson(usageOut.stdout) : null;
          const whoamiText = whoamiOut?.stdout || '';
          const whoamiLoggedIn =
            !/not\s+logged\s+in|unauthenticated|signed\s+out/i.test(whoamiText) && /logged\s+in/i.test(whoamiText);
          return {
            ...(models.length > 0 ? { models } : {}),
            ...(quota ? { quota } : {}),
            loggedIn: whoamiLoggedIn || Boolean(quota),
          };
        },
      },
      telemetry,
    );
  }
}
