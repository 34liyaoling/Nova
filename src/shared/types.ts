// ==================== Auth Types ====================

/**
 * 主进程安全策略拒绝执行命令时，错误文案的统一前缀。
 *
 * <p>渲染层据此区分「被策略拦下」与「命令真的执行失败」：前者是**可操作**的
 * （换命令 / 调权限 / 手动放行），应当用中性色提示；后者才用红色。</p>
 * <p>前缀放在共享层，避免两边各写一份字面量后悄悄分叉。</p>
 */
export const COMMAND_DENIED_PREFIX = '命令被拒绝'

export interface UserInfo {
  userId: number
  username: string
  userAccount: string
  email: string | null
  phone: string | null
  gender: string | null
  age: number | null
  refreshToken?: string | null
  accessToken?: string | null
}

export interface LoginRequest {
  account: string
  password: string
}

/** 邮箱验证码登录（POST /api/auth/login/email-code） */
export interface EmailCodeLoginRequest {
  email: string
  verifyCode: string
}

export interface RefreshRequest {
  refreshToken: string
}

// ==================== User Types ====================

export interface UserProfile {
  id: number
  username: string
  userAccount: string
  email: string | null
  phone: string | null
  gender: string | null
  age: number | null
  createTime: string
}

export interface UpdateProfileRequest {
  email?: string
  phone?: string
  gender?: 'male' | 'female' | 'other'
  age?: number
}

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

// ==================== MCP（Model Context Protocol） ====================
//
// 前端 Electron 主进程作为 MCP 客户端，连接本地 MCP server（如 windows-mcp）。
// 工具名统一前缀化：mcp__<server>__<tool>，便于与内置/前端工具区分并做白名单前缀匹配。

/** MCP 客户端发现的一个工具（名字已前缀化）。 */
export interface McpToolInfo {
  name: string
  description?: string
  /** 工具的 JSON Schema，可直接作为 OpenAI function.parameters 使用。 */
  parameters?: Record<string, unknown>
}

/** MCP 客户端运行状态（供诊断/设置展示）。 */
export interface McpStatusInfo {
  status: 'stopped' | 'starting' | 'ready' | 'error'
  servers: string[]
  toolCount: number
}

/** MCP 工具调用结果。 */
export interface McpCallResult {
  success: boolean
  data?: string
  error?: string
}

// ==================== 沙箱权限（两维模型） ====================

/**
 * 文件访问：**本地**边界，决定 `authorize` 是否允许写/命令。
 * 与后端审批强度互不影响——这是把旧三档拆开的原因。
 */
export type SandboxFileAccess = 'readonly' | 'write'

/**
 * 审批强度：**后端**行为，决定工具调用是否要人工确认。
 * - strict：写文件也要确认（最啰嗦，适合第一次用）
 * - danger-only：只有删除/命令/MCP 要确认
 * - never：完全访问 —— 后端不审批，客户端也不再确认越界访问与「命令无法校验」。
 *   仅「安全规则里被设为拒绝的位置」和只读档的写限制仍然生效。
 */
export type SandboxApprovalPolicy = 'strict' | 'danger-only' | 'never'

/** 旧的三档，仅用于兼容旧后端与旧 IPC。 */
export type SandboxPermission = 'readonly' | 'standard' | 'full'

/** 一次越界授权覆盖的操作类型。 */
export type SandboxOpKind = 'read' | 'write' | 'command'

export interface SandboxGrant {
  /** 授权时的原始路径（展示用）。 */
  root: string
  /** 该路径下已放行的操作类型。 */
  kinds: SandboxOpKind[]
  /** 授权时间（ISO）。 */
  grantedAt: string
}

/** 自动批准规则：只减少打扰，不扩大可访问范围。 */
export interface SandboxRule {
  /** 工具名，支持尾部 `*` 通配（如 `mcp__github__*`）。 */
  tool: string
  action: 'allow' | 'deny'
  /**
   * 仅 `run_command` 使用：命令**首词**（如 `dir`、`git`）。
   *
   * <p>整个工具级的 allow 对命令等于全面放开，所以命令的"不再审核"必须收窄到前缀。
   * 只允许安全字符（字母数字点横线），且破坏性首词（del / format 等）在入口就被拒绝。</p>
   */
  commandPrefix?: string
}

/** 权限中心的聚合快照（设置页一次拉全）。 */
export interface SandboxStatus {
  fileAccess: SandboxFileAccess
  approvalPolicy: SandboxApprovalPolicy
  /** 由两维派生的旧三档。 */
  permission: SandboxPermission
  confirmTimeoutSec: number
  minConfirmTimeoutSec: number
  maxConfirmTimeoutSec: number
  grants: SandboxGrant[]
  rules: SandboxRule[]
  /** 已信任的 MCP server：只有它们自报的只读注解会被采信。 */
  trustedMcpServers: string[]
}

/** 主进程 → 渲染层的 app 内确认请求。 */
export interface SandboxConfirmRequest {
  id: string
  reason: 'escape' | 'uncertain'
  targets: Array<{ kind: SandboxOpKind; target: string }>
  grantKinds: SandboxOpKind[]
  timeoutMs: number
  note?: string
  /** 当前会话的工作目录：用户判断"这算不算越界"的基准线。 */
  workspace?: string
}

/**
 * 路径目标的判定结论来源。
 * - out-of-scope：确知落在沙箱根外（硬性越界）
 * - dynamic：含 shell 展开（`%VAR%` / `$env:X`），落点静态不可知
 * - uncertain-script：内联脚本里的绝对路径，可能是真实访问也可能是字符串字面量
 */
export type ActionTargetReason = 'out-of-scope' | 'dynamic' | 'uncertain-script'

export interface ActionTarget {
  path: string
  reason: ActionTargetReason
}

/** 动作类型：本地命令 / 本地文件操作 / MCP 工具调用。 */
export type ActionKind = 'command' | 'file' | 'mcp'

/**
 * 这次动作会不会改变环境。
 * - read：只读，不改变任何东西
 * - additive：会写，但只新增（不覆盖、不删除）
 * - destructive：会覆盖 / 删除 / 外发，撤不回来
 * - unknown：**没有任何证据**（不是"确定危险"，是"不知道"）
 *
 * <p>`unknown` 和 `destructive` 在准入上等价（都问），在呈现上不等价：
 * 前者不能顶着"不可逆"的徽章去吓人，只能说"这个工具没声明自己的行为"。</p>
 */
export type ActionEffect = 'read' | 'additive' | 'destructive' | 'unknown'

/**
 * 结论的证据来源 —— 卡面上必须标出来，因为可信度完全不同。
 * - annotation：MCP server 自己的注解（只在已信任的 server 上采信）
 * - schema：参数声明 + 我们实测算出的路径
 * - heuristic：客户端按工具名推断（只用于升高风险）
 * - none：什么都没有
 */
export type ActionBasis = 'annotation' | 'schema' | 'heuristic' | 'none'

/** MCP 动作的额外事实（命令类动作为空）。 */
export interface McpActionFacts {
  server: string
  tool: string
  /** 用户是否已信任该 server：决定 server 自报的注解能不能采信。 */
  trusted: boolean
  /** 会与外部世界交互（开放世界）——风险不在文件系统上。 */
  external: boolean
  /** server 给的展示名（`annotations.title`），没有就用子工具名。 */
  title?: string
}

/**
 * 一次「动作」的风险画像。
 *
 * <p><b>为什么需要它</b>：审批判定原本只有工具名（`run_command`），而真正的风险是
 * 「命令做了什么 + 会碰到哪些路径 + 可不可逆」。三者分散在两个引擎里 —— 后端只看
 * 命令首词、主进程只看路径 —— 没有任何一处同时持有。画像把三者算成一个结论，
 * 让审批卡能显示「它会删掉 D 盘这两个目录」而不是「执行命令 run_command」。</p>
 *
 * <p><b>它不是安全边界</b>：只是一份呈现用的推导结果。真正的拦截仍在
 * `authorize`（路径）与 `assertCommandSafe`（破坏性命令）里。</p>
 */
export interface ActionProfile {
  kind: ActionKind
  tool: string
  /** 命令首词（去掉路径与 .exe），非命令工具为 null。 */
  verb: string | null
  /** 命令原文；MCP 动作为空串。 */
  command: string
  /** 解析后的实际工作目录（相对 cwd 已按沙箱根展开）。 */
  cwd: string
  targets: ActionTarget[]
  /** 删除 / 覆盖 / 外发这类不可逆动作（**只在有证据时**为 true）。 */
  irreversible: boolean
  /** 会不会改变环境；MCP 上取自注解或启发式。 */
  effect: ActionEffect
  /** 上面的结论从哪来。 */
  basis: ActionBasis
  mcp?: McpActionFacts
  /**
   * 绑定键：`sha256(tool + command + cwd)`。
   *
   * <p>用户在卡上批准的是**这一条**命令，执行时必须能证明跑的还是同一条 ——
   * 否则就成了「批 A 行 B」。执行侧用同一个键取回画像，取不到就退回原有确认流程。</p>
   */
  key: string
}

export interface DescribeActionRequest {
  tool: string
  /** run_command 的命令原文；MCP 工具为空。 */
  command: string
  /** run_command 的工作目录；MCP 工具忽略。 */
  cwd?: string
  /** 工具的完整入参（MCP 用它找路径类参数、判定子工具）。 */
  args?: Record<string, unknown>
  conversationId?: number
}

export type DescribeActionResult =
  | { ok: true; profile: ActionProfile }
  | { ok: false; error: string }

// ── 授权决策库（v5） ────────────────────────────────────────────────────────
// 定义放在共享层而不是 main/sandbox/decide.ts：设置页要按它渲染「我的授权」，
// 而渲染层不该 import 主进程模块。decide.ts 只是 type-only 转出这些名字。

/** 决策针对的稳定特征。 */
export type DecisionKind = 'tool' | 'command' | 'path' | 'target'

export type DecisionAction = 'allow' | 'deny'

/**
 * 记忆范围。
 * - persist：落盘，跨进程/跨会话有效（规则表、目录授权）
 * - session：仅本次运行有效（静态不可校验目标的确认/拒绝）
 */
export type DecisionScope = 'session' | 'persist'

/** 一次越界授权覆盖的操作类型。 */
export type DecisionOpKind = 'read' | 'write' | 'command'

/**
 * 一条授权决策。
 *
 * <p>四种 kind 的字段互斥（拆联合类型更"正确"，但序列化、清洗、迁移都要写四份分支，
 * 收益不抵成本）。{@link Decision.id} 是稳定身份，upsert 时按它去重。</p>
 */
export interface Decision {
  id: string
  kind: DecisionKind
  action: DecisionAction
  scope: DecisionScope
  createdAt: string
  /** kind=tool / command：工具名；tool 支持尾部 `*` 通配。 */
  tool?: string
  /** kind=command：命令首词（小写、不含路径与 .exe）。 */
  verb?: string
  /** kind=path：放行的目录。 */
  root?: string
  /** kind=path：该目录下已放行的操作类型。 */
  kinds?: DecisionOpKind[]
  /** kind=target：静态不可校验的原始 token（`%USERPROFILE%\x` 这类）。 */
  target?: string
  /** 一句人话，供「我的授权」面板展示。 */
  note?: string
}

/** 一次求值要问的问题：带哪些特征就判哪些维度，未带的维度视为不参与。 */
export interface DecisionQuery {
  tool?: string
  verb?: string
  path?: { root: string; kind: DecisionOpKind }
  target?: string
}

export interface SendMessageRequest {
  content?: string
  toolCallId?: string
  tools?: ToolDefinition[]
  projectPath?: string
  /**
   * 本地项目记忆（客户端读取 `<项目根>/.nova/memory/project.md` 后上行）。
   *
   * <p>服务端只在本轮注入为独立上下文段，不落库——项目记忆的事实源始终在用户机器上。
   * 无条目时客户端不带该字段。</p>
   */
  projectMemory?: string
  /**
   * 记忆开关（客户端本地偏好随请求上行）。
   *
   * <p>后端据此决定「注入哪些记忆段」与「下发哪些记忆工具」——两者必须同源，
   * 否则会出现「工具在、注入不在」：模型写了记忆，下一轮却看不到。</p>
   */
  memoryOptions?: MemoryOptions
  mode?: string
  model?: string
  /** 旧的三档字段：保留给尚未升级的后端（新后端会优先用下面两维）。 */
  sandboxLevel?: string
  /** 文件访问维度：由主进程派生后随请求上报，后端只用于展示/审计。 */
  fileAccess?: SandboxFileAccess
  /** 审批强度维度：后端据此决定工具调用是否需要人工审批。 */
  approvalPolicy?: SandboxApprovalPolicy
  /** 自动批准规则，deny 优先于 allow。 */
  approvalRules?: SandboxRule[]
  activeFiles?: ActiveFile[]
  /** 本轮随消息上行的图片（已压缩；base64 内联）。后端会按魔数复核格式。 */
  images?: ImagePayload[]
  /** 本次可用的技能元数据（客户端扫描本地技能目录后携带，已按启用状态与同名去重过滤）。 */
  skills?: SkillMeta[]
  /**
   * 本次可用的市场专家定义（客户端扫描本地已安装专家后携带）。
   *
   * <p>服务端只在本次请求内使用：暴露为 sub_agent__&lt;code&gt; 并在派发时作为系统提示词，
   * 请求结束即丢弃。不落库、不读客户端目录。</p>
   */
  agents?: AgentDefinition[]
  /** 用户显式 /name 调用时指定的技能名，可空。 */
  forcedSkill?: string
  /**
   * 本机环境事实块（客户端探测后上行）。
   *
   * <p>后端只把它追加到**最后一条 user 消息尾部**，不落库、不进 checkpoint、不参与记忆抽取。
   * 放尾部而不是 system：环境一变不会连累历史缓存（前缀缓存的失效边界是第一处字节差异）。</p>
   */
  clientEnv?: string
}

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

// ==================== Billing / Wallet Types ====================
//
// 「预充值 + 按量扣费」钱包。金额一律用**字符串**承载（后端即字符串返回），
// 避免 JS number 的浮点误差在展示/累加时渗出。

/** GET /api/billing/balance —— 当前用户余额。 */
export interface BalanceInfo {
  balance: string
  currency: string
}

/** 流水方向：充值入账 / 按量扣费。 */
export type LedgerType = 'RECHARGE' | 'DEDUCT'

/** 单条资金流水。扣费 amount 为负值字符串。 */
export interface LedgerEntry {
  type: LedgerType
  amount: string
  balanceAfter: string
  refId: string
  remark: string | null
  createTime: string
}

/**
 * 分页流水（GET /api/billing/ledger?page=0&size=20）。
 * 只强约束 content —— 列表渲染只依赖它；其余分页字段由后端封装决定，取不到即忽略。
 */
export interface LedgerPage {
  content: LedgerEntry[]
  totalElements?: number
  totalPages?: number
  number?: number
  size?: number
}

/** POST /api/billing/recharge —— 创建充值订单后拿到的收银台信息。 */
export interface RechargeOrder {
  outTradeNo: string
  checkoutPath: string
  amount: string
  status: string
}

/**
 * POST /api/billing/query —— 交易查询的显式状态映射。
 *
 * 只有 status==='PAID' 才算支付成功；`apiSuccess` 仅表示支付宝接口调用成功，
 * **不等于**付款成功。后端在 PAID 时会顺带幂等结算一次（未收到异步通知时的入账兜底）。
 */
export interface TradeQueryResult {
  outTradeNo: string
  status: 'PAID' | 'PENDING' | 'CLOSED' | 'UNKNOWN'
  /** 支付宝原始 trade_status，可能为空 */
  rawTradeStatus: string | null
  tradeNo: string | null
  totalAmount: string | null
  apiSuccess: boolean
  code: string | null
  subMsg: string | null
  /** 本次查询是否触发/确认了本地结算 */
  settled: boolean
}

// ==================== Error Types ====================

export interface ApiError {
  timestamp: string
  status: number
  error: string
  message: string
  path: string
}

// ==================== Electron IPC Types ====================

export interface ToolExecutionContext {
  toolName: string
  arguments: Record<string, unknown>
  projectPath?: string
}

export interface ToolExecutionResult {
  success: boolean
  data?: string
  error?: string
  durationMs?: number
  /** 工具读到的图片（read_file 读 png/jpg/webp 时）：随结果回传后端，由模型直接查看。 */
  images?: ToolResultImage[]
}

// ==================== 运行时探测 ====================

/**
 * 运行时状态。
 *
 * <p>`managed` = Nova 私有安装；`system` = 用户自己装的；`electron` = Electron 自带（无 npm）；</p>
 * <p>`broken` = 指针指向残缺目录（要报 broken 而不是 missing，否则用户会反复"重装也没用"）。</p>
 */
/**
 * `custom` = 用户在「环境配置」里显式指定的可执行文件。
 *
 * <p>优先级最高：用户明确选了某个解释器，再让他看到"装完不生效"是最糟的体验。
 * 但只在文件确实存在时才成立，路径失效会自动回落到自动探测。</p>
 */
export type RuntimeStatus = 'custom' | 'system' | 'managed' | 'electron' | 'missing' | 'broken'

/**
 * 不能被 allow 规则放宽的工具。
 *
 * <p>它们能在本地执行任意操作，放宽只能走「工具审批」档位（主进程原生确认），
 * 不能靠一条随请求上行的规则 —— 否则客户端自报的规则就成了绕过确认的侧门。
 * 客户端 UI、主进程 policy.ts、后端 `RULE_IMMUNE_TOOLS` 三处必须一致。
 * 例外：`run_command` 允许携带 `commandPrefix` 的**前缀级** allow ——
 * 那是"允许 dir 这类命令"而不是"允许执行任何命令"，颗粒度收窄到首词。</p>
 */
export const RULE_IMMUNE_TOOLS: readonly string[] = ['run_command', 'delete_file']

/** 命令前缀规则的破坏性动词黑名单：这些首词不允许"不再审核"。 */
export const DESTRUCTIVE_COMMAND_VERBS: readonly string[] = [
  'del', 'erase', 'rd', 'rmdir', 'rm', 'remove-item', 'ri',
  'format', 'diskpart', 'shutdown', 'reg', 'regedit', 'bcdedit',
  'dd', 'mkfs', 'truncate', 'sudo', 'taskkill'
]

/** 首词必须同时满足「安全字符」与「不在黑名单」。 */
export function isSafeCommandVerb(verb: string): boolean {
  return /^[a-zA-Z0-9._-]{1,32}$/.test(verb) && !DESTRUCTIVE_COMMAND_VERBS.includes(verb.toLowerCase())
}

export interface RuntimeInfo {
  status: RuntimeStatus
  version: string | null
  path: string | null
  source: 'system' | 'nova' | 'electron' | 'user' | null
  /** 给模型看的一句话补充（如"仅脚本，无 npm"）。 */
  note?: string
}

/** 一次环境探测的快照。probedAt 只用于缓存判定，不得写入上下文。 */
export interface ProbeResult {
  os: { platform: string; release: string; arch: string; label: string }
  shell: { default: string; powershell: string | null }
  runtimes: {
    python: RuntimeInfo
    node: RuntimeInfo
    java: RuntimeInfo
    git: RuntimeInfo
  }
  probedAt: number
}

/** `runtime:probe` 的返回：探测快照 + 可直接上行的环境事实块。 */
export interface RuntimeProbeResult {
  probe: ProbeResult
  /** 环境事实块正文（追加到末条用户消息尾部的那段）。 */
  envBlock: string
  /** 正文的短哈希：内容不变时可复用，避免格式抖动。 */
  envHash: string
  /** 运行时根目录（设置页展示与「打开目录」用）。 */
  rootPath: string
}

// ==================== 运行时安装 ====================

export type RuntimeInstallPhase =
  | 'preparing'
  | 'downloading'
  | 'verifying'
  | 'activating'
  | 'done'

/** 失败码：UI 文案的唯一来源，见设计文档 §11。 */
export type RuntimeInstallErrorCode =
  | 'UV_NOT_FOUND'
  | 'DISK_FULL'
  | 'DOWNLOAD_FAILED'
  | 'INSTALL_FAILED'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'LOCK_TIMEOUT'

export interface RuntimeInstallProgress {
  phase: RuntimeInstallPhase
  message: string
}

export type ConfigurableRuntime = 'python' | 'node' | 'java' | 'git'

/** 运行时偏好（设置页读写）。 */
export interface RuntimePrefsView {
  /** 用户自定义的私有运行时根目录；null 表示用默认值。 */
  rootDir: string | null
  /** 每个运行时显式指定的可执行文件；缺省表示交给自动探测。 */
  overrides: Partial<Record<ConfigurableRuntime, string>>
  /** 平台默认根目录（展示"恢复默认"的去向）。 */
  defaultRootDir: string
}

export type RuntimeInstallResult =
  | { ok: true; version: string; pythonPath: string }
  | { ok: false; code: RuntimeInstallErrorCode; message: string }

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
