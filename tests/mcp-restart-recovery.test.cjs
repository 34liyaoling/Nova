'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { load, tick } = require('./helpers/load-ts.cjs')

/**
 * 「超时杀树 → 重建」第二段的自愈语义：
 * - 重建失败原因必须透出，且**超时链路（closed 已为 true）** 也必须落终态；
 * - 首次失败后 1.5s 退避重试一次，两次都失败才落 failed；
 * - failed 终态可在冷却 30s 后由下一次调用触发一轮重建（不阻塞该调用，上限 3 次）；
 * - restartServer 的 finally 不允许把 gate 留在 restarting。
 */
const logs = []
const quietConsole = { log() {}, info() {}, warn() {}, error() {} }

const { McpManager, shouldAttemptRecovery } = load(
  'src/main/mcp/McpManager.ts',
  {
    electron: { app: {} },
    fs: { existsSync: () => false },
    path,
    os: require('node:os'),
    './McpClient': { McpClient: class {} },
    './configMerge': load('src/main/mcp/configMerge.ts', { './McpManager': {} }),
    '../log': { crashLog: (line) => logs.push(line) },
    '../sandbox/actionProfile': {
      classifyMcpAction: () => ({ effect: 'unknown', basis: 'none', irreversible: false, external: true }),
      WRITE_NAME_PATTERN: /^(write|edit|delete|create)/i,
      actionKeyOf: () => 'test-key'
    },
    '../sandbox/policy': { isMcpServerTrusted: () => false },
    // 租户路径：测试里不触盘，只提供稳定路径，避免依赖 Electron。
    '../paths/novaPaths': {
      pluginConfigFile: () => 'C:/tmp/nova/config/1/tenant/plugin-config.json',
      legacyPluginConfigFile: () => 'C:/tmp/nova/config-legacy/1/tenant/plugin-config.json',
      legacyMcpConfigPath: () => 'C:/tmp/nova/mcp.json'
    },
    '../ipc/fileHandlers': {
      resolveProjectRootForConversation: async () => 'D:\\work',
      authorizeReadPathForConversation: async () => ({ ok: false, error: 'unused' }),
      classifyPathForConversation: async () => null,
      sandboxBaseDir: () => 'D:\\work'
    }
  },
  { console: quietConsole }
)

const { McpClient, HalfOpenGate } = load('src/main/mcp/McpClient.ts', {
  child_process: require('node:child_process'),
  path: require('node:path'),
  url: require('node:url'),
  '../log': { crashLog: () => {} }
})

/** 可编排失败次数的假 client：只实现 restartServer 用到的协议面。 */
function fakeClient({ failures = 0, keepRestarting = false } = {}) {
  const events = []
  const client = {
    state: 'ready',
    failedAt: null,
    failureReason: '',
    stderrTailText: 'stderr tail: boom',
    events,
    startCalls: 0,
    beginRestart() {
      events.push('beginRestart')
      this.state = 'restarting'
      this.failedAt = null
    },
    async start() {
      events.push('start')
      this.startCalls++
      if (this.startCalls <= failures) throw new Error('spawn failed')
    },
    async listTools() {
      events.push('listTools')
      return [{ name: 'ping', description: 'p', inputSchema: { type: 'object', properties: {} } }]
    },
    finishRestart() {
      events.push('finishRestart')
      this.state = 'half-open'
    },
    markRestartFailed(reason) {
      events.push(`markRestartFailed:${reason}`)
      this.failureReason = reason
      this.failedAt = 1000
      // keepRestarting=true 模拟「兜底缺失」：故意不改状态，用来验证 finally 兜底。
      if (!keepRestarting) this.state = 'failed'
    }
  }
  return client
}

function managerWith(client, sleeps = []) {
  const manager = new McpManager(
    () => 0,
    async (ms) => {
      sleeps.push(ms)
    }
  )
  manager.status = 'ready'
  manager.clients.set('svc', client)
  manager.serverConfig.set('svc', {})
  manager.catalog.set('svc', [])
  return manager
}

// ── 重建失败：原因透出 + 终态必定落地 ───────────────────────────────────

test('markRestartFailed 在 closed=true（超时链路）时仍落终态并透出原因', async () => {
  const client = new McpClient('noop', [], 'svc')
  // 模拟 failHard() 之后的状态：closed=true、gate=restarting。
  client.beginRestart()
  assert.equal(client.state, 'restarting')

  client.markRestartFailed('tools/list 超时')
  assert.equal(client.state, 'failed', 'closed 已为 true 也不能早退，必须落终态')
  assert.equal(client.failureReason, 'tools/list 超时')
  assert.equal(typeof client.failedAt, 'number')

  await assert.rejects(
    () => client.callTool('ping', {}),
    /MCP 服务「svc」重建失败：tools\/list 超时/
  )

  // 下一轮重建开始时清掉上次失败信息（冷却判定以新一轮为准）。
  client.beginRestart()
  assert.equal(client.state, 'restarting')
  assert.equal(client.failedAt, null)
})

test('HalfOpenGate.fail：有原因时透出原因，无原因时回落固定文案', async () => {
  const withReason = new HalfOpenGate('svc')
  withReason.fail('spawn ENOENT')
  await assert.rejects(() => withReason.enter(), /MCP 服务「svc」重建失败：spawn ENOENT/)

  const fallback = new HalfOpenGate('svc')
  fallback.fail()
  await assert.rejects(() => fallback.enter(), /MCP 服务「svc」重建失败，暂不可用/)
})

// ── 退避重试 ────────────────────────────────────────────────────────────

test('首次失败后 1.5s 重试成功 → 进入半开，不落终态', async () => {
  const sleeps = []
  const client = fakeClient({ failures: 1 })
  const manager = managerWith(client, sleeps)

  await manager.restartServer('svc')

  assert.equal(client.startCalls, 2, '首次失败后必须再试一次')
  assert.deepEqual(sleeps, [1500], '两次尝试之间退避 1.5s')
  assert.equal(client.state, 'half-open')
  assert.equal(client.events.filter((e) => e.startsWith('markRestartFailed')).length, 0)
  assert.ok(logs.some((l) => l.includes('rebuild attempt=1 ok=false')))
  assert.ok(logs.some((l) => l.includes('rebuild attempt=2 ok=true')))
})

test('两次都失败 → 落 failed，文案带真实原因', async () => {
  const client = fakeClient({ failures: 2 })
  const manager = managerWith(client)

  await manager.restartServer('svc')

  assert.equal(client.startCalls, 2)
  assert.equal(client.state, 'failed')
  assert.match(client.failureReason, /spawn failed/)
  assert.ok(
    logs.some((l) => l.includes('rebuild attempt=2 ok=false') && l.includes('spawn failed')),
    '失败日志要能区分阶段与原因'
  )
})

test('finally 兜底：markRestartFailed 未改状态时补一次「重建未完成」', async () => {
  const client = fakeClient({ failures: 2, keepRestarting: true })
  const manager = managerWith(client)

  await manager.restartServer('svc')

  const marks = client.events.filter((e) => e.startsWith('markRestartFailed'))
  assert.deepEqual(marks, [
    'markRestartFailed:spawn failed',
    'markRestartFailed:重建未完成（兜底）'
  ])
})

// ── 冷却再试 ────────────────────────────────────────────────────────────

test('冷却判定：未失败不触发、30s 内不触发、30s 后可触发、额度用尽不触发', () => {
  assert.equal(shouldAttemptRecovery(null, 1e9, 0), false)
  assert.equal(shouldAttemptRecovery(1_000, 30_999, 0), false)
  assert.equal(shouldAttemptRecovery(1_000, 31_000, 0), true)
  assert.equal(shouldAttemptRecovery(1_000, 31_000, 3), false, '每次运行最多自动恢复 3 次')
})

test('冷却到期后的下一次调用：立即返回「正在尝试恢复」，后台触发重建', async () => {
  let now = 0
  const client = fakeClient()
  client.state = 'failed'
  client.failedAt = 0
  client.failureReason = 'conn reset'
  const manager = new McpManager(
    () => now,
    async () => {}
  )
  manager.status = 'ready'
  manager.clients.set('svc', client)
  manager.serverConfig.set('svc', {})
  manager.catalog.set('svc', [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }])
  manager.route.set('mcp__svc__call', { server: 'svc', kind: 'call' })

  now = 30_000
  const r = await manager.callTool('mcp__svc__call', { tool: 'ping' })
  assert.equal(r.success, false)
  assert.match(r.error, /MCP 服务「svc」正在尝试恢复，请稍后重试/)

  // 本次调用不等重建完成；后台走完后服务进入半开。
  await tick()
  await tick()
  assert.equal(client.startCalls, 1, '后台应发起一轮重建')
  assert.equal(client.state, 'half-open')
  assert.ok(logs.some((l) => l.includes('auto-recover attempt=1/3')))
})

test('冷却期内不触发重建，调用照常交给 client', async () => {
  let now = 0
  const client = fakeClient()
  client.state = 'failed'
  client.failedAt = 0
  client.callTool = async () => {
    client.events.push('callTool')
    return { text: 'ok', isError: false }
  }
  const manager = new McpManager(
    () => now,
    async () => {}
  )
  manager.status = 'ready'
  manager.clients.set('svc', client)
  manager.serverConfig.set('svc', {})
  manager.catalog.set('svc', [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }])
  manager.route.set('mcp__svc__call', { server: 'svc', kind: 'call' })

  now = 10_000
  const r = await manager.callTool('mcp__svc__call', { tool: 'ping' })
  assert.equal(r.success, true)
  assert.equal(client.startCalls, 0, '未过冷却期不应触发重建')
  assert.ok(client.events.includes('callTool'))
})

test('自动恢复额度用尽：不再重建，返回带原因并提示重启客户端', async () => {
  let now = 0
  const client = fakeClient()
  client.state = 'failed'
  client.failedAt = 0
  client.failureReason = 'spawn failed'
  const manager = new McpManager(
    () => now,
    async () => {}
  )
  manager.status = 'ready'
  manager.clients.set('svc', client)
  manager.serverConfig.set('svc', {})
  manager.catalog.set('svc', [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }])
  manager.route.set('mcp__svc__call', { server: 'svc', kind: 'call' })
  manager.autoRecoveries.set('svc', 3)

  now = 60_000
  const r = await manager.callTool('mcp__svc__call', { tool: 'ping' })
  assert.equal(r.success, false)
  assert.match(r.error, /重建失败：spawn failed/)
  assert.match(r.error, /请重启客户端恢复/)
  assert.equal(client.startCalls, 0, '额度用尽后不得再自动重建')
})
