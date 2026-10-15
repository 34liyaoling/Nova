/**
 * 极简逐行 LCS diff，用于文件变更展示（第 3 步）。
 * 输出按"行对"排列的序列，每对可能是 same / add / del，供双栏渲染。
 */

export type DiffRow =
  | { type: 'same'; oldLine: string; newLine: string }
  | { type: 'del'; oldLine: string; newLine?: never }
  | { type: 'add'; newLine: string; oldLine?: never }

/** 超出该行数上限时降级为"前缀/后缀对齐"的粗略 diff，避免 LCS 内存/耗时爆炸。 */
const LCS_LINE_LIMIT = 3000

function computeLcsTable(a: string[], b: string[]): number[][] {
  const n = a.length
  const m = b.length
  // dp[i][j]：a[0..i) 与 b[0..j) 的 LCS 长度
  const dp: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0)
  )
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      dp[i][j] =
        a[i - 1] === b[j - 1]
          ? dp[i - 1][j - 1] + 1
          : Math.max(dp[i - 1][j], dp[i][j - 1])
    }
  }
  return dp
}

function backtrack(
  a: string[],
  b: string[],
  dp: number[][]
): DiffRow[] {
  const rows: DiffRow[] = []
  let i = a.length
  let j = b.length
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
 * 超大文件（>3000 行任一侧）时退化为"最长公共前缀 + 剩余全删全增"，
 * 保证不卡 UI，代价是统计粗粒度。
 */
export function computeLineDiff(oldText: string, newText: string): DiffRow[] {
  // 空侧归一化为 0 行：''.split('\n') 会得到 [''] 幻行，使删除文件多一条
  // 空「新增」、新建文件多一条空「删除」；再去掉结尾换行产生的尾部空串
  // （"a\nb\n" 是 2 行而非 3 行，与 git 行数口径一致）。
  // 同时剥掉行尾 '\r'：CRLF 仓库的内容按 '\n' 切行后每行挂着 '\r'，
  // 与 LF 新内容对比时未改行也会整片飘红。
  const toLines = (text: string | null | undefined): string[] => {
    if (!text) return []
    const lines = text.split('\n')
    if (lines[lines.length - 1] === '') lines.pop()
    return lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  }
  const a = toLines(oldText)
  const b = toLines(newText)

  if (a.length > LCS_LINE_LIMIT || b.length > LCS_LINE_LIMIT) {
    let prefix = 0
    const commonMax = Math.min(a.length, b.length)
    while (
      prefix < commonMax &&
      a[prefix] === b[prefix]
    ) {
      prefix++
    }
    const rows: DiffRow[] = []
    for (let k = 0; k < prefix; k++) {
      rows.push({ type: 'same', oldLine: a[k], newLine: b[k] })
    }
    for (let k = prefix; k < a.length; k++) {
      rows.push({ type: 'del', oldLine: a[k] })
    }
    for (let k = prefix; k < b.length; k++) {
      rows.push({ type: 'add', newLine: b[k] })
    }
    return rows
  }

  const dp = computeLcsTable(a, b)
  return backtrack(a, b, dp)
}

/** 统计增删行数（供汇总卡 "+x -y"）。 */
export function countDiffStats(oldText: string, newText: string): {
  additions: number
  deletions: number
} {
  let additions = 0
  let deletions = 0
  for (const row of computeLineDiff(oldText, newText)) {
    if (row.type === 'add') additions++
    else if (row.type === 'del') deletions++
  }
  return { additions, deletions }
}
