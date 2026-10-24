'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const { GitSnapshotStore } = load('src/main/git/gitSnapshotStore.ts', {
  'node:child_process': require('node:child_process'),
  'node:crypto': require('node:crypto'),
  'node:fs': require('node:fs'),
  'node:path': require('node:path')
})

function workspace() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-git-snap-'))
  const project = path.join(tmp, 'project')
  fs.mkdirSync(project, { recursive: true })
  fs.writeFileSync(path.join(project, '.gitignore'), 'dist/\n', 'utf-8')
  return { tmp, project, store: new GitSnapshotStore(path.join(tmp, 'snapshots')) }
}

const read = (p) => fs.readFileSync(p, 'utf-8')
const write = (p, v) => fs.writeFileSync(p, v, 'utf-8')

test('git 可用性与空提交：工作区没变时不产生新快照', async () => {
  const { tmp, project, store } = workspace()
  assert.equal(await store.available(), true, '本机应能跑 git')
  write(path.join(project, 'a.txt'), 'v1')

  const first = await store.commit(project, 'turn 1')
  assert.equal(first.changed, true)
  const again = await store.commit(project, 'turn 1 again')
  assert.equal(again.changed, false, '工作区没变化不应产生空提交')
  assert.equal(again.sha, first.sha)

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('回退把工作区整体带回：改的写回、新建的删除、删掉的重建', async () => {
  const { tmp, project, store } = workspace()
  write(path.join(project, 'a.txt'), 'v1')
  write(path.join(project, 'keep.txt'), 'keep')
  const first = await store.commit(project, 'turn 1')

  // 模拟 agent 通过 shell/文件工具做的事（不在逐个文件清单里也能覆盖）
  write(path.join(project, 'a.txt'), 'v2')
  write(path.join(project, 'created-by-tool.txt'), 'new')
  fs.rmSync(path.join(project, 'keep.txt'))
  const second = await store.commit(project, 'turn 2')
  assert.notEqual(second.sha, first.sha)
  assert.deepEqual(await store.status(project), [], '提交后工作区应干净')

  const restored = await store.restore(project, first.sha, false)
  assert.equal(restored.ok, true)
  assert.equal(restored.available, true)
  assert.equal(read(path.join(project, 'a.txt')), 'v1', '修改应写回')
  assert.equal(fs.existsSync(path.join(project, 'created-by-tool.txt')), false, '新建应删除')
  assert.equal(read(path.join(project, 'keep.txt')), 'keep', '删除应重建')

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('外部改动判冲突且不覆盖；force 才覆盖；未跟踪文件不丢', async () => {
  const { tmp, project, store } = workspace()
  write(path.join(project, 'a.txt'), 'v1')
  const first = await store.commit(project, 'turn 1')
  write(path.join(project, 'a.txt'), 'v2')
  await store.commit(project, 'turn 2')

  // 用户在编辑器里改了 a，又新建了一个未跟踪文件
  write(path.join(project, 'a.txt'), 'user-edit')
  write(path.join(project, 'mine.txt'), 'mine')

  const dirty = await store.status(project)
  assert.equal(dirty.length, 1)
  assert.match(dirty[0].path, /a\.txt$/)

  const blocked = await store.restore(project, first.sha, false)
  assert.equal(blocked.ok, false, '有未提交改动应拒绝')
  assert.equal(read(path.join(project, 'a.txt')), 'user-edit', '未确认前不得覆盖')
  assert.equal(fs.existsSync(path.join(project, 'mine.txt')), true, '拒绝时不得碰未跟踪文件')

  const forced = await store.restore(project, first.sha, true)
  assert.equal(forced.ok, true)
  assert.equal(read(path.join(project, 'a.txt')), 'v1', 'force 后才覆盖')
  assert.equal(fs.existsSync(path.join(project, 'mine.txt')), true, '未跟踪文件必须保留')

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('逐文件还原：只跳过被外部改过的文件，其余文件照常还原', async () => {
  const { tmp, project, store } = workspace()
  write(path.join(project, 'a.txt'), 'v1')
  write(path.join(project, 'b.txt'), 'b1')
  const first = await store.commit(project, 'turn 1')
  write(path.join(project, 'a.txt'), 'v2')
  write(path.join(project, 'b.txt'), 'b2')
  await store.commit(project, 'turn 2')

  // 用户在回退前手改了 b（a 没有被外部改动）
  write(path.join(project, 'b.txt'), 'user-edit')
  const res = await store.restore(project, first.sha, false)

  assert.equal(res.ok, false, '有冲突时如实上报')
  assert.deepEqual(
    res.conflicts.map((c) => c.path),
    ['b.txt'],
    '冲突只该包含被外部改过的那个文件，不能一条脏文件就拖累整轮'
  )
  assert.equal(read(path.join(project, 'a.txt')), 'v1', '没被外部改过的文件必须还原')
  assert.equal(read(path.join(project, 'b.txt')), 'user-edit', '冲突文件不得覆盖')

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('撤销回退口径：expectedSha 让「回退后没再改过」的文件可正向还原', async () => {
  const { tmp, project, store } = workspace()
  write(path.join(project, 'a.txt'), 'v1')
  const first = await store.commit(project, 'turn 1')
  write(path.join(project, 'a.txt'), 'v2')
  const second = await store.commit(project, 'turn 2')

  // 回退到 first：工作区变回 v1，HEAD 仍在 second（逐文件还原不动 HEAD）
  const back = await store.restore(project, first.sha, false)
  assert.equal(back.ok, true)
  assert.equal(read(path.join(project, 'a.txt')), 'v1')

  // 撤销回退：expect = first（回退后工作区应有的样子）→ 当前 v1 与之相符，允许写回 v2
  const forward = await store.restore(project, second.sha, false, first.sha)
  assert.equal(forward.ok, true, '回退后没再手改的文件不应被判冲突')
  assert.equal(read(path.join(project, 'a.txt')), 'v2', '撤销回退必须把文件改回来')

  // 反例：回退后用户又手改了文件，此时当前内容既不等于目标、也不等于期望 → 判冲突，不覆盖
  write(path.join(project, 'a.txt'), 'user-edit')
  const conflict = await store.restore(project, second.sha, false, first.sha)
  assert.equal(conflict.ok, false)
  assert.equal(read(path.join(project, 'a.txt')), 'user-edit', '回退后又被改过的文件不得覆盖')

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('numstatChanges 原样给出中文/空格路径与行数（created/modified/deleted）', async () => {
  const { tmp, project, store } = workspace()
  const dir = path.join(project, '中文 目录')
  fs.mkdirSync(dir, { recursive: true })
  write(path.join(dir, '文件.txt'), 'x\n')
  write(path.join(project, 'gone.txt'), 'g1\ng2\n')
  const first = await store.commit(project, 'turn 1')

  write(path.join(dir, '文件.txt'), 'x\ny\nz\n')
  fs.rmSync(path.join(project, 'gone.txt'))
  write(path.join(project, 'new.txt'), 'n\n')
  const second = await store.commit(project, 'turn 2')

  const changes = await store.numstatChanges(project, first.sha, second.sha)
  const byPath = Object.fromEntries(changes.map((c) => [c.path, c]))

  const cn = byPath['中文 目录/文件.txt']
  assert.ok(cn, '中文与空格路径必须原样出现，不能被 C 引号转义')
  assert.equal(cn.kind, 'modified')
  assert.equal(cn.additions, 2)
  assert.equal(cn.deletions, 0)

  assert.equal(byPath['gone.txt'].kind, 'deleted')
  assert.equal(byPath['gone.txt'].deletions, 2)
  assert.equal(byPath['new.txt'].kind, 'created')
  assert.equal(byPath['new.txt'].additions, 1)

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('numstatChanges 不丢二进制：删除/新增都给出文件事实，行数记 0', async () => {
  const { tmp, project, store } = workspace()
  const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00, 0xff])
  fs.writeFileSync(path.join(project, 'old.gif'), gif)
  const first = await store.commit(project, 'turn 1')

  fs.rmSync(path.join(project, 'old.gif'))
  fs.writeFileSync(path.join(project, 'new.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
  const second = await store.commit(project, 'turn 2')

  const changes = await store.numstatChanges(project, first.sha, second.sha)
  const byPath = Object.fromEntries(changes.map((c) => [c.path, c]))

  assert.ok(byPath['old.gif'], '二进制删除不能被跳过，否则整类文件的变更会凭空消失')
  assert.equal(byPath['old.gif'].kind, 'deleted')
  assert.equal(byPath['old.gif'].additions, 0)
  assert.equal(byPath['old.gif'].deletions, 0)

  assert.ok(byPath['new.png'], '二进制新增同样要出现（只是没有行数）')
  assert.equal(byPath['new.png'].kind, 'created')

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('排除规则生效；二进制文件按字节还原', async () => {
  const { tmp, project, store } = workspace()
  fs.mkdirSync(path.join(project, 'node_modules', 'pkg'), { recursive: true })
  write(path.join(project, 'node_modules', 'pkg', 'index.js'), 'module')
  fs.mkdirSync(path.join(project, 'dist'), { recursive: true })
  write(path.join(project, 'dist', 'bundle.js'), 'bundle')
  const binary = Buffer.from([0, 255, 1, 128, 10, 0])
  fs.writeFileSync(path.join(project, 'img.bin'), binary)
  const first = await store.commit(project, 'turn 1')

  fs.writeFileSync(path.join(project, 'img.bin'), Buffer.from([9, 9, 9]))
  await store.commit(project, 'turn 2')
  const restored = await store.restore(project, first.sha, true)
  assert.equal(restored.ok, true)
  assert.deepEqual(fs.readFileSync(path.join(project, 'img.bin')), binary, '二进制必须逐字节一致')

  // 被忽略的目录不参与快照，还原时也不动
  assert.equal(fs.existsSync(path.join(project, 'node_modules', 'pkg', 'index.js')), true)
  assert.equal(fs.existsSync(path.join(project, 'dist', 'bundle.js')), true)

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('空项目也能建立基线：allowEmpty 产生真实提交', async () => {
  // 真正的空目录（workspace() 会写 .gitignore，不算空）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-git-empty-'))
  const project = path.join(tmp, 'empty')
  fs.mkdirSync(project, { recursive: true })
  const store = new GitSnapshotStore(path.join(tmp, 'snapshots'))

  const base = await store.commit(project, 'baseline', { allowEmpty: true })
  assert.equal(base.changed, true, '空项目基线必须落成真实提交')
  assert.ok(base.sha)

  write(path.join(project, 'a.txt'), 'x')
  await store.commit(project, 'turn 1')

  const restored = await store.restore(project, base.sha, true)
  assert.equal(restored.ok, true)
  assert.equal(fs.existsSync(path.join(project, 'a.txt')), false, '回到基线应删除后来新建的文件')

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('gc 之后仍然可以还原到历史提交', async () => {
  const { tmp, project, store } = workspace()
  write(path.join(project, 'a.txt'), 'v1')
  const first = await store.commit(project, 'turn 1')
  write(path.join(project, 'a.txt'), 'v2')
  await store.commit(project, 'turn 2')

  assert.equal(await store.gc(project, 30), true)
  const restored = await store.restore(project, first.sha, true)
  assert.equal(restored.ok, true)
  assert.equal(read(path.join(project, 'a.txt')), 'v1', 'gc 不得回收仍可达的历史提交')

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('diffFiles 给出弹窗预览需要的增删改分类', async () => {
  const { tmp, project, store } = workspace()
  write(path.join(project, 'a.txt'), 'v1')
  write(path.join(project, 'gone.txt'), 'x')
  const first = await store.commit(project, 'turn 1')

  write(path.join(project, 'a.txt'), 'v2')
  fs.rmSync(path.join(project, 'gone.txt'))
  write(path.join(project, 'new.txt'), 'n')
  const second = await store.commit(project, 'turn 2')

  const changes = await store.diffFiles(project, first.sha, second.sha)
  const kinds = Object.fromEntries(changes.map((c) => [c.path, c.kind]))
  assert.equal(kinds['a.txt'], 'modified')
  assert.equal(kinds['gone.txt'], 'deleted')
  assert.equal(kinds['new.txt'], 'created')

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('密钥文件不进快照，且排除规则会刷新到已存在的老仓库', async () => {
  const { execFileSync } = require('node:child_process')
  const { tmp, project, store } = workspace()

  write(path.join(project, '.env'), 'SECRET=1')
  write(path.join(project, 'id_rsa.pem'), 'PRIVATE')
  write(path.join(project, 'a.txt'), 'v1')
  await store.commit(project, 'turn 1')

  const repoDir = store.repoDir(project)
  const tracked = execFileSync(
    'git',
    ['--git-dir', repoDir, '--work-tree', project, 'ls-tree', '-r', '--name-only', 'HEAD'],
    { encoding: 'utf-8', windowsHide: true }
  )
  assert.ok(tracked.includes('a.txt'), '普通文件必须在快照里')
  assert.ok(!tracked.includes('.env'), '.env 不得进快照')
  assert.ok(!tracked.includes('id_rsa.pem'), '私钥不得进快照')

  // 老仓库（规则是旧版写的）下次提交时应被刷新，而不是「存在就跳过」
  const excludeFile = path.join(repoDir, 'info', 'exclude')
  fs.writeFileSync(excludeFile, 'node_modules/\n', 'utf-8')
  await store.commit(project, 'turn 2')
  assert.ok(read(excludeFile).includes('.env'), '排除规则必须能被新版本刷新')

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('gc 节流时间戳落盘：重启（新实例）后仍然生效', async () => {
  const { tmp, project, store } = workspace()
  write(path.join(project, 'a.txt'), 'v1')
  await store.commit(project, 'turn 1')

  // 模拟「7 天内在别的会话里 gc 过」。这里直接写时间戳，不重复跑一次真实 gc
  // （gc 本身的行为由上一个用例覆盖，本用例只验节流是否跨进程生效）。
  const repoDir = store.repoDir(project)
  fs.writeFileSync(
    path.join(repoDir, 'nova-gc.json'),
    JSON.stringify({ at: Date.now() }),
    'utf-8'
  )
  assert.equal(await store.maybeGc(project, 30, 7), false, '时间戳未过期必须跳过')

  const fresh = new (store.constructor)(path.join(tmp, 'snapshots'))
  assert.equal(await fresh.maybeGc(project, 30, 7), false, '节流不能只活在内存里')

  fs.rmSync(tmp, { recursive: true, force: true })
})
