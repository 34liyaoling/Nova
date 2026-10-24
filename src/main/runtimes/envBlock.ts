/**
 * 环境事实块的渲染。
 *
 * <p>这块文本每轮都会被追加到**最后一条用户消息尾部**，所以它有三个硬约束：</p>
 *
 * <ol>
 *   <li><b>字节确定</b>：字段顺序固定、不含时间戳/磁盘剩余/当前时间/git 状态、
 *       路径统一正斜杠。任何抖动都会让"同一会话第二轮"与第一轮不共享前缀。</li>
 *   <li><b>极短</b>：≤ 7 行、≤ 120 token。这是每轮都要付的固定成本。</li>
 *   <li><b>只放事实，不放规则</b>："不要 pip install""不要 npm" 这类指令属于系统提示词，
 *       不该由客户端注入（常量走配置、变量走注入）。</li>
 * </ol>
 *
 * <p>唯一允许的"约束夹带"是 `java: 无（本机不提供安装）`：只写"未安装"时，
 * 模型大概率会去试 `choco install` / `wsl --install`，带上"不提供安装"才知道路封死了。</p>
 */
import { createHash } from 'crypto'
import { probeAll, type ProbeResult, type RuntimeInfo } from './probe'

export interface EnvBlock {
  text: string
  hash: string
}

let cachedBlock: EnvBlock | null = null

/**
 * 取环境事实块。命中同 hash 时直接返回上一次的字符串对象，
 * 保证"内容没变 ⇒ 字节完全一致"不依赖格式化代码的稳定性。
 */
export function getEnvBlock(): EnvBlock {
  const probe = probeAll()
  const text = renderEnvBlock(probe)
  const hash = envBlockHash(text)

  if (cachedBlock && cachedBlock.hash === hash) return cachedBlock
  cachedBlock = { text, hash }
  return cachedBlock
}

/** 环境变化（安装/卸载运行时）后清缓存，下一轮会带新块。 */
export function invalidateEnvBlock(): void {
  cachedBlock = null
}

export function envBlockHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
}

/**
 * 渲染事实块。
 *
 * <p>注意<b>不含工作目录</b>：`buildWorkingDirHeader()` 已经把它放进 system 提示词，
 * 这里再写一遍等于在同一份上下文里说两遍。</p>
 */
export function renderEnvBlock(p: ProbeResult): string {
  const lines: string[] = []
  const shell = p.shell.powershell
    ? `${p.shell.default}（PowerShell ${p.shell.powershell} 可用）`
    : p.shell.default

  lines.push('## 本机环境（自动注入，无需向用户重复询问）')
  lines.push(`系统: ${p.os.label} ${p.os.arch} · Shell: ${shell}`)
  lines.push('可用运行时:')
  lines.push(`- python: ${describePython(p.runtimes.python)}`)
  lines.push(`- node: ${describeNode(p.runtimes.node)}`)
  lines.push(`- java: ${describeJava(p.runtimes.java)}`)
  lines.push(`- git: ${describeGit(p.runtimes.git)}`)
  // 抄 Cursor 的写法：不声明这句，模型会把过期快照当当前真相。
  lines.push('以上为会话开始时的快照，不会自动更新；需要最新状态请直接运行命令确认')

  return lines.join('\n')
}

function describePython(info: RuntimeInfo): string {
  switch (info.status) {
    case 'custom':
      return `${info.version ?? '版本未知'} · 用户指定`
    case 'managed':
      // 私有运行时的绝对路径要写出来：模型可以直接用 uv / 绝对路径调用，
      // 不必猜 PATH 里到底解析到哪一个。
      return `${info.version ?? '版本未知'} · Nova 私有 · ${info.path ?? ''}`.trim()
    case 'system':
      return info.version
        ? `${info.version} · 系统（版本由路径推断）`
        : `系统（版本未知）${info.path ? ` · ${info.path}` : ''}`
    case 'broken':
      return '异常（目录不完整，需重装）'
    default:
      return '无'
  }
}

function describeNode(info: RuntimeInfo): string {
  switch (info.status) {
    case 'custom':
      return `${info.version ?? '版本未知'} · 用户指定`
    case 'managed':
      return `${info.version ?? '版本未知'} · Nova 私有`
    case 'electron':
      // "无 npm" 必须说，否则模型会建议 npm install 然后失败。
      return `${info.version ?? '版本未知'} · Electron 内置（仅脚本，无 npm）`
    case 'system':
      return `${info.version ?? ''} 系统`.trim()
    case 'broken':
      return '异常（目录不完整，需重装）'
    default:
      return '无'
  }
}

function describeJava(info: RuntimeInfo): string {
  switch (info.status) {
    case 'custom':
      return `${info.version ?? '版本未知'} · 用户指定`
    case 'system':
      return `${info.version ?? '版本未知'} · 系统`
    case 'managed':
      return `${info.version ?? '版本未知'} · Nova 私有`
    case 'broken':
      return '异常（目录不完整）'
    default:
      // 括号里那几个字是刻意的：见文件头注释。
      return '无（本机不提供安装）'
  }
}

function describeGit(info: RuntimeInfo): string {
  switch (info.status) {
    case 'custom':
      return `${info.version ?? '版本未知'} · 用户指定`
    case 'managed':
      return `${info.version ?? '版本未知'} · Nova 私有`
    case 'system':
      return info.version ? `${info.version} · 系统` : '系统（版本未探测）'
    case 'broken':
      return '异常'
    default:
      return '无'
  }
}
