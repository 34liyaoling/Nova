import {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  Fragment,
  type ReactNode,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent
} from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronRight } from 'lucide-react'
import { cn } from '@/utils/cn'

/** 子菜单延迟关闭的缓冲时长(ms)：容忍鼠标从父行斜向移入子菜单的路径抖动。 */
const SUBMENU_CLOSE_DELAY = 120

export interface DropdownItem {
  label: string
  onClick: () => void
  icon?: ReactNode
  danger?: boolean
  /** Render a horizontal separator instead of a button row. */
  separator?: boolean
  /** Highlight the row as the current selection (e.g. active theme). */
  active?: boolean
  /** Hover to reveal a right-side submenu. */
  submenu?: DropdownItem[]
  /**
   * 行右侧的快捷键提示，如 'Ctrl+Z' / 'Ctrl+Shift+I' / 'F11'。
   * 用 '+' 分隔多个键，渲染为灰色小胶囊（kbd）序列。
   */
  shortcut?: string
  /**
   * 禁用态：整行变灰、不可点、鼠标不显示手型，点击无动作。
   * 用于尚未实现的功能占位（如「显示更新日志」）。
   */
  disabled?: boolean
  /**
   * 分组标题行（可选）：渲染为非交互的小标题（等宽小字 + 字母间距），仅作视觉分组，
   * 与 separator 不同 —— separator 是纯分隔线，header 是带文字的分组标签。多个菜单
   * 合并成一个面板时用它在组之间交代「这一组是什么」。header 行不参与键盘导航。
   */
  header?: string
}

export interface DropdownProps {
  trigger: ReactNode
  items: DropdownItem[]
  align?: 'left' | 'right'
  /** 弹出方向：bottom=向下(默认)，top=向上。底部工具栏的下拉宜用 top 避免溢出容器 */
  side?: 'bottom' | 'top'
  /** Extra classes for the popup panel (e.g. sizing the width). */
  panelClassName?: string
  /**
   * 触发区是否撑满容器宽度。默认 false —— 触发区按内容收缩包裹（模型选择、
   * 会话行 ⋯、输入框附件等内联场景都依赖这一点）。侧栏底部用户区这类
   * "整行可点"的场景传 true，避免点击区只有文字那么宽。
   */
  fullWidth?: boolean
  /**
   * 保持焦点不转移。为 true 时触发区与面板项都在 mousedown 上 preventDefault，
   * 鼠标点击菜单不会把焦点从当前输入控件抢走 —— 「编辑」菜单的撤销/复制/粘贴等
   * 要作用于当前聚焦的输入控件，必须让焦点留在原处。默认 false（不改动其它下拉）。
   */
  preserveFocus?: boolean
}

export function Dropdown({
  trigger,
  items,
  align = 'left',
  side = 'bottom',
  panelClassName = '',
  fullWidth = false,
  preserveFocus = false,
}: DropdownProps) {
  const [open, setOpen] = useState(false)
  const [openSub, setOpenSub] = useState<number | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  // 子菜单「延迟关闭」定时器。hover 展开的子菜单对鼠标路径很敏感：从父行斜向移入
  // 子菜单的过程中，指针可能短暂落到该行之外（相邻行 / 面板内边距），立即关闭就会
  // 表现为"子菜单有概率消失"。这里留一小段缓冲，进入子菜单或回到该行即取消。
  const closeSubTimer = useRef<number | null>(null)
  // 顶层可选行（跳过 separator）的 DOM 引用，用于方向键移动焦点。
  // 子菜单项不纳入：见文件末尾关于子菜单键盘取舍的说明。
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  // ArrowDown 打开后要聚焦的项，等面板挂载完成再执行
  const pendingFocusRef = useRef<number | null>(null)

  const getItems = useCallback(
    () =>
      itemRefs.current.filter(
        (el): el is HTMLButtonElement => el !== null && !el.disabled
      ),
    []
  )

  const focusItemAt = useCallback(
    (index: number) => {
      const list = getItems()
      list[index]?.focus()
    },
    [getItems]
  )

  const moveFocus = useCallback(
    (dir: 1 | -1) => {
      const list = getItems()
      if (list.length === 0) return
      const current = list.findIndex((el) => el === document.activeElement)
      let next = current === -1 ? (dir === 1 ? 0 : list.length - 1) : current + dir
      if (next < 0) next = list.length - 1
      if (next >= list.length) next = 0
      list[next]?.focus()
    },
    [getItems]
  )

  const cancelSubClose = useCallback(() => {
    if (closeSubTimer.current !== null) {
      window.clearTimeout(closeSubTimer.current)
      closeSubTimer.current = null
    }
  }, [])

  const scheduleSubClose = useCallback(() => {
    cancelSubClose()
    closeSubTimer.current = window.setTimeout(() => {
      closeSubTimer.current = null
      setOpenSub(null)
    }, SUBMENU_CLOSE_DELAY)
  }, [cancelSubClose])

  // 面板关闭或组件卸载时清掉待执行的关闭定时器，避免卸载后 setState。
  useEffect(() => {
    if (!open) cancelSubClose()
    return cancelSubClose
  }, [open, cancelSubClose])

  // 打开后处理「ArrowDown 进面板」的焦点落位
  useEffect(() => {
    if (!open) return
    const target = pendingFocusRef.current
    if (target === null) return
    pendingFocusRef.current = null
    focusItemAt(target)
  }, [open, focusItemAt])

  useEffect(() => {
    if (!open) return

    const handleClickOutside = (e: MouseEvent) => {
      const t = e.target as Node
      // 面板已 portal 到 body，不在 container 子树内 —— 外点判定要把面板也算作「内部」。
      if (
        (containerRef.current && containerRef.current.contains(t)) ||
        (panelRef.current && panelRef.current.contains(t))
      ) {
        return
      }
      // 点外部关闭：不主动归还焦点，避免跟用户正要点击的目标抢焦点
      setOpen(false)
      setOpenSub(null)
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setOpen(false)
        setOpenSub(null)
        // Esc 是显式关闭手势：把焦点归还触发元素
        triggerRef.current?.focus()
        return
      }

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        moveFocus(e.key === 'ArrowDown' ? 1 : -1)
        return
      }

      if (e.key === 'Enter' || e.key === ' ') {
        const active = document.activeElement
        const inPanel =
          active instanceof HTMLElement &&
          active.getAttribute('role') === 'menuitem' &&
          panelRef.current?.contains(active)
        if (!inPanel) return
        // 面板项本就是 <button>，但 keydown 层统一接管可避免 Space 在部分浏览器上
        // 触发页面滚动、以及双击（原生 click + 本处理）导致 onClick 跑两次
        e.preventDefault()
        ;(active as HTMLElement).click()
      }
    }

    document.addEventListener('mousedown', handleClickOutside)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, moveFocus])

  const handleItemClick = (item: DropdownItem) => {
    // 禁用的占位项点击无动作（按钮本身已 disabled，这里再兜一层防止程序化调用）。
    if (item.disabled) return
    item.onClick()
    setOpen(false)
    setOpenSub(null)
  }

  const handleTriggerKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      setOpen((prev) => !prev)
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      pendingFocusRef.current = 0
      setOpen(true)
      return
    }
    if (e.key === 'Escape') {
      setOpen(false)
      setOpenSub(null)
    }
  }

  const panelBase =
    'motion-pop-in absolute z-50 min-w-[160px] rounded-lg border border-border bg-popover p-1 shadow-elevation-3'

  // ── 面板 portal 到 body ────────────────────────────────────────────────
  // 面板原先 absolute 挂在触发元素旁边，会被任意祖先的 overflow-hidden 裁剪、
  // 也被低层级层叠上下文（如侧栏）困住 z-index。改为 portal + fixed 定位后
  // 只依赖视口坐标，与 DOM 位置彻底解耦。
  const [panelPos, setPanelPos] = useState<CSSProperties | null>(null)

  useLayoutEffect(() => {
    if (!open) {
      setPanelPos(null)
      return
    }
    const r = triggerRef.current?.getBoundingClientRect()
    if (!r) return
    const GAP = 4 // 原 mt-1 / mb-1 的 4px 间隙
    const next: CSSProperties =
      side === 'top'
        ? { bottom: window.innerHeight - r.top + GAP }
        : { top: r.bottom + GAP }
    if (align === 'right') next.right = Math.max(8, window.innerWidth - r.right)
    else next.left = Math.max(8, r.left)
    setPanelPos(next)
  }, [open, side, align])

  // 主面板专用样式：fixed 定位 + 最高一档 z，子菜单仍复用 panelBase（absolute）。
  const portalPanelClass =
    'motion-pop-in fixed z-[60] min-w-[160px] rounded-lg border border-border bg-popover p-1 shadow-elevation-3'

  // 需要保住焦点时，mousedown 一律 preventDefault：浏览器不会把焦点从当前输入控件
  // 移走（click 仍会触发，键盘导航靠程序化 focus、不受影响）。
  const preventFocusSteal = preserveFocus
    ? (e: ReactMouseEvent<HTMLElement>): void => e.preventDefault()
    : undefined

  const panelOrigin =
    side === 'top'
      ? align === 'right'
        ? 'origin-bottom-right'
        : 'origin-bottom-left'
      : align === 'right'
        ? 'origin-top-right'
        : 'origin-top-left'

  const renderRow = (
    item: DropdownItem,
    onClose: () => void,
    btnRef?: (el: HTMLButtonElement | null) => void
  ) =>
    item.separator ? (
      <div role="separator" className="my-1 h-px bg-border" />
    ) : (
      <button
        ref={btnRef}
        role="menuitem"
        disabled={item.disabled}
        onClick={onClose}
        onMouseDown={preventFocusSteal}
        className={cn(
          'flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm transition-colors duration-fast ease-standard',
          item.disabled
            ? // 占位项：变灰、不可点、鼠标不显示手型（cursor-default 覆盖外层的 cursor-pointer）
              'cursor-default text-muted-foreground/50'
            : cn(
                'hover:bg-accent hover:text-accent-foreground',
                'focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none',
                item.active && 'bg-accent/60',
                item.danger
                  ? 'text-destructive hover:bg-destructive/10'
                  : 'text-foreground'
              )
        )}
      >
        {item.icon && <span className="shrink-0">{item.icon}</span>}
        {/* 不换行 + 不设 min-w-0：标签撑住自身宽度，面板宽度由最长的一行决定。
            此前是 min-w-0 flex-1（可被压缩）+ 面板固定 min-w，遇到「切换开发人员工具
            + Ctrl+Shift+I」这种长行会被挤成三行换行，同组条目宽窄不一。 */}
        <span className="flex-1 whitespace-nowrap text-left">{item.label}</span>
        {item.shortcut && (
          // 快捷键胶囊：'Ctrl+Z' → [Ctrl] + [Z]。与设计 token 一致（muted 底 + 圆角 + 小号字）。
          <span className="ml-2 flex shrink-0 items-center gap-0.5">
            {item.shortcut.split('+').map((key, i) => (
              <Fragment key={`${key}-${i}`}>
                {i > 0 && (
                  <span className="text-[10px] leading-none text-muted-foreground/60">
                    +
                  </span>
                )}
                <kbd className="rounded bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
                  {key}
                </kbd>
              </Fragment>
            ))}
          </span>
        )}
        {item.submenu && (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        )}
        {!item.submenu && item.active && (
          <Check className="h-3.5 w-3.5 shrink-0 text-accent-foreground" />
        )}
      </button>
    )

  return (
    <div ref={containerRef} className={cn('relative', fullWidth ? 'block w-full' : 'inline-block')}>
      <div
        ref={triggerRef}
        role="button"
        tabIndex={0}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        onKeyDown={handleTriggerKeyDown}
        onMouseDown={preventFocusSteal}
        className={cn('cursor-pointer', fullWidth ? 'flex w-full' : 'inline-flex')}
      >
        {trigger}
      </div>
      {open && panelPos && (
        createPortal(
          <div
            ref={panelRef}
            role="menu"
            style={panelPos}
            className={cn(portalPanelClass, panelOrigin, panelClassName)}
          >
          {items.map((item, index) =>
            item.header ? (
              // 分组标题：非交互，等宽小字 + 字母间距，与行内容拉开层级。
              <div
                key={index}
                className="px-3 pb-1 pt-2 font-mono text-[10px] uppercase tracking-[0.18em] text-muted-foreground/70"
              >
                {item.header}
              </div>
            ) : item.separator ? (
              <div key={index} role="separator" className="my-1 h-px bg-border" />
            ) : (
              <div
                key={index}
                className="relative"
                onMouseLeave={() => item.submenu && scheduleSubClose()}
              >
                <div
                  onMouseEnter={() => {
                    if (!item.submenu) return
                    // 幂等展开：再进入同一行不翻转状态，否则「移出再移回」会把
                    // 已经展开的子菜单关掉。
                    cancelSubClose()
                    setOpenSub(index)
                  }}
                >
                  {renderRow(item, () => handleItemClick(item), (el) => {
                    itemRefs.current[index] = el
                  })}
                </div>
                {item.submenu && openSub === index && (
                  <div
                    role="menu"
                    // 不加 ml-1：那 4px 会把子菜单推到父项容器盒子之外，鼠标横移时会
                    // 踩进"既不在行内也不在子菜单内"的空档而触发关闭。视觉间隙由父
                    // 面板自身的 p-1 提供，命中区域则与父项容器右缘相接、保持连续。
                    className={cn(panelBase, 'origin-left left-full top-0')}
                    onMouseEnter={cancelSubClose}
                    onMouseLeave={scheduleSubClose}
                  >
                    {item.submenu.map((sub, subIdx) =>
                      sub.separator ? (
                        <div key={subIdx} role="separator" className="my-1 h-px bg-border" />
                      ) : (
                        <div key={subIdx}>
                          {renderRow(sub, () => handleItemClick(sub))}
                        </div>
                      )
                    )}
                  </div>
                )}
              </div>
            )
          )}
        </div>,
          document.body
        )
      )}
    </div>
  )
}

/*
 * 子菜单的键盘取舍：子菜单仍由 hover（onMouseEnter/onMouseLeave）展开，方向键只在
 * 顶层项之间移动。原因是「聚焦即展开子菜单」需要进入/退出子菜单的双向焦点管理与
 * 方向键左右切层，复杂度远超本次范围；而顶层项的键盘操作（Enter/Space 激活、Esc
 * 关闭并归还焦点）已能覆盖 ChatInput / Sidebar / 模型选择等全部现有调用场景。
 */