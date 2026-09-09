import { useEffect } from 'react'
import { MessageSquare } from 'lucide-react'
import { useConversationStore } from '@/stores/conversationStore'
import { Spinner } from '@/components/ui'
import { ConversationItem } from './ConversationItem'

export interface ConversationListProps {
  /** Optional search query — when provided, conversations are filtered by title. */
  searchQuery?: string
}

export function ConversationList({ searchQuery }: ConversationListProps) {
  const {
    conversations,
    currentConversation,
    isLoadingList,
    loadConversations,
    selectConversation,
    deleteConversation,
  } = useConversationStore()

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

  // ── List ─────────────────────────────────────────────────────────────
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
      <div className="flex flex-col gap-1">
        {filtered.map((conversation) => (
          <ConversationItem
            key={conversation.id}
            conversation={conversation}
            isActive={currentConversation?.id === conversation.id}
            onClick={() => selectConversation(conversation.id)}
            onDelete={() => deleteConversation(conversation.id)}
          />
        ))}
      </div>
    </div>
  )
}
