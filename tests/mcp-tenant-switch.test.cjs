'use strict'
/**
 * 租户切换（P0/D7）：切号先停旧 server、登出后无残留、同租户不重复重载。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const DEV_A = '11111111-1111-1111-1111-111111111111'
const DEV_B = '22222222-2222-2222-2222-222222222222'

function harness() {
  const manager = load('src/main/mcp/McpManager.ts', {
    electron: { app: {} },
    fs: { existsSync: () => false },
    path,
    os: require('node:os'),
    './McpClient': { McpClient: class {} },
    './configMerge': load('src/main/mcp/configMerge.ts', { './McpManager': {} }),
    '../log': { crashLog: () => {} },
    '../ipc/fileHandlers': {
      resolveProjectRootForConversation: async () => 'D:\\work',
      authorizeReadPathForConversation: async () => ({ ok: false, error: 'unused' }),
      classifyPathForConversation: async () => null
    },
    '../sandbox/actionProfile': {
      classifyMcpAction: () => ({ effect: 'unknown', basis: 'none', irreversible: false, external: true }),
      WRITE_NAME_PATTERN: /^(write|edit|delete|create)/i,
      actionKeyOf: () => 'test-key'
    },
    '../sandbox/policy': { isMcpServerTrusted: () => false },
    '../paths/novaPaths': {
      pluginConfigFile: () => 'C:/tmp/nova/config/1/tenant/plugin-config.json',
      legacyPluginConfigFile: () => 'C:/tmp/nova/config-legacy/1/tenant/plugin-config.json',
      legacyMcpConfigPath: () => 'C:/tmp/nova/mcp.json'
    }
  }).mcpManager
  return manager
}

test('切号：先停旧账号 server，再按新账号重载；登出后无残留', async () => {
  const manager = harness()
  const stopped = []
  manager.tenant = { userId: 1, deviceId: DEV_A }
  manager.clients.set('old-server', { stop: () => stopped.push('old-server') })
  manager.catalog.set('old-server', [])

  await manager.setTenant({ userId: 2, deviceId: DEV_A })
  assert.deepEqual(stopped, ['old-server'])
  assert.equal(manager.clients.size, 0, '旧账号 server 必须被清空')

  await manager.setTenant(null)
  assert.equal(manager.tenant, null)
  assert.equal(manager.clients.size, 0)
  assert.deepEqual(manager.listTools(), [])
})

test('同租户重复调用不重载（避免渲染层刷新反复重启 server）', async () => {
  const manager = harness()
  const stopped = []
  manager.tenant = { userId: 1, deviceId: DEV_A }
  manager.clients.set('live', { stop: () => stopped.push('live') })
  manager.catalog.set('live', [])

  await manager.setTenant({ userId: 1, deviceId: DEV_A })
  assert.deepEqual(stopped, [])
  assert.equal(manager.clients.size, 1)
})

test('同账号换设备视为新租户（设备维度参与隔离）', async () => {
  const manager = harness()
  const stopped = []
  manager.tenant = { userId: 1, deviceId: DEV_A }
  manager.clients.set('device-a', { stop: () => stopped.push('device-a') })
  manager.catalog.set('device-a', [])

  await manager.setTenant({ userId: 1, deviceId: DEV_B })
  assert.deepEqual(stopped, ['device-a'])
  assert.equal(manager.clients.size, 0)
})
