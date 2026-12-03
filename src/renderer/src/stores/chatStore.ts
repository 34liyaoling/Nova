import { create, type StoreApi } from 'zustand'
import { streamMessage, type SSECallbacks } from '@/services/sse'
import { useConversationStore } from '@/stores/conversationStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useSkillStore } from '@/stores/skillStore'
import { useAgentStore } from '@/stores/agentStore'
import { readMemoryPrefs } from '@/stores/memoryStore'
import {
  cancelConversation,
  submitToolResult as apiSubmitToolResult,
  submitApproval as apiSubmitApproval,
} from '@/services/conversation'
import {
  executeAndSubmitTool,
  setAskUserListener,
  setPlanListener,
  answerAskUser,
  dismissAskUser,
  type AskUserAnswer,
  type PendingAsk,
  type PlanStep
} from '@/services/tools'
import { STORAGE_KEYS } from '@/utils/constants'
import { toImagePayload } from '@/utils/image'
import { getClientEnv } from '@/services/runtimeEnv'
import { ApiRequestError } from '@/services/api'
import type {
  SSEEvent,
  SendMessageRequest,
  ToolResultRequest,
  ToolResultImage,
  ApprovalRequest,
  ToolDefinition,
  ActiveFile,
  ImagePayload,
  ImageAttachment,
  AttachmentFile,
  FileChangeSummary,
} from '@shared/types'

export type StreamingStatus =
  | 'idle'
  | 'streaming'
  | 'awaiting_tool'
  | 'awaiting_approval'
  /**
   * 等用户回答提问（`ask_user` 挂起）。
   *
   * <p>必须与 `awaiting_tool` 分开：那个是「工具在跑」，这个是「在等人」。混用会让
   * 用户在切走会话后回来看到「运行中」，以为卡住并点停止 —— 把自己的问题掐掉。</p>
   */
  | 'awaiting_answer'
  /**
   * 取消收尾中：已通知主进程杀本地工具、正在等后端确认。中间态而非直接
   * 跳 cancelled —— 停止按钮在此期间显示「正在取消…」且再点一次可强制
   * 收尾（跳过等待，对齐两段式停止）。
   */
  | 'cancelling'
  | 'error'
  /** 用户主动中断：终态，与 done 一样让流式气泡定格保留已产出的过程。 */
  | 'cancelled'
  | 'done'

export interface SendMessageOptions {
  mode?: string
  model?: string
  tools?: ToolDefinition[]
  projectPath?: string | null
  activeFiles?: ActiveFile[]
  /**
   * 本轮随消息上行的图片（已压缩）。
   * 传的是**渲染层持有态**（含 previewUrl），上行前会被剥成纯负载 —— 见 sendMessage 里的 toImagePayload。
   */
  images?: ImageAttachment[]
  /** 用户显式 /技能名 调用时指定的技能名；后端据此在 system prompt 追加加载指令。 */
  forcedSkill?: string
}

/** Outcome of a locally-executed tool call, keyed by toolCallId. */
export interface ToolExecOutcome {
  content: string
  success: boolean
  /** 任务取消导致未执行 / 未提交：卡片显示「已取消」而非错误。 */
  cancelled?: boolean
}

/**
 * One step of the live agent run, kept in NARRATIVE order so that multiple
 * 思考 → 工具 → 思考 → 工具 cycles render faithfully. Reasoning is sealed into
 * a thinking step that precedes the tool call it belongs to, instead of being
 * concatenated into a single block that loses its position in the sequence.
 *
 * `agent` 标记子代理卡片在叙事序中的位置（角色由 agentMap[instanceId] 提供）。
 */
export type StreamStep =
  | { kind: 'thinking'; content: string }
  | { kind: 'tool'; event: SSEEvent }
  | { kind: 'text'; content: string }
  | { kind: 'agent'; instanceId: string }

/**
 * 单个子代理节点内部的一条执行记录。
 * 除思考 / 工具结果 / 正文外，还可嵌套一条子代理标记（`agent`），
 * 指向 agentMap[instanceId] 中的下级节点，用于渲染嵌套执行树。
 */
export type AgentViewStep =
  | { kind: 'thinking'; content: string }
  | {
      kind: 'tool'
      name: string
      success: boolean
      summary?: string
      /** 对应后端 toolCallId：结果到达时用它把占位行改写掉，而不是再追加一行。 */
      toolCallId?: string
      /** 只落了调用、结果还没回来：界面显示「执行中」，不是失败。 */
      pending?: boolean
    }
  | { kind: 'text'; content: string }
  | { kind: 'agent'; instanceId: string }

/**
 * 一次子代理执行的可变运行时节点，按**实例 id** 扁平存储，渲染时按 parentId 重建树。
 *
 * 键必须是 agentInstanceId 而非 agentPath：agentPath 只表达类型层级，同层级同类型的
 * 多个实例取值完全相同 —— 用它当键会让并行派发的同类型子代理塌成一个节点，
 * 表现为「一个结束、整批变完成」。
 */
export interface AgentRuntimeNode {
  /** 本次派发的唯一身份，等于 agentMap 的键。 */
  instanceId: string
  /** 父实例 id；顶层子代理为 null。 */
  parentId: string | null
  /** 类型层级路径，如 "writer"、"writer > researcher"（仅用于展示/调试）。 */
  path: string
  agentId: string
  agentName: string
  agentAvatar?: string
  /**
   * `cancelled` 是「用户中断」的专属终态。
   *
   * <p>为什么不能复用 error：中断是用户的主动决定，不是故障；沿用 error 会让卡片
   * 变红并显示「出错」，用户会以为任务崩了。也不能继续停在 running —— 中断后
   * agent_end 永远不会再来，卡片会一直转圈，看起来像「卡住了」。</p>
   */
  status:
    | 'queued'
    | 'running'
    | 'done'
    | 'incomplete'
    | 'error'
    | 'cancelled'
    | 'loop_guard'
    | 'budget_exceeded'
  summary?: string
  /**
   * 完整产出的 artifact 句柄（仅回放卡片有；流式期间后端要到结束时才落档）。
   * 摘要是有界回执，真正的长文按需用它取回。
   */
  artifactHandle?: string
  steps: AgentViewStep[]
}

// ──────────────────────────────────────────────────────────────────────────
// 右栏步骤检视器（G8）
//
// 右栏不再是「另一个面板」，而是所点步骤的放大镜：点时间线上任意一步，
// 右栏显示那一步的产物 / 参数 / 结果。选中项以「回合键 + 步骤序号」标识，
// 并附带一份点击时的快照作为兜底 —— 回合已从消息流里消失（切换分支、
// 流式回合被新回合取代）时，右栏仍能渲染出当时看到的那一步。
// ──────────────────────────────────────────────────────────────────────────

/** 步骤在右栏的归类。与 TimelineStepData 的 kind 一一对应。 */
export type InspectedStepKind = 'thinking' | 'text' | 'agent' | 'tool'

/** 工具步骤的可检视内容。 */
export interface InspectedToolInfo {
  callId?: string
  name: string
  argumentsText?: string
  result?: string
  status: 'pending' | 'executing' | 'success' | 'error' | 'cancelled'
  isStreaming?: boolean
}

/** 一步的可渲染内容（不含它在哪里）。 */
export interface InspectedStepData {
  kind: InspectedStepKind
  /** thinking / text 的正文。 */
  content?: string
  /** agent 步骤所属实例 id，经 agentMap 解析出节点。 */
  agentInstanceId?: string
  /** tool 步骤的调用信息。 */
  tool?: InspectedToolInfo
}

/** 右栏检视器跟随的步骤：定位标识 + 内容快照。 */
export interface InspectedStep extends InspectedStepData {
  /** 所属回合的稳定键：已落库回合取首条消息 id，流式回合固定为 'live'。 */
  runKey: string
  /** 步骤在该回合**完整步骤序列**中的序号（折叠时也是全量序号）。 */
  index: number
}

/**
 * 右栏当前展示的内容类型。
 *
 * - `hub`：**总览** —— 右栏的首页。四张域卡片（计划 / 变更 / 产物 / 子代理）各带实时数字，
 *   顶部一行搜索可直达任意产物、文件或步骤。所有下钻都从这里出发，返回也回到这里。
 *   存在理由：产物/变更/计划/子代理四个域各自都能长到几十条，直接铺平了看就是一堵墙，
 *   用户「知道有这个东西但找不到它在哪」。渐进披露（概览 → 域列表 → 单条详情）是
 *   业界一致的解法，窄栏里唯一可行的层级也就两级。
 * - `inspector`：步骤检视器 —— 跟随主叙事区里被点中的那一步；没有选中时是产物域列表。
 * - `diff`：任务结束后的文件变更 —— 「n 个文件已更改」卡片点开的 diff 视图（变更域）。
 * - `plan`：任务计划（计划域）。
 *
 * 四者互斥：点步骤切到 inspector，点变更卡片切到 diff，点计划切到 plan。
 */
export type PreviewView = 'hub' | 'inspector' | 'diff' | 'plan' | 'file'

/**
 * 右栏正在预览的文件（搜索命中的文件点开）。
 *
 * <p>与「步骤检视器」分开：检视器看的是某个工具调用的参数与结果（会话内的事件），
 * 这里看的是磁盘上此刻的内容（与哪一轮无关）。两者可以同时存在，视图类型决定看哪个。</p>
 */
export interface PreviewFile {
  /** 相对会话根目录的路径。 */
  path: string
  content: string
  /** 内容被截断时提示（超大文件只取前若干行）。 */
  truncated?: boolean
}

/**
 * 单个会话的**运行态**。
 *
 * 以前这些字段是 chatStore 的顶层单例 —— 一次只能有一个「当前运行中的会话」，
 * 切走就等于把它从界面上抹掉（后台其实还在跑）。现在按 conversationId 隔离：
 * 每个会话各自持有一份完整运行态，切会话只是换一个 view，互不影响。
 */
export interface ConversationRun {
  isStreaming: boolean
  /** Ordered thinking/tool steps as they arrive (single agent turn). */
  steps: StreamStep[]
  /** Executed results of tool calls, keyed by toolCallId (for in-card display). */
  toolResults: Record<string, ToolExecOutcome>
  /** 子代理运行时节点，按 agentInstanceId 扁平存储（供嵌套执行树渲染）。 */
  agentMap: Record<string, AgentRuntimeNode>
  status: StreamingStatus
  /** Error message when status === 'error' */
  error: string | null
  /** 出错时的 HTTP 状态码（有响应时）；402 表示余额不足，供界面给「去充值」直达入口。 */
  errorStatus: number | null
  /**
   * 服务端下发的结构化错误码（如 `CONTEXT_OVERFLOW`）；本地/网络错误为 null。
   * 界面据此给出正确出路：「上下文超限」重试无用，只能切大窗口模型或新建会话。
   */
  errorCode: string | null
  /** 本轮任务开始时间戳，用于「用时 X 秒」计时；非流式时为 null。 */
  runStartedAt: number | null
  /**
   * 压缩提示的落点已移到 `conversationStore.compactionAnchor`：它跟着会话走，
   * 刷新/下一轮发送都不会重置。这里只留「正在压缩」的瞬时状态。
   */
  /** 正在压缩（已收到 compaction_start、尚未收到 compaction）：用于替换「思考中…」文案。 */
  compactionPending: boolean
  /** 本轮耗时（毫秒），待会话刷新拿到消息 id 后写入存储再清空。 */
  pendingRunDurationMs: number | null
  /**
   * 本轮回答落库后的 assistant 消息 id（done 事件携带）。
   *
   * <p>定格气泡据此直接按 id 查用量，展示「消耗」时不再依赖消息列表刷新是否成功 ——
   * 刷新失败时持久化回合接管不了，气泡要自己把操作条画出来。</p>
   */
  doneMessageId: number | null
  /** Pending approval (waiting for user decision) */
  pendingApproval: SSEEvent | null
  /** 审批超时被后端自动拒绝（agent_approval_expired）：原位提示，不再静默消失。 */
  approvalExpired: boolean
  /** 待用户回答的提问（`ask_user` 挂起）。非空时界面渲染底部浮层。 */
  pendingAsk: PendingAsk | null
  /**
   * 当前任务的执行计划（`update_plan` 写入）。
   *
   * <p>全完成时界面收起页签徽标，但**不清空**——用户回看时还要知道这个任务原本拆了
   * 哪几步。真正清空只发生在开始新一轮任务时。</p>
   */
  plan: PlanStep[] | null
  /** Abort controller for cancellation */
  abortController: AbortController | null
}

/** 无运行态时的占位对象。必须是模块级常量：每次新建对象会让 selector 永远「变了」。 */
export const EMPTY_RUN: ConversationRun = {
  isStreaming: false,
  steps: [],
  toolResults: {},
  agentMap: {},
  status: 'idle',
  error: null,
  errorStatus: null,
  errorCode: null,
  runStartedAt: null,
  pendingRunDurationMs: null,
  doneMessageId: null,
  compactionPending: false,
  pendingApproval: null,
  approvalExpired: false,
  pendingAsk: null,
  plan: null,
  abortController: null,
}

/**
 * 在叙事序里确保「这个子代理有一条标记」。
 *
 * <p>顶层子代理挂主管 steps，嵌套子代理挂父节点的 steps；两处都按 instanceId 判重。
 * 抽成一个函数是因为 `agent_queued` 与 `agent_start` 都要插（前者保证排队的子代理
 * 也有卡片，后者兜住没有排队事件的情形），而两处各写一份判重迟早会写成两张卡。</p>
 */
function ensureAgentMarker(
  run: ConversationRun,
  agentMap: Record<string, AgentRuntimeNode>,
  instanceId: string,
  parentId: string | null
): { agentMap: Record<string, AgentRuntimeNode>; steps: ConversationRun['steps'] } {
  const hasMarker = (list: readonly { kind: string; instanceId?: string }[]): boolean =>
    list.some((s) => s.kind === 'agent' && s.instanceId === instanceId)

  if (!parentId) {
    return {
      agentMap,
      steps: hasMarker(run.steps) ? run.steps : [...run.steps, { kind: 'agent', instanceId }],
    }
  }
  const parent = agentMap[parentId]
  // 父节点不存在（乱序/丢失）时不硬插：挂不上去的标记渲染时会被丢弃，插了也只是垃圾数据。
  if (!parent || hasMarker(parent.steps)) return { agentMap, steps: run.steps }
  return {
    agentMap: {
      ...agentMap,
      [parentId]: { ...parent, steps: [...parent.steps, { kind: 'agent', instanceId }] },
    },
    steps: run.steps,
  }
}

/**
 * 发送重入保护（store 层第二道闸；第一道是 ChatInput 输入框禁用 + 组件 in-flight 锁）。
 *
 * - firstMessageInFlight：空态首条（conversationId<=0）时，建会话/解析工作目录是一段
 *   在 isStreaming 置位「之前」的异步窗口；窗口内第二次调用若不挡，会各自建出一个会话
 *   并并行两条 SSE 流（重复会话 + 重复计费）。
 * - activeSendIds：已建会话上「从进入 sendMessage 到流结算」的在飞集合。UI 单实例
 *   禁用挡不住编程式调用/多入口；没有它两个并发 send 会互相覆盖 abortController 与 steps。
 */
let firstMessageInFlight = false
const activeSendIds = new Set<number>()

/**
 * 运行态代次（runs epoch）。
 *
 * resetAllRuns（登出 / 会话过期）时 +1：先 abort 所有在飞 SSE，再让所有「代次过期」
 * 的流式回调与 sendMessage/backtrack 续尾写入失效。没有它，迟到的 onContent 等回调
 * 会经 withRun 的 EMPTY_RUN 兜底把已清空的运行态重新写回（幽灵「运行中」）。
 */
let runsEpoch = 0

/**
 * sendMessage 的结果。
 *
 * 之所以需要一个返回值：`await sendMessage(...)` 没抛异常 ≠ 发送成功。流式过程中的
 * 错误（服务端报错 / 连接断开 / 空闲超时）走的是 SSE 的 onError 回调，被 store 内部
 * 消化成 error 运行态，Promise 照样 resolve。调用方（输入框）必须能问出「这一轮到底
 * 有没有发出去」，才能决定丢弃还是保留草稿 —— 否则一失败用户写的内容就凭空没了。
 */
export interface SendMessageResult {
  /** 实际承载本轮的会话 id（首次发送时可能是在这次调用里现场创建的，与入参不同）。 */
  conversationId: number
  /** 本轮是否成功收尾；false 表示运行态落在 error。用户主动中断（cancelled）不算失败。 */
  ok: boolean
  /** ok=false 时的错误文案（取自运行态），供调用方提示。 */
  error: string | null
  /**
   * 本轮服务端是否有任何产出（正文 / 思考 / 工具卡片都算）。
   *
   * `!ok && !produced` 意味着消息多半压根没到服务端（连接失败、鉴权失败、建连即报错），
   * 此时原样重发是安全的；已有产出再回填草稿则会在对话里留下重复内容。
   */
  produced: boolean
  /** 乐观追加的用户消息 id；发送失败且无产出时调用方可据此把它从列表撤掉。 */
  userMessageId: number
  /**
   * 出错时的 HTTP 状态码（与 ConversationRun.errorStatus 同源）；402 = 余额不足。
   *
   * 带出来是为了让调用方少提示一次问题：这类错误在对话里有专属卡片（含「去充值」
   * 按钮）呈现，再弹一条同文案 toast 就是重复打扰。
   */
  errorStatus: number | null
  /**
   * 出错时的结构化错误码（与 ConversationRun.errorCode 同源）。
   *
   * `CONTEXT_OVERFLOW` 表示上下文装不进当前模型窗口：重发与「继续」都不会成功，
   * 调用方必须换一种提示（切换大窗口模型 / 新建会话），而不是说「可直接重发」。
   */
  errorCode: string | null
  /**
   * 空态首条消息「彻底没发出去」时，store 已把界面退回空态（见 sendMessage 第 5 步）。
   *
   * 调用方据此换一种草稿交接方式：退回空态意味着发送时那个输入框实例已经不在画面里，
   * 草稿只能写进 store 交给空态输入框的新实例，写本地 state 会随旧实例一起消失。
   * 同时它也是「对话页里那张 402 错误卡片已经没地方渲染了」的信号 —— 必须显式提示。
   */
  rolledBackToEmpty: boolean
}

/**
 * 发送失败后待回填的输入框草稿。
 *
 * 输入框是乐观清空的，失败时得把原文还回去。这份草稿之所以要存在 store 而不是
 * 组件里：空态首次发送成功后 ChatView 会从「居中输入框」切到「底部输入框」，
 * 原来那个 ChatInput 实例在这一刻被卸载 —— 若这一发偏偏是失败的，组件内的 state
 * 会随它一起消失，草稿必须有个地方能跨过这次卸载交接到新实例手上。
 */
export interface ComposerDraft {
  /** 草稿归属的会话（0 表示尚未创建会话的空态输入框）。 */
  conversationId: number
  text: string
  attachments: AttachmentFile[]
  /**
   * 已压缩待发的图片。与 text / attachments 同属「没发出去就得还回去」的内容 ——
   * 图片是用户在本地挑过、压过的，丢了比文字丢了更难受（得重挑重压）。
   */
  images?: ImageAttachment[]
  /** 写入时刻，供过期丢弃。 */
  at: number
}

/** 草稿最长保留时间：太久之前的失败不该在某个深夜突然冒回输入框。 */
export const COMPOSER_DRAFT_TTL_MS = 10 * 60 * 1000

export interface ChatState {
  // ── Per-conversation run state ───────────────────────────────────────
  /** 按 conversationId 隔离的运行态；缺失即视为 EMPTY_RUN（空闲）。 */
  runs: Record<number, ConversationRun>

  // ── Right-pane step inspector (G8) —— 属于「当前正在看的会话」的视图态 ──
  /** 右栏检视器跟随的步骤；null = 未选中，右栏停在总览。 */
  inspectedStep: InspectedStep | null
  /** 右栏正在预览的文件；仅 previewView==='file' 时展示。 */
  previewFile: PreviewFile | null
  /** 右栏是否展开。点击步骤时会自动展开，避免「点了没反应」。 */
  previewOpen: boolean
  /** 右栏当前展示哪一类内容（步骤检视器 / 文件变更 diff）。 */
  previewView: PreviewView
  /** 右栏用户自定义宽度（px）；null = 用各视图自适应默认档。持久化在 localStorage。 */
  previewWidth: number | null
  /** 是否正在拖拽右栏分隔条（拖动中禁用宽度过渡与文本选择）。 */
  previewResizing: boolean


  // ── 输入框草稿（发送失败回填用）──────────────────────────────────────
  /** 待回填的输入框草稿；回填成功后清空，见 takeComposerDraft。 */
  composerDraft: ComposerDraft | null

  /**
   * 「清空输入框」请求（一次消费）：撤销回退后，被恢复那一轮的提问还留在输入框里，
   * 直接发送会产生重复内容。带 expectedText 时只在内容未被用户改动过才清。
   */
  composerReset: { conversationId: number; expectedText?: string; at: number } | null
  resetComposer: (conversationId: number, expectedText?: string) => void
  consumeComposerReset: () => void

  /**
   * 空态首条消息「已建会话、正在等后端确认落库」的那个会话 id；null = 没有在等的。
   *
   * <p>延迟导航期间页面上还是空态（输入框的 conversationId 仍是 0），但这一轮其实已经
   * 在跑、运行态挂在真实 id 下。空态输入框靠这个字段找到它，才能在等确认时给出「停止」
   * 入口 —— 否则后端卡住不响应，用户只能干等到 45s 空闲超时。</p>
   */
  pendingFirstConversationId: number | null

  /**
   * 存一份待回填草稿。
   *
   * 只有当接手的输入框可能不是当前这个实例时才需要它（空态首条消息会把
   * ChatInput 整体换掉）；目标会话仍就是眼前这个输入框时，调用方直接回填即可。
   */
  keepComposerDraft: (draft: ComposerDraft) => void

  /**
   * 取走属于 conversationId 的草稿（取到即清空）。
   * 不是自己的草稿 / 已过期 → 返回 null，调用方据此判断要不要回填。
   */
  takeComposerDraft: (conversationId: number) => ComposerDraft | null

  // ── Actions ──────────────────────────────────────────────────────────
  /**
   * 发送一条用户消息。`conversationId <= 0` 表示当前没有会话（空态首次发送）：
   * 由 store 兜底创建会话，视图层不必先建会话再发送。创建失败会 reject。
   *
   * resolve 时返回结果而不是 void：流过程中的错误不 reject（已由运行态承接），
   * 调用方据此判定成败并处理输入框草稿。
   */
  sendMessage: (
    conversationId: number,
    content: string,
    options?: SendMessageOptions
  ) => Promise<SendMessageResult>

  cancelStream: (conversationId: number) => Promise<void>

  /** 中断/出错后「继续」：以一条「继续」用户消息接着生成。 */
  continueLastTurn: (conversationId: number) => Promise<void>

  submitToolResult: (
    conversationId: number,
    toolCallId: string,
    success: boolean,
    data?: unknown,
    /** 工具读到的图片（read_file）：后端转成 tool 之后的一条 user 消息。 */
    images?: ToolResultImage[]
  ) => Promise<void>

  submitApproval: (
    conversationId: number,
    toolCallId: string,
    approved: boolean,
    data?: string,
    /**
     * 记忆范围（只到本轮）：
     * - `always` = 本轮内不再询问该工具；
     * - `command:<首词>` = 本轮内不再询问该首词的命令（run_command 的「本轮内允许」）。
     */
    remember?: 'always' | `command:${string}`,
    /** true = 审批卡倒计时归零触发的自动拒绝（此时 approved 必须为 false）。 */
    expired?: boolean
  ) => Promise<boolean>

  /**
   * 回答一次提问（`ask_user` 挂起中）。
   *
   * <p>返回 false = 这次提问已经不在了（回合已收尾 / 已取消）。界面必须提示「你的选择
   * 没有生效」，不能静默丢弃。</p>
   */
  answerAsk: (conversationId: number, askId: number, answer: AskUserAnswer) => boolean

  /** 跳过提问：按「未回答」结束，模型自行选最保守方案并标注假设。 */
  dismissAsk: (conversationId: number, askId: number) => boolean

  /** 重置某个会话的运行态（切分支 / 重发前用）。 */
  resetRun: (conversationId: number) => void

  /**
   * 正常完成后解除流式气泡的「定格」：落库消息已接管界面，交给持久化回合渲染
   * （末尾才会出现复制 / 消耗明细 / 由 AI 生成操作条）。
   * 只对 status==='done' 生效；中断 / 出错仍保留流式气泡承载「继续」入口。
   */
  settleCompletedRun: (conversationId: number) => void

  /** 清空全部会话运行态（登出 / 会话过期）。 */
  resetAllRuns: () => void

  /**
   * 取出并清空某会话待写的耗时（毫秒）；无则返回 null。
   * 供 conversationStore 在刷新 / 重载拿到落库消息后写入 localStorage。
   */
  takePendingRunDuration: (conversationId: number) => number | null

  /** 清空右栏选中项（切换会话时调用：选中项不再属于眼前这条路径）。 */
  clearInspectedStep: () => void

  /**
   * 选中右栏检视器跟随的步骤（null = 回到总览）。
   * 顺带展开右栏：用户点了步骤却看不到变化，是最坏的一种反馈。
   */
  inspectStep: (step: InspectedStep | null) => void

  setPreviewOpen: (open: boolean) => void

  /**
   * 切到「计划」页签并展开右栏。
   *
   * <p>计划与变更/文件预览共用同一块右栏空间（切换占用，不新增宽度）：右栏在窄窗口
   * 下本来就是挤出来的，再塞一个常驻面板会把对话压扁。</p>
   */
  openPlan: () => void

  /**
   * 回到右栏总览（首页）。
   *
   * <p>所有下钻层级的统一返回点：从中断的半成品、某一步详情、diff、计划返回时都走这里，
   * 于是「返回」这个动作在整块右栏里只有一个语义，用户不用记「我刚才是从哪进来的」。
   * 检视器选中项一并清掉，避免再进产物域时跳回旧步骤。</p>
   */
  openHub: () => void

  /** 在右栏预览一个文件（内容由调用方读好后传入）。 */
  openFilePreview: (file: PreviewFile) => void

  /**
   * 用会话详情回填计划（刷新 / 重进会话后右栏仍能看到进度）。
   *
   * <p>计划本来只在 update_plan 的实时回调里写入内存，一旦刷新就没了 —— 而模型侧读的
   * 是库里的 plan_json，于是「模型记得、界面不显示」。这条通道把两边对齐；
   * 过期过滤（默认 24h）在后端做，这里只搬。</p>
   */
  hydratePlan: (conversationId: number, steps: PlanStep[] | null) => void
  togglePreview: () => void

  /**
   * 右栏是否铺满会话主区域（展开态）。
   *
   * <p>纯 UI 状态，**不进 localStorage**：收起要回到用户拖动的宽度，展开不能污染
   * 那份宽度偏好。收起面板（折叠成 40px 轨道）时自动归位为 false。</p>
   */
  previewExpanded: boolean
  setPreviewExpanded: (expanded: boolean) => void

  /**
   * 设定右栏自定义宽度并持久化；传 null 清除偏好、回到各视图自适应默认档
   * （分隔条双击即复位）。
   */
  setPreviewWidth: (width: number | null) => void
  /** 标记分隔条拖拽中/结束（只驱动界面反馈，不持久化）。 */
  setPreviewResizing: (resizing: boolean) => void

  /**
   * 打开右栏的文件变更 diff 视图（「n 个文件已更改」卡片点击）。
   * 顺带展开右栏 —— 点了卡片右侧却没反应是最坏的一种反馈。
   *
   * `summary` 指定要展示哪一轮的变更：每轮消息下方都有自己的卡片，
   * 点历史轮次的卡片必须展示**那一轮**的文件，不能一律回落到当前轮。
   * 不传则用 conversationStore.fileChanges（当前轮），保持原有调用方式不变。
   *
   * `turnKey` 是该轮的稳定标识（`m:<userMessageId>` / `t:<旧序数轮>` / `current`）。
   * 卡片高亮按它比较：之前用对象引用比较，而每次刷新都会新建对象，
   * 高亮必然丢失，右栏还会「钉死」在旧对象上。
   */
  openDiff: (summary?: FileChangeSummary, turnKey?: string | null) => void

  /** 右栏 diff 当前指定的轮次变更；null = 跟随 conversationStore.fileChanges（当前轮）。 */
  diffSummary: FileChangeSummary | null

  /** 右栏 diff 当前展示的轮次标识（与卡片比较，判断高亮）；null = 未指定。 */
  diffTurnKey: string | null

  /** 退出文件变更 diff 视图，回到总览（diff 标题栏返回按钮）。只切视图态，不碰面板开合。 */
  closeDiff: () => void
}

// ──────────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────────

/** 单字段 patch 或基于当前 run 的派生 patch。 */
type RunPatch =
  | Partial<ConversationRun>
  | ((run: ConversationRun) => Partial<ConversationRun>)

/** 按 conversationId 做一次不可变更新，返回可直接交给 zustand set 的 partial。 */
function withRun(
  state: ChatState,
  conversationId: number,
  patch: RunPatch
): Partial<ChatState> {
  const run = state.runs[conversationId] ?? EMPTY_RUN
  const delta = typeof patch === 'function' ? patch(run) : patch
  return {
    runs: { ...state.runs, [conversationId]: { ...run, ...delta } },
  }
}

/**
 * 出错收尾的状态补丁：定格 error 态、收起审批卡、按 runStartedAt 结算耗时。
 *
 * 抽成一处，是让 `onError` 与 `sendMessage` 的兜底 catch 共用同一口径 ——
 * 这两条路都会落到 error 态，若各写各的，少暂存耗时、少清审批卡之类的差异迟早显形。
 */
function errorRunPatch(run: ConversationRun): Partial<ConversationRun> {
  return {
    isStreaming: false,
    status: 'error',
    abortController: null,
    // 连接断了，后端侧那张未决的授权卡永远不会再有结果：必须一并收起，
    // 否则「出错了」和一张永远等不到的「等待中」卡片会同时挂在对话末尾。
    pendingApproval: null,
    // 计时收尾（与 onDone 一致）：中断回合也能回显「用时 X 秒」。
    runStartedAt: null,
    pendingRunDurationMs: run.runStartedAt ? Date.now() - run.runStartedAt : null,
    // 无结构化错误码的路径（本地异常 / 连接中断）默认清空；
    // onError 拿到服务端 code 时会显式覆盖，不受这里影响。
    errorCode: null,
  }
}

/**
 * 通知会话层刷新消息 / 检查点 / 文件变更。
 *
 * 出错时尤其关键：后端在发 error 之前已把半成品落库为 interrupted，靠这次刷新
 * 把它带回消息列表 —— 否则用户点「继续」触发 sendMessage 重置流式状态后，
 * 原内容会从界面上消失。
 */
function notifyMessageComplete(conversationId: number): void {
  window.dispatchEvent(
    new CustomEvent('chat:message-complete', { detail: { conversationId } })
  )
}

/**
 * 文件变更晚到一拍的通知。
 *
 * <p>轮末的 git 快照提交是异步的（`add -A` 可能要几百毫秒），提交完成时主进程才把
 * 「命令行 / MCP / 删除」这些追踪看不见的改动补进本轮记录。而 `chat:message-complete`
 * 是在提交**发起时**就发出的 —— 那一刻拉到的卡片数据缺这些文件。这里在提交真正落地后
 * 再发一次轻量事件，只重拉文件变更（不重拉消息，避免整轮内容二次刷新）。</p>
 */
function notifyFileChanges(conversationId: number): void {
  window.dispatchEvent(
    new CustomEvent('chat:file-changes-updated', { detail: { conversationId } })
  )
}

/**
 * 轮末收尾：等 git 快照落地 → 让主进程按磁盘对账当前轮 → 再刷新卡片。
 *
 * <p>对账**不依赖 git**：智能体「建了测试脚本、收尾又删掉」时，本轮净效果为零，
 * 卡片不该留任何痕迹。打包版没有影子仓库，这条清理也必须照常生效。</p>
 */
async function finalizeTurn(
  conversationId: number,
  snapshot: Promise<unknown> | null
): Promise<void> {
  try {
    if (snapshot) await snapshot
  } catch {
    // 快照失败不影响收尾：对账只看磁盘现状
  }
  try {
    await window.nova?.finalizeFileTurn?.(conversationId)
  } catch {
    // 收尾失败不影响对话
  }
}

// ── Git 轮次快照的接线（仅主进程实现，渲染层只负责「什么时候提交」）──────
//
// 一次回合结束 = 一个工作区快照点。这里记住该轮的用户消息 id 与工作目录，
// 在 done / error 时让主进程提交；失败不影响对话，回退会回落到逐文件清单。
const turnUserMessageIds = new Map<number, number>()
const runProjectPaths = new Map<number, string | undefined>()
/**
 * 上一轮尚未落地的快照提交。
 *
 * <p>提交是收尾时「发了就不管」的异步操作。若用户在它完成前就发下一条消息，下一轮的
 * 基线提交会与它同时抢同一棵树：用户在这几百毫秒里手改的文件会被卷进上一轮的 post，
 * 回退上一轮时反被删掉。发新一轮前 await 一下，把顺序固定住。</p>
 */
const pendingGitCommits = new Map<number, Promise<unknown>>()

function commitGitTurn(conversationId: number): Promise<unknown> | null {
  const messageId = turnUserMessageIds.get(conversationId)
  const root = runProjectPaths.get(conversationId)
  // 用掉即清：一个轮次只提交一次。留着的话，下一次「在 started 之前就失败」的回合会拿
  // 这个旧 id 再提交一遍，把上一轮的 preSha 改写成当前树 —— 回退点被静默抹平（no-op）。
  turnUserMessageIds.delete(conversationId)
  // 根为空也要提交：主进程会用自己登记的会话根兜底（渲染层未必知道真实执行目录）。
  // 以前这里把「没有根」当成「不用提交」，整轮既没有 post 快照也没有轮末补账。
  if (!messageId || !window.nova?.isElectron) return null
  const pending = window.nova.fileTurns
    .commitTurn(conversationId, messageId, root ?? '')
    .catch(() => undefined)
  pendingGitCommits.set(conversationId, pending)
  void pending.finally(() => {
    if (pendingGitCommits.get(conversationId) === pending) {
      pendingGitCommits.delete(conversationId)
    }
  })
  return pending
}

/**
 * 「已建会话、但还没切页」的首条消息会话 —— 延迟导航（navigation-on-confirm）的登记表。
 *
 * <p>为什么需要：空态首条消息一旦先切到会话页，任何失败都只能事后回滚，用户看到的是
 * 「页面闪一下又退回来」（加载态 + 空态标题重新淡入）。语义上「没发出去」应该等于
 * 「什么都没发生」，那就不能先把页面搬过去。</p>
 *
 * <p>所以建会话后先登记在这里、**不切页**；等后端发来本轮第一个下游事件（started，
 * 含义是用户消息已落库）才真正 selectConversation。在那之前失败（余额不足 / 断网 /
 * 后端 5xx / 未捕获异常）页面一动不动，只回填草稿并提示。</p>
 */
const awaitingFirstNav = new Set<number>()

/**
 * 首条消息前创建会话 —— 「只有用户第一次发送消息才创建会话」由 store 统一保证。
 *
 * 视图层（ChatInput）传 `conversationId <= 0` 即走到这里，自己不再调用 createConversation。
 * 创建失败向上抛，由调用方决定如何提示；此时尚未写入任何运行态，不会留下卡住的「生成中」。
 *
 * <p>注意这里**只建会话、不切页**：切页推迟到 {@link ensureFirstNav}，见 awaitingFirstNav
 * 的说明。切页晚一点只影响首条消息，代价是空态上多一个「正在发送…」的瞬间，换来的是
 * 失败时页面零跳动。</p>
 */
async function createConversationForFirstMessage(
  options?: SendMessageOptions
): Promise<number> {
  const conversationStore = useConversationStore.getState()
  const conversation = await conversationStore.createConversation({
    title: '新对话',
    model: options?.model,
    // 建会话时带上手选文件夹（后端按它做空会话复用归组）；本轮实际的 projectPath
    // 由 ensureSessionWorkspace 解析，可能落在按会话分配的目录上。
    projectPath: options?.projectPath ?? undefined,
  })
  // 登记待切页：currentConversation 仍然是空的，界面停在空态（用户消息也不做乐观渲染 ——
  // 那时后端还没落库，先画一条气泡再撤回同样是"页面动了一下"）。
  awaitingFirstNav.add(conversation.id)
  return conversation.id
}

/**
 * 首条消息的延迟导航：后端确认本轮开始（用户消息已落库）后才把界面切到会话页。
 *
 * <p>幂等，由本轮流回调在多处调用（started / 正文 / 思考 / 工具）—— 谁先到谁触发，
 * 之后的调用直接返回。这样即便某个后端版本没发 started，第一条正文也能把页面带过去，
 * 不会让用户永远停在空态。</p>
 */
function ensureFirstNav(conversationId: number): void {
  if (!awaitingFirstNav.delete(conversationId)) return
  // 切页一开始就把「等待中」标记撤掉：空态输入框随之解锁，停止入口也交回给会话页。
  clearPendingFirst(conversationId)
  void useConversationStore
    .getState()
    .selectConversation(conversationId)
    // 详情拉取失败（网络抖动 / 后端刚重启）：挂回待切队，下一个下游事件再试一次。
    // 不能吞掉又不管 —— 那会让本轮内容在没有落点的页面里跑完，用户什么也看不到。
    // 只在回合仍在跑时挂回：回合已结束再登记就成了永不消费的残留。
    .catch(() => {
      if (useChatStore.getState().runs[conversationId]?.isStreaming) {
        awaitingFirstNav.add(conversationId)
      }
    })
}

/** 清掉「等后端确认落库」标记（只清自己那一个，避免误伤后一轮）。 */
function clearPendingFirst(conversationId: number): void {
  if (useChatStore.getState().pendingFirstConversationId !== conversationId) return
  useChatStore.setState({ pendingFirstConversationId: null })
}

// 工具入参解析与结果负载构造已随「统一工具执行入口」收敛到 services/tools.ts
// （parseToolArguments / buildToolResultData / executeAndSubmitTool）。

/**
 * 空态首条消息「彻底没发出去」时，把界面从会话页退回空态。
 *
 * <p>延迟导航之后，「还没切页就失败」已经是常态路径 —— 那时本函数几乎全是空操作
 * （currentConversation 本来就是 null）。保留它是为了兜两种例外：</p>
 * <ul>
 *   <li>切页请求已在飞行中（started 到了、selectConversation 还没回来）却随即失败：</li>
 *   <li>建会话后的准备工作（工作目录解析 / 清文件变更 / 基线快照）就抛错。</li>
 * </ul>
 * <p>语义不变：没落库就等于什么都没发生 —— 留在空态首页、草稿回到输入框，而不是把
 * 用户丢进一个只挂着一条发不出去消息的空壳会话。</p>
 *
 * <p>会话本身不删：后端那条空会话会被下一次「发送首条消息」复用；而删除是不可逆操作
 * （万一用户消息已落库，删会话会连带丢掉）。</p>
 *
 * <p>三步都是幂等的，结算路径与异常路径都可能调用到。</p>
 */
function rollbackEmptyFirstMessage(conversationId: number, userMessageId: number): void {
  // 撤销「待切页」登记：万一失败发生在刚登记之后，别让它留到下一轮把旧会话切回来。
  awaitingFirstNav.delete(conversationId)
  clearPendingFirst(conversationId)
  const conversationStore = useConversationStore.getState()
  // 撤掉乐观气泡（它只存在于渲染层，后端那份有没有都不影响：界面已不回这条会话）
  conversationStore.removeLocalMessage(userMessageId)
  // 回到空态：作废在途的详情/刷新响应，currentConversation 置空
  conversationStore.startNewConversation()
  // 会话页已不可见，清掉这一轮的 error 运行态 —— 否则用户以后从侧栏点开这条空会话，
  // 还会看到一张属于「上一次失败」的错误卡片。
  useChatStore.getState().resetRun(conversationId)
}

// ──────────────────────────────────────────────────────────────────────────
// Reusable SSE callback factory
//
// 流式渲染回调工厂：正文 / 思考 / 工具卡片
// （含前端真实执行）/ 审批 / 子代理 scoped 事件。所有写入都按 conversationId
// 落到 `runs[conversationId]`，因此多个会话可以并行运行而互不串味。
// ──────────────────────────────────────────────────────────────────────────

function createStreamCallbacks(
  conversationId: number,
  rawSet: StoreApi<ChatState>['setState'],
  get: StoreApi<ChatState>['getState'],
  epoch: number
): SSECallbacks {
  // 代次守卫版 set：工厂内所有运行态写入（含 8 处直接 set）都经过它。
  // 登出/resetAllRuns 使 epoch 失效后，迟到的 SSE 事件一律丢弃，不得重建幽灵态。
  const set = (
    partial:
      | Partial<ChatState>
      | ((state: ChatState) => Partial<ChatState>)
  ): void => {
    if (epoch !== runsEpoch) return
    rawSet(partial as never)
  }
  const live = (): boolean => epoch === runsEpoch

  const patch = (p: RunPatch): void => {
    set((state) => withRun(state, conversationId, p))
  }

  return {
    onContent: (chunk: string) => {
      // 首条消息：收到第一条正文即说明消息已落库，可以切页了（started 未到时的兜底）。
      ensureFirstNav(conversationId)
      patch((run) => {
        const steps = [...run.steps]
        const last = steps[steps.length - 1]
        if (last && last.kind === 'text') {
          // Continue the in-progress text block.
          steps[steps.length - 1] = {
            kind: 'text',
            content: last.content + chunk,
          }
        } else {
          // Start a new text block (first one, or after tool/thinking).
          steps.push({ kind: 'text', content: chunk })
        }
        return { steps }
      })
    },

    onReasoning: (chunk: string) => {
      ensureFirstNav(conversationId)
      patch((run) => {
        const steps = [...run.steps]
        const last = steps[steps.length - 1]
        if (last && last.kind === 'thinking') {
          // Continue the in-progress thinking block.
          steps[steps.length - 1] = {
            kind: 'thinking',
            content: last.content + chunk,
          }
        } else {
          // Start a new thinking block (first one, or after a tool/text call).
          steps.push({ kind: 'thinking', content: chunk })
        }
        return { steps }
      })
    },

    onStarted: (event: SSEEvent) => {
      // 首条消息的主路径：started 是后端「本轮已开始、用户消息已落库」的第一个信号，
      // 此刻切页最准确 —— 切过去看到的就是库里那份真数据，不是乐观气泡。
      ensureFirstNav(conversationId)
      // 本轮的所有「归属」都以这条用户消息 id 为准：
      //  1) 文件变更追踪（tracking:begin-turn）—— 卡片要挂到这条消息下面；
      //  2) 本机文件快照（file-turns:begin）—— 回退时按同一 id 还原文件。
      // 失败不阻塞对话（两者都是增强能力，不影响生成）。
      const messageId = event.userMessageId
      if (typeof messageId !== 'number' || !window.nova?.isElectron) return
      turnUserMessageIds.set(conversationId, messageId)
      void window.nova.fileTurns.begin(conversationId, messageId).catch(() => undefined)
      void window.nova.beginFileTurn(conversationId, messageId).catch(() => undefined)
    },

    // 压缩真正开始：只切换「等待文案」，不插入任何卡片、不打断本次请求。
    onCompactionStart: () => {
      patch(() => ({ compactionPending: true }))
    },

    onCompaction: (event: SSEEvent) => {
      patch(() => ({ compactionPending: false }))
      if (!event.compacted) return
      // 提示的位置与生命周期都交给会话级的 compactionAnchor：
      // boundary 由后端一并下发（-1 表示未给出，退回「本次最后一条消息」的近似值）。
      const boundary = event.boundaryAfter
      const conversation = useConversationStore.getState().currentConversation
      const fallbackBoundary = conversation?.messages.at(-1)?.id
      const boundaryMessageId =
        boundary != null && boundary > 0 ? boundary : fallbackBoundary
      if (boundaryMessageId == null) return
      const prev = useConversationStore.getState().compactionAnchor
      useConversationStore.getState().setCompactionAnchor({
        boundaryMessageId,
        at: new Date().toISOString(),
        // 折叠轮数按累计记（与服务端从会话路径数出来的口径一致）
        foldedRounds: (prev?.foldedRounds ?? 0) + (event.foldedRounds ?? 0),
      })
    },

    onToolCalls: async (event: SSEEvent) => {
      // 首条消息：直接进工具（没有正文/思考）时也要先把页面切过去 ——
      // 工具卡片与授权提示都挂在会话页上，停留在空态会看不到它们在等用户。
      ensureFirstNav(conversationId)
      // 畸形事件（缺 toolCallId / toolName）：直接忽略。
      // 旧实现先渲染卡片并把 status 置为 awaiting_tool 再 return —— 前端无法执行、
      // 也永远等不到结果，回合会被永久挂在「等待工具」的假忙态。
      if (!event.toolCallId || !event.toolName) return

      patch((run) => ({
        steps: [...run.steps, { kind: 'tool', event }],
        status: 'awaiting_tool',
      }))

      // 统一入口：解析入参 → 执行本机工具 → 构造 data → 提交回后端（与子代理路径同一份实现）
      let outcome: Awaited<ReturnType<typeof executeAndSubmitTool>>
      try {
        outcome = await executeAndSubmitTool(
          event.toolName,
          event.arguments,
          conversationId,
          (success, data, images) => {
            // 登出/重置后工具才执行完：结果不得再回写（也不向后端补提交）
            if (!live()) return Promise.resolve()
            return get().submitToolResult(
              conversationId,
              event.toolCallId as string,
              success,
              data,
              images
            )
          },
          // 本回合取消信号：用户点停止时，未启动的工具不启动、执行结果不提交
          get().runs[conversationId]?.abortController?.signal
        )
      } catch {
        // 提交失败时先看回合还在不在：工具可能比回合"活得久"——模型已经给出最终回答、
        // 回合已收尾（done/error/cancelled），这条迟到的工具结果才刚执行完。
        // 后端此时返回 400（没有等待中的流上下文）是**正确行为**，但前端若照旧 abort + 标红，
        // 就会把一份已经完整显示的最终回答翻成红色错误（线上实测：答案在上、红字在下）。
        // 回合已收尾 = 这次提交本来就没人接，静默丢弃即可。
        if (!get().runs[conversationId]?.isStreaming) return
        const controller = get().runs[conversationId]?.abortController
        controller?.abort()
        patch({
          isStreaming: false,
          status: 'error',
          error: 'Failed to submit tool result to the server',
          abortController: null,
        })
        return
      }

      // Record the outcome so the streaming card can show it in-place.
      patch((run) => ({
        toolResults: {
          ...run.toolResults,
          [event.toolCallId as string]: {
            content:
              typeof outcome.data === 'string'
                ? outcome.data
                : JSON.stringify(outcome.data, null, 2),
            success: outcome.success,
            cancelled: outcome.cancelled,
          },
        },
      }))
    },

    // 后端执行的内置工具结果（server_tool_result，如 web_search）：**仅展示，不执行**。
    // 后端已跑完工具，这里只合成一个 tool_calls 事件作为卡片数据源，并把结果写入
    // toolResults，让卡片直接显示为「已完成」。
    onServerToolResult: (event: SSEEvent) => {
      const toolCallId = event.toolCallId
      if (!toolCallId) return
      const synthetic: SSEEvent = {
        type: 'tool_calls',
        toolCallId,
        toolName: event.toolName,
        arguments: event.arguments,
      }
      patch((run) => ({
        steps: [...run.steps, { kind: 'tool', event: synthetic }],
        toolResults: {
          ...run.toolResults,
          [toolCallId]: {
            content: typeof event.summary === 'string' ? event.summary : '',
            success: Boolean(event.success),
          },
        },
      }))
    },

    onApproval: (event: SSEEvent) => {
      patch({
        pendingApproval: event,
        approvalExpired: false,
        status: 'awaiting_approval',
      })
    },

    // 审批超时：后端已自动拒绝并推送 agent_approval_expired。
    // 关闭滞留的审批卡，但置 approvalExpired 让卡片原位转为「已超时自动拒绝」提示，
    // 否则用户点击后被静默吞掉、完全不知道发生过什么。
    onApprovalExpired: () => {
      set((state) => {
        const run = state.runs[conversationId]
        if (!run?.pendingApproval) return state
        return withRun(state, conversationId, {
          pendingApproval: null,
          approvalExpired: true,
          // 只在回合仍然存活时恢复生成态：这条通知可能晚于 done / cancelled 到达，
          // 无条件写回会把已终结的回合复活成「生成中…」（详见 submitToolResult）。
          ...(run.isStreaming ? { status: 'streaming' as const } : {}),
        })
      })
    },

    // ── 子代理 scoped 事件（agent_queued / agent_start / agent_content /
    //    agent_tool_result / agent_end），维护 agentMap 扁平节点，并在主管叙事序中
    //    插入 agent 标记 ──

    /**
     * 子代理已派发、但仍在等待并发槽位（后端在 acquire 之前发出）。
     *
     * <p><b>这里必须插叙事序</b>。旧实现刻意不插（「位置由随后的 agent_start 决定」），
     * 后果是：并发槽被占满时，排队中的子代理在对话里**完全不存在** —— 用户明明让模型
     * 派了 5 个子代理，界面上只有 1 张卡在跑，另外 4 个只出现在顶部那条总览 chip 里，
     * 任务一结束 chip 就消失，看起来就像「只调度了一个」。</p>
     *
     * <p>幂等：插标记走 {@link ensureAgentMarker}，与 agent_start 共用同一套判重，
     * 因此两处都插也不会出现两张卡。</p>
     */
    onAgentQueued: (event: SSEEvent) => {
      const instanceId = event.agentInstanceId
      if (!instanceId) return
      set((state) => {
        const run = state.runs[conversationId] ?? EMPTY_RUN
        const parentId = event.agentParentId ?? null
        const existed = run.agentMap[instanceId]
        const node: AgentRuntimeNode = existed ?? {
          instanceId,
          parentId,
          path: event.agentPath ?? instanceId,
          agentId: event.agentId ?? instanceId,
          agentName: event.agentName ?? event.agentId ?? instanceId,
          agentAvatar: event.agentAvatar,
          status: 'queued',
          steps: [],
        }
        const agentMap = existed
          ? run.agentMap
          : { ...run.agentMap, [instanceId]: node }
        const marked = ensureAgentMarker(run, agentMap, instanceId, parentId)
        return withRun(state, conversationId, { agentMap: marked.agentMap, steps: marked.steps })
      })
    },

    onAgentStart: (event: SSEEvent) => {
      const instanceId = event.agentInstanceId
      if (!instanceId) return
      const parentId = event.agentParentId ?? null
      set((state) => {
        const run = state.runs[conversationId] ?? EMPTY_RUN
        const prev = run.agentMap[instanceId]
        // 已有节点（排队中）就**原地转 running**，保留它已经收到的内容；
        // 重建节点会把 queued 阶段的 steps 一并抹掉，还会让 insert 判重失效。
        const node: AgentRuntimeNode = {
          instanceId,
          parentId,
          path: event.agentPath ?? prev?.path ?? instanceId,
          agentId: event.agentId ?? prev?.agentId ?? instanceId,
          agentName: event.agentName ?? prev?.agentName ?? instanceId,
          agentAvatar: event.agentAvatar ?? prev?.agentAvatar,
          status: 'running',
          steps: prev?.steps ?? [],
        }
        const agentMap = { ...run.agentMap, [instanceId]: node }
        const marked = ensureAgentMarker(run, agentMap, instanceId, parentId)
        return withRun(state, conversationId, { agentMap: marked.agentMap, steps: marked.steps })
      })
    },

    onAgentContent: (event: SSEEvent) => {
      const instanceId = event.agentInstanceId
      const content = event.content ?? ''
      if (!instanceId || !content) return
      set((state) => {
        const run = state.runs[conversationId] ?? EMPTY_RUN
        const node = run.agentMap[instanceId]
        if (!node) return state
        const steps = node.steps.length
          ? [...node.steps]
          : ([{ kind: 'text', content: '' }] as AgentViewStep[])
        const last = steps[steps.length - 1]
        if (last.kind === 'text') {
          steps[steps.length - 1] = { kind: 'text', content: last.content + content }
        } else {
          steps.push({ kind: 'text', content })
        }
        return withRun(state, conversationId, {
          agentMap: { ...run.agentMap, [instanceId]: { ...node, steps } },
        })
      })
    },

    onAgentReasoning: (event: SSEEvent) => {
      const instanceId = event.agentInstanceId
      const content = event.content ?? ''
      if (!instanceId || !content) return
      set((state) => {
        const run = state.runs[conversationId] ?? EMPTY_RUN
        const node = run.agentMap[instanceId]
        if (!node) return state
        const steps = node.steps.length
          ? [...node.steps]
          : ([{ kind: 'thinking', content: '' }] as AgentViewStep[])
        const last = steps[steps.length - 1]
        if (last.kind === 'thinking') {
          steps[steps.length - 1] = { kind: 'thinking', content: last.content + content }
        } else {
          steps.push({ kind: 'thinking', content })
        }
        return withRun(state, conversationId, {
          agentMap: { ...run.agentMap, [instanceId]: { ...node, steps } },
        })
      })
    },

    /**
     * 子代理调用了一次前端工具（结果尚未返回）。
     *
     * 先落一条 pending 行：用户能看到「它正在读哪个文件」，而不是等几百毫秒后
     * 结果回来才凭空冒出一行。结果到达时由 toolCallId 改写这一行。
     */
    onAgentToolCall: (event: SSEEvent) => {
      const instanceId = event.agentInstanceId
      if (!instanceId) return
      set((state) => {
        const run = state.runs[conversationId] ?? EMPTY_RUN
        const node = run.agentMap[instanceId]
        if (!node) return state
        return withRun(state, conversationId, {
          agentMap: {
            ...run.agentMap,
            [instanceId]: {
              ...node,
              steps: [
                ...node.steps,
                {
                  kind: 'tool' as const,
                  name: event.toolName ?? 'tool',
                  success: false,
                  pending: true,
                  toolCallId: event.toolCallId,
                },
              ],
            },
          },
        })
      })
    },

    onAgentToolResult: (event: SSEEvent) => {
      const instanceId = event.agentInstanceId
      if (!instanceId) return
      set((state) => {
        const run = state.runs[conversationId] ?? EMPTY_RUN
        const node = run.agentMap[instanceId]
        if (!node) return state
        const steps: AgentViewStep[] = [...node.steps]
        // 同一个 toolCallId 的占位行就地改写：一次调用永远只有一行，
        // 状态从「执行中」变成成功/失败，而不是追加出第二条。
        const idx = event.toolCallId
          ? steps.findIndex(
              (s) => s.kind === 'tool' && s.toolCallId === event.toolCallId && s.pending
            )
          : -1
        const resultStep: AgentViewStep = {
          kind: 'tool',
          name: event.toolName ?? (idx >= 0 ? (steps[idx] as { name: string }).name : 'tool'),
          success: Boolean(event.success),
          summary: event.summary,
          toolCallId: event.toolCallId,
        }
        if (idx >= 0) steps[idx] = resultStep
        else steps.push(resultStep)
        return withRun(state, conversationId, {
          agentMap: {
            ...run.agentMap,
            [instanceId]: { ...node, steps },
          },
        })
      })
    },

    // 子代理前端工具真实执行（阶段2）：带 agentPath 的 tool_calls 除渲染卡片外，
    // 执行本机工具并提交结果。复用主管的 submitToolResult（后端按 toolCallId 定位子代理，
    // 提交 body 无需 agentPath）。不改变该会话的 status。
    onAgentToolExecute: async (event: SSEEvent) => {
      if (!event.toolCallId || !event.toolName) return

      try {
        // 与主管路径共用同一执行/提交入口（差异只在提交失败的收尾策略）
        await executeAndSubmitTool(
          event.toolName,
          event.arguments,
          conversationId,
          (success, data) => {
            // 同主管路径：代次过期（登出/重置）后不再回写工具结果
            if (!live()) return Promise.resolve()
            return get().submitToolResult(
              conversationId,
              event.toolCallId as string,
              success,
              data
            )
          },
          // 子代理同样吃取消信号：回合停了，子代理的在跑工具一并终止
          get().runs[conversationId]?.abortController?.signal
        )
      } catch {
        // 子代理工具结果提交失败：不打断流，仅静默（卡片由 onAgentToolResult 已有记录）
      }
    },

    onAgentEnd: (event: SSEEvent) => {
      const instanceId = event.agentInstanceId
      if (!instanceId) return
      // 后端下发六态：done / incomplete / error / cancelled / loop_guard / budget_exceeded；
      // 旧后端无 status 字段时按 done 兜底。保护性终止不能与"出错"或"用户取消"混成一档。
      const raw = (event.status ?? '').toLowerCase()
      const status: AgentRuntimeNode['status'] =
        raw === 'error'
          ? 'error'
          : raw === 'cancelled'
            ? 'cancelled'
            : raw === 'incomplete'
              ? 'incomplete'
              : raw === 'loop_guard'
                ? 'loop_guard'
                : raw === 'budget_exceeded'
                  ? 'budget_exceeded'
                  : 'done'
      set((state) => {
        const run = state.runs[conversationId] ?? EMPTY_RUN
        const node = run.agentMap[instanceId]
        if (!node) return state
        return withRun(state, conversationId, {
          agentMap: {
            ...run.agentMap,
            [instanceId]: { ...node, status, summary: event.summary },
          },
        })
      })
    },

    onAgentError: (event: SSEEvent) => {
      // sub_agent_error 来自派发期失败（模板缺失/非 agent 类型）：带实例 id 与类型路径。
      const instanceId = event.agentInstanceId ?? event.agentPath ?? event.agentId
      if (!instanceId) return
      const parentId = event.agentParentId ?? null
      const msg = event.message ?? '子代理执行失败'
      const failStep: AgentViewStep = { kind: 'text', content: `[出错] ${msg}` }
      set((state) => {
        const run = state.runs[conversationId] ?? EMPTY_RUN
        const node = run.agentMap[instanceId]
        if (!node) {
          // agent_start 之前的派发失败：垫一个错误节点，并标注在主管叙事序中
          const errNode: AgentRuntimeNode = {
            instanceId,
            parentId,
            path: event.agentPath ?? instanceId,
            agentId: event.agentId ?? instanceId,
            agentName: event.agentName ?? event.agentId ?? instanceId,
            agentAvatar: event.agentAvatar,
            status: 'error',
            summary: msg,
            steps: [failStep],
          }
          let agentMap: Record<string, AgentRuntimeNode> = {
            ...run.agentMap,
            [instanceId]: errNode,
          }
          let steps = run.steps
          if (parentId) {
            const parentNode = agentMap[parentId]
            if (parentNode) {
              agentMap = {
                ...agentMap,
                [parentId]: {
                  ...parentNode,
                  steps: [...parentNode.steps, { kind: 'agent', instanceId }],
                },
              }
            }
          } else {
            steps = [...run.steps, { kind: 'agent', instanceId }]
          }
          return withRun(state, conversationId, { agentMap, steps })
        }
        return withRun(state, conversationId, {
          agentMap: {
            ...run.agentMap,
            [instanceId]: { ...node, status: 'error', summary: msg, steps: [...node.steps, failStep] },
          },
        })
      })
    },

    onDone: (_summary: string, messageId?: number) => {
      patch((run) => ({
        isStreaming: false,
        status: 'done',
        abortController: null,
        // 计时收尾：耗时先暂存，待会话刷新拿到该轮最后一条 assistant 的 id 再落存储
        runStartedAt: null,
        pendingRunDurationMs: run.runStartedAt ? Date.now() - run.runStartedAt : null,
        // 落库 id 随终态一起存下：即使消息刷新失败、气泡顶不上持久化回合，
        // 「消耗」也能按 id 从 /usage 查到，不必等发下一条消息。
        doneMessageId: messageId ?? null,
      }))
      // 本轮写入都已落盘：提交工作区快照（切走会话也要提交，文件已经改了）
      const snapshot = commitGitTurn(conversationId)
      if (live()) notifyMessageComplete(conversationId)
      // 快照落地后主进程才补齐命令行/MCP 改动，再按磁盘对账本轮；最后才刷新卡片，
      // 否则拉到的仍是收尾前的数据（临时脚本的创建痕迹还在）。
      void finalizeTurn(conversationId, snapshot).then(() => {
        if (live()) notifyFileChanges(conversationId)
      })
    },

    onError: (message: string, status?: number, code?: string) => {
      patch((run) => ({
        ...errorRunPatch(run),
        error: message,
        errorStatus: status ?? null,
        // 结构化错误码必须留在运行态里：它是「这条错误能不能靠重试/继续解决」的唯一依据，
        // 丢掉它界面就只会给一个注定失败的「继续」按钮。
        errorCode: code ?? null,
      }))
      // 出错前已产出的半成品由后端落库为 interrupted，这里拉取回来作为普通消息保留，
      // 否则用户点「继续」触发 sendMessage 重置流式状态后，原内容会从界面上消失。
      // 出错前也可能已经写过文件，同样留快照
      const snapshot = commitGitTurn(conversationId)
      if (live()) notifyMessageComplete(conversationId)
      void finalizeTurn(conversationId, snapshot).then(() => {
        if (live()) notifyFileChanges(conversationId)
      })
    },
  }
}

/**
 * 「继续」使用的续写指令。刻意就是一条普通用户消息：它会进入历史、可编辑可撤回，
 * 中断的内容因此始终留在对话里，不需要任何隐藏的重试通道。
 *
 * 已知且可接受的形态：若上一轮无任何产出（后端不落空气泡的中断消息），
 * 续写请求的上下文里会出现连续两条 user 消息，模型可正常处理。
 */
const CONTINUE_PROMPT = '继续'

/** 读取持久化的右栏宽度；非有限数/非正数等脏值一律按无偏好处理。 */
function readStoredPreviewWidth(): number | null {
  const raw = localStorage.getItem(STORAGE_KEYS.PREVIEW_WIDTH)
  if (raw == null) return null
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : null
}

export const useChatStore = create<ChatState>((set, get) => ({
  // ── Initial state ─────────────────────────────────────────────────────
  runs: {},
  inspectedStep: null,
  previewFile: null,
  previewOpen: true,
  // 默认落在总览：右栏打开时先给人一张「这里有什么」的地图，而不是一长串产物。
  previewView: 'hub',
  // 右栏 diff 指定展示的轮次变更；null = 跟随当前轮的 fileChanges
  diffSummary: null,
  // 右栏 diff 展示的轮次标识：卡片高亮按它比较（对象引用每次刷新都会变）
  diffTurnKey: null,
  previewWidth: readStoredPreviewWidth(),
  previewResizing: false,
  // 展开态是本机临时 UI 状态：不落盘，刷新后按用户拖动的宽度显示。
  previewExpanded: false,
  composerDraft: null,
  composerReset: null,
  pendingFirstConversationId: null,

  // ──────────────────────────────────────────────────────────────────────
  // 输入框草稿
  // ──────────────────────────────────────────────────────────────────────
  keepComposerDraft: (draft) => set({ composerDraft: draft }),
  resetComposer: (conversationId, expectedText) =>
    set({ composerReset: { conversationId, expectedText, at: Date.now() } }),
  consumeComposerReset: () => set({ composerReset: null }),

  takeComposerDraft: (conversationId) => {
    const draft = get().composerDraft
    if (!draft) return null
    const expired = Date.now() - draft.at > COMPOSER_DRAFT_TTL_MS
    if (expired || draft.conversationId !== conversationId) {
      // 过期或不是自己的：就地作废，别让它无限期挂在全局状态里。
      if (expired) set({ composerDraft: null })
      return null
    }
    set({ composerDraft: null })
    return draft
  },

  // ──────────────────────────────────────────────────────────────────────
  // sendMessage
  // ──────────────────────────────────────────────────────────────────────
  sendMessage: async (conversationId, content, options) => {
    // 是否是「空态首条」：这条消息若失败，会话是本次调用现场建出来的，界面被切到
    // 会话页这件事本身就得撤销（见第 5 步的 rolledBackToEmpty）。
    const isFirstMessage = conversationId <= 0
    // 重入闸（同步执行，先于任何 await）：
    //  - 已有会话：该会话 run 仍在流式（含等待授权/工具/取消中），或上一次 send
    //    尚未结算，直接拒绝，避免覆盖 abortController/steps；
    //  - 空态首条：全局首条创建窗口内的并发调用直接拒绝，避免建出两个会话两条流。
    if (conversationId > 0) {
      const existing = get().runs[conversationId]
      if (existing?.isStreaming || activeSendIds.has(conversationId)) {
        return {
          conversationId,
          userMessageId: 0,
          ok: false,
          error: '上一条消息还在处理中，请稍候',
          errorStatus: null,
          errorCode: null,
          produced: false,
          rolledBackToEmpty: false,
        }
      }
    } else if (firstMessageInFlight) {
      return {
        conversationId: 0,
        userMessageId: 0,
        ok: false,
        error: '上一条消息还在处理中，请稍候',
        errorStatus: null,
        errorCode: null,
        produced: false,
        rolledBackToEmpty: false,
      }
    }
    firstMessageInFlight = true

    // 捕获本轮运行态代次：必须先于任何 await（含建会话）——
    // 若建会话挂起期间发生登出/resetAllRuns（runsEpoch 推进、runs 已清空），
    // 下面所有续尾写入与 SSE 回调都必须作废（见 runsEpoch）。
    const epoch = runsEpoch

    // 0. 没有会话（空态首次发送）时在此创建 —— 「首次发送才建会话」的保证落在 store。
    //    创建失败直接抛出：此时还没写运行态，调用方接到 reject 去提示即可。
    let id = conversationId
    try {
      id =
        conversationId > 0
          ? conversationId
          : await createConversationForFirstMessage(options)
      activeSendIds.add(id)
      // 空态首条的「等确认」标记：页面还停在空态，但运行态已挂在 id 上 ——
      // 空态输入框据此解锁/提供停止入口（见 pendingFirstConversationId）。
      if (isFirstMessage) set({ pendingFirstConversationId: id })

    // 0a. 中断 / 出错后的「交接守卫」：上一条终态回合若还只活在内存里（run.steps 有内容、
    //     但其落库副本尚未进 messages），必须先等它落库再往下走 —— 否则下面第 1 步把
    //     steps 清空，界面上唯一一份过程记录被销毁、messages 里又没有，整轮内容会消失
    //     （刷新后才回来）。原因：/cancel 只翻取消标志就返回，真正落库在流循环的
    //     finalizeRound，取消后立刻的刷新会早于落库（详见 refreshUntilTurnLands）。
    //
    //     只对 cancelled / error 生效：done 路径无需守卫 —— 后端发 done 之前已落库，
    //     且客户端未 abort，onDone 的刷新必然带得回来；因此正常连发零额外请求、零延迟。
    const prevRun = get().runs[id]
    if (
      prevRun &&
      (prevRun.status === 'cancelled' || prevRun.status === 'error') &&
      prevRun.steps.length > 0
    ) {
      await useConversationStore.getState().refreshUntilTurnLands(id)
    }

    // 0b. 解析本会话的有效工作目录（幂等申请/复用）。后端 system prompt 的工作目录注入
    //     取的是请求里的 projectPath 而非会话记录，所以每次发消息都要带上，统一在这里算。
    const effectiveProjectPath =
      (await useWorkspaceStore.getState().ensureSessionWorkspace(id, options?.projectPath)) ??
      options?.projectPath ?? undefined
    // 本轮结束时要按这个根提交 git 快照（主进程无法从 SSE 里得知工作目录）
    runProjectPaths.set(id, effectiveProjectPath)
    // 新一轮开始：上一轮的 messageId 立刻作废。若本轮在 started 事件之前就失败（后端 5xx、
    // 登录过期、网络断），onError 仍会走到 commitGitTurn —— 那时必须没有可用的 id，否则会
    // 拿上一轮的 messageId 提交，把上一轮的回退点改写成当前树。
    turnUserMessageIds.delete(id)
    // 上一轮的快照提交若还没落地，先等它 —— 否则本轮基线会与它抢同一棵树，
    // 这期间的手改文件会被记到上一轮头上。
    const pendingCommit = pendingGitCommits.get(id)
    if (pendingCommit) await pendingCommit.catch(() => undefined)
    // 首轮基线（幂等）：已有基线时只是一次状态读；没有时才真提交，
    // 目的是让第 1 轮也能整树回退，而不是落到只认内置工具的清单。
    // 根为空也要调：渲染层拿不到会话根是常态（未手选项目时根只在主进程 sessionRoots 里），
    // 主进程会自己兜底解析。以前这里判了 `effectiveProjectPath` 才调，结果整轮没有基线，
    // 轮末补账也跟着落空 —— 命令行改的文件永远进不了卡片。
    if (window.nova?.isElectron) {
      await window.nova.fileTurns
        .ensureBaseline(id, effectiveProjectPath ?? '')
        .catch(() => undefined)
    }

    // 0c. 新一轮开始：清空主进程文件变更追踪与渲染层卡片状态。
    //     追踪表只增不清会把上一轮文件累积进本轮卡片，且旧 oldContent 会让 diff 失真；
    //     工具写入都发生在 SSE 建连之后，建连前先 await 清完不存在竞态。
    await useConversationStore.getState().clearFileChanges(id)

    // 建会话/工作目录等 await 期间若已登出（resetAllRuns 推进了代次）：
    // 不再建运行态、不发 SSE，直接收场（锁由外层 finally 释放）。
    if (epoch !== runsEpoch) {
      return {
        conversationId: id,
        userMessageId: 0,
        ok: false,
        error: '会话已结束',
        errorStatus: null,
        errorCode: null,
        produced: false,
        rolledBackToEmpty: false,
      }
    }

    // 1. Reset this conversation's run state for the new message
    const abortController = new AbortController()
    set((state) =>
      withRun(state, id, {
        isStreaming: true,
        steps: [],
        toolResults: {},
        agentMap: {},
        pendingApproval: null,
        approvalExpired: false,
        status: 'streaming',
        error: null,
        errorStatus: null,
        errorCode: null,
        abortController,
        runStartedAt: Date.now(),
        pendingRunDurationMs: null,
        doneMessageId: null,
        compactionPending: false,
      })
    )

    // 1b. Optimistically show the user message immediately
    //
    //     只对「已有会话」生效。首条消息此时 currentConversation 还是空的（延迟导航，
    //     见 awaitingFirstNav），appendLocalUserMessage 内部会直接 no-op —— 那条气泡要
    //     等 started 之后 selectConversation 从后端把落库的真消息拉回来，避免"先画一条
    //     再撤回"这种同样会让页面动一下的假乐观。
    const userMessageId = -Date.now()
    useConversationStore
      .getState()
      .appendLocalUserMessage({
        id: userMessageId,
        role: 'user',
        content,
        status: 'complete',
        createTime: new Date().toISOString(),
        // 本地预览：让图片在「发送瞬间」就出现在气泡里，不必等后端回填。
        // 轮次结束后列表会重新拉取，届时由后端按 message_id 回填的同一份 data URL 覆盖。
        images: options?.images?.map((img) => ({
          mime: img.mime,
          dataUrl: img.previewUrl,
          width: img.width,
          height: img.height,
        })),
      })

    // 2. Build the request body
    // 技能元数据随本轮请求上传（客户端扫描本地技能目录，服务端不存储）；
    // 停用技能已在此被过滤掉。
    //
    // 权限快照**从主进程读**，不用渲染层 localStorage 里的值：后者只是 UI 记忆，
    // 可能与权威状态漂移（切档位时用户点了取消、或在设置页改了另一维）。
    // 后端按这份快照决定要不要审批 —— 漂一次就是一整轮工具调用要么被反复打断、
    // 要么在没被授权的情况下静默放过。
    let sandboxLevel = useWorkspaceStore.getState().sandboxLevel
    let sandboxExtra: Pick<
      SendMessageRequest,
      'fileAccess' | 'approvalPolicy' | 'approvalRules'
    > = {}
    try {
      const snap = await window.nova?.getSandboxStatus?.()
      if (snap) {
        sandboxLevel = snap.permission
        sandboxExtra = {
          fileAccess: snap.fileAccess,
          approvalPolicy: snap.approvalPolicy,
          approvalRules: snap.rules,
        }
      }
    } catch {
      // 读不到就退回 UI 值：不比旧行为更差，且本地 authorize 仍是实际边界。
    }

    // 项目记忆：本地 <项目根>/.nova/memory/project.md 的条目，随请求上行供后端注入。
    // 只上行「目录」（标题 + 80 字摘要）——正文不进常驻上下文，由模型按需调用
    // read_project_memory(title) 读本地文件。这是渐进式披露：省 token、避免无关记忆稀释注意力。
    // 读取失败不阻断发送——记忆是增强项，不是消息的前置条件；无条目时不带该字段，
    // 与「没有本地记忆」的旧行为完全一致。开关关闭时连读都不读（省一次 IPC）。
    const memoryPrefs = readMemoryPrefs()
    let projectMemory: string | undefined
    if (memoryPrefs.local && window.nova?.isElectron) {
      const mem = await window.nova
        .readProjectMemory(effectiveProjectPath, id)
        .catch(() => null)
      if (mem?.ok && mem.entries.length > 0) {
        projectMemory = mem.entries
          .map((e) => {
            const flat = e.content.replace(/\s+/g, ' ').trim()
            const brief = !flat
              ? '（无正文）'
              : flat.length <= 80
                ? flat
                : `${flat.slice(0, 80)}…`
            return `- ${e.title} — ${brief}`
          })
          .join('\n')
      }
    }

    // 2c. 图片落本机：历史轮不再重发图片字节，模型按 read_file 读这里的路径。
    //     失败不阻断发送 —— 那条图只是后续读不到，占位会降级成「原图未保留在本机」。
    let localImagePaths: Array<string | null> = []
    if (options?.images?.length && window.nova?.cacheConversationImages) {
      try {
        const cached = await window.nova.cacheConversationImages({
          conversationId: id,
          images: options.images.map((img) => ({ mime: img.mime, dataBase64: img.dataBase64 })),
        })
        if (cached.ok) localImagePaths = cached.paths
      } catch (e) {
        console.warn('[chat] 图片落本机失败（不影响发送）:', e)
      }
    }

    const body: SendMessageRequest = {
      content,
      mode: options?.mode,
      model: options?.model,
      tools: options?.tools,
      projectPath: effectiveProjectPath,
      projectMemory,
      memoryOptions: memoryPrefs,
      sandboxLevel,
      ...sandboxExtra,
      activeFiles: options?.activeFiles,
      // 上行只带纯负载：previewUrl / size 这类本地字段不能跟着走
      //（previewUrl 与 dataBase64 体积相当，带上会把请求体白翻一倍）
      images: options?.images?.map((img, index) => {
        const payload = toImagePayload(img)
        const localPath = localImagePaths[index]
        return localPath ? { ...payload, localPath } : payload
      }),
      skills: useSkillStore.getState().enabledSkills(),
      // 市场专家定义在用户本地（服务端读不到），由客户端扫描后随请求上送；
      // 无专家或总开关关闭时不带该字段，保持与旧行为完全一致。
      ...(useAgentStore.getState().enabled && useAgentStore.getState().agents.length > 0
        ? { agents: useAgentStore.getState().agents }
        : {}),
      forcedSkill: options?.forcedSkill,
      // 本机环境事实块：启动时已预取，这里通常命中缓存（≈0ms）。
      // 取不到就传 undefined —— 环境块是加分项，不能因为探测失败让消息发不出去。
      clientEnv: (await getClientEnv()) ?? undefined,
    }

    // 3. Build SSE callbacks via the shared factory
    const callbacks = createStreamCallbacks(id, set, get, epoch)

    // 4. Start the SSE stream
    try {
      await streamMessage(id, body, callbacks, abortController.signal)
    } catch (error) {
      // 登出 abort 导致的 reject：代次已过期，一切收尾写入/刷新广播都丢弃。
      if (epoch === runsEpoch) {
        // If the stream throws without having called onError/onDone
        const run = get().runs[id]
        if (run?.status !== 'done' && run?.status !== 'error') {
          const message =
            error instanceof Error ? error.message : 'Stream connection failed'
          set((state) => {
            const current = state.runs[id] ?? EMPTY_RUN
            return withRun(state, id, {
              ...errorRunPatch(current),
              error: message,
            })
          })
          // 与 onError 同一口径：也要刷新，把后端落库的中断消息带回列表。
          notifyMessageComplete(id)
        }
      }
    } finally {
      // Ensure abortController is cleared even if an unexpected error slips through
      if (epoch === runsEpoch && get().runs[id]?.abortController === abortController) {
        set((state) => withRun(state, id, { abortController: null }))
      }
    }

      // 5. 结算本轮成败，交给调用方决定输入框草稿的去留。
      //    注意要读最新运行态：onDone / onError / 内部 catch 都可能在这里之前改过。
      const finalRun = get().runs[id] ?? EMPTY_RUN
      const ok = finalRun.status !== 'error'
      // 有产出即认为消息已在服务端落地（哪怕最后断了），草稿不该回填。
      const produced = finalRun.steps.length > 0
      // 6. 空态首条「彻底没发出去」→ 把界面退回空态。
      //
      //    背景：以前空态发送会先建会话并立刻切到会话页，于是失败且零产出（余额不足 402
      //    / 上游不可用 / 网关不可达）时会话页里只剩「一条发不出去的用户消息 + 一张错误
      //    卡片」—— 用户被丢进一个空壳会话，还以为消息发出去了。语义上没发出去就该等于
      //    什么都没发生：留在空态首页、草稿回到输入框。
      //
      //    「没发出去 = 什么都没发生」现在由延迟导航保证：首条消息在建会话后**不切页**，
      //    只有后端确认落库（started）才切。所以这里能回退的前提是「本次从未切过页」——
      //    awaitingFirstNav 里还留着它。已经切过页说明消息已落库、内容是真的，此时退回
      //    空态反而会让用户以为消息丢了（会话带着一条用户消息挂在任务列表里），
      //    留在会话页给错误卡片才是对的。
      const neverNavigated = awaitingFirstNav.has(id)
      //    会话本身不删：后端已建的那条空会话会被后续「发送首条消息」复用
      //    （findEmptyByUserIdOrderByCreateTimeAsc），删它反而是不可逆的破坏性操作
      //    （消息可能已经落库，删会话会连带丢掉）。
      const rolledBackToEmpty = isFirstMessage && !ok && !produced && neverNavigated
      if (rolledBackToEmpty) {
        rollbackEmptyFirstMessage(id, userMessageId)
      } else if (isFirstMessage && neverNavigated) {
        // 兜底：本轮的切页请求之前失败过（selectConversation 抛错被挂回待切队），
        // 但内容已经产出/跑完 —— 收尾时再切一次，否则用户在空态上什么都看不到，
        // 而这一轮其实已经落库了。
        ensureFirstNav(id)
      }
      return {
        conversationId: id,
        userMessageId,
        ok,
        error: ok ? null : finalRun.error,
        errorStatus: ok ? null : finalRun.errorStatus,
        errorCode: ok ? null : finalRun.errorCode,
        produced,
        rolledBackToEmpty,
      }
    } catch (error) {
      // 建会话成功、但「流开始前」的准备工作失败（工作目录解析 / 清文件变更 / 基线快照）：
      // 空态首条同样要把界面退回空态 —— 否则用户停在一条空会话上，会以为消息发出去了。
      //
      // 这里返回失败结果而不是继续抛出：抛出会走到调用方的 catch，那条路径默认「输入框
      // 实例还活着」，会把草稿回填到一个马上就要被卸载的实例上，草稿随之消失。
      if (isFirstMessage && id > 0) {
        rollbackEmptyFirstMessage(id, 0)
        return {
          conversationId: id,
          userMessageId: 0,
          ok: false,
          error: error instanceof Error ? error.message : '发送失败',
          errorStatus: null,
          errorCode: null,
          produced: false,
          rolledBackToEmpty: true,
        }
      }
      throw error
    } finally {
      // 无论建会话失败、流成功还是中断，都释放重入闸
      firstMessageInFlight = false
      activeSendIds.delete(id)
      // 待切页登记 / 等确认标记只是本轮的临时状态，不能跨轮存活：残留会让下一次发送
      // 被误判成「已经切过页」（从而放弃回退），也可能在登出/切账号后把旧会话切回来。
      awaitingFirstNav.delete(id)
      clearPendingFirst(id)
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // cancelStream
  // ──────────────────────────────────────────────────────────────────────
  cancelStream: async (conversationId) => {
    const run = get().runs[conversationId]
    if (!run) return
    const abortController = run.abortController
    const runStartedAt = run.runStartedAt ?? null

    // 两段式停止：首次点击进入 cancelling，等本地工具取消 + 后端确认；
    // 收尾未完成时再点一次（force）跳过等待直接断 —— 兜的是取消流程本身
    // 卡死的极端情况（正常路径下杀进程 / MCP 通知都是同步 IPC，瞬间完成）。
    const force = run.status === 'cancelling'

    // 1. 先取消本机正在执行的工具（杀 run_command 进程树 / 通知 MCP server），
    //    必须在断 SSE 之前：工具结果走 IPC invoke 回路，主进程先杀掉，
    //    executeAndSubmitTool 才会尽快走到「signal 已 aborted → 不提交」。
    if (!force && window.nova?.isElectron) {
      set((state) => withRun(state, conversationId, { status: 'cancelling' }))
      try {
        await Promise.all([
          window.nova.cancelRunningCommands(conversationId),
          window.nova.mcp.cancelTools(conversationId)
        ])
      } catch {
        // 忽略：IPC 失败不阻断取消（abort + 后端 /cancel 仍会执行）
      }
    }

    // 2. Abort the SSE connection client-side.
    //    signal 同时传播给后续取消检查点：未启动的工具不启动、结果不提交。
    abortController?.abort()

    // 3. Cancel on the server side (best-effort)
    try {
      await cancelConversation(conversationId)
    } catch {
      // Ignore — the abort already breaks the client-side stream
    }

    // 与 onDone 同一套终态策略：置为 'cancelled' 而非 'idle' 让流式气泡定格。
    // 归 idle 会把 liveTurnActive 变 false、气泡整体消失；而后端虽已把半成品以
    // interrupted 落库，前端此刻尚未刷新，于是整轮内容在界面上凭空消失。
    // 刻意不清 steps / toolResults / agentMap：中断前的执行过程必须留在界面上。
    set((state) => {
      const current = state.runs[conversationId] ?? EMPTY_RUN
      // 未收尾的子代理必须在这里收敛：中断之后 agent_end 永远不会再来，
      // 停在 running 的卡片会一直转圈（用户以为还活着），停在 queued 的永远在「排队中」。
      // steps 为空的补一句说明 —— 刚 start 就被停的子代理否则是一张什么都没有的空壳。
      const agentMap: Record<string, AgentRuntimeNode> = {}
      for (const [key, node] of Object.entries(current.agentMap)) {
        if (node.status === 'running' || node.status === 'queued') {
          agentMap[key] = {
            ...node,
            status: 'cancelled',
            steps:
              node.steps.length > 0
                ? node.steps
                : [{ kind: 'text', content: '已中断：这个子代理还没产出内容就被停止了。' }],
          }
        } else {
          agentMap[key] = node
        }
      }
      return withRun(state, conversationId, {
        isStreaming: false,
        status: 'cancelled',
        abortController: null,
        pendingApproval: null,
        runStartedAt: null,
        pendingRunDurationMs: runStartedAt ? Date.now() - runStartedAt : null,
        agentMap,
      })
    })

    // 拉取已落库的 interrupted 消息、检查点与文件变更，并记录本轮耗时。
    notifyMessageComplete(conversationId)
  },

  // ──────────────────────────────────────────────────────────────────────
  // continueLastTurn —— 中断 / 出错后的行内恢复入口
  // ──────────────────────────────────────────────────────────────────────

  /**
   * 中断或出错后「继续」：把「继续」作为一条正常用户消息发出。
   * 中断的半成品已在上一轮上下文里（后端中断/出错时都会落库），模型会自然接着写。
   * 过程对用户透明（消息出现在对话流中，可编辑撤回），且不依赖任何后端新接口。
   *
   * 工作目录的解析已收进 sendMessage（会话存在时它会自己调 ensureSessionWorkspace），
   * 这里不必再算 projectPath。也正因绕开了 ChatInput，本轮不带 activeFiles / forcedSkill。
   */
  continueLastTurn: async (conversationId) => {
    // 先坐实「上一轮中断的半成品」已进本地消息列表再发。出错时的刷新是 fire-and-forget，
    // 用户手快会在这里形成竞态：sendMessage 清空 steps 后气泡一度空白，而中断消息还没被
    // 刷新回来，内容会闪一下消失。这里显式等一次刷新把它补齐（并发刷新的过期结果由
    // conversationStore 的代次守卫丢弃，不会反过来盖掉这次的结果）。
    await useConversationStore.getState().refreshCurrentMessages()
    const ws = useWorkspaceStore.getState()
    await get().sendMessage(conversationId, CONTINUE_PROMPT, {
      mode: ws.currentSystemCode,
      model: ws.selectedModel,
      tools: ws.getClientTools(),
    })
  },

  // ──────────────────────────────────────────────────────────────────────
  // submitToolResult
  // ──────────────────────────────────────────────────────────────────────
  submitToolResult: async (conversationId, toolCallId, success, data, images) => {
    const req: ToolResultRequest = {
      toolCallId,
      success,
    }

    if (success) {
      req.data = data
      if (images && images.length > 0) req.images = images
    } else {
      // On failure, `data` carries the error message
      req.error = {
        message: typeof data === 'string' ? data : 'Tool execution failed',
        recoverable: true,
      }
    }

    try {
      await apiSubmitToolResult(conversationId, req)
    } finally {
      // 仅在回合仍然存活时恢复生成态。本方法是异步网络调用，可能在 done / error /
      // cancelled **之后**才 resolve；无条件写回会「复活」已终结的回合 —— 此时
      // isStreaming 已是 false，气泡却一直显示「生成中…」并继续走计时，而停止按钮只认
      // isStreaming，于是用户既没有停止入口，也不知道这一轮其实早就结束了。
      set((state) => {
        const run = state.runs[conversationId]
        if (!run?.isStreaming) return state
        return withRun(state, conversationId, { status: 'streaming' })
      })
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // submitApproval
  // ──────────────────────────────────────────────────────────────────────
  submitApproval: async (conversationId, toolCallId, approved, data, remember, expired = false) => {
    const req: ApprovalRequest = {
      toolCallId,
      approved,
      data,
      ...(remember ? { remember } : {}),
      ...(expired ? { expired: true } : {}),
    }

    try {
      await apiSubmitApproval(conversationId, req)
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 409) {
        // 后端已按超时收敛（ConversationController 回 409）：这次点击**没有生效**。
        // 必须清卡片并置 approvalExpired，让界面如实显示「已超时」；
        // 同时返回 false，避免调用方继续弹「已允许」的假成功提示。
        set((state) =>
          withRun(state, conversationId, { pendingApproval: null, approvalExpired: true })
        )
        return false
      }
      throw e
    }

    // 仅在提交成功后收起卡片：失败时保留入口让用户重试，
    // 否则后端仍在等待而前端已无任何可操作入口。
    // 状态写回同样受「回合存活」约束（详见 submitToolResult）。
    set((state) => {
      const run = state.runs[conversationId] ?? EMPTY_RUN
      return withRun(state, conversationId, {
        pendingApproval: null,
        // 倒计时归零上报的是「超时」，卡片要留在原位显示「已超时自动拒绝」。
        approvalExpired: expired,
        ...(run.isStreaming ? { status: 'streaming' as const } : {}),
      })
    })
    return true
  },

  // ──────────────────────────────────────────────────────────────────────
  // ask_user / update_plan
  // ──────────────────────────────────────────────────────────────────────
  answerAsk: (conversationId, askId, answer) => {
    // 先把答案交给挂起的 Promise，再收浮层：顺序反了会出现「卡片没了但工具还在等」。
    const ok = answerAskUser(askId, answer)
    if (!ok) return false
    set((state) => {
      const run = state.runs[conversationId] ?? EMPTY_RUN
      return withRun(state, conversationId, {
        pendingAsk: null,
        ...(run.isStreaming ? { status: 'streaming' as const } : {}),
      })
    })
    return true
  },

  dismissAsk: (conversationId, askId) => {
    const ok = dismissAskUser(askId)
    if (!ok) return false
    set((state) => {
      const run = state.runs[conversationId] ?? EMPTY_RUN
      return withRun(state, conversationId, {
        pendingAsk: null,
        ...(run.isStreaming ? { status: 'streaming' as const } : {}),
      })
    })
    return true
  },

  // ──────────────────────────────────────────────────────────────────────
  // resetRun / resetAllRuns / clearInspectedStep
  // ──────────────────────────────────────────────────────────────────────
  resetRun: (conversationId) =>
    set((state) => {
      if (!(conversationId in state.runs)) return state
      const runs = { ...state.runs }
      delete runs[conversationId]
      return { runs }
    }),

  settleCompletedRun: (conversationId) =>
    set((state) => {
      const run = state.runs[conversationId]
      // 只收正常完成的回合：中断/出错要留着气泡给「继续」；仍在跑则不能动。
      if (!run || run.isStreaming || run.status !== 'done') return state
      return withRun(state, conversationId, {
        status: 'idle',
        steps: [],
        toolResults: {},
        agentMap: {},
        pendingApproval: null,
        approvalExpired: false,
        error: null,
        errorStatus: null,
        errorCode: null,
        doneMessageId: null,
      })
    }),

  resetAllRuns: () => {
    // 登出 / 会话过期：
    // 1) 先 abort 所有在飞 SSE（含 await 工具结果的回合），中断网络与计费；
    //    不走 cancelStream 的两段式优雅取消——那是用户主动停止的路径。
    // 2) 推进运行态代次，让已被 abort 的流迟到回调全部作废（见 runsEpoch）。
    // 3) 最后清空运行态。
    for (const run of Object.values(get().runs)) {
      run.abortController?.abort()
    }
    ++runsEpoch
    // 账号切换后这些按会话的记录不再有任何意义（另一个账号的会话 id 可能复用）
    turnUserMessageIds.clear()
    runProjectPaths.clear()
    pendingGitCommits.clear()
    // 延迟导航的两个临时标记属于上一个账号的那次发送，一并作废。
    awaitingFirstNav.clear()
    set({ runs: {}, pendingFirstConversationId: null })
  },

  takePendingRunDuration: (conversationId) => {
    const ms = get().runs[conversationId]?.pendingRunDurationMs ?? null
    if (ms != null) {
      set((state) => withRun(state, conversationId, { pendingRunDurationMs: null }))
    }
    return ms
  },

  /**
   * 清空右栏选中项（切换会话时调用：选中项不再属于眼前这条路径）。
   * diff 视图同样属于「上一个会话的视图态」，一并归位 —— 否则切过去会停在
   * 一份空的文件变更面板上（变更数据随会话一起被清空）。
   * 待处理的定位请求同理：它的 runKey 属于上一个会话，留着只会误触发一次滚动。
   */
  clearInspectedStep: () =>
    set((state) => {
      if (state.previewView === 'diff') {
        return {
          inspectedStep: null,
          previewView: 'hub',
          previewOpen: false,
          previewExpanded: false,
          // diff 指定的轮次属于上一个会话，一并归位，否则切过去仍指向旧数据
          diffSummary: null,
          diffTurnKey: null,
        }
      }
      if (state.previewView === 'file') {
        // 文件预览是上一个会话目录里的磁盘内容：留着就会停在别人的文件上。
        // 面板本身不收起（用户可能马上又要点一个），只是退回总览。
        return {
          inspectedStep: null,
          previewView: 'hub',
          previewFile: null,
          diffSummary: null,
          diffTurnKey: null,
        }
      }
      return { inspectedStep: null, diffSummary: null, diffTurnKey: null }
    }),

  // ──────────────────────────────────────────────────────────────────────
  // inspectStep / setPreviewOpen / togglePreview —— 右栏步骤检视器
  // ──────────────────────────────────────────────────────────────────────
  inspectStep: (step) =>
    set({
      inspectedStep: step,
      // 没有选中项 = 关掉检视器。产物聚合列表已移除，检视器之上就是总览，
      // 所以这里直接回 hub，而不是留在 inspector 里渲染一份「空列表」。
      previewView: step ? 'inspector' : 'hub',
      ...(step ? { previewOpen: true } : {}),
    }),

  // 收起面板时一并退出展开态：只剩 40px 轨道时没有「铺满」这回事，
  // 否则下次点开右栏会立刻铺满整个主区域。
  setPreviewOpen: (open) =>
    set(open ? { previewOpen: true } : { previewOpen: false, previewExpanded: false }),

  openPlan: () =>
    set({
      previewView: 'plan',
      previewOpen: true,
      // 计划与「正在看哪一步」是两件事，进来就把检视器清掉，避免返回时跳回旧步骤。
      inspectedStep: null,
    }),

  openHub: () =>
    set({
      previewView: 'hub',
      previewOpen: true,
      inspectedStep: null,
    }),

  openFilePreview: (file) =>
    set({
      previewFile: file,
      previewView: 'file',
      previewOpen: true,
      inspectedStep: null,
    }),

  hydratePlan: (conversationId, steps) =>
    set((state) =>
      withRun(state, conversationId, {
        plan: steps && steps.length > 0 ? steps : null,
      })
    ),

  togglePreview: () =>
    set((state) =>
      state.previewOpen
        ? { previewOpen: false, previewExpanded: false }
        : { previewOpen: true }
    ),

  // 只切布局状态，不碰 previewWidth / localStorage。
  setPreviewExpanded: (expanded) => set({ previewExpanded: expanded }),

  setPreviewWidth: (width) => {
    if (width == null) {
      localStorage.removeItem(STORAGE_KEYS.PREVIEW_WIDTH)
    } else {
      localStorage.setItem(STORAGE_KEYS.PREVIEW_WIDTH, String(Math.round(width)))
    }
    set({ previewWidth: width })
  },

  setPreviewResizing: (resizing) => set({ previewResizing: resizing }),

  // ──────────────────────────────────────────────────────────────────────
  // openDiff —— 右栏文件变更 diff 视图（收起只折叠面板，视图态保留，
  // 再展开仍是同一份文件变更；切会话时由 clearInspectedStep 归位）
  // ──────────────────────────────────────────────────────────────────────
  openDiff: (summary, turnKey) =>
    set({
      previewView: 'diff',
      previewOpen: true,
      diffSummary: summary ?? null,
      diffTurnKey: turnKey ?? null,
    }),

  // closeDiff —— 返回总览：变更与产物现在是平级的两域，从变更退出来回到它们共同的上一层，
  // 而不是掉进产物列表（用户下一次想看的未必是产物）。
  // 轮次标识一并清空：否则关掉再打开别的卡片时，上一轮的高亮可能还留着。
  closeDiff: () => set({ previewView: 'hub', diffTurnKey: null }),
}))

/**
 * 订阅指定会话的运行态。无运行时返回模块级 `EMPTY_RUN` 常量 ——
 * 引用稳定，不会因为「每次新建空对象」把订阅者拖进无限重渲染。
 */
export function useRun(conversationId: number): ConversationRun {
  return useChatStore((s) => s.runs[conversationId] ?? EMPTY_RUN)
}

// ---------------------------------------------------------------------------
// 交互型工具接线（ask_user / update_plan）
// ---------------------------------------------------------------------------
//
// 放在 store 创建之后：监听器内部要 useChatStore.setState，模块初始化期 store 还没
// 定义完。这两个监听是全应用级的、不随组件挂载卸载 —— 否则用户切个页，一次正在
// 等待的提问就丢了，而工具那头还在挂起。

setAskUserListener((req) => {
  const { conversationId } = req
  if (typeof conversationId !== 'number') return
  useChatStore.setState((state) =>
    withRun(state, conversationId, { pendingAsk: req, status: 'awaiting_answer' })
  )
})

setPlanListener((steps, conversationId) => {
  if (typeof conversationId !== 'number') return
  useChatStore.setState((state) => withRun(state, conversationId, { plan: steps }))
})
