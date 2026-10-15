import { useEffect, useMemo, useRef, useState, type FC, type KeyboardEvent } from 'react'
import { FileText, Folder, Search } from 'lucide-react'
import { useConversationStore } from '@/stores/conversationStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { cn } from '@/utils/cn'

/** 无归属目录时右侧显示的文案，与侧栏会话分组口径一致。 */
const UNGROUPED = '未分组'

/** 目录路径 → 末段短名；空路径用「未分组」。 */
function shortLabel(path?: string | null): string {
  if (!path) return UNGROUPED
  const trimmed = path.replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

/**
 * 任务搜索弹窗（Trae Work 式）。
 *
 * 取代了侧栏里那个常驻的「搜索任务」输入框：搜索入口收敛到顶栏一个按钮
 * （及其 Ctrl+G），点开是居中的浮层 —— 顶部一行搜索框，下面直接是结果列表。
 *
 * 当前只按**标题**过滤（本地即可完成）。参考产品搜的是「名称及内容」，搜正文
 * 需要后端提供接口，属于后续项；因此这里的占位文案写「搜索任务名称」，不承诺
 * 搜内容。
 *
 * 不做背景模糊（用户明确不喜欢弹窗把背景糊掉），只用一层很淡的遮罩。
 */
export const TaskSearchModal: FC = () => {
  const searchOpen = useWorkspaceStore((s) => s.searchOpen)
  const closeSearch = useWorkspaceStore((s) => s.closeSearch)
  const conversations = useConversationStore((s) => s.conversations)
  const selectConversation = useConversationStore((s) => s.selectConversation)

  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)

  const results = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = q
      ? conversations.filter((c) => (c.title ?? '').toLowerCase().includes(q))
      : conversations
    // 结果上限：弹窗是「快速跳转」，不是全量浏览器；也避免长列表拖慢渲染。
    return list.slice(0, 50)
  }, [conversations, query])

  // 打开时重置查询与高亮，并把焦点落到输入框（等一帧，面板挂载后再 focus）。
  useEffect(() => {
    if (!searchOpen) return
    setQuery('')
    setActiveIndex(0)
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0)
    return () => window.clearTimeout(timer)
  }, [searchOpen])

  // 关键字变化后高亮回到第一项（旧下标很可能已越界）。
  useEffect(() => {
    setActiveIndex(0)
  }, [query])

  // 键盘移动高亮时把它带进视野（列表高于弹窗时不然会选到看不见的项）。
  useEffect(() => {
    if (!searchOpen) return
    document
      .getElementById(`task-search-opt-${activeIndex}`)
      ?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, searchOpen])

  if (!searchOpen) return null

  const pick = (id: number): void => {
    closeSearch()
    void selectConversation(id)
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    // Esc 关闭：弹窗上有 Esc 提示，却一直没有接线。
    if (e.key === 'Escape') {
      e.preventDefault()
      closeSearch()
      return
    }
    // 中文输入法组词期间（keydown 携带 keyCode 229 / native isComposing）
    // 不处理任何快捷键：否则组词中按 Enter 上屏会被当成「跳转选中项」。
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIndex((i) => (results.length === 0 ? 0 : (i + 1) % results.length))
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIndex((i) =>
        results.length === 0 ? 0 : (i - 1 + results.length) % results.length
      )
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      const target = results[activeIndex] ?? results[0]
      if (target) pick(target.id)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-foreground/5 px-4 pt-[14vh]"
      // 点遮罩关闭：搜索是轻量动作，不该逼用户去找关闭按钮。
      onMouseDown={closeSearch}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="搜索任务"
        className="motion-pop-in w-full max-w-[560px] overflow-hidden rounded-xl border border-border bg-popover shadow-elevation-3"
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* ── 搜索行 ─────────────────────────────────────────────────── */}
        <div className="flex items-center gap-2.5 border-b border-border px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="搜索任务名称"
            aria-label="搜索任务名称"
            className="h-6 w-full bg-transparent text-sm text-foreground placeholder:text-muted-foreground/70 focus-visible:outline-none"
          />
          <kbd className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
            Esc
          </kbd>
        </div>

        {/* ── 结果列表 ───────────────────────────────────────────────── */}
        <div className="max-h-[52vh] overflow-y-auto p-2">
          {results.length === 0 ? (
            <p className="px-2 py-8 text-center text-sm text-muted-foreground">
              未找到匹配的任务
            </p>
          ) : (
            <div className="flex flex-col gap-0.5">
              {results.map((c, i) => (
                <button
                  key={c.id}
                  id={`task-search-opt-${i}`}
                  type="button"
                  onMouseEnter={() => setActiveIndex(i)}
                  onClick={() => pick(c.id)}
                  className={cn(
                    'flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left transition-colors duration-fast ease-standard',
                    i === activeIndex
                      ? 'bg-accent text-accent-foreground'
                      : 'text-foreground hover:bg-accent/60'
                  )}
                >
                  <FileText className="h-3.5 w-3.5 shrink-0 opacity-60" />
                  <span className="min-w-0 flex-1 truncate text-[13px]">
                    {c.title || '未命名任务'}
                  </span>
                  <span className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
                    <Folder className="h-3 w-3" />
                    {shortLabel(c.projectPath)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export default TaskSearchModal
