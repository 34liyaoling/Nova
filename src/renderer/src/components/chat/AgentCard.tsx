import { useState, type FC } from 'react'
import { Bot, Brain, ChevronDown, ChevronUp, Loader2 } from 'lucide-react'
import { IconStatusSuccess, IconStatusError, IconToolGeneric } from '@/components/icons/NovaIcons'
import { cn } from '@/utils/cn'
import type { AgentRuntimeNode, AgentViewStep } from '@/stores/chatStore'
import { useConversationStore } from '@/stores/conversationStore'
import { getSubAgentArtifact } from '@/services/conversation'
import MarkdownRenderer from './MarkdownRenderer'
import { ReasoningPanel } from './ReasoningPanel'

/**
 * 单个子代理执行卡片：显示角色身份 + 内部的思考 / 工具结果 / 正文，
 * 并通过 agentMap 递归渲染内嵌的子代理（嵌套执行树）。
 *
 * 不占用外层时间线的左侧竖线，以内嵌卡片形式插在主管叙事序中。
 */
export interface AgentCardProps {
  node: AgentRuntimeNode
  /** 全部子代理节点的扁平索引（键为实例 id），用于解析内嵌子代理。 */
  agentMap: Record<string, AgentRuntimeNode>
}

const STATUS_META = {
  queued: { label: '排队中', cls: 'text-muted-foreground', dot: 'bg-muted-foreground/50' },
  running: { label: '执行中', cls: 'text-primary', dot: 'animate-pulse bg-primary' },
  done: { label: '完成', cls: 'text-emerald-600 dark:text-emerald-400', dot: 'bg-emerald-500' },
  // 跑满迭代上限但没跑完：既不是成功也不是故障，用琥珀色区分「还能继续」与「已经坏了」。
  incomplete: {
    label: '未完成',
    cls: 'text-amber-600 dark:text-amber-500',
    dot: 'bg-amber-500',
  },
  error: { label: '出错', cls: 'text-red-500', dot: 'bg-red-500' },
  // 中断单独一档：用户主动停止不是故障，用红色会让人以为任务崩了。
  cancelled: {
    label: '已中断',
    cls: 'text-yellow-600 dark:text-yellow-500',
    dot: 'bg-yellow-500',
  },
  // 保护性终止：不是故障、也不是用户操作，用琥珀色并写明原因方向。
  loop_guard: {
    label: '循环保护终止',
    cls: 'text-amber-600 dark:text-amber-500',
    dot: 'bg-amber-500',
  },
  // 预算超限：本回合调用/派发/token 越界，属保护性终止。
  budget_exceeded: {
    label: '预算超限',
    cls: 'text-amber-600 dark:text-amber-500',
    dot: 'bg-amber-500',
  },
} as const

/** 渲染单个子代理内部的一条执行记录。 */
function AgentStepRow({
  step,
  agentMap,
  isStreaming,
}: {
  step: AgentViewStep
  agentMap: Record<string, AgentRuntimeNode>
  /** 该步骤此刻是否仍在进行（子代理运行中且它是最后一步）。 */
  isStreaming?: boolean
}) {
  if (step.kind === 'thinking') {
    return (
      <div className="flex gap-2">
        <span className="mt-1.5 shrink-0 rounded-full p-1">
          {isStreaming ? (
            <Loader2 className="h-3 w-3 animate-spin text-foreground" />
          ) : (
            <Brain className="h-3 w-3 text-foreground" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">思考</span>
          <ReasoningPanel content={step.content} isStreaming={isStreaming} />
        </div>
      </div>
    )
  }

  if (step.kind === 'tool') {
    return (
      <div className="flex gap-2">
        <span
          className={cn(
            'mt-0.5 flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full',
            'transition-colors duration-base ease-standard',
            // 只有「调用已发出、结果还没回来」才是执行中；绝不能用失败红 ——
            // 那会让用户以为工具在反复报错，而实际上只是结果还没到。
            step.pending
              ? 'text-muted-foreground'
              : step.success
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-red-600 dark:text-red-400'
          )}
        >
          {step.pending ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : step.success ? (
            <IconStatusSuccess className="h-3 w-3" />
          ) : (
            <IconStatusError className="h-3 w-3" />
          )}
        </span>
        <div className="min-w-0 flex-1 pb-2">
          <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <IconToolGeneric className="h-3 w-3 text-muted-foreground" />
            {step.name}
          </span>
          {step.summary ? (
            // 子代理工具摘要常是长 JSON / 绝对路径（没有空格可断），必须允许任意断行，
            // 否则会横向溢出卡片容器。
            <div className="mt-0.5 whitespace-pre-wrap break-words text-xs text-muted-foreground">
              {step.summary}
            </div>
          ) : null}
        </div>
      </div>
    )
  }

  if (step.kind === 'agent') {
    const nested = agentMap[step.instanceId]
    // 内嵌子代理节点可能尚在创建中或已缺失 —— 已就绪才渲染，避免空白
    if (!nested) return null
    return (
      <div className="motion-step-in pl-1.5">
        <AgentCard node={nested} agentMap={agentMap} />
      </div>
    )
  }

  // kind === 'text'
  if (!step.content.trim()) return null
  return (
    <div className="text-sm text-foreground">
      <MarkdownRenderer content={step.content} />
    </div>
  )
}

/**
 * 完整产出（按需取回）。
 *
 * <p>为什么懒加载而不是列表里预取：一份子代理产出可能有几万字，一次拉全会让
 * 打开历史会话变成一个巨大的请求；而绝大多数时候用户并不点开它。</p>
 */
function ArtifactBlock({ node }: { node: AgentRuntimeNode }) {
  const conversationId = useConversationStore((s) => s.currentConversation?.id ?? 0)
  const handle = node.artifactHandle
  const [phase, setPhase] = useState<'idle' | 'loading' | 'done' | 'error'>('idle')
  const [content, setContent] = useState('')

  const load = async (): Promise<void> => {
    if (!handle || !conversationId) return
    setPhase('loading')
    try {
      const res = await getSubAgentArtifact(conversationId, handle)
      setContent(res.content ?? '')
      setPhase('done')
    } catch {
      setPhase('error')
    }
  }

  if (phase === 'idle' || phase === 'error') {
    return (
      <div className="mx-3 mb-2 flex items-center gap-2">
        <button
          type="button"
          onClick={() => void load()}
          className="rounded-md border border-border px-2 py-1 text-[11px] text-foreground transition-colors hover:bg-muted"
        >
          {phase === 'error' ? '重试加载完整产出' : '查看完整产出'}
        </button>
        {phase === 'error' ? (
          <span className="text-[11px] text-muted-foreground">取回失败，产出可能已被回退</span>
        ) : null}
      </div>
    )
  }

  return (
    <div className="mx-3 mb-2 rounded-lg bg-muted/50 px-3 py-2">
      {phase === 'loading' ? (
        <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <Loader2 className="h-3 w-3 animate-spin" />
          正在取回完整产出…
        </span>
      ) : (
        <div className="max-h-96 overflow-y-auto text-xs">
          <MarkdownRenderer content={content} />
        </div>
      )}
    </div>
  )
}

function Avatar({ node }: { node: AgentRuntimeNode }) {  // agentAvatar 可能是 emoji 或远程图片地址；其余用 Bot 图标兜底
  const avatar = node.agentAvatar?.trim()
  if (avatar && /^(https?:|\/)/.test(avatar)) {
    return (
      <img
        src={avatar}
        alt={node.agentName}
        className="h-6 w-6 rounded-full object-cover"
      />
    )
  }
  return (
    <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full">
      {avatar && !/^(https?:|\/)/.test(avatar) ? (
        <span className="text-xs leading-none">{avatar}</span>
      ) : (
        <Bot className="h-3.5 w-3.5 text-foreground" />
      )}
    </div>
  )
}

export const AgentCard: FC<AgentCardProps> = ({ node, agentMap }) => {
  const status = STATUS_META[node.status] ?? STATUS_META.done
  const hasSteps = node.steps.length > 0
  const hasSummary = Boolean(node.summary?.trim())

  /**
   * 折叠状态：`null` = 跟随运行状态（未手动干预）。
   *
   * <p>默认策略是「跑的时候展开、结束了收起」—— 执行中用户要看到进展，
   * 结束后的卡片只留身份与结论，否则一个跑了十几步的子代理会把整段对话撑爆。
   * 一旦用户点过表头，就以用户的选择为准（不再随状态自动变化）。</p>
   *
   * <p>回放的卡片没有每步流水（后端按设计不存），但摘要全文仍值得一读，
   * 所以「有摘要」也算可展开 —— 否则固化后的卡片就只剩一行截断的结论。</p>
   */
  const [manualOpen, setManualOpen] = useState<boolean | null>(null)
  const autoOpen = node.status === 'running' || node.status === 'queued'
  const open = manualOpen ?? autoOpen
  const expandable = hasSteps || hasSummary

  // 摘要只取首行：完整摘要可能有几百字，折叠态下放一行提示「它做出了什么」即可。
  // 顺手剥掉行首的 Markdown 标记：一行纯文本里出现 `## ` 或 `- ` 反而更乱。
  const summaryLine = (node.summary?.split('\n').find((line) => line.trim()) ?? '')
    .replace(/^\s*(?:#{1,6}\s+|[-*+>]\s+)/, '')
    .trim()

  return (
    // 浅灰容器：子代理卡与主管叙事序同层，但用一层灰色底把「这段话来自哪个子代理」
    // 显式框出来；不再画描边线条，四张卡并排时也不会把对话切成四个「盒子」。
    <div className="mb-2 rounded-lg bg-muted px-1 py-1">
      {/* ── 卡片头部：身份 + 状态 + 折叠开关 ─────────────────────────────
          整行可点（而不是只有箭头可点）：卡片宽度有限，让大半个头部都能命中，
          比要求用户精确点中 14px 的图标友好得多。没有可展开内容时不显示箭头也不可点。 */}
      <button
        type="button"
        onClick={() => expandable && setManualOpen(!open)}
        disabled={!expandable}
        aria-expanded={expandable ? open : undefined}
        className={cn(
          'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left',
          expandable && 'cursor-pointer transition-colors hover:bg-muted-foreground/10',
          !expandable && 'cursor-default'
        )}
      >
        <Avatar node={node} />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
          {node.agentName}
        </span>
        <span
          className={cn(
            'flex items-center gap-1.5 text-xs',
            'transition-colors duration-base ease-standard',
            status.cls
          )}
        >
          <span
            className={cn(
              'h-1.5 w-1.5 rounded-full',
              'transition-colors duration-base ease-standard',
              status.dot
            )}
          />
          {status.label}
        </span>
        {expandable ? (
          <ChevronDown
            className={cn(
              'h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-fast ease-standard',
              open && 'rotate-180'
            )}
          />
        ) : null}
      </button>

      {/* ── 折叠态的一行结论 ───────────────────────────────────────────── */}
      {!open && summaryLine ? (
        <p className="line-clamp-1 px-2 pb-1.5 text-[11px] leading-relaxed text-muted-foreground">
          {summaryLine}
        </p>
      ) : null}

      {/* ── 分隔线 + 内部步进 ────────────────────────────────────────── */}
      {hasSteps && open ? (
        <>
          <div className="mx-2 border-t border-border/60" />
          <div className="flex flex-col gap-2 px-3 py-2.5">
            {node.steps.map((step, idx) => (
              <AgentStepRow
                key={idx}
                step={step}
                agentMap={agentMap}
                isStreaming={node.status === 'running' && idx === node.steps.length - 1}
              />
            ))}
          </div>
        </>
      ) : null}

      {/* 展开但无流水（回放卡片）：摘要本身是 Markdown（标题/列表/表格/行内代码），
          必须走与正文同一个渲染器 —— 用 whitespace-pre-wrap 会把 `## 结论`、
          `| 表格 |`、反引号原样吐出来，整块内容看起来是「没排版」的原始文本。 */}
      {!hasSteps && open && hasSummary ? (
        <>
          <div className="mx-2 border-t border-border/60" />
          <div className="px-3 py-2.5">
            <MarkdownRenderer content={node.summary ?? ''} />
          </div>
        </>
      ) : null}

      {/* 完整产出：摘要只是有界回执，真正的内容在 artifact 里，按需取回 */}
      {open && node.artifactHandle ? <ArtifactBlock node={node} /> : null}

      {/* ── 底部折叠开关 ───────────────────────────────────────────────
          长回执展开后往往要往下读很久，读完想收起时头部早已滚出视野；
          底部的这个开关让读者不必往回滚（收起态同理：读完一行结论想展开，
          手指已经停在下面了）。与头部共用 manualOpen，两边永远同步。 */}
      {expandable ? (
        <button
          type="button"
          onClick={() => setManualOpen(!open)}
          aria-expanded={open}
          className="mt-1 flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted-foreground transition-colors duration-fast ease-standard hover:bg-muted-foreground/10 hover:text-foreground"
        >
          {open ? (
            <ChevronUp className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 shrink-0" />
          )}
          {open ? '收起' : '展开'}
        </button>
      ) : null}
    </div>
  )
}

export default AgentCard