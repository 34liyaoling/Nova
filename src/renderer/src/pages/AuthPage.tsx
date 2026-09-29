import { useState } from 'react'
import { Sparkles } from 'lucide-react'
import { Tabs, type TabItem } from '@/components/ui'
import { LoginForm } from '@/components/auth/LoginForm'
import { RegisterForm } from '@/components/auth/RegisterForm'
import { ForgotPasswordForm } from '@/components/auth/ForgotPasswordForm'

const AUTH_TABS: TabItem[] = [
  { label: '登录', value: 'login' },
  { label: '注册', value: 'register' }
]

/**
 * Full-page authentication view.
 *
 * Renders a centered card (max-width 420px) on a warm gradient background.
 * A segmented Tabs component switches between the login and register
 * forms.  The active tab's form is keyed so it re-mounts and replays the
 * `fade-in` animation on each switch.
 */
export function AuthPage() {
  const [activeTab, setActiveTab] = useState('login')

  return (
    <div className="flex h-screen w-screen items-center justify-center overflow-hidden border border-border bg-gradient-to-b from-background to-muted">
      <div className="w-full max-w-[420px] px-6">
        {/* Branding */}
        <div className="mb-8 flex flex-col items-center gap-2">
          <div className="flex items-center gap-2">
            <Sparkles className="h-7 w-7 text-accent" />
            <h1 className="font-sans text-3xl font-semibold tracking-tight text-foreground">
              Nova
            </h1>
          </div>
          <p className="text-sm text-muted-foreground">你的 AI 桌面助手</p>
        </div>

        {/* Auth card */}
        <div className="rounded-xl border border-border bg-card p-8 shadow-elevation-2">
          <Tabs
            tabs={AUTH_TABS}
            value={activeTab}
            onChange={setActiveTab}
            className="mb-6"
          />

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
        </div>
      </div>
    </div>
  )
}
