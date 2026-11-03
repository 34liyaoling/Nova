import { useEffect, useMemo, useRef, useState, type FC } from 'react'
import { FileCode, Plus, Minus, ChevronDown, ChevronRight } from 'lucide-react'
import { cn } from '@/utils/cn'
import { computeLineDiff, type LineDiffRow as DiffRow } from '@shared/lineDiff'
import { buildDiffDisplayRows, numberDiffRows } from '@shared/diffFold'
import type { FileChangeSummary, FileChangeInfo } from '@shared/types'
import { resolveHljsLanguage, highlightTextToLines } from '@/utils/highlightDiff'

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
 *   │ 视图开关 + 文件列表（可滚动，选中高亮）
 *   ├───────────────┤
 *   │ unified diff（行号 + 标记 + 内容，可横向滚动）
 *   └───────────────┘
 *
 * 之所以用**单栏 unified** 而不是原来的左右双栏：右侧栏宽度有限，双栏会把每栏
 * 压到几十个字符宽，代码几乎不可读；单栏也是 Trae 的默认形态。
 */

/** 折叠提示行：点击展开/收起该段，跳过行数是真实值。 */
const FoldRow: FC<{
  skipped: number
  expanded: boolean
  onToggle: () => void
}> = ({ skipped, expanded, onToggle }) => (
  <div className="flex w-max min-w-full items-center border-b border-border/30 bg-muted/30">
    <button
      type="button"
      onClick={onToggle}
      title={expanded ? '收起该段' : '展开该段'}
      className="sticky left-0 z-10 flex select-none items-center gap-1 px-2 py-px text-left font-mono text-[10px] leading-5 text-muted-foreground transition-colors duration-fast ease-standard hover:text-foreground"
    >
      {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
      <span>
        {expanded ? `⋯ 收起（${skipped} 行）` : `⋯ 省略 ${skipped} 行`}
      </span>
    </button>
  </div>
)

/** unified diff 单行：旧行号 / 新行号 / 标记 / 内容。行号槽吸附在左侧。 */
const DiffLine: FC<{
  row: DiffRow
  oldNo: number | null
  newNo: number | null
  html: string | null
}> = ({ row, oldNo, newNo, html }) => {
  const isAdd = row.type === 'add'
  const isDel = row.type === 'del'
  const content = isAdd ? row.newLine : isDel ? row.oldLine : row.newLine

  return (
    <div
      className={cn(
        'flex w-max min-w-full items-start border-b border-border/30 py-px font-mono text-xs leading-5',
        isAdd ? 'bg-emerald-500/10' : isDel ? 'bg-red-500/10' : ''
      )}
    >
      {/* 行号槽整体 sticky：横向滚动时固定可见，且用不透明底色盖住滑过的正文。
          整槽 select-none：复制代码时不能把行号/标记带进剪贴板。 */}
      <span className="sticky left-0 z-10 flex shrink-0 select-none bg-card">
        <span className="w-9 shrink-0 pr-1.5 text-right text-[10px] leading-5 text-muted-foreground">
          {oldNo ?? ''}
        </span>
        <span className="w-9 shrink-0 pr-1.5 text-right text-[10px] leading-5 text-muted-foreground">
          {newNo ?? ''}
        </span>
        <span
          className={cn(
            'w-4 shrink-0 text-center font-semibold',
            isAdd ? 'text-emerald-700 dark:text-emerald-400' : '',
            isDel ? 'text-red-600 dark:text-red-400' : '',
            !isAdd && !isDel ? 'text-transparent' : ''
          )}
        >
          {isAdd ? '+' : isDel ? '-' : ' '}
        </span>
      </span>
      {/* 空内容不再用 NBSP 占位：那会被复制进剪贴板（不可见字符）。行高由左侧
          行号槽撑住，空行直接留空即可。 */}
      {html ? (
        <span
          className="whitespace-pre pr-3 text-foreground/90"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <span className="whitespace-pre pr-3 text-foreground/90">{content}</span>
      )}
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
      {file.renamedFrom ? (
        // 重命名要单独标出来：否则卡片只显示新路径、0 增删，用户会以为文件凭空出现。
        <span
          title={`由 ${file.renamedFrom} 重命名`}
          className="shrink-0 rounded bg-sky-500/15 px-1 py-px text-[9px] font-medium text-sky-700 dark:text-sky-400"
        >
          重命名
        </span>
      ) : kind === 'created' ? (
        <span className="shrink-0 rounded bg-emerald-500/15 px-1 py-px text-[9px] font-medium text-emerald-700 dark:text-emerald-400">
          新增
        </span>
      ) : kind === 'deleted' ? (
        <span className="shrink-0 rounded bg-red-500/15 px-1 py-px text-[9px] font-medium text-red-600 dark:text-red-400">
          删除
        </span>
      ) : null}
      <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10px]">
        <span className="flex items-center gap-0.5 text-emerald-700 dark:text-emerald-400">
          <Plus className="h-2.5 w-2.5" />
          {file.additions}
        </span>
        <span className="flex items-center gap-0.5 text-red-600 dark:text-red-400">
          <Minus className="h-2.5 w-2.5" />
          {file.deletions}
        </span>
      </span>
    </button>
  )
}

/** 无正文时的文案：按主进程给的真实原因说清楚，别一律怪给命令行/MCP。 */
function unavailableText(reason: FileChangeInfo['contentUnavailableReason']): string {
  switch (reason) {
    case 'binary':
      return '二进制文件，不做逐行预览（仅保留行数统计）'
    case 'too-large':
      return '文件超过 2 MB，不做逐行预览（仅保留行数统计）'
    case 'budget':
      return '本轮会话的预览内容预算已用尽，仅保留行数统计'
    default:
      // 列表态（withContent=false）不会走到这里；保留兜底文案。
      return '仅记录了该文件的行数变化，没有可逐行预览的内容'
  }
}

export const FileDiffView: FC<FileDiffViewProps> = ({ summary }) => {
  const files = summary?.files ?? []
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  /** 「仅看改动」折叠未变行；「显示全部」逐行摊开。 */
  const [viewMode, setViewMode] = useState<'changes' | 'all'>('changes')
  /** 已展开的折叠段（键为折叠段在完整 diff 中的起始下标）。 */
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set())
  /** diff 正文滚动容器：切文件时必须把横向/纵向偏移归零。 */
  const scrollRef = useRef<HTMLDivElement | null>(null)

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

  // 行号在**折叠之前**按完整 diff 推进，折叠只影响可见性、不影响编号。
  const numbered = useMemo(() => {
    if (!selected) return []
    return numberDiffRows(computeLineDiff(selected.oldContent ?? '', selected.newContent))
  }, [selected])

  const display = useMemo(
    () => buildDiffDisplayRows(numbered, { showAll: viewMode === 'all', expanded }),
    [numbered, viewMode, expanded]
  )

  // 切文件时收起所有展开段，并把滚动位置归零：同一个滚动容器复用在所有文件上，
  // 残留的偏移会让新文件一打开就停在中段（甚至横向停在半截路径上）。
  useEffect(() => {
    setExpanded(new Set())
    const el = scrollRef.current
    if (el) {
      el.scrollTop = 0
      el.scrollLeft = 0
    }
  }, [selected?.absPath])

  // 整文件高亮一次（新旧各一次），按行取用；未知语言/超长文件为 null，安静退回纯文本。
  const highlighted = useMemo(() => {
    if (!selected) return null
    const language = resolveHljsLanguage(selected.path)
    if (!language) return null
    const oldLines = selected.oldContent
      ? highlightTextToLines(selected.oldContent, language)
      : null
    const newLines = highlightTextToLines(selected.newContent, language)
    return oldLines || newLines ? { old: oldLines, new: newLines } : null
  }, [selected])

  const toggleFold = (key: number): void => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  if (files.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-4 text-center text-xs text-muted-foreground">
        本次任务没有文件变更
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 面板顶部：视图总开关（仅看改动 = 折叠未变行） */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-2 py-1">
        <span className="min-w-0 truncate text-[10px] text-muted-foreground">
          {files.length} 个文件
        </span>
        <div
          role="group"
          aria-label="diff 显示模式"
          className="flex shrink-0 items-center gap-0.5 rounded-md border border-border p-0.5"
        >
          {(['changes', 'all'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={viewMode === mode}
              onClick={() => setViewMode(mode)}
              className={cn(
                'rounded px-1.5 py-0.5 text-[10px] transition-colors duration-fast ease-standard',
                viewMode === mode
                  ? 'bg-muted font-medium text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {mode === 'changes' ? '仅看改动' : '显示全部'}
            </button>
          ))}
        </div>
      </div>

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
            <span>{unavailableText(selected.contentUnavailableReason)}</span>
          </div>
        ) : (
          <>
            {/* 纯改名时 diff 里全是未变行，正文看起来和「没有改动」一样。GitHub 会在
                文件头写明 “File renamed without changes”，这里给同口径的显式说明。 */}
            {selected.renamedFrom ? (
              <div className="flex shrink-0 items-center gap-1 border-b border-border/30 bg-sky-500/5 px-2 py-1 text-[10px] text-sky-700 dark:text-sky-400">
                <span className="min-w-0 truncate font-mono">{selected.renamedFrom}</span>
                <span aria-hidden="true">→</span>
                <span className="min-w-0 truncate font-mono">{selected.path}</span>
                {numbered.every((r) => r.row.type === 'same') ? (
                  <span className="shrink-0">（内容未改动）</span>
                ) : null}
              </div>
            ) : null}
            <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto pt-1">
              {display.length === 0 ? (
                // 0 行 ≠ 渲染失败：新建/清空/删除的空文件本来就没有 diff 行。
                // 给一句明确说明，避免用户把空白面板读成「没改动」。
                <div className="flex h-full flex-col items-center justify-center gap-1 px-6 text-center text-xs text-muted-foreground">
                  <span className="font-mono text-foreground/80">{selected.path}</span>
                  <span>
                    {selected.kind === 'created'
                      ? '空文件（0 行）：本轮新建，没有内容'
                      : selected.kind === 'deleted'
                        ? '空文件（0 行）：本轮删除，没有内容'
                        : '文件为空（0 行），本轮没有内容改动'}
                  </span>
                </div>
              ) : (
                display.map((item, idx) =>
                  item.kind === 'fold' ? (
                    <FoldRow
                      key={`fold-${item.key}-${idx}`}
                      skipped={item.skipped}
                      expanded={item.expanded}
                      onToggle={() => toggleFold(item.key)}
                    />
                  ) : (
                    <DiffLine
                      key={idx}
                      row={item.row}
                      oldNo={item.oldNo}
                      newNo={item.newNo}
                      html={item.row.type === 'del'
                        ? highlighted?.old?.[item.oldNo ? item.oldNo - 1 : -1] ?? null
                        : highlighted?.new?.[item.newNo ? item.newNo - 1 : -1] ?? null}
                    />
                  )
                )
              )}
            </div>
          </>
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
