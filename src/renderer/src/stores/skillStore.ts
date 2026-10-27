import { create } from 'zustand'
import { STORAGE_KEYS } from '@/utils/constants'
import type { SkillInfo, SkillMeta, SkillOpResult, SkillScope } from '@shared/types'

/**
 * 技能启停键：`scope:name`。
 * 全局技能与局部技能可能同名，用 scope 前缀让两者的启停互不影响。
 */
function keyOf(scope: SkillScope, name: string): string {
  return `${scope}:${name}`
}

/** 历史启停键用了旧档位名 user/project；读取时迁移为 global/local，避免旧数据失效。 */
function migrateLegacyKey(key: string): string {
  if (key.startsWith('user:')) return `global:${key.slice('user:'.length)}`
  if (key.startsWith('project:')) return `local:${key.slice('project:'.length)}`
  return key
}

/** 从 localStorage 读启停黑名单；解析失败一律当空，绝不因脏数据卡住启动。 */
function loadDisabled(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.DISABLED_SKILLS)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const rawKeys = parsed.filter((v): v is string => typeof v === 'string')
    const keys = rawKeys.map(migrateLegacyKey)
    if (keys.some((k, i) => k !== rawKeys[i])) persistDisabled(keys)
    return keys
  } catch {
    return []
  }
}

function persistDisabled(disabled: string[]): void {
  try {
    localStorage.setItem(STORAGE_KEYS.DISABLED_SKILLS, JSON.stringify(disabled))
  } catch {
    // 存储不可用时静默降级：启停仅在本次会话内有效。
  }
}

export interface SkillState {
  /** 扫描结果（局部覆盖全局，已去重）。 */
  skills: SkillInfo[]
  /** 停用技能的键集合（`scope:name`）。 */
  disabled: string[]
  scanning: boolean
  /** 最近一次扫描的错误（无则 null）。 */
  error: string | null

  /** 扫描全局 + 局部技能目录；不上报后端，仅本地发现。 */
  scan: (projectPath?: string | null, userId?: number | null) => Promise<void>
  /** 切换某技能的启停。 */
  toggleEnabled: (scope: SkillScope, name: string) => void
  /** 该技能当前是否启用。 */
  isEnabled: (skill: SkillInfo) => boolean
  /** 随聊天请求上传的启用技能元数据（L1）。 */
  enabledSkills: () => SkillMeta[]

  /** 读取技能正文或附加文件（供管理界面预览，与模型调用同一通道）。 */
  readSkill: (
    name: string,
    file?: string,
    conversationId?: number,
    projectPath?: string | null,
    userId?: number | null
  ) => Promise<{ ok: boolean; data?: string; error?: string }>
  saveSkill: (
    name: string,
    scope: SkillScope,
    content: string,
    projectPath?: string | null
  ) => Promise<SkillOpResult>
  createSkill: (
    name: string,
    description: string,
    scope: SkillScope,
    projectPath?: string | null
  ) => Promise<SkillOpResult>
  deleteSkill: (
    name: string,
    scope: SkillScope,
    projectPath?: string | null
  ) => Promise<SkillOpResult>
}

export const useSkillStore = create<SkillState>((set, get) => ({
  skills: [],
  disabled: loadDisabled(),
  scanning: false,
  error: null,

  scan: async (projectPath, userId) => {
    if (!window.nova?.scanSkills) {
      set({ skills: [], scanning: false, error: null })
      return
    }
    set({ scanning: true, error: null })
    try {
      const skills = await window.nova.scanSkills(projectPath ?? null, userId ?? null)
      set({ skills, scanning: false })
    } catch (e) {
      set({
        scanning: false,
        error: e instanceof Error ? e.message : '技能扫描失败',
      })
    }
  },

  toggleEnabled: (scope, name) => {
    const key = keyOf(scope, name)
    const current = get().disabled
    const next = current.includes(key)
      ? current.filter((k) => k !== key)
      : [...current, key]
    persistDisabled(next)
    set({ disabled: next })
  },

  isEnabled: (skill) => !get().disabled.includes(keyOf(skill.scope, skill.name)),

  enabledSkills: () =>
    get()
      .skills.filter((s) => !get().disabled.includes(keyOf(s.scope, s.name)))
      .map((s) => ({ name: s.name, description: s.description })),

  readSkill: async (name, file, conversationId, projectPath, userId) => {
    if (!window.nova?.runSkill) return { ok: false, error: '当前环境不支持技能读取' }
    const res = await window.nova.runSkill(
      name,
      file,
      conversationId,
      projectPath ?? null,
      userId ?? null
    )
    return res.success
      ? { ok: true, data: res.data }
      : { ok: false, error: res.error ?? '读取技能失败' }
  },

  saveSkill: async (name, scope, content, projectPath) => {
    const res = await window.nova.writeSkillFile(name, scope, content, projectPath ?? null)
    if (res.ok) await get().scan(projectPath)
    return res
  },

  createSkill: async (name, description, scope, projectPath) => {
    const res = await window.nova.createSkill(name, description, scope, projectPath ?? null)
    if (res.ok) await get().scan(projectPath)
    return res
  },

  deleteSkill: async (name, scope, projectPath) => {
    const res = await window.nova.deleteSkill(name, scope, projectPath ?? null)
    if (res.ok) await get().scan(projectPath)
    return res
  },
}))