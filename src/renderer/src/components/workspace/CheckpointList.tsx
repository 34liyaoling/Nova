import { useState, useEffect, useCallback, useMemo } from 'react'
import {
  History,
  RotateCcw,
  Clock,
  Check,
  ArrowLeftRight
} from 'lucide-react'
import {
  IconCheckpointUser,
  IconCheckpointAssistant,
  IconCheckpointTool,
  IconCheckpointFork,
  type NovaIcon
} from '@/components/icons/NovaIcons'
import { Modal, Button, Spinner, Badge } from '@/components/ui'
import { showToast } from '@/components/ui'
import { useConversationStore } from '@/stores/conversationStore'
import { getBranches, switchBranch } from '@/services/conversation'
import { cn } from '@/utils/cn'
import type { Checkpoint, CheckpointType, Branch } from '@shared/types'

// ──────────────────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────────────────

export interface CheckpointListProps {
  conversationId: number
  /** 受控打开状态：提供时由外部控制（顶栏图标按钮），不再渲染自带触发按钮 */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

/** 按分支聚合后的渲染分组（主线 branchId=null 在前，其余各回溯分支在后）。 */
interface BranchGroup {
  key: string
  branchId: number | null
  title: string
  checkpoints: Checkpoint[]
  isActive: boolean
  switchable: boolean
}

const MAIN_BRANCH_KEY = 'main'

function branchKeyOf(branchId: number | null): string {
  return branchId == null ? MAIN_BRANCH_KEY : `b-${branchId}`
}

// ──────────────────────────────────────────────────────────────────────────
// Checkpoint type → icon mapping
// ──────────────────────────────────────────────────────────────────────────

const CHECKPOINT_ICON_MAP: Record<CheckpointType, NovaIcon> = {
  user_message: IconCheckpointUser,
  assistant_message: IconCheckpointAssistant,
  tool_complete: IconCheckpointTool,
  BACKTRACK_FORK: IconCheckpointFork
}

const CHECKPOINT_LABEL_MAP: Record<CheckpointType, string> = {
  user_message: '用户消息',
  assistant_message: '助手回复',
  tool_complete: '工具执行',
  BACKTRACK_FORK: '回溯分支'
}

function getCheckpointIcon(type: CheckpointType) {
  return CHECKPOINT_ICON_MAP[type] ?? IconCheckpointTool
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
  onSelect
}: {
  checkpoint: Checkpoint
  onSelect: (cp: Checkpoint) => void
}) {
  const Icon = getCheckpointIcon(checkpoint.checkpointType)
  const typeLabel = CHECKPOINT_LABEL_MAP[checkpoint.checkpointType] ?? '检查点'
  // 缺少 recoverable 字段的旧数据按可回溯处理（兼容）
  const recoverable = checkpoint.recoverable !== false

  return (
    <button
      onClick={() => recoverable && onSelect(checkpoint)}
      disabled={!recoverable}
      title={recoverable ? undefined : '该检查点缺少快照锚点，不可回溯'}
      className={cn(
        'flex w-full items-start gap-3 rounded-lg border px-3 py-2.5 text-left shadow-elevation-1 transition-colors',
        recoverable
          ? 'border-border bg-card hover:border-accent hover:bg-accent/5'
          : 'cursor-not-allowed border-border bg-card opacity-50'
      )}
    >
      {/* Icon */}
      <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md">
        <Icon className="h-4 w-4 text-foreground" />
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
          {!recoverable && <span>不可回溯</span>}
        </div>
      </div>
    </button>
  )
}

// ──────────────────────────────────────────────────────────────────────────
// Branch group header (title + 当前 badge + 切回该分支 按钮)
// ──────────────────────────────────────────────────────────────────────────

function BranchGroupHeader({
  group,
  switching,
  onSwitch
}: {
  group: BranchGroup
  switching: boolean
  onSwitch: (group: BranchGroup) => void
}) {
  const canSwitch = !group.isActive && group.switchable
  const title = group.isActive
    ? '这是当前活动分支'
    : group.switchable
      ? undefined
      : '该分支暂无可切换的消息节点'

  return (
    <div className="mb-2 flex items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <IconCheckpointFork className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="truncate text-sm font-semibold text-foreground">
          {group.title}
        </span>
        {group.isActive && (
          <Badge variant="success" className="shrink-0">
            当前
          </Badge>
        )}
      </div>

      <Button
        variant="ghost"
        size="sm"
        className="shrink-0"
        disabled={!canSwitch}
        isLoading={switching}
        title={title}
        leftIcon={
          group.isActive ? (
            <Check className="h-3.5 w-3.5" />
          ) : (
            <ArrowLeftRight className="h-3.5 w-3.5" />
          )
        }
        onClick={() => canSwitch && onSwitch(group)}
      >
        {group.isActive ? '当前分支' : '切回该分支'}
      </Button>
    </div>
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
  const [branches, setBranches] = useState<Branch[]>([])
  const [switchingKey, setSwitchingKey] = useState<string | null>(null)

  const checkpoints = useConversationStore((s) => s.checkpoints)
  const isLoading = useConversationStore((s) => s.isLoadingCheckpoints)
  const loadError = useConversationStore((s) => s.checkpointsError)
  const loadCheckpoints = useConversationStore((s) => s.loadCheckpoints)
  const backtrack = useConversationStore((s) => s.backtrack)
  const refreshCurrentMessages = useConversationStore((s) => s.refreshCurrentMessages)

  // Load checkpoints + branches when the modal opens
  useEffect(() => {
    if (!isOpen || !conversationId) return

    void loadCheckpoints(conversationId)

    let cancelled = false
    void getBranches(conversationId)
      .then((list) => {
        if (!cancelled) setBranches(list)
      })
      .catch(() => {
        // 分支列表拉取失败：不阻断检查点展示，仅无活动分支高亮/切换入口
        if (!cancelled) setBranches([])
      })

    return () => {
      cancelled = true
    }
  }, [isOpen, conversationId, loadCheckpoints])

  const branchMap = useMemo(() => {
    const map = new Map<string, Branch>()
    for (const b of branches) map.set(branchKeyOf(b.branchId), b)
    return map
  }, [branches])

  const groups = useMemo<BranchGroup[]>(() => {
    const byBranch = new Map<string, Checkpoint[]>()
    for (const cp of checkpoints) {
      const key = branchKeyOf(cp.branchId)
      const list = byBranch.get(key)
      if (list) list.push(cp)
      else byBranch.set(key, [cp])
    }

    const result: BranchGroup[] = []

    // 主线在前
    const mainCps = byBranch.get(MAIN_BRANCH_KEY)
    if (mainCps && mainCps.length > 0) {
      const mainBranch = branchMap.get(MAIN_BRANCH_KEY)
      result.push({
        key: MAIN_BRANCH_KEY,
        branchId: null,
        title: '主线',
        checkpoints: mainCps,
        isActive: mainBranch?.isActive ?? false,
        switchable: mainBranch?.switchable ?? false
      })
    }

    // 各回溯分支：按 branchId 升序（越新越靠后）
    const branchIds = [...byBranch.keys()]
      .filter((k) => k !== MAIN_BRANCH_KEY)
      .map((k) => Number(k.slice(2)))
      .sort((a, b) => a - b)

    for (const id of branchIds) {
      const fork = checkpoints.find((cp) => cp.id === id)
      const branch = branchMap.get(branchKeyOf(id))
      result.push({
        key: branchKeyOf(id),
        branchId: id,
        title: fork?.label || `回溯分支 #${id}`,
        checkpoints: byBranch.get(branchKeyOf(id)) ?? [],
        isActive: branch?.isActive ?? false,
        switchable: branch?.switchable ?? false
      })
    }

    return result
  }, [checkpoints, branchMap])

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

  const handleSwitchBranch = useCallback(
    async (group: BranchGroup) => {
      if (group.isActive || !group.switchable) return

      setSwitchingKey(group.key)
      try {
        // 纯切换：后端不生成、不增删消息；前端刷新活动路径消息与检查点
        await switchBranch(conversationId, group.branchId)
        await refreshCurrentMessages()
        await loadCheckpoints(conversationId)
        try {
          setBranches(await getBranches(conversationId))
        } catch {
          // 分支列表刷新失败不影响切换结果
        }
        showToast('success', '已切换分支')
      } catch {
        showToast('error', '切换分支失败，请重试')
      } finally {
        setSwitchingKey(null)
      }
    },
    [conversationId, refreshCurrentMessages, loadCheckpoints]
  )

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
        ) : checkpoints.length === 0 ? (
          <div className="py-12 text-center">
            <History className="mx-auto mb-3 h-8 w-8 text-muted-foreground/50" />
            <p className="text-sm text-muted-foreground">暂无检查点</p>
          </div>
        ) : (
          <div className="max-h-[60vh] space-y-5 overflow-y-auto">
            {groups.map((group) => (
              <div key={group.key}>
                <BranchGroupHeader
                  group={group}
                  switching={switchingKey === group.key}
                  onSwitch={handleSwitchBranch}
                />
                <div className="space-y-2">
                  {group.checkpoints.map((cp) => (
                    <CheckpointRow
                      key={cp.id}
                      checkpoint={cp}
                      onSelect={handleSelect}
                    />
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}

        {checkpoints.length > 0 && (
          <p className="mt-4 flex items-center gap-1.5 text-xs text-muted-foreground">
            <IconCheckpointFork className="h-3.5 w-3.5" />
            点击检查点可从此处开启新分支继续，原对话会保留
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
            {/* 中性图标：回溯是非破坏性的（原对话完整保留、还能切回原分支），
                用黄色警告三角会把可逆操作说成危险操作，与下方「原对话内容会保留」自相矛盾。 */}
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full">
              <IconCheckpointFork className="h-5 w-5 text-foreground" />
            </div>
            <div className="flex-1">
              <p className="text-sm text-foreground">
                确定要回溯到此检查点吗？
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                将从此处开启新分支继续对话，原对话内容会保留。
              </p>
            </div>
          </div>

          {confirmCp && (
            <div className="rounded-md bg-surface-sunken px-3 py-2">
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
            {/* primary 而非 destructive：这不是破坏性动作，红色按钮会误导读成
                「会丢东西」。弹窗里仍需一个有明确层级的主动作，否则与「取消」无从区分。 */}
            <Button
              variant="primary"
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
