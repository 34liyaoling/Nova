'use strict'
/**
 * 两账号 MCP 隔离（P0 验收的自动化替代）：
 * 真实读取两份账号配置文件，切换后只保留新账号的 server 与 env，旧账号进程被停掉。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const DEV_A = '11111111-1111-1111-1111-111111111111'
const DEV_B = '22222222-2222-2222-2222-222222222222'
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-mcp-tenant-'))
const stopped = []

function writeConfig(userId, servers) {
  const file = path.join(root, `config-${userId}.json`)
  fs.writeFileSync(file, JSON.stringify({ servers }))
  return file
}

writeConfig(1, {
  alpha: { command: 'uvx', args: ['alpha'], enabled: true, env: { ACCOUNT: 'A' } }
})
writeConfig(2, {
  beta: { command: 'uvx', args: ['beta'], enabled: true, env: { ACCOUNT: 'B' } }
})

class FakeClient {
  constructor(_cmd, _args, name) {
    this.name = name
  }
  async start() {}
  async listTools() {
    return [{ name: 'probe', description: 'probe', inputSchema: { type: 'object' } }]
  }
  stop() {
    stopped.push(this.name)
  }
  syncRoots() {
    return Promise.resolve()
  }
}

const manager = load('src/main/mcp/McpManager.ts', {
  electron: { app: {} },
  fs,
  path,
  os: require('node:os'),
  './McpClient': { McpClient: FakeClient },
  './configMerge': load('src/main/mcp/configMerge.ts', { './McpManager': {} }),
  '../log': { crashLog: () => {} },
  '../ipc/fileHandlers': {
    sandboxBaseDir: () => root,
    resolveProjectRootForConversation: async () => root,
    authorizeReadPathForConversation: async () => ({ ok: false, error: 'unused' }),
    classifyPathForConversation: async () => null
  },
  '../sandbox/actionProfile': {
    classifyMcpAction: () => ({ effect: 'unknown', basis: 'none', irreversible: false, external: true }),
    WRITE_NAME_PATTERN: /^(write|edit|delete|create)/i,
    actionKeyOf: () => 'k'
  },
  '../sandbox/policy': { isMcpServerTrusted: () => false },
  '../paths/novaPaths': {
    pluginConfigFile: (t) => path.join(root, `config-${t.userId}.json`),
    legacyPluginConfigFile: (t) => path.join(root, `missing-${t.userId}.json`),
    legacyMcpConfigPath: () => path.join(root, 'missing-mcp.json')
  }
}).mcpManager

test('账号 A → B → 登出：server 与 env 各归各，旧进程被停掉', async () => {
  await manager.setTenant({ userId: 1, deviceId: DEV_A })
  assert.deepEqual(Array.from(manager.clients.keys()), ['alpha'])
  assert.equal(manager.serverConfig.get('alpha').env.ACCOUNT, 'A')

  await manager.setTenant({ userId: 2, deviceId: DEV_B })
  assert.deepEqual(stopped, ['alpha'], '切号必须先停掉旧账号 server')
  assert.deepEqual(Array.from(manager.clients.keys()), ['beta'])
  assert.equal(manager.serverConfig.get('beta').env.ACCOUNT, 'B')
  assert.equal(manager.serverConfig.has('alpha'), false, '旧账号 server 不得残留')

  await manager.setTenant(null)
  assert.deepEqual(stopped, ['alpha', 'beta'])
  assert.equal(manager.clients.size, 0)
  assert.equal(manager.statusInfo().status, 'stopped')
})

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true })
})
