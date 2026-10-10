import {
  type FC,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  ArrowUp,
  Square,
  FolderOpen,
  Plus,
  ShieldCheck,
  Mic,
  ChevronDown,
  X,
  Paperclip,
} from 'lucide-react'
import { cn } from '@/utils/cn'
import type { ActiveFile, AttachmentFile } from '@shared/types'
import { useChatStore, useRun } from '@/stores/chatStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useConversationStore } from '@/stores/conversationStore'
import { useAuthStore } from '@/stores/authStore'
import { useSkillStore } from '@/stores/skillStore'
import { loadMcpTools, getMcpToolDefs } from '@/services/mcp'
import { Dropdown, showToast } from '@/components/ui'

export interface ChatInputProps {
  conversationId: number
  /**
   * docked（默认）：常驻在正文画布底部的输入条。
   * centered：新建任务空态下由 EmptyState 摆到页面中部的输入框 —— 去掉底部条的
   * 内边距与底色，宽度交给外层约束，其余（圆角描边、工具条、选项行）完全一致，
   * 保证「同一个输入框」在两处只是摆放不同。
   */
  variant?: 'docked' | 'centered'
}

const MIN_HEIGHT = 44
const MAX_HEIGHT = 160

/** Options for the "完全访问" permission dropdown. */
const ACCESS_OPTIONS = [
  { key: 'readonly', label: '只读' },
  { key: 'standard', label: '标准' },
  { key: 'full', label: '完全访问' },
]

/** Default input placeholder, mirroring the Trae-style product copy. */
const PLACEHOLDER =
  '帮你编写代码、调试 Bug、优化性能等开发工作，交付生产级代码产物。'

/** 一次最多附加的文件数（与主进程上限保持一致）。 */
const MAX_ATTACHMENTS = 10

export const ChatInput: FC<ChatInputProps> = ({ conversationId, variant = 'docked' }) => {
  // 忙不忙只看「当前这个会话」的运行态：别的会话在后台跑，不该禁用这里的输入框。
  const run = useRun(conversationId)
  const isStreaming = run.isStreaming
  const streamingStatus = run.status
  const sendMessage = useChatStore((s) => s.sendMessage)
  const cancelStream = useChatStore((s) => s.cancelStream)

  const currentSystemCode = useWorkspaceStore((s) => s.currentSystemCode)
  const selectedModel = useWorkspaceStore((s) => s.selectedModel)
  const models = useWorkspaceStore((s) => s.models)
  const setModel = useWorkspaceStore((s) => s.setModel)
  const projectPath = useWorkspaceStore((s) => s.projectPath)
  const sandboxLevel = useWorkspaceStore((s) => s.sandboxLevel)
  const setSandboxLevel = useWorkspaceStore((s) => s.setSandboxLevel)
  const setProjectPath = useWorkspaceStore((s) => s.setProjectPath)
  const getClientTools = useWorkspaceStore((s) => s.getClientTools)

  const startNewConversation = useConversationStore(
    (s) => s.startNewConversation
  )
  const loadConversations = useConversationStore((s) => s.loadConversations)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)

  // 斜杠菜单的数据源：已扫描到的技能 + 启停黑名单（与 skillStore 的键口径一致）。
  const skills = useSkillStore((s) => s.skills)
  const disabledSkills = useSkillStore((s) => s.disabled)

  const [value, setValue] = useState('')
  // 已附加的文本/代码文件（随本条消息上传，发送后清空）。
  const [attachments, setAttachments] = useState<AttachmentFile[]>([])
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  // 斜杠菜单高亮项 / 是否被 Esc 主动收起。
  const [slashIndex, setSlashIndex] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState(false)

  // 输入框被占用的原因分两类，提示语必须对应不同：
  //  - 未登录：根本没有会话可发（后端一律 401），提示去左下角登录；
  //  - 流式进行中 / 等授权 / 等工具结果：系统在忙或等你操作。
  const isBusy =
    isStreaming ||
    streamingStatus === 'awaiting_approval' ||
    streamingStatus === 'awaiting_tool'
  const isInputDisabled = isBusy || !isAuthenticated
  const showStop = isStreaming
  // 有文字或有附件都可发送（只附带文件、不写文字也允许）。
  const canSend = (value.trim().length > 0 || attachments.length > 0) && !isInputDisabled

  // 占用输入框的原因不同，提示必须不同：把「等你授权」写成「正在生成」会让用户
  // 以为系统在忙、从而干等一个其实在等他自己的状态。
  const busyPlaceholder =
    streamingStatus === 'awaiting_approval'
      ? '等待你的授权…'
      : streamingStatus === 'awaiting_tool'
        ? '正在执行工具…'
        : '正在生成回复…'
  const inputPlaceholder = !isAuthenticated
    ? '请先登录（左下角用户菜单 → 登录 / 注册）'
    : isBusy
      ? busyPlaceholder
      : PLACEHOLDER

  const currentModel = models.find((m) => m.id === selectedModel)

  // ── 斜杠建议菜单 ────────────────────────────────────────────────────────
  // 只在输入「/ + 命令片段」时出现；一旦带上空格（开始写任务）就不再匹配，菜单自然收起。
  const slashQuery = /^\/([a-zA-Z0-9-]*)$/.exec(value)?.[1]
  const slashItems = useMemo(() => {
    if (slashQuery === undefined) return []
    const q = slashQuery.toLowerCase()
    return skills
      .filter((s) => !disabledSkills.includes(`${s.scope}:${s.name}`))
      .filter((s) => s.name.toLowerCase().includes(q))
      .slice(0, 8)
  }, [slashQuery, skills, disabledSkills])

  const slashOpen =
    !isInputDisabled && !slashDismissed && slashQuery !== undefined && slashItems.length > 0

  // 命令片段变化时重置高亮与 Esc 收起态（Esc 只作用于当前这串输入）。
  useEffect(() => {
    setSlashDismissed(false)
    setSlashIndex(0)
  }, [slashQuery])

  // 候选数变化后把高亮夹回合法范围（过滤后可能变短）。
  useEffect(() => {
    setSlashIndex((i) => (i >= slashItems.length ? 0 : i))
  }, [slashItems.length])

  // 选中候选项：补全为 `/技能名 `，把焦点交还输入框继续写任务。
  const selectSlashSkill = useCallback((name: string) => {
    setValue(`/${name} `)
    requestAnimationFrame(() => textareaRef.current?.focus())
  }, [])

  // ── Listen for quick-start prompts from the empty state ───────────────
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ value?: string }>).detail
      if (!detail?.value) return
      setValue(detail.value)
      requestAnimationFrame(() => {
        textareaRef.current?.focus()
      })
    }
    window.addEventListener('nova:set-input', handler)
    return () => window.removeEventListener('nova:set-input', handler)
  }, [])

  // ── Auto-resize the textarea ──────────────────────────────────────────
  const resize = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const next = Math.min(Math.max(el.scrollHeight, MIN_HEIGHT), MAX_HEIGHT)
    el.style.height = `${next}px`
  }, [])

  useEffect(() => {
    resize()
  }, [value, resize])

  // ── Send handler ────────────────────────────────────────────────────────
  const handleSend = useCallback(async () => {
    const raw = value.trim()
    if (isInputDisabled) return
    if (!raw && attachments.length === 0) return

    // `/技能名 [任务]` 显式调用：命中已启用技能时剥离前缀，并以 forcedSkill 通知后端
    // （正文仍由模型调用 run_skill 加载，保持加载通道统一、过程可见）。未命中则原样发送。
    let content = raw
    let forcedSkill: string | undefined
    const slash = /^\/([a-z0-9][a-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(raw)
    if (slash) {
      const skillStore = useSkillStore.getState()
      const skill = skillStore.skills.find((s) => s.name === slash[1])
      if (skill && skillStore.isEnabled(skill)) {
        forcedSkill = skill.name
        content = (slash[2] ?? '').trim() || skill.name
      }
    }

    setValue('')
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (el) el.style.height = `${MIN_HEIGHT}px`
    })

    // 附件转成后端的 activeFiles（作为「当前打开的文件」上下文注入）；只附文件不写字时
    // 给一句默认引导，避免发送空消息。
    const activeFiles: ActiveFile[] = attachments.map((a) => ({
      path: a.path,
      language: a.language,
      content: a.content,
    }))
    const finalContent = content || (activeFiles.length > 0 ? '请参考我附加的文件。' : '')

    // 兜底：MCP 缓存为空说明就绪通知和启动重试都错过了（如主进程崩溃重启），
    // 发送前补拉一次，避免本轮 tools 永远缺 mcp__* / mcp_ro__*（IPC 就绪时是同步开销）。
    if (getMcpToolDefs().length === 0) await loadMcpTools()

    const options = {
      mode: currentSystemCode,
      model: selectedModel,
      tools: getClientTools(),
      projectPath: projectPath || undefined,
      forcedSkill,
      activeFiles: activeFiles.length > 0 ? activeFiles : undefined,
    }

    // 会话是否存在交给 store 判断：没有会话时 sendMessage 会在落库首条消息前创建。
    // 这里只需要发消息，并接住创建/发送阶段的失败（流式过程中的错误不走 reject）。
    try {
      await sendMessage(conversationId, finalContent, options)
      // 发送成功后再清空附件，失败则保留以便重试。
      setAttachments([])
    } catch (err) {
      const message = err instanceof Error ? err.message : '发送失败，请重试'
      showToast('error', message)
      console.error('[ChatInput] sendMessage failed:', err)
    }
  }, [
    value,
    attachments,
    isInputDisabled,
    sendMessage,
    conversationId,
    currentSystemCode,
    selectedModel,
    getClientTools,
    projectPath,
  ])

  // ── Stop handler ───────────────────────────────────────────────────────
  const handleStop = useCallback(() => {
    void cancelStream(conversationId)
  }, [cancelStream, conversationId])

  // ── Select project folder via native system dialog ────────────────────
  const handleSelectFolder = useCallback(async () => {
    if (!window.nova?.isElectron) {
      showToast('info', '仅桌面端支持选择文件夹')
      return
    }
    try {
      const result = await window.nova.selectFolder()
      if (!result.canceled && result.path) {
        // setProjectPath 会同步到主进程沙箱并做校验：过宽/非法目录会被拒绝，
        // 此时不能提示成功，要把错误回显出来。
        // 切换文件夹后：清空当前会话回到空态，并重载新文件夹下的会话列表
        const applied = await setProjectPath(result.path)
        if (!applied.ok) {
          showToast('error', applied.error ?? '切换项目文件夹失败')
          return
        }
        startNewConversation()
        void loadConversations()
        showToast('success', '已切换项目文件夹')
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      showToast('error', `选择文件夹失败：${detail}`)
      console.error('[ChatInput] selectFolder error:', err)
    }
  }, [setProjectPath, startNewConversation, loadConversations])

  // 清除已选项目文件夹（仅新建任务/空态显示）。清空后主进程沙箱根同步清空。
  const handleClearFolder = useCallback(() => {
    void setProjectPath('', { syncToMain: true })
  }, [setProjectPath])

  // ── Attachments（文本/代码文件）────────────────────────────────────────
  // 打开系统选文件框，主进程读取内容后回传；去重合并、按上限截断，跳过项给出提示。
  const handleAddAttachments = useCallback(async () => {
    if (!window.nova?.isElectron) {
      showToast('info', '仅桌面端支持添加附件')
      return
    }
    try {
      const result = await window.nova.selectFiles()
      if (result.canceled) return
      if (result.files.length > 0) {
        setAttachments((prev) => {
          const merged = [...prev]
          for (const f of result.files) {
            if (!merged.some((m) => m.path === f.path)) merged.push(f)
          }
          return merged.slice(0, MAX_ATTACHMENTS)
        })
      }
      if (result.skipped.length > 0) {
        const detail = result.skipped.map((s) => `${s.name}（${s.reason}）`).join('；')
        showToast('info', `已跳过 ${result.skipped.length} 个文件：${detail}`)
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      showToast('error', `添加附件失败：${detail}`)
      console.error('[ChatInput] selectFiles error:', err)
    }
  }, [])

  const handleRemoveAttachment = useCallback((path: string) => {
    setAttachments((prev) => prev.filter((a) => a.path !== path))
  }, [])

  // ── Keyboard handler ──────────────────────────────────────────────────
  // 斜杠菜单打开时先接管方向键 / Enter / Tab / Esc；否则 Enter 发送、Shift+Enter 换行。
  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (slashOpen) {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          setSlashIndex((i) => (i + 1) % slashItems.length)
          return
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault()
          setSlashIndex((i) => (i - 1 + slashItems.length) % slashItems.length)
          return
        }
        if ((e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) && !e.nativeEvent.isComposing) {
          e.preventDefault()
          const pick = slashItems[slashIndex] ?? slashItems[0]
          if (pick) selectSlashSkill(pick.name)
          return
        }
        if (e.key === 'Escape') {
          e.preventDefault()
          setSlashDismissed(true)
          return
        }
      }

      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault()
        void handleSend()
      }
    },
    [handleSend, slashOpen, slashItems, slashIndex, selectSlashSkill]
  )

  const modelItems = models.map((m) => ({
    label: m.display_name ?? m.name,
    onClick: () => setModel(m.id),
  }))

  const accessItems = ACCESS_OPTIONS.map((opt) => ({
    label: opt.label,
    onClick: () => setSandboxLevel(opt.key as typeof sandboxLevel),
    icon:
      sandboxLevel === opt.key ? (
        <ShieldCheck className="h-4 w-4 text-primary" />
      ) : undefined,
  }))

  const centered = variant === 'centered'

  return (
    // 底色跟随正文画布（bg-card）：此前铺的是 bg-background，比画布沉一档，在画布
    // 底部压出一条灰带。这里也不画上边界横线 —— 输入框本体的圆角描边 + 投影已足以
    // 把自己从画布里抬起来，再加一条横线只是凭空多一道分割。
    //
    // centered 变体下这一层只剩宽度约束：位置由 EmptyState 决定，底部条的内边距与
    // 底色都不需要。
    <div className={centered ? 'w-full' : 'shrink-0 bg-card px-4 pb-3 pt-2.5'}>
      <div className="mx-auto w-full max-w-3xl">
        {/* ── Composer container ─────────────────────────────────────────
            输入框是正文画布上唯一「抬起来」的容器：画布是白的，它也白，所以靠
            加重的描边 + 投影与画布分开；聚焦时投影再加一档，让当前焦点所在有物理感。 */}
        <div
          className={cn(
            'relative rounded-2xl border border-border-strong bg-card p-2 shadow-elevation-2 transition-all',
            'focus-within:border-primary/60 focus-within:shadow-elevation-3'
          )}
        >
          {/* 斜杠建议菜单：贴在输入框上方，候选为「已启用技能 ∩ 当前片段」。 */}
          {slashOpen && (
            <div
              role="listbox"
              aria-label="可用技能"
              className="motion-pop-in absolute bottom-full left-0 right-0 z-50 mb-1 max-h-64 origin-bottom-left overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-elevation-3"
            >
              {slashItems.map((s, i) => (
                <button
                  key={`${s.scope}:${s.name}`}
                  type="button"
                  role="option"
                  aria-selected={i === slashIndex}
                  onMouseEnter={() => setSlashIndex(i)}
                  onMouseDown={(e) => {
                    // 阻止默认抢焦点，让补全后焦点留在输入框里继续写任务。
                    e.preventDefault()
                    selectSlashSkill(s.name)
                  }}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-md px-3 py-2 text-left transition-colors duration-fast ease-standard',
                    i === slashIndex
                      ? 'bg-accent text-accent-foreground'
                      : 'text-foreground hover:bg-accent hover:text-accent-foreground'
                  )}
                >
                  <span className="shrink-0 font-mono text-[13px] font-medium">/{s.name}</span>
                  <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground">
                    {s.description || '—'}
                  </span>
                </button>
              ))}
            </div>
          )}

          {/* 附件 chips：显示已附加的文件名，可逐个移除；超限截断的给出标记。 */}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-1 pb-1 pt-0.5">
              {attachments.map((a) => (
                <span
                  key={a.path}
                  className="flex max-w-[220px] items-center gap-1 rounded-md border border-border bg-muted/60 px-2 py-0.5 text-[11px] text-foreground"
                  title={`${a.path}${a.truncated ? '（内容超限，已截断）' : ''}`}
                >
                  <Paperclip className="h-3 w-3 shrink-0 text-muted-foreground" />
                  <span className="truncate">{a.name}</span>
                  {a.truncated && (
                    <span className="shrink-0 text-muted-foreground">已截断</span>
                  )}
                  <button
                    type="button"
                    aria-label={`移除附件 ${a.name}`}
                    onClick={() => handleRemoveAttachment(a.path)}
                    className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={isInputDisabled}
            placeholder={inputPlaceholder}
            rows={1}
            className={cn(
              'w-full resize-none bg-transparent px-1.5 py-2 text-sm leading-relaxed text-foreground',
              'placeholder:text-muted-foreground/70',
              'focus-visible:outline-none',
              'disabled:cursor-not-allowed disabled:opacity-60'
            )}
            style={{ minHeight: MIN_HEIGHT, maxHeight: MAX_HEIGHT }}
          />

          {/* ── Toolbar ──────────────────────────────────────────────── */}
          <div className="mt-0.5 flex items-center justify-between gap-2 px-1">
            {/* Left group */}
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                aria-label="添加附件"
                onClick={() => void handleAddAttachments()}
                disabled={isInputDisabled}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Plus className="h-4 w-4" />
              </button>

              {/* 完全访问 dropdown */}
              <Dropdown
                trigger={
                  <span className="flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-foreground transition-colors hover:bg-muted">
                    <span className="relative flex items-center">
                      <ShieldCheck className="h-3.5 w-3.5" />
                      <span
                        className={cn(
                          'absolute -right-1 -top-0.5 h-1.5 w-1.5 rounded-full',
                          sandboxLevel === 'full' ? 'bg-orange-400' : 'bg-muted-foreground/50'
                        )}
                      />
                    </span>
                    {ACCESS_OPTIONS.find((o) => o.key === sandboxLevel)?.label ??
                      '标准'}
                    <ChevronDown className="h-3 w-3 text-muted-foreground" />
                  </span>
                }
                items={accessItems}
                side="top"
              />
            </div>

            {/* Right group */}
            <div className="flex items-center gap-0.5">
              <Dropdown
                trigger={
                  <span className="flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-foreground transition-colors hover:bg-muted">
                    <span className="max-w-[110px] truncate">
                      {currentModel?.display_name ?? currentModel?.name ?? selectedModel ?? '选择模型'}
                    </span>
                    <ChevronDown className="h-3 w-3 text-muted-foreground" />
                  </span>
                }
                items={modelItems}
                align="right"
                side="top"
              />
              <button
                type="button"
                aria-label="语音输入"
                onClick={() => showToast('info', '语音输入开发中')}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <Mic className="h-4 w-4" />
              </button>

              {showStop ? (
                <button
                  type="button"
                  onClick={handleStop}
                  aria-label="停止生成"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-destructive/40 text-destructive transition-colors hover:bg-destructive/10"
                >
                  <Square className="h-3.5 w-3.5" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleSend()}
                  disabled={!canSend}
                  aria-label="发送消息"
                  className={cn(
                    'flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-all',
                    canSend
                      ? 'bg-primary text-primary-foreground shadow-elevation-1 hover:opacity-90'
                      : 'bg-muted text-muted-foreground/50'
                  )}
                >
                  <ArrowUp className="h-4 w-4" strokeWidth={2.5} />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* ── Options row: workspace + project folder ─────────────────── */}
        <div className="mt-2 flex flex-wrap items-center gap-2 px-1">
          <button
            type="button"
            onClick={handleSelectFolder}
            className="flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
            title={`当前项目文件夹：${projectPath || '未选择'}`}
          >
            <FolderOpen className="h-3 w-3 shrink-0" />
            <span className="truncate">
              {projectPath
                ? projectPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop()
                : '选择文件夹（可选）'}
            </span>
          </button>
          {conversationId <= 0 && projectPath && (
            <button
              type="button"
              onClick={handleClearFolder}
              className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border bg-card text-muted-foreground transition-colors hover:border-red-400/50 hover:text-red-500"
              title="清除选择的文件夹"
              aria-label="清除选择的文件夹"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

export default ChatInput
