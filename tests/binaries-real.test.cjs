'use strict'
/**
 * 真实二进制通道 e2e（默认跳过，设 NOVA_NETWORK_TESTS=1 才跑）。
 *
 * 场景：ffmpeg 发行包 与 @napi-rs/canvas 平台原生模块包，二者均为上游 npm 上
 * 真实发布的可执行/原生产物。本测试验证下载 → 流式 sha256 → 全局内容寻址缓存
 * → 两账号共用同一份缓存 → 写指针。解包由插件自身负责，不在分发通道内。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const NETWORK = process.env.NOVA_NETWORK_TESTS === '1'

const binaries = load('src/main/plugins/binaries.ts', { crypto, fs, 'fs/promises': fsp, path })

const FFMPEG = {
  platform: 'win32',
  arch: 'x64',
  url: 'https://registry.npmjs.org/@ffmpeg-installer/win32-x64/-/win32-x64-4.1.0.tgz',
  sha256: '2aa313be3585994d710197bc4196f5fcbb6a1469be1013b24d200e45d773592f',
  size: 22202240,
  dest: 'bin/ffmpeg-package.tgz'
}

const CANVAS = {
  platform: 'win32',
  arch: 'x64',
  url: 'https://registry.npmjs.org/@napi-rs/canvas-win32-x64-msvc/-/canvas-win32-x64-msvc-1.1.0.tgz',
  sha256: '61a0a2c7c2da2a2fdebbf2305190bcf3ad9539de50762ece348844c63f46f93a',
  size: 15899905,
  dest: 'bin/canvas-native.tgz'
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-bin-real-'))
const cache = path.join(root, 'cache', 'bin')

test('ffmpeg 发行包：真实下载 + 指纹校验 + 内容寻址缓存', { skip: !NETWORK }, async () => {
  const result = await binaries.ensureBinary(FFMPEG, cache)
  assert.equal(result.ok, true, result.error)
  const bytes = fs.readFileSync(result.path)
  assert.equal(bytes.length, FFMPEG.size)
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), FFMPEG.sha256)
})

test('@napi-rs/canvas 平台原生包：真实下载 + 指纹校验', { skip: !NETWORK }, async () => {
  const result = await binaries.ensureBinary(CANVAS, cache)
  assert.equal(result.ok, true, result.error)
  assert.equal(fs.statSync(result.path).size, CANVAS.size)
})

test('两账号共用同一份缓存：第二次调用不再下载', { skip: !NETWORK }, async () => {
  let calls = 0
  const countingFetch = async (...args) => {
    calls++
    return fetch(...args)
  }
  // 清掉上一用例缓存的 canvas 目录，模拟「新账号首次安装」。
  await fsp.rm(path.join(cache, CANVAS.sha256), { recursive: true, force: true })

  const first = await binaries.ensureBinary(CANVAS, cache, { fetchImpl: countingFetch })
  assert.equal(first.ok, true, first.error)
  assert.equal(calls, 1)

  // 另一账号（同一全局缓存目录）再次安装：直接命中，不再下载。
  const second = await binaries.ensureBinary(CANVAS, cache, { fetchImpl: countingFetch })
  assert.equal(second.ok, true, second.error)
  assert.equal(calls, 1)
  assert.equal(second.path, first.path)
})

test('指针只记录缓存路径与指纹（不复制字节）', { skip: !NETWORK }, async () => {
  const pkgDir = path.join(root, 'package')
  const cached = await binaries.ensureBinary(FFMPEG, cache)
  await binaries.writeBinaryPointer(pkgDir, FFMPEG, cached.path)
  const pointerFile = path.join(pkgDir, FFMPEG.dest)
  const pointer = JSON.parse(fs.readFileSync(pointerFile, 'utf-8'))
  assert.equal(pointer.sha256, FFMPEG.sha256)
  assert.equal(pointer.path, cached.path)
  assert.ok(fs.statSync(pointerFile).size < 512, '指针必须是几十字节的 JSON，不是二进制本体')
})

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true })
})
