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

// ──────────────────────────────────────────────────────────────────────────
// 用户消息星标轨
//
// 一次任务往往几十上百步，想回头找「我当初是怎么说的」只能一路滚。这里在正文区
// 右侧竖一条星标轨：一颗星 = 一条用户消息，点击滚过去。
//
// 数据源是**检查点**而不是已加载的消息：会话消息是分页懒加载的（首屏只有 20 条），
// 而那 20 条里常常只有 1 条 user —— 实测会话语义上 30 条用户消息，首屏只有 1 条，
// 按已加载消息画星标就只剩一颗，导航等于没有。检查点接口返回**全量**且每条
// user_message 都带 message_id，正好是这条轨需要的坐标。
//
// 位置（用户明确口径）：**距最右边固定距离**，不随正文列走。以「正文可用区右缘」
// （画布右缘 − 滚动条）为基准固定内缩，故星标右缘恒在画布右缘内 10px。
//
// 关于「会不会压到正文」：星标左缘距画布右缘恒为 滚动条 + 内缩 + 星标按钮，
// 而文字右缘距画布右缘为 滚动条 + 列外留白 + 列内边距(16)。两者相减恰等于
// 「列外留白」≥ 0 —— 也就是说星标在设计上永远落在列内边距或更右，不可能压字，
// 因此不需要「放不下就隐藏」这类守卫（早先那版守卫正是「看不到」的元凶之一）。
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

/** 轨道上的一颗星。 */
export interface NavigatorItem {
  /** 用户消息 id —— 与正文里 UserMessage 的 data-user-key 一致。 */
  id: number
  /** 悬浮提示用的摘要。 */
  label: string
}

export interface MessageNavigatorProps {
  /** 该会话**全部**用户消息（来自检查点，不受分页限制），按时间顺序。 */
  items: NavigatorItem[]
  /** 正文滚动容器：滚动联动以它为 root。 */
  scrollRef: RefObject<HTMLDivElement | null>
  /** 已加载消息数。变化时重建观察者 —— 新加载的页面会带来新的锚点。 */
  loadedCount: number
  /** 点击某颗星：加载目标所在页、滚动与高亮都交给列表做。 */
  onJump: (messageId: number) => void
}

export const MessageNavigator: FC<MessageNavigatorProps> = ({
  items,
  scrollRef,
  loadedCount,
  onJump,
}) => {
  const railRef = useRef<HTMLDivElement | null>(null)
  const [activeId, setActiveId] = useState<number | null>(null)
  // 距画布右缘的像素偏移（滚动条宽 + 内缩）。初值先给内缩，layout 效应会在绘制前补正。
  const [rightPx, setRightPx] = useState(RAIL_INSET_PX)

  const ids = useMemo(() => items.map((i) => i.id), [items])
  // 依赖用字符串而不是数组：数组每次渲染都是新引用，会让观察者反复重建。
  const idKey = ids.join(',')

  // ── 定位：量出滚动条宽，让星标落在它左侧且距右缘恒定 ──────────────────────
  // 只依赖正文滚动容器。拿轨道自身去量是不行的：它可能尚未挂载，量不到就永远是 0。
  useLayoutEffect(() => {
    const scroller = scrollRef.current
    if (!scroller) return

    const measure = (): void => {
      const host = scroller.parentElement
      // clientWidth 已扣掉滚动条，故二者之差就是滚动条宽（0 = 覆盖式或无滚动条）。
      const scrollbarW = host
        ? Math.max(0, host.clientWidth - scroller.clientWidth)
        : 0
      setRightPx(scrollbarW + RAIL_INSET_PX)
    }

    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [scrollRef])

  // ── 滚动联动（scroll-spy）────────────────────────────────────────────────
  // 直接观察容器里**实际存在**的锚点，而不是按 items 逐个去找 —— 未加载的消息没有
  // 锚点，按 items 找会漏掉、且新加载的页面需要重建。取「带内 id 最大的一颗」为当前：
  // 消息 id 随时间递增，等价于「已滚过的最后一条」。
  //
  // 判定带取**视口上半屏**（-50%）：读者把某条用户消息滚到页面正中时，它的上半仍在
  // 带内 ⇒ 亮的就是它自己。早先用顶部 20% 的窄带，居中后落在带里的是它上面那一条，
  // 于是「点 A 的星标，亮的却是 A 上一轮的星标」。
  useEffect(() => {
    const root = scrollRef.current
    if (!root) return
    const anchors = root.querySelectorAll<HTMLElement>('[data-user-key]')
    if (anchors.length === 0) return

    const intersecting = new Set<number>()
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const key = Number((entry.target as HTMLElement).dataset.userKey)
          if (entry.isIntersecting) intersecting.add(key)
          else intersecting.delete(key)
        }
        // 带内一条都没有（正好落在消息之间的空白）时保留上一次，避免来回抖。
        if (intersecting.size > 0) setActiveId(Math.max(...intersecting))
      },
      { root, rootMargin: '0px 0px -50% 0px', threshold: 0 }
    )

    anchors.forEach((el) => observer.observe(el))
    return () => observer.disconnect()
  }, [scrollRef, loadedCount])

  // ── 轨道自身的滚动 ──────────────────────────────────────────────────────
  // 无激活星时贴到轨道底部 —— 即「先显示最近 15 条」；有激活星则把它带回可视区。
  // 这里手动算 scrollTop 而不用 scrollIntoView：后者会连同正文滚动容器一起滚，
  // 点一颗星把正文也带走，是最糟的副作用。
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
  }, [activeId, idKey])

  // 没有任何用户消息时不摆导航。
  if (items.length === 0) return null

  return (
    <div
      ref={railRef}
      role="navigation"
      aria-label="用户消息导航"
      style={{
        right: rightPx,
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
      {items.map((item) => {
        const active = item.id === activeId
        return (
          // group 供星标读「按钮被悬停」；悬停在按钮上而不是星标本体上，
          // 命中区才是完整的 16×18，而不是那枚 12px 的星。
          <button
            key={item.id}
            type="button"
            data-star-key={item.id}
            onClick={() => onJump(item.id)}
            title={item.label}
            aria-label={`定位到用户消息：${item.label}`}
            aria-current={active ? 'true' : undefined}
            className="group relative flex h-[18px] w-full shrink-0 items-center justify-center rounded"
          >
            {/*
              三级视觉，一档一档更深：
                普通 40% 透明 → 悬停 100% + 放大 110%（＝早先「定位置」的程度）
                → 定位置 100% + 放大 125% + 一圈光晕（比早先更深）

              加深用「圆底光晕」而不是 drop-shadow：轨道是 overflow-y:auto，按 CSS
              规则此时 overflow-x 也会变成 auto，滤镜的外溢会被横向裁掉，光晕只剩半个。
              光晕做在按钮内（16×16 圆），正好落在盒内不被裁。

              激活态**不给 group-hover 类**：否则悬停会把 125% 反压回 110%，
              等于悬停一个已点亮的星反而变小。
            */}
            <span
              aria-hidden="true"
              className={cn(
                'pointer-events-none absolute left-0 top-1/2 h-4 w-4 -translate-y-1/2 rounded-full transition-opacity duration-fast ease-standard',
                active ? 'bg-[#00BEFB]/30 opacity-100' : 'opacity-0'
              )}
            />
            <IconNovaStar
              className={cn(
                'relative h-3 w-3 transition-[transform,opacity] duration-fast ease-standard',
                active
                  ? 'scale-125 opacity-100'
                  : 'opacity-40 group-hover:scale-110 group-hover:opacity-100'
              )}
            />
          </button>
        )
      })}
    </div>
  )
}

export default MessageNavigator
