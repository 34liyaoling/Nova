/**
 * Agent 单轮任务耗时（Trae 式「用时 12 秒」）。
 *
 * 计时由 chatStore 在流式期间记录；会话刷新拿到落库消息后，按「该轮最后一条
 * assistant 消息 id」写入 localStorage，历史渲染据此回显。消息 id 全局唯一且
 * 不复用，故直接以 id 作 key；条目数超上限时淘汰最早写入的若干条。
 */
const STORAGE_KEY = 'nova_run_durations'
const MAX_ENTRIES = 300

type DurationMap = Record<string, number>

function readMap(): DurationMap {
  if (typeof window === 'undefined') return {}
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as DurationMap) : {}
  } catch {
    return {}
  }
}

function writeMap(map: DurationMap): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map))
  } catch {
    // 存储不可用（隐私模式 / 配额）时静默忽略：仅影响耗时回显
  }
}

/** 记录一轮任务的耗时，key 取该轮最后一条 assistant 消息 id。 */
export function saveRunDuration(messageId: number, ms: number): void {
  if (!messageId || ms <= 0) return
  const map = readMap()
  map[String(messageId)] = ms
  const keys = Object.keys(map)
  if (keys.length > MAX_ENTRIES) {
    for (const key of keys.slice(0, keys.length - MAX_ENTRIES)) {
      delete map[key]
    }
  }
  writeMap(map)
}

/** 读取某轮任务的耗时（毫秒）；无记录返回 null。 */
export function getRunDuration(messageId: number | null | undefined): number | null {
  if (!messageId) return null
  const ms = readMap()[String(messageId)]
  return typeof ms === 'number' && ms > 0 ? ms : null
}

/** 人类可读耗时：不足 1 分钟 →「12 秒」，否则「1 分 20 秒」。 */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1000))
  if (totalSeconds < 60) return `${totalSeconds} 秒`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return seconds === 0 ? `${minutes} 分` : `${minutes} 分 ${seconds} 秒`
}