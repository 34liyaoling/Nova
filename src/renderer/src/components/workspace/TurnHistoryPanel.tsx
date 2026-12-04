import { useRunStore } from '@/stores/runStore'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  History,
  RotateCcw,
  ChevronDown,
  ChevronRight,
  Clock,
  Wrench,
  Undo2
} from 'lucide-react'
import { Modal, Button, Spinner, showToast } from '@/components/ui'
import { useConversationStore } from '@/stores/conversationStore'
import { useChatStore } from '@/stores/chatStore'
import { getLatestRollback } from '@/services/conversation'
import { cn } from '@/utils/cn'
import { questionText, rollbackTurns, type RollbackTarget } from '@/utils/rollback'
import { RollbackConfirmDialog } from './RollbackConfirmDialog'
import type { Checkpoint, RollbackResponse } from '@shared/types'

/**
 * 历史 · 回退面板（单时间线 · 破坏式）。
 *
 * <p>与旧的「检查点 + 分支」面板的根本区别：</p>
 * <ul>
 *   <li>只列<b>用户轮</b>——回退点只能是用户消息，助手/工具档只在展开时作为步骤展示；</li>
 *   <li>没有分支、没有「切回分支」，一条会话只有一条时间线；</li>
 *   <li>回退 = 删除：被撤销的轮直接从列表消失，成功后把该轮提问填回输入框，不自动发送。</li>
 * </ul>
 *
 * <p>确认流程（范围三选、文件快照预览、冲突处理）与消息悬浮操作条共用
 * {@link RollbackConfirmDialog}，不在两处各写一套。</p>
 */

export interface TurnHistoryPanelProps {
  conversationId: number
  open: boolean
  onOpenChange: (open: boolean) => void
}

interface TurnItem {
  key: string
  checkpoint: Checkpoint
  /** 该轮在会话中的序号（从 1 开始，按时间正序）。 */
  ordinal: number
  steps: Checkpoint[]
}

const DEFAULT_VISIBLE_TURNS = 30

function formatRelativeTime(iso: string): string {
  const date = new Date(iso)
  const diffMs = Date.now() - date.getTime()
  const diffMin = Math.floor(diffMs / 60000)
  const diffHr = Math.floor(diffMin / 60)
  const diffDay = Math.floor(diffHr / 24)
  if (diffMin < 1) return '刚刚'
  if (diffMin < 60) return `${diffMin} 分钟前`
  if (diffHr < 24) return `${diffHr} 小时前`
  if (diffDay < 7) return `${diffDay} 天前`
  return date.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/** 把检查点切成「轮」：每个 user_message 是一轮，其后到下一轮之前的档算该轮步骤。 */
function buildTurns(checkpoints: Checkpoint[]): TurnItem[] {
  const valid = rollbackTurns(checkpoints)

  return valid.map((cp, i) => {
    const next = valid[i + 1]
    const from = new Date(cp.createdAt).getTime()
    const to = next ? new Date(next.createdAt).getTime() : Number.POSITIVE_INFINITY
    const steps = checkpoints.filter((c) => {
      if (c.checkpointType === 'user_message') return false
      const t = new Date(c.createdAt).getTime()
      return t >= from && t < to
    })
    return { key: `turn-${cp.id}`, checkpoint: cp, ordinal: i + 1, steps }
  })
}

export function TurnHistoryPanel({ conversationId, open, onOpenChange }: TurnHistoryPanelProps) {
  const checkpoints = useConversationStore((s) => s.checkpoints)
  const isLoading = useConversationStore((s) => s.isLoadingCheckpoints)
  const loadError = useConversationStore((s) => s.checkpointsError)
  const loadCheckpoints = useConversationStore((s) => s.loadCheckpoints)
  const undoRollback = useConversationStore((s) => s.undoRollback)

  const isStreaming = useRunStore((s) => Boolean(s.runs[conversationId]?.isStreaming))

  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [confirmTarget, setConfirmTarget] = useState<RollbackTarget | null>(null)
  const [visibleCount, setVisibleCount] = useState(DEFAULT_VISIBLE_TURNS)
  const [latest, setLatest] = useState<RollbackResponse | null>(null)
  const [undoing, setUndoing] = useState(false)
  /** 撤销会丢弃「回退之后新增的对话」时，先弹二次确认 */
  const [confirmDiscard, setConfirmDiscard] = useState(false)

  // 打开时拉检查点 + 可撤销回退；关闭时复位临时态
  useEffect(() => {
    if (!open || !conversationId) return
    void loadCheckpoints(conversationId)
    setExpanded(new Set())
    setVisibleCount(DEFAULT_VISIBLE_TURNS)
    setConfirmDiscard(false)
    void getLatestRollback(conversationId)
      .then((res) => setLatest(res.undoable ? res.rollback : null))
      .catch(() => setLatest(null))
  }, [open, conversationId, loadCheckpoints])

  const turns = useMemo(() => buildTurns(checkpoints), [checkpoints])
  const orderedDesc = useMemo(() => turns.slice().reverse(), [turns])
  const visibleTurns = orderedDesc.slice(0, visibleCount)

  const toggleExpand = useCallback((key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const askRollback = useCallback(
    (turn: TurnItem) => {
      if (isStreaming) {
        showToast('error', '请先停止当前任务，再进行回退')
        return
      }
      setConfirmTarget({
        conversationId,
        checkpointId: turn.checkpoint.id,
        messageId: turn.checkpoint.messageId,
        ordinal: turn.ordinal,
        restCount: turns.length - turn.ordinal,
        question: questionText(turn.checkpoint.label)
      })
    },
    [isStreaming, conversationId, turns.length]
  )

  const handleUndo = useCallback(
    async (discardAfter: boolean) => {
      // 撤销会移动 HEAD 并恢复/软删消息：正在生成的回合收尾时会撞上新 HEAD，
      // 那一轮回答将无法落库。与回退入口同一口径，先让用户停止任务。
      if (isStreaming) {
        showToast('error', '请先停止当前任务，再撤销回退')
        return
      }
      if (!latest) return
      setUndoing(true)
      try {
        const res = await undoRollback(conversationId, latest.rollbackId, discardAfter)
        // 撤销后该轮已恢复，输入框里还留着它的提问：清掉，避免误发重复内容
        useChatStore
          .getState()
          .resetComposer(conversationId, latest.userMessageContent ?? undefined)

        if (window.nova?.isElectron) {
          // 被丢弃的轮次先按「新 → 旧」反序还原文件，再对回退目标轮做正向还原：
          // 否则被丢弃那几轮改过的文件会留在磁盘上，与恢复后的对话对不上。
          const discarded = res.discardedTurnMessageIds ?? []
          for (const messageId of [...discarded].reverse()) {
            await window.nova.fileTurns
              .restore(conversationId, messageId, 'back', false)
              .catch(() => undefined)
          }
          if (res.fileMessageId !== null) {
            const forward = await window.nova.fileTurns.restore(
              conversationId,
              res.fileMessageId,
              'forward',
              false
            )
            if (forward.available && forward.conflicts.length > 0) {
              showToast('error', `已恢复对话，但 ${forward.conflicts.length} 个文件在此期间被改过，未覆盖`)
            }
          }
        }

        setLatest(null)
        setConfirmDiscard(false)
        const discardedNote = res.discarded
          ? `，并丢弃回退后的 ${res.discardedMessages ?? 0} 条对话`
          : ''
        showToast('success', `已撤销回退：恢复 ${res.restoredMessages} 条消息${discardedNote}`)
        onOpenChange(false)
      } catch (err) {
        showToast('error', err instanceof Error ? err.message : '撤销失败')
      } finally {
        setUndoing(false)
      }
    },
    [latest, conversationId, undoRollback, onOpenChange, isStreaming]
  )

  return (
    <>
      <Modal isOpen={open} onClose={() => onOpenChange(false)} title="历史" size="md">
        {latest && (
          <div className="mb-3 flex items-start gap-3 rounded-lg border border-border bg-surface-sunken px-3 py-2">
            <Undo2 className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <p className="text-sm text-foreground">
                {latest.requiresDiscard
                  ? `最近一次回退仍可撤销（会丢弃之后的 ${latest.discardTurns ?? 0} 轮）`
                  : '最近一次回退仍可撤销'}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {latest.requiresDiscard
                  ? '回退之后你又继续对话了：撤销会把这几轮一并丢弃，可在 7 天内再撤销'
                  : '撤销会恢复被删的消息与文件（记忆不恢复），7 天内有效'}
              </p>
            </div>
            <Button
              variant="outline"
              size="sm"
              isLoading={undoing}
              disabled={undoing}
              onClick={() => (latest.requiresDiscard ? setConfirmDiscard(true) : void handleUndo(false))}
            >
              撤销回退
            </Button>
          </div>
        )}

        {isLoading ? (
          <div className="flex items-center justify-center py-12">
            <Spinner size="lg" />
          </div>
        ) : loadError ? (
          <div className="flex flex-col items-center justify-center gap-3 py-12 text-center">
            <History className="h-8 w-8 text-muted-foreground/50" />
            <p className="max-w-xs text-sm text-muted-foreground">{loadError}</p>
            <Button
              variant="outline"
              size="sm"
              leftIcon={<RotateCcw className="h-3.5 w-3.5" />}
              onClick={() => void loadCheckpoints(conversationId)}
            >
              重试
            </Button>
          </div>
        ) : turns.length === 0 ? (
          <div className="py-12 text-center">
            <History className="mx-auto mb-3 h-8 w-8 text-muted-foreground/50" />
            <p className="text-sm text-muted-foreground">暂无可回退的轮次</p>
          </div>
        ) : (
          <div className="max-h-[60vh] space-y-2 overflow-y-auto">
            {visibleTurns.map((turn) => {
              const expandedNow = expanded.has(turn.key)
              return (
                <div key={turn.key} className="rounded-lg border border-border bg-card">
                  <button
                    type="button"
                    onClick={() => askRollback(turn)}
                    className={cn(
                      'group flex w-full items-start gap-3 rounded-lg px-3 py-2.5 text-left transition-colors',
                      'hover:border-accent hover:bg-accent/5'
                    )}
                    title="回退到这一轮之前"
                  >
                    <span className="mt-0.5 w-8 shrink-0 text-xs text-muted-foreground">#{turn.ordinal}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-foreground">
                        {questionText(turn.checkpoint.label)}
                      </span>
                      <span className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                        <Clock className="h-3 w-3" />
                        {formatRelativeTime(turn.checkpoint.createdAt)}
                        {turn.steps.length > 0 && (
                          <>
                            <span className="text-border">·</span>
                            <Wrench className="h-3 w-3" />
                            {turn.steps.length} 个步骤
                          </>
                        )}
                      </span>
                    </span>
                    <span className="shrink-0 self-center text-xs text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100">
                      回退到这里
                    </span>
                  </button>

                  {turn.steps.length > 0 && (
                    <div className="border-t border-border/60 px-3 py-1.5">
                      <button
                        type="button"
                        onClick={() => toggleExpand(turn.key)}
                        className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                      >
                        {expandedNow ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                        展开该轮步骤
                      </button>
                      {expandedNow && (
                        <ul className="mt-1.5 space-y-1 pl-4">
                          {turn.steps.map((step) => (
                            <li key={step.id} className="truncate text-xs text-muted-foreground">
                              {step.checkpointType === 'tool_complete' ? '工具执行' : '助手回复'}
                              {step.stepIndex !== null ? ` · 第 ${step.stepIndex} 步` : ''}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )
            })}

            {visibleCount < orderedDesc.length && (
              <button
                type="button"
                onClick={() => setVisibleCount((n) => n + DEFAULT_VISIBLE_TURNS)}
                className="w-full py-2 text-xs text-muted-foreground hover:text-foreground"
              >
                加载更早的轮次
              </button>
            )}
          </div>
        )}

        {turns.length > 0 && (
          <p className="mt-4 text-xs text-muted-foreground">
            回退点只能是用户消息；被回退的轮次会从会话中删除，可在 7 天内撤销。
          </p>
        )}
      </Modal>

      <Modal
        isOpen={confirmDiscard}
        onClose={() => !undoing && setConfirmDiscard(false)}
        title="撤销回退会丢弃之后的对话"
        size="sm"
        closeOnOverlayClick={!undoing}
      >
        <div className="space-y-4">
          <p className="text-sm text-foreground">
            这次回退之后你又聊了 {latest?.discardTurns ?? 0} 轮。撤销会把这几轮一起丢弃，
            并把时间线倒回回退之前。
          </p>
          <p className="text-xs text-muted-foreground">
            被丢弃的对话会进入回收站，7 天内还能再撤销回来；文件按本机快照还原。
          </p>
          <div className="flex justify-end gap-3">
            <Button variant="outline" size="md" disabled={undoing} onClick={() => setConfirmDiscard(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              size="md"
              isLoading={undoing}
              disabled={undoing}
              onClick={() => void handleUndo(true)}
            >
              确认撤销并丢弃
            </Button>
          </div>
        </div>
      </Modal>

      <RollbackConfirmDialog
        target={confirmTarget}
        onClose={() => setConfirmTarget(null)}
        onDone={() => onOpenChange(false)}
      />
    </>
  )
}
