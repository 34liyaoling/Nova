import { useCallback, useEffect, useRef, useState } from 'react'
import { FileWarning } from 'lucide-react'
import { Modal, Button, Badge, showToast } from '@/components/ui'
import { useConversationStore } from '@/stores/conversationStore'
import { cn } from '@/utils/cn'
import { fileTurnIdsForRollback } from '@/utils/rollback'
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
  const checkpoints = useConversationStore((s) => s.checkpoints)

  const [scope, setScope] = useState<RollbackScope>('conversation')
  const [busy, setBusy] = useState(false)
  const [fileSummary, setFileSummary] = useState<TurnFileSummary | null>(null)
  const [conflict, setConflict] = useState<{
    turnIds: number[]
    conflicts: Array<{ path: string; reason: string }>
  } | null>(null)
  /** 用户是否自己点过范围：点过就不再被「快照读取完成」自动改选。 */
  const scopeTouchedRef = useRef(false)

  const selectScope = useCallback((value: RollbackScope) => {
    scopeTouchedRef.current = true
    setScope(value)
  }, [])

  // 每轮打开时复位范围与快照预览（上一轮的选择不该带进来）
  useEffect(() => {
    if (!target) return
    scopeTouchedRef.current = false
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
        // 有文件可还原时才默认选「对话 + 文件」；用户已经手动选过就不覆盖
        if (!scopeTouchedRef.current) {
          setScope(summary.items.length > 0 ? 'both' : 'conversation')
        }
      })
      .catch(() => {
        if (!cancelled) setFileSummary({ available: false, items: [] })
      })
    return () => {
      cancelled = true
    }
  }, [target])

  /**
   * 逐轮还原文件（turnIds 已按「新 → 旧」排好，最后一个是回退目标轮本人）。
   *
   * <p>单轮还原是**逐文件**语义：被外部改过的文件跳过并上报，其余照常还原。这里把各轮
   * 冲突聚合起来交给用户一次性决定（覆盖 / 跳过），避免「对话回退了、文件只还原一半」
   * 却不告知。</p>
   */
  const restoreTurns = useCallback(
    async (turnIds: number[], force: boolean) => {
      const empty = {
        available: false,
        restored: 0,
        removed: 0,
        skipped: 0,
        missing: 0,
        conflicts: [] as Array<{ path: string; reason: string }>
      }
      if (!target || !window.nova?.isElectron) return empty
      let available = false
      let restored = 0
      let removed = 0
      let skipped = 0
      /** 没有任何快照的轮次（旧会话 / 超过 50 轮 / 30 天保留期），静默吞掉会让人以为全还原了。 */
      let missing = 0
      const conflicts: Array<{ path: string; reason: string }> = []
      for (const messageId of turnIds) {
        const r = await window.nova.fileTurns.restore(
          target.conversationId,
          messageId,
          'back',
          force
        )
        if (!r.available) missing += 1
        available = available || r.available
        restored += r.restored
        removed += r.removed
        skipped += r.skipped
        conflicts.push(...r.conflicts)
      }
      return { available, restored, removed, skipped, missing, conflicts }
    },
    [target]
  )

  const handleConfirm = useCallback(async () => {
    if (!target) return
    setBusy(true)
    const { conversationId, checkpointId, ordinal } = target
    try {
      const res = await rollback(conversationId, checkpointId, scope)

      let fileNote = ''
      if (res.fileRestoreRequired && window.nova?.isElectron) {
        // git 快照按「目标轮」一次逐文件还原，覆盖该轮及其之后全部改动；
        // 逐文件清单没有跨轮基线，才需要逐轮反序还原。
        const gitMode = fileSummary?.source === 'git' && target.messageId !== null
        const turnIds =
          gitMode && target.messageId !== null
            ? [target.messageId]
            : fileTurnIdsForRollback(checkpoints, checkpointId)
        const outcome = await restoreTurns(turnIds, false)
        if (!outcome.available) {
          fileNote =
            turnIds.length === 0
              ? '；该轮没有文件快照，文件未还原'
              : '；相关轮次均无文件快照，文件未还原'
        } else if (outcome.conflicts.length > 0) {
          // 对话已经回退了，文件留待用户决定：不能假装成功
          setConflict({ turnIds, conflicts: outcome.conflicts })
          setBusy(false)
          return
        } else {
          fileNote = `；还原 ${outcome.restored} 个文件`
          if (outcome.removed > 0) fileNote += `、删除 ${outcome.removed} 个新建文件`
          if (outcome.skipped > 0) fileNote += `、跳过 ${outcome.skipped} 个`
          if (outcome.missing > 0) {
            fileNote += `；另有 ${outcome.missing} 轮无快照未还原（旧会话或超过保留期）`
          }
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
  }, [target, scope, rollback, checkpoints, restoreTurns, onClose, onDone])

  const resolveConflicts = useCallback(
    async (force: boolean) => {
      if (!conflict) return
      setBusy(true)
      try {
        if (force) {
          const res = await restoreTurns(conflict.turnIds, true)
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
    [conflict, restoreTurns, onClose, onDone]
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
              {(target?.restCount ?? 0) > 0 && (
                <p className="mt-1 text-xs text-muted-foreground">
                  之后 {target?.restCount} 轮改动过的文件也会按轮次一并还原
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
              onChange={selectScope}
              title="对话 + 智能体状态"
              desc="删除该轮及之后的消息、记忆与产物；文件不动"
            />
            <ScopeOption
              value="both"
              current={scope}
              onChange={selectScope}
              title="对话 + 文件"
              desc="在上一项基础上，同时把文件还原到该轮之前"
              disabled={!filesAvailable}
              hint={filesAvailable ? undefined : fileSummary?.available ? '该轮没有改动文件' : '该轮没有文件快照'}
            />
            <ScopeOption
              value="files"
              current={scope}
              onChange={selectScope}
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
              // 快照还没读完就确认，等于按「仅对话」执行：用户想还原的文件会被静默跳过
              disabled={busy || fileSummary === null}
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
