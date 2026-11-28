'use strict'
/**
 * 项目记忆的文本格式：解析 / 渲染 / 覆盖语义。
 *
 * <p>这些用例存在的理由：`memoryHandlers` 的读写全靠这段字符串处理，而它只被 tsc 验过类型、
 * 从没被验过行为。边界都很具体：Windows 用户手改出来的是 CRLF、模型可能给出带换行的标题、
 * 空标题会在 markdown 里留下一个无名段落。</p>
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('./helpers/load-ts.cjs')

/** memoryFormat 零运行时依赖，deps 传空对象即可。 */
const fmt = load('src/main/ipc/memoryFormat.ts', {})

test('空文本解析为空条目集', () => {
  assert.deepEqual(fmt.parseEntries(''), [])
  assert.deepEqual(fmt.parseEntries(null), [])
})

test('只有文件头（没有 ## 段落）不算条目', () => {
  assert.deepEqual(fmt.parseEntries('# 项目记忆\n\n'), [])
})

test('单个条目：标题与正文分离，正文去首尾空行', () => {
  const md = '# 项目记忆\n\n## 数据库选 MySQL\n\n\n因为运维栈是 MySQL。\n\n'
  assert.deepEqual(fmt.parseEntries(md), [
    { title: '数据库选 MySQL', content: '因为运维栈是 MySQL。' },
  ])
})

test('多个条目按出现顺序返回，正文不吞掉下一条的标题', () => {
  const md = [
    '# 项目记忆',
    '',
    '## 第一条',
    '正文一',
    '',
    '## 第二条',
    '正文二第一行',
    '正文二第二行',
  ].join('\n')
  const entries = fmt.parseEntries(md)
  assert.equal(entries.length, 2)
  assert.equal(entries[0].title, '第一条')
  assert.equal(entries[0].content, '正文一')
  assert.equal(entries[1].title, '第二条')
  assert.equal(entries[1].content, '正文二第一行\n正文二第二行')
})

test('CRLF 与 LF 都能解析（用户手工编辑常见）', () => {
  const crlf = '## 标题A\r\n正文A\r\n\r\n## 标题B\r\n正文B\r\n'
  const entries = fmt.parseEntries(crlf)
  assert.equal(entries.length, 2)
  assert.equal(entries[0].title, '标题A')
  assert.equal(entries[0].content, '正文A')
  assert.equal(entries[1].title, '标题B')
})

test('空标题段落被丢弃，不产出无名条目', () => {
  const md = '## \n有正文但没标题\n\n## 正常标题\n正文\n'
  const entries = fmt.parseEntries(md)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].title, '正常标题')
})

test('标题规范化：压平换行与多余空白', () => {
  assert.equal(fmt.normalizeTitle('  多个   空格\n换行  '), '多个 空格 换行')
  assert.equal(fmt.normalizeTitle(''), '')
  assert.equal(fmt.normalizeTitle(null), '')
  assert.equal(fmt.normalizeTitle(123), '')
})

test('标题超长截断到上限', () => {
  const long = '标'.repeat(200)
  assert.equal(fmt.normalizeTitle(long).length, fmt.TITLE_MAX)
})

test('渲染 → 解析 往返一致', () => {
  const entries = [
    { title: 'A', content: '甲' },
    { title: 'B', content: '乙\n乙的第二行' },
  ]
  assert.deepEqual(fmt.parseEntries(fmt.renderEntries(entries)), entries)
})

test('空条目集渲染仍保留文件头（避免文件变成 0 字节）', () => {
  const out = fmt.renderEntries([])
  assert.ok(out.startsWith('# 项目记忆'))
  assert.deepEqual(fmt.parseEntries(out), [])
})

test('upsertEntry：同标题覆盖而非新增', () => {
  const before = [{ title: 'A', content: '旧' }]
  const after = fmt.upsertEntry(before, 'A', '新')
  assert.equal(after.length, 1)
  assert.equal(after[0].content, '新')
  // 不修改入参
  assert.equal(before[0].content, '旧')
})

test('upsertEntry：新标题追加到末尾', () => {
  const after = fmt.upsertEntry([{ title: 'A', content: '甲' }], 'B', '乙')
  assert.equal(after.length, 2)
  assert.equal(after[1].title, 'B')
})

test('removeEntry：命中返回 removed=true，未命中原样返回', () => {
  const entries = [
    { title: 'A', content: '甲' },
    { title: 'B', content: '乙' },
  ]
  const hit = fmt.removeEntry(entries, 'A')
  assert.equal(hit.removed, true)
  assert.deepEqual(hit.entries, [{ title: 'B', content: '乙' }])

  const miss = fmt.removeEntry(entries, '不存在')
  assert.equal(miss.removed, false)
  assert.equal(miss.entries.length, 2)
})
