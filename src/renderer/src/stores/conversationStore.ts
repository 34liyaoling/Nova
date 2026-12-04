import { create } from 'zustand'
import {
  getConversations,
  createConversation as apiCreateConversation,
  getConversationDetail,
  deleteConversation,
  getCheckpoints as apiGetCheckpoints,
  rollbackConversation,
  undoRollback as apiUndoRollback,
  getFeedbacks as apiGetFeedbacks,
  submitFeedback as apiSubmitFeedback,
  getConversationUsage as apiGetConversationUsage,
  getSubAgentRuns,
} from '@/services/conversation'
import type {
  Conversation,
  ConversationDetail,
  CompactionAnchor,
  CreateConversationRequest,
  Checkpoint,
  RollbackResponse,
  RollbackScope,
  UndoRollbackResponse,
  FeedbackRating,
  Message,
  FileChangeSummary,
  MessageUsage,
  SubAgentRun,
} from '@shared/types'
import { DEFAULTS } from '@/utils/constants'
import { saveRunDuration } from '@/utils/runDuration'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { ApiRequestError, describeLoadError } from '@/services/api'

export interface ConversationState {
  // ── Conversation list ─────────────────────────────────────────────────
  conversations: Conversation[]
  isLoadingList: boolean
  /** 会话列表加载失败文案；null = 无错误（空列表是正常态，二者分离）。 */
  listError: string | null

  // ── Current conversation detail ───────────────────────────────────────
  currentConversation: ConversationDetail | null
  isLoadingDetail: boolean
  /** 会话详情（消息首页）加载失败文案；null = 无错误。 */
  detailError: string | null
  /** 最近一次尝试打开的会话 id，详情加载失败后供「重试」重新选择。 */
  lastDetailId: number | null

  /**
   * 当前会话的上下文压缩锚（提示「上下文已压缩」插在 boundary 消息之后）。
   *
   * <p>三个来源，按优先级覆盖：会话详情（刷新后唯一来源）→ 本次流式的 compaction 事件
   * （现场就有精确边界，不必等刷新）→ 切会话/新建时清空。</p>
   */
  compactionAnchor: CompactionAnchor | null
  setCompactionAnchor: (anchor: CompactionAnchor | null) => void

  // ── Pagination for older messages ────────────────────────────────────
  isLoadingOlder: boolean
  hasOlder: boolean
  /** 更早消息分页加载失败文案；null = 无错误。 */
  olderError: string | null

  // ── Checkpoints ──────────────────────────────────────────────────────
  checkpoints: Checkpoint[]
  isLoadingCheckpoints: boolean
  /** 检查点列表加载失败文案；null = 无错误。 */
  checkpointsError: string | null

  // ── File change tracking（第 3 步） ─────────────────────────────────
  /** 当前轮的变更汇总（带正文）：任务结束的末尾卡片与右栏 diff 使用。 */
  fileChanges: FileChangeSummary | null
  /**
   * 按「用户消息 id」的变更元数据（不含正文）。渲染层据此把每轮的卡片挂到
   * 产生这些改动的那条用户消息下面。
   *
   * 用消息 id 而不是轮次序数：序数会因发送失败、切会话、分页重算而漂移，
   * 卡片就会挂错轮或干脆不显示。正文在点开卡片时按需取（loadTurnDetail）。
   */
  fileChangesByTurn: Record<number, FileChangeSummary>
  /** 升级前的历史数据（键是旧的序数轮号）；仅用于让老卡片继续可见。 */
  fileChangesLegacyTurns: Record<number, FileChangeSummary>

  // ── Actions ──────────────────────────────────────────────────────────
  loadConversations: () => Promise<void>
  createConversation: (req: CreateConversationRequest) => Promise<Conversation>
  /** 开始一个新会话：清空当前选中，回到空状态，真正创建延后到发送第一条消息 */
  startNewConversation: () => void
  selectConversation: (id: number) => Promise<void>
  /** 详情加载失败后的重试：重新打开 lastDetailId；无记录时 no-op。 */
  retryLoadDetail: () => Promise<void>
  loadOlderMessages: () => Promise<void>
  deleteConversation: (id: number) => Promise<void>

  // ── File change actions ──────────────────────────────────────────────
  loadFileChanges: (conversationId: number) => Promise<void>
  /**
   * 拉取该会话全部轮次的变更**元数据**（按消息渲染卡片用）。
   * 返回的 summary 不带正文，点开某轮时再由 loadTurnDetail 取全文。
   */
  loadFileChangesByTurn: (conversationId: number) => Promise<void>
  /**
   * 取某一轮的完整明细（含正文）并打开右栏 diff。
   *
   * by-turn 列表刻意只传元数据（每轮都带全文等于把整个会话反复重传，轮数越多越慢），
   * 因此「点开看 diff」这一步必须单独取正文。
   */
  openTurnDiff: (
    conversationId: number,
    userMessageId: number | null,
    legacyTurn?: number | null
  ) => Promise<void>
  /**
   * 新一轮任务发起前调用：解绑当前轮（历史轮一律保留）。
   *
   * 同时把右栏 diff 归位 —— 否则新一轮跑完后右栏仍停在上轮的 diff 上，
   * 卡片高亮也对不上。
   */
  clearFileChanges: (conversationId: number) => Promise<void>

  // ── Checkpoint actions ───────────────────────────────────────────────
  loadCheckpoints: (conversationId: number) => Promise<void>
  /**
   * 回退到指定用户轮之前（单时间线 · 破坏式）。
   *
   * 流程：后端软删 → 清空本会话运行态 → 刷新消息与历史面板 → 把提问原文回填输入框。
   * 不自动发送、不自动生成。文件还原（scope=files/both）由本地快照完成，见 P2。
   */
  rollback: (
    conversationId: number,
    checkpointId: number,
    scope: RollbackScope
  ) => Promise<RollbackResponse>

  /**
   * 撤销一次回退（7 天回收站）：恢复消息/检查点/产物与 HEAD；记忆不恢复。
   * discardAfter=true：回退后已继续对话时，先丢弃那段新对话再倒回时间线（需用户确认）。
   */
  undoRollback: (
    conversationId: number,
    rollbackId: number,
    discardAfter?: boolean
  ) => Promise<UndoRollbackResponse>

  // ── Answer feedback actions (赞 / 踩) ────────────────────────────────
  /** 该会话所有可见消息的评价，键为消息 id。 */
  feedbacks: Record<number, FeedbackRating>
  loadFeedbacks: (conversationId: number) => Promise<void>
  /** 提交（rating 有值）或取消（null）一条评价：乐观更新，失败回滚并抛出。 */
  setFeedback: (
    conversationId: number,
    messageId: number,
    rating: FeedbackRating | null
  ) => Promise<void>

  // ── 任务计费（会话用量） ────────────────────────────────────────────
  /** 该会话按消息聚合的用量与金额，键为消息 id（挂在该回合最后一条 assistant 上）。 */
  usageByMessage: Record<number, MessageUsage>
  loadUsage: (conversationId: number) => Promise<void>

  // ── 子代理运行骨架（回放已完成回合的卡片） ──────────────────────────
  /**
   * 当前会话全部子代理运行记录（按派发顺序）。
   *
   * <p>流式期间的子代理活在 chatStore 的 agentMap 里；一旦暂停、刷新、切会话或
   * 重进历史，那份内存就没有了 —— 这里是从服务端取回的可回放版本。没有它，
   * 用户看到的「过程」会在任务结束的一瞬间蒸发。</p>
   */
  subAgentRuns: SubAgentRun[]
  loadSubAgentRuns: (conversationId: number) => Promise<void>

  // ── Refresh messages after streaming completes ───────────────────────
  refreshCurrentMessages: () => Promise<void>

  /**
   * 中断 / 出错后的「交接守卫」：等待这一轮真正落库进 messages（有界重试）。
   *
   * 中断路径存在竞态：`/cancel` 端点只翻取消标志就返回，真正的落库发生在流循环的
   * finalizeRound 里（之后才发 done，而客户端已 abort 掉连接，收不到）。所以取消后
   * 立即刷新多半拉不到那条 interrupted 消息。此处轮询到它出现或尝试耗尽为止，
   * 返回是否等到 —— 调用方（sendMessage）据此在重置流式状态前完成交接。
   *
   * `opts.answerMessageId`：正常完成的回合带着后端 `done` 下发的回答 id，落库信号
   * 直接按「列表里有没有这条消息」判断 —— 不再依赖「最后一页里有没有 user」。
   * 工具密集的一轮会产出几十条 assistant/tool 消息，一页（20 条）里往往一条 user
   * 都没有，按 user 判会把「已落库」误判成「没落库」。
   */
  refreshUntilTurnLands: (
    conversationId: number,
    opts?: { attempts?: number; delayMs?: number; answerMessageId?: number | null }
  ) => Promise<boolean>

  /** 乐观更新：发送时把用户消息立即追加到当前会话列表，等待后端落库后由 refresh 覆盖 */
  appendLocalUserMessage: (message: Message) => void

  /**
   * 耗时落盘代次：每成功写入一条「用时 X 秒」就 +1。
   *
   * <p>存在的理由：耗时存在 localStorage 里，不是响应式数据。回合刚结束时气泡可能先于
   * 写入挂载，挂载那一刻读到 null 就再也不会自己更新（useMemo 只认 messages 引用）。
   * 让气泡把这个代次纳入依赖，写入完成即触发一次重算。</p>
   */
  durationEpoch: number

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

/**
 * 选中会话代次（select generation）。
 *
 * 每次「当前会话」被重新选定（selectConversation / startNewConversation /
 * reset / 删除当前会话）都 +1。所有针对 currentConversation 的异步落地
 * （详情、历史分页、刷新）必须同时满足「会话 id 未变 && 代次未变」，
 * 否则说明响应回来时用户已经切走，结果（连同工作目录同步等副作用）一律丢弃。
 * 这修掉了快速连点 A→B 时旧详情晚返回覆盖新会话、以及旧分页消息插进新会话的竞态。
 */
let selectGeneration = 0
let listGeneration = 0
let accountGeneration = 0

/** 重试间隔用的一拍等待。 */
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

export const useConversationStore = create<ConversationState>((set, get) => ({
  // ── Initial state ────────────────────────────────────────────────────
  conversations: [],
  isLoadingList: false,
  listError: null,
  currentConversation: null,
  isLoadingDetail: false,
  detailError: null,
  lastDetailId: null,
  isLoadingOlder: false,
  hasOlder: false,
  olderError: null,
  checkpoints: [],
  isLoadingCheckpoints: false,
  checkpointsError: null,
  feedbacks: {},
  usageByMessage: {},
  subAgentRuns: [],
  fileChanges: null,
  fileChangesByTurn: {},
  fileChangesLegacyTurns: {},
  durationEpoch: 0,
  compactionAnchor: null,

  setCompactionAnchor: (anchor) => set({ compactionAnchor: anchor }),

  reset: () => {
    // 作废所有在途的会话详情/分页/刷新响应
    ++selectGeneration
    ++listGeneration
    ++accountGeneration
    set({
      conversations: [],
      isLoadingList: false,
      listError: null,
      currentConversation: null,
      isLoadingDetail: false,
      detailError: null,
      lastDetailId: null,
      isLoadingOlder: false,
      hasOlder: false,
      olderError: null,
      checkpoints: [],
      isLoadingCheckpoints: false,
      checkpointsError: null,
      feedbacks: {},
      fileChanges: null,
      fileChangesByTurn: {},
      fileChangesLegacyTurns: {},
      compactionAnchor: null,
    })
  },

  // ──────────────────────────────────────────────────────────────────────
  // loadConversations
  // ──────────────────────────────────────────────────────────────────────
  loadConversations: async () => {
    const generation = ++listGeneration
    set({ isLoadingList: true, listError: null })
    try {
      // 拉取当前用户的全部会话（不按单目录过滤），前端再按 projectPath 分组展示（Trae 式）。
      const conversations = await getConversations()
      if (generation !== listGeneration) return
      // Dedup by id: stale/duplicate rows on the backend (e.g. reused empty
      // conversations) would otherwise render duplicate React keys.
      const deduped = Array.from(
        new Map(conversations.map((c) => [c.id, c])).values()
      )
      set({ conversations: deduped, isLoadingList: false, listError: null })
    } catch (err) {
      if (generation !== listGeneration) return
      // 已有旧列表时保留旧数据，只挂错误（侧栏顶部给紧凑重试条）；首次加载失败
      // 则由空态位渲染失败卡片。
      set({
        isLoadingList: false,
        listError: describeLoadError(err, '会话列表加载失败，请稍后重试'),
      })
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // createConversation
  // ──────────────────────────────────────────────────────────────────────
  createConversation: async (req) => {
    const generation = accountGeneration
    const conversation = await apiCreateConversation(req)
    if (generation !== accountGeneration) throw new Error('会话状态已重置')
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
    // 作废在途的旧会话详情，避免其晚返回后把空态又盖成旧会话
    ++selectGeneration
    set({
      currentConversation: null,
      hasOlder: false,
      detailError: null,
      olderError: null,
      checkpointsError: null,
      lastDetailId: null,
      // 新会话没有压缩锚：不清掉会把上一个会话的提示带进空态
      compactionAnchor: null,
    })
  },

  retryLoadDetail: async () => {
    const id = get().lastDetailId
    if (id == null) return
    await get().selectConversation(id)
  },

  // ──────────────────────────────────────────────────────────────────────
  // selectConversation
  //
  // Loads the most recent page of messages (page 1) for the given
  // conversation.  The backend returns `hasOlder` so we know whether to
  // show the "load more" control.
  // ──────────────────────────────────────────────────────────────────────
  selectConversation: async (id) => {
    const gen = ++selectGeneration
    // 切换时连同历史分页 loading 一并复位：旧分页可能正在途，新会话不该继承
    // 「正在加载更早消息」状态（否则旧请求若过期被丢弃，新会话会永久转圈）。
    set({
      isLoadingDetail: true,
      currentConversation: null,
      hasOlder: false,
      isLoadingOlder: false,
      detailError: null,
      olderError: null,
      checkpointsError: null,
      // 评价按消息 id 索引，换会话必须先清空，否则会串到别的会话的同 id 消息上
      feedbacks: {},
      // 用量同理：按消息 id 索引，换会话必须清空
      usageByMessage: {},
      // 子代理骨架属于具体会话：换会话先清空，避免上一会话的卡片短暂串到新会话里
      subAgentRuns: [],
      lastDetailId: id,
    })
    try {
      const detail = await getConversationDetail(id, {
        pageSize: DEFAULTS.PAGE_SIZE,
      })
      // 响应回来时用户已切走（或新建会话/登出）：本次结果与后续副作用整包丢弃。
      if (gen !== selectGeneration) return
      set({
        currentConversation: detail,
        isLoadingDetail: false,
        detailError: null,
        hasOlder: detail.hasOlder,
        // 压缩锚随详情下发：刷新/重进会话后靠它把「上下文已压缩」提示放回原位。
        compactionAnchor: detail.compaction ?? null,
        // 切换会话：文件变更汇总重置（各会话的追踪在主进程按会话 + 消息隔离）
        fileChanges: null,
        fileChangesByTurn: {},
        fileChangesLegacyTurns: {},
      })
      // 任务计费随会话异步补齐：失败静默，不影响对话主流程。
      void get().loadUsage(id)
      // 计划随详情回填：刷新/重进会话后，右栏的「计划」入口与进度面板都还在。
      // 过期过滤（默认 24h）在服务端做，这里只管搬进运行态。
      // 动态导入必须分两步拿（见本文件下方的告警注释），直接 then 取属性会被构建期内联坏。
      if (detail.plan && detail.plan.length > 0) {
        const { useChatStore } = await import('@/stores/chatStore')
        useChatStore.getState().hydratePlan(id, detail.plan)
      }
      // 子代理骨架同理：历史会话的子代理卡片靠它回放。
      void get().loadSubAgentRuns(id)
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
      // 路径同步 await 期间用户也可能再次切换：停手，不再做耗时补写/变更拉取，
      // 后续归属交给最新一次选择。（IPC 保序保证本次路径同步先于新选择的同步发出。）
      if (gen !== selectGeneration) return
      // 若该会话有后台跑完、尚未落存储的耗时，这里拿到落库消息后补写。
      // 落库消息已接管界面 → 顺带解除流式气泡定格，让持久化回合带上复制/消耗操作条。
      void persistRunDuration(id, detail.messages).then(() =>
        settleCompletedTurn(id, detail.messages)
      )
      // 顺带拉取该会话已有的文件变更：当前轮（末尾卡片/右栏）+ 全部轮次（按消息挂卡）
      void get().loadFileChanges(id)
      void get().loadFileChangesByTurn(id)
    } catch (err) {
      // 新选择已接管：loading 由新流程负责，旧失败不得改动任何状态。
      if (gen !== selectGeneration) return
      // 404：会话在后端已不存在（删了但列表还挂着 / 复用了过期 id）。
      // 从侧栏移除，避免反复加载同一个 404 —— 这不是网络错误，不显示重试。
      if (err instanceof ApiRequestError && err.status === 404) {
        set((state) => ({
          conversations: state.conversations.filter((c) => c.id !== id),
          isLoadingDetail: false,
          detailError: null,
        }))
        return
      }
      // 其余失败（断网 / 超时 / 5xx）：保留侧栏条目，消息区显示失败态与重试，
      // 绝不能像旧实现那样把它从列表里删掉。
      set({
        isLoadingDetail: false,
        detailError: describeLoadError(err, '对话加载失败，请稍后重试'),
      })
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

    // 记录发起分页时的会话 id 与代次：响应只允许写回「还是同一个会话、且中间
    // 没有重新选择过」的状态。否则（A 分页在途时切到 B，甚至 B 再切回 A）丢弃，
    // loading 的归属由 selectConversation 切换时统一复位，不会卡死。
    const targetId = current.id
    const gen = selectGeneration

    set({ isLoadingOlder: true, olderError: null })
    try {
      const earliestMessage = current.messages[0]
      const older = await getConversationDetail(targetId, {
        pageSize: current.pageSize || DEFAULTS.PAGE_SIZE,
        before: earliestMessage?.createTime,
        beforeId: earliestMessage?.id,
      })

      set((state) => {
        if (
          state.currentConversation?.id !== targetId ||
          gen !== selectGeneration
        ) {
          return state
        }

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
          olderError: null,
        }
      })
    } catch (err) {
      // 只有这次分页仍归属于当前会话时才复位；已切走则归新代次的 select 复位管。
      // 失败挂错误文案：消息顶部给「重试」，不丢已加载的消息。
      set((state) =>
        state.currentConversation?.id === targetId &&
        gen === selectGeneration
          ? {
              isLoadingOlder: false,
              olderError: describeLoadError(err, '更早消息加载失败，请重试'),
            }
          : state
      )
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // deleteConversation
  // ──────────────────────────────────────────────────────────────────────
  deleteConversation: async (id) => {
    await deleteConversation(id)

    // 会话已删，本机文件快照一并清掉（含内容块引用回收），避免磁盘残留；
    // 文件变更追踪同理（它存着改动的文件全文，不删会永久占盘）。
    if (window.nova?.isElectron) {
      void window.nova.fileTurns.drop(id).catch(() => undefined)
      void window.nova.dropFileTracking(id).catch(() => undefined)
    }

    const wasCurrent = get().currentConversation?.id === id
    if (wasCurrent) {
      // 作废该会话在途的详情/分页响应
      ++selectGeneration
    }
    set((state) => ({
      conversations: state.conversations.filter((c) => c.id !== id),
      // If we're currently viewing the deleted conversation, clear it
      currentConversation:
        state.currentConversation?.id === id ? null : state.currentConversation,
      hasOlder: state.currentConversation?.id === id ? false : state.hasOlder,
      detailError: state.currentConversation?.id === id ? null : state.detailError,
      lastDetailId: state.currentConversation?.id === id ? null : state.lastDetailId,
      fileChanges: state.currentConversation?.id === id ? null : state.fileChanges,
      fileChangesByTurn: state.currentConversation?.id === id ? {} : state.fileChangesByTurn,
      fileChangesLegacyTurns:
        state.currentConversation?.id === id ? {} : state.fileChangesLegacyTurns,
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
      // 异步返回时可能已切到别的会话：只允许写回当前仍是该会话的视图，
      // 否则 A 的变更汇总会闪现在 B 上（select 时本已置空）。
      if (get().currentConversation?.id !== conversationId) return
      set({ fileChanges: summary })
    } catch {
      // 追踪不可用时静默
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // loadFileChangesByTurn
  // 拉取该会话全部轮次的变更汇总，供「每条有修改的消息后面都有卡片」渲染。
  // 与 loadFileChanges 的区别：那个只取当前轮（末尾卡片 + 右栏 diff 用），
  // 这个取历史全部轮次（按消息挂载用）。
  // ──────────────────────────────────────────────────────────────────────
  loadFileChangesByTurn: async (conversationId) => {
    if (!window.nova?.isElectron) return
    try {
      const turns = await window.nova.getFileChangesByTurn(conversationId)
      // 同 loadFileChanges：迟到响应不得写到别的会话上
      if (get().currentConversation?.id !== conversationId) return
      const byMessageId: Record<number, FileChangeSummary> = {}
      const legacy: Record<number, FileChangeSummary> = {}
      for (const item of turns) {
        // 升级前的数据只有序数轮号，进 legacy 表；新数据一律按消息 id 归位
        if (item.userMessageId != null) byMessageId[item.userMessageId] = item.summary
        else if (item.turn != null) legacy[item.turn] = item.summary
      }
      set({ fileChangesByTurn: byMessageId, fileChangesLegacyTurns: legacy })
    } catch {
      // 追踪不可用时静默
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // openTurnDiff
  // by-turn 只给元数据，这里补一次「取正文」再交给右栏。
  // 取不到正文（超大/二进制/预算用尽）也照常打开：卡片本身还剩「哪些文件改了」，
  // 预览区会显示「无内容可预览」，而不是让点击无反应。
  // ──────────────────────────────────────────────────────────────────────
  openTurnDiff: async (conversationId, userMessageId, legacyTurn = null) => {
    // ⚠️ 必须分两步拿：**不要**写成 `import(...).then((m) => m.useChatStore.getState())`。
    // 生产构建里 Vite 的预加载包装 + Rollup 的动态 import 内联会把 `.then` 的接收者
    // 错位成内联后的窄对象（`{ openDiff: undefined }`），于是 `m.useChatStore` 是
    // undefined —— 运行时报 "Cannot read properties of undefined (reading 'getState')"。
    // 这个坑只在打包产物里出现（dev 的原生 ESM 一切正常），1.0.7 因此整条发送链路挂掉。
    // 拆成两行后，编译结果就是把真实模块命名空间解构出来（与下面几处动态 import 一致）。
    const { usePreviewStore } = await import('@/stores/previewStore')
    const { openDiff } = usePreviewStore.getState()
    const turnKey =
      userMessageId != null ? `m:${userMessageId}` : legacyTurn != null ? `t:${legacyTurn}` : null
    try {
      const detail = await window.nova?.getFileTurnDetail(
        conversationId,
        userMessageId,
        legacyTurn
      )
      if (detail && detail.totalFiles > 0) {
        openDiff(detail, turnKey)
        return
      }
    } catch {
      // 取正文失败：退回列表里的元数据（至少能看到文件清单）
    }
    const fallback =
      (userMessageId != null ? get().fileChangesByTurn[userMessageId] : undefined) ??
      (legacyTurn != null ? get().fileChangesLegacyTurns[legacyTurn] : undefined)
    if (fallback && fallback.totalFiles > 0) openDiff(fallback, turnKey)
  },

  // ──────────────────────────────────────────────────────────────────────
  // clearFileChanges
  // 新一轮任务（发送 / 回溯续写）发起前调用：解绑主进程的当前轮绑定，
  // 并把「当前轮」视图与右栏 diff 归位。
  // 注意：**不清 fileChangesByTurn** —— 历史轮的卡片必须留着，
  // 否则「每条消息后面都有明细」永远做不到（旧实现连磁盘一起删，才导致历史卡片消失）。
  // ──────────────────────────────────────────────────────────────────────
  clearFileChanges: async (conversationId) => {
    set({ fileChanges: null })
    // 右栏归位：否则新一轮跑完，右栏还停在上轮 diff，且高亮按 id 也对不上。
    // 同 openTurnDiff：必须两步拿，不能把 `.getState()` 挂在动态 import 的 `.then` 上
    //（生产构建会错位成 undefined，直接打断 sendMessage 的第 0c 步）。
    const { usePreviewStore } = await import('@/stores/previewStore')
    const { closeDiff } = usePreviewStore.getState()
    closeDiff()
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
    // 代次守卫：checkpoints 是全局单份数组。A 会话面板打开后切到 B，
    // A 的迟到响应（成功或失败）不得覆盖 B 的列表/错误态，快切也不闪烁 A 的 loading。
    const gen = selectGeneration
    set({ isLoadingCheckpoints: true, checkpointsError: null })
    try {
      const checkpoints = await apiGetCheckpoints(conversationId)
      if (gen !== selectGeneration) return
      set({ checkpoints, isLoadingCheckpoints: false, checkpointsError: null })
    } catch (err) {
      if (gen !== selectGeneration) return
      set({
        isLoadingCheckpoints: false,
        checkpointsError: describeLoadError(err, '检查点加载失败，请重试'),
      })
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // loadFeedbacks / setFeedback（赞 / 踩）
  //
  // 评价是增强信息：拉取失败不设错误态、不打断会话，图标回到未选中即可。
  // 提交走乐观更新 —— 点赞这一下必须立刻有反馈，失败再回滚并抛出，
  // 由调用方弹提示。
  // ──────────────────────────────────────────────────────────────────────
  loadFeedbacks: async (conversationId) => {
    const gen = selectGeneration
    try {
      const rows = await apiGetFeedbacks(conversationId)
      if (gen !== selectGeneration) return
      const map: Record<number, FeedbackRating> = {}
      for (const row of rows) map[row.messageId] = row.rating
      set({ feedbacks: map })
    } catch {
      if (gen !== selectGeneration) return
      set({ feedbacks: {} })
    }
  },

  loadUsage: async (conversationId) => {
    const gen = selectGeneration
    try {
      const usage = await apiGetConversationUsage(conversationId)
      if (gen !== selectGeneration) return
      const map: Record<number, MessageUsage> = {}
      for (const item of usage.items) map[item.messageId] = item
      set({ usageByMessage: map })
    } catch {
      // 计费是增强信息：拉取失败不设错误态，回答末尾不显示金额即可。
      if (gen !== selectGeneration) return
      set({ usageByMessage: {} })
    }
  },

  loadSubAgentRuns: async (conversationId) => {
    const gen = selectGeneration
    try {
      const runs = await getSubAgentRuns(conversationId)
      if (gen !== selectGeneration) return
      set({ subAgentRuns: runs })
    } catch {
      // 与计费同理：这是过程回放的增强信息，拉不到就退化为「只有主管正文」，
      // 不能因此把对话主流程标成错误态。
      if (gen !== selectGeneration) return
      set({ subAgentRuns: [] })
    }
  },

  setFeedback: async (conversationId, messageId, rating) => {
    const previous = get().feedbacks
    const optimistic = { ...previous }
    if (rating) optimistic[messageId] = rating
    else delete optimistic[messageId]
    set({ feedbacks: optimistic })
    try {
      await apiSubmitFeedback(conversationId, messageId, rating)
    } catch (err) {
      set({ feedbacks: previous })
      throw err
    }
  },

  // ──────────────────────────────────────────────────────────────────────
  // rollback
  //
  // 单时间线 · 破坏式回退：后端撤销目标轮及其之后的消息/检查点/记忆/产物，
  // 并返回被撤销那一轮的提问原文。这里负责接力四件事：
  //   1) 清空本会话运行态（避免上一轮的流式步骤残留）；
  //   2) 刷新消息列表与历史面板（被撤销的轮从界面消失）；
  //   3) 把提问原文放进草稿，交给 ChatInput 回填（不自动发送）；
  //   4) 返回后端影响面，供调用方提示。
  //
  // 注意：chatStore 静态 import 了本模块，这里静态 import 会形成 ESM 循环依赖，
  // 故在函数体内动态 import。
  // ──────────────────────────────────────────────────────────────────────
  rollback: async (conversationId, checkpointId, scope) => {
    // 回退目标对应的用户消息 id：响应会给，但老后端可能为空，先用检查点兜底
    const targetUserMessageId =
      get().checkpoints.find((c) => c.id === checkpointId)?.messageId ?? null

    const res = await rollbackConversation(conversationId, { checkpointId, scope })

    const { useChatStore } = await import('@/stores/chatStore')
    useChatStore.getState().resetRun(conversationId)
    // 右栏 diff 指向的可能是刚被撤销的那一轮：先归位，避免继续展示幽灵 diff
    const { usePreviewStore } = await import('@/stores/previewStore')
    usePreviewStore.getState().closeDiff()

    // 仅文件范围对话未变，回填提问反而制造重复；只有对话被撤销时才回填。
    if (scope !== 'files' && res.userMessageContent) {
      useChatStore.getState().keepComposerDraft({
        conversationId,
        text: res.userMessageContent,
        attachments: [],
        images: [],
        at: Date.now(),
      })
    }

    // 文件变更追踪剪枝：被撤销的轮次及其之后的记录必须删掉。
    // 不剪的话，卡片会继续挂在（已消失的）消息下面，或者按 id 对不上索性消失。
    const cutFrom = res.targetMessageId ?? targetUserMessageId
    if (window.nova?.isElectron) {
      if (cutFrom != null) {
        await window.nova.pruneFileChanges(conversationId, cutFrom).catch(() => undefined)
      } else {
        // 拿不到目标 id（撤销第一轮等）：至少解绑当前轮，避免后续写入记到已删的轮上
        await window.nova.resetFileChanges(conversationId).catch(() => undefined)
      }
    }
    if (cutFrom != null) {
      set((state) => {
        const byMessage: Record<number, FileChangeSummary> = {}
        for (const [key, value] of Object.entries(state.fileChangesByTurn)) {
          if (Number(key) < cutFrom) byMessage[Number(key)] = value
        }
        return { fileChangesByTurn: byMessage, fileChanges: null }
      })
    } else {
      set({ fileChangesByTurn: {}, fileChangesLegacyTurns: {}, fileChanges: null })
    }

    await get().refreshCurrentMessages()
    await get().loadCheckpoints(conversationId)
    // 回退后按当前磁盘状态重新汇总（文件已还原，账目必须跟着变）
    void get().loadFileChanges(conversationId)
    void get().loadFileChangesByTurn(conversationId)
    return res
  },

  undoRollback: async (conversationId, rollbackId, discardAfter = false) => {
    const res = await apiUndoRollback(conversationId, rollbackId, discardAfter)
    const { useChatStore } = await import('@/stores/chatStore')
    useChatStore.getState().resetRun(conversationId)
    const { usePreviewStore } = await import('@/stores/previewStore')
    usePreviewStore.getState().closeDiff()
    await get().refreshCurrentMessages()
    await get().loadCheckpoints(conversationId)
    // 消息回来了，对应轮的卡片也要回来；主进程的记录在回退时已剪枝，
    // 撤销回退能恢复文件本身，但追踪账目只能按现状重新拉取。
    void get().loadFileChanges(conversationId)
    void get().loadFileChangesByTurn(conversationId)
    return res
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

    const targetId = current.id
    const gen = selectGeneration
    const token = ++refreshCurrentMessagesToken
    try {
      const detail = await getConversationDetail(targetId, {
        pageSize: DEFAULTS.PAGE_SIZE,
      })
      // 三层过期判定：已有更新的刷新（token）；期间切换/重选过会话（gen）；
      // 当前会话已不是发起时那个（id）。任一不满足即丢弃，避免旧会话详情盖新会话。
      if (
        token !== refreshCurrentMessagesToken ||
        gen !== selectGeneration ||
        get().currentConversation?.id !== targetId
      ) {
        return
      }
      set({
        currentConversation: detail,
        hasOlder: detail.hasOlder,
        // 后台刚压缩完时这里能补上锚；详情里没有锚则不覆盖 —— 可能是本次流式
        // 事件先给了更精确的边界，而详情读在事务提交之前。
        ...(detail.compaction ? { compactionAnchor: detail.compaction } : {}),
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
    const answerMessageId = opts?.answerMessageId ?? null

    for (let i = 0; i < attempts; i++) {
      const current = get().currentConversation
      if (!current || current.id !== conversationId) return false
      const gen = selectGeneration

      const token = ++refreshCurrentMessagesToken
      try {
        const detail = await getConversationDetail(conversationId, {
          pageSize: DEFAULTS.PAGE_SIZE,
        })
        // 期间已有更新的刷新发起，或用户切走/重选过会话：本次结果过期，
        // 不再落地也不再下判断（交由新选择的刷新负责）。
        if (
          token !== refreshCurrentMessagesToken ||
          gen !== selectGeneration ||
          get().currentConversation?.id !== conversationId
        ) {
          return false
        }

        // 有回答 id 时按 id 判落库（与分页无关）；没有时沿用「末尾不再是 user」的旧判据。
        const landed =
          answerMessageId != null
            ? detail.messages.some((m) => m.id === answerMessageId)
            : (() => {
                const tail = detail.messages[detail.messages.length - 1]
                return !!tail && tail.role !== 'user'
              })()
        if (landed) {
          set({
            currentConversation: detail,
            hasOlder: detail.hasOlder,
            ...(detail.compaction ? { compactionAnchor: detail.compaction } : {}),
          })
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
      void settleAfterTurnCompletes(conversationId)
      void store.loadCheckpoints(conversationId)
      // 任务结束：拉取该会话的文件变更（末尾汇总卡 + 按轮挂到对应消息的明细卡）
      void store.loadFileChanges(conversationId)
      void store.loadFileChangesByTurn(conversationId)
      // 任务结束：刷新用量，回答末尾的费用要等落库回填 message_id 后才查得到
      void store.loadUsage(conversationId)
      // 任务结束：子代理骨架此刻才完整（结束态与摘要都是收尾时写的）。
      // 不刷新的话，用户在这之后点「继续」或切换分支，就再也拿不到这一轮的子代理了。
      void store.loadSubAgentRuns(conversationId)
    } else {
      // 后台会话结束：列表里的标题 / 排序可能已变，刷新列表即可。
      void store.loadConversations()
    }
  })

  // 轮末 git 快照落地后才补齐的变更（命令行 / MCP / 删除）：只重拉文件变更。
  // 若连消息一起重拉，等于每轮多刷一次整页消息，代价远大于这点收益。
  window.addEventListener('chat:file-changes-updated', (e) => {
    const conversationId = (e as CustomEvent<{ conversationId?: number }>).detail
      ?.conversationId
    if (conversationId === undefined) return
    const store = useConversationStore.getState()
    if (store.currentConversation?.id !== conversationId) return
    void store.loadFileChanges(conversationId)
    void store.loadFileChangesByTurn(conversationId)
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
      // 耗时是 localStorage 里的非响应式数据：通知已经挂载的气泡重算一次，
      // 否则「先挂载、后写入」的顺序会让这一轮永远显示不出「用时 X 秒」。
      useConversationStore.setState((state) => ({ durationEpoch: state.durationEpoch + 1 }))
      break
    }
  }
}

/**
 * 正常完成的回合已落库 → 解除流式气泡的「定格」，交给持久化消息渲染。
 *
 * <p>流式气泡是「暂时接管」：完成后若一直留着，它不会渲染复制 / 消耗明细 / 由 AI 生成
 * 这些操作条（那些只挂在持久化助手上），必须等下一轮或重启才出现。这里在落库刷新完成后
 * 把运行态收成 idle，让消息列表重新接管当前回合。</p>
 *
 * <p><b>这里刻意做成「有界重试 + 全链路兜底」，而不是一次 then 链</b>：早先的写法是
 * 「refresh → 写耗时 → settle」单向串联，任何一环没拿到落库内容（详情被并发刷新作废、
 * 接口抖动、或者写耗时那步抛错）都会静默停在定格态 —— 表现就是「回合结束不出现
 * 复制/消耗条，要再发一条消息才出现」。用重试与兜底换确定性，代价只是最多几帧延迟。</p>
 */
async function settleAfterTurnCompletes(conversationId: number): Promise<void> {
  try {
    await useConversationStore.getState().refreshCurrentMessages()

    let messages = currentMessagesOf(conversationId)
    // 耗时对**任何终态**都落盘（中断回合也要回显「用时 X 秒」），与是否接管无关。
    try {
      await persistRunDuration(conversationId, messages)
    } catch {
      /* 静默：耗时是展示细节，不参与接管判断 */
    }

    // 只有正常完成的回合才需要接管：中断 / 出错要让流式气泡继续承载「继续」入口。
    const { useChatStore } = await import('@/stores/chatStore')
    if (useChatStore.getState().runs[conversationId]?.status !== 'done') return

    // 第一次没拉到本轮回答时，按固定间隔再试几次：done 事件发出时后端已提交，
    // 拉不到通常只是「这次刷新被并发请求作废」或一次网络抖动，不是真的没落库。
    const doneMessageId = useChatStore.getState().runs[conversationId]?.doneMessageId ?? null
    if (!messages || !hasLandedAnswer(messages, doneMessageId)) {
      const landed = await useConversationStore
        .getState()
        .refreshUntilTurnLands(conversationId, {
          attempts: 6,
          delayMs: 350,
          answerMessageId: doneMessageId,
        })
      if (!landed) return
      messages = currentMessagesOf(conversationId)
    }
    await settleCompletedTurn(conversationId, messages)
  } catch {
    // 兜底：任何异常都不该把回合永久留在定格态（气泡里的「继续」只属于中断/出错）。
    // 拿不到落库内容就不动 —— 此时流式内容还在屏幕上，凭空切换会让正文消失。
  }
}

/** 当前会话的消息（不是本会话则返回 null）。 */
function currentMessagesOf(conversationId: number): Message[] | null {
  const conv = useConversationStore.getState()
  return conv.currentConversation?.id === conversationId
    ? conv.currentConversation.messages
    : null
}

/**
 * 解除流式气泡的「定格」，交给持久化消息渲染。
 *
 * <p>落库判据见 {@link hasLandedAnswer}；中断 / 出错不解除（流式气泡还要承载「继续」）。
 * 调用时机与失败重试由 {@link settleAfterTurnCompletes} 负责。</p>
 */
async function settleCompletedTurn(
  conversationId: number,
  messages: Message[] | null
): Promise<void> {
  if (!messages) return
  const { useChatStore } = await import('@/stores/chatStore')
  const doneMessageId = useChatStore.getState().runs[conversationId]?.doneMessageId ?? null
  if (!hasLandedAnswer(messages, doneMessageId)) return
  useChatStore.getState().settleCompletedRun(conversationId)
}

/**
 * 本轮回答是否已落库。
 *
 * <p>优先按**后端下发的回答消息 id** 判断：`done` 事件带回的 `messageId` 就是本轮
 * 最后一条 assistant 的 id，只要它在当前列表里，本轮就一定已经落库 —— 与分页无关。</p>
 *
 * <p>为什么不能用「最后一条 user 之后有没有 assistant」：工具密集的一轮会产出几十条
 * assistant/tool 消息，而列表每页只有 20 条，最后一页里常常**一条 user 都没有**。
 * 那种写法会在这时返回 false，把「已经落库」误判成「还没落库」，界面就永远停在
 * 流式定格气泡上（复制/消耗条不出现），直到用户发下一条消息把上一轮带进渲染范围 ——
 * 表现为「概率性地、要发下一条才出现」。</p>
 *
 * <p>没有 id 时（旧后端 / 中断回合）回落到 {@link hasPersistedAnswer}。</p>
 */
export function hasLandedAnswer(
  messages: Message[],
  answerMessageId?: number | null
): boolean {
  if (answerMessageId != null) return messages.some((m) => m.id === answerMessageId)
  return hasPersistedAnswer(messages)
}

/**
 * 本轮回答是否已落库：最后一条 user 消息拿到真实 id（乐观消息 id 为负数），且其后已有
 * assistant / tool 消息。刷新失败或落库未完成时返回 false，保留流式内容，避免正文凭空消失。
 *
 * <p>导出给消息列表用：界面是否该由持久化回合接管，判据必须与这里的解封判据**同源**，
 * 否则会出现「消息层已经能渲染、运行层却还没解封」这类两边各说各话的中间态。</p>
 *
 * <p><b>只作为兼容兜底</b>（没有回答 id 时）：当前页里一条 user 都没有时它无法判定，
 * 会返回 false —— 正常完成的回合请用 {@link hasLandedAnswer}。</p>
 */
export function hasPersistedAnswer(messages: Message[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== 'user') continue
    if (messages[i].id <= 0) return false
    return messages
      .slice(i + 1)
      .some((m) => m.role === 'assistant' || m.role === 'tool')
  }
  return false
}
