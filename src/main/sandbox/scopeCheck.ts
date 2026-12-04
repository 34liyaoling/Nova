/**
 * 路径范围判定 —— 「这条路径在不在沙箱根里」的纯逻辑。
 *
 * <p>从 `ipc/fileHandlers.ts` 抽出，且**不做任何权限决策**：这里只回答
 * 「绝对路径是什么、有没有越界、越界的授权粒度该多大」。是否放行、要不要弹框，
 * 由 `sandbox/authorize.ts` 依据档位决定。分开的价值是前者可以脱离 Electron
 * 与 IPC 直接跑测试（见 `tests/authorize-scope.test.cjs`）。</p>
 */
import { realpath, stat } from 'fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'path'
import { normalizeForCompare, resolveInProject, resolveNearestAncestor } from '../workspace/scope'

/**
 * 「这次访问会碰文件系统吗、怎么碰」—— 权限判定的最小维度。
 * 读不改变磁盘，写改内容，命令可能改任何东西（含外部状态）。
 */
export type OpKind = 'read' | 'write' | 'command'

export interface ScopeResult {
  /** 越界时是错误信息，合法时为 null。 */
  error: string | null
  /** 已完成符号链接解析的安全路径，实际读写应以它为准。 */
  safePath: string
}

/**
 * Check whether `target` stays inside `root`. Resolves `..` / symlinks and
 * lowercases drive letters on Windows so `D:\Foo` vs `d:\foo` don't bypass it.
 * Also resolves the root itself, so a symlinked / short-named root doesn't
 * misjudge legitimate files as out of scope.
 */
export async function checkPathInScope(
  root: string,
  target: string,
  kind: OpKind
): Promise<ScopeResult> {
  // Reject goofy input outright.
  if (baseIsUnsafe(root)) {
    return { error: `沙箱根目录不可用：${root}`, safePath: target }
  }

  // 根也解析为真实路径：两侧算法一致，避免符号链接/短名导致根内文件被误判越界。
  let rootReal: string
  try {
    rootReal = await realpath(root)
  } catch {
    return { error: `沙箱根目录不存在或不可访问：${root}`, safePath: target }
  }
  const rootNorm = normalizeForCompare(rootReal)

  // Resolve against the project root so relative paths (e.g. "src/main.ts")
  // are treated as being under the root, and absolute paths are checked as-is.
  const abs = isAbsolute(target) ? target : resolve(rootReal, target)
  let real = abs
  try {
    real = await realpath(abs)
  } catch {
    // 目标还不存在（新建文件）：回溯最近已存在祖先再拼词法尾巴。
    real = await resolveNearestAncestor(abs)
  }

  const absNorm = normalizeForCompare(real)
  const rel = relative(rootNorm, absNorm)

  // If the resolved path is outside the root, `relative` yields `..` or an
  // absolute path.
  const isInside =
    rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))

  if (kind === 'command') {
    // Commands may target a directory at/under the root (their cwd).
    return isInside
      ? { error: null, safePath: real }
      : { error: `命令工作目录超出沙箱范围：${real}`, safePath: real }
  }
  if (kind === 'read') {
    // Allow reading the root dir itself.
    return isInside
      ? { error: null, safePath: real }
      : { error: `文件超出沙箱范围（只读作用于项目根目录内）：${real}`, safePath: real }
  }
  // write: must not be the root itself and must be strictly inside.
  if (rel === '' || rel === '.') {
    return { error: `不能写入项目根目录本身：${real}`, safePath: real }
  }
  return isInside
    ? { error: null, safePath: real }
    : { error: `文件超出沙箱范围，禁止写入：${real}`, safePath: real }
}

/** Guard: reject empty / non-absolute / root-or-drive-root roots like `D:\`. */
export function baseIsUnsafe(root: string): boolean {
  if (!root || !isAbsolute(root)) return true
  const rootNorm = normalizeForCompare(root)
  // Windows drive root "D:\" or "D:/" -> treat as too broad.
  if (process.platform === 'win32' && /^[a-z]:[\\/]?$/i.test(root.trim())) {
    return true
  }
  if (rootNorm === sep) return true // "/" on unix
  // Minimal depth guard (mirrors CodePilot's getPathDepth >= 2).
  return root.split(/[\\/]/).filter(Boolean).length < 2
}

/**
 * 校验用户手选的沙箱根：必须存在、是目录、非盘符根/根目录、深度足够，
 * 并返回解析后的真实路径。设置时就挡掉，避免之后每次工具调用都失败。
 */
export async function validateUserRoot(
  input: string
): Promise<{ root: string } | { error: string }> {
  const trimmed = input.trim()
  if (baseIsUnsafe(trimmed)) {
    return { error: '所选路径过于宽泛（不能使用盘符根或系统根目录作为项目文件夹）' }
  }
  let st
  try {
    st = await stat(trimmed)
  } catch {
    return { error: '目录不存在，无法设为项目文件夹' }
  }
  if (!st.isDirectory()) {
    return { error: '所选路径不是目录，无法设为项目文件夹' }
  }
  try {
    return { root: await realpath(trimmed) }
  } catch {
    return { error: '目录不可访问，无法设为项目文件夹' }
  }
}

/**
 * 一次授权能覆盖的最浅层级：至少两级（`C:////dir`）。
 *
 * <p>比这更浅就是盘符根，一旦被记成授权等于**整盘放行**。实测数据里真的出现过一条
 * `root: "\\"`（命令授权）—— 用户点了一次"允许"，换来的却是全盘免问。
 * 加了这条护栏后，宁可只授权这一个文件，也不退到盘。</p>
 */
export function isTooShallowToGrant(scope: string): boolean {
  const normalized = resolve(scope).replace(/[\\/]+$/, '')
  if (!normalized) return true
  return /^[A-Za-z]:$/.test(normalized)
}

/**
 * 一次越界放行的**作用域**：文件记它所在的目录，目录记它自己。
 *
 * <p>为什么不记工作目录（改造前的做法）：那等于「允许过一次越界命令，之后这个
 * 工作目录下任何越界命令都不再问」—— 用户为了读一眼日志点的允许，把全盘的写和
 * 命令一起放开了。本文件另一处的原则是"授权不该被放大成整棵树"，那条原则同样
 * 适用于这里。</p>
 *
 * <p>为什么不记具体文件：目录里的日志/构建产物天天换名字，逐文件记只会让用户
 * 反复点允许。目录是"用户心里的一个地方"，也是最接近浏览器「允许此站点」的粒度。</p>
 */
export async function grantScopeOf(target: string): Promise<string> {
  let scope = dirname(resolve(target))
  try {
    const st = await stat(target)
    // 越界的是目录本身（如 list_directory）：授权这个目录，而不是它的父目录 ——
    // 否则「允许看 D://logs」会变成「允许看 D://」，那是另一回事。
    if (st.isDirectory()) scope = resolve(target)
  } catch {
    // 目标还不存在（写一个新文件）：退到父目录。
  }
  // 退到盘符根就**不退**：宁可只授权这一个文件，也不能把整个盘放开。
  if (isTooShallowToGrant(scope)) return resolve(target)
  return scope
}
