/**
 * 项目记忆的文本格式：解析与渲染。
 *
 * <p>单独成文件的理由：</p>
 * <ol>
 *   <li>不依赖 electron / fs —— 可被 `tests/helpers/load-ts.cjs` 直接加载做单测，
 *       否则 handler 里的这段逻辑只能靠 tsc 保证类型、靠人肉保证行为；</li>
 *   <li>格式规则集中在一处，避免「写入用一套、读取用另一套」的漂移。</li>
 * </ol>
 *
 * <p>格式：一份 markdown，一个 `## 标题` 段落 = 一条记忆。一级标题 `# 项目记忆` 是文件头，
 * 不算条目（解析时自然跳过：它只有一个 `#`）。</p>
 */

/** 条目标题上限：过长会挤占注入预算，且 80 字已足够表达一个记忆点。 */
export const TITLE_MAX = 80

/** 文件一级标题。空条目集渲染时也保留，避免文件变成 0 字节。 */
export const FILE_TITLE = '# 项目记忆'

// 只用类型：`import type` 在转译时被完全擦除，因此本模块保持零运行时依赖，
// 可被 tests/helpers/load-ts.cjs 直接加载。
import type { MemoryEntry } from '../../shared/types'

export type { MemoryEntry }

/**
 * 标题规范化：压平换行（标题必须是单行，否则会破坏 `##` 结构）、去首尾空白、超长截断。
 * 空标题返回空串，调用方应拒绝写入。
 */
export function normalizeTitle(title: unknown): string {
  if (typeof title !== 'string') return ''
  const flat = title.replace(/\s+/g, ' ').trim()
  return flat.length <= TITLE_MAX ? flat : flat.slice(0, TITLE_MAX)
}

/**
 * 解析 `## 标题` 段落为条目。正文取到下一个 `##` 或文件尾，去首尾空行。
 *
 * <p>容错点：CRLF / LF 都接受（Windows 用户手改过的文件常是 CRLF）；`##` 后面没有空格也能识别；
 * 标题为空的行（`## `）被丢弃而不是产出无名条目。</p>
 */
export function parseEntries(md: string): MemoryEntry[] {
  const entries: MemoryEntry[] = []
  let current: MemoryEntry | null = null
  for (const line of String(md ?? '').split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading) {
      if (current) entries.push(current)
      current = { title: heading[1], content: '' }
    } else if (current) {
      current.content += `${line}\n`
    }
  }
  if (current) entries.push(current)
  return entries
    .map((e) => ({ title: e.title, content: e.content.trim() }))
    .filter((e) => e.title.length > 0)
}

/** 渲染回 markdown。条目之间空一行，方便人读与 git diff。 */
export function renderEntries(entries: MemoryEntry[]): string {
  const body = entries.map((e) => `## ${e.title}\n\n${e.content}\n`).join('\n')
  return `${FILE_TITLE}\n\n${body}`
}

/**
 * 新增或更新条目（同标题视为同一条）。返回新数组，不修改入参。
 * 同标题覆盖是刻意设计：记忆是"当前结论"，不是流水账；历史由 git 承担。
 */
export function upsertEntry(entries: MemoryEntry[], title: string, content: string): MemoryEntry[] {
  const next = entries.slice()
  const idx = next.findIndex((e) => e.title === title)
  if (idx >= 0) {
    next[idx] = { title, content }
  } else {
    next.push({ title, content })
  }
  return next
}

/** 删除条目。返回新数组 + 是否命中（未命中调用方应提示"未找到"而不是静默成功）。 */
export function removeEntry(
  entries: MemoryEntry[],
  title: string
): { entries: MemoryEntry[]; removed: boolean } {
  const next = entries.filter((e) => e.title !== title)
  return { entries: next, removed: next.length !== entries.length }
}
