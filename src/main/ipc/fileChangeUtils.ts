/**
 * 文件变更追踪的 git 输出解析（不依赖 electron / fs，可被单测直接加载）。
 *
 * 单独成文件的原因：这些函数此前埋在 fileHandlers 里，只能靠启动整个 Electron
 * 才能验证；而「中文文件名解析」恰恰是最容易出错、最需要回归的部分。
 *
 * 行级 diff 的行数统计不在这里 —— 它与右栏渲染共用 {@link ../shared/lineDiff}，
 * 避免主进程与渲染层各算一套、数字对不上。
 */
import { countDiffLines } from '../../shared/lineDiff'

/** 单条内容能否进 diff 面板：正常文本 / 二进制（含 NUL）/ 超出单文件上限。 */
export type ContentClass = 'text' | 'binary' | 'too-large'

/** 没有正文时告诉界面「为什么没有」，避免把超预算、二进制、超大文件都说成命令行改动。 */
export type ContentUnavailableReason = 'binary' | 'too-large' | 'budget'

/** 追踪记录里与「内容是否可预览」相关的最小字段集合。 */
export interface FileRecordLike {
  oldContent: string | null
  newContent: string
  additions: number
  deletions: number
  contentAvailable?: boolean
  kind?: 'created' | 'modified' | 'deleted'
  contentUnavailableReason?: ContentUnavailableReason
  renamedFrom?: string
}

/**
 * 判定内容类别。只看文件**前 8000 字符**是否含 NUL：整份扫描对大文件没有收益，
 * 常见二进制（图片/压缩包/可执行文件）头部就会命中。
 */
export function classifyFileContent(content: string | null, maxChars: number): ContentClass {
  if (content === null) return 'text'
  if (content.length > maxChars) return 'too-large'
  return content.slice(0, 8000).includes('\u0000') ? 'binary' : 'text'
}

/**
 * 会话内容预算是否够存放这次记录。
 *
 * <p>必须扣掉该路径**已有**记录占用：旧实现只看「这条路径有没有记录」，
 * 已记录的文件可以无视预算无限刷新，多轮累积后仍能把 IPC 撑爆。</p>
 */
export function fitsContentBudget(args: {
  totalChars: number
  existingChars: number
  incomingChars: number
  limit: number
}): boolean {
  return args.totalChars - args.existingChars + args.incomingChars < args.limit
}

/**
 * 文件在磁盘上已消失时，该记录该怎么改。
 *
 * <p>返回 null = 本轮新建又删掉，整条抹掉；返回新记录 = 改成 deleted。
 * 没有正文的记录无法重算删除行数，只能**保留写入时的统计** —— 旧实现会把它
 * 重算成 0，卡片上的 −N 凭空消失。</p>
 */
export function resolveDeletedRecord<T extends FileRecordLike>(rec: T): T | null {
  const kind = rec.kind ?? (rec.oldContent === null ? 'created' : 'modified')
  if (kind === 'created') return null
  if (kind === 'deleted') return rec
  if (rec.contentAvailable === false) {
    return { ...rec, newContent: '', additions: 0, kind: 'deleted' }
  }
  const { deletions } = countDiffLines(rec.oldContent ?? '', '')
  return {
    ...rec,
    oldContent: rec.oldContent ?? '',
    newContent: '',
    additions: 0,
    deletions,
    kind: 'deleted',
  }
}

export interface PorcelainEntry {
  /** 两列状态（XY），如 " M" / "??" / "R "。 */
  status: string
  /** 相对项目根的路径；重命名取新路径。 */
  path: string
  /** 重命名/复制的原路径；-z 输出里紧跟在新路径之后。 */
  oldPath?: string
}

/**
 * 解析 `git status --porcelain -z` 的输出。
 *
 * <p><b>为什么必须用 -z</b>：非 -z 模式下 git 会给含中文/空格/引号等特殊字符的路径
 * 加上 C 风格引号（"a\\344\\270\\255.txt"），里面的八进制转义不是合法 JSON ——
 * 之前用 JSON.parse 解它，抛错后整条被 `continue` 跳过，中文名文件的改动直接从卡片里消失。
 * -z 模式原样输出字节路径、以 NUL 分隔，不含任何转义，改名记录则紧跟一条原路径。</p>
 */
export function parsePorcelainZ(stdout: string): PorcelainEntry[] {
  const entries: PorcelainEntry[] = []
  const parts = stdout.split('\0')
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i]
    // 最短合法项：" M a"（状态 2 字符 + 空格 + 路径）；空串是 NUL 结尾的正常残留
    if (!raw || raw.length < 4) continue
    const status = raw.slice(0, 2)
    const path = raw.slice(3)
    // 重命名/复制：-z 下紧跟一条「原路径」，必须消费掉，否则它会变成一条假记录。
    // 同时把原路径留下来 —— diff 基线要取 `HEAD:原路径`，否则新路径在 HEAD 里不存在，
    // 会被误判成「新建 + 全文新增」，把一次改名渲染成满屏红绿。
    const renamed = status.includes('R') || status.includes('C')
    const oldPath = renamed ? parts[++i] : undefined
    if (path) entries.push({ status, path, oldPath: oldPath || undefined })
  }
  return entries
}

/** 该状态是否代表「磁盘上已存在且内容可读」的改动（用于挑选 diff 基线来源）。 */
export function isTrackableStatus(status: string): boolean {
  const code = status.trim()
  if (!code) return false
  return code === '??' || code === 'A' || code === 'M' || code === 'R' || code === 'C'
}

/** 该状态是否代表删除（工作区里没了）。 */
export function isDeletedStatus(status: string): boolean {
  return /D/.test(status)
}
