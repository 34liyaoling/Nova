const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const quiet = { log() {}, info() {}, warn() {}, error() {} }

/**
 * 造一份 pathGuard：授权表由每个用例自己给，这样"哪些路径在范围内"是显式的。
 * authorize 的返回里 resolvedPath 故意与入参不同（模拟 `"."` → `D:\work\proj`），
 * 用来锁住"检查用路径与执行用路径必须是同一个值"。
 */
function harness(overrides = {}) {
  const seen = []
  const deps = {
    path,
    os: require('node:os'),
    fs: require('node:fs'),
    '../sandbox/actionProfile': {
      WRITE_NAME_PATTERN: /^(write|edit|delete|create)/i,
      classifyMcpAction: () => ({ effect: 'read', basis: 'none', irreversible: false, external: false })
    },
    '../sandbox/policy': { isMcpServerTrusted: () => false },
    '../ipc/fileHandlers': {
      authorizeReadPathForConversation: async (conversationId, raw) => {
        seen.push([conversationId, raw])
        if (raw === 'outside') return { ok: false, error: '不在工作区内' }
        return { ok: true, root: 'D:\\work\\proj', resolvedPath: 'D:\\work\\proj\\resolved' }
      },
      resolveProjectRootForConversation: async () => 'D:\\work\\proj',
      classifyPathForConversation: async () => null,
      sandboxBaseDir: () => 'D:\\work\\proj'
    },
    ...overrides
  }
  return { guard: load('src/main/mcp/pathGuard.ts', deps, { console: quiet }).guardPathArgs, seen }
}

const schemaWithPath = { type: 'object', properties: { dir_path: { type: 'string' } } }

test('无会话上下文一律拒绝（fail-closed，不退化成子进程 cwd）', async () => {
  const { guard } = harness()
  const r = await guard({
    server: 'svc',
    toolName: 'rg',
    inputSchema: schemaWithPath,
    args: { dir_path: 'D:\\work\\proj' },
    conversationId: undefined,
    exposeReadOnlyWithoutPath: false
  })
  assert.equal(r.ok, false)
  assert.match(r.error, /缺少会话上下文/)
})

test('路径参数被改写为授权时的规范化绝对路径（检查用 = 执行用）', async () => {
  const { guard, seen } = harness()
  const r = await guard({
    server: 'svc',
    toolName: 'rg',
    inputSchema: schemaWithPath,
    args: { dir_path: '.' },
    conversationId: 7,
    exposeReadOnlyWithoutPath: false
  })
  assert.deepEqual(seen, [[7, '.']])
  assert.equal(r.ok, true)
  // 关键：转发出去的不是 "." —— server 会按自己的 cwd 解析它并读到沙箱之外。
  assert.equal(r.args.dir_path, 'D:\\work\\proj\\resolved')
  assert.equal(r.root, 'D:\\work\\proj')
})

test('超出授权范围 → 拒绝', async () => {
  const { guard } = harness()
  const r = await guard({
    server: 'svc',
    toolName: 'rg',
    inputSchema: schemaWithPath,
    args: { dir_path: 'outside' },
    conversationId: 7,
    exposeReadOnlyWithoutPath: false
  })
  assert.equal(r.ok, false)
  assert.match(r.error, /路径超出可用范围：不在工作区内/)
})

test('未声明的参数 → 拒绝（不能让不同 parser 自行解释）', async () => {
  const { guard } = harness()
  const r = await guard({
    server: 'svc',
    toolName: 'rg',
    inputSchema: schemaWithPath,
    args: { dir_path: 'D:\\work\\proj', extra: 'x' },
    conversationId: 7,
    exposeReadOnlyWithoutPath: false
  })
  assert.equal(r.ok, false)
  assert.match(r.error, /未知参数 extra/)
})

test('路径参数给了非字符串 → 拒绝', async () => {
  const { guard } = harness()
  const r = await guard({
    server: 'svc',
    toolName: 'rg',
    inputSchema: schemaWithPath,
    args: { dir_path: 42 },
    conversationId: 7,
    exposeReadOnlyWithoutPath: false
  })
  assert.equal(r.ok, false)
  assert.match(r.error, /dir_path 必须为路径字符串/)
})

test('未给路径时注入会话根（并清掉 null/空白路径，避免 server 采用进程 cwd）', async () => {
  const { guard } = harness()
  const r = await guard({
    server: 'svc',
    toolName: 'rg',
    inputSchema: schemaWithPath,
    args: { dir_path: '   ' },
    conversationId: 7,
    exposeReadOnlyWithoutPath: false
  })
  assert.equal(r.ok, true)
  assert.equal(r.args.dir_path, 'D:\\work\\proj')
  assert.equal(r.root, 'D:\\work\\proj')
})

test('取不到会话根 → 拒绝（不施加沙箱根就等于在沙箱外检索）', async () => {
  const { guard } = harness({
    '../ipc/fileHandlers': {
      authorizeReadPathForConversation: async () => ({
        ok: true,
        root: 'D:\\work\\proj',
        resolvedPath: 'D:\\work\\proj\\x'
      }),
      resolveProjectRootForConversation: async () => {
        throw new Error('no project')
      },
      classifyPathForConversation: async () => null,
      sandboxBaseDir: () => 'D:\\work\\proj'
    }
  })
  const r = await guard({
    server: 'svc',
    toolName: 'rg',
    inputSchema: schemaWithPath,
    args: {},
    conversationId: 7,
    exposeReadOnlyWithoutPath: false
  })
  assert.equal(r.ok, false)
  assert.match(r.error, /会话根目录不可用/)
})

test('无路径类参数且未显式开门 → 拒绝；开门后放行', async () => {
  const schemaNoPath = { type: 'object', properties: { q: { type: 'string' } } }
  const closed = await harness().guard({
    server: 'svc',
    toolName: 'search',
    inputSchema: schemaNoPath,
    args: { q: 'x' },
    conversationId: 7,
    exposeReadOnlyWithoutPath: false
  })
  assert.equal(closed.ok, false)
  assert.match(closed.error, /无法施加沙箱根约束/)

  const opened = await harness().guard({
    server: 'svc',
    toolName: 'search',
    inputSchema: schemaNoPath,
    args: { q: 'x' },
    conversationId: 7,
    exposeReadOnlyWithoutPath: true
  })
  assert.equal(opened.ok, true)
  assert.equal(opened.root, null)
})

test('必填项缺失 → 拒绝（schema 校验在路径改写之后仍生效）', async () => {
  const { guard } = harness()
  const r = await guard({
    server: 'svc',
    toolName: 'rg',
    inputSchema: { type: 'object', properties: { dir_path: { type: 'string' }, q: { type: 'string' } }, required: ['q'] },
    args: { dir_path: 'D:\\work\\proj' },
    conversationId: 7,
    exposeReadOnlyWithoutPath: false
  })
  assert.equal(r.ok, false)
  assert.match(r.error, /缺少必填参数 q/)
})
