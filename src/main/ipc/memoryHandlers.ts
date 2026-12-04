import { IPC_CHANNELS } from '../../shared/ipcChannels'
import { mkdir, readFile, writeFile } from 'fs/promises'
import { ipcMain } from 'electron'
import { join } from 'path'
import type { MemoryOpResult, MemoryReadResult } from '../../shared/types'
import { resolveProjectRootForConversation } from './fileHandlers'
import {
  normalizeTitle,
  parseEntries,
  removeEntry,
  renderEntries,
  upsertEntry,
} from './memoryFormat'

// ──────────────────────────────────────────────────────────────────────────
// 项目记忆 —— 本地、按项目隔离、服务端不存储
//
// 落点：<项目根>/.nova/memory/project.md，与 .nova/skills 并列，复用同一套项目根解析。
// 用户可以直接用任意编辑器打开、修改、提交 git，不需要 Nova 提供界面。
//
// 格式规则（解析 / 渲染 / 覆盖语义）在 memoryFormat.ts —— 那里零依赖，可单测。
//
// 为什么项目记忆不放云端：它属于项目而非用户，应当随仓库走（换设备、换账号都还在）。
// 云端只存跨项目的用户画像，两者在注入时是独立的两段。
// ──────────────────────────────────────────────────────────────────────────

/** 相对项目根的记忆目录。 */
const MEMORY_DIR = join('.nova', 'memory')
/** 记忆文件名（单文件承载全部条目）。 */
const MEMORY_FILE = 'project.md'

/**
 * 默认把本目录排除在版本库外：记忆里可能出现内网地址、客户名、线上库名。
 * 用 `*` 而不是只忽略 project.md —— 这样用户临时加的笔记也不会意外被提交。
 * `!.gitignore` 让这个文件本身可被跟踪，团队里其他人拉下来同样默认忽略。
 */
const GITIGNORE_CONTENT = `# 项目记忆默认不入版本库：其中可能含内网地址、客户信息等。
# 需要团队共享时，删掉本文件（或改成只忽略敏感条目）。
*
!.gitignore
`

/** 记忆文件的绝对路径。 */
export function memoryFilePath(root: string): string {
  return join(root, MEMORY_DIR, MEMORY_FILE)
}

/** 解析项目根：优先请求携带的 projectPath，否则按会话解析（与技能目录同一口径）。 */
async function resolveRoot(
  projectPath?: string | null,
  conversationId?: number | null
): Promise<string | null> {
  if (typeof projectPath === 'string' && projectPath.trim()) {
    return projectPath
  }
  if (conversationId != null) {
    const root = await resolveProjectRootForConversation(conversationId).catch(() => '')
    return root && root.trim() ? root : null
  }
  return null
}

/** 读取条目；文件不存在视为「还没记过任何东西」，返回空集而不是报错。 */
async function readEntries(root: string): Promise<{ entries: ReturnType<typeof parseEntries>; raw: string }> {
  try {
    const raw = await readFile(memoryFilePath(root), 'utf-8')
    return { entries: parseEntries(raw), raw }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { entries: [], raw: '' }
    }
    throw err
  }
}

/**
 * 写回文件。目录按需创建——不在启动时预建，避免给用户仓库塞空目录。
 * 首次创建时顺带写一个 .gitignore（已存在则不动，尊重用户改过的版本）。
 */
async function writeEntries(root: string, entries: ReturnType<typeof parseEntries>): Promise<void> {
  const dir = join(root, MEMORY_DIR)
  await mkdir(dir, { recursive: true })
  await ensureGitignore(dir)
  await writeFile(memoryFilePath(root), renderEntries(entries), 'utf-8')
}

/** 幂等写入 .gitignore：`wx` 在文件已存在时抛 EEXIST，正好用来「只创建不覆盖」。 */
async function ensureGitignore(dir: string): Promise<void> {
  try {
    await writeFile(join(dir, '.gitignore'), GITIGNORE_CONTENT, { encoding: 'utf-8', flag: 'wx' })
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function handleRead(
  _event: Electron.IpcMainInvokeEvent,
  projectPath?: string | null,
  conversationId?: number | null
): Promise<MemoryReadResult> {
  try {
    const root = await resolveRoot(projectPath, conversationId)
    if (!root) return { ok: false, entries: [], error: '未确定项目根目录' }
    const { entries, raw } = await readEntries(root)
    return { ok: true, entries, raw, path: memoryFilePath(root) }
  } catch (err) {
    return { ok: false, entries: [], error: errorText(err) }
  }
}

/** 新增或更新一个条目（同标题视为同一条，直接覆盖正文）。 */
async function handleSave(
  _event: Electron.IpcMainInvokeEvent,
  title: unknown,
  content: unknown,
  projectPath?: string | null,
  conversationId?: number | null
): Promise<MemoryOpResult> {
  try {
    const t = normalizeTitle(title)
    if (!t) return { ok: false, error: '标题不能为空' }
    if (typeof content !== 'string') return { ok: false, error: '正文必须是字符串' }
    const root = await resolveRoot(projectPath, conversationId)
    if (!root) return { ok: false, error: '未确定项目根目录' }

    const { entries } = await readEntries(root)
    const next = upsertEntry(entries, t, content.trim())
    await writeEntries(root, next)
    return { ok: true, entries: next }
  } catch (err) {
    return { ok: false, error: errorText(err) }
  }
}

async function handleDelete(
  _event: Electron.IpcMainInvokeEvent,
  title: unknown,
  projectPath?: string | null,
  conversationId?: number | null
): Promise<MemoryOpResult> {
  try {
    const t = normalizeTitle(title)
    if (!t) return { ok: false, error: '标题不能为空' }
    const root = await resolveRoot(projectPath, conversationId)
    if (!root) return { ok: false, error: '未确定项目根目录' }

    const { entries } = await readEntries(root)
    const result = removeEntry(entries, t)
    if (!result.removed) {
      return { ok: false, error: `未找到记忆：${t}` }
    }
    await writeEntries(root, result.entries)
    return { ok: true, entries: result.entries }
  } catch (err) {
    return { ok: false, error: errorText(err) }
  }
}

export function registerMemoryHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.MEMORY_READ, handleRead)
  ipcMain.handle(IPC_CHANNELS.MEMORY_SAVE, handleSave)
  ipcMain.handle(IPC_CHANNELS.MEMORY_DELETE, handleDelete)
}
