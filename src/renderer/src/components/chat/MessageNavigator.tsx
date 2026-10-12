import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FC,
  type RefObject,
} from 'react'
import { IconNovaStar } from '@/components/icons/NovaIcons'
import { cn } from '@/utils/cn'
import type { Message } from '@shared/types'

// ──────────────────────────────────────────────────────────────────────────
// 用户消息星标轨
//
// 一次任务往往几十上百步，想回头找「我当初是怎么说的」只能一路滚。这里在正文区
// 右侧竖一条星标轨：一颗星 = 一条用户消息，点击滚过去。
//
// 位置与形态：贴着画布右边缘内缩一点、垂直居中（Trae 把同类导航放在左边，这里按
// 用户要求放右边）。星标用 Nova 那枚蓝→青四角星芒，与回合头的品牌标同族。
// ──────────────────────────────────────────────────────────────────────────

/** 轨道最多同时摆下 15 颗星；超出时轨道自身可上下滚动（wheel 仍可用，只是不画滚动条）。 */
const MAX_VISIBLE = 15
/** 每颗星占的行高：按钮 18px + gap 2px。maxHeight 由它推算，改尺寸要同步改这里。 */
const ROW_PX = 20
/**
 * 正文列是 `mx-auto max-w-3xl`（768px）。画布比它宽不出 26px 时右侧就没有可用留白，
 * 星标会直接压在正文上 —— 那时整条轨隐藏，宁可不给导航也不遮字。
 */
const MIN_GUTTER_PX = 26
const CONTENT_COLUMN_PX = 768

export interface MessageNavigatorProps {
  /** 参与导航的用户消息，按时间顺序。 */
  messages: Message[]
  /** 正文滚动容器：滚动联动以它为 root，跳转也按它反查锚点。 */
  scrollRef: RefObject<HTMLDivElement | null>
  /** 点击某颗星：滚动与短暂高亮交给列表做（它才持有滚动容器的即时状态）。 */
  onJump: (messageId: number) => void
}

/** 悬浮提示用的单行摘要。 */
function snippet(content: string): string {
  const flat = content.replace(/\s+/g, ' ').trim()
  return flat.length > 60 ? `${flat.slice(0, 60)}…` : flat
}

export const MessageNavigator: FC<MessageNavigatorProps> = ({
  messages,
  scrollRef,
  onJump,
}) => {
  const railRef = useRef<HTMLDivElement | null>(null)
  const [activeId, setActiveId] = useState<number | null>(null)
  const [roomy, setRoomy] = useState(false)

  const ids = useMemo(() => messages.map((m) => m.id), [messages])
  // 依赖用字符串而不是数组：数组每次渲染都是新引用，会让观察者反复重建。
  const idKey = ids.join(',')

  // ── 横向留白够不够 ──────────────────────────────────────────────────────
  // 绝对定位元素的 offsetParent 就是 MessageList 里那层 relative 容器，量它即可。
  useEffect(() => {
    const host = railRef.current?.offsetParent as HTMLElement | null
    if (!host) return
    const measure = (): void => {
      const w = host.clientWidth
      setRoomy((w - Math.min(CONTENT_COLUMN_PX, w)) / 2 >= MIN_GUTTER_PX)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(host)
    return () => observer.disconnect()
  }, [])

  // ── 滚动联动（scroll-spy）────────────────────────────────────────────────
  // 只关心视口顶部那条窄带：长消息的气泡能横跨大半个视口，用整块视口判定会让
  // 「当前在第几条」反复跳。带内取文档顺序最靠后的那条，等于「已滚过的最后一条」。
  useEffect(() => {
    const root = scrollRef.current
    if (!root || ids.length === 0) return

    const intersecting = new Set<number>()
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const key = Number((entry.target as HTMLElement).dataset.userKey)
          if (entry.isIntersecting) intersecting.add(key)
          else intersecting.delete(key)
        }
        let next: number | null = null
        for (const id of ids) if (intersecting.has(id)) next = id
        // 带内一条都没有（正好落在消息之间的空白）时保留上一次，避免来回抖。
        if (next != null) setActiveId(next)
      },
      { root, rootMargin: '0px 0px -80% 0px', threshold: 0 }
    )

    for (const id of ids) {
      const el = root.querySelector(`[data-user-key="${id}"]`)
      if (el) observer.observe(el)
    }
    return () => observer.disconnect()
    // ids 用 idKey 代指；scrollRef 是稳定引用。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idKey, scrollRef])

  // ── 轨道自身的滚动 ──────────────────────────────────────────────────────
  // 无激活星时贴到轨道底部 —— 即「先显示最近 15 条」；有激活星则把它带回可视区。
  // 这里手动算 scrollTop 而不用 scrollIntoView：后者会连同正文滚动容器一起滚，
  // 点一颗星把正文也带走，是最糟的副作用。
  //
  // roomy 必须在依赖里：留白是量出来的，首帧为 false 时轨道根本没挂载，本次
  // 初始化滚动会落空；等它翻成 true 挂载出来时要再跑一次，否则初始停在最旧的 15 条。
  useEffect(() => {
    const rail = railRef.current
    if (!rail) return
    const star =
      activeId != null
        ? rail.querySelector<HTMLElement>(`[data-star-key="${activeId}"]`)
        : null
    if (!star) {
      rail.scrollTop = rail.scrollHeight
      return
    }
    const top = star.offsetTop
    const bottom = top + star.offsetHeight
    if (top < rail.scrollTop) {
      rail.scrollTop = top
    } else if (bottom > rail.scrollTop + rail.clientHeight) {
      rail.scrollTop = bottom - rail.clientHeight
    }
  }, [activeId, idKey, roomy])

  // 一条用户消息时不摆导航：单颗星既指不出「你在哪」，也谈不上跳转。
  if (ids.length <= 1 || !roomy) return null

  return (
    <div
      ref={railRef}
      role="navigation"
      aria-label="用户消息导航"
      style={{ maxHeight: MAX_VISIBLE * ROW_PX + 8 }}
      className={cn(
        'absolute right-2 top-1/2 z-10 flex -translate-y-1/2 flex-col items-center',
        'gap-0.5 overflow-y-auto py-1',
        // 轨道本身只有十几像素宽，画滚动条会把星标挤变形；隐掉但保留滚动能力。
        '[scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
      )}
    >
      {messages.map((m) => {
        const active = m.id === activeId
        return (
          <button
            key={m.id}
            type="button"
            data-star-key={m.id}
            onClick={() => onJump(m.id)}
            title={snippet(m.content)}
            aria-label={`定位到用户消息：${snippet(m.content)}`}
            aria-current={active ? 'true' : undefined}
            className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded transition-opacity duration-fast ease-standard hover:opacity-90"
          >
            <IconNovaStar
              className={cn(
                'h-[13px] w-[13px] transition-transform duration-fast ease-standard',
                active ? 'scale-110 opacity-100' : 'opacity-40'
              )}
            />
          </button>
        )
      })}
    </div>
  )
}

export default MessageNavigator
