/**
 * 版本比较（纯函数，渲染层与主进程共用）。
 *
 * <p>插件版本不是严格 semver（存在 `2025.7.1`、`2026.10` 这类日期式版本），
 * 因此按「数字段逐段比较」实现：缺失段补 0，预发布后缀（`-beta`）视为更小。
 * 无法解析的字符串回退为字典序，保证 UI 永远能给出稳定结论。</p>
 */
export function compareVersions(a: string, b: string): number {
  const pa = parse(a)
  const pb = parse(b)
  if (!pa || !pb) {
    if (a === b) return 0
    return a < b ? -1 : 1
  }

  const len = Math.max(pa.numbers.length, pb.numbers.length)
  for (let i = 0; i < len; i++) {
    const na = pa.numbers[i] ?? 0
    const nb = pb.numbers[i] ?? 0
    if (na !== nb) return na < nb ? -1 : 1
  }
  if (pa.prerelease === pb.prerelease) return 0
  // 有预发布后缀的版本小于正式版。
  if (!pa.prerelease) return 1
  if (!pb.prerelease) return -1
  return pa.prerelease < pb.prerelease ? -1 : 1
}

/** 目录版本比已装版本新 → 需要提示「可更新」。 */
export function isUpdateAvailable(installed: string, latest: string): boolean {
  return compareVersions(installed, latest) < 0
}

interface ParsedVersion {
  numbers: number[]
  prerelease: string
}

function parse(raw: string): ParsedVersion | null {
  const text = raw.trim().replace(/^v/i, '')
  if (!text) return null
  const [main, prerelease = ''] = text.split('-', 2)
  const numbers = main.split('.').map((seg) => Number(seg))
  if (numbers.length === 0 || numbers.some((n) => !Number.isFinite(n) || n < 0)) return null
  return { numbers, prerelease }
}
