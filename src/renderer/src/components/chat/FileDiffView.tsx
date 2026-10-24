import { useEffect, useMemo, useState, type FC } from 'react'
import { FileCode, Plus, Minus } from 'lucide-react'
import { cn } from '@/utils/cn'
import { computeLineDiff, type LineDiffRow as DiffRow } from '@shared/lineDiff'
import type { FileChangeSummary, FileChangeInfo } from '@shared/types'

export interface FileDiffViewProps {
  summary: FileChangeSummary | null
}

/**
 * 文件变更 diff 视图（右栏正文）。
 *
 * 取代原来的浮层式 <FileDiffPanel>：变更不再以覆盖层压在对话上，而是作为右侧
 * 展示栏的一种内容形态展开 —— 与「步骤检视器 / 产物汇总」同级，由 chatStore 的
 * `previewView` 切换。观感对齐 Trae / WorkBuddy 的源码管理面板：
 *
 *   ┌───────────────┐
 *   │ 文件列表（可滚动，选中高亮）
 *   ├───────────────┤
 *   │ unified diff（行号 + 标记 + 内容）
 *   └───────────────┘
 *
 * 之所以用**单栏 unified** 而不是原来的左右双栏：右侧栏宽度有限，双栏会把每栏
 * 压到几十个字符宽，代码几乎不可读；单栏也是 Trae 的默认形态。
 */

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

/** 折叠提示行：左右列头保持对齐，中间一条省略号。 */
const EllipsisLine: FC = () => (
  <div className="flex items-center border-b border-border/30 bg-muted/30 py-0.5 font-mono text-[10px] text-muted-foreground/70">
    <span className="w-9 shrink-0" />
    <span className="w-9 shrink-0" />
    <span className="w-4 shrink-0 text-center">⋯</span>
    <span className="flex-1" />
  </div>
)

/** unified diff 单行：旧行号 / 新行号 / 标记 / 内容。 */
const DiffLine: FC<{
  row: DiffRow
  oldNo: number | null
  newNo: number | null
}> = ({ row, oldNo, newNo }) => {
  const isAdd = row.type === 'add'
  const isDel = row.type === 'del'
  const content = isAdd ? row.newLine : isDel ? row.oldLine : row.newLine

  return (
    <div
      className={cn(
        'flex items-start border-b border-border/30 py-px font-mono text-xs leading-5',
        isAdd ? 'bg-emerald-500/10' : isDel ? 'bg-red-500/10' : ''
      )}
    >
      <span className="w-9 shrink-0 select-none pr-1.5 text-right text-[10px] leading-5 text-muted-foreground/50">
        {oldNo ?? ''}
      </span>
      <span className="w-9 shrink-0 select-none pr-1.5 text-right text-[10px] leading-5 text-muted-foreground/50">
        {newNo ?? ''}
      </span>
      <span
        className={cn(
          'w-4 shrink-0 select-none text-center font-semibold',
          isAdd ? 'text-emerald-600 dark:text-emerald-400' : '',
          isDel ? 'text-red-500 dark:text-red-400' : '',
          !isAdd && !isDel ? 'text-transparent' : ''
        )}
      >
        {isAdd ? '+' : isDel ? '-' : ' '}
      </span>
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-all pr-3 text-foreground/90">
        {content === '' ? '\u00A0' : content}
      </span>
    </div>
  )
}

/** 文件列表行：路径 + 增删统计 + 性质，选中时左侧一条主色竖标。 */
const FileRow: FC<{
  file: FileChangeInfo
  active: boolean
  onClick: () => void
}> = ({ file, active, onClick }) => {
  // 性质优先取主进程给的 kind：命令行/MCP 改的文件没有正文（oldContent=null），
  // 单看内容会把「修改」误标成「新增」。
  const kind = file.kind ?? (file.oldContent == null ? 'created' : 'modified')
  return (
    <button
      type="button"
      onClick={onClick}
      title={file.path}
      className={cn(
        'flex w-full items-center gap-2 border-l-[3px] px-2.5 py-1.5 text-left transition-colors duration-fast ease-standard',
        active
          ? 'border-l-primary bg-primary/5'
          : 'border-l-transparent hover:bg-muted/50'
      )}
    >
      <FileCode className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
        {file.path}
      </span>
      {kind === 'created' ? (
        <span className="shrink-0 rounded bg-emerald-500/15 px-1 py-px text-[9px] font-medium text-emerald-700 dark:text-emerald-400">
          新增
        </span>
      ) : kind === 'deleted' ? (
        <span className="shrink-0 rounded bg-red-500/15 px-1 py-px text-[9px] font-medium text-red-600 dark:text-red-400">
          删除
        </span>
      ) : null}
      <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10px]">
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
}

export const FileDiffView: FC<FileDiffViewProps> = ({ summary }) => {
  const files = summary?.files ?? []
  const [selectedPath, setSelectedPath] = useState<string | null>(null)

  // 选中项跟随文件清单：清单里还在就保持，否则回落到第一个。
  useEffect(() => {
    setSelectedPath((prev) =>
      files.length === 0
        ? null
        : prev && files.some((f) => f.path === prev)
          ? prev
          : files[0].path
    )
  }, [files])

  const selected =
    files.find((f) => f.path === selectedPath) ?? files[0] ?? null

  const rows = useMemo<CollapsedRow[]>(() => {
    if (!selected) return []
    return collapseRows(
      computeLineDiff(selected.oldContent ?? '', selected.newContent)
    )
  }, [selected])

  // 逐行推进的旧/新行号。
  const lineNos = useMemo(() => {
    const out: { old: number | null; new: number | null }[] = []
    let o = 0
    let n = 0
    for (const row of rows) {
      if (row.type === 'ellipsis') {
        out.push({ old: null, new: null })
      } else if (row.type === 'del') {
        o++
        out.push({ old: o, new: null })
      } else if (row.type === 'add') {
        n++
        out.push({ old: null, new: n })
      } else {
        o++
        n++
        out.push({ old: o, new: n })
      }
    }
    return out
  }, [rows])

  if (files.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-4 text-center text-xs text-muted-foreground">
        本次任务没有文件变更
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 文件清单：条目不多时不超过面板高度的 38%，超出的滚动查看 */}
      <div className="max-h-[38%] shrink-0 overflow-y-auto border-b border-border py-1">
        {files.map((f) => (
          <FileRow
            key={f.absPath}
            file={f}
            active={selected?.absPath === f.absPath}
            onClick={() => setSelectedPath(f.path)}
          />
        ))}
      </div>

      {/* diff 正文 */}
      {selected ? (
        selected.contentAvailable === false ? (
          // 命令行 / MCP 改的文件只留了行数，没有正文：说清楚原因，别让它显示成「空 diff」
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center text-xs text-muted-foreground">
            <span className="font-mono text-foreground/80">{selected.path}</span>
            <span className="font-mono text-[11px]">
              +{selected.additions} -{selected.deletions}
            </span>
            <span>仅记录了该文件的行数变化（改动由命令行或 MCP 工具产生），没有可逐行预览的内容</span>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-auto pt-1">
            {rows.map((row, idx) =>
              row.type === 'ellipsis' ? (
                <EllipsisLine key={idx} />
              ) : (
                <DiffLine
                  key={idx}
                  row={row}
                  oldNo={lineNos[idx].old}
                  newNo={lineNos[idx].new}
                />
              )
            )}
          </div>
        )
      ) : (
        <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
          无文件变更
        </div>
      )}
    </div>
  )
}

export default FileDiffView
