import { useEffect, useState } from 'react'
import { Modal, Tabs, showToast, type TabItem } from '@/components/ui'
import { useAuthStore } from '@/stores/authStore'
import { WEB_LOGIN_ENABLED } from '@/utils/constants'
import { LoginForm } from './LoginForm'
import { RegisterForm } from './RegisterForm'
import { ForgotPasswordForm } from './ForgotPasswordForm'

const AUTH_TABS: TabItem[] = [
  { label: '登录', value: 'login' },
  { label: '注册', value: 'register' }
]

export interface AuthDialogProps {
  isOpen: boolean
  onClose: () => void
}

/**
 * 登录弹窗 —— 取代原先的整页登录页（`pages/AuthPage.tsx` 已删除）。
 *
 * 由左下角用户菜单的「登录 / 注册」项唤起；内部沿用原有三张表单，用 Tabs 在
 * 登录/注册之间切换，「忘记密码」作为登录表单的次级页面（不在 Tabs 里）。
 *
 * 两个时机由这里统一处理：
 *  - 每次打开：回到「登录」页、清掉上一次残留的错误提示、复位网页登录按钮；
 *  - 登录/注册成功（isAuthenticated 变 true）：自动关闭。
 *
 * 网页登录入口由 `WEB_LOGIN_ENABLED` 控制：链路（桌面端回环回调 + 后端
 * /api/auth/weblogin/*）已就绪，但官网登录页尚未上线，故默认关闭；打开时
 * 上方多一个「使用网页登录」按钮，下面的表单保留作兜底。
 *
 * 表单切换用 `key` 触发重挂载，从而重放 fade-in 动画（与旧 AuthPage 一致）。
 */
export function AuthDialog({ isOpen, onClose }: AuthDialogProps) {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const clearError = useAuthStore((s) => s.clearError)
  const checkSession = useAuthStore((s) => s.checkSession)
  const [activeTab, setActiveTab] = useState('login')
  const [webLoginPending, setWebLoginPending] = useState(false)

  useEffect(() => {
    if (!isOpen) return
    setActiveTab('login')
    clearError()
    setWebLoginPending(false)
  }, [isOpen, clearError])

  useEffect(() => {
    if (isOpen && isAuthenticated) onClose()
  }, [isOpen, isAuthenticated, onClose])

  // 网页登录结果：成功 → 用 checkSession 刷出用户（isAuthenticated 变化后本弹窗自动关闭）；
  // 失败/超时 → 提示并复位按钮。
  useEffect(() => {
    if (!WEB_LOGIN_ENABLED) return
    const off = window.nova?.onWebLoginResult?.((result) => {
      setWebLoginPending(false)
      if (result.ok) {
        void checkSession()
      } else {
        showToast('error', result.error ?? '网页登录失败')
      }
    })
    return () => {
      off?.()
    }
  }, [checkSession])

  const handleWebLogin = async (): Promise<void> => {
    if (!window.nova?.startWebLogin) return
    setWebLoginPending(true)
    const result = await window.nova.startWebLogin()
    if (!result.ok) {
      setWebLoginPending(false)
      showToast('error', result.error ?? '无法发起网页登录')
    }
  }

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="登录 Nova" size="md">
      {WEB_LOGIN_ENABLED && (
        <div className="mb-5">
          <button
            type="button"
            onClick={() => void handleWebLogin()}
            disabled={webLoginPending}
            className="flex w-full items-center justify-center rounded-lg bg-primary px-3 py-2.5 text-sm font-medium text-primary-foreground transition-colors duration-fast ease-standard hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {webLoginPending ? '已在浏览器打开，请完成登录…' : '使用网页登录'}
          </button>
          <div className="my-4 flex items-center gap-3">
            <span className="h-px flex-1 bg-border" />
            <span className="text-xs text-muted-foreground">或使用账号密码</span>
            <span className="h-px flex-1 bg-border" />
          </div>
        </div>
      )}

      <Tabs tabs={AUTH_TABS} value={activeTab} onChange={setActiveTab} className="mb-5" />

      <div key={activeTab} className="fade-in">
        {activeTab === 'login' ? (
          <LoginForm
            onSwitchToRegister={() => setActiveTab('register')}
            onSwitchToForgot={() => setActiveTab('forgot')}
          />
        ) : activeTab === 'forgot' ? (
          <ForgotPasswordForm onBackToLogin={() => setActiveTab('login')} />
        ) : (
          <RegisterForm onSwitchToLogin={() => setActiveTab('login')} />
        )}
      </div>
    </Modal>
  )
}