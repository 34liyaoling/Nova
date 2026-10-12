import {
  useEffect,
  useLayoutEffect,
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
// 位置（用户明确口径）：**距最右边固定距离**，不随正文列走。此前把它贴在正文列右
// 边缘（紧挨用户气泡）是错的 —— 那一版在宽窗口下会离右边很远。
//
// 但固定贴边有个前提：左边不能压到正文。正文列是 `mx-auto max-w-3xl`（768px）且自带
// `px-4`，于是「文字右缘 → 画布右缘」这条带子只剩 列外留白 + 16px 内边距。星标钉在
// 右边固定位置，若这条带子不够宽（画布太窄），宁可不给导航也不遮字 ——
// 这就是 MIN_TEXT_GAP_PX 这条守卫的来由。
// ──────────────────────────────────────────────────────────────────────────

/** 轨道最多同时摆下 15 颗星；超出时轨道自身可上下滚动（wheel 仍可用，只是不画滚动条）。 */
const MAX_VISIBLE = 15
/** 每颗星占的行高：按钮高 18px + gap 2px。maxHeight 由它推算，改尺寸要同步改这里。 */
const ROW_PX = 20
/** 星标按钮宽度（命中区）。星标在其中居中，故中心距按钮左缘为星标尺寸的一半。 */
const STAR_BOX_PX = 16
/** 星标实际绘制尺寸。 */
const STAR_GLYPH_PX = 12
/**
 * 星标距「正文可用区右缘」的固定距离 —— 可用区右缘 = 画布右缘再减去滚动条。
 * 刻意用这个基准而不是画布右缘：滚动条存在与否会改变画布右缘到内容的距离，
 * 以可用区为准则星标始终落在滚动条左侧、不压它，观感距离也稳定。
 */
const RAIL_INSET_PX = 2
/** 星标左缘与正文文字右缘的最小净间距；给不出就整条隐藏，绝不压字。 */
const MIN_TEXT_GAP_PX = 2
/** 正文列的 `px-4`：也是文字右侧那条没有字的空带宽度。 */
const COLUMN_PAD_PX = 16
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
  // 量出来的两个结果：距画布右缘的像素偏移、以及放不放得下。初值让首帧不渲染，
  // 量测在 layout 效应里跑，会在浏览器绘制前刷上真值。
  const [layout, setLayout] = useState<{ right: number; fits: boolean }>({
    right: RAIL_INSET_PX,
    fits: false,
  })

  const ids = useMemo(() => messages.map((m) => m.id), [messages])
  // 依赖用字符串而不是数组：数组每次渲染都是新引用，会让观察者反复重建。
  const idKey = ids.join(',')

  // ── 定位与可用性判定 ────────────────────────────────────────────────────
  // 注意这里**不能**拿轨道自身的 ref 去量 parentElement —— 轨道是本组件渲染的，
  // 首帧尚未存在（且判定不过就不渲染），量不到就会永远判为放不下、轨道再也不出现。
  // 量测只依赖正文滚动容器，与轨道互不相干。
  useLayoutEffect(() => {
    const scroller = scrollRef.current
    if (!scroller) return

    const measure = (): void => {
      // clientWidth 已扣掉滚动条 —— 正是正文列居中时所用的宽度。
      const contentW = scroller.clientWidth
      const host = scroller.parentElement
      const scrollbarW = host ? Math.max(0, host.clientWidth - contentW) : 0
      const col = Math.min(CONTENT_COLUMN_PX, contentW)
      const gutter = Math.max(0, (contentW - col) / 2)
      // 文字右缘 → 可用区右缘 = 列外留白 + 列内边距（两者都以可用区右缘为基准，
      // 与内缩同基准，才能直接相减）。再扣掉内缩与「星标中心到其左缘」的距离。
      const gap =
        gutter +
        COLUMN_PAD_PX -
        RAIL_INSET_PX -
        (STAR_BOX_PX + STAR_GLYPH_PX) / 2
      setLayout({
        right: scrollbarW + RAIL_INSET_PX,
        fits: gap >= MIN_TEXT_GAP_PX,
      })
    }

    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [scrollRef])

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
  // fits 必须在依赖里：量测首帧为 false 时轨道还没挂载，本次初始化滚动会落空，
  // 等它翻成 true 挂载出来时要再跑一次，否则初始停在最旧的 15 条。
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
  }, [activeId, idKey, layout.fits])

  // 放不下（会压到正文）或只有一条消息（单颗星指不出「你在哪」）时不摆导航。
  if (ids.length <= 1 || !layout.fits) return null

  return (
    <div
      ref={railRef}
      role="navigation"
      aria-label="用户消息导航"
      style={{
        right: layout.right,
        width: STAR_BOX_PX,
        maxHeight: MAX_VISIBLE * ROW_PX + 8,
      }}
      className={cn(
        'absolute top-1/2 z-10 flex -translate-y-1/2 flex-col items-center',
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
            className="flex h-[18px] w-full shrink-0 items-center justify-center rounded transition-opacity duration-fast ease-standard hover:opacity-90"
          >
            <IconNovaStar
              className={cn(
                'h-3 w-3 transition-transform duration-fast ease-standard',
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
