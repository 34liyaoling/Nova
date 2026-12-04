/**
 * MCP 调用限流 —— 两层滑动窗口。
 *
 * <p>从 `McpManager.ts` 拆出。两层的口径不同，混在 1,300 行里很难对照：</p>
 * <ul>
 *   <li>第一层「会话 × server」20 次/分钟：单个会话在一轮检索里会连续调用同一个服务，
 *       20 次足够覆盖正常的 describe + 批量检索；再往上通常是模型陷入循环。
 *       该层比全局额度低，让跑偏的会话先被本层拦下，而不是先把整个 server 的额度耗光、
 *       牵连其它并发会话。</li>
 *   <li>第二层「跨会话、按 server」30 次/分钟（沿用配置项 maxCallsPerMinute 的默认值）：
 *       本地 server 是单进程，并发与内存都有限，多个会话叠加时用更宽的总量兜底。</li>
 * </ul>
 * <p>两层都只在**放行时**计数：被拒绝的调用没有真正执行，不该继续消耗额度。</p>
 *
 * <p>`now` 由构造参数注入，便于单测推进时间；`reset()` 供租户切换 / 重启时清空窗口。</p>
 */

/** 滚动窗口长度。 */
export const RATE_WINDOW_MS = 60_000
/** 单会话对单个 server 的每分钟上限。 */
export const PER_CONVERSATION_MAX_CALLS_PER_MINUTE = 20
/** 单个 server 跨会话的每分钟上限（配置项缺省值）。 */
export const DEFAULT_MAX_CALLS_PER_MINUTE = 30

/**
 * 第一层限流的键：`${conversationId}#${server}`。
 * 会话 id 缺失 / 为空时返回 null（= 跳过第一层），绝不把 undefined 建成常驻条目。
 */
export function sessionServerKey(
  conversationId: number | undefined,
  server: string
): string | null {
  const raw = conversationId as unknown
  if (raw === undefined || raw === null) return null
  if (typeof raw === 'string' && raw.trim() === '') return null
  return `${String(raw)}#${server}`
}

export interface RateDecision {
  ok: boolean
  /** 被拒时给用户的文案（会直接回给模型，所以要写清「哪个上限」）。 */
  error?: string
}

export class CallRateLimiter {
  private readonly callTimes = new Map<string, number[]>()
  private readonly sessionCallTimes = new Map<string, number[]>()

  constructor(private readonly now: () => number) {}

  /**
   * 判定本次调用是否放行；放行时**同时记账**（两层一起记）。
   *
   * <p>记账放在这里而不是调用方，是为了让「两层都放行才计数」这条不变量只有一处实现 ——
   * 以前它在 invoke 里手写，任何人加一个提前返回就会让被拒的调用也吃掉额度。</p>
   */
  check(server: string, conversationId: number | undefined, maxPerMinute: number): RateDecision {
    const now = this.now()

    // 第一层：会话 × server。没有会话上下文时跳过（绝不拿 undefined 当 key）。
    const sessionKey = sessionServerKey(conversationId, server)
    let sessionTimes: number[] | null = null
    if (sessionKey !== null) {
      sessionTimes = this.windowTimes(this.sessionCallTimes, sessionKey, now)
      if (sessionTimes.length >= PER_CONVERSATION_MAX_CALLS_PER_MINUTE) {
        return {
          ok: false,
          error: `该会话对 ${server} 服务的调用过于频繁（每分钟上限 ${PER_CONVERSATION_MAX_CALLS_PER_MINUTE} 次），本次未执行`
        }
      }
    }

    // 第二层：跨会话、按 server 的总量。
    const serverTimes = this.windowTimes(this.callTimes, server, now)
    if (serverTimes.length >= maxPerMinute) {
      return {
        ok: false,
        error: `${server} 服务整体调用过于频繁（每分钟上限 ${maxPerMinute} 次），本次未执行`
      }
    }

    if (sessionKey !== null && sessionTimes) {
      sessionTimes.push(now)
      this.sessionCallTimes.set(sessionKey, sessionTimes)
    }
    serverTimes.push(now)
    this.callTimes.set(server, serverTimes)
    return { ok: true }
  }

  /** 租户切换 / 全量重启时清空窗口。 */
  reset(): void {
    this.callTimes.clear()
    this.sessionCallTimes.clear()
  }

  /**
   * 断开某个 server 时清掉它的窗口：既清 server 级，也清所有「会话 × 该 server」级。
   *
   * <p>拆分前 detach() 里遍历的是 server 级 Map，却用 `${id}#${server}` 去删，key 永远对不上，
   * 会话级窗口从来没有被清过 —— server 重启后旧会话的额度仍是满的。这里一并修掉。</p>
   */
  forgetServer(server: string): void {
    this.callTimes.delete(server)
    const suffix = `#${server}`
    for (const key of Array.from(this.sessionCallTimes.keys())) {
      if (key.endsWith(suffix)) this.sessionCallTimes.delete(key)
    }
  }

  /**
   * 滚动窗口取数：丢掉 60 秒之前的条目；数组清空后从 Map 删除，避免长跑内存泄漏。
   * 返回的数组与 Map 中是同一引用（未被删除时），追加后需 set 回去。
   */
  private windowTimes(store: Map<string, number[]>, key: string, now: number): number[] {
    const times = store.get(key) ?? []
    while (times.length > 0 && now - times[0] > RATE_WINDOW_MS) times.shift()
    if (times.length === 0) store.delete(key)
    return times
  }
}
