import { useState, type FC } from 'react'
import { Archive, ChevronDown } from 'lucide-react'
import { cn } from '@/utils/cn'

/**
 * 压缩 token 数的人话格式：24.7k / 120k。
 *
 * 保留一位小数并去掉尾零 —— 压缩量级通常在几千到几十万之间，
 * 「24.7k」比「24700」易读，比「25k」又不丢信息。
 */
const formatTokens = (tokens: number): string => {
  if (tokens <= 0) return '0'
  if (tokens < 1000) return String(tokens)
  return `${(tokens / 1000).toFixed(1).replace(/\.0$/, '')}k`
}

const formatClock = (at: number): string => {
  try {
    return new Date(at).toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return ''
  }
}

/**
 * 一次上下文压缩的对话内提示。
 *
 * 业界（Claude Code / Codex / Cursor 等）的通用做法：不弹窗、不打断，
 * 只在对话流里插一条**可折叠的分隔提示**，说明「早期对话已被压缩」，
 * 细节按需展开。这里沿用同一形态：
 *
 *  - 折叠态是一枚居中的灰胶囊，两侧细线把上下文切成「折叠前 / 折叠后」；
 *  - 展开态补充回收量、折叠轮数、发生时间，并明确「原文仍完整保留」，
 *    否则用户会误以为消息被删了；
 *  - 全程不占主色、不使用强调色，避免与真正的错误/审批争夺注意力。
 */
export interface ContextCompactionNoticeProps {
  /** 摘要覆盖范围内的用户轮数。 */
  foldedRounds: number
  /**
   * 现场压缩时的估算释放量；从库里回放的锚没有这个值（当时未落库），
   * 传 undefined 时只显示折叠轮数，不显示一行假的「0 tokens」。
   */
  reclaimedTokens?: number
  /** 发生时间（时间戳）。 */
  at: number
}

export const ContextCompactionNotice: FC<ContextCompactionNoticeProps> = ({
  foldedRounds,
  reclaimedTokens,
  at,
}) => {
  const [open, setOpen] = useState(false)

  const summary = [
    foldedRounds > 0 ? `折叠 ${foldedRounds} 轮早期对话为摘要` : '已把早期对话折叠为摘要',
    reclaimedTokens && reclaimedTokens > 0
      ? `释放 ${formatTokens(reclaimedTokens)} tokens`
      : '',
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <div className="motion-pop-in my-2 flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <span className="h-px flex-1 bg-border" aria-hidden />
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className={cn(
            'flex shrink-0 items-center gap-1.5 rounded-full border border-border',
            'bg-surface-sunken px-2.5 py-0.5 text-[11px] text-muted-foreground',
            'transition-colors duration-fast ease-standard',
            'hover:border-primary/40 hover:text-foreground'
          )}
        >
          <Archive className="h-3 w-3 shrink-0" />
          <span>上下文已压缩 · {summary}</span>
          <ChevronDown
            className={cn(
              'h-3 w-3 shrink-0 transition-transform duration-base ease-standard',
              open && 'rotate-180'
            )}
          />
        </button>
        <span className="h-px flex-1 bg-border" aria-hidden />
      </div>

      {open ? (
        <div className="flex flex-col gap-1 rounded-lg border border-border bg-surface-sunken px-3 py-2 text-[11px] text-muted-foreground">
          <p className="text-foreground/80">
            更早的对话已整理成结构化摘要，模型继续基于摘要工作；原始消息仍完整保留，
            可随时回溯，不会丢失。
          </p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
            <dt>折叠轮次</dt>
            <dd className="text-foreground/80">{foldedRounds} 轮</dd>
            {reclaimedTokens && reclaimedTokens > 0 ? (
              <>
                <dt>估算释放</dt>
                <dd className="text-foreground/80">
                  {formatTokens(reclaimedTokens)} tokens
                </dd>
              </>
            ) : null}
            <dt>发生时间</dt>
            <dd className="text-foreground/80">{formatClock(at)}</dd>
          </dl>
        </div>
      ) : null}
    </div>
  )
}
