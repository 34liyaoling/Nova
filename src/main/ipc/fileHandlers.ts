import {
  readFile,
  writeFile,
  mkdir,
  readdir,
  stat,
  realpath
} from 'fs/promises'
import { dialog, ipcMain, BrowserWindow } from 'electron'
import { dirname, isAbsolute, relative, resolve, sep } from 'path'
import { exec, type ExecException } from 'child_process'
import type { ToolExecutionResult } from '../../shared/types'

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
  SET_PERMISSION: 'sandbox:set-permission'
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

/** Normalize a project root for comparison (resolve + lowercase on win32). */
function normalizeForCompare(p: string): string {
  const resolved = resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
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
      if (targetPath && (await checkPathInScope(projectRoot, targetPath, 'read'))) {
        throw new Error(await checkPathInScope(projectRoot, targetPath, 'read'))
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
  const opts = {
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
  const result = await dialog.showOpenDialog(win ?? undefined, {
    title: '选择项目文件夹',
    properties: ['openDirectory'],
    defaultPath: projectRoot ?? undefined
  })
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
// Handler: tool:read-file
// ---------------------------------------------------------------------------

async function handleReadFile(
  event: Electron.IpcMainInvokeEvent,
  filePath: string
): Promise<ToolExecutionResult> {
  return safeExecute(async () => {
    const err = validateNonEmptyString(filePath, 'filePath')
    if (err) throw new Error(err)

    await enforceSandbox(filePath, 'read', BrowserWindow.fromWebContents(event.sender))

    const content = await readFile(filePath, 'utf-8')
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

    await enforceSandbox(filePath, 'write', BrowserWindow.fromWebContents(event.sender))

    // Create parent directories recursively if they don't exist
    const parentDir = dirname(filePath)
    await mkdir(parentDir, { recursive: true })

    await writeFile(filePath, content, 'utf-8')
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

    await enforceSandbox(filePath, 'write', BrowserWindow.fromWebContents(event.sender))

    const content = await readFile(filePath, 'utf-8')

    if (!content.includes(oldText)) {
      throw new Error('oldText not found in file')
    }

    const modified = content.replace(oldText, newText)

    await writeFile(filePath, modified, 'utf-8')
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

    // Return a JSON string so the renderer can parse stdout/stderr/exitCode
    return JSON.stringify(result)
  })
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

    await enforceSandbox(dirPath, 'read', BrowserWindow.fromWebContents(event.sender))

    const entries = await readdir(dirPath, { withFileTypes: true })

    const results: DirectoryEntry[] = await Promise.all(
      entries.map(async (entry): Promise<DirectoryEntry> => {
        try {
          const fullPath = `${dirPath}/${entry.name}`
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
  ipcMain.handle(IPC_CHANNELS.SELECT_FOLDER, handleSelectFolder)
  ipcMain.handle(IPC_CHANNELS.SET_PROJECT, handleSetProject)
  ipcMain.handle(IPC_CHANNELS.SET_PERMISSION, handleSetPermission)
}
