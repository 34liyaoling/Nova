import { BrowserWindow, dialog, ipcMain } from 'electron'
import { createHash } from 'crypto'
import { mkdir, readFile, stat, writeFile } from 'fs/promises'
import { join, resolve, sep } from 'path'
import { conversationImagesDir, novaRoot } from '../paths/novaPaths'
import type { RawImageFile, SelectImagesResult } from '../../shared/types'

/**
 * 图片选择的 IPC 处理。
 *
 * 职责刻意收窄为「把用户点选的图片读出来」：**不做压缩**。
 * 压缩统一放在渲染层用 canvas 完成 —— Chromium 的 canvas 能输出 webp，
 * 而主进程可用的 Electron `nativeImage` 只能输出 JPEG/PNG。把压缩放在一处，
 * 粘贴 / 拖拽 / 对话框三条入口才能共用同一套参数。
 */

/** 允许选择的图片扩展名（与服务端白名单一致；不支持 GIF）。 */
const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp']

/**
 * 单张图片的原始字节上限。超过就跳过，而不是先读进内存再转 base64 ——
 * 一张 50MB 的图转成 base64 会是 ~67MB 的字符串，在 IPC 上搬运毫无意义。
 * 前端压缩后目标只有 ~1.5MB，留这个上限只为拦住明显异常的输入。
 */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024

/** 一次最多选择的图片数（后端还有 image.max-count 兜底）。 */
const MAX_IMAGE_FILES = 10

export const IMAGE_CHANNELS = {
  SELECT_IMAGES: 'dialog:select-images',
  CACHE_LOCAL: 'images:cache-local',
  READ_LOCAL: 'images:read-local'
} as const

/** 扩展名 → mime（回退读本机副本时给 data URL 用）。 */
const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
}

/** mime → 落盘扩展名（只放行后端白名单里的三种）。 */
const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp'
}

/** 剥掉可能带上的 data URL 前缀，返回原始字节；不合法返回 null。 */
function decodeBase64Image(raw: unknown): Buffer | null {
  if (typeof raw !== 'string' || raw.length === 0) return null
  const comma = raw.startsWith('data:') ? raw.indexOf(',') : -1
  const base64 = comma >= 0 ? raw.slice(comma + 1) : raw
  try {
    const buf = Buffer.from(base64, 'base64')
    return buf.length > 0 ? buf : null
  } catch {
    return null
  }
}

/**
 * 把本轮图片写一份到本机会话目录，返回与入参**同序**的绝对路径（失败项为 null）。
 *
 * <p>对应 Claude Code 的「粘贴即落盘 + 消息里留路径」：后续轮次只把路径作为占位交给模型，
 * 由它按需 read_file 读取，图片字节不再每轮重传。落盘失败不阻断发送 —— 只是那条图
 * 后续读不到，前端会降级成「原图未保留在本机」。</p>
 */
async function handleCacheConversationImages(
  _event: Electron.IpcMainInvokeEvent,
  payload: { conversationId?: unknown; images?: unknown }
): Promise<{ ok: boolean; paths: Array<string | null>; error?: string }> {
  const conversationId = payload?.conversationId
  if (typeof conversationId !== 'number' || !Number.isInteger(conversationId) || conversationId <= 0) {
    return { ok: false, paths: [], error: '会话标识非法' }
  }
  const list = Array.isArray(payload?.images) ? payload.images.slice(0, 10) : []
  if (list.length === 0) return { ok: true, paths: [] }
  try {
    const dir = conversationImagesDir(conversationId)
    await mkdir(dir, { recursive: true })
    const paths: Array<string | null> = []
    for (const raw of list) {
      try {
        const item = raw as { mime?: unknown; dataBase64?: unknown }
        const bytes = decodeBase64Image(item?.dataBase64)
        if (!bytes) throw new Error('图片数据为空')
        const ext = EXT_BY_MIME[String(item?.mime)] ?? 'png'
        // 内容寻址：同一张图重复发送命中同一个文件名，不会无限堆积
        const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
        const abs = join(dir, `${digest}.${ext}`)
        await writeFile(abs, bytes)
        paths.push(abs)
      } catch {
        paths.push(null)
      }
    }
    return { ok: true, paths }
  } catch (e) {
    return { ok: false, paths: [], error: e instanceof Error ? e.message : String(e) }
  }
}

const nameOf = (p: string): string => p.split(/[\\/]/).pop() ?? p

/** 读取单张图片原始字节并转 base64；超限/非文件/读取失败均抛错，由调用方计入 skipped。 */
async function readImageRaw(absPath: string): Promise<RawImageFile> {
  const st = await stat(absPath)
  if (!st.isFile()) throw new Error('不是普通文件')
  if (st.size > MAX_IMAGE_BYTES) {
    throw new Error(`超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)}MB 上限`)
  }
  const buf = await readFile(absPath)
  return {
    name: nameOf(absPath),
    path: absPath,
    dataBase64: buf.toString('base64'),
    size: buf.length
  }
}

/**
 * 弹出系统选图片框（可多选）。仅放行白名单扩展名；超数量、超限、读取失败的
 * 逐条进入 skipped，不中断其余图片。
 */
async function handleSelectImages(event: Electron.IpcMainInvokeEvent): Promise<SelectImagesResult> {
  const win = BrowserWindow.fromWebContents(event.sender)
  const opts: Electron.OpenDialogOptions = {
    title: '选择图片',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '图片', extensions: IMAGE_EXTENSIONS }]
  }
  const result = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true, images: [], skipped: [] }
  }

  const images: RawImageFile[] = []
  const skipped: { name: string; reason: string }[] = []

  for (const p of result.filePaths.slice(0, MAX_IMAGE_FILES)) {
    try {
      images.push(await readImageRaw(p))
    } catch (e) {
      skipped.push({ name: nameOf(p), reason: e instanceof Error ? e.message : '读取失败' })
    }
  }
  if (result.filePaths.length > MAX_IMAGE_FILES) {
    for (const p of result.filePaths.slice(MAX_IMAGE_FILES)) {
      skipped.push({ name: nameOf(p), reason: `一次最多选择 ${MAX_IMAGE_FILES} 张图片` })
    }
  }
  return { canceled: false, images, skipped }
}

/**
 * 读取本机图片副本并转成 data URL。
 *
 * <p>用途只有一个：服务端取不到图（对象过期 / OSS 停服且本地盘也没有）时，前端回退到
 * 用户自己电脑上那份副本。<b>路径必须落在 {@code ~/.nova/images} 之内</b> —— 这个通道
 * 只服务于图片缓存，不能变成任意文件读取的后门。</p>
 */
async function handleReadLocalImage(
  _event: Electron.IpcMainInvokeEvent,
  payload: { path?: unknown }
): Promise<{ ok: boolean; dataUrl?: string; error?: string }> {
  const raw = payload?.path
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, error: '路径为空' }
  }
  const abs = resolve(raw)
  const root = resolve(novaRoot(), 'images')
  if (abs !== root && !abs.startsWith(root + sep)) {
    return { ok: false, error: '路径不在图片缓存目录内' }
  }
  try {
    const buf = await readFile(abs)
    const ext = abs.slice(abs.lastIndexOf('.')).toLowerCase()
    const mime = MIME_BY_EXT[ext] ?? 'image/png'
    return {
      ok: true,
      dataUrl: `data:${mime};base64,${buf.toString('base64')}`
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export function registerImageHandlers(): void {
  ipcMain.handle(IMAGE_CHANNELS.SELECT_IMAGES, handleSelectImages)
  ipcMain.handle(IMAGE_CHANNELS.CACHE_LOCAL, handleCacheConversationImages)
  ipcMain.handle(IMAGE_CHANNELS.READ_LOCAL, handleReadLocalImage)
}
