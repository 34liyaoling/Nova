'use strict'
/**
 * 审批卡判定逻辑单测。
 *
 * <p>这些函数决定**授权范围**，改错了不会报错，只会静默放宽：
 * - `rememberOf` 决定「本轮内允许」到底放开多少（点 `dir` 不能顺带放开 `git push`）；
 * - `isDangerousAction` 决定红徽章该不该亮（永远亮着等于没有警示）；
 * - `safeCommandVerb` 决定「以后不再询问 X 命令」写进规则的前缀。
 *
 * <p>此前它们内联在 749 行组件里，一条都测不到。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('./helpers/load-ts.cjs')

const platform = load('src/shared/types/platform.ts', {})
const logic = load('src/renderer/src/components/tools/approvalLogic.ts', {
  '@/utils/constants': { DANGEROUS_TOOLS: ['run_command', 'delete_file', 'write_file'] },
  '@shared/types': platform
})

const profile = (over = {}) => ({
  kind: 'command',
  tool: 'run_command',
  verb: 'dir',
  command: 'dir',
  cwd: 'C:\\work',
  targets: [],
  irreversible: false,
  effect: 'read',
  basis: 'parsed',
  key: 'k',
  ...over
})

test('rememberOf：只接受 always，其余一律降级成一次性', () => {
  assert.equal(logic.rememberOf(undefined, 'write_file', profile({ kind: 'file' })), undefined)
})

test('rememberOf：非命令工具按工具记（always）', () => {
  assert.equal(logic.rememberOf('always', 'write_file', profile({ kind: 'file' })), 'always')
})

test('rememberOf：命令类收窄到首词 —— 点 dir 不能放开整轮命令', () => {
  assert.equal(logic.rememberOf('always', 'run_command', profile({ verb: 'dir' })), 'command:dir')
})

test('rememberOf：破坏性动词不得记成前缀，宁可下次再问', () => {
  for (const verb of ['rm', 'del', 'rmdir', 'format', 'shutdown']) {
    assert.equal(
      logic.rememberOf('always', 'run_command', profile({ verb })),
      undefined,
      `${verb} 不应被记成可放行的前缀`
    )
  }
})

test('rememberOf：拿不到首词（画像缺失/解析失败）时降级成一次性', () => {
  assert.equal(logic.rememberOf('always', 'run_command', null), undefined)
  assert.equal(logic.rememberOf('always', 'run_command', profile({ verb: null })), undefined)
})

test('isDangerousAction：有画像按动作判，不看工具名', () => {
  assert.equal(logic.isDangerousAction(profile({ irreversible: false }), 'run_command'), false)
  assert.equal(logic.isDangerousAction(profile({ irreversible: true }), 'run_command'), true)
})

test('isDangerousAction：无画像时退回工具名，MCP 一律算需注意', () => {
  assert.equal(logic.isDangerousAction(null, 'run_command'), true)
  assert.equal(logic.isDangerousAction(null, 'read_file'), false)
  assert.equal(logic.isDangerousAction(null, 'mcp__github__create_issue'), true)
  assert.equal(logic.isDangerousAction(null, undefined), false)
})

test('safeCommandVerb：去路径、去 .exe、转小写', () => {
  assert.equal(logic.safeCommandVerb('DIR'), 'dir')
  assert.equal(logic.safeCommandVerb('C:\\\\Windows\\\\System32\\\\ping.exe 127.0.0.1'), 'ping')
  assert.equal(logic.safeCommandVerb('/usr/bin/git status'), 'git')
  assert.equal(logic.safeCommandVerb('  ls   -la  '), 'ls')
})

test('safeCommandVerb：破坏性动词与空命令返回 null', () => {
  assert.equal(logic.safeCommandVerb('rm -rf /'), null)
  assert.equal(logic.safeCommandVerb('del foo.txt'), null)
  assert.equal(logic.safeCommandVerb(''), null)
  assert.equal(logic.safeCommandVerb(undefined), null)
})

test('readToolArgs：字符串与对象两种入参同解，畸形输入退化成空', () => {
  const fromString = logic.readToolArgs('{"command":"dir","cwd":"C:/work"}')
  assert.deepEqual(fromString.command, 'dir')
  assert.equal(fromString.cwd, 'C:/work')

  const fromObject = logic.readToolArgs({ command: 'ls', cwd: '   ' })
  assert.equal(fromObject.command, 'ls')
  assert.equal(fromObject.cwd, undefined, '空白 cwd 视为没给')

  assert.deepEqual(logic.readToolArgs('{oops'), { command: '', args: {} })
  assert.deepEqual(logic.readToolArgs('[1,2]'), { command: '', args: {} })
  assert.deepEqual(logic.readToolArgs(undefined), { command: '', args: {} })
})

test('formatRemaining：不足一分钟用秒，其余 mm:ss', () => {
  assert.equal(logic.formatRemaining(59), '59 秒')
  assert.equal(logic.formatRemaining(60), '1:00')
  assert.equal(logic.formatRemaining(125), '2:05')
})
