const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

// 静默 audit 日志，避免限流测试刷屏；不影响断言。
const quietConsole = { log() {}, info() {}, warn() {}, error() {} }

const { McpManager } = load(
  'src/main/mcp/McpManager.ts',
  {
    electron: { app: {} },
    fs: { existsSync: () => false },
    path,
    os: require('node:os'),
    './McpClient': { McpClient: class {} },
    './configMerge': load('src/main/mcp/configMerge.ts', { './McpManager': {} }),
    '../log': { crashLog: () => {} },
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

/** 用假时钟驱动的 manager：call 元工具路径可省略 conversationId。 */
function harness() {
  let nowMs = 0
  const calls = []
  const manager = new McpManager(() => nowMs)
  manager.clients.set('svc', {
    callTool: async () => {
      calls.push(1)
      return { text: 'ok', isError: false }
    }
  })
  manager.catalog.set('svc', [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }])
  manager.serverConfig.set('svc', {})
  manager.route.set('mcp__svc__call', { server: 'svc', kind: 'call' })
  return {
    manager,
    calls,
    call: (conversationId) =>
      manager.callTool('mcp__svc__call', { tool: 'ping', arguments: {} }, conversationId),
    advance: (ms) => {
      nowMs += ms
    }
  }
}

test('session A is capped at 20/min on one server while session B stays unaffected', async () => {
  const h = harness()
  for (let i = 0; i < 20; i++) {
    assert.equal((await h.call(1)).success, true, `session A call ${i + 1}`)
  }

  const rejected = await h.call(1)
  assert.equal(rejected.success, false)
  assert.match(
    rejected.error,
    /该会话对 svc 服务的调用过于频繁（每分钟上限 20 次），本次未执行/
  )
  assert.equal(h.calls.length, 20)

  // 被拒绝的调用不消耗全局额度：若计入，下面的会话 B 会被 30/分钟挡下。
  for (let i = 0; i < 14; i++) assert.equal((await h.call(1)).success, false)
  assert.equal(h.calls.length, 20)

  const otherSession = await h.call(2)
  assert.equal(otherSession.success, true)
  assert.equal(h.calls.length, 21)
})

test('calls without a conversation id skip the session layer and only hit 30/min', async () => {
  const h = harness()
  for (let i = 0; i < 30; i++) {
    assert.equal((await h.call(undefined)).success, true, `anonymous call ${i + 1}`)
  }

  const rejected = await h.call(undefined)
  assert.equal(rejected.success, false)
  assert.match(
    rejected.error,
    /svc 服务整体调用过于频繁（每分钟上限 30 次），本次未执行/
  )
  assert.equal(h.calls.length, 30)
  // undefined / null 不能变成常驻 key。
  assert.equal(h.manager.limiter.sessionCallTimes.size, 0)
})

test('sliding windows reopen after the 60 second window expires', async () => {
  const h = harness()
  for (let i = 0; i < 20; i++) assert.equal((await h.call(1)).success, true)
  assert.equal((await h.call(1)).success, false)

  h.advance(60_001)
  const afterExpiry = await h.call(1)
  assert.equal(afterExpiry.success, true)
  assert.equal(h.manager.limiter.sessionCallTimes.get('1#svc').length, 1)
  assert.equal(h.manager.limiter.callTimes.get('svc').length, 1)
})
