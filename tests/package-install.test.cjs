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

function fixture() {
  const root = path.resolve(__dirname, 'fixtures', 'sample-package')
  const manifest = JSON.parse(
    fs.readFileSync(path.join(root, '.nova-plugin', 'plugin.json'), 'utf-8')
  )
  return { root, manifest }
}

test('包级安装：两个技能落盘、MCP server 交给合并回调', async () => {
  const { root, manifest } = fixture()
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-pkg-install-'))
  const skillsDir = path.join(work, 'skills')
  fs.mkdirSync(skillsDir, { recursive: true })
  const merged = []
  try {
    const outcome = await pkg.installPackageComponents({
      packageRoot: root,
      manifest,
      skillsDir,
      mergeMcpServers: async (servers) => {
        merged.push(servers)
      }
    })
    assert.equal(outcome.ok, true)
    assert.deepEqual(outcome.skills, ['alpha', 'beta'])
    assert.deepEqual(outcome.mcpServers, ['sample-tools'])

    assert.equal(fs.existsSync(path.join(skillsDir, 'alpha', 'SKILL.md')), true)
    assert.equal(fs.existsSync(path.join(skillsDir, 'beta', 'SKILL.md')), true)
    assert.equal(merged.length, 1)
    assert.deepEqual(merged[0]['sample-tools'].args, ['-y', 'sample-tools-mcp'])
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
