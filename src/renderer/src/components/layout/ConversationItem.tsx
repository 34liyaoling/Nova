import { memo } from 'react'
import { MoreHorizontal, Trash2, MessageSquare } from 'lucide-react'
import type { Conversation } from '@shared/types'
import { Dropdown } from '@/components/ui'
import { cn } from '@/utils/cn'

/**
 * Format an ISO date string as a human-readable relative time in Chinese.
 *
 *   刚刚           < 1 min
 *   X分钟前         < 60 min
 *   X小时前         < 24 h
 *   X天前           < 7 days
 *   yyyy/m/d        otherwise
 */
function formatRelativeTime(dateStr: string): string {
  const date = new Date(dateStr)
  const now = new Date()
  const diffMs = now.getTime() - date.getTime()
  const diffMin = Math.floor(diffMs / 60000)
  const diffHour = Math.floor(diffMs / 3600000)
  const diffDay = Math.floor(diffMs / 86400000)

  if (diffMin < 1) return '刚刚'
  if (diffMin < 60) return `${diffMin}分钟前`
  if (diffHour < 24) return `${diffHour}小时前`
  if (diffDay < 7) return `${diffDay}天前`
  return date.toLocaleDateString('zh-CN')
}

export interface ConversationItemProps {
  conversation: Conversation
  isActive: boolean
  onClick: () => void
  onDelete: () => void
}

function ConversationItemComponent({
  conversation,
  isActive,
  onClick,
  onDelete,
}: ConversationItemProps) {
  const menuItems = [
    {
      label: '删除',
      onClick: onDelete,
      icon: <Trash2 className="h-4 w-4" />,
      danger: true,
    },
  ]

  return (
    <div
      onClick={onClick}
      onContextMenu={(e) => e.preventDefault()}
      className={cn(
        'group relative cursor-pointer rounded-lg py-2 pl-3 pr-2 transition-colors duration-150',
        isActive
          ? 'bg-sidebar-accent text-sidebar-accent-foreground'
          : 'hover:bg-sidebar-accent/60'
      )}
    >
      {/* Active indicator bar */}
      {isActive ? (
        <span className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-primary" />
      ) : null}

      {/* Title row */}
      <div className="flex items-center justify-between gap-1.5">
        <h3 className="min-w-0 flex-1 truncate text-[13px] font-medium leading-tight">
          {conversation.title}
        </h3>
        {/* More button — visible on hover or when active */}
        <div
          onClick={(e) => e.stopPropagation()}
          className={cn(
            'shrink-0 transition-opacity',
            isActive ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
          )}
        >
          <Dropdown
            trigger={
              <span className="flex h-5 w-5 items-center justify-center rounded-md text-muted-foreground hover:bg-accent/60 hover:text-foreground">
                <MoreHorizontal className="h-4 w-4" />
              </span>
            }
            items={menuItems}
            align="right"
          />
        </div>
      </div>

      {/* Meta row: time + model */}
      <div className="mt-1 flex items-center gap-1.5 pl-0.5">
        <MessageSquare className="h-3 w-3 text-muted-foreground/60" />
        <span className="text-[11px] text-muted-foreground">
          {formatRelativeTime(conversation.createTime)}
        </span>
        {conversation.model && (
          <span className="truncate rounded-sm bg-muted px-1 py-px text-[10px] font-normal text-muted-foreground">
            {conversation.model}
          </span>
        )}
      </div>
    </div>
  )
}

export const ConversationItem = memo(ConversationItemComponent)
