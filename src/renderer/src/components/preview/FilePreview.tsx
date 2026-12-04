import { useMemo, type FC } from 'react'
import { useChatStore } from '@/stores/chatStore'
import { usePreviewStore } from '@/stores/previewStore'

/**
 * 右栏的文件预览（只读）。
 *
 * <p>定位：搜索命中一个文件后，「看一眼它长什么样」应当就地完成，而不是让用户带着路径
 * 去编辑器里找。刻意只读、不加编辑能力 —— 右栏是"确认现场"的地方，改文件有 AI 和编辑器。</p>
 *
 * <p>渲染用等宽纯文本而不是语法高亮：高亮要把几 MB 的代码喂给 highlight.js，右栏这种
 * 窄栏里反而看不清结构；纯文本 + 换行保留已经够判断"这是不是我找的那个文件"。</p>
 */
export interface FilePreviewProps {
  /** 相对会话根的路径（标题栏展示）。 */
  path: string
  content: string
  truncated?: boolean
}

/** 行号栏宽度按最大行数算，避免逐行判断导致的抖动。 */
function gutterWidth(totalLines: number): number {
  return String(totalLines).length
}

export const FilePreview: FC<FilePreviewProps> = ({ path, content, truncated }) => {
  const lines = useMemo(() => content.split('\n'), [content])
  const width = gutterWidth(lines.length)

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
          {path}
        </span>
        <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
          {lines.length} 行
        </span>
      </div>
      {truncated ? (
        <p className="shrink-0 border-b border-border bg-muted/40 px-3 py-1 text-[11px] text-muted-foreground">
          文件较大，只显示开头部分
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto">
        <pre className="min-w-max py-2 font-mono text-[11px] leading-5 text-foreground/90">
          {lines.map((line, i) => (
            <div key={i} className="flex hover:bg-accent/40">
              <span
                className="sticky left-0 shrink-0 select-none bg-inherit pr-2 pl-2 text-right text-muted-foreground/60"
                style={{ width: `${width + 2}ch` }}
              >
                {i + 1}
              </span>
              <span className="whitespace-pre pr-3">{line || ' '}</span>
            </div>
          ))}
        </pre>
      </div>
    </div>
  )
}

/** 从会话里读文件并交给右栏预览；失败时把错误原文显示出来，而不是静默无反应。 */
export async function openFilePreviewFromDisk(
  conversationId: number,
  relativePath: string
): Promise<{ ok: boolean; error?: string }> {
  if (!window.nova?.isElectron) return { ok: false, error: '仅桌面端支持文件预览' }
  // 预览只取前 2000 行：右栏是"看一眼"，不是编辑器；超大文件整读会把主进程和渲染层一起拖慢。
  const res = await window.nova.readFile(relativePath, conversationId, 0, 2000)
  if (!res.success) {
    const raw = res.error ?? ''
    // 主进程的报错是写给模型看的（「请改用命令行查看」），界面上换成用户能懂的一句。
    const friendly = raw.includes('二进制')
      ? '这是二进制文件，右栏只能预览文本'
      : raw || '读取失败'
    return { ok: false, error: friendly }
  }
  usePreviewStore.getState().openFilePreview({
    path: relativePath,
    content: res.data ?? '',
    truncated: (res.data ?? '').split('\n').length >= 2000,
  })
  return { ok: true }
}

export default FilePreview
