import fs from 'node:fs';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, render, Text, useApp, useInput, useWindowSize } from 'ink';
import { expandHome, loadConfig, loadUserConfig, normalizeDisabledBackends, VERSION } from '../config.js';
import { parseBackendModel } from '../routing.js';
import { killAllTrackedChildren } from '../runtime/process.js';
import {
  BACKEND_CLI_SPECS,
  canonicalWorkspacePath,
  detectInstallMethod,
  disableAutostart,
  enableAutostart,
  getAutostartStatus,
  performSelfUpdate,
  resetGatewayConfig,
  restartAutostartService,
  rotateAgentToken,
  updateGatewaySettings,
  upgradeBackendCli,
  type AutostartStatus,
} from '../runtime/service.js';
import type { NormalizedBackendQuota, NormalizedQuotaWindow, RequestLogEntry } from '../runtime/telemetry.js';
import { BACKEND_IDS, type BackendId } from '../types.js';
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
  homeDir: string;
  token?: string | null;
  agentToken?: string | null;
  ownsServer?: boolean;
  portFlagOverride?: boolean;
  onRestartEmbedded?: () => Promise<{ baseUrl: string; token?: string | null; agentToken?: string | null }>;
}

export interface TuiExitResult {
  requestUninstall?: boolean;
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

type TabId = 'monitor' | 'models' | 'connect' | 'manage';
type FilterId = 'all' | 'codex' | 'claude' | 'agy' | 'opencode' | 'grok' | 'error';
type ManageActionId =
  | 'autostart'
  | 'providers'
  | 'port'
  | 'defaultModel'
  | 'yolo'
  | 'addWorkspace'
  | 'clearWorkspaces'
  | 'rotateToken'
  | 'update'
  | 'upgradeCli'
  | 'restart'
  | 'reset'
  | 'uninstall';

type ActiveDialog =
  | { kind: 'providers'; cursor: number }
  | { kind: 'upgrade-cli'; cursor: number }
  | { kind: 'input'; action: 'port' | 'defaultModel' | 'addWorkspace'; prompt: string; value: string }
  | {
      kind: 'confirm';
      action: 'enableYolo' | 'disableAutostart' | 'clearWorkspaces' | 'rotateToken' | 'update' | 'reset';
      prompt: string;
    }
  | { kind: 'typed-confirm'; action: 'uninstall'; prompt: string; expected: string; value: string };

const FILTERS: FilterId[] = ['all', ...BACKEND_IDS, 'error'];
const BACKENDS: BackendId[] = [...BACKEND_IDS];
const MANAGE_ACTIONS: ManageActionId[] = [
  'autostart',
  'providers',
  'port',
  'defaultModel',
  'yolo',
  'addWorkspace',
  'clearWorkspaces',
  'rotateToken',
  'update',
  'upgradeCli',
  'restart',
  'reset',
  'uninstall',
];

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

function shortQuotaName(name: string, compact: boolean): string {
  if (!compact) return name;
  return name
    .replace(/^gemini-/, 'gem-')
    .replace(/^claude\/gpt-/, 'c/g-')
    .replace(/weekly/g, 'wk')
    .replace(/sonnet/g, 'son');
}

function QuotaWindowChip({
  win,
  barWidth,
  showReset,
  compact,
}: {
  win: NormalizedQuotaWindow;
  barWidth: number;
  showReset: boolean;
  compact: boolean;
}) {
  const { bar, color } = quotaBar(win.remainingPercent, barWidth);
  const pct = win.remainingPercent === null ? 'n/a' : `${Math.round(win.remainingPercent)}%`;
  const rst = showReset ? formatResetCountdown(win.resetsAt) : '';
  const label = shortQuotaName(win.name, compact);
  return (
    <Box marginRight={compact ? 1 : 2} flexShrink={0}>
      <Text wrap="truncate-end">
        <Text dimColor>{label} </Text>
        {barWidth > 0 ? <Text color={color}>[{bar}] </Text> : null}
        <Text bold color={color}>
          {pct}
        </Text>
        {rst ? <Text dimColor> ({rst})</Text> : null}
      </Text>
    </Box>
  );
}

function estimateChipWidth(win: NormalizedQuotaWindow, barWidth: number, showReset: boolean, compact: boolean): number {
  const label = shortQuotaName(win.name, compact);
  const pct = win.remainingPercent === null ? 'n/a' : `${Math.round(win.remainingPercent)}%`;
  const rst = showReset ? formatResetCountdown(win.resetsAt) : '';
  const barCols = barWidth > 0 ? barWidth + 3 : 0; // "[bar] "
  const rstCols = rst ? rst.length + 3 : 0; // " (1h44m)"
  const gap = compact ? 1 : 2;
  return label.length + 1 + barCols + pct.length + rstCols + gap;
}

function BackendRow({
  backend,
  snapshot,
  quota,
  columns,
  t,
}: {
  backend: BackendId;
  snapshot: GatewayStatusSnapshot;
  quota: NormalizedBackendQuota;
  columns: number;
  t: TuiStrings;
}) {
  const st = snapshot.backends[backend];
  const isDisabled = Boolean(st.disabled);
  const dot = isDisabled ? '⊘' : !st.installed ? '✕' : st.loggedIn ? '●' : '○';
  const dotColor = isDisabled ? 'gray' : !st.installed ? 'red' : st.loggedIn ? 'green' : 'yellow';
  const accessLabel = isDisabled
    ? t.providerDisabled
    : st.modeAEnabled && st.modeBEnabled
      ? t.accessApiAgent
      : st.modeBEnabled
        ? t.accessAgentOnly
        : st.modeAEnabled
          ? t.accessApiOnly
          : t.accessOff;
  const versionShort = (st.version || '')
    .replace(/^(?:codex-cli|grok)\s+/i, 'v')
    .replace(/\s*\(.*\)$/, '')
    .slice(0, 12);

  // Adaptive single-line quota layout: never wrap chips onto multiple lines
  const wins = isDisabled ? [] : quota.windows.slice(0, 4);
  const availCols = Math.max(16, columns - 56);
  const fits = (bw: number, showRst: boolean, cmp: boolean) =>
    wins.reduce((sum, w) => sum + estimateChipWidth(w, bw, showRst, cmp), 0) <= availCols;

  let barWidth = 10;
  let showReset = true;
  let compact = false;
  if (wins.length > 0 && !fits(10, true, false)) {
    if (fits(8, true, true)) {
      barWidth = 8;
      showReset = true;
      compact = true;
    } else if (fits(6, false, true)) {
      barWidth = 6;
      showReset = false;
      compact = true;
    } else if (fits(4, false, true)) {
      barWidth = 4;
      showReset = false;
      compact = true;
    } else {
      barWidth = 0;
      showReset = false;
      compact = true;
    }
  }

  return (
    <Box flexDirection="row" flexWrap="nowrap" height={1} overflow="hidden">
      <Box width={12} flexShrink={0}>
        <Text color={dotColor}>{dot} </Text>
        <Text bold={!isDisabled} dimColor={isDisabled}>
          {backend.padEnd(8)}
        </Text>
      </Box>
      <Box width={13} flexShrink={0}>
        <Text dimColor>{(isDisabled ? '-' : versionShort || (st.installed ? 'installed' : 'missing')).padEnd(12)}</Text>
      </Box>
      <Box width={11} flexShrink={0}>
        <Text color={isDisabled ? 'gray' : accessLabel === t.accessOff ? 'red' : 'cyan'} dimColor={isDisabled}>
          {accessLabel}
        </Text>
      </Box>
      <Box width={14} flexShrink={0}>
        <Text dimColor>
          run:{st.running} sus:{st.suspended}
        </Text>
      </Box>
      <Box flexGrow={1} flexDirection="row" flexWrap="nowrap" overflow="hidden">
        {isDisabled ? (
          <Text dimColor wrap="truncate-end">
            {t.providerDisabled}
          </Text>
        ) : wins.length > 0 ? (
          wins.map((w) => (
            <QuotaWindowChip
              key={w.name}
              win={w}
              barWidth={barWidth}
              showReset={showReset}
              compact={compact}
            />
          ))
        ) : (
          <Text dimColor wrap="truncate-end">
            {!st.installed
              ? 'not installed'
              : st.loggedIn
                ? backend === 'opencode'
                  ? t.modelsViaAcp(st.modelsCount)
                  : t.noQuotaYet
                : t.notLoggedIn}
          </Text>
        )}
        {quota.overage ? (
          <Box flexShrink={0}>
            <Text color="red" bold>
              [OVERAGE]
            </Text>
          </Box>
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
  baseUrl: initialBaseUrl,
  homeDir,
  token: initialToken,
  agentToken: initialAgentToken,
  ownsServer,
  portFlagOverride,
  onRestartEmbedded,
  mouseBus,
  onRequestUninstall,
}: TuiLaunchOptions & { mouseBus: MouseEventBus; onRequestUninstall: () => void }) {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const [baseUrl, setBaseUrl] = useState(initialBaseUrl);
  const [token, setToken] = useState<string | null | undefined>(initialToken);
  const [agentToken, setAgentToken] = useState<string | null | undefined>(initialAgentToken);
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

  // Manage tab state
  const [manageIdx, setManageIdx] = useState(0);
  const [modelsIdx, setModelsIdx] = useState(0);
  const [autostart, setAutostart] = useState<AutostartStatus>(() => getAutostartStatus());
  const [savedCfgVersion, setSavedCfgVersion] = useState(0);
  const [restartEpoch, setRestartEpoch] = useState(0);
  const [dialog, setDialog] = useState<ActiveDialog | null>(null);
  const [busyRestart, setBusyRestart] = useState(false);
  const [busyUpdate, setBusyUpdate] = useState(false);
  const [busyCliUpgrade, setBusyCliUpgrade] = useState<BackendId | null>(null);
  const [cliUpgradeNote, setCliUpgradeNote] = useState<{ text: string; isError: boolean } | null>(null);
  const [cliVersionOverrides, setCliVersionOverrides] = useState<Partial<Record<BackendId, string>>>({});
  const [updateStatusNote, setUpdateStatusNote] = useState<{ text: string; isError: boolean } | null>(null);
  const installInfo = useMemo(() => detectInstallMethod(homeDir), [homeDir]);

  const t = TUI_STRINGS[lang];
  const endpointTable = useMemo(() => buildEndpointTable(t), [t]);
  const savedCfg = useMemo(() => {
    void savedCfgVersion;
    try {
      return loadUserConfig(homeDir).config;
    } catch {
      return {};
    }
  }, [homeDir, savedCfgVersion]);

  const showToast = (msg: string) => {
    setToast(msg);
  };

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4_000);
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
                  ...(update.backend_models !== undefined ? { backend_models: update.backend_models } : {}),
                  quotas: update.quotas,
                  summary: update.summary,
                  ...(update.allowed_workspaces !== undefined
                    ? { allowed_workspaces: update.allowed_workspaces }
                    : {}),
                  ...(update.allow_yolo !== undefined ? { allow_yolo: update.allow_yolo } : {}),
                  ...(update.disabled_backends !== undefined
                    ? { disabled_backends: update.disabled_backends }
                    : {}),
                  ...(update.disabled_backends_from_env !== undefined
                    ? { disabled_backends_from_env: update.disabled_backends_from_env }
                    : {}),
                }
              : prev,
          );
        },
      },
      ac.signal,
    );
    return () => ac.abort();
  }, [baseUrl, token, restartEpoch]);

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

  const refreshLiveStatus = () => {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    void fetch(`${baseUrl}/status`, { headers }).catch(() => {});
  };

  const handleRestartGateway = () => {
    if (busyRestart) return;
    setBusyRestart(true);
    showToast(t.manageMessages.restarting);
    void (async () => {
      try {
        if (ownsServer && onRestartEmbedded) {
          const next = await onRestartEmbedded();
          setBaseUrl(next.baseUrl);
          setToken(next.token);
          setAgentToken(next.agentToken);
          setSavedCfgVersion((v) => v + 1);
          setRestartEpoch((e) => e + 1);
          setAutostart(getAutostartStatus());
          showToast(t.manageMessages.restarted(next.baseUrl));
          return;
        }
        const reloaded = loadConfig();
        const ok = await restartAutostartService(reloaded.host, reloaded.port);
        setAutostart(getAutostartStatus());
        if (ok) {
          const nextUrl = `http://${reloaded.host}:${reloaded.port}`;
          setBaseUrl(nextUrl);
          setToken(reloaded.token);
          setAgentToken(reloaded.agentToken);
          setRestartEpoch((e) => e + 1);
          showToast(t.manageMessages.restarted(nextUrl));
        } else {
          showToast(t.manageMessages.restartUnmanaged);
        }
      } catch (err) {
        showToast(t.manageMessages.restartFailed(err instanceof Error ? err.message : String(err)));
      } finally {
        setBusyRestart(false);
      }
    })();
  };

  const triggerManageAction = (action: ManageActionId) => {
    const currentPort = savedCfg.port ?? snapshot?.port ?? 42069;
    const currentModel = savedCfg.defaultModel ?? snapshot?.default_model ?? 'codex/gpt-6.2-sol';
    const currentYolo = savedCfg.allowYolo ?? snapshot?.allow_yolo ?? false;

    if (action === 'autostart') {
      if (autostart.installed) {
        setDialog({ kind: 'confirm', action: 'disableAutostart', prompt: t.managePrompts.confirmDisableAutostart });
        return;
      }
      void (async () => {
        try {
          const res = await enableAutostart(
            { home: homeDir, host: '127.0.0.1', port: currentPort },
            { loadNow: !ownsServer },
          );
          setAutostart(getAutostartStatus());
          showToast(t.manageMessages.autostartEnabled(res.startedNow));
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err));
        }
      })();
      return;
    }

    if (action === 'providers') {
      setDialog({ kind: 'providers', cursor: 0 });
      return;
    }

    if (action === 'port') {
      setDialog({ kind: 'input', action: 'port', prompt: t.managePrompts.port, value: String(currentPort) });
      return;
    }
    if (action === 'defaultModel') {
      setDialog({ kind: 'input', action: 'defaultModel', prompt: t.managePrompts.defaultModel, value: currentModel });
      return;
    }
    if (action === 'yolo') {
      if (!currentYolo) {
        setDialog({ kind: 'confirm', action: 'enableYolo', prompt: t.managePrompts.confirmEnableYolo });
        return;
      }
      try {
        updateGatewaySettings(homeDir, { allowYolo: false });
        setSavedCfgVersion((v) => v + 1);
        refreshLiveStatus();
        showToast(
          process.env.LLMPIPE_ALLOW_YOLO !== undefined
            ? t.manageMessages.envOverrideWarn('LLMPIPE_ALLOW_YOLO')
            : t.manageMessages.yoloToggled(false),
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (action === 'addWorkspace') {
      setDialog({ kind: 'input', action: 'addWorkspace', prompt: t.managePrompts.addWorkspace, value: '~/Workspace' });
      return;
    }
    if (action === 'clearWorkspaces') {
      setDialog({ kind: 'confirm', action: 'clearWorkspaces', prompt: t.managePrompts.confirmClearWs });
      return;
    }
    if (action === 'rotateToken') {
      setDialog({ kind: 'confirm', action: 'rotateToken', prompt: t.managePrompts.confirmRotate });
      return;
    }
    if (action === 'update') {
      if (busyUpdate) {
        showToast(t.manageMessages.updating);
        return;
      }
      if (busyCliUpgrade) {
        showToast(t.manageMessages.upgradingCli(busyCliUpgrade, BACKEND_CLI_SPECS[busyCliUpgrade].displayCommand));
        return;
      }
      setDialog({ kind: 'confirm', action: 'update', prompt: t.managePrompts.confirmUpdate });
      return;
    }
    if (action === 'upgradeCli') {
      if (busyUpdate) {
        showToast(t.manageMessages.updating);
        return;
      }
      setDialog({ kind: 'upgrade-cli', cursor: 0 });
      return;
    }
    if (action === 'restart') {
      if (busyUpdate) {
        showToast(t.manageMessages.updating);
        return;
      }
      if (busyCliUpgrade) {
        showToast(t.manageMessages.upgradingCli(busyCliUpgrade, BACKEND_CLI_SPECS[busyCliUpgrade].displayCommand));
        return;
      }
      handleRestartGateway();
      return;
    }
    if (action === 'reset') {
      if (busyUpdate || busyCliUpgrade) {
        showToast(
          busyCliUpgrade
            ? t.manageMessages.upgradingCli(busyCliUpgrade, BACKEND_CLI_SPECS[busyCliUpgrade].displayCommand)
            : t.manageMessages.updating,
        );
        return;
      }
      setDialog({ kind: 'confirm', action: 'reset', prompt: t.managePrompts.confirmReset });
      return;
    }
    if (action === 'uninstall') {
      if (busyUpdate || busyCliUpgrade) {
        showToast(
          busyCliUpgrade
            ? t.manageMessages.upgradingCli(busyCliUpgrade, BACKEND_CLI_SPECS[busyCliUpgrade].displayCommand)
            : t.manageMessages.updating,
        );
        return;
      }
      setDialog({
        kind: 'typed-confirm',
        action: 'uninstall',
        prompt: t.managePrompts.confirmUninstall(homeDir),
        expected: 'uninstall',
        value: '',
      });
    }
  };

  const submitDialog = (active: ActiveDialog) => {
    setDialog(null);
    try {
      if (active.kind === 'input') {
        const raw = active.value.trim();
        if (active.action === 'port') {
          const parsed = Number.parseInt(raw, 10);
          if (!/^\d+$/.test(raw) || parsed < 1 || parsed > 65535) {
            showToast(t.manageMessages.invalidPort);
            return;
          }
          updateGatewaySettings(homeDir, { port: parsed });
          setSavedCfgVersion((v) => v + 1);
          showToast(
            portFlagOverride
              ? t.manageMessages.envOverrideWarn('--port')
              : process.env.LLMPIPE_PORT !== undefined
                ? t.manageMessages.envOverrideWarn('LLMPIPE_PORT')
                : t.manageMessages.portSaved(parsed),
          );
          return;
        }
        if (active.action === 'defaultModel') {
          if (!raw) return;
          updateGatewaySettings(homeDir, { defaultModel: raw });
          setSavedCfgVersion((v) => v + 1);
          showToast(
            process.env.LLMPIPE_MODEL !== undefined
              ? t.manageMessages.envOverrideWarn('LLMPIPE_MODEL')
              : t.manageMessages.modelSaved(raw),
          );
          return;
        }
        if (active.action === 'addWorkspace') {
          if (!raw) return;
          let normalized: string;
          if (raw === '*') {
            normalized = '*';
          } else {
            const abs = expandHome(raw);
            if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
              showToast(t.manageMessages.wsInvalid(`not found: ${abs}`));
              return;
            }
            normalized = fs.realpathSync(abs);
          }
          const existing = [...(savedCfg.allowedWorkspaces ?? [])];
          if (!existing.some((w) => canonicalWorkspacePath(w) === normalized)) {
            existing.push(normalized);
            updateGatewaySettings(homeDir, { allowedWorkspaces: existing });
          }
          setSavedCfgVersion((v) => v + 1);
          refreshLiveStatus();
          showToast(
            process.env.LLMPIPE_ALLOWED_WORKSPACES !== undefined
              ? t.manageMessages.envOverrideWarn('LLMPIPE_ALLOWED_WORKSPACES')
              : t.manageMessages.wsAdded(normalized),
          );
          return;
        }
      } else if (active.kind === 'confirm') {
        if (active.action === 'enableYolo') {
          updateGatewaySettings(homeDir, { allowYolo: true });
          setSavedCfgVersion((v) => v + 1);
          refreshLiveStatus();
          showToast(
            process.env.LLMPIPE_ALLOW_YOLO !== undefined
              ? t.manageMessages.envOverrideWarn('LLMPIPE_ALLOW_YOLO')
              : t.manageMessages.yoloToggled(true),
          );
          return;
        }
        if (active.action === 'disableAutostart') {
          disableAutostart();
          setAutostart(getAutostartStatus());
          showToast(t.manageMessages.autostartDisabled);
          return;
        }
        if (active.action === 'clearWorkspaces') {
          updateGatewaySettings(homeDir, { allowedWorkspaces: [] });
          setSavedCfgVersion((v) => v + 1);
          refreshLiveStatus();
          showToast(
            process.env.LLMPIPE_ALLOWED_WORKSPACES !== undefined
              ? t.manageMessages.envOverrideWarn('LLMPIPE_ALLOWED_WORKSPACES')
              : t.manageMessages.wsCleared,
          );
          return;
        }
        if (active.action === 'rotateToken') {
          const fresh = rotateAgentToken(homeDir);
          setAgentToken(fresh);
          showToast(t.manageMessages.tokenRotated);
          return;
        }
        if (active.action === 'update') {
          if (busyUpdate) return;
          setBusyUpdate(true);
          showToast(t.manageMessages.updating);
          void (async () => {
            try {
              const res = await performSelfUpdate(
                {
                  home: homeDir,
                  host: '127.0.0.1',
                  port: savedCfg.port ?? snapshot?.port ?? 42069,
                },
                { ownsServer },
              );
              const singleLine = res.message.replace(/\s+/g, ' ').trim();
              setUpdateStatusNote({ text: singleLine, isError: false });
              if (res.restartedService) setRestartEpoch((e) => e + 1);
              showToast(singleLine);
            } catch (err) {
              const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim();
              const formatted = t.manageMessages.updateFailed(msg);
              setUpdateStatusNote({ text: formatted, isError: true });
              showToast(formatted);
            } finally {
              setBusyUpdate(false);
            }
          })();
          return;
        }
        if (active.action === 'reset') {
          const { newAgentToken } = resetGatewayConfig(homeDir);
          setAgentToken(newAgentToken);
          setSavedCfgVersion((v) => v + 1);
          refreshLiveStatus();
          showToast(t.manageMessages.resetDone);
          return;
        }
      } else if (active.kind === 'typed-confirm') {
        if (active.value.trim().toLowerCase() === active.expected) {
          onRequestUninstall();
          exit();
        } else {
          showToast(t.manageMessages.cancelled);
        }
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const toggleProvider = (target: BackendId) => {
    try {
      // P1-2: Read fresh config.json from disk so external CLI edits are never overwritten
      const diskCfg = loadUserConfig(homeDir).config;
      const diskDisabled = normalizeDisabledBackends(diskCfg.disabledBackends ?? []);
      const currentlyDisabled =
        snapshot?.backends[target]?.disabled !== undefined
          ? Boolean(snapshot.backends[target].disabled)
          : diskDisabled.includes(target);
      const wantEnable = currentlyDisabled;
      const next = wantEnable
        ? diskDisabled.filter((b) => b !== target)
        : normalizeDisabledBackends([...diskDisabled, target]);
      updateGatewaySettings(homeDir, { disabledBackends: next });
      setSavedCfgVersion((v) => v + 1);
      if (wantEnable && !snapshot?.backends[target]?.installed) {
        void triggerQuotaRefresh(baseUrl, token)
          .then(() => fetchGatewayModels(baseUrl, token).then(setModels))
          .catch(() => {});
      } else {
        refreshLiveStatus();
        void fetchGatewayModels(baseUrl, token)
          .then(setModels)
          .catch(() => {});
      }
      const envOverrides =
        snapshot?.disabled_backends_from_env ?? process.env.LLMPIPE_DISABLED_BACKENDS !== undefined;
      const effectiveDefault = diskCfg.defaultModel ?? snapshot?.default_model ?? 'codex/gpt-6.2-sol';
      const defaultUsesTarget = !wantEnable && parseBackendModel(effectiveDefault).backend === target;
      showToast(
        envOverrides
          ? t.manageMessages.envOverrideWarn('LLMPIPE_DISABLED_BACKENDS')
          : defaultUsesTarget
            ? t.manageMessages.providerDisabledDefaultWarn(target, effectiveDefault)
            : t.manageMessages.providerToggled(target, wantEnable),
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const runSingleCliUpgrade = (target: BackendId) => {
    if (busyUpdate) {
      showToast(t.manageMessages.updating);
      return;
    }
    if (busyCliUpgrade) {
      showToast(t.manageMessages.upgradingCli(busyCliUpgrade, BACKEND_CLI_SPECS[busyCliUpgrade].displayCommand));
      return;
    }
    const spec = BACKEND_CLI_SPECS[target];
    setBusyCliUpgrade(target);
    const busyMsg = t.manageMessages.upgradingCli(target, spec.displayCommand);
    setCliUpgradeNote({ text: busyMsg, isError: false });
    showToast(busyMsg);
    void (async () => {
      try {
        const localCfg = loadConfig();
        const res = await upgradeBackendCli(target, localCfg);
        if (res.currentVersion) {
          setCliVersionOverrides((prev) => ({ ...prev, [target]: res.currentVersion! }));
        }
        const singleLine = (
          res.status === 'upgraded'
            ? `${res.message} — restart gateway to switch running daemons`
            : res.message
        )
          .replace(/\s+/g, ' ')
          .trim();
        setCliUpgradeNote({ text: singleLine, isError: false });
        showToast(singleLine);
        if (res.status === 'upgraded') {
          void triggerQuotaRefresh(baseUrl, token).catch(() => {});
        }
      } catch (err) {
        const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim();
        const formatted = t.manageMessages.upgradeCliFailed(target, msg);
        setCliUpgradeNote({ text: formatted, isError: true });
        showToast(formatted);
      } finally {
        setBusyCliUpgrade(null);
      }
    })();
  };

  useInput((input, key) => {
    if (key.ctrl && input === 'c') {
      if (busyCliUpgrade) {
        killAllTrackedChildren();
      }
      exit();
      return;
    }

    // Active dialog captures all keys exclusively
    if (dialog) {
      if (dialog.kind === 'upgrade-cli') {
        if (key.escape || input === 'q') {
          if (busyCliUpgrade) {
            showToast(t.manageMessages.upgradingCli(busyCliUpgrade, BACKEND_CLI_SPECS[busyCliUpgrade].displayCommand));
            return;
          }
          setDialog(null);
          return;
        }
        if (key.upArrow || input === 'k') {
          setDialog((prev) =>
            prev && prev.kind === 'upgrade-cli' ? { ...prev, cursor: Math.max(0, prev.cursor - 1) } : prev,
          );
          return;
        }
        if (key.downArrow || input === 'j') {
          setDialog((prev) =>
            prev && prev.kind === 'upgrade-cli'
              ? { ...prev, cursor: Math.min(BACKENDS.length - 1, prev.cursor + 1) }
              : prev,
          );
          return;
        }
        if (key.return) {
          const target = BACKENDS[dialog.cursor];
          if (target) runSingleCliUpgrade(target);
          return;
        }
        if (/^[1-9]$/.test(input)) {
          const idx = Number.parseInt(input, 10) - 1;
          const target = BACKENDS[idx];
          if (target) {
            setDialog({ kind: 'upgrade-cli', cursor: idx });
            runSingleCliUpgrade(target);
          }
        }
        return;
      }
      if (dialog.kind === 'providers') {
        if (key.escape || input === 'q') {
          setDialog(null);
          return;
        }
        if (key.upArrow || input === 'k') {
          setDialog((prev) =>
            prev && prev.kind === 'providers' ? { ...prev, cursor: Math.max(0, prev.cursor - 1) } : prev,
          );
          return;
        }
        if (key.downArrow || input === 'j') {
          setDialog((prev) =>
            prev && prev.kind === 'providers'
              ? { ...prev, cursor: Math.min(BACKENDS.length - 1, prev.cursor + 1) }
              : prev,
          );
          return;
        }
        if (key.return || input === ' ') {
          const target = BACKENDS[dialog.cursor];
          if (target) toggleProvider(target);
          return;
        }
        if (/^[1-9]$/.test(input)) {
          const idx = Number.parseInt(input, 10) - 1;
          const target = BACKENDS[idx];
          if (target) {
            setDialog({ kind: 'providers', cursor: idx });
            toggleProvider(target);
          }
        }
        return;
      }
      if (key.escape) {
        setDialog(null);
        showToast(t.manageMessages.cancelled);
        return;
      }
      if (dialog.kind === 'confirm') {
        if (!key.meta && (key.return || input === 'y' || input === 'Y')) {
          submitDialog(dialog);
        } else if (!key.meta && (input === 'n' || input === 'N')) {
          setDialog(null);
          showToast(t.manageMessages.cancelled);
        }
        return;
      }
      // Text input or typed-confirm
      if (key.return) {
        submitDialog(dialog);
        return;
      }
      if (key.backspace || key.delete) {
        setDialog((prev) =>
          prev && (prev.kind === 'input' || prev.kind === 'typed-confirm')
            ? { ...prev, value: prev.value.slice(0, -1) }
            : prev,
        );
        return;
      }
      if (!key.ctrl && !key.meta && input && input.length > 0 && !/[\r\n\x00-\x1f]/.test(input)) {
        setDialog((prev) =>
          prev && (prev.kind === 'input' || prev.kind === 'typed-confirm')
            ? { ...prev, value: prev.value + input }
            : prev,
        );
      }
      return;
    }

    if (input === 'q') {
      if (busyUpdate) {
        showToast(t.manageMessages.updating);
        return;
      }
      if (busyCliUpgrade) {
        showToast(t.manageMessages.upgradingCli(busyCliUpgrade, BACKEND_CLI_SPECS[busyCliUpgrade].displayCommand));
        return;
      }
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
    if (input === '4') {
      setTab('manage');
      setAutostart(getAutostartStatus());
      setSavedCfgVersion((v) => v + 1);
      return;
    }
    if (input === 'r' && tab !== 'manage') {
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
    } else if (tab === 'models') {
      if (key.upArrow || input === 'k') {
        setModelsIdx((i) => Math.max(0, i - 1));
      } else if (key.downArrow || input === 'j') {
        setModelsIdx((i) => Math.min(BACKENDS.length - 1, i + 1));
      } else if (input === ' ') {
        const target = BACKENDS[modelsIdx];
        if (target) toggleProvider(target);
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
    } else if (tab === 'manage') {
      if (key.upArrow || input === 'k') {
        setManageIdx((i) => Math.max(0, i - 1));
      } else if (key.downArrow || input === 'j') {
        setManageIdx((i) => Math.min(MANAGE_ACTIONS.length - 1, i + 1));
      } else if (key.return) {
        const act = MANAGE_ACTIONS[manageIdx];
        if (act) triggerManageAction(act);
      }
    }
  });

  const listHeight = Math.max(3, rows - (showDetail && selectedEntry ? 23 : 17));
  const startRow = Math.max(
    0,
    Math.min(resolvedIdx - Math.floor(listHeight / 2), Math.max(0, visibleLogs.length - listHeight)),
  );
  const windowLogs = visibleLogs.slice(startRow, startRow + listHeight);

  const tab1Label = ` ${t.tabs.monitor} `;
  const tab2Label = ` ${t.tabs.models} `;
  const tab3Label = ` ${t.tabs.connect} `;
  const tab4Label = ` ${t.tabs.manage} `;
  const langBadge = lang === 'en' ? '[EN/中文]' : '[中文/EN]';

  const mouseHandlerRef = useRef<(ev: TuiMouseEvent) => void>(() => {});
  mouseHandlerRef.current = (ev: TuiMouseEvent) => {
    if (columns < 55 || rows < 14 || dialog) return;

    if (ev.kind === 'wheel-up') {
      if (tab === 'monitor' && visibleLogs.length > 0) {
        const nextIdx = Math.max(0, resolvedIdx - 1);
        setSelectedId(visibleLogs[nextIdx]?.id ?? null);
      } else if (tab === 'models') {
        setModelsIdx((i) => Math.max(0, i - 1));
      } else if (tab === 'manage') {
        setManageIdx((i) => Math.max(0, i - 1));
      }
      return;
    }
    if (ev.kind === 'wheel-down') {
      if (tab === 'monitor' && visibleLogs.length > 0) {
        const nextIdx = Math.min(visibleLogs.length - 1, resolvedIdx + 1);
        setSelectedId(visibleLogs[nextIdx]?.id ?? null);
      } else if (tab === 'models') {
        setModelsIdx((i) => Math.min(BACKENDS.length - 1, i + 1));
      } else if (tab === 'manage') {
        setManageIdx((i) => Math.min(MANAGE_ACTIONS.length - 1, i + 1));
      }
      return;
    }

    if (ev.kind !== 'press' || ev.button !== 0) return;

    // Top Header Tabs + Language Badge (rows 1..3, right-aligned inside border + paddingX)
    if (ev.row >= 1 && ev.row <= 3) {
      const rightEdge = columns - 2;
      const langW = displayWidth(langBadge);
      const t4W = displayWidth(tab4Label);
      const t3W = displayWidth(tab3Label);
      const t2W = displayWidth(tab2Label);
      const t1W = displayWidth(tab1Label);

      const langStart = rightEdge - langW + 1;
      const t4End = langStart - 2;
      const t4Start = t4End - t4W + 1;
      const t3End = t4Start - 2;
      const t3Start = t3End - t3W + 1;
      const t2End = t3Start - 2;
      const t2Start = t2End - t2W + 1;
      const t1End = t2Start - 2;
      const t1Start = t1End - t1W + 1;

      if (ev.col >= langStart && ev.col <= rightEdge) {
        toggleLanguage();
        return;
      }
      if (ev.col >= t4Start && ev.col <= t4End) {
        setTab('manage');
        setAutostart(getAutostartStatus());
        setSavedCfgVersion((v) => v + 1);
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

    if (tab === 'manage') {
      if (rows < 24) return;
      // Manage box: row 4 border, row 5 title, row 6 subtitle, row 7 spacer, rows 8..20 items
      const itemOffset = ev.row - 8;
      if (itemOffset >= 0 && itemOffset < MANAGE_ACTIONS.length) {
        setManageIdx(itemOffset);
        const act = MANAGE_ACTIONS[itemOffset];
        if (act) triggerManageAction(act);
      }
      return;
    }

    if (!snapshot) return;

    if (tab === 'monitor') {
      if (rows < 18) return;
      // Header (3) + Backends box (3 + BACKENDS.length) + Traffic border (1) -> header row is 8 + BACKENDS.length
      const trafficHeaderRow = 8 + BACKENDS.length;
      if (ev.row === trafficHeaderRow && ev.col >= columns - 22) {
        setFilterIdx((i) => (i + 1) % FILTERS.length);
        setSelectedId(null);
        return;
      }
      const rowOffset = ev.row - (trafficHeaderRow + 1);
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
    } else if (tab === 'models') {
      // Models box: row 4 border, row 5 title+summary, row 6 table header, rows 7..11 provider rows
      const rowOffset = ev.row - 7;
      if (rowOffset >= 0 && rowOffset < BACKENDS.length) {
        setModelsIdx(rowOffset);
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

  if (columns < 55 || rows < 16) {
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

  const autostartLabel = !autostart.supported
    ? t.manageAutostartUnsupported
    : autostart.installed
      ? autostart.running
        ? t.manageAutostartOnRunning
        : t.manageAutostartOnIdle
      : t.manageAutostartOff;

  const currentPort = savedCfg.port ?? snapshot?.port ?? 42069;
  const currentModel = savedCfg.defaultModel ?? snapshot?.default_model ?? 'codex/gpt-6.2-sol';
  const currentYolo = savedCfg.allowYolo ?? snapshot?.allow_yolo ?? false;
  const currentWs = savedCfg.allowedWorkspaces ?? snapshot?.allowed_workspaces ?? [];
  const disabledFromEnv = Boolean(snapshot?.disabled_backends_from_env);
  const currentDisabled = normalizeDisabledBackends(
    disabledFromEnv
      ? (snapshot?.disabled_backends ?? [])
      : (snapshot?.disabled_backends ?? savedCfg.disabledBackends ?? []),
  );
  const disabledValueLabel =
    (currentDisabled.length === 0
      ? t.providersAllEnabled(BACKENDS.length)
      : t.providersDisabledSummary(currentDisabled)) + (disabledFromEnv ? ' [env]' : '');

  const manageRows: Array<{ id: ManageActionId; label: string; value: string; color?: string }> = [
    {
      id: 'autostart',
      label: t.manageItems.autostart,
      value: autostartLabel,
      color: autostart.installed ? 'green' : 'yellow',
    },
    {
      id: 'providers',
      label: t.manageItems.providers,
      value: disabledValueLabel,
      color: currentDisabled.length === 0 ? 'green' : 'yellow',
    },
    { id: 'port', label: t.manageItems.port, value: String(currentPort), color: 'cyan' },
    { id: 'defaultModel', label: t.manageItems.defaultModel, value: currentModel, color: 'cyan' },
    {
      id: 'yolo',
      label: t.manageItems.yolo,
      value: currentYolo ? t.enabled : t.disabled,
      color: currentYolo ? 'red' : 'green',
    },
    {
      id: 'addWorkspace',
      label: t.manageItems.addWorkspace,
      value: currentWs.length > 0 ? `${currentWs.length} (${currentWs[0]}${currentWs.length > 1 ? ', ...' : ''})` : '(none)',
      color: currentWs.length > 0 ? 'green' : 'gray',
    },
    { id: 'clearWorkspaces', label: t.manageItems.clearWorkspaces, value: `${currentWs.length} saved`, color: 'yellow' },
    { id: 'rotateToken', label: t.manageItems.rotateToken, value: maskedAgentToken, color: 'yellow' },
    {
      id: 'update',
      label: t.manageItems.update,
      value: busyUpdate
        ? t.manageMessages.updating
        : updateStatusNote?.text || `v${VERSION} (${installInfo.method})`,
      color: busyUpdate ? 'yellow' : updateStatusNote?.isError ? 'red' : 'green',
    },
    {
      id: 'upgradeCli',
      label: t.manageItems.upgradeCli,
      value: busyCliUpgrade
        ? t.manageMessages.upgradingCli(busyCliUpgrade, BACKEND_CLI_SPECS[busyCliUpgrade].displayCommand)
        : cliUpgradeNote?.text || BACKENDS.join(' · '),
      color: busyCliUpgrade ? 'yellow' : cliUpgradeNote?.isError ? 'red' : 'cyan',
    },
    {
      id: 'restart',
      label: t.manageItems.restart,
      value: ownsServer ? t.embedded : autostart.installed ? autostart.label : 'manual',
      color: 'cyan',
    },
    { id: 'reset', label: t.manageItems.reset, value: 'config.json + agent-token', color: 'yellow' },
    { id: 'uninstall', label: t.manageItems.uninstall, value: '~/.llmpipe + autostart + bin', color: 'red' },
  ];

  return (
    <Box flexDirection="column" width={columns} height={rows}>
      {/* Top Header (fixed 3-row height so mouse click coordinates never drift) */}
      <Box
        borderStyle="round"
        borderColor={connected ? 'cyan' : 'yellow'}
        paddingX={1}
        height={3}
        flexShrink={0}
        justifyContent="space-between"
      >
        <Box flexShrink={1} overflow="hidden">
          <Text bold color="cyan" wrap="truncate-end">
            llmpipe
          </Text>
          <Text>  </Text>
          <Text color={connected ? 'green' : 'yellow'} wrap="truncate-end">
            {connected ? '●' : '○'} {baseUrl.replace(/^https?:\/\//, '')}
          </Text>
          {columns >= 100 ? <Text dimColor>  up {liveUptime}</Text> : null}
          {columns >= 115 ? (
            ownsServer ? (
              <Text color="magenta"> {t.embedded}</Text>
            ) : (
              <Text dimColor> {t.attached}</Text>
            )
          ) : null}
          {columns >= 125 && autostart.installed ? <Text color="green"> {t.autostartBadgeOn}</Text> : null}
          {snapshot?.allow_yolo ? (
            <Text color="red" bold>
              {' '}
              [YOLO]
            </Text>
          ) : null}
        </Box>
        <Box flexShrink={0}>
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
          <Text inverse={tab === 'manage'} color={tab === 'manage' ? 'cyan' : undefined}>
            {tab4Label}
          </Text>
          <Text> </Text>
          <Text dimColor>{langBadge}</Text>
        </Box>
      </Box>

      {tab === 'manage' ? (
        <Box flexDirection="column" flexGrow={1} borderStyle="single" borderColor="gray" paddingX={1}>
          <Text bold color="cyan" wrap="truncate-end">
            {t.manageTitle}
          </Text>
          <Text dimColor wrap="truncate-end">
            {t.manageSubtitle}
          </Text>
          {dialog ? (
            dialog.kind === 'upgrade-cli' ? (
              <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
                <Text bold color="cyan">
                  {t.managePrompts.upgradeCli}
                </Text>
                {BACKENDS.map((b, idx) => {
                  const sel = idx === dialog.cursor;
                  const st = snapshot?.backends[b];
                  const ver = cliVersionOverrides[b] ?? st?.version ?? (st?.installed === false ? t.statusMissing : '-');
                  const spec = BACKEND_CLI_SPECS[b];
                  const isRunning = busyCliUpgrade === b;
                  return (
                    <Text key={b} wrap="truncate-end">
                      <Text color={sel ? 'cyan' : undefined} bold={sel}>
                        {sel ? '▸ ' : '  '}
                        {idx + 1}.{' '}
                      </Text>
                      <Text bold={sel} color={isRunning ? 'yellow' : sel ? 'cyan' : undefined}>
                        {b.padEnd(9)}
                      </Text>
                      <Text dimColor>{String(ver).slice(0, 26).padEnd(27)} </Text>
                      <Text color={isRunning ? 'yellow' : 'green'}>
                        {isRunning ? 'upgrading...' : spec.displayCommand}
                      </Text>
                    </Text>
                  );
                })}
                {cliUpgradeNote ? (
                  <Box marginTop={1}>
                    <Text color={cliUpgradeNote.isError ? 'red' : 'green'} wrap="truncate-end">
                      {cliUpgradeNote.text}
                    </Text>
                  </Box>
                ) : null}
                <Text dimColor>{t.managePrompts.upgradeCliHint}</Text>
              </Box>
            ) : dialog.kind === 'providers' ? (
              <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
                <Text bold color="cyan">
                  {t.managePrompts.providers}
                </Text>
                {BACKENDS.map((b, idx) => {
                  const sel = idx === dialog.cursor;
                  const off = currentDisabled.includes(b);
                  return (
                    <Text key={b} wrap="truncate-end">
                      <Text color={sel ? 'cyan' : undefined} bold={sel}>
                        {sel ? '▸ ' : '  '}
                        {idx + 1}.{' '}
                      </Text>
                      <Text color={off ? 'red' : 'green'} bold>
                        {off ? '[✕]' : '[✓]'}
                      </Text>{' '}
                      <Text bold={sel && !off} dimColor={off}>
                        {b.padEnd(9)}
                      </Text>
                      <Text dimColor> {off ? t.providerDisabled : t.accessCapabilities[b]}</Text>
                    </Text>
                  );
                })}
                <Text dimColor>{t.managePrompts.providersHint}</Text>
              </Box>
            ) : (
              <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
                <Text bold color="yellow">
                  {dialog.prompt}
                </Text>
                {dialog.kind === 'input' || dialog.kind === 'typed-confirm' ? (
                  <Text>
                    &gt; <Text bold color="white">{dialog.value}</Text>
                    <Text color="cyan">█</Text>
                  </Text>
                ) : null}
                <Text dimColor>{dialog.kind === 'confirm' ? t.managePrompts.confirmHint : t.managePrompts.inputHint}</Text>
              </Box>
            )
          ) : (
            <>
              <Box marginTop={1} flexDirection="column">
                {manageRows.map((row, idx) => {
                  const sel = idx === manageIdx;
                  return (
                    <Box key={row.id} flexDirection="row">
                      <Box width={30} flexShrink={0}>
                        <Text color={sel ? 'cyan' : undefined} bold={sel}>
                          {sel ? '▸ ' : '  '}
                          {row.label}
                        </Text>
                      </Box>
                      <Box flexGrow={1}>
                        <Text color={row.color as never} bold={sel} wrap="truncate-end">
                          {row.value}
                        </Text>
                      </Box>
                    </Box>
                  );
                })}
              </Box>
              {autostart.servicePath ? (
                <Box marginTop={1}>
                  <Text dimColor>Service: {autostart.servicePath}</Text>
                </Box>
              ) : null}
            </>
          )}
        </Box>
      ) : !snapshot ? (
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
              <BackendRow key={b} backend={b} snapshot={snapshot} quota={snapshot.quotas[b]} columns={columns} t={t} />
            ))}
          </Box>

          {/* Live Traffic + Token & Estimated Spend Summary */}
          <Box flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1} flexGrow={1}>
            <Box justifyContent="space-between" height={1} overflow="hidden" flexShrink={0}>
              <Box flexShrink={1} overflow="hidden">
                <Text bold wrap="truncate-end">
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
              </Box>
              <Box flexShrink={0} marginLeft={1}>
                <Text color="cyan">
                  [{t.filterLabel}: {activeFilter}]
                </Text>
              </Box>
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
                  <Box key={item.id} flexDirection="row" height={1} overflow="hidden" flexShrink={0}>
                    <Box flexShrink={0}>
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
                    </Box>
                    {item.error ? (
                      <Box flexShrink={1} overflow="hidden">
                        <Text color="red" wrap="truncate-end">
                          {' '}
                          {item.error.replace(/\s+/g, ' ')}
                        </Text>
                      </Box>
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
        (() => {
          const contextLenMap = new Map<string, number>();
          for (const m of models) {
            if (m.context_length) contextLenMap.set(m.id, m.context_length);
          }
          const getModelsForBackend = (b: BackendId): string[] => {
            const fromSnap = snapshot.backend_models?.[b];
            if (fromSnap && fromSnap.length > 0) return fromSnap;
            return models.filter((m) => m.id.startsWith(`${b}/`)).map((m) => m.id);
          };

          const selectedBackend = BACKENDS[modelsIdx] ?? BACKENDS[0]!;
          const selectedSt = snapshot.backends[selectedBackend];
          const selectedList = getModelsForBackend(selectedBackend);
          const selectedTotal = selectedSt.disabled ? 0 : Math.max(selectedSt.modelsCount, selectedList.length);
          const selectedBinLine =
            rows >= 20 && (selectedSt.version || selectedSt.binPath)
              ? `${selectedSt.version ?? (selectedSt.installed ? 'installed' : t.statusMissing)}${
                  selectedSt.binPath ? ` · ${selectedSt.binPath}` : ''
                }`
              : null;
          const gridCols = columns >= 115 ? 3 : columns >= 76 ? 2 : 1;
          const availDetailRows = Math.max(2, rows - (selectedBinLine ? 18 : 17));
          const fullCapacity = gridCols * availDetailRows;
          // P2-7: Reserve 1 row for `... (+N more)` whenever models overflow available rows
          const hasOverflow = selectedTotal > fullCapacity;
          const maxShown = hasOverflow ? gridCols * Math.max(1, availDetailRows - 1) : fullCapacity;
          const shownModels = selectedList.slice(0, maxShown);
          const remainingCount = Math.max(0, selectedTotal - shownModels.length);
          const wsSummary =
            snapshot.allowed_workspaces.length > 0 ? snapshot.allowed_workspaces.join(', ') : '(none)';

          return (
            <Box flexDirection="column" flexGrow={1} borderStyle="single" borderColor="gray" paddingX={1}>
              {/* Row 5: Title + compact inline config summary */}
              <Box justifyContent="space-between" height={1} overflow="hidden" flexShrink={0}>
                <Box flexShrink={0}>
                  <Text bold color="cyan">
                    {t.modelsAccessTitle}
                  </Text>
                </Box>
                <Box flexShrink={1} marginLeft={2} overflow="hidden">
                  <Text dimColor wrap="truncate-end">
                    {t.defaultModel}: <Text color="white">{snapshot.default_model}</Text> · {t.yoloLabel}:{' '}
                    <Text color={snapshot.allow_yolo ? 'red' : 'green'}>
                      {snapshot.allow_yolo ? t.enabled : t.disabled}
                    </Text>{' '}
                    · {t.workspacesShort}: <Text color="green">{wsSummary}</Text>
                  </Text>
                </Box>
              </Box>

              {/* Row 6: Table header */}
              <Box flexDirection="row" height={1} overflow="hidden" flexShrink={0}>
                <Box width={16} flexShrink={0}>
                  <Text dimColor bold>
                    {'  '}
                    {t.colProvider}
                  </Text>
                </Box>
                <Box width={16} flexShrink={0}>
                  <Text dimColor bold>
                    {t.colStatus}
                  </Text>
                </Box>
                <Box width={14} flexShrink={0}>
                  <Text dimColor bold>
                    {t.colModelApi}
                  </Text>
                </Box>
                <Box flexGrow={1} overflow="hidden">
                  <Text dimColor bold>
                    {t.colAgent}
                  </Text>
                </Box>
              </Box>

              {/* Rows 7..11: Provider matrix rows */}
              {BACKENDS.map((b, idx) => {
                const st = snapshot.backends[b];
                const sel = idx === modelsIdx;
                const isDisabled = Boolean(st.disabled);
                const dot = isDisabled ? '⊘' : !st.installed ? '✕' : st.loggedIn ? '●' : '○';
                const dotColor = isDisabled ? 'gray' : !st.installed ? 'red' : st.loggedIn ? 'green' : 'yellow';
                const statusLabel = isDisabled
                  ? t.providerDisabled
                  : !st.installed
                    ? t.statusMissing
                    : st.loggedIn
                      ? t.statusReady
                      : t.notLoggedIn;
                const apiMark = isDisabled ? '⊘' : st.modeAEnabled ? '✓' : '✕';
                const apiColor = isDisabled ? 'gray' : st.modeAEnabled ? 'green' : 'red';
                const agentMark = isDisabled ? '⊘' : st.modeBEnabled ? '✓' : '✕';
                const agentColor = isDisabled ? 'gray' : st.modeBEnabled ? 'green' : 'red';

                return (
                  <Box key={b} flexDirection="row" height={1} overflow="hidden" flexShrink={0}>
                    <Box width={16} flexShrink={0}>
                      <Text color={sel ? 'cyan' : undefined} bold={sel}>
                        {sel ? '▸ ' : '  '}
                      </Text>
                      <Text color={dotColor}>{dot} </Text>
                      <Text bold={sel || !isDisabled} color={sel ? 'cyan' : undefined} dimColor={isDisabled && !sel}>
                        {b.padEnd(9)}
                      </Text>
                    </Box>
                    <Box width={16} flexShrink={0}>
                      <Text color={dotColor} dimColor={isDisabled}>
                        {statusLabel}
                      </Text>
                    </Box>
                    <Box width={14} flexShrink={0}>
                      <Text color={apiColor} bold={!isDisabled && st.modeAEnabled} dimColor={isDisabled}>
                        {'   '}
                        {apiMark}
                      </Text>
                    </Box>
                    <Box flexGrow={1} overflow="hidden">
                      <Text color={agentColor} bold={!isDisabled && st.modeBEnabled} dimColor={isDisabled}>
                        {'  '}
                        {agentMark}
                      </Text>
                    </Box>
                  </Box>
                );
              })}

              {/* Selected Provider Full Model List */}
              <Box
                marginTop={1}
                flexDirection="column"
                borderStyle="round"
                borderColor={selectedSt.disabled ? 'gray' : 'cyan'}
                paddingX={1}
                flexGrow={1}
                overflow="hidden"
              >
                <Box justifyContent="space-between" height={1} overflow="hidden" flexShrink={0}>
                  <Text bold color={selectedSt.disabled ? 'gray' : 'cyan'} wrap="truncate-end">
                    {t.modelsDetailHeader(selectedBackend, selectedTotal)}
                  </Text>
                  <Text dimColor>
                    {t.colModelApi}{' '}
                    <Text color={selectedSt.disabled ? 'gray' : selectedSt.modeAEnabled ? 'green' : 'red'}>
                      {selectedSt.disabled ? '⊘' : selectedSt.modeAEnabled ? '✓' : '✕'}
                    </Text>{' '}
                    · {t.colAgent}{' '}
                    <Text color={selectedSt.disabled ? 'gray' : selectedSt.modeBEnabled ? 'green' : 'red'}>
                      {selectedSt.disabled ? '⊘' : selectedSt.modeBEnabled ? '✓' : '✕'}
                    </Text>
                  </Text>
                </Box>

                {selectedBinLine ? (
                  <Box height={1} overflow="hidden" flexShrink={0}>
                    <Text dimColor wrap="truncate-end">
                      {t.cliPathLabel}: {selectedBinLine}
                    </Text>
                  </Box>
                ) : null}

                {selectedSt.disabled ? (
                  <Text dimColor>{t.providerDisabled}</Text>
                ) : shownModels.length === 0 ? (
                  <Text dimColor>{t.noModelsAvailable}</Text>
                ) : (
                  <Box flexDirection="row" flexWrap="wrap" marginTop={0}>
                    {shownModels.map((id) => {
                      const ctx = contextLenMap.get(id);
                      const colW = `${Math.floor(100 / gridCols)}%`;
                      return (
                        <Box key={id} width={colW} paddingRight={1} height={1} overflow="hidden">
                          <Text wrap="truncate-end">
                            <Text color="cyan">• </Text>
                            <Text>{id}</Text>
                            {ctx ? <Text dimColor> ({Math.round(ctx / 1000)}k)</Text> : null}
                          </Text>
                        </Box>
                      );
                    })}
                    {remainingCount > 0 ? (
                      <Box width="100%" height={1}>
                        <Text dimColor>{t.modelsMoreCount(remainingCount)}</Text>
                      </Box>
                    ) : null}
                  </Box>
                )}
              </Box>
            </Box>
          );
        })()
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
                Access: <Text color="blue">agy</Text> ({t.accessAgentOnly}) · <Text color="green">claude</Text> (
                {t.accessApiAgent}) · <Text color="green">codex</Text> ({t.accessApiAgent}) ·{' '}
                <Text color="blue">grok</Text> ({t.accessAgentOnly}) · <Text color="blue">opencode</Text> (
                {t.accessAgentOnly}) | {t.defaultModel}: <Text color="white">{snapshot.default_model}</Text>
              </Text>
            </Box>
          </Box>
        </Box>
      )}

      {/* Footer Hotkeys & Toast */}
      <Box justifyContent="space-between" paddingX={1}>
        <Text dimColor>
          {tab === 'monitor'
            ? t.footerMonitor
            : tab === 'connect'
              ? t.footerConnect
              : tab === 'manage'
                ? t.footerManage
                : t.footerModels}
        </Text>
        {toast ? <Text color="green">{toast}</Text> : null}
      </Box>
    </Box>
  );
}

export async function runTuiApp(options: TuiLaunchOptions): Promise<TuiExitResult> {
  let requestUninstall = false;
  const mouseBus = createMouseEventBus();
  const mouseStdin = createMouseAwareStdin(process.stdin, process.stdout, (ev) => {
    mouseBus.emit(ev);
  });

  const instance = render(
    <GatewayDashboard
      {...options}
      mouseBus={mouseBus}
      onRequestUninstall={() => {
        requestUninstall = true;
      }}
    />,
    {
      stdin: mouseStdin.stdin,
      exitOnCtrlC: false,
      alternateScreen: true,
      incrementalRendering: true,
    },
  );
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
  return { requestUninstall };
}
