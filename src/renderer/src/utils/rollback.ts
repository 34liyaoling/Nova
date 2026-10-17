import type { Checkpoint } from '@shared/types'

/**
 * 回退目标的构造工具。
 *
 * <p>历史面板与消息悬浮操作条是同一件事的两个入口，必须按同一口径算出
 * 「第几轮 / 之后还有几轮 / 提问原文」，否则两处弹窗会给出不同的数字。</p>
 */

export interface RollbackTarget {
  conversationId: number
  checkpointId: number
  /** 该轮用户消息 id，用于定位本机文件快照；null 表示无。 */
  messageId: number | null
  /** 该轮在会话中的序号（从 1 开始）。 */
  ordinal: number
  /** 该轮之后还有多少轮会被一并撤销。 */
  restCount: number
  /** 该轮提问原文。 */
  question: string
}

/** 提问摘要：去掉后端加的前缀。 */
export function questionText(label: string): string {
  return (label || '').replace(/^用户消息[:：]\s*/, '').trim() || '（无文本提问）'
}

/** 可回退的用户轮：只认带消息 id 且仍可恢复的 user_message 档，按时间正序。 */
export function rollbackTurns(checkpoints: Checkpoint[]): Checkpoint[] {
  return checkpoints
    .filter(
      (c) =>
        c.checkpointType === 'user_message' &&
        c.messageId !== null &&
        c.recoverable !== false
    )
    .slice()
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
}

/** 由轮次下标构造回退目标；下标越界或档不存在时返回 null。 */
export function buildRollbackTarget(
  conversationId: number,
  turns: Checkpoint[],
  index: number
): RollbackTarget | null {
  const cp = turns[index]
  if (!cp) return null
  return {
    conversationId,
    checkpointId: cp.id,
    messageId: cp.messageId,
    ordinal: index + 1,
    restCount: turns.length - index - 1,
    question: questionText(cp.label)
  }
}

/** 按用户消息 id 反查回退目标（消息悬浮条用）；找不到返回 null。 */
export function findRollbackTargetByMessage(
  conversationId: number,
  checkpoints: Checkpoint[],
  messageId: number
): RollbackTarget | null {
  const turns = rollbackTurns(checkpoints)
  const index = turns.findIndex((c) => c.messageId === messageId)
  return index < 0 ? null : buildRollbackTarget(conversationId, turns, index)
}
