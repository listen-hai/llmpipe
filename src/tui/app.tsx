import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, render, Text, useApp, useInput, useWindowSize } from 'ink';
import type { NormalizedBackendQuota, NormalizedQuotaWindow, RequestLogEntry } from '../runtime/telemetry.js';
import type { BackendId } from '../types.js';
import {
  clearGatewayLogs,
  copyTextToClipboard,
  fetchGatewayModels,
  startEventStream,
  triggerQuotaRefresh,
  type AdvertisedModel,
  type GatewayStatusSnapshot,
} from './client.js';
import { detectInitialLang, TUI_STRINGS, type TuiStrings, type UiLang } from './i18n.js';
import { createMouseAwareStdin, type TuiMouseEvent } from './mouse.js';

export interface TuiLaunchOptions {
  baseUrl: string;
  token?: string | null;
  agentToken?: string | null;
  ownsServer?: boolean;
}

interface MouseEventBus {
  subscribe: (fn: (ev: TuiMouseEvent) => void) => () => void;
  emit: (ev: TuiMouseEvent) => void;
}

function createMouseEventBus(): MouseEventBus {
  const listeners = new Set<(ev: TuiMouseEvent) => void>();
  return {
    subscribe: (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    emit: (ev) => {
      for (const fn of listeners) fn(ev);
    },
  };
}

type TabId = 'monitor' | 'models' | 'connect';
type FilterId = 'all' | 'codex' | 'claude' | 'agy' | 'opencode' | 'error';
const FILTERS: FilterId[] = ['all', 'codex', 'claude', 'agy', 'opencode', 'error'];
const BACKENDS: BackendId[] = ['codex', 'claude', 'agy', 'opencode'];

/** Visual column width accounting for double-width CJK characters. */
function displayWidth(str: string): number {
  let w = 0;
  for (const ch of str) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      w += 2;
    } else {
      w += 1;
    }
  }
  return w;
}

function formatUptime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatDuration(ms: number): string {
  if (ms <= 0) return '...';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatTokens(n?: number): string {
  if (n === undefined || n === null) return '-';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function formatCostUsd(usd?: number, detailed = false): string {
  if (usd === undefined || usd === null || !Number.isFinite(usd)) return '-';
  if (usd <= 0) return '$0.00';
  if (detailed) {
    if (usd < 0.01) return `~$${usd.toFixed(4)}`;
    return `~$${usd.toFixed(3)}`;
  }
  if (usd < 0.005) return '<$0.01';
  return `~$${usd.toFixed(2)}`;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 19);
  return d.toTimeString().slice(0, 8);
}

function formatResetCountdown(resetsAt?: string): string {
  if (!resetsAt) return '';
  const ts = Date.parse(resetsAt);
  if (Number.isNaN(ts)) return '';
  const diffMin = Math.max(0, Math.round((ts - Date.now()) / 60_000));
  if (diffMin < 60) return `${diffMin}m`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  if (h < 24) return `${h}h${m > 0 ? `${m}m` : ''}`;
  const d = Math.floor(h / 24);
  return `${d}d${h % 24}h`;
}

function quotaBar(rem: number | null, width = 10): { bar: string; color: 'green' | 'yellow' | 'red' | 'gray' } {
  if (rem === null) {
    return { bar: '░'.repeat(width), color: 'gray' };
  }
  const filled = Math.max(0, Math.min(width, Math.round((rem / 100) * width)));
  const color = rem >= 50 ? 'green' : rem >= 20 ? 'yellow' : 'red';
  return { bar: '█'.repeat(filled) + '░'.repeat(width - filled), color };
}

function QuotaWindowChip({ win }: { win: NormalizedQuotaWindow }) {
  const { bar, color } = quotaBar(win.remainingPercent, 10);
  const pct = win.remainingPercent === null ? 'n/a' : `${Math.round(win.remainingPercent)}%`;
  const rst = formatResetCountdown(win.resetsAt);
  return (
    <Box marginRight={2}>
      <Text dimColor>{win.name} </Text>
      <Text color={color}>[{bar}]</Text>
      <Text bold color={color}>
        {' '}
        {pct.padStart(4)}
      </Text>
      {rst ? <Text dimColor> ({rst})</Text> : null}
    </Box>
  );
}

function BackendRow({
  backend,
  snapshot,
  quota,
  t,
}: {
  backend: BackendId;
  snapshot: GatewayStatusSnapshot;
  quota: NormalizedBackendQuota;
  t: TuiStrings;
}) {
  const st = snapshot.backends[backend];
  const dot = !st.installed ? '✕' : st.loggedIn ? '●' : '○';
  const dotColor = !st.installed ? 'red' : st.loggedIn ? 'green' : 'yellow';
  const accessLabel =
    st.modeAEnabled && st.modeBEnabled
      ? t.accessApiAgent
      : st.modeBEnabled
        ? t.accessAgentOnly
        : st.modeAEnabled
          ? t.accessApiOnly
          : t.accessOff;
  const versionShort = (st.version || '')
    .replace(/^codex-cli\s+/i, 'v')
    .replace(/\s*\(.*\)$/, '')
    .slice(0, 12);

  return (
    <Box flexDirection="row" flexWrap="nowrap">
      <Box width={12} flexShrink={0}>
        <Text color={dotColor}>{dot} </Text>
        <Text bold>{backend.padEnd(8)}</Text>
      </Box>
      <Box width={13} flexShrink={0}>
        <Text dimColor>{(versionShort || (st.installed ? 'installed' : 'missing')).padEnd(12)}</Text>
      </Box>
      <Box width={11} flexShrink={0}>
        <Text color={accessLabel === t.accessOff ? 'red' : 'cyan'}>{accessLabel}</Text>
      </Box>
      <Box width={14} flexShrink={0}>
        <Text dimColor>
          run:{st.running} sus:{st.suspended}
        </Text>
      </Box>
      <Box flexGrow={1} flexDirection="row" flexWrap="nowrap" overflow="hidden">
        {quota.windows.length > 0 ? (
          quota.windows.slice(0, 4).map((w) => <QuotaWindowChip key={w.name} win={w} />)
        ) : (
          <Text dimColor wrap="truncate-end">
            {st.loggedIn
              ? backend === 'opencode'
                ? t.modelsViaAcp(st.modelsCount)
                : t.noQuotaYet
              : st.note || t.notLoggedIn}
          </Text>
        )}
        {quota.overage ? (
          <Text color="red" bold>
            [OVERAGE]
          </Text>
        ) : null}
      </Box>
    </Box>
  );
}

function maskSecret(secret: string): string {
  if (secret.length <= 12) return '••••••••';
  return `${secret.slice(0, 4)}••••••${secret.slice(-2)}`;
}

function buildEndpointTable(t: TuiStrings) {
  return [
    { method: 'POST', path: '/v1/chat/completions', access: t.accessModelApi, supports: t.endpointSupports.chat },
    { method: 'POST', path: '/v1/responses', access: t.accessModelApi, supports: t.endpointSupports.responses },
    { method: 'GET ', path: '/v1/models', access: t.accessModelApi, supports: t.endpointSupports.models },
    { method: 'POST', path: '/mcp', access: t.accessCodingAgent, supports: t.endpointSupports.mcp },
    { method: 'POST', path: '/v1/agents/run', access: t.accessCodingAgent, supports: t.endpointSupports.agentsRun },
    { method: 'GET ', path: '/v1/quotas', access: t.accessMonitor, supports: t.endpointSupports.quotas },
    { method: 'GET ', path: '/v1/logs', access: t.accessMonitor, supports: t.endpointSupports.logs },
    { method: 'GET ', path: '/v1/events/stream', access: t.accessMonitor, supports: t.endpointSupports.events },
  ];
}

function GatewayDashboard({
  baseUrl,
  token,
  agentToken,
  ownsServer,
  mouseBus,
}: TuiLaunchOptions & { mouseBus: MouseEventBus }) {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const [lang, setLang] = useState<UiLang>(() => detectInitialLang());
  const [tab, setTab] = useState<TabId>('monitor');
  const [connected, setConnected] = useState(false);
  const [connError, setConnError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<GatewayStatusSnapshot | null>(null);
  const [models, setModels] = useState<AdvertisedModel[]>([]);
  const [logs, setLogs] = useState<RequestLogEntry[]>([]);
  const [filterIdx, setFilterIdx] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showDetail, setShowDetail] = useState(false);
  const [revealSecret, setRevealSecret] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const t = TUI_STRINGS[lang];
  const endpointTable = useMemo(() => buildEndpointTable(t), [t]);

  const showToast = (msg: string) => {
    setToast(msg);
  };

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3_000);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 1_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    startEventStream(
      baseUrl,
      token,
      {
        onConnect: () => {
          setConnected(true);
          setConnError(null);
          void fetchGatewayModels(baseUrl, token)
            .then(setModels)
            .catch(() => {});
        },
        onDisconnect: (msg) => {
          setConnected(false);
          setConnError(msg || 'disconnected');
        },
        onSnapshot: (st, initialLogs) => {
          setSnapshot(st);
          setLogs(initialLogs);
        },
        onRequest: (entry, summary) => {
          setSnapshot((prev) => (prev ? { ...prev, summary } : prev));
          setLogs((prev) => {
            const next = prev.filter((item) => item.id !== entry.id);
            next.push(entry);
            return next.slice(-500);
          });
        },
        onLogsCleared: (summary) => {
          setSnapshot((prev) => (prev ? { ...prev, summary } : prev));
          setLogs((prev) => prev.filter((item) => item.state === 'running'));
        },
        onQuotaOrStatus: (update) => {
          setSnapshot((prev) =>
            prev
              ? {
                  ...prev,
                  backends: update.backends,
                  quotas: update.quotas,
                  summary: update.summary,
                  ...(update.allowed_workspaces !== undefined
                    ? { allowed_workspaces: update.allowed_workspaces }
                    : {}),
                  ...(update.allow_yolo !== undefined ? { allow_yolo: update.allow_yolo } : {}),
                }
              : prev,
          );
        },
      },
      ac.signal,
    );
    return () => ac.abort();
  }, [baseUrl, token]);

  const activeFilter = FILTERS[filterIdx]!;

  const visibleLogs = useMemo(() => {
    const rev = [...logs].reverse();
    if (activeFilter === 'all') return rev;
    if (activeFilter === 'error') return rev.filter((l) => l.state === 'error' || l.status >= 400);
    return rev.filter((l) => l.backend === activeFilter);
  }, [logs, activeFilter]);

  const resolvedIdx = useMemo(() => {
    if (visibleLogs.length === 0) return 0;
    if (!selectedId) return 0;
    const found = visibleLogs.findIndex((l) => l.id === selectedId);
    return found === -1 ? 0 : found;
  }, [visibleLogs, selectedId]);
  const selectedEntry = visibleLogs[resolvedIdx] ?? null;

  const maskedToken = token ? (revealSecret ? token : maskSecret(token)) : '(none)';
  const effectiveAgentToken = token || agentToken || null;
  const maskedAgentToken = effectiveAgentToken
    ? revealSecret
      ? effectiveAgentToken
      : maskSecret(effectiveAgentToken)
    : '~/.llmpipe/agent-token';

  const toggleLanguage = () => {
    setLang((prev) => {
      const next: UiLang = prev === 'en' ? 'zh' : 'en';
      showToast(TUI_STRINGS[next].toastLangSwitched);
      return next;
    });
  };

  useInput((input, key) => {
    if (input === 'q' || (key.ctrl && input === 'c')) {
      exit();
      return;
    }
    if (input === 'l') {
      toggleLanguage();
      return;
    }
    if (input === '1') {
      setTab('monitor');
      return;
    }
    if (input === '2') {
      setTab('models');
      void fetchGatewayModels(baseUrl, token)
        .then(setModels)
        .catch(() => {});
      return;
    }
    if (input === '3') {
      setTab('connect');
      return;
    }
    if (input === 'r') {
      showToast(t.toastRefreshing);
      void triggerQuotaRefresh(baseUrl, token)
        .then(() => fetchGatewayModels(baseUrl, token).then(setModels))
        .then(() => showToast(t.toastRefreshed))
        .catch((err) => showToast(t.toastRefreshFailed(err instanceof Error ? err.message : String(err))));
      return;
    }

    if (tab === 'monitor') {
      if (key.upArrow || input === 'k') {
        const nextIdx = Math.max(0, resolvedIdx - 1);
        setSelectedId(visibleLogs[nextIdx]?.id ?? null);
      } else if (key.downArrow || input === 'j') {
        const nextIdx = Math.min(Math.max(0, visibleLogs.length - 1), resolvedIdx + 1);
        setSelectedId(visibleLogs[nextIdx]?.id ?? null);
      } else if (key.return) {
        setShowDetail((v) => !v);
      } else if (input === 'f') {
        setFilterIdx((i) => (i + 1) % FILTERS.length);
        setSelectedId(null);
      } else if (input === 'c') {
        void clearGatewayLogs(baseUrl, token)
          .then(() => {
            setLogs((prev) => prev.filter((item) => item.state === 'running'));
            setSelectedId(null);
            showToast(t.toastLogsCleared);
          })
          .catch(() => showToast(t.toastClearFailed));
      }
    } else if (tab === 'connect') {
      if (input === 's') {
        setRevealSecret((v) => !v);
      } else if (input === 'y') {
        const ok = copyTextToClipboard(`${baseUrl}/v1`);
        showToast(ok ? t.toastCopiedUrl(`${baseUrl}/v1`) : t.toastCopyUnavailable);
      } else if (input === 't' && effectiveAgentToken) {
        const ok = copyTextToClipboard(effectiveAgentToken);
        showToast(ok ? t.toastCopiedToken : t.toastCopyUnavailable);
      }
    }
  });

  const listHeight = Math.max(3, rows - (showDetail && selectedEntry ? 22 : 16));
  const startRow = Math.max(
    0,
    Math.min(resolvedIdx - Math.floor(listHeight / 2), Math.max(0, visibleLogs.length - listHeight)),
  );
  const windowLogs = visibleLogs.slice(startRow, startRow + listHeight);

  const tab1Label = ` ${t.tabs.monitor} `;
  const tab2Label = ` ${t.tabs.models} `;
  const tab3Label = ` ${t.tabs.connect} `;
  const langBadge = lang === 'en' ? '[EN/中文]' : '[中文/EN]';

  const mouseHandlerRef = useRef<(ev: TuiMouseEvent) => void>(() => {});
  mouseHandlerRef.current = (ev: TuiMouseEvent) => {
    if (columns < 55 || rows < 14) return;

    if (ev.kind === 'wheel-up') {
      if (tab === 'monitor' && visibleLogs.length > 0) {
        const nextIdx = Math.max(0, resolvedIdx - 1);
        setSelectedId(visibleLogs[nextIdx]?.id ?? null);
      }
      return;
    }
    if (ev.kind === 'wheel-down') {
      if (tab === 'monitor' && visibleLogs.length > 0) {
        const nextIdx = Math.min(visibleLogs.length - 1, resolvedIdx + 1);
        setSelectedId(visibleLogs[nextIdx]?.id ?? null);
      }
      return;
    }

    if (ev.kind !== 'press' || ev.button !== 0) return;

    // Top Header Tabs + Language Badge (rows 1..3, right-aligned inside border + paddingX)
    if (ev.row >= 1 && ev.row <= 3) {
      const rightEdge = columns - 2;
      const langW = displayWidth(langBadge);
      const t3W = displayWidth(tab3Label);
      const t2W = displayWidth(tab2Label);
      const t1W = displayWidth(tab1Label);

      const langStart = rightEdge - langW + 1;
      const t3End = langStart - 2;
      const t3Start = t3End - t3W + 1;
      const t2End = t3Start - 2;
      const t2Start = t2End - t2W + 1;
      const t1End = t2Start - 2;
      const t1Start = t1End - t1W + 1;

      if (ev.col >= langStart && ev.col <= rightEdge) {
        toggleLanguage();
        return;
      }
      if (ev.col >= t3Start && ev.col <= t3End) {
        setTab('connect');
        return;
      }
      if (ev.col >= t2Start && ev.col <= t2End) {
        setTab('models');
        void fetchGatewayModels(baseUrl, token)
          .then(setModels)
          .catch(() => {});
        return;
      }
      if (ev.col >= t1Start && ev.col <= t1End) {
        setTab('monitor');
        return;
      }
      return;
    }

    if (!snapshot) return;

    if (tab === 'monitor') {
      if (ev.row === 12 && ev.col >= columns - 22) {
        setFilterIdx((i) => (i + 1) % FILTERS.length);
        setSelectedId(null);
        return;
      }
      const rowOffset = ev.row - 13;
      if (rowOffset >= 0 && rowOffset < windowLogs.length) {
        const clicked = windowLogs[rowOffset];
        if (clicked) {
          if (selectedEntry?.id === clicked.id) {
            setShowDetail((v) => !v);
          } else {
            setSelectedId(clicked.id);
            setShowDetail(true);
          }
        }
      }
    } else if (tab === 'connect') {
      if (ev.row === 5 && ev.col >= columns - 32) {
        setRevealSecret((v) => !v);
      } else if (ev.row === 6 && ev.col <= Math.floor(columns / 2)) {
        const ok = copyTextToClipboard(`${baseUrl}/v1`);
        showToast(ok ? t.toastCopiedUrl(`${baseUrl}/v1`) : t.toastCopyUnavailable);
      } else if (ev.row === 7 && ev.col > Math.floor(columns / 2) && effectiveAgentToken) {
        const ok = copyTextToClipboard(effectiveAgentToken);
        showToast(ok ? t.toastCopiedToken : t.toastCopyUnavailable);
      }
    }
  };

  useEffect(() => {
    return mouseBus.subscribe((ev) => mouseHandlerRef.current(ev));
  }, [mouseBus]);

  if (columns < 55 || rows < 14) {
    return (
      <Box flexDirection="column" padding={1}>
        <Text color="yellow" bold>
          {t.tooSmallTitle(columns, rows)}
        </Text>
        <Text dimColor>{t.tooSmallHint}</Text>
      </Box>
    );
  }

  const liveUptime = snapshot
    ? formatUptime(Math.max(0, Math.floor((Date.now() - Date.parse(snapshot.summary.startedAt)) / 1000)))
    : '--:--:--';
  void tick;

  const summary = snapshot?.summary;
  const hitRate =
    summary && summary.totalRequests > 0 ? Math.round((summary.liveOrCachedHits / summary.totalRequests) * 100) : 0;

  return (
    <Box flexDirection="column" width={columns} height={rows}>
      {/* Top Header */}
      <Box borderStyle="round" borderColor={connected ? 'cyan' : 'yellow'} paddingX={1} justifyContent="space-between">
        <Box>
          <Text bold color="cyan">
            llmpipe
          </Text>
          <Text>  </Text>
          <Text color={connected ? 'green' : 'yellow'}>
            {connected ? '●' : '○'} {baseUrl.replace(/^https?:\/\//, '')}
          </Text>
          <Text dimColor>  up {liveUptime}</Text>
          {ownsServer ? <Text color="magenta">  {t.embedded}</Text> : <Text dimColor>  {t.attached}</Text>}
          {snapshot?.allow_yolo ? (
            <Text color="red" bold>
              {' '}
              [YOLO]
            </Text>
          ) : null}
        </Box>
        <Box>
          <Text inverse={tab === 'monitor'} color={tab === 'monitor' ? 'cyan' : undefined}>
            {tab1Label}
          </Text>
          <Text> </Text>
          <Text inverse={tab === 'models'} color={tab === 'models' ? 'cyan' : undefined}>
            {tab2Label}
          </Text>
          <Text> </Text>
          <Text inverse={tab === 'connect'} color={tab === 'connect' ? 'cyan' : undefined}>
            {tab3Label}
          </Text>
          <Text> </Text>
          <Text dimColor>{langBadge}</Text>
        </Box>
      </Box>

      {!snapshot ? (
        <Box flexGrow={1} alignItems="center" justifyContent="center" flexDirection="column">
          <Text color="yellow">
            {connError ? t.waitingGateway(baseUrl, connError) : t.connectingGateway(baseUrl)}
          </Text>
          <Text dimColor>{t.startHint}</Text>
        </Box>
      ) : tab === 'monitor' ? (
        <Box flexDirection="column" flexGrow={1}>
          {/* Backends & Quotas */}
          <Box flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1}>
            <Text bold color="white">
              {t.backendsQuotas}
            </Text>
            {BACKENDS.map((b) => (
              <BackendRow key={b} backend={b} snapshot={snapshot} quota={snapshot.quotas[b]} t={t} />
            ))}
          </Box>

          {/* Live Traffic + Token & Estimated Spend Summary */}
          <Box flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1} flexGrow={1}>
            <Box justifyContent="space-between">
              <Text bold>
                {t.liveTraffic}{' '}
                <Text dimColor>
                  ({summary?.totalRequests ?? 0} req · {summary?.inFlightRequests ?? 0} active · {hitRate}% live ·{' '}
                  {summary?.errorRequests ?? 0} err · in:{formatTokens(summary?.totalPromptTokens)} out:
                  {formatTokens(summary?.totalCompletionTokens)} ·{' '}
                </Text>
                <Text color="green">
                  {formatCostUsd(summary?.totalEstimatedCostUsd ?? 0)} {t.estApiValue}
                </Text>
                <Text dimColor>)</Text>
              </Text>
              <Text color="cyan">
                [{t.filterLabel}: {activeFilter}]
              </Text>
            </Box>

            {windowLogs.length === 0 ? (
              <Box paddingY={1}>
                <Text dimColor>{t.noTraffic(baseUrl)}</Text>
              </Box>
            ) : (
              windowLogs.map((item, idx) => {
                const absIdx = startRow + idx;
                const isSelected = absIdx === resolvedIdx;
                const statusColor =
                  item.state === 'running'
                    ? 'yellow'
                    : item.state === 'error' || item.status >= 400
                      ? 'red'
                      : 'green';
                const modeColor =
                  item.sessionMode === 'live'
                    ? 'green'
                    : item.sessionMode === 'injected-native'
                      ? 'cyan'
                      : item.sessionMode === 'replayed'
                        ? 'magenta'
                        : item.sessionMode === 'agent'
                          ? 'blue'
                          : 'gray';
                const cachePct =
                  item.promptTokens && item.cachedTokens
                    ? `(${Math.round((item.cachedTokens / item.promptTokens) * 100)}%c)`
                    : '';
                const apiTag = item.api.toUpperCase().padEnd(5);
                const targetTag = `${item.backend}/${item.model}`.slice(0, 24).padEnd(24);
                const modeTag = String(item.sessionMode).slice(0, 15).padEnd(15);
                const stTag = item.state === 'running' ? 'RUN' : String(item.status);
                const costTag = item.estimatedCostUsd ? ` ${formatCostUsd(item.estimatedCostUsd)}` : '';

                return (
                  <Box key={item.id} flexDirection="row">
                    <Text color={isSelected ? 'cyan' : undefined} bold={isSelected}>
                      {isSelected ? '▸ ' : '  '}
                    </Text>
                    <Text dimColor>{formatTime(item.ts)} </Text>
                    <Text color="white" bold={isSelected}>
                      {apiTag}{' '}
                    </Text>
                    <Text color={isSelected ? 'cyan' : undefined}>{targetTag} </Text>
                    <Text color={modeColor}>{modeTag} </Text>
                    <Text color={statusColor} bold>
                      {stTag.padEnd(4)}{' '}
                    </Text>
                    <Text dimColor>{formatDuration(item.durationMs).padStart(6)} </Text>
                    <Text dimColor>
                      in:{formatTokens(item.promptTokens)}
                      {cachePct} out:{formatTokens(item.completionTokens)}
                    </Text>
                    {costTag ? <Text color="green">{costTag}</Text> : null}
                    {item.error ? (
                      <Text color="red" wrap="truncate-end">
                        {' '}
                        {item.error}
                      </Text>
                    ) : null}
                  </Box>
                );
              })
            )}
          </Box>

          {/* Optional Request Detail Drawer */}
          {showDetail && selectedEntry ? (
            <Box flexDirection="column" borderStyle="single" borderColor="cyan" paddingX={1}>
              <Text bold color="cyan">
                {t.requestDetail} — {selectedEntry.id}
              </Text>
              <Text>
                API: {selectedEntry.api} | Stream: {String(selectedEntry.stream)} | Target: {selectedEntry.backend}/
                {selectedEntry.model} | Session: {selectedEntry.sessionMode} | Status: {selectedEntry.status} | Time:{' '}
                {formatDuration(selectedEntry.durationMs)}
              </Text>
              <Text dimColor>
                Tokens: in={selectedEntry.promptTokens ?? 0} (cached={selectedEntry.cachedTokens ?? 0}), out=
                {selectedEntry.completionTokens ?? 0} (reasoning={selectedEntry.reasoningTokens ?? 0}) |{' '}
                <Text color="green">
                  API {t.estApiValue}: {formatCostUsd(selectedEntry.estimatedCostUsd, true)}
                </Text>{' '}
                | finish={selectedEntry.finishReason ?? '-'}
              </Text>
              {selectedEntry.error ? <Text color="red">Error: {selectedEntry.error}</Text> : null}
            </Box>
          ) : null}
        </Box>
      ) : tab === 'models' ? (
        <Box flexDirection="column" flexGrow={1} borderStyle="single" borderColor="gray" paddingX={1}>
          <Text bold color="cyan">
            {t.modelsAccessTitle}
          </Text>
          <Text>
            {t.defaultModel}: <Text bold>{snapshot.default_model}</Text> | {t.toolPrefix}:{' '}
            <Text color="cyan">{snapshot.mcp_tool_prefix}</Text> | {t.yoloLabel}:{' '}
            <Text color={snapshot.allow_yolo ? 'red' : 'green'}>
              {snapshot.allow_yolo ? t.enabled : t.disabled}
            </Text>
          </Text>
          <Box marginTop={1} flexDirection="row">
            <Box flexDirection="column" width="52%" paddingRight={2}>
              <Text bold>{t.backendAccessHeader}</Text>
              {BACKENDS.map((b) => {
                const st = snapshot.backends[b];
                const dotColor = !st.installed ? 'red' : st.loggedIn ? 'green' : 'yellow';
                return (
                  <Text key={b} wrap="truncate-end">
                    <Text color={dotColor}>{!st.installed ? '✕' : st.loggedIn ? '●' : '○'}</Text>{' '}
                    <Text bold>{b.padEnd(8)}</Text> <Text dimColor>{t.accessCapabilities[b]}</Text>
                  </Text>
                );
              })}

              <Box marginTop={1} flexDirection="column">
                <Text bold>{t.workspacesHeader}</Text>
                {snapshot.allowed_workspaces.length === 0 ? (
                  <Text color="yellow">{t.noneConfigured}</Text>
                ) : (
                  snapshot.allowed_workspaces.map((ws) => (
                    <Text key={ws} color="green">
                      • {ws}
                    </Text>
                  ))
                )}
                <Text dimColor>{t.workspaceTip}</Text>
              </Box>
            </Box>
            <Box flexDirection="column" width="48%">
              <Text bold>{t.advertisedModelsHeader(models.length)}</Text>
              {models.slice(0, Math.max(6, rows - 12)).map((m) => (
                <Text key={m.id} wrap="truncate-end">
                  • {m.id}{' '}
                  <Text dimColor>
                    {m.context_length ? `(${Math.round(m.context_length / 1000)}k)` : ''} {m.owned_by || ''}
                  </Text>
                </Text>
              ))}
            </Box>
          </Box>
        </Box>
      ) : (
        <Box flexDirection="column" flexGrow={1}>
          {/* Compact Connection Info */}
          <Box flexDirection="column" borderStyle="single" borderColor="cyan" paddingX={1}>
            <Box justifyContent="space-between">
              <Text bold color="cyan">
                {t.connectionTitle}
              </Text>
              <Text dimColor>
                Token: {revealSecret ? t.tokensVisible : t.tokensMasked} ({t.toggleHint})
              </Text>
            </Box>
            <Box flexDirection="row" flexWrap="wrap">
              <Box width="50%">
                <Text dimColor>{t.openaiBaseUrl}</Text>
                <Text bold color="green">
                  {baseUrl}/v1
                </Text>
              </Box>
              <Box width="50%">
                <Text dimColor>{t.apiToken}</Text>
                <Text>{maskedToken}</Text>
              </Box>
              <Box width="50%">
                <Text dimColor>{t.mcpEndpoint}</Text>
                <Text bold color="blue">
                  {baseUrl}/mcp
                </Text>
              </Box>
              <Box width="50%">
                <Text dimColor>{t.agentToken}</Text>
                <Text color="yellow">{maskedAgentToken}</Text>
              </Box>
            </Box>
          </Box>

          {/* Compact Endpoints & Access Table */}
          <Box flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1} flexGrow={1}>
            <Text bold color="white">
              {t.endpointsTitle}
            </Text>
            <Box flexDirection="row">
              <Box width={27}>
                <Text dimColor bold>
                  {t.colEndpoint}
                </Text>
              </Box>
              <Box width={11}>
                <Text dimColor bold>
                  {t.colAccess}
                </Text>
              </Box>
              <Box flexGrow={1}>
                <Text dimColor bold>
                  {t.colSupports}
                </Text>
              </Box>
            </Box>
            {endpointTable.map((row) => (
              <Box key={row.path} flexDirection="row">
                <Box width={27}>
                  <Text color={row.method.startsWith('POST') ? 'green' : 'cyan'}>{row.method} </Text>
                  <Text bold>{row.path}</Text>
                </Box>
                <Box width={11}>
                  <Text
                    color={
                      row.access === t.accessModelApi
                        ? 'cyan'
                        : row.access === t.accessCodingAgent
                          ? 'blue'
                          : 'gray'
                    }
                  >
                    {row.access}
                  </Text>
                </Box>
                <Box flexGrow={1}>
                  <Text wrap="truncate-end">{row.supports}</Text>
                </Box>
              </Box>
            ))}
            <Box marginTop={1}>
              <Text dimColor>
                Access: <Text color="green">codex</Text> ({t.accessApiAgent}) · <Text color="green">claude</Text> (
                {t.accessApiAgent}) · <Text color="blue">agy</Text> ({t.accessAgentOnly}/ACP) ·{' '}
                <Text color="blue">opencode</Text> ({t.accessAgentOnly}/ACP) | {t.defaultModel}:{' '}
                <Text color="white">{snapshot.default_model}</Text>
              </Text>
            </Box>
          </Box>
        </Box>
      )}

      {/* Footer Hotkeys & Toast */}
      <Box justifyContent="space-between" paddingX={1}>
        <Text dimColor>
          {tab === 'monitor' ? t.footerMonitor : tab === 'connect' ? t.footerConnect : t.footerModels}
        </Text>
        {toast ? <Text color="green">{toast}</Text> : null}
      </Box>
    </Box>
  );
}

export async function runTuiApp(options: TuiLaunchOptions): Promise<void> {
  const mouseBus = createMouseEventBus();
  const mouseStdin = createMouseAwareStdin(process.stdin, process.stdout, (ev) => {
    mouseBus.emit(ev);
  });

  const instance = render(<GatewayDashboard {...options} mouseBus={mouseBus} />, {
    stdin: mouseStdin.stdin,
    exitOnCtrlC: false,
    alternateScreen: true,
    incrementalRendering: true,
  });
  mouseStdin.enable();

  const onSignal = () => {
    mouseStdin.disable();
    instance.unmount();
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  process.once('SIGHUP', onSignal);
  try {
    await instance.waitUntilExit();
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    process.off('SIGHUP', onSignal);
    mouseStdin.dispose();
    instance.cleanup();
  }
}
