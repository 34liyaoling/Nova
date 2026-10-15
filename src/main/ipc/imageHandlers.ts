import { BrowserWindow, dialog, ipcMain } from 'electron'
import { readFile, stat } from 'fs/promises'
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
  SELECT_IMAGES: 'dialog:select-images'
} as const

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

export function registerImageHandlers(): void {
  ipcMain.handle(IMAGE_CHANNELS.SELECT_IMAGES, handleSelectImages)
}
