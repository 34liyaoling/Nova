'use strict'
/**
 * 包级安装单测：一包内 skills/ 与 mcp.json 按组件分发。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const atomic = load('src/main/plugins/atomicSwap.ts', { fs, 'fs/promises': fsp, path })
const spec = load('src/main/plugins/packageSpec.ts', { 'node:path': path })
const binaries = load('src/main/plugins/binaries.ts', {
  crypto: require('node:crypto'),
  fs,
  'fs/promises': fsp,
  path
})
const pkg = load('src/main/plugins/packageInstall.ts', {
  fs,
  'fs/promises': fsp,
  path,
  './atomicSwap': atomic,
  './packageSpec': spec,
  './binaries': binaries
})
const sources = load('src/main/plugins/skillSources.ts', { fs, path })

function fixture() {
  const root = path.resolve(__dirname, 'fixtures', 'sample-package')
  const manifest = JSON.parse(
    fs.readFileSync(path.join(root, '.nova-plugin', 'plugin.json'), 'utf-8')
  )
  return { root, manifest }
}

test('包级安装：两个技能落盘、MCP server 写入账号配置', async () => {
  const { root, manifest } = fixture()
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-pkg-install-'))
  const skillsDir = path.join(work, 'skills')
  const configFile = path.join(work, 'config', 'plugin-config.json')
  fs.mkdirSync(skillsDir, { recursive: true })
  fs.mkdirSync(path.dirname(configFile), { recursive: true })
  const merged = []
  try {
    const outcome = await pkg.installPackageComponents({
      packageRoot: root,
      manifest,
      skillsDir,
      mergeMcpServers: async (servers) => {
        merged.push(servers)
        fs.writeFileSync(configFile, JSON.stringify({ servers }, null, 2))
      }
    })
    assert.equal(outcome.ok, true)
    assert.deepEqual(outcome.skills, ['alpha', 'beta'])
    assert.deepEqual(outcome.mcpServers, ['sample-tools'])

    assert.equal(fs.existsSync(path.join(skillsDir, 'alpha', 'SKILL.md')), true)
    assert.equal(fs.existsSync(path.join(skillsDir, 'beta', 'SKILL.md')), true)
    assert.equal(merged.length, 1)

    // MCP 分发到配置后可直接被 MCP 管理器读取（同一份 { servers } 结构）。
    const config = JSON.parse(fs.readFileSync(configFile, 'utf-8'))
    assert.deepEqual(config.servers['sample-tools'].args, ['-y', 'sample-tools-mcp'])
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('非法清单直接失败（缺 license），不落任何技能', async () => {
  const { root, manifest } = fixture()
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-pkg-install-'))
  const skillsDir = path.join(work, 'skills')
  fs.mkdirSync(skillsDir, { recursive: true })
  try {
    const outcome = await pkg.installPackageComponents({
      packageRoot: root,
      manifest: { ...manifest, license: '' },
      skillsDir,
      mergeMcpServers: async () => undefined
    })
    assert.equal(outcome.ok, false)
    assert.ok(outcome.error.includes('license'))
    assert.equal(fs.readdirSync(skillsDir).length, 0)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('包级布局原地安装：skills/ 不复制，扫描根能直接发现两个技能', async () => {
  const { root, manifest } = fixture()
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-pkg-install-'))
  const tenantRoot = path.join(work, 'plugins', '2', 'device')
  const packageRoot = path.join(tenantRoot, 'acme', 'sample', '1.0.0')
  try {
    fs.cpSync(root, packageRoot, { recursive: true })
    const outcome = await pkg.installPackageComponents({
      packageRoot,
      manifest,
      mergeMcpServers: async () => undefined
    })
    assert.equal(outcome.ok, true)
    assert.deepEqual(outcome.skills, ['alpha', 'beta'])

    // 技能保持原位：扫描根（tenantRoot → publisher/name/version/skills）能发现两个技能。
    const roots = sources.listPluginSkillRoots(tenantRoot)
    assert.ok(roots.includes(path.join(packageRoot, 'skills')))
    assert.equal(fs.existsSync(path.join(packageRoot, 'skills', 'alpha', 'SKILL.md')), true)
    assert.equal(fs.existsSync(path.join(packageRoot, 'skills', 'beta', 'SKILL.md')), true)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('清单里的越界路径被拒绝（不读包外文件）', async () => {
  const { root, manifest } = fixture()
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-pkg-install-'))
  const skillsDir = path.join(work, 'skills')
  fs.mkdirSync(skillsDir, { recursive: true })
  try {
    const outcome = await pkg.installPackageComponents({
      packageRoot: root,
      manifest: { ...manifest, skills: [{ name: 'evil', path: '../outside' }] },
      skillsDir,
      mergeMcpServers: async () => undefined
    })
    assert.equal(outcome.ok, false)
    assert.ok(outcome.error.includes('skills[0].path') || outcome.error.includes('越界'))
    assert.equal(fs.existsSync(path.join(skillsDir, 'evil')), false)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
})
