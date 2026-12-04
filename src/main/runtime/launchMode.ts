import { app } from 'electron'

/**
 * 运行形态判据 —— 全项目唯一出处。
 *
 * <p>为什么需要这个文件：`app.isPackaged` 在**本机未打包运行**时也会返回 true
 * （Electron 44.5.1 实测，已造成两次实际影响：2026-10-09 的「Failed to fetch」，
 * 以及 2026-10-12 收银台窗口漏设图标）。因此它既不能当 dev 判据，也不能当
 * 「是否打包」判据。此前这条结论散落在 index / checkout / webLogin /
 * fileTurnSnapshots / updater 五处，每处都要重抄一遍 —— 现在只写在这里。
 *
 * <p>两个判据各有其位，不要互相替代：
 *  - `isDevServer`：electron-vite dev 注入 `ELECTRON_RENDERER_URL`，打包产物永远没有。
 *  - `isPackagedBuild`：看 appPath 是否落在 `app.asar` 内，不依赖上述会误判的 API。
 *
 * <p>用 getter 而非模块常量：值取进程当前状态（测试会改 env 后重读），
 * 也不会在模块加载瞬间把 `getAppPath()` 固化成过期快照。
 */
export const launchMode = {
  /** dev server 是否由 electron-vite 注入（即本次运行为开发态）。 */
  get isDevServer(): boolean {
    return Boolean(process.env['ELECTRON_RENDERER_URL'])
  },
  /** 真正的打包判据：应用路径落在 app.asar 内。 */
  get isPackagedBuild(): boolean {
    return isAsarPath(app.getAppPath())
  }
}

/**
 * 路径是否位于 `app.asar` 归档内。
 *
 * <p>单独导出是为了可测（不依赖 Electron）：打包产物里 appPath 形如
 * `...\resources\app.asar`；`app.asar.unpacked` 是同级解包目录，不算归档本身。
 */
export function isAsarPath(appPath: string): boolean {
  return /(^|[\\/])app\.asar([\\/]|$)/.test(appPath)
}
