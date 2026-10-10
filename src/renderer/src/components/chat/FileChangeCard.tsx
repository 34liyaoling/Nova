import { type FC } from 'react'
import { ChevronRight } from 'lucide-react'
import { IconArtifact } from '@/components/icons/NovaIcons'
import { cn } from '@/utils/cn'
import type { FileChangeSummary } from '@shared/types'

export interface FileChangeCardProps {
  summary: FileChangeSummary
  /** 点击在右侧展示栏打开变更 diff 视图 */
  onOpen: () => void
  /** 右栏当前是否正展开这张卡对应的变更（父组件从 store 读取后传入）。 */
  active?: boolean
}

/**
 * 任务结束的文件变更汇总卡：紧跟最后一条 assistant 消息下方。
 * 显示 "n 个文件已更改 +x -y"，点击把右侧展示栏切到 diff 视图（不再是浮层）。
 * 卡片自身反映右栏状态 —— 变更正在右栏展开时高亮，避免「点了不知道去哪了」。
 */
export const FileChangeCard: FC<FileChangeCardProps> = ({
  summary,
  onOpen,
  active = false,
}) => {
  if (!summary || summary.totalFiles === 0) return null

  return (
    <button
      type="button"
      onClick={onOpen}
      className={cn(
        'group flex w-full items-center gap-2.5 rounded-lg border bg-card px-3 py-2.5 text-left shadow-elevation-1 transition-colors',
        active
          ? 'border-primary/50 bg-accent/10'
          : 'border-border hover:border-primary/40 hover:bg-accent/5'
      )}
    >
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md">
        <IconArtifact className="h-4 w-4 text-foreground" />
      </span>
      <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
        {summary.totalFiles} 个文件已更改
      </span>
      <span className="flex shrink-0 items-center gap-2 font-mono text-xs">
        <span className="text-emerald-600 dark:text-emerald-400">
          +{summary.totalAdditions}
        </span>
        <span className="text-red-500 dark:text-red-400">
          -{summary.totalDeletions}
        </span>
      </span>
      <ChevronRight
        className={cn(
          'h-4 w-4 shrink-0 transition-transform duration-fast ease-standard',
          active
            ? 'text-primary'
            : 'text-muted-foreground group-hover:translate-x-0.5'
        )}
      />
    </button>
  )
}

export default FileChangeCard
