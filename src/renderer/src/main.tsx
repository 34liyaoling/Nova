import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { DEFAULTS, STORAGE_KEYS } from './utils/constants'
import './index.css'

// Apply the persisted theme (default: light) before the first paint.
const stored = localStorage.getItem(STORAGE_KEYS.THEME) as 'light' | 'dark' | null
const theme = stored === 'dark' || stored === 'light' ? stored : DEFAULTS.THEME
const root = document.documentElement
if (theme === 'dark') {
  root.classList.add('dark')
} else {
  root.classList.remove('dark')
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
