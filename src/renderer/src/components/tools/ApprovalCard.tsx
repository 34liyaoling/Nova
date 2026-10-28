import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check, CheckCheck, Clock, Loader2, ShieldOff, X } from 'lucide-react'
import { Badge, Button } from '@/components/ui'
import { showToast } from '@/components/ui'
import {
  toolActionIcon,
  IconStatusSuccess,
  IconStatusError,
} from '@/components/icons/NovaIcons'
import { useChatStore, useRun } from '@/stores/chatStore'
import { DANGEROUS_TOOLS } from '@/utils/constants'
import { isSafeCommandVerb, RULE_IMMUNE_TOOLS } from '@shared/types'
import type { ActionProfile } from '@shared/types'
import { getToolLabel } from './ToolCallCard'
import { cn } from '@/utils/cn'

export interface ApprovalCardProps {
  conversationId: number
}

// ──────────────────────────────────────────────────────────────────────────
// Helpers: 工具名 → 中文动作 / 参数中文标签
// ──────────────────────────────────────────────────────────────────────────

const TOOL_ACTION_MAP: Record<string, string> = {
  delete_file: '删除文件',
  run_command: '执行命令',
  write_file: '写入文件',
  edit_file: '编辑文件',
  create_file: '创建文件',
  read_file: '读取文件',
  list_directory: '浏览目录',
  run_skill: '执行技能',
}

const ARG_KEY_LABELS: Record<string, string> = {
  path: '路径',
  command: '命令',
  content: '内容',
  oldText: '原文本',
  newText: '新文本',
  cwd: '工作目录',
  name: '技能名',
  file: '附加文件',
  tool: '子工具',
  arguments: '参数',
}

interface FormattedArg {
  key: string
  value: string
}

/** 参数可能是 JSON 字符串或已解析对象，统一成可展示的键值对。 */
function formatArguments(raw?: string | Record<string, unknown>): FormattedArg[] {
  if (!raw) return []

  let obj: Record<string, unknown>
  if (typeof raw === 'object') {
    obj = raw
  } else {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return [{ key: '参数', value: raw }]
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return [{ key: '参数', value: String(parsed) }]
    }
    obj = parsed as Record<string, unknown>
  }

  return Object.entries(obj).map(([key, val]) => ({
    key: ARG_KEY_LABELS[key] ?? key,
    value:
      typeof val === 'string'
        ? val
        : typeof val === 'object' && val !== null
          ? JSON.stringify(val)
          : String(val),
  }))
}

/** 倒计时文案：分钟级用 mm:ss，最后一分钟更直观。 */
function formatRemaining(sec: number): string {
  if (sec < 60) return `${sec} 秒`
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/** 按工具名取动作图标（与时间线共用同一套，审批卡上看到的形状 = 时间线上看到的形状）。 */
function ActionIcon({ toolName }: { toolName?: string }) {
  const Icon = toolActionIcon(toolName)
  return <Icon className="h-4 w-4" />
}

/**
 * 从参数里解出画像需要的三样东西：命令原文、cwd、以及**完整 args**。
 *
 * <p>为什么要整份 args：MCP 工具的路径藏在 schema 声明的参数里（`path` / `file_path`…），
 * 而且 `mcp__x__call` 的子工具名本身也在 args 里。只传 command 拿不到这些。</p>
 */
function readToolArgs(raw?: string | Record<string, unknown>): {
  command: string
  cwd?: string
  args: Record<string, unknown>
} {
  const empty = { command: '', args: {} as Record<string, unknown> }
  if (!raw) return empty
  let obj: Record<string, unknown>
  if (typeof raw === 'object') {
    obj = raw
  } else {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty
      obj = parsed as Record<string, unknown>
    } catch {
      return empty
    }
  }
  return {
    command: typeof obj.command === 'string' ? obj.command : '',
    cwd: typeof obj.cwd === 'string' && obj.cwd.trim() ? obj.cwd : undefined,
    args: obj
  }
}

/**
 * 动作画像的**结论行**。
 *
 * <p>审批卡原来只把参数原文摊开给用户看 —— 三行 `rm` / `-rf` / `D://项目` 是数据，
 * 不是结论。这里把它翻成一句人能直接用来做决定的话，并标出**依据**：
 * 结论一样但依据不同，可信度差得远（"服务自己声明的"和"我们按工具名猜的"不是一回事）。</p>
 */
function ActionVerdict({
  profile,
  onTrust
}: {
  profile: ActionProfile
  /** 仅 MCP：把该服务标记为信任（只读工具以后不再逐次询问）。 */
  onTrust?: () => void
}): JSX.Element {
  if (profile.kind === 'mcp') return <McpVerdict profile={profile} onTrust={onTrust} />

  const outside = profile.targets.filter((t) => t.reason === 'out-of-scope')
  const opaque = profile.targets.filter((t) => t.reason !== 'out-of-scope')
  const shown = outside.slice(0, 3)
  const rest = outside.length - shown.length

  const risky = outside.length > 0 || profile.irreversible
  const warn = !risky && opaque.length > 0
  const tone = risky
    ? 'border-destructive/30 bg-destructive/5 text-destructive'
    : warn
      ? 'border-amber-500/30 bg-amber-500/5 text-amber-700 dark:text-amber-400'
      : 'border-border/70 bg-surface-sunken text-muted-foreground'

  const title = outside.length
    ? `会访问 ${outside.length} 个工作目录外的位置`
    : opaque.length
      ? '该命令无法静态校验路径'
      : '只会在工作目录内操作'

  return (
    <div className={cn('mt-3 rounded-lg border px-3 py-2 text-xs', tone)}>
      <div className="flex items-start gap-2">
        {risky || warn ? (
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        ) : (
          <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium">{title}</p>
          {shown.length > 0 ? (
            <ul className="space-y-0.5 font-mono text-[11px] text-foreground/80">
              {shown.map((t) => (
                <li key={t.path} className="break-all">
                  {t.path}
                </li>
              ))}
              {rest > 0 ? <li className="text-muted-foreground">…另有 {rest} 个</li> : null}
            </ul>
          ) : null}
          {opaque.length > 0 && outside.length > 0 ? (
            <p className="text-[11px] text-foreground/70">
              另有 {opaque.length} 个目标因变量展开或内联脚本无法提前确定。
            </p>
          ) : null}
          {opaque.length > 0 && outside.length === 0 ? (
            <p className="text-[11px] text-foreground/70">
              命令含变量或内联脚本，落点要等执行时才成形 —— 无法提前确认它碰哪些文件。
            </p>
          ) : null}
          {profile.irreversible ? (
            <p className="text-[11px]">包含不可逆操作（删除 / 覆盖 / 外发），执行后无法撤销。</p>
          ) : null}
        </div>
      </div>
    </div>
  )
}

/** MCP 动作的结论行：说的是"它会做什么、依据是什么"，而不是"它叫什么工具"。 */
function McpVerdict({
  profile,
  onTrust
}: {
  profile: ActionProfile
  onTrust?: () => void
}): JSX.Element {
  const mcp = profile.mcp
  const outside = profile.targets
  const risky = profile.irreversible
  const unknown = profile.effect === 'unknown'

  const title =
    profile.effect === 'read'
      ? '只读操作，不修改任何东西'
      : profile.effect === 'additive'
        ? '会新增内容，不覆盖已有内容'
        : profile.effect === 'destructive'
          ? '可能覆盖或删除，执行后无法撤销'
          : '这个工具没有声明自己的行为'

  const basisLine =
    profile.basis === 'annotation'
      ? `依据：${mcp?.server ?? '该服务'} 自己声明的行为（你已信任该服务）`
      : profile.basis === 'heuristic'
        ? '依据：工具名的写类特征（该服务未声明行为）'
        : '依据：该服务未声明行为，按最坏情况处理'

  const tone = risky
    ? 'border-destructive/30 bg-destructive/5 text-destructive'
    : unknown
      ? 'border-amber-500/30 bg-amber-500/5 text-amber-700 dark:text-amber-400'
      : 'border-border/70 bg-surface-sunken text-muted-foreground'

  return (
    <div className={cn('mt-3 rounded-lg border px-3 py-2 text-xs', tone)}>
      <div className="flex items-start gap-2">
        {risky || unknown ? (
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        ) : (
          <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium">
            {title}
            {mcp ? <span className="ml-1.5 font-mono text-[11px] opacity-70">{mcp.tool}</span> : null}
          </p>
          {outside.length > 0 ? (
            <ul className="space-y-0.5 font-mono text-[11px] text-foreground/80">
              {outside.slice(0, 3).map((t) => (
                <li key={t.path} className="break-all">
                  工作目录外：{t.path}
                </li>
              ))}
            </ul>
          ) : null}
          {mcp?.external ? (
            <p className="text-[11px] text-foreground/70">
              会与外部系统交互（{mcp.server}）—— 风险不在本地文件上，点之前请确认这一步是否必要。
            </p>
          ) : null}
          <p className="text-[11px] text-foreground/60">{basisLine}</p>
          {!mcp?.trusted && onTrust && mcp ? (
            <button
              type="button"
              onClick={onTrust}
              className="text-[11px] text-foreground/80 underline decoration-dotted underline-offset-2 hover:text-foreground"
            >
              信任「{mcp.server}」的只读工具（以后不再逐次询问）
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}

/**
 * 「本轮内允许」的记忆范围：命令类收窄到**首词**，其余按工具。
 *
 * <p>用户点的是眼前这一条命令，而 `always` 的语义是"这一轮所有命令都别问" ——
 * 那比他同意的大得多（`dir` 的点击顺带放开了 `git push`）。首词拿不到
 * （解析不出、或是破坏性动词）时降级成一次性：宁可下次再问，也不替他记下
 * 一条自己都说不清的授权。</p>
 */
function rememberOf(
  remember: 'always' | undefined,
  toolName: string | undefined,
  profile: ActionProfile | null
): 'always' | `command:${string}` | undefined {
  if (remember !== 'always') return undefined
  if (toolName !== 'run_command') return 'always'
  const verb = profile?.verb
  if (!verb || !isSafeCommandVerb(verb)) return undefined
  return `command:${verb}`
}

// ──────────────────────────────────────────────────────────────────────────
// 内联授权卡片：随消息流出现在对话末尾，不遮挡内容（Trae 式）
// ──────────────────────────────────────────────────────────────────────────

export function ApprovalCard({ conversationId }: ApprovalCardProps) {
  const run = useRun(conversationId)
  const pendingApproval = run.pendingApproval
  const approvalExpired = run.approvalExpired
  const submitApproval = useChatStore((s) => s.submitApproval)
  const [submitting, setSubmitting] = useState(false)
  // 提交成功后 store 会立刻清掉 pendingApproval，卡片若跟着消失，用户点完「允许」
  // 只会看到卡片凭空不见。本地短暂保留一个收尾态，给出「决定已生效」的确认。
  // note 是"这个决定之外附带的信息"（本轮不再询问 / 以后不再询问 xx 命令）。
  // 早先这些是丢给右上角 toast 的，但点完按钮后视线还在卡片上，抬头去角落找一行字
  // 才是真正的断点 —— 现在收尾态和附带信息都留在原地。
  const [settled, setSettled] = useState<null | {
    approved: boolean
    action: string
    note?: string
  }>(null)

  useEffect(() => {
    if (!settled) return
    const timer = setTimeout(() => setSettled(null), 1600)
    return () => clearTimeout(timer)
  }, [settled])

  // 失败信息也一样：卡片还在原地等着用户再选一次，提示就该出现在按钮旁边，
  // 而不是让用户去屏幕上别的地方找一行红字。
  const [cardError, setCardError] = useState<string | null>(null)
  useEffect(() => setCardError(null), [pendingApproval?.toolCallId])

  // ── 倒计时：计时权在本地（用户设置 confirmTimeoutSec），后端只等结果 ──
  // 归零后主动上报「超时」，而不是靠后端兜底期限收尾 —— 这样卡片一到期，
  // 后端立刻就能进入下一轮，不用再多等几分钟。
  const timeoutSecRef = useRef<number | null>(null)
  const [remainingSec, setRemainingSec] = useState<number | null>(null)
  const expiredFiredRef = useRef(false)

  useEffect(() => {
    let alive = true
    window.nova
      ?.getSandboxSettings?.()
      .then((s) => {
        if (!alive) return
        const sec = Math.max(1, Math.round(s?.confirmTimeoutSec ?? 0))
        timeoutSecRef.current = sec
        // 设置读得比卡片晚：把还没开始走的倒计时补上。
        setRemainingSec((prev) => (prev == null ? sec : prev))
      })
      .catch(() => {
        // 读不到设置就按 UI 默认值走，不影响卡片本身的可用性。
      })
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    if (!pendingApproval?.toolCallId) {
      setRemainingSec(null)
      return
    }
    expiredFiredRef.current = false
    setRemainingSec(timeoutSecRef.current ?? 120)
  }, [pendingApproval?.toolCallId])

  useEffect(() => {
    if (!pendingApproval?.toolCallId || remainingSec == null || remainingSec <= 0) return
    const timer = setTimeout(() => setRemainingSec((s) => (s == null ? null : s - 1)), 1000)
    return () => clearTimeout(timer)
  }, [pendingApproval?.toolCallId, remainingSec])

  useEffect(() => {
    if (!pendingApproval?.toolCallId || remainingSec == null || remainingSec > 0) return
    // 用户已经点过按钮（提交在途）：以用户的决定为准，不再补发「超时」。
    if (submitting) return
    if (expiredFiredRef.current) return
    expiredFiredRef.current = true
    // 不弹「已允许/已拒绝」的收尾提示：store 会把卡片原位转成「已超时自动拒绝」。
    // 失败（后端已提前收尾 / 网络断）也不再打扰用户 —— 卡片已过期，重试没有意义。
    void submitApproval(
      conversationId,
      pendingApproval.toolCallId,
      false,
      undefined,
      undefined,
      true
    ).catch(() => {})
  }, [remainingSec, submitting, pendingApproval?.toolCallId, conversationId, submitApproval])

  const toolName = pendingApproval?.toolName
  const action = toolName ? (TOOL_ACTION_MAP[toolName] ?? getToolLabel(toolName)) : '执行操作'

  /**
   * 动作画像：**渲染前**先算出来，卡面才能写结论而不是原文。
   *
   * <p>取不到（非命令工具 / 画像计算失败）就退回原来的「按工具名判风险」，
   * 绝不因为画像失败而让卡片不可用 —— 画像只是呈现增强。</p>
   */
  const [profile, setProfile] = useState<ActionProfile | null>(null)
  /** 在途的画像请求：用户点得比往返快时，approve 要等它落地再登记。 */
  const profileRequestRef = useRef<Promise<ActionProfile | null> | null>(null)

  useEffect(() => {
    setProfile(null)
    profileRequestRef.current = null
    const pa = pendingApproval
    if (!pa?.toolCallId || !pa.toolName) return
    const { command, cwd, args } = readToolArgs(pa.arguments)
    // 命令类必须真的有命令；MCP 类没有命令，靠 args 里的路径与子工具名。
    if (pa.toolName === 'run_command' && !command.trim()) return

    const describe = window.nova?.describeSandboxAction
    if (!describe) return
    let alive = true
    const request: Promise<ActionProfile | null> = describe({
      tool: pa.toolName,
      command,
      cwd,
      args,
      conversationId
    })
      .then((res) => (res?.ok ? res.profile : null))
      .catch(() => null)
    profileRequestRef.current = request
    void request.then((next) => {
      if (alive && next) setProfile(next)
    })
    return () => {
      alive = false
      profileRequestRef.current = null
    }
  }, [pendingApproval?.toolCallId, pendingApproval?.toolName, conversationId])

  /**
   * 高风险判定：有画像就按**动作**判（`dir` 不再是高风险、`rm -rf D:\` 才是），
   * 没有画像才退回按工具名。
   *
   * <p>原来只看 `DANGEROUS_TOOLS` 里有没有 `run_command`，于是每一条命令都顶着红徽章 ——
   * 一枚永远亮着的警示等于没有警示。</p>
   */
  const isDangerous = profile
    ? profile.irreversible
    : toolName
      ? DANGEROUS_TOOLS.includes(toolName) || toolName.startsWith('mcp__')
      : false

  const args = useMemo(
    () => formatArguments(pendingApproval?.arguments),
    [pendingApproval?.arguments]
  )

  const decide = useCallback(
    async (
      approved: boolean,
      remember?: 'always' | `command:${string}`,
      note?: string
    ) => {
      if (!pendingApproval?.toolCallId) return
      setSubmitting(true)
      try {
        const ok = await submitApproval(
          conversationId,
          pendingApproval.toolCallId,
          approved,
          undefined,
          remember
        )
        if (!ok) {
          // 后端已判超时（409）：卡片已由 store 转成「已超时」，这里不能再报成功
          showToast('info', '这次授权已超时，操作已按取消处理')
          return
        }
        // 成功路径不弹 toast：反馈就留在卡片原位（settled），
        // 否则同一件事在屏幕上出现两次、还分处两个角落。
        setSettled({ approved, action, note })
      } catch {
        setCardError('提交授权结果失败，请重试')
      } finally {
        setSubmitting(false)
      }
    },
    [pendingApproval, conversationId, submitApproval, action]
  )

  /**
   * 把该 MCP 服务标记为信任。
   *
   * <p>语义是"我相信它不会谎报自己只读"—— 开启后，它声明只读的子工具会以
   * 免审批形态暴露（`mcp_ro__*`），不再逐次打扰。所以主进程会弹**系统**确认框，
   * 这里只负责发起与反馈。</p>
   */
  const trustServer = useCallback(async (): Promise<void> => {
    const server = profile?.mcp?.server
    if (!server) return
    try {
      const res = await window.nova?.setSandboxMcpTrust?.(server, true)
      if (!res?.ok) {
        showToast('info', '已取消，未改变信任设置')
        return
      }
      showToast('success', `已信任「${server}」：它的只读工具以后不再逐次询问`)
    } catch {
      showToast('error', '设置信任失败，请重试')
    }
  }, [profile])

  /**
   * 「允许」的统一入口：**先登记画像，再放行本次**。
   *
   * <p>登记是一次性的，只让执行侧不再为同一批目标弹第二张卡 —— 它不放宽任何判定
   * （键含命令全文与工作目录，换命令换目录都不命中）。登记失败不阻断批准：
   * 大不了执行时多问一次，那比"点了允许却什么都没提交"好。</p>
   *
   * <p>顺序不能反：先放行后登记的话，执行可能已经跑完，登记就永远用不上，
   * 用户点了允许却还是被问第二遍。</p>
   */
  const approve = useCallback(
    async (remember?: 'always', note?: string) => {
      // 用户点得比画像往返快时先等它落地 —— 否则这一次登记不上，执行侧仍会再问一遍，
      // 而这正是本改造要消掉的现象。
      const current =
        profile ?? (profileRequestRef.current ? await profileRequestRef.current : null)
      if (current) {
        try {
          await window.nova?.registerSandboxApproval?.(current.key, conversationId)
        } catch {
          // 登记失败：执行侧会照常再确认一次，不需要在此打扰用户。
        }
      }
      await decide(true, rememberOf(remember, toolName, current), note)
    },
    [profile, toolName, conversationId, decide]
  )

  /**
   * 「不再审核」= 给这个工具写一条 allow 规则，然后放行本次。
   *
   * <p>顺序：先写规则、再放行。反过来的话，规则写失败时本次已经被放行，
   * 用户会以为"以后都不问了"，实际下次照样弹。</p>
   *
   * <p>免疫工具（run_command / delete_file）不渲染这个按钮：后端会忽略那些规则，
   * 点了也不生效，等于骗用户。</p>
   */
  const allowForever = useCallback(
    async (commandPrefix?: string): Promise<void> => {
      if (!toolName) return
      try {
        const res = await window.nova.upsertSandboxRule({
          tool: toolName,
          action: 'allow',
          ...(commandPrefix ? { commandPrefix } : {})
        })
        if (!res.ok) {
          setCardError('这个工具不能被规则放宽')
          return
        }
        // 「不再审核」的语义是"以后别再问我这件事"，所以路径那半边也要一起记住：
        // 卡上列出的越界目录直接持久化为授权，否则用户点完它还是会为同一条命令弹越界框。
        if (profile && profile.targets.length > 0) {
          try {
            await window.nova?.grantSandboxActionTargets?.(profile.key, conversationId)
          } catch {
            // 授权没写成不影响本次放行，只是下次还会问路径 —— 不打断用户。
          }
        }
        // 规则已写成功，接着放行本次；「以后不再询问 X」并入收尾态，
        // 不再单独弹一条 toast（那会和「已允许」并排堆在角落，读起来像两件事）。
        await approve('always', commandPrefix ? `以后不再询问 ${commandPrefix} 命令` : '以后不再询问这个工具')
      } catch {
        setCardError('保存规则失败，请重试')
      }
    },
    [toolName, approve, profile, conversationId]
  )

  /** run_command 的"不再审核"收窄到命令首词：免疫挡的是工具级放开，挡不住收窄后的前缀。 */
  const commandVerb = useMemo(() => {
    const raw = pendingApproval?.arguments
    if (!raw) return null
    try {
      const obj = typeof raw === 'string' ? (JSON.parse(raw) as Record<string, unknown>) : (raw as Record<string, unknown>)
      const cmd = typeof obj.command === 'string' ? obj.command.trim() : ''
      if (!cmd) return null
      let first = cmd.split(/\s+/)[0]
      const slash = Math.max(first.lastIndexOf('/'), first.lastIndexOf('\\'))
      if (slash >= 0) first = first.slice(slash + 1)
      if (first.toLowerCase().endsWith('.exe')) first = first.slice(0, -4)
      const verb = first.toLowerCase()
      return isSafeCommandVerb(verb) ? verb : null
    } catch {
      return null
    }
  }, [pendingApproval?.arguments])

  /** 免疫工具的工具级入口不渲染；run_command 走前缀入口（见下）。 */
  const canAllowForever = Boolean(toolName) && !RULE_IMMUNE_TOOLS.includes(toolName ?? '')

  // 提交成功后的收尾态：pendingApproval 已被 store 清掉，这里短暂停留 ~900ms，
  // 让用户看到「这个决定已被记录」，再由 useEffect 自动收起。
  if (!pendingApproval && settled) {
    return (
      <div className="motion-pop-in rounded-xl border border-border bg-card p-3.5 shadow-elevation-3">
        <div className="flex items-start gap-2.5">
          <span
            className={cn(
              'flex h-7 w-7 shrink-0 items-center justify-center rounded-full',
              settled.approved
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-muted-foreground'
            )}
          >
            {settled.approved ? (
              <IconStatusSuccess className="h-4 w-4" />
            ) : (
              <IconStatusError className="h-4 w-4" />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div
              className={cn(
                'text-sm font-medium',
                settled.approved
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-muted-foreground'
              )}
            >
              {settled.action}已{settled.approved ? '允许' : '拒绝'}
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {settled.note ?? '已记录本次决定'}
            </p>
          </div>
        </div>
      </div>
    )
  }

  // 审批因超时被后端自动拒绝（agent_approval_expired）：原位转为提示，
  // 不再让卡片静默消失 —— 否则用户点开对话只看得出「什么都没发生」。
  // 后端没有「重新请求授权」接口，需由模型重新发起工具调用，故引导用户继续对话。
  if (!pendingApproval && approvalExpired) {
    return (
      <div className="fade-in rounded-xl border border-border bg-card p-3.5 shadow-elevation-3">
        <div className="flex items-start gap-2.5">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full">
            <Clock className="h-4 w-4 text-foreground" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="font-serif text-base font-semibold text-foreground">授权已超时</span>
              <Badge variant="default" className="shrink-0">
                已自动拒绝
              </Badge>
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Nova 未在有效时间内收到你的决定，本次操作已被自动拒绝。
              继续对话可让 Nova 换一种方式执行。
            </p>
          </div>
        </div>
      </div>
    )
  }

  if (!pendingApproval) return null

  return (
    <div
      className={cn(
        'fade-in rounded-xl border bg-card p-3.5 shadow-elevation-3',
        isDangerous ? 'border-destructive/40 ring-1 ring-destructive/20' : 'border-border'
      )}
    >
      {/* ── 头部：图标 + 标题 + 状态 ── */}
      <div className="flex items-start gap-2.5">
        <span
          className={cn(
            'flex h-7 w-7 shrink-0 items-center justify-center rounded-full',
            isDangerous
              ? 'bg-destructive/10 text-destructive'
              : 'bg-amber-500/10 text-amber-600 dark:text-amber-400'
          )}
        >
          <ActionIcon toolName={toolName} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {/* display 位：审批卡是全应用唯一的真卡片（只用于「需要独立决策的面」），
                其标题值得有分量 —— 14px 撑不起一次授权决定。 */}
            <span className="font-serif text-base font-semibold text-foreground">需要你的授权</span>
            {isDangerous ? (
              <Badge variant="error" className="shrink-0">
                {profile?.irreversible ? '不可逆' : '高风险'}
              </Badge>
            ) : null}
          </div>
          <p className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
            <span>Nova 请求{action}</span>
            {toolName ? (
              <span className="font-mono text-[11px] text-muted-foreground/80">
                {toolName}
              </span>
            ) : null}
          </p>
        </div>
        {pendingApproval.message ? (
          <span className="hidden shrink-0 items-center gap-1 text-xs text-muted-foreground sm:flex">
            <Loader2 className="h-3 w-3 animate-spin" />
            等待中
            {remainingSec != null ? (
              <span
                className={cn(
                  'tabular-nums',
                  remainingSec <= 10 ? 'text-destructive' : 'text-muted-foreground/70'
                )}
              >
                · 剩余 {formatRemaining(remainingSec)}
              </span>
            ) : null}
          </span>
        ) : null}
      </div>

      {/* ── 参数：等宽、可滚动，长命令不撑破卡片 ── */}
      {args.length > 0 ? (
        <div className="mt-3 overflow-hidden rounded-lg border border-border/70 bg-surface-sunken">
          <dl className="max-h-[220px] space-y-2 overflow-auto px-3 py-2.5 font-mono text-xs">
            {args.map((arg) => (
              <div key={arg.key} className="flex gap-2">
                <dt className="shrink-0 text-muted-foreground">{arg.key}</dt>
                <dd className="min-w-0 whitespace-pre-wrap break-all text-foreground">
                  {arg.value}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}

      {/* 原始 message（后端把工具名和参数原样拼接的那行）刻意不渲染：
          它与上面的参数表逐字重复，且是给程序看的格式。排查时展开工具卡片即可看到同样内容。 */}

      {/* ── 结论：把参数原文翻成一句能做决定的话 ── */}
      {profile ? <ActionVerdict profile={profile} onTrust={() => void trustServer()} /> : null}

      {/* ── 操作 ── */}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {cardError ? (
          <span className="mr-auto text-xs text-destructive">{cardError}</span>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          disabled={submitting}
          leftIcon={<X className="h-3.5 w-3.5" />}
          onClick={() => void decide(false)}
        >
          拒绝
        </Button>
        {/* 「本轮内允许」：一条任务里同一个工具常要连续调十几次，逐个点允许没有意义，
            最后用户只会盲点。后端只记到本轮（跨轮规则在「设置 → 权限」里配），
            所以文案必须写清「本轮」，不能写成「永远」——那会让人以为永久生效。 */}
        <Button
          // 不能用 ghost：透明背景夹在「拒绝」（描边）与「允许」（实心）之间会读成一行纯文字，
          // 用户根本看不出它可点。三个动作是「拒绝 / 本轮内放宽 / 允许」的递进，
          // 所以给它和「拒绝」同一层级的描边，用图标（双勾）区分语义。
          variant="outline"
          size="sm"
          disabled={submitting}
          leftIcon={<CheckCheck className="h-3.5 w-3.5" />}
          onClick={() => void approve('always')}
        >
          本轮内允许
        </Button>
        {canAllowForever || commandVerb ? (
          <Button
            variant="outline"
            size="sm"
            disabled={submitting}
            leftIcon={<ShieldOff className="h-3.5 w-3.5" />}
            onClick={() => void allowForever(commandVerb ?? undefined)}
          >
            {/* run_command 收窄到首词（如「不再审核 dir」）；其余工具按名字放宽 */}
            {commandVerb ? `不再审核 ${commandVerb}` : '不再审核'}
          </Button>
        ) : null}
        {/* 高风险操作里「允许」是唯一会造成不可逆后果的动作，用破坏色把它和常规确认区分开 ——
            卡片边框、图标、徽章已经是红的，按钮不跟上反而显得这条提示只是装饰。 */}
        <Button
          variant={isDangerous ? 'destructive' : 'primary'}
          size="sm"
          isLoading={submitting}
          disabled={submitting}
          leftIcon={<Check className="h-3.5 w-3.5" />}
          onClick={() => void approve()}
        >
          允许
        </Button>
      </div>
    </div>
  )
}

export default ApprovalCard