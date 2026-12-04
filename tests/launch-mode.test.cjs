'use strict'
/**
 * 运行形态判据单测。
 *
 * 这组判据此前散在 index / checkout / webLogin 等 8 处，且有两种互相矛盾的写法
 * （`ELECTRON_RENDERER_URL` vs `app.isPackaged`）。本测试锁住三件事：
 *  1. `isAsarPath` 只认归档本身，不认解包目录与同名前缀；
 *  2. `isDevServer` 只由 ELECTRON_RENDERER_URL 决定（空串不算）；
 *  3. `isPackagedBuild` 走 appPath，未打包路径必须判成非打包 —— 这是 `app.isPackaged`
 *     做不到的那一步。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const electronStub = { app: { getAppPath: () => process.cwd() } }
const { launchMode, isAsarPath } = load('src/main/runtime/launchMode.ts', {
  electron: electronStub
})
const { resolveBackendBase, DEFAULT_BACKEND_ORIGIN, LOCAL_BACKEND_ORIGIN } = load(
  'src/shared/backend.ts',
  {}
)

test('isAsarPath：认 app.asar 归档，不认 unpacked 与同名前缀', () => {
  assert.equal(isAsarPath('C:\\Program Files\\nova\\resources\\app.asar'), true)
  assert.equal(isAsarPath('/opt/nova/resources/app.asar'), true)
  assert.equal(isAsarPath('/opt/nova/resources/app.asar/src/main'), true)
  assert.equal(isAsarPath('/opt/nova/resources/app.asar.unpacked'), false)
  assert.equal(isAsarPath('/opt/nova/resources/app.asarium'), false)
  assert.equal(isAsarPath('D:\\Nova_k\\Nova'), false)
})

test('isDevServer：只认 ELECTRON_RENDERER_URL，空串不算', () => {
  const saved = process.env['ELECTRON_RENDERER_URL']
  try {
    delete process.env['ELECTRON_RENDERER_URL']
    assert.equal(launchMode.isDevServer, false)

    process.env['ELECTRON_RENDERER_URL'] = 'http://localhost:5173'
    assert.equal(launchMode.isDevServer, true)

    process.env['ELECTRON_RENDERER_URL'] = ''
    assert.equal(launchMode.isDevServer, false)
  } finally {
    if (saved === undefined) delete process.env['ELECTRON_RENDERER_URL']
    else process.env['ELECTRON_RENDERER_URL'] = saved
  }
})

test('isPackagedBuild：看 appPath 落在哪，不看 app.isPackaged', () => {
  const saved = electronStub.app.getAppPath
  try {
    electronStub.app.getAppPath = () => 'C:\\Program Files\\nova\\resources\\app.asar'
    assert.equal(launchMode.isPackagedBuild, true)

    electronStub.app.getAppPath = () => 'D:\\Nova_k\\Nova'
    assert.equal(launchMode.isPackagedBuild, false, '未打包路径必须判成非打包')
  } finally {
    electronStub.app.getAppPath = saved
  }
})

test('resolveBackendBase：dev 打本地 8080，其余打生产源', () => {
  assert.equal(LOCAL_BACKEND_ORIGIN, 'http://localhost:8080')
  assert.equal(resolveBackendBase(DEFAULT_BACKEND_ORIGIN, true), LOCAL_BACKEND_ORIGIN)
  assert.equal(resolveBackendBase(DEFAULT_BACKEND_ORIGIN, false), DEFAULT_BACKEND_ORIGIN)
})

/**
 * 判据单一出处的守卫。
 *
 * <p>这条结论此前被抄成五份（index / checkout / webLogin / fileTurnSnapshots / updater），
 * 其中 updater 那四份与 fileTurnSnapshots 那一份在 Electron 44 下都是错的：
 * dev 里 app.isPackaged 恒 true，于是「dev 才走的分支」永不生效 ——
 * 表现为 dev 也去读 resources/app-update.yml（ENOENT 冒到设置页）、
 * 影子快照在 dev 里恒关。修完必须留一条守卫，否则第六份迟早再抄出来。</p>
 */
test('守卫：src/main 下不得再有裸 app.isPackaged', () => {
  const root = path.join(process.cwd(), 'src', 'main')
  const offenders = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.name.endsWith('.ts')) continue
      // 只留代码：先去掉块注释再去掉行注释，避免注释里提到该 API 就误报。
      const code = fs
        .readFileSync(full, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
      if (/\bapp\s*\.\s*isPackaged\b/.test(code)) {
        offenders.push(path.relative(process.cwd(), full).split(path.sep).join('/'))
      }
    }
  }
  walk(root)
  assert.deepEqual(
    offenders,
    [],
    `这些文件应改用 launchMode.isDevServer / launchMode.isPackagedBuild：${offenders.join(', ')}`
  )
})
