import { useRunStore } from '@/stores/runStore'
import { memo } from 'react'
import { MoreHorizontal, Trash2 } from 'lucide-react'
import type { Conversation } from '@shared/types'
import { Dropdown } from '@/components/ui'
import { useChatStore } from '@/stores/chatStore'
import { cn } from '@/utils/cn'

export interface ConversationItemProps {
  conversation: Conversation
  isActive: boolean
  onClick: () => void
  onDelete: () => void
  /** 正在被删除：播放退出动效，由父级在动效结束后真正移除。 */
  removing?: boolean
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
  removing = false,
}: ConversationItemProps) {
  // 后台运行态：切走之后任务仍在跑，侧栏用一个小点提示「这个会话在忙」，
  // 否则用户只会看到一个停在旧快照上的会话项，误以为任务已经结束。
  const runStatus = useRunStore((s) => s.runs[conversation.id]?.status)
  const running = runStatus === 'streaming' || runStatus === 'awaiting_tool'
  const waitingApproval = runStatus === 'awaiting_approval'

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
        // 选中态卡片化：会话项从轨道里「浮」出来 —— 底面提亮到画布色 + 描边 + 一档高度。
        // 未选中时也保留 1px 边框（透明），否则选中/未选中之间会有 1px 的高度跳动。
        'group relative cursor-pointer rounded-md border py-1.5 pl-2 pr-1 transition-colors duration-fast ease-standard',
        isActive
          ? 'border-border bg-card text-foreground shadow-elevation-1'
          : 'border-transparent hover:bg-sidebar-accent/60',
        removing && 'motion-fade-out pointer-events-none'
      )}
    >
      {/* 选中态左侧指示条 */}
      {isActive ? (
        <span className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-primary transition-opacity duration-fast ease-standard" />
      ) : null}

      {/* 主标题（单行），更多按钮 hover/选中时显示 */}
      <div className="flex items-center justify-between gap-1.5">
        {running || waitingApproval ? (
          <span
            aria-label={waitingApproval ? '等待授权' : '运行中'}
            title={waitingApproval ? '等待授权' : '运行中'}
            className={cn(
              'h-1.5 w-1.5 shrink-0 animate-pulse rounded-full',
              waitingApproval ? 'bg-amber-500' : 'bg-primary'
            )}
          />
        ) : null}
        <h3 className="min-w-0 flex-1 truncate text-[13px] font-medium leading-snug">
          {conversation.title}
        </h3>
        <div
          onClick={(e) => e.stopPropagation()}
          className={cn(
            'shrink-0 transition-opacity duration-fast ease-standard',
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