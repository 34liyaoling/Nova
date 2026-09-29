import { useMemo, useState, useEffect, type FC } from 'react'
import { X, FileCode, Plus, Minus } from 'lucide-react'
import { IconArtifact } from '@/components/icons/NovaIcons'
import { cn } from '@/utils/cn'
import { computeLineDiff, type DiffRow } from '@/utils/diff'
import type { FileChangeSummary, FileChangeInfo } from '@shared/types'

export interface FileDiffPanelProps {
  open: boolean
  summary: FileChangeSummary | null
  onClose: () => void
}

/** 变更块前后保留的上下文行数（超出部分折叠为 "..."）。 */
const CONTEXT = 3

type CollapsedRow = DiffRow | { type: 'ellipsis' }

/** 将 diff 行折叠：连续未变行过多时仅保留前后上下文。 */
function collapseRows(rows: DiffRow[]): CollapsedRow[] {
  const out: CollapsedRow[] = []
  let i = 0
  while (i < rows.length) {
    if (rows[i].type === 'same') {
      let j = i
      while (j < rows.length && rows[j].type === 'same') j++
      const run = j - i
      if (run <= CONTEXT * 2) {
        for (let k = i; k < j; k++) out.push(rows[k])
      } else {
        for (let k = i; k < i + CONTEXT; k++) out.push(rows[k])
        out.push({ type: 'ellipsis' })
        for (let k = j - CONTEXT; k < j; k++) out.push(rows[k])
      }
      i = j
    } else {
      const start = i
      while (i < rows.length && rows[i].type !== 'same') i++
      for (let k = start; k < i; k++) out.push(rows[k])
    }
  }
  return out
}

/** 单行渲染：side=old 显示删除/原行，side=new 显示新增/原行。 */
function DiffLine({
  row,
  side,
  lineNo,
}: {
  row: CollapsedRow
  side: 'old' | 'new'
  lineNo: number | null
}) {
  if (row.type === 'ellipsis') {
    return (
      <div className="flex items-center gap-2 border-b border-border/40 bg-muted/30 px-2 py-0.5 text-xs text-muted-foreground">
        <span className="w-10 shrink-0 select-none text-right" />
        <span className="flex-1 text-center">⋯</span>
        <span className="w-10 shrink-0 select-none text-right" />
      </div>
    )
  }

  const isAdd = row.type === 'add'
  const isDel = row.type === 'del'
  const content =
    side === 'old'
      ? row.type === 'add'
        ? ''
        : (row as { oldLine?: string }).oldLine ?? ''
      : row.type === 'del'
        ? ''
        : (row as { newLine?: string }).newLine ?? ''

  const bg =
    side === 'old'
      ? isDel
        ? 'bg-red-500/10 border-l-4 border-l-red-500/60'
        : ''
      : isAdd
        ? 'bg-emerald-500/10 border-l-4 border-l-emerald-500/60'
        : ''

  const sign =
    side === 'old'
      ? isDel
        ? '-'
        : isAdd
          ? ' '
          : ' '
      : isAdd
        ? '+'
        : isDel
          ? ' '
          : ' '

  return (
    <div
      className={cn(
        'flex items-start gap-0 border-b border-border/30 px-1 font-mono text-xs leading-5',
        bg
      )}
    >
      <span className="w-10 shrink-0 select-none pr-1 text-right text-[10px] text-muted-foreground/60">
        {lineNo}
      </span>
      <span
        className={cn(
          'w-4 shrink-0 select-none text-center text-[10px]',
          side === 'old' && isDel
            ? 'text-red-500'
            : side === 'new' && isAdd
              ? 'text-emerald-600'
              : 'text-transparent'
        )}
      >
        {sign}
      </span>
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-all text-foreground/90">
        {content}
      </span>
    </div>
  )
}

const FileRow: FC<{
  file: FileChangeInfo
  active: boolean
  onClick: () => void
}> = ({ file, active, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    className={cn(
      'flex w-full items-center gap-2 px-3 py-2 text-left transition-colors',
      active
        ? 'border-l-[3px] border-l-primary bg-primary/5'
        : 'border-l-[3px] border-l-transparent hover:bg-muted/50'
    )}
  >
    <FileCode className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
    <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
      {file.path}
    </span>
    <span className="flex shrink-0 items-center gap-1 font-mono text-[10px]">
      <span className="flex items-center gap-0.5 text-emerald-600 dark:text-emerald-400">
        <Plus className="h-2.5 w-2.5" />
        {file.additions}
      </span>
      <span className="flex items-center gap-0.5 text-red-500 dark:text-red-400">
        <Minus className="h-2.5 w-2.5" />
        {file.deletions}
      </span>
    </span>
  </button>
)

export const FileDiffPanel: FC<FileDiffPanelProps> = ({
  open,
  summary,
  onClose,
}) => {
  const [selectedPath, setSelectedPath] = useState<string | null>(null)

  useEffect(() => {
    if (open && summary && summary.files.length > 0) {
      setSelectedPath((prev) =>
        prev && summary.files.some((f) => f.path === prev)
          ? prev
          : summary.files[0].path
      )
    }
  }, [open, summary])

  const files = summary?.files ?? []
  const selected =
    files.find((f) => f.path === selectedPath) ?? files[0] ?? null

  const rows = useMemo<CollapsedRow[]>(() => {
    if (!selected) return []
    return collapseRows(computeLineDiff(selected.oldContent ?? '', selected.newContent))
  }, [selected])

  if (!open || !summary || summary.totalFiles === 0) return null

  // 双栏各自的行号：逐行推进
  const oldLines: (number | null)[] = []
  const newLines: (number | null)[] = []
  let o = 0
  let n = 0
  for (const row of rows) {
    if (row.type === 'ellipsis') {
      oldLines.push(null)
      newLines.push(null)
      continue
    }
    if (row.type === 'del') {
      o++
      oldLines.push(o)
      newLines.push(null)
    } else if (row.type === 'add') {
      n++
      oldLines.push(null)
      newLines.push(n)
    } else {
      o++
      n++
      oldLines.push(o)
      newLines.push(n)
    }
  }

  return (
    <div className="absolute right-0 top-0 bottom-0 z-30 flex w-[min(680px,86%)] flex-col border-l border-border-strong bg-popover shadow-elevation-3">
      {/* Header */}
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
        <IconArtifact className="h-4 w-4 text-primary" />
        <span className="text-sm font-medium text-foreground">
          {summary.totalFiles} 个文件已更改
        </span>
        <span className="font-mono text-xs">
          <span className="text-emerald-600 dark:text-emerald-400">
            +{summary.totalAdditions}
          </span>{' '}
          <span className="text-red-500 dark:text-red-400">
            -{summary.totalDeletions}
          </span>
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭 diff 面板"
          className="ml-auto flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* File list */}
      <div className="max-h-[30%] shrink-0 overflow-y-auto border-b border-border py-1">
        {files.map((f) => (
          <FileRow
            key={f.absPath}
            file={f}
            active={selected?.absPath === f.absPath}
            onClick={() => setSelectedPath(f.path)}
          />
        ))}
      </div>

      {/* Two-column diff */}
      {selected ? (
        <div className="flex min-h-0 flex-1">
          <div className="w-1/2 min-w-0 border-r border-border">
            <div className="sticky top-0 border-b border-border bg-popover px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
              修改前
            </div>
            <div className="max-h-full overflow-auto">
              {rows.map((row, idx) => (
                <DiffLine
                  key={idx}
                  row={row}
                  side="old"
                  lineNo={oldLines[idx]}
                />
              ))}
            </div>
          </div>
          <div className="w-1/2 min-w-0">
            <div className="sticky top-0 border-b border-border bg-popover px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
              修改后
            </div>
            <div className="max-h-full overflow-auto">
              {rows.map((row, idx) => (
                <DiffLine
                  key={idx}
                  row={row}
                  side="new"
                  lineNo={newLines[idx]}
                />
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
          无文件变更
        </div>
      )}
    </div>
  )
}

export default FileDiffPanel
