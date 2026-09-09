import { useState, useMemo, useCallback } from 'react'
import { AlertTriangle, Check, X } from 'lucide-react'
import { Modal, Button, Textarea, Badge } from '@/components/ui'
import { showToast } from '@/components/ui'
import { useChatStore } from '@/stores/chatStore'
import { DANGEROUS_TOOLS } from '@/utils/constants'
import type { SSEEvent } from '@shared/types'

// ──────────────────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────────────────

export interface ApprovalDialogProps {
  conversationId: number
}

// ──────────────────────────────────────────────────────────────────────────
// Helper: describe what the tool will do
// ──────────────────────────────────────────────────────────────────────────

const TOOL_ACTION_MAP: Record<string, string> = {
  delete_file: '删除文件',
  run_command: '执行命令',
  write_file: '写入文件',
  edit_file: '编辑文件',
  create_file: '创建文件'
}

function getToolAction(toolName?: string): string {
  if (!toolName) return '执行操作'
  return TOOL_ACTION_MAP[toolName] ?? toolName
}

// ──────────────────────────────────────────────────────────────────────────
// Helper: parse and format arguments for display
// ──────────────────────────────────────────────────────────────────────────

interface FormattedArg {
  key: string
  value: string
}

const ARG_KEY_LABELS: Record<string, string> = {
  path: '路径',
  command: '命令',
  content: '内容',
  oldText: '原文本',
  newText: '新文本',
  cwd: '工作目录'
}

function formatArguments(raw?: string | Record<string, unknown>): FormattedArg[] {
  if (!raw) return []

  // Arguments may arrive either as a JSON string or as a parsed object
  // (depending on the backend). Normalize both to a plain record.
  let obj: Record<string, unknown>
  if (typeof raw === 'object') {
    obj = raw
  } else {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return [{ key: '参数', value: raw }]
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return [{ key: '参数', value: String(parsed) }]
    }
    obj = parsed as Record<string, unknown>
  }

  return Object.entries(obj).map(([key, val]) => ({
    key: ARG_KEY_LABELS[key] ?? key,
    value:
      typeof val === 'string'
        ? val
        : typeof val === 'object' && val !== null
          ? JSON.stringify(val)
          : String(val)
  }))
}

// ──────────────────────────────────────────────────────────────────────────
// Component
// ──────────────────────────────────────────────────────────────────────────

export function ApprovalDialog({ conversationId }: ApprovalDialogProps) {
  const pendingApproval = useChatStore((s) => s.pendingApproval)
  const submitApproval = useChatStore((s) => s.submitApproval)

  const [notes, setNotes] = useState('')
  const [submitting, setSubmitting] = useState(false)

  const event = pendingApproval as SSEEvent | null
  const isOpen = event !== null

  const toolName = event?.toolName
  const action = getToolAction(toolName)
  const isDangerous = toolName
    ? DANGEROUS_TOOLS.includes(toolName)
    : false

  const args = useMemo(
    () => formatArguments(event?.arguments),
    [event?.arguments]
  )

  const handleSubmit = useCallback(
    async (approved: boolean) => {
      if (!event?.toolCallId) return

      setSubmitting(true)
      try {
        await submitApproval(
          conversationId,
          event.toolCallId,
          approved,
          notes.trim() || undefined
        )
        showToast(
          approved ? 'success' : 'info',
          approved ? '已批准操作' : '已拒绝操作'
        )
      } catch {
        showToast('error', '提交审批失败，请重试')
      } finally {
        setSubmitting(false)
        setNotes('')
      }
    },
    [event, conversationId, submitApproval, notes]
  )

  // Reset notes when the dialog closes
  const handleClose = useCallback(() => {
    setNotes('')
  }, [])

  if (!event) return null

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      title="操作审批"
      size="md"
      closeOnOverlayClick={false}
    >
      {/* ── Warning banner ── */}
      <div className="mb-4 flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-destructive/15">
          <AlertTriangle className="h-5 w-5 text-destructive" />
        </div>
        <div className="flex-1">
          <p className="text-sm font-semibold text-foreground">
            {action}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            AI 助手请求执行以下操作，请确认是否批准。
          </p>
        </div>
        {isDangerous && (
          <Badge variant="error">危险</Badge>
        )}
      </div>

      {/* ── Tool info ── */}
      <div className="mb-4 space-y-3">
        <div>
          <span className="text-xs font-medium text-muted-foreground">
            工具名称
          </span>
          <p className="mt-0.5 font-mono text-sm text-foreground">
            {toolName ?? 'unknown'}
          </p>
        </div>

        {args.length > 0 && (
          <div>
            <span className="text-xs font-medium text-muted-foreground">
              参数
            </span>
            <dl className="mt-1 space-y-1 rounded-md bg-muted/50 px-3 py-2 font-mono text-xs">
              {args.map((arg) => (
                <div key={arg.key} className="flex gap-2">
                  <dt className="shrink-0 font-medium text-muted-foreground">
                    {arg.key}:
                  </dt>
                  <dd className="break-all text-foreground">{arg.value}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}
      </div>

      {/* ── Optional notes ── */}
      <div className="mb-5">
        <label className="mb-1.5 block text-sm font-medium text-foreground">
          备注（可选）
        </label>
        <Textarea
          variant="default"
          placeholder="添加审批备注..."
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          rows={3}
          className="text-sm"
        />
      </div>

      {/* ── Action buttons ── */}
      <div className="flex justify-end gap-3">
        <Button
          variant="outline"
          size="md"
          leftIcon={<X className="h-4 w-4" />}
          disabled={submitting}
          onClick={() => void handleSubmit(false)}
        >
          拒绝
        </Button>
        <Button
          variant="primary"
          size="md"
          leftIcon={<Check className="h-4 w-4" />}
          isLoading={submitting}
          disabled={submitting}
          onClick={() => void handleSubmit(true)}
        >
          批准
        </Button>
      </div>
    </Modal>
  )
}
