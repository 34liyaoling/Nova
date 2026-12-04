/**
 * IPC 频道名 —— 主进程、preload 之间唯一的字符串契约表。
 *
 * <p>原先三处各写一份：`main/ipc/channels.ts` 47 条、`updaterHandlers` 里一份
 * UPDATE_CHANNELS 9 条、preload 里 107 个 invoke / 8 个 on 的裸字面量约 56 条。
 * 两边写错一个字母，编译期无感、运行期静默失败（invoke 永不 resolve）。现在只有这一份，
 * 由 `tests/ipc-channels.test.cjs` 守卫：表外不得再出现通道字面量、表内不得重名同值。</p>
 *
 * <p>放在 shared 而不是 main：preload 也要用，让它反向依赖主进程目录既越界，
 * 也会把主进程模块拖进 preload 的打包图。</p>
 */

export const IPC_CHANNELS = {
  READ_FILE: 'tool:read-file',
  WRITE_FILE: 'tool:write-file',
  EDIT_FILE: 'tool:edit-file',
  RUN_COMMAND: 'tool:run-command',
  LIST_DIRECTORY: 'tool:list-directory',
  SELECT_FOLDER: 'dialog:select-folder',
  SELECT_FILES: 'dialog:select-files',
  SET_PROJECT: 'sandbox:set-project',
  SET_PERMISSION: 'sandbox:set-permission',
  /** 查询主进程当前沙箱档位（权威值，启动对齐用）。 */
  GET_PERMISSION: 'sandbox:get-permission',
  /** 读取沙箱设置（确认框等待时长等）。 */
  GET_SANDBOX_SETTINGS: 'sandbox:get-settings',
  /** 更新沙箱设置并落盘。 */
  SET_SANDBOX_SETTINGS: 'sandbox:set-settings',
  /** 权限中心聚合查询：档位 + 两个超时 + 已授权清单（一次拉全，设置页用）。 */
  GET_SANDBOX_STATUS: 'sandbox:get-status',
  /** 设置两维模型（文件访问 / 审批强度）。 */
  SET_SANDBOX_MODE: 'sandbox:set-mode',
  /** 撤销某条越界授权（按 root + 可选的操作类型）。 */
  REVOKE_GRANT: 'sandbox:revoke-grant',
  /** 撤销全部越界授权。 */
  REVOKE_ALL_GRANTS: 'sandbox:revoke-all-grants',
  /** 新增/覆盖一条自动批准规则。 */
  UPSERT_RULE: 'sandbox:upsert-rule',
  /** 删除一条自动批准规则。 */
  REMOVE_RULE: 'sandbox:remove-rule',
  /** 清空全部自动批准规则。 */
  CLEAR_RULES: 'sandbox:clear-rules',
  SET_SESSION_WORKSPACE: 'sandbox:set-session-workspace',
  /** 读取「自动创建」目录根（未手选文件夹的会话共用）。 */
  GET_AUTO_WORKSPACE: 'sandbox:get-auto-workspace',
  /**
   * 计算一次「动作」的风险画像（命令首词 / 目标路径 / 不可逆性）。
   *
   * <p>审批卡在**渲染前**调用：卡面要写的是结论（"会删掉 D 盘这两个目录"），
   * 不是让用户自己去读命令行原文。这是「一次动作 = 一次决策」的第一步。</p>
   */
  DESCRIBE_ACTION: 'sandbox:describe-action',
  /**
   * 用户在审批卡上点了「允许」：登记该动作已批准（一次性，按画像键绑定）。
   * 执行侧 `authorize` 据此跳过对同一批目标的二次询问。
   */
  REGISTER_ACTION_APPROVAL: 'sandbox:register-approval',
  /**
   * 「我的授权」面板：一次拉全所有生效决策（目录授权 / 规则 / 会话级确认）。
   *
   * <p>替代原来两个割裂的 IPC（grants 与 rules 各拉一份）—— 用户要回答的是
   * 「下次还问不问」，那就得在一张表里看到全部，而不是在两个抽屉之间对照。</p>
   */
  LIST_DECISIONS: 'sandbox:list-decisions',
  /** 按 id 撤销一条决策：目录 / 规则 / 会话级目标统一入口。 */
  REMOVE_DECISION: 'sandbox:remove-decision',
  /**
   * 把某张卡上列出的越界目录**持久化**为授权。
   *
   * <p>用户点「不再审核 X」时的语义是"以后别再问我这件事"—— 那就不能只写一条命令规则、
   * 却让路径维度继续逐次询问。授予范围严格取自主进程下发的画像，不接受任意路径。</p>
   */
  GRANT_ACTION_TARGETS: 'sandbox:grant-action-targets',
  /**
   * 设置某台 MCP server 的信任级别。
   *
   * <p>这是一条**放宽**通道：信任之后，该服务自报的「只读」注解会被采信，只读工具
   * 不再逐次询问。所以开启方向必须过原生确认（渲染层的点击可被伪造）。</p>
   */
  SET_MCP_TRUST: 'sandbox:set-mcp-trust',
  GET_FILE_CHANGES: 'tracking:get-file-changes',
  /** 按轮返回变更元数据（渲染层据此把卡片挂到对应消息下面）。 */
  GET_FILE_CHANGES_BY_TURN: 'tracking:get-file-changes-by-turn',
  /** 单轮完整明细（带正文），点开某轮卡片时取。 */
  GET_FILE_TURN_DETAIL: 'tracking:get-turn-detail',
  /** 开始新一轮：把后续写入绑定到该轮的用户消息 id。 */
  BEGIN_FILE_TURN: 'tracking:begin-turn',
  /** 解绑当前轮（不清历史）。 */
  RESET_FILE_CHANGES: 'tracking:reset-file-changes',
  /** 回退后剪掉该轮及之后的追踪记录。 */
  PRUNE_FILE_CHANGES: 'tracking:prune',
  /** 轮末收尾：按磁盘对账当前轮（「建了又删」的临时文件不留痕迹）。 */
  FINALIZE_FILE_TURN: 'tracking:finalize-turn',
  /** 删除会话时连带清掉该会话的追踪文件。 */
  DROP_FILE_TRACKING: 'tracking:drop',
  /** 在会话工作目录里按文件名搜索（右栏搜索框用；只列路径，不读内容）。 */
  SEARCH_FILES: 'files:search',
  /** 取消某会话全部在跑的 run_command（kill 进程树），返回击杀数量。 */
  CANCEL_RUNNING_COMMANDS: 'tool:cancel-running-commands',
  /** 增量读取后台任务输出（waitMs 到期返回快照，不算失败）。 */
  GET_TASK_OUTPUT: 'tool:get-task-output',
  /** 主动终止后台任务（进程树）。 */
  KILL_TASK: 'tool:kill-task',
  /**
   * 探测本机运行时并返回环境事实块。
   *
   * <p>渲染层在启动时拉一次并缓存，发消息时随 SendMessageRequest.clientEnv 上行。
   * 只读、无副作用，因此不需要授权。</p>
   */
  RUNTIME_PROBE: 'runtime:probe',
  /** 发起 Python 运行时安装（下载 + 冒烟 + 原子落指针）。 */
  RUNTIME_INSTALL: 'runtime:install',
  /** 取消进行中的安装。 */
  RUNTIME_CANCEL_INSTALL: 'runtime:cancel-install',
  /** 安装进度（主进程 → 渲染层单向推送）。 */
  RUNTIME_INSTALL_PROGRESS: 'runtime:install-progress',
  /** 在文件管理器中打开运行时目录。 */
  RUNTIME_OPEN_DIR: 'runtime:open-dir',
  /** 读取运行时偏好（自定义路径 / 存储位置）。 */
  RUNTIME_GET_PREFS: 'runtime:get-prefs',
  /** 更新运行时偏好。 */
  RUNTIME_SET_PREFS: 'runtime:set-prefs',
  /** 弹系统选择框挑可执行文件/目录。 */
  RUNTIME_PICK_PATH: 'runtime:pick-path',

  // ── app ───────────────────────────────────────────────────────
  APP_QUIT: 'app:quit',
  APP_QUIT_ACK: 'app:quit-ack',
  APP_CANCEL_QUIT: 'app:cancel-quit',
  APP_CONFIRM_QUIT: 'app:confirm-quit',
  APP_GET_VERSION: 'app:get-version',
  APP_OPEN_LOGS: 'app:open-logs',
  APP_OPEN_PATH: 'app:open-path',
  APP_EDIT_COMMAND: 'app:edit-command',
  APP_TOGGLE_FULLSCREEN: 'app:toggle-fullscreen',
  APP_ZOOM: 'app:zoom',

  // ── billing ───────────────────────────────────────────────────
  BILLING_OPEN_CHECKOUT: 'billing:open-checkout',
  BILLING_CHECKOUT_FINISHED: 'billing:checkout-finished',

  // ── dialog / images ───────────────────────────────────────────
  DIALOG_SELECT_IMAGES: 'dialog:select-images',
  IMAGES_CACHE_LOCAL: 'images:cache-local',
  IMAGES_READ_LOCAL: 'images:read-local',

  // ── file-turns ────────────────────────────────────────────────
  FILE_TURNS_BEGIN: 'file-turns:begin',
  FILE_TURNS_BASELINE: 'file-turns:baseline',
  FILE_TURNS_SUMMARY: 'file-turns:summary',
  FILE_TURNS_COMMIT: 'file-turns:commit',
  FILE_TURNS_DROP: 'file-turns:drop',
  FILE_TURNS_RESTORE: 'file-turns:restore',

  // ── mcp ───────────────────────────────────────────────────────
  MCP_LIST_TOOLS: 'mcp:list-tools',
  MCP_CALL_TOOL: 'mcp:call-tool',
  MCP_STATUS: 'mcp:status',
  MCP_CANCEL_TOOLS: 'mcp:cancel-tools',
  MCP_RELOAD_ACCOUNT: 'mcp:reload-account',
  MCP_READY: 'mcp:ready',

  // ── memory ────────────────────────────────────────────────────
  MEMORY_READ: 'memory:read',
  MEMORY_SAVE: 'memory:save',
  MEMORY_DELETE: 'memory:delete',

  // ── plugins ───────────────────────────────────────────────────
  PLUGINS_PREPARE_INSTALL: 'plugins:prepare-install',
  PLUGINS_REMOVE_INSTALL: 'plugins:remove-install',
  PLUGINS_SCAN_AGENTS: 'plugins:scan-agents',
  PLUGINS_GET_DEVICE_ID: 'plugins:get-device-id',
  PLUGINS_SYNC_INDEX: 'plugins:sync-index',
  PLUGINS_RECONCILE_LOCAL: 'plugins:reconcile-local',
  PLUGINS_INSTALL: 'plugins:install',
  PLUGINS_INSTALL_STATE: 'plugins:install-state',
  PLUGINS_UNINSTALL: 'plugins:uninstall',

  // ── sandbox 确认框 ───────────────────────────────────────────────
  SANDBOX_CONFIRM_CLOSE: 'sandbox:confirm-close',
  SANDBOX_CONFIRM_REQUEST: 'sandbox:confirm-request',
  SANDBOX_CONFIRM_REPLY: 'sandbox:confirm-reply',

  // ── shell / theme ─────────────────────────────────────────────
  SHELL_OPEN_EXTERNAL: 'shell:open-external',
  THEME_SET: 'theme:set',

  // ── skill ─────────────────────────────────────────────────────
  SKILL_SCAN: 'skill:scan',
  SKILL_RUN: 'skill:run',
  SKILL_WRITE: 'skill:write',
  SKILL_CREATE: 'skill:create',
  SKILL_DELETE: 'skill:delete',

  // ── token ─────────────────────────────────────────────────────
  TOKEN_GET_ACCESS: 'token:get-access',
  TOKEN_SET_ACCESS: 'token:set-access',
  TOKEN_GET_REFRESH: 'token:get-refresh',
  TOKEN_SET_REFRESH: 'token:set-refresh',
  TOKEN_REPLACE: 'token:replace',
  TOKEN_CLEAR: 'token:clear',

  // ── web-login ─────────────────────────────────────────────────
  WEB_LOGIN_RESULT: 'web-login:result',
} as const

/**
 * 自动更新域的频道。
 *
 * <p>单独一组、单独导出：键名是动作（CHECK / STATUS / …），与 IPC_CHANNELS 的
 * 「域_动作」风格不同，合进总表会撞出 `IPC_CHANNELS.STATUS` 这种看不懂的名字。</p>
 */
export const UPDATE_CHANNELS = {
  CHECK: 'updater:check',
  DOWNLOAD: 'updater:download',
  INSTALL: 'updater:install',
  DISMISS: 'updater:dismiss',
  UNIGNORE: 'updater:unignore',
  CLEAR_ERROR: 'updater:clear-error',
  SEEN_ANNOUNCEMENT: 'updater:seen-announcement',
  GET_STATUS: 'updater:get-status',
  STATUS: 'updater:status',
} as const
