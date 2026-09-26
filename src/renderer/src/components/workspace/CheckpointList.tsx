import { useState, useEffect, useCallback } from 'react'
import {
  History,
  User,
  MessageSquare,
  Wrench,
  RotateCcw,
  AlertTriangle,
  Clock,
  type LucideIcon
} from 'lucide-react'
import { Modal, Button, Spinner, Badge } from '@/components/ui'
import { showToast } from '@/components/ui'
import { useConversationStore } from '@/stores/conversationStore'
import { cn } from '@/utils/cn'
import type { Checkpoint, CheckpointType } from '@shared/types'

// ──────────────────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────────────────

export interface CheckpointListProps {
  conversationId: number
  /** 受控打开状态：提供时由外部控制（顶栏图标按钮），不再渲染自带触发按钮 */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

// ──────────────────────────────────────────────────────────────────────────
// Checkpoint type → icon mapping
// ──────────────────────────────────────────────────────────────────────────

const CHECKPOINT_ICON_MAP: Record<CheckpointType, LucideIcon> = {
  user_message: User,
  assistant_message: MessageSquare,
  tool_complete: Wrench,
  BACKTRACK_FORK: History
}

const CHECKPOINT_LABEL_MAP: Record<CheckpointType, string> = {
  user_message: '用户消息',
  assistant_message: '助手回复',
  tool_complete: '工具执行',
  BACKTRACK_FORK: '回溯分支'
}

function getCheckpointIcon(type: CheckpointType) {
  return CHECKPOINT_ICON_MAP[type] ?? Wrench
}

// ──────────────────────────────────────────────────────────────────────────
// Relative time formatter
// ──────────────────────────────────────────────────────────────────────────

function formatRelativeTime(iso: string): string {
  const date = new Date(iso)
  const now = new Date()
  const diffMs = now.getTime() - date.getTime()
  const diffMin = Math.floor(diffMs / 60000)
  const diffHr = Math.floor(diffMin / 60)
  const diffDay = Math.floor(diffHr / 24)

  if (diffMin < 1) return '刚刚'
  if (diffMin < 60) return `${diffMin} 分钟前`
  if (diffHr < 24) return `${diffHr} 小时前`
  if (diffDay < 7) return `${diffDay} 天前`
  return date.toLocaleDateString('zh-CN', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

// ──────────────────────────────────────────────────────────────────────────
// Single checkpoint row
// ──────────────────────────────────────────────────────────────────────────

function CheckpointRow({
  checkpoint,
  isLatest,
  onSelect
}: {
  checkpoint: Checkpoint
  isLatest: boolean
  onSelect: (cp: Checkpoint) => void
}) {
  const Icon = getCheckpointIcon(checkpoint.checkpointType)
  const typeLabel = CHECKPOINT_LABEL_MAP[checkpoint.checkpointType] ?? '检查点'

  return (
    <button
      onClick={() => onSelect(checkpoint)}
      className={cn(
        'flex w-full items-start gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors',
        'hover:border-accent hover:bg-accent/5',
        isLatest
          ? 'border-accent/40 bg-accent/5'
          : 'border-border bg-card'
      )}
    >
      {/* Icon */}
      <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-muted">
        <Icon className="h-4 w-4 text-muted-foreground" />
      </div>

      {/* Content */}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">
            {checkpoint.label || typeLabel}
          </span>
          {checkpoint.stepIndex !== null && (
            <Badge variant="default" className="shrink-0">
              #{checkpoint.stepIndex}
            </Badge>
          )}
        </div>

        <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
          <span>{typeLabel}</span>
          <span className="flex items-center gap-0.5">
            <Clock className="h-3 w-3" />
            {formatRelativeTime(checkpoint.createdAt)}
          </span>
        </div>
      </div>

      {isLatest && (
        <Badge variant="success" className="shrink-0">
          当前
        </Badge>
      )}
    </button>
  )
}

// ──────────────────────────────────────────────────────────────────────────
// Main component
// ──────────────────────────────────────────────────────────────────────────

export function CheckpointList({
  conversationId,
  open,
  onOpenChange
}: CheckpointListProps) {
  // 受控（外部提供 open）+ 非受控（默认内部 state）两种模式兼容
  const [internalOpen, setInternalOpen] = useState(false)
  const isOpen = open ?? internalOpen
  const setIsOpen = (v: boolean | ((p: boolean) => boolean)) => {
    if (onOpenChange) {
      onOpenChange(typeof v === 'function' ? v(isOpen) : v)
    } else {
      setInternalOpen(v as boolean)
    }
  }

  const [confirmCp, setConfirmCp] = useState<Checkpoint | null>(null)
  const [backtracking, setBacktracking] = useState(false)

  const checkpoints = useConversationStore((s) => s.checkpoints)
  const isLoading = useConversationStore((s) => s.isLoadingCheckpoints)
  const loadCheckpoints = useConversationStore((s) => s.loadCheckpoints)
  const backtrack = useConversationStore((s) => s.backtrack)

  // Load checkpoints when the modal opens
  useEffect(() => {
    if (isOpen && conversationId) {
      void loadCheckpoints(conversationId)
    }
  }, [isOpen, conversationId, loadCheckpoints])

  const handleSelect = useCallback((cp: Checkpoint) => {
    setConfirmCp(cp)
  }, [])

  const handleConfirmBacktrack = useCallback(async () => {
    if (!confirmCp) return

    setBacktracking(true)
    try {
      await backtrack(conversationId, confirmCp.id)
      showToast('success', '已回溯到指定检查点')
      setConfirmCp(null)
      setIsOpen(false)
    } catch {
      showToast('error', '回溯失败，请重试')
    } finally {
      setBacktracking(false)
    }
  }, [confirmCp, conversationId, backtrack])

  const latestId = checkpoints.length > 0 ? checkpoints[checkpoints.length - 1]?.id : null

  return (
    <>
      {/* ── Checkpoint list modal ── */}
      <Modal
        isOpen={isOpen}
        onClose={() => setIsOpen(false)}
        title="历史检查点"
        size="md"
      >
        {isLoading ? (
          <div className="flex items-center justify-center py-12">
            <Spinner size="lg" />
          </div>
        ) : checkpoints.length === 0 ? (
          <div className="py-12 text-center">
            <History className="mx-auto mb-3 h-8 w-8 text-muted-foreground/50" />
            <p className="text-sm text-muted-foreground">暂无检查点</p>
          </div>
        ) : (
          <div className="max-h-[60vh] space-y-2 overflow-y-auto">
            {/* 回溯点只允许选「用户消息」：列出每个用户消息档作为可回溯位置；渲染时最新在底部 */}
            {checkpoints
              .filter((cp) => cp.checkpointType === 'user_message')
              .map((cp) => (
                <CheckpointRow
                  key={cp.id}
                  checkpoint={cp}
                  isLatest={cp.id === latestId}
                  onSelect={handleSelect}
                />
              ))}
          </div>
        )}

        {checkpoints.length > 0 && (
          <p className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground">
            <AlertTriangle className="h-3.5 w-3.5" />
            点击检查点可回溯到该位置，之后的对话将被删除
          </p>
        )}
      </Modal>

      {/* ── Backtrack confirmation modal ── */}
      <Modal
        isOpen={confirmCp !== null}
        onClose={() => !backtracking && setConfirmCp(null)}
        title="确认回溯"
        size="sm"
        closeOnOverlayClick={!backtracking}
      >
        <div className="space-y-4">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-yellow-500/15">
              <AlertTriangle className="h-5 w-5 text-yellow-600 dark:text-yellow-400" />
            </div>
            <div className="flex-1">
              <p className="text-sm text-foreground">
                确定要回溯到此检查点吗？
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                之后的对话将被删除，此操作不可撤销。
              </p>
            </div>
          </div>

          {confirmCp && (
            <div className="rounded-md bg-muted/50 px-3 py-2">
              <p className="text-xs text-muted-foreground">检查点</p>
              <p className="mt-0.5 text-sm font-medium text-foreground">
                {confirmCp.label || CHECKPOINT_LABEL_MAP[confirmCp.checkpointType]}
              </p>
            </div>
          )}

          <div className="flex justify-end gap-3">
            <Button
              variant="outline"
              size="md"
              disabled={backtracking}
              onClick={() => setConfirmCp(null)}
            >
              取消
            </Button>
            <Button
              variant="destructive"
              size="md"
              leftIcon={<RotateCcw className="h-4 w-4" />}
              isLoading={backtracking}
              disabled={backtracking}
              onClick={() => void handleConfirmBacktrack()}
            >
              确认回溯
            </Button>
          </div>
        </div>
      </Modal>
    </>
  )
}
