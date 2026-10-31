'use strict'
/**
 * 按平台二进制（P5）单测：选源、逐源回退、sha256、全局缓存复用、指针与 LRU。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const binaries = load('src/main/plugins/binaries.ts', {
  crypto,
  fs,
  'fs/promises': fsp,
  path
})

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function makeBin(bytes, extra = {}) {
  return {
    platform: 'win32',
    arch: 'x64',
    url: 'https://example.com/tool',
    sha256: sha256(bytes),
    dest: 'bin/tool.exe',
    ...extra
  }
}

test('按平台/架构筛选二进制', () => {
  const list = [
    { platform: 'win32', arch: 'x64', url: 'https://a', sha256: 'a'.repeat(64), dest: 'bin/a' },
    { platform: 'darwin', arch: 'arm64', url: 'https://b', sha256: 'b'.repeat(64), dest: 'bin/b' }
  ]
  assert.deepEqual(binaries.selectBinaries(list, 'win32', 'x64').map((b) => b.dest), ['bin/a'])
  assert.deepEqual(binaries.selectBinaries(list, 'linux', 'x64'), [])
  assert.deepEqual(binaries.selectBinaries(undefined, 'win32', 'x64'), [])
})

test('下载校验通过后落内容寻址缓存；同缓存目录二次调用不再下载（跨账号共享）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-bin-'))
  const cache = path.join(dir, 'cache')
  const bytes = Buffer.from('fake-binary-bytes')
  let calls = 0
  const bin = makeBin(bytes)
  try {
    const deps = {
      fetchImpl: async () => {
        calls++
        return new Response(bytes)
      }
    }
    const first = await binaries.ensureBinary(bin, cache, deps)
    assert.equal(first.ok, true)
    assert.equal(first.path, path.join(cache, bin.sha256, 'tool.exe'))
    assert.equal(fs.readFileSync(first.path, 'utf-8'), 'fake-binary-bytes')

    const second = await binaries.ensureBinary(bin, cache, deps)
    assert.equal(second.ok, true)
    assert.equal(calls, 1, '已缓存时不应重复下载')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('主源失败时按 mirrors 回退', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-bin-'))
  const cache = path.join(dir, 'cache')
  const bytes = Buffer.from('mirror-bytes')
  const bin = makeBin(bytes, { mirrors: ['https://mirror.example.com/tool'] })
  try {
    const fetchImpl = async (url) => {
      if (String(url).includes('mirror')) return new Response(bytes)
      return new Response('boom', { status: 500 })
    }
    const result = await binaries.ensureBinary(bin, cache, { fetchImpl })
    assert.equal(result.ok, true)
    assert.equal(fs.readFileSync(result.path, 'utf-8'), 'mirror-bytes')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('sha256 或大小不符时整体失败且不落缓存', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-bin-'))
  const cache = path.join(dir, 'cache')
  const good = Buffer.from('good')
  const bin = makeBin(good)
  try {
    const wrongSha = await binaries.ensureBinary(bin, cache, {
      fetchImpl: async () => new Response(Buffer.from('tampered'))
    })
    assert.equal(wrongSha.ok, false)
    assert.ok(wrongSha.error.includes('sha256'))

    const wrongSize = await binaries.ensureBinary(
      { ...bin, size: good.length + 1 },
      cache,
      { fetchImpl: async () => new Response(good) }
    )
    assert.equal(wrongSize.ok, false)
    assert.ok(wrongSize.error.includes('大小不符'))
    assert.equal(fs.existsSync(path.join(cache, bin.sha256, 'tool.exe')), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('包内只写指针（JSON：缓存路径 + 指纹 + 平台）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-bin-'))
  try {
    const bin = makeBin(Buffer.from('bytes'))
    await binaries.writeBinaryPointer(dir, bin, path.join(dir, 'cache-file'))
    const pointer = JSON.parse(fs.readFileSync(path.join(dir, 'bin/tool.exe'), 'utf-8'))
    assert.equal(pointer.sha256, bin.sha256)
    assert.equal(pointer.platform, 'win32')
    assert.equal(pointer.arch, 'x64')
    assert.equal(pointer.path, path.join(dir, 'cache-file'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('LRU 清理保留最近使用的份数，keep 中的永远保留', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-bin-'))
  const cache = path.join(dir, 'cache')
  try {
    const a = Buffer.from('a')
    const b = Buffer.from('b')
    const c = Buffer.from('c')
    const binA = makeBin(a, { dest: 'bin/a' })
    const binB = makeBin(b, { dest: 'bin/b' })
    const binC = makeBin(c, { dest: 'bin/c' })
    let clock = 1000
    const fetchImpl = async (url) => new Response(Buffer.from(url.endsWith('a') ? a : url.endsWith('b') ? b : c))

    await binaries.ensureBinary(binA, cache, { fetchImpl: () => fetchImpl('x/a'), now: () => (clock += 1000) })
    await binaries.ensureBinary(binB, cache, { fetchImpl: () => fetchImpl('x/b'), now: () => (clock += 1000) })
    await binaries.ensureBinary(binC, cache, { fetchImpl: () => fetchImpl('x/c'), now: () => (clock += 1000) })

    const removed = await binaries.pruneBinaryCache(cache, {
      maxEntries: 1,
      keep: [binA.sha256]
    })
    assert.deepEqual(removed, [binB.sha256])
    assert.equal(fs.existsSync(path.join(cache, binA.sha256)), true)
    assert.equal(fs.existsSync(path.join(cache, binB.sha256)), false)
    assert.equal(fs.existsSync(path.join(cache, binC.sha256)), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
