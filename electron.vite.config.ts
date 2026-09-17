import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin, loadEnv } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig(({ mode }) => {
  // 加载项目根目录 .env(.development/.production)，供 dev server 代理 target 使用
  const env = loadEnv(mode, resolve('.'))
  const backendUrl = env.VITE_BACKEND_URL || 'http://localhost:8080'

  return {
    main: {
      plugins: [externalizeDepsPlugin()]
    },
    preload: {
      plugins: [externalizeDepsPlugin()]
    },
    renderer: {
      resolve: {
        alias: {
          '@': resolve('src/renderer/src'),
          '@shared': resolve('src/shared')
        }
      },
      plugins: [react()],
      server: {
        proxy: {
          '/api': {
            // 后端地址：默认本地开发，可用 .env 的 VITE_BACKEND_URL 指定远程（如 http://116.62.197.115:8080）
            target: backendUrl,
            changeOrigin: true
          }
        }
      }
    }
  }
})
