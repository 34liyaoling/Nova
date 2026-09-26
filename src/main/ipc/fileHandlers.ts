import {
  readFile,
  writeFile,
  mkdir,
  readdir,
  stat,
  realpath
} from 'fs/promises'
import { dialog, ipcMain, BrowserWindow, app } from 'electron'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { exec, type ExecException } from 'child_process'
import type { ToolExecutionResult, FileChangeSummary } from '../../shared/types'

/**
 * Default timeout for shell command execution (30 seconds). */
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000

/** Maximum output buffer size for shell commands (10 MB). */
const MAX_COMMAND_BUFFER = 10 * 1024 * 1024

/**
 * 主进程硬校验：拒绝明显破坏性的系统命令，防止被渲染页或提示注入诱导执行。
 * 只拦截整条命令里的高危系统操作，不误伤 `rm`、`git` 等常规开发命令。
 * 命中任一规则即抛错，命令不会被执行。作为 enforceSandbox（限 cwd）之外的兜底。
 */
function assertCommandSafe(command: string): void {
  // 单个高危系统破坏命令（整词/后接空白或结束符，允许带 sudo 前缀）。
  // - 关机/重启/断电：shutdown reboot halt poweroff
  // - 分区/格式化：mkfs* fdisk parted
  const destructiveCmd =
    /(^|[\s;&|])(sudo\s+)?(?:shutdown|reboot|halt|poweroff|mkfs(?:\.\w+)?|fdisk|parted)(?:[\s;&|]|$)/i
  if (destructiveCmd.test(command)) {
    throw new Error('命令被拒绝：不允许执行高危系统命令（关机/分区/格式化等）')
  }
  // 根目录破坏性操作或原始磁盘写入。
  const rootFs =
    /(?:\brm\s+(?:-[^[\s;]*[rf][^[\s;]*\s+)+(?:\/\s*$|\/\*)|chmod\s+-R\s+777\s+\/|dd\s+if=[^\s]+\s+of=\/dev\/|:\(\)\{)/i
  if (rootFs.test(command)) {
    throw new Error('命令被拒绝：不允许根目录/原始磁盘等破坏性操作')
  }
  // 下载并直接管道执行远程脚本。
  const remoteScript = /\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:ba)?sh\b/i
  if (remoteScript.test(command)) {
    throw new Error('命令被拒绝：不允许直接执行网络下载的脚本')
  }
}

/**
 * Wrap a handler in a try/catch so it never throws to the IPC caller.
 * Always returns a ToolExecutionResult, measuring the elapsed time.
 */
async function safeExecute(
  fn: () => Promise<string>
): Promise<ToolExecutionResult> {
  const start = Date.now()
  try {
    const data = await fn()
    return { success: true, data, durationMs: Date.now() - start }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    return { success: false, error: message, durationMs: Date.now() - start }
  }
}

/**
 * Validate that a value is a non-empty string.
 * Returns an error message string if invalid, or null if valid.
 */
function validateNonEmptyString(
  value: unknown,
  label: string
): string | null {
  if (typeof value !== 'string' || value.length === 0) {
    return `${label} must be a non-empty string`
  }
  return null
}

// ---------------------------------------------------------------------------
// IPC channel names (kept in sync with src/preload/index.ts)
// ---------------------------------------------------------------------------

export const IPC_CHANNELS = {
  READ_FILE: 'tool:read-file',
  WRITE_FILE: 'tool:write-file',
  EDIT_FILE: 'tool:edit-file',
  RUN_COMMAND: 'tool:run-command',
  LIST_DIRECTORY: 'tool:list-directory',
  SELECT_FOLDER: 'dialog:select-folder',
  SET_PROJECT: 'sandbox:set-project',
  SET_PERMISSION: 'sandbox:set-permission',
  SET_SESSION_WORKSPACE: 'sandbox:set-session-workspace',
  GET_FILE_CHANGES: 'tracking:get-file-changes'
} as const

// ---------------------------------------------------------------------------
// Sandbox state + path scope checks
// ---------------------------------------------------------------------------

/**
 * Permission levels for the AI sandbox.
 * - readonly:  only read files inside the project root; writes / commands blocked
 * - standard:  read/write inside the project root; commands restricted to root
 * - full:      may escape the project root, but escaping writes/commands require
 *              an explicit confirmation dialog
 */
export type SandboxPermission = 'readonly' | 'standard' | 'full'

/// Which operations touch the filesystem outside a pure read.
type OpKind = 'read' | 'write' | 'command'

let projectRoot: string | null = null
let currentPermission: SandboxPermission = 'standard'

// ── 文件改动追踪（第 3 步：任务结束显示"n 个文件已更改"+diff） ─────────────
// conversationId → (绝对路径 → {修改前, 修改后})。只追踪显式写入（write/edit）
// 与 git 目录下的命令（run_command 执行后 git status/diff 捕获）。
const conversationFileChanges = new Map<
  number,
  Map<string, { oldContent: string | null; newContent: string }>
>()
/** 当前活跃会话 id：由 handleSetSessionWorkspace（每次发消息前调用）维护。 */
let currentConversationId: number | null = null

/** 记录一次文件变更到当前会话（失败静默，不阻塞工具执行）。 */
function trackFileChange(
  absPath: string,
  oldContent: string | null,
  newContent: string
): void {
  if (currentConversationId == null) return
  try {
    const conv = conversationFileChanges.get(currentConversationId)
    const map = conv ?? new Map<string, { oldContent: string | null; newContent: string }>()
    map.set(absPath, { oldContent, newContent })
    conversationFileChanges.set(currentConversationId, map)
  } catch (e) {
    console.warn('[trackFileChange] failed', e)
  }
}

/** 简单逐行 LCS diff：统计新增/删除行数（用于汇总卡 "+x -y"）。 */
function countDiffLines(
  oldContent: string | null,
  newContent: string
): { additions: number; deletions: number } {
  const oldLines = (oldContent ?? '').split('\n')
  const newLines = newContent.split('\n')
  const n = oldLines.length
  const m = newLines.length
  // dp[i][j]：oldLines[0..i) 与 newLines[0..j) 的 LCS 长度（空间优化为两行滚动）
  let prev = new Array<number>(m + 1).fill(0)
  let curr = new Array<number>(m + 1).fill(0)
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      curr[j] =
        oldLines[i - 1] === newLines[j - 1]
          ? prev[j - 1] + 1
          : Math.max(prev[j], curr[j - 1])
    }
    ;[prev, curr] = [curr, prev]
    curr.fill(0)
  }
  const lcs = prev[m]
  return { additions: m - lcs, deletions: n - lcs }
}

/** 默认工作目录根（Nova 安装后即存在）：<userData>/work-mode-projects。 */
function defaultWorkspaceRoot(): string {
  return join(app.getPath('userData'), 'work-mode-projects')
}

/** Normalize a project root for comparison (resolve + lowercase on win32). */
function normalizeForCompare(p: string): string {
  const resolved = resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Resolve a tool-supplied path against the project root so that relative
 * paths are rooted at the project (matching how enforceSandbox validates).
 * This fixes the "validates against projectRoot but reads from process cwd"
 * mismatch: both the scope check and the actual FS read now use the same path.
 * Returns the original absolute path unchanged; relative paths get resolved
 * under projectRoot (falling back to the raw path when no root is set).
 */
function resolveInProject(target: string): string {
  if (!target) return target
  if (isAbsolute(target)) return target
  if (projectRoot) return resolve(projectRoot, target)
  return target
}

/**
 * Check whether `target` stays inside `root`. Resolves `..` / symlinks and
 * lowercases drive letters on Windows so `D:\Foo` vs `d:\foo` don't bypass it.
 * Returns null when the path is inside; otherwise an error message.
 */
async function checkPathInScope(
  root: string,
  target: string,
  kind: OpKind
): Promise<string | null> {
  // Reject goofy input outright.
  if (baseIsUnsafe(root)) {
    return `沙箱根目录不可用：${root}`
  }
  const rootNorm = normalizeForCompare(root)

  // Resolve against the project root so relative paths (e.g. "src/main.ts")
  // are treated as being under the root, and absolute paths are checked as-is.
  const abs = isAbsolute(target) ? target : resolve(root, target)
  let real = abs
  try {
    // Resolve symlinks so a link pointing outside the root can't be the escape
    // hatch. If the file doesn't exist yet (e.g. a new file being written),
    // fall back to the lexical path.
    real = await realpath(abs)
  } catch {
    // Path may not exist yet — check the nearest existing ancestor to catch
    // symlinked parents. This is a best-effort guard; the write itself will
    // still be scoped to root on the parent directories it creates.
    let probe: string = abs
    const stack: string[] = []
    while (probe !== root && probe !== dirname(probe)) {
      try {
        await realpath(probe)
        real = await realpath(probe)
        break
      } catch {
        stack.push(probe)
        probe = dirname(probe)
      }
    }
    real = await realpath(probe)
  }

  const absNorm = normalizeForCompare(real)
  const rel = relative(rootNorm, absNorm)

  // If the resolved path is outside the root, `relative` yields `..` or an
  // absolute path.
  const isInside = rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))

  if (kind === 'command') {
    // Commands may target a directory at/under the root (their cwd).
    return isInside ? null : `命令工作目录超出沙箱范围：${real}`
  }
  if (kind === 'read') {
    // Allow reading the root dir itself.
    return isInside
      ? null
      : `文件超出沙箱范围（只读作用于项目根目录内）：${real}`
  }
  // write: must not be the root itself and must be strictly inside.
  if (rel === '' || rel === '.') {
    return `不能写入项目根目录本身：${real}`
  }
  return isInside
    ? null
    : `文件超出沙箱范围，禁止写入：${real}`
}

/** Guard: reject empty / non-absolute / root-or-drive-root roots like `D:\`. */
function baseIsUnsafe(root: string): boolean {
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
 * Enforce the sandbox for a given operation. Throws when the operation is
 * rejected (readonly blocks writes/commands; path is out of scope; full
 * permission escapes require an on-screen confirmation).
 */
async function enforceSandbox(
  targetPath: string | undefined,
  kind: OpKind,
  window: BrowserWindow | null
): Promise<void> {
  if (!projectRoot) {
    // 未选择项目文件夹：所有操作（含只读）都拒绝，提示先打开文件夹。
    // 之前只读会在未选文件夹时放开，导致 AI 无提示只读访问项目根目录以外的任意目录。
    throw new Error('尚未选择项目文件夹，禁止该操作。请先打开一个文件夹。')
  }

  // readonly level: reading inside the root is fine; anything else is blocked.
  if (currentPermission === 'readonly') {
    if (kind === 'read') {
      if (targetPath) {
        const errMsg = await checkPathInScope(projectRoot, targetPath, 'read')
        if (errMsg) throw new Error(errMsg)
      }
      return
    }
    throw new Error(
      '当前为「只读」权限，AI 不能修改文件或执行命令。请到输入框底部升级权限。'
    )
  }

  // standard level: everything must stay inside the project root.
  if (currentPermission === 'standard') {
    if (targetPath) {
      const errMsg = await checkPathInScope(projectRoot, targetPath, kind)
      if (errMsg) throw new Error(errMsg)
    }
    return
  }

  // full level: if the target is inside the root, allow silently; if it
  // escapes, ask the user to confirm before proceeding.
  if (targetPath) {
    const errMsg = await checkPathInScope(projectRoot, targetPath, kind)
    if (!errMsg) return // inside root -> fine
    const confirmed = await confirmEscape(window, kind, targetPath)
    if (!confirmed) {
      throw new Error('用户取消了越界操作：' + targetPath)
    }
  }
}

/** Show a confirmation dialog when a "full" permission op escapes the root. */
async function confirmEscape(
  window: BrowserWindow | null,
  kind: OpKind,
  target: string
): Promise<boolean> {
  const label = kind === 'write' ? '写入文件' : kind === 'command' ? '执行命令' : '读取文件'
  const win = window ?? BrowserWindow.getFocusedWindow()
  const opts: Electron.MessageBoxOptions = {
    type: 'warning',
    title: '越界操作确认',
    message: `「完全访问」模式下 AI 请求${label}`,
    detail: target,
    buttons: ['允许', '拒绝'],
    defaultId: 1,
    cancelId: 1
  }
  const result = win
    ? await dialog.showMessageBox(win, opts)
    : await dialog.showMessageBox(opts)
  return result.response === 0
}

// ---------------------------------------------------------------------------
// Handler: dialog:select-folder / sandbox state
// ---------------------------------------------------------------------------

async function handleSelectFolder(
  event: Electron.IpcMainInvokeEvent
): Promise<{ canceled: boolean; path?: string }> {
  const win = BrowserWindow.fromWebContents(event.sender)
  const opts: Electron.OpenDialogOptions = {
    title: '选择项目文件夹',
    properties: ['openDirectory']
  }
  const result = win
    ? await dialog.showOpenDialog(win, opts)
    : await dialog.showOpenDialog(opts)
  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true }
  }
  projectRoot = result.filePaths[0]
  return { canceled: false, path: projectRoot }
}

async function handleSetProject(
  _event: Electron.IpcMainInvokeEvent,
  path: string | null
): Promise<{ ok: boolean; projectPath: string | null; error?: string }> {
  // 清空路径：直接解绑沙箱根。
  if (!path || !path.trim()) {
    projectRoot = null
    return { ok: true, projectPath: projectRoot }
  }
  const trimmed = path.trim()
  // 拒绝不存在的目录：若沙箱根是一个无效目录，AI 每一次工具调用都会在
  // projectRoot 上 realpath 校验失败（ENOENT），导致全部工具批量失败。
  let st
  try {
    st = await stat(trimmed)
  } catch {
    return { ok: false, projectPath: null, error: '目录不存在，无法设为项目文件夹' }
  }
  if (!st.isDirectory()) {
    return { ok: false, projectPath: null, error: '所选路径不是目录，无法设为项目文件夹' }
  }
  projectRoot = trimmed
  return { ok: true, projectPath: projectRoot }
}

function handleSetPermission(
  _event: Electron.IpcMainInvokeEvent,
  level: SandboxPermission
): { ok: boolean; permission: SandboxPermission } {
  if (level === 'readonly' || level === 'standard' || level === 'full') {
    currentPermission = level
  }
  return { ok: true, permission: currentPermission }
}

// ---------------------------------------------------------------------------
// Handler: sandbox:set-session-workspace
// 未选择项目文件夹时，为每个会话分配一个隔离的默认工作目录：
//   <userData>/work-mode-projects/<conversationId>
// 调用前创建该目录并设为当前沙箱根（projectRoot），用户已手选目录时不变。
// ---------------------------------------------------------------------------

async function handleSetSessionWorkspace(
  _event: Electron.IpcMainInvokeEvent,
  conversationId: number
): Promise<{ ok: boolean; path: string | null; created: boolean; error?: string }> {
  try {
    if (!Number.isInteger(conversationId)) {
      return { ok: false, path: null, created: false, error: '无效的会话参数' }
    }
    // 记录当前活跃会话：后续 write/edit/run_command 的改动都归到这个会话。
    currentConversationId = conversationId
    // 用户已手选项目目录：以用户选择为准，不创建默认工作目录。
    if (projectRoot) {
      return { ok: true, path: projectRoot, created: false }
    }
    // 会话 id 为全局自增主键，天然唯一，直接作为目录名隔离各会话。
    const dir = join(defaultWorkspaceRoot(), String(conversationId))
    await mkdir(dir, { recursive: true })
    projectRoot = dir
    return { ok: true, path: dir, created: true }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, path: null, created: false, error: `创建会话工作目录失败：${msg}` }
  }
}

// ---------------------------------------------------------------------------
// Handler: tool:read-file
// ---------------------------------------------------------------------------

async function handleReadFile(
  event: Electron.IpcMainInvokeEvent,
  filePath: string
): Promise<ToolExecutionResult> {
  return safeExecute(async () => {
    const err = validateNonEmptyString(filePath, 'filePath')
    if (err) throw new Error(err)

    // 先把相对路径 resolve 到项目根，保证沙箱校验与实际读取用同一路径。
    const absPath = resolveInProject(filePath)
    await enforceSandbox(absPath, 'read', BrowserWindow.fromWebContents(event.sender))

    const content = await readFile(absPath, 'utf-8')
    return content
  })
}

// ---------------------------------------------------------------------------
// Handler: tool:write-file
// ---------------------------------------------------------------------------

async function handleWriteFile(
  event: Electron.IpcMainInvokeEvent,
  filePath: string,
  content: string
): Promise<ToolExecutionResult> {
  return safeExecute(async () => {
    const pathErr = validateNonEmptyString(filePath, 'filePath')
    if (pathErr) throw new Error(pathErr)
    if (typeof content !== 'string') {
      throw new Error('content must be a string')
    }

    const absPath = resolveInProject(filePath)
    await enforceSandbox(absPath, 'write', BrowserWindow.fromWebContents(event.sender))

    // 记录旧内容（用于 diff）
    let oldContent: string | null = null
    try {
      oldContent = await readFile(absPath, 'utf-8')
    } catch {
      oldContent = null // 文件不存在 = 新增文件
    }

    // Create parent directories recursively if they don't exist
    const parentDir = dirname(absPath)
    await mkdir(parentDir, { recursive: true })

    await writeFile(absPath, content, 'utf-8')
    trackFileChange(absPath, oldContent, content)
    return content
  })
}

// ---------------------------------------------------------------------------
// Handler: tool:edit-file
// ---------------------------------------------------------------------------

async function handleEditFile(
  event: Electron.IpcMainInvokeEvent,
  filePath: string,
  oldText: string,
  newText: string
): Promise<ToolExecutionResult> {
  return safeExecute(async () => {
    const pathErr = validateNonEmptyString(filePath, 'filePath')
    if (pathErr) throw new Error(pathErr)
    if (typeof oldText !== 'string') {
      throw new Error('oldText must be a string')
    }
    if (typeof newText !== 'string') {
      throw new Error('newText must be a string')
    }
    if (oldText.length === 0) {
      throw new Error('oldText must be a non-empty string')
    }

    const absPath = resolveInProject(filePath)
    await enforceSandbox(absPath, 'write', BrowserWindow.fromWebContents(event.sender))

    const oldContent = await readFile(absPath, 'utf-8')

    if (!oldContent.includes(oldText)) {
      throw new Error('oldText not found in file')
    }

    const modified = oldContent.replace(oldText, newText)

    await writeFile(absPath, modified, 'utf-8')
    trackFileChange(absPath, oldContent, modified)
    return modified
  })
}

// ---------------------------------------------------------------------------
// Handler: tool:run-command
// ---------------------------------------------------------------------------

interface ExecResult {
  stdout: string
  stderr: string
  exitCode: number | null
}

/**
 * Execute a shell command with a timeout. Resolves (never rejects) with
 * stdout, stderr, and exitCode. On timeout, the child process is killed
 * and exitCode is null with a note appended to stderr.
 */
function execWithTimeout(
  command: string,
  cwd: string | undefined,
  timeoutMs: number
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = exec(
      command,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: MAX_COMMAND_BUFFER
      },
      (error: ExecException | null, stdout: string, stderr: string) => {
        if (error) {
          // error.code can be a number (exit code) or a string (signal name)
          const exitCode =
            typeof error.code === 'number' ? error.code : null
          const timeoutNote = error.killed
            ? '\n[Process terminated: timeout or signal]'
            : ''
          resolve({
            stdout,
            stderr: stderr + timeoutNote,
            exitCode
          })
        } else {
          resolve({ stdout, stderr, exitCode: 0 })
        }
      }
    )

    // Safety-net timer — if the exec timeout option somehow doesn't fire,
    // kill the process explicitly.
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
    }, timeoutMs + 1000)

    child.on('close', () => {
      clearTimeout(timer)
    })
  })
}

async function handleRunCommand(
  event: Electron.IpcMainInvokeEvent,
  command: string,
  cwd?: string,
  timeoutMs?: number
): Promise<ToolExecutionResult> {
  return safeExecute(async () => {
    const err = validateNonEmptyString(command, 'command')
    if (err) throw new Error(err)

    // 主进程侧硬校验：拦截高危/破坏性命令（独立于前端，作为攻击面兜底）。
    assertCommandSafe(command)

    // Default the working directory to the project root when none is given,
    // so commands don't land somewhere random.
    const effectiveCwd = cwd && cwd.trim() ? cwd : projectRoot ?? undefined

    // Commands are scoped to the project root whenever a root is set.
    await enforceSandbox(effectiveCwd, 'command', BrowserWindow.fromWebContents(event.sender))

    const timeout = timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS

    const result = await execWithTimeout(command, effectiveCwd, timeout)

    // 仅 git 仓库目录：命令执行后用 git status/diff 捕获工作区变更（异步，不阻塞返回）。
    // 非 git 目录的命令改动不追踪（避免误报，等第 4 步回溯回退文件时再细化）。
    void captureGitChanges(effectiveCwd)

    // Return a JSON string so the renderer can parse stdout/stderr/exitCode
    return JSON.stringify(result)
  })
}

/** 执行一条 git 命令（失败 reject，调用方自行兜底）。 */
function execGit(
  command: string,
  cwd: string
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    exec(
      command,
      { cwd, timeout: 10_000, maxBuffer: 10 * 1024 * 1024 },
      (error: ExecException | null, stdout: string, stderr: string) => {
        if (error) reject(error)
        else resolve({ stdout, stderr })
      }
    )
  })
}

/**
 * 捕获 git 工作区变更并记入当前会话：仅当 cwd 位于 git 仓库内。
 * 遍历 `git status --porcelain`，用 `git show HEAD:<path>` 取旧内容、磁盘读新内容，
 * 合并进会话文件变更记录（新增文件 oldContent=null）。
 */
async function captureGitChanges(cwd: string | undefined): Promise<void> {
  if (currentConversationId == null || !cwd) return
  try {
    const inside = await execGit('git rev-parse --is-inside-work-tree', cwd)
    if (inside.stdout.trim() !== 'true') return
    const root = await execGit('git rev-parse --show-toplevel', cwd)
    const repoRoot = root.stdout.trim()
    if (!repoRoot) return

    const status = await execGit('git status --porcelain', cwd)
    for (const line of status.stdout.split('\n')) {
      if (!line.trim()) continue
      // 格式: XY path | XY "path with spaces" | XY path -> newpath（rename/copy）
      const m = line.match(/^..?\s(.*)$/)
      if (!m) continue
      let relPath = m[1].trim()
      if (relPath.startsWith('"')) {
        try {
          relPath = JSON.parse(relPath)
        } catch {
          continue
        }
      }
      const arrow = relPath.match(/^(.*)\s->\s(.*)$/)
      const target = arrow ? arrow[2] : relPath
      const absPath = resolve(repoRoot, target)

      // 旧内容：git show HEAD:<path>（未跟踪/新增文件会失败 → null）
      let oldContent: string | null = null
      try {
        const show = await execGit(`git show HEAD:${target}`, cwd)
        oldContent = show.stdout
      } catch {
        oldContent = null
      }
      // 新内容：读磁盘（已删除文件读不到 → 跳过删除，后续第 4 步再处理）
      let newContent: string | null = null
      try {
        newContent = await readFile(absPath, 'utf-8')
      } catch {
        newContent = null
      }
      if (newContent !== null) {
        trackFileChange(absPath, oldContent, newContent)
      }
    }
  } catch (e) {
    console.warn('[captureGitChanges] failed', e)
  }
}

// ---------------------------------------------------------------------------
// Handler: tool:list-directory
// ---------------------------------------------------------------------------

interface DirectoryEntry {
  name: string
  isDirectory: boolean
  size: number
  modifiedTime: string
}

async function handleListDirectory(
  event: Electron.IpcMainInvokeEvent,
  dirPath: string
): Promise<ToolExecutionResult> {
  return safeExecute(async () => {
    const err = validateNonEmptyString(dirPath, 'dirPath')
    if (err) throw new Error(err)

    const absPath = resolveInProject(dirPath)
    await enforceSandbox(absPath, 'read', BrowserWindow.fromWebContents(event.sender))

    const entries = await readdir(absPath, { withFileTypes: true })

    const results: DirectoryEntry[] = await Promise.all(
      entries.map(async (entry): Promise<DirectoryEntry> => {
        try {
          const fullPath = `${absPath}/${entry.name}`
          const stats = await stat(fullPath)
          return {
            name: entry.name,
            isDirectory: stats.isDirectory(),
            size: stats.size,
            modifiedTime: stats.mtime.toISOString()
          }
        } catch {
          // If stat fails for a particular entry, still include it with
          // zeroed-out metadata so the listing isn't entirely lost.
          return {
            name: entry.name,
            isDirectory: entry.isDirectory(),
            size: 0,
            modifiedTime: new Date(0).toISOString()
          }
        }
      })
    )

    return JSON.stringify(results)
  })
}

// ---------------------------------------------------------------------------
// Handler: tracking:get-file-changes
// 返回指定会话累计的文件变更（路径 + 增删统计 + old/new 全文），供任务结束渲染
// "n 个文件已更改" 汇总卡与右侧 diff 面板。
// ---------------------------------------------------------------------------

async function handleGetFileChanges(
  _event: Electron.IpcMainInvokeEvent,
  conversationId: number
): Promise<FileChangeSummary> {
  const empty: FileChangeSummary = {
    conversationId,
    files: [],
    totalFiles: 0,
    totalAdditions: 0,
    totalDeletions: 0,
  }
  if (!Number.isInteger(conversationId)) return empty

  const map = conversationFileChanges.get(conversationId)
  if (!map || map.size === 0) return empty

  const files = Array.from(map.entries()).map(([absPath, rec]) => {
    // 相对路径：优先相对 projectRoot（可能已切换），否则取文件名。
    let rel = absPath
    try {
      const base = projectRoot ?? dirname(absPath)
      rel = relative(base, absPath) || absPath
    } catch {
      rel = absPath
    }
    const { additions, deletions } = countDiffLines(rec.oldContent, rec.newContent)
    return {
      path: rel,
      absPath,
      oldContent: rec.oldContent,
      newContent: rec.newContent,
      additions,
      deletions,
    }
  })

  return {
    conversationId,
    files,
    totalFiles: files.length,
    totalAdditions: files.reduce((s, f) => s + f.additions, 0),
    totalDeletions: files.reduce((s, f) => s + f.deletions, 0),
  }
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/**
 * Register all file-system and command IPC handlers on ipcMain.
 * Must be called during app.whenReady(), before the BrowserWindow is created.
 */
export function registerFileHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.READ_FILE, handleReadFile)
  ipcMain.handle(IPC_CHANNELS.WRITE_FILE, handleWriteFile)
  ipcMain.handle(IPC_CHANNELS.EDIT_FILE, handleEditFile)
  ipcMain.handle(IPC_CHANNELS.RUN_COMMAND, handleRunCommand)
  ipcMain.handle(IPC_CHANNELS.LIST_DIRECTORY, handleListDirectory)
  ipcMain.handle(IPC_CHANNELS.GET_FILE_CHANGES, handleGetFileChanges)
  ipcMain.handle(IPC_CHANNELS.SELECT_FOLDER, handleSelectFolder)
  ipcMain.handle(IPC_CHANNELS.SET_PROJECT, handleSetProject)
  ipcMain.handle(IPC_CHANNELS.SET_PERMISSION, handleSetPermission)
  ipcMain.handle(IPC_CHANNELS.SET_SESSION_WORKSPACE, handleSetSessionWorkspace)
}
