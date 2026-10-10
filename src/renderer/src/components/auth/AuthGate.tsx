import { useEffect, type ReactNode } from 'react'
import { useAuthStore } from '@/stores/authStore'

interface AuthGateProps {
  children: ReactNode
}

/**
 * 认证门（已改为「不拦截」）。
 *
 * 未登录不再挡住整个应用：主界面照常挂载，登录/注册由正文画布上的 <LoginPage />
 * 承担 —— App.tsx 在未登录时用登录页替换 <ChatView />，并把两侧栏设为不可点击。
 * 左下角用户菜单里不再有登录入口，也没有登录弹窗（AuthDialog 已删除）。
 *
 * 所以这里只剩一件事：应用启动时调一次 checkSession()，用持久化的令牌换回当前
 * 用户信息，决定用户菜单显示「未登录」还是「用户名 · 账号」。期间不渲染任何遮挡
 * —— 未登录时各请求由 App.tsx 跳过、由 ChatInput 禁用输入。
 */
export function AuthGate({ children }: AuthGateProps) {
  const checkSession = useAuthStore((s) => s.checkSession)

  useEffect(() => {
    void checkSession()
  }, [checkSession])

  return <>{children}</>
}