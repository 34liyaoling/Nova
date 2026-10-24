import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { dirname, join, resolve } from 'path'

/**
 * 沙箱策略的**唯一状态归属**。
 *
 * <h3>为什么是两维，而不是一个三档</h3>
 *
 * 旧的 `readonly / standard / full` 把两件互不相干的事塞进了一个变量：
 * <ol>
 *   <li><b>本地能不能改文件</b>（`authorize` 是否拒绝写/命令）—— 只有 readonly 例外；</li>
 *   <li><b>后端要不要逐次审批</b>（`toolRequiresApproval` 是否推审批卡）—— 只有 full 例外。</li>
 * </ol>
 * 于是出现两个说不清的状态：`standard` 到底"标准"在哪？`full` 是"能访问全盘"还是
 * "不用审批"？文档只能写"区别只在文案"，而这恰恰说明它不是一维的。
 * 更实际的问题：用户想要"能改文件，但每条命令都问我"（fileAccess=write +
 * approvalPolicy=strict）在旧模型里根本表达不出来，只能退到 standard。
 *
 * <p>所以拆成两个正交字段，三档变成"预设组合"（见 {@link legacyPermissionOf}），
 * 旧 IPC 与旧后端的 `sandboxLevel` 继续可用，不需要一次性迁移所有调用方。</p>
 *
 * <h3>信任模型不变</h3>
 * 本模块只被主进程引用。渲染层能做的仍然只有走 IPC，而"升级到免审批"那条 IPC
 * 依旧要过**原生**确认（见 fileHandlers.handleSetPermission）——app 内确认框的点击
 * 来自渲染层，不能用来给自己提权。
 */

/** 文件访问：只读 / 可写（越界仍逐次确认，与档位无关）。 */
export type FileAccess = 'readonly' | 'write'

/**
 * 工具审批强度。
 * - strict：所有会改变状态的工具都要人工确认（写文件、删文件、跑命令、MCP 调用）
 * - danger-only：只有删除 / 命令 / MCP 要确认（写文件由本地授权把关）
 * - never：后端不再逐次审批（本地越界确认仍然生效）
 */
export type ApprovalPolicy = 'strict' | 'danger-only' | 'never'

/** 旧的三档，仅用于兼容旧 IPC 与 `sandboxLevel` 请求字段。 */
export type SandboxPermission = 'readonly' | 'standard' | 'full'

/** 一次越界授权覆盖的操作类型，与 authorize 的 OpKind 一一对应。 */
export type SandboxOpKind = 'read' | 'write' | 'command'

export interface SandboxGrant {
  /** 归一化前的原始路径（界面展示用，保留用户看得懂的大小写）。 */
  root: string
  /** 该路径下已放行的操作类型。 */
  kinds: SandboxOpKind[]
  grantedAt: string
}

/**
 * 自动批准规则：对**后端审批**的细粒度覆盖，deny 优先于 allow。
 *
 * <p>只影响"要不要弹审批卡"，不影响本地 `authorize` —— 后者才是安全边界。
 * 这也是为什么规则由客户端保存并随请求上传是安全的：它只能减少打扰，
 * 不能扩大能做的事（Cursor 自己的文档也把 allowlist 定义为 best-effort）。</p>
 */
export interface ApprovalRule {
  /** 工具名，支持尾部 `*` 通配（如 `mcp__github__*`）。 */
  tool: string
  action: 'allow' | 'deny'
  /**
   * 仅 `run_command` 使用：命令**首词**（如 `dir`、`git`）。
   * 整个工具级的 allow 对命令等于全面放开，所以必须收窄到前缀。
   * 只接受安全首词（`isValidCommandPrefix`）且不在破坏性动词黑名单里。
   */
  commandPrefix?: string
}

export interface SandboxPolicyStatus {
  fileAccess: FileAccess
  approvalPolicy: ApprovalPolicy
  /** 由两维派生的旧三档，供仍只认 sandboxLevel 的调用方使用。 */
  permission: SandboxPermission
  confirmTimeoutSec: number
  minConfirmTimeoutSec: number
  maxConfirmTimeoutSec: number
  grants: SandboxGrant[]
  rules: ApprovalRule[]
}

export const DEFAULT_CONFIRM_TIMEOUT_SEC = 120
export const MIN_CONFIRM_TIMEOUT_SEC = 10
/**
 * 上限刻意与后端审批等待时间（默认 300s）对齐：两道"等待"差得太远时，
 * 用户会先看到 A 超时、再看到 B 卡住，解释成本远大于"少 300 秒自由度"。
 */
export const MAX_CONFIRM_TIMEOUT_SEC = 300

/**
 * 策略文件版本。
 * - v1：只有档位（独立文件 sandbox-permission.json）
 * - v2：档位 + 超时 + grants（本模块第一版）
 * - v3：fileAccess + approvalPolicy + 超时 + grants + rules（两维模型）
 * - v4：grants 的键从「工作目录」改成「越界目标所在目录」。旧键语义是
 *       「一次放行 = 该工作目录的越界全免」，与 UI 承诺的"对这些路径不再询问"
 *       不一致，也不该被继承 —— v3 的 grants 在迁移时直接丢弃（见 loadSandboxPolicy）。
 *
 * v1/v2 都能无损迁移：`readonly → (readonly, danger-only)`、
 * `standard → (write, danger-only)`、`full → (write, never)`。
 */
const POLICY_VERSION = 4

interface PolicyFile {
  version: number
  fileAccess: FileAccess
  approvalPolicy: ApprovalPolicy
  confirmTimeoutSec: number
  grants: SandboxGrant[]
  rules: ApprovalRule[]
}

const DEFAULT_STATE: PolicyFile = {
  version: POLICY_VERSION,
  fileAccess: 'write',
  approvalPolicy: 'danger-only',
  confirmTimeoutSec: DEFAULT_CONFIRM_TIMEOUT_SEC,
  grants: [],
  rules: []
}

let state: PolicyFile = { ...DEFAULT_STATE, grants: [], rules: [] }
/** 是否已尝试过读盘（读失败也算，避免每次调用都重试 IO）。 */
let loaded = false

function policyPath(): string {
  return join(app.getPath('userData'), 'sandbox-policy.json')
}

/** 旧版文件路径，仅用于一次性迁移。 */
function legacyPermissionPath(): string {
  return join(app.getPath('userData'), 'sandbox-permission.json')
}
function legacySettingsPath(): string {
  return join(app.getPath('userData'), 'sandbox-settings.json')
}

/** 路径比较键：解析相对段 + Windows 下忽略大小写（`D:\Foo` 与 `d:\foo` 必须等价）。 */
export function normalizeRootKey(p: string): string {
  let resolved: string
  try {
    resolved = resolve(p)
  } catch {
    resolved = p
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** 非法值一律回落默认：配置写坏不该让确认框瞬间超时、把每条命令都判死。 */
export function clampConfirmTimeout(sec: unknown): number {
  if (typeof sec !== 'number' || !Number.isFinite(sec)) return DEFAULT_CONFIRM_TIMEOUT_SEC
  return Math.min(MAX_CONFIRM_TIMEOUT_SEC, Math.max(MIN_CONFIRM_TIMEOUT_SEC, Math.round(sec)))
}

function isFileAccess(v: unknown): v is FileAccess {
  return v === 'readonly' || v === 'write'
}

function isApprovalPolicy(v: unknown): v is ApprovalPolicy {
  return v === 'strict' || v === 'danger-only' || v === 'never'
}

function isLegacyPermission(v: unknown): v is SandboxPermission {
  return v === 'readonly' || v === 'standard' || v === 'full'
}

function isKind(v: unknown): v is SandboxOpKind {
  return v === 'read' || v === 'write' || v === 'command'
}

/** 三档 → 两维。旧值/旧请求字段都走这里，只有一处映射逻辑。 */
export function splitLegacyPermission(level: SandboxPermission): {
  fileAccess: FileAccess
  approvalPolicy: ApprovalPolicy
} {
  if (level === 'readonly') return { fileAccess: 'readonly', approvalPolicy: 'danger-only' }
  if (level === 'full') return { fileAccess: 'write', approvalPolicy: 'never' }
  return { fileAccess: 'write', approvalPolicy: 'danger-only' }
}

/**
 * 两维 → 三档。刻意做成**偏宽松**的那一侧：
 * `write + never` 才是 full，`readonly` 只看文件写权限。
 * 这样旧后端拿到的 sandboxLevel 不会比用户实际选择更严格而莫名多弹审批。
 */
export function legacyPermissionOf(
  fileAccess: FileAccess,
  approvalPolicy: ApprovalPolicy
): SandboxPermission {
  if (fileAccess === 'readonly') return 'readonly'
  return approvalPolicy === 'never' ? 'full' : 'standard'
}

/** 读盘时把任意脏数据收敛成合法结构：坏条目丢弃，不让它污染后续判定。 */
function sanitizeGrants(raw: unknown): SandboxGrant[] {
  if (!Array.isArray(raw)) return []
  const merged = new Map<string, SandboxGrant>()
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as { root?: unknown; kinds?: unknown; grantedAt?: unknown }
    if (typeof rec.root !== 'string' || !rec.root.trim()) continue
    const kinds = Array.isArray(rec.kinds) ? Array.from(new Set(rec.kinds.filter(isKind))) : []
    if (kinds.length === 0) continue
    const grantedAt =
      typeof rec.grantedAt === 'string' ? rec.grantedAt : new Date().toISOString()
    const key = normalizeRootKey(rec.root)
    const existed = merged.get(key)
    if (!existed) {
      merged.set(key, { root: rec.root, kinds, grantedAt })
    } else {
      existed.kinds = Array.from(new Set([...existed.kinds, ...kinds]))
      if (grantedAt > existed.grantedAt) existed.grantedAt = grantedAt
    }
  }
  return Array.from(merged.values())
}

function sanitizeRules(raw: unknown): ApprovalRule[] {
  if (!Array.isArray(raw)) return []
  const out: ApprovalRule[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as { tool?: unknown; action?: unknown; commandPrefix?: unknown }
    if (typeof rec.tool !== 'string' || !rec.tool.trim()) continue
    if (rec.action !== 'allow' && rec.action !== 'deny') continue
    const tool = rec.tool.trim()
    if (tool.length > MAX_RULE_TOOL_LEN) continue
    // 前缀规则：只对 run_command 的 allow 有意义（"允许 dir 这类命令"）。
    const commandPrefix =
      typeof rec.commandPrefix === 'string' && isValidCommandPrefix(rec.commandPrefix)
        ? rec.commandPrefix
        : undefined
    // 工具级 allow 的免疫不变；前缀级 allow 是收窄后的例外，放行。
    if (rec.action === 'allow' && !commandPrefix) {
      if (tool === '*' || RULE_IMMUNE_TOOLS.includes(tool)) continue
    }
    const next: ApprovalRule = commandPrefix
      ? { tool, action: rec.action, commandPrefix }
      : { tool, action: rec.action }
    // 去重键 = 工具 + 前缀：同一个工具可以同时放行多个前缀（dir 与 git 并存）。
    const key = ruleKey(next)
    const existed = out.findIndex((r) => ruleKey(r) === key)
    if (existed >= 0) out[existed] = next
    else out.push(next)
  }
  return out
}

/** 规则身份：工具 + 命令前缀（无前缀视为空串）。 */
function ruleKey(r: ApprovalRule): string {
  return `${r.tool}|${r.commandPrefix ?? ''}`
}

/** 首词只允许安全字符：杜绝 `dir & del *` 这类借前缀夹带破坏性后续。 */
export function isValidCommandPrefix(prefix: unknown): prefix is string {
  return typeof prefix === 'string' && /^[a-zA-Z0-9._-]{1,32}$/.test(prefix)
}

/**
 * 读盘（幂等）。顺序：v3 文件 → 迁移旧文件 → 默认值。
 *
 * 迁移是**一次性**的：读成功后把旧文件改名成 `.bak`，这样用户回滚旧版本时
 * 旧数据还在，而新版本不会每次启动都重新覆盖用户后来改过的设置。
 */
export function loadSandboxPolicy(): void {
  if (loaded) return
  loaded = true
  try {
    if (existsSync(policyPath())) {
      const parsed = JSON.parse(readFileSync(policyPath(), 'utf-8')) as Partial<PolicyFile> & {
        permission?: unknown
      }
      // v2 文件带 permission 而不带两维字段：就地按三档映射升级。
      const fromLegacy = isLegacyPermission(parsed?.permission)
        ? splitLegacyPermission(parsed.permission)
        : null
      // v3 的 grants 键是工作目录、v4 起是越界目标所在目录。语义不同，不继承：
      // 把"整棵树放行"悄悄读成"某个目录放行"会得到一个用户从没同意过的授权。
      // 代价只是重新点一次允许 —— 比静默扩大权限便宜得多。
      const grantsVersion = typeof parsed?.version === 'number' ? parsed.version : 0
      state = {
        version: POLICY_VERSION,
        fileAccess: isFileAccess(parsed?.fileAccess)
          ? parsed.fileAccess
          : (fromLegacy?.fileAccess ?? DEFAULT_STATE.fileAccess),
        approvalPolicy: isApprovalPolicy(parsed?.approvalPolicy)
          ? parsed.approvalPolicy
          : (fromLegacy?.approvalPolicy ?? DEFAULT_STATE.approvalPolicy),
        confirmTimeoutSec: clampConfirmTimeout(parsed?.confirmTimeoutSec),
        grants: grantsVersion >= 4 ? sanitizeGrants(parsed?.grants) : [],
        rules: sanitizeRules(parsed?.rules)
      }
      // v2 → v3 升级后立刻落盘，避免每次启动都重新推导。
      if (parsed?.version !== POLICY_VERSION) persist()
      return
    }
    migrateLegacyFiles()
  } catch (e) {
    console.warn('[sandbox] 策略读取失败，沿用默认值:', e)
    state = { ...DEFAULT_STATE, grants: [], rules: [] }
  }
}

/** 只有 v1（两个老文件）需要走这里。 */
function migrateLegacyFiles(): void {
  let permission: SandboxPermission = 'standard'
  let confirmTimeoutSec = DEFAULT_CONFIRM_TIMEOUT_SEC
  let migrated = false
  try {
    if (existsSync(legacyPermissionPath())) {
      const old = JSON.parse(readFileSync(legacyPermissionPath(), 'utf-8')) as {
        permission?: unknown
      }
      if (isLegacyPermission(old?.permission)) permission = old.permission
      migrated = true
    }
  } catch (e) {
    console.warn('[sandbox] 旧档位文件读取失败，忽略:', e)
  }
  try {
    if (existsSync(legacySettingsPath())) {
      const old = JSON.parse(readFileSync(legacySettingsPath(), 'utf-8')) as {
        confirmTimeoutSec?: unknown
      }
      confirmTimeoutSec = clampConfirmTimeout(old?.confirmTimeoutSec)
      migrated = true
    }
  } catch (e) {
    console.warn('[sandbox] 旧超时文件读取失败，忽略:', e)
  }

  const split = splitLegacyPermission(permission)
  state = {
    version: POLICY_VERSION,
    fileAccess: split.fileAccess,
    approvalPolicy: split.approvalPolicy,
    confirmTimeoutSec,
    grants: [],
    rules: []
  }
  if (!migrated) return
  persist()
  for (const p of [legacyPermissionPath(), legacySettingsPath()]) {
    try {
      if (existsSync(p)) renameSync(p, `${p}.bak`)
    } catch {
      /* 改名失败不影响新文件已写好 */
    }
  }
}

/** 原子写：同卷 tmp + rename。失败只告警，绝不阻塞工具执行。 */
function persist(): void {
  try {
    const target = policyPath()
    mkdirSync(dirname(target), { recursive: true })
    const tmp = `${target}.tmp`
    writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf-8')
    renameSync(tmp, target)
  } catch (e) {
    console.warn('[sandbox] 策略落盘失败（不影响本次运行）:', e)
  }
}

// ── 两维读写 ────────────────────────────────────────────────────────────────

export function getFileAccess(): FileAccess {
  loadSandboxPolicy()
  return state.fileAccess
}

export function getApprovalPolicy(): ApprovalPolicy {
  loadSandboxPolicy()
  return state.approvalPolicy
}

export function getLegacyPermission(): SandboxPermission {
  loadSandboxPolicy()
  return legacyPermissionOf(state.fileAccess, state.approvalPolicy)
}

/**
 * 设置两维。**收紧文件访问时清空越界授权**：从可写切到只读，之前为写操作
 * 放行的目录授权不再有意义。审批强度变化不清授权 —— 它不管本地文件访问。
 */
export function setMode(patch: {
  fileAccess?: FileAccess
  approvalPolicy?: ApprovalPolicy
}): SandboxPolicyStatus {
  loadSandboxPolicy()
  let changed = false
  if (patch.fileAccess && patch.fileAccess !== state.fileAccess) {
    state.fileAccess = patch.fileAccess
    if (state.fileAccess === 'readonly') {
      state.grants = []
    }
    changed = true
  }
  if (patch.approvalPolicy && patch.approvalPolicy !== state.approvalPolicy) {
    state.approvalPolicy = patch.approvalPolicy
    changed = true
  }
  // 无变化不写盘：设置页每次点击都会走这里，连点几个选项就不该产生多次同步 IO。
  // 刻意不做「防抖攒批」——那会在进程被强杀时丢掉最后一次授权变更，得不偿失。
  if (changed) persist()
  return getStatus()
}

/** 旧三档入口（保留给旧 IPC / 热重载）：等价于一次设置两维。 */
export function setLegacyPermission(level: SandboxPermission): SandboxPolicyStatus {
  const split = splitLegacyPermission(level)
  return setMode(split)
}

// ── 确认框超时 ──────────────────────────────────────────────────────────────

export function getConfirmTimeoutSec(): number {
  loadSandboxPolicy()
  return state.confirmTimeoutSec
}

export function setConfirmTimeoutSec(sec: unknown): number {
  loadSandboxPolicy()
  const next = clampConfirmTimeout(sec)
  if (next !== state.confirmTimeoutSec) {
    state.confirmTimeoutSec = next
    persist()
  }
  return state.confirmTimeoutSec
}

// ── 越界授权 ────────────────────────────────────────────────────────────────

/** 当前是否已对 `root` 放行 `kind` 类操作。 */
export function hasGrant(root: string, kind: SandboxOpKind): boolean {
  loadSandboxPolicy()
  const key = normalizeRootKey(root)
  return state.grants.some((g) => normalizeRootKey(g.root) === key && g.kinds.includes(kind))
}

/**
 * 记录一次授权。同 root 已存在时**取并集**（不覆盖）：用户先后分别允许读写，
 * 两次都该被记住，而不是后者把前者顶掉。
 */
export function addGrant(root: string, kinds: SandboxOpKind[]): SandboxGrant[] {
  loadSandboxPolicy()
  const clean = Array.from(new Set(kinds.filter(isKind)))
  if (clean.length === 0) return listGrants()
  const key = normalizeRootKey(root)
  const existed = state.grants.find((g) => normalizeRootKey(g.root) === key)
  if (existed) {
    existed.kinds = Array.from(new Set([...existed.kinds, ...clean]))
    existed.grantedAt = new Date().toISOString()
  } else {
    state.grants.push({ root, kinds: clean, grantedAt: new Date().toISOString() })
  }
  persist()
  return listGrants()
}

/** 撤销授权：不给 kinds 时撤销该 root 的全部类型。 */
export function revokeGrant(root: string, kinds?: SandboxOpKind[]): SandboxGrant[] {
  loadSandboxPolicy()
  const key = normalizeRootKey(root)
  const target = state.grants.find((g) => normalizeRootKey(g.root) === key)
  if (target) {
    if (!kinds || kinds.length === 0) {
      state.grants = state.grants.filter((g) => normalizeRootKey(g.root) !== key)
    } else {
      target.kinds = target.kinds.filter((k) => !kinds.includes(k))
      if (target.kinds.length === 0) {
        state.grants = state.grants.filter((g) => normalizeRootKey(g.root) !== key)
      }
    }
    persist()
  }
  return listGrants()
}

export function revokeAllGrants(): SandboxGrant[] {
  loadSandboxPolicy()
  if (state.grants.length > 0) {
    state.grants = []
    persist()
  }
  return []
}

/** 拷贝返回：调用方（IPC 序列化、渲染层）不该拿到内部可变引用。 */
export function listGrants(): SandboxGrant[] {
  loadSandboxPolicy()
  return state.grants.map((g) => ({ ...g, kinds: [...g.kinds] }))
}

// ── 自动批准规则 ────────────────────────────────────────────────────────────

/**
 * 单条规则的工具名长度上限，与后端 `MAX_RULE_PATTERN_LEN` **必须一致**。
 *
 * 不一致的后果是「设置页显示有这条规则、实际到后端被丢弃」——正是用户最怕的那种
 * 假对齐。宁可本地先拒，也别让 UI 说谎。
 */
export const MAX_RULE_TOOL_LEN = 120

/**
 * 不能被 allow 规则放宽的工具，与后端 `RULE_IMMUNE_TOOLS` **必须一致**。
 *
 * <p>它们能在本地执行任意操作。放宽它们只能走档位切换（主进程原生确认），
 * 不能靠一条随请求上行的规则 —— 否则客户端自报的规则就成了绕过原生确认的侧门。
 * deny 规则不受此限制（收紧不需要理由）。</p>
 */
import { isSafeCommandVerb, RULE_IMMUNE_TOOLS } from '../../shared/types'

export { RULE_IMMUNE_TOOLS }

/** 同名工具只留一条：最近一次决策覆盖之前的。 */
export function upsertRule(rule: ApprovalRule): ApprovalRule[] {
  loadSandboxPolicy()
  if (!rule || typeof rule.tool !== 'string') return listRules()
  if (rule.action !== 'allow' && rule.action !== 'deny') return listRules()
  const tool = rule.tool.trim()
  if (tool.length === 0 || tool.length > MAX_RULE_TOOL_LEN) return listRules()
  // 前缀规则：只认安全首词，且破坏性首词直接拒绝（宁可不让配，也别配出"允许 del"）。
  const commandPrefix =
    rule.commandPrefix && isValidCommandPrefix(rule.commandPrefix) && isSafeCommandVerb(rule.commandPrefix)
      ? rule.commandPrefix
      : undefined
  // 裸 `*` 的免审批与「命令/删除类工具的**工具级**免审批」在后端都会被忽略。
  // 注意前缀级 allow 是例外（它只放开一个首词）。
  if (rule.action === 'allow' && !commandPrefix) {
    if (tool === '*' || RULE_IMMUNE_TOOLS.includes(tool)) {
      return listRules()
    }
  }
  const next: ApprovalRule = commandPrefix
    ? { tool, action: rule.action, commandPrefix }
    : { tool, action: rule.action }
  const key = ruleKey(next)
  const idx = state.rules.findIndex((r) => ruleKey(r) === key)
  if (idx >= 0) state.rules[idx] = next
  else state.rules.push(next)
  persist()
  return listRules()
}

export function removeRule(tool: string, commandPrefix?: string): ApprovalRule[] {
  loadSandboxPolicy()
  const key = `${tool}|${commandPrefix ?? ''}`
  const next = state.rules.filter((r) => ruleKey(r) !== key)
  if (next.length !== state.rules.length) {
    state.rules = next
    persist()
  }
  return listRules()
}

// 破坏性动词黑名单与判定收口到 shared（`DESTRUCTIVE_COMMAND_VERBS` / `isSafeCommandVerb`）。
// 后端 UnifiedStreamService 里有一份 Java 副本，两处必须同步——改动时记得两边一起改。

export function clearRules(): ApprovalRule[] {
  loadSandboxPolicy()
  if (state.rules.length > 0) {
    state.rules = []
    persist()
  }
  return []
}

export function listRules(): ApprovalRule[] {
  loadSandboxPolicy()
  return state.rules.map((r) => ({ ...r }))
}

/** 规则匹配（尾部 * 通配）。导出纯函数便于单测。 */
export function matchRule(rules: ApprovalRule[], toolName: string): ApprovalRule | null {
  if (!toolName) return null
  const hit = rules.find((r) =>
    r.tool.endsWith('*') ? toolName.startsWith(r.tool.slice(0, -1)) : toolName === r.tool
  )
  return hit ?? null
}

// ── 聚合 ────────────────────────────────────────────────────────────────────

/** 设置页一次拉全，避免多个 IPC 各自读盘拼出不一致的快照。 */
export function getStatus(): SandboxPolicyStatus {
  loadSandboxPolicy()
  return {
    fileAccess: state.fileAccess,
    approvalPolicy: state.approvalPolicy,
    permission: legacyPermissionOf(state.fileAccess, state.approvalPolicy),
    confirmTimeoutSec: state.confirmTimeoutSec,
    minConfirmTimeoutSec: MIN_CONFIRM_TIMEOUT_SEC,
    maxConfirmTimeoutSec: MAX_CONFIRM_TIMEOUT_SEC,
    grants: listGrants(),
    rules: listRules()
  }
}

/** 仅供单测/诊断：把内存状态复位到「未读盘」。 */
export function __resetForTests(): void {
  loaded = false
  state = { ...DEFAULT_STATE, grants: [], rules: [] }
}
