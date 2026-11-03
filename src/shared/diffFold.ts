/**
 * diff 的「行号 + 折叠」视图模型（主渲染层专用，纯函数、可直接单测）。
 *
 * <p>关键约束：行号必须在**折叠之前**按完整 diff 推进。此前先折叠再数行，
 * 省略段之后的行号是从「保留下来的行数」重数的，和文件真实行号对不上。</p>
 */

import type { LineDiffRow } from './lineDiff'

/** 折叠提示行前后保留的上下文行数。 */
export const DIFF_CONTEXT = 3

/**
 * 「仅看改动」下短段落的阈值：连续未变行 ≤ 2×CONTEXT（6 行）时整段显示，
 * 超过就**整段折成一条省略行**。
 *
 * <p>此前是「保留两侧各 CONTEXT 行、只藏中间」：9 行未变只藏 3 行、显示 6 行，
 * 用户看到的是「有一部分没折叠」，而不是真的只看改动。整段折叠后，省略行数
 * 等于该段真实行数，展开也仍是全段。</p>
 */
const SMALL_RUN = DIFF_CONTEXT * 2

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
 * <p>`showAll=true` 时不产生任何省略行；否则按 {@link SMALL_RUN} 处理未变段：
 * 连续未变 ≤6 行整段显示，≥7 行整段折成一个带真实跳过行数的省略行。`expanded`
 * 里的段（键为该段起始下标）整段展开，并保留一个「收起」行；没有任何增删的文件
 * 整体视为一段。</p>
 */
export function buildDiffDisplayRows(
  rows: NumberedDiffRow[],
  options: { showAll: boolean; expanded?: ReadonlySet<number>; context?: number }
): DiffDisplayRow[] {
  const context = options.context ?? DIFF_CONTEXT
  const small = context * 2
  const expanded = options.expanded ?? new Set<number>()
  const out: DiffDisplayRow[] = []
  if (rows.length === 0) return out

  const hasChange = rows.some((r) => r.row.type !== 'same')
  if (!hasChange) {
    if (options.showAll || rows.length <= small) return rows.map(toLine)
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
      // 展开态仍带「收起」入口；skipped 是收起后会隐藏的真实行数（整段）
      out.push({ kind: 'fold', key: i, skipped: len, expanded: true })
      for (let k = i; k < j; k++) out.push(toLine(rows[k]))
    } else if (len <= small) {
      for (let k = i; k < j; k++) out.push(toLine(rows[k]))
    } else {
      // 整段折起来：不再保留两侧上下文。只藏一部分会让用户以为「折叠没生效」。
      out.push({ kind: 'fold', key: i, skipped: len, expanded: false })
    }
    i = j
  }
  return out
}
