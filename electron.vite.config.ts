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
      // 生产构建剥离渲染层 console.* / debugger：错误反馈一律走 toast 与界面错误态，
      // 不向生产控制台泄漏内部细节（spec 决策：全剥离）。dev 保留全部日志。
      // 仅作用于 renderer —— 主进程 / preload 的 crashLog 必须保留。
      esbuild:
        mode === 'production'
          ? { drop: ['console', 'debugger'] }
          : undefined,
      plugins: [
        react(),
        // 把 index.html CSP 白名单里的占位符替换成实际后端域名。
        // 值与 Vite 代理 target、渲染层 VITE_BACKEND_URL 同源，换域名无需再手改 HTML。
        {
          name: 'nova-inject-backend-origin',
          transformIndexHtml(html: string): string {
            return html.split('__NOVA_BACKEND_ORIGIN__').join(backendUrl)
          }
        }
      ],
      server: {
        proxy: {
          '/api': {
            // 后端地址：默认本地开发，可用 .env 的 VITE_BACKEND_URL 指定远程（如 https://www.thenova.fun）
            target: backendUrl,
            changeOrigin: true
          }
        }
      }
    }
  }
})
