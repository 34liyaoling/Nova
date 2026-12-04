'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { load } = require('./helpers/load-ts.cjs')

/**
 * 按轮文件快照：用真实磁盘 + 临时目录验证四件事。
 *
 *   1. 一轮内「改 / 新建 / 删」三种改动都能进入清单；
 *   2. 反向还原精确回到回合开始前（改的写回、新建的删除、删掉的重建）；
 *   3. 正向还原回到回合结束后（撤销回退用）；
 *   4. 文件在回合结束后被外部改过时判为冲突，force 才覆盖。
 */
test('turn snapshots restore files back and forward, and detect conflicts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-snap-'))
  const snap = load('src/main/ipc/fileTurnSnapshots.ts', {
    // appPath 取非 asar 路径 → launchMode.isPackagedBuild = false（等价于此前
    // app.isPackaged 缺省的假值），git 影子快照保持开启，与拆分前一致。
    electron: { app: { getPath: () => tmp, getAppPath: () => tmp }, ipcMain: { handle: () => {} } },
    // 本用例只验证逐文件清单路径：git 影子仓库用空壳占位（接线由 git-snapshot-wiring 覆盖）
    '../git/gitSnapshotStore': { GitSnapshotStore: class {} },
    'node:crypto': require('node:crypto'),
    'node:fs': require('node:fs'),
    'node:path': require('node:path'),
    'node:zlib': require('node:zlib')
  })

  const proj = path.join(tmp, 'proj')
  fs.mkdirSync(proj, { recursive: true })
  const a = path.join(proj, 'a.txt')
  const b = path.join(proj, 'b.txt')
  const c = path.join(proj, 'c.txt')

  fs.writeFileSync(a, 'v1', 'utf-8')
  fs.writeFileSync(c, 'old', 'utf-8')

  const cid = 101
  const mid = 500
  snap.setCurrentTurn(cid, mid)

  // a：v1 → v2（修改）
  fs.writeFileSync(a, 'v2', 'utf-8')
  snap.recordTurnSnapshot(cid, proj, a, 'v1', 'v2', true)
  // b：新建
  fs.writeFileSync(b, 'hello', 'utf-8')
  snap.recordTurnSnapshot(cid, proj, b, null, 'hello', true)
  // c：删除
  fs.rmSync(c, { force: true })
  snap.recordTurnSnapshot(cid, proj, c, 'old', '', false)

  const summary = snap.summarizeTurn(cid, mid)
  assert.equal(summary.available, true, '这一轮应当有快照')
  assert.equal(summary.items.length, 3, '三个文件都应进入清单')
  const kinds = Object.fromEntries(summary.items.map((x) => [x.path, x.kind]))
  assert.equal(kinds['a.txt'], 'modified')
  assert.equal(kinds['b.txt'], 'created')
  assert.equal(kinds['c.txt'], 'deleted')
  assert.ok(summary.items.every((x) => x.available), '三个文件内容都应可回退')

  // 反向还原：回到该轮开始前
  const back = snap.restoreTurn(cid, mid, 'back', false)
  assert.equal(back.ok, true)
  assert.equal(back.conflicts.length, 0)
  assert.equal(fs.readFileSync(a, 'utf-8'), 'v1', 'a 应写回旧内容')
  assert.equal(fs.existsSync(b), false, 'b 是新建文件，回退应删除')
  assert.equal(fs.readFileSync(c, 'utf-8'), 'old', 'c 被删，回退应重建')

  // 正向还原：撤销回退
  const forward = snap.restoreTurn(cid, mid, 'forward', false)
  assert.equal(forward.ok, true)
  assert.equal(fs.readFileSync(a, 'utf-8'), 'v2')
  assert.equal(fs.readFileSync(b, 'utf-8'), 'hello')
  assert.equal(fs.existsSync(c), false)

  // 冲突：回退后手动改 a；同时把「回合内新建」的 b 放回去（b 可安全还原）。
  // 一个冲突文件只能跳过它自己，不能拖住同轮其它文件 —— 否则「跳过这些文件」名不副实。
  snap.restoreTurn(cid, mid, 'back', false)
  fs.writeFileSync(a, 'manual-edit', 'utf-8')
  fs.writeFileSync(b, 'hello', 'utf-8')
  const conflicted = snap.restoreTurn(cid, mid, 'back', false)
  assert.equal(conflicted.ok, false, '文件被外部改过应判冲突')
  assert.equal(conflicted.conflicts.length, 1)
  assert.match(conflicted.conflicts[0].path, /a\.txt$/)
  assert.equal(fs.readFileSync(a, 'utf-8'), 'manual-edit', '冲突文件未确认前不得覆盖')
  assert.equal(fs.existsSync(b), false, '无冲突文件仍应还原：跳过只针对冲突项')

  const forced = snap.restoreTurn(cid, mid, 'back', true)
  assert.equal(forced.ok, true)
  assert.equal(fs.readFileSync(a, 'utf-8'), 'v1', 'force 后才覆盖')

  // 删除会话：目录整体清理
  snap.dropConversationSnapshots(cid)
  assert.equal(fs.existsSync(path.join(tmp, 'file-snapshots', String(cid))), false)

  fs.rmSync(tmp, { recursive: true, force: true })
})
