'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('./helpers/load-ts.cjs')

const { fileTurnIdsForRollback } = load('src/renderer/src/utils/rollback.ts', {})

const cp = (id, messageId, createdAt, extra = {}) => ({
  id,
  conversationId: 1,
  messageId,
  checkpointType: 'user_message',
  label: `用户消息：第 ${id} 轮`,
  createdAt,
  ...extra
})

/**
 * 回退到第 N 轮之前时，磁盘也要回到那一刻：只还原第 N 轮自己的快照会漏掉
 * 「N+1 轮改过、但第 N 轮没碰」的文件。顺序必须是「新 → 旧」。
 */
test('rollback restores files for the target turn and every later turn, newest first', () => {
  const checkpoints = [
    cp(1, 101, '2026-10-18T10:00:00'),
    cp(2, 102, '2026-10-18T10:01:00'),
    cp(3, 103, '2026-10-18T10:02:00')
  ]

  assert.deepEqual(fileTurnIdsForRollback(checkpoints, 2), [103, 102])
  assert.deepEqual(fileTurnIdsForRollback(checkpoints, 1), [103, 102, 101])
})

test('rollback skips turns without message id or not rollbackable, and unknown checkpoints', () => {
  const checkpoints = [
    cp(1, null, '2026-10-18T10:00:00'),
    cp(2, 102, '2026-10-18T10:01:00'),
    { ...cp(3, 103, '2026-10-18T10:02:00'), checkpointType: 'assistant_message' },
    { ...cp(4, 104, '2026-10-18T10:03:00'), recoverable: false }
  ]

  assert.deepEqual(fileTurnIdsForRollback(checkpoints, 2), [102], '后续轮没有可用快照时只留目标轮')
  assert.deepEqual(fileTurnIdsForRollback(checkpoints, 99), [], '未知检查点不还原任何文件')
})
