import { create } from 'zustand'
import { streamMessage, type SSECallbacks } from '@/services/sse'
import { useConversationStore } from '@/stores/conversationStore'
import { cancelConversation, submitToolResult as apiSubmitToolResult, submitApproval as apiSubmitApproval } from '@/services/conversation'
import { executeTool } from '@/services/tools'
import type {
  SSEEvent,
  SendMessageRequest,
  ToolResultRequest,
  ApprovalRequest,
  ToolDefinition,
  ActiveFile,
  ToolExecutionResult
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
 */
export type StreamStep =
  | { kind: 'thinking'; content: string }
  | { kind: 'tool'; event: SSEEvent }
  | { kind: 'text'; content: string }

export interface ChatState {
  // ── Current streaming state ──────────────────────────────────────────
  isStreaming: boolean
  streamingContent: string
  /** Ordered thinking/tool steps as they arrive (single agent turn). */
  streamingSteps: StreamStep[]
  /** Executed results of tool calls, keyed by toolCallId (for in-card display). */
  streamingToolResults: Record<string, ToolExecOutcome>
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

export const useChatStore = create<ChatState>((set, get) => ({
  // ── Initial state ─────────────────────────────────────────────────────
  isStreaming: false,
  streamingContent: '',
  streamingSteps: [],
  streamingToolResults: {},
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
      activeFiles: options?.activeFiles,
    }

    // 3. Define SSE callbacks
    const callbacks: SSECallbacks = {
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
      pendingToolCalls: [],
      pendingApproval: null,
      streamingStatus: 'idle',
      error: null,
      abortController: null,
    })
  },
}))
