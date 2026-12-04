import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { ErrorBoundary, showToast } from './components/ui'
import { DEFAULTS, STORAGE_KEYS } from './utils/constants'
import './index.css'

// Apply the persisted theme (default: light) before the first paint.
// Supports: 'light' | 'dark' | 'system' (follow OS).
// 先按运行时校验收窄，不用类型断言：localStorage 里的值来自旧版本 / 手改 / 别的
// 页面写过，断言只是让编译器闭嘴，取值本身仍是任意字符串。
const storedTheme = localStorage.getItem(STORAGE_KEYS.THEME)
const theme: 'light' | 'dark' | 'system' =
  storedTheme === 'light' || storedTheme === 'dark' || storedTheme === 'system'
    ? storedTheme
    : DEFAULTS.THEME
const root = document.documentElement
const prefersDark =
  window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false
if (theme === 'dark' || (theme === 'system' && prefersDark)) {
  root.classList.add('dark')
} else {
  root.classList.remove('dark')
}

// Mica 表面分层（甲）的开关。材质只有 Win11 22H2+ 才有，由主进程判定后经 preload
// 报过来 —— 不按平台判断，Windows 10 上材质是静默无效的。
// 必须赶在首帧前贴好，否则会先画一次实底、再变透明，闪一下。
if (window.nova?.mica) {
  root.classList.add('nova-mica')
}

// 全局异步异常兜底。ErrorBoundary 只能接住「渲染期间」的同步异常，事件回调与
// 未处理的 Promise rejection 逃逸在外 —— 不提示的话，用户只会看到「点了没反应」。
// 同一句提示在短时间内只弹一次，避免报错刷屏时叠出一整列 Toast。
const ASYNC_ERROR_MESSAGE = '发生了未预期的错误，请重试；若持续出现请反馈。'
const recentAsyncErrorAt = new Map<string, number>()
function notifyAsyncError(): void {
  const now = Date.now()
  if (now - (recentAsyncErrorAt.get(ASYNC_ERROR_MESSAGE) ?? 0) < 3000) return
  recentAsyncErrorAt.set(ASYNC_ERROR_MESSAGE, now)
  showToast('error', ASYNC_ERROR_MESSAGE)
}

window.addEventListener('unhandledrejection', (e) => {
  console.error('[unhandledrejection]', e.reason)
  notifyAsyncError()
})

window.addEventListener('error', (e) => {
  console.error('[window.error]', e.error ?? e.message)
  notifyAsyncError()
})

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
)
