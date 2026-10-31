'use strict'
/**
 * 插件包规范校验单测 + `market:validate` CLI 退出码。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { load } = require('./helpers/load-ts.cjs')

const spec = load('src/main/plugins/packageSpec.ts', { 'node:path': path })

const base = {
  schemaVersion: 1,
  id: 'acme.package',
  name: 'acme-package',
  publisher: 'acme',
  version: '1.2.3',
  license: 'MIT',
  skills: [{ name: 'alpha', path: 'skills/alpha' }]
}

test('合法包清单通过校验', () => {
  assert.deepEqual(spec.validatePackageManifest(base).issues, [])
})

test('必填字段缺失时逐项指出字段', () => {
  const issues = spec.validatePackageManifest({ schemaVersion: 1 }).issues
  const fields = issues.map((i) => i.field)
  for (const field of ['id', 'name', 'publisher', 'version', 'license', 'skills|mcp']) {
    assert.ok(fields.includes(field), `缺少 ${field} 的报错`)
  }
})

test('license 必填且非法值被拒', () => {
  assert.ok(spec.validatePackageManifest({ ...base, license: '' }).issues.some((i) => i.field === 'license'))
  assert.ok(
    spec.validatePackageManifest({ ...base, license: '!!' }).issues.some((i) => i.field === 'license')
  )
})

test('包内路径禁止 .. 与绝对路径', () => {
  assert.equal(spec.isSafePackagePath('skills/alpha'), true)
  assert.equal(spec.isSafePackagePath('../evil'), false)
  assert.equal(spec.isSafePackagePath('/abs/path'), false)
  assert.equal(spec.isSafePackagePath('C:\\abs'), false)
  assert.equal(spec.isSafePackagePath('a/../b'), false)

  const issues = spec.validatePackageManifest({
    ...base,
    skills: [{ name: 'alpha', path: '../escape' }],
    mcp: [{ name: 'x', path: '/etc/passwd' }]
  }).issues
  assert.ok(issues.some((i) => i.field === 'skills[0].path'))
  assert.ok(issues.some((i) => i.field === 'mcp[0].path'))
})

test('binaries：https、sha256、platform/arch 与去重', () => {
  const bin = {
    platform: 'win32',
    arch: 'x64',
    url: 'https://example.com/tool.zip',
    sha256: 'a'.repeat(64),
    dest: 'bin/tool.exe'
  }
  assert.deepEqual(spec.validatePackageManifest({ ...base, binaries: [bin] }).issues, [])

  const issues = spec.validatePackageManifest({
    ...base,
    binaries: [
      { ...bin, url: 'http://insecure.example.com/tool.zip' },
      { ...bin, sha256: 'xyz' },
      { ...bin, arch: 'x86' },
      { ...bin, dest: '../escape' },
      bin,
      bin
    ]
  }).issues
  assert.ok(issues.some((i) => i.field === 'binaries[0].url'))
  assert.ok(issues.some((i) => i.field === 'binaries[1].sha256'))
  assert.ok(issues.some((i) => i.field === 'binaries[2].arch'))
  assert.ok(issues.some((i) => i.field === 'binaries[3].dest'))
  assert.ok(issues.some((i) => i.field === 'binaries[5]' && i.message.includes('重复')))

  // 镜像同样必须 https（逐源回退时不能降级到明文源）。
  assert.ok(
    spec
      .validatePackageManifest({
        ...base,
        binaries: [{ ...bin, mirrors: ['http://mirror.example.com/tool.zip'] }]
      })
      .issues.some((i) => i.field === 'binaries[0].mirrors[0]')
  )
})

test('author / keywords / privacy 字段校验', () => {
  assert.deepEqual(
    spec.validatePackageManifest({
      ...base,
      author: 'Nova Samples',
      keywords: ['sample', 'validation'],
      interface: { privacy: ['不上传数据'] }
    }).issues,
    []
  )
  assert.ok(
    spec.validatePackageManifest({ ...base, author: 'x'.repeat(65) }).issues.some(
      (i) => i.field === 'author'
    )
  )
  assert.ok(
    spec.validatePackageManifest({ ...base, keywords: new Array(9).fill('k') }).issues.some(
      (i) => i.field === 'keywords'
    )
  )
  assert.ok(
    spec.validatePackageManifest({
      ...base,
      interface: { privacy: new Array(5).fill('p') }
    }).issues.some((i) => i.field === 'interface.privacy')
  )
})

test('i18n 字段与 interface 截图数量受限', () => {
  assert.equal(
    spec.validatePackageManifest({ ...base, description: 'ok' }).ok,
    true
  )
  assert.ok(
    spec.validatePackageManifest({ ...base, description: { 'zh-CN': '' } }).issues.some(
      (i) => i.field === 'description'
    )
  )
  const shots = Array.from({ length: 7 }, (_, i) => `shots/${i}.png`)
  assert.ok(
    spec.validatePackageManifest({ ...base, interface: { screenshots: shots } }).issues.some(
      (i) => i.field === 'interface.screenshots'
    )
  )
})

test('批量校验：id 必须唯一', () => {
  const results = spec.validatePackageSet([
    { file: 'a', manifest: { ...base, id: 'same.id' } },
    { file: 'b', manifest: { ...base, id: 'same.id' } }
  ])
  assert.equal(results.length, 2)
  for (const result of results) {
    assert.ok(result.issues.some((i) => i.field === 'id' && i.message.includes('重复')))
  }
})

test('CLI：样例包通过，坏包非 0 退出并指出字段', () => {
  const root = path.resolve(__dirname, '..')
  const ok = spawnSync(process.execPath, ['scripts/market-validate.mjs', 'tests/fixtures/sample-package'], {
    cwd: root,
    encoding: 'utf-8'
  })
  assert.equal(ok.status, 0, ok.stderr)
  assert.ok(ok.stdout.includes('✔'))

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-bad-pkg-'))
  try {
    fs.mkdirSync(path.join(dir, '.nova-plugin'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, '.nova-plugin', 'plugin.json'),
      JSON.stringify({ ...base, license: '' })
    )
    const bad = spawnSync(process.execPath, ['scripts/market-validate.mjs', dir], {
      cwd: root,
      encoding: 'utf-8'
    })
    assert.equal(bad.status, 1)
    assert.ok(bad.stderr.includes('license'), bad.stderr)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
