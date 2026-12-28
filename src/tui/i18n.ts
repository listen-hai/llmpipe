export type UiLang = 'en' | 'zh';

export function detectInitialLang(env: NodeJS.ProcessEnv = process.env): UiLang {
  const explicit = env.LLMPIPE_LANG?.trim().toLowerCase();
  if (explicit === 'zh' || explicit?.startsWith('zh-') || explicit?.startsWith('zh_')) return 'zh';
  if (explicit === 'en' || explicit?.startsWith('en-') || explicit?.startsWith('en_')) return 'en';
  const locale = (env.LC_ALL || env.LC_MESSAGES || env.LANG || '').toLowerCase();
  if (locale.startsWith('zh')) return 'zh';
  return 'en';
}

export interface TuiStrings {
  tabs: { monitor: string; models: string; connect: string };
  tooSmallTitle: (cols: number, rows: number) => string;
  tooSmallHint: string;
  waitingGateway: (url: string, err: string) => string;
  connectingGateway: (url: string) => string;
  startHint: string;
  embedded: string;
  attached: string;
  backendsQuotas: string;
  liveTraffic: string;
  filterLabel: string;
  noTraffic: (url: string) => string;
  requestDetail: string;
  modelsAccessTitle: string;
  backendAccessHeader: string;
  workspacesHeader: string;
  advertisedModelsHeader: (n: number) => string;
  defaultModel: string;
  toolPrefix: string;
  yoloLabel: string;
  enabled: string;
  disabled: string;
  noneConfigured: string;
  workspaceTip: string;
  connectionTitle: string;
  tokensVisible: string;
  tokensMasked: string;
  toggleHint: string;
  openaiBaseUrl: string;
  apiToken: string;
  mcpEndpoint: string;
  agentToken: string;
  endpointsTitle: string;
  colEndpoint: string;
  colAccess: string;
  colSupports: string;
  accessApiAgent: string;
  accessAgentOnly: string;
  accessApiOnly: string;
  accessOff: string;
  accessModelApi: string;
  accessCodingAgent: string;
  accessMonitor: string;
  noQuotaYet: string;
  notLoggedIn: string;
  modelsViaAcp: (n: number) => string;
  estApiValue: string;
  footerMonitor: string;
  footerConnect: string;
  footerModels: string;
  toastRefreshing: string;
  toastRefreshed: string;
  toastRefreshFailed: (msg: string) => string;
  toastLogsCleared: string;
  toastClearFailed: string;
  toastCopiedUrl: (url: string) => string;
  toastCopiedToken: string;
  toastCopyUnavailable: string;
  toastLangSwitched: string;
  endpointSupports: {
    chat: string;
    responses: string;
    models: string;
    mcp: string;
    agentsRun: string;
    quotas: string;
    logs: string;
    events: string;
  };
  accessCapabilities: {
    codex: string;
    claude: string;
    agy: string;
    opencode: string;
  };
}

export const TUI_STRINGS: Record<UiLang, TuiStrings> = {
  en: {
    tabs: { monitor: '[1] Monitor', models: '[2] Models & Access', connect: '[3] Connect' },
    tooSmallTitle: (c, r) => `Terminal too small (${c}x${r})`,
    tooSmallHint: 'Resize to at least 55x14 to view llmpipe TUI, or press q to quit.',
    waitingGateway: (u, e) => `Waiting for gateway at ${u} (${e})...`,
    connectingGateway: (u) => `Connecting to ${u}...`,
    startHint: 'Start gateway with `llmpipe serve` or `llmpipe serve --tui`',
    embedded: '[embedded]',
    attached: '[attached]',
    backendsQuotas: 'BACKENDS & QUOTAS',
    liveTraffic: 'LIVE TRAFFIC',
    filterLabel: 'Filter',
    noTraffic: (u) => `No traffic yet. Send requests to ${u}/v1/chat/completions, /v1/responses, or /mcp`,
    requestDetail: 'REQUEST DETAIL',
    modelsAccessTitle: 'BACKENDS, ACCESS & MODELS',
    backendAccessHeader: 'Backend Access',
    workspacesHeader: 'Allowed Agent Workspaces',
    advertisedModelsHeader: (n) => `OpenAI Model API Models (${n})`,
    defaultModel: 'Default Model',
    toolPrefix: 'Claude Tool Prefix',
    yoloLabel: 'YOLO',
    enabled: 'ENABLED',
    disabled: 'disabled',
    noneConfigured: '(none — run `llmpipe workspace add <dir>`)',
    workspaceTip: 'Hot-manage workspaces anytime: `llmpipe workspace add <dir>` (no restart)',
    connectionTitle: 'CONNECTION',
    tokensVisible: 'visible',
    tokensMasked: 'masked',
    toggleHint: '[s] toggle',
    openaiBaseUrl: 'OpenAI Base URL: ',
    apiToken: 'API Token:   ',
    mcpEndpoint: 'MCP Endpoint:    ',
    agentToken: 'Agent Token: ',
    endpointsTitle: 'ENDPOINTS & ACCESS',
    colEndpoint: 'ENDPOINT',
    colAccess: 'ACCESS',
    colSupports: 'SUPPORTS',
    accessApiAgent: 'API+Agent',
    accessAgentOnly: 'Agent',
    accessApiOnly: 'API',
    accessOff: 'off',
    accessModelApi: 'Model API',
    accessCodingAgent: 'Agent',
    accessMonitor: 'Monitor',
    noQuotaYet: 'no quota telemetry yet',
    notLoggedIn: 'not logged in',
    modelsViaAcp: (n) => `${n} models via opencode acp`,
    estApiValue: 'est.',
    footerMonitor: '[↑↓/wheel] select  [Enter/click] details  [f] filter  [r] refresh  [c] clear  [l] 中文  [1-3] tabs  [q] quit',
    footerConnect: '[y/click] copy URL  [t/click] copy token  [s] reveal  [l] 中文  [1-3] tabs  [q] quit',
    footerModels: '[r] refresh  [l] 中文  [1-3] tabs  [q] quit',
    toastRefreshing: 'Refreshing quotas & models...',
    toastRefreshed: 'Quotas & models refreshed',
    toastRefreshFailed: (m) => `Refresh failed: ${m}`,
    toastLogsCleared: 'Logs cleared',
    toastClearFailed: 'Failed to clear logs',
    toastCopiedUrl: (u) => `Copied ${u}`,
    toastCopiedToken: 'Copied Agent Bearer token',
    toastCopyUnavailable: 'Clipboard copy unavailable',
    toastLangSwitched: 'Switched to English',
    endpointSupports: {
      chat: 'codex, claude · stream, tools, reasoning, json_schema(codex), img/pdf',
      responses: 'codex, claude · SSE, previous_response_id, tools, json_schema(codex)',
      models: 'available OpenAI Model API models',
      mcp: 'codex, claude, agy, opencode · agent_run/start/result/cancel, gateway_quotas',
      agentsRun: 'codex, claude, agy, opencode · REST mirror (read-only / ws-write / yolo)',
      quotas: 'normalized 5h/weekly quotas & estimated spend (?refresh=1)',
      logs: 'metadata-only request logs & token usage (DELETE to clear)',
      events: 'real-time SSE (snapshot, request, quota, status)',
    },
    accessCapabilities: {
      codex: 'Model API (/v1/chat, /v1/responses) + Coding Agent (/mcp, /v1/agents)',
      claude: 'Model API (/v1/chat, /v1/responses) + Coding Agent (/mcp, /v1/agents)',
      agy: 'Coding Agent only (agy acp via /mcp, /v1/agents)',
      opencode: 'Coding Agent only (opencode acp via /mcp, /v1/agents)',
    },
  },
  zh: {
    tabs: { monitor: '[1] 实时监控', models: '[2] 模型与权限', connect: '[3] 接入信息' },
    tooSmallTitle: (c, r) => `终端窗口过小 (${c}x${r})`,
    tooSmallHint: '请将终端调整至至少 55x14，或按 q 退出。',
    waitingGateway: (u, e) => `等待网关 ${u} (${e})...`,
    connectingGateway: (u) => `正在连接 ${u}...`,
    startHint: '请运行 `llmpipe serve` 或 `llmpipe serve --tui` 启动网关',
    embedded: '[内嵌网关]',
    attached: '[已挂载]',
    backendsQuotas: '后端状态与配额',
    liveTraffic: '实时请求流',
    filterLabel: '筛选',
    noTraffic: (u) => `暂无请求流量。可发送请求至 ${u}/v1/chat/completions、/v1/responses 或 /mcp`,
    requestDetail: '请求详情',
    modelsAccessTitle: '后端接入能力、工作区与模型',
    backendAccessHeader: '各后端支持的访问方式',
    workspacesHeader: 'Coding Agent 允许工作区白名单',
    advertisedModelsHeader: (n) => `OpenAI Model API 可用模型 (${n})`,
    defaultModel: '默认模型',
    toolPrefix: 'Claude 工具前缀',
    yoloLabel: 'YOLO',
    enabled: '已开启',
    disabled: '未开启',
    noneConfigured: '(未配置 — 运行 `llmpipe workspace add <目录>` 添加)',
    workspaceTip: '运行期随时热管理白名单：`llmpipe workspace add <目录>`（无需重启）',
    connectionTitle: '连接配置',
    tokensVisible: '已显示',
    tokensMasked: '已隐藏',
    toggleHint: '[s] 切换',
    openaiBaseUrl: 'OpenAI 地址: ',
    apiToken: 'API Token:   ',
    mcpEndpoint: 'MCP 端点:    ',
    agentToken: 'Agent Token: ',
    endpointsTitle: '接口与接入方式一览',
    colEndpoint: '接口路径',
    colAccess: '接入方式',
    colSupports: '支持能力',
    accessApiAgent: 'API+Agent',
    accessAgentOnly: '仅Agent',
    accessApiOnly: '仅API',
    accessOff: '不可用',
    accessModelApi: '模型接口',
    accessCodingAgent: '代理委托',
    accessMonitor: '状态监控',
    noQuotaYet: '暂无配额数据',
    notLoggedIn: '未登录',
    modelsViaAcp: (n) => `opencode acp 已就绪 (${n} 个模型)`,
    estApiValue: '估算',
    footerMonitor: '[↑↓/滚轮] 选择  [回车/点击] 详情  [f] 筛选  [r] 刷新  [c] 清屏  [l] EN  [1-3] 切换  [q] 退出',
    footerConnect: '[y/点击] 复制地址  [t/点击] 复制Token  [s] 显隐  [l] EN  [1-3] 切换  [q] 退出',
    footerModels: '[r] 刷新  [l] EN  [1-3] 切换  [q] 退出',
    toastRefreshing: '正在刷新配额与模型...',
    toastRefreshed: '配额与模型已刷新',
    toastRefreshFailed: (m) => `刷新失败: ${m}`,
    toastLogsCleared: '请求日志已清空',
    toastClearFailed: '清空日志失败',
    toastCopiedUrl: (u) => `已复制 ${u}`,
    toastCopiedToken: '已复制 Agent Bearer Token',
    toastCopyUnavailable: '系统剪贴板不可用',
    toastLangSwitched: '已切换为中文',
    endpointSupports: {
      chat: 'codex, claude · 流式、原生工具调用、思考过程、json_schema(codex)、图片/PDF',
      responses: 'codex, claude · SSE、previous_response_id、工具调用、json_schema(codex)',
      models: '列出 OpenAI Model API 可用模型',
      mcp: 'codex, claude, agy, opencode · agent_run/start/result/cancel、gateway_quotas',
      agentsRun: 'codex, claude, agy, opencode · REST 镜像（read-only / ws-write / yolo）',
      quotas: '归一化 5h/周配额与估算 API 花费 (?refresh=1)',
      logs: '仅元数据的请求日志与 Token 统计 (DELETE 清空)',
      events: '实时 SSE 事件流 (snapshot, request, quota, status)',
    },
    accessCapabilities: {
      codex: '模型接口 (/v1/chat, /v1/responses) + Coding Agent (/mcp, /v1/agents)',
      claude: '模型接口 (/v1/chat, /v1/responses) + Coding Agent (/mcp, /v1/agents)',
      agy: '仅 Coding Agent (agy acp · /mcp, /v1/agents)',
      opencode: '仅 Coding Agent (opencode acp · /mcp, /v1/agents)',
    },
  },
};
