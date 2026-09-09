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
} from 'lucide-react'
import { useConversationStore } from '@/stores/conversationStore'
import { useAuthStore } from '@/stores/authStore'
import { Button, Input, Avatar, showToast } from '@/components/ui'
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
  const { user } = useAuthStore()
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

      {/* ── Footer: user info + settings ──────────────────────────────── */}
      <div className="flex items-center gap-2 border-t border-sidebar-border px-3 py-2.5">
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
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0 text-muted-foreground"
          onClick={onOpenSettings}
          aria-label="设置"
        >
          <Settings className="h-4 w-4" />
        </Button>
      </div>
    </aside>
  )
}
