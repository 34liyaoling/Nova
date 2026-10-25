// ==================== App Update（自动更新）共享类型 ====================
//
// 更新系统设计见 D:\Nova_k\UPDATE_SYSTEM_DESIGN_20261013.md（§3.2 policy 契约、
// §4.2 IPC 契约、§4.3 状态机）。本文件是 main 与 renderer 的共享类型与纯函数，
// 只放类型与无副作用的解析/比较函数，不放任何 electron / node API。

/**
 * 更新状态机的事件负载（主进程 → 渲染层单向推送，channel = `updater:status`）。
 *
 * 状态流转：
 *   idle → checking → up-to-date（回到 idle 语义，仅菜单手动检查或下次启动会再查）
 *                    → available → downloading → downloaded →（用户/自动安装后退出）
 *                    → error（启动自动检查路径按退避重试，回到 checking；手动检查只报错）
 *
 * `mandatory` 为 true 时渲染层必须接管 UI（不可关闭的全屏遮罩），见 §4.4 强制更新。
 */
export type UpdateStatus =
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'up-to-date'; version: string }
  | {
      phase: 'available'
      version: string
      mandatory: boolean
      notes?: string
      /**
       * 本地当前版本，用于在提示里展示「1.0.4 → 1.0.5」的对比。
       *
       * <p>由主进程填（`app.getVersion()`），渲染层不该自己再取一次 —— 两者取值时机
       * 不同（打包态读 package.json / dev 读 asar 外），各取一次容易出现不一致。</p>
       */
      currentVersion?: string
      /**
       * 该版本已被用户忽略（设置页「忽略此版本」）。
       *
       * <p>忽略只压住侧栏卡片横幅，绝不冒充「已是最新」——设置页仍如实展示
       * 「发现新版本 X（已忽略）」并提供「更新 / 恢复提醒」出口，避免把用户锁死在
       * 旧版本里（设计 §4.4 修正：此前忽略会广播 up-to-date 并拿当前版本冒充最新）。</p>
       */
      ignored?: boolean
    }
  | {
      phase: 'downloading'
      /** 0-100，electron-updater 的 percent（差量下载时也按实际流量计）。 */
      percent: number
      transferred: number
      total: number
    }
  | { phase: 'downloaded'; version: string; mandatory: boolean }
  | { phase: 'error'; message: string; retriable: boolean }

/**
 * 更新策略（静态更新源上的 policy.json，消费者只有自研策略模块；
 * electron-updater 只消费同目录的 latest.yml，两者职责分离——设计 §2）。
 */
export interface UpdatePolicy {
  /** schema 版本，客户端对未知字段向下兼容（忽略）。 */
  policyVersion: number
  /** 预留渠道：stable / beta。v1 恒为 stable。 */
  channel: string
  /** 与 latest.yml 的 version 一致，仅用于策略侧展示与交叉校验。 */
  latestVersion: string
  /**
   * 强制线：客户端版本 < minVersion（semver 语义比较）→ 强制更新，
   * 不更新不可用。发布前须双人核对该值（风险 #7）。
   */
  minVersion: string
  /** true = 服务端维护中：暂停自动检查并提示稍后再试（不强推、不报错轰炸）。 */
  maintenance?: boolean
  /**
   * 检查间隔（分钟）。**已废弃**：客户端改为只在启动后检查一次，不再按该字段排周期。
   * 字段保留是为了兼容服务端仍在下发的 policy.json；未知/多余字段不影响解析。
   */
  checkIntervalMinutes?: number
  /** 全局公告，按 id 去重展示一次；null = 无公告。 */
  announcement?: {
    id: string
    title: string
    body: string
    url?: string
  } | null
}

/** 宽松的 semver 形态校验：x.y.z 或 x.y.z-<prerelease>。 */
const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

/**
 * 解析并校验远端 policy.json。
 *
 * 防御性解析（设计 §7.4）：非法字段忽略、整体不合法返回 null —— 调用方把 null
 * 当作「无策略」处理（走全部缺省值，不强推、不遮罩），绝不能因策略文件损坏
 * 把用户锁死在强制更新里。
 */
export function parseUpdatePolicy(raw: unknown): UpdatePolicy | null {
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  if (
    typeof o['policyVersion'] !== 'number' ||
    !Number.isFinite(o['policyVersion']) ||
    typeof o['channel'] !== 'string' ||
    typeof o['latestVersion'] !== 'string' ||
    typeof o['minVersion'] !== 'string' ||
    !SEMVER_RE.test(o['latestVersion']) ||
    !SEMVER_RE.test(o['minVersion'])
  ) {
    return null
  }
  const announcementRaw = o['announcement']
  let announcement: UpdatePolicy['announcement'] = null
  if (typeof announcementRaw === 'object' && announcementRaw !== null) {
    const a = announcementRaw as Record<string, unknown>
    if (
      typeof a['id'] === 'string' &&
      typeof a['title'] === 'string' &&
      typeof a['body'] === 'string'
    ) {
      announcement = {
        id: a['id'],
        title: a['title'],
        body: a['body'],
        url: typeof a['url'] === 'string' ? a['url'] : undefined
      }
    }
  }
  const interval = o['checkIntervalMinutes']
  return {
    policyVersion: o['policyVersion'],
    channel: o['channel'],
    latestVersion: o['latestVersion'],
    minVersion: o['minVersion'],
    maintenance: o['maintenance'] === true,
    checkIntervalMinutes:
      typeof interval === 'number' && Number.isFinite(interval) && interval > 0
        ? interval
        : undefined,
    announcement
  }
}

/**
 * 版本比较（点分段数字，逐段比大小，缺段补 0）。
 *
 * 只用数字比较、不引 semver 依赖：policy 的 minVersion 已被 SEMVER_RE 限制为
 * x.y.z 形态，app.getVersion() 也是 x.y.z，够用且零依赖。返回 -1/0/1。
 */
export function cmpVersion(a: string, b: string): number {
  const pa = a.split(/[.-]/)[0].split('.').map(Number)
  const pb = b.split(/[.-]/)[0].split('.').map(Number)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const x = pa[i] ?? 0
    const y = pb[i] ?? 0
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}
