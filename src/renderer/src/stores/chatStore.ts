import { create, type StoreApi } from 'zustand'
import { streamMessage, type SSECallbacks } from '@/services/sse'
import { useConversationStore } from '@/stores/conversationStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import {
  cancelConversation,
  submitToolResult as apiSubmitToolResult,
  submitApproval as apiSubmitApproval,
  backtrack as apiBacktrack,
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
  BacktrackRequest
} from '@shared/types'

export type StreamingStatus =
  | 'idle'
  | 'streaming'
  | 'awaiting_tool'
  | 'awaiting_approval'
  | 'error'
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
 * `agent` 标记子代理卡片在叙事序中的位置（角色由 agentMap[path] 提供）。
 */
export type StreamStep =
  | { kind: 'thinking'; content: string }
  | { kind: 'tool'; event: SSEEvent }
  | { kind: 'text'; content: string }
  | { kind: 'agent'; path: string }

/**
 * 单个子代理节点内部的一条执行记录。
 * 除思考 / 工具结果 / 正文外，还可嵌套一条子代理标记（`agent`），
 * 指向 agentMap[path] 中的下级节点，用于渲染嵌套执行树。
 */
export type AgentViewStep =
  | { kind: 'thinking'; content: string }
  | { kind: 'tool'; name: string; success: boolean; summary?: string }
  | { kind: 'text'; content: string }
  | { kind: 'agent'; path: string }

/** 一次子代理执行的可变运行时节点，按 agentPath 扁平存储，渲染时重建树。 */
export interface AgentRuntimeNode {
  /** 完整层级路径，如 "writer"、"writer > researcher"。 */
  path: string
  agentId: string
  agentName: string
  agentAvatar?: string
  status: 'running' | 'done' | 'error'
  summary?: string
  steps: AgentViewStep[]
}

export interface ChatState {
  // ── Current streaming state ──────────────────────────────────────────
  isStreaming: boolean
  streamingContent: string
  /** Ordered thinking/tool steps as they arrive (single agent turn). */
  streamingSteps: StreamStep[]
  /** Executed results of tool calls, keyed by toolCallId (for in-card display). */
  streamingToolResults: Record<string, ToolExecOutcome>
  /** 子代理运行时节点，按 agentPath 扁平存储（供嵌套执行树渲染）。 */
  agentMap: Record<string, AgentRuntimeNode>
  streamingStatus: StreamingStatus
  /** Error message when streamingStatus === 'error' */
  error: string | null

  // ── Pending tool calls (waiting for local execution) ──────────────────
  pendingToolCalls: SSEEvent[]

  // ── Pending approval (waiting for user decision) ─────────────────────
  pendingApproval: SSEEvent | null

  // ── Abort controller for cancellation ────────────────────────────────
  abortController: AbortController | null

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

/** agentPath 分隔符（与后端 childScope 拼接一致）。 */
const AGENT_PATH_SEP = ' > '

/**
 * 从完整的 agentPath 拆分出直属父级路径与末端 code。
 * 如 "writer > researcher" → { parent: "writer", code: "researcher" };
 * 顶层 "writer" → { parent: null, code: "writer" }。
 */
function splitAgentPath(path: string): { parent: string | null; code: string } {
  const idx = path.lastIndexOf(AGENT_PATH_SEP)
  if (idx === -1) return { parent: null, code: path }
  return { parent: path.slice(0, idx), code: path.slice(idx + AGENT_PATH_SEP.length) }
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
        pendingToolCalls: [...state.pendingToolCalls, event],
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
          args as Record<string, unknown>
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
        streamingStatus: 'awaiting_approval',
      })
    },

    // 审批超时：后端已自动拒绝并推送 agent_approval_expired。
    // 关闭滞留的审批弹窗，避免点击后无任何响应。
    onApprovalExpired: () => {
      set((state) => {
        if (!state.pendingApproval) return state
        return {
          pendingApproval: null,
          streamingStatus: 'streaming',
        }
      })
    },

    // ── 子代理 scoped 事件（agent_start / agent_content / agent_tool_result
    //    / agent_end），维护 agentMap 扁平节点，并在主管叙事序中插入 agent 标记 ──

    onAgentStart: (event: SSEEvent) => {
      const path = event.agentPath
      if (!path) return
      const { parent } = splitAgentPath(path)
      const node: AgentRuntimeNode = {
        path,
        agentId: event.agentId ?? path,
        agentName: event.agentName ?? event.agentId ?? path,
        agentAvatar: event.agentAvatar,
        status: 'running',
        steps: [],
      }
      set((state) => {
        let agentMap = { ...state.agentMap, [path]: node }
        let streamingSteps = state.streamingSteps
        if (parent) {
          // 内嵌子代理：把标记挂到父级节点的步进里，由父卡片递归渲染
          const parentNode = agentMap[parent]
          if (parentNode) {
            agentMap = {
              ...agentMap,
              [parent]: {
                ...parentNode,
                steps: [...parentNode.steps, { kind: 'agent', path }],
              },
            }
          }
        } else {
          // 顶层子代理：标记出现在主管（全局）叙事序中
          streamingSteps = [...state.streamingSteps, { kind: 'agent', path }]
        }
        return { agentMap, streamingSteps }
      })
    },

    onAgentContent: (event: SSEEvent) => {
      const path = event.agentPath
      const content = event.content ?? ''
      if (!path || !content) return
      set((state) => {
        const node = state.agentMap[path]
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
        return { agentMap: { ...state.agentMap, [path]: { ...node, steps } } }
      })
    },

    onAgentReasoning: (event: SSEEvent) => {
      const path = event.agentPath
      const content = event.content ?? ''
      if (!path || !content) return
      set((state) => {
        const node = state.agentMap[path]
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
        return { agentMap: { ...state.agentMap, [path]: { ...node, steps } } }
      })
    },

    onAgentToolResult: (event: SSEEvent) => {
      const path = event.agentPath
      if (!path) return
      set((state) => {
        const node = state.agentMap[path]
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
            [path]: { ...node, steps },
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
          args as Record<string, unknown>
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
      const path = event.agentPath
      if (!path) return
      set((state) => {
        const node = state.agentMap[path]
        if (!node) return state
        return {
          agentMap: {
            ...state.agentMap,
            [path]: { ...node, status: 'done', summary: event.summary },
          },
        }
      })
    },

    onAgentError: (event: SSEEvent) => {
      // sub_agent_error 不带 agentPath，仅带 agentId（等于顶层 agentPath）。
      const path = event.agentPath ?? event.agentId
      if (!path) return
      const msg = event.message ?? '子代理执行失败'
      const failStep: AgentViewStep = { kind: 'text', content: `[出错] ${msg}` }
      set((state) => {
        const node = state.agentMap[path]
        if (!node) {
          // agent_start 之前的派发失败：垫一个错误节点，并标注在主管叙事序中
          const { parent } = splitAgentPath(path)
          const errNode: AgentRuntimeNode = {
            path,
            agentId: event.agentId ?? path,
            agentName: event.agentName ?? event.agentId ?? path,
            agentAvatar: event.agentAvatar,
            status: 'error',
            summary: msg,
            steps: [failStep],
          }
          let agentMap: Record<string, AgentRuntimeNode> = {
            ...state.agentMap,
            [path]: errNode,
          }
          let streamingSteps = state.streamingSteps
          if (parent) {
            const parentNode = agentMap[parent]
            if (parentNode) {
              agentMap = {
                ...agentMap,
                [parent]: {
                  ...parentNode,
                  steps: [...parentNode.steps, { kind: 'agent', path }],
                },
              }
            }
          } else {
            streamingSteps = [...state.streamingSteps, { kind: 'agent', path }]
          }
          return { agentMap, streamingSteps }
        }
        return {
          agentMap: {
            ...state.agentMap,
            [path]: { ...node, status: 'error', summary: msg, steps: [...node.steps, failStep] },
          },
        }
      })
    },

    onDone: () => {
      set({
        isStreaming: false,
        streamingStatus: 'done',
        abortController: null,
      })
      window.dispatchEvent(new CustomEvent('chat:message-complete'))
    },

    onError: (message: string) => {
      set({
        isStreaming: false,
        streamingStatus: 'error',
        error: message,
        abortController: null,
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
  pendingToolCalls: [],
  pendingApproval: null,
  abortController: null,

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
      pendingToolCalls: [],
      pendingApproval: null,
      streamingStatus: 'streaming',
      error: null,
      abortController,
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
      pendingToolCalls: [],
      pendingApproval: null,
      streamingStatus: 'streaming',
      error: null,
      abortController,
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
    const { abortController } = get()

    // Abort the SSE connection client-side
    abortController?.abort()

    // Cancel on the server side (best-effort)
    try {
      await cancelConversation(conversationId)
    } catch {
      // Ignore — the abort already breaks the client-side stream
    }

    set({
      isStreaming: false,
      streamingStatus: 'idle',
      abortController: null,
      pendingToolCalls: [],
      pendingApproval: null,
      streamingToolResults: {},
    })
  },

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
      // Remove from pending list and resume streaming status regardless
      set((state) => ({
        pendingToolCalls: state.pendingToolCalls.filter(
          (tc) => tc.toolCallId !== toolCallId
        ),
        streamingStatus: 'streaming',
      }))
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

    try {
      await apiSubmitApproval(conversationId, req)
    } finally {
      set({
        pendingApproval: null,
        streamingStatus: 'streaming',
      })
    }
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
      pendingToolCalls: [],
      pendingApproval: null,
      streamingStatus: 'idle',
      error: null,
      abortController: null,
    })
  },
}))
