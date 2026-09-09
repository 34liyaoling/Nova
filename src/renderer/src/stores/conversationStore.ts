import { create } from 'zustand'
import {
  getConversations,
  createConversation as apiCreateConversation,
  getConversationDetail,
  deleteConversation,
  getCheckpoints as apiGetCheckpoints,
  backtrack as apiBacktrack,
} from '@/services/conversation'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import type {
  Conversation,
  ConversationDetail,
  CreateConversationRequest,
  Checkpoint,
  BacktrackRequest,
  ToolDefinition,
  Message,
} from '@shared/types'
import { DEFAULTS } from '@/utils/constants'

export interface ConversationState {
  // ── Conversation list ─────────────────────────────────────────────────
  conversations: Conversation[]
  isLoadingList: boolean

  // ── Current conversation detail ───────────────────────────────────────
  currentConversation: ConversationDetail | null
  isLoadingDetail: boolean

  // ── Pagination for older messages ────────────────────────────────────
  isLoadingOlder: boolean
  hasOlder: boolean

  // ── Checkpoints ──────────────────────────────────────────────────────
  checkpoints: Checkpoint[]
  isLoadingCheckpoints: boolean

  // ── Actions ──────────────────────────────────────────────────────────
  loadConversations: () => Promise<void>
  createConversation: (req: CreateConversationRequest) => Promise<Conversation>
  /** 开始一个新会话：清空当前选中，回到空状态，真正创建延后到发送第一条消息 */
  startNewConversation: () => void
  selectConversation: (id: number) => Promise<void>
  loadOlderMessages: () => Promise<void>
  deleteConversation: (id: number) => Promise<void>

  // ── Checkpoint actions ───────────────────────────────────────────────
  loadCheckpoints: (conversationId: number) => Promise<void>
  backtrack: (
    conversationId: number,
    checkpointId: number,
    options?: { tools?: ToolDefinition[]; mode?: string }
  ) => Promise<void>

  // ── Refresh messages after streaming completes ───────────────────────
  refreshCurrentMessages: () => Promise<void>

  /** 乐观更新：发送时把用户消息立即追加到当前会话列表，等待后端落库后由 refresh 覆盖 */
  appendLocalUserMessage: (message: Message) => void
}

export const useConversationStore = create<ConversationState>((set, get) => ({
  // ── Initial state ────────────────────────────────────────────────────
  conversations: [],
  isLoadingList: false,
  currentConversation: null,
  isLoadingDetail: false,
  isLoadingOlder: false,
  hasOlder: false,
  checkpoints: [],
  isLoadingCheckpoints: false,

  // ──────────────────────────────────────────────────────────────────────
  // loadConversations
  // ──────────────────────────────────────────────────────────────────────
  loadConversations: async () => {
    set({ isLoadingList: true })
    try {
      // 按当前项目文件夹过滤：文件夹为空时返回全部（全局/最近）
      const projectPath =
        useWorkspaceStore.getState().projectPath ?? undefined
      const conversations = await getConversations(projectPath)
      // Dedup by id: stale/duplicate rows on the backend (e.g. reused empty
      // conversations) would otherwise render duplicate React keys.
      const deduped = Array.from(
        new Map(conversations.map((c) => [c.id, c])).values()
      )
      set({ conversations: deduped, isLoadingList: false })
    } catch {
      set({ isLoadingList: false })
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // createConversation
  // ──────────────────────────────────────────────────────────────────────
  createConversation: async (req) => {
    const conversation = await apiCreateConversation(req)
    // Prepend the new conversation so it appears at the top of the sidebar.
    // Dedup by id: the backend may reuse an already-listed empty conversation
    // (findEmptyByUserIdOrderByCreateTimeAsc), which would otherwise insert a
    // second copy of the same id and trigger duplicate React keys + stale picks.
    set((state) => ({
      conversations: [
        conversation,
        ...state.conversations.filter((c) => c.id !== conversation.id),
      ],
    }))
    return conversation
  },

  // ──────────────────────────────────────────────────────────────────────
  // startNewConversation
  //
  // Does NOT hit the backend. Clears the current selection so the UI shows
  // the empty (no-conversation) state. The conversation is actually created
  // later, when the user sends their first message (see ChatInput).
  // ──────────────────────────────────────────────────────────────────────
  startNewConversation: () => {
    set({ currentConversation: null, hasOlder: false })
  },

  // ──────────────────────────────────────────────────────────────────────
  // selectConversation
  //
  // Loads the most recent page of messages (page 1) for the given
  // conversation.  The backend returns `hasOlder` so we know whether to
  // show the "load more" control.
  // ──────────────────────────────────────────────────────────────────────
  selectConversation: async (id) => {
    set({ isLoadingDetail: true, currentConversation: null, hasOlder: false })
    try {
      const detail = await getConversationDetail(id, {
        pageSize: DEFAULTS.PAGE_SIZE,
      })
      set({
        currentConversation: detail,
        isLoadingDetail: false,
        hasOlder: detail.hasOlder,
      })
    } catch {
      // The conversation is missing on the backend (e.g. deleted but still
      // listed, or reused at a now-stale id). Drop it from the sidebar so we
      // stop repeating 404 detail loads instead of failing silently.
      set((state) => ({
        conversations: state.conversations.filter((c) => c.id !== id),
        isLoadingDetail: false,
      }))
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // loadOlderMessages
  //
  // Fetches the next page (older messages) and prepends them to the
  // current conversation's message list.
  // ──────────────────────────────────────────────────────────────────────
  loadOlderMessages: async () => {
    const current = get().currentConversation
    if (!current || get().isLoadingOlder || !get().hasOlder) return

    set({ isLoadingOlder: true })
    try {
      const earliestMessage = current.messages[0]
      const older = await getConversationDetail(current.id, {
        pageSize: current.pageSize || DEFAULTS.PAGE_SIZE,
        before: earliestMessage?.createTime,
      })

      set((state) => {
        if (!state.currentConversation) return state

        // Prepend older messages to the existing list
        const mergedMessages: Message[] = [
          ...older.messages,
          ...state.currentConversation.messages,
        ]

        return {
          currentConversation: {
            ...state.currentConversation,
            messages: mergedMessages,
            pageNum: older.pageNum,
            totalElements: older.totalElements,
            hasOlder: older.hasOlder,
            hasNewer: older.hasNewer,
          },
          hasOlder: older.hasOlder,
          isLoadingOlder: false,
        }
      })
    } catch {
      set({ isLoadingOlder: false })
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // deleteConversation
  // ──────────────────────────────────────────────────────────────────────
  deleteConversation: async (id) => {
    await deleteConversation(id)

    set((state) => ({
      conversations: state.conversations.filter((c) => c.id !== id),
      // If we're currently viewing the deleted conversation, clear it
      currentConversation:
        state.currentConversation?.id === id ? null : state.currentConversation,
      hasOlder: state.currentConversation?.id === id ? false : state.hasOlder,
    }))
  },

  // ──────────────────────────────────────────────────────────────────────
  // loadCheckpoints
  // ──────────────────────────────────────────────────────────────────────
  loadCheckpoints: async (conversationId) => {
    set({ isLoadingCheckpoints: true })
    try {
      const checkpoints = await apiGetCheckpoints(conversationId)
      set({ checkpoints, isLoadingCheckpoints: false })
    } catch {
      set({ isLoadingCheckpoints: false })
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // backtrack
  //
  // Rolls the conversation back to a given checkpoint, then reloads
  // the current messages so the UI reflects the new state.
  // ──────────────────────────────────────────────────────────────────────
  backtrack: async (conversationId, checkpointId, options) => {
    const req: BacktrackRequest = {
      checkpointId,
      tools: options?.tools,
      mode: options?.mode,
    }

    await apiBacktrack(conversationId, req, {})

    // Reload the conversation detail and checkpoints to reflect the new state
    await get().refreshCurrentMessages()
    await get().loadCheckpoints(conversationId)
  },

  // ──────────────────────────────────────────────────────────────────────
  // refreshCurrentMessages
  //
  // Called after streaming completes (via the `chat:message-complete`
  // custom event) to reload the persisted messages from the backend.
  // ──────────────────────────────────────────────────────────────────────
  refreshCurrentMessages: async () => {
    const current = get().currentConversation
    if (!current) return

    try {
      const detail = await getConversationDetail(current.id, {
        pageSize: DEFAULTS.PAGE_SIZE,
      })
      set({
        currentConversation: detail,
        hasOlder: detail.hasOlder,
      })
    } catch {
      // Silently fail — the UI still has the streamed content
    }
  },

  appendLocalUserMessage: (message) => {
    set((state) => {
      if (!state.currentConversation) return state
      return {
        currentConversation: {
          ...state.currentConversation,
          messages: [...state.currentConversation.messages, message],
        },
      }
    })
  },
}))

// ──────────────────────────────────────────────────────────────────────────
// Global event listener
//
// chatStore dispatches `chat:message-complete` when onDone fires.  We use
// it to trigger a background refresh so the conversation list shows the
// newly-saved user + assistant messages from the backend.
// ──────────────────────────────────────────────────────────────────────────
if (typeof window !== 'undefined') {
  window.addEventListener('chat:message-complete', () => {
    void useConversationStore.getState().refreshCurrentMessages()
  })
}
