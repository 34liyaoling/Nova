/**
 * 对话流 —— 会话、消息、SSE 事件、附件、图片、流式与视图状态。
 *
 * <p>从 `shared/types.ts` 按域切出。这是前后端契约里最活跃的一块：
 * 渲染层的 store 与主进程的工具执行都围绕这里的 `Message` / `SSEEvent` 转。</p>
 */

// ==================== Conversation Types ====================

export interface Conversation {
  id: number
  userId: number
  model: string
  title: string
  promptTemplateCode: string | null
  /** 所属项目文件夹，null=全局/未指定 */
  projectPath: string | null
  createTime: string
}

export interface CreateConversationRequest {
  title?: string
  model?: string
  promptTemplateCode?: string
  projectPath?: string
}

/** 消息附图。后端用内联 data URL 下发（前端 <img> 无法带 Authorization 头，故不走独立图片接口）。 */
export interface MessageImage {
  mime: string
  /**
   * `data:<mime>;base64,...`；可能为空字符串 —— 服务端取不到字节时只下发 localPath，
   * 前端据此回退读本机副本，再失败显示「图片已过期」占位。
   */
  dataUrl: string
  width?: number
  height?: number
  /** 图片在用户本机的缓存路径（发送时落盘产生）。 */
  localPath?: string
}

export interface Message {
  id: number
  role: 'user' | 'assistant' | 'tool' | 'system'
  content: string
  /** 思考/推理内容，assistant 独有，单独存档，不出现在正文 */
  reasoning?: string
  /** 工具调用 JSON 串（数组），assistant 独有，用于渲染工具步骤 */
  toolCalls?: string
  /** 工具结果消息关联的工具调用 ID，用于把结果挂到对应的命令卡片上 */
  toolCallId?: string
  status: 'complete' | 'interrupted'
  createTime: string
  /** 该消息携带的图片（仅 user 消息）：历史消息由后端回填，乐观消息由前端本地填充。 */
  images?: MessageImage[]
}

// ==================== Answer Feedback (赞 / 踩) ====================

/** 回答级评价：赞或踩。 */
export type FeedbackRating = 'up' | 'down'

/** 一条消息上的评价；rating 为 null 表示未评价（接口只会返回有值的行）。 */
export interface MessageFeedback {
  messageId: number
  rating: FeedbackRating
}

// ==================== 子代理运行骨架（回放用） ====================

/**
 * 一次子代理派发的持久化骨架（后端 GET /conversations/{id}/sub-agent-runs）。
 *
 * <p>为什么需要它：流式期间的子代理只存在于内存 `run.agentMap`，一旦暂停、刷新、
 * 切换会话或重进历史，卡片就全部消失 —— 用户只能看到主管的正文，「谁做了什么、
 * 产出在哪」完全丢失。这里只带回画卡片所需的最小集合，不含每步流水
 * （那部分是过程信息，回放时按需从 artifact 取正文）。</p>
 */
export interface SubAgentRun {
  id: number
  /** 回合键：该子代理所属回合起始的用户消息 id。 */
  userMessageId: number | null
  /** 主管消息里那次 sub_agent__* 调用的 id（前端据此把工具卡替换成子代理卡）。 */
  toolCallId: string | null
  instanceId: string
  parentInstanceId: string | null
  agentCode: string | null
  agentName: string | null
  agentAvatar: string | null
  status: 'running' | 'done' | 'incomplete' | 'error' | 'cancelled'
  summary: string | null
  artifactHandle: string | null
  startedAt: string | null
  endedAt: string | null
}

// ==================== 任务计费（会话用量） ====================

/**
 * 一个任务的用量合计。后端把一次回合（用户发一条 → 多轮工具调用 → 最终回答）的全部模型调用
 * 回填到该回合最后一条 assistant 消息上，所以这里按 messageId 索引。
 * cost 单位元；priced=false 表示该任务里有未定价的调用，此时 cost 只含已定价部分，前端应显示「未定价」。
 */
export interface MessageUsage {
  messageId: number
  cost: number
  priced: boolean
  promptTokens: number
  cacheHitTokens: number
  cacheMissTokens: number
  completionTokens: number
  calls: number
  unpricedCalls: number
  model: string | null
}

/** 会话级用量：items 按消息、total 为全会话合计。 */
export interface ConversationUsageTotal {
  cost: number
  promptTokens: number
  cacheHitTokens: number
  cacheMissTokens: number
  completionTokens: number
  calls: number
  unpricedCalls: number
}

export interface ConversationUsage {
  items: MessageUsage[]
  total: ConversationUsageTotal
}

export interface ConversationDetail {
  id: number
  userId: number
  model: string
  title: string
  promptTemplateCode: string | null
  projectPath: string | null
  createTime: string
  messages: Message[]
  pageNum: number
  pageSize: number
  totalElements: number
  hasOlder: boolean
  hasNewer: boolean
  /**
   * 上下文压缩锚：null 或缺省表示该会话从未压缩（或锚已因回退/分支切换失效）。
   *
   * <p>压缩提示原先只活在流式回合的内存态里，刷新即丢。服务端把库里已有的
   * 压缩锚（boundary + summaryUpdatedAt）一并返回，前端据此在同一位置重建提示。</p>
   */
  compaction?: CompactionAnchor | null
  /**
   * 当前任务计划；null / 缺省 = 该会话没有计划，或计划已超过展示窗口（服务端默认 24 小时）。
   *
   * <p>过期过滤放在服务端，前端只做「有就画」：否则每条客户端都要各自实现一遍过期规则。
   * 下发它是因为计划若只活在前端内存，刷新或重进会话就没了，而模型侧一直在读库，
   * 会出现「模型记得做到第几步、界面却什么都不显示」。</p>
   */
  plan?: ConversationPlanStep[] | null
  /** 计划最后写入时间（与 plan 同时下发）。 */
  planUpdatedAt?: string | null
}

/** 会话计划的一步：与渲染层的 PlanStep 同形。 */
export interface ConversationPlanStep {
  title: string
  activeForm?: string
  status: 'pending' | 'in_progress' | 'completed'
}

/** 会话压缩锚（随会话详情下发）。 */
export interface CompactionAnchor {
  /** 摘要覆盖到的最后一条消息 id —— 提示插在这条消息之后。 */
  boundaryMessageId: number
  /** 压缩发生时间（摘要最后更新时间，ISO 字符串）。 */
  at: string
  /** 锚覆盖范围内的用户轮数；历史锚无法还原当时的 token 释放量。 */
  foldedRounds: number
}

// ==================== SSE Event Types ====================

/**
 * 上下文装不进当前模型窗口（后端 `error` 事件的 `code`）。
 *
 * 压缩与确定性兜底都已在调用主模型之前完成，走到这个错误说明本次请求注定失败：
 * 重发与「继续」都不会成功，唯一出路是切换到大窗口模型或新建会话。
 */
export const ERROR_CODE_CONTEXT_OVERFLOW = 'CONTEXT_OVERFLOW'

export type SSEEventType =
  | 'content'
  | 'reasoning'
  | 'tool_calls'
  | 'agent_request_approval'
  | 'done'
  | 'error'
  | 'approval_required'
  | 'tool_call'
  | 'tool_result'
  // 子代理执行事件（后端 scoped 协议）
  | 'agent_queued'
  | 'agent_start'
  | 'agent_end'
  | 'agent_tool_result'
  | 'sub_agent_error'
  | 'agent_approval_expired'
  /**
   * 提问超时（`ask_user` 等到窗口上限仍无回答）：后端已按最保守方案继续，
   * 前端据此收起提问浮层并让挂起的本地 Promise 以「已超时」结束（不提交结果）。
   */
  | 'agent_ask_expired'
  /** 后端执行的工具结果（如 web_search）：仅用于前端展示卡片，前端不执行该工具。 */
  | 'server_tool_result'
  /** 回合开始：携带本轮用户消息 id（本机文件快照的轮次键）。 */
  | 'started'
  /** 上下文压缩即将开始（越过水位、准备调压缩模型时下发一次）。 */
  | 'compaction_start'
  /** 压缩评估结束：`compacted` 区分是否真的压缩，用于收状态并插入压缩提示。 */
  | 'compaction'

export interface SSEEvent {
  type: SSEEventType
  content?: string
  toolCallId?: string
  toolName?: string
  arguments?: string | Record<string, unknown>
  message?: string
  /**
   * 结构化错误码（后端 `error` 事件下发），供前端按语义分支处理而不是只弹一句文案。
   *
   * <p>`CONTEXT_OVERFLOW`：上下文压缩与确定性兜底都已做完，仍装不进当前模型的输入窗口
   * —— 重试与「继续」都不会成功，唯一出路是切换到大窗口模型或新建会话。</p>
   */
  code?: string
  summary?: string
  /**
   * 本轮回答落库后的 assistant 消息 id（仅 `done` 携带）。
   *
   * <p>回合结束时前端要展示「消耗」明细，而用量按消息 id 聚合。此前必须等消息列表
   * 重新拉回本轮回答才能知道 id —— 那次刷新一旦迟到或被作废，金额就一直不显示。
   * 由终态事件直接下发，等于把「这轮花了多少」从「刷新是否成功」里解耦出来。</p>
   */
  messageId?: number
  /**
   * 子代理终态（仅 agent_end 携带）：done / incomplete / error / cancelled。
   * `incomplete` = 跑满迭代上限但没跑完，界面显示「未完成」而不是「完成」。
   */
  status?: string
  /**
   * 审批卡的有效期（秒），由后端随 `agent_request_approval` 下发。
   *
   * <p>以前前端完全不知道这个值，卡片只会「静静地过一会儿消失」，用户点开的
   * 时候已经过期了也不知道为什么。展示出来，配合 `agent_approval_expired`
   * 的原位提示，用户才知道自己有多少时间做决定。</p>
   */
  timeoutSeconds?: number
  // 子代理作用域字段（agent_start/agent_end/agent_tool_result 及带 agentPath 的
  // content/reasoning/tool_calls 都会携带，前端据此重建嵌套层级）
  //
  // agentPath 只表达类型层级（如 "writer > researcher"），同层级同类型的多个实例
  // 取值完全相同；agentInstanceId 才是本次派发的唯一身份（agentMap 的键），
  // agentParentId 指向父实例，前端据此还原嵌套树。
  agentPath?: string
  agentInstanceId?: string
  agentParentId?: string
  agentId?: string
  agentName?: string
  agentAvatar?: string
  success?: boolean
  /**
   * `agent_ask_expired` 携带：该提问已超出后端等待窗口，前端只需收起卡片。
   * 与审批过期同理 —— 后端已自行收尾，前端不得再提交任何结果。
   */
  askExpired?: boolean
  /** started 事件：本回合用户消息 id（本机文件快照的轮次键）。 */
  userMessageId?: number
  // 压缩事件字段（`compaction` 携带结果；`compaction_start` 不带载荷）
  /** 本次是否真的发生了压缩；false 表示评估过但未压缩（原因见 reason）。 */
  compacted?: boolean
  /** 压缩回收的估算 token 数，用于「上下文已压缩 · 回收 24.7k」这类提示。 */
  reclaimedTokens?: number
  /** 本次折叠的对话轮数，让用户知道折叠了多长的历史。 */
  foldedRounds?: number
  /** 压缩后摘要覆盖到的最后一条消息 id；-1 表示后端未给出（前端退回渲染在末尾）。 */
  boundaryAfter?: number
  /** 未压缩原因（below-high-water / backoff / no-shrink / …），仅用于日志与排查。 */
  reason?: string
}

// ==================== Message Stream Types ====================

export interface ActiveFile {
  path: string
  language: string
  content: string
}

// ==================== 附件（Attachment） ====================
//
// 用户在输入框选择本地文本/代码文件，主进程读取其内容后随消息上传，
// 由后端作为「当前打开的文件」上下文注入。仅支持文本类文件（二进制会被跳过）。

/** 一个成功读取的附件。 */
export interface AttachmentFile {
  /** 文件名（不含路径），用于展示。 */
  name: string
  /** 绝对路径。 */
  path: string
  /** 代码围栏语言标识（按扩展名推断，未命中为 text）。 */
  language: string
  /** 文件文本内容（超限时已截断）。 */
  content: string
  /** 原始文件字节数。 */
  size: number
  /** 是否因超过读取上限被截断。 */
  truncated: boolean
}

/** 选文件对话框的结果。 */
export interface SelectFilesResult {
  canceled: boolean
  files: AttachmentFile[]
  /** 被跳过的文件及原因（二进制/过大/超数量等），供前端提示。 */
  skipped: { name: string; reason: string }[]
}

// ==================== 图片（多模态） ====================
//
// 与「文本附件」是两条独立通道：文本附件被后端拼成一段系统文本注入，
// 而图片必须作为 user 消息的内容分片交给模型（放系统段会被上游直接拒绝）。
//
// 传输形态：首版为 base64 内联（备案未下来，自建域名 URL 上游取不到）。
// 压缩在**渲染层**用 canvas 完成 —— Chromium 的 canvas 能输出 webp，
// 而主进程可用的 Electron nativeImage 只能输出 JPEG/PNG。

/** 上行给后端的图片负载（纯 base64，不含 `data:` 前缀）。 */
export interface ImagePayload {
  /** 文件名，仅展示用。 */
  name: string
  /** 图片类型，须与真实格式一致（后端会按文件头魔数复核）。 */
  mime: 'image/png' | 'image/jpeg' | 'image/webp'
  /** 纯 base64（压缩后的数据）。 */
  dataBase64: string
  width: number
  height: number
  /**
   * 图片在发送端本机的缓存路径（发送时由主进程落盘后填入）。
   *
   * <p>历史轮次不再重发图片字节，装配时只把这个路径作为占位交给模型，
   * 模型需要时用 read_file 读取（对齐 Claude Code 的 image-in-cache 做法）。</p>
   */
  localPath?: string
}

/** 本轮图片落盘到本机会话目录的结果：与入参同序，失败项为 null。 */
export interface CachedConversationImages {
  ok: boolean
  paths: Array<string | null>
  error?: string
}

/** 渲染层持有的图片：上行负载 + 本地预览与体积（后两者不发送）。 */
export interface ImageAttachment extends ImagePayload {
  /** 渲染层生成的稳定标识，仅用于列表增删与 key。 */
  id: string
  /** 压缩后字节数。 */
  size: number
  /** 本地预览用 data URL，仅渲染、不上行。 */
  previewUrl: string
}

/** 主进程读到的原始图片（未压缩）；压缩由渲染层完成。 */
export interface RawImageFile {
  name: string
  path: string
  /** 原始字节的 base64（不含 `data:` 前缀）。 */
  dataBase64: string
  /** 原始字节数。 */
  size: number
}

/** 选图片对话框的结果。 */
export interface SelectImagesResult {
  canceled: boolean
  images: RawImageFile[]
  /** 被跳过的图片及原因（非图片/过大/超数量等），供前端提示。 */
  skipped: { name: string; reason: string }[]
}

export interface ToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: {
      type: string
      properties: Record<string, unknown>
      required?: string[]
    }
  }
}

// ==================== Streaming Message State ====================

export interface StreamingMessage {
  role: 'assistant'
  content: string
  reasoning: string
  toolCalls: SSEEvent[]
  status: 'streaming' | 'complete' | 'error' | 'awaiting_tool' | 'awaiting_approval'
  summary?: string
}

// ==================== UI State Types ====================

export type ViewMode = 'chat' | 'settings'

export interface Toast {
  id: string
  type: 'success' | 'error' | 'info' | 'warning'
  message: string
}
