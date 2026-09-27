import { create, type StoreApi } from 'zustand'
import { streamMessage, type SSECallbacks } from '@/services/sse'
import { useConversationStore } from '@/stores/conversationStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import {
  cancelConversation,
  submitToolResult as apiSubmitToolResult,
  submitApproval as apiSubmitApproval,
  backtrack as apiBacktrack,
  getCheckpoints,
  getBranches,
  switchBranch as apiSwitchBranch,
} from '@/services/conversation'
import { executeTool } from '@/services/tools'
import type {
  SSEEvent,
  SendMessageRequest,
  ToolResultRequest,
  ApprovalRequest,
  ToolDefinition,
  ActiveFile,
  ToolExecutionResult,
  BacktrackRequest,
  Branch
} from '@shared/types'

export type StreamingStatus =
  | 'idle'
  | 'streaming'
  | 'awaiting_tool'
  | 'awaiting_approval'
  | 'error'
  /** 用户主动中断：终态，与 done 一样让流式气泡定格保留已产出的过程。 */
  | 'cancelled'
  | 'done'

export interface SendMessageOptions {
  mode?: string
  model?: string
  tools?: ToolDefinition[]
  projectPath?: string
  activeFiles?: ActiveFile[]
}

/** Outcome of a locally-executed tool call, keyed by toolCallId. */
export interface ToolExecOutcome {
  content: string
  success: boolean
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
  | { kind: 'tool'; name: string; success: boolean; summary?: string }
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
  status: 'queued' | 'running' | 'done' | 'error'
  summary?: string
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
  status: 'pending' | 'executing' | 'success' | 'error'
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
 * 重试留下的「另一条分支」提示。
 *
 * 重试走的是非破坏性回溯：后端把 HEAD 移回本轮用户消息、开一条新分支续写，
 * 原来那条失败的回合就此变成兄弟分支 —— 数据没丢，但界面只渲染 HEAD 路径，
 * 于是它凭空消失，用户既看不到失败过程，也无从确认到底有没有落库。
 * 这里记住两侧分支，在用户消息原位挂一条提示，允许来回切看。
 */
export interface RetryNotice {
  conversationId: number
  /** 被重试的那条用户消息 id：提示条插在它所在回合之后（原失败回合的位置）。 */
  userMessageId: number
  /** 重试前 HEAD 所在分支 —— 失败回合的家；null = 主线。 */
  failedBranchId: number | null
  failedBranchLabel: string
  /**
   * 重试结果所在分支：流结束后回查分支列表才拿得到，未知时为 undefined
   * （null 是合法值「主线」，不能拿它当未知）。
   */
  retryBranchId?: number | null
  retryBranchLabel?: string
  /** 当前 HEAD 属于哪一侧，决定提示条文案与按钮指向。 */
  viewing: 'retry' | 'failed'
}

export interface ChatState {
  // ── Current streaming state ──────────────────────────────────────────
  isStreaming: boolean
  streamingContent: string
  /** Ordered thinking/tool steps as they arrive (single agent turn). */
  streamingSteps: StreamStep[]
  /** Executed results of tool calls, keyed by toolCallId (for in-card display). */
  streamingToolResults: Record<string, ToolExecOutcome>
  /** 子代理运行时节点，按 agentInstanceId 扁平存储（供嵌套执行树渲染）。 */
  agentMap: Record<string, AgentRuntimeNode>
  streamingStatus: StreamingStatus
  /** Error message when streamingStatus === 'error' */
  error: string | null
  /** 本轮任务开始时间戳，用于「用时 X 秒」计时；非流式时为 null。 */
  runStartedAt: number | null
  /** 本轮耗时（毫秒），待会话刷新拿到消息 id 后写入存储再清空。 */
  pendingRunDurationMs: number | null

  // ── Pending approval (waiting for user decision) ─────────────────────
  pendingApproval: SSEEvent | null
  /** 审批超时被后端自动拒绝（agent_approval_expired）：原位提示，不再静默消失。 */
  approvalExpired: boolean

  // ── Abort controller for cancellation ────────────────────────────────
  abortController: AbortController | null

  // ── Right-pane step inspector (G8) ───────────────────────────────────
  /** 右栏检视器跟随的步骤；null = 未选中，右栏回落为产物汇总。 */
  inspectedStep: InspectedStep | null
  /** 右栏是否展开。点击步骤时会自动展开，避免「点了没反应」。 */
  previewOpen: boolean

  // ── Actions ──────────────────────────────────────────────────────────
  sendMessage: (
    conversationId: number,
    content: string,
    options?: SendMessageOptions
  ) => Promise<void>

  /**
   * 回溯到指定检查点并流式续写。与 sendMessage 复用同一套 SSE 回调（正文 /
   * 思考 / 工具卡片 / 审批 / 子代理实时渲染），但不追加乐观用户消息。
   * 返回的 Promise 与 sendMessage 一样在「流结束」时 resolve。
   */
  backtrackStream: (
    conversationId: number,
    checkpointId: number,
    options?: { tools?: ToolDefinition[]; mode?: string }
  ) => Promise<void>

  cancelStream: (conversationId: number) => Promise<void>

  /** 中断后「继续」：以一条「继续」用户消息接着生成。 */
  continueLastTurn: (conversationId: number) => Promise<void>

  /** 出错后「重试」：回溯到本轮用户消息的检查点重新生成（非破坏性）。 */
  retryLastTurn: (conversationId: number) => Promise<void>

  /** 重试后留下的分支提示（失败回合被换成兄弟分支）；null = 没有。见 RetryNotice。 */
  retryNotice: RetryNotice | null

  /** 在「重试结果」与「原失败回合」两侧分支间来回切看（纯 HEAD 切换，不删数据）。 */
  toggleRetryBranch: () => Promise<void>

  /** 收起分支提示。 */
  dismissRetryNotice: () => void

  submitToolResult: (
    conversationId: number,
    toolCallId: string,
    success: boolean,
    data?: unknown
  ) => Promise<void>

  submitApproval: (
    conversationId: number,
    toolCallId: string,
    approved: boolean,
    data?: string
  ) => Promise<void>

  /** Reset all streaming-related fields to their initial values. */
  resetStreaming: () => void

  /**
   * 选中右栏检视器跟随的步骤（null = 回到产物汇总）。
   * 顺带展开右栏：用户点了步骤却看不到变化，是最坏的一种反馈。
   */
  inspectStep: (step: InspectedStep | null) => void

  setPreviewOpen: (open: boolean) => void
  togglePreview: () => void
}

// ──────────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────────

/**
 * Parse the `arguments` field from an SSEEvent.  The field may be a JSON
 * string or an already-parsed object (depending on the backend); fall back
 * to the raw value otherwise.
 */
function parseToolArguments(raw?: string | Record<string, unknown>): unknown {
  if (!raw) return {}
  if (typeof raw === 'object') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/**
 * Convert a ToolExecutionResult (or thrown error) into the data payload that
 * should be sent back to the backend via submitToolResult.
 */
function buildToolResultData(
  success: boolean,
  result: ToolExecutionResult | undefined,
  caughtError: unknown
): unknown {
  if (success && result) {
    return result.data
  }
  if (caughtError instanceof Error) return caughtError.message
  if (typeof caughtError === 'string') return caughtError
  if (result?.error) return result.error
  return 'Tool execution failed'
}

// ──────────────────────────────────────────────────────────────────────────
// Reusable SSE callback factory
//
// sendMessage 与 backtrackStream 共用同一套流式渲染回调：正文 / 思考 / 工具卡片
// （含前端真实执行）/ 审批 / 子代理 scoped 事件。抽取为工厂以便两处复用，
// 行为与原先 sendMessage 内联实现保持一致。
// ──────────────────────────────────────────────────────────────────────────

function createStreamCallbacks(
  conversationId: number,
  set: StoreApi<ChatState>['setState'],
  get: StoreApi<ChatState>['getState']
): SSECallbacks {
  return {
    onContent: (chunk: string) => {
      set((state) => {
        const steps = [...state.streamingSteps]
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
        return { streamingSteps: steps }
      })
    },

    onReasoning: (chunk: string) => {
      set((state) => {
        const steps = [...state.streamingSteps]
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
        return { streamingSteps: steps }
      })
    },

    onToolCalls: async (event: SSEEvent) => {
      set((state) => ({
        streamingSteps: [...state.streamingSteps, { kind: 'tool', event }],
        streamingStatus: 'awaiting_tool',
      }))

      if (!event.toolCallId || !event.toolName) return

      let success = false
      let result: ToolExecutionResult | undefined
      let caughtError: unknown = null

      try {
        const args = parseToolArguments(event.arguments)
        const execResult = await executeTool(
          event.toolName,
          args as Record<string, unknown>,
          conversationId
        )
        result = execResult
        success = execResult.success
      } catch (err) {
        caughtError = err
        success = false
      }

      const data = buildToolResultData(success, result, caughtError)

      // Record the outcome so the streaming card can show it in-place.
      set((state) => ({
        streamingToolResults: {
          ...state.streamingToolResults,
          [event.toolCallId as string]: {
            content:
              typeof data === 'string'
                ? data
                : JSON.stringify(data, null, 2),
            success,
          },
        },
      }))

      try {
        await get().submitToolResult(
          conversationId,
          event.toolCallId,
          success,
          data
        )
      } catch {
        const controller = get().abortController
        controller?.abort()
        set({
          isStreaming: false,
          streamingStatus: 'error',
          error: 'Failed to submit tool result to the server',
          abortController: null,
        })
      }
    },

    onApproval: (event: SSEEvent) => {
      set({
        pendingApproval: event,
        approvalExpired: false,
        streamingStatus: 'awaiting_approval',
      })
    },

    // 审批超时：后端已自动拒绝并推送 agent_approval_expired。
    // 关闭滞留的审批卡，但置 approvalExpired 让卡片原位转为「已超时自动拒绝」提示，
    // 否则用户点击后被静默吞掉、完全不知道发生过什么。
    onApprovalExpired: () => {
      set((state) => {
        if (!state.pendingApproval) return state
        return {
          pendingApproval: null,
          approvalExpired: true,
          // 只在回合仍然存活时恢复生成态：这条通知可能晚于 done / cancelled 到达，
          // 无条件写回会把已终结的回合复活成「生成中…」（详见 submitToolResult）。
          ...(state.isStreaming ? { streamingStatus: 'streaming' as const } : {}),
        }
      })
    },

    // ── 子代理 scoped 事件（agent_queued / agent_start / agent_content /
    //    agent_tool_result / agent_end），维护 agentMap 扁平节点，并在主管叙事序中
    //    插入 agent 标记 ──

    /**
     * 子代理已派发、但仍在等待并发槽位（后端在 acquire 之前发出）。
     *
     * 这里只登记「这个子代理存在」及其排队状态，**不**往叙事序里插标记 ——
     * 它在时间线上的位置由随后的 agent_start 决定，两处都插会产生重复标记。
     * 拿到槽位后 agent_start 会把状态改成 running。
     */
    onAgentQueued: (event: SSEEvent) => {
      const instanceId = event.agentInstanceId
      if (!instanceId) return
      set((state) => {
        const existing = state.agentMap[instanceId]
        if (existing) return state
        const node: AgentRuntimeNode = {
          instanceId,
          parentId: event.agentParentId ?? null,
          path: event.agentPath ?? instanceId,
          agentId: event.agentId ?? instanceId,
          agentName: event.agentName ?? event.agentId ?? instanceId,
          agentAvatar: event.agentAvatar,
          status: 'queued',
          steps: [],
        }
        return { agentMap: { ...state.agentMap, [instanceId]: node } }
      })
    },

    onAgentStart: (event: SSEEvent) => {
      const instanceId = event.agentInstanceId
      if (!instanceId) return
      const parentId = event.agentParentId ?? null
      const node: AgentRuntimeNode = {
        instanceId,
        parentId,
        path: event.agentPath ?? instanceId,
        agentId: event.agentId ?? instanceId,
        agentName: event.agentName ?? event.agentId ?? instanceId,
        agentAvatar: event.agentAvatar,
        status: 'running',
        steps: [],
      }
      set((state) => {
        let agentMap = { ...state.agentMap, [instanceId]: node }
        let streamingSteps = state.streamingSteps
        if (parentId) {
          // 内嵌子代理：把标记挂到父级节点的步进里，由父卡片递归渲染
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
          // 顶层子代理：标记出现在主管（全局）叙事序中
          streamingSteps = [...state.streamingSteps, { kind: 'agent', instanceId }]
        }
        return { agentMap, streamingSteps }
      })
    },

    onAgentContent: (event: SSEEvent) => {
      const instanceId = event.agentInstanceId
      const content = event.content ?? ''
      if (!instanceId || !content) return
      set((state) => {
        const node = state.agentMap[instanceId]
        if (!node) return state
        const steps = node.steps.length
          ? [...node.steps]
          : [{ kind: 'text', content: '' }] as AgentViewStep[]
        const last = steps[steps.length - 1]
        if (last.kind === 'text') {
          steps[steps.length - 1] = { kind: 'text', content: last.content + content }
        } else {
          steps.push({ kind: 'text', content })
        }
        return { agentMap: { ...state.agentMap, [instanceId]: { ...node, steps } } }
      })
    },

    onAgentReasoning: (event: SSEEvent) => {
      const instanceId = event.agentInstanceId
      const content = event.content ?? ''
      if (!instanceId || !content) return
      set((state) => {
        const node = state.agentMap[instanceId]
        if (!node) return state
        const steps = node.steps.length
          ? [...node.steps]
          : [{ kind: 'thinking', content: '' }] as AgentViewStep[]
        const last = steps[steps.length - 1]
        if (last.kind === 'thinking') {
          steps[steps.length - 1] = { kind: 'thinking', content: last.content + content }
        } else {
          steps.push({ kind: 'thinking', content })
        }
        return { agentMap: { ...state.agentMap, [instanceId]: { ...node, steps } } }
      })
    },

    onAgentToolResult: (event: SSEEvent) => {
      const instanceId = event.agentInstanceId
      if (!instanceId) return
      set((state) => {
        const node = state.agentMap[instanceId]
        if (!node) return state
        const steps: AgentViewStep[] = [
          ...node.steps,
          {
            kind: 'tool',
            name: event.toolName ?? 'tool',
            success: Boolean(event.success),
            summary: event.summary,
          },
        ]
        return {
          agentMap: {
            ...state.agentMap,
            [instanceId]: { ...node, steps },
          },
        }
      })
    },

    // 子代理前端工具真实执行（阶段2）：带 agentPath 的 tool_calls 除渲染卡片外，
    // 执行本机工具并提交结果。复用主管的 submitToolResult（后端按 toolCallId 定位子代理，
    // 提交 body 无需 agentPath）。不改变全局 streamingStatus。
    onAgentToolExecute: async (event: SSEEvent) => {
      if (!event.toolCallId || !event.toolName) return

      let success = false
      let result: ToolExecutionResult | undefined
      let caughtError: unknown = null

      try {
        const args = parseToolArguments(event.arguments)
        const execResult = await executeTool(
          event.toolName,
          args as Record<string, unknown>,
          conversationId
        )
        result = execResult
        success = execResult.success
      } catch (err) {
        caughtError = err
        success = false
      }

      const data = buildToolResultData(success, result, caughtError)

      try {
        await get().submitToolResult(
          conversationId,
          event.toolCallId,
          success,
          data
        )
      } catch {
        // 子代理工具结果提交失败：不打断流，仅静默（卡片由 onAgentToolResult 已有记录）
      }
    },

    onAgentEnd: (event: SSEEvent) => {
      const instanceId = event.agentInstanceId
      if (!instanceId) return
      set((state) => {
        const node = state.agentMap[instanceId]
        if (!node) return state
        return {
          agentMap: {
            ...state.agentMap,
            [instanceId]: { ...node, status: 'done', summary: event.summary },
          },
        }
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
        const node = state.agentMap[instanceId]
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
            ...state.agentMap,
            [instanceId]: errNode,
          }
          let streamingSteps = state.streamingSteps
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
            streamingSteps = [...state.streamingSteps, { kind: 'agent', instanceId }]
          }
          return { agentMap, streamingSteps }
        }
        return {
          agentMap: {
            ...state.agentMap,
            [instanceId]: { ...node, status: 'error', summary: msg, steps: [...node.steps, failStep] },
          },
        }
      })
    },

    onDone: () => {
      set((state) => ({
        isStreaming: false,
        streamingStatus: 'done',
        abortController: null,
        // 计时收尾：耗时先暂存，待会话刷新拿到该轮最后一条 assistant 的 id 再落存储
        runStartedAt: null,
        pendingRunDurationMs: state.runStartedAt ? Date.now() - state.runStartedAt : null,
      }))
      window.dispatchEvent(new CustomEvent('chat:message-complete'))
    },

    onError: (message: string) => {
      set({
        isStreaming: false,
        streamingStatus: 'error',
        error: message,
        abortController: null,
        // 连接断了，后端侧那张未决的授权卡永远不会再有结果：必须一并收起，
        // 否则「出错了」和一张永远等不到的「等待中」卡片会同时挂在对话末尾。
        pendingApproval: null,
      })
    },
  }
}

export const useChatStore = create<ChatState>((set, get) => ({
  // ── Initial state ─────────────────────────────────────────────────────
  isStreaming: false,
  streamingContent: '',
  streamingSteps: [],
  streamingToolResults: {},
  agentMap: {},
  streamingStatus: 'idle',
  error: null,
  runStartedAt: null,
  pendingRunDurationMs: null,
  pendingApproval: null,
  approvalExpired: false,
  retryNotice: null,
  abortController: null,
  inspectedStep: null,
  previewOpen: true,

  // ──────────────────────────────────────────────────────────────────────
  // sendMessage
  // ──────────────────────────────────────────────────────────────────────
  sendMessage: async (conversationId, content, options) => {
    // 1. Reset streaming state for the new message
    const abortController = new AbortController()
    set({
      isStreaming: true,
      streamingContent: '',
      streamingSteps: [],
      streamingToolResults: {},
      agentMap: {},
      pendingApproval: null,
      approvalExpired: false,
      streamingStatus: 'streaming',
      error: null,
      abortController,
      runStartedAt: Date.now(),
      pendingRunDurationMs: null,
    })

    // 1b. Optimistically show the user message immediately
    useConversationStore
      .getState()
      .appendLocalUserMessage({
        id: -Date.now(),
        role: 'user',
        content,
        status: 'complete',
        createTime: new Date().toISOString(),
      })

    // 2. Build the request body
    const body: SendMessageRequest = {
      content,
      mode: options?.mode,
      model: options?.model,
      tools: options?.tools,
      projectPath: options?.projectPath,
      sandboxLevel: useWorkspaceStore.getState().sandboxLevel,
      activeFiles: options?.activeFiles,
    }

    // 3. Build SSE callbacks via the shared factory (sendMessage / backtrackStream 共用)
    const callbacks = createStreamCallbacks(conversationId, set, get)

    // 4. Start the SSE stream
    try {
      await streamMessage(
        conversationId,
        body,
        callbacks,
        abortController.signal
      )
    } catch (error) {
      // If the stream throws without having called onError/onDone
      const state = get()
      if (state.streamingStatus !== 'done' && state.streamingStatus !== 'error') {
        const message =
          error instanceof Error ? error.message : 'Stream connection failed'
        set({
          isStreaming: false,
          streamingStatus: 'error',
          error: message,
          abortController: null,
        })
      }
    } finally {
      // Ensure abortController is cleared even if an unexpected error slips through
      if (get().abortController === abortController) {
        set({ abortController: null })
      }
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // backtrackStream
  //
  // 回溯到指定检查点并流式续写。与 sendMessage 完全一致地重置流式状态、
  // 复用同一套 SSE 回调实时渲染；区别仅在于不追加乐观用户消息（用户消息在
  // 回溯点之前已存在），并改调 backtrack 接口。流结束由 chat:message-complete
  // 统一触发消息与检查点刷新。
  // ──────────────────────────────────────────────────────────────────────
  backtrackStream: async (conversationId, checkpointId, options) => {
    // 1. Reset streaming state (same as sendMessage, minus the optimistic user message)
    const abortController = new AbortController()
    set({
      isStreaming: true,
      streamingContent: '',
      streamingSteps: [],
      streamingToolResults: {},
      agentMap: {},
      pendingApproval: null,
      approvalExpired: false,
      streamingStatus: 'streaming',
      error: null,
      abortController,
      runStartedAt: Date.now(),
      pendingRunDurationMs: null,
    })

    // 2. Build the request body
    const body: BacktrackRequest = {
      checkpointId,
      tools: options?.tools,
      mode: options?.mode,
      sandboxLevel: useWorkspaceStore.getState().sandboxLevel,
    }

    // 3. Build SSE callbacks via the shared factory
    const callbacks = createStreamCallbacks(conversationId, set, get)

    // 4. Start the SSE stream
    try {
      await apiBacktrack(conversationId, body, callbacks, abortController.signal)
    } catch (error) {
      // If the stream throws without having called onError/onDone
      const state = get()
      if (state.streamingStatus !== 'done' && state.streamingStatus !== 'error') {
        const message =
          error instanceof Error ? error.message : 'Stream connection failed'
        set({
          isStreaming: false,
          streamingStatus: 'error',
          error: message,
          abortController: null,
        })
      }
    } finally {
      // Ensure abortController is cleared even if an unexpected error slips through
      if (get().abortController === abortController) {
        set({ abortController: null })
      }
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // cancelStream
  // ──────────────────────────────────────────────────────────────────────
  cancelStream: async (conversationId) => {
    const { abortController, runStartedAt } = get()

    // Abort the SSE connection client-side
    abortController?.abort()

    // Cancel on the server side (best-effort)
    try {
      await cancelConversation(conversationId)
    } catch {
      // Ignore — the abort already breaks the client-side stream
    }

    // 与 onDone 同一套终态策略：置为 'cancelled' 而非 'idle' 让流式气泡定格。
    // 归 idle 会把 liveTurnActive 变 false、气泡整体消失；而后端虽已把半成品以
    // interrupted 落库，前端此刻尚未刷新，于是整轮内容在界面上凭空消失。
    // 刻意不清 streamingSteps / streamingToolResults / agentMap：中断前的执行过程
    // 必须留在界面上。已落库的 interrupted 副本继续被 liveTurnActive 遮蔽，不重复渲染。
    set({
      isStreaming: false,
      streamingStatus: 'cancelled',
      abortController: null,
      pendingApproval: null,
      runStartedAt: null,
      pendingRunDurationMs: runStartedAt ? Date.now() - runStartedAt : null,
    })

    // 拉取已落库的 interrupted 消息、检查点与文件变更，并记录本轮耗时。
    window.dispatchEvent(new CustomEvent('chat:message-complete'))
  },

  // ──────────────────────────────────────────────────────────────────────
  // continueLastTurn / retryLastTurn —— 中断与失败后的行内恢复入口
  // ──────────────────────────────────────────────────────────────────────

  /**
   * 中断后「继续」：把「继续」作为一条正常用户消息发出。
   * 中断的半成品已在上一轮上下文里，模型会自然接着写。过程对用户透明
   * （消息出现在对话流中，可编辑撤回），且不依赖任何后端新接口。
   *
   * 走的是 sendMessage，所以必须自己带上 projectPath：后端 system prompt 的工作目录
   * 注入取的是请求里的 projectPath，绕开 ChatInput 时这条链不能断。
   */
  continueLastTurn: async (conversationId) => {
    const projectPath = await useWorkspaceStore
      .getState()
      .ensureSessionWorkspace(conversationId)
    const ws = useWorkspaceStore.getState()
    await get().sendMessage(conversationId, '继续', {
      mode: ws.currentSystemCode,
      model: ws.selectedModel,
      tools: ws.getToolsForCurrentSystem(),
      projectPath,
    })
  },

  /**
   * 出错后「重试」：回溯到本轮用户消息对应的检查点重新生成。
   *
   * 后端没有 regenerate 接口，但未完成的一轮会以 interrupted 落库，且存在
   * user_message 类型的检查点。backtrack 是既有的非破坏性回溯：把 HEAD 移回该
   * 用户消息、开一条新分支继续生成，原对话完整保留——因此重试不会重复追加用户消息。
   *
   * 必须先 refreshCurrentMessages：出错时列表里那条用户消息可能还是负 id 的乐观
   * 副本，只有刷新后才拿得到真实 messageId 去匹配检查点。
   */
  retryLastTurn: async (conversationId) => {
    await useConversationStore.getState().refreshCurrentMessages()

    const messages =
      useConversationStore.getState().currentConversation?.messages ?? []
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')
    if (!lastUser || lastUser.id <= 0) {
      throw new Error('找不到可重试的用户消息')
    }

    const checkpoints = await getCheckpoints(conversationId)
    const target = [...checkpoints]
      .reverse()
      .find(
        (cp) =>
          cp.checkpointType === 'user_message' &&
          cp.messageId === lastUser.id &&
          cp.recoverable !== false
      )
    if (!target) {
      throw new Error('本轮没有可回溯的检查点，无法重试')
    }

    // 重试前先记下 HEAD 所在分支：回溯会把 HEAD 移走，那条失败回合随即从界面上
    // 消失（数据仍在库里，只是落在兄弟分支上）。拿不到分支列表不阻断重试本身 ——
    // 顶多少一条提示，不能因为提示拿不到就不给重试。
    let failedBranch: Branch | null = null
    try {
      failedBranch = (await getBranches(conversationId)).find((b) => b.isActive) ?? null
    } catch {
      failedBranch = null
    }

    if (failedBranch) {
      set({
        retryNotice: {
          conversationId,
          userMessageId: lastUser.id,
          failedBranchId: failedBranch.branchId,
          failedBranchLabel: failedBranch.label,
          viewing: 'retry',
        },
      })
    }

    const ws = useWorkspaceStore.getState()
    await get().backtrackStream(conversationId, target.id, {
      mode: ws.currentSystemCode,
      tools: ws.getToolsForCurrentSystem(),
    })

    // 流结束后新分支已是 HEAD，回查分支列表补齐「重试结果」侧的 id 与名字，
    // 提示条才能在两侧之间来回切。仍拿不到就保持未知，按钮单向可用。
    if (!get().retryNotice) return
    try {
      const active = (await getBranches(conversationId)).find((b) => b.isActive)
      if (!active) return
      set((state) =>
        state.retryNotice
          ? {
              retryNotice: {
                ...state.retryNotice,
                retryBranchId: active.branchId,
                retryBranchLabel: active.label,
              },
            }
          : state
      )
    } catch {
      // 回查失败不影响重试结果本身，只是暂时回不去
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // toggleRetryBranch / dismissRetryNotice
  //
  // 纯 HEAD 切换：后端不生成、不增删消息、不改记忆，只移动活动叶并重建缓存前缀。
  // 切走之后当前会话的流式回合（属于另一分支）必须整体丢弃，否则定格的重试结果
  // 会盖在刚切回来的失败回合上面 —— 这正是「重试后失败回合消失」的翻版。
  // ──────────────────────────────────────────────────────────────────────
  toggleRetryBranch: async () => {
    const notice = get().retryNotice
    // 流式期间不切：生成中的回合会被连根拔掉，用户看到的是半截内容凭空换血
    if (!notice || get().isStreaming) return

    const toFailed = notice.viewing === 'retry'
    if (!toFailed && notice.retryBranchId === undefined) return
    const targetBranchId = toFailed ? notice.failedBranchId : notice.retryBranchId ?? null

    await apiSwitchBranch(notice.conversationId, targetBranchId)

    get().resetStreaming()
    set((state) => ({
      retryNotice: state.retryNotice
        ? { ...state.retryNotice, viewing: toFailed ? 'failed' : 'retry' }
        : null,
    }))

    const conv = useConversationStore.getState()
    await conv.refreshCurrentMessages()
    await conv.loadCheckpoints(notice.conversationId)
    // 文件变更汇总同样绑定在刚才那条分支的任务上，切走后要重新拉
    void conv.loadFileChanges(notice.conversationId)
  },

  dismissRetryNotice: () => set({ retryNotice: null }),

  // ──────────────────────────────────────────────────────────────────────
  // submitToolResult
  // ──────────────────────────────────────────────────────────────────────
  submitToolResult: async (conversationId, toolCallId, success, data) => {
    const req: ToolResultRequest = {
      toolCallId,
      success,
    }

    if (success) {
      req.data = data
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
      set((state) => (state.isStreaming ? { streamingStatus: 'streaming' } : state))
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // submitApproval
  // ──────────────────────────────────────────────────────────────────────
  submitApproval: async (conversationId, toolCallId, approved, data) => {
    const req: ApprovalRequest = {
      toolCallId,
      approved,
      data,
    }

    await apiSubmitApproval(conversationId, req)
    // 仅在提交成功后收起卡片：失败时保留入口让用户重试，
    // 否则后端仍在等待而前端已无任何可操作入口。
    // 状态写回同样受「回合存活」约束（详见 submitToolResult）。
    set((state) => ({
      pendingApproval: null,
      approvalExpired: false,
      ...(state.isStreaming ? { streamingStatus: 'streaming' as const } : {}),
    }))
  },

  // ──────────────────────────────────────────────────────────────────────
  // resetStreaming
  // ──────────────────────────────────────────────────────────────────────
  resetStreaming: () => {
    set({
      isStreaming: false,
      streamingContent: '',
      streamingSteps: [],
      streamingToolResults: {},
      agentMap: {},
      pendingApproval: null,
      approvalExpired: false,
      streamingStatus: 'idle',
      error: null,
      abortController: null,
      // 切会话 / 切分支都意味着「选中的步骤不再属于眼前这条路径」，必须一并丢弃。
      inspectedStep: null,
      // 分支提示同理：属于上一个会话或另一条分支（切分支时会重新写入新的那份）。
      retryNotice: null,
    })
  },

  // ──────────────────────────────────────────────────────────────────────
  // inspectStep / setPreviewOpen / togglePreview —— 右栏步骤检视器
  // ──────────────────────────────────────────────────────────────────────
  inspectStep: (step) =>
    set({ inspectedStep: step, ...(step ? { previewOpen: true } : {}) }),

  setPreviewOpen: (open) => set({ previewOpen: open }),

  togglePreview: () => set((state) => ({ previewOpen: !state.previewOpen })),
}))
