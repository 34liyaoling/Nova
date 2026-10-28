'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

/**
 * 越界授权的存储语义。
 *
 * <p>这些断言锁的是「一次放行到底放开了多大范围」——v4 之前的键是工作目录，
 * 导致允许过一次越界命令就等于该工作目录的越界全免；v4 起键是目标所在目录。
 * v5 把 grants / rules / 会话目标记忆合并成一份决策库，**语义不能变**，
 * 所以同一批断言必须原样通过。</p>
 */

function tempUserData() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nova-grants-'))
}

const SHARED_TYPES_STUB = { isSafeCommandVerb: () => true, RULE_IMMUNE_TOOLS: [] }

/** v5 起 policy 依赖纯引擎模块，测试加载器要求显式注入。 */
const decideEngine = load('src/main/sandbox/decide.ts', { path }, {})

function loadPolicy(userDataDir) {
  return load(
    'src/main/sandbox/policy.ts',
    {
      electron: { app: { getPath: () => userDataDir } },
      fs,
      path,
      '../../shared/types': SHARED_TYPES_STUB,
      './decide': decideEngine
    },
    {}
  )
}

test('授权按目录去重：同一目录两次授权合并成一行，类型取并集', () => {
  const policy = loadPolicy(tempUserData())
  const dir = path.join(os.tmpdir(), 'nova-grant-a')

  policy.addGrant(dir, ['read'])
  policy.addGrant(dir, ['write'])

  const grants = policy.listGrants()
  assert.equal(grants.length, 1, '同一目录不该出现两行')
  assert.deepEqual([...grants[0].kinds].sort(), ['read', 'write'], '已授予的类型要并集而非覆盖')
})

test('不同目录各自一行，不会被合并', () => {
  const policy = loadPolicy(tempUserData())
  const a = path.join(os.tmpdir(), 'nova-grant-a')
  const b = path.join(os.tmpdir(), 'nova-grant-b')

  policy.addGrant(a, ['read'])
  policy.addGrant(b, ['command'])

  const grants = policy.listGrants()
  assert.equal(grants.length, 2)
  assert.deepEqual(grants.map((g) => g.root).sort(), [a, b].sort())
})

test('判定按类型隔离：允许过读取不等于允许写入', () => {
  const policy = loadPolicy(tempUserData())
  const dir = path.join(os.tmpdir(), 'nova-grant-kinds')

  policy.addGrant(dir, ['read'])

  assert.equal(policy.hasGrant(dir, 'read'), true)
  assert.equal(policy.hasGrant(dir, 'write'), false, '读授权不能顺带放开写')
  assert.equal(policy.hasGrant(dir, 'command'), false, '读授权不能顺带放开命令')
})

test('Windows 下同一路径的大小写差异算同一行', { skip: process.platform !== 'win32' }, () => {
  const policy = loadPolicy(tempUserData())
  policy.addGrant('C:\\NovaGrantTest\\Logs', ['read'])
  policy.addGrant('c:\\novagranttest\\logs', ['write'])

  assert.equal(policy.listGrants().length, 1, 'NTFS 大小写不敏感，不该记成两行')
})

test('v3 文件里的 grants 不继承：旧键是工作目录，语义不同', () => {
  const dir = tempUserData()
  fs.writeFileSync(
    path.join(dir, 'sandbox-policy.json'),
    JSON.stringify({
      version: 3,
      fileAccess: 'write',
      approvalPolicy: 'danger-only',
      confirmTimeoutSec: 120,
      grants: [{ root: 'C:\\work', kinds: ['command'], grantedAt: '2026-10-24T13:14:49.178Z' }],
      rules: []
    })
  )

  const policy = loadPolicy(dir)
  policy.loadSandboxPolicy()

  assert.equal(policy.listGrants().length, 0, '旧的整树放行授权必须丢弃，不能被读成某个目录的授权')
  const rewritten = JSON.parse(fs.readFileSync(path.join(dir, 'sandbox-policy.json'), 'utf8'))
  assert.equal(rewritten.version, 6, '迁移后要落盘成最新版本（v6）')
})

test('v4 文件里的 grants 正常保留', () => {
  const dir = tempUserData()
  fs.writeFileSync(
    path.join(dir, 'sandbox-policy.json'),
    JSON.stringify({
      version: 4,
      fileAccess: 'write',
      approvalPolicy: 'danger-only',
      confirmTimeoutSec: 120,
      grants: [{ root: 'C:\\logs', kinds: ['read'], grantedAt: '2026-10-24T13:14:49.178Z' }],
      rules: []
    })
  )

  const policy = loadPolicy(dir)
  policy.loadSandboxPolicy()

  const grants = policy.listGrants()
  assert.equal(grants.length, 1)
  assert.deepEqual(grants[0].kinds, ['read'])
})

test('撤销：单类型撤到空则该行消失，全部撤销一次清空', () => {
  const policy = loadPolicy(tempUserData())
  const dir = path.join(os.tmpdir(), 'nova-grant-revoke')

  policy.addGrant(dir, ['read', 'write'])
  policy.revokeGrant(dir, ['read'])
  assert.deepEqual(policy.listGrants()[0].kinds, ['write'], '只撤掉指定类型')

  policy.revokeGrant(dir, ['write'])
  assert.equal(policy.listGrants().length, 0, '类型撤空后该行不该以空数组形式留着')

  policy.addGrant(dir, ['read'])
  policy.revokeAllGrants()
  assert.equal(policy.listGrants().length, 0)
})

test('切换到只读会清空越界授权', () => {
  const policy = loadPolicy(tempUserData())
  policy.addGrant(path.join(os.tmpdir(), 'nova-grant-ro'), ['write'])
  assert.equal(policy.listGrants().length, 1)

  policy.setMode({ fileAccess: 'readonly' })
  assert.equal(policy.listGrants().length, 0, '只读档下不存在可授权的空间')
})

// ─────────────────────────────────────────────────────────────────────────────
// v5：四份记忆合并成一份决策库
// ─────────────────────────────────────────────────────────────────────────────

test('v4 → v6 迁移：grants 变 path 决策、rules 变 command/tool 决策，一条都不丢', () => {
  const dir = tempUserData()
  fs.writeFileSync(
    path.join(dir, 'sandbox-policy.json'),
    JSON.stringify({
      version: 4,
      fileAccess: 'write',
      approvalPolicy: 'danger-only',
      confirmTimeoutSec: 120,
      grants: [{ root: 'C://logs', kinds: ['read', 'command'], grantedAt: '2026-10-24T13:14:49.178Z' }],
      rules: [
        { tool: 'run_command', action: 'allow', commandPrefix: 'dir' },
        { tool: 'mcp__github__*', action: 'deny' }
      ]
    })
  )

  const policy = loadPolicy(dir)
  policy.loadSandboxPolicy()

  const grants = policy.listGrants()
  assert.equal(grants.length, 1)
  assert.deepEqual([...grants[0].kinds].sort(), ['command', 'read'], '操作类型必须原样保留')

  const rules = policy.listRules()
  assert.equal(rules.length, 2, '两条规则都该迁移过来')
  const byTool = (t) => rules.find((r) => r.tool === t)
  assert.deepEqual(byTool('run_command'), {
    tool: 'run_command',
    action: 'allow',
    commandPrefix: 'dir'
  })
  assert.deepEqual(byTool('mcp__github__*'), { tool: 'mcp__github__*', action: 'deny' })

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'sandbox-policy.json'), 'utf8'))
  assert.equal(saved.version, 6)
  assert.equal(saved.decisions.length, 3, '1 条 path + 1 条 command + 1 条 tool')
})

test('决策库引擎：deny 永远压过 allow，与插入顺序无关', () => {
  const { decide } = decideEngine
  const allow = { id: 'a', kind: 'tool', action: 'allow', scope: 'persist', tool: 'run_command' }
  const deny = { id: 'd', kind: 'command', action: 'deny', scope: 'persist', tool: 'run_command', verb: 'git' }

  assert.equal(decide([allow, deny], { tool: 'run_command', verb: 'git' }), 'deny')
  assert.equal(decide([deny, allow], { tool: 'run_command', verb: 'git' }), 'deny')
  // 换个首词：deny 不命中，allow 命中
  assert.equal(decide([deny, allow], { tool: 'run_command', verb: 'dir' }), 'allow')
})

test('决策库引擎：命令首词只对 run_command 生效', () => {
  const { decide } = decideEngine
  const d = { id: 'c', kind: 'command', action: 'allow', scope: 'persist', tool: 'run_command', verb: 'dir' }
  assert.equal(decide([d], { tool: 'run_command', verb: 'dir' }), 'allow')
  assert.equal(decide([d], { tool: 'delete_file', verb: 'dir' }), null, '别的工具没有"命令首词"这个特征')
  assert.equal(decide([d], { tool: 'run_command' }), null, '没问题就不该被规则命中')
})

test('决策库引擎：工具规则支持尾部通配，路径规则按类型隔离', () => {
  const { decide } = decideEngine
  const mcp = { id: 'm', kind: 'tool', action: 'allow', scope: 'persist', tool: 'mcp__github__*' }
  assert.equal(decide([mcp], { tool: 'mcp__github__list_issues' }), 'allow')
  assert.equal(decide([mcp], { tool: 'mcp__gitlab__list_issues' }), null)

  const p = { id: 'p', kind: 'path', action: 'allow', scope: 'persist', root: 'C://logs', kinds: ['read'] }
  assert.equal(decide([p], { path: { root: 'C://logs', kind: 'read' } }), 'allow')
  assert.equal(decide([p], { path: { root: 'C://logs', kind: 'write' } }), null)
})

test('会话级目标决策：只在内存、可撤销，不落盘', () => {
  const dir = tempUserData()
  const policy = loadPolicy(dir)
  policy.loadSandboxPolicy()

  assert.equal(policy.targetDecisionOf('%APPDATA%\\x'), null)
  policy.addTargetDecision('%APPDATA%\\x', 'deny')
  assert.equal(policy.targetDecisionOf('%APPDATA%\\x'), 'deny')

  // 同一个目标改主意：新决定覆盖旧决定，不能两条并存
  policy.addTargetDecision('%APPDATA%\\x', 'allow')
  assert.equal(policy.targetDecisionOf('%APPDATA%\\x'), 'allow')

  const savedPath = path.join(dir, 'sandbox-policy.json')
  assert.equal(fs.existsSync(savedPath), false, '只有会话级决策时不该产生落盘文件')
  if (fs.existsSync(savedPath)) {
    const saved = JSON.parse(fs.readFileSync(savedPath, 'utf8'))
    assert.equal(
      (saved.decisions ?? []).filter((d) => d.kind === 'target').length,
      0,
      '会话级决策不能冻到磁盘上变成长期授权'
    )
  }

  policy.clearSessionDecisions()
  assert.equal(policy.targetDecisionOf('%APPDATA%\\x'), null)
})

test('listDecisions 同时暴露持久与会话决策（供"我的授权"面板）', () => {
  const policy = loadPolicy(tempUserData())
  policy.addGrant(path.join(os.tmpdir(), 'nova-grant-panel'), ['read'])
  policy.addTargetDecision('$env:USERPROFILE\\.ssh', 'allow')

  const all = policy.listDecisions()
  const kinds = all.map((d) => d.kind).sort()
  assert.deepEqual(kinds, ['path', 'target'])
  assert.equal(all.find((d) => d.kind === 'target').scope, 'session')
})

test('v5 落盘回环：命令前缀 allow 不能被"免疫工具"检查误杀', () => {
  const dir = tempUserData()
  // 先按正常路径写一条 prefix 规则（模拟用户在卡上点了「不再审核 dir」）
  const first = loadPolicy(dir)
  const shareTypes = { isSafeCommandVerb: () => true, RULE_IMMUNE_TOOLS: ['run_command', 'delete_file'] }
  first.__resetForTests()
  first.upsertRule({ tool: 'run_command', action: 'allow', commandPrefix: 'dir' })
  assert.equal(first.listRules().length, 1)

  // 用真实免疫清单重新读盘（模拟下次启动）——这里正是"规则凭空消失"会暴露的位置
  const reloaded = load(
    'src/main/sandbox/policy.ts',
    {
      electron: { app: { getPath: () => dir } },
      fs,
      path,
      '../../shared/types': shareTypes,
      './decide': decideEngine
    },
    {}
  )
  reloaded.loadSandboxPolicy()
  const rules = reloaded.listRules()
  assert.equal(rules.length, 1, '重启后 `不再审核 dir` 必须还在')
  assert.deepEqual(rules[0], { tool: 'run_command', action: 'allow', commandPrefix: 'dir' })
})

// ─────────────────────────────────────────────────────────────────────────────
// 「我的授权」的统一撤销：一个 id 一个动作
// ─────────────────────────────────────────────────────────────────────────────

test('removeDecision：目录授权与规则都能按 id 撤销，且落盘生效', () => {
  const dir = tempUserData()
  const policy = loadPolicy(dir)
  const target = path.join(os.tmpdir(), 'nova-grant-remove')

  policy.addGrant(target, ['read'])
  policy.upsertRule({ tool: 'run_command', action: 'allow', commandPrefix: 'dir' })
  const all = policy.listDecisions()
  assert.equal(all.length, 2)

  const pathDecision = all.find((d) => d.kind === 'path')
  const commandDecision = all.find((d) => d.kind === 'command')

  assert.equal(policy.removeDecision(pathDecision.id), true)
  assert.equal(policy.listGrants().length, 0)

  assert.equal(policy.removeDecision(commandDecision.id), true)
  assert.equal(policy.listRules().length, 0)

  // 撤销必须落盘：重新读出来仍然是空的
  policy.__resetForTests()
  policy.loadSandboxPolicy()
  assert.equal(policy.listGrants().length, 0)
  assert.equal(policy.listRules().length, 0)
})

test('removeDecision：会话级目标决策也能撤销（原本根本没有入口）', () => {
  const policy = loadPolicy(tempUserData())
  policy.addTargetDecision('%APPDATA%\\x', 'allow')
  const target = policy.listDecisions().find((d) => d.kind === 'target')
  assert.ok(target)

  assert.equal(policy.removeDecision(target.id), true)
  assert.equal(policy.targetDecisionOf('%APPDATA%\\x'), null)
  assert.equal(policy.removeDecision(target.id), false, '同一条不能被撤销两次')
})

test('removeDecision：不存在的 id 返回 false，且不动任何状态', () => {
  const policy = loadPolicy(tempUserData())
  policy.addGrant(path.join(os.tmpdir(), 'nova-grant-keep'), ['write'])
  assert.equal(policy.removeDecision('made-up-id'), false)
  assert.equal(policy.listGrants().length, 1)
})

test('升级前留 v4 副本：回滚旧版本时仍能读到自己的 grants / rules', () => {
  const dir = tempUserData()
  const file = path.join(dir, 'sandbox-policy.json')
  const original = {
    version: 4,
    fileAccess: 'write',
    approvalPolicy: 'danger-only',
    confirmTimeoutSec: 120,
    grants: [{ root: 'C://logs', kinds: ['read'], grantedAt: '2026-10-24T13:14:49.178Z' }],
    rules: [{ tool: 'run_command', action: 'allow', commandPrefix: 'dir' }]
  }
  fs.writeFileSync(file, JSON.stringify(original))

  const policy = loadPolicy(dir)
  policy.loadSandboxPolicy()

  const bak = `${file}.v4.bak`
  assert.ok(fs.existsSync(bak), '升级前必须留下旧副本')
  assert.deepEqual(JSON.parse(fs.readFileSync(bak, 'utf8')), original, '副本要逐字等于迁移前的文件')

  // 再启动一次不能把副本覆盖成"已经迁移过的内容"
  policy.__resetForTests()
  policy.loadSandboxPolicy()
  assert.deepEqual(JSON.parse(fs.readFileSync(bak, 'utf8')), original)
})

// ─────────────────────────────────────────────────────────────────────────────
// v6：MCP 服务信任级别
// ─────────────────────────────────────────────────────────────────────────────

test('v5 → v6 迁移：决策一条不丢，信任名单初始为空', () => {
  const dir = tempUserData()
  fs.writeFileSync(
    path.join(dir, 'sandbox-policy.json'),
    JSON.stringify({
      version: 5,
      fileAccess: 'write',
      approvalPolicy: 'danger-only',
      confirmTimeoutSec: 120,
      decisions: [
        {
          id: 'command|dir|allow',
          kind: 'command',
          action: 'allow',
          scope: 'persist',
          createdAt: '2026-10-27T10:00:00.000Z',
          tool: 'run_command',
          verb: 'dir'
        }
      ]
    })
  )
  const policy = loadPolicy(dir)
  policy.loadSandboxPolicy()

  assert.equal(policy.listRules().length, 1, '已有规则必须保留')
  assert.deepEqual(policy.listTrustedMcpServers(), [], '信任名单默认空')

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'sandbox-policy.json'), 'utf8'))
  assert.equal(saved.version, 6)
  assert.deepEqual(saved.trustedMcpServers, [])
})

test('信任级别可增删、落盘，且拒绝非法 server 名', () => {
  const dir = tempUserData()
  const policy = loadPolicy(dir)
  policy.loadSandboxPolicy()

  assert.equal(policy.isMcpServerTrusted('github'), false, '默认不信任任何服务')
  assert.equal(policy.setMcpServerTrusted('github', true), true)
  assert.equal(policy.isMcpServerTrusted('github'), true)
  assert.equal(policy.setMcpServerTrusted('github', true), false, '重复设置返回"未变化"')

  // 非法名字（含通配/空格/路径分隔符）一律拒绝：它会被拼进规则前缀
  assert.equal(policy.setMcpServerTrusted('md__x__*', true), false)
  assert.equal(policy.setMcpServerTrusted('a b', true), false)

  // 落盘后重新读出来还在
  policy.__resetForTests()
  policy.loadSandboxPolicy()
  assert.deepEqual(policy.listTrustedMcpServers(), ['github'])

  policy.setMcpServerTrusted('github', false)
  assert.deepEqual(policy.listTrustedMcpServers(), [])
  assert.equal(policy.getStatus().trustedMcpServers.length, 0, '状态快照要跟着变')
})
