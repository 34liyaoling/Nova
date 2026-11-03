'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('./helpers/load-ts.cjs')

const lineDiff = load('src/shared/lineDiff.ts')
const {
  classifyFileContent,
  fitsContentBudget,
  isDeletedStatus,
  isTrackableStatus,
  parsePorcelainZ,
  resolveDeletedRecord,
} = load('src/main/ipc/fileChangeUtils.ts', {
  '../../shared/lineDiff': lineDiff,
})
const { countDiffLines, computeLineDiff, toLogicalLines } = lineDiff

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
  assert.equal(entries[2].oldPath, '旧名字.txt', '改名必须留下原路径，供 HEAD:原路径 取基线')
  assert.equal(entries[0].oldPath, undefined, '普通记录不能带 oldPath')
  assert.equal(entries[1].oldPath, undefined)
})

test('parsePorcelainZ 复制（C）同样消费原路径，但不当作改名基线', () => {
  const entries = parsePorcelainZ('C  副本.txt\0原件.txt\0')
  assert.deepEqual(entries.map((e) => [e.status, e.path]), [['C ', '副本.txt']])
  assert.equal(entries[0].oldPath, '原件.txt', '原路径要留下，由调用方按状态决定是否当改名')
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

test('toLogicalLines 统一剥离 UTF-8 BOM：HEAD 与磁盘不再对第一行误报', () => {
  assert.deepEqual(toLogicalLines('\uFEFFa\nb'), ['a', 'b'])
  assert.deepEqual(toLogicalLines('\uFEFFa\nb'), toLogicalLines('a\nb'))
  // 只有 BOM 不同（git show 保留 BOM、decodeFileText 已剥）时必须判为无改动
  assert.deepEqual(
    computeLineDiff('\uFEFFa\nb\n', 'a\nb\n').filter((r) => r.type !== 'same'),
    []
  )
  assert.deepEqual(countDiffLines('\uFEFFa\nb\n', 'a\nb\n'), { additions: 0, deletions: 0 })
  // BOM 单独占一个文件时按空文件处理（VS Code 也只把它当编码标记）
  assert.deepEqual(toLogicalLines('\uFEFF'), [])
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

test('classifyFileContent：二进制与超大文件不再被静默丢弃', () => {
  assert.equal(classifyFileContent(null, 100), 'text')
  assert.equal(classifyFileContent('', 100), 'text')
  assert.equal(classifyFileContent('hello\nworld', 100), 'text')
  assert.equal(classifyFileContent('PK\u0000\u0001binary', 100), 'binary', '含 NUL 即二进制')
  assert.equal(classifyFileContent('x'.repeat(101), 100), 'too-large')
  assert.equal(classifyFileContent('x'.repeat(100), 100), 'text', '恰好等于上限不算超')
})

test('fitsContentBudget：已记录的文件不能绕过预算', () => {
  const limit = 1000
  // 已记录 400 字符的文件再写 300 字符 → 净增 300，仍然放得下
  assert.equal(
    fitsContentBudget({ totalChars: 400, existingChars: 400, incomingChars: 300, limit }),
    true
  )
  // 旧实现只看「有没有记录」，于是这条永远返回 true —— 现在必须拦住
  assert.equal(
    fitsContentBudget({ totalChars: 900, existingChars: 400, incomingChars: 600, limit }),
    false,
    '扣掉旧占用后 1100 > 1000，必须判为超预算'
  )
  assert.equal(
    fitsContentBudget({ totalChars: 0, existingChars: 0, incomingChars: 1000, limit }),
    false,
    '恰好达到上限按超预算处理（与旧口径一致）'
  )
})

test('resolveDeletedRecord：新建后删掉整条抹除，无正文记录保留统计', () => {
  assert.equal(
    resolveDeletedRecord({
      oldContent: null,
      newContent: 'a\nb',
      additions: 2,
      deletions: 0,
      kind: 'created',
    }),
    null
  )

  const available = resolveDeletedRecord({
    oldContent: 'a\nb\nc\n',
    newContent: 'a\nb\nc\nd\n',
    additions: 1,
    deletions: 0,
    kind: 'modified',
  })
  assert.equal(available.kind, 'deleted')
  assert.equal(available.newContent, '')
  assert.equal(available.additions, 0)
  assert.equal(available.deletions, 3, '删除行数按旧内容重算')

  // 超预算/超大/二进制记录没有正文：不能重算成 0，否则卡片上的 −N 凭空消失
  const unavailable = resolveDeletedRecord({
    oldContent: null,
    newContent: '',
    additions: 4,
    deletions: 2,
    kind: 'modified',
    contentAvailable: false,
    contentUnavailableReason: 'too-large',
  })
  assert.equal(unavailable.kind, 'deleted')
  assert.equal(unavailable.additions, 0)
  assert.equal(unavailable.deletions, 2, '无正文时保留写入时的删除行数')
  assert.equal(unavailable.contentUnavailableReason, 'too-large')
})
