/**
 * 行级 diff 的**唯一实现**（主进程与渲染层共用）。
 *
 * <p>此前有两份：主进程 `countDiffLines`（滚动数组 LCS）与渲染层 `computeLineDiff`
 * （完整 DP）。归一化口径相同，但降级阈值不同（4M 单元格 vs 3000 行），于是同一个
 * 大文件会出现「卡片写 +5000 −5000、右栏只显示 +1 −1」——统计与正文互相矛盾。
 * 现在统一到这里：同一套前缀/后缀裁剪、同一个规模上限、同一份逻辑行。</p>
 */

export type LineDiffRow =
  | { type: 'same'; oldLine: string; newLine: string }
  | { type: 'del'; oldLine: string; newLine?: never }
  | { type: 'add'; newLine: string; oldLine?: never }

/**
 * LCS 规模上限（中间段行数相乘）。超过就退化成「整段删除 + 整段新增」：
 * 数字保守，但两侧一致，且不会让主线程卡在几千万次内层循环上。
 */
export const MAX_DIFF_CELLS = 4_000_000

/**
 * 文本 → 逻辑行：空内容为 0 行，并去掉结尾换行产生的尾部空串
 * （"a\nb\n" 是 2 行而非 3 行，与 git 的行数口径一致）。
 * 额外剥掉行尾遗留的 '\r'：CRLF 仓库（Windows git autocrlf 检出）按 '\n'
 * 切行后每行末尾都挂着 '\r'，一旦某次写入用了 LF，未改动行也会被误判为增删。
 * 首行的 UTF-8 BOM 也一并剥掉：磁盘读取（decodeFileText）已剥，而 `git show`
 * 的输出没剥，两者对同一文件口径不一致时，第一行会凭空多出一对 +1/-1。
 * BOM 属于编码标记而非内容，VS Code 也只把它当 encoding 显示。
 */
export function toLogicalLines(text: string | null | undefined): string[] {
  if (!text) return []
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const lines = src.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
}

/** 去掉公共前缀与公共后缀后剩下的中间段；大文件只改几行时规模会降到接近 0。 */
function trimCommon(
  a: string[],
  b: string[]
): { prefix: number; suffix: number; midA: string[]; midB: string[] } {
  const max = Math.min(a.length, b.length)
  let prefix = 0
  while (prefix < max && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (
    suffix < max - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++
  }
  return {
    prefix,
    suffix,
    midA: a.slice(prefix, a.length - suffix),
    midB: b.slice(prefix, b.length - suffix)
  }
}

/** 完整 DP 表 + 回溯；调用方必须先用 MAX_DIFF_CELLS 限制规模。 */
function lcsRows(a: string[], b: string[]): LineDiffRow[] {
  const n = a.length
  const m = b.length
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      dp[i][j] =
        a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1])
    }
  }
  const rows: LineDiffRow[] = []
  let i = n
  let j = m
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
      rows.push({ type: 'same', oldLine: a[i - 1], newLine: b[j - 1] })
      i--
      j--
    } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
      rows.push({ type: 'add', newLine: b[j - 1] })
      j--
    } else {
      rows.push({ type: 'del', oldLine: a[i - 1] })
      i--
    }
  }
  return rows.reverse()
}

/**
 * 计算 old → new 的行级 diff。
 *
 * <p>先摘掉公共前缀/后缀（这部分一定相同），再对中间段做 LCS；中间段规模超过
 * {@link MAX_DIFF_CELLS} 时整段替换。两侧口径完全一致，卡片统计与右栏正文不会打架。</p>
 */
export function computeLineDiff(
  oldText: string | null | undefined,
  newText: string | null | undefined
): LineDiffRow[] {
  const a = toLogicalLines(oldText)
  const b = toLogicalLines(newText)
  const { prefix, suffix, midA, midB } = trimCommon(a, b)

  const rows: LineDiffRow[] = []
  for (let k = 0; k < prefix; k++) {
    rows.push({ type: 'same', oldLine: a[k], newLine: b[k] })
  }
  if (midA.length * midB.length > MAX_DIFF_CELLS) {
    for (const line of midA) rows.push({ type: 'del', oldLine: line })
    for (const line of midB) rows.push({ type: 'add', newLine: line })
  } else {
    rows.push(...lcsRows(midA, midB))
  }
  for (let k = 0; k < suffix; k++) {
    const idx = a.length - suffix + k
    rows.push({ type: 'same', oldLine: a[idx], newLine: b[b.length - suffix + k] })
  }
  return rows
}

/**
 * 统计增删行数（汇总卡 "+x -y"）。
 *
 * <p>用滚动数组算 LCS 长度而不是 {@link computeLineDiff}：计数不需要行内容，
 * 内存从 O(n·m) 降到 O(m)。结果与 computeLineDiff 的增删行数完全一致 ——
 * 两者都是「最长公共子序列」这一种定义。</p>
 */
export function countDiffLines(
  oldText: string | null | undefined,
  newText: string | null | undefined
): { additions: number; deletions: number } {
  const a = toLogicalLines(oldText)
  const b = toLogicalLines(newText)
  const { midA, midB } = trimCommon(a, b)
  const n = midA.length
  const m = midB.length
  if (n === 0 && m === 0) return { additions: 0, deletions: 0 }
  // 大文件不走 LCS：规模超限时按「整份替换」估算，宁可数字保守也不卡死主进程。
  if (n * m > MAX_DIFF_CELLS) return { additions: m, deletions: n }

  let prev = new Array<number>(m + 1).fill(0)
  let curr = new Array<number>(m + 1).fill(0)
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      curr[j] =
        midA[i - 1] === midB[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], curr[j - 1])
    }
    ;[prev, curr] = [curr, prev]
    curr.fill(0)
  }
  const lcs = prev[m]
  return { additions: m - lcs, deletions: n - lcs }
}
