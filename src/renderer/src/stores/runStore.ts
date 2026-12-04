/**
 * 运行态仓库 —— 每个会话「跑得怎么样」的唯一持有者。
 *
 * <p>从 `chatStore.ts` 下沉出来，为的是拆掉 `conversationStore ↔ chatStore` 那个环：
 * `conversationStore` 对 `chatStore` 的 6 处反向依赖**全部**是在读写运行态
 * （回退后 `resetRun`、详情回填 `hydratePlan`、落库后 `settleCompletedRun`、
 * 读 `runs[id].status` / `doneMessageId` / `pendingRunDurationMs`）。
 * 运行态一旦落在本模块，两个 store 都变成它的**调用方**，环自然消失。</p>
 *
 * <p>层级：`runState.ts`（纯函数与常量）→ **本模块（持有状态）** →
 * `chatStore` / `conversationStore`（编排）。本模块只 import runState，
 * 对 chatStore 仅 `import type`（擦除后无运行期依赖）。</p>
 */
import { create } from 'zustand'
import { EMPTY_RUN, type RunPatch } from './runState'
import type { ConversationRun } from './chatStore'

export interface RunStoreState {
  /** 按 conversationId 隔离的运行态；缺失即视为 EMPTY_RUN（空闲）。 */
  runs: Record<number, ConversationRun>
}

export const useRunStore = create<RunStoreState>(() => ({ runs: {} }))

/**
 * 读单个会话的运行态。
 *
 * <p>**可能返回 undefined**（该会话还没跑过），与旧的 `get().runs[id]` 语义一致 ——
 * 调用方需要默认值时自己 `?? EMPTY_RUN`。不在这里兜底，是因为「有没有这一条」
 * 在若干判断里是有意义的（例如 resetRun 要区分「本来就没有」）。</p>
 */
export function getRun(conversationId: number): ConversationRun | undefined {
  return useRunStore.getState().runs[conversationId]
}

/** 全部运行态（只读快照，用于「有没有正在跑的回合」这类聚合判断）。 */
export function allRuns(): Record<number, ConversationRun> {
  return useRunStore.getState().runs
}

/** 合并式写入：等价于旧的 `set((state) => withRun(state, id, patch))`。 */
export function patchRun(conversationId: number, patch: RunPatch): void {
  useRunStore.setState((state) => {
    const run = state.runs[conversationId] ?? EMPTY_RUN
    const delta = typeof patch === 'function' ? patch(run) : patch
    return { runs: { ...state.runs, [conversationId]: { ...run, ...delta } } }
  })
}

/**
 * 条件写入：`fn` 拿当前 run，返回 null 表示「本次不改」。
 *
 * <p>对应旧代码里 `if (!run) return state` 那种写法 —— 早退必须是显式的 null，
 * 不能靠返回空对象，否则会把「没变化」误写成「清空字段」。</p>
 */
export function mutateRun(
  conversationId: number,
  fn: (run: ConversationRun) => Partial<ConversationRun> | null
): void {
  useRunStore.setState((state) => {
    const run = state.runs[conversationId] ?? EMPTY_RUN
    const delta = fn(run)
    if (!delta) return {}
    return { runs: { ...state.runs, [conversationId]: { ...run, ...delta } } }
  })
}

/** 丢掉某个会话的运行态（回退 / 切换后重新开始）。 */
export function resetRun(conversationId: number): void {
  useRunStore.setState((state) => {
    if (!(conversationId in state.runs)) return {}
    const runs = { ...state.runs }
    delete runs[conversationId]
    return { runs }
  })
}

/** 清空全部运行态。**不负责 abort**：中断在飞流的职责在 chatStore（它才知道代次）。 */
export function clearAllRuns(): void {
  useRunStore.setState({ runs: {} })
}

/**
 * 取出（并清空）本轮的耗时。
 *
 * <p>「读一次就作废」是刻意的：耗时只在消息落库后被结算一次，留着会被下一轮误用。
 * 会话层在落库后调用它，因此放在本模块而不是 chatStore。</p>
 */
export function takePendingRunDuration(conversationId: number): number | null {
  const ms = getRun(conversationId)?.pendingRunDurationMs ?? null
  if (ms != null) patchRun(conversationId, { pendingRunDurationMs: null })
  return ms
}

/**
 * 收尾一个**正常完成**的回合：清空叙事、归 idle。
 *
 * <p>只收 `done` 态且不在流式中：中断 / 出错要留着气泡给「继续」，仍在跑则不能动。</p>
 */
export function settleCompletedRun(conversationId: number): void {
  mutateRun(conversationId, (run) => {
    if (run.isStreaming || run.status !== 'done') return null
    return {
      status: 'idle',
      steps: [],
      toolResults: {},
      agentMap: {},
      pendingApproval: null,
      approvalExpired: false,
      error: null,
      errorStatus: null,
      errorCode: null,
      doneMessageId: null
    }
  })
}

/**
 * 订阅指定会话的运行态。无运行时返回模块级 `EMPTY_RUN` 常量 ——
 * 引用稳定，不会因为「每次新建空对象」把订阅者拖进无限重渲染。
 */
export function useRun(conversationId: number): ConversationRun {
  return useRunStore((s) => s.runs[conversationId] ?? EMPTY_RUN)
}

/**
 * 订阅单个会话运行态的**一个字段**。
 *
 * <p>为什么需要它：`useRun` 返回整个 run 对象，而流式期间每个 content / reasoning
 * 分片都会 `patchRun` 出一个新对象 —— 拿它只取一个布尔值的组件会跟着每个 token
 * 重渲染（最重的一处是 1,076 行的 ChatInput）。走这里时选择器返回原始值，
 * 值没变则引用没变，订阅者不重渲染。</p>
 *
 * <p><b>约束</b>：`select` 必须返回原始值，或 state 里本来就存在的引用；
 * 不要在里面 `filter` / `map` / 造字面量对象 —— 每次新建的引用永远「变了」，
 * 等于白订阅（与 `EMPTY_RUN` 必须做模块级常量是同一个道理）。</p>
 */
export function useRunSelector<T>(
  conversationId: number,
  select: (run: ConversationRun) => T
): T {
  return useRunStore((s) => select(s.runs[conversationId] ?? EMPTY_RUN))
}
