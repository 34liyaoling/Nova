import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  History,
  RotateCcw,
  ChevronDown,
  ChevronRight,
  Clock,
  Wrench,
  Undo2,
  FileWarning
} from 'lucide-react'
import { Modal, Button, Spinner, Badge, showToast } from '@/components/ui'
import { useConversationStore } from '@/stores/conversationStore'
import { useChatStore } from '@/stores/chatStore'
import { getLatestRollback } from '@/services/conversation'
import { cn } from '@/utils/cn'
import type { Checkpoint, RollbackResponse, RollbackScope, TurnFileSummaryItem } from '@shared/types'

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
 * <p>文件回退走本机快照（键 = 该轮用户消息 id）：确认前先取该轮文件清单做预览，
 * 执行后按清单反向还原；文件在回合结束后被改过的，先提示冲突再决定覆盖或跳过。</p>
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

/** 提问摘要：去掉后端加的前缀。 */
function questionText(label: string): string {
  return (label || '').replace(/^用户消息[:：]\s*/, '').trim() || '（无文本提问）'
}

/** 把检查点切成「轮」：每个 user_message 是一轮，其后到下一轮之前的档算该轮步骤。 */
function buildTurns(checkpoints: Checkpoint[]): TurnItem[] {
  const valid = checkpoints
    .filter((c) => c.checkpointType === 'user_message' && c.messageId !== null && c.recoverable !== false)
    .slice()
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())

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

const FILE_KIND_LABEL: Record<TurnFileSummaryItem['kind'], string> = {
  created: '新建',
  modified: '修改',
  deleted: '删除'
}

export function TurnHistoryPanel({ conversationId, open, onOpenChange }: TurnHistoryPanelProps) {
  const checkpoints = useConversationStore((s) => s.checkpoints)
  const isLoading = useConversationStore((s) => s.isLoadingCheckpoints)
  const loadError = useConversationStore((s) => s.checkpointsError)
  const loadCheckpoints = useConversationStore((s) => s.loadCheckpoints)
  const rollback = useConversationStore((s) => s.rollback)
  const undoRollback = useConversationStore((s) => s.undoRollback)

  const isStreaming = useChatStore((s) => Boolean(s.runs[conversationId]?.isStreaming))

  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [confirmTurn, setConfirmTurn] = useState<TurnItem | null>(null)
  const [scope, setScope] = useState<RollbackScope>('conversation')
  const [busy, setBusy] = useState(false)
  const [visibleCount, setVisibleCount] = useState(DEFAULT_VISIBLE_TURNS)
  const [fileSummary, setFileSummary] = useState<TurnFileSummaryItem[] | null>(null)
  const [conflict, setConflict] = useState<{ messageId: number; conflicts: Array<{ path: string; reason: string }> } | null>(null)
  const [latest, setLatest] = useState<RollbackResponse | null>(null)
  const [undoing, setUndoing] = useState(false)

  // 打开时拉检查点 + 可撤销回退；关闭时复位临时态
  useEffect(() => {
    if (!open || !conversationId) return
    void loadCheckpoints(conversationId)
    setExpanded(new Set())
    setVisibleCount(DEFAULT_VISIBLE_TURNS)
    setScope('conversation')
    setFileSummary(null)
    setConflict(null)
    void getLatestRollback(conversationId)
      .then((res) => setLatest(res.undoable ? res.rollback : null))
      .catch(() => setLatest(null))
  }, [open, conversationId, loadCheckpoints])

  // 选中某一轮后取该轮的文件清单（决定范围默认值与预览）
  useEffect(() => {
    if (!confirmTurn || !window.nova?.isElectron) {
      setFileSummary(null)
      return
    }
    const messageId = confirmTurn.checkpoint.messageId
    if (messageId === null) {
      setFileSummary([])
      return
    }
    let cancelled = false
    void window.nova.fileTurns
      .summary(conversationId, messageId)
      .then((list) => {
        if (cancelled) return
        setFileSummary(list)
        setScope(list.length > 0 ? 'both' : 'conversation')
      })
      .catch(() => {
        if (!cancelled) setFileSummary([])
      })
    return () => {
      cancelled = true
    }
  }, [confirmTurn, conversationId])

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
      setConfirmTurn(turn)
    },
    [isStreaming]
  )

  const handleConfirm = useCallback(async () => {
    if (!confirmTurn) return
    setBusy(true)
    const messageId = confirmTurn.checkpoint.messageId
    try {
      const res = await rollback(conversationId, confirmTurn.checkpoint.id, scope)

      let fileNote = ''
      if (res.fileRestoreRequired && messageId !== null && window.nova?.isElectron) {
        const restored = await window.nova.fileTurns.restore(conversationId, messageId, 'back', false)
        if (!restored.available) {
          fileNote = '；该轮没有文件快照，文件未还原'
        } else if (restored.conflicts.length > 0) {
          // 对话已回退，文件留待用户决定：不能假装成功
          setConflict({ messageId, conflicts: restored.conflicts })
          setBusy(false)
          return
        } else {
          fileNote = `；还原 ${restored.restored} 个文件`
          if (restored.removed > 0) fileNote += `、删除 ${restored.removed} 个新建文件`
          if (restored.skipped > 0) fileNote += `、跳过 ${restored.skipped} 个`
        }
      }

      const scopeText = scope === 'conversation' ? '对话' : scope === 'files' ? '文件' : '对话与文件'
      showToast(
        'success',
        `已回退到第 ${confirmTurn.ordinal} 轮之前（${scopeText}）：撤销 ${res.deletedMessages} 条消息${fileNote}`
      )
      setConfirmTurn(null)
      onOpenChange(false)
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : '回退失败，请重试')
    } finally {
      setBusy(false)
    }
  }, [confirmTurn, conversationId, scope, rollback, onOpenChange])

  const resolveConflicts = useCallback(
    async (force: boolean) => {
      if (!conflict) return
      setBusy(true)
      try {
        if (force) {
          const res = await window.nova.fileTurns.restore(conversationId, conflict.messageId, 'back', true)
          showToast('success', `已强制还原 ${res.restored} 个文件，跳过 ${res.skipped} 个`)
        } else {
          showToast('success', '已跳过冲突文件，对话回退已完成')
        }
        setConflict(null)
        setConfirmTurn(null)
        onOpenChange(false)
      } catch (err) {
        showToast('error', err instanceof Error ? err.message : '文件还原失败')
      } finally {
        setBusy(false)
      }
    },
    [conflict, conversationId, onOpenChange]
  )

  const handleUndo = useCallback(async () => {
    if (!latest) return
    setUndoing(true)
    try {
      const res = await undoRollback(conversationId, latest.rollbackId)
      // 撤销后该轮已恢复，输入框里还留着它的提问：清掉，避免误发重复内容
      useChatStore
        .getState()
        .resetComposer(conversationId, latest.userMessageContent ?? undefined)
      if (res.fileMessageId !== null && window.nova?.isElectron) {
        const forward = await window.nova.fileTurns.restore(conversationId, res.fileMessageId, 'forward', false)
        if (forward.available && forward.conflicts.length > 0) {
          showToast('error', `已恢复对话，但 ${forward.conflicts.length} 个文件在此期间被改过，未覆盖`)
        }
      }
      setLatest(null)
      showToast('success', `已撤销回退：恢复 ${res.restoredMessages} 条消息`)
      onOpenChange(false)
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : '撤销失败')
    } finally {
      setUndoing(false)
    }
  }, [latest, conversationId, undoRollback, onOpenChange])

  const revokeCount = confirmTurn ? turns.length - confirmTurn.ordinal + 1 : 0
  const filesAvailable = (fileSummary?.length ?? 0) > 0

  return (
    <>
      <Modal isOpen={open} onClose={() => !busy && onOpenChange(false)} title="历史" size="md">
        {latest && (
          <div className="mb-3 flex items-start gap-3 rounded-lg border border-border bg-surface-sunken px-3 py-2">
            <Undo2 className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <p className="text-sm text-foreground">最近一次回退仍可撤销</p>
              <p className="mt-0.5 text-xs text-muted-foreground">
                撤销会恢复被删的消息与文件（记忆不恢复），7 天内有效
              </p>
            </div>
            <Button variant="outline" size="sm" isLoading={undoing} disabled={undoing} onClick={() => void handleUndo()}>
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
        isOpen={confirmTurn !== null}
        onClose={() => !busy && setConfirmTurn(null)}
        title={confirmTurn ? `回退到第 ${confirmTurn.ordinal} 轮之前` : '确认回退'}
        size="sm"
        closeOnOverlayClick={!busy}
      >
        <div className="space-y-4">
          <div className="rounded-md bg-surface-sunken px-3 py-2">
            <p className="text-xs text-muted-foreground">将撤销的提问</p>
            <p className="mt-0.5 line-clamp-3 text-sm text-foreground">
              {confirmTurn ? questionText(confirmTurn.checkpoint.label) : ''}
            </p>
            {revokeCount > 1 && (
              <p className="mt-1.5 text-xs text-muted-foreground">连同之后的 {revokeCount - 1} 轮一并撤销</p>
            )}
          </div>

          {fileSummary === null ? (
            <p className="text-xs text-muted-foreground">正在读取该轮的文件快照…</p>
          ) : fileSummary.length > 0 ? (
            <div className="rounded-md border border-border px-3 py-2">
              <p className="text-xs text-muted-foreground">该轮改动 {fileSummary.length} 个文件</p>
              <ul className="mt-1 space-y-0.5">
                {fileSummary.slice(0, 6).map((f) => (
                  <li key={f.path} className="flex items-center gap-2 text-xs text-foreground">
                    <span className="shrink-0 text-muted-foreground">{FILE_KIND_LABEL[f.kind]}</span>
                    <span className="truncate">{f.path}</span>
                    {!f.available && <span className="shrink-0 text-muted-foreground">（内容未存）</span>}
                  </li>
                ))}
              </ul>
              {fileSummary.length > 6 && (
                <p className="mt-1 text-xs text-muted-foreground">另有 {fileSummary.length - 6} 个文件…</p>
              )}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">该轮没有经过内置文件工具的文件改动。</p>
          )}

          <div className="space-y-2">
            <p className="text-xs font-medium text-muted-foreground">回退范围</p>
            <ScopeOption
              value="conversation"
              current={scope}
              onChange={setScope}
              title="对话 + 智能体状态"
              desc="删除该轮及之后的消息、记忆与产物；文件不动"
            />
            <ScopeOption
              value="both"
              current={scope}
              onChange={setScope}
              title="对话 + 文件"
              desc="在上一项基础上，同时把文件还原到该轮之前"
              disabled={!filesAvailable}
              hint={filesAvailable ? undefined : '该轮没有可还原的文件快照'}
            />
            <ScopeOption
              value="files"
              current={scope}
              onChange={setScope}
              title="仅文件"
              desc="保留对话，只把文件还原到该轮之前"
              disabled={!filesAvailable}
              hint={filesAvailable ? undefined : '该轮没有可还原的文件快照'}
            />
          </div>

          <p className="text-xs text-muted-foreground">
            {scope === 'files'
              ? '对话不会被删除，提问也不会回填。'
              : '该轮提问会填回输入框，不会自动发送。'}
            命令行、MCP 与你在编辑器里的改动不参与回退。
          </p>

          <div className="flex justify-end gap-3">
            <Button variant="outline" size="md" disabled={busy} onClick={() => setConfirmTurn(null)}>
              取消
            </Button>
            <Button variant="primary" size="md" isLoading={busy} disabled={busy} onClick={() => void handleConfirm()}>
              确认回退
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={conflict !== null}
        onClose={() => !busy && resolveConflicts(false)}
        title="部分文件已被修改"
        size="sm"
        closeOnOverlayClick={false}
      >
        <div className="space-y-4">
          <div className="flex items-start gap-3">
            <FileWarning className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
            <p className="text-sm text-foreground">
              对话已回退，但下面这些文件在该轮之后被修改过。覆盖会丢掉这些修改。
            </p>
          </div>
          <ul className="max-h-40 space-y-1 overflow-y-auto rounded-md bg-surface-sunken px-3 py-2">
            {conflict?.conflicts.map((c) => (
              <li key={c.path} className="text-xs text-foreground">
                <span className="block truncate">{c.path}</span>
                <span className="text-muted-foreground">{c.reason}</span>
              </li>
            ))}
          </ul>
          <div className="flex justify-end gap-3">
            <Button variant="outline" size="md" disabled={busy} onClick={() => void resolveConflicts(false)}>
              跳过这些文件
            </Button>
            <Button variant="primary" size="md" isLoading={busy} disabled={busy} onClick={() => void resolveConflicts(true)}>
              仍然覆盖
            </Button>
          </div>
        </div>
      </Modal>
    </>
  )
}

/** 范围单选项：禁用项保留可见（让用户知道有三档），并说明原因。 */
function ScopeOption({
  value,
  current,
  onChange,
  title,
  desc,
  disabled = false,
  hint
}: {
  value: RollbackScope
  current: RollbackScope
  onChange: (v: RollbackScope) => void
  title: string
  desc: string
  disabled?: boolean
  hint?: string
}) {
  const active = current === value
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onChange(value)}
      className={cn(
        'flex w-full items-start gap-3 rounded-lg border px-3 py-2 text-left transition-colors',
        disabled
          ? 'cursor-not-allowed border-border bg-card opacity-50'
          : active
            ? 'border-accent bg-accent/5'
            : 'border-border bg-card hover:border-accent'
      )}
    >
      <span
        className={cn(
          'mt-1 h-3 w-3 shrink-0 rounded-full border',
          active && !disabled ? 'border-accent bg-accent' : 'border-border'
        )}
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2 text-sm text-foreground">
          {title}
          {active && !disabled && (
            <Badge variant="success" className="shrink-0">
              已选
            </Badge>
          )}
        </span>
        <span className="mt-0.5 block text-xs text-muted-foreground">{desc}</span>
        {disabled && hint && <span className="mt-0.5 block text-xs text-muted-foreground/70">{hint}</span>}
      </span>
    </button>
  )
}
