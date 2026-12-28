import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AppConfig } from '../config.js';
import { sanitizeChildEnv } from '../runtime/process.js';
import type { TelemetryHub } from '../runtime/telemetry.js';
import type { ModelInfo } from '../types.js';
import { AcpAdapter } from './acp.js';

const execFileAsync = promisify(execFile);

/**
 * Ask-by-default permission policy injected into `opencode acp` so llmpipe's
 * `session/request_permission` handler always enforces `read-only` / `workspace-write` / `yolo`
 * instead of OpenCode's upstream default `* -> allow` or untrusted project `opencode.json`.
 */
const READ_ONLY_ASK_REST_POLICY = {
  '*': 'ask',
  external_directory: 'ask',
  read: {
    '*': 'allow',
    '*.env': 'ask',
    '*.env.*': 'ask',
    '*.env.example': 'allow',
  },
  glob: 'allow',
  grep: 'allow',
  list: 'allow',
};

const OPENCODE_STRICT_PERMISSION_CONFIG = JSON.stringify({
  permission: READ_ONLY_ASK_REST_POLICY,
  agent: {
    build: { permission: READ_ONLY_ASK_REST_POLICY },
    plan: { permission: READ_ONLY_ASK_REST_POLICY },
  },
});

export function parseOpenCodeModelsOutput(raw: string): ModelInfo[] {
  const out: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const slug = line.trim();
    if (!slug || /\s/.test(slug) || !slug.includes('/')) continue;
    if (seen.has(slug)) continue;
    seen.add(slug);
    out.push({ id: slug, backend: 'opencode', ownedBy: 'opencode', modes: ['agent'] });
  }
  return out;
}

/**
 * OpenCode ACP adapter (Coding Agent Only).
 * Thin driver profile over generic `AcpAdapter` driving `opencode acp`.
 */
export class OpenCodeAdapter extends AcpAdapter {
  constructor(cfg: AppConfig, telemetry?: TelemetryHub) {
    super(
      cfg,
      {
        backend: 'opencode',
        bin: cfg.opencodeBin,
        acpArgs: ['acp'],
        skip: cfg.skipOpencode,
        defaultModel: 'opencode/big-pickle',
        modeConfigId: 'mode',
        modelConfigId: 'model',
        stripBackendPrefix: false,
        mapPermissionMode: (mode) => (mode === 'workspace-write' || mode === 'yolo' ? 'build' : 'plan'),
        envOverrides: () => ({
          OPENCODE_DISABLE_PROJECT_CONFIG: '1',
          OPENCODE_CONFIG_CONTENT: OPENCODE_STRICT_PERMISSION_CONFIG,
        }),
        note: 'Coding Agent (ACP) via `opencode acp` using configured OpenCode providers.',
        refreshMetadata: async (bin) => {
          const out = await execFileAsync(bin, ['models'], {
            timeout: 15_000,
            cwd: cfg.emptyCwd,
            env: sanitizeChildEnv(process.env, { OPENCODE_DISABLE_PROJECT_CONFIG: '1' }),
          }).catch(() => null);
          const models = out?.stdout ? parseOpenCodeModelsOutput(out.stdout) : [];
          return {
            ...(models.length > 0 ? { models } : {}),
            loggedIn: models.length > 0,
          };
        },
      },
      telemetry,
    );
  }
}
