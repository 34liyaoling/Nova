import { useEffect } from 'react'
import {
  PanelLeft,
  PanelLeftOpen,
  Search,
  MoreHorizontal,
  Undo2,
  Redo2,
  Scissors,
  Copy,
  Clipboard,
  Maximize,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  Code,
  ScrollText,
  Bug,
  AppWindow,
  FileText,
  Send,
  FolderOpen,
  RefreshCw,
  Info,
} from 'lucide-react'
import { Dropdown, showToast, type DropdownItem } from '@/components/ui'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { cn } from '@/utils/cn'

/**
 * 顶栏左上角的 5 个组件 —— 复刻 Trae Work：侧栏折叠 / 搜索 / 编辑 / 查看 / 帮助。
 *
 * 结构说明：
 *   - 前两个是图标按钮（折叠侧栏、聚焦搜索），后三个是下拉菜单；
 *   - 整条容器是 `-webkit-app-region: no-drag`：顶栏其余部分是窗口拖拽区，只有把
 *     这一小片显式声明为 no-drag，里面的按钮才点得动（否则 mousedown 会被系统
 *     当作拖窗口吞掉）；
 *   - 快捷键在 window 上统一监听（见下方 useEffect）。Chromium 对 Ctrl+Z/X/C/V 有
 *     内建处理，这里不重复注册，只补 Electron 无应用菜单后缺失的那几个
 *     （侧栏 / 搜索 / 全屏 / 缩放 / 开发者工具）。
 */

/** 无操作：仅供 DropdownItem 的类型要求（分隔线、禁用项）。 */
const noop = (): void => {}

/** 按钮外观：图标按钮用 w-7，文字按钮用 px-2；统一 hover 反馈。 */
const btnBase =
  'flex h-7 items-center rounded-md text-xs font-medium text-muted-foreground ' +
  'transition-colors duration-fast ease-standard hover:bg-muted hover:text-foreground'

export function AppMenuBar() {
  const sidebarCollapsed = useWorkspaceStore((s) => s.sidebarCollapsed)
  const toggleSidebar = useWorkspaceStore((s) => s.toggleSidebar)
  const openSearch = useWorkspaceStore((s) => s.openSearch)

  // 全局快捷键：Ctrl+B（侧栏）/ Ctrl+G（搜索）/ Ctrl+Shift+I（DevTools）/
  // F11（全屏）/ Ctrl+=、Ctrl+-、Ctrl+0（缩放）。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      // F11 不需要修饰键
      if (e.key === 'F11') {
        e.preventDefault()
        void window.nova?.app?.toggleFullScreen?.()
        return
      }
      const mod = e.ctrlKey || e.metaKey
      if (!mod) return
      const key = e.key.toLowerCase()
      if (key === 'b' && !e.shiftKey) {
        e.preventDefault()
        toggleSidebar()
      } else if (key === 'g' && !e.shiftKey) {
        e.preventDefault()
        openSearch()
      } else if (key === 'i' && e.shiftKey) {
        e.preventDefault()
        void window.nova?.app?.toggleDevTools?.()
      } else if (e.key === '=' || e.key === '+') {
        e.preventDefault()
        void window.nova?.app?.zoom?.('in')
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault()
        void window.nova?.app?.zoom?.('out')
      } else if (e.key === '0') {
        e.preventDefault()
        void window.nova?.app?.zoom?.('reset')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [toggleSidebar, openSearch])

  const editCmd = (command: 'undo' | 'redo' | 'cut' | 'copy' | 'paste') => (): void => {
    void window.nova?.app?.editCommand?.(command)
  }

  // ── 编辑(E) ────────────────────────────────────────────────────────────
  const editItems: DropdownItem[] = [
    { label: '撤销', icon: <Undo2 className="h-4 w-4" />, shortcut: 'Ctrl+Z', onClick: editCmd('undo') },
    { label: '恢复', icon: <Redo2 className="h-4 w-4" />, shortcut: 'Ctrl+Y', onClick: editCmd('redo') },
    { separator: true, label: '', onClick: noop },
    { label: '剪切', icon: <Scissors className="h-4 w-4" />, shortcut: 'Ctrl+X', onClick: editCmd('cut') },
    { label: '复制', icon: <Copy className="h-4 w-4" />, shortcut: 'Ctrl+C', onClick: editCmd('copy') },
    { label: '粘贴', icon: <Clipboard className="h-4 w-4" />, shortcut: 'Ctrl+V', onClick: editCmd('paste') },
  ]

  // ── 查看(V) ────────────────────────────────────────────────────────────
  const zoom = (action: 'in' | 'out' | 'reset') => (): void => {
    void window.nova?.app?.zoom?.(action)
  }
  const viewItems: DropdownItem[] = [
    {
      label: '全屏',
      icon: <Maximize className="h-4 w-4" />,
      shortcut: 'F11',
      onClick: () => void window.nova?.app?.toggleFullScreen?.(),
    },
    { separator: true, label: '', onClick: noop },
    { label: '放大', icon: <ZoomIn className="h-4 w-4" />, shortcut: 'Ctrl+=', onClick: zoom('in') },
    { label: '缩小', icon: <ZoomOut className="h-4 w-4" />, shortcut: 'Ctrl+-', onClick: zoom('out') },
    {
      label: '重置缩放',
      icon: <RotateCcw className="h-4 w-4" />,
      shortcut: 'Ctrl+NumPad0',
      onClick: zoom('reset'),
    },
  ]

  // ── 帮助(H)：能做的真做，做不了的占位（disabled）────────────────────────
  const showAbout = async (): Promise<void> => {
    const version = (await window.nova?.app?.getVersion?.()) ?? ''
    showToast('info', `Nova v${version}`)
  }
  const helpItems: DropdownItem[] = [
    {
      label: '切换开发人员工具',
      icon: <Code className="h-4 w-4" />,
      shortcut: 'Ctrl+Shift+I',
      onClick: () => void window.nova?.app?.toggleDevTools?.(),
    },
    { separator: true, label: '', onClick: noop },
    { label: '显示更新日志', icon: <ScrollText className="h-4 w-4" />, disabled: true, onClick: noop },
    { label: '报告问题', icon: <Bug className="h-4 w-4" />, disabled: true, onClick: noop },
    { label: '进程浏览器', icon: <AppWindow className="h-4 w-4" />, disabled: true, onClick: noop },
    { label: '帮助文档', icon: <FileText className="h-4 w-4" />, disabled: true, onClick: noop },
    { label: '联系我们', icon: <Send className="h-4 w-4" />, disabled: true, onClick: noop },
    {
      label: '在文件夹中打开日志',
      icon: <FolderOpen className="h-4 w-4" />,
      onClick: () => void window.nova?.app?.openLogs?.(),
    },
    { separator: true, label: '', onClick: noop },
    { label: '检查更新…', icon: <RefreshCw className="h-4 w-4" />, disabled: true, onClick: noop },
    { label: '关于', icon: <Info className="h-4 w-4" />, onClick: () => void showAbout() },
  ]

  // 编辑 / 查看 / 帮助 三组合并成同一个面板；组间用分隔线 + header 行交代「这一组
  // 是什么」。原先是三个文字菜单（编辑(E)/查看(V)/帮助(H)）——那是 Trae / Windows
  // 菜单栏的形态，用户已确认换掉。
  const menuItems: DropdownItem[] = [
    { header: '编辑', label: '', onClick: noop },
    ...editItems,
    { separator: true, label: '', onClick: noop },
    { header: '查看', label: '', onClick: noop },
    ...viewItems,
    { separator: true, label: '', onClick: noop },
    { header: '帮助', label: '', onClick: noop },
    ...helpItems,
  ]

  return (
    // no-drag：顶栏是窗口拖拽区，这里必须显式让开，否则按钮点不动。
    <div className="flex items-center gap-0.5 [-webkit-app-region:no-drag]">
      {/* 1. 侧栏折叠 */}
      <button
        type="button"
        onClick={toggleSidebar}
        aria-label={sidebarCollapsed ? '显示任务栏' : '隐藏任务栏'}
        title={sidebarCollapsed ? '显示任务栏 Ctrl+B' : '隐藏任务栏 Ctrl+B'}
        className={cn(btnBase, 'w-7 justify-center')}
      >
        {sidebarCollapsed ? (
          <PanelLeftOpen className="h-4 w-4" />
        ) : (
          <PanelLeft className="h-4 w-4" />
        )}
      </button>

      {/* 2. 搜索：打开居中搜索弹窗（TaskSearchModal），不再是聚焦侧栏输入框 */}
      <button
        type="button"
        onClick={openSearch}
        aria-label="搜索任务"
        title="搜索 Ctrl+G"
        className={cn(btnBase, 'w-7 justify-center')}
      >
        <Search className="h-4 w-4" />
      </button>

      {/* 3. 更多（编辑 / 查看 / 帮助）—— 三个文字菜单合并为一个 ⋯ 分组面板。
          preserveFocus：编辑组里的撤销/复制/粘贴要作用于当前聚焦的输入控件，
          因此面板不能把焦点抢走。 */}
      <Dropdown
        trigger={
          <span className={cn(btnBase, 'w-7 justify-center')} title="更多">
            <MoreHorizontal className="h-4 w-4" />
          </span>
        }
        items={menuItems}
        panelClassName="min-w-[240px] max-h-[70vh] overflow-y-auto"
        preserveFocus
      />
    </div>
  )
}
