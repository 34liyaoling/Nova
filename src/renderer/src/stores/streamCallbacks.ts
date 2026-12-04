/**
 * 流式回调工厂 —— SSE 事件到运行态的唯一映射层。
 *
 * <p>从 `chatStore.ts` 整块搬来（原样 20 个回调）。搬出的两个前提已经就位：
 * `withRun` / `EMPTY_RUN` / `ensureAgentMarker` / `errorRunPatch` / 代次判据下沉到
 * `runState.ts`，轮末收尾（git 快照、消息完成广播）下沉到 `turnLifecycle.ts`。</p>
 *
 * <p>剩下唯一还属于 store 的东西是「首条消息延迟切页」，通过 `onFirstNav` 注入 ——
 * 它要读写 `pendingFirstConversationId` 与待切页登记表，那些是 store 的私产。</p>
 *
 * <p>对 chatStore 只有 **type-only** 依赖（`ChatState`）：`import type` 编译后擦除，
 * 运行期不 require，所以「工厂 ↔ store」不构成环，store 照常 import 本模块。</p>
 */
import type { StoreApi } from 'zustand'
import type { SSEEvent } from '@shared/types'
import type { SSECallbacks } from '@/services/sse'
import { executeAndSubmitTool } from '@/services/tools'
import { useConversationStore } from '@/stores/conversationStore'
import type { AgentRuntimeNode, AgentViewStep, ChatState } from './chatStore'
import {
  EMPTY_RUN,
  ensureAgentMarker,
  errorRunPatch,
  getRunsEpoch,
  withRun,
  type RunPatch
} from './runState'
import {
  commitGitTurn,
  finalizeTurn,
  notifyFileChanges,
  notifyMessageComplete,
  rememberTurnMessage
} from './turnLifecycle'

// ──────────────────────────────────────────────────────────────────────────
// Reusable SSE callback factory
//
// 流式渲染回调工厂：正文 / 思考 / 工具卡片
// （含前端真实执行）/ 审批 / 子代理 scoped 事件。所有写入都按 conversationId
// 落到 `runs[conversationId]`，因此多个会话可以并行运行而互不串味。
// ──────────────────────────────────────────────────────────────────────────

export function createStreamCallbacks(
  conversationId: number,
  rawSet: StoreApi<ChatState>['setState'],
  get: StoreApi<ChatState>['getState'],
  epoch: number,
  /**
   * 首条消息的延迟导航（后端确认落库后才切页）。由 chatStore 注入 ——
   * 它要读写 `pendingFirstConversationId` 与待切页登记表，那些仍是 store 的私产。
   */
  onFirstNav: (conversationId: number) => void
): SSECallbacks {
  // 代次守卫版 set：工厂内所有运行态写入（含 8 处直接 set）都经过它。
  // 登出/resetAllRuns 使 epoch 失效后，迟到的 SSE 事件一律丢弃，不得重建幽灵态。
  const set = (
    partial:
      | Partial<ChatState>
      | ((state: ChatState) => Partial<ChatState>)
  ): void => {
    if (epoch !== getRunsEpoch()) return
    rawSet(partial as never)
  }
  const live = (): boolean => epoch === getRunsEpoch()

  const patch = (p: RunPatch): void => {
    set((state) => withRun(state, conversationId, p))
  }

  return {
    onContent: (chunk: string) => {
      // 首条消息：收到第一条正文即说明消息已落库，可以切页了（started 未到时的兜底）。
      onFirstNav(conversationId)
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
      onFirstNav(conversationId)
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
      onFirstNav(conversationId)
      // 本轮的所有「归属」都以这条用户消息 id 为准：
      //  1) 文件变更追踪（tracking:begin-turn）—— 卡片要挂到这条消息下面；
      //  2) 本机文件快照（file-turns:begin）—— 回退时按同一 id 还原文件。
      // 失败不阻塞对话（两者都是增强能力，不影响生成）。
      const messageId = event.userMessageId
      if (typeof messageId !== 'number' || !window.nova?.isElectron) return
      rememberTurnMessage(conversationId, messageId)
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
      onFirstNav(conversationId)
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
