import { IPC_CHANNELS } from '../../shared/ipcChannels'
import { ipcMain, type WebContents } from 'electron'
import { randomUUID } from 'crypto'
import type { SandboxOpKind } from './policy'

/**
 * 越界 / 不可校验操作的**应用内确认框**。
 *
 * <p><b>为什么不用 `dialog.showMessageBox`</b>：Electron 的原生弹窗一旦显示，
 * 就没有任何 API 能把它关掉。想加「超时自动按取消处理」，只能 `Promise.race` 让它
 * 在代码层面先结束 —— 结果就是框还留在屏幕上，用户过一会儿点「允许」，点击被丢弃，
 * 命令早已按取消返回。用户看到的是「我明明点了允许，Nova 说用户取消」。
 * 而且它是窗口模态：用户离开工位时，整轮任务永久挂住。</p>
 *
 * <p><b>现在的模型</b>：主进程把请求发给渲染层（`sandbox:confirm-request`），
 * 渲染层用应用主题画卡片（可倒计时、可关闭），用户点完回传 `sandbox:confirm-reply`。
 * 超时由**主进程**判（它才是授权状态的归属），判完同时发 `sandbox:confirm-close`
 * 让卡片自己收起 —— 这个「能主动收起」正是原生方案永远做不到的那一步。</p>
 *
 * <p><b>为什么允许并存</b>：早期版本用全局串行队列（同一时刻只摆一个框）避免模态叠加，
 * 代价是多会话并行时 —— A 会话的框没人管，B 会话的越界操作就得排队，最长等到 A 超时
 * （几分钟），用户看到的是「另一个任务莫名其妙卡住」。现在每个请求独立计时、独立收敛，
 * 渲染层把它们列在一起展示（各自有倒计时），互不阻塞。</p>
 */

export interface ConfirmTarget {
  kind: 'read' | 'write' | 'command'
  target: string
}

/** 渲染层需要知道的一切：它不该再自己推导授权语义。 */
export interface ConfirmPayload {
  id: string
  /** escape = 确知越界；uncertain = 静态推不出来。两者文案不同。 */
  reason: 'escape' | 'uncertain'
  targets: ConfirmTarget[]
  /** 允许后将被记住的操作类型（按 root 记）。空数组 = 本次一次性放行。 */
  grantKinds: SandboxOpKind[]
  /** 超时毫秒数，由调用方从策略读取后传入（本模块不依赖策略，便于单测）。 */
  timeoutMs: number
  /** 追加的风险说明（例如「全部免确认」档位下的措辞差异）。 */
  note?: string
  /**
   * 当前会话的工作目录。
   *
   * <p>为什么要在框里显示它：用户判断"这算不算越界"缺的正是这条基准线。
   * 排查时也靠它 —— 「明明拦了/明明没拦」的争论，看一眼根目录就结束了。</p>
   */
  workspace?: string
}

export interface ConfirmReply {
  id: string
  approved: boolean
}

/**
 * 确认结果的三态语义。
 *
 * <p><b>为什么要区分 expired 和 denied</b>：两者对模型是完全不同的信号 ——
 * 「用户点了拒绝」意味着这条路被明确否掉，不该再试；「没人来得及点」只是等待失败，
 * 提示用户后重试是正当的。早期只返回 boolean，两种情况被压成同一句话，模型只能瞎猜。</p>
 */
export interface ConfirmOutcome {
  approved: boolean
  /** true = 计时到点 / 窗口消失导致自动取消（不是用户主动拒绝）。 */
  expired: boolean
}

interface PendingConfirm {
  id: string
  wc: WebContents
  resolve: (outcome: ConfirmOutcome) => void
  timer: NodeJS.Timeout
  settled: boolean
}

/** 在途确认：按 id 索引。允许并存，各自独立计时。 */
const pending = new Map<string, PendingConfirm>()

function safeSend(wc: WebContents, channel: string, payload: unknown): boolean {
  try {
    if (wc.isDestroyed()) return false
    wc.send(channel, payload)
    return true
  } catch {
    return false
  }
}

function settle(item: PendingConfirm, approved: boolean, expired: boolean): void {
  if (item.settled) return
  item.settled = true
  clearTimeout(item.timer)
  pending.delete(item.id)
  // 超时/外部取消：主动让卡片收起。用户主动回复时不用（卡片自己已在收尾）。
  if (expired) safeSend(item.wc, IPC_CHANNELS.SANDBOX_CONFIRM_CLOSE, { id: item.id })
  item.resolve({ approved, expired })
}

/**
 * 请求一次用户确认。**拿不到窗口一律按拒绝处理** —— 没有界面就不该有授权。
 *
 * @param wc 发起操作的渲染进程（来自 IpcMainInvokeEvent.sender）
 */
export function askConfirm(
  wc: WebContents | null | undefined,
  payload: ConfirmPayload
): Promise<ConfirmOutcome> {
  if (!wc || wc.isDestroyed()) return Promise.resolve({ approved: false, expired: false })

  return new Promise<ConfirmOutcome>((resolve) => {
    // 计时从「发出」开始：并存时每个请求都有完整的一段自己的时间，
    // 不存在「排在别人后面、还没显示就已经过期」。
    let item: PendingConfirm
    const timer = setTimeout(() => settle(item, false, true), payload.timeoutMs)
    item = { id: payload.id, wc, resolve, timer, settled: false }

    const onGone = (): void => settle(item, false, true)
    wc.once('destroyed', onGone)
    wc.once('render-process-gone', onGone)

    // 收敛时摘掉存活监听，避免长命 webContents 上累积 once 监听器。
    const rawResolve = item.resolve
    item.resolve = (outcome: ConfirmOutcome): void => {
      try {
        wc.removeListener('destroyed', onGone)
        wc.removeListener('render-process-gone', onGone)
      } catch {
        /* 已销毁 */
      }
      rawResolve(outcome)
    }

    pending.set(item.id, item)
    // 发送失败（渲染层已不可用）立刻按拒绝收敛，不能挂到超时。
    if (!safeSend(wc, IPC_CHANNELS.SANDBOX_CONFIRM_REQUEST, payload)) {
      settle(item, false, true)
    }
  })
}

/**
 * 渲染层回传决定。id 不匹配（超时后迟到的点击）返回 ok:false，且不改变任何状态。
 *
 * <p><b>为什么还要比 sender</b>：`id` 是渲染层能看见的，任何能在那张卡片上写字的代码
 * 都能照着 id 回一句「同意」。单窗口下这与发起者本就是同一个 webContents，比了也不多
 * 一道闸；但一旦出现第二个窗口（预览窗、确认窗、未来的独立审批窗），不比 sender 就
 * 等于允许 A 窗口替 B 窗口签字 —— 那是真正能被利用的跨上下文伪造。这里按「同源同窗」
 * 收口，代价为零。</p>
 */
export function resolveConfirm(
  reply: ConfirmReply,
  sender?: Electron.WebContents
): { ok: boolean; expired: boolean } {
  const item = pending.get(reply.id)
  if (!item) return { ok: false, expired: true }
  // 来源不符：不 settle、不删除，让原窗口仍能正常作答（过期由它自己的计时器负责）。
  if (sender && item.wc !== sender) return { ok: false, expired: false }
  settle(item, reply.approved === true, false)
  return { ok: true, expired: false }
}

/**
 * 窗口关闭 / 渲染进程消失时收敛该窗口的全部待决请求。
 *
 * 并存模型下这里必须遍历：早期串行实现只有「一个 current + 一条队列」，
 * 漏掉任何一个都会让那条工具调用一直挂到超时。
 */
export function cancelConfirmsFor(wc: WebContents): void {
  for (const item of Array.from(pending.values())) {
    if (item.wc === wc) settle(item, false, true)
  }
}

export function newConfirmId(): string {
  return randomUUID()
}

/**
 * 注册渲染层回复通道。
 *
 * 放在本模块而不是 fileHandlers：reply 的生命周期完全由 pending 表决定，
 * 拆到别处会让人以为它还能做别的判断（比如鉴权），实际上能做的只有「匹配 id 与来源窗口」。
 */
export function registerSandboxConfirmIpc(): void {
  ipcMain.handle(IPC_CHANNELS.SANDBOX_CONFIRM_REPLY, (event, reply: ConfirmReply) => {
    if (!reply || typeof reply.id !== 'string') return { ok: false, expired: true }
    return resolveConfirm(reply, event.sender)
  })
}
