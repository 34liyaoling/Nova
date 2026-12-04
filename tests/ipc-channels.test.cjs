'use strict'
/**
 * IPC 通道契约守卫。
 *
 * <p>背景：通道名原先散在三处 —— `main/ipc/channels.ts` 47 条、`updaterHandlers` 里
 * 一份 9 条、preload 里约 110 个裸字面量。两边写错一个字母时编译期完全无感，
 * 运行期表现是 `invoke` 永不 resolve（按钮点了没反应、加载态永远转）。
 * 现在统一到 `src/shared/ipcChannels.ts`，这组用例负责不让它重新散开。</p>
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = process.cwd()
const TABLE = 'src/shared/ipcChannels.ts'

/** `node:fs` 这类内置模块 id 形似通道名，必须排除。 */
const BUILTIN = new Set([
  'node:crypto', 'node:fs', 'node:path', 'node:url', 'node:zlib', 'node:os',
  'node:util', 'node:events', 'node:stream', 'node:readline', 'node:http',
  'node:https', 'node:net', 'node:tls', 'node:child_process'
])

function walkTs(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkTs(full))
    else if (entry.name.endsWith('.ts')) out.push(full)
  }
  return out
}

const rel = (p) => path.relative(root, p).split(path.sep).join('/')

function readTable() {
  const text = fs.readFileSync(path.join(root, TABLE), 'utf8')
  const cut = text.indexOf('export const UPDATE_CHANNELS')
  const parse = (chunk) => {
    const map = {}
    for (const m of chunk.matchAll(/^\s*([A-Z0-9_]+):\s*'([^']+)'/gm)) map[m[1]] = m[2]
    return map
  }
  return { ipc: parse(text.slice(0, cut)), update: parse(text.slice(cut)) }
}

test('表外不得出现裸通道字面量（主进程 + preload）', () => {
  const files = [...walkTs(path.join(root, 'src/main')), ...walkTs(path.join(root, 'src/preload'))]
  const offenders = []
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8')
    for (const m of text.matchAll(/'([a-z][a-z0-9-]*:[a-z][a-z0-9-]*)'/g)) {
      if (BUILTIN.has(m[1])) continue
      offenders.push(`${rel(file)} → '${m[1]}'`)
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `通道名必须从 src/shared/ipcChannels.ts 取，不要写字面量：\n${offenders.join('\n')}`
  )
})

test('表内不得同名值（一个频道只能有一个名字）', () => {
  const { ipc, update } = readTable()
  const seen = new Map()
  const dups = []
  for (const [key, value] of [...Object.entries(ipc), ...Object.entries(update)]) {
    if (seen.has(value)) dups.push(`${value}: ${seen.get(value)} / ${key}`)
    else seen.set(value, key)
  }
  assert.deepEqual(dups, [], `同一频道被登记成两个键，改名时会漏掉一半：\n${dups.join('\n')}`)
})

test('表内不得有死条目（每条都必须真的被引用）', () => {
  const { ipc, update } = readTable()
  const sources = [...walkTs(path.join(root, 'src'))]
    .filter((f) => rel(f) !== TABLE)
    .map((f) => fs.readFileSync(f, 'utf8'))
  const dead = []
  for (const key of Object.keys(ipc)) {
    if (!sources.some((s) => s.includes(`IPC_CHANNELS.${key}`))) dead.push(`IPC_CHANNELS.${key}`)
  }
  for (const key of Object.keys(update)) {
    if (!sources.some((s) => s.includes(`UPDATE_CHANNELS.${key}`))) dead.push(`UPDATE_CHANNELS.${key}`)
  }
  assert.deepEqual(dead, [], `这些条目没有任何调用方，多半是改名后的残留：\n${dead.join('\n')}`)
})

test('preload 暴露的通道必须都在表内', () => {
  // preload 是唯一的安全边界：它引用的每个通道都必须在契约表里有一席之地。
  const { ipc, update } = readTable()
  const values = new Set([...Object.values(ipc), ...Object.values(update)])
  const preload = fs.readFileSync(path.join(root, 'src/preload/index.ts'), 'utf8')
  const used = new Set()
  for (const m of preload.matchAll(/(?:IPC_CHANNELS|UPDATE_CHANNELS)\.([A-Z0-9_]+)/g)) {
    used.add(m[1])
  }
  const missing = [...used].filter((key) => !(key in ipc) && !(key in update))
  assert.deepEqual(missing, [], `preload 用了表里没有的键：${missing.join(', ')}`)
  assert.ok(values.size > 100, '契约表条目数异常（预期 100+），检查是否被误删')
})

/**
 * 注册集与调用集必须相等。
 *
 * <p>这条才是真正会咬人的：主进程注册了但 preload 没人调 → 死代码；preload 调了但
 * 主进程没注册 → `invoke` 永不 resolve，界面表现是「点了没反应 / 加载态一直转」，
 * 而且编译期毫无提示。两者都靠字符串对齐，只有集合相等能证明它没错位。</p>
 */
test('主进程 handle 的通道集合 == preload invoke 的通道集合', () => {
  const handled = new Set()
  for (const file of walkTs(path.join(root, 'src/main'))) {
    const text = fs.readFileSync(file, 'utf8')
    for (const m of text.matchAll(/ipcMain\.handle\(\s*IPC_CHANNELS\.([A-Z0-9_]+)/g)) {
      handled.add(m[1])
    }
  }
  const preload = fs.readFileSync(path.join(root, 'src/preload/index.ts'), 'utf8')
  const invoked = new Set()
  for (const m of preload.matchAll(/ipcRenderer\.invoke\(\s*IPC_CHANNELS\.([A-Z0-9_]+)/g)) {
    invoked.add(m[1])
  }

  assert.ok(handled.size > 50, `主进程注册数异常偏少：${handled.size}`)
  const neverInvoked = [...handled].filter((k) => !invoked.has(k)).sort()
  const neverRegistered = [...invoked].filter((k) => !handled.has(k)).sort()
  assert.deepEqual(neverInvoked, [], `注册了但渲染层从不调用：${neverInvoked.join(', ')}`)
  assert.deepEqual(neverRegistered, [], `渲染层调用了但主进程没注册：${neverRegistered.join(', ')}`)
})
