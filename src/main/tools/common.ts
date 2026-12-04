/**
 * 工具执行的公共设施 —— 结果包装、参数校验、输出解码与截断。
 *
 * <p>从 `ipc/fileHandlers.ts` 抽出：这些函数被文件工具与命令工具同时需要，
 * 留在原处会让两个域互相 import（fileOps 要 safeExecute、command 要 decodeFileText），
 * 抽成独立层后依赖方向变成单向：common ← fileOps / command。</p>
 */
import type { ToolExecutionResult, ToolResultImage } from '../../shared/types'

/**
 * Wrap a handler in a try/catch so it never throws to the IPC caller.
 * Always returns a ToolExecutionResult, measuring the elapsed time.
 */
/** 工具实现可以只返回文本，也可以额外带回图片（read_file 读图片时）。 */
export type SafeExecOutput = string | { data: string; images?: ToolResultImage[] }

export async function safeExecute(
  fn: () => Promise<SafeExecOutput>
): Promise<ToolExecutionResult> {
  const start = Date.now()
  try {
    const result = await fn()
    const durationMs = Date.now() - start
    return typeof result === 'string'
      ? { success: true, data: result, durationMs }
      : { success: true, data: result.data, images: result.images, durationMs }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    return { success: false, error: message, durationMs: Date.now() - start }
  }
}

/**
 * Validate that a value is a non-empty string.
 * Returns an error message string if invalid, or null if valid.
 */
export function validateNonEmptyString(
  value: unknown,
  label: string
): string | null {
  if (typeof value !== 'string' || value.length === 0) {
    return `${label} must be a non-empty string`
  }
  return null
}

/**
 * 解码子进程 / 文件内容的原始字节：优先严格 UTF-8，失败则回退 GBK。
 *
 * 根因：中文 Windows 控制台默认按本机代码页（GBK/936）输出，而 Node 默认按 UTF-8 解码，
 * 二者错位会把中文变成「锟斤拷」式乱码。命令已前置 `chcp 65001` 让多数工具改按 UTF-8 输出，
 * 但仍有个别工具固定按 GBK 输出，这里用「严格 UTF-8 → GBK」探测兜底。
 * Electron 主进程自带完整 ICU，`TextDecoder('gbk')` 可直接使用。
 *
 * @param truncated 该字节流是「按字节截断的前缀」时为 true。此时若严格 UTF-8 失败，
 *   会先尝试去掉尾部 1~3 字节再判定：能严格解码则说明只是多字节字符被切半（仍是 UTF-8），
 *   用非严格解码收尾；否则才按 GBK 处理，避免把被截断的 UTF-8 文件误判成 GBK 而整篇乱码。
 */
/**
 * 交付给上层的**单路**输出字符上限（stdout / stderr 各算各的）。
 *
 * <p>超过就截断：保留头 + 尾（错误信息通常压在尾部），中间标注省略了多少字符，并附
 * `taskId` 让模型用 `get_task_output(cursor=0)` 续读完整日志。</p>
 *
 * <p>为什么是 5 万而不是更大：工具结果会**永久留在对话历史里**，模型之后每一轮都要
 * 重新读它。实测 26 万字符（旧的 256K 上限）会把单轮 prompt 顶到 11 万 token、
 * 缓存命中率从 0.99 掉到 0.23、单轮成本从 ¥0.015 涨到 ¥0.197，还会把同一会话里
 * 其它工具挤到超时。后端本身就把单条工具结果裁到 50,000 字符（`maxChars=50000`），
 * 客户端再传更多只是白跑一趟。</p>
 */
export const MAX_OUTPUT_CHARS = 50_000

/**
 * 截断时「尾部」占交付上限的比例（其余留给开头）。
 *
 * <p>取 80%（头 20%）而不是各一半：命令输出里真正要用的信息几乎都压在尾部——错误堆栈、
 * 测试失败摘要、最终结果、退出前的告警；开头通常只是启动横幅。业界同一取向：WorkBuddy 的
 * `BASH_MAX_OUTPUT_LENGTH` 明确写「头 20% + 尾 80%」，Cursor 也有用户抱怨"砍掉开头丢了
 * 失败摘要"（他们砍的是开头，正好说明尾部更该多留）。</p>
 */
export const TRUNCATE_TAIL_RATIO = 0.8

/**
 * 把过长的输出截断成「头 + 省略标注 + 尾」。
 *
 * 不做这一步的话，几 MB 的文本会原样穿过 IPC 进入渲染层，工具卡片要渲染几十万个
 * DOM 字符，整窗卡死（用户反馈的「输出很长会卡崩」正是这条路）。
 */
export function clampOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text
  const headLen = Math.floor(MAX_OUTPUT_CHARS * (1 - TRUNCATE_TAIL_RATIO))
  const tailLen = MAX_OUTPUT_CHARS - headLen
  const head = text.slice(0, headLen)
  const tail = text.slice(-tailLen)
  const omitted = text.length - head.length - tail.length
  return (
    `${head}\n\n…[输出过长已截断：原始 ${text.length} 字符，省略中间 ${omitted} 字符；` +
    `已保留开头 20%、结尾 80%。完整内容用 get_task_output(taskId, cursor) 读取]…\n\n` +
    `${tail}`
  )
}

/**
 * 看起来是不是二进制：含 NUL，或不可打印控制字符占比过高。
 *
 * <p>为什么要拦：把 .class / .jar / 图片按文本读出来就是满屏 `�` 与方框，
 * 智能体会拿这堆乱码当源码去分析，用户也看不到任何有用信息。宁可明确报错，
 * 让它换 read_file 文本文件或用命令行工具。</p>
 */
export function isLikelyBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192)
  if (n === 0) return false
  let control = 0
  for (let i = 0; i < n; i++) {
    const b = buf[i]
    if (b === 0) return true
    // 允许 \t(9) \n(10) \r(13) 与换页/退格等常见文本控制符，其余算可疑
    if (b < 7 || (b > 13 && b < 32)) control += 1
  }
  return control / n > 0.3
}

/**
 * 文本文件解码：严格 UTF-8 失败后退回 GBK/GB18030。
 *
 * <p>Windows 上的老工程（Java / C# / Delphi，以及大量中文注释的源码）常是 GBK；
 * 直接按 UTF-8 解会把每个汉字解成 `�`，智能体照着乱码分析，用户也看不懂。</p>
 *
 * <p>与命令输出的 {@link decodeOutput} 同一口径：先严格解码（能过就说明确实是 UTF-8），
 * 失败才退回 GBK，而不是反过来猜 —— 否则会把正常 UTF-8 文件误判成 GBK。</p>
 */
export function decodeFileText(buf: Buffer): string {
  if (buf.length === 0) return ''
  // BOM 快速通道：按 BOM 指明的编码读，别让替换符干扰判断
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf-8')
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buf.subarray(2))
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buf)
    } catch {
      return buf.toString('utf-8')
    }
  }
}

export function decodeOutput(buf: Buffer | undefined, truncated = false): string {
  if (!buf || buf.length === 0) return ''
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    if (truncated) {
      for (let trim = 1; trim <= 3 && trim < buf.length; trim++) {
        try {
          new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, buf.length - trim))
          return new TextDecoder('utf-8').decode(buf)
        } catch {
          // 继续尝试更短的尾部裁剪
        }
      }
    }
    try {
      return new TextDecoder('gbk').decode(buf)
    } catch {
      return buf.toString('utf-8')
    }
  }
}

/** 单个附件读取的字节上限（超出按前缀截断），避免把大文件灌进上下文。 */
export const MAX_ATTACHMENT_BYTES = 256 * 1024

/** 一次最多附加的文件数量。 */
export const MAX_ATTACHMENT_FILES = 10
