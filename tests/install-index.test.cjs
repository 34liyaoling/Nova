'use strict'
/**
 * 本机安装索引单测（C4：DB 权威、本机索引非权威）。
 *
 * 覆盖：读写容错、安装记录覆盖、卸载删除、按 DB 修剪本地多出的条目与版本号。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const idx = load('src/main/plugins/installIndex.ts', {
  fs,
  'fs/promises': fsp,
  path
})

function makeFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-install-index-'))
  return { dir, file: path.join(dir, 'installed-plugins.json') }
}

test('文件缺失或损坏时返回空索引', async () => {
  const { dir, file } = makeFile()
  try {
    assert.deepEqual(await idx.readInstalledIndex(file), { version: 1, plugins: {} })
    fs.writeFileSync(file, 'not-json')
    assert.deepEqual(await idx.readInstalledIndex(file), { version: 1, plugins: {} })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('记录安装覆盖同 pluginId 的旧条目，并落盘可读', async () => {
  const { dir, file } = makeFile()
  try {
    await idx.recordInstalled(file, {
      pluginId: 'skill.docx',
      name: 'docx',
      kind: 'skill',
      version: '1.0.0',
      installedAt: '2026-01-01T00:00:00.000Z',
      source: 'market'
    })
    await idx.recordInstalled(file, {
      pluginId: 'skill.docx',
      name: 'docx',
      kind: 'skill',
      version: '2.0.0',
      installedAt: '2026-02-01T00:00:00.000Z',
      source: 'market'
    })
    const index = await idx.readInstalledIndex(file)
    assert.equal(index.plugins['skill.docx'].version, '2.0.0')
    assert.equal(Object.keys(index.plugins).length, 1)

    await idx.forgetInstalled(file, 'skill.docx')
    assert.deepEqual((await idx.readInstalledIndex(file)).plugins, {})
    // 删不存在的条目：静默成功，不写盘也不报错。
    await idx.forgetInstalled(file, 'skill.docx')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('按 DB 修剪：DB 没有的删掉，版本以 DB 为准；不写盘时保持原样', async () => {
  const { dir, file } = makeFile()
  try {
    await idx.recordInstalled(file, {
      pluginId: 'skill.docx',
      name: 'docx',
      kind: 'skill',
      version: '1.0.0',
      installedAt: '2026-01-01T00:00:00.000Z',
      source: 'market'
    })
    await idx.recordInstalled(file, {
      pluginId: 'mcp.qqbot',
      name: 'qqbot',
      kind: 'mcp',
      version: '0.1.0',
      installedAt: '2026-01-01T00:00:00.000Z',
      source: 'market'
    })

    const result = await idx.syncInstalledWithDb(file, [{ pluginId: 'skill.docx', version: '2.0.0' }])
    assert.deepEqual(result.removed, ['mcp.qqbot'])
    assert.deepEqual(result.updated, ['skill.docx'])

    const index = await idx.readInstalledIndex(file)
    assert.deepEqual(Object.keys(index.plugins), ['skill.docx'])
    assert.equal(index.plugins['skill.docx'].version, '2.0.0')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('找出本地有、DB 没有的条目（跨设备清理用）', async () => {
  const { dir, file } = makeFile()
  try {
    await idx.recordInstalled(file, {
      pluginId: 'skill.docx',
      name: 'docx',
      kind: 'skill',
      version: '1.0.0',
      installedAt: '2026-01-01T00:00:00.000Z',
      source: 'market'
    })
    const index = await idx.readInstalledIndex(file)
    const extra = idx.selectEntriesNotInDb(index, ['skill.docx'])
    assert.deepEqual(extra, [])

    const removed = idx.selectEntriesNotInDb(index, [])
    assert.equal(removed.length, 1)
    assert.equal(removed[0].pluginId, 'skill.docx')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('DB 与本地一致时不产生写操作（removed/updated 为空）', async () => {
  const { dir, file } = makeFile()
  try {
    await idx.recordInstalled(file, {
      pluginId: 'agent.debugger',
      name: 'debugger',
      kind: 'agent',
      version: '1.0.0',
      installedAt: '2026-01-01T00:00:00.000Z',
      source: 'market'
    })
    const before = fs.readFileSync(file, 'utf-8')
    const result = await idx.syncInstalledWithDb(file, [
      { pluginId: 'agent.debugger', version: '1.0.0' }
    ])
    assert.deepEqual(result.removed, [])
    assert.deepEqual(result.updated, [])
    assert.equal(fs.readFileSync(file, 'utf-8'), before)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
