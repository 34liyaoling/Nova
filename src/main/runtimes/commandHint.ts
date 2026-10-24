/**
 * 「命令失败是不是因为缺运行时」的判定。
 *
 * <p>抽成独立模块而不是内联在 fileHandlers 里，有两个原因：</p>
 * <ol>
 *   <li>它是纯函数（入参是命令 + 执行结果），不依赖 Electron，可以直接单测；</li>
 *   <li>fileHandlers 已经两千多行，判定与提示文案属于可独立演进的领域知识。</li>
 * </ol>
 *
 * <p><b>两道闸</b>：① 退出码非 0 且 stderr 命中「命令找不到」的方言；② 命令里确实调用了某个已知运行时。
 * 只有两道都过才给提示——宁可少提示，也不要对普通报错乱下结论（例如 Python 的 ModuleNotFoundError
 * 说明 Python 明明装好了，绝不能说"没装 Python"）。</p>
 */

export type RuntimeKind = 'python' | 'node' | 'java' | 'git'

/** 可执行名 → 运行时归类。 */
const RUNTIME_BY_BIN: Record<string, RuntimeKind> = {
  python: 'python',
  python3: 'python',
  py: 'python',
  pip: 'python',
  pip3: 'python',
  node: 'node',
  npm: 'node',
  npx: 'node',
  yarn: 'node',
  pnpm: 'node',
  java: 'java',
  javac: 'java',
  mvn: 'java',
  gradle: 'java',
  git: 'git'
}

/**
 * 「命令找不到」的几种方言。
 *
 * <p>cmd 是 9009 + 中文「不是内部或外部命令」；PowerShell 是 CommandNotFoundException
 * 或「无法将…项识别为」；bash 是 127 + command not found。三者都要覆盖，
 * 否则换个 shell 提示就消失了。</p>
 */
const MISSING_COMMAND_SIGNATURES = [
  'is not recognized as an internal or external command',
  '不是内部或外部命令',
  'command not found',
  'CommandNotFoundException',
  '无法将'
]

const RUNTIME_HINTS: Record<RuntimeKind, string> = {
  python:
    '本机没有可用的 Python，这条命令无法执行。可选：① 请用户安装 Python 3.13 后重试；② 改用系统自带的 PowerShell 或内置 Node 完成同样的事；③ 换一种不依赖 Python 的做法。',
  node:
    '本机没有完整的 Node 运行时（npm / npx 不可用）。可以写单文件 JS 用内置 Node 直接运行，或改用系统自带脚本能力。',
  java:
    '本机没有可用的 Java，且 Nova 不支持安装 JDK。请直接说明这项任务需要 Java 环境，或改用其他方式实现。',
  git: '本机没有可用的 git，这条命令无法执行。'
}

/** 命令 → 运行时的判定结果，供调用方拼进工具结果。 */
export interface RuntimeHint {
  runtime: RuntimeKind
  /** 给模型与用户共用的一句话建议（第一句适合放折叠行）。 */
  hint: string
}

/**
 * 判定并生成提示。返回 null 表示"这不是缺运行时导致的失败"或"判断不了"。
 *
 * @param command 模型提交的原始命令（未加 chcp 前缀）
 * @param exitCode 退出码；null 表示超时/被取消/被信号杀死
 * @param stderr 标准错误（已解码）
 */
export function detectRuntimeHint(
  command: string,
  exitCode: number | null,
  stderr: string
): RuntimeHint | null {
  if (exitCode === 0 || exitCode === null) return null
  if (!stderr) return null
  if (!MISSING_COMMAND_SIGNATURES.some((sig) => stderr.includes(sig))) return null

  const runtime = findRuntimeInCommand(command)
  if (!runtime) return null
  return { runtime, hint: RUNTIME_HINTS[runtime] }
}

/**
 * 扫描命令里的可执行名。
 *
 * <p>不只取首个词，因为模型常写 `cd sub && python a.py`、`npm install`，
 * 首个词可能是 `cd`。这里扫全部 token，取第一个已知运行时。</p>
 */
export function findRuntimeInCommand(command: string): RuntimeKind | null {
  for (const token of command.split(/[\s|&;()]+/)) {
    const bin = token
      .replace(/^["']|["']$/g, '')
      .replace(/^.*[\\/]/, '')
      .replace(/\.exe$/i, '')
      .toLowerCase()
    const runtime = RUNTIME_BY_BIN[bin]
    if (runtime) return runtime
  }
  return null
}

/** 供调用方在需要时直接取文案。 */
export function runtimeHintText(runtime: RuntimeKind): string {
  return RUNTIME_HINTS[runtime]
}
