import React, { useEffect, useMemo, useState } from 'react';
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

export interface TuiLaunchOptions {
  baseUrl: string;
  token?: string | null;
  agentToken?: string | null;
  ownsServer?: boolean;
}

type TabId = 'monitor' | 'routing' | 'connect';
type FilterId = 'all' | 'codex' | 'claude' | 'agy' | 'opencode' | 'error';
const FILTERS: FilterId[] = ['all', 'codex', 'claude', 'agy', 'opencode', 'error'];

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
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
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
}: {
  backend: BackendId;
  snapshot: GatewayStatusSnapshot;
  quota: NormalizedBackendQuota;
}) {
  const st = snapshot.backends[backend];
  const dot = !st.installed ? '✕' : st.loggedIn ? '●' : '○';
  const dotColor = !st.installed ? 'red' : st.loggedIn ? 'green' : 'yellow';
  const modeLabel =
    st.modeAEnabled && st.modeBEnabled ? 'A+B' : st.modeBEnabled ? 'B-only' : st.modeAEnabled ? 'A-only' : 'off';
  const versionShort = (st.version || '')
    .replace(/^codex-cli\s+/i, 'v')
    .replace(/\s*\(.*\)$/, '')
    .slice(0, 12);

  return (
    <Box flexDirection="row" flexWrap="wrap">
      <Box width={12}>
        <Text color={dotColor}>{dot} </Text>
        <Text bold>{backend.padEnd(8)}</Text>
      </Box>
      <Box width={13}>
        <Text dimColor>{(versionShort || (st.installed ? 'installed' : 'missing')).padEnd(12)}</Text>
      </Box>
      <Box width={8}>
        <Text color={modeLabel === 'off' ? 'red' : 'cyan'}>{modeLabel.padEnd(7)}</Text>
      </Box>
      <Box width={14}>
        <Text dimColor>
          run:{st.running} sus:{st.suspended}
        </Text>
      </Box>
      <Box flexGrow={1} flexDirection="row" flexWrap="wrap">
        {quota.windows.length > 0 ? (
          quota.windows.slice(0, 4).map((w) => <QuotaWindowChip key={w.name} win={w} />)
        ) : (
          <Text dimColor>
            {st.loggedIn
              ? backend === 'opencode'
                ? `${st.modelsCount} models via opencode acp`
                : 'no quota telemetry yet'
              : st.note || 'not logged in'}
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

const ENDPOINT_TABLE: Array<{ method: string; path: string; mode: string; supports: string }> = [
  {
    method: 'POST',
    path: '/v1/chat/completions',
    mode: 'Mode A',
    supports: 'codex, claude · stream, tools, reasoning, json_schema(codex), img/pdf',
  },
  {
    method: 'POST',
    path: '/v1/responses',
    mode: 'Mode A',
    supports: 'codex, claude · SSE, previous_response_id, tools, json_schema(codex)',
  },
  {
    method: 'GET ',
    path: '/v1/models',
    mode: 'Mode A',
    supports: 'advertised models & aliases',
  },
  {
    method: 'POST',
    path: '/mcp',
    mode: 'Mode B',
    supports: 'codex, claude, agy, opencode · agent_run/start/result/cancel, gateway_quotas',
  },
  {
    method: 'POST',
    path: '/v1/agents/run',
    mode: 'Mode B',
    supports: 'codex, claude, agy, opencode · REST mirror (read-only / ws-write / yolo)',
  },
  {
    method: 'GET ',
    path: '/v1/quotas',
    mode: 'Status',
    supports: 'normalized 5h/weekly quotas (?refresh=1)',
  },
  {
    method: 'GET ',
    path: '/v1/logs',
    mode: 'Status',
    supports: 'metadata-only request logs (DELETE to clear)',
  },
  {
    method: 'GET ',
    path: '/v1/events/stream',
    mode: 'Status',
    supports: 'real-time SSE (snapshot, request, quota, status)',
  },
];

function GatewayDashboard({ baseUrl, token, agentToken, ownsServer }: TuiLaunchOptions) {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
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

  const showToast = (msg: string) => {
    setToast(msg);
  };

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3_000);
    return () => clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 1_000);
    return () => clearInterval(t);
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
        onQuotaOrStatus: (backends, quotas, summary, routing) => {
          setSnapshot((prev) =>
            prev ? { ...prev, backends, quotas, summary, ...(routing ? { routing } : {}) } : prev,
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

  useInput((input, key) => {
    if (input === 'q' || (key.ctrl && input === 'c')) {
      exit();
      return;
    }
    if (input === '1') {
      setTab('monitor');
      return;
    }
    if (input === '2') {
      setTab('routing');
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
      showToast('Refreshing backend quotas & models...');
      void triggerQuotaRefresh(baseUrl, token)
        .then(() => fetchGatewayModels(baseUrl, token).then(setModels))
        .then(() => showToast('Quotas & models refreshed'))
        .catch((err) => showToast(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`));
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
            showToast('Logs cleared');
          })
          .catch(() => showToast('Failed to clear logs'));
      }
    } else if (tab === 'connect') {
      if (input === 's') {
        setRevealSecret((v) => !v);
      } else if (input === 'y') {
        const ok = copyTextToClipboard(`${baseUrl}/v1`);
        showToast(ok ? `Copied ${baseUrl}/v1` : 'Clipboard copy unavailable');
      } else if (input === 't' && effectiveAgentToken) {
        const ok = copyTextToClipboard(effectiveAgentToken);
        showToast(ok ? 'Copied Mode B Bearer token' : 'Clipboard copy unavailable');
      }
    }
  });

  if (columns < 55 || rows < 14) {
    return (
      <Box flexDirection="column" padding={1}>
        <Text color="yellow" bold>
          Terminal too small ({columns}x{rows})
        </Text>
        <Text dimColor>Resize to at least 55x14 to view llmpipe TUI, or press q to quit.</Text>
      </Box>
    );
  }

  const liveUptime = snapshot
    ? formatUptime(Math.max(0, Math.floor((Date.now() - Date.parse(snapshot.summary.startedAt)) / 1000)))
    : '--:--:--';
  void tick;

  const listHeight = Math.max(3, rows - (showDetail && selectedEntry ? 22 : 16));
  const startRow = Math.max(0, Math.min(resolvedIdx - Math.floor(listHeight / 2), Math.max(0, visibleLogs.length - listHeight)));
  const windowLogs = visibleLogs.slice(startRow, startRow + listHeight);

  const summary = snapshot?.summary;
  const hitRate =
    summary && summary.totalRequests > 0 ? Math.round((summary.liveOrCachedHits / summary.totalRequests) * 100) : 0;

  return (
    <Box flexDirection="column" width={columns} height={rows}>
      {/* Top Header */}
      <Box borderStyle="round" borderColor={connected ? 'cyan' : 'yellow'} paddingX={1} justifyContent="space-between">
        <Box>
          <Text bold color="cyan">
            llmpipe v2
          </Text>
          <Text>  </Text>
          <Text color={connected ? 'green' : 'yellow'}>
            {connected ? '●' : '○'} {baseUrl.replace(/^https?:\/\//, '')}
          </Text>
          <Text dimColor>  up {liveUptime}</Text>
          {ownsServer ? <Text color="magenta">  [embedded]</Text> : <Text dimColor>  [attached]</Text>}
          {snapshot?.allow_yolo ? (
            <Text color="red" bold>
              {' '}
              [YOLO]
            </Text>
          ) : null}
        </Box>
        <Box>
          <Text inverse={tab === 'monitor'} color={tab === 'monitor' ? 'cyan' : undefined}>
            {' '}
            [1] Monitor{' '}
          </Text>
          <Text> </Text>
          <Text inverse={tab === 'routing'} color={tab === 'routing' ? 'cyan' : undefined}>
            {' '}
            [2] Models & Routing{' '}
          </Text>
          <Text> </Text>
          <Text inverse={tab === 'connect'} color={tab === 'connect' ? 'cyan' : undefined}>
            {' '}
            [3] Connect{' '}
          </Text>
        </Box>
      </Box>

      {!snapshot ? (
        <Box flexGrow={1} alignItems="center" justifyContent="center" flexDirection="column">
          <Text color="yellow">
            {connError ? `Waiting for gateway at ${baseUrl} (${connError})...` : `Connecting to ${baseUrl}...`}
          </Text>
          <Text dimColor>Start gateway with `llmpipe serve` or `llmpipe serve --tui`</Text>
        </Box>
      ) : tab === 'monitor' ? (
        <Box flexDirection="column" flexGrow={1}>
          {/* Backends & Quotas */}
          <Box flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1}>
            <Text bold color="white">
              BACKENDS & QUOTAS
            </Text>
            <BackendRow backend="codex" snapshot={snapshot} quota={snapshot.quotas.codex} />
            <BackendRow backend="claude" snapshot={snapshot} quota={snapshot.quotas.claude} />
            <BackendRow backend="agy" snapshot={snapshot} quota={snapshot.quotas.agy} />
            <BackendRow backend="opencode" snapshot={snapshot} quota={snapshot.quotas.opencode} />
          </Box>

          {/* Live Traffic */}
          <Box flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1} flexGrow={1}>
            <Box justifyContent="space-between">
              <Text bold>
                LIVE TRAFFIC{' '}
                <Text dimColor>
                  ({summary?.totalRequests ?? 0} req · {summary?.inFlightRequests ?? 0} active · {hitRate}% live ·{' '}
                  {summary?.errorRequests ?? 0} err · in:{formatTokens(summary?.totalPromptTokens)} out:
                  {formatTokens(summary?.totalCompletionTokens)})
                </Text>
              </Text>
              <Text color="cyan">[Filter: {activeFilter}]</Text>
            </Box>

            {windowLogs.length === 0 ? (
              <Box paddingY={1}>
                <Text dimColor>
                  No traffic yet. Send requests to {baseUrl}/v1/chat/completions, /v1/responses, or /mcp
                </Text>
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
                    {item.fallbackFrom ? <Text color="yellow"> [fb:{item.fallbackFrom}]</Text> : null}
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
                REQUEST DETAIL — {selectedEntry.id}
              </Text>
              <Text>
                API: {selectedEntry.api} | Stream: {String(selectedEntry.stream)} | Backend: {selectedEntry.backend}/
                {selectedEntry.model} | Mode: {selectedEntry.sessionMode} | Status: {selectedEntry.status} | Duration:{' '}
                {formatDuration(selectedEntry.durationMs)}
              </Text>
              <Text dimColor>
                Tokens: prompt={selectedEntry.promptTokens ?? 0} (cached={selectedEntry.cachedTokens ?? 0}), completion=
                {selectedEntry.completionTokens ?? 0} (reasoning={selectedEntry.reasoningTokens ?? 0}) | finish=
                {selectedEntry.finishReason ?? '-'}
                {selectedEntry.fallbackFrom ? ` | fallbackFrom=${selectedEntry.fallbackFrom}` : ''}
              </Text>
              {selectedEntry.error ? <Text color="red">Error: {selectedEntry.error}</Text> : null}
            </Box>
          ) : null}
        </Box>
      ) : tab === 'routing' ? (
        <Box flexDirection="column" flexGrow={1} borderStyle="single" borderColor="gray" paddingX={1}>
          <Text bold color="cyan">
            GATEWAY CONFIG & ROUTING
          </Text>
          <Text>
            Default Model: <Text bold>{snapshot.default_model}</Text> | MCP Tool Prefix:{' '}
            <Text color="cyan">{snapshot.mcp_tool_prefix}</Text> | Allowed Workspaces:{' '}
            <Text color={snapshot.allowed_workspaces.length > 0 ? 'green' : 'yellow'}>
              {snapshot.allowed_workspaces.length > 0 ? snapshot.allowed_workspaces.join(', ') : '(none)'}
            </Text>
          </Text>
          <Box marginTop={1} flexDirection="row">
            <Box flexDirection="column" width="50%" paddingRight={2}>
              <Text bold>Aliases ({Object.keys(snapshot.routing.aliases).length})</Text>
              {Object.entries(snapshot.routing.aliases).length === 0 ? (
                <Text dimColor>No aliases configured (PUT /routing)</Text>
              ) : (
                Object.entries(snapshot.routing.aliases).map(([k, v]) => (
                  <Text key={k}>
                    {k} → <Text color="cyan">{v}</Text>
                  </Text>
                ))
              )}
              <Box marginTop={1} flexDirection="column">
                <Text bold>Fallbacks ({Object.keys(snapshot.routing.fallbacks).length})</Text>
                {Object.entries(snapshot.routing.fallbacks).length === 0 ? (
                  <Text dimColor>No fallbacks configured (PUT /routing)</Text>
                ) : (
                  Object.entries(snapshot.routing.fallbacks).map(([k, v]) => (
                    <Text key={k}>
                      {k} → <Text color="yellow">{v.join(' → ')}</Text>
                    </Text>
                  ))
                )}
              </Box>
            </Box>
            <Box flexDirection="column" width="50%">
              <Text bold>Advertised Mode A Models ({models.length})</Text>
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
                CONNECTION
              </Text>
              <Text dimColor>Tokens: {revealSecret ? 'visible' : 'masked'} ([s] toggle)</Text>
            </Box>
            <Box flexDirection="row" flexWrap="wrap">
              <Box width="50%">
                <Text dimColor>OpenAI Base URL: </Text>
                <Text bold color="green">
                  {baseUrl}/v1
                </Text>
              </Box>
              <Box width="50%">
                <Text dimColor>Mode A Token: </Text>
                <Text>{maskedToken}</Text>
              </Box>
              <Box width="50%">
                <Text dimColor>MCP Endpoint:    </Text>
                <Text bold color="blue">
                  {baseUrl}/mcp
                </Text>
              </Box>
              <Box width="50%">
                <Text dimColor>Mode B Token: </Text>
                <Text color="yellow">{maskedAgentToken}</Text>
              </Box>
            </Box>
          </Box>

          {/* Compact Endpoints & Capabilities Table */}
          <Box flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1} flexGrow={1}>
            <Text bold color="white">
              ENDPOINTS & CAPABILITIES
            </Text>
            <Box flexDirection="row">
              <Box width={27}>
                <Text dimColor bold>
                  ENDPOINT
                </Text>
              </Box>
              <Box width={9}>
                <Text dimColor bold>
                  MODE
                </Text>
              </Box>
              <Box flexGrow={1}>
                <Text dimColor bold>
                  SUPPORTS
                </Text>
              </Box>
            </Box>
            {ENDPOINT_TABLE.map((row) => (
              <Box key={row.path} flexDirection="row">
                <Box width={27}>
                  <Text color={row.method.startsWith('POST') ? 'green' : 'cyan'}>{row.method} </Text>
                  <Text bold>{row.path}</Text>
                </Box>
                <Box width={9}>
                  <Text color={row.mode === 'Mode A' ? 'cyan' : row.mode === 'Mode B' ? 'blue' : 'gray'}>
                    {row.mode}
                  </Text>
                </Box>
                <Box flexGrow={1}>
                  <Text wrap="truncate-end">{row.supports}</Text>
                </Box>
              </Box>
            ))}
            <Box marginTop={1}>
              <Text dimColor>
                Backends: <Text color="green">codex</Text> (A+B) · <Text color="green">claude</Text> (A+B) ·{' '}
                <Text color="blue">agy</Text> (B/ACP) · <Text color="blue">opencode</Text> (B/ACP) | Default:{' '}
                <Text color="white">{snapshot.default_model}</Text>
              </Text>
            </Box>
          </Box>
        </Box>
      )}

      {/* Footer Hotkeys & Toast */}
      <Box justifyContent="space-between" paddingX={1}>
        <Text dimColor>
          {tab === 'monitor'
            ? '[↑↓] select  [Enter] details  [f] filter  [r] refresh  [c] clear  [1-3] tabs  [q] quit'
            : tab === 'connect'
              ? '[y] copy base URL  [t] copy Mode B token  [s] reveal tokens  [1-3] tabs  [q] quit'
              : '[r] refresh  [1-3] tabs  [q] quit'}
        </Text>
        {toast ? <Text color="green">{toast}</Text> : null}
      </Box>
    </Box>
  );
}

export async function runTuiApp(options: TuiLaunchOptions): Promise<void> {
  const instance = render(<GatewayDashboard {...options} />, {
    exitOnCtrlC: false,
    alternateScreen: true,
    incrementalRendering: true,
  });
  const onSignal = () => {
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
    instance.cleanup();
  }
}
