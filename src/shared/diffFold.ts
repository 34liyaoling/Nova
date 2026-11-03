/**
 * diff 的「行号 + 折叠」视图模型（主渲染层专用，纯函数、可直接单测）。
 *
 * <p>关键约束：行号必须在**折叠之前**按完整 diff 推进。此前先折叠再数行，
 * 省略段之后的行号是从「保留下来的行数」重数的，和文件真实行号对不上。</p>
 */

import type { LineDiffRow } from './lineDiff'

/** 折叠块前后保留的上下文行数。 */
export const DIFF_CONTEXT = 3

/** 完整 diff 行 + 两侧各自独立的文件行号。 */
export interface NumberedDiffRow {
  row: LineDiffRow
  oldNo: number | null
  newNo: number | null
}

/** 渲染行：普通 diff 行，或一个可展开/收起的省略段。 */
export type DiffDisplayRow =
  | { kind: 'line'; row: LineDiffRow; oldNo: number | null; newNo: number | null }
  | { kind: 'fold'; key: number; skipped: number; expanded: boolean }

/** 按完整 diff 推进旧/新文件行号（各自独立计数）。 */
export function numberDiffRows(rows: LineDiffRow[]): NumberedDiffRow[] {
  let oldNo = 0
  let newNo = 0
  return rows.map((row) => {
    if (row.type === 'del') {
      oldNo += 1
      return { row, oldNo, newNo: null }
    }
    if (row.type === 'add') {
      newNo += 1
      return { row, oldNo: null, newNo }
    }
    oldNo += 1
    newNo += 1
    return { row, oldNo, newNo }
  })
}

const toLine = (r: NumberedDiffRow): DiffDisplayRow => ({
  kind: 'line',
  row: r.row,
  oldNo: r.oldNo,
  newNo: r.newNo
})

/**
 * 把带行号的 diff 切成渲染行。
 *
 * <p>`showAll=true` 时不产生任何省略行；否则按 {@link DIFF_CONTEXT} 保留上下文：
 * 文件首段留尾部 3 行、尾段留头部 3 行、中间段两侧各 3 行，其余折成一个带真实
 * 跳过行数的省略行。`expanded` 里的段（键为该段起始下标）整段展开，并保留一个
 * 「收起」行；没有任何增删的文件整体视为一段。</p>
 */
export function buildDiffDisplayRows(
  rows: NumberedDiffRow[],
  options: { showAll: boolean; expanded?: ReadonlySet<number>; context?: number }
): DiffDisplayRow[] {
  const context = options.context ?? DIFF_CONTEXT
  const expanded = options.expanded ?? new Set<number>()
  const out: DiffDisplayRow[] = []
  if (rows.length === 0) return out

  const hasChange = rows.some((r) => r.row.type !== 'same')
  if (!hasChange) {
    if (options.showAll || rows.length <= context) return rows.map(toLine)
    const key = 0
    if (expanded.has(key)) {
      return [{ kind: 'fold', key, skipped: rows.length, expanded: true }, ...rows.map(toLine)]
    }
    return [{ kind: 'fold', key, skipped: rows.length, expanded: false }]
  }

  let i = 0
  while (i < rows.length) {
    if (rows[i].row.type !== 'same') {
      out.push(toLine(rows[i]))
      i += 1
      continue
    }

    let j = i
    while (j < rows.length && rows[j].row.type === 'same') j += 1
    const len = j - i

    if (options.showAll) {
      for (let k = i; k < j; k++) out.push(toLine(rows[k]))
    } else if (expanded.has(i)) {
      // 展开态仍带「收起」入口；skipped 是收起后会隐藏的真实行数，与折叠态同口径
      const hidden = i === 0 ? len - context : j === rows.length ? len - context : len - context * 2
      out.push({ kind: 'fold', key: i, skipped: hidden, expanded: true })
      for (let k = i; k < j; k++) out.push(toLine(rows[k]))
    } else if (len <= context * 2) {
      for (let k = i; k < j; k++) out.push(toLine(rows[k]))
    } else if (i === 0) {
      // 文件开头：只保留紧贴改动的尾部上下文，省略段在最上方
      out.push({ kind: 'fold', key: i, skipped: len - context, expanded: false })
      for (let k = j - context; k < j; k++) out.push(toLine(rows[k]))
    } else if (j === rows.length) {
      // 文件结尾：只保留紧贴改动的头部上下文，省略段在最下方
      for (let k = i; k < i + context; k++) out.push(toLine(rows[k]))
      out.push({ kind: 'fold', key: i, skipped: len - context, expanded: false })
    } else {
      for (let k = i; k < i + context; k++) out.push(toLine(rows[k]))
      out.push({ kind: 'fold', key: i, skipped: len - context * 2, expanded: false })
      for (let k = j - context; k < j; k++) out.push(toLine(rows[k]))
    }
    i = j
  }
  return out
}
