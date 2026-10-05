import type { FC, ReactNode } from 'react'
import { AppWindow, FolderSearch, Gamepad2, Terminal } from 'lucide-react'
import { IconModeCode } from '@/components/icons/NovaIcons'
import { cn } from '@/utils/cn'

/** Quick-start prompts shown in the empty state. Clicking fills the input. */
const QUICK_STARTS = [
  {
    label: '应用开发',
    icon: <AppWindow className="h-3.5 w-3.5" />,
    prompt: '帮我开发一个 Web 应用，包含完整的前后端实现。',
  },
  {
    label: '项目理解',
    icon: <FolderSearch className="h-3.5 w-3.5" />,
    prompt: '帮我理解当前项目的代码结构和业务逻辑。',
  },
  {
    label: '游戏创意',
    icon: <Gamepad2 className="h-3.5 w-3.5" />,
    prompt: '帮我设计并实现一个有趣的小游戏。',
  },
  {
    label: '工具脚本',
    icon: <Terminal className="h-3.5 w-3.5" />,
    prompt: '帮我编写一个实用的工具脚本。',
  },
]

export interface EmptyStateProps {
  /**
   * 摆到中部的输入框（新建任务态）。
   *
   * 新建任务时输入框就在这组内容里、整体居中；一旦有了会话，它回到画布底部 ——
   * 那条路径由 ChatView 自己渲染 ChatInput，不走这个槽位。所以「输入框在中间」
   * 与「输入框在底部」不是同一个组件实例的两种样式，而是两处不同的摆放。
   */
  composerSlot?: ReactNode
  /** 入场渐显：标题 → 说明 → 输入框 → 快捷入口依次错峰出现。只给新建任务态开。 */
  animate?: boolean
}

/**
 * 空态 —— 全应用唯一的一处。
 *
 * 无会话（ChatView）与「会话已建立但还没有消息」（MessageList）共用它。
 * 此前这两处各有一套且文案互相冲突：一处是「Start Design」+ 快捷入口，
 * 另一处是「开始新的对话」+「在下方输入框中输入你的问题」，用户实际看到哪一套
 * 取决于有没有选中会话 —— 同一个空状态两种面孔，是不必要的认知负担。
 *
 * 保留的是这一套：它给出了具体的产品定位与四个可直接起步的入口，
 * 比一句通用引导更接近「第一次使用就能开始」。
 */
export const EmptyState: FC<EmptyStateProps> = ({ composerSlot, animate = false }) => {
  // 快捷提示只负责把文案回填进输入框（ChatInput 监听该事件），不直接发送，
  // 让用户还有机会改一改再发。
  const handleQuickStart = (prompt: string) => {
    window.dispatchEvent(new CustomEvent('nova:set-input', { detail: { value: prompt } }))
  }

  // 错峰序号：没有输入框时快捷入口往前挪一档，别空留一段延迟。
  const stepAt = (n: number) =>
    animate ? cn('motion-hero-in', n > 1 && `motion-hero-in-${n}`) : undefined

  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-5 px-6 text-center">
      <div className={cn('flex items-center gap-3 text-foreground', stepAt(1))}>
        <span className="flex h-11 w-11 items-center justify-center rounded-xl">
          <IconModeCode className="h-6 w-6 text-foreground" />
        </span>
        <span className="font-serif text-2xl font-semibold">Start Design</span>
      </div>
      <p
        className={cn(
          'max-w-md text-sm leading-relaxed text-muted-foreground',
          stepAt(2)
        )}
      >
        一个本地优先的 AI 开发工作空间，帮你编写代码、调试 Bug、优化性能，
        交付生产级代码产物。
      </p>

      {composerSlot ? <div className={cn('w-full', stepAt(3))}>{composerSlot}</div> : null}

      {/* Quick-start pills */}
      <div
        className={cn(
          'flex flex-wrap items-center justify-center gap-2',
          stepAt(composerSlot ? 4 : 3)
        )}
      >
        {QUICK_STARTS.map((item) => (
          <button
            key={item.label}
            type="button"
            onClick={() => handleQuickStart(item.prompt)}
            className="flex items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-accent/50 hover:text-accent-foreground"
          >
            <span className="text-muted-foreground">{item.icon}</span>
            {item.label}
          </button>
        ))}
      </div>
    </div>
  )
}

export default EmptyState