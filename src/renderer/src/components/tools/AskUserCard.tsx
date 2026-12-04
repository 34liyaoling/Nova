import { useCallback, useEffect, useMemo, useState, type FC } from 'react'
import { ArrowRight, Check, PenLine, SkipForward } from 'lucide-react'
import { Button, showToast } from '@/components/ui'
import { useChatStore, useRunSelector } from '@/stores/chatStore'
import { cn } from '@/utils/cn'

export interface AskUserCardProps {
  conversationId: number
}

interface AskOption {
  label: string
  description?: string
}

interface AskQuestion {
  /** 回注给模型的键：优先用 header（模型写的就是它），没有才退回序号。 */
  key: string
  header: string
  question: string
  kind: 'blocking' | 'preference'
  multiSelect: boolean
  options: AskOption[]
}

/** 与工具 schema 的 maxItems 一致；模型超量也不要信它。 */
const MAX_QUESTIONS = 4
const MAX_OPTIONS = 4

/**
 * 把模型给的 `questions` 收成可信形状。
 *
 * <p>模型可能给超量、缺字段、把选项写成裸字符串。这里一律兜住——卡片宁可比模型
 * 设想的简陋，也不能因为一个畸形字段整块渲染不出来：那样用户永远答不了，回合就
 * 卡在那条挂起的 Promise 上直到超时。</p>
 */
function normalizeQuestions(raw: unknown): AskQuestion[] {
  if (!Array.isArray(raw)) return []
  const out: AskQuestion[] = []
  raw.slice(0, MAX_QUESTIONS).forEach((item, i) => {
    if (!item || typeof item !== 'object') return
    const r = item as Record<string, unknown>
    const question = typeof r.question === 'string' ? r.question.trim() : ''
    if (!question) return
    const header = typeof r.header === 'string' ? r.header.trim() : ''
    const options: AskOption[] = []
    if (Array.isArray(r.options)) {
      for (const o of r.options.slice(0, MAX_OPTIONS)) {
        if (typeof o === 'string') {
          if (o.trim()) options.push({ label: o.trim() })
          continue
        }
        if (!o || typeof o !== 'object') continue
        const oo = o as Record<string, unknown>
        const label = typeof oo.label === 'string' ? oo.label.trim() : ''
        if (!label) continue
        const description = typeof oo.description === 'string' ? oo.description.trim() : ''
        options.push({ label, ...(description ? { description } : {}) })
      }
    }
    out.push({
      key: header || `q${i + 1}`,
      header: header || `问题 ${i + 1}`,
      question,
      kind: r.kind === 'blocking' ? 'blocking' : 'preference',
      multiSelect: r.multiSelect === true,
      options
    })
  })
  return out
}

/**
 * 向用户提问的浮层卡片（`ask_user` 挂起时显示）。
 *
 * <p><b>与审批卡刻意不同：</b>审批是「准不准我动手」，这张是「我该按哪个来」。用户对
 * 审批弹窗已有「点掉它」的条件反射，所以这里不用红色、不标风险徽章、不设倒计时，
 * 图标用笔而非盾。混在一起读，用户会无意识拒绝一次提问——而拒绝提问的语义是
 * 「你别问了」，功能直接被掐死。</p>
 */
export const AskUserCard: FC<AskUserCardProps> = ({ conversationId }) => {
  // 只订 pendingAsk：提问对象本身在整个提问周期内引用不变。
  const pending = useRunSelector(conversationId, (run) => run.pendingAsk)
  const answerAsk = useChatStore((s) => s.answerAsk)
  const dismissAsk = useChatStore((s) => s.dismissAsk)

  const questions = useMemo(
    () => (pending ? normalizeQuestions(pending.questions) : []),
    [pending]
  )

  const [index, setIndex] = useState(0)
  const [picks, setPicks] = useState<Record<string, string | string[]>>({})
  const [customOpen, setCustomOpen] = useState<Record<string, boolean>>({})
  const [customText, setCustomText] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)

  // 换了一次新提问就清空上一份作答痕迹，否则会带着上次的选择开新卡。
  const pendingId = pending?.id
  useEffect(() => {
    setIndex(0)
    setPicks({})
    setCustomOpen({})
    setCustomText({})
    setSubmitting(false)
  }, [pendingId])

  const current = questions[index]
  const total = questions.length
  // 「跳过」只给偏好型：blocking 型跳过等于允许模型瞎猜，那边只能走「停止本轮」。
  const canSkip = total > 0 && questions.every((q) => q.kind === 'preference')

  const select = useCallback(
    (opt: AskOption) => {
      if (!current) return
      setPicks((prev) => {
        if (!current.multiSelect) return { ...prev, [current.key]: opt.label }
        const prevVal = prev[current.key]
        const list = Array.isArray(prevVal) ? [...prevVal] : prevVal ? [prevVal] : []
        const at = list.indexOf(opt.label)
        if (at >= 0) list.splice(at, 1)
        else list.push(opt.label)
        return { ...prev, [current.key]: list }
      })
      // 单选且不是最后一题：自动前进，省一次点击。多选不前进，否则没法连选。
      if (!current.multiSelect && index < total - 1) setIndex(index + 1)
    },
    [current, index, total]
  )

  const handleSkip = useCallback(() => {
    if (!pending) return
    dismissAsk(conversationId, pending.id)
  }, [pending, dismissAsk, conversationId])

  const submit = useCallback(() => {
    if (!pending || submitting) return
    const answers: Record<string, string | string[]> = {}
    for (const q of questions) {
      const text = customText[q.key]?.trim() ?? ''
      const value = text || picks[q.key]
      if (value === undefined) continue
      if (Array.isArray(value) && value.length === 0) continue
      answers[q.key] = value
    }
    // 一题都没答：当跳过处理。提交空回答会让模型以为用户看过了却什么都没选。
    if (Object.keys(answers).length === 0) {
      handleSkip()
      return
    }
    setSubmitting(true)
    const ok = answerAsk(conversationId, pending.id, answers)
    if (!ok) {
      setSubmitting(false)
      showToast('warning', '本轮已结束，你的选择没有生效')
    }
  }, [pending, submitting, questions, picks, customText, answerAsk, conversationId, handleSkip])

  // 数字键直选：桌面端用户不一定会去点鼠标。输入框/文本域里不劫持，否则打不出数字。
  useEffect(() => {
    if (!pending || !current) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const el = e.target as HTMLElement | null
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) {
        return
      }
      const n = Number(e.key)
      if (!Number.isInteger(n) || n < 1 || n > current.options.length) return
      e.preventDefault()
      select(current.options[n - 1])
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pending, current, select])

  if (!pending || !current) return null

  const picked = picks[current.key]
  const pickedList = Array.isArray(picked) ? picked : picked ? [picked] : []
  const isLast = index === total - 1
  const customActive = (customText[current.key] ?? '').trim().length > 0

  return (
    <div className="rounded-xl border border-border bg-card p-4 shadow-elevation-2">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
          <PenLine className="h-3 w-3" />
        </span>
        <p className="min-w-0 flex-1 text-sm font-medium leading-relaxed text-foreground">
          {current.question}
        </p>
        {/* 题号贴问题右侧：多题时才显示，单题写 1/1 是噪声。 */}
        {total > 1 ? (
          <span className="mt-0.5 shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
            {index + 1}/{total}
          </span>
        ) : null}
      </div>

      <div className="mt-3 space-y-1.5">
        {current.options.map((opt, i) => {
          const active = pickedList.includes(opt.label)
          return (
            <button
              key={`${current.key}-${opt.label}`}
              type="button"
              onClick={() => select(opt)}
              className={cn(
                'flex w-full items-start gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors duration-fast ease-standard',
                active
                  ? 'border-primary/60 bg-primary/10'
                  : 'border-border/70 bg-surface-sunken hover:border-border hover:bg-accent/60'
              )}
            >
              <span
                className={cn(
                  'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border font-mono text-[10px]',
                  active
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-border text-muted-foreground'
                )}
              >
                {active ? <Check className="h-3 w-3" /> : i + 1}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm text-foreground">{opt.label}</span>
                {opt.description ? (
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {opt.description}
                  </span>
                ) : null}
              </span>
            </button>
          )
        })}

        {/* 自定义补充与普通选项平级：藏在角落里没人用。 */}
        {customOpen[current.key] ? (
          <div className="rounded-lg border border-border/70 bg-surface-sunken px-3 py-2">
            <textarea
              autoFocus
              rows={2}
              value={customText[current.key] ?? ''}
              onChange={(e) =>
                setCustomText((p) => ({ ...p, [current.key]: e.target.value }))
              }
              placeholder="直接说你的想法…"
              className="w-full resize-none bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
            />
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setCustomOpen((p) => ({ ...p, [current.key]: true }))}
            className="flex w-full items-center gap-2.5 rounded-lg border border-dashed border-border/70 px-3 py-2 text-left text-sm text-muted-foreground transition-colors duration-fast ease-standard hover:bg-accent/60"
          >
            <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded border border-border font-mono text-[10px]">
              {current.options.length + 1}
            </span>
            自定义补充…
          </button>
        )}
      </div>

      <div className="mt-3 flex items-center gap-2">
        {total > 1 && index > 0 ? (
          <Button variant="ghost" size="sm" onClick={() => setIndex(index - 1)}>
            上一题
          </Button>
        ) : null}
        <span className="flex-1" />
        {canSkip ? (
          <Button
            variant="outline"
            size="sm"
            disabled={submitting}
            leftIcon={<SkipForward className="h-3.5 w-3.5" />}
            onClick={handleSkip}
          >
            跳过
          </Button>
        ) : null}
        {isLast ? (
          <Button
            variant="primary"
            size="sm"
            isLoading={submitting}
            disabled={submitting}
            leftIcon={<Check className="h-3.5 w-3.5" />}
            onClick={submit}
          >
            就这么办
          </Button>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={pickedList.length === 0 && !customActive}
            rightIcon={<ArrowRight className="h-3.5 w-3.5" />}
            onClick={() => setIndex(index + 1)}
          >
            下一题
          </Button>
        )}
      </div>
    </div>
  )
}

export default AskUserCard
