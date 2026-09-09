import { memo, useRef, useState, type FC, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { Check, Copy } from 'lucide-react'
import { cn } from '@/utils/cn'

export interface MarkdownRendererProps {
  content: string
  className?: string
}

/** A copy-to-clipboard button positioned over a fenced code block. */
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
      className={cn(
        'absolute right-2 top-2 z-10 rounded-md p-1.5',
        'bg-background/80 text-muted-foreground hover:text-foreground',
        'opacity-0 transition-opacity group-hover:opacity-100'
      )}
      aria-label="复制代码"
    >
      {copied ? (
        <Check className="h-3.5 w-3.5 text-green-500" />
      ) : (
        <Copy className="h-3.5 w-3.5" />
      )}
    </button>
  )
}

/** Component overrides for ReactMarkdown. */
const markdownComponents: Components = {
  pre: ({ children }) => {
    const wrapperRef = useRef<HTMLDivElement | null>(null)
    return (
      <div ref={wrapperRef} className="group relative my-3">
        <CopyButton wrapperRef={wrapperRef} />
        {children}
      </div>
    )
  },
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-accent-foreground underline underline-offset-2 hover:opacity-80"
    >
      {children}
    </a>
  ),
}

const MarkdownRendererBase: FC<MarkdownRendererProps> = ({ content, className }) => {
  return (
    <div className={cn('prose-chat', className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeHighlight]}
        components={markdownComponents}
      >
        {content}
      </ReactMarkdown>
    </div>
  )
}

export const MarkdownRenderer = memo(MarkdownRendererBase)
export default MarkdownRenderer
