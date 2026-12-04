/**
 * 扩展能力 —— 本地技能与插件市场。
 *
 * <p>从 `shared/types.ts` 按域切出：它们的生命周期是「安装 / 卸载 / 扫描」，
 * 与对话无关，只是恰好也走 IPC。</p>
 */

// ==================== Agent Skills Types ====================

/** 技能档位：global = 全局技能（对所有项目生效），local = 局部技能（仅对该项目生效）。 */
export type SkillScope = 'global' | 'local'

/** 技能元数据（L1 渐进披露，随聊天请求上传）。 */
export interface SkillMeta {
  name: string
  description: string
}

/** 客户端扫描到的技能完整信息（含所在档位与磁盘目录）。 */
export interface SkillInfo extends SkillMeta {
  scope: SkillScope
  dir: string
}

/**
 * 市场专家定义（客户端扫描本地已安装专家后随请求上行）。
 *
 * <p>与内置子代理的区别只有来源：不放数据库，不落服务端，仅在单次请求内生效。</p>
 */
export interface AgentDefinition {
  code: string
  name: string
  description: string
  content: string
  model?: string
  /** 工具白名单；为空表示沿用「无白名单」的兼容行为。 */
  tools?: string[]
}

/** 客户端扫描已安装专家的结果。 */
export interface AgentScanResult {
  ok: boolean
  agents?: AgentDefinition[]
  error?: string
}

/** 技能管理操作（新建/保存/删除）的结果。 */
export interface SkillOpResult {
  ok: boolean
  error?: string
}

/**
 * 项目记忆条目：`<项目根>/.nova/memory/project.md` 里的一个 `## 标题` 段落。
 * 项目记忆存在用户本机、按项目隔离，服务端不存储（与云端用户画像分开）。
 */
export interface MemoryEntry {
  title: string
  content: string
}

/** 项目记忆读取结果。raw 为文件原文，供用户在编辑器里对照。 */
export interface MemoryReadResult {
  ok: boolean
  entries: MemoryEntry[]
  path?: string
  raw?: string
  error?: string
}

/** 项目记忆写入/删除结果：成功后回传最新条目集，省一次读取往返。 */
export interface MemoryOpResult {
  ok: boolean
  entries?: MemoryEntry[]
  error?: string
}

/**
 * 云端记忆条目（服务端 global 层）。
 *
 * <p>与本地 `MemoryEntry` 是两种东西：本地项目记忆按项目存在用户机器上，
 * 云端只存跨项目的用户画像。管理页只列云端，因为本地那份本身就是文件。</p>
 */
export interface CloudMemory {
  id: number
  scope: string
  type: string
  title: string
  content: string
  /** extracted=后台自动提取；agent=模型主动写入；user_marked=用户在管理页手写。 */
  source: string
  /** true=用户钉住的规矩：不淘汰、不截断、AI 不得覆盖。 */
  pinned: boolean
  accessCount: number
  createdAt: string
  updatedAt: string
}

/** 新建云端记忆的请求体。 */
export interface CloudMemoryCreate {
  title: string
  content: string
  type?: string
  projectPath?: string
  pinned?: boolean
}

/** 记忆开关：随每次发消息上行，后端据此决定注入与工具下发。 */
export interface MemoryOptions {
  cloud: boolean
  local: boolean
}

/** 工具结果附带的图片（read_file 读图片文件时产生）。 */
export interface ToolResultImage {
  mime: string
  /** 纯 base64 或 data URL。 */
  dataBase64: string
  width?: number
  height?: number
}

export interface ToolResultRequest {
  toolCallId: string
  success: boolean
  data?: unknown
  /**
   * 工具结果里的图片：后端会在 tool 消息之后追加一条 user 消息转交给模型
   * （OpenAI 兼容协议下 tool 消息只能放文本）。
   */
  images?: ToolResultImage[]
  durationMs?: number
  error?: {
    code?: string
    message?: string
    recoverable?: boolean
  }
}

export interface ApprovalRequest {
  toolCallId: string
  approved: boolean
  data?: string
  /**
   * 记忆范围（只到本轮）：
   * - `always`：本轮内不再询问**该工具**（非命令类工具走这条）
   * - `command:<首词>`：本轮内不再询问**该首词的命令**（`run_command` 走这条）
   * - 其它 / 缺省：只对这一次生效
   *
   * <p>命令维度是审批统一化加的：用户点「本轮内允许」时针对的是他眼前那一条命令，
   * 而 `always` 的语义是"这一轮所有命令都别问"，那比用户同意的大得多。
   * 破坏性首词（`del` / `format`…）由后端 {@code sanitizeRemember} 直接降级为一次性。</p>
   *
   * <p>跨轮规则不在这里，而是客户端的「自动批准规则」随消息上传。</p>
   */
  remember?: 'always' | `command:${string}`
  /**
   * 审批卡倒计时归零触发的自动拒绝（`approved=false, expired=true`）。
   * 后端据此把回注给模型的文案写成「审批超时」而非「用户拒绝」。
   */
  expired?: boolean
}

// ==================== Plugin Market Types ====================

/** 插件类型：技能 / 专家 / 应用接入（MCP）。 */
export type PluginType = 'skill' | 'agent' | 'mcp'

/** GET /api/plugins/catalog 返回的单条目录项（全局，不按用户隔离）。 */
export interface PluginCatalogItem {
  id: string
  type: PluginType
  name: string
  displayName: string
  author: string
  /** 许可证标识（如 Apache-2.0）；空串表示未声明。 */
  license?: string
  /** 上游仓库地址，仅用于溯源展示。 */
  sourceRepo?: string
  description: string
  category: string
  version: string
  official: boolean
  /**
   * 条目来源：`manual`（数据库手写/历史条目）、`index`（官方索引镜像）、
   * 或第三方市场域名（P4）。列表里用它标注来源。
   */
  source?: string
  /** 发布者标识（P6）。 */
  publisher?: string
  /** 是否经过官方校验（仅展示，不代表安装授权）。 */
  verified?: boolean
  /** 生命周期：active | deprecated | removed（removed 不会出现在目录里）。 */
  status?: 'active' | 'deprecated' | 'removed'
}

/** 安装关系（user × device）：GET /api/plugins/installed 与安装接口共用。 */
export interface PluginInstallItem {
  pluginId: string
  version: string
  status: 'installed' | 'uninstalled'
  /** 目录里的名称/类型/生命周期（用于「已下架」提示与清理，P6）。 */
  type?: PluginType
  name?: string
  displayName?: string
  lifecycle?: 'active' | 'deprecated' | 'removed'
}

/** 主进程隔离目录操作结果。 */
export interface PluginDirResult {
  ok: boolean
  path?: string
  error?: string
}

/** 插件清单：安装时按类型决定下载地址 / 启动命令。 */
export interface PluginManifest {
  kind?: PluginType
  /** 技能：归档地址 + 哈希 + 大小 + 归档内子目录。 */
  archiveUrl?: string
  archiveSha256?: string
  archiveSize?: number
  path?: string
  /** 专家：定义正文与元数据。 */
  code?: string
  name?: string
  description?: string
  avatar?: string
  model?: string
  content?: string
  /** 专家：可选工具白名单（工具名数组）。 */
  tools?: string[]
  /** MCP：启动命令。 */
  command?: string
  args?: string[]
  transport?: string
  runner?: string
  /**
   * MCP 归档通道：与技能同一套「下载 → sha256 → 解压」，解压到
   * market/<uid>/<device>/mcp/<name>，再用 node 跑 `entry`。
   * 清单给了 archiveUrl 时优先走这条，忽略 command/args。
   */
  archiveHosts?: string[]
  /** 归档内入口文件（相对解压目录），缺省 src/index.mjs。 */
  entry?: string
  /**
   * MCP：只读直出名单与开放项。装进 mcp.json 的不仅是 command/args——
   * 否则市场装完只能是"能跑但模型看不见"的半成品。
   */
  readOnlyTools?: string[]
  denyTools?: string[]
  exposeReadOnlyWithoutPath?: boolean
  callTimeoutMs?: number
  /**
   * MCP：随配置一起写入子进程的环境变量（原名覆盖父进程环境）。
   *
   * <p>面向「需要用户自己填凭据」的插件。市场清单里不放真实密钥，只声明它支持 env，
   * 由用户装完后在 mcp.json 的该条目里填写。</p>
   */
  env?: Record<string, string>
}

/** GET /api/plugins/{id} 返回：目录字段 + 解析后的清单。 */
export interface PluginDetail extends PluginCatalogItem {
  manifest: PluginManifest
}

/** 安装 / 卸载结果。 */
export interface PluginInstallResult {
  ok: boolean
  path?: string
  error?: string
}
