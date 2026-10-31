'use strict'
/**
 * 目录原子替换单测（P2b）：升级失败必须能回到上一版。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const swap = load('src/main/plugins/atomicSwap.ts', {
  fs,
  'fs/promises': fsp,
  path
})

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nova-atomic-swap-'))
}

test('替换成功后保留上一版为隐藏的 .previous', async () => {
  const base = tempDir()
  try {
    const target = path.join(base, 'skill')
    const temp = path.join(base, '.skill.tmp')
    fs.mkdirSync(target, { recursive: true })
    fs.writeFileSync(path.join(target, 'SKILL.md'), 'v1')
    fs.mkdirSync(temp, { recursive: true })
    fs.writeFileSync(path.join(temp, 'SKILL.md'), 'v2')

    await swap.swapDirectory(temp, target)

    assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf-8'), 'v2')
    assert.equal(fs.readFileSync(swap.previousPath(target) + '/SKILL.md', 'utf-8'), 'v1')
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('替换失败时原目录保持可用（临时目录不存在 → rename 抛错）', async () => {
  const base = tempDir()
  try {
    const target = path.join(base, 'skill')
    fs.mkdirSync(target, { recursive: true })
    fs.writeFileSync(path.join(target, 'SKILL.md'), 'v1')
    const missingTemp = path.join(base, '.missing.tmp')

    await assert.rejects(() => swap.swapDirectory(missingTemp, target))
    assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf-8'), 'v1')
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test('目标丢失但存在 .previous 时自动恢复上一版；没有副本则不动作', async () => {
  const base = tempDir()
  try {
    const target = path.join(base, 'skill')
    fs.mkdirSync(swap.previousPath(target), { recursive: true })
    fs.writeFileSync(path.join(swap.previousPath(target), 'SKILL.md'), 'v1')

    assert.equal(await swap.restorePrevious(target), true)
    assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf-8'), 'v1')

    const other = path.join(base, 'other')
    assert.equal(await swap.restorePrevious(other), false)
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})
