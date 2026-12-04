'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

/** 内存版影子仓库：只验证接线（提交点/基线/撤销锚点），不重复测 git 本身。 */
const createdStores = []
class FakeGitStore {
  constructor() {
    this.commits = []
    this.headSha = null
    this.restoredTo = null
    /** 模拟「工作区有未提交改动/未跟踪文件」 */
    this.dirty = false
    createdStores.push(this)
  }
  async available() {
    return true
  }
  async hasChanges() {
    return this.dirty
  }
  async commit(root, label) {
    const sha = `sha-${this.commits.length + 1}`
    this.commits.push({ root, label, sha })
    this.headSha = sha
    return { sha, changed: true }
  }
  async head() {
    return this.headSha
  }
  async diffFiles() {
    return [{ path: 'a.txt', kind: 'modified' }]
  }
  /** gc 在接线测试里不关心（节流逻辑属于 store 自己的单测） */
  async maybeGc() {
    return false
  }
  async restore(_root, sha) {
    this.restoredTo = sha
    this.headSha = sha
    return { ok: true, available: true, restored: 1, removed: 0, conflicts: [], sha }
  }
}

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-git-wire-'))
  createdStores.length = 0
  const snap = load('src/main/ipc/fileTurnSnapshots.ts', {
    // getAppPath 取非 asar 路径 ⇒ launchMode.isPackagedBuild = false ⇒ 影子快照开启。
    // 不再给 app.isPackaged：那条判据在 Electron 44 下不可信，已全项目替换。
    electron: {
      app: { getPath: () => tmp, getAppPath: () => tmp },
      ipcMain: { handle: () => {} }
    },
    '../git/gitSnapshotStore': { GitSnapshotStore: FakeGitStore },
    'node:crypto': require('node:crypto'),
    'node:fs': require('node:fs'),
    'node:path': require('node:path'),
    'node:zlib': require('node:zlib')
  })
  return { tmp, snap, stores: createdStores }
}

const stateOf = (tmp, cid) =>
  JSON.parse(
    fs.readFileSync(path.join(tmp, 'git-snapshots', 'conversations', `${cid}.json`), 'utf-8')
  )

test('每轮提交把上一轮的 post 当作下一轮的 pre；回退后用新基线继续', async () => {
  const { tmp, snap } = setup()
  const root = path.join(tmp, 'project')

  assert.deepEqual(await snap.commitTurn(1, 100, root), { ok: true, sha: 'sha-1' })
  await snap.commitTurn(1, 101, root)

  let state = stateOf(tmp, 1)
  assert.equal(state.turns['100'].preSha, null, '首轮没有基线')
  assert.equal(state.turns['101'].preSha, 'sha-1', '第二轮的 pre 应是上一轮 post')

  // 预览走 git 来源
  const summary = await snap.summarizeTurnAsync(1, 101)
  assert.equal(summary.source, 'git')
  assert.equal(summary.available, true)

  // 回退到 101 之前 = checkout 100 的 post
  const back = await snap.restoreTurnAsync(1, 101, 'back', false)
  assert.equal(back.ok, true)
  assert.equal(back.available, true)

  state = stateOf(tmp, 1)
  assert.equal(state.lastPost[root], 'sha-1', '回退后基线必须跟着回退')

  // 回退之后的下一轮，基线应是回退点而不是旧时间线的 tip
  await snap.commitTurn(1, 102, root)
  state = stateOf(tmp, 1)
  assert.equal(state.turns['102'].preSha, 'sha-1', '新回合必须基于回退后的工作区')
})

test('撤销回退正向还原到「回退发生前」的工作区', async () => {
  const { tmp, snap } = setup()
  const root = path.join(tmp, 'project')
  await snap.commitTurn(1, 100, root)
  await snap.commitTurn(1, 101, root) // HEAD = sha-2

  await snap.restoreTurnAsync(1, 101, 'back', false)
  const forward = await snap.restoreTurnAsync(1, 101, 'forward', false)
  assert.equal(forward.ok, true)

  const state = stateOf(tmp, 1)
  assert.equal(state.lastPost[root], 'sha-2', '撤销后基线回到回退前的 tip')
  assert.equal(state.undoAnchor, null, '锚点用掉即清空')
})

test('首轮基线让第 1 轮也有 pre 树，且幂等不重复提交', async () => {
  const { tmp, snap } = setup()
  const root = path.join(tmp, 'project')

  const base = await snap.ensureBaseline(1, root)
  assert.equal(base.ok, true)
  assert.ok(base.sha)

  await snap.commitTurn(1, 100, root)
  const state = stateOf(tmp, 1)
  assert.equal(state.turns['100'].preSha, base.sha, '首轮的 pre 应等于基线提交')

  const again = await snap.ensureBaseline(1, root)
  assert.equal(again.ok, true)
  // 语义是「确保当前状态已提交」：已有 lastPost 就不该再产生新提交（否则 fake 会给 sha-3）
  assert.equal(again.sha, state.turns['100'].postSha, '已有基线时不得重复提交')
})

test('回合之间用户手改/新建的文件会进入下一轮 pre 树，不会被回退误删', async () => {
  const { tmp, snap, stores } = setup()
  const root = path.join(tmp, 'project')

  const baseline = await snap.ensureBaseline(1, root) // sha-1
  assert.equal(baseline.ok, true)

  // 模拟用户在两次对话之间改了文件（工作区出现未提交改动）
  stores[0].dirty = true
  const pre = await snap.ensureBaseline(1, root)
  assert.equal(pre.sha, 'sha-2', '有改动时必须提交新的 pre-turn 提交')

  await snap.commitTurn(1, 100, root) // sha-3
  const state = stateOf(tmp, 1)
  assert.equal(state.turns['100'].preSha, 'sha-2', '用户改动必须被算进本轮的 pre 树')
})

test('过期 messageId 的重复提交不得改写已确定的 preSha（回退点不可被抹平）', async () => {
  const { tmp, snap } = setup()
  const root = path.join(tmp, 'project')

  await snap.ensureBaseline(1, root) // sha-1
  await snap.commitTurn(1, 100, root) // sha-2，pre = sha-1
  await snap.commitTurn(1, 101, root) // sha-3，pre = sha-2

  // 模拟真实故障：新回合在 started 事件之前就失败，收尾钩子拿着上一轮的 id 又提交了一次
  await snap.commitTurn(1, 100, root) // sha-4

  const state = stateOf(tmp, 1)
  assert.equal(state.turns['100'].preSha, 'sha-1', '一轮的「之前」一旦确定就不可改写')
  assert.equal(state.turns['100'].postSha, 'sha-4', '允许推进 post')
  assert.notEqual(
    state.turns['100'].preSha,
    state.turns['100'].postSha,
    'pre 与 post 相同意味着「回退到当前树」，等于回退能力静默失效'
  )

  // 首轮的 pre 是「确定的 null」，不是「还没设置」：重复提交也不许补成后来的提法
  const other = path.join(tmp, 'project-2')
  await snap.commitTurn(2, 200, other) // 没有基线 ⇒ pre = null
  await snap.commitTurn(2, 200, other)
  assert.equal(stateOf(tmp, 2).turns['200'].preSha, null, 'null 必须保持 null')
})

test('没有 git 记录的轮次回落到逐文件清单', async () => {  const { tmp, snap } = setup()
  const project = path.join(tmp, 'project')
  const file = path.join(project, 'a.txt')
  fs.mkdirSync(project, { recursive: true })
  fs.writeFileSync(file, 'v1', 'utf-8')

  snap.setCurrentTurn(1, 200)
  fs.writeFileSync(file, 'v2', 'utf-8')
  snap.recordTurnSnapshot(1, project, file, 'v1', 'v2', true)

  const summary = await snap.summarizeTurnAsync(1, 200)
  assert.equal(summary.source, 'manifest')
  assert.equal(summary.available, true)
  assert.equal(summary.items.length, 1)

  fs.rmSync(tmp, { recursive: true, force: true })
})
