import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AppConfig } from '../config.js';
import { sanitizeChildEnv } from '../runtime/process.js';
import type { TelemetryHub } from '../runtime/telemetry.js';
import type { ModelInfo } from '../types.js';
import { AcpAdapter } from './acp.js';

const execFileAsync = promisify(execFile);

export function parseAgyModelsOutput(raw: string): ModelInfo[] {
  const out: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.includes('\t')) continue;
    const slug = (line.trim().split('\t')[0] || '').trim();
    if (!slug || /\s/.test(slug)) continue;
    const id = slug.startsWith('agy/') ? slug : `agy/${slug}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, backend: 'agy', ownedBy: 'google-antigravity', modes: ['agent'] });
  }
  return out;
}

export function parseAgyUsageOutput(raw: string): Record<string, unknown> | null {
  const gemini: Record<string, unknown> = {};
  const claudeGpt: Record<string, unknown> = {};
  for (const line of raw.split(/\r?\n/)) {
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const group = cols[0]!.toLowerCase();
    const win = cols[1]!.toLowerCase();
    const val = cols[2]!;
    const reset = cols[3] || '';
    const target = group.includes('gemini')
      ? gemini
      : group.includes('claude') || group.includes('gpt')
        ? claudeGpt
        : null;
    if (!target) continue;
    const prefix = win.includes('five hour') || win.includes('5h') ? 'five_hour' : win.includes('weekly') ? 'weekly' : null;
    if (!prefix) continue;
    const pct = val.endsWith('%') ? Number.parseFloat(val.slice(0, -1)) : Number.NaN;
    target[`${prefix}_remaining_percent`] = Number.isFinite(pct) ? pct : null;
    if (reset) target[`${prefix}_resets_at`] = reset;
  }
  const root: Record<string, unknown> = {};
  if (Object.keys(gemini).length > 0) root.gemini = gemini;
  if (Object.keys(claudeGpt).length > 0) root.claude_gpt = claudeGpt;
  return Object.keys(root).length > 0 ? root : null;
}

/**
 * Antigravity ACP adapter (Mode B — Native Agent Only).
 * Thin driver profile over generic `AcpAdapter` driving `agy acp`.
 */
export class AgyAdapter extends AcpAdapter {
  constructor(cfg: AppConfig, telemetry?: TelemetryHub) {
    super(
      cfg,
      {
        backend: 'agy',
        bin: cfg.agyBin,
        acpArgs: ['acp'],
        skip: cfg.skipAgy,
        defaultModel: 'gemini-4-neon',
        modeConfigId: 'mode',
        modelConfigId: 'model',
        effortConfigId: 'thought_level',
        mapPermissionMode: (mode) =>
          mode === 'yolo' ? 'auto' : mode === 'workspace-write' ? 'accept-edits' : 'plan',
        note: 'Mode B (Native ACP Agent) only; uses user Antigravity login via `agy acp`.',
        refreshMetadata: async (bin) => {
          const env = sanitizeChildEnv();
          const [modelsOut, usageOut] = await Promise.all([
            execFileAsync(bin, ['models'], { timeout: 15_000, env }).catch(() => null),
            execFileAsync(bin, ['usage'], { timeout: 15_000, env }).catch(() => null),
          ]);
          const models = modelsOut?.stdout ? parseAgyModelsOutput(modelsOut.stdout) : [];
          const quota = usageOut?.stdout ? parseAgyUsageOutput(usageOut.stdout) : null;
          return {
            ...(models.length > 0 ? { models } : {}),
            ...(quota ? { quota } : {}),
            loggedIn: models.length > 0 || Boolean(quota),
          };
        },
      },
      telemetry,
    );
  }
}
