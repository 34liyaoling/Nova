import hljs from 'highlight.js/lib/common'
import { languageForPath } from '@shared/codeLanguage'

/** 超过该行数不做高亮：整文件高亮是按行渲染的前置成本，别让它拖慢面板首屏。 */
export const MAX_HIGHLIGHT_LINES = 3000

/**
 * 代码围栏语言 → highlight.js 语言名。
 *
 * <p>映射表与附件围栏口径一致，但 highlight.js 的 common 包并不包含 tsx/jsx/batch，
 * 这里换成它的等价语言；仍不认识的（如 dos）由 `getLanguage` 判空后安静退回纯文本。</p>
 */
const HLJS_ALIAS: Record<string, string> = {
  tsx: 'typescript',
  jsx: 'javascript',
  html: 'xml',
  batch: 'dos'
}

/** 文件路径 → 可用的 highlight.js 语言；未知/未注册一律 null（调用方退回纯文本）。 */
export function resolveHljsLanguage(filePath: string): string | null {
  const fence = languageForPath(filePath)
  if (fence === 'text') return null
  const name = HLJS_ALIAS[fence] ?? fence
  return hljs.getLanguage(name) ? name : null
}

/**
 * 整文件高亮后按行切分，**把未闭合的 `<span>` 带到后续行**。
 *
 * <p>diff 是一行一行渲染的，如果逐行独立高亮，跨行块注释、多行字符串、模板串
 * 的第二行起就会失去颜色。这里只切一次，行尾补上闭合标签、下一行开头重新打开，
 * 保证 `textContent` 与原始行逐字一致（复制不会带标签）。</p>
 */
export function highlightTextToLines(text: string, language: string): string[] | null {
  const source = text.replace(/\r\n/g, '\n')
  const lineCount = source === '' ? 0 : source.split('\n').length
  if (lineCount > MAX_HIGHLIGHT_LINES) return null

  let value: string
  try {
    value = hljs.highlight(source, { language, ignoreIllegals: true }).value
  } catch {
    return null
  }
  return splitHighlightedLines(value)
}

/** 切分 hljs 产出的 HTML，维护 span 打开栈以跨行续色。 */
function splitHighlightedLines(value: string): string[] {
  const openStack: string[] = []
  const out: string[] = []
  for (const raw of value.split('\n')) {
    let line = openStack.join('')
    let cursor = 0
    const tag = /<span[^>]*>|<\/span>/g
    let match: RegExpExecArray | null
    while ((match = tag.exec(raw)) !== null) {
      line += raw.slice(cursor, match.index)
      if (match[0] === '</span>') openStack.pop()
      else openStack.push(match[0])
      line += match[0]
      cursor = match.index + match[0].length
    }
    line += raw.slice(cursor)
    line += '</span>'.repeat(openStack.length)
    out.push(line)
  }
  return out
}
