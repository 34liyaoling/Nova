import { useEffect, useMemo, useState, type FC, type ReactNode } from 'react'
import { CornerDownLeft, FileCode, FileDiff, ListChecks, Search } from 'lucide-react'
import { cn } from '@/utils/cn'
import { IconStatusSuccess } from '@/components/icons/NovaIcons'
import { openFilePreviewFromDisk } from '@/components/preview/FilePreview'
import { showToast } from '@/components/ui/Toast'
import type { PlanStep } from '@/services/tools'
import type { FileChangeSummary } from '@shared/types'
import type { DerivedArtifact } from './artifacts'

/**
 * 右栏总览（Hub）—— 右栏的首页，也是所有下钻的返回点。
 *
 * <p>两块内容，各有分工：</p>
 * <ul>
 *   <li><b>常用</b>：一列平铺的功能行（图标 + 名称 + 右侧注脚），不是卡片。右栏只有 340px，
 *       卡片要把标题、大数字、副标题挤进两列，结果三样都挤；一行只讲一件事，一屏扫完。
 *       「计划」是条件入口（有且一天内写过才出现），「文件变更」常驻 —— 否则用户第一眼
 *       会以为这个能力没了。</li>
 *   <li><b>搜索</b>：搜的是**当前会话工作目录下的真实文件**，不是聊天记录里出现过的文件。
 *       用户找东西时的真实问法是「那个文件在哪」，把工具名、命令、计划步骤也塞进结果里，
 *       等于让他在噪音里再筛一遍。</li>
 * </ul>
 */

interface HubRowProps {
  label: string
  icon: ReactNode
  /** 右侧一行小字：条目数或进度。刻意小、灰、等宽 —— 它是注脚，不是主信息。 */
  meta?: string
  /** 数值额外着色（变更的 +/− 用红绿表意，与正文 diff 同一套颜色）。 */
  extra?: ReactNode
  onClick: () => void
}

const HubRow: FC<HubRowProps> = ({ label, icon, meta, extra, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    className={cn(
      'group flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left',
      'transition-colors duration-fast ease-standard',
      'hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50'
    )}
  >
    <span className="shrink-0 text-muted-foreground transition-colors duration-fast ease-standard group-hover:text-foreground">
      {icon}
    </span>
    <span className="min-w-0 flex-1 truncate text-[13px] text-foreground/90">{label}</span>
    {extra}
    {meta ? (
      <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
        {meta}
      </span>
    ) : null}
  </button>
)

export interface PreviewHubProps {
  /** 搜索的工作目录由它决定（主进程按会话解析沙箱根）。 */
  conversationId: number
  artifacts: DerivedArtifact[]
  plan: PlanStep[] | null
  fileChanges: FileChangeSummary | null
  onOpenPlan: () => void
  onOpenDiff: () => void
}

export const PreviewHub: FC<PreviewHubProps> = ({
  conversationId,
  artifacts,
  plan,
  fileChanges,
  onOpenPlan,
  onOpenDiff,
}) => {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<string[]>([])
  const [searchError, setSearchError] = useState<string | null>(null)
  const [searching, setSearching] = useState(false)

  const planTotal = plan?.length ?? 0
  const planDone = plan?.filter((s) => s.status === 'completed').length ?? 0
  const hasPlan = planTotal > 0
  const changedFiles = fileChanges?.totalFiles ?? 0
  const hasData = hasPlan || changedFiles > 0

  const trimmed = query.trim()

  // 键入即搜：150ms 防抖，路径由主进程遍历（带条目/深度/结果上限）。
  // 每次请求用 cancelled 标记作废上一次，避免慢响应盖掉新结果。
  useEffect(() => {
    if (!trimmed) {
      setResults([])
      setSearchError(null)
      setSearching(false)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      setSearching(true)
      const api = window.nova
      if (!api?.searchFiles) {
        setSearchError('仅桌面端支持目录搜索')
        setSearching(false)
        return
      }
      void api
        .searchFiles(conversationId, trimmed)
        .then((res) => {
          if (cancelled) return
          if (!res.ok) {
            setSearchError(res.error ?? '搜索失败')
            setResults([])
            return
          }
          setSearchError(null)
          setResults(res.files ?? [])
        })
        .catch(() => {
          if (cancelled) return
          setSearchError('搜索失败')
          setResults([])
        })
        .finally(() => {
          if (!cancelled) setSearching(false)
        })
    }, 150)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [conversationId, trimmed])

  const openFile = (path: string): void => {
    // 读失败（超大 / 二进制 / 权限）必须说出来：点了没反应比报错更让人困惑。
    void openFilePreviewFromDisk(conversationId, path).then((res) => {
      if (!res.ok) showToast('error', res.error ?? '读取文件失败')
    })
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation()
                setQuery('')
                return
              }
              if (e.key === 'Enter' && results.length > 0) {
                e.preventDefault()
                openFile(results[0])
              }
            }}
            placeholder="搜索文件…"
            aria-label="在工作目录中按文件名搜索"
            className={cn(
              'h-9 w-full rounded-lg border border-border bg-card pl-8 pr-8 text-xs text-foreground',
              'placeholder:text-muted-foreground',
              'transition-colors duration-fast ease-standard',
              'focus:border-primary/40 focus:outline-none focus:ring-2 focus:ring-primary/30'
            )}
          />
          {trimmed ? (
            <span className="pointer-events-none absolute right-2 top-1/2 flex -translate-y-1/2 items-center gap-0.5 text-[10px] text-muted-foreground">
              <CornerDownLeft className="h-3 w-3" />
            </span>
          ) : null}
        </div>

        {trimmed ? (
          <div className="mt-3 flex flex-col gap-0.5">
            {searchError ? (
              <p className="px-2 py-6 text-center text-xs text-muted-foreground">{searchError}</p>
            ) : searching && results.length === 0 ? (
              <p className="px-2 py-6 text-center text-xs text-muted-foreground">搜索中…</p>
            ) : results.length === 0 ? (
              <p className="px-2 py-6 text-center text-xs text-muted-foreground">
                没有匹配「{trimmed}」的文件
              </p>
            ) : (
              results.map((path) => (
                <button
                  key={path}
                  type="button"
                  onClick={() => openFile(path)}
                  title={path}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left',
                    'transition-colors duration-fast ease-standard',
                    'hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50'
                  )}
                >
                  <FileCode className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground/90">
                    {path}
                  </span>
                </button>
              ))
            )}
          </div>
        ) : (
          <div className="mt-3">
            <p className="px-2 pb-1 text-[11px] text-muted-foreground">常用</p>
            <div className="flex flex-col gap-0.5">
              {hasPlan ? (
                <HubRow
                  label="任务计划"
                  icon={<ListChecks className="h-4 w-4" />}
                  meta={`${planDone}/${planTotal}`}
                  onClick={onOpenPlan}
                />
              ) : null}
              <HubRow
                label="文件变更"
                icon={<FileDiff className="h-4 w-4" />}
                extra={
                  fileChanges && changedFiles > 0 ? (
                    <span className="shrink-0 font-mono text-[11px] tabular-nums">
                      <span className="text-emerald-600 dark:text-emerald-400">
                        +{fileChanges.totalAdditions}
                      </span>
                      <span className="text-muted-foreground"> / </span>
                      <span className="text-red-500 dark:text-red-400">
                        −{fileChanges.totalDeletions}
                      </span>
                    </span>
                  ) : null
                }
                meta={String(changedFiles)}
                onClick={onOpenDiff}
              />
            </div>
            {!hasData ? (
              <p className="px-2 pt-3 text-[11px] leading-relaxed text-muted-foreground">
                这轮还没有文件改动。让它跑起来，或者直接点时间线上任意一步看细节。
              </p>
            ) : null}
          </div>
        )}
      </div>

      {/* 汇总读数固定在底部：它是一条「背景信息」，不该被内容多少顶着上下跑。 */}
      <div className="flex shrink-0 items-center justify-between border-t border-border px-3 py-2 text-[11px] text-muted-foreground">
        <span className="flex items-center gap-1">
          <IconStatusSuccess className="h-3 w-3 text-emerald-600 dark:text-emerald-500" />
          本段对话
        </span>
        <span className="font-mono tabular-nums">
          {artifacts.length} 次工具调用 · {changedFiles} 文件
          {hasPlan ? ` · ${planDone}/${planTotal} 步骤` : ''}
        </span>
      </div>
    </div>
  )
}

export default PreviewHub
