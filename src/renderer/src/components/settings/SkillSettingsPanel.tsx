import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { ChevronDown, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { Button, Dropdown, Input, SectionLabel, Textarea, showToast } from '@/components/ui'
import type { DropdownItem } from '@/components/ui'
import { cn } from '@/utils/cn'
import { useSkillStore } from '@/stores/skillStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import type { SkillInfo, SkillScope } from '@shared/types'

// ──────────────────────────────────────────────────────────────────────────
// 技能管理面板
//
// 技能只存在本地（全局技能 ~/.nova/skills、局部技能 <项目根>/.nova/skills），
// 服务端不存储。本面板负责发现、启停、查看编辑、新建与删除，全部经技能 IPC
// （绕过项目沙箱 —— 全局技能在 home 下，不在项目根内）。
// ──────────────────────────────────────────────────────────────────────────

interface Selection {
  scope: SkillScope
  name: string
}

const SCOPE_LABEL: Record<SkillScope, string> = {
  global: '全局技能',
  local: '局部技能',
}

/** 启停键与 skillStore 保持一致：`scope:name`。 */
function keyOf(scope: SkillScope, name: string): string {
  return `${scope}:${name}`
}

function ScopeBadge({ scope }: { scope: SkillScope }): JSX.Element {
  return (
    <span
      className={cn(
        'shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium',
        scope === 'local'
          ? 'bg-foreground/10 text-foreground'
          : 'bg-muted text-muted-foreground'
      )}
    >
      {SCOPE_LABEL[scope]}
    </span>
  )
}

function Toggle({
  enabled,
  onToggle,
  label,
}: {
  enabled: boolean
  onToggle: () => void
  label: string
}): JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation()
        onToggle()
      }}
      className={cn(
        'relative h-5 w-9 shrink-0 rounded-full transition-colors duration-fast ease-standard',
        enabled ? 'bg-foreground' : 'bg-muted'
      )}
    >
      {/* 几何：轨道 w-9(36px)、圆点 w-4(16px)、两侧各留 2px（left-0.5），
          故行程 = 36-16-4 = 16px = translate-x-4。
          必须显式给 left —— button 默认 text-align:center，只设 top 时圆点的
          静态位置在轨道正中，旧代码再叠加位移就会「关闭偏右、开启冲出轨道」。 */}
      <span
        className={cn(
          'absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-card shadow-elevation-1 transition-transform duration-fast ease-standard',
          enabled ? 'translate-x-4' : 'translate-x-0'
        )}
      />
    </button>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <label className="flex flex-1 flex-col gap-1.5">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      {children}
    </label>
  )
}

export function SkillSettingsPanel(): JSX.Element {
  const projectPath = useWorkspaceStore((s) => s.projectPath)
  const skills = useSkillStore((s) => s.skills)
  const disabled = useSkillStore((s) => s.disabled)
  const scanning = useSkillStore((s) => s.scanning)

  const [selected, setSelected] = useState<Selection | null>(null)
  const [draft, setDraft] = useState('')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)

  const [showNew, setShowNew] = useState(false)
  const [newName, setNewName] = useState('')
  const [newDesc, setNewDesc] = useState('')
  const [newScope, setNewScope] = useState<SkillScope>('global')
  const [creating, setCreating] = useState(false)

  const currentProject = projectPath || null

  const groups = useMemo(
    () => [
      { scope: 'global' as const, items: skills.filter((s) => s.scope === 'global') },
      { scope: 'local' as const, items: skills.filter((s) => s.scope === 'local') },
    ],
    [skills]
  )

  // 选中的技能可能被删除/改名：扫描后失配就退回未选中，避免编辑一个不存在的目标。
  useEffect(() => {
    if (!selected) return
    if (!skills.some((s) => s.scope === selected.scope && s.name === selected.name)) {
      setSelected(null)
    }
  }, [skills, selected])

  // 载入选中技能的 SKILL.md 正文。
  useEffect(() => {
    if (!selected) {
      setDraft('')
      return
    }
    let alive = true
    setLoading(true)
    void useSkillStore
      .getState()
      .readSkill(selected.name, undefined, undefined, currentProject)
      .then((res) => {
        if (!alive) return
        setLoading(false)
        if (res.ok) setDraft(res.data ?? '')
        else showToast('error', res.error ?? '读取技能失败')
      })
    return () => {
      alive = false
    }
  }, [selected, currentProject])

  const selectedSkill: SkillInfo | null = useMemo(
    () =>
      selected
        ? skills.find((s) => s.scope === selected.scope && s.name === selected.name) ?? null
        : null,
    [skills, selected]
  )

  const handleRescan = async (): Promise<void> => {
    await useSkillStore.getState().scan(currentProject)
  }

  const handleToggle = (skill: SkillInfo): void => {
    useSkillStore.getState().toggleEnabled(skill.scope, skill.name)
  }

  const handleSave = async (): Promise<void> => {
    if (!selected) return
    setSaving(true)
    const res = await useSkillStore
      .getState()
      .saveSkill(selected.name, selected.scope, draft, currentProject)
    setSaving(false)
    showToast(res.ok ? 'success' : 'error', res.ok ? '技能已保存' : res.error ?? '保存失败')
  }

  const handleDelete = async (): Promise<void> => {
    if (!selected) return
    const ok = window.confirm(
      `确定删除技能「${selected.name}」？该操作会递归删除技能目录，无法撤销。`
    )
    if (!ok) return
    setDeleting(true)
    const res = await useSkillStore
      .getState()
      .deleteSkill(selected.name, selected.scope, currentProject)
    setDeleting(false)
    if (!res.ok) {
      showToast('error', res.error ?? '删除失败')
      return
    }
    showToast('success', '技能已删除')
    setSelected(null)
  }

  const handleCreate = async (): Promise<void> => {
    const name = newName.trim()
    if (!name) {
      showToast('error', '请填写技能名')
      return
    }
    setCreating(true)
    const res = await useSkillStore
      .getState()
      .createSkill(name, newDesc.trim(), newScope, currentProject)
    setCreating(false)
    if (!res.ok) {
      showToast('error', res.error ?? '创建失败')
      return
    }
    showToast('success', '技能已创建')
    setShowNew(false)
    setNewName('')
    setNewDesc('')
    setSelected({ scope: newScope, name })
  }

  const scopeItems: DropdownItem[] = [
    { label: '全局技能', active: newScope === 'global', onClick: () => setNewScope('global') },
    {
      label: projectPath ? '局部技能' : '局部技能（需先设置项目根目录）',
      active: newScope === 'local',
      onClick: () => setNewScope('local'),
    },
  ]

  const busy = saving || deleting

  return (
    <div className="flex min-w-0 flex-col">
      <header className="flex items-start justify-between gap-4 pb-5">
        <div className="min-w-0">
          <h3 className="text-[18px] font-semibold leading-6 text-foreground">技能</h3>
          <p className="mt-1 text-[12px] leading-4 text-muted-foreground">
            技能只保存在本机，随对话按需加载给模型，不会上传到服务端。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            leftIcon={<RefreshCw className="h-3.5 w-3.5" />}
            onClick={() => void handleRescan()}
            disabled={scanning}
          >
            {scanning ? '扫描中…' : '重新扫描'}
          </Button>
          <Button
            variant="primary"
            size="sm"
            // 设置页主按钮统一黑底，不用全站紫
            className="bg-foreground text-background focus-visible:ring-foreground/30"
            leftIcon={<Plus className="h-3.5 w-3.5" />}
            onClick={() => setShowNew((v) => !v)}
          >
            新建技能
          </Button>
        </div>
      </header>

      {showNew && (
        <section className="mb-5 rounded-xl bg-surface-sunken p-4">
          <SectionLabel>新建技能</SectionLabel>
          <div className="mt-3 flex items-end gap-3">
            <Field label="技能名">
              <Input
                variant="quiet"
                className="focus-visible:ring-foreground/25"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="my-skill-name"
                spellCheck={false}
              />
            </Field>
            <Field label="一句话描述（模型据此判断何时使用）">
              <Input
                variant="quiet"
                className="focus-visible:ring-foreground/25"
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
                placeholder="例如：生成规范的项目周报"
              />
            </Field>
            <div className="flex shrink-0 flex-col gap-1.5">
              <span className="text-[11px] text-muted-foreground">保存到</span>
              <Dropdown
                align="right"
                panelClassName="min-w-[220px]"
                trigger={
                  <span className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-input px-3 text-sm text-foreground">
                    {SCOPE_LABEL[newScope]}
                    <ChevronDown className="h-4 w-4 text-muted-foreground" />
                  </span>
                }
                items={scopeItems}
              />
            </div>
            <Button
              variant="primary"
              size="md"
              className="shrink-0 bg-foreground text-background focus-visible:ring-foreground/30"
              isLoading={creating}
              onClick={() => void handleCreate()}
            >
              创建
            </Button>
          </div>
          {!projectPath && newScope === 'local' && (
            <p className="mt-2 text-[12px] text-destructive">
              尚未设置项目根目录，无法创建局部技能。
            </p>
          )}
        </section>
      )}

      <div className="flex min-h-[280px] min-w-0 gap-6">
        {/* 左：技能列表（按档位分组） */}
        <div className="flex w-56 shrink-0 flex-col gap-4 overflow-y-auto">
          {skills.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-2 text-center">
              <span className="text-[13px] text-foreground">还没有技能</span>
              <span className="text-[12px] text-muted-foreground">
                {scanning ? '正在扫描…' : '「新建技能」或把技能放进 .nova/skills 后重新扫描'}
              </span>
            </div>
          ) : (
            groups.map((group) => (
              <div key={group.scope} className="flex flex-col gap-1.5">
                <SectionLabel>
                  {SCOPE_LABEL[group.scope]}（{group.items.length || '—'}）
                </SectionLabel>
                {group.items.length === 0 ? (
                  <span className="px-1 text-[12px] text-muted-foreground">
                    {group.scope === 'local' && !projectPath
                      ? '未设置项目根目录'
                      : '—'}
                  </span>
                ) : (
                  group.items.map((skill) => {
                    const active =
                      selected?.scope === skill.scope && selected?.name === skill.name
                    const enabled = !disabled.includes(keyOf(skill.scope, skill.name))
                    return (
                      <div
                        key={keyOf(skill.scope, skill.name)}
                        role="button"
                        tabIndex={0}
                        onClick={() => setSelected({ scope: skill.scope, name: skill.name })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            setSelected({ scope: skill.scope, name: skill.name })
                          }
                        }}
                        className={cn(
                          'flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 transition-colors duration-fast ease-standard',
                          active
                            ? 'bg-muted text-foreground'
                            : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                        )}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] font-medium">{skill.name}</div>
                          <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
                            {skill.description || '—'}
                          </div>
                        </div>
                        <Toggle
                          enabled={enabled}
                          label={`${enabled ? '停用' : '启用'}技能 ${skill.name}`}
                          onToggle={() => handleToggle(skill)}
                        />
                      </div>
                    )
                  })
                )}
              </div>
            ))
          )}
        </div>

        {/* 右：选中技能的正文编辑 */}
        <div className="flex min-w-0 flex-1 flex-col border-l border-border pl-6">
          {!selectedSkill ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-1.5 text-center">
              <span className="text-[13px] text-foreground">
                {skills.length === 0 ? '暂无技能可编辑' : '选择一个技能查看与编辑'}
              </span>
              <span className="text-[12px] text-muted-foreground">
                技能正文即 SKILL.md，编写后模型会在相关任务里按需加载。
              </span>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2">
                <span className="truncate text-[16px] font-semibold text-foreground">
                  {selectedSkill.name}
                </span>
                <ScopeBadge scope={selectedSkill.scope} />
                {disabled.includes(keyOf(selectedSkill.scope, selectedSkill.name)) && (
                  <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    已停用
                  </span>
                )}
              </div>
              <div className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
                {selectedSkill.dir || '—'}
              </div>

              <div className="mt-4 flex min-h-0 flex-1 flex-col">
                <SectionLabel>技能正文（SKILL.md）</SectionLabel>
                <Textarea
                  variant="quiet"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  disabled={loading}
                  spellCheck={false}
                  placeholder={loading ? '正在读取…' : ''}
                  className="mt-2 max-h-[300px] min-h-[220px] flex-1 overflow-auto font-mono text-[12px] leading-5 focus-visible:ring-foreground/25"
                />
              </div>

              <div className="mt-4 flex items-center justify-between gap-4">
                <span className="min-w-0 truncate text-[11px] text-muted-foreground">
                  保存后立即生效，下一条消息即可使用最新正文。
                </span>
                <div className="flex shrink-0 items-center gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    leftIcon={<Trash2 className="h-3.5 w-3.5" />}
                    onClick={() => void handleDelete()}
                    disabled={busy}
                    className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  >
                    删除
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    className="bg-foreground text-background focus-visible:ring-foreground/30"
                    isLoading={saving}
                    onClick={() => void handleSave()}
                    disabled={loading || busy}
                  >
                    保存
                  </Button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}