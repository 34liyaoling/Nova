import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Plus, Sun, Moon, Palette, Monitor, UserRound, Settings, LogOut, Search } from 'lucide-react'
import { useConversationStore } from '@/stores/conversationStore'
import { useAuthStore } from '@/stores/authStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { Avatar, Dropdown, showToast, SectionLabel, Input, type DropdownItem } from '@/components/ui'
import { IconModeCode, IconWallet } from '@/components/icons/NovaIcons'
import { SettingsDialog } from '@/components/settings/SettingsDialog'
import { WalletDialog } from '@/components/billing/WalletDialog'
import { ConversationList } from './ConversationList'
import { DEFAULTS } from '@/utils/constants'
import { cn } from '@/utils/cn'

interface NavItem {
  key: string
  label: string
  icon: ReactNode
  /** When set, this nav item performs a real action instead of a toast. */
  action?: 'new-conversation'
}

/** Primary navigation — creates a conversation. */
const NAV_ITEMS: NavItem[] = [
  { key: 'new', label: '新建任务', icon: <Plus className="h-4 w-4" />, action: 'new-conversation' },
]

/**
 * Left sidebar — Trae-style navigation panel (250px wide).
 *
 * Structure:
 *   1. Code mode tab (从顶栏挪来，置于最顶上)
 *   2. Primary nav (新建任务)
 *   3. "任务列表" section header (with + action) + search
 *   4. Scrollable conversation list
 *   5. Footer with user info (avatar + name)
 */
export function Sidebar() {
  const { startNewConversation } = useConversationStore()
  const { user, logout } = useAuthStore()
  const theme = useWorkspaceStore((s) => s.theme)
  const setTheme = useWorkspaceStore((s) => s.setTheme)
  const systems = useWorkspaceStore((s) => s.systems)
  const setSystem = useWorkspaceStore((s) => s.setSystem)
  // 折叠态：决定 <aside> 宽度（250px ↔ 0）。
  const sidebarCollapsed = useWorkspaceStore((s) => s.sidebarCollapsed)
  // 顶栏搜索按钮 / Ctrl+G 的信号：每次自增即聚焦下面的搜索框。
  const focusSearchSignal = useWorkspaceStore((s) => s.focusSearchSignal)

  // 侧栏搜索框的关键字：直接喂给 ConversationList 的 searchQuery（按标题过滤）。
  const [searchQuery, setSearchQuery] = useState('')
  const searchInputRef = useRef<HTMLInputElement>(null)

  // 账户区不再承载登录：未登录时这里连账号项都不渲染，登录入口只在正文画布上
  // （未登录时 <ChatView /> 被 <LoginPage /> 替换）。会话过期也不再弹框 ——
  // 登录态失效后画布自动变回登录页。
  const [settingsOpen, setSettingsOpen] = useState(false)
  // 钱包弹窗：用户菜单里的「钱包」入口打开；余额不足（402）时也会被全局事件唤起。
  const [walletOpen, setWalletOpen] = useState(false)

  // 「去充值」直达入口：对话因余额不足（402）失败时由聊天区广播该事件，
  // 打开钱包面板，用户无需自己去用户菜单里翻。
  useEffect(() => {
    const handleOpenWallet = () => setWalletOpen(true)
    window.addEventListener('billing:open-wallet', handleOpenWallet)
    return () => window.removeEventListener('billing:open-wallet', handleOpenWallet)
  }, [])

  // 聚焦搜索框：requestFocusSearch 已把 sidebarCollapsed 置回 false，这里等一帧让
  // 宽度动画起步后再 focus —— 在 width:0 的容器内立即 focus 会被浏览器滚走位置。
  useEffect(() => {
    if (!focusSearchSignal) return
    const timer = window.setTimeout(() => searchInputRef.current?.focus(), 0)
    return () => window.clearTimeout(timer)
  }, [focusSearchSignal])
  const handleNewConversation = () => {
    // 只清空当前会话，回到空状态；真正创建延迟到发送第一条消息时（ChatInput）
    startNewConversation()
  }

  const handleNavClick = (item: NavItem) => {
    if (item.action === 'new-conversation') {
      handleNewConversation()
      return
    }
    showToast('info', '该功能开发中，敬请期待')
  }

  // 目前只剩 Code 一个模式：页签恒为选中态，点击即切到对应工作区（未就绪时给提示）。
  const handleSwitchMode = () => {
    const target = systems.find((s) => s.code === DEFAULTS.SYSTEM_CODE)
    if (!target) {
      showToast('info', '当前没有可用的「Design」工作区')
      return
    }
    setSystem(target.code)
  }

  const userInitials = user?.username
    ? user.username.slice(0, 2).toUpperCase()
    : 'U'

  const noop = () => {}
  const accountLabel = user ? `${user.username} · ${user.userAccount}` : '未登录'

  // 主题项两种状态下都要有：未登录也能切主题（纯本地偏好，不依赖后端）。
  const themeItem: DropdownItem = {
    label: '主题',
    icon: <Palette className="h-4 w-4" />,
    onClick: noop,
    submenu: [
      {
        label: '亮色',
        icon: <Sun className="h-4 w-4" />,
        active: theme === 'light',
        onClick: () => setTheme('light'),
      },
      {
        label: '深色',
        icon: <Moon className="h-4 w-4" />,
        active: theme === 'dark',
        onClick: () => setTheme('dark'),
      },
      {
        label: '跟随系统',
        icon: <Monitor className="h-4 w-4" />,
        active: theme === 'system',
        onClick: () => setTheme('system'),
      },
    ],
  }

  // 未登录：不渲染任何账号项（登录入口只在正文画布上），菜单只剩 主题 / 钱包 / 设置；
  // 已登录：首项是账号信息（点击看详情），末项是退出登录。
  const menuItems: DropdownItem[] = [
    ...(user
      ? ([
          {
            label: accountLabel,
            icon: <UserRound className="h-4 w-4" />,
            onClick: () =>
              showToast(
                'info',
                `${user.username}（账号：${user.userAccount}） 邮箱：${user.email ?? '-'}`
              ),
          },
        ] as DropdownItem[])
      : []),
    { separator: true, label: '', onClick: noop },
    themeItem,
    {
      // 钱包入口：与「主题 / 设置」同级。充值 + 查看余额与流水。
      label: '钱包',
      icon: <IconWallet className="h-4 w-4" />,
      onClick: () => setWalletOpen(true),
    },
    {
      // 设置入口：与主题同级，未登录也可打开（面板会给空态提示，不报错）。
      label: '设置',
      icon: <Settings className="h-4 w-4" />,
      onClick: () => setSettingsOpen(true),
    },
    ...(user
      ? ([
          { separator: true, label: '', onClick: noop },
          {
            label: '退出登录',
            icon: <LogOut className="h-4 w-4" />,
            danger: true,
            onClick: () => void logout(),
          },
        ] as DropdownItem[])
      : []),
  ]

  return (
    // 侧栏不再画右边界、也不再单独铺底色：与顶栏、右栏同底色连成一整块轨道，分离
    // 交给正文那张圆角画布卡片的描边/投影承担。「轨道色 + 一条竖线」是双重强调，
    // 正是把界面切成三个硬格子的来源。
    //
    // 折叠：外层宽度在 250 ↔ 0 间过渡 + overflow-hidden 收起内容；内层恒为 250px，
    // 避免宽度动画过程中子元素被压缩导致文字折行 / 抖动。
    <aside
      className={cn(
        'mica-surface shrink-0 overflow-hidden transition-[width] duration-base ease-standard',
        sidebarCollapsed ? 'w-0' : 'w-[250px]'
      )}
    >
      <div className="flex h-full w-[250px] flex-col text-sidebar-foreground transition-colors duration-slow ease-standard">
        {/* ── Mode tab ──────────────────────────────────────────────────── */}
        {/* 从顶栏搬来的模式页签。只剩 Code 一个模式，故轨道里就它一枚、恒为选中。 */}
        <div className="px-2 pt-2">
          <nav className="inline-flex items-center rounded-lg bg-muted p-0.5">
            <button
              type="button"
              onClick={handleSwitchMode}
              className={cn(
                'flex items-center gap-1.5 rounded-md bg-card px-2.5 py-1 text-xs font-medium text-foreground shadow-elevation-1',
                'transition-colors duration-fast ease-standard'
              )}
            >
              <IconModeCode className="h-3.5 w-3.5" />
              Design
            </button>
          </nav>
        </div>

        {/* ── Primary navigation ────────────────────────────────────────── */}
        <nav className="space-y-0.5 px-2 pt-2">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => handleNavClick(item)}
              className={cn(
                'flex w-full items-center gap-2 rounded-lg border border-border bg-muted/60 px-2.5 py-2 text-left text-[13px] font-medium',
                'text-sidebar-foreground transition-colors duration-fast ease-standard hover:bg-muted'
              )}
            >
              <span className="text-muted-foreground">{item.icon}</span>
              {item.label}
            </button>
          ))}
        </nav>

        {/* ── Task list section header ──────────────────────────────────── */}
        <div className="mt-3 flex items-center justify-between px-3">
          <SectionLabel>任务列表</SectionLabel>
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              aria-label="新建任务"
              onClick={() => handleNewConversation()}
              className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors duration-fast ease-standard hover:bg-sidebar-accent/80 hover:text-foreground"
            >
              <Plus className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* ── Search ────────────────────────────────────────────────────── */}
        {/* 关键字经 searchQuery 传给 ConversationList（按标题过滤）；该框也是顶栏
            搜索按钮 / Ctrl+G 的聚焦目标（见上面的 focusSearchSignal effect）。 */}
        <div className="px-2 pt-2">
          <Input
            ref={searchInputRef}
            variant="quiet"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索任务"
            aria-label="搜索任务"
            leftIcon={<Search className="h-3.5 w-3.5" />}
            className="h-8 rounded-md text-xs"
          />
        </div>

        {/* ── Conversation list ─────────────────────────────────────────── */}
        <ConversationList searchQuery={searchQuery} />

        {/* ── Footer: user menu ─────────────────────────────────────────── */}
        {/* 不画上边界横线：用户菜单本体（头像 + 用户名 + 悬停底色）已足以与上方列表区分。 */}
        <div className="px-2 py-2.5">
          <Dropdown
            align="left"
            side="top"
            // 点击区撑满页脚可用宽度(250 - 2×8 = 234px)，与上方 232px 的面板基本齐平，
            // 否则触发区会收缩成「头像+文字」的自然宽度，比面板窄一截。
            fullWidth
            panelClassName="w-[232px]"
            trigger={
              <div className="flex w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-3 transition-colors duration-fast ease-standard hover:bg-sidebar-accent">
                <Avatar fallback={userInitials} size="md" />
                <div className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium text-sidebar-foreground">
                    {user ? `${user.username} · ${user.userAccount}` : '未登录'}
                  </span>
                </div>
              </div>
            }
            items={menuItems}
          />

          {/* 设置弹窗：模型参数等。 */}
          <SettingsDialog isOpen={settingsOpen} onClose={() => setSettingsOpen(false)} />

          {/* 钱包弹窗：余额 + 流水 + 充值。 */}
          <WalletDialog isOpen={walletOpen} onClose={() => setWalletOpen(false)} />
        </div>
      </div>
    </aside>
  )
}
