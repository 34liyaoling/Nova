import type { ActionProfile } from '../../shared/types'

/**
 * 「用户已经在审批卡上批准过这个动作」的**短期登记表**。
 *
 * <h3>它解决的问题</h3>
 * 一次 `run_command` 会被两个引擎先后判一次：后端判「要不要弹审批卡」（只看命令首词），
 * 主进程 `authorize` 判「路径越不越界」（只看目标路径）。两个判定彼此看不见，
 * 于是用户为同一条命令点两次允许 —— 第二次的文案还长得不一样，像是系统没记住。
 *
 * <p>有了这张表，卡上点「允许」就等于把**这条动作**（按 {@link ActionProfile.key}
 * 精确到命令 + 工作目录）登记为已批准；执行侧 `authorize` 据此跳过针对同一批目标的
 * 二次询问。</p>
 *
 * <h3>边界（重要）</h3>
 * <ul>
 *   <li><b>一次性</b>：取用即删。用户批的是「这一次」，不是「这类永远」—— 后者由
 *       `policy.ts` 的 rules / grants 承担，两者不混。</li>
 *   <li><b>必须精确匹配</b>：键含命令全文与工作目录。换了命令或换了目录就是另一件事，
 *       照样走原有确认流程（这是「批 A 行 B」的防线）。</li>
 *   <li><b>不扩大权限</b>：命中只跳过「问」，不放宽任何判定。`readonly` 档的硬拒在
 *       过滤之前就发生了，这里改不了它。</li>
 *   <li><b>不新增攻击面</b>：渲染层本来就能替自己回复 `sandbox:confirm-reply`，
 *       即「自己批准自己的确认框」。本表不让它多获得任何能力，只是让同一件事
 *       只需要说一次。</li>
 * </ul>
 *
 * <p>只登记由主进程算出来的键（`issueActionProfile`），`registerApproval` 会校验
 * 键确实发放过 —— 这不是安全边界，是为了防住实现 bug（比如前端传了拼错的键）。</p>
 */

/** 画像有效期：从下发给前端到用户点「允许」的时间窗。 */
const ISSUED_TTL_MS = 5 * 60_000
/** 批准的存活时间：工具调用通常在批准后几秒内发生，留一段余量应付慢网络。 */
const APPROVAL_TTL_MS = 3 * 60_000
/** 在途画像上限：一个会话最多几条审批卡，64 足够且能挡住泄漏式增长。 */
const MAX_ISSUED = 64

interface IssuedEntry {
  profile: ActionProfile
  conversationId: number
  issuedAt: number
}

interface ApprovalEntry {
  conversationId: number
  expiresAt: number
}

const issued = new Map<string, IssuedEntry>()
const approvals = new Map<string, ApprovalEntry>()

function prune(now: number): void {
  // 用 forEach 而不是 for…of：tsconfig 的 target 低于 es2015，直接迭代 Map 会报 TS2802。
  issued.forEach((entry, key) => {
    if (now - entry.issuedAt > ISSUED_TTL_MS) issued.delete(key)
  })
  approvals.forEach((entry, key) => {
    if (now > entry.expiresAt) approvals.delete(key)
  })
  // 仍然超限：按插入顺序丢掉最老的（Map 保持插入序）。
  while (issued.size > MAX_ISSUED) {
    const oldest = issued.keys().next()
    if (oldest.done) break
    issued.delete(oldest.value)
  }
}

/** 登记一份刚下发给渲染层的画像。执行侧只会接受登记过的键。 */
export function issueActionProfile(profile: ActionProfile, conversationId: number): void {
  const now = Date.now()
  prune(now)
  issued.set(profile.key, { profile, conversationId, issuedAt: now })
}

/**
 * 用户点了「允许」：把该动作标记为已批准（一次性）。
 *
 * @returns false 表示这个键没发放过 / 不属于该会话 —— 调用方据此照常走确认流程，
 *          不报错、不弹框（宁可多问一次，也不能凭一个来路不明的键放行）。
 */
export function registerApproval(key: string, conversationId: number): boolean {
  const now = Date.now()
  prune(now)
  if (typeof key !== 'string' || !key) return false
  const entry = issued.get(key)
  if (!entry || entry.conversationId !== conversationId) return false
  approvals.set(key, { conversationId, expiresAt: now + APPROVAL_TTL_MS })
  return true
}

/**
 * 执行侧取用批准：命中即消费（一次性）。
 *
 * <p>取不到不抛错 —— 调用方据此退回原有确认流程。这是「登记表坏了也不影响安全，
 * 只影响体验」的设计。</p>
 */
export function takeApproval(key: string | undefined, conversationId: number | undefined): ActionProfile | null {
  if (typeof key !== 'string' || !key) return null
  if (typeof conversationId !== 'number') return null
  const now = Date.now()
  prune(now)
  const entry = approvals.get(key)
  if (!entry) return null
  const profile = issued.get(key)?.profile ?? null
  approvals.delete(key)
  issued.delete(key)
  if (!profile || entry.conversationId !== conversationId) return null
  return profile
}

/**
 * 窥视一份已下发的画像（**不消费**）。
 *
 * <p>用途：用户点「不再审核」时，要把卡上列出的那些目录一并持久化。授予范围必须
 * **严格等于卡上列出的目标** —— 所以只能按 key 取回主进程自己算过的那份画像，
 * 不接受渲染层直接给一组路径（那就成了一条"随便授权任意目录"的通道）。</p>
 */
export function issuedProfileOf(key: string, conversationId: number): ActionProfile | null {
  const now = Date.now()
  prune(now)
  if (typeof key !== 'string' || !key) return null
  const entry = issued.get(key)
  if (!entry || entry.conversationId !== conversationId) return null
  return entry.profile
}

/** 仅供单测 / 诊断：清空两张表。 */
export function __resetApprovalsForTests(): void {
  issued.clear()
  approvals.clear()
}
