/**
 * 审批卡的判定逻辑（纯函数，无 React / 无 IPC）。
 *
 * <p>为什么单独成文件：这些判断直接决定**授权范围**——`rememberOf` 决定「本轮不再询问」
 * 到底放开了多少，`isDangerousAction` 决定红徽章该不该亮。它们原先内联在 749 行的
 * 组件里，既测不到，也容易在一次 UI 调整中被顺手改坏（改错不会报错，只会静默放宽）。
 * 抽出来后可以按语义逐条锁死，组件只负责渲染。</p>
 */
import { DANGEROUS_TOOLS } from '@/utils/constants'
import { isSafeCommandVerb, type ActionProfile } from '@shared/types'

/** 用户可选的「本轮内允许」范围：一次性 / 本轮全放开 / 首词。 */
export type RememberChoice = 'always' | undefined

/**
 * 「本轮内允许」的记忆范围：命令类收窄到**首词**，其余按工具。
 *
 * <p>用户点的是眼前这一条命令，而 `always` 的语义是"这一轮所有命令都别问" ——
 * 那比他同意的大得多（`dir` 的点击顺带放开了 `git push`）。首词拿不到
 * （解析不出、或是破坏性动词）时降级成一次性：宁可下次再问，也不替他记下
 * 一条自己都说不清的授权。</p>
 */
export function rememberOf(
  remember: RememberChoice,
  toolName: string | undefined,
  profile: ActionProfile | null
): 'always' | `command:${string}` | undefined {
  if (remember !== 'always') return undefined
  if (toolName !== 'run_command') return 'always'
  const verb = profile?.verb
  if (!verb || !isSafeCommandVerb(verb)) return undefined
  return `command:${verb}`
}

/**
 * 高风险判定：有画像就按**动作**判（`dir` 不再是高风险、`rm -rf D:\` 才是），
 * 没有画像才退回按工具名。
 *
 * <p>原来只看 `DANGEROUS_TOOLS` 里有没有 `run_command`，于是每一条命令都顶着红徽章 ——
 * 一枚永远亮着的警示等于没有警示。</p>
 */
export function isDangerousAction(
  profile: ActionProfile | null,
  toolName: string | undefined
): boolean {
  if (profile) return profile.irreversible
  if (!toolName) return false
  return DANGEROUS_TOOLS.includes(toolName) || toolName.startsWith('mcp__')
}

/**
 * 从参数里解出画像需要的三样东西：命令原文、cwd、以及**完整 args**。
 *
 * <p>为什么要整份 args：MCP 工具的路径藏在 schema 声明的参数里（`path` / `file_path`…），
 * 而且 `mcp__x__call` 的子工具名本身也在 args 里。只传 command 拿不到这些。</p>
 *
 * <p>入参可能是字符串（SSE 原始 JSON）也可能是已解析对象；任何畸形输入都退化成
 * 空结果而不是抛错 —— 审批卡不能因为一个坏参数就渲染不出来（那样用户既看不到
 * 请求也无法处理，回合会永久挂住）。</p>
 */
export function readToolArgs(raw?: string | Record<string, unknown>): {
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
 * 从命令原文里取出「可以安全记成前缀」的首词。
 *
 * <p>与主进程 `sandbox/scan.ts` 的取词口径一致：去路径、去 `.exe`、转小写；
 * 破坏性动词（`rm` / `del` / `git` 这类，见 `isSafeCommandVerb`）一律返回 null ——
 * 它们不该被「以后不再询问」收窄成前缀规则。空命令、解析不出的命令同样返回 null。</p>
 */
export function safeCommandVerb(command: string | undefined | null): string | null {
  if (!command) return null
  const cmd = command.trim()
  if (!cmd) return null
  let first = cmd.split(/\s+/)[0]
  const slash = Math.max(first.lastIndexOf('/'), first.lastIndexOf('\\'))
  if (slash >= 0) first = first.slice(slash + 1)
  if (first.toLowerCase().endsWith('.exe')) first = first.slice(0, -4)
  const verb = first.toLowerCase()
  return isSafeCommandVerb(verb) ? verb : null
}

/** 倒计时文案：分钟级用 mm:ss，最后一分钟更直观。 */
export function formatRemaining(sec: number): string {
  if (sec < 60) return `${sec} 秒`
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${m}:${String(s).padStart(2, '0')}`
}
