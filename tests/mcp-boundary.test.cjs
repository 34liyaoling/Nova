const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')
const root = 'D:\\work-mode-projects\\1'

function harness({ unavailable = false } = {}) {
  const calls = [], authorized = []
  const manager = load('src/main/mcp/McpManager.ts', {
    electron: { app: {} }, fs: { existsSync: () => false }, path, os: require('node:os'),
    './McpClient': { McpClient: class {} },
    './configMerge': load('src/main/mcp/configMerge.ts', { './McpManager': {} }),
    '../log': { crashLog: () => {} }, '../ipc/fileHandlers': {
      resolveProjectRootForConversation: async () => { if (unavailable) throw Error('root unavailable'); return root },
      authorizeReadPathForConversation: async (_id, target) => {
        authorized.push(target)
        const resolvedPath = path.win32.resolve(root, target)
        return resolvedPath === root || resolvedPath.startsWith(root + '\\')
          ? { ok: true, resolvedPath } : { ok: false, error: 'outside root' }
      }, sandboxBaseDir: () => 'D:\\work-mode-projects',
      // 审批统一化：画像只要纯分类结果，本组用例不涉及审批，按最小实现注入。
      classifyPathForConversation: async () => null
    },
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
    }
  }).mcpManager
  manager.clients.set('search', { callTool: async (_tool, args) => { calls.push(args); return { text: 'result', isError: false } } })
  // glob's actual path parameter is dir_path; the server strips unknown aliases.
  manager.catalog.set('search', [{ name: 'glob', inputSchema: { type: 'object', required: ['pattern'],
    properties: { pattern: { type: 'string' }, dir_path: { type: 'string' } } } }])
  manager.serverConfig.set('search', {})
  manager.route.set('mcp_ro__search__glob', { server: 'search', kind: 'direct', tool: 'glob' })
  return { calls, authorized, call: (args, conversationId = 1) => manager.callTool('mcp_ro__search__glob', args, conversationId) }
}

test('unknown path aliases cannot bypass the real search root parameter', async () => {
  const h = harness()
  const result = await h.call({ pattern: '**/*', path: '.' })
  assert.equal(result.success, false)
  assert.match(result.error, /未知参数 path/)
  assert.equal(h.calls.length, 0)
})

for (const dir of [undefined, null, '', '   ']) test(`missing or empty search path (${JSON.stringify(dir)}) uses the conversation root`, async () => {
  const h = harness()
  const result = await h.call({ pattern: '**/*', ...(dir === undefined ? {} : { dir_path: dir }) })
  assert.equal(result.success, true)
  assert.deepEqual(h.calls, [{ pattern: '**/*', dir_path: root }])
})

test('the authorized absolute path is exactly the path sent to the server', async () => {
  const h = harness()
  assert.equal((await h.call({ pattern: '*.ts', dir_path: './src' })).success, true)
  assert.deepEqual(h.authorized, ['./src'])
  assert.equal(h.calls[0].dir_path, root + '\\src')
})

test('out-of-root and non-string search paths never reach the server', async () => {
  const h = harness()
  for (const dir_path of ['..\\2', 3, {}]) {
    assert.equal((await h.call({ pattern: '**/*', dir_path })).success, false)
  }
  assert.equal(h.calls.length, 0)
})

test('failure to resolve a root fails closed instead of using the process cwd', async () => {
  const h = harness({ unavailable: true })
  assert.equal((await h.call({ pattern: '**/*' })).success, false)
  assert.equal(h.calls.length, 0)
})
