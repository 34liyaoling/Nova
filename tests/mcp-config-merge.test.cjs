'use strict'
/**
 * MCP 配置合并（spec §1.9）：安全项只收紧、不可被账号配置放宽。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('./helpers/load-ts.cjs')

// 仅类型导入，加载时会被擦除；这里给个空模块即可。
const merge = load('src/main/mcp/configMerge.ts', { './McpManager': {} })

const base = { command: 'npx', args: ['codesearch'], denyTools: ['write_file', 'replace'] }

test('denyTools 取并集：账号无法删掉基线拒绝项', () => {
  const merged = merge.mergeServerConfig(base, { command: 'npx', denyTools: ['read_many_files'] })
  assert.deepEqual(merged.denyTools.sort(), ['read_many_files', 'replace', 'write_file'].sort())

  const emptied = merge.mergeServerConfig(base, { command: 'npx', denyTools: [] })
  assert.deepEqual(emptied.denyTools.sort(), ['replace', 'write_file'].sort())
})

test('readOnlyTools 取交集：账号只能减少基线直出项', () => {
  const b = { command: 'x', readOnlyTools: ['a', 'b'] }
  const m = merge.mergeServerConfig(b, { command: 'x', readOnlyTools: ['b', 'c'] })
  assert.deepEqual(m.readOnlyTools, ['b'])

  const none = merge.mergeServerConfig(b, { command: 'x' })
  assert.equal(none.readOnlyTools, undefined)
})

test('allowTools 取交集；基线未声明时按账号原样', () => {
  const b = { command: 'x', allowTools: ['a', 'b'] }
  const m = merge.mergeServerConfig(b, { command: 'x', allowTools: ['b', 'c'] })
  assert.deepEqual(m.allowTools, ['b'])

  const market = merge.mergeServerConfig(undefined, { command: 'npx', allowTools: ['x'] })
  assert.deepEqual(market.allowTools, ['x'])
})

test('exposeReadOnlyWithoutPath 只能收紧', () => {
  assert.equal(
    merge.mergeServerConfig({ command: 'x', exposeReadOnlyWithoutPath: true }, {
      command: 'x',
      exposeReadOnlyWithoutPath: true
    }).exposeReadOnlyWithoutPath,
    true
  )
  assert.equal(
    merge.mergeServerConfig({ command: 'x', exposeReadOnlyWithoutPath: false }, {
      command: 'x',
      exposeReadOnlyWithoutPath: true
    }).exposeReadOnlyWithoutPath,
    false
  )
  // 非内置 server 没有基线 → 账号可自由打开（插件清单声明的只读直出仍生效）。
  assert.equal(
    merge.mergeServerConfig(undefined, { command: 'x', exposeReadOnlyWithoutPath: true })
      .exposeReadOnlyWithoutPath,
    true
  )
})

test('非安全字段账号覆盖；env 合并且账号优先', () => {
  const m = merge.mergeServerConfig(
    { command: 'npx', args: ['base'], env: { A: '1', B: '2' } },
    { command: 'node', args: ['override'], env: { B: '3' } }
  )
  assert.deepEqual(m.args, ['override'])
  assert.deepEqual(m.env, { A: '1', B: '3' })
})

test('整份合并：内置收紧、账号新增原样、删掉内置即停用', () => {
  const baseline = {
    servers: {
      codesearch: base,
      windows: { command: 'uvx', exposeReadOnlyWithoutPath: false }
    }
  }
  const account = {
    servers: {
      codesearch: { command: 'npx', denyTools: ['read_many_files'] },
      'my-mcp': { command: 'npx', args: ['-y', 'my-mcp'] }
    }
  }
  const merged = merge.mergeServerConfigs(baseline, account)
  assert.deepEqual(
    merged.servers.codesearch.denyTools.sort(),
    ['read_many_files', 'replace', 'write_file'].sort()
  )
  assert.deepEqual(merged.servers['my-mcp'].args, ['-y', 'my-mcp'])
  assert.equal('windows' in merged.servers, false, '账号未配置的内置 server 不强行复活')
})
