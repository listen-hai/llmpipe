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
  tabs: { monitor: string; models: string; connect: string; manage: string };
  tooSmallTitle: (cols: number, rows: number) => string;
  tooSmallHint: string;
  waitingGateway: (url: string, err: string) => string;
  connectingGateway: (url: string) => string;
  startHint: string;
  embedded: string;
  attached: string;
  autostartBadgeOn: string;
  backendsQuotas: string;
  liveTraffic: string;
  filterLabel: string;
  noTraffic: (url: string) => string;
  requestDetail: string;
  modelsAccessTitle: string;
  colProvider: string;
  colStatus: string;
  colModelApi: string;
  colAgent: string;
  statusReady: string;
  statusMissing: string;
  modelsDetailHeader: (backend: string, count: number) => string;
  modelsMoreCount: (n: number) => string;
  noModelsAvailable: string;
  workspacesShort: string;
  cliPathLabel: string;
  defaultModel: string;
  yoloLabel: string;
  enabled: string;
  disabled: string;
  providerDisabled: string;
  providersAllEnabled: (count: number) => string;
  providersDisabledSummary: (disabled: string[]) => string;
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
  manageTitle: string;
  manageSubtitle: string;
  manageAutostartOnRunning: string;
  manageAutostartOnIdle: string;
  manageAutostartOff: string;
  manageAutostartUnsupported: string;
  manageItems: {
    autostart: string;
    providers: string;
    port: string;
    defaultModel: string;
    yolo: string;
    addWorkspace: string;
    clearWorkspaces: string;
    rotateToken: string;
    update: string;
    upgradeCli: string;
    restart: string;
    reset: string;
    uninstall: string;
  };
  managePrompts: {
    providers: string;
    providersHint: string;
    upgradeCli: string;
    upgradeCliHint: string;
    port: string;
    defaultModel: string;
    addWorkspace: string;
    confirmEnableYolo: string;
    confirmDisableAutostart: string;
    confirmClearWs: string;
    confirmRotate: string;
    confirmUpdate: string;
    confirmReset: string;
    confirmUninstall: (homeDir: string) => string;
    inputHint: string;
    confirmHint: string;
  };
  manageMessages: {
    envOverrideWarn: (envName: string) => string;
    autostartEnabled: (startedNow: boolean) => string;
    autostartDisabled: string;
    providerToggled: (name: string, enabled: boolean) => string;
    providerDisabledDefaultWarn: (name: string, defaultModel: string) => string;
    portSaved: (port: number) => string;
    invalidPort: string;
    modelSaved: (model: string) => string;
    yoloToggled: (on: boolean) => string;
    wsAdded: (dir: string) => string;
    wsInvalid: (msg: string) => string;
    wsCleared: string;
    tokenRotated: string;
    updating: string;
    updateFailed: (msg: string) => string;
    upgradingCli: (name: string, cmd: string) => string;
    upgradeCliFailed: (name: string, msg: string) => string;
    restarting: string;
    restarted: (url: string) => string;
    restartUnmanaged: string;
    restartFailed: (msg: string) => string;
    resetDone: string;
    cancelled: string;
  };
  footerMonitor: string;
  footerConnect: string;
  footerModels: string;
  footerManage: string;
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
    grok: string;
  };
}

export const TUI_STRINGS: Record<UiLang, TuiStrings> = {
  en: {
    tabs: { monitor: '[1] Monitor', models: '[2] Models', connect: '[3] Connect', manage: '[4] Manage' },
    tooSmallTitle: (c, r) => `Terminal too small (${c}x${r})`,
    tooSmallHint: 'Resize to at least 55x14 to view llmpipe TUI, or press q to quit.',
    waitingGateway: (u, e) => `Waiting for gateway at ${u} (${e})...`,
    connectingGateway: (u) => `Connecting to ${u}...`,
    startHint: 'Start gateway with `llmpipe serve` or `llmpipe serve --tui`',
    embedded: '[embedded]',
    attached: '[attached]',
    autostartBadgeOn: '[autostart]',
    backendsQuotas: 'BACKENDS & QUOTAS',
    liveTraffic: 'LIVE TRAFFIC',
    filterLabel: 'Filter',
    noTraffic: (u) => `No traffic yet. Send requests to ${u}/v1/chat/completions, /v1/responses, or /mcp`,
    requestDetail: 'REQUEST DETAIL',
    modelsAccessTitle: 'PROVIDERS & MODELS',
    colProvider: 'PROVIDER',
    colStatus: 'STATUS',
    colModelApi: 'MODEL API',
    colAgent: 'AGENT',
    statusReady: 'ready',
    statusMissing: 'missing',
    modelsDetailHeader: (b, n) => `${b} — ${n} model${n === 1 ? '' : 's'}`,
    modelsMoreCount: (n) => `... (+${n} more)`,
    noModelsAvailable: 'No models available',
    workspacesShort: 'Workspaces',
    cliPathLabel: 'CLI',
    defaultModel: 'Default Model',
    yoloLabel: 'YOLO',
    enabled: 'ENABLED',
    disabled: 'disabled',
    providerDisabled: 'disabled',
    providersAllEnabled: (n) => `all ${n} enabled`,
    providersDisabledSummary: (d) => `${d.length} disabled (${d.join(', ')})`,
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
    manageTitle: 'GATEWAY SETTINGS & LIFECYCLE (LOCAL ONLY)',
    manageSubtitle: 'Local process actions — never exposed over HTTP. Safe zero-residue uninstall.',
    manageAutostartOnRunning: 'ON (running)',
    manageAutostartOnIdle: 'ON (starts on login)',
    manageAutostartOff: 'OFF',
    manageAutostartUnsupported: 'unsupported OS',
    manageItems: {
      autostart: 'Auto-start on login',
      providers: 'Enable / Disable Providers',
      port: 'Listen Port',
      defaultModel: 'Default Model',
      yolo: 'Allow YOLO permission',
      addWorkspace: 'Add Allowed Workspace',
      clearWorkspaces: 'Clear Allowed Workspaces',
      rotateToken: 'Rotate Agent Bearer Token',
      update: 'Check & Update llmpipe',
      upgradeCli: 'Upgrade Backend CLI',
      restart: 'Restart Gateway',
      reset: 'Reset Config to Defaults',
      uninstall: 'Uninstall llmpipe Completely',
    },
    managePrompts: {
      providers: 'Enable or disable providers (hot-applied immediately):',
      providersHint: '[↑↓] move   [Space / Enter / 1-5] toggle   [Esc] close',
      upgradeCli: 'Select a provider CLI to upgrade via its official updater:',
      upgradeCliHint: '[↑↓] move   [Enter / 1-5] upgrade selected   [Esc] close',
      port: 'Enter new loopback port (1-65535)',
      defaultModel: 'Enter default Model API model (e.g. codex/gpt-6.2-sol or claude/sonnet)',
      addWorkspace: 'Enter workspace directory path (or * for any directory)',
      confirmEnableYolo: 'Enable unsandboxed YOLO permission mode for Coding Agent requests?',
      confirmDisableAutostart: 'Disable login auto-start and stop the background service?',
      confirmClearWs: 'Clear all saved Coding Agent workspaces?',
      confirmRotate: 'Generate a new Agent Bearer token (old token will stop working after restart)?',
      confirmUpdate: 'Fetch latest llmpipe from GitHub and rebuild now?',
      confirmReset: 'Delete config.json and rotate Agent token to factory defaults?',
      confirmUninstall: (h) => `Type "uninstall" to remove llmpipe, autostart service & ${h} (logins untouched)`,
      inputHint: '[Enter] save   [Esc] cancel',
      confirmHint: '[y / Enter] confirm   [n / Esc] cancel',
    },
    manageMessages: {
      envOverrideWarn: (e) => `Saved, but ${e} env var currently overrides config.json`,
      autostartEnabled: (now) =>
        now ? 'Autostart enabled & background service started' : 'Autostart registered (will start on login)',
      autostartDisabled: 'Autostart disabled & service file removed',
      providerToggled: (name, on) => `Provider "${name}" ${on ? 'enabled' : 'disabled'} (hot-applied)`,
      providerDisabledDefaultWarn: (name, model) =>
        `Disabled "${name}" — warning: default model "${model}" uses it`,
      portSaved: (p) => `Saved port ${p} — select "Restart Gateway" to apply`,
      invalidPort: 'Port must be an integer between 1 and 65535',
      modelSaved: (m) => `Saved default model "${m}" — restart gateway to apply`,
      yoloToggled: (on) => `YOLO ${on ? 'ENABLED' : 'disabled'} (hot-applied)`,
      wsAdded: (d) => `Added workspace ${d} (hot-applied)`,
      wsInvalid: (m) => `Invalid workspace: ${m}`,
      wsCleared: 'Cleared all saved workspaces (hot-applied)',
      tokenRotated: 'Rotated Agent token — select "Restart Gateway" to apply',
      updating: 'Checking & updating llmpipe...',
      updateFailed: (m) => `Update failed: ${m}`,
      upgradingCli: (name, cmd) => `Upgrading ${name} via \`${cmd}\`...`,
      upgradeCliFailed: (name, msg) => `${name} upgrade failed: ${msg}`,
      restarting: 'Restarting gateway...',
      restarted: (u) => `Gateway restarted on ${u}`,
      restartUnmanaged: 'External gateway is not service-managed — enable Autostart or run `llmpipe serve --tui`',
      restartFailed: (m) => `Restart failed: ${m}`,
      resetDone: 'Config reset to defaults — restart gateway to apply',
      cancelled: 'Cancelled',
    },
    footerMonitor: '[↑↓/wheel] select  [Enter/click] details  [f] filter  [r] refresh  [c] clear  [l] 中文  [1-4] tabs  [q] quit',
    footerConnect: '[y/click] copy URL  [t/click] copy token  [s] reveal  [l] 中文  [1-4] tabs  [q] quit',
    footerModels: '[↑↓/click] select  [Space] toggle  [r] refresh  [l] 中文  [1-4] tabs  [q] quit',
    footerManage: '[↑↓/wheel] select  [Enter/click] run  [l] 中文  [1-4] tabs  [q] quit',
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
      mcp: 'codex, claude, agy, opencode, grok · agent_run/start/result/cancel, gateway_quotas',
      agentsRun: 'codex, claude, agy, opencode, grok · REST mirror (read-only / ws-write / yolo)',
      quotas: 'normalized 5h/weekly quotas & estimated spend (?refresh=1)',
      logs: 'metadata-only request logs & token usage (DELETE to clear)',
      events: 'real-time SSE (snapshot, request, quota, status)',
    },
    accessCapabilities: {
      codex: 'Model API (/v1/chat, /v1/responses) + Coding Agent (/mcp, /v1/agents)',
      claude: 'Model API (/v1/chat, /v1/responses) + Coding Agent (/mcp, /v1/agents)',
      agy: 'Coding Agent only (agy acp via /mcp, /v1/agents)',
      opencode: 'Coding Agent only (opencode acp via /mcp, /v1/agents)',
      grok: 'Coding Agent only (grok agent stdio · read-only/yolo)',
    },
  },
  zh: {
    tabs: { monitor: '[1] 监控', models: '[2] 模型', connect: '[3] 接入', manage: '[4] 管理' },
    tooSmallTitle: (c, r) => `终端窗口过小 (${c}x${r})`,
    tooSmallHint: '请将终端调整至至少 55x14，或按 q 退出。',
    waitingGateway: (u, e) => `等待网关 ${u} (${e})...`,
    connectingGateway: (u) => `正在连接 ${u}...`,
    startHint: '请运行 `llmpipe serve` 或 `llmpipe serve --tui` 启动网关',
    embedded: '[内嵌网关]',
    attached: '[已挂载]',
    autostartBadgeOn: '[开机自启]',
    backendsQuotas: '后端状态与配额',
    liveTraffic: '实时请求流',
    filterLabel: '筛选',
    noTraffic: (u) => `暂无请求流量。可发送请求至 ${u}/v1/chat/completions、/v1/responses 或 /mcp`,
    requestDetail: '请求详情',
    modelsAccessTitle: '后端与模型一览',
    colProvider: '后端',
    colStatus: '状态',
    colModelApi: '模型接口',
    colAgent: '代理',
    statusReady: '就绪',
    statusMissing: '未安装',
    modelsDetailHeader: (b, n) => `${b} — 共 ${n} 个模型`,
    modelsMoreCount: (n) => `...（还有 ${n} 个）`,
    noModelsAvailable: '暂无可用模型',
    workspacesShort: '工作区',
    cliPathLabel: '路径',
    defaultModel: '默认模型',
    yoloLabel: 'YOLO',
    enabled: '已开启',
    disabled: '未开启',
    providerDisabled: '已禁用',
    providersAllEnabled: (n) => `全部 ${n} 个已启用`,
    providersDisabledSummary: (d) => `已禁用 ${d.length} 个 (${d.join(', ')})`,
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
    manageTitle: '网关设置与生命周期管理（仅本地进程执行）',
    manageSubtitle: '所有修改/自启/卸载均仅在本地 TUI 进程执行，不暴露任何 HTTP 接口。',
    manageAutostartOnRunning: '已开启（运行中）',
    manageAutostartOnIdle: '已开启（下次登录自启）',
    manageAutostartOff: '未开启',
    manageAutostartUnsupported: '当前系统不支持',
    manageItems: {
      autostart: '开机自启（后台常驻）',
      providers: '开关后端 Provider',
      port: '修改监听端口',
      defaultModel: '修改默认模型',
      yolo: '允许 YOLO 权限模式',
      addWorkspace: '添加工作区白名单',
      clearWorkspaces: '清空工作区白名单',
      rotateToken: '重置 Agent Token',
      update: '检查并更新 llmpipe',
      upgradeCli: '升级后端 CLI（单选）',
      restart: '重启网关',
      reset: '重置配置（恢复默认）',
      uninstall: '彻底卸载 llmpipe',
    },
    managePrompts: {
      providers: '启用或禁用指定 Provider（修改后立即热生效）：',
      providersHint: '[↑↓] 移动   [空格 / 回车 / 1-5] 切换开关   [Esc] 关闭',
      upgradeCli: '选择单个后端 CLI，调用其官方原生命令升级：',
      upgradeCliHint: '[↑↓] 移动   [回车 / 1-5] 升级选中项   [Esc] 关闭',
      port: '输入新的本地监听端口 (1-65535)',
      defaultModel: '输入默认模型（例如 codex/gpt-6.2-sol 或 claude/sonnet）',
      addWorkspace: '输入允许访问的目录路径（或输入 * 允许任意目录）',
      confirmEnableYolo: '确定开启无沙箱 YOLO 权限模式？（允许 Coding Agent 免审批执行命令与写入）',
      confirmDisableAutostart: '确定关闭开机自启并停止后台常驻服务？',
      confirmClearWs: '确定清空所有已保存的 Coding Agent 工作区白名单？',
      confirmRotate: '确定重新生成 Agent Token？（重启网关后旧 Token 将失效）',
      confirmUpdate: '确定从 GitHub 拉取最新版本并重新编译？',
      confirmReset: '确定删除 config.json 并重置 Agent Token 为出厂默认？',
      confirmUninstall: (h) => `请输入 "uninstall" 确认彻底删除 llmpipe、自启服务与 ${h}（不碰个人登录态）`,
      inputHint: '[回车] 保存   [Esc] 取消',
      confirmHint: '[y / 回车] 确认   [n / Esc] 取消',
    },
    manageMessages: {
      envOverrideWarn: (e) => `已保存，但当前环境变量 ${e} 优先级更高`,
      autostartEnabled: (now) => (now ? '开机自启已开启并启动后台服务' : '已注册开机自启（下次登录自动生效）'),
      autostartDisabled: '已关闭开机自启并删除服务文件',
      providerToggled: (name, on) => `Provider "${name}" 已${on ? '启用' : '禁用'}（立即热生效）`,
      providerDisabledDefaultWarn: (name, model) =>
        `已禁用 "${name}" — 注意：默认模型 "${model}" 依赖该后端`,
      portSaved: (p) => `端口已保存为 ${p} — 请选择「重启网关」生效`,
      invalidPort: '端口必须是 1 到 65535 之间的整数',
      modelSaved: (m) => `默认模型已保存为 "${m}" — 重启网关后生效`,
      yoloToggled: (on) => `YOLO 权限已${on ? '开启' : '关闭'}（立即热生效）`,
      wsAdded: (d) => `已添加工作区 ${d}（立即热生效）`,
      wsInvalid: (m) => `目录无效: ${m}`,
      wsCleared: '已清空工作区白名单（立即热生效）',
      tokenRotated: 'Agent Token 已重新生成 — 请选择「重启网关」生效',
      updating: '正在检查并更新 llmpipe...',
      updateFailed: (m) => `更新失败: ${m}`,
      upgradingCli: (name, cmd) => `正在通过 \`${cmd}\` 升级 ${name}...`,
      upgradeCliFailed: (name, msg) => `${name} 升级失败: ${msg}`,
      restarting: '正在重启网关...',
      restarted: (u) => `网关已在 ${u} 重启完成`,
      restartUnmanaged: '当前连接的网关不是托管服务 — 请开启「开机自启」或改用 `llmpipe serve --tui`',
      restartFailed: (m) => `重启失败: ${m}`,
      resetDone: '配置已重置为默认 — 重启网关后生效',
      cancelled: '已取消',
    },
    footerMonitor: '[↑↓/滚轮] 选择  [回车/点击] 详情  [f] 筛选  [r] 刷新  [c] 清屏  [l] EN  [1-4] 切换  [q] 退出',
    footerConnect: '[y/点击] 复制地址  [t/点击] 复制Token  [s] 显隐  [l] EN  [1-4] 切换  [q] 退出',
    footerModels: '[↑↓/点击] 选择  [空格] 开关  [r] 刷新  [l] EN  [1-4] 切换  [q] 退出',
    footerManage: '[↑↓/滚轮] 选择  [回车/点击] 执行  [l] EN  [1-4] 切换  [q] 退出',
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
      mcp: 'codex, claude, agy, opencode, grok · agent_run/start/result/cancel、gateway_quotas',
      agentsRun: 'codex, claude, agy, opencode, grok · REST 镜像（read-only / ws-write / yolo）',
      quotas: '归一化 5h/周配额与估算 API 花费 (?refresh=1)',
      logs: '仅元数据的请求日志与 Token 统计 (DELETE 清空)',
      events: '实时 SSE 事件流 (snapshot, request, quota, status)',
    },
    accessCapabilities: {
      codex: '模型接口 (/v1/chat, /v1/responses) + Coding Agent (/mcp, /v1/agents)',
      claude: '模型接口 (/v1/chat, /v1/responses) + Coding Agent (/mcp, /v1/agents)',
      agy: '仅 Coding Agent (agy acp · /mcp, /v1/agents)',
      opencode: '仅 Coding Agent (opencode acp · /mcp, /v1/agents)',
      grok: '仅 Coding Agent (grok agent stdio · read-only/yolo)',
    },
  },
};
