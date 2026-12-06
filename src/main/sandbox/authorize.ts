/**
 * 授权决策 —— 所有文件 / 命令操作的**唯一放行入口**。
 *
 * <p>分工：`scopeCheck.ts` 只判「路径越不越界」，`scan.ts` 只拆命令串找越界目标，
 * 本文件把两者与档位（`sandbox/policy.ts`）合成一次决策，并在需要时弹确认框。</p>
 *
 * <p>为什么不继续切碎：判定、确认、记住授权、回落授权粒度四步共享同一份上下文
 * （同一次动作的目标列表与 preApproval 画像），拆开会让参数在多个文件之间来回传递，
 * 反而更容易出现「判的和执行的、记的不是同一条路径」。</p>
 */
import { BrowserWindow, dialog } from 'electron'
import type { ActionProfile, DescribeActionRequest } from '../../shared/types'
import {
  getFileAccess,
  getApprovalPolicy,
  getConfirmTimeoutSec,
  addGrant,
  hasGrant,
  addTargetDecision,
  targetDecisionOf,
  isMcpServerTrusted,
  getLegacyPermission,
  type ApprovalPolicy,
  type SandboxOpKind
} from './policy'
import { askConfirm, newConfirmId, type ConfirmOutcome } from './confirm'
import { matchFileRule, type FileOp } from './fileRules'
import { checkPathInScope, grantScopeOf, type OpKind, type ScopeResult } from './scopeCheck'
import { findEscapingCommandPaths } from './scan'
import {
  normalizeForCompare,
  resolveInProject,
  resolveRootForConversation,
  scopedRootOf
} from '../workspace/scope'

/** 交给 `authorize` 的一次路径范围检查（单文件操作 1 条；命令可多条）。 */
export interface ScopeCheck {
  target: string
  kind: OpKind
  /** 越界被拒时的错误文案（缺省用 checkPathInScope 的 error）。 */
  denyMessage?: string
/**
 * 扫描层判定「落点静态不可知」（shell 变量展开、内联脚本里的路径）。
 *
 * 置真时 {@link authorize} **跳过路径解析**（重判会把 `%USERPROFILE%\x` 经
 * resolve(root,…) 解析成根内的**字面文件名**，把越界洗成范围内），
 * 但**不直接拒绝** —— 交给用户确认一次。
 *
 * 「我推不出来」不等于「我确定它违规」。此前把两者混为一谈，正是
 * `foreach($f in …)`、`$c=Get-Content …` 这类正常命令被硬拒的根源。
 */
  uncertain?: boolean
}

/**
 * 「静态不可确定」检点的内部标记。
 *
 * 不再作为错误文案抛给用户：这类目标现在走「确认一次」的流程（见 confirmUncertain），
 * 而不是直接拒绝。保留一个稳定的字符串只是为了让 violations 收集逻辑能识别它。
 */
const UNCERTAIN_TARGET_ERROR = 'UNCERTAIN_TARGET'
/**
 * 唯一的授权决策入口：所有文件 / 命令操作都必须经此判定。
 * 传入一组待检路径（单文件操作 1 条；run_command 为 cwd + 命令串里的越界路径），
 * 返回与输入同序、已完成符号链接解析的安全路径，调用方以它为准做实际读写。
 * 越界时按档位处理：
 *  - readonly：范围内读放行；读之外的任何操作、或越界读，一律抛错。
 *  - standard（含 `danger-only`）：范围内读写/命令照常；越界（含命令串里的越界路径）
 *              **弹一次确认**，同意后按「目标所在目录 + 操作类型」记住（见 grantScopeOf），
 *              拒绝则抛错。
 *  - 完全访问（`approvalPolicy = 'never'`）：**本地不再弹任何确认框** —— 越界与
 *              「命令看不懂」一律放行。这不是遗漏而是档位语义：用户要的就是不再被问
 *              （详见下方 ② 分支的说明）。deny 规则与只读档仍然生效。
 */
export async function authorize(
  root: string,
  checks: ScopeCheck[],
  window: BrowserWindow | null,
  preApproval?: ActionProfile | null
): Promise<string[]> {
  // 文件访问是**本地**的边界：只读时读写命令一律拒。与后端审批强度无关。
  const fileAccess = getFileAccess()

  if (fileAccess === 'readonly' && checks.some((c) => c.kind !== 'read')) {
    throw new Error(
      '当前为「只读」权限，AI 不能修改文件或执行命令。请在「设置 → 权限」或输入框底部切换。'
    )
  }

  const results = await Promise.all(
    checks.map((c) =>
      // 扫描层已定结论的检点不再进入路径解析：解析会把「静态不可知」洗成
      // 「范围内字面文件名」，等于用重判覆盖扫描结论（见 ScopeCheck.uncertain）。
      c.uncertain
        ? Promise.resolve<ScopeResult>({
            error: UNCERTAIN_TARGET_ERROR,
            safePath: c.target
          })
        : checkPathInScope(root, c.target, c.kind)
    )
  )

  /**
   * 路径规则表优先于范围判定。
   *
   * <p>规则表达的是**例外**：`~/.ssh` 连读都要问、`.env` 不许静默读、`~/.aws` 读可以改不行。
   * 它和"在不在工作目录内"是两个正交的问题 —— 项目里的 `.env` 也在工作目录内，
   * 但它照样是密钥。所以规则先判，判不出结论（null）才落到范围逻辑。</p>
   */
  const opOf = (kind: OpKind): FileOp => (kind === 'read' ? 'read' : 'write')
  const ruleOf = (c: ScopeCheck): ReturnType<typeof matchFileRule> =>
    matchFileRule(c.target, opOf(c.kind))

  // ① deny：直接拒，不给"问一次"的机会 —— 被拒绝的位置本来就不该有替代路径。
  const deniedCheck = checks.find((c) => ruleOf(c)?.verdict === 'deny')
  if (deniedCheck) {
    const hit = ruleOf(deniedCheck)
    throw new Error(
      `该路径被安全规则拒绝（${hit?.rule.note ?? '敏感位置'}）：${deniedCheck.target}`
    )
  }

  /**
   * ② 完全访问（`approvalPolicy = 'never'`）：本地不再产生任何确认。
   *
   * <p><b>「全部免确认」按字面实现</b>。旧实现把它解释成"只免后端逐次审批，
   * 越界仍在本地确认"，于是用户选了完全访问、却被越界框和「命令看不懂」框反复拦住 ——
   * 档位名称与实际行为对不上，是本轮用户反馈的直接原因。</p>
   *
   * <p>这个分支放在 deny 之后、越界判定之前，所以仍有三道闸不受影响：</p>
   * <ol>
   *   <li><b>deny 规则</b>（上面已抛）：用户显式写下的禁令，属于"拒绝"而非"授权"，
   *       不需要任何人点确认就已经生效。业界同口径：Claude Code 的
   *       {@code bypassPermissions} 下 deny 规则依然拦截。</li>
   *   <li><b>只读档</b>（上面已拦）：{@code fileAccess = readonly} 时非读操作一律拒，
   *       那是与审批强度正交的另一维。</li>
   *   <li><b>规则 ask</b> 也在本分支放行 —— 内建规则里 {@code .env} / {@code id_*} /
   *       {@code ~/.ssh} 都是 ask，完全访问下若仍逐个弹框，等于档位没生效
   *       （开发场景里 .env 出现在工作目录里是常态）。</li>
   * </ol>
   *
   * <p>代价必须说清：此档位下 AI 可读写本机任意路径、执行任意命令，没有任何人工闸门。
   * 用户侧文案（设置面板 + 提权确认框）已同步改成这个口径。</p>
   */
  if (getApprovalPolicy() === 'never') {
    return results.map((r) => r.safePath)
  }

  const violations = results
    .map((res, i) => ({ res, check: checks[i] }))
    .filter((v) => v.res.error !== null)

  // ② ask：即使在工作目录内也要问（`.env`、`~/.ssh` 这类）。
  const ruleAsk = checks.filter((c) => ruleOf(c)?.verdict === 'ask')

  if (violations.length === 0 && ruleAsk.length === 0) return results.map((r) => r.safePath)

  // 两类违规必须分开处理：
  //  - hard：确定在根外（绝对路径、上跳、盘符穿越）—— 维持原有策略，越过权限就拒；
  //  - soft：静态推不出来（变量展开、内联脚本）—— 确认一次即可，不再硬拒。
  const hard = violations.filter((v) => !v.check.uncertain)
  const soft = violations.filter((v) => v.check.uncertain)

  /**
   * 审批卡上已经批准过的目标：不再问第二遍。
   *
   * <p>只对**这一次动作**生效（登记表一次性消费，键含命令全文与工作目录）。
   * 路径是否越界的判定没有被跳过 —— 上面已经算完了；这里省的只是"再问一遍"。</p>
   */
  const preApprovedTarget = preApproval
    ? (target: string): boolean => {
        const key = normalizeForCompare(target)
        return preApproval.targets.some((t) => normalizeForCompare(t.path) === key)
      }
    : null

  /** 待确认清单：规则要求问的 + 越界且规则未明确放行的。 */
  const pending: { kind: SandboxOpKind; target: string; fromRule: boolean }[] = []

  for (const c of ruleAsk) {
    pending.push({ kind: c.kind as SandboxOpKind, target: c.target, fromRule: true })
  }

  if (hard.length > 0) {
    // 只读档：越界一律拒。只读没有「可授权的空间」，问了也没意义。
    if (fileAccess === 'readonly') {
      const v = hard[0]
      throw new Error(v.check.denyMessage ?? v.res.error ?? '文件超出沙箱范围')
    }
    for (const v of hard) {
      const hit = ruleOf(v.check)
      if (hit?.verdict === 'allow') continue
      // 产品决定：读越界且没有规则明确要求问 → 不打扰（见 AUTHORIZATION 文档 15.1）。
      if (v.check.kind === 'read' && !hit) continue
      pending.push({ kind: v.check.kind as SandboxOpKind, target: v.check.target, fromRule: false })
    }
  }

  // 同一个目标可能既是「规则要求问」又是「越界」：只问一次，且按规则项处理
  // （规则项不写目录授权，否则一次允许就把整个目录永久放开）。
  const uniquePending = new Map<string, (typeof pending)[number]>()
  for (const item of pending) {
    const key = `${item.kind}|${normalizeForCompare(item.target)}`
    const prev = uniquePending.get(key)
    if (!prev || (!prev.fromRule && item.fromRule)) uniquePending.set(key, item)
  }
  const todo = Array.from(uniquePending.values())

  if (todo.length > 0) {
    // 同一次调用里同一个目录会重复出现（命令串里多个文件）：按目录归一后再问。
    const scoped = await Promise.all(
      todo.map(async (p) => ({ ...p, scope: await grantScopeOf(p.target) }))
    )
    const missing = scoped.filter(
      (s) => !hasGrant(s.scope, s.kind) && !preApprovedTarget?.(s.target)
    )

    if (missing.length > 0) {
      const missingKinds = Array.from(new Set(missing.map((s) => s.kind)))
      const anyRule = missing.some((s) => s.fromRule)
      const outcome = await confirmEscape(
        window,
        missing.map((s) => ({ kind: s.kind, target: s.target })),
        getApprovalPolicy(),
        missingKinds,
        preApproval ? 'new-target' : 'no-card',
        root,
        anyRule
          ? '这里出现在安全规则里（例如私钥目录、.env），所以每次都会确认一次，不会被记住。'
          : undefined
      )
      if (!outcome.approved) {
        // 超时和主动拒绝必须分开报：前者是「没人来得及点」，提示用户后重试是正当的；
        // 后者是用户明确否掉，再试只会重复弹框。
        throw new Error(
          outcome.expired
            ? approvalWaitExpiredMessage(missing[0].target, approvalWaitMs())
            : `用户拒绝了越界操作：${missing[0].target}。\n` +
                `如需访问工作目录外的内容，请先向用户说明用途，` +
                `或请用户把工作目录切换到该路径后重试。`
        )
      }
      // 只有"范围越界"的放行才写成目录授权；规则命中项**不记** ——
      // 否则一次点「允许」就把整个 ~/.ssh 的读取永久放开了。
      const byScope = new Map<string, SandboxOpKind[]>()
      for (const s of missing) {
        if (s.fromRule) continue
        const kinds = byScope.get(s.scope) ?? []
        if (!kinds.includes(s.kind)) kinds.push(s.kind)
        byScope.set(s.scope, kinds)
      }
      const scopes = Array.from(byScope.entries())
      if (scopes.length > 0) {
        // 落盘 = 跨会话的权限变更，必须再过一次原生框：卡片回执可被注入代码自己写，
        // 只凭它就能把「越界一次」变成「这台机器上这些目录永久免问」。
        // 多个目录合并成一次询问，避免一条命令连弹几个系统框。
        const scopeList = scopes.map(([scope]) => scope)
        const allKinds: SandboxOpKind[] = []
        for (const [, list] of scopes) {
          for (const k of list) if (!allKinds.includes(k)) allKinds.push(k)
        }
        const remember = await confirmPersistGrant(window, scopeList, allKinds)
        if (remember) for (const [scope, kinds] of scopes) addGrant(scope, kinds)
      }
    }
  }

  if (soft.length > 0) {
    // 卡上已批准的目标先摘掉：用户的**最新**明确决定优先级高于本会话早先的拒绝。
    // 不这么做会出现「刚在卡上点了允许，执行时却被记着的旧拒绝挡掉」——那比多问一次更难解释。
    const actionable = preApprovedTarget ? soft.filter((v) => !preApprovedTarget(v.check.target)) : soft
    // 本会话已拒绝过的目标：直接拒，不再弹框（模型常见行为是原样重试）
    const deniedBefore = actionable.find((v) => targetDecisionOf(v.check.target) === 'deny')
    if (deniedBefore) {
      throw new Error(uncertainRejectionMessage(deniedBefore.check.target, 'denied-before'))
    }
    // 同一目标在本会话确认过就不再问：一条长命令里常有多个变量，逐条弹窗没法用。
    const pending = actionable.filter((v) => targetDecisionOf(v.check.target) !== 'allow')
    if (pending.length > 0) {
      const outcome = await confirmUncertain(
        window,
        pending.map((v) => v.check.target)
      )
      if (!outcome.approved) {
        // 只有「用户主动拒绝」才记进本会话黑名单；超时是没人来得及点，
        // 记黑名单会让用户补点同意后依然被自拒，等于把一次走神变成永久封禁。
        if (!outcome.expired) {
          for (const v of pending) addTargetDecision(v.check.target, 'deny')
        }
        throw new Error(
          outcome.expired
            ? approvalWaitExpiredMessage(pending[0].check.target, approvalWaitMs())
            : uncertainRejectionMessage(pending[0].check.target, 'cancelled')
        )
      }
      for (const v of pending) addTargetDecision(v.check.target, 'allow')
    }
  }

  return results.map((r) => r.safePath)
}

/** 确认框的等待时长（毫秒），取用户配置（默认 120 秒，设置页可改）。 */
export function confirmTimeoutMs(): number {
  return getConfirmTimeoutSec() * 1000
}

/**
 * 审批等待时长（毫秒）**完全由用户的沙箱设置决定**，不再硬压成固定值。
 *
 * <p>原先这里是 `Math.min(配置, 25s)`：25 秒是为了躲开后端 30 秒的工具窗口，
 * 代价是用户设了 120 秒也不生效。现在改成反过来 —— 用户设多少就等多少，
 * 客户端把这个值随发消息请求上行（`approvalWaitMs`），后端据此把该轮的工具窗口
 * 放宽到「审批等待 + 5 秒余量」，两边用同一个数，既尊重设置也不会把「等人」
 * 误判成「工具超时」。</p>
 *
 * <p>后端窗口有 300 秒的硬顶：客户端上报离谱的值也不会把回合线程占死。</p>
 */
export function approvalWaitMs(): number {
  return confirmTimeoutMs()
}

/** 审批等待超时（没人来得及点）的话术：与「用户主动拒绝」区分开。 */
export function approvalWaitExpiredMessage(target: string, waitMs: number): string {
  return (
    `需要用户确认才能访问：${target}，但等待确认超过 ${Math.round(waitMs / 1000)} 秒，`
    + `操作未执行（不是用户拒绝，是没人来得及点）。\n`
    + `请提示用户在客户端点击「允许」后重新调用；不要原样重复调用同一工具。`
  )
}

/**
 * 「静态不确定的命令」被拒时回给模型的话术。
 *
 * 关键不是告诉它「被拒了」，而是告诉它**下一步该怎么改写**：
 * 只说「用户取消了」，模型最常见的反应是原样重试，用户就会反复看到同一个弹窗。
 */
export function uncertainRejectionMessage(
  target: string,
  reason: 'cancelled' | 'denied-before'
): string {
  const head =
    reason === 'cancelled'
      ? `命令未执行：用户取消了无法静态校验的目标「${target}」。`
      : `命令未执行：目标「${target}」在本会话中已被拒绝过，不再重复询问。`
  return (
    `${head}\n` +
    `请换一种写法，不要原样重试：\n` +
    `1) 读写文件优先用 read_file / write_file / edit_file 工具，并传明确的路径；\n` +
    `2) 命令里把变量展开、循环变量或内联脚本换成显式路径（例如把 $f 换成具体文件名）；\n` +
    `3) 确实需要这条命令时，先向用户说明它要访问哪些路径、为什么，再请用户确认。`
  )
}

/**
 * 取发起操作的 webContents。拿不到就**按拒绝处理**。
 *
 * 刻意不回落到 `BrowserWindow.getFocusedWindow()`：焦点窗口可能是另一个会话，
 * 把 A 会话的越界确认摆到 B 会话上，用户会在错误的上下文里做授权决定。
 * 没有可信的宿主窗口，就不该产生授权。
 */
export function requestingContents(window: BrowserWindow | null): Electron.WebContents | null {
  return window?.webContents ?? null
}

/**
 * 确认「静态无法校验的命令」。
 *
 * 与 confirmEscape 的区别：那个是「确知越界，问你要不要越」，这个是「工具看不懂，
 * 请你判断」。所以文案要说清风险，默认按钮选「取消」。
 */
export async function confirmUncertain(
  window: BrowserWindow | null,
  targets: string[]
): Promise<ConfirmOutcome> {
  return askConfirm(requestingContents(window), {
    id: newConfirmId(),
    reason: 'uncertain',
    targets: targets.map((t) => ({ kind: 'command' as const, target: t })),
    grantKinds: [],
    timeoutMs: approvalWaitMs()
  })
}

/**
 * 越界操作的确认。
 *
 * @param grantKinds 允许后要写入授权的操作类型。**只传本次缺失的那些**：
 *                   已经授权过的类型不再重复授予，也不在弹框里重复罗列。
 * @param approval   只影响文案：审批策略是「全部免确认」时，用户有权知道
 *                   "免掉的只是后端逐次审批，越界仍会在这里问"。
 */
export async function confirmEscape(
  window: BrowserWindow | null,
  violations: { kind: OpKind; target: string }[],
  approval: ApprovalPolicy = 'danger-only',
  grantKinds: SandboxOpKind[] = [],
  /** 为什么还会弹这个框：没有卡，或卡上没覆盖到现在发现的目标。 */
  why?: 'no-card' | 'new-target',
  /** 当前会话的工作目录：框里要显示这条基准线。 */
  workspace?: string,
  /** 调用方补充的说明（例如"这是安全规则命中的位置，不会被记住"）。 */
  extraNote?: string
): Promise<ConfirmOutcome> {
  // 用户最怕的是"我明明点过允许，为什么又问我"。所以每一处**只能**问一次，而且
  // 必须说清这一次为什么又出现：是压根没有审批卡，还是执行时发现了卡上没列出的新目标。
  //
  // 注：`approval === 'never'`（完全访问）走不到这里 —— `authorize` 在越界判定前就
  // 直接放行了。参数保留是因为它同时服务于 future 的其它入口，别在调用点传错档位。
  const notes = [
    why === 'no-card'
      ? '这个工具不在审批名单里（或当前档位不逐次审批），所以只能在这里确认一次。'
      : null,
    why === 'new-target'
      ? '执行时发现了审批卡上未列出的目标，需要你单独确认。'
      : null,
    extraNote ?? null
  ].filter((n): n is string => Boolean(n))

  return askConfirm(requestingContents(window), {
    id: newConfirmId(),
    reason: 'escape',
    targets: violations.map((v) => ({ kind: v.kind, target: v.target })),
    grantKinds,
    timeoutMs: approvalWaitMs(),
    note: notes.length ? notes.join('\n') : undefined,
    workspace
  })
}

/** 「记住这次授权」原生框的等待上限。超时一律按「不记住」收敛。 */
const PERSIST_GRANT_TIMEOUT_MS = 15_000

const GRANT_KIND_LABEL: Record<SandboxOpKind, string> = {
  read: '读取',
  write: '写入',
  command: '命令'
}

/**
 * 把授权写成**持久规则**（落盘、此后所有会话生效）之前，必须过一次主进程原生对话框。
 *
 * <p><b>为什么不能只凭渲染层的确认卡</b>：卡片回执由渲染层回传
 * （`sandbox:confirm-reply`），而被注入的渲染层可以自己回一句「同意」。于是「越界一次」
 * 会被写成「这台机器上这个目录从此免确认」—— 一次注入留下一个跨会话的永久口子，
 * 且用户此后不会再被问第二次，连发现的机会都没有（2026-12-06 审计实测到的现象）。</p>
 *
 * <p>原生对话框由系统绘制、必须真人点击，注入代码点不到。用户拒绝或超时都**不影响
 * 本次操作** —— 刚才的放行已经生效，这里问的只是「要不要记住」，fail-closed 的代价
 * 仅是多问一次。</p>
 *
 * @param scopes 一次动作里所有将被记住的目录（合并成一次询问，避免连弹多个框）
 * @param kinds 本次缺失、即将被记住的操作类型
 */
export async function confirmPersistGrant(
  window: BrowserWindow | null,
  scopes: string[],
  kinds: SandboxOpKind[]
): Promise<boolean> {
  if (!window || window.isDestroyed() || scopes.length === 0) return false
  const kindText = kinds.map((k) => GRANT_KIND_LABEL[k] ?? k).join('、')
  const shown = scopes.slice(0, 3).join('\n')
  const more = scopes.length > 3 ? `\n…等 ${scopes.length} 个位置` : ''
  const opts: Electron.MessageBoxOptions = {
    type: 'question',
    title: '记住这次授权',
    message: '以后不再询问这些位置吗？',
    detail:
      `刚才已放行以下目录的「${kindText}」：\n${shown}${more}\n\n` +
      '选「记住」：以后所有会话都不再询问这里。\n' +
      '选「只这一次」：本次操作照常生效，下次仍会问你。\n' +
      `（${Math.round(PERSIST_GRANT_TIMEOUT_MS / 1000)} 秒内不选，按「只这一次」处理。）`,
    buttons: ['记住', '只这一次'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  }
  try {
    const result = await Promise.race([
      dialog.showMessageBox(window, opts),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), PERSIST_GRANT_TIMEOUT_MS))
    ])
    return result !== null && result.response === 0
  } catch {
    return false
  }
}

export async function confirmElevation(
  event: Electron.IpcMainInvokeEvent,
  detail: string
): Promise<boolean> {
  const win = BrowserWindow.fromWebContents(event.sender)
  const opts: Electron.MessageBoxOptions = {
    type: 'warning',
    title: '权限变更确认',
    message: '放宽 AI 的操作权限？',
    detail,
    buttons: ['允许', '取消'],
    defaultId: 1,
    cancelId: 1
  }
  const result = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
  return result.response === 0
}

/**
 * 提权确认框的正文（两处入口共用：切三档 {@link handleSetPermission} 与切两维
 * {@link handleSetMode} 的 IPC 通道）。
 *
 * <p>抽出来是因为这两处文案曾经各写一份、只改一处就漂移。完全访问的代价必须说准：
 * 那个系统对话框是用户最后一次看到"从此没有任何闸门"的机会。</p>
 */
export function wideningDetail(
  wideningAccess: boolean,
  wideningApproval: boolean,
  nextPolicy: ApprovalPolicy
): string {
  const lines: string[] = []
  if (wideningAccess) lines.push('· 允许修改工作目录内的文件、执行命令')
  if (wideningApproval) lines.push('· 敏感工具不再请求后端审批')
  const tail =
    nextPolicy === 'never'
      ? '· 不再确认越界访问：AI 可读写本机任意路径、执行任意命令，没有任何人工闸门。\n' +
        '安全规则里被设为「拒绝」的位置仍会拒绝；只读档的写限制不受影响。'
      : '访问工作目录之外时仍会逐次请你确认。'
  return `${lines.join('\n')}\n\n${tail}`
}

/**
 * 切换沙箱档位。升级到「完全访问」必须经主进程原生确认弹窗。
 *
 * <p><b>为什么不能只信渲染层</b>：档位状态虽由主进程持有，但入口若无条件执行，
 * 渲染层一旦被攻破即可静默把沙箱开到 full，整个路径/命令沙箱形同虚设
 * （2026-10-13 审查 W-6）。原生弹窗在主进程弹出、由用户在系统对话框上点击，
 * 被攻破的渲染层无法伪造这一次点击 —— 与 {@link confirmEscape} 同一信任模型。
 * 降级（full → standard/readonly）是收紧，无需确认。
 */
export type ReadPathAuthorization =
  | { ok: true; resolvedPath: string; root: string }
  | { ok: false; error: string }

/**
 * 供 MCP 只读工具复用：按会话解析沙箱根，并校验目标路径是否可读。
 *
 * <p>语义与文件工具保持一致：readonly/standard 档越界即拒绝；full 档放行。
 * （这里不做越界交互确认——只读误判成本低，且每次检索都弹窗会淹没用户。）</p>
 */
export async function authorizeReadPathForConversation(
  conversationId: number | undefined,
  target: string
): Promise<ReadPathAuthorization> {
  let root: string
  try {
    root = await resolveRootForConversation(conversationId)
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  const absPath = resolveInProject(root, target)
  const res = await checkPathInScope(root, absPath, 'read')
  // 越界只读是否放行只看「用户是否选择了完全访问」这一条旧语义，
  // 不跟审批强度走：MCP 只读检索每次弹框会把用户淹没。
  if (res.error === null || getLegacyPermission() === 'full') {
    // 一并带出本次用的会话根：MCP 只读直出工具要把同一份根通过 Roots 协议推给
    // server（否则 server 侧按它自己的根判定，会拒绝我们已放行的路径）。
    return { ok: true, resolvedPath: res.safePath, root }
  }
  return { ok: false, error: res.error }
}

/** 一次纯分类结果：只回答问题，不弹框、不落授权。 */
export interface PathClassification {
  inScope: boolean
  root: string
  /** 按会话根展开后的路径（未做 realpath）—— `authorize` 判越界时用的就是这个。 */
  absPath: string
  /** realpath 之后的路径（MCP 会把它交给 server，必须与 server 侧口径一致）。 */
  resolvedPath: string
  reason: string | null
}

/**
 * 把路径按会话根分类 —— **纯查询**，不确认、不写授权。
 *
 * <p>与 {@link authorizeReadPathForConversation} 的区别：那个是"能不能读"的准入
 * （越界会走确认），这个是"在不在里面"的事实。审批卡的画像只要事实：越界本身不是
 * 错误，用户有权知道"它会动到外面的文件"再决定。</p>
 */
export async function classifyPathForConversation(
  conversationId: number | undefined,
  target: string
): Promise<PathClassification | null> {
  if (typeof conversationId !== 'number' || !Number.isInteger(conversationId)) return null
  let root: string
  try {
    root = await resolveRootForConversation(conversationId)
  } catch {
    return null
  }
  const absPath = resolveInProject(root, target)
  const res = await checkPathInScope(root, absPath, 'read')
  return {
    inScope: res.error === null,
    root,
    absPath,
    resolvedPath: res.safePath,
    reason: res.error
  }
}

/**
 * MCP 子进程的起始目录（沙箱基目录）：用户手选根优先，否则默认工作目录根。
 * 与文件沙箱同源，避免子进程从 Electron 进程 cwd 解析相对路径而落到项目之外。
 */
