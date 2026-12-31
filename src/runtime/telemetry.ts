import type { BackendId, BackendQuota, BackendStatus, NormalizedUsage, SessionMode } from '../types.js';
import { estimateUsageCostUsd } from './pricing.js';

export interface NormalizedQuotaWindow {
  name: string;
  remainingPercent: number | null;
  usedPercent: number | null;
  resetsAt?: string;
}

export interface NormalizedBackendQuota {
  backend: BackendId;
  installed: boolean;
  loggedIn: boolean;
  plan?: string;
  overage?: boolean;
  updatedAt: string | null;
  windows: NormalizedQuotaWindow[];
  raw?: Record<string, unknown> | null;
}

export interface RequestLogEntry {
  id: string;
  ts: string;
  api: 'chat' | 'responses' | 'mcp' | 'agent';
  backend: BackendId;
  model: string;
  sessionMode: SessionMode | 'agent' | 'pending';
  stream: boolean;
  status: number;
  state: 'running' | 'completed' | 'error';
  durationMs: number;
  promptTokens?: number;
  cachedTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  estimatedCostUsd?: number;
  finishReason?: string;
  error?: string;
}

export type TelemetryEvent =
  | { type: 'request'; entry: RequestLogEntry }
  | { type: 'quota'; backend: BackendId; updatedAt: string }
  | { type: 'status'; ts: string }
  | { type: 'logs_cleared'; ts: string };

export interface TelemetrySummary {
  startedAt: string;
  uptimeSec: number;
  totalRequests: number;
  inFlightRequests: number;
  errorRequests: number;
  liveOrCachedHits: number;
  totalPromptTokens: number;
  totalCachedTokens: number;
  totalCompletionTokens: number;
  totalEstimatedCostUsd: number;
}

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

function normalizeResetTime(val: unknown): string | undefined {
  if (typeof val === 'string' && val.trim()) return val.trim();
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    // Heuristic: < 1e12 is unix seconds, >= 1e12 is unix ms
    const ms = val < 1e12 ? val * 1000 : val;
    return new Date(ms).toISOString();
  }
  return undefined;
}

/** Convert Anthropic `utilization` (always a ratio 0..1+, e.g. 0.21 or 1.02) to 0..100%. */
function utilizationRatioToPct(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  return clampPct(val * 100);
}

/** Convert explicit percentage fields (`usedPercent` 0..100) without guessing ratio vs percent. */
function explicitPct(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  return clampPct(val);
}

function isResetExpired(resetsAt?: string): boolean {
  if (!resetsAt) return false;
  const ts = Date.parse(resetsAt);
  return Number.isFinite(ts) && ts <= Date.now();
}

function expireWindowIfElapsed(win: NormalizedQuotaWindow): NormalizedQuotaWindow {
  if (!isResetExpired(win.resetsAt)) return win;
  return { name: win.name, remainingPercent: null, usedPercent: null, resetsAt: win.resetsAt };
}

function mapClaudeRateLimitType(rawType: string): string {
  const lc = rawType.trim().toLowerCase();
  if (lc === 'five_hour' || lc === 'fivehour' || lc === '5h') return '5h';
  if (lc === 'seven_day' || lc === 'sevenday' || lc === 'weekly') return 'weekly';
  if (lc === 'seven_day_opus' || lc === 'sevendayopus') return 'weekly-opus';
  if (lc === 'seven_day_sonnet' || lc === 'sevendaysonnet') return 'weekly-sonnet';
  if (lc === 'seven_day_haiku' || lc === 'sevendayhaiku') return 'weekly-haiku';
  return lc.replace(/^seven_day_/, 'weekly-').replace(/_/g, '-');
}

export function normalizeCodexQuota(raw: Record<string, unknown> | null | undefined): {
  plan?: string;
  overage?: boolean;
  windows: NormalizedQuotaWindow[];
} {
  if (!raw || typeof raw !== 'object') return { windows: [] };
  const rl = (raw.rateLimits && typeof raw.rateLimits === 'object' ? raw.rateLimits : raw) as Record<string, unknown>;
  const plan = typeof rl.planType === 'string' ? rl.planType : undefined;
  const windows: NormalizedQuotaWindow[] = [];

  const parseWin = (obj: unknown, defaultName: string) => {
    if (!obj || typeof obj !== 'object') return;
    const w = obj as Record<string, unknown>;
    const used = explicitPct(w.usedPercent);
    const rem = used !== null ? clampPct(100 - used) : null;
    const mins = typeof w.windowDurationMins === 'number' ? w.windowDurationMins : undefined;
    let name = defaultName;
    if (mins && mins <= 360) name = `${Math.round(mins / 60)}h`;
    else if (mins && mins >= 10_000) name = 'weekly';
    windows.push(
      expireWindowIfElapsed({
        name,
        remainingPercent: rem,
        usedPercent: used,
        resetsAt: normalizeResetTime(w.resetsAt),
      }),
    );
  };

  parseWin(rl.primary, '5h');
  parseWin(rl.secondary, 'weekly');

  return { plan, windows };
}

export function normalizeClaudeQuota(
  raw: Record<string, unknown> | null | undefined,
  prevWindows?: Map<string, NormalizedQuotaWindow>,
): {
  plan?: string;
  overage?: boolean;
  windows: NormalizedQuotaWindow[];
} {
  const merged = new Map<string, NormalizedQuotaWindow>(prevWindows ? [...prevWindows.entries()] : []);
  if (!raw || typeof raw !== 'object') {
    return { windows: [...merged.values()].map(expireWindowIfElapsed) };
  }

  const overage = typeof raw.isUsingOverage === 'boolean' ? raw.isUsingOverage : undefined;
  const plan = typeof raw.rateLimitTier === 'string' ? raw.rateLimitTier : undefined;
  const isRejected = typeof raw.status === 'string' && raw.status.toLowerCase() === 'rejected';

  // P1-1: Merge `unifiedWindows` (newer Claude CLI emits allowed-state quotas under unifiedWindows)
  const unified =
    raw.unifiedWindows && typeof raw.unifiedWindows === 'object'
      ? (raw.unifiedWindows as Record<string, unknown>)
      : undefined;
  const combined: Record<string, unknown> = unified ? { ...raw, ...unified } : raw;

  // Shape 1: rate_limit_info with { rateLimitType, utilization, resetsAt, status }
  if (typeof combined.rateLimitType === 'string') {
    const name = mapClaudeRateLimitType(combined.rateLimitType);
    const used =
      combined.utilization !== undefined
        ? utilizationRatioToPct(combined.utilization)
        : combined.usedPercent !== undefined
          ? explicitPct(combined.usedPercent)
          : isRejected
            ? 100
            : null;
    if (used !== null) {
      merged.set(name, {
        name,
        usedPercent: used,
        remainingPercent: clampPct(100 - used),
        resetsAt: normalizeResetTime(combined.resetsAt),
      });
    }
  }

  // Shape 2: keyed sub-objects or numbers (five_hour, seven_day, seven_day_opus, seven_day_sonnet, ...)
  for (const [k, label] of [
    ['five_hour', '5h'],
    ['fiveHour', '5h'],
    ['seven_day', 'weekly'],
    ['sevenDay', 'weekly'],
    ['seven_day_opus', 'weekly-opus'],
    ['sevenDayOpus', 'weekly-opus'],
    ['seven_day_sonnet', 'weekly-sonnet'],
    ['sevenDaySonnet', 'weekly-sonnet'],
  ] as const) {
    const v = combined[k];
    if (typeof v === 'number') {
      const used = utilizationRatioToPct(v);
      if (used !== null) {
        merged.set(label, { name: label, usedPercent: used, remainingPercent: clampPct(100 - used) });
      }
    } else if (v && typeof v === 'object') {
      const obj = v as Record<string, unknown>;
      const objRejected = typeof obj.status === 'string' && obj.status.toLowerCase() === 'rejected';
      const used =
        obj.utilization !== undefined
          ? utilizationRatioToPct(obj.utilization)
          : obj.usedPercent !== undefined
            ? explicitPct(obj.usedPercent)
            : objRejected
              ? 100
              : null;
      if (used !== null) {
        merged.set(label, {
          name: label,
          usedPercent: used,
          remainingPercent: clampPct(100 - used),
          resetsAt: normalizeResetTime(obj.resetsAt ?? obj.resets_at),
        });
      }
    }
  }

  return { plan, overage, windows: [...merged.values()].map(expireWindowIfElapsed) };
}

export function normalizeAgyQuota(raw: Record<string, unknown> | null | undefined): {
  plan?: string;
  overage?: boolean;
  windows: NormalizedQuotaWindow[];
} {
  if (!raw || typeof raw !== 'object') return { windows: [] };
  const windows: NormalizedQuotaWindow[] = [];

  const readGroup = (groupObj: unknown, prefix: string) => {
    if (!groupObj || typeof groupObj !== 'object') return;
    const g = groupObj as Record<string, unknown>;
    if (typeof g.five_hour_remaining_percent === 'number') {
      const rem = clampPct(g.five_hour_remaining_percent);
      windows.push(
        expireWindowIfElapsed({
          name: `${prefix}5h`,
          remainingPercent: rem,
          usedPercent: clampPct(100 - rem),
          resetsAt: normalizeResetTime(g.five_hour_resets_at),
        }),
      );
    }
    if (typeof g.weekly_remaining_percent === 'number') {
      const rem = clampPct(g.weekly_remaining_percent);
      windows.push(
        expireWindowIfElapsed({
          name: `${prefix}weekly`,
          remainingPercent: rem,
          usedPercent: clampPct(100 - rem),
          resetsAt: normalizeResetTime(g.weekly_resets_at),
        }),
      );
    }
  };

  readGroup(raw.gemini, 'gemini-');
  readGroup(raw.claude_gpt, 'claude/gpt-');

  return { windows };
}

export function normalizeGrokQuota(raw: Record<string, unknown> | null | undefined): {
  plan?: string;
  overage?: boolean;
  windows: NormalizedQuotaWindow[];
} {
  if (!raw || typeof raw !== 'object') return { windows: [] };
  const plan = typeof raw.plan === 'string' && raw.plan.trim() ? raw.plan.trim() : undefined;
  const used = explicitPct(raw.usedPercent);
  const resetsAt = normalizeResetTime(raw.resetsAt);
  const windows: NormalizedQuotaWindow[] = [];
  if (used !== null) {
    // Round-10 P1-3: Never guess weekly vs 5h from remaining reset time; use explicit period or 'plan'
    const winName =
      typeof raw.period === 'string' && raw.period.trim() ? raw.period.trim().toLowerCase() : 'plan';
    windows.push(
      expireWindowIfElapsed({
        name: winName,
        usedPercent: used,
        remainingPercent: clampPct(100 - used),
        resetsAt,
      }),
    );
  }
  const payAsYouGo = raw.payAsYouGo as { mode?: string } | undefined;
  const overage = payAsYouGo?.mode === 'enabled' && used !== null && used >= 100 ? true : undefined;
  return { plan, overage, windows };
}

/**
 * Unified TelemetryHub:
 * - Normalizes heterogeneous provider quotas (Codex JSON-RPC, Claude SDK rate_limit_event, Agy CLI usage)
 * - Maintains a bounded metadata-only request log ring buffer (never stores prompt/response bodies)
 * - Broadcasts real-time domain events to SSE subscribers (TUI, external scripts, or Agent dashboards)
 */
export class TelemetryHub {
  private readonly startedAtMs = Date.now();
  private readonly startedAtIso = new Date(this.startedAtMs).toISOString();
  private readonly maxLogs: number;
  private readonly logs: RequestLogEntry[] = [];
  private readonly inFlight = new Map<string, RequestLogEntry>();
  private readonly claudeWindows = new Map<string, NormalizedQuotaWindow>();
  private readonly listeners = new Set<(ev: TelemetryEvent) => void>();

  private totalRequests = 0;
  private errorRequests = 0;
  private liveOrCachedHits = 0;
  private totalPromptTokens = 0;
  private totalCachedTokens = 0;
  private totalCompletionTokens = 0;
  private totalEstimatedCostUsd = 0;

  constructor(maxLogs = 500) {
    this.maxLogs = maxLogs;
  }

  subscribe(fn: (ev: TelemetryEvent) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private emit(ev: TelemetryEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  recordRequestStart(params: {
    id: string;
    api: RequestLogEntry['api'];
    backend: BackendId;
    model: string;
    stream: boolean;
  }): void {
    const entry: RequestLogEntry = {
      id: params.id,
      ts: new Date().toISOString(),
      api: params.api,
      backend: params.backend,
      model: params.model,
      sessionMode: 'pending',
      stream: params.stream,
      status: 0,
      state: 'running',
      durationMs: 0,
    };
    this.inFlight.set(params.id, entry);
    this.emit({ type: 'request', entry });
  }

  recordRequestFinish(params: {
    id: string;
    api: RequestLogEntry['api'];
    backend: BackendId;
    model: string;
    sessionMode: RequestLogEntry['sessionMode'];
    stream: boolean;
    status: number;
    durationMs: number;
    usage?: NormalizedUsage;
    finishReason?: string;
    error?: string;
  }): void {
    this.inFlight.delete(params.id);
    const isError = Boolean(params.error) || params.status >= 400;
    // R18 P2-2: Idempotent cache replays never invoke upstream, so never double-count tokens/spend
    const billedUsage = params.sessionMode === 'replayed' ? undefined : params.usage;
    const promptTokens = billedUsage?.prompt_tokens;
    const cachedTokens = billedUsage?.prompt_tokens_details?.cached_tokens;
    const completionTokens = billedUsage?.completion_tokens;
    const reasoningTokens = billedUsage?.completion_tokens_details?.reasoning_tokens;
    const estimatedCostUsd = estimateUsageCostUsd(params.backend, params.model, billedUsage);

    const entry: RequestLogEntry = {
      id: params.id,
      ts: new Date().toISOString(),
      api: params.api,
      backend: params.backend,
      model: params.model,
      sessionMode: params.sessionMode,
      stream: params.stream,
      status: params.status,
      state: isError ? 'error' : 'completed',
      durationMs: params.durationMs,
      ...(promptTokens !== undefined ? { promptTokens } : {}),
      ...(cachedTokens !== undefined ? { cachedTokens } : {}),
      ...(completionTokens !== undefined ? { completionTokens } : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
      ...(params.finishReason ? { finishReason: params.finishReason } : {}),
      ...(params.error ? { error: params.error } : {}),
    };

    this.totalRequests++;
    if (isError) this.errorRequests++;
    if (params.sessionMode === 'live' || params.sessionMode === 'ledger-resume' || params.sessionMode === 'replayed') {
      this.liveOrCachedHits++;
    }
    if (promptTokens) this.totalPromptTokens += promptTokens;
    if (cachedTokens) this.totalCachedTokens += cachedTokens;
    if (completionTokens) this.totalCompletionTokens += completionTokens;
    if (estimatedCostUsd) {
      this.totalEstimatedCostUsd = Math.round((this.totalEstimatedCostUsd + estimatedCostUsd) * 1_000_000) / 1_000_000;
    }

    this.logs.push(entry);
    if (this.logs.length > this.maxLogs) {
      this.logs.splice(0, this.logs.length - this.maxLogs);
    }
    this.emit({ type: 'request', entry });
  }

  notifyQuotaUpdated(backend: BackendId, raw?: Record<string, unknown>): void {
    if (backend === 'claude' && raw) {
      const norm = normalizeClaudeQuota(raw, this.claudeWindows);
      for (const w of norm.windows) {
        this.claudeWindows.set(w.name, w);
      }
    }
    this.emit({ type: 'quota', backend, updatedAt: new Date().toISOString() });
  }

  notifyStatusChanged(): void {
    this.emit({ type: 'status', ts: new Date().toISOString() });
  }

  getLogs(limit = 100): RequestLogEntry[] {
    const cap = Math.max(1, Math.min(limit, this.maxLogs));
    const finished = this.logs.slice(-cap);
    const active = [...this.inFlight.values()];
    return [...finished, ...active];
  }

  clearLogs(): void {
    this.logs.length = 0;
    this.emit({ type: 'logs_cleared', ts: new Date().toISOString() });
  }

  getSummary(): TelemetrySummary {
    return {
      startedAt: this.startedAtIso,
      uptimeSec: Math.floor((Date.now() - this.startedAtMs) / 1000),
      totalRequests: this.totalRequests,
      inFlightRequests: this.inFlight.size,
      errorRequests: this.errorRequests,
      liveOrCachedHits: this.liveOrCachedHits,
      totalPromptTokens: this.totalPromptTokens,
      totalCachedTokens: this.totalCachedTokens,
      totalCompletionTokens: this.totalCompletionTokens,
      totalEstimatedCostUsd: this.totalEstimatedCostUsd,
    };
  }

  buildNormalizedQuotas(statuses: Record<BackendId, BackendStatus>): Record<BackendId, NormalizedBackendQuota> {
    const normalizeOne = (backend: BackendId, st: BackendStatus): NormalizedBackendQuota => {
      const q: BackendQuota | null = st.quota;
      const raw = q?.raw ?? null;
      const parsed =
        backend === 'codex'
          ? normalizeCodexQuota(raw)
          : backend === 'claude'
            ? normalizeClaudeQuota(raw, this.claudeWindows)
            : backend === 'agy'
              ? normalizeAgyQuota(raw)
              : backend === 'grok'
                ? normalizeGrokQuota(raw)
                : { windows: [] };
      return {
        backend,
        installed: st.installed,
        loggedIn: st.loggedIn,
        ...(parsed.plan ? { plan: parsed.plan } : {}),
        ...(parsed.overage !== undefined ? { overage: parsed.overage } : {}),
        updatedAt: q?.updatedAt ?? null,
        windows: parsed.windows,
        raw,
      };
    };

    return {
      agy: normalizeOne('agy', statuses.agy),
      claude: normalizeOne('claude', statuses.claude),
      codex: normalizeOne('codex', statuses.codex),
      grok: normalizeOne('grok', statuses.grok),
      opencode: normalizeOne('opencode', statuses.opencode),
    };
  }
}
