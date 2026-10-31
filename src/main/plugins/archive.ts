import AdmZip from 'adm-zip'
import { mkdirSync, writeFileSync } from 'fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'

/**
 * 从 GitHub 归档里抽取指定子目录（纯函数，不依赖 Electron，便于单测）。
 *
 * <p>归档根目录名带 commit（如 `skills-<sha>/`），所以不能按固定前缀切；
 * 这里用 `/子目录/` 作为标记定位，再把标记之后的部分当作相对路径。</p>
 *
 * <p>`subPath` 为空表示**整仓即技能**（SKILL.md 在仓库根，如 video-shotcraft）：
 * 此时按第一个斜杠切掉归档自带的那层根目录，其余内容原样落盘。</p>
 *
 * <p>安全约束：只写 `targetDir` 之内的文件；任何 `..` 片段、绝对路径一律跳过，
 * 防止恶意归档把文件写到目录外。</p>
 *
 * @returns 实际写出的文件数（0 表示归档里没有这个子目录）
 */
export function extractSubdir(
  archivePath: string,
  subPath: string,
  targetDir: string,
): number {
  const normalized = subPath.replace(/^\/+|\/+$/g, '')
  if (normalized.split('/').some((seg) => seg === '..')) return 0

  const rootMode = normalized === ''
  const marker = rootMode ? '' : `/${normalized}/`
  const topPrefix = rootMode ? '' : `${normalized}/`
  const zip = new AdmZip(archivePath)
  let written = 0

  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue
    const full = entry.entryName.replace(/\\/g, '/')
    // 三种归档布局都要支持：
    // ① GitHub 归档自带一层根目录（`skills-<sha>/skills/docx/...`）→ 用 `/子目录/` 定位；
    // ② 自建分发把子目录打在压缩包最外层（`mcp-server/src/index.mjs`）→ 用前缀定位，
    //    否则 indexOf 永远 -1，归档里明明有内容却抽出 0 个文件；
    // ③ 子目录为空 = 整仓安装 → 去掉归档自带的第一层根目录，其余原样保留。
    let rel: string | null
    if (rootMode) {
      const firstSlash = full.indexOf('/')
      rel = firstSlash === -1 ? null : full.slice(firstSlash + 1)
    } else {
      const idx = full.indexOf(marker)
      rel =
        idx === -1
          ? full.startsWith(topPrefix)
            ? full.slice(topPrefix.length)
            : null
          : full.slice(idx + marker.length)
    }
    if (rel === null) continue
    const segments = rel.split('/').filter(Boolean)
    if (segments.length === 0 || segments.some((seg) => seg === '..')) continue

    const dest = resolve(targetDir, ...segments)
    const inside = relative(resolve(targetDir), dest)
    if (inside === '' || inside === '.' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      continue
    }

    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, entry.getData())
    written += 1
  }

  return written
}

/** 测试/调用方偶尔需要拼归档内路径；保持与抽取规则一致。 */
export function subdirMarker(subPath: string): string {
  return `/${subPath.replace(/^\/+|\/+$/g, '')}/`
}
