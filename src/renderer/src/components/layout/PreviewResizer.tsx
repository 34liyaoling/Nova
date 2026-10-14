import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react'
import { cn } from '@/utils/cn'
import { useChatStore } from '@/stores/chatStore'

/** 右栏拖拽最小宽度；再窄检视器/diff 都没法读。 */
const PANE_MIN_WIDTH = 300
/** 拖拽时为中间聊天画布保留的最小内容宽度（其 m-2 外边距另算）。 */
const CHAT_MIN_WIDTH = 420

/**
 * 聊天画布与右栏之间的拖拽分隔条。
 *
 * 视觉约束：右栏必须保持「无容器」观感（无描边/底色/圆角卡片），所以分隔条本身
 * 是一个 **零宽 flex 锚点 + 12px 透明命中条**：命中条骑在画布 m-2 留出的 8px
 * 间隙正中（向左侵入 10px、向右侵入 2px），不占据任何布局空间，也不包裹右栏。
 * 悬停/拖动时仅在间隙正中浮现一条主题色细线作为反馈。
 *
 * DOM 约定：该组件在 App 的横向 flex 行中必须紧跟 <main>、位于右栏 <aside> 之前，
 * 宽度换算靠这两个兄弟节点，不依赖标签选择器（侧栏根节点同样是 <aside>）。
 */
export function PreviewResizer() {
  const previewOpen = useChatStore((s) => s.previewOpen)
  const resizing = useChatStore((s) => s.previewResizing)
  const setPreviewWidth = useChatStore((s) => s.setPreviewWidth)
  const setPreviewResizing = useChatStore((s) => s.setPreviewResizing)
  const anchorRef = useRef<HTMLDivElement>(null)

  // 拖拽期间锁全局光标并禁止文本选择：鼠标快速移出命中条时手感也不丢。
  useEffect(() => {
    document.body.classList.toggle('nova-pane-resizing', resizing)
    return () => {
      if (resizing) document.body.classList.remove('nova-pane-resizing')
    }
  }, [resizing])

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()

    // 锚点的前一个兄弟 = 聊天画布 <main>，后一个兄弟 = 右栏 <aside>。
    const anchor = anchorRef.current
    const pane = anchor?.nextElementSibling
    const chat = anchor?.previousElementSibling
    const row = anchor?.parentElement
    if (!anchor || !pane || !chat || !row) return

    const startX = event.clientX
    const startWidth = pane.getBoundingClientRect().width
    const chatStyle = window.getComputedStyle(chat)
    const chatMargins =
      parseFloat(chatStyle.marginLeft) + parseFloat(chatStyle.marginRight)
    const sidebarWidth =
      chat.previousElementSibling?.getBoundingClientRect().width ?? 0
    // 行宽 = 侧栏 + 聊天列（含外边距）+ 右栏，由此反推出右栏在「画布不窄于
    // CHAT_MIN_WIDTH」前提下能占到的最大宽。窗口过窄时上界收到最小宽，即拖不动。
    const paneMax =
      row.clientWidth - sidebarWidth - chatMargins - CHAT_MIN_WIDTH

    const clampWidth = (width: number): number =>
      Math.min(
        Math.max(width, PANE_MIN_WIDTH),
        Math.max(PANE_MIN_WIDTH, paneMax)
      )

    const handleMove = (ev: PointerEvent): void => {
      // 鼠标左移 dx 为负 → 右栏变宽。
      const next = startWidth - (ev.clientX - startX)
      setPreviewWidth(clampWidth(Math.round(next)))
    }
    const handleUp = (): void => {
      setPreviewResizing(false)
      window.removeEventListener('pointermove', handleMove)
      window.removeEventListener('pointerup', handleUp)
    }

    setPreviewResizing(true)
    window.addEventListener('pointermove', handleMove)
    window.addEventListener('pointerup', handleUp)
  }

  // 折叠轨道态（40px 展开按钮）不提供拖拽。
  if (!previewOpen) return null

  return (
    <div ref={anchorRef} className="relative h-full w-0 shrink-0" aria-hidden="true">
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整右栏宽度，双击恢复默认"
        title="拖动调整宽度，双击恢复默认"
        onPointerDown={handlePointerDown}
        onDoubleClick={() => setPreviewWidth(null)}
        className="group absolute inset-y-0 z-20 cursor-col-resize touch-none"
        style={{ left: '-10px', width: '12px' }}
      >
        {/* 反馈线：零事件，全部交给命中条。两档类互斥，避免 hover/dragging 抢色。 */}
        <div
          className={cn(
            'pointer-events-none absolute inset-y-0 left-1/2 -translate-x-1/2',
            resizing
              ? 'w-[2px] bg-primary'
              : 'w-px bg-transparent transition-colors duration-fast group-hover:bg-primary/70'
          )}
        />
      </div>
    </div>
  )
}
