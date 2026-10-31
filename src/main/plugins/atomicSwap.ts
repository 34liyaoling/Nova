/**
 * 目录级原子替换（P2b）。
 *
 * <p>安装先写临时目录，再「旧目录挪到 `.<name>.previous` → 临时目录 rename 成正式目录」。
 * 失败时把 `.previous` 挪回原位，保证「升级失败不会把已装版本弄丢」（D3）。</p>
 *
 * <p>`.previous` 以点开头：扫描器一律跳过隐藏目录，不会把它当成第二个技能/插件。</p>
 */
import { existsSync } from 'fs'
import { rename, rm } from 'fs/promises'
import { basename, dirname, join } from 'path'

export function previousPath(target: string): string {
  return join(dirname(target), `.${basename(target)}.previous`)
}

/** 用 temp 替换 target，保留上一版为 `.previous`；失败自动回滚。 */
export async function swapDirectory(temp: string, target: string): Promise<void> {
  const previous = previousPath(target)
  await rm(previous, { recursive: true, force: true })
  const hadTarget = existsSync(target)
  if (hadTarget) await rename(target, previous)
  try {
    await rename(temp, target)
  } catch (e) {
    if (hadTarget && !existsSync(target)) {
      await rename(previous, target).catch(() => undefined)
    }
    throw e
  }
}

/** 目标目录缺失且存在 `.previous` 时，把上一版挪回原位（安装中途崩溃的自愈）。 */
export async function restorePrevious(target: string): Promise<boolean> {
  const previous = previousPath(target)
  if (existsSync(target) || !existsSync(previous)) return false
  await rename(previous, target)
  return true
}

/** 删除某目录的上一版副本（卸载时清理，避免残留）。 */
export async function discardPrevious(target: string): Promise<void> {
  await rm(previousPath(target), { recursive: true, force: true })
}
