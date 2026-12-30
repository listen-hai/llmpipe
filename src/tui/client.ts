import { spawnSync } from 'node:child_process';
import type { NormalizedBackendQuota, RequestLogEntry, TelemetrySummary } from '../runtime/telemetry.js';
import { BACKEND_IDS, type BackendId, type BackendStatus } from '../types.js';

export interface GatewayStatusSnapshot {
  version: string;
  home: string;
  host?: string;
  port?: number;
  default_model: string;
  allowed_workspaces: string[];
  allowed_workspaces_from_env?: boolean;
  allow_yolo: boolean;
  disabled_backends?: BackendId[];
  disabled_backends_from_env?: boolean;
  mcp_tool_prefix: string;
  agent_auth_required: boolean;
  summary: TelemetrySummary;
  quotas: Record<BackendId, NormalizedBackendQuota>;
  backends: Record<BackendId, BackendStatus>;
  backend_models?: Partial<Record<BackendId, string[]>>;
}

export interface AdvertisedModel {
  id: string;
  owned_by?: string;
  context_length?: number;
  llmpipe_modes?: string[];
}

function authHeaders(token?: string | null): Record<string, string> {
  const h: Record<string, string> = {};
  if (token) h.authorization = `Bearer ${token}`;
  return h;
}

export async function fetchGatewayModels(baseUrl: string, token?: string | null): Promise<AdvertisedModel[]> {
  const res = await fetch(`${baseUrl}/v1/models`, { headers: authHeaders(token) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = (await res.json()) as { data?: AdvertisedModel[] };
  return json.data ?? [];
}

export async function triggerQuotaRefresh(baseUrl: string, token?: string | null): Promise<void> {
  const res = await fetch(`${baseUrl}/status/refresh`, {
    method: 'POST',
    headers: authHeaders(token),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

export async function clearGatewayLogs(baseUrl: string, token?: string | null): Promise<void> {
  const res = await fetch(`${baseUrl}/v1/logs`, {
    method: 'DELETE',
    headers: authHeaders(token),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

export interface StatusUpdatePayload {
  backends: Record<BackendId, BackendStatus>;
  backend_models?: Partial<Record<BackendId, string[]>>;
  quotas: Record<BackendId, NormalizedBackendQuota>;
  summary: TelemetrySummary;
  allowed_workspaces?: string[];
  allowed_workspaces_from_env?: boolean;
  allow_yolo?: boolean;
  disabled_backends?: BackendId[];
  disabled_backends_from_env?: boolean;
}

const ALL_BACKENDS: BackendId[] = [...BACKEND_IDS];

function fillMissingBackends(
  raw: Partial<Record<BackendId, BackendStatus>> | undefined,
): Record<BackendId, BackendStatus> {
  const out = {} as Record<BackendId, BackendStatus>;
  for (const b of ALL_BACKENDS) {
    out[b] = raw?.[b] ?? {
      backend: b,
      installed: false,
      version: null,
      loggedIn: false,
      modeAEnabled: false,
      modeBEnabled: false,
      running: 0,
      suspended: 0,
      modelsCount: 0,
      quota: null,
    };
  }
  return out;
}

function fillMissingQuotas(
  raw: Partial<Record<BackendId, NormalizedBackendQuota>> | undefined,
): Record<BackendId, NormalizedBackendQuota> {
  const out = {} as Record<BackendId, NormalizedBackendQuota>;
  for (const b of ALL_BACKENDS) {
    out[b] = raw?.[b] ?? {
      backend: b,
      installed: false,
      loggedIn: false,
      updatedAt: null,
      windows: [],
    };
  }
  return out;
}

export interface EventStreamHandlers {
  onConnect: () => void;
  onDisconnect: (errMsg?: string) => void;
  onSnapshot: (status: GatewayStatusSnapshot, logs: RequestLogEntry[]) => void;
  onRequest: (entry: RequestLogEntry, summary: TelemetrySummary) => void;
  onLogsCleared?: (summary: TelemetrySummary) => void;
  onQuotaOrStatus: (update: StatusUpdatePayload) => void;
}

/**
 * Resilient auto-reconnecting SSE client for `GET /v1/events/stream`.
 */
export function startEventStream(
  baseUrl: string,
  token: string | null | undefined,
  handlers: EventStreamHandlers,
  signal: AbortSignal,
): void {
  const run = async () => {
    while (!signal.aborted) {
      try {
        const res = await fetch(`${baseUrl}/v1/events/stream`, {
          headers: { ...authHeaders(token), accept: 'text/event-stream' },
          signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`HTTP ${res.status}`);
        }
        handlers.onConnect();

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let currentEvent = 'message';
        let dataLines: string[] = [];

        const dispatch = () => {
          if (dataLines.length === 0) return;
          const raw = dataLines.join('\n');
          const ev = currentEvent;
          currentEvent = 'message';
          dataLines = [];
          try {
            const payload = JSON.parse(raw) as Record<string, unknown>;
            if (ev === 'snapshot') {
              const st = payload.status as GatewayStatusSnapshot;
              handlers.onSnapshot(
                {
                  ...st,
                  backends: fillMissingBackends(st?.backends),
                  quotas: fillMissingQuotas(st?.quotas),
                },
                (payload.logs as RequestLogEntry[]) ?? [],
              );
            } else if (ev === 'request') {
              handlers.onRequest(payload.entry as RequestLogEntry, payload.summary as TelemetrySummary);
            } else if (ev === 'logs_cleared') {
              handlers.onLogsCleared?.(payload.summary as TelemetrySummary);
            } else if (ev === 'quota' || ev === 'status') {
              handlers.onQuotaOrStatus({
                backends: fillMissingBackends(payload.backends as Partial<Record<BackendId, BackendStatus>>),
                ...(payload.backend_models && typeof payload.backend_models === 'object'
                  ? { backend_models: payload.backend_models as Partial<Record<BackendId, string[]>> }
                  : {}),
                quotas: fillMissingQuotas(payload.quotas as Partial<Record<BackendId, NormalizedBackendQuota>>),
                summary: payload.summary as TelemetrySummary,
                ...(Array.isArray(payload.allowed_workspaces)
                  ? { allowed_workspaces: payload.allowed_workspaces as string[] }
                  : {}),
                ...(typeof payload.allowed_workspaces_from_env === 'boolean'
                  ? { allowed_workspaces_from_env: payload.allowed_workspaces_from_env }
                  : {}),
                ...(typeof payload.allow_yolo === 'boolean' ? { allow_yolo: payload.allow_yolo } : {}),
                ...(Array.isArray(payload.disabled_backends)
                  ? { disabled_backends: payload.disabled_backends as BackendId[] }
                  : {}),
                ...(typeof payload.disabled_backends_from_env === 'boolean'
                  ? { disabled_backends_from_env: payload.disabled_backends_from_env }
                  : {}),
              });
            }
          } catch {
            // ignore malformed event
          }
        };

        while (!signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() ?? '';
          for (const line of lines) {
            if (line === '') {
              dispatch();
            } else if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
        }
        if (!signal.aborted) {
          handlers.onDisconnect('stream closed');
        }
      } catch (err) {
        if (signal.aborted) break;
        handlers.onDisconnect(err instanceof Error ? err.message : String(err));
      }

      if (signal.aborted) break;
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          clearTimeout(t);
          resolve();
        };
        const t = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, 2_000);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  };
  void run();
}

export function copyTextToClipboard(text: string): boolean {
  const candidates: Array<[string, string[]]> =
    process.platform === 'darwin'
      ? [['pbcopy', []]]
      : process.platform === 'win32'
        ? [['clip', []]]
        : [
            ['wl-copy', []],
            ['xclip', ['-selection', 'clipboard']],
            ['xsel', ['--clipboard', '--input']],
          ];

  for (const [cmd, args] of candidates) {
    const res = spawnSync(cmd, args, {
      input: text,
      encoding: 'utf8',
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: 2_000,
    });
    if (res.status === 0) return true;
  }
  return false;
}
