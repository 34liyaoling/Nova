import {
  ToolExecutionResult,
  FileChangeSummary,
  FileChangesByTurn,
  TurnFileSummary,
  TurnFileSummaryItem,
  TurnRestoreResult,
  SkillInfo,
  SkillOpResult,
  SkillScope,
  MemoryEntry,
  MemoryReadResult,
  MemoryOpResult,
  McpToolInfo,
  McpCallResult,
  McpStatusInfo,
  SelectFilesResult,
  SelectImagesResult,
  CachedConversationImages,
  RuntimeProbeResult,
  RuntimePrefsView,
  ConfigurableRuntime,
  RuntimeInstallProgress,
  RuntimeInstallResult,
  SandboxStatus,
  SandboxFileAccess,
  SandboxApprovalPolicy,
  SandboxOpKind,
  SandboxRule,
  SandboxConfirmRequest,
  PluginDirResult,
  PluginInstallResult,
  PluginManifest,
  PluginType,
  AgentScanResult,
  ActionProfile,
  DescribeActionResult,
  DescribeActionRequest,
  Decision,
} from '../shared/types'
import type { UpdateStatus } from '../shared/update'

interface NovaAPI {
  isElectron: boolean
  /** process.platform 的值：'darwin' | 'win32' | 'linux' | … */
  platform: string
  /** 窗口是否启用了 Mica 系统背景材质（仅 Win11 22H2+ 为 true） */
  mica: boolean
  readFile(
    path: string,
    conversationId?: number,
    offset?: number,
    limit?: number
  ): Promise<ToolExecutionResult>
  writeFile(
    path: string,
    content: string,
    conversationId?: number
  ): Promise<ToolExecutionResult>
  editFile(
    path: string,
    oldText: string,
    newText: string,
    conversationId?: number
  ): Promise<ToolExecutionResult>
  runCommand(
    command: string,
    cwd?: string,
    conversationId?: number,
    timeoutMs?: number,
    background?: boolean
  ): Promise<ToolExecutionResult>
  /** 增量读取后台任务输出；waitMs 到期返回快照（不是失败），cursor 传上次的 nextCursor。 */
  getTaskOutput(taskId: string, waitMs?: number, cursor?: number): Promise<ToolExecutionResult>
  /** 终止后台任务（按进程树）。 */
  killTask(taskId: string): Promise<ToolExecutionResult>
  /**
   * 探测本机运行时（Python / Node / Java / Git），同时返回可直接上行的环境事实块。
   * 只读、无副作用，不走授权流程。
   */
  probeRuntime(force?: boolean): Promise<RuntimeProbeResult>
  /** 安装 Nova 私有 Python（约 21MB 下载）。 */
  installPython(): Promise<RuntimeInstallResult>
  /** 取消进行中的安装。 */
  cancelPythonInstall(): Promise<{ ok: boolean }>
  /** 在文件管理器中打开运行时目录。 */
  openRuntimeDir(): Promise<{ ok: boolean; message?: string }>
  getRuntimePrefs(): Promise<RuntimePrefsView>
  setRuntimePrefs(patch: {
    rootDir?: string | null
    overrides?: Partial<Record<ConfigurableRuntime, string | null>>
  }): Promise<RuntimePrefsView>
  pickPath(kind: 'exe' | 'dir', title?: string): Promise<{ canceled: boolean; path: string | null }>
  /** 订阅安装进度，返回取消订阅函数。 */
  onRuntimeInstallProgress(cb: (p: RuntimeInstallProgress) => void): () => void
  /**
   * 取消链路：杀掉该会话全部在跑的 run_command（kill 进程树）。
   * killed=0 表示当前没有在跑的命令。
   */
  cancelRunningCommands(conversationId: number): Promise<{ killed: number }>
  listDirectory(path: string, conversationId?: number): Promise<ToolExecutionResult>
  /** 在会话工作目录里按文件名搜索；只返回相对路径。 */
  searchFiles(
    conversationId: number,
    query: string
  ): Promise<{ ok: boolean; files?: string[]; error?: string }>

  /** 扫描全局 + 局部技能目录（合并去重，局部覆盖全局）。 */
  scanSkills(projectPath?: string | null, userId?: number | null): Promise<SkillInfo[]>
  /** 读取技能正文或附加文件（file 缺省为 SKILL.md）。 */
  runSkill(
    name: string,
    file?: string,
    conversationId?: number,
    projectPath?: string | null,
    userId?: number | null
  ): Promise<ToolExecutionResult>
  /** 写回技能 SKILL.md。 */
  writeSkillFile(
    name: string,
    scope: SkillScope,
    content: string,
    projectPath?: string | null
  ): Promise<SkillOpResult>
  /** 新建技能目录与模板 SKILL.md。 */
  createSkill(
    name: string,
    description: string,
    scope: SkillScope,
    projectPath?: string | null
  ): Promise<SkillOpResult>
  /** 删除技能目录（递归）。 */
  deleteSkill(
    name: string,
    scope: SkillScope,
    projectPath?: string | null
  ): Promise<SkillOpResult>
  /** 读取本项目全部记忆条目；文件不存在时返回空集。 */
  readProjectMemory(
    projectPath?: string | null,
    conversationId?: number
  ): Promise<MemoryReadResult>
  /** 新增或更新一个条目（同标题视为同一条，覆盖正文）。 */
  saveProjectMemory(
    title: string,
    content: string,
    projectPath?: string | null,
    conversationId?: number
  ): Promise<MemoryOpResult>
  /** 删除一个条目。 */
  deleteProjectMemory(
    title: string,
    projectPath?: string | null,
    conversationId?: number
  ): Promise<MemoryOpResult>
  selectFolder(): Promise<{ canceled: boolean; path?: string }>
  /** 选择要附加的文本/代码文件（多选），返回读取后的内容；二进制/超大文件进 skipped。 */
  selectFiles(): Promise<SelectFilesResult>
  selectImages(): Promise<SelectImagesResult>
  /** 把本轮图片写一份到本机会话目录，返回同序路径；失败项为 null，不阻断发送。 */
  /** 读取本机图片副本（只允许 ~/.nova/images 下的路径）。 */
  readLocalImage(path: string): Promise<{ ok: boolean; dataUrl?: string; error?: string }>
  cacheConversationImages(payload: {
    conversationId: number
    images: Array<{ mime: string; dataBase64: string }>
  }): Promise<CachedConversationImages>
  setProjectPath(
    path: string | null
  ): Promise<{ ok: boolean; projectPath: string | null; error?: string }>
  setSandboxPermission(
    level: 'readonly' | 'standard' | 'full'
  ): Promise<{ ok: boolean; permission: 'readonly' | 'standard' | 'full' }>
  /** 查询主进程当前沙箱档位（权威值，启动对齐用）。 */
  getSandboxPermission(): Promise<{ permission: 'readonly' | 'standard' | 'full' }>
  /** 读取沙箱设置（确认框等待时长等）。 */
  getSandboxSettings(): Promise<{
    confirmTimeoutSec: number
    minConfirmTimeoutSec: number
    maxConfirmTimeoutSec: number
  }>
  /** 更新沙箱设置（主进程 clamp 后落盘，返回生效值）。 */
  setSandboxSettings(patch: {
    confirmTimeoutSec?: number
  }): Promise<{ confirmTimeoutSec: number }>

  // ── 权限中心 ────────────────────────────────────────────────────────────
  /** 一次拉全：两维、两个超时、已授权清单、规则表。 */
  getSandboxStatus(): Promise<SandboxStatus>
  /** 设置两维；放宽方向会触发原生确认，取消时 ok:false（status 仍为旧值）。 */
  setSandboxMode(patch: {
    fileAccess?: SandboxFileAccess
    approvalPolicy?: SandboxApprovalPolicy
  }): Promise<{ ok: boolean; status: SandboxStatus }>
  revokeSandboxGrant(
    root: string,
    kinds?: SandboxOpKind[]
  ): Promise<{ grants: SandboxStatus['grants'] }>
  revokeAllSandboxGrants(): Promise<{ grants: SandboxStatus['grants'] }>
  upsertSandboxRule(rule: SandboxRule): Promise<{
    ok: boolean
    rules: SandboxRule[]
    /** rejected = 写法不被接受（危险工具/裸通配/超长）；cancelled = 用户在系统确认里取消。 */
    reason?: 'rejected' | 'cancelled'
  }>
  removeSandboxRule(tool: string, commandPrefix?: string): Promise<{ rules: SandboxRule[] }>
  clearSandboxRules(): Promise<{ rules: SandboxRule[] }>
  /** 订阅 app 内确认请求；返回取消订阅函数（卸载时必须调用）。 */
  onSandboxConfirm(cb: (req: SandboxConfirmRequest) => void): () => void
  /** 主进程单方面结束（超时/窗口关闭）：收起卡片。 */
  onSandboxConfirmClose(cb: (payload: { id: string }) => void): () => void
  replySandboxConfirm(id: string, approved: boolean): Promise<{ ok: boolean; expired: boolean }>
  /**
   * 计算一次动作的风险画像（命令首词 / 目标路径 / 不可逆性）。
   * 审批卡渲染前调用；失败时卡面退回原文展示，不阻塞审批。
   */
  describeSandboxAction(req: DescribeActionRequest): Promise<DescribeActionResult>
  /**
   * 点「允许」后登记该动作已批准（一次性）。返回 `ok:false` 不算错误，
   * 只表示执行侧仍会按原有流程再确认一次。
   */
  registerSandboxApproval(key: string, conversationId: number): Promise<{ ok: boolean }>
  /** 「我的授权」：全部生效决策（目录授权 / 规则 / 会话级确认）+ 已信任的 MCP 服务。 */
  listSandboxDecisions(): Promise<{ decisions: Decision[]; trustedMcpServers: string[] }>
  /** 按 id 撤销一条决策；返回撤销后的快照。 */
  removeSandboxDecision(
    id: string
  ): Promise<{ ok: boolean; decisions: Decision[]; trustedMcpServers: string[] }>
  /**
   * 设置某台 MCP server 的信任级别。开启方向会弹系统确认框，取消时 `ok:false`。
   */
  setSandboxMcpTrust(
    server: string,
    trusted: boolean
  ): Promise<{ ok: boolean; changed?: boolean; status: SandboxStatus }>
  /**
   * 把卡上列出的越界目录持久化为授权。只接受画像 key，授予范围等于卡上列出的位置。
   */
  grantSandboxActionTargets(
    key: string,
    conversationId: number
  ): Promise<{ ok: boolean; granted: number }>
  setSessionWorkspace(
    conversationId: number,
    projectPath?: string | null
  ): Promise<{ ok: boolean; path: string | null; created: boolean; error?: string }>
  /** 「自动创建」目录根：未手选文件夹的会话共用；各会话仍在其中按 ID 隔离执行。 */
  getAutoWorkspace(): Promise<{ ok: boolean; path: string | null; error?: string }>
  getFileChanges(conversationId: number): Promise<FileChangeSummary>
  /** 按轮返回变更元数据（不带正文），卡片按消息渲染时使用。 */
  getFileChangesByTurn(conversationId: number): Promise<FileChangesByTurn[]>
  /** 单轮完整明细（带正文）：点开某轮卡片时取。 */
  getFileTurnDetail(
    conversationId: number,
    userMessageId: number | null,
    legacyTurn: number | null
  ): Promise<FileChangeSummary>
  /** 开始新一轮：把后续写入绑定到该轮的用户消息 id。 */
  beginFileTurn(
    conversationId: number,
    userMessageId: number
  ): Promise<{ ok: boolean; turn: number | null }>
  /** 解绑当前轮（发消息前调用）：历史轮一律保留。 */
  resetFileChanges(conversationId: number): Promise<{ ok: boolean }>
  /** 回退后剪掉该轮及之后的追踪记录。 */
  pruneFileChanges(
    conversationId: number,
    userMessageId: number
  ): Promise<{ ok: boolean; removed: number }>
  /** 删除会话时连带清掉追踪文件。 */
  dropFileTracking(conversationId: number): Promise<{ ok: boolean }>
  /** 轮末收尾：按磁盘对账当前轮记录（「建了又删」的临时文件不留痕迹）。 */
  finalizeFileTurn(conversationId: number): Promise<{ ok: boolean }>

  /** 按轮的文件快照（只在本机，不上传）。 */
  fileTurns: {
    begin(conversationId: number, messageId: number): Promise<{ ok: boolean }>
    /** 发送前建立首轮基线（幂等）。 */
    ensureBaseline(
      conversationId: number,
      root: string
    ): Promise<{ ok: boolean; sha?: string }>
    summary(conversationId: number, messageId: number): Promise<TurnFileSummary>
    /** 回合结束：把整个工作区提交为本轮快照（仅本机影子仓库）。 */
    commitTurn(
      conversationId: number,
      messageId: number,
      root: string
    ): Promise<{ ok: boolean; sha?: string }>
    restore(
      conversationId: number,
      messageId: number,
      direction: 'back' | 'forward',
      force?: boolean
    ): Promise<TurnRestoreResult>
    /** 会话被删除时清掉该会话的全部本机快照。 */
    drop(conversationId: number): Promise<{ ok: boolean }>
  }
  /** MCP：本地 server 的工具发现与执行（工具名前缀化 mcp__<server>__<tool>）。 */
  mcp: {
    listTools(): Promise<McpToolInfo[]>
    callTool(name: string, args: Record<string, unknown>, conversationId?: number): Promise<McpCallResult>
    /**
     * 取消链路：取消该会话全部在途 MCP 调用（notifications/cancelled）。
     * cancelled=0 表示当前没有在跑的 MCP 调用。
     */
    cancelTools(conversationId: number): Promise<{ cancelled: number }>
    status(): Promise<McpStatusInfo>
    /** 订阅服务就绪通知（就绪后应重新 listTools 刷新缓存），返回取消订阅函数。 */
    onReady(cb: (info: McpStatusInfo) => void): () => void
    /** 租户切换：登录/切号/登出后调用；null = 未登录（停掉全部 server）。 */
    reloadAccount(input: { userId: number | null; deviceId: string | null }): Promise<McpStatusInfo>
  }
  /**
   * 关窗确认订阅：主进程 intercept close 后询问渲染层。有活跃任务时弹确认
   * UI，用户确认退出（逐会话 cancelStream 后）调 app.quit() 放行。
   */
  onConfirmQuit(cb: () => void): () => void
  setNativeTheme(theme: 'light' | 'dark' | 'system'): Promise<void>
  /** 网页登录：打开系统浏览器去官网登录。返回值只表示"浏览器已打开"。 */
  startWebLogin(): Promise<WebLoginResult>
  /** 官网注册：打开系统浏览器去官网注册页。返回值只表示"浏览器已打开"。 */
  openWebRegister(): Promise<WebLoginResult>
  /** 订阅网页登录结果（成功/失败/超时），返回取消订阅函数。 */
  onWebLoginResult(cb: (result: WebLoginResult) => void): () => void
  tokenStore: TokenStore
  /** 内嵌网页收银台：以应用内子窗口打开后端 checkoutPath，完成后回推事件。 */
  billing: BillingApi
  /** 自动更新：状态走 updater:status 事件流（主进程单向推送）。 */
  updater: UpdaterApi
  /** 应用级菜单动作（顶栏编辑 / 查看 / 帮助）。 */
  app: AppApi
  plugins: PluginsApi
}

/** 网页登录的结果：成功 / 失败（带原因） */
interface WebLoginResult {
  ok: boolean
  error?: string
}

/** 内嵌收银台结束事件负载：本次充值订单号 */
interface CheckoutFinishedPayload {
  outTradeNo: string
}

interface BillingApi {
  openCheckout(checkoutPath: string, outTradeNo: string): Promise<void>
  /** 订阅收银台结束通知（支付完成 / 用户关闭窗口），返回取消订阅函数。 */
  onCheckoutFinished(cb: (payload: CheckoutFinishedPayload) => void): () => void
}

/** 应用级菜单动作：全部作用于主进程当前窗口 / webContents。 */
interface AppApi {
  /** 编辑命令，作用于当前聚焦的输入控件。 */
  editCommand(command: 'undo' | 'redo' | 'cut' | 'copy' | 'paste'): Promise<void>
  /** 全屏切换，返回切换后的状态。 */
  toggleFullScreen(): Promise<boolean>
  /** 缩放：in / out / reset，返回新的缩放系数。 */
  zoom(action: 'in' | 'out' | 'reset'): Promise<number>
  /** 在系统文件管理器中打开日志目录（用户数据目录）。 */
  openLogs(): Promise<string>
  /** 在系统文件管理器中打开指定目录，返回错误串（空串表示成功）。 */
  openPath(path: string): Promise<string>
  /** 用系统浏览器打开外部链接（仅 https + 白名单域名）。 */
  openExternal(url: string): Promise<{ ok: boolean; error?: string }>
  /** 关窗确认的放行信号：渲染层完成全部活跃回合的取消后调用。 */
  quit(): Promise<void>
  /** 关窗确认已接住：渲染层摆出确认框后调用，主进程据此撤掉 ACK 前的无响应兜底。 */
  quitAck(): Promise<void>
  /** 关窗确认被用户取消：主进程据此撤掉本次关闭与兜底定时器。 */
  cancelQuit(): Promise<void>
  /** 取应用版本号。 */
  getVersion(): Promise<string>
}

/** 插件市场：本机设备标识 + 隔离目录（安装关系走后端 /api/plugins）。 */
interface PluginsApi {
  /** 本机设备 UUID（首次调用时生成并持久化）。 */
  getDeviceId(): Promise<string>
  prepareInstall(userId: number, pluginId: string, version: string): Promise<PluginDirResult>
  removeInstall(userId: number, pluginId: string): Promise<PluginDirResult>
  /** 扫描本用户 × 本设备下已安装的市场专家（供聊天请求上送）。 */
  scanAgents(userId: number): Promise<AgentScanResult>
  /** 下载 → 校验 → 落盘 → 注册到加载器。 */
  install(payload: {
    userId: number
    pluginId: string
    version: string
    name: string
    manifest: PluginManifest
  }): Promise<PluginInstallResult>
  /** 用服务端安装关系（DB，权威）修复本机索引（非权威）。 */
  syncIndex(payload: {
    userId: number
    installed: Array<{ pluginId: string; version?: string }>
  }): Promise<{ ok: boolean; removed?: string[]; error?: string }>
  /** 清理「本机有记录、DB 已卸载」的残留（跨设备一致性）。 */
  reconcileLocal(payload: {
    userId: number
    installed: string[]
  }): Promise<{ ok: boolean; removed?: string[]; error?: string }>
  /**
   * 主进程里登记的安装任务（running/done/error）。
   *
   * <p>页面刷新或切页回来时用它恢复「正在安装」状态，并判断是否需要把
   * 被中断的安装关系（本机已落盘、DB 未写）补回去。</p>
   */
  getInstallState(userId: number): Promise<{
    ok: boolean
    tasks?: Array<{
      pluginId: string
      startedAt: number
      status: 'running' | 'done' | 'error'
      error?: string
      finishedAt?: number
    }>
    error?: string
  }>
  /** 卸载并清理加载路径 / MCP 配置。 */
  uninstall(payload: {
    userId: number
    pluginId: string
    name: string
    kind?: PluginType
  }): Promise<PluginInstallResult>
}

interface TokenStore {
  replace(access: string | null, refresh: string | null): Promise<void>
  getAccess(): Promise<string | null>
  setAccess(token: string | null): Promise<void>
  getRefresh(): Promise<string | null>
  setRefresh(token: string | null): Promise<void>
  clear(): Promise<void>
}

/** 自动更新 IPC（设计 §4.2）。状态机相位见 shared/update.ts 的 UpdateStatus。 */
interface UpdaterApi {
  /** 手动触发一次检查（结果经 onStatus 推送）。 */
  check(): Promise<void>
  /** 开始下载（available 态有效；强制更新由主进程自动下载）。 */
  download(): Promise<void>
  /** 退出并静默安装（仅 downloaded 态有效）。 */
  install(): Promise<void>
  /** 「忽略此版本」（仅可选更新生效，主进程持久化）。 */
  dismiss(version: string): Promise<void>
  /** 取消忽略、恢复提醒（清掉主进程记录的 ignoredVersion）。 */
  unignore(): Promise<void>
  /** 关闭失败提示（error → idle）；不改偏好，下次检查照常。 */
  clearError(): Promise<void>
  /** 公告已展示（按 id 去重）。 */
  seenAnnouncement(id: string): Promise<void>
  /** 取当前状态快照（挂载时对齐，不依赖事件回放）。 */
  getStatus(): Promise<UpdateStatus>
  /** 订阅状态机事件流，返回取消订阅函数。 */
  onStatus(cb: (status: UpdateStatus) => void): () => void
}

// Legacy API kept for backwards compatibility
interface LegacyApi {
  ping: () => void
}

declare global {
  interface Window {
    nova: NovaAPI
    api: LegacyApi
  }
}
