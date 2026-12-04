/**
 * 命令串路径逃逸检测 —— 从 `ipc/fileHandlers.ts` 抽出。
 *
 * <p>它是 `sandbox/authorize` 的私有前置：把 `run_command` 的命令串拆词，
 * 找出**静态可判定**的越界目标，以及「落点推不出来」的目标（交给用户确认一次）。
 * 与授权判定分开成文件，是因为这里全是纯函数（给定命令行和根，产出结论），
 * 可以脱离 Electron 与 IPC 直接测。</p>
 */
import { realpath } from 'fs/promises'
import { homedir } from 'os'
import { isAbsolute, join, relative, resolve, sep } from 'path'
import { isSafeSink, normalizeForCompare } from '../workspace/scope'

// ---------------------------------------------------------------------------
// 命令串路径逃逸检测
// ---------------------------------------------------------------------------

/**
 * 命令串扫描的**结论**：目标 + 判越界的理由。执行层据此拒绝，不得重新解析目标。
 *  - `out-of-scope`：解析后落在沙箱根外；
 *  - `dynamic`：含 shell 展开，落点静态不可知（解析它等于给出一个假的「范围内」结论）。
 */
export interface ScanFinding {
  target: string
  /**
   * out-of-scope   = 确定落在根外（硬性违规，按档位处理）；
   * dynamic        = 含 shell 展开，落点推不出来（走确认）；
   * uncertain-script = 内联脚本里的绝对路径，可能是真实访问也可能是字符串字面量（走确认）。
   */
  reason: 'out-of-scope' | 'dynamic' | 'uncertain-script'
}

/**
 * 从一段脚本里提取**绝对路径字面量**（盘符路径与 UNC）。
 *
 * 为什么只取绝对路径：它们在 Windows 上不存在「相对谁」的歧义，判定准确；
 * 相对路径碎片（`findstr` 的 `video/x-msvideo`、python 代码里的 `a/b.py`）
 * 正是此前误伤的主要来源，一律不取。
 *
 * 存在的意义：分词后「含引号的整段脚本」会被 isPathShaped 整体跳过（避免误伤），
 * 于是 `open('C:/Users/x/…/id_rsa')` 这类真实越界会漏掉，这里把它补回来。
 */
export function extractAbsolutePaths(text: string): string[] {
  const out = new Set<string>()
  const patterns = [
    // 盘符路径：C:\a\b、C:/a/b；遇到空白/引号/括号等终止
    /[A-Za-z]:[\\/][^\s'"()<>|,;]*/g,
    // UNC：\\server\share
    /\\\\[^\s'"()<>|,;]+/g
  ]
  for (const re of patterns) {
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      if (m[0].length >= 3) out.add(m[0])
    }
  }
  return Array.from(out)
}

/**
 * 启发式扫描命令串中的路径型 token，返回「无法保证落在沙箱根内」的目标及其理由。
 *
 * 判定规则（任一条成立即视为不可保证）：
 *  - 路径型 token 含 shell 展开（`%VAR%` / `$VAR`）：展开结果在调用点无法静态解析，
 *    「保证在沙箱内」这一承诺不成立 —— 如 `%USERPROFILE%\notes.txt` 会被 cmd 展开到用户目录；
 *  - 绝对路径落在根外：存在与否都不构成「在范围内」的证据，不再要求真实存在；
 *  - 含 `..`（显式上跳）；
 *  - 相对路径解析后落在根外（含 `~` 展开、符号链接指向根外）。
 *
 * 只有路径型 token 参与判定，`git commit -m "fix a/b"` 这类普通参数不会被误伤。
 * 真正的系统级隔离需要 OS 层沙箱，非本层职责。
 */
/**
 * 命令串分词：按空白与 shell 元字符切分，但**引号内的内容整体保留**（引号本身剥掉）。
 *
 * 旧实现是 `command.split(/[\s;|&()<>"'`]+/)`，它不认引号结构，会把带引号的参数切碎：
 *   - `findstr /c:"splitext"` → 切成 `/c:` 与 `splitext`，`/c:` 又被当绝对路径拒掉；
 *   - `python -c "open('a/b.py')"` → 代码被切成碎片，碎片含 `/` 就按路径判定。
 * 分词不认识引号，后面的路径判定就全是在猜，这是这类误伤的源头。
 */
export function tokenizeCommand(command: string): string[] {
  const out: string[] = []
  let buf = ''
  let quote: '"' | "'" | null = null
  const flush = (): void => {
    if (buf) {
      out.push(buf)
      buf = ''
    }
  }
  for (const ch of command) {
    if (quote) {
      // 引号内不再切分（含空格、分号、括号），只等配对引号收尾
      if (ch === quote) quote = null
      else buf += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/[\s;|&()<>`]/.test(ch)) {
      flush()
      continue
    }
    buf += ch
  }
  flush()
  return out
}

/**
 * 纯转义序列（`\r\n`、`\t`、`\0`…）：是字符串字面量内容，不是路径。
 * 不排除的话，`print('\r\n')` 里的 `\r\n` 会因「含反斜杠」被当相对路径，
 * 又在 Windows 上被解析成盘符根下的 `C:\r\n`，直接判越界。
 */
export function isEscapeSequence(token: string): boolean {
  return /^(?:\\[nrtbfv0'"`\\])+$/.test(token)
}

export async function findEscapingCommandPaths(
  command: string,
  cwd: string,
  root: string
): Promise<ScanFinding[]> {
  let rootNorm = normalizeForCompare(root)
  try {
    rootNorm = normalizeForCompare(await realpath(root))
  } catch {
    // 根不可解析：保持词法比较
  }

  const out: ScanFinding[] = []
  const tokens = tokenizeCommand(command)
  for (const rawToken of tokens) {
    // 引号内的整段脚本：额外扫一遍其中的**绝对路径字面量**。
    // 触发条件是「含代码/引号特征」——这类 token 会被下面的逐片判定整体跳过
    // （isPathShaped 的排除规则），于是 open('C:/Users/…/id_rsa') 这类真实越界会漏掉。
    // 不含这些特征的 token 交给逐片判定即可，避免同一路径被重复上报。
    if (/[\s'"(),;=`]/.test(rawToken)) {
      for (const abs of extractAbsolutePaths(rawToken)) {
        const absNorm = normalizeForCompare(abs)
        const relAbs = relative(rootNorm, absNorm)
        const inside =
          relAbs === '' ||
          (!relAbs.startsWith(`..${sep}`) && relAbs !== '..' && !isAbsolute(relAbs))
        if (!inside) out.push({ target: abs, reason: 'uncertain-script' })
      }
    }
    // 引号内的整段脚本会以「一个含空格的 token」出现，必须再按空白切一次，
    // 才能检出藏在脚本里的越界目标（`powershell -Command "Get-Content $env:USERPROFILE\.ssh\config"`）。
    // 会不会把代码切碎后误判？由 isPathShaped 的排除规则兜住：含括号/引号/逗号的
    // 代码片段不会被当成路径，所以 `open('a/b.py')` 这类碎片会被安全跳过。
    for (const rawPiece of rawToken.split(/\s+/)) {
      // `$c=Get-Content …` / `$x=…`：左值是变量名，不是文件目标，只校验 `=` 右侧。
      // 不做这层剥离时，整个 `$c=Get-Content` 会因「以 $ 开头」被当成动态展开而拒掉。
      const assign = rawPiece.match(/^\$[A-Za-z_][A-Za-z0-9_]*=(.*)$/)
      const token = assign ? assign[1] : rawPiece
      if (!token) continue
      // URL：跳过（http:// 等）
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(token)) continue
      // 纯转义序列（`\r\n`）：字符串内容，不是路径
      if (isEscapeSequence(token)) continue
      const cls = classifyCommandToken(token)
      // 纯开关（`-rf` / `--prefix` / win32 的 `/c` `/all`）：不是路径，跳过。
      if (cls.kind === 'switch') continue
      const value = cls.value
      // shell 展开静态不可解析：无法证明落在沙箱内，直接判越界（理由记 dynamic）。
      if (hasShellExpansion(value)) {
        out.push({ target: value, reason: 'dynamic' })
        continue
      }
      // 只有形如文件系统路径的值才进入越界判定；普通参数与裸文件名不参与。
      if (!isPathShaped(value)) continue
      if (isSafeSink(value)) continue

      const candidate = value.startsWith('~')
        ? join(homedir(), value.slice(1))
        : isAbsolute(value)
          ? value
          : resolve(cwd, value)

      const candNorm = normalizeForCompare(candidate)
      const rel = relative(rootNorm, candNorm)
      const isInside =
        rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
      // 分类器已把非路径 token 挡在外面，故解析到根外即判逃逸：绝对路径、盘符相对路径
      // （`C:file`）、显式上跳（`..`）与 `~` 展开都不再需要额外放宽条件 —— 此前的那些
      // 「放宽」正是漏检 `-o=<path>` 与盘符相对路径的来源。
      if (!isInside) out.push({ target: candidate, reason: 'out-of-scope' })
    }
  }
  return out
}

/** 命令 token 的分类：纯开关、内联带值的开关（取其值）、或普通值。 */
type CommandToken = { kind: 'switch' } | { kind: 'value'; value: string }

/** `-x` / `--long`（不含 `=`）与 `-o=<value>`。 */
const DASH_SWITCH = /^-{1,2}[A-Za-z][A-Za-z0-9_-]*$/
const DASH_SWITCH_VALUE = /^-{1,2}[A-Za-z][A-Za-z0-9_-]*=(.*)$/
/**
 * win32 的 `/x` / `/all`（不含分隔符）与 `/x=<value>`、`/c:<value>`；POSIX 下 `/x` 是绝对路径，不能当开关。
 * 补 `:` 分隔是因为 `findstr /c:"pattern"` 这类写法很常见，引号被分词剥掉后成 `/c:pattern`，
 * 不认它就会落到「含 `/` → 绝对路径」的判定里被拒。
 */
const SLASH_SWITCH = /^\/[A-Za-z][A-Za-z0-9?]*$/
const SLASH_SWITCH_VALUE = /^\/[A-Za-z][A-Za-z0-9?]*[=:](.*)$/

/**
 * 把一个 token 归类，避免「开关」被误当成路径（此前 `/c` 因 `path.isAbsolute('/c') === true`
 * 被判成绝对路径，导致 `cmd /c`、`ipconfig /all` 等在 standard 档被硬拒）。
 * <ul>
 *   <li>`-rf`、`--prefix`、win32 的 `/c` `/all` → 纯开关，跳过；</li>
 *   <li>`-o=<path>`、`--config=<path>`、win32 的 `/x=<path>` → 只校验 `=` 右侧的值；</li>
 *   <li>其余按普通值处理。</li>
 * </ul>
 * 斜杠开关只在 win32 判定：POSIX 下 `/x` 是绝对路径，必须继续按路径校验。
 */
export function classifyCommandToken(token: string): CommandToken {
  const dashValue = token.match(DASH_SWITCH_VALUE)
  if (dashValue) return { kind: 'value', value: dashValue[1] }
  if (process.platform === 'win32') {
    const slashValue = token.match(SLASH_SWITCH_VALUE)
    if (slashValue) return { kind: 'value', value: slashValue[1] }
  }
  if (DASH_SWITCH.test(token)) return { kind: 'switch' }
  if (process.platform === 'win32' && SLASH_SWITCH.test(token)) return { kind: 'switch' }
  return { kind: 'value', value: token }
}

/**
 * 值 token 是否形如文件系统路径：含分隔符、以 `~` 开头、或有盘符前缀（含 `C:file` 这种
 * 盘符相对路径）。只有形如路径的值才进入越界判定 —— 普通参数与裸文件名一律不参与，
 * 从源头避免把开关、或文件名里的 `$`/`%` 误判成越界路径。
 */
export function isPathShaped(value: string): boolean {
  // 含空白、引号或代码/表达式字符的值不是路径：被引号包住的整段脚本
  // （`python -c "…"`、`powershell -Command "…"`）就是这种形态，
  // 不排除的话它会被当成一个巨大路径去解析，于是「含 / 就是越界」。
  // 取舍：脚本内部的路径不再被静态检出 —— 宁可漏检这一种，
  // 也不能把每一段正常脚本都误判成越界（cwd 与高危命令仍由其他层兜住）。
  if (/[\s'"(),;=`]/.test(value)) return false
  return /[\\/]/.test(value) || value.startsWith('~') || /^[A-Za-z]:/.test(value)
}

/**
 * 值 token 是否含「调用点无法静态解析」的 shell 展开：cmd 的 `%VAR%`、POSIX 的 `$VAR`/`${VAR}`。
 * 这类值只有 shell 真正执行时才成形，因此无法证明它落在沙箱内。
 *
 * <p>只在两种位置认定展开，避免把普通文件名里的 `$`/`%` 当成展开（如 `a$config.txt`、
 * `100%x%y.txt`）：变量引用出现在 token 开头，或该 token 本身是路径形态。</p>
 */
export function hasShellExpansion(value: string): boolean {
  // 只有「本身像路径、且含变量展开」的值才可能构成越界目标（`$env:TEMP\x`、`%APPDATA%\a`）。
  // 单独一个 `$f`（foreach 的迭代变量）虽然静态不可知，但把它一律判越界会误伤
  // 所有 PowerShell 脚本 —— 这正是用户反馈的典型故障，故不再对纯变量引用报错。
  if (!isPathShaped(value)) return false
  return /%[A-Za-z_][A-Za-z0-9_]*%/.test(value) || /\$\{?[A-Za-z_]/.test(value)
}
