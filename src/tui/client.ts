import { spawnSync } from 'node:child_process';
import type { RoutingConfig } from '../routing.js';
import type { NormalizedBackendQuota, RequestLogEntry, TelemetrySummary } from '../runtime/telemetry.js';
import type { BackendId, BackendStatus } from '../types.js';

export interface GatewayStatusSnapshot {
  version: string;
  home: string;
  host?: string;
  port?: number;
  default_model: string;
  allowed_workspaces: string[];
  allow_yolo: boolean;
  mcp_tool_prefix: string;
  agent_auth_required: boolean;
  summary: TelemetrySummary;
  quotas: Record<BackendId, NormalizedBackendQuota>;
  backends: Record<BackendId, BackendStatus>;
  routing: RoutingConfig;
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

export async function fetchGatewayStatus(baseUrl: string, token?: string | null): Promise<GatewayStatusSnapshot> {
  const res = await fetch(`${baseUrl}/status`, { headers: authHeaders(token) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as GatewayStatusSnapshot;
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

export interface EventStreamHandlers {
  onConnect: () => void;
  onDisconnect: (errMsg?: string) => void;
  onSnapshot: (status: GatewayStatusSnapshot, logs: RequestLogEntry[]) => void;
  onRequest: (entry: RequestLogEntry, summary: TelemetrySummary) => void;
  onLogsCleared?: (summary: TelemetrySummary) => void;
  onQuotaOrStatus: (
    backends: Record<BackendId, BackendStatus>,
    quotas: Record<BackendId, NormalizedBackendQuota>,
    summary: TelemetrySummary,
    routing?: RoutingConfig,
  ) => void;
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
              handlers.onSnapshot(
                payload.status as GatewayStatusSnapshot,
                (payload.logs as RequestLogEntry[]) ?? [],
              );
            } else if (ev === 'request') {
              handlers.onRequest(payload.entry as RequestLogEntry, payload.summary as TelemetrySummary);
            } else if (ev === 'logs_cleared') {
              handlers.onLogsCleared?.(payload.summary as TelemetrySummary);
            } else if (ev === 'quota' || ev === 'status') {
              handlers.onQuotaOrStatus(
                payload.backends as Record<BackendId, BackendStatus>,
                payload.quotas as Record<BackendId, NormalizedBackendQuota>,
                payload.summary as TelemetrySummary,
                payload.routing as RoutingConfig | undefined,
              );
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
