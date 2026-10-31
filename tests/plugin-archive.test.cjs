'use strict'
/**
 * 技能归档抽取的回归测试。
 *
 * 覆盖三件事：
 *  1. GitHub 归档根目录带 commit（`repo-<sha>/skills/docx/...`）时仍能定位子目录；
 *  2. 只抽取目标子目录，归档里其它技能不会被一起写出；
 *  3. `..` 片段不会把文件写到目标目录之外。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const AdmZip = require('adm-zip')
const { load } = require('./helpers/load-ts.cjs')

const { extractSubdir } = load('src/main/plugins/archive.ts', {
  // load-ts 不做 esModuleInterop：这里显式提供 default 导出形状，
  // 与 Vite/Rollup 打包时的 interop 结果保持一致。
  'adm-zip': { __esModule: true, default: AdmZip },
  fs: require('node:fs'),
  path: require('node:path')
})

function makeArchive(dir, entries) {
  const zip = new AdmZip()
  for (const [name, content] of Object.entries(entries)) {
    zip.addFile(name, Buffer.from(content))
  }
  const file = path.join(dir, 'archive.zip')
  zip.writeZip(file)
  return file
}

test('按 /skills/<name>/ 定位并只抽取该子目录', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-archive-'))
  try {
    const archive = makeArchive(dir, {
      'repo-dbd4588/skills/docx/SKILL.md': '# docx',
      'repo-dbd4588/skills/docx/scripts/a.py': 'print(1)',
      'repo-dbd4588/skills/xlsx/SKILL.md': '# xlsx'
    })
    const target = path.join(dir, 'out')
    fs.mkdirSync(target, { recursive: true })

    const written = extractSubdir(archive, 'skills/docx', target)

    assert.equal(written, 2)
    assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf-8'), '# docx')
    assert.equal(fs.readFileSync(path.join(target, 'scripts', 'a.py'), 'utf-8'), 'print(1)')
    assert.equal(fs.existsSync(path.join(target, 'xlsx')), false, '不应带出其它技能')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('不存在的子目录返回 0，不抛异常', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-archive-'))
  try {
    const archive = makeArchive(dir, { 'repo-x/skills/docx/SKILL.md': '# docx' })
    const target = path.join(dir, 'out')
    fs.mkdirSync(target, { recursive: true })
    assert.equal(extractSubdir(archive, 'skills/nope', target), 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('含 .. 的条目被跳过，不会写出目标目录', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-archive-'))
  try {
    const archive = makeArchive(dir, {
      'repo-x/skills/docx/SKILL.md': '# docx',
      'repo-x/skills/docx/../../evil.txt': 'pwned'
    })
    const target = path.join(dir, 'out')
    fs.mkdirSync(target, { recursive: true })

    const written = extractSubdir(archive, 'skills/docx', target)

    assert.equal(written, 1)
    assert.equal(fs.existsSync(path.join(target, 'SKILL.md')), true)
    assert.equal(fs.existsSync(path.join(dir, 'evil.txt')), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('子目录为空时整仓安装：去掉归档自带根目录', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-archive-'))
  try {
    const archive = makeArchive(dir, {
      'repo-abc/SKILL.md': '# whole',
      'repo-abc/references/a.md': 'ref',
      'repo-abc/../evil.txt': 'pwned'
    })
    const target = path.join(dir, 'out')
    fs.mkdirSync(target, { recursive: true })

    const written = extractSubdir(archive, '', target)

    assert.equal(written, 2)
    assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf-8'), '# whole')
    assert.equal(fs.existsSync(path.join(target, 'references', 'a.md')), true)
    assert.equal(fs.existsSync(path.join(dir, 'evil.txt')), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
