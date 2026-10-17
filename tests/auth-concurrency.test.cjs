const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load, deferred, tick } = require('./helpers/load-ts.cjs')

function harness(overrides = {}) {
  const events = [], writes = [], requests = []
  const constants = { API_BASE_URL: 'https://test.invalid/api', STORAGE_KEYS: { ACCESS_TOKEN: 'access', REFRESH_TOKEN: 'refresh' } }
  const window = { nova: { isElectron: true, tokenStore: {
    getAccess: async () => 'old-access', getRefresh: async () => 'old-refresh',
    replace: async (access, refresh) => { writes.push({ access, refresh }) }, ...overrides
  } }, dispatchEvent: event => { events.push(event.type) }, addEventListener: () => {} }
  const globals = { window, fetch: (url, options) => {
    const result = deferred()
    requests.push({ url, options, ...result })
    return result.promise
  }, CustomEvent: class { constructor(type) { this.type = type } } }
  const tokens = load('src/renderer/src/services/tokenStore.ts', { '@/utils/constants': constants }, globals)
  const api = load('src/renderer/src/services/api.ts', { '@/utils/constants': constants, './tokenStore': tokens }, globals)
  const auth = load('src/renderer/src/services/auth.ts', { '@/utils/constants': constants, './tokenStore': tokens, './api': api }, globals)
  const store = load('src/renderer/src/stores/authStore.ts', {
    zustand: require('zustand'), '@/services/auth': auth, '@/services/tokenStore': tokens, '@/services/api': api
  }, globals).useAuthStore
  return { tokens, api, auth, store, events, writes, requests, globals }
}
const success = data => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } })
const user = (name = 'new') => ({ userId: name, username: name, accessToken: name + '-access', refreshToken: name + '-refresh' })

test('concurrent unauthorized callers share refresh including asynchronous token loading', async () => {
  const h = harness()
  const first = h.api.refreshOnceForAuthRetry('old-access')
  const second = h.api.refreshOnceForAuthRetry('old-access')
  await tick()
  assert.equal(h.requests.length, 1)
  h.requests[0].resolve(success(user()))
  assert.deepEqual(await Promise.all([first, second]), [{ ok: true, expired: false }, { ok: true, expired: false }])
  assert.equal(await h.tokens.getAccessToken(), 'new-access')
  assert.equal(await h.tokens.getRefreshToken(), 'new-refresh')
  assert.equal(h.events.length, 0)
  assert.equal(h.writes.length, 1)
  assert.deepEqual(await h.api.refreshOnceForAuthRetry('old-access'), { ok: true, expired: false })
  assert.equal(h.requests.length, 1, 'late 401 reuses the token already rotated by another caller')
})

for (const action of ['logout', 'new-login']) test(`late refresh cannot overwrite ${action}`, async () => {
  const h = harness()
  const pending = h.api.refreshOnceForAuthRetry()
  await tick()
  if (action === 'logout') await h.tokens.clearTokens()
  else await h.tokens.setTokens('other-access', 'other-refresh')
  h.requests[0].resolve(success(user('stale')))
  assert.deepEqual(await pending, { ok: false, expired: false })
  assert.equal(await h.tokens.getAccessToken(), action === 'logout' ? null : 'other-access')
  assert.equal(h.events.length, 0)
})

test('late secure-storage reads cannot restore credentials after logout', async () => {
  const read = deferred()
  const h = harness({ getAccess: () => read.promise })
  const pending = h.tokens.getAccessToken()
  await h.tokens.clearTokens()
  read.resolve('stale-access')
  assert.equal(await pending, null)
  assert.equal(await h.tokens.getAccessToken(), null)
})

test('the later login wins even when the earlier HTTP response arrives last', async () => {
  const h = harness()
  const first = h.store.getState().login('first', 'password')
  await tick()
  const second = h.store.getState().login('second', 'password')
  await tick()
  h.requests[1].resolve(success(user('second')))
  assert.equal(await second, true)
  h.requests[0].resolve(success(user('first')))
  assert.equal(await first, false)
  assert.equal(await h.tokens.getAccessToken(), 'second-access')
  assert.equal(h.store.getState().user.username, 'second')
})

test('logout cancels a pending login and its late response cannot authenticate', async () => {
  const h = harness()
  const login = h.store.getState().login('first', 'password')
  await tick()
  const logout = h.store.getState().logout()
  await tick()
  h.requests[1].resolve(new Response(null, { status: 200 }))
  await logout
  h.requests[0].resolve(success(user('first')))
  assert.equal(await login, false)
  assert.equal(h.store.getState().isAuthenticated, false)
  assert.equal(await h.tokens.getAccessToken(), null)
})

test('a late session check cannot restore the user after logout', async () => {
  const h = harness()
  h.store.setState({ user: user('old'), isAuthenticated: true })
  const check = h.store.getState().checkSession()
  await tick()
  const logout = h.store.getState().logout()
  await tick()
  h.requests[1].resolve(new Response(null, { status: 200 }))
  await logout
  h.requests[0].resolve(success(user('old')))
  assert.equal(await check, false)
  assert.equal(h.store.getState().user, null)
})

test('a late logout failure cannot erase a newer successful login', async () => {
  const h = harness()
  h.store.setState({ user: user('old'), isAuthenticated: true })
  const logout = h.store.getState().logout()
  await tick()
  const login = h.store.getState().login('new', 'password')
  await tick()
  h.requests[1].resolve(success(user('new')))
  assert.equal(await login, true)
  h.requests[0].resolve(new Response('Revocation unavailable', { status: 503 }))
  await logout
  assert.equal(h.store.getState().isAuthenticated, true)
  assert.equal(h.store.getState().user.username, 'new')
  assert.equal(await h.tokens.getAccessToken(), 'new-access')
  assert.equal(h.store.getState().logoutWarning, null)
})

for (const failure of ['503', 'network']) test(`logout ${failure} warning survives the real LoginPage mount and can be dismissed`, async () => {
  const h = harness()
  h.store.setState({ user: user('old'), isAuthenticated: true })
  const pending = h.store.getState().logout()
  const duplicate = h.store.getState().logout()
  await tick()
  assert.equal(h.requests.length, 1)
  if (failure === '503') h.requests[0].resolve(new Response('Revocation unavailable', { status: 503 }))
  else h.requests[0].reject(new TypeError('Failed to fetch'))
  await Promise.all([pending, duplicate])
  assert.equal(h.store.getState().isAuthenticated, false)
  assert.equal(await h.tokens.getAccessToken(), null)
  const warning = h.store.getState().logoutWarning
  assert.match(warning, /未能确认服务器注销/)
  const effects = []
  const jsx = (type, props) => ({ type, props })
  const { LoginPage } = load('src/renderer/src/components/auth/LoginPage.tsx', {
    react: { useEffect: fn => effects.push(fn), useState: initial => [initial, () => {}] },
    'react/jsx-runtime': { jsx, jsxs: jsx }, 'lucide-react': {}, '@/components/ui': {},
    '@/utils/constants': { WEB_LOGIN_ENABLED: false },
    '@/stores/authStore': { useAuthStore: selector => selector(h.store.getState()) },
    './LoginForm': {}, './EmailCodeLoginForm': {}, './ForgotPasswordForm': {}
  }, h.globals)
  const tree = LoginPage()
  for (const effect of effects) effect()
  assert.equal(h.store.getState().logoutWarning, warning)
  assert.match(JSON.stringify(tree), /"role":"alert"/)
  h.store.getState().dismissLogoutWarning()
  assert.equal(h.store.getState().logoutWarning, null)
})
