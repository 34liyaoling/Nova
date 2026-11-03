'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const hljs = require('highlight.js/lib/common')
const { load } = require('./helpers/load-ts.cjs')

const { computeLineDiff } = load('src/shared/lineDiff.ts')
const { numberDiffRows, buildDiffDisplayRows } = load('src/shared/diffFold.ts')
const codeLanguage = load('src/shared/codeLanguage.ts')
const { highlightTextToLines, resolveHljsLanguage } = load(
  'src/renderer/src/utils/highlightDiff.ts',
  {
    'highlight.js/lib/common': { __esModule: true, default: hljs },
    '@shared/codeLanguage': codeLanguage
  }
)

const makeFile = (count) =>
  Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n') + '\n'

const view = (oldText, newText) =>
  buildDiffDisplayRows(numberDiffRows(computeLineDiff(oldText, newText)), {
    showAll: false
  })

const lineNos = (rows) =>
  rows
    .filter((r) => r.kind === 'line')
    .map((r) => [r.oldNo, r.newNo])

test('100 行只改第 50 行：未变段整段折叠，行号仍是文件真实行号', () => {
  const oldText = makeFile(100)
  const newText = oldText.replace('line 50', 'line 50 changed')
  const rows = view(oldText, newText)

  assert.deepEqual(
    lineNos(rows),
    [[50, null], [null, 50]],
    '仅看改动下只剩删/增两条，行号仍是文件里的第 50 行'
  )
  assert.deepEqual(
    rows.filter((r) => r.kind === 'fold').map((r) => r.skipped),
    [49, 50],
    '首段 1–49、尾段 51–100 整段折叠'
  )
})

test('改动在第 1 行：末尾长段整段折叠', () => {
  const oldText = makeFile(100)
  const newText = oldText.replace('line 1\n', 'line 1 changed\n')
  const rows = view(oldText, newText)
  const folds = rows.filter((r) => r.kind === 'fold')
  assert.equal(folds.length, 1)
  assert.equal(folds[0].skipped, 99, '第 2–100 行共 99 行，整段折叠')
  assert.equal(rows[0].kind, 'line')
})

test('改动在最后一行：开头长段整段折叠', () => {
  const oldText = makeFile(100)
  const newText = oldText.replace('line 100', 'line 100 changed')
  const rows = view(oldText, newText)
  const folds = rows.filter((r) => r.kind === 'fold')
  assert.equal(folds.length, 1)
  assert.equal(folds[0].skipped, 99, '第 1–99 行共 99 行，整段折叠')
  assert.equal(rows[rows.length - 1].kind, 'line')
})

test('两段改动间距恰好 2×CONTEXT（6 行）时不出现省略标记', () => {
  const oldText = makeFile(10)
  const newText = oldText.replace('line 3\n', 'line 3 changed\n').replace('line 10', 'line 10 changed')
  const rows = view(oldText, newText)
  assert.equal(
    rows.filter((r) => r.kind === 'fold').length,
    0,
    '间距 6 行必须整段显示'
  )
  const mid = lineNos(rows).filter(([o]) => o >= 4 && o <= 9).map(([o]) => o)
  assert.deepEqual(mid, [4, 5, 6, 7, 8, 9])
})

test('间距 7 行时整段折叠，省略行数等于真实行数', () => {
  const oldText = makeFile(11)
  const newText = oldText.replace('line 3\n', 'line 3 changed\n').replace('line 11', 'line 11 changed')
  const folds = view(oldText, newText).filter((r) => r.kind === 'fold')
  assert.equal(folds.length, 1)
  assert.equal(folds[0].skipped, 7)
})

test('显示全部：没有省略标记，行数等于完整 diff 行数', () => {
  const oldText = makeFile(100)
  const newText = oldText.replace('line 50', 'line 50 changed')
  const numbered = numberDiffRows(computeLineDiff(oldText, newText))
  const rows = buildDiffDisplayRows(numbered, { showAll: true })
  assert.equal(rows.length, numbered.length)
  assert.equal(rows.filter((r) => r.kind === 'fold').length, 0)
  const last = rows[rows.length - 1]
  assert.deepEqual([last.oldNo, last.newNo], [100, 100])
})

test('展开省略段后能看到全部被折叠行，且保留收起入口', () => {
  const oldText = makeFile(100)
  const newText = oldText.replace('line 50', 'line 50 changed')
  const numbered = numberDiffRows(computeLineDiff(oldText, newText))
  const collapsed = buildDiffDisplayRows(numbered, { showAll: false })
  const key = collapsed.find((r) => r.kind === 'fold').key
  const expanded = buildDiffDisplayRows(numbered, { showAll: false, expanded: new Set([key]) })

  const fold = expanded.find((r) => r.kind === 'fold')
  assert.equal(fold.expanded, true)
  assert.equal(fold.skipped, 49, '收起的行数等于该段真实行数')
  assert.deepEqual(lineNos(expanded)[0], [1, 1], '展开后从文件第 1 行开始显示')
  assert.equal(
    expanded.filter((r) => r.kind === 'line').length,
    51,
    '展开首段 49 行 + 改动 2 行；尾部未展开'
  )
})

test('没有增删的文件整份视为一段；≤6 行时全显', () => {
  const text = makeFile(12)
  const numbered = numberDiffRows(computeLineDiff(text, text))
  const rows = buildDiffDisplayRows(numbered, { showAll: false })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'fold')
  assert.equal(rows[0].skipped, 12)
  const expanded = buildDiffDisplayRows(numbered, {
    showAll: false,
    expanded: new Set([0])
  })
  assert.equal(expanded.filter((r) => r.kind === 'line').length, 12)

  const short = numberDiffRows(computeLineDiff(makeFile(5), makeFile(5)))
  const shortRows = buildDiffDisplayRows(short, { showAll: false })
  assert.equal(shortRows.length, 5, '5 行未变（≤6）必须整段显示，不能出现省略行')
  assert.equal(shortRows.filter((r) => r.kind === 'fold').length, 0)
})

test('折叠行标注的省略数等于实际隐藏的未变行数', () => {
  const sample = (n, changed) => {
    let text = makeFile(n)
    for (const k of changed) text = text.replace(`line ${k}\n`, `line ${k} changed\n`)
    return text
  }
  for (const [n, changed] of [
    [30, [5, 16, 27]],
    [11, [3, 11]],
    [100, [50]]
  ]) {
    const numbered = numberDiffRows(computeLineDiff(makeFile(n), sample(n, changed)))
    const rows = buildDiffDisplayRows(numbered, { showAll: false })
    const folds = rows.filter((r) => r.kind === 'fold')
    const sameTotal = numbered.filter((r) => r.row.type === 'same').length
    const sameShown = rows.filter((r) => r.kind === 'line' && r.row.type === 'same').length
    assert.equal(
      folds.reduce((sum, r) => sum + r.skipped, 0),
      sameTotal - sameShown,
      `${n} 行样例：各折叠行标注的省略数之和必须等于实际隐藏的未变行数`
    )
    for (const f of folds) {
      assert.ok(
        numbered.slice(f.key, f.key + f.skipped).every((r) => r.row.type === 'same'),
        '省略段必须全部是未变行，不能把改动行算进省略数'
      )
    }
  }
})

test('10 行未变 + 改动被分散：每段未变整段折叠，不再只藏 4 行', () => {
  // 真实形态：30 行文件里改了第 5/16/27 行，两段 10 行未变夹在中间。
  const oldText = makeFile(30)
  const newText = oldText
    .replace('line 5\n', 'line 5 changed\n')
    .replace('line 16\n', 'line 16 changed\n')
    .replace('line 27\n', 'line 27 changed\n')
  const rows = view(oldText, newText)
  const folds = rows.filter((r) => r.kind === 'fold')
  assert.deepEqual(folds.map((r) => r.skipped), [10, 10], '两段 10 行未变各折成一条，省略行数等于真实行数')
  assert.equal(
    rows.filter((r) => r.kind === 'line').length,
    13,
    '只剩 3 处改动共 6 条 + 首尾短段 4/3 条；两段 10 行未变不再各露出 6 行'
  )
  assert.equal(rows.length, 15, '2 条省略 + 13 条可见')
})

test('纯新增/纯删除时两侧行号各自独立', () => {
  const created = numberDiffRows(computeLineDiff(null, 'a\nb\nc\n'))
  assert.deepEqual(created.map((r) => [r.oldNo, r.newNo]), [
    [null, 1],
    [null, 2],
    [null, 3]
  ])
  const deleted = numberDiffRows(computeLineDiff('a\nb\n', null))
  assert.deepEqual(deleted.map((r) => [r.oldNo, r.newNo]), [
    [1, null],
    [2, null]
  ])
})

const stripHtml = (html) =>
  html
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')

test('整文件高亮按行切分后 textContent 与原行逐字相等，且跨行注释不断色', () => {
  const code = [
    'const a = 1 // 行注释',
    '/* 多行',
    '   注释 */',
    'const s = `模板',
    '字符串`',
    'function f() { return "x" }'
  ].join('\n')
  const lines = highlightTextToLines(code, 'javascript')
  assert.ok(lines)
  assert.equal(lines.length, code.split('\n').length)
  code.split('\n').forEach((raw, i) => {
    assert.equal(stripHtml(lines[i]), raw, `第 ${i + 1} 行 textContent 必须与原文一致`)
  })
  assert.match(lines[2], /^<span class="hljs-comment">/, '多行注释的第 2 行要续上未闭合的 span')
  assert.match(lines[4], /^<span class="hljs-string">/, '多行模板串的第 2 行要续上未闭合的 span')
})

test('未知扩展名/超过阈值/未注册语言安静退回纯文本', () => {
  assert.equal(resolveHljsLanguage('notes.foo'), null)
  assert.equal(resolveHljsLanguage('readme.txt'), null)
  assert.equal(resolveHljsLanguage('deploy.ps1'), null)
  assert.equal(resolveHljsLanguage('x.component.tsx'), 'typescript')
  const huge = Array.from({ length: 3001 }, () => 'x').join('\n')
  assert.equal(highlightTextToLines(huge, 'javascript'), null)
})

test('扩展名映射大小写与路径分隔符不敏感', () => {
  assert.equal(codeLanguage.languageForPath('C:\\demo\\A.TS'), 'typescript')
  assert.equal(codeLanguage.languageForPath('noext'), 'text')
})
