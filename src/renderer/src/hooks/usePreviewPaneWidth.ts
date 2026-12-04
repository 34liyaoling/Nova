import { useEffect, useState } from 'react'
import { useChatStore } from '@/stores/chatStore'
import { usePreviewStore } from '@/stores/previewStore'

/**
 * 右栏宽度的唯一口径 —— PreviewPane 的 <aside> 与 TopBar 右侧占位格都从这里取值，
 * 两处永远只差一帧以内，开合/拖拽动画不会错位。
 *
 * 关闭态返回 40px 折叠轨道：右栏仍挂载，头部只有一个居中的展开按钮
 * （与改造前的形态一致），聊天画布让出这 40px。
 *
 * 其余三档语义保持改版前的默认值：
 * - 步骤检视器：340px；
 * - 文件变更 diff：44vw，夹在 360–660px（读代码要更宽）。
 *
 * 用户拖过分隔条后 previewWidth 非 null，检视器与 diff 统一用该自定义值；
 * 双击分隔条清除偏好，回到这里的自适应默认档。
 */
export const PREVIEW_RAIL_WIDTH = 40
const INSPECTOR_DEFAULT_WIDTH = 340

const DIFF_DEFAULT_MIN = 360
const DIFF_DEFAULT_MAX = 660
const DIFF_DEFAULT_VW = 0.44

function diffDefaultWidth(viewportWidth: number): number {
  return Math.min(
    DIFF_DEFAULT_MAX,
    Math.max(DIFF_DEFAULT_MIN, viewportWidth * DIFF_DEFAULT_VW)
  )
}

export function usePreviewPaneWidth(): number {
  const previewOpen = usePreviewStore((s) => s.previewOpen)
  const previewView = usePreviewStore((s) => s.previewView)
  const customWidth = usePreviewStore((s) => s.previewWidth)

  // diff 默认档随窗口宽度变化（44vw）。无自定义偏好时，窗口 resize 要能触发重算。
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  useEffect(() => {
    const onResize = (): void => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  if (!previewOpen) return PREVIEW_RAIL_WIDTH
  if (customWidth != null) return customWidth
  return previewView === 'diff'
    ? diffDefaultWidth(viewportWidth)
    : INSPECTOR_DEFAULT_WIDTH
}
