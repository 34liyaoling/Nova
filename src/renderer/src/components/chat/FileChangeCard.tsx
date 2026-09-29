import { type FC } from 'react'
import { IconArtifact } from '@/components/icons/NovaIcons'
import type { FileChangeSummary } from '@shared/types'

export interface FileChangeCardProps {
  summary: FileChangeSummary
  /** 点击打开右侧 diff 面板 */
  onOpen: () => void
}

/**
 * 任务结束的文件变更汇总卡：紧跟最后一条 assistant 消息下方。
 * 显示 "n 个文件已更改 +x -y"，点击打开右侧 diff 面板。
 */
export const FileChangeCard: FC<FileChangeCardProps> = ({ summary, onOpen }) => {
  if (!summary || summary.totalFiles === 0) return null

  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex w-full items-center gap-2.5 rounded-lg border border-border bg-card px-3 py-2.5 text-left shadow-elevation-1 transition-colors hover:border-primary/40 hover:bg-accent/5"
    >
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
        <IconArtifact className="h-4 w-4" />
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
    </button>
  )
}

export default FileChangeCard
