import { memo, useRef, useState, type FC, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { Check, Copy } from 'lucide-react'
import { cn } from '@/utils/cn'

export interface MarkdownRendererProps {
  content: string
  className?: string
  /**
   * 该正文是否仍在流式生成中。
   *
   * 开启后，末尾未闭合的代码块会暂缓语法高亮：半截代码被高亮器逐 token 重新
   * 解析，会让行宽和配色不断跳动、闪烁；等围栏闭合那一刻再一次性上色。
   */
  streaming?: boolean
}

/* 插件列表固定为模块常量 —— 每帧新建数组会让 ReactMarkdown 重建解析器，
   流式期间等于每个 token 都重跑一遍。 */
const REMARK_PLUGINS = [remarkGfm]
const HIGHLIGHT_PLUGINS = [rehypeHighlight]
const PLAIN_PLUGINS: never[] = []

/** 从 `pre` 的子节点（`<code>`）上取出围栏语言，如 `language-ts` → `ts`。 */
function getCodeLanguage(children: ReactNode): string {
  const node = Array.isArray(children) ? children[0] : children
  const className =
    node && typeof node === 'object' && 'props' in node
      ? (node as { props?: { className?: string } }).props?.className
      : undefined
  const match = /language-([\w+#-]+)/.exec(className ?? '')
  return match ? match[1] : ''
}

/**
 * 是否还留着一块未闭合的代码围栏。GFM 支持 ``` 与 ~~~ 两种围栏，
 * 只要末尾有一段没配对的开启行，就说明这块代码仍在写入中。
 */
function hasUnclosedFence(md: string): boolean {
  let openChar: string | null = null
  for (const line of md.split('\n')) {
    const match = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (!match) continue
    const char = match[1][0]
    if (openChar === null) openChar = char
    else if (char === openChar) openChar = null
  }
  return openChar !== null
}

/** 代码块头部右上角的复制按钮。 */
const CopyButton: FC<{ wrapperRef: React.RefObject<HTMLDivElement | null> }> = ({
  wrapperRef,
}) => {
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    const codeEl = wrapperRef.current?.querySelector('pre > code')
    const text = codeEl?.textContent ?? ''
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // clipboard API may be unavailable
    }
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label="复制代码"
      title="复制代码"
      className={cn(
        'flex h-5 w-5 items-center justify-center rounded',
        'text-muted-foreground transition-colors duration-fast ease-standard',
        'hover:bg-accent/60 hover:text-foreground'
      )}
    >
      {copied ? (
        <Check className="h-3.5 w-3.5 text-green-500" />
      ) : (
        <Copy className="h-3.5 w-3.5" />
      )}
    </button>
  )
}

/**
 * Component overrides for ReactMarkdown。
 * 静态排版交给 `prose-chat`（见 index.css），这里只补「需要结构或行为」的两处：
 * 代码块头部（语言标签 + 复制）与表格滚动容器。
 */
const markdownComponents: Components = {
  pre: ({ children }) => {
    const wrapperRef = useRef<HTMLDivElement | null>(null)
    const lang = getCodeLanguage(children)
    return (
      <div ref={wrapperRef} className="code-block">
        <div className="code-block__header">
          {/* 裸围栏（无语言）兜底为 text：提示词是建议不是保证，留一条空白标签
              会让人以为渲染坏了 */}
          <span className="code-block__lang">{lang || 'text'}</span>
          <CopyButton wrapperRef={wrapperRef} />
        </div>
        {/* 必须自己补回 <pre>：覆盖 `pre` 组件等于接管了默认渲染器，而 children
            只是内部的 <code> 元素。少了这层 <pre>，代码就成了 div 里的行内元素 ——
            换行折叠成空格、长行按词换行（整块代码挤成一长条），`pre` 的内边距与横向
            滚动失效，`pre code` 的「去掉行内 chip」规则也落空（整块代码反被套上
            行内 code 的底色与描边），复制按钮按 `pre > code` 取文本同样取不到。 */}
        <pre>{children}</pre>
      </div>
    )
  },
  table: ({ children }) => (
    <div className="table-scroll">
      <table>{children}</table>
    </div>
  ),
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ),
}

const MarkdownRendererBase: FC<MarkdownRendererProps> = ({
  content,
  className,
  streaming = false,
}) => {
  // 只有「流式写入中」且末尾确有未闭合围栏时才暂缓高亮；闭合后立即恢复。
  const deferHighlight = streaming && hasUnclosedFence(content)

  return (
    <div className={cn('prose-chat', className)}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={deferHighlight ? PLAIN_PLUGINS : HIGHLIGHT_PLUGINS}
        components={markdownComponents}
      >
        {content}
      </ReactMarkdown>
    </div>
  )
}

export const MarkdownRenderer = memo(MarkdownRendererBase)
export default MarkdownRenderer