import { useCallback, useEffect, useState } from 'react'
import { FileWarning } from 'lucide-react'
import { Modal, Button, Badge, showToast } from '@/components/ui'
import { useConversationStore } from '@/stores/conversationStore'
import { cn } from '@/utils/cn'
import type { RollbackTarget } from '@/utils/rollback'
import type { RollbackScope, TurnFileSummary, TurnFileSummaryItem } from '@shared/types'

/**
 * 回退确认弹窗（单时间线 · 破坏式）。
 *
 * <p>历史面板与消息悬浮操作条共用同一份确认流程 —— 否则两处入口各写一套，
 * 迟早出现「面板里能选仅文件、消息上却不能」这类分叉。</p>
 *
 * <p>流程：读取该轮文件快照 → 用户选范围 → 后端事务删消息/检查点/记忆 →
 * 本机按快照反向还原文件 → 冲突时二次确认（覆盖 / 跳过）。</p>
 */

export interface RollbackConfirmDialogProps {
  target: RollbackTarget | null
  /** 关闭弹窗（未执行或执行完成都走这里）。 */
  onClose: () => void
  /** 回退成功后回调（历史面板据此关闭整个面板）。 */
  onDone?: () => void
}

const FILE_KIND_LABEL: Record<TurnFileSummaryItem['kind'], string> = {
  created: '新建',
  modified: '修改',
  deleted: '删除'
}

export function RollbackConfirmDialog({
  target,
  onClose,
  onDone
}: RollbackConfirmDialogProps) {
  const rollback = useConversationStore((s) => s.rollback)

  const [scope, setScope] = useState<RollbackScope>('conversation')
  const [busy, setBusy] = useState(false)
  const [fileSummary, setFileSummary] = useState<TurnFileSummary | null>(null)
  const [conflict, setConflict] = useState<{
    messageId: number
    conflicts: Array<{ path: string; reason: string }>
  } | null>(null)

  // 每轮打开时复位范围与快照预览（上一轮的选择不该带进来）
  useEffect(() => {
    if (!target) return
    setScope('conversation')
    setFileSummary(null)
    setConflict(null)

    if (!window.nova?.isElectron || target.messageId === null) {
      setFileSummary({ available: false, items: [] })
      return
    }
    let cancelled = false
    void window.nova.fileTurns
      .summary(target.conversationId, target.messageId)
      .then((summary) => {
        if (cancelled) return
        setFileSummary(summary)
        setScope(summary.items.length > 0 ? 'both' : 'conversation')
      })
      .catch(() => {
        if (!cancelled) setFileSummary({ available: false, items: [] })
      })
    return () => {
      cancelled = true
    }
  }, [target])

  const handleConfirm = useCallback(async () => {
    if (!target) return
    setBusy(true)
    const { conversationId, checkpointId, messageId, ordinal } = target
    try {
      const res = await rollback(conversationId, checkpointId, scope)

      let fileNote = ''
      if (res.fileRestoreRequired && messageId !== null && window.nova?.isElectron) {
        const restored = await window.nova.fileTurns.restore(
          conversationId,
          messageId,
          'back',
          false
        )
        if (!restored.available) {
          fileNote = '；该轮没有文件快照，文件未还原'
        } else if (restored.conflicts.length > 0) {
          // 对话已经回退了，文件留待用户决定：不能假装成功
          setConflict({ messageId, conflicts: restored.conflicts })
          setBusy(false)
          return
        } else {
          fileNote = `；还原 ${restored.restored} 个文件`
          if (restored.removed > 0) fileNote += `、删除 ${restored.removed} 个新建文件`
          if (restored.skipped > 0) fileNote += `、跳过 ${restored.skipped} 个`
        }
      }

      const scopeText =
        scope === 'conversation' ? '对话' : scope === 'files' ? '文件' : '对话与文件'
      showToast(
        'success',
        `已回退到第 ${ordinal} 轮之前（${scopeText}）：撤销 ${res.deletedMessages} 条消息${fileNote}`
      )
      onClose()
      onDone?.()
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : '回退失败，请重试')
    } finally {
      setBusy(false)
    }
  }, [target, scope, rollback, onClose, onDone])

  const resolveConflicts = useCallback(
    async (force: boolean) => {
      if (!conflict || !target) return
      setBusy(true)
      try {
        if (force) {
          const res = await window.nova.fileTurns.restore(
            target.conversationId,
            conflict.messageId,
            'back',
            true
          )
          showToast('success', `已强制还原 ${res.restored} 个文件，跳过 ${res.skipped} 个`)
        } else {
          showToast('success', '已跳过冲突文件，对话回退已完成')
        }
        setConflict(null)
        onClose()
        onDone?.()
      } catch (err) {
        showToast('error', err instanceof Error ? err.message : '文件还原失败')
      } finally {
        setBusy(false)
      }
    },
    [conflict, target, onClose, onDone]
  )

  const filesAvailable = (fileSummary?.items.length ?? 0) > 0

  return (
    <>
      <Modal
        isOpen={target !== null}
        onClose={() => !busy && onClose()}
        title={target ? `回退到第 ${target.ordinal} 轮之前` : '确认回退'}
        size="sm"
        closeOnOverlayClick={!busy}
      >
        <div className="space-y-4">
          <div className="rounded-md bg-surface-sunken px-3 py-2">
            <p className="text-xs text-muted-foreground">将撤销的提问</p>
            <p className="mt-0.5 line-clamp-3 text-sm text-foreground">
              {target?.question ?? ''}
            </p>
            {(target?.restCount ?? 0) > 0 && (
              <p className="mt-1.5 text-xs text-muted-foreground">
                连同之后的 {target?.restCount} 轮一并撤销
              </p>
            )}
          </div>

          {fileSummary === null ? (
            <p className="text-xs text-muted-foreground">正在读取该轮的文件快照…</p>
          ) : fileSummary.items.length > 0 ? (
            <div className="rounded-md border border-border px-3 py-2">
              <p className="text-xs text-muted-foreground">
                该轮改动 {fileSummary.items.length} 个文件
              </p>
              <ul className="mt-1 space-y-0.5">
                {fileSummary.items.slice(0, 6).map((f) => (
                  <li key={f.path} className="flex items-center gap-2 text-xs text-foreground">
                    <span className="shrink-0 text-muted-foreground">{FILE_KIND_LABEL[f.kind]}</span>
                    <span className="truncate">{f.path}</span>
                    {!f.available && <span className="shrink-0 text-muted-foreground">（内容未存）</span>}
                  </li>
                ))}
              </ul>
              {fileSummary.items.length > 6 && (
                <p className="mt-1 text-xs text-muted-foreground">
                  另有 {fileSummary.items.length - 6} 个文件…
                </p>
              )}
            </div>
          ) : (
            // 两种情况必须分开说：没有快照 ≠ 这轮没改文件
            <p className="text-xs text-muted-foreground">
              {fileSummary.available
                ? '该轮没有改动文件（没有通过内置文件工具写过、改过或删过文件）。'
                : '该轮没有文件快照——功能上线前的旧对话，或快照已超过保留期（50 轮 / 30 天）。只能回退对话。'}
            </p>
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
              hint={filesAvailable ? undefined : fileSummary?.available ? '该轮没有改动文件' : '该轮没有文件快照'}
            />
            <ScopeOption
              value="files"
              current={scope}
              onChange={setScope}
              title="仅文件"
              desc="保留对话，只把文件还原到该轮之前"
              disabled={!filesAvailable}
              hint={filesAvailable ? undefined : fileSummary?.available ? '该轮没有改动文件' : '该轮没有文件快照'}
            />
          </div>

          <p className="text-xs text-muted-foreground">
            {scope === 'files'
              ? '对话不会被删除，提问也不会回填。'
              : '该轮提问会填回输入框，不会自动发送。'}
            命令行、MCP 与你在编辑器里的改动不参与回退。
          </p>

          <div className="flex justify-end gap-3">
            <Button variant="outline" size="md" disabled={busy} onClick={onClose}>
              取消
            </Button>
            <Button
              variant="primary"
              size="md"
              isLoading={busy}
              disabled={busy}
              onClick={() => void handleConfirm()}
            >
              确认回退
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={conflict !== null}
        onClose={() => !busy && void resolveConflicts(false)}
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
            <Button
              variant="primary"
              size="md"
              isLoading={busy}
              disabled={busy}
              onClick={() => void resolveConflicts(true)}
            >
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
