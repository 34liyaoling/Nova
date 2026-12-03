'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('./helpers/load-ts.cjs')

// 工具分类名单来自工具契约（toolAdmission 从 @shared/toolContract 派生），
// 简易加载器需要显式提供这两层依赖。JSON 用 { default } 包装：helper 未开
// esModuleInterop，编译产物按 `require(...).default` 取值。
const contractJson = require('../src/shared/toolContract.json')
const contract = load('src/shared/toolContract.ts', {
  './toolContract.json': { default: contractJson }
})

const {
  classifyTool,
  tryAcquire,
  __resetForTest,
  MAX_INFLIGHT_PROCESS,
  MAX_LOCAL_PER_CONVERSATION
} = load('src/renderer/src/services/toolAdmission.ts', { '@shared/toolContract': contract })

test('工具分类：文件操作与项目记忆走 local，MCP / run_command / 未归类工具走 process', () => {
  for (const name of [
    'read_file',
    'write_file',
    'edit_file',
    'list_directory',
    'save_project_memory',
    'read_project_memory'
  ]) {
    assert.equal(classifyTool(name), 'local', `${name} 应走 local 池`)
  }
  for (const name of ['run_command', 'mcp__screenshot', 'mcp_ro__read', 'run_skill', 'brand_new_tool']) {
    assert.equal(classifyTool(name), 'process', `${name} 应走 process 池`)
  }
})

test('process 池满 6 后第 7 个被拒绝', () => {
  __resetForTest()
  const held = []
  for (let i = 0; i < MAX_INFLIGHT_PROCESS; i++) {
    const slot = tryAcquire('run_command', 1)
    assert.equal(slot.ok, true, `第 ${i + 1} 个 run_command 应拿到名额`)
    held.push(slot)
  }

  const denied = tryAcquire('mcp__screenshot', 1)
  assert.equal(denied.ok, false)
  assert.match(denied.error, /全局并发上限 6/)
  assert.match(denied.error, /本次未执行/)

  for (const slot of held) slot.release()
})

test('release 后可以再次获取', () => {
  __resetForTest()
  const held = []
  for (let i = 0; i < MAX_INFLIGHT_PROCESS; i++) held.push(tryAcquire('run_command', 1))
  assert.equal(tryAcquire('run_command', 1).ok, false)

  held[0].release()

  const again = tryAcquire('run_command', 1)
  assert.equal(again.ok, true, '归还一个名额后应能再次获取')
  again.release()
  for (const slot of held.slice(1)) slot.release()
})

test('并发 10 个 read_file 不被 process 池拒绝（走 local 池）', () => {
  __resetForTest()
  const localSlots = []
  for (let i = 0; i < 10; i++) {
    const slot = tryAcquire('read_file', i + 1)
    assert.equal(slot.ok, true, `第 ${i + 1} 个 read_file 应被接纳`)
    localSlots.push(slot)
  }

  // local 不占 process 名额：此时 process 池仍可满额 6 个。
  const processSlots = []
  for (let i = 0; i < MAX_INFLIGHT_PROCESS; i++) {
    const slot = tryAcquire('run_command', 1)
    assert.equal(slot.ok, true, `文件操作在途时第 ${i + 1} 个 run_command 仍应拿到名额`)
    processSlots.push(slot)
  }
  assert.equal(tryAcquire('run_command', 1).ok, false)

  for (const slot of [...localSlots, ...processSlots]) slot.release()
})

test('local 池按会话限制并发 8', () => {
  __resetForTest()
  const held = []
  for (let i = 0; i < MAX_LOCAL_PER_CONVERSATION; i++) {
    const slot = tryAcquire('list_directory', 7)
    assert.equal(slot.ok, true)
    held.push(slot)
  }

  const denied = tryAcquire('read_file', 7)
  assert.equal(denied.ok, false)
  assert.match(denied.error, /单会话并发上限 8/)

  // 另一个会话不受影响
  assert.equal(tryAcquire('read_file', 8).ok, true)

  for (const slot of held) slot.release()
})

test('conversationId 缺失时 local 池走全局计数兜底', () => {
  __resetForTest()
  const held = []
  for (let i = 0; i < MAX_LOCAL_PER_CONVERSATION; i++) {
    const slot = tryAcquire('read_file')
    assert.equal(slot.ok, true)
    held.push(slot)
  }
  assert.equal(tryAcquire('read_file', undefined).ok, false)

  for (const slot of held) slot.release()
  // 全部归还后兜底计数归零
  assert.equal(tryAcquire('read_file').ok, true)
})

test('release 幂等（调用两次不重复归还）', () => {
  __resetForTest()
  const held = []
  for (let i = 0; i < MAX_INFLIGHT_PROCESS; i++) held.push(tryAcquire('run_command', 1))
  assert.equal(tryAcquire('run_command', 1).ok, false)

  held[0].release()
  held[0].release()

  const again = tryAcquire('run_command', 1)
  assert.equal(again.ok, true, '两次 release 只应归还一个名额')
  assert.equal(tryAcquire('run_command', 1).ok, false, '不应多归还名额')

  again.release()
  for (const slot of held.slice(1)) slot.release()
})
