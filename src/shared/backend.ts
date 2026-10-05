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
