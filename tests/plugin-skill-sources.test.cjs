'use strict'
/**
 * 技能来源与优先级单测（Q5：项目 > 市场安装 > 全局手工）。
 *
 * 覆盖：
 *  1. 平铺与包级两种市场布局都能被枚举；
 *  2. 技能根按优先级从低到高排列；
 *  3. 同名去重时高优先级覆盖低优先级。
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const sources = load('src/main/plugins/skillSources.ts', {
  fs,
  path
})

function makePluginRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-plugin-root-'))
  // 平铺布局：<root>/skills/<name>/SKILL.md
  fs.mkdirSync(path.join(root, 'skills', 'alpha'), { recursive: true })
  fs.writeFileSync(path.join(root, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n')
  // 包级布局：<root>/<publisher>/<name>/<version>/skills/<name>/SKILL.md
  fs.mkdirSync(path.join(root, 'acme', 'beta', '1.0.0', 'skills', 'gamma'), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'acme', 'beta', '1.0.0', 'skills', 'gamma', 'SKILL.md'),
    '---\nname: gamma\n---\n'
  )
  return root
}

test('枚举平铺与包级两种市场技能目录', () => {
  const root = makePluginRoot()
  try {
    const roots = sources.listPluginSkillRoots(root)
    assert.deepEqual(roots, [
      path.join(root, 'skills'),
      path.join(root, 'acme', 'beta', '1.0.0', 'skills')
    ])
    assert.deepEqual(sources.listPluginSkillRoots(path.join(root, 'missing')), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('技能根按优先级从低到高排列：全局 → 旧市场 → 新市场 → 项目', () => {
  const roots = sources.buildSkillRoots({
    globalRoot: 'G',
    legacyPluginRoots: ['L'],
    pluginRoots: ['M1', 'M2'],
    projectRoot: 'P'
  })
  assert.deepEqual(
    roots.map((r) => [r.scope, r.dir]),
    [
      ['global', 'G'],
      ['global', 'L'],
      ['global', 'M1'],
      ['global', 'M2'],
      ['local', 'P']
    ]
  )
})

test('未登录（无租户）时不引入任何市场根', () => {
  const roots = sources.buildSkillRoots({ globalRoot: 'G', projectRoot: 'P' })
  assert.deepEqual(
    roots.map((r) => [r.scope, r.dir]),
    [
      ['global', 'G'],
      ['local', 'P']
    ]
  )
  assert.deepEqual(sources.buildSkillRoots({ globalRoot: 'G', projectRoot: '  ' }).map((r) => r.dir), ['G'])
})

test('同名技能：项目级覆盖市场，市场覆盖全局手工', () => {
  const items = [
    { name: 'same', dir: 'global', scope: 'global' },
    { name: 'same', dir: 'legacy-market', scope: 'global' },
    { name: 'same', dir: 'market', scope: 'global' },
    { name: 'same', dir: 'project', scope: 'local' }
  ]
  const deduped = sources.dedupeByPriority(items)
  assert.deepEqual(deduped, [{ name: 'same', dir: 'project', scope: 'local' }])
})
