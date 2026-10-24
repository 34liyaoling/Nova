'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('./helpers/load-ts.cjs')

const { isDeletedStatus, isTrackableStatus, parsePorcelainZ } = load(
  'src/main/ipc/fileChangeUtils.ts'
)
const { countDiffLines, computeLineDiff, toLogicalLines } = load('src/shared/lineDiff.ts')

test('parsePorcelainZ 原样保留中文/空格路径，并消费重命名的原路径', () => {
  const stdout = [
    ' M 中文 目录/文件.txt',
    '?? 新 文件.txt',
    'R  新名字.txt\0旧名字.txt',
    'D  删掉的.txt',
    ''
  ].join('\0')

  const entries = parsePorcelainZ(stdout)
  assert.deepEqual(
    entries.map((e) => [e.status, e.path]),
    [
      [' M', '中文 目录/文件.txt'],
      ['??', '新 文件.txt'],
      ['R ', '新名字.txt'],
      ['D ', '删掉的.txt']
    ],
    '重命名的原路径必须被消费，不能多出一条假记录'
  )
})

test('parsePorcelainZ 丢弃空串与残项，不抛错', () => {
  assert.deepEqual(parsePorcelainZ(''), [])
  assert.deepEqual(parsePorcelainZ('\0\0'), [])
  assert.deepEqual(parsePorcelainZ('M\0'), [], '不足 4 字符的残项直接跳过')
})

test('isTrackableStatus / isDeletedStatus 覆盖常见状态', () => {
  assert.equal(isTrackableStatus('??'), true)
  assert.equal(isTrackableStatus(' M'), true)
  assert.equal(isTrackableStatus('A '), true)
  assert.equal(isTrackableStatus('R '), true)
  assert.equal(isTrackableStatus(' D'), false, '删除的文件没有可读内容，不能当 diff 基线')
  assert.equal(isTrackableStatus(''), false)

  assert.equal(isDeletedStatus(' D'), true)
  assert.equal(isDeletedStatus('D '), true)
  assert.equal(isDeletedStatus(' M'), false)
})

test('countDiffLines 按逻辑行统计增删（与 git 的换行口径一致）', () => {
  assert.deepEqual(countDiffLines('a\nb\n', 'a\nb\nc\n'), { additions: 1, deletions: 0 })
  assert.deepEqual(countDiffLines(null, 'a\nb'), { additions: 2, deletions: 0 })
  assert.deepEqual(countDiffLines('a\nb\n', ''), { additions: 0, deletions: 2 })
  assert.deepEqual(countDiffLines('a\nb', 'a\nb'), { additions: 0, deletions: 0 })
})

test('toLogicalLines 剥掉 CRLF 的 \\r，避免未改动行被误判为增删', () => {
  assert.deepEqual(toLogicalLines('a\r\nb\r\n'), ['a', 'b'])
  assert.deepEqual(toLogicalLines('a\r\nb\r\n'), toLogicalLines('a\nb\n'))
  assert.deepEqual(toLogicalLines(''), [])
  assert.deepEqual(toLogicalLines(null), [])
})

test('超大文件不跑 LCS：退化为整份替换，结果仍是有限值', () => {
  const big = Array.from({ length: 3000 }, (_, i) => `line-${i}`).join('\n')
  const bigger = Array.from({ length: 3000 }, (_, i) => `other-${i}`).join('\n')
  const res = countDiffLines(big, bigger)
  assert.equal(res.additions, 3000)
  assert.equal(res.deletions, 3000)
})

test('统一引擎：汇总卡行数与 diff 明细逐行统计完全一致', () => {
  const oldText = Array.from({ length: 5000 }, (_, i) => `line-${i}`).join('\n')
  const newText = oldText.replace('line-2500', 'changed')

  const rows = computeLineDiff(oldText, newText)
  const counted = {
    additions: rows.filter((r) => r.type === 'add').length,
    deletions: rows.filter((r) => r.type === 'del').length
  }
  assert.deepEqual(countDiffLines(oldText, newText), counted)
  // 旧实现：主进程按 4M 单元格上限退化成全删全增（+5000 −5000），
  // 渲染层按 3000 行上限只显示 +1 −1 —— 卡片和右栏互相矛盾。现在必须都是 +1 −1。
  assert.deepEqual(counted, { additions: 1, deletions: 1 })
})

test('computeLineDiff 不为空内容造幻行（新建/清空文件）', () => {
  const created = computeLineDiff('', 'a\nb')
  assert.deepEqual(created.map((r) => r.type), ['add', 'add'])
  const cleared = computeLineDiff('a\nb\n', '')
  assert.deepEqual(cleared.map((r) => r.type), ['del', 'del'])
  assert.deepEqual(computeLineDiff(null, ''), [])
})
