/**
 * 智能体运行时 —— 检查点、文件变更记账、模型目录、提示词模板。
 *
 * <p>从 `shared/types.ts` 按域切出：这些结构描述「一次任务留下了什么」，
 * 与「对话内容本身」是两回事（前者可回放、可回退，后者只是消息）。</p>
 */

// ==================== Checkpoint Types ====================

export type CheckpointType =
  | 'user_message'
  | 'assistant_message'
  | 'tool_complete'
  /** 历史遗留：分支式回溯的哨兵档。单时间线改造后不再产生，仅为兼容旧数据保留。 */
  | 'BACKTRACK_FORK'

export interface Checkpoint {
  id: number
  checkpointType: CheckpointType
  messageId: number | null
  stepIndex: number | null
  label: string
  createdAt: string
  /** @deprecated 单时间线改造后后端恒为 null；保留字段仅为兼容旧接口返回。 */
  branchId: number | null
  /**
   * 是否可从该检查点回溯（后端 ConversationCheckpointResponse.recoverable：
   * 有全量快照，或有 deltaJson 且带 base 锚点才算可回溯）。
   * 缺省（undefined）按可回溯处理，兼容旧数据。
   */
  recoverable?: boolean
}

/** 回退范围：仅对话 / 仅文件 / 两者（由用户在确认弹窗里选择）。 */
export type RollbackScope = 'conversation' | 'files' | 'both'

/** POST /conversations/{id}/rollback 请求体。 */
export interface RollbackRequest {
  checkpointId: number
  scope?: RollbackScope
}

/** 回退结果（普通 JSON，不是 SSE）。 */
export interface RollbackResponse {
  rollbackId: number
  scope: RollbackScope
  targetCheckpointId: number | null
  targetMessageId: number | null
  /** 回退后的 HEAD；null 表示会话已空（撤销的是第一轮）。 */
  headMessageId: number | null
  deletedMessages: number
  deletedCheckpoints: number
  invalidatedMemories: number
  invalidatedArtifacts: number
  /** 被撤销那一轮的提问原文，用于回填输入框。 */
  userMessageContent: string | null
  userMessageCreatedAt: string | null
  /** 是否需要调用本机文件快照还原（scope = files / both）。 */
  fileRestoreRequired: boolean
  undoUntil: string | null
  /** 撤销这次回退会丢弃「回退之后新增的对话」（HEAD 已前移）。 */
  requiresDiscard?: boolean
  /** requiresDiscard=true 时，将被丢弃的用户轮数。 */
  discardTurns?: number
}

/** 撤销回退的结果。 */
export interface UndoRollbackResponse {
  rollbackId: number
  scope: RollbackScope
  restoredMessages: number
  restoredCheckpoints: number
  restoredArtifacts: number
  headMessageId: number | null
  /** 被撤销那一轮的用户消息 id：文件正向还原以它为快照键。 */
  fileMessageId: number | null
  undoUntil: string | null
  note: string
  /** 本次撤销是否顺带丢弃了「回退之后新增的对话」。 */
  discarded?: boolean
  discardedMessages?: number
  /** 被丢弃的轮次（用户消息 id，从旧到新）：桌面端据此按轮反序还原这些轮的文件。 */
  discardedTurnMessageIds?: number[]
}

/** 最近一次可撤销回退（恒 200，避免 204 空体）。 */
export interface LatestRollbackResponse {
  undoable: boolean
  rollback: RollbackResponse | null
}

// ==================== File Change Tracking Types ====================

/** 按轮文件快照的预览项（只在本机，不上传）。 */
export interface TurnFileSummaryItem {
  /** 相对项目根的路径（根外文件给绝对路径）。 */
  path: string
  root: string
  kind: 'created' | 'modified' | 'deleted'
  /** 内容是否可回退（超限或读取失败为 false）。 */
  available: boolean
}

/**
 * 一轮的文件快照摘要。
 *
 * <p>{@code available=false} 表示这一轮**根本没有快照**（功能上线前的旧对话、
 * 或已被保留策略淘汰）；{@code available=true} 但 {@code items} 为空表示
 * 「记录了，只是这轮没动过文件」。两者在弹窗里必须说成不同的话 ——
 * 否则用户会把「没改文件」误读成「功能坏了」。</p>
 */
export interface TurnFileSummary {
  available: boolean
  /**
   * 数据来源：
   * - git = 整工作区影子快照（覆盖 shell / MCP / 编辑器改动，二进制安全）
   * - manifest = 旧版逐文件清单（只覆盖内置文件工具）
   */
  source?: 'git' | 'manifest'
  items: TurnFileSummaryItem[]
}

/** 按轮文件快照的还原结果。 */
export interface TurnRestoreResult {
  ok: boolean
  /** 该轮是否存在快照；false = 老会话或该轮没有内置工具改动。 */
  available: boolean
  restored: number
  removed: number
  skipped: number
  conflicts: Array<{ path: string; reason: string }>
}

/** 单个文件的变更（oldContent=修改前全文，newContent=修改后全文；新增文件 oldContent 为空） */
export interface FileChangeInfo {
  /** 相对项目根的路径，如 src/App.tsx */
  path: string
  /** 绝对路径 */
  absPath: string
  /** 修改前全文（新文件为 null；未取正文时为 null） */
  oldContent: string | null
  /** 修改后全文（未取正文时为空串） */
  newContent: string
  /** 新增行数 */
  additions: number
  /** 删除行数 */
  deletions: number
  /** 改动性质；旧数据可能缺失（按 oldContent 是否为 null 推断） */
  kind?: 'created' | 'modified' | 'deleted'
  /**
   * 本次返回是否携带正文。
   *
   * 列表态（按轮元数据）为 false；正文预算用尽/超大/二进制文件也为 false。
   * 界面据此显示「无内容可预览」，不能把空串当成「文件被清空」。
   */
  contentAvailable?: boolean
  /** 无正文的具体原因；只有 contentAvailable=false 时才有值。 */
  contentUnavailableReason?: 'binary' | 'too-large' | 'budget'
  /** 重命名的原路径（相对项目根）；有值说明本条是一次改名，不是新建。 */
  renamedFrom?: string
}

/** 一次任务（agent run）结束后返回的文件变更汇总 */
export interface FileChangeSummary {
  conversationId: number
  files: FileChangeInfo[]
  totalFiles: number
  totalAdditions: number
  totalDeletions: number
}

/**
 * 按轮的文件变更元数据（不带正文）。
 *
 * 归属只用 `userMessageId`：轮次序数会因发送失败、切会话、分页重算而漂移，
 * 消息 id 才是稳定键。`turn` 仅用于升级前的历史数据（当时存的就是序数）。
 */
export interface FileChangesByTurn {
  userMessageId: number | null
  turn: number | null
  summary: FileChangeSummary
}

// ==================== Model Types ====================

// 可编辑的模型参数
export interface ModelParams {
  // 传 null 表示「清空该项覆盖、回退默认」
  temperature?: number | null
  max_tokens?: number | null
  top_p?: number | null
  // 服务端装配的输入预算（per-model，per-user），不发往上游
  max_context_tokens?: number | null
}

export interface ModelInfo {
  id: string
  name: string
  // 前端展示名（官方版本号，如 DeepSeek-V4.1-Flash）；后端已保证回落为 name，展示时仍建议 ?? name 兜底
  display_name?: string
  provider: string
  // 叠加当前用户覆盖后最终生效的参数值
  params: ModelParams
  // config.yaml 中的默认参数值
  defaults: ModelParams
  // 允许用户编辑的参数名列表
  editable: string[]
  // 当前用户是否改过这个模型的参数
  overridden: boolean
  // 模型官方上下文窗口（物理值，只读参考）
  context_window: number
  // 该模型是否支持图片输入（后端由网关模型清单透出）。false 时前端应禁用贴图入口。
  vision: boolean
  // 厂商官方最大输出（物理天花板）
  max_output_tokens: number
  // 默认输出（不含用户覆盖：网关默认 → 全局兜底）
  default_output: number
  // 最大输出上限（厂商上限 ∩ 窗口 − 已存输入预算）
  max_tokens_limit: number
  // 输入预算上限（窗口 − 生效输出）
  max_context_tokens_limit: number
}

export interface ModelsResponse {
  models: ModelInfo[]
  default: string
}

// ==================== Prompt Template Types ====================

export interface PromptTemplate {
  id: number
  code: string
  name: string
  category: string
  content: string
  description: string | null
  isDefault: boolean
  isActive: boolean
  version: number
  createTime: string
  updateTime: string
}

// ==================== Agent / System Types ====================

export interface AgentInfo {
  code: string
  name: string
  avatar: string
  description: string
}

export interface AgentSystem {
  code: string
  name: string
  description: string
  sortOrder: number
  agents: AgentInfo[]
}

