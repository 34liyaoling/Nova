/**
 * 命令串里的「规则命中路径」扫描。
 *
 * <p>为什么单独成文件：它和 `scan.ts`（越界判定）用的是同一套分词，但目的不同 ——
 * 这里问的是「这条命令碰到了哪些被规则禁止的路径」（`type .env` 也要被 `.env` 的
 * deny 规则拦住），而不是「有没有跑到沙箱根外」。两者都会被审批卡与执行侧复用，
 * 混在一起会让「规则」与「边界」两个概念互相污染。</p>
 */
import { homedir } from 'os'
import { isAbsolute, join, resolve } from 'path'
import { matchFileRule } from './fileRules'
import { classifyCommandToken, hasShellExpansion, isEscapeSequence, tokenizeCommand } from './scan'

export function findRulePathsInCommand(command: string, cwd: string): string[] {
  if (typeof command !== 'string' || !command.trim()) return []
  const out = new Set<string>()

  for (const rawToken of tokenizeCommand(command)) {
    for (const rawPiece of rawToken.split(/\s+/)) {
      // `$c=Get-Content …`：只校验 `=` 右侧
      const assign = rawPiece.match(/^\$[A-Za-z_][A-Za-z0-9_]*=(.*)$/)
      const token = assign ? assign[1] : rawPiece
      if (!token) continue
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(token)) continue // URL
      if (isEscapeSequence(token)) continue
      const cls = classifyCommandToken(token)
      if (cls.kind === 'switch') continue
      const value = cls.value
      // 含变量展开的推不出落点：交给扫描层的 dynamic 分支，不在这里赌
      if (hasShellExpansion(value)) continue
      // 形如路径的按 cwd 展开；裸文件名也试一次（`.env` 就是这种）
      const candidate = value.startsWith('~')
        ? join(homedir(), value.slice(1))
        : isAbsolute(value)
          ? value
          : resolve(cwd, value)
      const hit = matchFileRule(candidate, 'write')
      if (hit && hit.verdict !== 'allow') out.add(candidate)
    }
  }
  return Array.from(out)
}
