import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { ChevronDown, RotateCcw } from 'lucide-react'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { resetModelParams, updateModelParams } from '@/services/models'
import { ApiRequestError } from '@/services/api'
import { Button, Dropdown, Input, SectionLabel, showToast } from '@/components/ui'
import type { DropdownItem } from '@/components/ui'
import { cn } from '@/utils/cn'
import type { ModelInfo, ModelParams } from '@shared/types'

// ──────────────────────────────────────────────────────────────────────────
// 表单草稿：全部以字符串保存，空串即「该项没有覆盖 → 保存时提交 null，回退默认」
// ──────────────────────────────────────────────────────────────────────────

type FieldKey = 'temperature' | 'top_p' | 'max_tokens' | 'max_context_tokens'
type Draft = Record<FieldKey, string>

const EMPTY_DRAFT: Draft = {
  temperature: '',
  top_p: '',
  max_tokens: '',
  max_context_tokens: ''
}

/** 服务端保留的最小输入 token（与 llm_Server 的 model.capacity.min-input-tokens 对齐）。 */
const MIN_INPUT_TOKENS = 2048

/** 容量参数的常用档位（展示前再按动态上限过滤）。 */
const OUTPUT_PRESETS = [4096, 16384, 32768, 131072]
const INPUT_PRESETS = [32768, 131072, 262144, 524288]

/** 数值 → 输入框文本；null / undefined 一律留空。 */
function toStr(v: number | null | undefined): string {
  return v === null || v === undefined ? '' : String(v)
}

/** 大额数值的千分位展示：无值或非正数一律「—」，绝不用 0 顶替。 */
function fmtInt(v: number | null | undefined): string {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v.toLocaleString('en-US') : '—'
}

/** 档位的紧凑写法：4096 → 4k、131072 → 128k。 */
function fmtCompact(n: number): string {
  if (n >= 1024 * 1024 && n % (1024 * 1024) === 0) return `${n / (1024 * 1024)}M`
  if (n >= 1024) return `${Math.round(n / 1024)}k`
  return String(n)
}

/** 输入框文本 → 整数；空串或非整数返回 null。 */
function parseOptionalInt(v: string): number | null {
  const t = v.trim()
  if (t === '') return null
  const n = Number(t)
  return Number.isInteger(n) ? n : null
}

/**
 * 把草稿整理成 PUT 载荷：
 * - 空串 → 提交 null（显式清空该项覆盖、回退默认），与输入框 placeholder「默认」一致；
 * - 有值 → 先做绝对范围校验，再按「输入预算 + 生效输出 ≤ 窗口」做联合校验。
 * 联合口径与后端 saveParams 的收敛规则一致：输出留空时取模型默认输出，输入留空时其默认值就是窗口 − 生效输出。
 */
function buildPayload(
  draft: Draft,
  model: ModelInfo
): { ok: true; payload: ModelParams } | { ok: false; error: string } {
  const window = model.context_window
  const payload: ModelParams = {}

  const temperature = draft.temperature.trim()
  if (temperature !== '') {
    const n = Number(temperature)
    if (!Number.isFinite(n)) return { ok: false, error: '「采样温度」需要填数字' }
    if (n < 0 || n > 2) return { ok: false, error: '「采样温度」范围是 0 ~ 2' }
    payload.temperature = n
  } else {
    payload.temperature = null
  }

  const topP = draft.top_p.trim()
  if (topP !== '') {
    const n = Number(topP)
    if (!Number.isFinite(n)) return { ok: false, error: '「核采样」需要填数字' }
    if (n <= 0 || n > 1) return { ok: false, error: '「核采样」范围是 0 ~ 1（不含 0）' }
    payload.top_p = n
  } else {
    payload.top_p = null
  }

  const outCap = Math.min(model.max_output_tokens, window - MIN_INPUT_TOKENS)
  const outRaw = draft.max_tokens.trim()
  let out: number | null = null
  if (outRaw !== '') {
    const n = Number(outRaw)
    if (!Number.isInteger(n)) return { ok: false, error: '「最大输出」需要是整数' }
    if (n < 1 || n > outCap) return { ok: false, error: `「最大输出」范围是 1 ~ ${fmtInt(outCap)}` }
    out = n
    payload.max_tokens = n
  } else {
    payload.max_tokens = null
  }

  const inRaw = draft.max_context_tokens.trim()
  let inn: number | null = null
  if (inRaw !== '') {
    const n = Number(inRaw)
    if (!Number.isInteger(n)) return { ok: false, error: '「输入预算」需要是整数' }
    if (n < MIN_INPUT_TOKENS || n > window - 1) {
      return { ok: false, error: `「输入预算」范围是 ${fmtInt(MIN_INPUT_TOKENS)} ~ ${fmtInt(window - 1)}` }
    }
    inn = n
    payload.max_context_tokens = n
  } else {
    payload.max_context_tokens = null
  }

  // 输入预算与最大输出共用一个模型窗口；留空的输入预算默认就是「窗口 − 生效输出」，天然不冲突
  const effectiveOut = out ?? model.default_output
  const effectiveIn = inn ?? window - effectiveOut
  if (effectiveIn + effectiveOut > window) {
    return {
      ok: false,
      error: `输入预算（${fmtInt(effectiveIn)}）与最大输出（${fmtInt(effectiveOut)}）之和不能超过上下文窗口 ${fmtInt(window)}`
    }
  }

  return { ok: true, payload }
}

/**
 * 一行一个参数：左侧是参数名 + 取值约束说明，右侧是控件。
 * 每行自成一个浅色圆角块，靠色差与间隙成组，不用分隔线。
 */
function ParamRow({
  label,
  hint,
  children
}: {
  label: string
  hint: ReactNode
  children: ReactNode
}) {
  return (
    <div className="flex items-center justify-between gap-6 rounded-xl bg-surface-sunken px-4 py-3">
      <div className="min-w-0">
        <div className="text-[13px] leading-5 text-foreground">{label}</div>
        <div className="mt-0.5 text-[12px] leading-4 text-muted-foreground">{hint}</div>
      </div>
      <div className="flex shrink-0 items-center gap-3">{children}</div>
    </div>
  )
}

/** 数值输入：白底 + 描边，务必与所在的浅灰行块拉开色差，否则读数读不出来。 */
function NumField({
  value,
  onValueChange,
  mode
}: {
  value: string
  onValueChange: (v: string) => void
  mode: 'decimal' | 'numeric'
}) {
  return (
    <Input
      variant="default"
      inputMode={mode}
      autoComplete="off"
      spellCheck={false}
      className="h-9 w-[168px] rounded-lg bg-card px-3 text-right font-mono text-[13px] tabular-nums focus-visible:ring-foreground/25"
      placeholder="默认"
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
    />
  )
}

/** 档位选择：纯文字按钮，不填色、不加边框，选中靠加粗黑字表达（设置页不用紫）。 */
function PresetButtons({
  options,
  value,
  onPick
}: {
  options: number[]
  value: string
  onPick: (n: number) => void
}) {
  return (
    <div className="flex shrink-0 items-center gap-1">
      {options.map((n) => {
        const active = value === String(n)
        return (
          <button
            key={n}
            type="button"
            aria-pressed={active}
            aria-label={`设为 ${fmtInt(n)}`}
            onClick={() => onPick(n)}
            className={cn(
              'rounded-md px-2 py-1 font-mono text-[12px] tabular-nums',
              'transition-colors duration-fast ease-standard',
              active
                ? 'font-semibold text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            {fmtCompact(n)}
          </button>
        )
      })}
    </div>
  )
}

/**
 * 模型设置内容区 —— 单栏：顶部用下拉切换模型，下方是参数表单。
 * 表单用生效值预填；留空即提交 null（回退默认），因此「清空某字段」等价于「恢复该参数的默认」。
 */
export function ModelSettingsPanel() {
  const models = useWorkspaceStore((s) => s.models)
  const isLoadingModels = useWorkspaceStore((s) => s.isLoadingModels)
  const currentModelId = useWorkspaceStore((s) => s.selectedModel)
  const replaceModel = useWorkspaceStore((s) => s.replaceModel)

  const [selectedId, setSelectedId] = useState('')
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [resetting, setResetting] = useState(false)

  // 首次进入优先落在「当前对话所用模型」上，之后保持用户自己的选择。
  useEffect(() => {
    if (models.length === 0) return
    setSelectedId((prev) => {
      if (prev && models.some((m) => m.id === prev)) return prev
      return models.some((m) => m.id === currentModelId) ? currentModelId : models[0].id
    })
  }, [models, currentModelId])

  const model = useMemo(
    () => models.find((m) => m.id === selectedId) ?? null,
    [models, selectedId]
  )

  // 切换模型、或保存后条目被刷新（联合收敛后的实际值）时，用生效值重填表单。
  useEffect(() => {
    if (!model) {
      setDraft(EMPTY_DRAFT)
      setError(null)
      return
    }
    setDraft({
      temperature: toStr(model.params.temperature),
      top_p: toStr(model.params.top_p),
      max_tokens: toStr(model.params.max_tokens),
      max_context_tokens: toStr(model.params.max_context_tokens)
    })
    setError(null)
  }, [model])

  const setField = (key: FieldKey) => (value: string) => {
    setDraft((prev) => ({ ...prev, [key]: value }))
  }

  const handleSave = async () => {
    if (!model) return
    const result = buildPayload(draft, model)
    if (!result.ok) {
      setError(result.error)
      return
    }
    setSaving(true)
    setError(null)
    try {
      const updated = await updateModelParams(model.id, result.payload)
      replaceModel(updated)
      showToast('success', '模型参数已保存')
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : '保存失败，请稍后重试')
    } finally {
      setSaving(false)
    }
  }

  const handleReset = async () => {
    if (!model) return
    setResetting(true)
    setError(null)
    try {
      const updated = await resetModelParams(model.id)
      replaceModel(updated)
      showToast('success', '已恢复默认参数')
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : '恢复默认失败，请稍后重试')
    } finally {
      setResetting(false)
    }
  }

  if (models.length === 0) {
    return (
      <div className="flex min-h-[360px] flex-col items-center justify-center gap-1.5 text-center">
        <span className="text-[13px] text-foreground">暂无可用模型</span>
        <span className="text-[12px] text-muted-foreground">
          {isLoadingModels ? '正在加载…' : '登录后可配置每个模型的参数'}
        </span>
      </div>
    )
  }

  if (!model) return null

  const busy = saving || resetting
  const window = model.context_window
  // 动态上限：与后端联合校验口径一致（输入 + 生效输出 ≤ 窗口）
  const draftOut = parseOptionalInt(draft.max_tokens)
  const draftIn = parseOptionalInt(draft.max_context_tokens)
  const effectiveOut = draftOut ?? model.default_output
  const outHintCap = Math.min(model.max_output_tokens, window - (draftIn ?? 0))
  const inHintCap = Math.max(MIN_INPUT_TOKENS, window - effectiveOut)
  const outputPresets = OUTPUT_PRESETS.filter((n) => n <= outHintCap)
  const inputPresets = INPUT_PRESETS.filter((n) => n <= inHintCap)

  const modelItems: DropdownItem[] = models.map((m) => ({
    label: m.display_name ?? m.name,
    active: m.id === selectedId,
    onClick: () => setSelectedId(m.id)
  }))

  return (
    <div className="flex min-w-0 flex-col">
      <header className="pb-6">
        <Dropdown
          align="left"
          panelClassName="min-w-[220px]"
          trigger={
            <span className="inline-flex items-center gap-1.5 text-[18px] font-semibold leading-6 text-foreground">
              <span className="truncate">{model.display_name ?? model.name}</span>
              <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
            </span>
          }
          items={modelItems}
        />
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-muted-foreground">
          <span className="font-mono uppercase tracking-wide">{model.provider}</span>
          <span aria-hidden="true" className="text-muted-foreground/40">
            ·
          </span>
          <span>
            上下文窗口{' '}
            <span className="font-mono tabular-nums text-foreground/70">
              {fmtInt(model.context_window)}
            </span>
          </span>
          {model.overridden && (
            <>
              <span aria-hidden="true" className="text-muted-foreground/40">
                ·
              </span>
              <span className="font-medium text-foreground">已自定义</span>
            </>
          )}
        </div>
      </header>

      <div className="min-w-0 flex-1">
        <section>
          <SectionLabel>采样参数</SectionLabel>
          <div className="mt-3 flex flex-col gap-2">
            <ParamRow label="采样温度" hint="0 ~ 2，越大回答越随机">
              <NumField
                mode="decimal"
                value={draft.temperature}
                onValueChange={setField('temperature')}
              />
            </ParamRow>
            <ParamRow label="核采样" hint="0 ~ 1，越小越聚焦高频词">
              <NumField mode="decimal" value={draft.top_p} onValueChange={setField('top_p')} />
            </ParamRow>
          </div>
        </section>

        <section className="mt-7">
          <SectionLabel>上下文容量</SectionLabel>
          <div className="mt-3 flex flex-col gap-2">
            <ParamRow
              label="输入预算"
              hint={
                <>
                  上限 <span className="font-mono tabular-nums">{fmtInt(inHintCap)}</span>
                </>
              }
            >
              <NumField
                mode="numeric"
                value={draft.max_context_tokens}
                onValueChange={setField('max_context_tokens')}
              />
              <PresetButtons
                options={inputPresets}
                value={draft.max_context_tokens}
                onPick={(n) => setField('max_context_tokens')(String(n))}
              />
            </ParamRow>
            <ParamRow
              label="最大输出"
              hint={
                <>
                  上限 <span className="font-mono tabular-nums">{fmtInt(outHintCap)}</span>
                </>
              }
            >
              <NumField
                mode="numeric"
                value={draft.max_tokens}
                onValueChange={setField('max_tokens')}
              />
              <PresetButtons
                options={outputPresets}
                value={draft.max_tokens}
                onPick={(n) => setField('max_tokens')(String(n))}
              />
            </ParamRow>
          </div>
        </section>

        {error && (
          <div
            role="alert"
            className="mt-4 rounded-xl bg-destructive/10 px-4 py-2.5 text-[12px] leading-5 text-destructive"
          >
            {error}
          </div>
        )}
      </div>

      {/* 动作条：不加分隔线，靠上方留白与内容分开 */}
      <div className="mt-7 flex items-center justify-between gap-4">
        <span className="min-w-0 truncate text-[11px] text-muted-foreground">
          清空某项即恢复该项默认 · 仅作用于当前账号
        </span>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={handleReset}
            disabled={!model.overridden || busy}
            leftIcon={<RotateCcw className="h-3.5 w-3.5" />}
          >
            恢复默认
          </Button>
          <Button
            variant="primary"
            size="sm"
            className="bg-foreground text-background focus-visible:ring-foreground/30"
            onClick={handleSave}
            isLoading={saving}
            disabled={resetting}
          >
            保存
          </Button>
        </div>
      </div>
    </div>
  )
}