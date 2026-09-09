import { useState, useCallback, useEffect } from 'react'
import {
  Save,
  Sun,
  Moon,
  Folder,
  Cpu,
  ChevronDown,
  Info,
  User
} from 'lucide-react'
import {
  Modal,
  Tabs,
  Button,
  Input,
  Avatar,
  Dropdown,
  showToast
} from '@/components/ui'
import { useAuthStore } from '@/stores/authStore'
import { useWorkspaceStore, type SandboxLevel } from '@/stores/workspaceStore'
import { apiPut } from '@/services/api'
import { API_BASE_URL, STORAGE_KEYS, DEFAULTS } from '@/utils/constants'
import { cn } from '@/utils/cn'
import type { UserInfo, UpdateProfileRequest } from '@shared/types'
import type { DropdownItem, TabItem } from '@/components/ui'

// ──────────────────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────────────────

export interface SettingsPanelProps {
  isOpen: boolean
  onClose: () => void
}

type TabValue = 'profile' | 'preferences' | 'about'

const TAB_ITEMS: TabItem[] = [
  { label: '个人资料', value: 'profile' },
  { label: '偏好设置', value: 'preferences' },
  { label: '关于', value: 'about' }
]

// ──────────────────────────────────────────────────────────────────────────
// Profile form state
// ──────────────────────────────────────────────────────────────────────────

interface ProfileForm {
  email: string
  phone: string
  gender: 'male' | 'female' | 'other' | ''
  age: string
}

function buildInitialProfileForm(user: UserInfo | null): ProfileForm {
  return {
    email: user?.email ?? '',
    phone: user?.phone ?? '',
    gender: (user?.gender as ProfileForm['gender']) ?? '',
    age: user?.age != null ? String(user.age) : ''
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Gender dropdown items
// ──────────────────────────────────────────────────────────────────────────

const GENDER_OPTIONS: { value: ProfileForm['gender']; label: string }[] = [
  { value: 'male', label: '男' },
  { value: 'female', label: '女' },
  { value: 'other', label: '其他' }
]

// ──────────────────────────────────────────────────────────────────────────
// Theme helper
// ──────────────────────────────────────────────────────────────────────────

function getStoredTheme(): 'light' | 'dark' {
  if (typeof window === 'undefined') return DEFAULTS.THEME
  return (
    (localStorage.getItem(STORAGE_KEYS.THEME) as 'light' | 'dark') ??
    DEFAULTS.THEME
  )
}

function applyTheme(theme: 'light' | 'dark') {
  const root = document.documentElement
  if (theme === 'dark') {
    root.classList.add('dark')
  } else {
    root.classList.remove('dark')
  }
  localStorage.setItem(STORAGE_KEYS.THEME, theme)
}

// ──────────────────────────────────────────────────────────────────────────
// Profile tab
// ──────────────────────────────────────────────────────────────────────────

function ProfileTab() {
  const user = useAuthStore((s) => s.user)
  const [form, setForm] = useState<ProfileForm>(() => buildInitialProfileForm(user))
  const [saving, setSaving] = useState(false)

  // Re-sync the form when the user object changes (e.g. modal reopened)
  useEffect(() => {
    setForm(buildInitialProfileForm(user))
  }, [user])

  const handleField = useCallback(
    (field: keyof ProfileForm, value: string) => {
      setForm((prev) => ({ ...prev, [field]: value }))
    },
    []
  )

  const handleSave = useCallback(async () => {
    const body: UpdateProfileRequest = {
      email: form.email.trim() || undefined,
      phone: form.phone.trim() || undefined,
      gender: form.gender || undefined,
      age: form.age ? parseInt(form.age, 10) : undefined
    }

    setSaving(true)
    try {
      await apiPut<UserInfo>(`${API_BASE_URL}/user/profile`, body)
      // Update the auth store so the UI reflects changes immediately
      useAuthStore.setState((state) => ({
        user: state.user ? { ...state.user, ...body, age: body.age ?? state.user.age } : null
      }))
      showToast('success', '个人资料已更新')
    } catch {
      showToast('error', '更新失败，请重试')
    } finally {
      setSaving(false)
    }
  }, [form])

  // Avatar fallback = user initials
  const initials = user?.username
    ? user.username.slice(0, 2).toUpperCase()
    : 'U'

  const genderLabel =
    GENDER_OPTIONS.find((o) => o.value === form.gender)?.label ?? '选择性别'

  const genderItems: DropdownItem[] = GENDER_OPTIONS.map((opt) => ({
    label: opt.label,
    onClick: () => handleField('gender', opt.value)
  }))

  return (
    <div className="space-y-5">
      {/* Avatar + username */}
      <div className="flex items-center gap-4">
        <Avatar fallback={initials} size="lg" />
        <div>
          <p className="text-base font-semibold text-foreground">
            {user?.username ?? '未知用户'}
          </p>
          <p className="text-sm text-muted-foreground">
            {user?.userAccount ?? ''}
          </p>
        </div>
      </div>

      {/* Email */}
      <Input
        label="邮箱"
        type="email"
        placeholder="请输入邮箱"
        value={form.email}
        onChange={(e) => handleField('email', e.target.value)}
      />

      {/* Phone */}
      <Input
        label="手机号"
        type="tel"
        placeholder="请输入手机号"
        value={form.phone}
        onChange={(e) => handleField('phone', e.target.value)}
      />

      {/* Gender + Age */}
      <div className="flex gap-3">
        <div className="flex-1">
          <label className="mb-1.5 block text-sm font-medium text-foreground">
            性别
          </label>
          <Dropdown
            trigger={
              <div
                className={cn(
                  'flex h-10 w-full cursor-pointer items-center justify-between rounded-lg border border-border bg-input px-3 text-sm text-foreground transition-colors hover:bg-accent/5'
                )}
              >
                <span>{genderLabel}</span>
                <ChevronDown className="h-4 w-4 text-muted-foreground" />
              </div>
            }
            items={genderItems}
          />
        </div>

        <div className="w-28">
          <Input
            label="年龄"
            type="number"
            min="0"
            max="150"
            placeholder="年龄"
            value={form.age}
            onChange={(e) => handleField('age', e.target.value)}
          />
        </div>
      </div>

      {/* Save button */}
      <div className="flex justify-end pt-2">
        <Button
          variant="primary"
          size="md"
          leftIcon={<Save className="h-4 w-4" />}
          isLoading={saving}
          disabled={saving}
          onClick={() => void handleSave()}
        >
          保存
        </Button>
      </div>
    </div>
  )
}

// ──────────────────────────────────────────────────────────────────────────
// Preferences tab
// ──────────────────────────────────────────────────────────────────────────

const PERMISSION_LABELS: Record<SandboxLevel, string> = {
  readonly: '只读',
  standard: '标准',
  full: '完全访问',
}

function PreferencesTab() {
  const systems = useWorkspaceStore((s) => s.systems)
  const currentSystemCode = useWorkspaceStore((s) => s.currentSystemCode)
  const setSystem = useWorkspaceStore((s) => s.setSystem)
  const models = useWorkspaceStore((s) => s.models)
  const selectedModel = useWorkspaceStore((s) => s.selectedModel)
  const setModel = useWorkspaceStore((s) => s.setModel)
  const projectPath = useWorkspaceStore((s) => s.projectPath)
  const setProjectPath = useWorkspaceStore((s) => s.setProjectPath)
  const sandboxLevel = useWorkspaceStore((s) => s.sandboxLevel)
  const setSandboxLevel = useWorkspaceStore((s) => s.setSandboxLevel)

  const [isBrowsing, setIsBrowsing] = useState(false)

  const handleBrowseFolder = useCallback(async () => {
    if (!window.nova?.isElectron) {
      showToast('info', '仅桌面端支持选择文件夹')
      return
    }
    setIsBrowsing(true)
    try {
      const result = await window.nova.selectFolder()
      if (!result.canceled && result.path) {
        setProjectPath(result.path)
        showToast('success', '已选择项目文件夹')
      }
    } catch (err) {
      showToast('error', '选择文件夹失败')
      console.error('[SettingsPanel] selectFolder error:', err)
    } finally {
      setIsBrowsing(false)
    }
  }, [setProjectPath])

  const [theme, setTheme] = useState<'light' | 'dark'>(() => getStoredTheme())

  const handleThemeToggle = useCallback(() => {
    const next = theme === 'dark' ? 'light' : 'dark'
    applyTheme(next)
    setTheme(next)
    showToast('info', next === 'dark' ? '已切换至深色模式' : '已切换至浅色模式')
  }, [theme])

  // Model dropdown items
  const currentModel = models.find((m) => m.id === selectedModel)
  const modelDisplayName = currentModel?.name ?? selectedModel ?? '选择模型'
  const modelItems: DropdownItem[] = models.map((model) => ({
    label: `${model.name} · ${model.provider}`,
    onClick: () => setModel(model.id)
  }))

  // System (workspace) dropdown items
  const currentSystem = systems.find((s) => s.code === currentSystemCode)
  const systemDisplayName = currentSystem?.name ?? currentSystemCode ?? '选择工作区'
  const systemItems: DropdownItem[] = systems.map((sys) => ({
    label: sys.name,
    onClick: () => setSystem(sys.code)
  }))

  return (
    <div className="space-y-5">
      {/* Model selection */}
      <div>
        <label className="mb-1.5 flex items-center gap-1.5 text-sm font-medium text-foreground">
          <Cpu className="h-3.5 w-3.5" />
          默认模型
        </label>
        {models.length > 0 ? (
          <Dropdown
            trigger={
              <div className="flex h-10 w-full cursor-pointer items-center justify-between rounded-lg border border-border bg-input px-3 text-sm text-foreground transition-colors hover:bg-accent/5">
                <span>{modelDisplayName}</span>
                <ChevronDown className="h-4 w-4 text-muted-foreground" />
              </div>
            }
            items={modelItems}
          />
        ) : (
          <Input variant="quiet" value="正在加载模型列表..." readOnly />
        )}
      </div>

      {/* Default workspace */}
      <div>
        <label className="mb-1.5 flex items-center gap-1.5 text-sm font-medium text-foreground">
          <Folder className="h-3.5 w-3.5" />
          默认工作区
        </label>
        {systems.length > 0 ? (
          <Dropdown
            trigger={
              <div className="flex h-10 w-full cursor-pointer items-center justify-between rounded-lg border border-border bg-input px-3 text-sm text-foreground transition-colors hover:bg-accent/5">
                <span>{systemDisplayName}</span>
                <ChevronDown className="h-4 w-4 text-muted-foreground" />
              </div>
            }
            items={systemItems}
          />
        ) : (
          <Input variant="quiet" value="正在加载工作区列表..." readOnly />
        )}
      </div>

      {/* Project path */}
      <div>
        <label className="mb-1.5 flex items-center gap-1.5 text-sm font-medium text-foreground">
          <Folder className="h-3.5 w-3.5" />
          项目路径
        </label>
        <div className="flex gap-2">
          <Input
            variant="default"
            placeholder="选择或输入项目文件夹路径"
            value={projectPath ?? ''}
            onChange={(e) => setProjectPath(e.target.value)}
            className="min-w-0 flex-1"
          />
          <Button
            variant="outline"
            size="sm"
            onClick={handleBrowseFolder}
            className="shrink-0"
          >
            {isBrowsing ? '选择中…' : '选择文件夹'}
          </Button>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          设置项目路径后，AI 助手可在该目录下执行文件操作（沙箱范围）
        </p>
      </div>

      {/* Sandbox permission */}
      <div>
        <label className="mb-1.5 flex items-center gap-1.5 text-sm font-medium text-foreground">
          <Folder className="h-3.5 w-3.5" />
          沙箱权限
        </label>
        <div className="flex h-10 items-center justify-between rounded-lg border border-border bg-input px-3">
          <span className="text-sm text-muted-foreground">
            {PERMISSION_LABELS[sandboxLevel]}
          </span>
          <div className="flex gap-1">
            {(Object.keys(PERMISSION_LABELS) as SandboxLevel[]).map((lv) => (
              <button
                key={lv}
                type="button"
                onClick={() => setSandboxLevel(lv)}
                className={cn(
                  'rounded-md px-2 py-1 text-xs font-medium transition-colors',
                  sandboxLevel === lv
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:bg-muted'
                )}
              >
                {PERMISSION_LABELS[lv]}
              </button>
            ))}
          </div>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          只读：仅能查看；标准：读写项目目录；完全访问：可越界，操作前需确认
        </p>
      </div>

      {/* Theme toggle */}
      <div className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-3">
        <div className="flex items-center gap-2">
          {theme === 'dark' ? (
            <Moon className="h-4 w-4 text-muted-foreground" />
          ) : (
            <Sun className="h-4 w-4 text-muted-foreground" />
          )}
          <span className="text-sm font-medium text-foreground">主题</span>
        </div>
        <button
          onClick={handleThemeToggle}
          className={cn(
            'relative h-6 w-11 rounded-full transition-colors',
            theme === 'dark' ? 'bg-accent' : 'bg-muted'
          )}
          aria-label="切换主题"
        >
          <span
            className={cn(
              'absolute top-0.5 h-5 w-5 rounded-full bg-foreground transition-transform',
              theme === 'dark' ? 'left-[22px]' : 'left-0.5'
            )}
          />
        </button>
      </div>
    </div>
  )
}

// ──────────────────────────────────────────────────────────────────────────
// About tab
// ──────────────────────────────────────────────────────────────────────────

function AboutTab() {
  const backendUrl =
    typeof window !== 'undefined'
      ? window.location.origin + API_BASE_URL
      : API_BASE_URL

  return (
    <div className="space-y-5">
      {/* App identity */}
      <div className="flex items-center gap-4">
        <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-accent/10">
          <span className="font-sans text-2xl font-bold text-foreground">N</span>
        </div>
        <div>
          <h3 className="font-sans text-xl font-bold text-foreground">Nova</h3>
          <p className="text-sm text-muted-foreground">AI 桌面助手</p>
        </div>
      </div>

      {/* Info rows */}
      <div className="space-y-3">
        <div className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-2.5">
          <div className="flex items-center gap-2">
            <Info className="h-4 w-4 text-muted-foreground" />
            <span className="text-sm text-muted-foreground">版本</span>
          </div>
          <span className="font-mono text-sm text-foreground">1.0.0</span>
        </div>

        <div className="rounded-lg border border-border bg-card px-3 py-2.5">
          <p className="mb-0.5 text-sm text-muted-foreground">描述</p>
          <p className="text-sm text-foreground">
            基于 LLM Server 的 AI 桌面助手
          </p>
        </div>

        <div className="rounded-lg border border-border bg-card px-3 py-2.5">
          <p className="mb-0.5 text-sm text-muted-foreground">后端地址</p>
          <p className="break-all font-mono text-xs text-foreground">
            {backendUrl}
          </p>
        </div>
      </div>
    </div>
  )
}

// ──────────────────────────────────────────────────────────────────────────
// Main component
// ──────────────────────────────────────────────────────────────────────────

export function SettingsPanel({ isOpen, onClose }: SettingsPanelProps) {
  const [activeTab, setActiveTab] = useState<TabValue>('profile')

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="设置"
      size="lg"
    >
      <Tabs
        tabs={TAB_ITEMS}
        value={activeTab}
        onChange={(v) => setActiveTab(v as TabValue)}
        className="mb-5"
      />

      <div className="max-h-[60vh] overflow-y-auto">
        {activeTab === 'profile' && <ProfileTab />}
        {activeTab === 'preferences' && <PreferencesTab />}
        {activeTab === 'about' && <AboutTab />}
      </div>
    </Modal>
  )
}
