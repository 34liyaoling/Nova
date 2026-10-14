import { create } from 'zustand'
import {
  getConversations,
  createConversation as apiCreateConversation,
  getConversationDetail,
  deleteConversation,
  getCheckpoints as apiGetCheckpoints,
} from '@/services/conversation'
import type {
  Conversation,
  ConversationDetail,
  CreateConversationRequest,
  Checkpoint,
  ToolDefinition,
  Message,
  FileChangeSummary,
} from '@shared/types'
import { DEFAULTS } from '@/utils/constants'
import { saveRunDuration } from '@/utils/runDuration'
import { useWorkspaceStore } from '@/stores/workspaceStore'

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

  // ── File change tracking（第 3 步） ─────────────────────────────────
  fileChanges: FileChangeSummary | null

  // ── Actions ──────────────────────────────────────────────────────────
  loadConversations: () => Promise<void>
  createConversation: (req: CreateConversationRequest) => Promise<Conversation>
  /** 开始一个新会话：清空当前选中，回到空状态，真正创建延后到发送第一条消息 */
  startNewConversation: () => void
  selectConversation: (id: number) => Promise<void>
  loadOlderMessages: () => Promise<void>
  deleteConversation: (id: number) => Promise<void>

  // ── File change actions ──────────────────────────────────────────────
  loadFileChanges: (conversationId: number) => Promise<void>
  /** 新一轮任务发起前清空文件变更：同时清主进程追踪与本 store，防止卡片/右栏残留上一轮。 */
  clearFileChanges: (conversationId: number) => Promise<void>

  // ── Checkpoint actions ───────────────────────────────────────────────
  loadCheckpoints: (conversationId: number) => Promise<void>
  backtrack: (
    conversationId: number,
    checkpointId: number,
    options?: { tools?: ToolDefinition[]; mode?: string }
  ) => Promise<void>

  // ── Refresh messages after streaming completes ───────────────────────
  refreshCurrentMessages: () => Promise<void>

  /**
   * 中断 / 出错后的「交接守卫」：等待这一轮真正落库进 messages（有界重试）。
   *
   * 中断路径存在竞态：`/cancel` 端点只翻取消标志就返回，真正的落库发生在流循环的
   * finalizeRound 里（之后才发 done，而客户端已 abort 掉连接，收不到）。所以取消后
   * 立即刷新多半拉不到那条 interrupted 消息。此处轮询到它出现或尝试耗尽为止，
   * 返回是否等到 —— 调用方（sendMessage）据此在重置流式状态前完成交接。
   */
  refreshUntilTurnLands: (
    conversationId: number,
    opts?: { attempts?: number; delayMs?: number }
  ) => Promise<boolean>

  /** 乐观更新：发送时把用户消息立即追加到当前会话列表，等待后端落库后由 refresh 覆盖 */
  appendLocalUserMessage: (message: Message) => void

  /**
   * 撤销一条乐观追加的消息（按 id 匹配）。
   *
   * 用于「发送彻底失败」：请求压根没到服务端时那条乐观气泡并不存在真实的落库对应物，
   * 留着会让用户看到一条发不出去的幽灵消息。
   */
  removeLocalMessage: (messageId: number) => void

  /**
   * 清空会话相关数据（列表 / 当前会话 / 检查点 / 文件变更）。
   * 登出或会话过期时调用：现在未登录也会停留在主界面，不清空就会把上一个
   * 账号的会话内容留在界面上（既是脏数据也是隐私问题）。
   * 本地偏好（当前系统、选中模型、主题）不属于这里，不重置。
   */
  reset: () => void
}

/**
 * 刷新代次：并发调用 refreshCurrentMessages 时，只有最新一次的结果允许落地。
 *
 * 场景：出错时 onError 触发一次刷新（fire-and-forget），用户紧接着点「继续」又触发一次；
 * 旧结果晚于新结果返回，若照常整体覆盖，会把更新的状态（含 sendMessage 刚追加的乐观
 * 用户消息）盖掉。代次守卫让过期结果直接作废，避免这类回退。
 */
let refreshCurrentMessagesToken = 0

/** 重试间隔用的一拍等待。 */
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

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
  fileChanges: null,

  reset: () =>
    set({
      conversations: [],
      isLoadingList: false,
      currentConversation: null,
      isLoadingDetail: false,
      isLoadingOlder: false,
      hasOlder: false,
      checkpoints: [],
      isLoadingCheckpoints: false,
      fileChanges: null,
    }),

  // ──────────────────────────────────────────────────────────────────────
  // loadConversations
  // ──────────────────────────────────────────────────────────────────────
  loadConversations: async () => {
    set({ isLoadingList: true })
    try {
      // 拉取当前用户的全部会话（不按单目录过滤），前端再按 projectPath 分组展示（Trae 式）。
      const conversations = await getConversations()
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
        // 切换会话：文件变更汇总重置（各会话的追踪在主进程按会话隔离）
        fileChanges: null,
      })
      // 恢复该会话的工作目录：历史会话在 DB 里记着它当时选定的 project_path。
      // 有真实目录就同步给 workspaceStore 与主进程沙箱根（重进会话仍能读写原目录）；
      // 为空、或是自动分配的会话目录（<userData>/work-mode-projects/<id>）则清空全局根，
      // 让它回到按会话隔离的自动目录 —— 否则会把上一个会话的目录串给当前会话。
      const storedPath = detail.projectPath
      const isAutoAssigned =
        !!storedPath && /[\\/]work-mode-projects[\\/]/.test(storedPath)
      await useWorkspaceStore
        .getState()
        .setProjectPath(storedPath && !isAutoAssigned ? storedPath : '', {
          syncToMain: true,
        })
      // 若该会话有后台跑完、尚未落存储的耗时，这里拿到落库消息后补写。
      void persistRunDuration(id, detail.messages)
      // 顺带拉取该会话已有的文件变更（如有）
      void get().loadFileChanges(id)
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
  // loadFileChanges
  // 拉取当前会话的文件变更汇总（主进程按会话隔离追踪，任务结束 / 切会话时调用）。
  // ──────────────────────────────────────────────────────────────────────
  loadFileChanges: async (conversationId) => {
    if (!window.nova?.isElectron) return
    try {
      const summary = await window.nova.getFileChanges(conversationId)
      set({ fileChanges: summary })
    } catch {
      // 追踪不可用时静默
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // clearFileChanges
  // 新一轮任务（发送 / 回溯续写）发起前调用：主进程追踪表只增不清会跨轮累积，
  // 旧的 oldContent 还会让 ±行数与 diff 失真；store 不清则卡片与右栏残留上一轮。
  // ──────────────────────────────────────────────────────────────────────
  clearFileChanges: async (conversationId) => {
    set({ fileChanges: null })
    if (!window.nova?.isElectron) return
    try {
      await window.nova.resetFileChanges(conversationId)
    } catch {
      // 追踪不可用时静默
    }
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
  // 非破坏性回溯：后端把会话 HEAD 移到目标检查点对应消息，并开启一条新分支
  // 继续对话（原对话完整保留），随后立即开始生成新的助手回复。
  //
  // 流式渲染与状态重置统一由 chatStore.backtrackStream 负责（复用 sendMessage
  // 的 SSE 回调），这里只负责「发起」——不 await 整个流，生成期间 UI 实时渲染，
  // 流结束后由 chat:message-complete 统一触发消息与检查点刷新。
  //
  // 注意：chatStore 已静态 import 本模块，这里若静态 import chatStore 会形成
  // ESM 循环依赖；故在函数体内动态 import，规避运行时 undefined。
  // ──────────────────────────────────────────────────────────────────────
  backtrack: async (conversationId, checkpointId, options) => {
    const { useChatStore } = await import('@/stores/chatStore')
    // 仅发起流（不等待流结束），立即返回，避免阻塞回溯确认弹窗
    void useChatStore
      .getState()
      .backtrackStream(conversationId, checkpointId, options)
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

    const token = ++refreshCurrentMessagesToken
    try {
      const detail = await getConversationDetail(current.id, {
        pageSize: DEFAULTS.PAGE_SIZE,
      })
      // 期间若已有更新的刷新发起，本次结果已过期：丢弃，避免回退到旧状态。
      if (token !== refreshCurrentMessagesToken) return
      set({
        currentConversation: detail,
        hasOlder: detail.hasOlder,
      })
    } catch {
      // Silently fail — the UI still has the streamed content
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // refreshUntilTurnLands
  //
  // 中断 / 出错后的交接守卫。见接口处注释：取消是「异步落库」，取消后立刻的刷新
  // 多半早于落库，拉回来的列表缺少那条 interrupted 消息。若此时用户再次发送，
  // chatStore.sendMessage 会清空 run.steps —— 内存里唯一一份过程被销毁、messages
  // 里又没有，整轮内容在界面上凭空消失（刷新后才回来）。
  //
  // 落库信号：消息列表末尾不再是 user 消息（最后一条 user 之后出现了 assistant/tool）。
  // 轮询到出现即落地并返回 true；尝试耗尽返回 false —— 后端对「毫无产出」的中断刻意
  // 不落库，此时本就没有内容可丢，不应无限等待。
  // ──────────────────────────────────────────────────────────────────────
  refreshUntilTurnLands: async (conversationId, opts) => {
    const attempts = opts?.attempts ?? 5
    const delayMs = opts?.delayMs ?? 250

    for (let i = 0; i < attempts; i++) {
      const current = get().currentConversation
      if (!current || current.id !== conversationId) return false

      const token = ++refreshCurrentMessagesToken
      try {
        const detail = await getConversationDetail(conversationId, {
          pageSize: DEFAULTS.PAGE_SIZE,
        })
        // 期间已有更新的刷新发起：本次结果过期，不再下判断（交由那次负责）。
        if (token !== refreshCurrentMessagesToken) return false

        const tail = detail.messages[detail.messages.length - 1]
        if (tail && tail.role !== 'user') {
          set({ currentConversation: detail, hasOlder: detail.hasOlder })
          return true
        }
      } catch {
        // 网络抖动：留给下一拍重试，别把一次失败当成「没产出」。
      }

      if (i < attempts - 1) await sleep(delayMs)
    }
    return false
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

  removeLocalMessage: (messageId) => {
    set((state) => {
      if (!state.currentConversation) return state
      const messages = state.currentConversation.messages.filter(
        (m) => m.id !== messageId
      )
      if (messages.length === state.currentConversation.messages.length) {
        return state
      }
      return {
        currentConversation: {
          ...state.currentConversation,
          messages,
        },
      }
    })
  },
}))

// ──────────────────────────────────────────────────────────────────────────
// Global event listener
//
// chatStore dispatches `chat:message-complete` when onDone / cancelStream fires,
// 并带上 `conversationId`。运行态现在按会话隔离，事件也必须按会话路由：
//  - 事件所属会话正是当前会话 → 刷新消息 / 检查点 / 文件变更；
//  - 是后台会话（用户已切走）→ 只刷新会话列表（标题/顺序），不打扰当前会话，
//    也绝不把原会话的落库内容刷新进眼前这个会话。
// ──────────────────────────────────────────────────────────────────────────
if (typeof window !== 'undefined') {
  window.addEventListener('chat:message-complete', (e) => {
    const conversationId = (e as CustomEvent<{ conversationId?: number }>).detail
      ?.conversationId
    if (conversationId === undefined) return

    const store = useConversationStore.getState()
    const isActive = store.currentConversation?.id === conversationId

    if (isActive) {
      // 耗时须在 refreshCurrentMessages 之后写：只有刷新后才能拿到已落库消息的真实 id。
      void store.refreshCurrentMessages().then(() => {
        const conv = useConversationStore.getState()
        const messages =
          conv.currentConversation?.id === conversationId
            ? conv.currentConversation.messages
            : null
        void persistRunDuration(conversationId, messages)
      })
      void store.loadCheckpoints(conversationId)
      // 任务结束：拉取该会话的文件变更（用于渲染「n 个文件已更改」汇总卡）
      void store.loadFileChanges(conversationId)
    } else {
      // 后台会话结束：列表里的标题 / 排序可能已变，刷新列表即可。
      void store.loadConversations()
    }
  })
}

/**
 * 把某会话本轮任务的耗时写入本地存储（key = 该轮最后一条 assistant 消息 id），
 * 供历史渲染回显「用时 X 秒」。耗时由 chatStore 暂存在该会话的 run 上，这里取出
 * 并清空；没有可用消息（会话未加载）时不清空，留到下次 selectConversation 补写。
 * 动态 import chatStore 以规避 store 之间的循环依赖。
 */
async function persistRunDuration(
  conversationId: number,
  messages: Message[] | null
): Promise<void> {
  if (!messages || messages.length === 0) return
  const { useChatStore } = await import('@/stores/chatStore')
  const durationMs = useChatStore.getState().takePendingRunDuration(conversationId)
  if (!durationMs) return
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role === 'assistant' && message.content) {
      saveRunDuration(message.id, durationMs)
      break
    }
  }
}
