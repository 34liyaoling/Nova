/**
 * 工作区作用域 —— 「这个会话的执行根在哪」的**唯一归属**。
 *
 * <p>从 `ipc/fileHandlers.ts` 抽出的原因：根解析被文件工具、命令执行、变更追踪、
 * MCP 子进程 cwd、记忆/技能存储五处同时依赖，却和它们混在同一个 4700 行文件里，
 * 既无法单独测试，也没法看清谁在改根。</p>
 *
 * <p>**状态语义不变**：`userSelectedRoot` 是用户手选的全局根，`sessionRoots` 是
 * 每会话绑定的实际执行根（手选或自动分配）。两者刻意分开 —— 以前共用一个
 * projectRoot，导致「自动分配的会话目录」被当成「用户已选目录」，
 * 第二个会话直接复用了第一个会话的工作目录。</p>
 */
import { mkdirSync } from 'fs'
import { mkdir, realpath, stat } from 'fs/promises'
import { app } from 'electron'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'

/** 用户手选的项目根；为空时按会话分配默认目录。 */
let userSelectedRoot: string | null = null
/** 目录选择的代次：异步设置回来时据此判断「用户是否又选了一次」。 */
let projectSelectionGeneration = 0
/** conversationId → 已绑定的执行根，包含手选目录和自动目录。 */
export const sessionRoots = new Map<number, string>()

export function getUserSelectedRoot(): string | null {
  return userSelectedRoot
}

export function setUserSelectedRoot(root: string | null): void {
  userSelectedRoot = root
}

/** 递增并返回当前代次（`set-project` 用它识别并发选择）。 */
export function bumpProjectGeneration(): number {
  return ++projectSelectionGeneration
}

export function isStaleProjectGeneration(generation: number): boolean {
  return generation !== projectSelectionGeneration
}

export function getSessionRoot(conversationId: number): string | undefined {
  return sessionRoots.get(conversationId)
}

export function setSessionRoot(conversationId: number, root: string): void {
  sessionRoots.set(conversationId, root)
}

/** 某会话当前生效的执行根（已绑定优先，其次用户手选，最后按会话分配）。 */
export function scopedRootOf(conversationId: number): string | null {
  return sessionRoots.get(conversationId) ?? userSelectedRoot ?? null
}

/** 默认工作目录根（Nova 安装后即存在）：<userData>/work-mode-projects。 */
export function defaultWorkspaceRoot(): string {
  return join(app.getPath('userData'), 'work-mode-projects')
}

/**
 * 解析某次工具调用应使用的沙箱根。
 * 优先会话已绑定的根；首次绑定采用用户手选根或该会话的默认目录。每次 mkdir 递归，
 * 顺带保证目录被外部删除后能自愈。无法确定会话时抛错（不再退回全局根）。
 */
export async function resolveRootForConversation(
  conversationId: number | null | undefined
): Promise<string> {
  if (typeof conversationId !== 'number' || !Number.isInteger(conversationId)) {
    throw new Error('尚未选择项目文件夹，且无法确定所属会话，禁止该操作。请先打开一个文件夹。')
  }
  const dir =
    sessionRoots.get(conversationId) ?? userSelectedRoot ?? join(defaultWorkspaceRoot(), String(conversationId))
  sessionRoots.set(conversationId, dir)
  await mkdir(dir, { recursive: true })
  return dir
}

/** Normalize a project root for comparison (resolve + lowercase on win32). */
export function normalizeForCompare(p: string): string {
  const resolved = resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Resolve a tool-supplied path against the sandbox root so that relative
 * paths are rooted at the project (matching how authorize validates).
 * This fixes the "validates against projectRoot but reads from process cwd"
 * mismatch: both the scope check and the actual FS read now use the same path.
 * Returns the original absolute path unchanged; relative paths get resolved
 * under the root.
 */
export function resolveInProject(root: string, target: string): string {
  if (!target) return target
  if (isAbsolute(target)) return target
  return resolve(root, target)
}

/** 无害的空设备：这类根外路径不应被判为逃逸。 */
export function isSafeSink(p: string): boolean {
  const n = p.replace(/\\/g, '/').toLowerCase()
  return n === '/dev/null' || n === '/dev/stdout' || n === '/dev/stderr' || n === 'nul'
}

/**
 * 解析目标最近「已存在祖先」的真实路径，再把不存在的词法尾巴拼回去。
 * 用于新建文件：既挡住「符号链接父目录指向根外」的逃逸，又不会把目标塌缩成
 * 祖先本身（后者会让 relative 变成 ''，被写入分支误判成"写入根目录本身"）。
 */
export async function resolveNearestAncestor(abs: string): Promise<string> {
  let probe = abs
  while (true) {
    try {
      const resolvedAncestor = await realpath(probe)
      const tail = relative(probe, abs)
      return tail ? resolve(resolvedAncestor, tail) : resolvedAncestor
    } catch {
      const parent = dirname(probe)
      if (parent === probe) return abs // 盘符根也不存在：保留词法路径
      probe = parent
    }
  }
}


/**
 * 解析某会话的沙箱根（对外暴露）。技能处理器据此定位会话所属项目，
 * 复用同一份 userSelectedRoot / sessionRoots 状态，避免出现第二套根解析。
 */
export async function resolveProjectRootForConversation(
  conversationId?: number
): Promise<string> {
  return resolveRootForConversation(conversationId)
}

/**
 * MCP 子进程的起始目录（沙箱基目录）：用户手选根优先，否则默认工作目录根。
 * 与文件沙箱同源，避免子进程从 Electron 进程 cwd 解析相对路径而落到项目之外。
 */
export function sandboxBaseDir(): string {
  const dir = userSelectedRoot ?? defaultWorkspaceRoot()
  // 子进程 cwd 必须真实存在，否则 spawn 直接 ENOENT（首启 / 未选文件夹时该目录还没被建）。
  // 与 resolveRootForConversation 一样按需递归创建，保证「返回的路径一定可用」。
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    /* 无法创建时保持原路径，交由 spawn 报错并让上层降级 */
  }
  return dir
}

/**
 * 绝对路径是否落在根内（大小写不敏感，仅做路径字符串比较，**不解析符号链接**）。
 *
 * <p>只用于「这个路径属于哪个工作区」这类快速归类；真正的越界判定必须走
 * `sandbox/scopeCheck.checkPathInScope`，那里会 realpath 后比较，能识别软链逃逸。</p>
 */
export function isInsideRoot(absPath: string, root: string): boolean {
  const a = absPath.toLowerCase()
  const b = resolve(root).toLowerCase()
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep)
}
