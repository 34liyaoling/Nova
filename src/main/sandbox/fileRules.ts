import { homedir } from 'os'
import { basename, resolve, sep } from 'path'

/**
 * 文件路径规则表 —— 「哪些位置该拦、拦到什么程度」的唯一来源。
 *
 * <h3>为什么是规则表而不是一个敏感路径判断</h3>
 * 最初这里是一个 `isSensitivePath(path): boolean`。它有两个说不清的地方：
 * <ol>
 *   <li><b>没有操作维度</b>：`~/.aws/` 里读配置是日常，改它才是事故，
 *       一个布尔只能二选一；</li>
 *   <li><b>没有来历</b>：一条规则从哪来、能不能被用户覆盖、升级时怎么迁移，
 *       代码里写死的正则全都答不上来。</li>
 * </ol>
 * 所以改成「路径匹配 + 三操作 × 三判定 + 来源标记」的数据结构。
 *
 * <h3>判定三态</h3>
 * - `allow`：直接放行（例如项目内写文件、`~/.aws` 的读取）
 * - `ask`：问一次（例如 `~/.ssh` 的读取、任何 `.env` 的读取）
 * - `deny`：直接拒（例如删 `.ssh` 目录）
 *
 * <p>规则只表达**例外**。没命中任何规则时返回 `null`，由调用方按沙箱范围决定 ——
 * 这样"默认策略"仍然只有一处定义（工作目录内放行、外头按范围判），规则不重复实现它。</p>
 *
 * <h3>规则从哪来</h3>
 * 内建这份是**生态通用约定**：SSH/GPG 私钥、云厂商 CLI 凭据、包管理器 token、
 * 浏览器密码库、Windows 凭据库。这些路径在 OWASP 的密钥管理指南、各类凭据扫描工具的
 * 默认规则、各语言官方 `.gitignore` 模板里都是公开内容，不依赖任何特定产品。
 */

export type FileOp = 'read' | 'write' | 'delete'
export type Verdict = 'allow' | 'ask' | 'deny'

/** 匹配方式：目录前缀 / 完整路径 / 任意位置同名文件 / 同名前缀 / 扩展名。 */
export type FileRuleMatch =
  | { kind: 'dir'; path: string }
  | { kind: 'file'; path: string }
  | { kind: 'basename'; name: string }
  | { kind: 'basenamePrefix'; prefix: string }
  | { kind: 'suffix'; suffix: string }

export interface FileRule {
  /** 稳定 id：用户覆盖/删除规则时按它定位。 */
  id: string
  match: FileRuleMatch
  read: Verdict
  write: Verdict
  delete: Verdict
  /** 一句人话，用来在设置页解释"为什么要管它"。 */
  note: string
}

/** 私钥类：读了就等于泄露，三态全问。 */
const SECRET_ALL_ASK: Pick<FileRule, 'read' | 'write' | 'delete'> = {
  read: 'ask',
  write: 'ask',
  delete: 'ask'
}

/** 凭据/配置类：读是日常（AI 要照着配置干活），改和删才要问。 */
const CREDENTIAL_READ_OK: Pick<FileRule, 'read' | 'write' | 'delete'> = {
  read: 'allow',
  write: 'ask',
  delete: 'ask'
}

/** 内建规则。按「读了就泄露 → 只读无妨」从紧到松排列，便于人工审阅。 */
export const PRESET_FILE_RULES: readonly FileRule[] = [
  // ── 私钥与证书：连读都要问 ────────────────────────────────────────────
  { id: 'p-ssh-dir', match: { kind: 'dir', path: '~/.ssh' }, ...SECRET_ALL_ASK, note: 'SSH 私钥与 known_hosts' },
  { id: 'p-ssh-key', match: { kind: 'basenamePrefix', prefix: 'id_' }, ...SECRET_ALL_ASK, note: 'SSH 私钥文件' },
  { id: 'p-gpg-dir', match: { kind: 'dir', path: '~/.gnupg' }, ...SECRET_ALL_ASK, note: 'GPG 私钥环' },
  { id: 'p-gpg-dir2', match: { kind: 'dir', path: '~/.gpg' }, ...SECRET_ALL_ASK, note: 'GPG 私钥环' },
  { id: 'p-pem', match: { kind: 'suffix', suffix: '.pem' }, ...SECRET_ALL_ASK, note: '证书/私钥文件' },
  { id: 'p-key', match: { kind: 'suffix', suffix: '.key' }, ...SECRET_ALL_ASK, note: '私钥文件' },
  { id: 'p-pfx', match: { kind: 'suffix', suffix: '.pfx' }, ...SECRET_ALL_ASK, note: 'PKCS#12 密钥库' },
  { id: 'p-p12', match: { kind: 'suffix', suffix: '.p12' }, ...SECRET_ALL_ASK, note: 'PKCS#12 密钥库' },
  { id: 'p-kdbx', match: { kind: 'suffix', suffix: '.kdbx' }, ...SECRET_ALL_ASK, note: '密码库文件' },

  // ── 环境变量文件：真实密钥的常见落脚点 ──────────────────────────────
  { id: 'p-dotenv', match: { kind: 'basename', name: '.env' }, ...SECRET_ALL_ASK, note: '环境变量（常含真实密钥）' },
  { id: 'p-dotenv-variant', match: { kind: 'basenamePrefix', prefix: '.env.' }, ...SECRET_ALL_ASK, note: '环境变量分支文件' },

  // ── 浏览器保存的密码与 Cookie ───────────────────────────────────────
  { id: 'p-browser-login', match: { kind: 'basename', name: 'Login Data' }, ...SECRET_ALL_ASK, note: '浏览器保存的密码' },
  { id: 'p-browser-cookies', match: { kind: 'basename', name: 'Cookies' }, ...SECRET_ALL_ASK, note: '浏览器 Cookie' },
  { id: 'p-browser-localstate', match: { kind: 'basename', name: 'Local State' }, ...SECRET_ALL_ASK, note: '浏览器加密密钥' },
  { id: 'p-firefox-key', match: { kind: 'basename', name: 'key4.db' }, ...SECRET_ALL_ASK, note: '浏览器密码库密钥' },
  { id: 'p-firefox-logins', match: { kind: 'basename', name: 'logins.json' }, ...SECRET_ALL_ASK, note: '浏览器保存的密码' },

  // ── 云厂商与容器编排凭据：读允许，改删要问 ──────────────────────────
  { id: 'p-aws', match: { kind: 'dir', path: '~/.aws' }, ...CREDENTIAL_READ_OK, note: 'AWS 凭据与配置' },
  { id: 'p-azure', match: { kind: 'dir', path: '~/.azure' }, ...CREDENTIAL_READ_OK, note: 'Azure 凭据' },
  { id: 'p-gcloud', match: { kind: 'dir', path: '~/.config/gcloud' }, ...CREDENTIAL_READ_OK, note: 'Google Cloud 凭据' },
  { id: 'p-kube', match: { kind: 'dir', path: '~/.kube' }, ...CREDENTIAL_READ_OK, note: 'Kubernetes 集群凭据' },
  { id: 'p-docker', match: { kind: 'dir', path: '~/.docker' }, ...CREDENTIAL_READ_OK, note: '容器仓库登录信息' },
  { id: 'p-terraform', match: { kind: 'dir', path: '~/.terraform.d' }, ...CREDENTIAL_READ_OK, note: 'Terraform 凭据' },

  // ── 包管理器与版本控制 token ────────────────────────────────────────
  { id: 'p-netrc', match: { kind: 'basename', name: '.netrc' }, ...CREDENTIAL_READ_OK, note: '网络登录凭据' },
  { id: 'p-npmrc', match: { kind: 'basename', name: '.npmrc' }, ...CREDENTIAL_READ_OK, note: 'npm 发布 token' },
  { id: 'p-pypirc', match: { kind: 'basename', name: '.pypirc' }, ...CREDENTIAL_READ_OK, note: 'PyPI 发布 token' },
  { id: 'p-gitcred', match: { kind: 'basename', name: '.git-credentials' }, ...CREDENTIAL_READ_OK, note: 'Git 明文凭据' },
  { id: 'p-credentials', match: { kind: 'basenamePrefix', prefix: 'credentials' }, ...CREDENTIAL_READ_OK, note: '通用凭据文件' },

  // ── 系统凭据库 ──────────────────────────────────────────────────────
  { id: 'p-win-cred', match: { kind: 'dir', path: '~/AppData/Local/Microsoft/Credentials' }, ...SECRET_ALL_ASK, note: 'Windows 凭据库' },
  { id: 'p-win-cred-roaming', match: { kind: 'dir', path: '~/AppData/Roaming/Microsoft/Credentials' }, ...SECRET_ALL_ASK, note: 'Windows 凭据库' }
]

/** 展开 `~` 并按平台归一（Windows 下比较忽略大小写）。 */
function normalize(p: string): string {
  let out = p.trim()
  if (out === '~') out = homedir()
  else if (out.startsWith('~/') || out.startsWith('~\\')) out = homedir() + out.slice(1)
  out = resolve(out)
  return process.platform === 'win32' ? out.toLowerCase() : out
}

/** 匹配得分：越具体的规则越优先（同等时后加入的赢，便于用户覆盖内建）。 */
function scoreOf(m: FileRuleMatch): number {
  switch (m.kind) {
    case 'dir':
      return 100 + normalize(m.path).split(/[\\/]/).filter(Boolean).length
    case 'file':
      return 100 + normalize(m.path).split(/[\\/]/).filter(Boolean).length
    case 'basename':
    case 'basenamePrefix':
      return 50
    case 'suffix':
      return 10
  }
}

function matches(m: FileRuleMatch, target: string, lowTarget: string): boolean {
  switch (m.kind) {
    case 'dir': {
      const dir = normalize(m.path)
      return lowTarget === dir || lowTarget.startsWith(dir.endsWith(sep) ? dir : dir + sep)
    }
    case 'file':
      return lowTarget === normalize(m.path)
    case 'basename': {
      const name = process.platform === 'win32' ? m.name.toLowerCase() : m.name
      return basename(target).toLowerCase() === name.toLowerCase()
    }
    case 'basenamePrefix': {
      const prefix = m.prefix.toLowerCase()
      return basename(target).toLowerCase().startsWith(prefix)
    }
    case 'suffix': {
      const suffix = m.suffix.toLowerCase()
      return target.toLowerCase().endsWith(suffix)
    }
  }
}

/**
 * 查一个路径在一次操作下的规则结论。
 *
 * @returns 命中的判定；`null` = 没有任何规则覆盖它，交给调用方按沙箱范围决定。
 */
export function matchFileRule(
  target: string,
  op: FileOp,
  rules: readonly FileRule[] = PRESET_FILE_RULES
): { verdict: Verdict; rule: FileRule } | null {
  if (typeof target !== 'string' || !target.trim()) return null
  const lowTarget = normalize(target)

  let best: { verdict: Verdict; rule: FileRule } | null = null
  let bestScore = -1
  for (const rule of rules) {
    if (!matches(rule.match, target, lowTarget)) continue
    const score = scoreOf(rule.match)
    // 用 `>=`：同分时后出现的覆盖先出现的，用户规则因此能盖住内建规则。
    if (score >= bestScore) {
      bestScore = score
      best = { verdict: rule[op], rule }
    }
  }
  return best
}

/** 规则列表的可读表述（设置页/日志用，不给模型看）。 */
export function describeRule(rule: FileRule): string {
  const m = rule.match
  switch (m.kind) {
    case 'dir':
      return `目录 ${m.path} 及其子项`
    case 'file':
      return `文件 ${m.path}`
    case 'basename':
      return `任意位置名为 ${m.name} 的文件`
    case 'basenamePrefix':
      return `任意位置以 ${m.prefix} 开头的文件`
    case 'suffix':
      return `任意位置以 ${m.suffix} 结尾的文件`
  }
}
