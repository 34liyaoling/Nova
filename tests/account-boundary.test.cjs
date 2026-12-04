const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load, deferred, tick } = require('./helpers/load-ts.cjs')

function harness(fetch) {
  const constants = { API_BASE_URL: 'https://test.invalid/api', DEFAULTS: { PAGE_SIZE: 20 },
    STORAGE_KEYS: { ACCESS_TOKEN: 'access', REFRESH_TOKEN: 'refresh' } }
  const window = { nova: { isElectron: true, tokenStore: {
    getAccess: async () => 'access-a', getRefresh: async () => 'refresh-a', replace: async () => {}
  } }, dispatchEvent: () => {} }
  const globals = { window, fetch }
  const tokens = load('src/renderer/src/services/tokenStore.ts', { '@/utils/constants': constants }, globals)
  const api = load('src/renderer/src/services/api.ts', { '@/utils/constants': constants, './tokenStore': tokens }, globals)
  const service = load('src/renderer/src/services/conversation.ts', { '@/utils/constants': constants, './api': api, './sse': {} }, globals)
  const store = load('src/renderer/src/stores/conversationStore.ts', {
    zustand: require('zustand'), '@/services/conversation': service, '@/utils/constants': constants,
    '@/utils/runDuration': {}, '@/stores/workspaceStore': {}, '@/services/api': api,
    // 右栏 diff 的开关：本用例只关心会话状态机的时序，右栏动作给空壳。
    '@/stores/previewStore': { usePreviewStore: { getState: () => ({ openDiff() {}, closeDiff() {} }) } },
    '@/stores/runStore': {
      getRun: () => undefined,
      patchRun: () => {},
      resetRun: () => {},
      settleCompletedRun: () => {},
      takePendingRunDuration: () => null
    },
    '@/stores/composerStore': { useComposerStore: { getState: () => ({ keepComposerDraft() {} }) } },
  }).useConversationStore
  return { tokens, api, store }
}
const json = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } })

test('an account change while the JSON body is loading invalidates the success', async () => {
  const body = deferred()
  const h = harness(async () => ({ ok: true, status: 200, headers: new Headers({ 'Content-Type': 'application/json' }), json: () => body.promise }))
  const pending = h.api.apiFetch('/test')
  await tick()
  await h.tokens.clearTokens()
  await h.tokens.setTokens('b', 'b-refresh')
  body.resolve({ private: 'account-a' })
  await assert.rejects(pending, /登录状态已改变/)
})

test('a newer list refresh wins when the older success arrives last', async () => {
  const a = deferred(), b = deferred()
  let count = 0
  const { store } = harness(() => (++count === 1 ? a.promise : b.promise))
  const first = store.getState().loadConversations()
  await tick()
  const second = store.getState().loadConversations()
  await tick()
  b.resolve(json([{ id: 202, title: 'newest' }]))
  await second
  a.resolve(json([{ id: 101, title: 'stale' }]))
  await first
  assert.equal(store.getState().conversations[0].id, 202)
  assert.equal(store.getState().isLoadingList, false)
})

test('a late failure cannot overwrite reset or the next loading state', async () => {
  const a = deferred(), b = deferred()
  let count = 0
  const { store } = harness(() => (++count === 1 ? a.promise : b.promise))
  const first = store.getState().loadConversations()
  await tick()
  store.getState().reset()
  const second = store.getState().loadConversations()
  await tick()
  a.reject(new Error('old network failure'))
  await first
  assert.equal(store.getState().listError, null)
  assert.equal(store.getState().isLoadingList, true)
  b.resolve(json([]))
  await second
})

test('history pagination sends the unique message cursor even when timestamps tie', async () => {
  let url
  const { store } = harness(async target => { url = String(target); return json({ id: 1, messages: [], hasOlder: false }) })
  store.setState({ currentConversation: { id: 1, messages: [{ id: 123, createTime: '2026-10-16T12:00:00' }] }, hasOlder: true })
  await store.getState().loadOlderMessages()
  assert.equal(new URL(url).searchParams.get('beforeId'), '123')
})

test('reset prevents late workspace success and error from changing account data', async () => {
  const systems = deferred(), models = deferred()
  const store = load('src/renderer/src/stores/workspaceStore.ts', {
    zustand: require('zustand'), '@/services/system': { getSystems: () => systems.promise },
    '@/services/models': { getModels: () => models.promise }, '@/services/mcp': {},
    '@/utils/constants': { DEFAULTS: {}, STORAGE_KEYS: {}, CLIENT_TOOLS: [], MEMORY_CLIENT_TOOL_NAMES: [] },
    '@/services/api': { describeLoadError: e => e.message },
    // 记忆开关：getClientTools 里读它决定是否下发项目记忆工具（本用例不关心，给默认开）
    '@/stores/memoryStore': { readMemoryPrefs: () => ({ cloud: true, local: true }) }
  }, { localStorage: { setItem: () => {} } }).useWorkspaceStore
  const a = store.getState().loadSystems(), b = store.getState().loadModels()
  store.getState().reset()
  systems.resolve([{ code: 'old-private-system' }])
  models.reject(new Error('old failure'))
  await Promise.all([a, b])
  assert.deepEqual(store.getState().systems, [])
  assert.equal(store.getState().modelsError, null)
})
