import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronRight,
  Copy,
  Folder,
  FolderOpen,
  MessageSquare,
  MoreHorizontal,
  RefreshCw,
} from 'lucide-react'
import { useConversationStore } from '@/stores/conversationStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { Collapse, Dropdown, showToast } from '@/components/ui'
import { cn } from '@/utils/cn'
import { ConversationItem } from './ConversationItem'

/** 无归属目录的会话分组 key。 */
const GLOBAL_KEY = '__global__'

/** 从目录路径提取可读短名（末段）；GLOBAL 用固定文案。 */
function shortLabel(key: string): string {
  if (key === GLOBAL_KEY) return '自动创建'
  const trimmed = key.replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

/**
 * 分组键规范化：Windows 下同一个目录可能以 `C:\a\b`、`C:/a/b`、`C:\a\b\` 三种写法出现
 * （界面选目录、接口写入、历史数据各写一种）。不统一就会把同一个目录拆成两个分组。
 */
function projectKey(p: string): string {
  if (p === GLOBAL_KEY) return GLOBAL_KEY
  return p
    .replace(/\\/g, '/') // 反斜杠 → 正斜杠
    .replace(/\/{2,}/g, '/') // 连续斜杠压成一个（历史数据里有 C://a//b 这种）
    .replace(/\/+$/, '') // 去尾斜杠
    .toLowerCase() // Windows 路径不区分大小写
}

/**
 * 侧栏会话列表：按项目目录分组展示（Trae 式）。
 * 每个目录是一个可折叠分组，默认全部展开；当前项目目录高亮并置顶。
 */
export function ConversationList() {
  const {
    conversations,
    currentConversation,
    isLoadingList,
    listError,
    loadConversations,
    selectConversation,
    deleteConversation,
  } = useConversationStore()
  const currentProjectPath = useWorkspaceStore((s) => s.projectPath)
  // 插件市场占据主画布时，点任意会话都要切回聊天。
  const closeMarket = useWorkspaceStore((s) => s.closeMarket)
  // 折叠的分组 key 集合；默认全展开。
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  // 正在播放退出动效的会话 id：动效结束后才真正从 store 移除。
  const [removingId, setRemovingId] = useState<number | null>(null)
  const removeTimers = useRef<Set<number>>(new Set())
  // 未手选文件夹的会话共用一个「自动创建」目录根（主进程按需创建）。
  // 分组标题、hover 提示与三点菜单都以这条真实路径为准。
  const [autoWorkspace, setAutoWorkspace] = useState<string | null>(null)

  // Fetch the conversation list once on mount.
  useEffect(() => {
    void loadConversations()
  }, [loadConversations])

  // 取「自动创建」目录根（主进程保证存在）。未就绪前该分组不显示三点菜单，
  // 避免菜单指向空路径。旧版 preload 没有该方法（开发态热更新只换渲染层），
  // 这里显式判存在性，避免调用 undefined 直接打崩整个界面。
  useEffect(() => {
    const api = window.nova
    if (!api?.isElectron || typeof api.getAutoWorkspace !== 'function') return
    let alive = true
    void api
      .getAutoWorkspace()
      .then((res) => {
        if (alive && res.ok && res.path) setAutoWorkspace(res.path)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [])

  // 卸载时清掉所有未触发的退出定时器，避免对已卸载组件调用 store 更新。
  useEffect(() => {
    const timers = removeTimers.current
    return () => {
      for (const t of timers) window.clearTimeout(t)
      timers.clear()
    }
  }, [])

  // 先播放退出动效，再真正删除（140ms 略长于 --motion-fast 的 120ms）。
  const handleDelete = (id: number) => {
    setRemovingId(id)
    const timer = window.setTimeout(() => {
      void deleteConversation(id)
      setRemovingId(null)
      removeTimers.current.delete(timer)
    }, 140)
    removeTimers.current.add(timer)
  }

  // 按 projectPath 分组（键做规范化，避免同一目录的两种写法裂成两组）；
  // 当前目录即使没有会话也显示为一个空分组。
  const groups = useMemo(() => {
    const map = new Map<string, Array<(typeof conversations)[number]>>()
    // 记录每个分组第一次出现的原始路径，用于 hover 提示（不能拿规范化后的键当展示名）
    const rawLabel = new Map<string, string>()
    for (const c of conversations) {
      const key = c.projectPath ? projectKey(c.projectPath) : GLOBAL_KEY
      if (!map.has(key)) {
        map.set(key, [])
        if (c.projectPath) rawLabel.set(key, c.projectPath)
      }
      map.get(key)!.push(c)
    }
    const curKey = currentProjectPath ? projectKey(currentProjectPath) : null
    // 当前打开但尚无会话的目录也占用一个分组，避免切换到新目录时列表空白。
    if (curKey && !map.has(curKey)) {
      map.set(curKey, [])
      if (currentProjectPath) rawLabel.set(curKey, currentProjectPath)
    }
    const keyRank = (k: string) => (k === GLOBAL_KEY ? '\uffff' : k)
    const keys = Array.from(map.keys()).sort((a, b) => {
      if (a === curKey) return -1
      if (b === curKey) return 1
      return keyRank(a) < keyRank(b) ? -1 : keyRank(a) > keyRank(b) ? 1 : 0
    })
    return keys.map((key) => ({
      key,
      label: shortLabel(rawLabel.get(key) ?? key),
      fullLabel: key === GLOBAL_KEY ? '自动创建' : rawLabel.get(key) ?? key,
      isCurrent: key !== GLOBAL_KEY && key === curKey,
      items: map.get(key)!,
    }))
  }, [conversations, currentProjectPath])

  // 「打开文件位置」：交给主进程用系统文件管理器打开分组对应的目录。
  // 失败时 openPath 返回非空错误串（目录被删除 / 无权限等），提示用户。
  const openFolder = async (path: string) => {
    const err = await window.nova.app.openPath(path)
    if (err) showToast('error', `打开文件夹失败：${err}`)
  }

  // 「复制文件路径」：把分组目录的绝对路径写进系统剪贴板。
  const copyFolderPath = async (path: string) => {
    try {
      await navigator.clipboard.writeText(path)
      showToast('success', '已复制文件路径')
    } catch {
      showToast('error', '复制失败，请重试')
    }
  }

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
  // 骨架行：外框照抄真实结构 —— 容器与真实列表一致，分组头占位 + 会话项占位。
  // 会话项外框照抄 ConversationItem（rounded-md border py-1.5 pl-2 pr-1），内层用
  // h-5 撑到与真实行同高（真实行的行高由 20px 的更多按钮决定），因此骨架与真实行
  // 严格同高；项间同用 gap-1，不挤在一起。
  if (isLoadingList && conversations.length === 0) {
    return (
      <div
        className="scrollbar-hidden min-h-0 flex-1 overflow-y-auto px-2 py-2"
        aria-busy="true"
        aria-label="加载会话列表"
      >
        <div className="flex flex-col gap-3">
          <div>
            <div className="skeleton mb-1 h-5 w-24 rounded" />
            <div className="flex flex-col gap-1 pl-4">
              {Array.from({ length: 4 }).map((_, i) => (
                <div
                  key={i}
                  className="rounded-md border border-transparent py-1.5 pl-2 pr-1"
                >
                  <div className="flex h-5 items-center">
                    <div className="skeleton h-3.5 w-[60%] rounded" />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    )
  }

  // ── 列表加载失败且无旧数据：失败卡片 + 重试（不是「还没有对话」空态）──────
  if (listError && conversations.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-4 text-center">
        <RefreshCw className="h-7 w-7 text-muted-foreground/60" />
        <p className="max-w-[200px] text-sm text-muted-foreground">{listError}</p>
        <button
          type="button"
          onClick={() => void loadConversations()}
          className="rounded-lg border border-border bg-card px-3 py-1.5 text-xs text-foreground shadow-elevation-1 transition-colors hover:bg-accent/60"
        >
          重试
        </button>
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

  // ── Grouped list ─────────────────────────────────────────────────────
  return (
    <div className="scrollbar-hidden min-h-0 flex-1 overflow-y-auto px-2 py-2">
      {/* 刷新失败但仍有旧列表：紧凑重试条，旧数据继续可用 */}
      {listError && (
        <button
          type="button"
          onClick={() => void loadConversations()}
          title={listError}
          className="mb-2 flex w-full items-center justify-center gap-1.5 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1 text-[11px] text-destructive transition-colors hover:bg-destructive/15"
        >
          <RefreshCw className="h-3 w-3" />
          会话列表刷新失败，点击重试
        </button>
      )}
      <div className="flex flex-col gap-3">
        {groups.map((group) => {
          const isCollapsed = collapsed.has(group.key)
          // 「自动创建」组没有手选路径，用主进程给的自动目录根；此时三点菜单同样可用。
          const groupPath = group.key === GLOBAL_KEY ? autoWorkspace : group.fullLabel
          return (
            // 分组容器本身不铺底色：目录行与下方会话共用列表背景。
            <div key={group.key}>
              <div className="flex items-center gap-0.5 rounded-md px-1.5 py-1">
                <button
                  onClick={() => toggle(group.key)}
                  className={cn(
                    'flex min-w-0 flex-1 items-center gap-1.5 rounded text-left',
                    'hover:bg-sidebar-accent/70'
                  )}
                >
                  <ChevronRight
                    className={cn(
                      'h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-fast ease-standard',
                      isCollapsed ? 'rotate-0' : 'rotate-90'
                    )}
                  />
                  <Folder className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span
                    title={groupPath ?? group.label}
                    className={cn(
                      // 目录名是这一列的骨架，颜色要压过下面的会话标题：
                      // 太浅时整列读起来像一片禁用项，扫不到「我这些活分在哪些目录里」。
                      'truncate text-xs font-medium',
                      group.isCurrent ? 'text-primary' : 'text-foreground/90'
                    )}
                  >
                    {group.label}
                  </span>
                  <span className="ml-auto text-[10px] tabular-nums text-muted-foreground">
                    {group.items.length}
                  </span>
                  {group.isCurrent && (
                    <span className="shrink-0 rounded bg-primary/15 px-1 text-[10px] leading-4 text-primary">
                      当前
                    </span>
                  )}
                </button>

                {/* 目录操作：手选目录用分组路径；「自动创建」用主进程给的自动目录根。 */}
                {groupPath && (
                  <Dropdown
                    align="right"
                    trigger={
                      <span className="flex h-5 w-5 items-center justify-center rounded-md text-muted-foreground/60 transition-colors duration-fast ease-standard hover:bg-sidebar-accent/80 hover:text-foreground">
                        <MoreHorizontal className="h-3.5 w-3.5" />
                      </span>
                    }
                    items={[
                      {
                        label: '复制文件路径',
                        icon: <Copy className="h-4 w-4" />,
                        onClick: () => void copyFolderPath(groupPath),
                      },
                      {
                        label: '打开文件位置',
                        icon: <FolderOpen className="h-4 w-4" />,
                        onClick: () => void openFolder(groupPath),
                      },
                    ]}
                  />
                )}
              </div>

              <Collapse open={!isCollapsed} className="mt-1 pl-4">
                <div className="flex flex-col gap-1">
                  {group.items.map((conversation) => (
                    <ConversationItem
                      key={conversation.id}
                      conversation={conversation}
                      isActive={currentConversation?.id === conversation.id}
                      onClick={() => {
                        closeMarket()
                        selectConversation(conversation.id)
                      }}
                      onDelete={() => handleDelete(conversation.id)}
                      removing={removingId === conversation.id}
                    />
                  ))}
                  {group.items.length === 0 && (
                    <p className="px-2 py-1 text-xs text-muted-foreground/50">
                      该目录下还没有会话
                    </p>
                  )}
                </div>
              </Collapse>
            </div>
          )
        })}
      </div>
    </div>
  )
}