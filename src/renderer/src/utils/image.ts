import type { ImageAttachment, ImagePayload } from '@shared/types'

/**
 * 图片压缩：**在渲染层用 canvas 完成**。
 *
 * 为什么不用主进程的 Electron `nativeImage`：它只能输出 JPEG/PNG，**不能编码 webp**；
 * 而 Chromium 的 canvas 可以。放在渲染层还有一个好处 —— 粘贴 / 拖拽 / 文件对话框
 * 三条入口拿到的都是 Blob 或 base64，可以共用这一套参数。
 *
 * 压缩目标是「让上游看得清、又不把请求体撑爆」：长边 ≤1568px（对齐 Anthropic 标准档，
 * 对 Qwen / OpenAI 同样够用），单图 ≤1.5MB（与后端 image.max-bytes 默认值一致）。
 */

/** 长边上限。 */
const MAX_EDGE = 1568

/** 压缩后单图字节上限，与后端 `image.max-bytes` 默认值保持一致。 */
const MAX_BYTES = 1.5 * 1024 * 1024

/**
 * 压缩档位：从「高质量、不缩边」逐步退让。
 * 顺序是**先降质量再缩边** —— 对文字截图而言，缩边造成的糊字比降质量严重得多。
 */
const ATTEMPTS: { quality: number; scale: number }[] = [
  { quality: 0.85, scale: 1 },
  { quality: 0.7, scale: 1 },
  { quality: 0.7, scale: 0.75 },
  { quality: 0.6, scale: 0.5 }
]

let cachedOutputType: string | null = null

/**
 * 输出格式：优先 webp（体积小且支持透明），Chromium 不支持时回落 jpeg。
 * 结果缓存 —— 探测本身要编码一张 1×1 图。
 */
function outputType(): string {
  if (cachedOutputType) return cachedOutputType
  try {
    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    cachedOutputType = canvas.toDataURL('image/webp').startsWith('data:image/webp')
      ? 'image/webp'
      : 'image/jpeg'
  } catch {
    cachedOutputType = 'image/jpeg'
  }
  return cachedOutputType
}

/** ArrayBuffer → base64。分块处理，避免超长参数展开（大图会栈溢出）。 */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  const CHUNK = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

/** 去掉 `data:...;base64,` 前缀；没有前缀时原样返回。 */
export function stripDataUrlPrefix(value: string): string {
  if (!value.startsWith('data:')) return value
  const comma = value.indexOf(',')
  return comma >= 0 ? value.slice(comma + 1) : value
}

/** base64（可能带前缀）→ Blob，让三条入口统一走 createImageBitmap 通道。 */
export function base64ToBlob(dataBase64: string, mime: string): Blob {
  const pure = stripDataUrlPrefix(dataBase64)
  const binary = atob(pure)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return new Blob([bytes], { type: mime })
}

interface Encoded {
  blob: Blob
  width: number
  height: number
}

/** 按 scale 缩放（并受 MAX_EDGE 约束）后编码。 */
function drawScaled(
  bitmap: ImageBitmap,
  scale: number,
  type: string,
  quality: number
): Promise<Encoded> {
  const longest = Math.max(bitmap.width, bitmap.height)
  const ratio = Math.min(scale, MAX_EDGE / longest)
  const width = Math.max(1, Math.round(bitmap.width * ratio))
  const height = Math.max(1, Math.round(bitmap.height * ratio))

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建画布上下文')
  ctx.drawImage(bitmap, 0, 0, width, height)

  return new Promise<Encoded>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve({ blob, width, height })
        } else {
          reject(new Error('图片编码失败'))
        }
      },
      type,
      quality
    )
  })
}

/**
 * 把一张来源图片压成可上行的负载。
 *
 * @param input 三者至少提供其一：`blob`（粘贴/拖拽）或 `dataBase64`（文件对话框）。
 */
export async function compressImage(input: {
  blob?: Blob
  dataBase64?: string
  mime?: string
  name: string
}): Promise<ImageAttachment> {
  const source =
    input.blob ??
    (input.dataBase64 ? base64ToBlob(input.dataBase64, input.mime ?? 'image/png') : null)
  if (!source) throw new Error('没有可压缩的图片数据')

  // createImageBitmap 对动图只取首帧；GIF 本就未开放，webp 动图同样按静态处理
  const bitmap = await createImageBitmap(source)
  try {
    const type = outputType()
    let best: Encoded | null = null
    for (const attempt of ATTEMPTS) {
      const encoded = await drawScaled(bitmap, attempt.scale, type, attempt.quality)
      if (!best || encoded.blob.size < best.blob.size) {
        best = encoded
      }
      if (encoded.blob.size <= MAX_BYTES) {
        break
      }
    }
    if (!best) throw new Error('图片压缩失败')
    if (best.blob.size > MAX_BYTES) {
      throw new Error(`压缩后仍超过 ${MAX_BYTES / 1024 / 1024}MB，请换一张小一点的图片`)
    }

    const dataBase64 = arrayBufferToBase64(await best.blob.arrayBuffer())
    return {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name: input.name,
      mime: best.blob.type as ImagePayload['mime'],
      dataBase64,
      width: best.width,
      height: best.height,
      size: best.blob.size,
      previewUrl: `data:${best.blob.type};base64,${dataBase64}`
    }
  } finally {
    bitmap.close()
  }
}

/** 渲染层持有态 → 上行负载（丢掉预览与体积这类仅本地字段）。 */
export function toImagePayload(image: ImageAttachment): ImagePayload {
  return {
    name: image.name,
    mime: image.mime,
    dataBase64: image.dataBase64,
    width: image.width,
    height: image.height
  }
}
