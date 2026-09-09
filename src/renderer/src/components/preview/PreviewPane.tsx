import { useState, useMemo, type FC } from 'react'
import {
  PanelRightClose,
  PanelRightOpen,
  ListTree,
  FileOutput,
  BarChart3,
  Brain,
  MessageSquare,
} from 'lucide-react'
import { cn } from '@/utils/cn'
import { useConversationStore } from '@/stores/conversationStore'
import { parseToolCalls } from '@/utils/toolCalls'
import type { Message } from '@shared/types'

export interface PreviewPaneProps {
  /** Whether the pane is expanded (wide) or collapsed to a narrow rail. */
  open: boolean
  onToggle: () => void
}

type PreviewTab = 'timeline' | 'artifacts' | 'stats'

// ──────────────────────────────────────────────────────────────────────────
// Derived data (all from the active conversation's messages — no backend).
// ──────────────────────────────────────────────────────────────────────────

interface DerivedArtifact {
  label: string
  path?: string
  command?: string
  result?: string
}

/** Names whose arguments usually reference a file path. */
const PATH_TOOLS = new Set(['write_file', 'create_file', 'edit_file', 'read_file'])
/** Names whose arguments usually reference a command. */
const CMD_TOOLS = new Set(['run_command', 'list_directory'])

const TOOL_LABELS: Record<string, string> = {
  write_file: '写入文件',
  create_file: '创建文件',
  edit_file: '编辑文件',
  read_file: '读取文件',
  run_command: '执行命令',
  list_directory: '列出目录',
}

function extractArg(
  raw: string | undefined,
  keys: string[]
): string | undefined {
  if (!raw) return undefined
  try {
    const obj = JSON.parse(raw)
    for (const k of keys) {
      const v = obj?.[k]
      if (typeof v === 'string') return v
    }
    return undefined
  } catch {
    return undefined
  }
}

function deriveArtifacts(messages: Message[]): DerivedArtifact[] {
  // Map toolCallId → its result message (sibling `role:'tool'` rows).
  const resultsByCall = new Map<string, Message>()
  for (const m of messages) {
    if (m.role === 'tool' && m.toolCallId) resultsByCall.set(m.toolCallId, m)
  }

  const out: DerivedArtifact[] = []
  for (const m of messages) {
    if (m.role !== 'assistant' || !m.toolCalls) continue
    for (const call of parseToolCalls(m.toolCalls)) {
      const label = TOOL_LABELS[call.name] ?? call.name ?? '工具'
      const artifact: DerivedArtifact = { label }
      if (PATH_TOOLS.has(call.name)) {
        artifact.path = extractArg(call.argumentsText, ['path'])
      }
      if (CMD_TOOLS.has(call.name)) {
        artifact.command = extractArg(call.argumentsText, ['command', 'cwd'])
      }
      const resultMsg = call.id ? resultsByCall.get(call.id) : undefined
      artifact.result = resultMsg?.content
      out.push(artifact)
    }
  }
  return out
}

// ──────────────────────────────────────────────────────────────────────────
// Tab bodies
// ──────────────────────────────────────────────────────────────────────────

const TimelineTab: FC<{ messages: Message[] }> = ({ messages }) => {
  const turns = useMemo(() => {
    const items: { role: 'user' | 'assistant'; text: string; kind: string }[] =
      []
    for (const m of messages) {
      if (m.role === 'user') {
        items.push({ role: 'user', text: m.content, kind: 'user' })
      } else if (m.role === 'assistant') {
        const hasReasoning = Boolean(m.reasoning?.trim())
        const hasTools = Boolean(m.toolCalls)
        const hasContent = Boolean(m.content?.trim())
        if (hasReasoning || hasTools || hasContent) {
          items.push({
            role: 'assistant',
            text:
              m.content?.trim() ||
              (hasTools ? '调用了工具' : hasReasoning ? '进行了思考' : ''),
            kind: hasTools ? 'tool' : hasReasoning ? 'thinking' : 'text',
          })
        }
      }
    }
    return items
  }, [messages])

  if (turns.length === 0) {
    return <EmptyTip text="暂无对话内容" />
  }

  return (
    <div className="space-y-1">
      {turns.map((t, i) => (
        <div
          key={i}
          className="flex items-start gap-2 rounded-md px-2 py-1.5 hover:bg-muted/60"
        >
          {t.role === 'user' ? (
            <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
              <MessageSquare className="h-3 w-3" />
            </span>
          ) : (
            <span
              className={cn(
                'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full',
                t.kind === 'thinking'
                  ? 'bg-primary/10 text-primary'
                  : t.kind === 'tool'
                    ? 'bg-emerald-500/10 text-emerald-600'
                    : 'bg-muted text-muted-foreground'
              )}
            >
              <Brain className="h-3 w-3" />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <div className="text-[11px] font-medium text-muted-foreground">
              {t.role === 'user' ? '我' : 'Nova'}
            </div>
            <div className="truncate text-xs text-foreground">{t.text}</div>
          </div>
        </div>
      ))}
    </div>
  )
}

const ArtifactsTab: FC<{ messages: Message[] }> = ({ messages }) => {
  const artifacts = useMemo(() => deriveArtifacts(messages), [messages])

  if (artifacts.length === 0) {
    return <EmptyTip text="暂无产物或工具调用" />
  }

  return (
    <div className="space-y-1.5">
      {artifacts.map((a, i) => (
        <div
          key={i}
          className="rounded-md border border-border px-2.5 py-2 text-xs"
        >
          <div className="flex items-center gap-1.5">
            <FileOutput className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="font-medium text-foreground">{a.label}</span>
          </div>
          {a.path ? (
            <p className="mt-1 truncate font-mono text-muted-foreground">
              {a.path}
            </p>
          ) : null}
          {a.command ? (
            <p className="mt-1 truncate font-mono text-muted-foreground">
              {a.command}
            </p>
          ) : null}
          {a.result ? (
            <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-muted-foreground">
              {a.result}
            </p>
          ) : null}
        </div>
      ))}
    </div>
  )
}

const StatsTab: FC<{ messages: Message[] }> = ({ messages }) => {
  const stats = useMemo(() => {
    let toolCalls = 0
    let interrupted = 0
    let files = 0
    for (const m of messages) {
      if (m.status === 'interrupted') interrupted++
      if (m.role === 'assistant' && m.toolCalls) {
        toolCalls += parseToolCalls(m.toolCalls).length
        files += parseToolCalls(m.toolCalls).filter((c) =>
          PATH_TOOLS.has(c.name)
        ).length
      }
    }
    const userMsgs = messages.filter((m) => m.role === 'user').length
    const assistantMsgs = messages.filter((m) => m.role === 'assistant').length
    return { userMsgs, assistantMsgs, toolCalls, files, interrupted }
  }, [messages])

  const rows = [
    { label: '我的消息', value: stats.userMsgs },
    { label: 'Nova 回复', value: stats.assistantMsgs },
    { label: '工具调用', value: stats.toolCalls },
    { label: '涉及文件', value: stats.files },
    { label: '已中断', value: stats.interrupted },
  ]

  return (
    <div className="space-y-1">
      {rows.map((r) => (
        <div
          key={r.label}
          className="flex items-center justify-between rounded-md px-2 py-1.5 hover:bg-muted/60"
        >
          <span className="text-xs text-muted-foreground">{r.label}</span>
          <span className="text-sm font-semibold text-foreground">
            {r.value}
          </span>
        </div>
      ))}
    </div>
  )
}

const EmptyTip: FC<{ text: string }> = ({ text }) => (
  <p className="px-2 py-3 text-xs text-muted-foreground">{text}</p>
)

// ──────────────────────────────────────────────────────────────────────────
// Pane shell
// ──────────────────────────────────────────────────────────────────────────

export const PreviewPane: FC<PreviewPaneProps> = ({ open, onToggle }) => {
  const [tab, setTab] = useState<PreviewTab>('timeline')
  const currentConversation = useConversationStore((s) => s.currentConversation)

  const messages = currentConversation?.messages ?? []
  const hasMessages = messages.length > 0

  const TabButton: FC<{ id: PreviewTab; label: string; icon: React.ReactNode }> =
    ({ id, label, icon }) => (
      <button
        type="button"
        onClick={() => setTab(id)}
        title={label}
        className={cn(
          'flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition-colors',
          tab === id
            ? 'bg-muted text-foreground'
            : 'text-muted-foreground hover:text-foreground'
        )}
      >
        <span className="text-muted-foreground">{icon}</span>
        {label}
      </button>
    )

  return (
    <aside
      className={cn(
        'flex shrink-0 flex-col border-l border-border bg-background transition-[width] duration-200',
        open ? 'w-[340px]' : 'w-10 cursor-pointer'
      )}
    >
      {open ? (
        <div className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-2">
          <TabButton
            id="timeline"
            label="时间线"
            icon={<ListTree className="h-3.5 w-3.5" />}
          />
          <TabButton
            id="artifacts"
            label="产物"
            icon={<FileOutput className="h-3.5 w-3.5" />}
          />
          <TabButton
            id="stats"
            label="统计"
            icon={<BarChart3 className="h-3.5 w-3.5" />}
          />
          <button
            type="button"
            onClick={onToggle}
            aria-label="收起面板"
            className="ml-auto flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <PanelRightClose className="h-4 w-4" />
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={onToggle}
          aria-label="展开面板"
          className="flex h-11 shrink-0 items-center justify-center text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <PanelRightOpen className="h-4 w-4" />
        </button>
      )}

      {open ? (
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {!hasMessages ? (
            <div className="flex flex-col items-center justify-center gap-2 px-4 pt-14 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
                <PanelRightOpen className="h-5 w-5" />
              </div>
              <p className="text-xs text-muted-foreground">
                选择一个对话，这里会展示任务时间线、产物与统计。
              </p>
            </div>
          ) : tab === 'timeline' ? (
            <TimelineTab messages={messages} />
          ) : tab === 'artifacts' ? (
            <ArtifactsTab messages={messages} />
          ) : (
            <StatsTab messages={messages} />
          )}
        </div>
      ) : null}
    </aside>
  )
}

export default PreviewPane