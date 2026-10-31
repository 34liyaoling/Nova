'use strict'
/**
 * 旧布局按账号迁移单测（P2a）。
 *
 * 覆盖：先复制不覆盖新版本、成功后写迁移标记、失败不写标记、7 天窗口到期才清理旧目录。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const locations = {
  legacy: '',
  target: '',
  legacyCache: '',
  targetCache: '',
  state: '',
  config: '',
  legacyConfig: ''
}

const migration = load('src/main/plugins/tenantMigration.ts', {
  fs: { constants: fs.constants, existsSync: fs.existsSync },
  'fs/promises': fsp,
  path,
  '../paths/novaPaths': {
    legacyPluginRoot: () => locations.legacy,
    pluginRoot: () => locations.target,
    legacyMarketCacheRoot: () => locations.legacyCache,
    marketCacheRoot: () => locations.targetCache,
    userStateFile: () => locations.state,
    pluginConfigFile: () => locations.config,
    legacyPluginConfigFile: () => locations.legacyConfig
  }
})

function layout() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-tenant-migration-'))
  return {
    base,
    legacyRoot: path.join(base, 'market', '1', 'dev'),
    targetRoot: path.join(base, 'plugins', '1', 'dev'),
    legacyCacheDir: path.join(base, 'market-cache'),
    targetCacheDir: path.join(base, 'cache', 'market'),
    stateFile: path.join(base, 'state', '1.json'),
    configFile: path.join(base, 'config', '1', 'dev', 'plugin-config.json'),
    legacyConfigFile: path.join(base, 'legacy-config', '1', 'dev', 'plugin-config.json')
  }
}

/** 把当前用例的目录接到模块内 novaPaths 桩上。 */
function bind(l) {
  Object.assign(locations, {
    legacy: l.legacyRoot,
    target: l.targetRoot,
    legacyCache: l.legacyCacheDir,
    targetCache: l.targetCacheDir,
    state: l.stateFile,
    config: l.configFile,
    legacyConfig: l.legacyConfigFile
  })
}

test('复制旧目录但不覆盖新布局里已存在的文件，成功后写迁移标记', async () => {
  const l = layout()
  bind(l)
  try {
    fs.mkdirSync(path.join(l.legacyRoot, 'skills', 'old-only'), { recursive: true })
    fs.writeFileSync(path.join(l.legacyRoot, 'skills', 'old-only', 'SKILL.md'), '旧技能')
    fs.mkdirSync(path.join(l.legacyRoot, 'skills', 'both'), { recursive: true })
    fs.writeFileSync(path.join(l.legacyRoot, 'skills', 'both', 'SKILL.md'), '旧版本')
    fs.mkdirSync(path.join(l.targetRoot, 'skills', 'both'), { recursive: true })
    fs.writeFileSync(path.join(l.targetRoot, 'skills', 'both', 'SKILL.md'), '新版本')
    fs.mkdirSync(l.legacyCacheDir, { recursive: true })
    fs.writeFileSync(path.join(l.legacyCacheDir, 'abc.zip'), 'zip-bytes')

    // 归档通道安装的 MCP：配置里存的是旧目录绝对路径，迁移后必须改写。
    const legacyEntry = path.join(l.legacyRoot, 'mcp', 'demo', 'src', 'index.mjs')
    fs.mkdirSync(path.dirname(l.configFile), { recursive: true })
    fs.writeFileSync(
      l.configFile,
      JSON.stringify({ servers: { demo: { command: 'node', args: [legacyEntry] } } })
    )

    const first = await migration.migrateTenantFiles(l)
    assert.equal(first.status, 'done')

    // 旧独有 → 已复制；新布局已有 → 不被旧版覆盖。
    assert.equal(
      fs.readFileSync(path.join(l.targetRoot, 'skills', 'old-only', 'SKILL.md'), 'utf-8'),
      '旧技能'
    )
    assert.equal(
      fs.readFileSync(path.join(l.targetRoot, 'skills', 'both', 'SKILL.md'), 'utf-8'),
      '新版本'
    )
    assert.equal(fs.readFileSync(path.join(l.targetCacheDir, 'abc.zip'), 'utf-8'), 'zip-bytes')

    const rewritten = JSON.parse(fs.readFileSync(l.configFile, 'utf-8'))
    assert.equal(
      rewritten.servers.demo.args[0],
      path.join(l.targetRoot, 'mcp', 'demo', 'src', 'index.mjs')
    )

    const state = JSON.parse(fs.readFileSync(l.stateFile, 'utf-8'))
    assert.equal(state.migratedV1, true)
    assert.equal(typeof state.legacyRootKeptUntil, 'number')

    // 旧目录保留（7 天回滚窗口内）。
    assert.equal(fs.existsSync(path.join(l.legacyRoot, 'skills', 'old-only', 'SKILL.md')), true)

    const second = await migration.migrateTenantFiles(l)
    assert.equal(second.status, 'already')
  } finally {
    fs.rmSync(l.base, { recursive: true, force: true })
  }
})

test('迁移失败不写迁移标记（旧目录继续作为事实来源）', async () => {
  const l = layout()
  bind(l)
  try {
    fs.mkdirSync(path.join(l.legacyRoot, 'skills'), { recursive: true })
    fs.writeFileSync(path.join(l.legacyRoot, 'skills', 'a.md'), 'x')
    // 目标路径被占成文件 → mkdir 失败。
    fs.mkdirSync(path.dirname(l.targetRoot), { recursive: true })
    fs.writeFileSync(l.targetRoot, 'not-a-dir')

    const outcome = await migration.migrateTenantFiles(l)
    assert.equal(outcome.status, 'failed')
    assert.ok(outcome.error)
    assert.equal(fs.existsSync(l.stateFile), false)
  } finally {
    fs.rmSync(l.base, { recursive: true, force: true })
  }
})

test('7 天窗口：未到期保留，到期清理旧插件目录', async () => {
  const l = layout()
  bind(l)
  try {
    fs.mkdirSync(path.join(l.legacyRoot, 'skills'), { recursive: true })
    fs.mkdirSync(path.dirname(l.stateFile), { recursive: true })
    fs.writeFileSync(
      l.stateFile,
      JSON.stringify({
        migratedV1: true,
        migratedAt: '2026-10-01T00:00:00.000Z',
        legacyRootKeptUntil: Date.now() + 60_000
      })
    )
    assert.equal(await migration.purgeMigratedLegacy({}), 'kept')
    assert.equal(fs.existsSync(l.legacyRoot), true)

    fs.writeFileSync(
      l.stateFile,
      JSON.stringify({ migratedV1: true, legacyRootKeptUntil: Date.now() - 1000 })
    )
    assert.equal(await migration.purgeMigratedLegacy({}), 'purged')
    assert.equal(fs.existsSync(l.legacyRoot), false)
    assert.equal(JSON.parse(fs.readFileSync(l.stateFile, 'utf-8')).purgedAt === undefined, false)
  } finally {
    fs.rmSync(l.base, { recursive: true, force: true })
  }
})

test('未迁移过的账号不清理旧目录', async () => {
  const l = layout()
  bind(l)
  try {
    fs.mkdirSync(l.legacyRoot, { recursive: true })
    assert.equal(await migration.purgeMigratedLegacy({}), 'skipped')
    assert.equal(fs.existsSync(l.legacyRoot), true)
  } finally {
    fs.rmSync(l.base, { recursive: true, force: true })
  }
})
