import { IPC_CHANNELS, UPDATE_CHANNELS } from '../shared/ipcChannels'
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type {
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

/** 网页登录的结果：成功 / 失败（带原因） */
interface WebLoginResult {
  ok: boolean
  error?: string
}

/** 内嵌收银台结束事件负载：本次充值订单号 */
interface CheckoutFinishedPayload {
  outTradeNo: string
}

/**
 * Nova API exposed to the renderer via contextBridge.
 * All methods call ipcRenderer.invoke() which maps to ipcMain.handle()
 * handlers registered in src/main/ipc/fileHandlers.ts.
 */
const nova = {
  isElectron: true,

  // 平台标识。渲染层需要它做窗口 chrome 的分支：macOS 的红绿灯占在左上角，
  // TopBar 左侧必须留白让开；Windows 的叠层按钮在右上角。这个信息纯 CSS
  // 拿不到（Windows 的 env(titlebar-area-*) 在 macOS 上不存在）。
  platform: process.platform,

  // 窗口是否用了 Mica 系统背景材质（主进程按 Win11 22H2+ 判定后经
  // additionalArguments 传下来）。渲染层据此决定 chrome 表面要不要让开 ——
  // 「Windows 平台」不等于「有 Mica」，Windows 10 上材质是静默无效的，
  // 若按平台分支就会在 Win10 上把侧栏底色也弄丢。
  mica: process.argv.includes('--nova-mica'),

  readFile: (
    path: string,
    conversationId?: number,
    offset?: number,
    limit?: number
  ): Promise<ToolExecutionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.READ_FILE, path, conversationId, offset, limit),

  writeFile: (
    path: string,
    content: string,
    conversationId?: number
  ): Promise<ToolExecutionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.WRITE_FILE, path, content, conversationId),

  editFile: (
    path: string,
    oldText: string,
    newText: string,
    conversationId?: number
  ): Promise<ToolExecutionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.EDIT_FILE, path, oldText, newText, conversationId),

  /**
   * 执行命令。
   *
   * <p>`timeoutMs` 是**同步等待**的上限（默认 120s，上限 600s），`background=true`
   * 则立即返回 taskId。两者任一未传都不影响原有调用方式。</p>
   */
  runCommand: (
    command: string,
    cwd?: string,
    conversationId?: number,
    timeoutMs?: number,
    background?: boolean
  ): Promise<ToolExecutionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.RUN_COMMAND, command, cwd, conversationId, timeoutMs, background),

  /**
   * 增量读取后台任务输出。
   *
   * <p>`waitMs` 到期无新增时返回快照（success=true），不是失败；`cursor` 传上次的
   * `nextCursor` 就只拿增量。参数越界会被主进程钳制，不会报错。</p>
   */
  getTaskOutput: (taskId: string, waitMs?: number, cursor?: number): Promise<ToolExecutionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.GET_TASK_OUTPUT, taskId, waitMs, cursor),

  /** 终止后台任务（按进程树）。 */
  killTask: (taskId: string): Promise<ToolExecutionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.KILL_TASK, taskId),

  /**
   * 探测本机运行时（Python / Node / Java / Git），同时拿到可直接上行的环境事实块。
   *
   * <p>只读、无副作用，不走授权流程。渲染层在启动时拉一次并缓存，
   * 发消息时把它作为 SendMessageRequest.clientEnv 上行。</p>
   */
  /** @param force 跳过 5 分钟缓存，强制重新探测（设置页「重新检测」用）。 */
  probeRuntime: (force?: boolean): Promise<RuntimeProbeResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_PROBE, force),

  /**
   * 安装 Nova 私有 Python（约 21MB 下载）。
   *
   * <p>进度经 `onRuntimeInstallProgress` 推回来；返回结果里 ok=false 时带 code，
   * 渲染层按码表出文案（不要自己拼错误信息）。</p>
   */
  installPython: (): Promise<RuntimeInstallResult> => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_INSTALL),

  /** 取消进行中的安装（用户点"取消"或关窗）。 */
  cancelPythonInstall: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_CANCEL_INSTALL),

  /** 在文件管理器中打开运行时目录。 */
  openRuntimeDir: (): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_OPEN_DIR),

  /** 读取运行时偏好（自定义解释器路径 / 存储位置）。 */
  getRuntimePrefs: (): Promise<RuntimePrefsView> => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_GET_PREFS),

  /** 更新运行时偏好；传 null 表示清除该项、回到自动探测/默认目录。 */
  setRuntimePrefs: (patch: {
    rootDir?: string | null
    overrides?: Partial<Record<ConfigurableRuntime, string | null>>
  }): Promise<RuntimePrefsView> => ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_SET_PREFS, patch),

  /** 弹系统选择框。kind='exe' 选文件，'dir' 选目录。 */
  pickPath: (
    kind: 'exe' | 'dir',
    title?: string
  ): Promise<{ canceled: boolean; path: string | null }> =>
    ipcRenderer.invoke(IPC_CHANNELS.RUNTIME_PICK_PATH, kind, title),

  /** 订阅安装进度，返回取消订阅函数。 */
  onRuntimeInstallProgress: (
    cb: (p: RuntimeInstallProgress) => void
  ): (() => void) => {
    const listener = (_e: IpcRendererEvent, payload: RuntimeInstallProgress): void => cb(payload)
    ipcRenderer.on(IPC_CHANNELS.RUNTIME_INSTALL_PROGRESS, listener)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.RUNTIME_INSTALL_PROGRESS, listener)
  },

  // 取消链路：杀掉该会话全部在跑的 run_command（kill 进程树）。
  // 返回击杀数量：0 = 当前没有在跑的命令（回合可能卡在 LLM 流或审批上）。
  cancelRunningCommands: (conversationId: number): Promise<{ killed: number }> =>
    ipcRenderer.invoke(IPC_CHANNELS.CANCEL_RUNNING_COMMANDS, conversationId),

  listDirectory: (
    path: string,
    conversationId?: number
  ): Promise<ToolExecutionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.LIST_DIRECTORY, path, conversationId),

  /** 在会话工作目录里按文件名搜索（只返回相对路径，不读正文）。 */
  searchFiles: (
    conversationId: number,
    query: string
  ): Promise<{ ok: boolean; files?: string[]; error?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.SEARCH_FILES, conversationId, query),


  // ── Agent Skills（本地技能，绕过项目沙箱；技能目录可能在 home 下） ──────
  /** 扫描全局 + 局部技能目录，返回合并去重后的技能元数据。 */
  scanSkills: (projectPath?: string | null, userId?: number | null): Promise<SkillInfo[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.SKILL_SCAN, projectPath, userId),

  /** 读取技能正文或附加文件（file 缺省为 SKILL.md），走工具回填链路。 */
  runSkill: (
    name: string,
    file?: string,
    conversationId?: number,
    projectPath?: string | null,
    userId?: number | null
  ): Promise<ToolExecutionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SKILL_RUN, name, file, conversationId, projectPath, userId),

  /** 写回技能 SKILL.md（编辑器保存）。 */
  writeSkillFile: (
    name: string,
    scope: SkillScope,
    content: string,
    projectPath?: string | null
  ): Promise<SkillOpResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SKILL_WRITE, name, scope, content, projectPath),

  /** 新建技能目录与模板 SKILL.md。 */
  createSkill: (
    name: string,
    description: string,
    scope: SkillScope,
    projectPath?: string | null
  ): Promise<SkillOpResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.SKILL_CREATE, name, description, scope, projectPath),

  /** 删除技能目录（递归）。 */
  deleteSkill: (
    name: string,
    scope: SkillScope,
    projectPath?: string | null
  ): Promise<SkillOpResult> => ipcRenderer.invoke(IPC_CHANNELS.SKILL_DELETE, name, scope, projectPath),

  // ── 项目记忆（本地 <项目根>/.nova/memory/project.md，按项目隔离、服务端不存储） ──
  /** 读取本项目全部记忆条目；文件不存在时返回空集。 */
  readProjectMemory: (
    projectPath?: string | null,
    conversationId?: number
  ): Promise<MemoryReadResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.MEMORY_READ, projectPath, conversationId),

  /** 新增或更新一个条目（同标题视为同一条，覆盖正文）。 */
  saveProjectMemory: (
    title: string,
    content: string,
    projectPath?: string | null,
    conversationId?: number
  ): Promise<MemoryOpResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.MEMORY_SAVE, title, content, projectPath, conversationId),

  /** 删除一个条目。 */
  deleteProjectMemory: (
    title: string,
    projectPath?: string | null,
    conversationId?: number
  ): Promise<MemoryOpResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.MEMORY_DELETE, title, projectPath, conversationId),

  selectFolder: (): Promise<{ canceled: boolean; path?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.SELECT_FOLDER),

  // 选择要附加的文本/代码文件：主进程读内容后回传（二进制/超大文件被跳过）。
  selectFiles: (): Promise<SelectFilesResult> => ipcRenderer.invoke(IPC_CHANNELS.SELECT_FILES),

  // 选择要随消息发送的图片：主进程只读**原始字节**，压缩由渲染层 canvas 完成
  //（Chromium canvas 能输出 webp，主进程 nativeImage 不能）。
  selectImages: (): Promise<SelectImagesResult> => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SELECT_IMAGES),

  // 把本轮图片写一份到本机会话目录（~/.nova/images/<conversationId>/），返回同序路径；
  // 后续轮次只发路径占位，模型按需 read_file 读取。失败项为 null，不阻断发送。
  /** 读取本机图片副本（只允许 ~/.nova/images 下的路径），用于服务端取不到图时回退。 */
  readLocalImage: (path: string): Promise<{ ok: boolean; dataUrl?: string; error?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.IMAGES_READ_LOCAL, { path }),

  cacheConversationImages: (payload: {
    conversationId: number
    images: Array<{ mime: string; dataBase64: string }>
  }): Promise<CachedConversationImages> =>
    ipcRenderer.invoke(IPC_CHANNELS.IMAGES_CACHE_LOCAL, payload),

  setProjectPath: (
    path: string | null
  ): Promise<{ ok: boolean; projectPath: string | null; error?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.SET_PROJECT, path),

  setSandboxPermission: (
    level: 'readonly' | 'standard' | 'full'
  ): Promise<{ ok: boolean; permission: 'readonly' | 'standard' | 'full' }> =>
    ipcRenderer.invoke(IPC_CHANNELS.SET_PERMISSION, level),

  // 查询主进程当前沙箱档位（权威值）：启动对齐用。主进程持久化了用户的
  // 授权决策（full 含一次原生弹窗确认），查它而不是推入，才不会每次启动
  // 都重新弹确认框。
  getSandboxPermission: (): Promise<{ permission: 'readonly' | 'standard' | 'full' }> =>
    ipcRenderer.invoke(IPC_CHANNELS.GET_PERMISSION),

  /** 读取沙箱设置（确认框等待时长等）；顺带返回允许的范围，省得渲染层再抄一份。 */
  getSandboxSettings: (): Promise<{
    confirmTimeoutSec: number
    minConfirmTimeoutSec: number
    maxConfirmTimeoutSec: number
  }> => ipcRenderer.invoke(IPC_CHANNELS.GET_SANDBOX_SETTINGS),

  /** 更新沙箱设置：主进程会 clamp 到允许范围并落盘，返回生效值。 */
  setSandboxSettings: (patch: {
    confirmTimeoutSec?: number
  }): Promise<{ confirmTimeoutSec: number }> => ipcRenderer.invoke(IPC_CHANNELS.SET_SANDBOX_SETTINGS, patch),

  // ── 权限中心（两维模型 + 授权清单 + 规则表） ────────────────────────────
  /** 一次拉全：两维、两个超时、已授权清单、规则表。设置页专用。 */
  getSandboxStatus: (): Promise<SandboxStatus> => ipcRenderer.invoke(IPC_CHANNELS.GET_SANDBOX_STATUS),

  /**
   * 设置两维。**放宽**方向（→ 可写、→ 免审批）会触发主进程原生确认，
   * 用户取消时返回 ok:false 且 status 仍为旧值，调用方据此回滚 UI。
   */
  setSandboxMode: (patch: {
    fileAccess?: SandboxFileAccess
    approvalPolicy?: SandboxApprovalPolicy
  }): Promise<{ ok: boolean; status: SandboxStatus }> =>
    ipcRenderer.invoke(IPC_CHANNELS.SET_SANDBOX_MODE, patch),

  /** 撤销某条越界授权；不传 kinds 时撤销该路径的全部类型。 */
  revokeSandboxGrant: (
    root: string,
    kinds?: SandboxOpKind[]
  ): Promise<{ grants: SandboxStatus['grants'] }> =>
    ipcRenderer.invoke(IPC_CHANNELS.REVOKE_GRANT, root, kinds),

  revokeAllSandboxGrants: (): Promise<{ grants: SandboxStatus['grants'] }> =>
    ipcRenderer.invoke(IPC_CHANNELS.REVOKE_ALL_GRANTS),

  /** 新增/覆盖一条自动批准规则。allow 会触发原生确认，取消时 ok:false。 */
  upsertSandboxRule: (
    rule: SandboxRule
  ): Promise<{ ok: boolean; rules: SandboxRule[]; reason?: 'rejected' | 'cancelled' }> =>
    ipcRenderer.invoke(IPC_CHANNELS.UPSERT_RULE, rule),

  /** @param commandPrefix 命令前缀规则的删除需要带上（同一工具可有多条前缀规则）。 */
  removeSandboxRule: (tool: string, commandPrefix?: string): Promise<{ rules: SandboxRule[] }> =>
    ipcRenderer.invoke(IPC_CHANNELS.REMOVE_RULE, tool, commandPrefix),

  clearSandboxRules: (): Promise<{ rules: SandboxRule[] }> =>
    ipcRenderer.invoke(IPC_CHANNELS.CLEAR_RULES),

  /**
   * 订阅主进程的 app 内确认请求（越界 / 静态不可校验）。
   * 返回取消订阅函数；组件卸载时必须调用，否则重复挂载会叠出多个对话框。
   */
  onSandboxConfirm: (cb: (req: SandboxConfirmRequest) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, req: SandboxConfirmRequest): void => cb(req)
    ipcRenderer.on(IPC_CHANNELS.SANDBOX_CONFIRM_REQUEST, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.SANDBOX_CONFIRM_REQUEST, listener)
    }
  },

  /** 主进程单方面结束（超时/窗口关闭）：渲染层据此收起卡片，避免"框还在但已判拒"。 */
  onSandboxConfirmClose: (cb: (payload: { id: string }) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, payload: { id: string }): void => cb(payload)
    ipcRenderer.on(IPC_CHANNELS.SANDBOX_CONFIRM_CLOSE, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.SANDBOX_CONFIRM_CLOSE, listener)
    }
  },

  /**
   * 计算一次动作的风险画像（命令首词 / 目标路径 / 是否不可逆）。
   *
   * <p>审批卡渲染前调用。失败时卡面退回原文展示 —— 画像只是呈现增强，
   * 不应因为算不出来就阻塞审批。</p>
   */
  describeSandboxAction: (req: DescribeActionRequest): Promise<DescribeActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.DESCRIBE_ACTION, req),

  /**
   * 用户在卡上点「允许」：登记该动作已批准（一次性，按画像 key 绑定）。
   *
   * <p>执行侧据此跳过对同一批目标的二次询问。`ok:false` 不是错误 ——
   * 只意味着这一次仍会按原有流程再确认一次。</p>
   */
  registerSandboxApproval: (key: string, conversationId: number): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC_CHANNELS.REGISTER_ACTION_APPROVAL, key, conversationId),

  /**
   * 「我的授权」：全部生效决策（目录授权 / 规则 / 会话级确认）。
   *
   * <p>一份平铺的表，而不是 grants 与 rules 各拉一份 —— 用户要回答的是
   * 「下次还问不问」，答案只在合并后才有。</p>
   */
  listSandboxDecisions: (): Promise<{ decisions: Decision[]; trustedMcpServers: string[] }> =>
    ipcRenderer.invoke(IPC_CHANNELS.LIST_DECISIONS),

  /** 按 id 撤销一条决策；返回撤销后的快照。 */
  removeSandboxDecision: (
    id: string
  ): Promise<{ ok: boolean; decisions: Decision[]; trustedMcpServers: string[] }> =>
    ipcRenderer.invoke(IPC_CHANNELS.REMOVE_DECISION, id),

  /**
   * 设置某台 MCP server 的信任级别。
   *
   * <p>信任 = 采信该服务自报的「只读」注解，其只读子工具会以免审批形态暴露。
   * **开启方向会弹系统确认框**；用户取消时 `ok:false`，状态不变。</p>
   */
  setSandboxMcpTrust: (
    server: string,
    trusted: boolean
  ): Promise<{ ok: boolean; changed?: boolean; status: SandboxStatus }> =>
    ipcRenderer.invoke(IPC_CHANNELS.SET_MCP_TRUST, server, trusted),

  /**
   * 把这张卡上列出的越界目录持久化为授权（「不再审核」的路径侧）。
   *
   * <p>只接受画像 key，不接受路径数组 —— 授予范围严格等于卡上列出的那几个位置。</p>
   */
  grantSandboxActionTargets: (
    key: string,
    conversationId: number
  ): Promise<{ ok: boolean; granted: number }> =>
    ipcRenderer.invoke(IPC_CHANNELS.GRANT_ACTION_TARGETS, key, conversationId),

  replySandboxConfirm: (
    id: string,
    approved: boolean
  ): Promise<{ ok: boolean; expired: boolean }> =>
    ipcRenderer.invoke(IPC_CHANNELS.SANDBOX_CONFIRM_REPLY, { id, approved }),

  setSessionWorkspace: (
    conversationId: number,
    projectPath?: string | null
  ): Promise<{ ok: boolean; path: string | null; created: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.SET_SESSION_WORKSPACE, conversationId, projectPath),

  /** 「自动创建」目录根：未手选文件夹的会话共用；各会话仍在其中按 ID 隔离执行。 */
  getAutoWorkspace: (): Promise<{ ok: boolean; path: string | null; error?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.GET_AUTO_WORKSPACE),

  getFileChanges: (conversationId: number): Promise<FileChangeSummary> =>
    ipcRenderer.invoke(IPC_CHANNELS.GET_FILE_CHANGES, conversationId),

  /** 按轮返回变更元数据（不带正文），渲染层据此把每轮卡片挂到对应消息下面。 */
  getFileChangesByTurn: (conversationId: number): Promise<FileChangesByTurn[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.GET_FILE_CHANGES_BY_TURN, conversationId),

  /** 单轮完整明细（带正文）：点开某轮卡片时取。 */
  getFileTurnDetail: (
    conversationId: number,
    userMessageId: number | null,
    legacyTurn: number | null
  ): Promise<FileChangeSummary> =>
    ipcRenderer.invoke(IPC_CHANNELS.GET_FILE_TURN_DETAIL, conversationId, userMessageId, legacyTurn),

  /** 开始新一轮：把后续写入绑定到该轮的用户消息 id（不递增任何计数）。 */
  beginFileTurn: (
    conversationId: number,
    userMessageId: number
  ): Promise<{ ok: boolean; turn: number | null }> =>
    ipcRenderer.invoke(IPC_CHANNELS.BEGIN_FILE_TURN, conversationId, userMessageId),

  /** 解绑当前轮（发消息前调用）：历史轮一律保留。 */
  resetFileChanges: (conversationId: number): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC_CHANNELS.RESET_FILE_CHANGES, conversationId),

  /** 回退到某条用户消息之前：剪掉该轮及之后的追踪记录。 */
  pruneFileChanges: (
    conversationId: number,
    userMessageId: number
  ): Promise<{ ok: boolean; removed: number }> =>
    ipcRenderer.invoke(IPC_CHANNELS.PRUNE_FILE_CHANGES, conversationId, userMessageId),

  /** 删除会话时连带清掉追踪文件（含文件全文）。 */
  dropFileTracking: (conversationId: number): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC_CHANNELS.DROP_FILE_TRACKING, conversationId),

  /**
   * 轮末收尾：让主进程按磁盘对账当前轮记录。
   * 智能体「建了测试脚本、收尾又删掉」的临时文件不该在卡片里留痕。
   */
  finalizeFileTurn: (conversationId: number): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC_CHANNELS.FINALIZE_FILE_TURN, conversationId),

  /**
   * 按轮的文件快照（只在本机）：键是该轮用户消息 id。
   * 回退到某一轮之前时用它还原文件；路径与内容不离开本机、不上传服务器。
   */
  fileTurns: {
    /** 回合开始：之后的内置文件工具写入都归到该轮。 */
    begin: (conversationId: number, messageId: number): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC_CHANNELS.FILE_TURNS_BEGIN, conversationId, messageId),
    /**
     * 发送前建立首轮基线（幂等）：让第 1 轮也有「本轮之前」的整树快照。
     * 已有基线时只读一次状态，不重复提交。
     */
    ensureBaseline: (
      conversationId: number,
      root: string
    ): Promise<{ ok: boolean; sha?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.FILE_TURNS_BASELINE, conversationId, root),
    /** 该轮动过的文件（用于回退前预览）。 */
    summary: (conversationId: number, messageId: number): Promise<TurnFileSummary> =>
      ipcRenderer.invoke(IPC_CHANNELS.FILE_TURNS_SUMMARY, conversationId, messageId),
    /**
     * 回合结束：把整个工作区提交为本轮快照（仅本机影子仓库，不碰用户 .git）。
     * 失败不阻塞对话，回退会回落到逐文件清单。
     */
    commitTurn: (
      conversationId: number,
      messageId: number,
      root: string
    ): Promise<{ ok: boolean; sha?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.FILE_TURNS_COMMIT, conversationId, messageId, root),
    /** 还原：back=回到该轮之前；forward=撤销回退时回到该轮结束后。 */
    restore: (
      conversationId: number,
      messageId: number,
      direction: 'back' | 'forward',
      force = false
    ): Promise<TurnRestoreResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.FILE_TURNS_RESTORE, conversationId, messageId, direction, force),
    /** 会话被删除时清掉该会话的全部本机快照。 */
    drop: (conversationId: number): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke(IPC_CHANNELS.FILE_TURNS_DROP, conversationId)
  },

  // ── MCP（Model Context Protocol）：本地 server 的工具发现与执行 ──────────
  // 工具名已由主进程前缀化为 mcp__<server>__<tool>，渲染层可当作普通客户端工具使用。
  mcp: {
    /** 列出已就绪的 MCP 工具（未连接/失败时返回空数组）。 */
    listTools: (): Promise<McpToolInfo[]> => ipcRenderer.invoke(IPC_CHANNELS.MCP_LIST_TOOLS),
    /** 执行一次 MCP 工具调用（conversationId 供只读工具做沙箱根约束）。 */
    callTool: (
      name: string,
      args: Record<string, unknown>,
      conversationId?: number
    ): Promise<McpCallResult> => ipcRenderer.invoke(IPC_CHANNELS.MCP_CALL_TOOL, name, args, conversationId),
    /** MCP 客户端运行状态（诊断用）。 */
    status: (): Promise<McpStatusInfo> => ipcRenderer.invoke(IPC_CHANNELS.MCP_STATUS),
    /**
     * 取消链路：取消该会话全部在途 MCP 调用（主进程向各 server 发
     * notifications/cancelled，本地在途调用立即以「已取消」收尾）。
     * 返回取消数量：0 = 当前没有在跑的 MCP 调用。
     */
    cancelTools: (conversationId: number): Promise<{ cancelled: number }> =>
      ipcRenderer.invoke(IPC_CHANNELS.MCP_CANCEL_TOOLS, conversationId),
    /** 服务全部就绪通知：渲染层收到后应重新 listTools 刷新缓存。返回取消订阅函数。 */
    onReady: (cb: (info: McpStatusInfo) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, info: McpStatusInfo): void => cb(info)
      ipcRenderer.on(IPC_CHANNELS.MCP_READY, listener)
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.MCP_READY, listener)
      }
    },
    /**
     * 租户切换：登录 / 切号 / 登出后调用。
     *
     * <p>传 `{ userId, deviceId }` 加载该账号的 MCP 配置；传 null 表示未登录
     * （停掉全部 server，不读取任何账号配置）。</p>
     */
    reloadAccount: (input: {
      userId: number | null
      deviceId: string | null
    }): Promise<McpStatusInfo> => ipcRenderer.invoke(IPC_CHANNELS.MCP_RELOAD_ACCOUNT, input)
  },

  // 关窗确认：主进程 intercept close 后询问渲染层（主进程无从知晓运行态）。
  // 回调里查 chatStore：有活跃任务则弹确认 UI；用户确认退出时逐会话
  // cancelStream 再调 app.quit() 放行。渲染层无响应时主进程 5s 超时放行。
  onConfirmQuit: (cb: () => void): (() => void) => {
    const listener = (): void => cb()
    ipcRenderer.on(IPC_CHANNELS.APP_CONFIRM_QUIT, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.APP_CONFIRM_QUIT, listener)
    }
  },

  // 主题同源：渲染层的 .dark 类与主进程 nativeTheme（驱动标题栏叠层与系统控件）
  // 是两套系统，切主题时必须回报主进程。启动时也回报一次。
  setNativeTheme: (theme: 'light' | 'dark' | 'system'): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.THEME_SET, theme),

  // 网页登录：打开系统浏览器去官网登录，结果通过事件异步回推。
  // startWebLogin 只表示"浏览器已打开"；真正的成功/失败/超时走 onWebLoginResult。
  startWebLogin: (): Promise<WebLoginResult> => ipcRenderer.invoke('auth:web-login/start'),

  // 官网注册：打开系统浏览器去官网注册页。注册完成后用户回 Nova 登录，
  // 这里不等待回调，返回值只表示"浏览器已打开"。
  openWebRegister: (): Promise<WebLoginResult> =>
    ipcRenderer.invoke('auth:web-register/open'),

  onWebLoginResult: (cb: (result: WebLoginResult) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, result: WebLoginResult): void => cb(result)
    ipcRenderer.on(IPC_CHANNELS.WEB_LOGIN_RESULT, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.WEB_LOGIN_RESULT, listener)
    }
  },

  // Bearer token 安全存储（主进程 safeStorage 加密），renderer 通过 IPC 存取
  tokenStore: {
    replace: (access: string | null, refresh: string | null): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.TOKEN_REPLACE, access, refresh),
    getAccess: (): Promise<string | null> => ipcRenderer.invoke(IPC_CHANNELS.TOKEN_GET_ACCESS),
    setAccess: (token: string | null): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.TOKEN_SET_ACCESS, token),
    getRefresh: (): Promise<string | null> => ipcRenderer.invoke(IPC_CHANNELS.TOKEN_GET_REFRESH),
    setRefresh: (token: string | null): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.TOKEN_SET_REFRESH, token),
    clear: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.TOKEN_CLEAR)
  },

  // 内嵌网页收银台：以应用内子窗口打开后端返回的 checkoutPath（非系统浏览器）。
  // 完成事件异步回推 —— openCheckout 只表示"窗口已打开"。
  billing: {
    openCheckout: (checkoutPath: string, outTradeNo: string): Promise<void> =>
      ipcRenderer.invoke(IPC_CHANNELS.BILLING_OPEN_CHECKOUT, checkoutPath, outTradeNo),
    /** 订阅收银台结束通知（支付完成 / 用户关闭窗口），返回取消订阅函数。 */
    onCheckoutFinished: (cb: (payload: CheckoutFinishedPayload) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, payload: CheckoutFinishedPayload): void =>
        cb(payload)
      ipcRenderer.on(IPC_CHANNELS.BILLING_CHECKOUT_FINISHED, listener)
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.BILLING_CHECKOUT_FINISHED, listener)
      }
    }
  },

  // 自动更新：状态走 updater:status 事件流（主进程单向推送），
  // 挂载时先 getStatus() 对齐快照再订阅，避免错过窗口创建前的状态。
  updater: {
    /** 手动触发一次检查（结果经 onStatus 推送）。 */
    check: (): Promise<void> => ipcRenderer.invoke(UPDATE_CHANNELS.CHECK),
    /** 开始下载（available 态有效；强制更新由主进程自动下载）。 */
    download: (): Promise<void> => ipcRenderer.invoke(UPDATE_CHANNELS.DOWNLOAD),
    /** 退出并安装（仅 downloaded 态有效）。 */
    install: (): Promise<void> => ipcRenderer.invoke(UPDATE_CHANNELS.INSTALL),
    /** 「忽略此版本」（仅可选更新生效，主进程持久化）。 */
    dismiss: (version: string): Promise<void> => ipcRenderer.invoke(UPDATE_CHANNELS.DISMISS, version),
    /** 取消忽略、恢复提醒（清掉主进程记录的 ignoredVersion）。 */
    unignore: (): Promise<void> => ipcRenderer.invoke(UPDATE_CHANNELS.UNIGNORE),
    /** 关闭失败提示（把 error 收敛回 idle）；不改任何偏好，下次检查照常。 */
    clearError: (): Promise<void> => ipcRenderer.invoke(UPDATE_CHANNELS.CLEAR_ERROR),
    /** 公告已展示（按 id 去重）。 */
    seenAnnouncement: (id: string): Promise<void> =>
      ipcRenderer.invoke(UPDATE_CHANNELS.SEEN_ANNOUNCEMENT, id),
    /** 取当前状态快照。 */
    getStatus: (): Promise<UpdateStatus> => ipcRenderer.invoke(UPDATE_CHANNELS.GET_STATUS),
    /** 订阅状态机事件流，返回取消订阅函数。 */
    onStatus: (cb: (status: UpdateStatus) => void): (() => void) => {
      const listener = (_e: IpcRendererEvent, status: UpdateStatus): void => cb(status)
      ipcRenderer.on(UPDATE_CHANNELS.STATUS, listener)
      return () => {
        ipcRenderer.removeListener(UPDATE_CHANNELS.STATUS, listener)
      }
    }
  },

  // 应用级菜单动作（顶栏「编辑 / 查看 / 帮助」三组下拉）。全部落到主进程当前窗口 /
  // webContents：编辑命令作用于当前聚焦的输入控件，缩放 / 全屏 / 开发者工具作用于当前窗口。
  app: {
    /** 编辑命令：undo / redo / cut / copy / paste。 */
    editCommand: (
      command: 'undo' | 'redo' | 'cut' | 'copy' | 'paste'
    ): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.APP_EDIT_COMMAND, command),
    /** 全屏切换，返回切换后的状态。 */
    toggleFullScreen: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.APP_TOGGLE_FULLSCREEN),
    /** 缩放：in / out / reset，返回新的缩放系数。 */
    zoom: (action: 'in' | 'out' | 'reset'): Promise<number> =>
      ipcRenderer.invoke(IPC_CHANNELS.APP_ZOOM, action),
    /** 在系统文件管理器中打开日志目录（用户数据目录），返回错误串（空串表示成功）。 */
    openLogs: (): Promise<string> => ipcRenderer.invoke(IPC_CHANNELS.APP_OPEN_LOGS),
    /** 在系统文件管理器中打开指定目录，返回错误串（空串表示成功）。 */
    openPath: (path: string): Promise<string> => ipcRenderer.invoke(IPC_CHANNELS.APP_OPEN_PATH, path),
    /** 关窗确认的放行信号：渲染层完成全部活跃回合的取消后调用。 */
    quit: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.APP_QUIT),
    /** 关窗确认已接住：渲染层摆出确认框后调用，主进程据此撤掉 ACK 前的无响应兜底。 */
    quitAck: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.APP_QUIT_ACK),
    /** 关窗确认被用户取消：主进程据此撤掉本次关闭与兜底定时器。 */
    cancelQuit: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.APP_CANCEL_QUIT),
    /** 取应用版本号。 */
    getVersion: (): Promise<string> => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_VERSION),
    /** 用系统浏览器打开外部链接（主进程只放行 https + 白名单）。 */
    openExternal: (url: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.SHELL_OPEN_EXTERNAL, url)
  },

  // 插件市场：设备标识 + 本机隔离目录。
  // 安装关系走 /api/plugins（见 renderer/services/plugins.ts），这里只负责
  // 「同机不同账号 / 同账号不同设备互不可见」的文件侧准备与清理。
  plugins: {
    /** 本机设备 UUID（首次调用时生成并持久化到 ~/.nova/state/device-id）。 */
    getDeviceId: (): Promise<string> => ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_GET_DEVICE_ID),
    /** 在 ~/.nova/plugins/<userId>/<deviceId>/<pluginId>/<version>/ 下建目录。 */
    prepareInstall: (
      userId: number,
      pluginId: string,
      version: string
    ): Promise<PluginDirResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_PREPARE_INSTALL, userId, pluginId, version),
    /** 删除本机隔离目录下的整个插件目录。 */
    removeInstall: (userId: number, pluginId: string): Promise<PluginDirResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_REMOVE_INSTALL, userId, pluginId),
    /**
     * 扫描本用户 × 本设备下已安装的市场专家。
     *
     * <p>服务端读不到客户端文件，因此由这里读出定义，聊天时随请求上送。</p>
     */
    scanAgents: (userId: number): Promise<AgentScanResult> =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_SCAN_AGENTS, userId),
    /** 下载 → 校验 → 落盘 → 注册到加载器（技能复制、专家落盘、MCP 写配置并重载）。 */
    install: (payload: {
      userId: number
      pluginId: string
      version: string
      name: string
      manifest: PluginManifest
    }): Promise<PluginInstallResult> => ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_INSTALL, payload),
    /** 用服务端安装关系（DB，权威）修复本机 installed-plugins.json 索引（非权威）。 */
    syncIndex: (payload: {
      userId: number
      installed: Array<{ pluginId: string; version?: string }>
    }): Promise<{ ok: boolean; removed?: string[]; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_SYNC_INDEX, payload),
    /** 清理「本机有记录、DB 已卸载」的残留（跨设备一致性）。 */
    reconcileLocal: (payload: {
      userId: number
      installed: string[]
    }): Promise<{ ok: boolean; removed?: string[]; error?: string }> =>
      ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_RECONCILE_LOCAL, payload),
    /** 主进程登记的安装任务：刷新/切页后恢复「正在安装」并触发对账。 */
    getInstallState: (userId: number): Promise<{
      ok: boolean
      tasks?: Array<{
        pluginId: string
        startedAt: number
        status: 'running' | 'done' | 'error'
        error?: string
        finishedAt?: number
      }>
      error?: string
    }> => ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_INSTALL_STATE, { userId }),
    /** 卸载：删隔离目录，技能/专家连带删加载路径，MCP 删除配置并重载。 */
    uninstall: (payload: {
      userId: number
      pluginId: string
      name: string
      kind?: PluginType
    }): Promise<PluginInstallResult> => ipcRenderer.invoke(IPC_CHANNELS.PLUGINS_UNINSTALL, payload)
  }
}

// Legacy API kept for backwards compatibility
const legacyApi = {
  ping: (): void => ipcRenderer.send('ping')
}

// 安全约束：只暴露白名单 API（nova/api），不得把 @electron-toolkit/preload 的
// electronAPI（ipcRenderer 任意通道透传 + process.env 快照）暴露给渲染层——
// 渲染层一旦有脚本执行，任意通道桥即可绕过 nova 的沙箱/工作目录约束直达主进程。
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('nova', nova)
    contextBridge.exposeInMainWorld('api', legacyApi)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.nova = nova
  // @ts-ignore (define in dts)
  window.api = legacyApi
}
