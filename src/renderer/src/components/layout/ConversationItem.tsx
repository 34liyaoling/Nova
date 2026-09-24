import { memo } from 'react'
import { MoreHorizontal, Trash2 } from 'lucide-react'
import type { Conversation } from '@shared/types'
import { Dropdown } from '@/components/ui'
import { cn } from '@/utils/cn'

export interface ConversationItemProps {
  conversation: Conversation
  isActive: boolean
  onClick: () => void
  onDelete: () => void
}

/**
 * 单个会话/任务项：单行紧凑样式。
 * 仅显示标题 + hover/选中时出现的更多按钮，不再渲染时间/模型次要信息。
 */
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
        'group relative cursor-pointer rounded-md py-1.5 pl-2 pr-1 transition-colors duration-150',
        isActive
          ? 'bg-sidebar-accent text-sidebar-accent-foreground'
          : 'hover:bg-sidebar-accent/60'
      )}
    >
      {/* 选中态左侧指示条 */}
      {isActive ? (
        <span className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-primary" />
      ) : null}

      {/* 主标题（单行），更多按钮 hover/选中时显示 */}
      <div className="flex items-center justify-between gap-1.5">
        <h3 className="min-w-0 flex-1 truncate text-[13px] font-medium leading-snug">
          {conversation.title}
        </h3>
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
    </div>
  )
}

export const ConversationItem = memo(ConversationItemComponent)