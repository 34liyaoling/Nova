import { useEffect, useMemo, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { resetModelParams, updateModelParams } from '@/services/models'
import { ApiRequestError } from '@/services/api'
import { Button, Input, showToast } from '@/components/ui'
import type { DropdownItem } from '@/components/ui'
import { cn } from '@/utils/cn'
import {
  SettingsActionBar,
  SettingsCard,
  SettingsPage,
  SettingsRow,
  SettingsSelect
} from './SettingsPrimitives'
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

/** 数值输入：白底 + 描边，与卡片底色同源；右对齐 + 等宽数字，方便纵向比对。 */
function NumField({
  value,
  onValueChange,
  mode,
  ariaLabel
}: {
  value: string
  onValueChange: (v: string) => void
  mode: 'decimal' | 'numeric'
  ariaLabel: string
}) {
  return (
    <Input
      variant="default"
      inputMode={mode}
      autoComplete="off"
      spellCheck={false}
      aria-label={ariaLabel}
      className="h-8 w-[108px] rounded-md border-border bg-card px-2.5 text-right font-mono text-[12px] tabular-nums focus-visible:ring-foreground/20"
      placeholder="默认"
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
    />
  )
}

/** 档位选择：小胶囊。选中 = 墨色实底，未选 = 悬停才浮出浅灰（设置页不用彩色）。 */
function PresetButtons({
  options,
  value,
  onPick
}: {
  options: number[]
  value: string
  onPick: (n: number) => void
}) {
  if (options.length === 0) return null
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
              'rounded-md px-1.5 py-1 font-mono text-[11px] tabular-nums',
              'transition-colors duration-fast ease-standard',
              active
                ? 'bg-foreground text-background'
                : 'text-muted-foreground hover:bg-muted hover:text-foreground'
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
  const modelsError = useWorkspaceStore((s) => s.modelsError)
  const loadModels = useWorkspaceStore((s) => s.loadModels)
  const currentModelId = useWorkspaceStore((s) => s.selectedModel)
  const replaceModel = useWorkspaceStore((s) => s.replaceModel)

  const [selectedId, setSelectedId] = useState('')
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [resetting, setResetting] = useState(false)

  // 列表为空就补拉一次：模型通常在登录后加载，但那次请求可能失败（断网 / 后端未起），
  // 打开设置是用户最可能来「找模型」的时刻，这里给一次自愈机会，也算页面的重试兜底。
  useEffect(() => {
    if (models.length === 0 && !isLoadingModels && !modelsError) void loadModels()
    // 只在挂载时判断一次：之后的重试交给页面上的按钮，避免每次重渲染都打后端。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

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
      <SettingsPage eyebrow="偏好设置" title="模型与参数" description="按模型保存；留空即回退默认值。">
        <SettingsCard title="可用模型">
          <div className="flex flex-col items-center gap-2 px-5 py-12 text-center">
            <span className="text-[13px] font-medium text-foreground">
              {isLoadingModels ? '正在加载模型…' : modelsError ? '模型列表没能加载' : '当前账号没有可用模型'}
            </span>
            <span className="max-w-[42ch] text-[11.5px] leading-relaxed text-muted-foreground">
              {isLoadingModels
                ? '稍等片刻。'
                : modelsError ?? '模型由服务端下发，确认账号已开通权限。'}
            </span>
            {!isLoadingModels ? (
              <Button
                size="sm"
                variant="outline"
                className="mt-1"
                onClick={() => void loadModels()}
                leftIcon={<RotateCcw className="h-3.5 w-3.5" />}
              >
                重新加载
              </Button>
            ) : null}
          </div>
        </SettingsCard>
      </SettingsPage>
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
    <SettingsPage
      eyebrow="偏好设置"
      title="模型与参数"
      description="按模型保存；留空即回退默认值。"
    >
      <SettingsCard title="当前模型">
        <SettingsRow
          label="使用哪个模型"
          hint={
            <>
              <span className="font-mono uppercase tracking-wide">{model.provider}</span>
              {' · '}
              上下文窗口{' '}
              <span className="font-mono tabular-nums">{fmtInt(model.context_window)}</span>
              {' · '}
              最大输出 <span className="font-mono tabular-nums">{fmtInt(model.max_output_tokens)}</span>
              {model.overridden ? ' · 参数已自定义' : ''}
            </>
          }
        >
          <SettingsSelect
            value={model.display_name ?? model.name}
            items={modelItems}
            className="min-w-[176px]"
          />
        </SettingsRow>
      </SettingsCard>

      <SettingsCard title="采样参数">
        <SettingsRow
          label="采样温度"
          hint={
            <>
              0 ~ 2，越大回答越随机。
              {model.defaults.temperature != null
                ? ` 默认 ${model.defaults.temperature}。`
                : ''}
            </>
          }
        >
          <NumField
            mode="decimal"
            ariaLabel="采样温度"
            value={draft.temperature}
            onValueChange={setField('temperature')}
          />
        </SettingsRow>
        <SettingsRow
          label="核采样"
          hint={
            <>
              0 ~ 1，越小越聚焦高频词。
              {model.defaults.top_p != null ? ` 默认 ${model.defaults.top_p}。` : ''}
            </>
          }
        >
          <NumField
            mode="decimal"
            ariaLabel="核采样"
            value={draft.top_p}
            onValueChange={setField('top_p')}
          />
        </SettingsRow>
      </SettingsCard>

      <SettingsCard
        title="上下文容量"
        description="输入预算与最大输出共用一个窗口。"
      >
        <SettingsRow
          label="输入预算"
          hint={
            <>
              最多可送入的 token 数，上限{' '}
              <span className="font-mono tabular-nums">{fmtInt(inHintCap)}</span>
            </>
          }
        >
          <NumField
            mode="numeric"
            ariaLabel="输入预算"
            value={draft.max_context_tokens}
            onValueChange={setField('max_context_tokens')}
          />
          <PresetButtons
            options={inputPresets}
            value={draft.max_context_tokens}
            onPick={(n) => setField('max_context_tokens')(String(n))}
          />
        </SettingsRow>
        <SettingsRow
          label="最大输出"
          hint={
            <>
              单次回答最多生成多少 token，上限{' '}
              <span className="font-mono tabular-nums">{fmtInt(outHintCap)}</span>
            </>
          }
        >
          <NumField
            mode="numeric"
            ariaLabel="最大输出"
            value={draft.max_tokens}
            onValueChange={setField('max_tokens')}
          />
          <PresetButtons
            options={outputPresets}
            value={draft.max_tokens}
            onPick={(n) => setField('max_tokens')(String(n))}
          />
        </SettingsRow>
      </SettingsCard>

      {error ? (
        <div
          role="alert"
          className="rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-2.5 text-[12px] leading-5 text-destructive"
        >
          {error}
        </div>
      ) : null}

      <SettingsActionBar hint="清空某项即恢复该项默认 · 仅作用于当前账号">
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
      </SettingsActionBar>
    </SettingsPage>
  )
}