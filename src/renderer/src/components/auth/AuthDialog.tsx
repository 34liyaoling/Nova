import { useEffect, useState } from 'react'
import { Modal, Tabs, type TabItem } from '@/components/ui'
import { useAuthStore } from '@/stores/authStore'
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
 *  - 每次打开：回到「登录」页并清掉上一次残留的错误提示；
 *  - 登录/注册成功（isAuthenticated 变 true）：自动关闭。
 *
 * 表单切换用 `key` 触发重挂载，从而重放 fade-in 动画（与旧 AuthPage 一致）。
 */
export function AuthDialog({ isOpen, onClose }: AuthDialogProps) {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const clearError = useAuthStore((s) => s.clearError)
  const [activeTab, setActiveTab] = useState('login')

  useEffect(() => {
    if (!isOpen) return
    setActiveTab('login')
    clearError()
  }, [isOpen, clearError])

  useEffect(() => {
    if (isOpen && isAuthenticated) onClose()
  }, [isOpen, isAuthenticated, onClose])

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="登录 Nova" size="md">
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