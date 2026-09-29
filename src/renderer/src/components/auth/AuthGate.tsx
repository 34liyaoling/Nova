import { useEffect, useState, type ReactNode } from 'react'
import { Sparkles } from 'lucide-react'
import { Spinner } from '@/components/ui'
import { useAuthStore } from '@/stores/authStore'
import { AuthPage } from '@/pages/AuthPage'

interface AuthGateProps {
  children: ReactNode
}

/**
 * Top-level authentication gate.
 *
 * On mount it calls `useAuthStore.checkSession()` to see whether a valid
 * session cookie / refresh token still exists.  While that request is
 * in-flight a branded full-screen spinner is shown.  Once the check
 * resolves:
 *
 *  - If authenticated → renders `children` (the main application).
 *  - If not authenticated → renders `<AuthPage />`.
 *
 * Because the gate subscribes to `isAuthenticated` reactively, any
 * successful login or registration from the `AuthPage` will automatically
 * flip the gate to showing the main app — no manual navigation needed.
 */
export function AuthGate({ children }: AuthGateProps) {
  const checkSession = useAuthStore((s) => s.checkSession)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const [sessionChecked, setSessionChecked] = useState(false)

  useEffect(() => {
    let cancelled = false
    checkSession().finally(() => {
      if (!cancelled) setSessionChecked(true)
    })
    return () => {
      cancelled = true
    }
  }, [checkSession])

  // ── Loading screen ────────────────────────────────────────────────
  if (!sessionChecked) {
    return (
      <div className="flex h-screen w-screen flex-col items-center justify-center gap-6 border border-border bg-background">
        <div className="flex flex-col items-center gap-4">
          <div className="flex items-center gap-2">
            <Sparkles className="h-8 w-8 text-accent" />
            <span className="font-sans text-3xl font-semibold tracking-tight text-foreground">
              Nova
            </span>
          </div>
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner size="sm" />
            <span>正在检查登录状态...</span>
          </div>
        </div>
      </div>
    )
  }

  // ── Not authenticated → show auth page ────────────────────────────
  if (!isAuthenticated) {
    return <AuthPage />
  }

  // ── Authenticated → show the app ──────────────────────────────────
  return <>{children}</>
}
