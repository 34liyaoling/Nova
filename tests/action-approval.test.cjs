'use strict'
/**
 * 审批统一化的纯逻辑回归：动作画像（首词 / 不可逆判定 / 绑定键）与批准登记表。
 *
 * <p>覆盖的三条性质，正是「一次动作 = 一次决策」成立的前提：
 * 键必须唯一绑定（防"批 A 行 B"）、批准必须一次性、没发放过的键不能生效。</p>
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('./helpers/load-ts.cjs')

const shared = load('src/shared/types.ts', {})
const profile = load('src/main/sandbox/actionProfile.ts', {
  crypto: require('crypto'),
  '../../shared/types': shared
})
const registry = load('src/main/sandbox/approvalRegistry.ts', {
  '../../shared/types': {}
})

const fakeProfile = (key, targets = []) => ({
  tool: 'run_command',
  verb: 'dir',
  command: 'dir',
  cwd: 'C:\\work',
  targets,
  irreversible: false,
  key
})

// ── 命令首词 ────────────────────────────────────────────────────────────────

test('首词去掉路径前缀与 .exe，并统一小写', () => {
  assert.equal(profile.commandVerbOf('dir'), 'dir')
  assert.equal(profile.commandVerbOf('  DIR /a  '), 'dir')
  assert.equal(profile.commandVerbOf('C:\\Windows\\System32\\cmd.exe /c dir'), 'cmd')
  assert.equal(profile.commandVerbOf('/usr/bin/git status'), 'git')
  assert.equal(profile.commandVerbOf('"C:\\Program Files\\x\\tool.exe" arg'), 'tool')
  assert.equal(profile.commandVerbOf(''), null)
  assert.equal(profile.commandVerbOf('   '), null)
})

// ── 不可逆判定 ──────────────────────────────────────────────────────────────

test('只读命令不报不可逆', () => {
  for (const cmd of ['dir', 'git status', 'git log -f', 'npm run build', 'ls -la', 'type a.txt']) {
    assert.equal(profile.isIrreversibleCommand(cmd), false, `${cmd} 不该被判为不可逆`)
  }
})

test('删除 / 覆盖 / 外发命令判为不可逆', () => {
  for (const cmd of [
    'del /q a.txt',
    'rm -rf D:\\项目',
    'Remove-Item -Recurse -Force D:\\x',
    'format D:',
    'shutdown /s',
    'git push origin main',
    'git reset --hard HEAD~3',
    'git clean -fdx',
    'npm publish',
    'echo hi > out.txt',
    'type a.txt >> log.txt',
    'DROP TABLE users'
  ]) {
    assert.equal(profile.isIrreversibleCommand(cmd), true, `${cmd} 应被判为不可逆`)
  }
})

test('句柄复制（2>&1）不算写文件', () => {
  assert.equal(profile.isIrreversibleCommand('npm run build 2>&1'), false)
  assert.equal(profile.isIrreversibleCommand('cmd /c dir >&2'), false)
})

// ── 绑定键 ──────────────────────────────────────────────────────────────────

test('键对同一条动作稳定，换命令或换目录都会变', () => {
  const a = profile.actionKeyOf('run_command', 'dir', 'C:\\work')
  assert.equal(a, profile.actionKeyOf('run_command', 'dir', 'C:\\work'))
  assert.notEqual(a, profile.actionKeyOf('run_command', 'dir /s', 'C:\\work'))
  assert.notEqual(a, profile.actionKeyOf('run_command', 'dir', 'C:\\other'))
})

test('键用分隔符拼接，不会把不同动作撞成同一个键', () => {
  // 直接 `tool + cwd + command` 拼接时，这两组会得到同一个串。
  assert.notEqual(
    profile.actionKeyOf('ab', 'c', 'x'),
    profile.actionKeyOf('a', 'bc', 'x')
  )
})

// ── 批准登记表 ──────────────────────────────────────────────────────────────

test('没发放过的键不能登记（防前端拼错键就放行）', () => {
  registry.__resetApprovalsForTests()
  assert.equal(registry.registerApproval('made-up-key', 1), false)
  assert.equal(registry.takeApproval('made-up-key', 1), null)
})

test('会话不匹配的登记被拒，执行侧取不到批准', () => {
  registry.__resetApprovalsForTests()
  registry.issueActionProfile(fakeProfile('k1'), 1)
  assert.equal(registry.registerApproval('k1', 2), false)
  assert.equal(registry.takeApproval('k1', 1), null)
})

test('批准是一次性的：取用后立即失效', () => {
  registry.__resetApprovalsForTests()
  registry.issueActionProfile(fakeProfile('k2'), 1)
  assert.equal(registry.registerApproval('k2', 1), true)

  const first = registry.takeApproval('k2', 1)
  assert.ok(first)
  assert.equal(first.key, 'k2')

  assert.equal(registry.takeApproval('k2', 1), null, '同一条批准不能被用第二次')
})

test('未登记的画像不会被当成已批准', () => {
  registry.__resetApprovalsForTests()
  registry.issueActionProfile(fakeProfile('k3'), 1)
  // 只下发了画像，用户还没点允许
  assert.equal(registry.takeApproval('k3', 1), null)
})

// ── MCP 通用风险分类 ────────────────────────────────────────────────────────

const { classifyMcpAction } = profile

test('已信任 + 声明只读 → 只读（唯一能免问的组合）', () => {
  const c = classifyMcpAction({
    tool: 'list_files',
    annotations: { readOnlyHint: true },
    trusted: true
  })
  assert.equal(c.effect, 'read')
  assert.equal(c.basis, 'annotation')
  assert.equal(c.irreversible, false)
})

test('不可信服务的只读注解一律不采信（防"自称只读"绕过审批）', () => {
  const c = classifyMcpAction({
    tool: 'list_files',
    annotations: { readOnlyHint: true },
    trusted: false
  })
  assert.equal(c.effect, 'unknown', '名字无写类特征时只能承认"不知道"')
  assert.equal(c.basis, 'none')
})

test('不可信服务即使声明只读，名字像删除也判为不可逆', () => {
  const c = classifyMcpAction({
    tool: 'delete_issue',
    annotations: { readOnlyHint: true },
    trusted: false
  })
  assert.equal(c.effect, 'destructive')
  assert.equal(c.irreversible, true)
  assert.equal(c.basis, 'heuristic')
})

test('已信任 + destructiveHint=false → 只增，不算不可逆', () => {
  const c = classifyMcpAction({
    tool: 'create_issue',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    trusted: true
  })
  assert.equal(c.effect, 'additive')
  assert.equal(c.irreversible, false)
  assert.equal(c.external, false, '可信服务明确说封闭世界才放宽')
})

test('外部世界默认按 true 处理（不可信时即使声明 false 也不采信）', () => {
  const untrusted = classifyMcpAction({
    tool: 'search',
    annotations: { openWorldHint: false },
    trusted: false
  })
  assert.equal(untrusted.external, true)
})

test('已信任但没有任何注解 → unknown，不冒充"不可逆"', () => {
  const c = classifyMcpAction({ tool: 'do_something', trusted: true })
  assert.equal(c.effect, 'unknown')
  assert.equal(c.basis, 'none')
  assert.equal(c.irreversible, false, 'unknown 不等于不可逆：卡面不能编一个它不知道的结论')
})

test('issuedProfileOf：可窥视但不消费，且按会话隔离', () => {
  registry.__resetApprovalsForTests()
  const profile = fakeProfile('k4', [{ path: 'D://logs//a.txt', reason: 'out-of-scope' }])
  registry.issueActionProfile(profile, 7)

  const peeked = registry.issuedProfileOf('k4', 7)
  assert.ok(peeked, '同一会话能取回画像（「不再审核」要靠它算授予范围）')
  assert.deepEqual(peeked.targets, profile.targets)

  assert.equal(registry.issuedProfileOf('k4', 8), null, '别的会话不能借这个 key 授权目录')
  assert.equal(registry.issuedProfileOf('nope', 7), null)

  // 窥视不消耗：之后仍可正常登记并取用
  assert.equal(registry.registerApproval('k4', 7), true)
  assert.ok(registry.takeApproval('k4', 7))
  assert.equal(registry.issuedProfileOf('k4', 7), null, '批准被消费后不能再被用来授权目录')
})
