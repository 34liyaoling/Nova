import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button } from './Button'

/**
 * 渲染层兜底：React 只把「渲染期间的同步异常」交给 ErrorBoundary，
 * 事件回调、Promise 里的异常走 main.tsx 的全局监听，两者互补。
 * 这里的兜底界面不依赖 ToastContainer，也不依赖任何 store —— 渲染崩了
 * 之后这些未必还能用，所以只用最基础的设计 token 静态绘制。
 */
type ErrorBoundaryProps = { children: ReactNode }
type ErrorBoundaryState = { hasError: boolean }

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false }

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ErrorBoundary]', error, info.componentStack)
  }

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children

    return (
      <div className="flex h-screen items-center justify-center bg-background px-6 text-foreground">
        <div className="w-full max-w-md rounded-lg border border-border bg-card p-8 text-center shadow-elevation-1">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-destructive/10">
            <svg
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.5}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="h-6 w-6 text-destructive"
            >
              <path d="M8 2.25 14.5 13.5H1.5L8 2.25Z" />
              <path d="M8 6.5v2.5" />
              <path d="M8 11h.01" />
            </svg>
          </div>
          <h1 className="mt-4 text-lg font-medium text-foreground">界面出错了</h1>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
            刷新后即可继续使用；若反复出现，请把问题反馈给我们。
          </p>
          <Button variant="primary" className="mt-6" onClick={() => window.location.reload()}>
            重新加载
          </Button>
        </div>
      </div>
    )
  }
}