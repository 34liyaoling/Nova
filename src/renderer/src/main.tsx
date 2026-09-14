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

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
