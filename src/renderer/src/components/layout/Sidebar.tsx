import { useState, type ReactNode } from 'react'
import {
  Plus,
  Search,
  Settings,
  Boxes,
  Library,
  Zap,
  Bot,
  ListFilter,
  Sun,
  Moon,
  Palette,
  Monitor,
  UserRound,
  LogOut,
} from 'lucide-react'
import { useConversationStore } from '@/stores/conversationStore'
import { useAuthStore } from '@/stores/authStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { Input, Avatar, Dropdown, showToast, type DropdownItem } from '@/components/ui'
import { ConversationList } from './ConversationList'
import { cn } from '@/utils/cn'

export interface SidebarProps {
  onOpenSettings: () => void
}

interface NavItem {
  key: string
  label: string
  icon: ReactNode
  /** When set, this nav item performs a real action instead of a toast. */
  action?: 'new-conversation'
}

/** Primary navigation — the first item creates a conversation, the rest are placeholders. */
const NAV_ITEMS: NavItem[] = [
  { key: 'new', label: '新建任务', icon: <Plus className="h-4 w-4" />, action: 'new-conversation' },
  { key: 'plugins', label: '插件市场', icon: <Boxes className="h-4 w-4" /> },
  { key: 'templates', label: '模板库', icon: <Library className="h-4 w-4" /> },
  { key: 'automation', label: '自动化', icon: <Zap className="h-4 w-4" /> },
  { key: 'assistant', label: '办公助理', icon: <Bot className="h-4 w-4" /> },
]

/**
 * Left sidebar — Trae-style navigation panel (250px wide).
 *
 * Structure:
 *   1. Primary nav (新建任务 / 插件市场 / 模板库 / 自动化 / 办公助理)
 *   2. "任务列表" section header (with + and filter actions) + search
 *   3. Scrollable conversation list
 *   4. Footer with user info (avatar + name + free badge) and settings
 */
export function Sidebar({ onOpenSettings }: SidebarProps) {
  const { startNewConversation } = useConversationStore()
  const { user, logout } = useAuthStore()
  const theme = useWorkspaceStore((s) => s.theme)
  const setTheme = useWorkspaceStore((s) => s.setTheme)
  const [searchQuery, setSearchQuery] = useState('')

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

  const userInitials = user?.username
    ? user.username.slice(0, 2).toUpperCase()
    : 'U'

  const noop = () => {}
  const accountLabel = user ? `${user.username} · ${user.userAccount}` : '未登录'
  const menuItems: DropdownItem[] = [
    {
      label: accountLabel,
      icon: <UserRound className="h-4 w-4" />,
      onClick: () =>
        showToast(
          'info',
          `${user?.username}（账号：${user?.userAccount}） 邮箱：${user?.email ?? '-'}`
        ),
    },
    { separator: true, label: '', onClick: noop },
    {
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
    },
    { separator: true, label: '', onClick: noop },
    { label: '设置', icon: <Settings className="h-4 w-4" />, onClick: onOpenSettings },
    { separator: true, label: '', onClick: noop },
    {
      label: '退出登录',
      icon: <LogOut className="h-4 w-4" />,
      danger: true,
      onClick: () => void logout(),
    },
  ]

  return (
    <aside className="flex w-[250px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground">
      {/* ── Primary navigation ────────────────────────────────────────── */}
      <nav className="space-y-0.5 px-2 pt-2">
        {NAV_ITEMS.map((item) => (
          <button
            key={item.key}
            type="button"
            onClick={() => handleNavClick(item)}
            className={cn(
              'flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium',
              'text-sidebar-foreground transition-colors hover:bg-sidebar-accent/80'
            )}
          >
            <span className="text-muted-foreground">{item.icon}</span>
            {item.label}
          </button>
        ))}
      </nav>

      {/* ── Task list section header ──────────────────────────────────── */}
      <div className="mt-3 flex items-center justify-between px-3">
        <span className="text-xs font-semibold text-muted-foreground">
          任务列表
        </span>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            aria-label="新建任务"
            onClick={() => handleNewConversation()}
            className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent/80 hover:text-foreground"
          >
            <Plus className="h-4 w-4" />
          </button>
          <button
            type="button"
            aria-label="筛选"
            onClick={() => showToast('info', '筛选功能开发中')}
            className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent/80 hover:text-foreground"
          >
            <ListFilter className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* ── Search ────────────────────────────────────────────────────── */}
      <div className="px-2 pb-1 pt-1.5">
        <Input
          variant="quiet"
          placeholder="搜索对话..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          leftIcon={<Search className="h-3.5 w-3.5" />}
          className="text-xs"
        />
      </div>

      {/* ── Conversation list ─────────────────────────────────────────── */}
      <ConversationList searchQuery={searchQuery || undefined} />

      {/* ── Footer: user menu ─────────────────────────────────────────── */}
      <div className="border-t border-sidebar-border px-2 py-2.5">
        <Dropdown
          align="left"
          side="top"
          panelClassName="w-[232px]"
          trigger={
            <div className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-sidebar-accent">
              <Avatar fallback={userInitials} size="md" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-xs font-medium text-sidebar-foreground">
                    {user?.username ?? '未登录'}
                  </span>
                  <span className="shrink-0 rounded-sm bg-muted px-1 py-px text-[10px] font-medium text-muted-foreground">
                    免费
                  </span>
                </div>
                <p className="truncate text-[11px] text-muted-foreground">
                  本地 AI 工作空间
                </p>
              </div>
            </div>
          }
          items={menuItems}
        />
      </div>
    </aside>
  )
}
