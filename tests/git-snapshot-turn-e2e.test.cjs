'use strict'
/**
 * dev 冒烟的自动化替代：真 `GitSnapshotStore` + 真快照模块 + 完整回合序列。
 *
 * <p>为什么需要这一层：已有测试各自站在两端 ——
 * `git-snapshot-store` 用真 git 但只测 store 本身；`git-snapshot-wiring` 测快照模块
 * 但把 store 换成内存假货。两者之间那道缝（真实 git × preSha/lastPost/undoAnchor
 * 的状态机）一直没人走过，而这正是 dev 里第一次真正开启影子快照时会踩的地方。</p>
 *
 * <p>夹具把 `app.getAppPath()` 指向临时目录（非 asar）⇒ `launchMode.isPackagedBuild = false`
 * ⇒ `GIT_SNAPSHOTS_ENABLED = true`，与 dev 运行时的取值一致。</p>
 */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

const read = (p) => fs.readFileSync(p, 'utf-8')
const write = (p, v) => fs.writeFileSync(p, v, 'utf-8')

/**
 * 建一个工作区 + 加载一份全新的快照模块。
 *
 * <p>`projectName` 故意带中文与空格：Windows 上 git 的 `core.quotepath`、
 * 参数引用、以及我们自己的路径归一化都在这里最容易翻车，而真实用户的项目目录
 * 恰恰长这样。</p>
 */
function setup(appPathOverride) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-snap-e2e-'))
  const project = path.join(tmp, '我的项目 v2')
  fs.mkdirSync(path.join(project, 'sub'), { recursive: true })
  const snap = load('src/main/ipc/fileTurnSnapshots.ts', {
    electron: {
      // getPath = 影子仓库/清单的落点；getAppPath = 打包判据（非 asar ⇒ dev 口径）
      app: { getPath: () => path.join(tmp, 'userData'), getAppPath: () => appPathOverride ?? tmp },
      ipcMain: { handle: () => {} }
    },
    '../git/gitSnapshotStore': load('src/main/git/gitSnapshotStore.ts', {
      'node:child_process': require('node:child_process'),
      'node:crypto': require('node:crypto'),
      'node:fs': require('node:fs'),
      'node:path': require('node:path')
    }),
    'node:crypto': require('node:crypto'),
    'node:fs': require('node:fs'),
    'node:path': require('node:path'),
    'node:zlib': require('node:zlib')
  })
  return { tmp, project, snap }
}

const at = (project, rel) => path.join(project, rel)

test('dev 口径下影子快照确实是开的（旧 bug 的回归锁）', async () => {
  // 这条锁的是「app.isPackaged 在 Electron 44 dev 下返回 true」那件事：
  // 判据走错时 GIT_SNAPSHOTS_ENABLED 会恒为 false，而所有既有测试都察觉不到 ——
  // 因为它们从不检查 ensureBaseline 的返回值，只看后来的状态文件。
  const dev = setup()
  write(at(dev.project, 'a.txt'), 'v1')
  const devRes = await dev.snap.ensureBaseline(1, dev.project)
  assert.equal(devRes.ok, true, 'dev（非 asar appPath）下基线必须能建立')

  // 打包版默认关闭：同一段代码、只改 getAppPath，结果必须反过来。
  const packaged = setup(path.join(os.tmpdir(), 'app.asar'))
  write(at(packaged.project, 'a.txt'), 'v1')
  const pkgRes = await packaged.snap.ensureBaseline(1, packaged.project)
  assert.equal(pkgRes.ok, false, '打包版未显式开启时不应建立基线')

  fs.rmSync(dev.tmp, { recursive: true, force: true })
  fs.rmSync(packaged.tmp, { recursive: true, force: true })
})

test('完整回合序列：基线 → 改三个文件 → 提交 → 摘要按增删改分类', async () => {
  const { tmp, project, snap } = setup()
  write(at(project, 'a.txt'), 'v1')
  write(at(project, 'keep.txt'), 'keep')
  write(at(project, 'sub/c.txt'), 'c1')

  // 第 1 轮：发送前基线（真实调用顺序：ensureBaseline 在 SSE 请求前 await）
  snap.setCurrentTurn(1, 101)
  const baseline = await snap.ensureBaseline(1, project)
  assert.equal(baseline.ok, true)

  // 智能体这一轮的动作：改 a、建 b、删 sub/c
  write(at(project, 'a.txt'), 'v2')
  write(at(project, 'b.txt'), 'new')
  fs.rmSync(at(project, 'sub/c.txt'))
  const commit1 = await snap.commitTurn(1, 101, project)
  assert.equal(commit1.ok, true)

  // 摘要：git 口径能看见全部三种变化（内置工具清单只看得见 write_file 那两次）
  const summary = await snap.summarizeTurnAsync(1, 101)
  assert.equal(summary.available, true)
  const kindOf = Object.fromEntries(summary.items.map((i) => [i.path.split(/[\\/]/).pop(), i.kind]))
  assert.equal(kindOf['a.txt'], 'modified')
  assert.equal(kindOf['b.txt'], 'created')
  assert.equal(kindOf['c.txt'], 'deleted')

  // 状态文件里 pre/post 都落了盘，且下一轮的 pre 就是这一轮的 post
  const statePath = path.join(tmp, 'userData', 'git-snapshots', 'conversations', '1.json')
  const state1 = JSON.parse(read(statePath))
  assert.ok(state1.turns['101'].preSha, '首轮也必须有 pre 树（否则回退没有落点）')
  assert.equal(state1.lastPost[Object.keys(state1.lastPost)[0]], state1.turns['101'].postSha)

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('改 → 回退一轮 → 撤销回退：工作区在两个方向都精确回位', async () => {
  const { tmp, project, snap } = setup()
  write(at(project, 'a.txt'), 'v1')
  write(at(project, 'keep.txt'), 'keep')
  write(at(project, 'sub/c.txt'), 'c1')

  // ── 第 1 轮
  snap.setCurrentTurn(1, 101)
  await snap.ensureBaseline(1, project)
  write(at(project, 'a.txt'), 'v2')
  write(at(project, 'b.txt'), 'new')
  fs.rmSync(at(project, 'sub/c.txt'))
  await snap.commitTurn(1, 101, project)

  // ── 第 2 轮（回合前基线复用 lastPost，不再产生多余提交）
  snap.setCurrentTurn(1, 102)
  const baseline2 = await snap.ensureBaseline(1, project)
  assert.equal(baseline2.ok, true)
  write(at(project, 'a.txt'), 'v3')
  await snap.commitTurn(1, 102, project)

  assert.equal(read(at(project, 'a.txt')), 'v3')

  // ── 回退第 1 轮：应回到「第 1 轮开始前」，而不是只撤第 1 轮自己的改动
  const back = await snap.restoreTurnAsync(1, 101, 'back', false)
  assert.equal(back.ok, true)
  assert.deepEqual(back.conflicts, [])
  assert.equal(read(at(project, 'a.txt')), 'v1', '两轮的改动都要一并退回')
  assert.equal(fs.existsSync(at(project, 'b.txt')), false, '本轮新建的文件要删掉')
  assert.equal(read(at(project, 'sub/c.txt')), 'c1', '本轮删掉的文件要重建')
  assert.equal(read(at(project, 'keep.txt')), 'keep', '没动过的文件不受影响')

  // ── 撤销回退：回到「回退发生前」的工作区（第 2 轮结束时的样子）
  const forward = await snap.restoreTurnAsync(1, 101, 'forward', false)
  assert.equal(forward.ok, true)
  assert.equal(read(at(project, 'a.txt')), 'v3')
  assert.equal(read(at(project, 'b.txt')), 'new')
  assert.equal(fs.existsSync(at(project, 'sub/c.txt')), false)

  // 撤销后锚点应被清掉：没有可撤销的东西了，再点不应把工作区乱搬
  const statePath = path.join(tmp, 'userData', 'git-snapshots', 'conversations', '1.json')
  assert.equal(JSON.parse(read(statePath)).undoAnchor, null)

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('回退后用户又手改了文件：默认不覆盖，force 才覆盖', async () => {
  const { tmp, project, snap } = setup()
  write(at(project, 'a.txt'), 'v1')

  snap.setCurrentTurn(1, 201)
  await snap.ensureBaseline(1, project)
  write(at(project, 'a.txt'), 'v2')
  write(at(project, 'b.txt'), 'new')
  await snap.commitTurn(1, 201, project)

  // 用户在两轮之间手改了本轮产物：回退不该把它悄悄抹掉
  write(at(project, 'b.txt'), '用户手改')
  const guarded = await snap.restoreTurnAsync(1, 201, 'back', false)
  assert.equal(guarded.conflicts.length >= 1, true, '被外部改过的文件应报冲突')
  assert.equal(read(at(project, 'b.txt')), '用户手改', '默认不覆盖')

  const forced = await snap.restoreTurnAsync(1, 201, 'back', true)
  assert.equal(forced.ok, true)
  assert.equal(fs.existsSync(at(project, 'b.txt')), false, 'force 后才按回退删除')
  assert.equal(read(at(project, 'a.txt')), 'v1')

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('撤销回退清理残留时，用户改过的那个文件不删（只报冲突）', async () => {
  // 边界锁：新加的「期望树有、目标树没有 → 删掉残留」只在内容仍等于期望树那份时才动手。
  // 用户如果在这期间把这个文件改了，那就是他的内容，不能当成我们的残留删掉。
  const { tmp, project, snap } = setup()
  write(at(project, 'a.txt'), 'v1')
  write(at(project, 'sub/c.txt'), 'c1')

  snap.setCurrentTurn(1, 301)
  await snap.ensureBaseline(1, project)
  fs.rmSync(at(project, 'sub/c.txt'))
  await snap.commitTurn(1, 301, project)

  // 回退：c.txt 被重建（写成未跟踪文件）
  const back = await snap.restoreTurnAsync(1, 301, 'back', false)
  assert.equal(back.ok, true)
  assert.equal(read(at(project, 'sub/c.txt')), 'c1')

  // 用户在这期间改了它
  write(at(project, 'sub/c.txt'), '用户手改')
  const forward = await snap.restoreTurnAsync(1, 301, 'forward', false)
  assert.equal(forward.ok, false, '有冲突就应让用户决定')
  assert.equal(read(at(project, 'sub/c.txt')), '用户手改', '绝不静默删掉用户内容')

  // force 之后才允许清掉
  const forced = await snap.restoreTurnAsync(1, 301, 'forward', true)
  assert.equal(forced.ok, true)
  assert.equal(fs.existsSync(at(project, 'sub/c.txt')), false)

  fs.rmSync(tmp, { recursive: true, force: true })
})
