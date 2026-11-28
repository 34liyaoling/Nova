import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactElement
} from 'react'
import { Brain, Cpu, RefreshCw, Search, ShieldCheck, SlidersHorizontal, UserRound, X } from 'lucide-react'
import { Avatar, Modal } from '@/components/ui'
import { cn } from '@/utils/cn'
import { useAuthStore } from '@/stores/authStore'
import { AccountSettingsPanel } from './AccountSettingsPanel'
import { ModelSettingsPanel } from './ModelSettingsPanel'
import { SandboxSettingsPanel } from './SandboxSettingsPanel'
import { RuntimeSettingsPanel } from './RuntimeSettingsPanel'
import { MemorySettingsPanel } from './MemorySettingsPanel'
import { UpdateSettingsPanel } from '@/components/update/UpdateSettingsPanel'

/** 页面渲染时能用到的外部动作（由 SettingsDialog 透传）。 */
interface SettingsRenderContext {
  /** 未传时「去充值」按钮呈禁用态（例如非 Sidebar 场景直接挂载设置弹窗）。 */
  openWallet?: () => void
}

interface SettingsSection {
  id: string
  /** 左侧导航里的短标签。 */
  label: string
  /** 页面大标题（比标签更完整，如「权限」→「权限与审批」）。 */
  title: string
  /** 所属分组，决定导航栏的段落。 */
  group: string
  /**
   * 搜索关键词：这一页里「用户会拿来搜的词」。
   *
   * <p>不直接扫 DOM —— 面板是按需挂载的，没打开过的页在搜索时根本不存在于文档里；
   * 而把所有页都挂载一遍会连带触发探测、列表请求与更新检查。所以关键词是声明式的，
   * 新增设置项时顺手补在这里。</p>
   */
  keywords: string[]
  icon: ComponentType<{ className?: string }>
  render: (ctx: SettingsRenderContext) => ReactElement
}

/** 分组顺序即导航栏从上到下的顺序。 */
const GROUPS = ['账号', '偏好设置', '运行与安全', '应用'] as const

/** 设置分类：一项 = 一个设置页。后续新增设置页往这里加即可。 */
const SECTIONS: SettingsSection[] = [
  {
    id: 'account',
    label: '账号',
    title: '账户与余额',
    group: '账号',
    keywords: ['账号', '账户', '余额', '充值', '邮箱', '手机号', '退出登录'],
    icon: UserRound,
    render: (ctx) => <AccountSettingsPanel onOpenWallet={ctx.openWallet} />
  },
  {
    id: 'models',
    label: '模型',
    title: '模型与参数',
    group: '偏好设置',
    keywords: ['模型', '采样温度', '核采样', '输入预算', '最大输出', '上下文窗口', 'temperature', 'token'],
    icon: SlidersHorizontal,
    render: () => <ModelSettingsPanel />
  },
  {
    id: 'memory',
    label: '记忆',
    title: '记忆',
    group: '偏好设置',
    keywords: ['记忆', '规矩', '云端记忆', '项目记忆', '偏好'],
    icon: Brain,
    render: () => <MemorySettingsPanel />
  },
  {
    id: 'runtime',
    label: '运行环境',
    title: '运行环境',
    group: '运行与安全',
    keywords: ['运行环境', 'python', 'node', 'java', 'git', '存储位置', '安装'],
    icon: Cpu,
    render: () => <RuntimeSettingsPanel />
  },
  {
    id: 'sandbox',
    label: '权限',
    title: '权限与审批',
    group: '运行与安全',
    keywords: ['权限', '文件访问', '审批', '授权', '超时', '沙箱', '只读', '可写'],
    icon: ShieldCheck,
    render: () => <SandboxSettingsPanel />
  },
  {
    id: 'update',
    label: '软件更新',
    title: '软件更新',
    group: '应用',
    keywords: ['更新', '版本', '升级', '检查更新'],
    icon: RefreshCw,
    render: () => <UpdateSettingsPanel />
  }
]

export interface SettingsDialogProps {
  isOpen: boolean
  onClose: () => void
  /** 打开时定位的分区 id（聊天输入框的「权限设置…」入口会传 'sandbox'）。 */
  initialSection?: string
  /** 「账号」页的「去充值」：由 Sidebar 关掉设置并打开钱包。 */
  onOpenWallet?: () => void
}

/**
 * 设置容器 —— 左栏身份卡 + 搜索 + 分类导航，右侧对应设置页。
 *
 * <h3>为什么改成整块自绘</h3>
 * 改造前用 Modal 默认的「标题 + 左右两栏」：标题行把左栏切断，导航浮在弹窗底色上，
 * 两栏之间只靠 32px 间隙分开，看起来像同一张纸上并排两列文字。现在弹窗自身不留内边距，
 * 左栏铺满整高并下沉一档底色、右栏是纸面 —— 两栏由「表面色阶 + 一条细线」分开，
 * 标题交给右侧页面自己画（每页标题不同，本来就该由页面负责）。
 *
 * <h3>身份卡为什么在左栏顶部</h3>
 * 设置是用户唯一会同时关心「哪个账号 / 还剩多少钱」又不想离开当前页面的地方。
 * 身份卡常驻顶部，点一下直达「账号」页；账户页本身不再重复一块大头像。
 */
export function SettingsDialog({
  isOpen,
  onClose,
  initialSection,
  onOpenWallet
}: SettingsDialogProps) {
  const [active, setActive] = useState(initialSection ?? 'account')
  const [query, setQuery] = useState('')
  const [version, setVersion] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)
  const user = useAuthStore((s) => s.user)

  // 每次打开都按入口定位：入口可能来自侧栏（默认分区）或输入框（权限分区）。
  // 不用 key 重挂载，是因为用户切过分区后关闭再打开，应回到入口指定的那一页。
  useEffect(() => {
    if (isOpen) {
      setActive(initialSection ?? 'account')
      setQuery('')
    }
  }, [isOpen, initialSection])

  // 每次打开都按入口定位：入口可能来自侧栏（默认分区）或输入框（权限分区）。
  // 不用 key 重挂载，是因为用户切过分区后关闭再打开，应回到入口指定的那一页。
  useEffect(() => {
    if (isOpen) {
      setActive(initialSection ?? 'models')
      setQuery('')
    }
  }, [isOpen, initialSection])

  // 版本号放在左栏底部：设置是用户唯一会主动找「我这是哪个版本」的地方。
  useEffect(() => {
    if (!isOpen || version) return
    const pending = window.nova?.app?.getVersion?.()
    if (!pending) return
    void pending.then((v) => setVersion(v)).catch(() => undefined)
  }, [isOpen, version])

  // Ctrl/Cmd+F 聚焦搜索：拦住浏览器/系统的查找框（Electron 下会弹原生搜索条）。
  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        searchRef.current?.focus()
        searchRef.current?.select()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [isOpen])

  const normalized = query.trim().toLowerCase()

  /**
   * 命中的分区，以及「命中的是哪个关键词」。
   * 标签/标题命中时 keyword 为 null —— 导航项不再额外显示一行副标题。
   */
  const matches = useMemo(() => {
    if (!normalized) return SECTIONS.map((s) => ({ section: s, keyword: null as string | null }))
    const out: Array<{ section: SettingsSection; keyword: string | null }> = []
    for (const s of SECTIONS) {
      if (s.label.toLowerCase().includes(normalized) || s.title.toLowerCase().includes(normalized)) {
        out.push({ section: s, keyword: null })
        continue
      }
      const hit = s.keywords.find((k) => k.toLowerCase().includes(normalized))
      if (hit) out.push({ section: s, keyword: hit })
    }
    return out
  }, [normalized])

  // 搜索把当前页筛掉时，自动落到第一个命中项：否则右侧还停在「无结果」的那一页。
  useEffect(() => {
    if (!normalized || matches.length === 0) return
    if (matches.some((m) => m.section.id === active)) return
    setActive(matches[0].section.id)
  }, [normalized, matches, active])

  const section = SECTIONS.find((s) => s.id === active) ?? SECTIONS[0]

  const clearQuery = useCallback(() => setQuery(''), [])
  const initials = user?.username ? user.username.slice(0, 2).toUpperCase() : '未'

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      size="3xl"
      title="设置"
      // 标题只留给读屏：视觉上的标题由右侧页面各自渲染（每页不同）。
      titleHidden
      // p-0 让左栏通栏到底；rounded-[18px] 比默认 xl 更收一点，配合通栏更耐看。
      // 定高逻辑与改造前一致：内容长度差异大，面板高度必须由窗口决定，否则切页会抖动。
      panelClassName="h-[660px] max-h-[80vh] overflow-hidden rounded-[18px] p-0"
    >
      <div className="flex h-full">
        {/* ── 左栏：身份卡 + 搜索 + 分组导航 + 版本 ─────────────────────── */}
        <aside className="flex w-[236px] shrink-0 flex-col border-r border-border/70 bg-surface-sunken">
          <div className="px-3 pb-1 pt-4">
            {/* 身份卡：点一下直达「账号」页。未登录时也显示，作为「这里可以登录看账户」的提示。 */}
            <button
              type="button"
              onClick={() => setActive('account')}
              className={cn(
                'flex w-full items-center gap-2.5 rounded-xl px-1.5 py-1.5 text-left',
                'transition-colors duration-fast ease-standard hover:bg-card/70'
              )}
            >
              <Avatar fallback={initials} size="md" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12.5px] font-medium leading-5 text-foreground">
                  {user ? user.username : '未登录'}
                </span>
                <span className="block truncate text-[10.5px] leading-4 text-muted-foreground">
                  {user ? user.userAccount : '登录后查看账户与余额'}
                </span>
              </span>
            </button>

            <div className="mt-2.5 px-0.5">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/80" />
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    // 有内容时 Esc 只清搜索，不关弹窗 —— 停在搜索框里连按两次才是「退出搜索」。
                    if (e.key === 'Escape' && query) {
                      e.stopPropagation()
                      clearQuery()
                    }
                  }}
                  placeholder="搜索设置项"
                  aria-label="搜索设置项"
                  spellCheck={false}
                  className={cn(
                    'h-8 w-full rounded-lg border border-border/80 bg-card pl-8 pr-7 text-[12px] text-foreground',
                    'placeholder:text-muted-foreground/70',
                    'transition-colors duration-fast ease-standard',
                    'focus:border-border-strong focus:outline-none focus:ring-2 focus:ring-ring/15'
                  )}
                />
                {query ? (
                  <button
                    type="button"
                    onClick={clearQuery}
                    aria-label="清除搜索"
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                ) : null}
              </div>
            </div>
          </div>

          <nav
            aria-label="设置分类"
            className="scrollbar-hidden flex-1 overflow-y-auto px-2 pb-2"
          >
            {matches.length === 0 ? (
              <p className="px-2.5 py-6 text-[12px] leading-relaxed text-muted-foreground">
                没有匹配「{query.trim()}」的设置项。
              </p>
            ) : (
              GROUPS.map((group) => {
                const items = matches.filter((m) => m.section.group === group)
                if (items.length === 0) return null
                // 「账号」组里只有一项，再顶一行「账号」分组标题就成了同义反复 ——
                // 这一组不画标题，直接贴身份卡下方。
                const showHeader = group !== '账号'
                return (
                  <div key={group} className={showHeader ? undefined : 'pt-2'}>
                    {showHeader ? (
                      <div className="px-2.5 pb-1.5 pt-4 text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground/60">
                        {group}
                      </div>
                    ) : null}
                    <div className="space-y-0.5">
                      {items.map(({ section: s, keyword }) => {
                        const Icon = s.icon
                        const selected = s.id === active
                        return (
                          <button
                            key={s.id}
                            type="button"
                            onClick={() => setActive(s.id)}
                            aria-current={selected ? 'true' : undefined}
                            className={cn(
                              'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-[7px] text-left text-[12.5px]',
                              'transition-colors duration-fast ease-standard',
                              selected
                                ? 'bg-card font-medium text-foreground shadow-elevation-1 ring-1 ring-border/70'
                                : 'text-muted-foreground hover:bg-card/70 hover:text-foreground'
                            )}
                          >
                            <Icon
                              className={cn(
                                'h-3.5 w-3.5 shrink-0',
                                selected ? 'text-foreground' : 'text-muted-foreground/80'
                              )}
                            />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate">{s.label}</span>
                              {keyword ? (
                                <span className="mt-0.5 block truncate text-[10.5px] font-normal text-muted-foreground/80">
                                  含「{keyword}」
                                </span>
                              ) : null}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )
              })
            )}
          </nav>

          <div className="border-t border-border/60 px-4 py-2.5">
            <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground/60">
              Nova{version ? ` v${version}` : ''}
            </p>
          </div>
        </aside>

        {/* ── 右栏：内容自己滚，切页时只换这一块 ───────────────────────── */}
        <div className="min-w-0 flex-1 overflow-y-auto bg-background">
          {/* key=active：切页时重挂载，让入场动效播一次，也让页面状态回到初始。 */}
          <div key={active} className="motion-step-in mx-auto max-w-[660px] px-8 pb-8 pt-7">
            {section.render({ openWallet: onOpenWallet })}
          </div>
        </div>
      </div>
    </Modal>
  )
}
