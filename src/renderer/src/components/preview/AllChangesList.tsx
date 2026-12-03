import { useMemo, type FC } from 'react'
import { FileCode } from 'lucide-react'
import { cn } from '@/utils/cn'
import { useConversationStore } from '@/stores/conversationStore'
import type { FileChangeSummary } from '@shared/types'

/**
 * 「全部」变更：把整个会话每一轮的改动按**文件**合并成一张表。
 *
 * <p>为什么需要它：右栏的 diff 一次只讲一轮（当前轮，或你点开的那一轮）。
 * 删掉产物聚合列表之后，「这个会话一共动了哪些文件」就没有入口了 ——
 * 想看只能一轮一轮点开消息后面的卡片。</p>
 *
 * <p>合并规则：同一文件被多轮改过只留一条，行数取**最后一轮**的（那才是它现在的样子），
 * 旁边标「改了 N 轮」；点它跳到那一轮的 diff —— 用户要的是"这文件最后长成什么样"，
 * 而不是把每轮的增量叠起来（叠加出来的数对不上任何一次真实 diff）。</p>
 */

interface MergedChange {
  path: string
  additions: number
  deletions: number
  /** 被改过的轮数。 */
  turns: number
  /** 最后一轮所属的用户消息 id（新数据）；legacy 为 null。 */
  userMessageId: number | null
  /** 最后一轮所属的序数轮号（升级前的老数据）。 */
  legacyTurn: number | null
}

/** 把 by-turn（消息 id 键）与 legacy（序数轮号键）两份元数据合并成一张文件表。 */
export function mergeChanges(
  byTurn: Record<number, FileChangeSummary>,
  legacy: Record<number, FileChangeSummary>
): MergedChange[] {
  const order: string[] = []
  const map = new Map<string, MergedChange>()

  const absorb = (summary: FileChangeSummary, userMessageId: number | null, legacyTurn: number | null): void => {
    for (const file of summary.files ?? []) {
      const existing = map.get(file.path)
      if (existing) {
        // 后到的轮次覆盖行数与性质：留下的是「最后一次改完的样子」。
        existing.additions = file.additions
        existing.deletions = file.deletions
        existing.userMessageId = userMessageId
        existing.legacyTurn = legacyTurn
        existing.turns += 1
        continue
      }
      map.set(file.path, {
        path: file.path,
        additions: file.additions,
        deletions: file.deletions,
        turns: 1,
        userMessageId,
        legacyTurn,
      })
      order.push(file.path)
    }
  }

  // legacy 是升级前的序数轮号，时间上更早，先吸收；新数据按键（消息 id）升序即时间序。
  Object.keys(legacy)
    .map(Number)
    .sort((a, b) => a - b)
    .forEach((turn) => absorb(legacy[turn], null, turn))
  Object.keys(byTurn)
    .map(Number)
    .sort((a, b) => a - b)
    .forEach((id) => absorb(byTurn[id], id, null))

  // 最近改过的排前面：合并时 map 的插入序是「第一次出现」的顺序，这里按最后归属重排。
  return order
    .map((p) => map.get(p)!)
    .sort((a, b) => {
      const aKey = a.userMessageId ?? a.legacyTurn ?? 0
      const bKey = b.userMessageId ?? b.legacyTurn ?? 0
      return bKey - aKey
    })
}

export interface AllChangesListProps {
  conversationId: number
}

export const AllChangesList: FC<AllChangesListProps> = ({ conversationId }) => {
  const byTurn = useConversationStore((s) => s.fileChangesByTurn)
  const legacy = useConversationStore((s) => s.fileChangesLegacyTurns)
  const openTurnDiff = useConversationStore((s) => s.openTurnDiff)

  const merged = useMemo(() => mergeChanges(byTurn, legacy), [byTurn, legacy])

  if (merged.length === 0) {
    return (
      <div className="px-4 pt-8 text-center">
        <p className="text-xs leading-relaxed text-muted-foreground">
          这个会话还没有改过文件。
        </p>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-1 p-2">
      {merged.map((file) => (
        <button
          key={file.path}
          type="button"
          onClick={() => void openTurnDiff(conversationId, file.userMessageId, file.legacyTurn)}
          title="查看这个文件最后一次改动"
          className={cn(
            'flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs',
            'transition-colors duration-fast ease-standard hover:bg-accent/60',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50'
          )}
        >
          <FileCode className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground/90">
            {file.path}
          </span>
          {file.turns > 1 ? (
            <span className="shrink-0 rounded bg-muted px-1 text-[10px] leading-4 text-muted-foreground">
              改了 {file.turns} 轮
            </span>
          ) : null}
          <span className="shrink-0 font-mono text-[10px] tabular-nums">
            <span className="text-emerald-600 dark:text-emerald-400">+{file.additions}</span>
            <span className="text-muted-foreground"> / </span>
            <span className="text-red-500 dark:text-red-400">−{file.deletions}</span>
          </span>
        </button>
      ))}
    </div>
  )
}

export default AllChangesList
