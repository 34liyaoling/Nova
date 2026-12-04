/**
 * 文件类工具的实现 —— read_file / write_file / edit_file / list_directory / files:search。
 *
 * <p>从 `ipc/fileHandlers.ts` 抽出。共同点：都要先过 `sandbox/authorize` 拿到
 * **已解析符号链接的安全路径**，再以那条路径实际读写（判的和用的必须是同一个值），
 * 写操作完成后把改动记进 `tracking/fileChanges`。</p>
 */
import { existsSync } from 'fs'
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'fs/promises'
import { BrowserWindow, app, ipcMain } from 'electron'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'path'
import type {
  AttachmentFile,
  SelectFilesResult,
  ToolExecutionResult,
  ToolResultImage
} from '../../shared/types'
import { authorize, authorizeReadPathForConversation } from '../sandbox/authorize'
import { IPC_CHANNELS } from '../../shared/ipcChannels'
import { grantScopeOf, validateUserRoot } from '../sandbox/scopeCheck'
import { trackFileChange } from '../tracking/fileChanges'
import { decodeFileText, isLikelyBinary, safeExecute, validateNonEmptyString } from './common'
import { preApprovalOf } from './approval'
import {
  getSessionRoot,
  getUserSelectedRoot,
  normalizeForCompare,
  resolveInProject,
  resolveRootForConversation
} from '../workspace/scope'

/** 搜索遍历的硬上限：条目数 / 结果数 / 目录深度。 */
const SEARCH_MAX_ENTRIES = 20000
const SEARCH_MAX_RESULTS = 300
const SEARCH_MAX_DEPTH = 8
/** 搜索时跳过的目录（依赖、产物、版本库、缓存）。 */
const SEARCH_IGNORE_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', 'target', 'vendor',
  '__pycache__', 'venv', 'tmp', 'temp', 'logs'
])
// ---------------------------------------------------------------------------
// Handler: tool:read-file
// ---------------------------------------------------------------------------

/** 单次 read_file 返回的字符上限：留在后端单条 5 万字符硬限之内，避免被二次「头+尾」裁剪。 */
const MAX_READ_CHARS = 40_000
/**
 * read_file 读图片时单张允许交给模型的字节上限。
 *
 * <p>对话图片压缩后本就不超过 1.5MB；这里留 5MB 只为拦住「用户直接让 AI 读一张
 * 几十 MB 的原图」——base64 后还要再胖 1/3，整条请求会被网关拒掉。</p>
 */
const MAX_TOOL_IMAGE_BYTES = 5 * 1024 * 1024

/** read_file 认得的图片类型（与对话图片白名单一致：png/jpeg/webp）。 */
const TOOL_IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
}

/** 单次 read_file 返回的行数上限（超长行的兜底）。 */
const MAX_READ_LINES = 2_000

/**
 * 按行分页切出可返回的一段。
 *
 * <p>存在的理由：后端对单条工具结果有 5 万字符/单条 token 硬限，超了会被裁成「头 70% + 尾 30%」。
 * 一旦文件超过这个体积，模型每次 read_file 拿到的都是同一份内容，它没有办法读到中间 ——
 * 只能原参数再读一次，于是撞上「相同工具 + 相同参数」重复护栏，整个子代理回合被终止。
 * 分页返回后模型能拿到明确的下一页 offset，第二次调用的参数就变了。</p>
 *
 * <p>小文件保持原样返回：不插入任何头部，避免给常规读取和逐字编辑加噪音。</p>
 */
export function sliceTextByLines(text: string, offset?: number, limit?: number): string {
  if (text.length === 0) return ''
  const lines = text.split(/\r?\n/)
  const total = lines.length
  const hasPaging = offset != null || limit != null
  const oversize = text.length > MAX_READ_CHARS || total > MAX_READ_LINES
  if (!hasPaging && !oversize) return text

  const startLine =
    typeof offset === 'number' && Number.isFinite(offset) && offset >= 1
      ? Math.floor(offset)
      : 1
  const maxLines =
    typeof limit === 'number' && Number.isFinite(limit) && limit >= 1
      ? Math.min(Math.floor(limit), MAX_READ_LINES)
      : MAX_READ_LINES

  if (startLine > total) {
    return `[行 ${startLine} 超出范围：文件共 ${total} 行]`
  }

  const kept: string[] = []
  let chars = 0
  let index = startLine - 1
  for (; index < total && kept.length < maxLines; index++) {
    const line = lines[index]
    const cost = line.length + 1
    if (kept.length > 0 && chars + cost > MAX_READ_CHARS) break
    if (kept.length === 0 && cost > MAX_READ_CHARS) {
      // 单行就超预算（压缩/生成产物）：只给前 MAX_READ_CHARS 字符，但仍推进一行，
      // 保证下一页 offset 一定前进 —— 否则模型会在这里原地重读。
      kept.push(line.slice(0, MAX_READ_CHARS))
      chars = MAX_READ_CHARS
      index++
      break
    }
    kept.push(line)
    chars += cost
  }

  const endLine = Math.max(startLine, index)
  const header = `[行 ${startLine}-${endLine} / 共 ${total} 行]`
  const more =
    endLine < total ? `\n…[未读完：继续读取请传 offset=${endLine + 1}]` : ''
  return `${header}\n${kept.join('\n')}${more}`
}

export async function handleReadFile(
  event: Electron.IpcMainInvokeEvent,
  filePath: string,
  conversationId?: number,
  offset?: number,
  limit?: number
): Promise<ToolExecutionResult> {
  return safeExecute(async () => {
    const err = validateNonEmptyString(filePath, 'filePath')
    if (err) throw new Error(err)

    const root = await resolveRootForConversation(conversationId)
    const absPath = resolveInProject(root, filePath)
    const [safePath] = await authorize(
      root,
      [{ target: absPath, kind: 'read' }],
      BrowserWindow.fromWebContents(event.sender),
      preApprovalOf('read_file', filePath, conversationId)
    )

    // 按字节读再解码：GBK 工程直接按 UTF-8 解会整篇变成替换符
    const buf = await readFile(safePath)

    // 图片：不转文本、不做 OCR，直接把字节交给模型看（与 Claude Code 的 Read 工具一致）。
    // 图片经 ToolExecutionResult.images 回传，后端在 tool 消息之后补一条 user 消息。
    const imageMime = TOOL_IMAGE_MIME[extname(safePath).toLowerCase()]
    if (imageMime) {
      if (buf.length > MAX_TOOL_IMAGE_BYTES) {
        throw new Error(
          `图片过大（${Math.round(buf.length / 1024 / 1024)}MB），超过 ${Math.round(
            MAX_TOOL_IMAGE_BYTES / 1024 / 1024
          )}MB 上限，无法交给模型查看；请先压缩后再读。`
        )
      }
      return {
        success: true,
        data: `[已读取图片 ${basename(safePath)}（${Math.round(buf.length / 1024)}KB），图片内容随后交给模型查看]`,
        images: [{ mime: imageMime, dataBase64: buf.toString('base64') }]
      }
    }

    // 二进制按文本读只会得到满屏乱码，明确拒绝比丢一堆 `�` 给模型更有用
    if (isLikelyBinary(buf)) {
      throw new Error(
        `read_file 只能读取文本文件：${basename(safePath)} 看起来是二进制（含 NUL 或不可打印字节）。` +
          `请改用命令行查看（如 certutil/type 预览），或读取对应的源文件。`
      )
    }
    return sliceTextByLines(decodeFileText(buf), offset, limit)
  })
}

// ---------------------------------------------------------------------------
// Handler: tool:write-file
// ---------------------------------------------------------------------------

export async function handleWriteFile(
  event: Electron.IpcMainInvokeEvent,
  filePath: string,
  content: string,
  conversationId?: number
): Promise<ToolExecutionResult> {
  return safeExecute(async () => {
    const pathErr = validateNonEmptyString(filePath, 'filePath')
    if (pathErr) throw new Error(pathErr)
    if (typeof content !== 'string') {
      throw new Error('content must be a string')
    }

    const root = await resolveRootForConversation(conversationId)
    const absPath = resolveInProject(root, filePath)
    const [safePath] = await authorize(
      root,
      [{ target: absPath, kind: 'write' }],
      BrowserWindow.fromWebContents(event.sender),
      preApprovalOf('write_file', filePath, conversationId)
    )

    // 记录旧内容（用于 diff）
    let oldContent: string | null = null
    try {
      oldContent = decodeFileText(await readFile(safePath))
    } catch {
      oldContent = null // 文件不存在 = 新增文件
    }

    // Create parent directories recursively if they don't exist
    await mkdir(dirname(safePath), { recursive: true })

    await writeFile(safePath, content, 'utf-8')
    trackFileChange(conversationId, root, safePath, oldContent, content)
    return content
  })
}

// ---------------------------------------------------------------------------
// Handler: tool:edit-file
// ---------------------------------------------------------------------------

/**
 * 把任意行尾（CRLF / 裸 CR / LF）统一成 LF —— 只用于「匹配空间」，
 * 不直接落盘，落盘前会按文件原有风格转回（见 restoreEol）。
 */
export function normalizeEol(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/**
 * 第三级兜底：模型把换行当字符串内容双重转义了（JSON 里发来了字面的
 * 反斜杠+r+反斜杠+n，而不是回车换行字节）——这在模型 read 到 CRLF 文件后
 * 复现 oldText 时很常见。把这三种字面序列还原成真换行。
 */
export function unescapeLiteralNewlines(text: string): string {
  return text.replace(/\\r\\n|\\n|\\r/g, '\n')
}

/**
 * 检测文件主导行尾：CRLF 行数过半即视为 CRLF 文件。全 LF 或无法判断时按 LF。
 */
export function detectDominantEol(text: string): '\r\n' | '\n' {
  const crlfCount = (text.match(/\r\n/g) ?? []).length
  if (crlfCount === 0) return '\n'
  const totalLf = (text.match(/\n/g) ?? []).length
  const bareLfCount = totalLf - crlfCount
  return crlfCount >= bareLfCount ? '\r\n' : '\n'
}

/** 替换第一处命中（与原 String.replace 单次替换语义一致），未命中返回 null。 */
export function spliceFirst(
  haystack: string,
  needle: string,
  replacement: string
): string | null {
  const index = haystack.indexOf(needle)
  if (index < 0) return null
  return (
    haystack.slice(0, index) +
    replacement +
    haystack.slice(index + needle.length)
  )
}

export interface EditMatch {
  /** 替换后的全文（可能仍是 LF 归一化形态，由调用方按 tier 决定是否转 EOL）。 */
  modified: string
  /** 命中层级：1 精确；2 行尾归一；3 字面转义还原。 */
  tier: 1 | 2 | 3
}

/**
 * oldText 三级降级匹配：
 * 1. 精确匹配（零行为变化，命中即原样返回）；
 * 2. 行尾归一化匹配（文件 CRLF、参数 LF 等真实换行差异）；
 * 3. 字面 \r\n 反转义匹配（模型双重转义）。
 *
 * 硬不变量：只有第 3 级命中时才对 newText 做反转义 —— 这样模型正常编辑
 * Java/JS 源码里的字符串字面量 `"\\r\\n"` 不会被误伤（那种情况第 1 级就命中了）。
 * 第 2、3 级的结果统一写回文件的主导行尾，编辑后不产生混合行尾文件。
 */
export function applyEditMatch(
  fileContent: string,
  oldText: string,
  newText: string
): EditMatch {
  const exact = spliceFirst(fileContent, oldText, newText)
  if (exact !== null) return { modified: exact, tier: 1 }

  const normalizedFile = normalizeEol(fileContent)

  const normalizedSplice = spliceFirst(
    normalizedFile,
    normalizeEol(oldText),
    normalizeEol(newText)
  )
  if (normalizedSplice !== null) return { modified: normalizedSplice, tier: 2 }

  const literalSplice = spliceFirst(
    normalizedFile,
    unescapeLiteralNewlines(normalizeEol(oldText)),
    unescapeLiteralNewlines(normalizeEol(newText))
  )
  if (literalSplice !== null) return { modified: literalSplice, tier: 3 }

  const preview = oldText.slice(0, 120).replace(/\s+/g, ' ')
  throw new Error(
    'oldText not found in file。' +
      `已尝试精确匹配、行尾归一（CRLF/LF）与字面 \\r\\n 还原均未命中。` +
      `oldText 长度 ${oldText.length}，开头 120 字符：「${preview}${oldText.length > 120 ? '…' : ''}」。` +
      '请重新 read_file 核对精确内容（含缩进/行尾）后重试。'
  )
}

export async function handleEditFile(
  event: Electron.IpcMainInvokeEvent,
  filePath: string,
  oldText: string,
  newText: string,
  conversationId?: number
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

    const root = await resolveRootForConversation(conversationId)
    const absPath = resolveInProject(root, filePath)
    const [safePath] = await authorize(
      root,
      [{ target: absPath, kind: 'write' }],
      BrowserWindow.fromWebContents(event.sender),
      preApprovalOf('edit_file', filePath, conversationId)
    )

    const oldContent = decodeFileText(await readFile(safePath))

    // 三级降级匹配（精确 → 行尾归一 → 字面转义还原），全部未命中会带可操作
    // 提示抛错，模型可据此重新 read_file 自纠，而不是盲目重试。
    const match = applyEditMatch(oldContent, oldText, newText)
    let modified = match.modified
    // 第 1 级精确命中时保持字节级原样（含可能存在的混合行尾）；只有归一化
    // 参与过匹配时才把全文转回文件的主导行尾，杜绝编辑后产生混合 EOL。
    if (match.tier !== 1) {
      const dominant = detectDominantEol(oldContent)
      if (dominant === '\r\n') modified = modified.replace(/\n/g, '\r\n')
    }

    await writeFile(safePath, modified, 'utf-8')
    trackFileChange(conversationId, root, safePath, oldContent, modified)
    return modified
  })
}

// ---------------------------------------------------------------------------
// Handler: tool:list-directory
// ---------------------------------------------------------------------------

export interface DirectoryEntry {
  name: string
  isDirectory: boolean
  size: number
  modifiedTime: string
}

export async function handleListDirectory(
  event: Electron.IpcMainInvokeEvent,
  dirPath: string,
  conversationId?: number
): Promise<ToolExecutionResult> {
  return safeExecute(async () => {
    const err = validateNonEmptyString(dirPath, 'dirPath')
    if (err) throw new Error(err)

    const root = await resolveRootForConversation(conversationId)
    const absPath = resolveInProject(root, dirPath)
    const [safePath] = await authorize(
      root,
      [{ target: absPath, kind: 'read' }],
      BrowserWindow.fromWebContents(event.sender),
      preApprovalOf('list_directory', dirPath, conversationId)
    )

    const entries = await readdir(safePath, { withFileTypes: true })

    const results: DirectoryEntry[] = await Promise.all(
      entries.map(async (entry): Promise<DirectoryEntry> => {
        try {
          const fullPath = join(safePath, entry.name)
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

/**
 * 在会话工作目录里按**文件名**搜索（右栏搜索框）。
 *
 * <p>只返回相对路径，不读正文：列出文件名比读内容敏感度低一档，正文由点击后的
 * read_file 走既有授权。遍历本身有硬上限（条目数 / 深度 / 结果数），避免在大仓库里
 * 把主进程卡住；常见目录（node_modules、.git、dist…）直接跳过。</p>
 *
 * <p>准入用 {@link authorizeReadPathForConversation}：它在范围内静默放行、越界只在
 * 「完全访问」下放行，**不会弹确认框** —— 搜索是键入即触发的高频动作，弹框等于不可用。</p>
 */
export async function handleSearchFiles(
  _event: Electron.IpcMainInvokeEvent,
  conversationId: number,
  query: string
): Promise<{ ok: boolean; files?: string[]; error?: string }> {
  const q = typeof query === 'string' ? query.trim().toLowerCase() : ''
  if (!q) return { ok: true, files: [] }
  const auth = await authorizeReadPathForConversation(conversationId, '.')
  if (!auth.ok) return { ok: false, error: auth.error }
  const root = auth.root

  const files: string[] = []
  let visited = 0
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
  while (stack.length > 0 && visited < SEARCH_MAX_ENTRIES && files.length < SEARCH_MAX_RESULTS) {
    const current = stack.pop()!
    let entries
    try {
      entries = await readdir(current.dir, { withFileTypes: true, encoding: 'utf8' as const })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (++visited > SEARCH_MAX_ENTRIES) break
      const name = entry.name
      if (entry.isDirectory()) {
        if (current.depth + 1 > SEARCH_MAX_DEPTH) continue
        if (name.startsWith('.') || SEARCH_IGNORE_DIRS.has(name.toLowerCase())) continue
        stack.push({ dir: join(current.dir, name), depth: current.depth + 1 })
        continue
      }
      const rel = relative(root, join(current.dir, name))
      if (!rel.toLowerCase().includes(q)) continue
      files.push(rel)
      if (files.length >= SEARCH_MAX_RESULTS) break
    }
  }

  // 排序：文件名以关键词开头的优先，其次关键词在文件名中间，最后才是只在目录名里命中；
  // 同档次按路径长度升序 —— 越短越可能是用户要找的那个。
  const rank = (p: string): number => {
    const base = p.split(/[\\/]/).pop()?.toLowerCase() ?? ''
    if (base.startsWith(q)) return 0
    if (base.includes(q)) return 1
    return 2
  }
  files.sort((a, b) => rank(a) - rank(b) || a.length - b.length || a.localeCompare(b))
  return { ok: true, files }
}

/**
 * 文件类工具的通道注册。与命令域分开注册，是为了让「能用哪些工具」
 * 在主进程侧也是一份可读清单，而不是散在 4000 行的注册函数里。
 */
export function registerFileToolHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.SEARCH_FILES, handleSearchFiles)
  ipcMain.handle(IPC_CHANNELS.READ_FILE, handleReadFile)
  ipcMain.handle(IPC_CHANNELS.WRITE_FILE, handleWriteFile)
  ipcMain.handle(IPC_CHANNELS.EDIT_FILE, handleEditFile)
  ipcMain.handle(IPC_CHANNELS.LIST_DIRECTORY, handleListDirectory)
}
