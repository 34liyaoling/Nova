import { useEffect, type ReactNode } from 'react'
import { useAuthStore } from '@/stores/authStore'

interface AuthGateProps {
  children: ReactNode
}

/**
 * 认证门（已改为「不拦截」）。
 *
 * 整页登录页已下线：未登录不再挡住整个应用，而是直接进主界面，登录/注册/找回
 * 密码统一由左下角用户菜单里的入口唤起 <AuthDialog /> 完成。
 *
 * 所以这里只剩一件事：应用启动时调一次 checkSession()，用持久化的令牌换回当前
 * 用户信息，决定用户菜单显示「未登录」还是「用户名 · 账号」。期间不渲染任何遮挡
 * —— 主界面照常挂载，未登录时各请求由 App.tsx 跳过、由 ChatInput 禁用输入。
 */
export function AuthGate({ children }: AuthGateProps) {
  const checkSession = useAuthStore((s) => s.checkSession)

  useEffect(() => {
    void checkSession()
  }, [checkSession])

  return <>{children}</>
}