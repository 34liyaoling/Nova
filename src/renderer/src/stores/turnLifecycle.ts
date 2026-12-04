/**
 * 轮次生命周期 —— 「一轮对话结束时该通知谁、该提交什么」。
 *
 * <p>从 `chatStore.ts` 下沉出来，与 `runState.ts` 同一个理由：流式回调工厂的
 * `onDone` / `onError` 要用 `commitGitTurn` / `notifyMessageComplete` /
 * `finalizeTurn`，而这些原先和 store 私有一同住在 chatStore 里。抽到本模块后，
 * 工厂与 store 都只是**调用方**，谁也不 import 谁。</p>
 *
 * <p>本模块不认识 zustand，只管三件事：记住「本轮的用户消息 id / 工作根」、
 * 在轮末提交 git 快照、把「消息已完 / 文件变更已更新」广播给会话层。
 * 状态全部按 conversationId 隔离，多会话并行不串味。</p>
 */

/** 当前轮的用户消息 id（conversationId → userMessageId）。 */
const turnUserMessageIds = new Map<number, number>()
/** 当前轮的工作根（主进程无法从 SSE 里得知工作目录，只能由渲染层记下）。 */
const runProjectPaths = new Map<number, string | undefined>()
/**
 * 上一轮尚未落地的快照提交。
 *
 * <p>提交是收尾时「发了就不管」的异步操作。若用户在它完成前就发下一条消息，下一轮的
 * 基线提交会与它同时抢同一棵树：用户在这几百毫秒里手改的文件会被卷进上一轮的 post，
 * 回退上一轮时反被删掉。发新一轮前 await 一下，把顺序固定住。</p>
 */
const pendingGitCommits = new Map<number, Promise<unknown>>()

/** 记下本轮的用户消息 id（收到 started 时写入；轮末提交快照用）。 */
export function rememberTurnMessage(conversationId: number, messageId: number): void {
  turnUserMessageIds.set(conversationId, messageId)
}

/** 记下本轮的工作根（发消息时写入）。 */
export function setRunProjectPath(conversationId: number, root: string | undefined): void {
  runProjectPaths.set(conversationId, root)
}

/** 作废本轮的用户消息 id（新一轮开始时调用，见 commitGitTurn 的说明）。 */
export function forgetTurnMessage(conversationId: number): void {
  turnUserMessageIds.delete(conversationId)
}

/** 等上一轮的快照提交落地（发新一轮前调用，避免两轮抢同一棵树）。 */
export async function waitPendingGitCommit(conversationId: number): Promise<void> {
  const pending = pendingGitCommits.get(conversationId)
  if (pending) await pending.catch(() => undefined)
}

/** 登出 / 重置：三张表一起清空。在飞提交的 promise 由它自己的 finally 收尾。 */
export function resetTurnLifecycle(): void {
  turnUserMessageIds.clear()
  runProjectPaths.clear()
  pendingGitCommits.clear()
}

/**
 * 通知会话层刷新消息 / 检查点 / 文件变更。
 *
 * 出错时尤其关键：后端在发 error 之前已把半成品落库为 interrupted，靠这次刷新
 * 把它带回消息列表 —— 否则用户点「继续」触发 sendMessage 重置流式状态后，
 * 原内容会从界面上消失。
 */
export function notifyMessageComplete(conversationId: number): void {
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
export function notifyFileChanges(conversationId: number): void {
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
export async function finalizeTurn(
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

/**
 * 提交本轮的 git 快照。
 *
 * <p>用掉即清：一个轮次只提交一次。留着的话，下一次「在 started 之前就失败」的回合会拿
 * 这个旧 id 再提交一遍，把上一轮的 preSha 改写成当前树 —— 回退点被静默抹平（no-op）。</p>
 */
export function commitGitTurn(conversationId: number): Promise<unknown> | null {
  const messageId = turnUserMessageIds.get(conversationId)
  const root = runProjectPaths.get(conversationId)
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
