import { useComposerStore } from '@/stores/composerStore'
import {
  type ClipboardEvent,
  type DragEvent,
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
  AlertTriangle,
  Image as ImageIcon,
  Settings2,
} from 'lucide-react'
import { cn } from '@/utils/cn'
import type { ActiveFile, AttachmentFile, ImageAttachment } from '@shared/types'
import { ERROR_CODE_CONTEXT_OVERFLOW } from '@shared/types'
import { compressImage } from '@/utils/image'
import { useChatStore, useRunSelector } from '@/stores/chatStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { useConversationStore } from '@/stores/conversationStore'
import { useAuthStore } from '@/stores/authStore'
import { useSkillStore } from '@/stores/skillStore'
import { useAgentStore } from '@/stores/agentStore'
import { loadMcpTools, getMcpToolDefs } from '@/services/mcp'
import { Dropdown, showToast, type DropdownItem } from '@/components/ui'

export interface ChatInputProps {
  conversationId: number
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

/** 一次最多附加的图片数，与后端 `image.max-count` 默认值保持一致。 */
const MAX_IMAGES = 5

export const ChatInput: FC<ChatInputProps> = ({ conversationId }) => {
  // 忙不忙只看「当前这个会话」的运行态：别的会话在后台跑，不该禁用这里的输入框。
  //
  // 只订这两个字段，不订整个 run：流式期间每个分片都会造一个新 run 对象，整对象
  // 订阅会让这个 1,076 行的输入框（工具栏 / 附件区 / 技能菜单）跟着 token 重渲染。
  const isStreaming = useRunSelector(conversationId, (run) => run.isStreaming)
  const streamingStatus = useRunSelector(conversationId, (run) => run.status)
  const sendMessage = useChatStore((s) => s.sendMessage)
  const cancelStream = useChatStore((s) => s.cancelStream)
  const keepComposerDraft = useComposerStore((s) => s.keepComposerDraft)

  const currentSystemCode = useWorkspaceStore((s) => s.currentSystemCode)
  const selectedModel = useWorkspaceStore((s) => s.selectedModel)
  const models = useWorkspaceStore((s) => s.models)
  const setModel = useWorkspaceStore((s) => s.setModel)
  // 模型 / 系统列表加载失败时，工具栏原模型下拉位改为「加载失败 · 重试」。
  const modelsError = useWorkspaceStore((s) => s.modelsError)
  const systemsError = useWorkspaceStore((s) => s.systemsError)
  const loadModels = useWorkspaceStore((s) => s.loadModels)
  const loadSystems = useWorkspaceStore((s) => s.loadSystems)
  const projectPath = useWorkspaceStore((s) => s.projectPath)
  const sandboxLevel = useWorkspaceStore((s) => s.sandboxLevel)
  const setSandboxLevel = useWorkspaceStore((s) => s.setSandboxLevel)
  const openSettings = useWorkspaceStore((s) => s.openSettings)
  const setProjectPath = useWorkspaceStore((s) => s.setProjectPath)
  const getClientTools = useWorkspaceStore((s) => s.getClientTools)

  const startNewConversation = useConversationStore(
    (s) => s.startNewConversation
  )
  const loadConversations = useConversationStore((s) => s.loadConversations)
  const removeLocalMessage = useConversationStore((s) => s.removeLocalMessage)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)

  // 斜杠菜单的数据源：已扫描到的技能 + 启停黑名单（与 skillStore 的键口径一致）。
  const skills = useSkillStore((s) => s.skills)
  const disabledSkills = useSkillStore((s) => s.disabled)
  // 市场专家同样进这个菜单，但语义不同：选中后写入「请使用某专家」的指令，
  // 由模型按工具清单里的 sub_agent__<code> 派发；专家不是 /命令，不能补全成 /name。
  const installedAgents = useAgentStore((s) => s.agents)
  const marketAgentEnabled = useAgentStore((s) => s.enabled)
  // 专家下线后不并入斜杠候选；保留空数组避免每次渲染产生新引用。
  const agents = useMemo(
    () => (marketAgentEnabled ? installedAgents : []),
    [marketAgentEnabled, installedAgents]
  )

  const [value, setValue] = useState('')
  // 已附加的文本/代码文件（随本条消息上传，发送后清空）。
  const [attachments, setAttachments] = useState<AttachmentFile[]>([])
  // 已附加的图片（本地压缩后随本条消息上传，发送后清空）。
  const [images, setImages] = useState<ImageAttachment[]>([])
  // 正在压缩图片：压缩要跑 canvas，期间按钮置灰避免重复触发。
  const [imageBusy, setImageBusy] = useState(false)
  // 拖拽悬停态：仅用于给输入框加一圈高亮，不影响业务。
  const [dragActive, setDragActive] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  // 首条消息的「等待确认」态：空态下发送不再立刻切页（见 chatStore 的延迟导航），
  // 后端确认用户消息已落库才切过去。这段等待期内输入框必须给出明确反馈 —— 否则
  // 点了发送只是文字消失，看上去像没反应；同时这段窗口内用户再输入的内容会随实例
  // 卸载丢掉，所以直接禁用输入。
  const [pendingFirstSend, setPendingFirstSend] = useState(false)
  // 发送 in-flight 锁：覆盖「点发送 → 会话创建/工作目录解析 → isStreaming 置位」
  // 这段 store 尚未进入流式态的异步窗口，防止窗口内二次回车/双击建出重复会话与流。
  const sendingRef = useRef(false)
  // 斜杠菜单高亮项 / 是否被 Esc 主动收起。
  const [slashIndex, setSlashIndex] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState(false)

  // 输入框被占用的原因分两类，提示语必须对应不同：
  //  - 未登录：根本没有会话可发（后端一律 401），提示去中间区域登录；
  //  - 流式进行中 / 等授权 / 等工具结果：系统在忙或等你操作。
  const isBusy =
    isStreaming ||
    streamingStatus === 'awaiting_approval' ||
    streamingStatus === 'awaiting_tool'
  // 空态首条消息「已发出、等后端确认落库」的窗口：页面故意不切（失败就不动），
  // 这里用占位文案+禁用输入告诉用户正在发。
  const awaitingFirstConfirm = pendingFirstSend && conversationId <= 0
  const isInputDisabled = isBusy || !isAuthenticated || awaitingFirstConfirm
  // 等确认期间也要能停：那一轮其实已经在跑，运行态挂在真实会话 id 下（见
  // pendingFirstConversationId）。不给入口的话，后端卡住就只剩 45s 空闲超时一条路。
  const pendingFirstConversationId = useChatStore((s) => s.pendingFirstConversationId)
  const showStop = isStreaming || awaitingFirstConfirm
  // 有文字、有附件或有图片都可发送（只附带不写字也允许）。
  const canSend =
    (value.trim().length > 0 || attachments.length > 0 || images.length > 0) && !isInputDisabled

  // 占用输入框的原因不同，提示必须不同：把「等你授权」写成「正在生成」会让用户
  // 以为系统在忙、从而干等一个其实在等他自己的状态。
  const busyPlaceholder =
    streamingStatus === 'awaiting_approval'
      ? '等待你的授权…'
      : streamingStatus === 'awaiting_tool'
        ? '正在执行工具…'
        : streamingStatus === 'cancelling'
          ? '正在取消任务…'
          : '正在生成回复…'
  const inputPlaceholder = !isAuthenticated
    ? '请先登录后使用'
    : awaitingFirstConfirm
      ? '正在发送…'
      : isBusy
        ? busyPlaceholder
        : PLACEHOLDER

  const currentModel = models.find((m) => m.id === selectedModel)
  // 当前模型是否支持图片输入：由后端随模型清单透出（网关配置里的 vision 位）。
  // 不支持时禁用图片入口 —— 前端拦一层，后端还会在发图时二次拦截。
  const visionEnabled = currentModel?.vision === true

  // ── 斜杠建议菜单 ────────────────────────────────────────────────────────
  // 只在输入「/ + 片段」时出现；一旦带上空格（开始写任务）就不再匹配，菜单自然收起。
  // 片段放宽到非空白字符：专家名/标识可能是中文或含下划线。
  const slashQuery = /^\/([^\s]*)$/.exec(value)?.[1]
  type SlashItem =
    | { kind: 'skill'; key: string; name: string; description: string }
    | { kind: 'agent'; key: string; name: string; description: string; code: string }

  const slashItems = useMemo<SlashItem[]>(() => {
    if (slashQuery === undefined) return []
    const q = slashQuery.toLowerCase()
    const skillItems: SlashItem[] = skills
      .filter((s) => !disabledSkills.includes(`${s.scope}:${s.name}`))
      .filter((s) => s.name.toLowerCase().includes(q))
      .map((s) => ({
        kind: 'skill',
        key: `skill:${s.scope}:${s.name}`,
        name: s.name,
        description: s.description,
      }))
    const agentItems: SlashItem[] = agents
      .filter(
        (a) => a.name.toLowerCase().includes(q) || a.code.toLowerCase().includes(q)
      )
      .map((a) => ({
        kind: 'agent',
        key: `agent:${a.code}`,
        name: a.name,
        description: a.description,
        code: a.code,
      }))
    // 专家排在技能前面：市场专家是用户刚安装、最想看到的内容；技能仍在同一菜单里。
    return [...agentItems, ...skillItems].slice(0, 10)
  }, [slashQuery, skills, disabledSkills, agents])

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

  // 选中候选项：技能补全为 `/技能名 `；专家写入一条明确的派发指令，再交还焦点写任务。
  const selectSlashItem = useCallback((item: SlashItem) => {
    if (item.kind === 'skill') {
      setValue(`/${item.name} `)
    } else {
      setValue(`请使用「${item.name}」专家完成任务：`)
    }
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

  // ── 失败回填 ──────────────────────────────────────────────────────────
  // 把没发出去的原文放回输入框并聚焦到末尾。
  // 发送期间输入框是禁用的，回填时它通常还空着；万一期间被人塞了内容（如快捷提示
  // 事件注入），就把草稿放到已有内容之前，两头都不丢。
  const restoreDraft = useCallback(
    (draft: { text: string; attachments: AttachmentFile[]; images?: ImageAttachment[] }) => {
      setAttachments(draft.attachments)
      // 图片一并还回去：它是用户在本地挑过、压过的产物，丢掉要重挑重压。
      setImages(draft.images ?? [])
      setValue((prev) => (prev.trim() ? `${draft.text}\n${prev}` : draft.text))
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange(el.value.length, el.value.length)
        el.style.height = 'auto'
        el.style.height = `${Math.min(Math.max(el.scrollHeight, MIN_HEIGHT), MAX_HEIGHT)}px`
      })
    },
    []
  )

  /**
   * 发送失败：把原文放回输入框。
   *
   * 输入框是乐观清空的，失败就得还回去。草稿先落到 store：本轮可能顺带把会话创建
   * 出来了，那一刻 ChatView 会把 ChatInput 整个实例换掉，组件内的 state 会随旧实例
   * 一起消失。所以 store 是唯一可靠的接力点 —— 落点还是眼前这个输入框就立刻取回来
   * 回填，否则留在 store 里，由新挂载的实例在挂载时取走。
   */
  const failDraftToInput = useCallback(
    (draft: { text: string; attachments: AttachmentFile[]; images: ImageAttachment[] }) => {
      // 会话可能在请求过程中被 sendMessage 创建出来（哪怕随后发送失败）：以 store
      // 里当前会话为准，草稿必须落在它最终归属的那个会话上。
      const targetId =
        conversationId > 0
          ? conversationId
          : (useConversationStore.getState().currentConversation?.id ?? conversationId)

      keepComposerDraft({
        conversationId: targetId,
        text: draft.text,
        attachments: draft.attachments,
        images: draft.images,
        at: Date.now(),
      })

      if (targetId !== conversationId) return // 交给下一个输入框实例接管

      const mine = useComposerStore.getState().takeComposerDraft(conversationId)
      if (mine) restoreDraft(mine)
    },
    [conversationId, keepComposerDraft, restoreDraft]
  )

  // 接管属于自己的失败草稿：空态首条消息失败时，草稿正是靠这里跨过实例替换活下来的。
  // 必须订阅而不是只在挂载时看一眼 —— 会话是在 sendMessage 内部先创建的，接手的
  // 新实例往往比「失败」这一刻更早挂载，那时草稿还没写进 store。
  const composerDraft = useComposerStore((s) => s.composerDraft)
  useEffect(() => {
    if (composerDraft?.conversationId !== conversationId) return
    const mine = useComposerStore.getState().takeComposerDraft(conversationId)
    if (mine) restoreDraft(mine)
  }, [composerDraft, conversationId, restoreDraft])

  // 撤销回退后清空输入框：被恢复那一轮的提问还留在这里，直接发送会产生重复内容。
  // 只在内容仍等于那轮提问时清（用户已经改过就保留他的编辑）。
  const composerReset = useChatStore((s) => s.composerReset)
  useEffect(() => {
    if (!composerReset || composerReset.conversationId !== conversationId) return
    const expected = composerReset.expectedText?.trim()
    if (expected && value.trim() && value.trim() !== expected) {
      useChatStore.getState().consumeComposerReset()
      return
    }
    setValue('')
    setAttachments([])
    setImages([])
    useChatStore.getState().consumeComposerReset()
  }, [composerReset, conversationId, value])

  // ── Send handler ────────────────────────────────────────────────────────
  const handleSend = useCallback(async () => {
    const raw = value.trim()
    if (isInputDisabled) return
    if (!raw && attachments.length === 0 && images.length === 0) return
    // 重入锁（见 sendingRef 注释）：同一次发送落地前，双击/双回车只认第一次。
    if (sendingRef.current) return
    sendingRef.current = true
    // 空态首条：进入「等待后端确认」态（页面不切，见 chatStore 延迟导航）。
    if (conversationId <= 0) setPendingFirstSend(true)

    try {
      // `/技能名 [任务]` 显式调用：命中已启用技能时以 forcedSkill 通知后端（正文仍由
      // 模型调用 run_skill 加载，保持加载通道统一、过程可见），但**不剥离**正文里的
      // `/技能名` 前缀 —— 消息正文是后端按收到的 content 落库的，剥掉之后用户气泡与
      // 历史回看就再也看不出这一轮用了哪个技能。未命中技能名则原样发送。
      let content = raw
      let forcedSkill: string | undefined
      const slash = /^\/([a-z0-9][a-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(raw)
      if (slash) {
        const skillStore = useSkillStore.getState()
        const skill = skillStore.skills.find((s) => s.name === slash[1])
        if (skill && skillStore.isEnabled(skill)) {
          forcedSkill = skill.name
        }
      }

      // 发送前的快照：输入框马上要腾空，失败时得靠它把原文、附件与图片还回来。
      const draftAttachments = attachments
      const draftImages = images
      const draft = { text: content, attachments: draftAttachments, images: draftImages }

      // 入口立即清空文本与附件（不等流结束）：否则在「建会话完成前」的窗口里，
      // 二次回车时旧闭包仍能看到附件而绕过空内容拦截，造成重复提交。
      setValue('')
      setAttachments([])
      setImages([])
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (el) el.style.height = `${MIN_HEIGHT}px`
      })

      // 附件转成后端的 activeFiles（作为「当前打开的文件」上下文注入）；只附文件不写字时
      // 给一句默认引导，避免发送空消息。
      const activeFiles: ActiveFile[] = draftAttachments.map((a) => ({
        path: a.path,
        language: a.language,
        content: a.content,
      }))
      const finalContent =
        content ||
        (activeFiles.length > 0
          ? '请参考我附加的文件。'
          : draftImages.length > 0
            ? '请看我发送的图片。'
            : '')

      // 兜底：MCP 缓存为空说明就绪通知和启动重试都错过了（如主进程崩溃重启），
      // 发送前补拉一次，避免本轮 tools 永远缺 mcp__* / mcp_ro__*（IPC 就绪时是同步开销）。
      if (getMcpToolDefs().length === 0) await loadMcpTools()

      const options = {
        mode: currentSystemCode,
        model: selectedModel,
        tools: getClientTools(),
        projectPath,
        forcedSkill,
        activeFiles: activeFiles.length > 0 ? activeFiles : undefined,
        // 图片随消息上行（首版 base64 内联）。传渲染层持有态，store 会剥成纯负载再发；
        // 同时它会被放进乐观气泡，让图片在发送瞬间就可见。
        images: draftImages.length > 0 ? draftImages : undefined,
      }

      // 会话是否存在交给 store 判断：没有会话时 sendMessage 会在落库首条消息前创建。
      // 注意「await 没抛」不等于发送成功：流式期间的错误由 store 收进 error 运行态、
      // Promise 照常 resolve，成败只能看返回结果。
      const result = await sendMessage(conversationId, finalContent, options)

      if (!result.ok && !result.produced) {
        // 消息基本没到服务端（连不上 / 鉴权失败 / 建连即报错 / 余额不足）。
        //
        // 空态首条这种情况 store 已经把界面退回空态了 —— 发送时这个输入框实例（空态
        // 那个，conversationId=0）早就在「切到会话页」那一刻被卸载，往它的本地 state
        // 回填等于扔掉草稿。所以只写 store，由空态输入框的新实例在挂载/订阅时取走。
        if (result.rolledBackToEmpty) {
          keepComposerDraft({
            conversationId: 0,
            text: draft.text,
            attachments: draft.attachments,
            images: draft.images,
            at: Date.now(),
          })
        } else {
          failDraftToInput(draft)
          // 图片也要还回来（failDraftToInput 已把 images 写入 store 草稿，
          // 这里再补一份到当前实例的本地 state，跨实例替换时另由草稿接力）
          setImages(draft.images)
        }
        // 撤掉那条乐观气泡 —— 它并不对应「用户看得见的」已落库消息。
        removeLocalMessage(result.userMessageId)
        if (result.errorStatus === 402) {
          // 402（余额不足）平时由对话页里的专属错误卡片说（含「去充值」按钮），再弹
          // 一条同文案 toast 只是重复打扰。唯独退回空态时那张卡片没有任何地方渲染了，
          // 必须显式提示，并把钱包面板直接唤起来 —— 否则用户只看到「没发出去」，
          // 不知道是余额问题。
          if (result.rolledBackToEmpty) {
            showToast('error', '余额不足，充值后可直接重发；内容已保留在输入框')
            window.dispatchEvent(new CustomEvent('billing:open-wallet'))
          }
        } else if (result.errorCode === ERROR_CODE_CONTEXT_OVERFLOW) {
          // 上下文超限不是「没发出去」，而是「发出去也装不下」：内容已在服务端落库，
          // 重发必然再次失败。此时不能说「可直接重发」，必须给出唯一有效的两条出路。
          showToast(
            'error',
            '上下文已超出当前模型的输入窗口，重发不会成功；请切换到上下文更大的模型，或新建会话后继续'
          )
        } else {
          showToast(
            'error',
            `${result.error ?? '发送失败'}；内容已保留在输入框，可直接重发`
          )
        }
        console.error('[ChatInput] sendMessage failed:', result.error)
        return
      }

      if (!result.ok) {
        // 中途出错但已有产出：半成品已落库并可「继续」，回填草稿会在对话里
        // 留下两条相同提问，所以只提示不回填。
        if (result.errorCode === ERROR_CODE_CONTEXT_OVERFLOW) {
          // 上下文超限可能发生在「回合中途的下一轮装配」（此时已有产出、走不到上面的
          // 零产出分支）。这类错误继续跑只会更装不下，必须明确否掉「继续」这条出路。
          showToast(
            'error',
            '上下文已超出当前模型的输入窗口，继续生成不会成功；请切换到上下文更大的模型，或新建会话后继续'
          )
        } else if (result.errorStatus !== 402) {
          showToast(
            'error',
            `${result.error ?? '生成中断'}；已生成的内容保留在上方，可点「继续」接着跑`
          )
        }
        console.error('[ChatInput] sendMessage interrupted:', result.error)
      }
      // 附件与图片已在发送入口立即清空，成功/有半成品路径无需再处理。
    } catch (err) {
      // 抛出来的都是「请求压根没发出去」（建会话 / 解析工作目录失败），
      // 此时必然零产出，原文一律回填。
      failDraftToInput({
        // draft 在 try 内声明，catch 里拿不到；用当前闭包里的最新值重建快照
        text: raw,
        attachments,
        images,
      })
      setImages(images)
      const message = err instanceof Error ? err.message : '发送失败，请重试'
      showToast('error', `${message}；内容已保留在输入框，可直接重发`)
      console.error('[ChatInput] sendMessage failed:', err)
    } finally {
      sendingRef.current = false
      // 失败时要把输入框解锁（成功路径这个实例通常已随切页卸载，setState 是空操作）。
      setPendingFirstSend(false)
    }
  }, [
    value,
    attachments,
    images,
    isInputDisabled,
    sendMessage,
    conversationId,
    currentSystemCode,
    selectedModel,
    getClientTools,
    projectPath,
    failDraftToInput,
    removeLocalMessage,
  ])

  // ── Stop handler ───────────────────────────────────────────────────────
  const handleStop = useCallback(() => {
    // 空态等确认期：本组件的 conversationId 还是 0，真正的运行态挂在
    // pendingFirstConversationId 上。
    const target =
      conversationId <= 0 && pendingFirstConversationId
        ? pendingFirstConversationId
        : conversationId
    void cancelStream(target)
  }, [cancelStream, conversationId, pendingFirstConversationId])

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

  // 进入会话后不再允许改文件夹：切换会 startNewConversation 把当前对话清空，
  // 而会话在库里已经绑定当时的 project_path（历史消息的文件引用也基于它）。
  // 空态首条发送的等待期同样锁住 —— 那时会话正在创建，切目录会撞上同一块状态。
  // 想换目录 = 新建任务，这是唯一入口（见 ConversationList / 新建任务）。
  const folderSwitchLocked = conversationId > 0 || pendingFirstSend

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

  // ── Images（图片）──────────────────────────────────────────────────────
  // 粘贴 / 拖拽 / 文件对话框三条入口最终都汇到 addImages：统一压缩后再入列，
  // 保证无论从哪来，上行的尺寸与体积口径都一致。

  /** 压缩并追加图片；逐张给出未加入的原因，不因单张失败丢掉其余。 */
  const addImages = useCallback(
    async (candidates: { blob?: Blob; dataBase64?: string; name: string }[]): Promise<void> => {
      if (candidates.length === 0) return
      if (!visionEnabled) {
        showToast('info', '当前模型不支持图片输入，请先切换到支持视觉的模型')
        return
      }
      setImageBusy(true)
      const added: ImageAttachment[] = []
      const failed: string[] = []
      const room = MAX_IMAGES - images.length
      for (const candidate of candidates) {
        if (added.length >= room) {
          failed.push(`${candidate.name}（已达 ${MAX_IMAGES} 张上限）`)
          continue
        }
        try {
          added.push(await compressImage(candidate))
        } catch (e) {
          failed.push(`${candidate.name}（${e instanceof Error ? e.message : '处理失败'}）`)
        }
      }
      if (added.length > 0) setImages((prev) => [...prev, ...added])
      setImageBusy(false)
      if (failed.length > 0) {
        showToast('info', `${failed.length} 张图片未添加：${failed.join('；')}`)
      }
    },
    [images.length, visionEnabled]
  )

  /** 粘贴取图。没有图片时**不拦截**，普通文字粘贴照旧。 */
  const handlePaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const files: File[] = []
      for (const item of Array.from(e.clipboardData?.items ?? [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile()
          if (file) files.push(file)
        }
      }
      if (files.length === 0) return
      // 必须拦住默认行为：否则截图会被当成文件名/路径插进正文
      e.preventDefault()
      void addImages(files.map((f) => ({ blob: f, name: f.name || 'clipboard.png' })))
    },
    [addImages]
  )

  const handleDragOver = useCallback((e: DragEvent<HTMLDivElement>) => {
    // 只接手「拖文件」，拖文本进来不当作图片
    if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return
    e.preventDefault()
    setDragActive(true)
  }, [])

  const handleDragLeave = useCallback(() => setDragActive(false), [])

  const handleDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      setDragActive(false)
      const files = Array.from(e.dataTransfer?.files ?? []).filter((f) =>
        f.type.startsWith('image/')
      )
      if (files.length === 0) return
      e.preventDefault()
      void addImages(files.map((f) => ({ blob: f, name: f.name })))
    },
    [addImages]
  )

  /** 文件对话框：主进程只读原始字节，压缩仍在渲染层做。 */
  const handleAddImages = useCallback(async () => {
    if (!window.nova?.isElectron) {
      showToast('info', '仅桌面端支持选择图片')
      return
    }
    if (!visionEnabled) {
      showToast('info', '当前模型不支持图片输入，请先切换到支持视觉的模型')
      return
    }
    try {
      const result = await window.nova.selectImages()
      if (result.canceled) return
      await addImages(result.images.map((r) => ({ dataBase64: r.dataBase64, name: r.name })))
      if (result.skipped.length > 0) {
        const detail = result.skipped.map((s) => `${s.name}（${s.reason}）`).join('、')
        showToast('info', `${result.skipped.length} 张图片已跳过：${detail}`)
      }
    } catch (err) {
      showToast('error', `选择图片失败：${err instanceof Error ? err.message : '未知错误'}`)
      console.error('[ChatInput] selectImages error:', err)
    }
  }, [addImages, visionEnabled])

  const handleRemoveImage = useCallback((id: string) => {
    setImages((prev) => prev.filter((img) => img.id !== id))
  }, [])

  // 切到不支持视觉的模型时清掉已附加的图片 —— 否则会带着图发出去被后端拒绝，
  // 用户只看到一条失败提示却不知为何。
  useEffect(() => {
    if (!visionEnabled && images.length > 0) {
      setImages([])
      showToast('info', '已切换的模型不支持图片输入，已移除已附加的图片')
    }
  }, [visionEnabled, images.length])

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
          if (pick) selectSlashItem(pick)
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
    [handleSend, slashOpen, slashItems, slashIndex, selectSlashItem]
  )

  const modelItems = models.map((m) => ({
    label: m.display_name ?? m.name,
    onClick: () => setModel(m.id),
  }))

  const accessItems: DropdownItem[] = [
    ...ACCESS_OPTIONS.map((opt) => ({
      label: opt.label,
      onClick: () => setSandboxLevel(opt.key as typeof sandboxLevel),
      icon:
        sandboxLevel === opt.key ? (
          <ShieldCheck className="h-4 w-4 text-primary" />
        ) : undefined,
    })),
    // 快捷切换只覆盖三个常用组合；完整设置（两维、规则、已授权）在设置页。
    // 不加这个入口，用户就找不到「已记住的授权」在哪撤销。
    { label: '', onClick: () => {}, separator: true },
    {
      label: '权限设置…',
      icon: <Settings2 className="h-4 w-4" />,
      onClick: () => openSettings('sandbox'),
    },
  ]

  return (
    // 底色跟随正文画布（bg-card）：此前铺的是 bg-background，比画布沉一档，在画布
    // 底部压出一条灰带。这里也不画上边界横线 —— 输入框本体的圆角描边 + 投影已足以
    // 把自己从画布里抬起来，再加一条横线只是凭空多一道分割。
    <div className="shrink-0 bg-card px-6 pb-3 pt-2.5">
      {/* 宽度与正文列取同一个变量，故两者左右严格对齐。内边距也必须是 px-6 ——
          正文列的量宽基准正是滚动容器 px-6 之后的内容盒，口径不一致会错开 8px。 */}
      <div
        className="mx-auto w-full max-w-3xl"
        style={{ maxWidth: 'var(--nova-content-max, 48rem)' }}
      >
        {/* ── Composer container ─────────────────────────────────────────
            输入框是正文画布上唯一「抬起来」的容器：画布是白的，它也白，所以靠
            加重的描边 + 投影与画布分开；聚焦时投影再加一档，让当前焦点所在有物理感。 */}
        <div
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={cn(
            'relative rounded-2xl border border-border-strong bg-card p-2 shadow-elevation-2 transition-all',
            'focus-within:border-primary/60 focus-within:shadow-elevation-3',
            // 拖拽悬停时给一圈高亮，让「可以松手了」这件事可见
            dragActive && 'border-primary/70 ring-2 ring-primary/20'
          )}
        >
          {/* 斜杠建议菜单：技能（/命令）与已安装市场专家（派发指令）。 */}
          {slashOpen && (
            <div
              role="listbox"
              aria-label="可用技能与专家"
              className="motion-pop-in absolute bottom-full left-0 right-0 z-50 mb-1 max-h-64 origin-bottom-left overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-elevation-3"
            >
              {slashItems.map((s, i) => (
                <button
                  key={s.key}
                  type="button"
                  role="option"
                  aria-selected={i === slashIndex}
                  onMouseEnter={() => setSlashIndex(i)}
                  onMouseDown={(e) => {
                    // 阻止默认抢焦点，让补全后焦点留在输入框里继续写任务。
                    e.preventDefault()
                    selectSlashItem(s)
                  }}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-md px-3 py-2 text-left transition-colors duration-fast ease-standard',
                    i === slashIndex
                      ? 'bg-accent text-accent-foreground'
                      : 'text-foreground hover:bg-accent hover:text-accent-foreground'
                  )}
                >
                  {s.kind === 'skill' ? (
                    <span className="shrink-0 font-mono text-[13px] font-medium">/{s.name}</span>
                  ) : (
                    <>
                      <span className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        专家
                      </span>
                      <span className="shrink-0 text-[13px] font-medium">{s.name}</span>
                    </>
                  )}
                  <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground">
                    {s.description || '—'}
                  </span>
                </button>
              ))}
            </div>
          )}

          {/* 图片缩略图：随本条消息上传，发送成功后清空。hover 显示名称与压缩后体积。 */}
          {images.length > 0 && (
            <div className="flex flex-wrap gap-2 px-1 pb-1 pt-0.5">
              {images.map((img) => (
                <span key={img.id} className="relative">
                  <img
                    src={img.previewUrl}
                    alt={img.name}
                    title={`${img.name} · ${img.width}×${img.height} · ${Math.max(1, Math.round(img.size / 1024))} KB`}
                    className="h-16 w-16 rounded-md border border-border object-cover"
                  />
                  <button
                    type="button"
                    aria-label={`移除图片 ${img.name}`}
                    onClick={() => handleRemoveImage(img.id)}
                    className="absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full border border-border bg-card text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </span>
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
            onPaste={handlePaste}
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

              {/* 添加图片：也可直接把截图粘进输入框、或把图片拖进来。
                  当前模型不支持视觉时禁用 —— 后端还有一道拦截做双保险。 */}
              <button
                type="button"
                aria-label={visionEnabled ? '添加图片' : '当前模型不支持图片输入'}
                title={
                  visionEnabled
                    ? '添加图片（也可直接粘贴截图或拖入图片）'
                    : '当前模型不支持图片输入，请先切换到支持视觉的模型'
                }
                onClick={() => void handleAddImages()}
                disabled={isInputDisabled || !visionEnabled || imageBusy}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
              >
                <ImageIcon className="h-4 w-4" />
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
              {modelsError || systemsError ? (
                <button
                  type="button"
                  title={modelsError ?? systemsError ?? '加载失败'}
                  onClick={() => {
                    if (systemsError) void loadSystems()
                    if (modelsError) void loadModels()
                  }}
                  className="flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-destructive transition-colors hover:bg-destructive/10"
                >
                  <AlertTriangle className="h-3.5 w-3.5" />
                  加载失败 · 重试
                </button>
              ) : (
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
              )}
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
            disabled={folderSwitchLocked}
            className={cn(
              'flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-0.5 text-[11px] text-muted-foreground transition-colors',
              folderSwitchLocked
                ? 'cursor-not-allowed opacity-60'
                : 'cursor-pointer hover:border-primary/40 hover:text-foreground'
            )}
            title={
              folderSwitchLocked
                ? `当前会话已绑定文件夹：${projectPath || '未选择'}（如需更换请新建任务）`
                : `当前项目文件夹：${projectPath || '未选择'}`
            }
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
