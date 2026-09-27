import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { DEFAULTS, STORAGE_KEYS } from './utils/constants'
import './index.css'

// Apply the persisted theme (default: light) before the first paint.
// Supports: 'light' | 'dark' | 'system' (follow OS).
const stored = localStorage.getItem(STORAGE_KEYS.THEME) as
  | 'light'
  | 'dark'
  | 'system'
  | null
const theme = stored === 'light' || stored === 'dark' || stored === 'system' ? stored : DEFAULTS.THEME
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

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
