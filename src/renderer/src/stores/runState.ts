/**
 * 运行态地基 —— 「一轮对话怎么跑」的最小共享件。
 *
 * <p>从 `chatStore.ts` 下沉出来，为了解开 `streamCallbacks ↔ chatStore` 的环：
 * 流式回调工厂需要 `withRun` / `EMPTY_RUN` / 代次判据，而这三样原先都住在 chatStore 里，
 * 搬工厂就会形成「工厂 import store，store import 工厂」。现在两边都只依赖本模块。</p>
 *
 * <p>类型从 chatStore **只做 type-only 导入**（`ConversationRun` / `AgentRuntimeNode` /
 * `ChatState` 仍声明在那里）：`import type` 编译后被完全擦除，运行期不会真的 require，
 * 所以不构成环。反向依赖只此一处，且只存在于类型层。</p>
 */
import type { AgentRuntimeNode, ChatState, ConversationRun } from './chatStore'

/** 单字段 patch 或基于当前 run 的派生 patch。 */
export type RunPatch =
  | Partial<ConversationRun>
  | ((run: ConversationRun) => Partial<ConversationRun>)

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

/** 按 conversationId 做一次不可变更新，返回可直接交给 zustand set 的 partial。 */
export function withRun(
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
 * 在叙事序里确保「这个子代理有一条标记」。
 *
 * <p>顶层子代理挂主管 steps，嵌套子代理挂父节点的 steps；两处都按 instanceId 判重。
 * 抽成一个函数是因为 `agent_queued` 与 `agent_start` 都要插（前者保证排队的子代理
 * 也有卡片，后者兜住没有排队事件的情形），而两处各写一份判重迟早会写成两张卡。</p>
 */
export function ensureAgentMarker(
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
 * 出错收尾的状态补丁：定格 error 态、收起审批卡、按 runStartedAt 结算耗时。
 *
 * 抽成一处，是让流式回调的 `onError` 与 `sendMessage` 的兜底 catch 共用同一口径 ——
 * 这两条路都会落到 error 态，若各写各的，少暂存耗时、少清审批卡之类的差异迟早显形。
 */
export function errorRunPatch(run: ConversationRun): Partial<ConversationRun> {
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
 * 运行态代次（runs epoch）。
 *
 * resetAllRuns（登出 / 会话过期）时 +1：先 abort 所有在飞 SSE，再让所有「代次过期」
 * 的流式回调与 sendMessage/backtrack 续尾写入失效。没有它，迟到的 onContent 等回调
 * 会经 withRun 的 EMPTY_RUN 兜底把已清空的运行态重新写回（幽灵「运行中」）。
 *
 * <p>不能用导出的 `let`：跨模块赋值不会回写到导出绑定（ESM 只读视图），
 * 所以读写各走一个函数。</p>
 */
let runsEpoch = 0

/** 当前代次。回调工厂用它判断「我这一代还该不该写状态」。 */
export function getRunsEpoch(): number {
  return runsEpoch
}

/** 推进代次：登出 / 重置时调用，让所有在飞回调的写入作废。 */
export function bumpRunsEpoch(): number {
  runsEpoch += 1
  return runsEpoch
}
