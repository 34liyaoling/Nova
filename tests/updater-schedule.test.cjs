'use strict'
/**
 * 更新检查调度回归测试。
 *
 * 被验证的核心约定：
 *  - 启动后 5s 只自动检查一次，之后不再有任何周期检查；
 *  - 启动检查失败仍按 1/4/15min 退避，用尽后停止（不回落周期）；
 *  - 用户在首查前手动检查时，取消随后的自动首查；
 *  - policy.json 异步拉取期间若开始了新一轮检查，旧结果必须丢弃。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { load, deferred, tick } = require('./helpers/load-ts.cjs')

const shared = load('src/shared/update.ts', {})

/** 每个用例一份全新的模块实例，避免定时器/状态互相污染。 */
function harness({ withFeed = false } = {}) {
  delete process.env.NOVA_DEV_UPDATE
  delete process.env.NOVA_FAKE_UPDATE

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-updater-'))
  if (withFeed) {
    fs.writeFileSync(
      path.join(dir, 'app-update.yml'),
      'provider: generic\nurl: https://updates.example.test/stable/\n'
    )
  }
  // updater.ts 用 process.resourcesPath 定位 app-update.yml（打包态布局）
  process.resourcesPath = dir

  const handlers = new Map()
  const calls = { check: 0 }
  const autoUpdater = {
    on(event, cb) {
      handlers.set(event, cb)
    },
    async checkForUpdates() {
      calls.check += 1
    },
    async downloadUpdate() {},
    quitAndInstall() {},
    allowDowngrade: true,
    autoDownload: true,
    autoInstallOnAppQuit: true,
    forceDevUpdateConfig: false,
    logger: null
  }

  const fetches = []
  const net = {
    fetch(url) {
      const d = deferred()
      fetches.push({ url, d })
      return d.promise
    }
  }

  const app = {
    getVersion: () => '1.0.5',
    getPath: () => dir,
    // 打包判据现在走 launchMode.isPackagedBuild（看 appPath 是否落在 app.asar 内），
    // 不再读 app.isPackaged —— 后者在 Electron 44 的未打包运行时也返回 true。
    // 这里给 asar 路径，等价于「本次运行为打包版」，更新流程才会启用。
    getAppPath: () => path.join(dir, 'resources', 'app.asar')
  }

  const mod = load('src/main/updater.ts', {
    electron: { app, BrowserWindow: { getAllWindows: () => [] }, net },
    'electron-updater': { autoUpdater },
    'node:fs': fs,
    'node:fs/promises': { statfs: async () => ({ bavail: 1e12, bsize: 4096 }) },
    'node:path': path,
    'node:crypto': require('node:crypto'),
    '../shared/update': shared,
    './ipc/updaterHandlers': { UPDATE_CHANNELS: { STATUS: 'updater:status' } },
    './updatePolicyPublicKey': { UPDATE_POLICY_PUBLIC_KEY: '' },
    './updateArtifactSignature': { verifyArtifactSignature: () => ({ ok: true }) }
  })

  return {
    mod,
    app,
    autoUpdater,
    handlers,
    calls,
    fetches,
    dir,
    policyBody(version) {
      return JSON.stringify({
        policyVersion: 1,
        channel: 'stable',
        latestVersion: version,
        minVersion: '0.0.1'
      })
    }
  }
}

const settle = async () => {
  await tick()
  await tick()
}

test('启动 5s 后只检查一次，之后不再有周期检查', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = harness()
  t.after(() => fs.rmSync(h.dir, { recursive: true, force: true }))

  h.mod.initUpdater()
  assert.equal(h.calls.check, 0)

  t.mock.timers.tick(4_999)
  await settle()
  assert.equal(h.calls.check, 0)

  t.mock.timers.tick(1)
  await settle()
  assert.equal(h.calls.check, 1)

  // 无新版：旧实现会在这里排 4h 周期检查
  h.handlers.get('update-not-available')({ version: '1.0.5' })
  await settle()
  t.mock.timers.tick(24 * 60 * 60_000)
  await settle()
  assert.equal(h.calls.check, 1, '无新版后不应再自动检查')
})

test('可选更新提示后同样不排下一次自动检查', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = harness()
  t.after(() => fs.rmSync(h.dir, { recursive: true, force: true }))

  h.mod.initUpdater()
  t.mock.timers.tick(5_000)
  await settle()

  // 无 app-update.yml → 无更新源 → 按「无策略」走可选更新提示，不触网
  h.handlers.get('update-available')({ version: '1.0.6', files: [{ size: 1024 }] })
  await settle()
  assert.equal(h.mod.getStatusSnapshot().phase, 'available')

  t.mock.timers.tick(24 * 60 * 60_000)
  await settle()
  assert.equal(h.calls.check, 1, '可选更新不应触发周期检查')
})

test('启动检查失败按 1/4/15min 退避，成功即停止', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = harness()
  t.after(() => fs.rmSync(h.dir, { recursive: true, force: true }))

  h.mod.initUpdater()
  t.mock.timers.tick(5_000)
  await settle()
  assert.equal(h.calls.check, 1)

  h.handlers.get('error')(new Error('offline'))
  t.mock.timers.tick(60_000)
  await settle()
  assert.equal(h.calls.check, 2, '1min 后应重试一次')

  h.handlers.get('error')(new Error('offline'))
  t.mock.timers.tick(240_000)
  await settle()
  assert.equal(h.calls.check, 3, '4min 后应重试一次')

  h.handlers.get('update-not-available')({ version: '1.0.5' })
  await settle()
  t.mock.timers.tick(24 * 60 * 60_000)
  await settle()
  assert.equal(h.calls.check, 3, '成功后不应再有自动检查')
})

test('退避用尽后停止，不回落周期检查', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = harness()
  t.after(() => fs.rmSync(h.dir, { recursive: true, force: true }))

  h.mod.initUpdater()
  t.mock.timers.tick(5_000)
  await settle()

  for (const delay of [60_000, 240_000, 900_000]) {
    h.handlers.get('error')(new Error('offline'))
    t.mock.timers.tick(delay)
    await settle()
  }
  assert.equal(h.calls.check, 4, '首查 + 3 次退避')

  h.handlers.get('error')(new Error('offline'))
  t.mock.timers.tick(24 * 60 * 60_000)
  await settle()
  assert.equal(h.calls.check, 4, '退避用尽后必须停止')
})

test('首查前手动检查会取消随后的自动首查', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = harness()
  t.after(() => fs.rmSync(h.dir, { recursive: true, force: true }))

  h.mod.initUpdater()
  h.mod.manualCheck()
  await settle()
  assert.equal(h.calls.check, 1)

  t.mock.timers.tick(5_000)
  await settle()
  assert.equal(h.calls.check, 1, '手动检查后不应再触发自动首查')
})

test('policy 拉取期间开始新一轮检查时，旧结果被丢弃', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const h = harness({ withFeed: true })
  t.after(() => fs.rmSync(h.dir, { recursive: true, force: true }))

  h.mod.initUpdater()
  t.mock.timers.tick(5_000)
  await settle()

  h.handlers.get('update-available')({ version: '1.0.6', files: [{ size: 1024 }] })
  await settle()
  assert.equal(h.fetches.length, 1, '第一轮应开始拉 policy')

  // 第一轮 policy 还没回来，用户又手动查了一次
  h.mod.manualCheck()
  await settle()
  h.handlers.get('update-available')({ version: '1.0.7', files: [{ size: 1024 }] })
  await settle()
  assert.equal(h.fetches.length, 2)

  // 先让第二轮返回，再让第一轮返回：第一轮必须被丢弃
  h.fetches[1].d.resolve({ ok: true, status: 200, text: async () => h.policyBody('1.0.7') })
  await settle()
  assert.equal(h.mod.getStatusSnapshot().version, '1.0.7')

  h.fetches[0].d.resolve({ ok: true, status: 200, text: async () => h.policyBody('1.0.6') })
  await settle()
  assert.equal(h.mod.getStatusSnapshot().version, '1.0.7', '旧一轮结果不应覆盖新状态')
})
