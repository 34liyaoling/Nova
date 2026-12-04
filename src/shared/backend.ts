/**
 * 后端域名配置 —— 全局唯一事实来源。
 *
 * 生产环境由构建期环境变量 `VITE_BACKEND_URL`（见 `Nova/.env.production`）注入，
 * 该变量缺失时回退到下面的默认值。
 *
 * 渲染层的 API 基址、主进程的网页登录/注册链路、以及 `index.html` 的 CSP 白名单
 * 都从这一个值派生 —— 换后端域名只需改 `Nova/.env.production` 一处。
 */
export const DEFAULT_BACKEND_ORIGIN = 'https://www.thenova.fun'

/** 本地后端地址：dev 下渲染层经 Vite 代理打这里，主进程直连也打这里。 */
export const LOCAL_BACKEND_ORIGIN = 'http://localhost:8080'

/**
 * 主进程直连的后端地址。
 *
 * <p>渲染层在 dev 下走 Vite 代理（`/api`），主进程拿不到那层代理，必须直连，
 * 所以这里按「是否存在 dev server」切换。判据由调用方传入（见
 * `main/runtime/launchMode.ts`）—— 不要在这里读 `app.isPackaged`：
 * 它在未打包运行时也会返回 true，会让本地联调打到生产后端。
 */
export function resolveBackendBase(backendOrigin: string, isDevServer: boolean): string {
  return isDevServer ? LOCAL_BACKEND_ORIGIN : backendOrigin
}
