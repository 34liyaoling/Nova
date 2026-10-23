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
 * 渲染层用应用主题画一个卡片（可倒计时、可关闭），用户点完回传
 * `sandbox:confirm-reply`。超时由**主进程**判（它才是授权状态的归属），判完同时
 * 发 `sandbox:confirm-close` 让卡片自己收起 —— 这个「能主动收起」正是原生方案
 * 永远做不到的那一步。</p>
 *
 * <p><b>为什么串行</b>：授权是全应用级的决策，同一时刻摆两个框，用户分不清
 * 哪个对应哪条命令。排队后每个框都拿到独立的倒计时，先来的先决定。</p>
 */

export interface ConfirmTarget {
  kind: 'read' | 'write' | 'command'
  target: string
}

/** 渲染层需要知道的一切：它不该再自己推导授权语义。 */
export interface ConfirmPayload {
  id: string
  /** escape = 确知越界；uncertain = 静态推不出来。两者文案与默认值不同。 */
  reason: 'escape' | 'uncertain'
  targets: ConfirmTarget[]
  /** 允许后将被记住的操作类型（按 root 记）。空数组 = 本次一次性放行。 */
  grantKinds: SandboxOpKind[]
  /** 超时毫秒数，由调用方从策略读取后传入（本模块不依赖策略，便于单测）。 */
  timeoutMs: number
  /** 追加的风险说明（例如「完全访问」档位下的措辞差异）。 */
  note?: string
}

export interface ConfirmReply {
  id: string
  approved: boolean
}

interface PendingConfirm {
  id: string
  wc: WebContents
  resolve: (approved: boolean) => void
  timer: NodeJS.Timeout
  settled: boolean
}

interface QueuedConfirm {
  wc: WebContents
  /** 轮到自己时真正发请求。 */
  start: () => void
  /** 排队期间被取消（窗口销毁）：直接以拒绝收尾，不能让它永远 dangling。 */
  cancel: () => void
}

let current: PendingConfirm | null = null
const queue: QueuedConfirm[] = []

function safeSend(wc: WebContents, channel: string, payload: unknown): boolean {
  try {
    if (wc.isDestroyed()) return false
    wc.send(channel, payload)
    return true
  } catch {
    return false
  }
}

function settle(pending: PendingConfirm, approved: boolean, expired: boolean): void {
  if (pending.settled) return
  pending.settled = true
  clearTimeout(pending.timer)
  if (current?.id === pending.id) current = null
  // 超时/外部取消：主动让卡片收起。用户主动回复时不用（卡片自己已在收尾）。
  if (expired) safeSend(pending.wc, 'sandbox:confirm-close', { id: pending.id })
  pending.resolve(approved)
  const next = queue.shift()
  if (next) next.start()
}

/**
 * 请求一次用户确认。**拿不到窗口一律按拒绝处理** —— 没有界面就不该有授权。
 *
 * @param wc 发起操作的渲染进程（来自 IpcMainInvokeEvent.sender）
 */
export function askConfirm(
  wc: WebContents | null | undefined,
  payload: ConfirmPayload
): Promise<boolean> {
  if (!wc || wc.isDestroyed()) return Promise.resolve(false)

  return new Promise<boolean>((resolve) => {
    let done = false
    const finish = (approved: boolean): void => {
      if (done) return
      done = true
      resolve(approved)
    }

    const start = (): void => {
      if (wc.isDestroyed()) {
        finish(false)
        return
      }
      const pending: PendingConfirm = {
        id: payload.id,
        wc,
        resolve: finish,
        timer: setTimeout(() => settle(pending, false, true), payload.timeoutMs),
        settled: false
      }
      current = pending

      const onGone = (): void => settle(pending, false, true)
      wc.once('destroyed', onGone)
      wc.once('render-process-gone', onGone)

      const sent = safeSend(wc, 'sandbox:confirm-request', payload)
      if (!sent) {
        settle(pending, false, true)
        return
      }
      // settle 之后摘掉存活监听，避免长命 wc 上累积 once 监听器。
      const rawResolve = pending.resolve
      pending.resolve = (approved: boolean): void => {
        try {
          wc.removeListener('destroyed', onGone)
          wc.removeListener('render-process-gone', onGone)
        } catch {
          /* 已销毁 */
        }
        rawResolve(approved)
      }
    }

    if (current) queue.push({ wc, start, cancel: () => finish(false) })
    else start()
  })
}

/** 渲染层回传决定。id 不匹配（超时后迟到的点击）返回 ok:false，且不改变任何状态。 */
export function resolveConfirm(reply: ConfirmReply): { ok: boolean; expired: boolean } {
  if (!current || current.id !== reply.id) return { ok: false, expired: true }
  const approved = reply.approved === true
  settle(current, approved, false)
  return { ok: true, expired: false }
}

/**
 * 窗口关闭 / 渲染进程消失时收敛该窗口的待决请求：
 * 正在显示的直接判拒（并让卡片收起），还在排队的从队列移除并以拒绝收尾。
 */
export function cancelConfirmsFor(wc: WebContents): void {
  if (current && current.wc === wc) settle(current, false, true)
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].wc === wc) {
      const [item] = queue.splice(i, 1)
      item.cancel()
    }
  }
}

export function newConfirmId(): string {
  return randomUUID()
}

/**
 * 注册渲染层回复通道。
 *
 * 放在本模块而不是 fileHandlers：reply 的生命周期完全由 current/queue 决定，
 * 拆到别处会让人以为它还能做别的判断（比如鉴权），实际上能做的只有「匹配 id」。
 */
export function registerSandboxConfirmIpc(): void {
  ipcMain.handle('sandbox:confirm-reply', (_event, reply: ConfirmReply) => {
    if (!reply || typeof reply.id !== 'string') return { ok: false, expired: true }
    return resolveConfirm(reply)
  })
}
