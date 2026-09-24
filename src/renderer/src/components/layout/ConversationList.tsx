import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Folder, MessageSquare } from 'lucide-react'
import { useConversationStore } from '@/stores/conversationStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { Spinner } from '@/components/ui'
import { cn } from '@/utils/cn'
import { ConversationItem } from './ConversationItem'

export interface ConversationListProps {
  /** Optional search query — when provided, conversations are filtered by title. */
  searchQuery?: string
}

/** 无归属目录的会话分组 key。 */
const GLOBAL_KEY = '__global__'

/** 从目录路径提取可读短名（末段）；GLOBAL 用固定文案。 */
function shortLabel(key: string): string {
  if (key === GLOBAL_KEY) return '未分组'
  const trimmed = key.replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

/**
 * 侧栏会话列表：按项目目录分组展示（Trae 式）。
 * 每个目录是一个可折叠分组，默认全部展开；当前项目目录高亮并置顶。
 */
export function ConversationList({ searchQuery }: ConversationListProps) {
  const {
    conversations,
    currentConversation,
    isLoadingList,
    loadConversations,
    selectConversation,
    deleteConversation,
  } = useConversationStore()
  const currentProjectPath = useWorkspaceStore((s) => s.projectPath)
  // 折叠的分组 key 集合；默认全展开。
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())

  // Fetch the conversation list once on mount.
  useEffect(() => {
    void loadConversations()
  }, [loadConversations])

  // Apply client-side title filtering when a search query is supplied.
  const filtered = searchQuery
    ? conversations.filter((c) =>
        c.title.toLowerCase().includes(searchQuery.toLowerCase())
      )
    : conversations

  // 按 projectPath 分组；当前目录即使没有会话也显示为一个空分组。
  const groups = useMemo(() => {
    const map = new Map<string, Array<(typeof conversations)[number]>>()
    for (const c of filtered) {
      const key = c.projectPath ?? GLOBAL_KEY
      if (!map.has(key)) map.set(key, [])
      map.get(key)!.push(c)
    }
    // 当前打开但尚无会话的目录也占用一个分组，避免切换到新目录时列表空白。
    if (currentProjectPath && !map.has(currentProjectPath)) {
      map.set(currentProjectPath, [])
    }
    const keyRank = (k: string) => (k === GLOBAL_KEY ? '\uffff' : k)
    const keys = Array.from(map.keys()).sort((a, b) => {
      if (a === currentProjectPath) return -1
      if (b === currentProjectPath) return 1
      return keyRank(a) < keyRank(b) ? -1 : keyRank(a) > keyRank(b) ? 1 : 0
    })
    return keys.map((key) => ({
      key,
      label: shortLabel(key),
      fullLabel: key === GLOBAL_KEY ? '未分组' : key,
      isCurrent: key !== GLOBAL_KEY && key === currentProjectPath,
      items: map.get(key)!,
    }))
  }, [filtered, currentProjectPath])

  const toggle = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      return next
    })
  }

  // ── Loading state (only shown before any data has arrived) ──────────
  if (isLoadingList && conversations.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <Spinner size="md" />
      </div>
    )
  }

  // ── Empty state ──────────────────────────────────────────────────────
  if (conversations.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center">
        <MessageSquare className="h-8 w-8 text-muted-foreground/50" />
        <p className="text-sm text-muted-foreground">
          还没有对话，点击上方按钮开始
        </p>
      </div>
    )
  }

  // ── No search results ────────────────────────────────────────────────
  if (filtered.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center px-4 text-center">
        <p className="text-sm text-muted-foreground">未找到匹配的对话</p>
      </div>
    )
  }

  // ── Grouped list ─────────────────────────────────────────────────────
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
      <div className="flex flex-col gap-3">
        {groups.map((group) => {
          const isCollapsed = collapsed.has(group.key)
          return (
            <div key={group.key}>
              <button
                onClick={() => toggle(group.key)}
                className={cn(
                  'group/header flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left',
                  'hover:bg-accent/50'
                )}
              >
                {isCollapsed ? (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                )}
                <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" />
                <span
                  title={group.fullLabel}
                  className={cn(
                    'truncate text-xs font-medium',
                    group.isCurrent
                      ? 'text-primary'
                      : 'text-muted-foreground/90'
                  )}
                >
                  {group.label}
                </span>
                <span className="ml-auto text-[10px] tabular-nums text-muted-foreground/50">
                  {group.items.length}
                </span>
                {group.isCurrent && (
                  <span className="shrink-0 rounded bg-primary/15 px-1 text-[10px] leading-4 text-primary">
                    当前
                  </span>
                )}
              </button>

              {!isCollapsed && (
                <div className="mt-1 flex flex-col gap-0.5 pl-4">
                  {group.items.map((conversation) => (
                    <ConversationItem
                      key={conversation.id}
                      conversation={conversation}
                      isActive={currentConversation?.id === conversation.id}
                      onClick={() => selectConversation(conversation.id)}
                      onDelete={() => deleteConversation(conversation.id)}
                    />
                  ))}
                  {group.items.length === 0 && (
                    <p className="px-2 py-1 text-xs text-muted-foreground/50">
                      该目录下还没有会话
                    </p>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}