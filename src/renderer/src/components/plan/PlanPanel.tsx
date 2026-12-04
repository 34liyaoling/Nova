import { type FC } from 'react'
import { Check, Circle, Loader2 } from 'lucide-react'
import { useRunSelector } from '@/stores/chatStore'
import { cn } from '@/utils/cn'

export interface PlanPanelProps {
  conversationId: number
}

/**
 * 右栏「计划」页签内容。
 *
 * <p>只读——P0 阶段计划由模型单方维护。理由：计划先要证明「模型能记住自己做到哪」，
 * 再谈「用户能不能改」。两件事混在一起做，容易两头都不落地。</p>
 */
export const PlanPanel: FC<PlanPanelProps> = ({ conversationId }) => {
  // 只订 plan 字段：计划数组引用只在模型更新计划时变化。
  const plan = useRunSelector(conversationId, (run) => run.plan)

  if (!plan || plan.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 px-6 pt-14 text-center">
        <div className="flex h-10 w-10 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-elevation-1">
          <Circle className="h-4 w-4" />
        </div>
        <p className="text-xs text-muted-foreground">
          这个任务还没有拆解步骤。遇到需要三步以上的任务，Nova 会先列一份计划。
        </p>
      </div>
    )
  }

  const done = plan.filter((s) => s.status === 'completed').length
  const running = plan.find((s) => s.status === 'in_progress')
  const percent = Math.round((done / plan.length) * 100)

  return (
    <div className="p-3">
      <div className="mb-3">
        <div className="flex items-baseline justify-between">
          <span className="text-xs text-muted-foreground">
            {running ? running.activeForm ?? running.title : done === plan.length ? '全部完成' : '准备中'}
          </span>
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {done}/{plan.length}
          </span>
        </div>
        {/* 进度条用 inline width：档位类无法表达任意百分比。 */}
        <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-secondary">
          <div
            className="h-full rounded-full bg-primary transition-[width] duration-slow ease-standard motion-reduce:transition-none"
            style={{ width: `${percent}%` }}
          />
        </div>
      </div>

      <ol className="space-y-1">
        {plan.map((step, i) => {
          const isDone = step.status === 'completed'
          const isRunning = step.status === 'in_progress'
          return (
            <li
              key={`${i}-${step.title}`}
              className={cn(
                'flex items-start gap-2 rounded-lg px-2 py-1.5',
                isRunning && 'bg-primary/10'
              )}
            >
              <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                {isDone ? (
                  <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                ) : isRunning ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
                ) : (
                  <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground/40" />
                )}
              </span>
              <span
                className={cn(
                  'min-w-0 flex-1 text-sm leading-relaxed',
                  isDone
                    ? 'text-muted-foreground line-through decoration-border'
                    : isRunning
                      ? 'font-medium text-foreground'
                      : 'text-foreground/80'
                )}
              >
                {isRunning ? step.activeForm ?? step.title : step.title}
              </span>
            </li>
          )
        })}
      </ol>

      {done === plan.length ? (
        <p className="mt-3 border-t border-border/70 pt-2 text-xs text-muted-foreground">
          这条计划已全部完成。
        </p>
      ) : null}
    </div>
  )
}

export default PlanPanel
