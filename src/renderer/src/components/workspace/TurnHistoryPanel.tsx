import { useCallback, useEffect, useMemo, useState } from 'react'
import { History, RotateCcw, ChevronDown, ChevronRight, Clock, Wrench } from 'lucide-react'
import { Modal, Button, Spinner, Badge, showToast } from '@/components/ui'
import { useConversationStore } from '@/stores/conversationStore'
import { useChatStore } from '@/stores/chatStore'
import { cn } from '@/utils/cn'
import type { Checkpoint, RollbackScope } from '@shared/types'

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
 * <p>数据源仍是全量检查点（`GET /conversations/{id}/checkpoints`，不分页）：
 * 消息列表是分页的，按已加载消息画轮次会漏掉早期轮次。</p>
 */

export interface TurnHistoryPanelProps {
  conversationId: number
  open: boolean
  onOpenChange: (open: boolean) => void
}

/** 一轮：一条用户消息 + 其后的工具/助手步骤。 */
interface TurnItem {
  /** 用于 React key 与展开态。 */
  key: string
  checkpoint: Checkpoint
  /** 该轮在会话中的序号（从 1 开始，按时间正序）。 */
  ordinal: number
  /** 该轮内产生的助手/工具档，仅用于展开展示。 */
  steps: Checkpoint[]
}

const DEFAULT_VISIBLE_TURNS = 30

/** 相对时间：与旧面板口径一致，避免用户感知变化。 */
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

/** 提问摘要：去掉后端加的前缀，保留纯问题文本。 */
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

export function TurnHistoryPanel({ conversationId, open, onOpenChange }: TurnHistoryPanelProps) {
  const checkpoints = useConversationStore((s) => s.checkpoints)
  const isLoading = useConversationStore((s) => s.isLoadingCheckpoints)
  const loadError = useConversationStore((s) => s.checkpointsError)
  const loadCheckpoints = useConversationStore((s) => s.loadCheckpoints)
  const rollback = useConversationStore((s) => s.rollback)

  const isStreaming = useChatStore((s) => Boolean(s.runs[conversationId]?.isStreaming))

  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [confirmTurn, setConfirmTurn] = useState<TurnItem | null>(null)
  const [scope, setScope] = useState<RollbackScope>('conversation')
  const [busy, setBusy] = useState(false)
  const [visibleCount, setVisibleCount] = useState(DEFAULT_VISIBLE_TURNS)

  // 打开时拉全量检查点；关闭时复位展开/翻页/范围，避免下次打开残留
  useEffect(() => {
    if (!open || !conversationId) return
    void loadCheckpoints(conversationId)
    setExpanded(new Set())
    setVisibleCount(DEFAULT_VISIBLE_TURNS)
    setScope('conversation')
  }, [open, conversationId, loadCheckpoints])

  const turns = useMemo(() => buildTurns(checkpoints), [checkpoints])
  // 新轮在上：最近发生的事最可能是要撤销的那一轮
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
    try {
      const res = await rollback(conversationId, confirmTurn.checkpoint.id, scope)
      const scopeText =
        scope === 'conversation' ? '对话' : scope === 'files' ? '文件' : '对话与文件'
      showToast(
        'success',
        `已回退到第 ${confirmTurn.ordinal} 轮之前（${scopeText}）：撤销 ${res.deletedMessages} 条消息、${res.deletedCheckpoints} 个检查点`
      )
      setConfirmTurn(null)
      onOpenChange(false)
    } catch (err) {
      const message = err instanceof Error ? err.message : '回退失败，请重试'
      showToast('error', message)
    } finally {
      setBusy(false)
    }
  }, [confirmTurn, conversationId, scope, rollback, onOpenChange])

  const revokeCount = confirmTurn ? turns.length - confirmTurn.ordinal + 1 : 0

  return (
    <>
      <Modal isOpen={open} onClose={() => !busy && onOpenChange(false)} title="历史" size="md">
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
              const open = expanded.has(turn.key)
              return (
                <div key={turn.key} className="rounded-lg border border-border bg-card">
                  <button
                    type="button"
                    onClick={() => askRollback(turn)}
                    className={cn(
                      'group flex w-full items-start gap-3 px-3 py-2.5 text-left transition-colors',
                      'hover:border-accent hover:bg-accent/5 rounded-lg'
                    )}
                    title="回退到这一轮之前"
                  >
                    <span className="mt-0.5 w-8 shrink-0 text-xs text-muted-foreground">
                      #{turn.ordinal}
                    </span>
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
                        {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                        展开该轮步骤
                      </button>
                      {open && (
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
            回退点只能是用户消息；被回退的轮次会从会话中删除（可通过回收站在 7 天内撤销）。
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
              <p className="mt-1.5 text-xs text-muted-foreground">
                连同之后的 {revokeCount - 1} 轮一并撤销
              </p>
            )}
          </div>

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
              disabled
              hint="文件快照能力尚未接入，下一步开放"
            />
            <ScopeOption
              value="files"
              current={scope}
              onChange={setScope}
              title="仅文件"
              desc="保留对话，只把文件还原到该轮之前"
              disabled
              hint="文件快照能力尚未接入，下一步开放"
            />
          </div>

          <p className="text-xs text-muted-foreground">
            该轮提问会填回输入框，不会自动发送。命令行、MCP 与你在编辑器里的改动不参与回退。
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
    </>
  )
}

/** 范围单选项：禁用项保留可见（让用户知道有三档），并说明何时开放。 */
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
