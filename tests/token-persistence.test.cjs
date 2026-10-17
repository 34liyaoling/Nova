const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load, tick } = require('./helpers/load-ts.cjs')

test('main-process token read/modify/write operations preserve concurrent pair and field writes', async () => {
  let disk = '{}'
  const handlers = new Map()
  const { registerTokenStoreHandlers, saveTokens } = load('src/main/tokenStore.ts', {
    electron: { app: { getPath: () => '/mock-data' }, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
      safeStorage: { isEncryptionAvailable: () => false } },
    'fs/promises': { readFile: async () => { const snapshot = disk; await tick(); return snapshot },
      writeFile: async (_path, data) => { await tick(); disk = data } },
    path: require('node:path')
  })
  registerTokenStoreHandlers()
  const invoke = (name, ...args) => handlers.get(name)(null, ...args)
  await Promise.all([invoke('token:set-access', 'access'), invoke('token:set-refresh', 'refresh')])
  assert.equal(await invoke('token:get-access'), 'access')
  assert.equal(await invoke('token:get-refresh'), 'refresh')
  await Promise.all([saveTokens('web-access', 'web-refresh'), invoke('token:replace', 'new-access', 'new-refresh')])
  assert.equal(await invoke('token:get-access'), 'new-access')
  assert.equal(await invoke('token:get-refresh'), 'new-refresh')
  await invoke('token:clear')
  assert.equal(await invoke('token:get-access'), null)
  assert.equal(await invoke('token:get-refresh'), null)
})
