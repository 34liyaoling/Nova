/**
 * 动作画像与审批登记 —— 「这次要做什么、为什么值得打断用户」的判定层。
 *
 * <p>从 `ipc/fileHandlers.ts` 抽出。审批卡在**渲染前**要的是结论（"会删掉 D 盘这两个
 * 目录"），不是命令行原文；用户点「允许」后这里登记一次，执行侧据此跳过二次询问。
 * 同一动作 = 一次决策，画像键就是这条约定的载体。</p>
 */
import { ipcMain } from 'electron'
import { IPC_CHANNELS } from '../../shared/ipcChannels'
import { homedir } from 'os'
import { isAbsolute, join, resolve } from 'path'
import type {
  ActionProfile,
  ActionTarget,
  DescribeActionRequest,
  DescribeActionResult
} from '../../shared/types'
import {
  getStatus as getPolicyStatus,
  isMcpServerTrusted,
  setMcpServerTrusted,
  addGrant,
  type SandboxOpKind
} from '../sandbox/policy'
import { actionKeyOf, commandVerbOf, isIrreversibleCommand } from '../sandbox/actionProfile'
import { matchFileRule } from '../sandbox/fileRules'
import {
  issueActionProfile,
  issuedProfileOf,
  registerApproval,
  takeApproval
} from '../sandbox/approvalRegistry'
import { checkPathInScope, grantScopeOf } from '../sandbox/scopeCheck'
import { classifyPathForConversation, confirmElevation } from '../sandbox/authorize'
import { findEscapingCommandPaths } from '../sandbox/scan'
import { findRulePathsInCommand } from '../sandbox/ruleScan'
import {
  classifyCommandToken,
  hasShellExpansion,
  isEscapeSequence,
  tokenizeCommand
} from '../sandbox/scan'
import { normalizeForCompare, resolveRootForConversation } from '../workspace/scope'

/** 画像目标去重：同一路径只留一条，理由取先到的（扫描器的顺序本身就是从强到弱）。 */
function dedupeActionTargets(targets: ActionTarget[]): ActionTarget[] {
  const seen = new Set<string>()
  const out: ActionTarget[] = []
  for (const t of targets) {
    const key = `${normalizeForCompare(t.path)}|${t.reason}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(t)
  }
  return out
}

/** 文件类工具的"风险规格"：它的风险全在目标路径上，没有命令语义。 */
const FILE_ACTION_SPEC: Record<
  string,
  { op: SandboxOpKind; effect: 'read' | 'additive'; irreversible: boolean }
> = {
  read_file: { op: 'read', effect: 'read', irreversible: false },
  list_directory: { op: 'read', effect: 'read', irreversible: false },
  write_file: { op: 'write', effect: 'additive', irreversible: false },
  edit_file: { op: 'write', effect: 'additive', irreversible: false }
}

/** 从工具入参里取路径（renderer 侧允许 path / dirPath / filePath 三种写法）。 */
function pickPathArg(args: Record<string, unknown> | undefined): string | null {
  const v = args?.path ?? args?.dirPath ?? args?.filePath
  return typeof v === 'string' && v.trim() ? v : null
}

/**
 * 文件动作的绑定键：`工具 + 用户给的路径 + 会话`。
 *
 * <p>为什么会话要进键：相对路径在不同会话根下指向**不同文件**，
 * 少了这一段就会出现"A 会话批了 `a.txt`，B 会话的 `a.txt` 也算批过"。</p>
 */
function fileActionKey(tool: string, pathArg: string, conversationId?: number): string | null {
  if (typeof conversationId !== 'number') return null
  return actionKeyOf(tool, pathArg, `conv:${conversationId}`)
}

/**
 * 取出「这张卡已经批准过这个动作」的画像。
 *
 * <p>与 `handleRunCommand` 里的取用是同一个语义：一次性、按（工具 + 路径 + 会话）绑定。
 * 取不到就返回 null，`authorize` 照常走原有确认流程 —— 登记表坏了只损体验，不损安全。</p>
 */
export function preApprovalOf(
  tool: string,
  pathArg: string,
  conversationId?: number
): ActionProfile | null {
  return takeApproval(fileActionKey(tool, pathArg, conversationId) ?? undefined, conversationId)
}

/** 文件类动作的画像：只回答"会不会跑到工作目录外"。 */
async function describeFileAction(
  req: DescribeActionRequest,
  spec: { op: SandboxOpKind; effect: 'read' | 'additive'; irreversible: boolean }
): Promise<DescribeActionResult> {
  const raw = pickPathArg(req.args)
  if (!raw) return { ok: false, error: '缺少路径参数' }
  const conversationId = req.conversationId
  if (typeof conversationId !== 'number' || !Number.isInteger(conversationId)) {
    return { ok: false, error: '缺少会话上下文' }
  }
  const classified = await classifyPathForConversation(conversationId, raw)
  if (!classified) return { ok: false, error: '无法解析会话根' }

  // 目标必须用 absPath：`authorize` 判越界时记录的正是这个值，两边不一致就永远对不上，
  // 用户点了允许照样会弹第二张卡。
  const targets: ActionTarget[] = classified.inScope
    ? []
    : [{ path: classified.absPath, reason: 'out-of-scope' }]

  const profile: ActionProfile = {
    kind: 'file',
    tool: req.tool,
    verb: null,
    command: raw,
    cwd: classified.root,
    targets,
    irreversible: spec.irreversible,
    effect: spec.effect,
    basis: 'schema',
    key: fileActionKey(req.tool, raw, conversationId) ?? ''
  }
  issueActionProfile(profile, conversationId)
  return { ok: true, profile }
}

/**
 * 扫出命令串里**命中路径规则**的目标（与是否越界无关）。
 *
 * <p>为什么需要它：文件工具的参数里有明确的路径，规则能直接判；而 `type .env`、
 * `cat ~/.ssh/id_rsa` 这类把路径塞在命令行里的，走的是完全另一条链路，
 * 规则碰不到。这条函数就是那道补丁 —— 规则不该因为表达方式不同而失效。</p>
 *
 * <p><b>按 write 判定</b>：一条命令里的 token 无法可靠区分读还是写（`type` 是读、
 * `del` 是删），取最严的那个维度。代价是 `type ~/.aws/config` 这种"读操作"也会问一次，
 * 比"删了才发现"便宜得多。</p>
 *
 * <p><b>裸文件名也算</b>：`type .env` 里的 `.env` 不是路径形态（没有分隔符），
 * 但它是这类攻击最典型的写法。规则表里全是具体文件名/扩展名，把普通参数也拿去匹配
 * 不会误伤（`npm run build` 里没有 token 会命中 `.env` / `id_` / `credentials`）。</p>
 */
/**
 * 计算一次「动作」的风险画像 —— 审批卡的呈现依据。
 *
 * <p><b>为什么在这里而不是渲染层</b>：工作目录的解析、沙箱根的判定、命令串里的路径扫描
 * 全都依赖主进程的状态与真实 fs（`realpath`、`resolveRootForConversation`）。渲染层
 * 复刻一遍必然与执行侧算出不同结论，那比不算更糟。</p>
 *
 * <p><b>与执行侧同源</b>：这里复用的 `findEscapingCommandPaths` 正是 `handleRunCommand`
 * 执行前调用的同一个扫描器，cwd 的解析公式也一字不差 —— 卡上说的风险与执行时判的风险
 * 因此不会出现「卡片说安全、执行却拦下」的错位。</p>
 *
 * <p>只对 `run_command` 生效：其余工具的路径是单个字面参数，`authorize` 判一次就够，
 * 不存在命令串那种「一条命令多个目标」的情况，也就不存在重复询问。</p>
 */
/**
 * MCP 动作画像的**注入点**。
 *
 * <p>为什么用注入而不是直接 `import { mcpManager }`：McpManager 已经 import 了本文件
 * （拿会话根与只读路径校验），反向再 import 会成环。组合根（main/index.ts）两边都
 * 认识，由它把两者接起来 —— 与 `setTurnRootResolver` 同一个套路。</p>
 */
export type McpActionDescriber = (req: DescribeActionRequest) => Promise<ActionProfile | null>

let mcpActionDescriber: McpActionDescriber | null = null
/** 信任级别变化后，重新生成/回收「只读工具免问」规则。 */
let mcpTrustSyncer: (() => void) | null = null

export function setMcpActionDescriber(fn: McpActionDescriber | null): void {
  mcpActionDescriber = fn
}

export function setMcpTrustSyncer(fn: (() => void) | null): void {
  mcpTrustSyncer = fn
}

async function describeAction(req: DescribeActionRequest): Promise<DescribeActionResult> {
  const tool = typeof req?.tool === 'string' ? req.tool : ''
  if (!tool) return { ok: false, error: '缺少工具名' }

  // MCP 工具的画像由 McpManager 提供（只有它知道 server、注解与子工具 schema）。
  // 用注入而不是直接 import：McpManager 已经 import 了本文件，反向再 import 会成环。
  if (tool.startsWith('mcp')) {
    if (!mcpActionDescriber) return { ok: false, error: 'MCP 画像不可用（MCP 尚未初始化）' }
    if (typeof req.conversationId !== 'number') return { ok: false, error: '缺少会话上下文' }
    const profile = await mcpActionDescriber(req)
    if (!profile) return { ok: false, error: '未知的 MCP 工具' }
    issueActionProfile(profile, req.conversationId)
    return { ok: true, profile }
  }

  const fileSpec = FILE_ACTION_SPEC[tool]
  if (fileSpec) return describeFileAction(req, fileSpec)

  if (tool !== 'run_command') return { ok: false, error: '仅命令、文件与 MCP 工具提供动作画像' }

  const command = typeof req?.command === 'string' ? req.command : ''
  if (!command.trim()) return { ok: false, error: '命令为空' }

  const conversationId = req?.conversationId
  if (typeof conversationId !== 'number' || !Number.isInteger(conversationId)) {
    return { ok: false, error: '缺少会话上下文' }
  }

  const root = await resolveRootForConversation(conversationId)
  const rawCwd =
    req.cwd && req.cwd.trim() ? (isAbsolute(req.cwd) ? req.cwd : resolve(root, req.cwd)) : root

  const targets: ActionTarget[] = []
  const cwdCheck = await checkPathInScope(root, rawCwd, 'command')
  if (cwdCheck.error) {
    // 与 handleRunCommand 一致：cwd 本身越界时不再按越界 cwd 解析相对路径，
    // 否则同一次越界会被算成两条。
    targets.push({ path: rawCwd, reason: 'out-of-scope' })
  } else {
    const findings = await findEscapingCommandPaths(command, cwdCheck.safePath, root)
    for (const f of findings) targets.push({ path: f.target, reason: f.reason })
  }

  const irreversible = isIrreversibleCommand(command)
  const profile: ActionProfile = {
    kind: 'command',
    tool,
    verb: commandVerbOf(command),
    command,
    cwd: rawCwd,
    targets: dedupeActionTargets(targets),
    irreversible,
    // 命令的"改变环境"结论只取我们能证明的那一半：能证明不可逆就是 destructive，
    // 否则老实说 unknown（`dir` 大概率只读，但"大概率"不该写成"只读"）。
    effect: irreversible ? 'destructive' : 'unknown',
    basis: irreversible ? 'heuristic' : 'none',
    key: actionKeyOf(tool, command, rawCwd)
  }
  // 只登记主进程算出来的键：执行侧的 registerApproval 会校验它确实发放过。
  issueActionProfile(profile, conversationId)
  return { ok: true, profile }
}

async function handleDescribeAction(
  _event: Electron.IpcMainInvokeEvent,
  req: DescribeActionRequest
): Promise<DescribeActionResult> {
  try {
    return await describeAction(req)
  } catch (e) {
    // 画像只是呈现增强：算不出来就让卡面退回原文展示，绝不阻塞审批本身。
    return { ok: false, error: e instanceof Error ? e.message : '画像计算失败' }
  }
}

/**
 * 用户在审批卡上点「允许」后的登记。
 *
 * <p>键由 `sandbox:describe-action` 下发，执行侧按同一个键取回画像。
 * 登记失败不是错误 —— 只是这一次仍会按原有流程再确认一次。</p>
 */
function handleRegisterActionApproval(
  _event: Electron.IpcMainInvokeEvent,
  key: string,
  conversationId: number
): { ok: boolean } {
  return { ok: registerApproval(key, conversationId) }
}

/**
 * 把一张卡上列出的越界目标持久化为授权（「不再审核」的路径侧）。
 *
 * <p><b>为什么只收 key 不收路径数组</b>：这条通道会写持久授权，是**放宽**方向。
 * 若允许渲染层直接传一组路径，那就等于给了一条"任意目录永久放行"的后门。
 * 按 key 取回主进程自己算过、并且已经显示在卡上的那份画像，授予范围才有上限。</p>
 */
async function handleGrantActionTargets(
  _event: Electron.IpcMainInvokeEvent,
  key: string,
  conversationId: number
): Promise<{ ok: boolean; granted: number }> {
  if (typeof conversationId !== 'number') return { ok: false, granted: 0 }
  const profile = issuedProfileOf(key, conversationId)
  if (!profile || profile.targets.length === 0) return { ok: false, granted: 0 }

  const op = opKindOfTool(profile.tool)
  const byScope = new Map<string, SandboxOpKind[]>()
  for (const t of profile.targets) {
    const scope = await grantScopeOf(t.path)
    const kinds = byScope.get(scope) ?? []
    if (!kinds.includes(op)) kinds.push(op)
    byScope.set(scope, kinds)
  }
  for (const [scope, kinds] of Array.from(byScope.entries())) addGrant(scope, kinds)
  return { ok: true, granted: byScope.size }
}

/** 工具 → 越界授权的操作类型（决定这个目录以后放行哪一类操作）。 */
function opKindOfTool(tool: string): SandboxOpKind {
  if (tool === 'run_command') return 'command'
  if (tool === 'read_file' || tool === 'list_directory') return 'read'
  if (tool.startsWith('mcp')) return 'read'
  return 'write'
}

/**
 * 设置某台 MCP server 的信任级别。
 *
 * <p>开启方向过**原生**确认：信任意味着"我认为这台服务不会谎报自己只读"，
 * 那是安全结论，不能让渲染层替用户下。关闭方向（收回信任）不需要确认 —— 收紧无害。</p>
 */
async function handleSetMcpTrust(
  event: Electron.IpcMainInvokeEvent,
  server: string,
  trusted: boolean
): Promise<{ ok: boolean; changed?: boolean; status: ReturnType<typeof getPolicyStatus> }> {
  if (typeof server !== 'string' || !server.trim()) {
    return { ok: false, status: getPolicyStatus() }
  }
  if (trusted) {
    const approved = await confirmElevation(
      event,
      `将信任 MCP 服务「${server}」。\n\n` +
        `信任后，该服务自己声明的「只读」工具将不再逐次询问 —— 我们会采信它的注解。\n` +
        `只在你确认过该服务来源、并接受"它可能谎报只读"这一风险时才开启。`
    )
    if (!approved) return { ok: false, status: getPolicyStatus() }
  }
  const changed = setMcpServerTrusted(server, trusted)
  // 规则跟着信任走：信任 → 为只读工具生成免问规则；取消信任 → 精确回收我们生成的那些。
  if (changed) mcpTrustSyncer?.()
  return { ok: true, changed, status: getPolicyStatus() }
}

/**
 * 审批相关通道注册：画像是「渲染前问一次」，登记是「点允许后记一次」。
 * 两者成对出现，缺登记会让同一次动作被反复询问，缺画像会让卡面只能显示命令原文。
 */
export function registerApprovalHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.DESCRIBE_ACTION, handleDescribeAction)
  ipcMain.handle(IPC_CHANNELS.REGISTER_ACTION_APPROVAL, handleRegisterActionApproval)
  ipcMain.handle(IPC_CHANNELS.SET_MCP_TRUST, handleSetMcpTrust)
  ipcMain.handle(IPC_CHANNELS.GRANT_ACTION_TARGETS, handleGrantActionTargets)
}
