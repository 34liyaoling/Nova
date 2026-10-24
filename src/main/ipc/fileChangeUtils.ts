/**
 * 文件变更追踪的 git 输出解析（不依赖 electron / fs，可被单测直接加载）。
 *
 * 单独成文件的原因：这些函数此前埋在 fileHandlers 里，只能靠启动整个 Electron
 * 才能验证；而「中文文件名解析」恰恰是最容易出错、最需要回归的部分。
 *
 * 行级 diff 的行数统计不在这里 —— 它与右栏渲染共用 {@link ../shared/lineDiff}，
 * 避免主进程与渲染层各算一套、数字对不上。
 */

export interface PorcelainEntry {
  /** 两列状态（XY），如 " M" / "??" / "R "。 */
  status: string
  /** 相对项目根的路径；重命名取新路径。 */
  path: string
}

/**
 * 解析 `git status --porcelain -z` 的输出。
 *
 * <p><b>为什么必须用 -z</b>：非 -z 模式下 git 会给含中文/空格/引号等特殊字符的路径
 * 加上 C 风格引号（"a\\344\\270\\255.txt"），里面的八进制转义不是合法 JSON ——
 * 之前用 JSON.parse 解它，抛错后整条被 `continue` 跳过，中文名文件的改动直接从卡片里消失。
 * -z 模式原样输出字节路径、以 NUL 分隔，不含任何转义，改名记录则紧跟一条原路径。</p>
 */
export function parsePorcelainZ(stdout: string): PorcelainEntry[] {
  const entries: PorcelainEntry[] = []
  const parts = stdout.split('\0')
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i]
    // 最短合法项：" M a"（状态 2 字符 + 空格 + 路径）；空串是 NUL 结尾的正常残留
    if (!raw || raw.length < 4) continue
    const status = raw.slice(0, 2)
    const path = raw.slice(3)
    // 重命名/复制：-z 下紧跟一条「原路径」，必须消费掉，否则它会变成一条假记录
    if (status.includes('R') || status.includes('C')) i++
    if (path) entries.push({ status, path })
  }
  return entries
}

/** 该状态是否代表「磁盘上已存在且内容可读」的改动（用于挑选 diff 基线来源）。 */
export function isTrackableStatus(status: string): boolean {
  const code = status.trim()
  if (!code) return false
  return code === '??' || code === 'A' || code === 'M' || code === 'R' || code === 'C'
}

/** 该状态是否代表删除（工作区里没了）。 */
export function isDeletedStatus(status: string): boolean {
  return /D/.test(status)
}
