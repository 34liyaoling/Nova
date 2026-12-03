// ---------------------------------------------------------------------------
// 工具调用准入控制（按资源类别分池限流）
// ---------------------------------------------------------------------------
//
// 事故背景：某次单会话里模型反复调用截图类工具，每次重试都拉起一个浏览器
// 子进程，最终把机器压到无响应。这里给「会拉起子进程 / 外部进程」的调用设
// 全局闸门，避免同一时刻在途的进程型调用无限增长。
//
// 两个池：
// - process：MCP 调用 + run_command（以及所有未归类的新工具），全局在途上限 6；
// - local：文件读写 / 列目录等本机操作，不占 process 名额，只按会话限制并发 8。

/** process 池的全局在途上限。 */
export const MAX_INFLIGHT_PROCESS = 6

/** local 池的单会话并发上限。 */
export const MAX_LOCAL_PER_CONVERSATION = 8

import { LOCAL_TOOL_NAMES } from '@shared/toolContract'

/**
 * 走 local 池的内置工具：纯本机文件操作，不拉起子进程。
 *
 * <p>名单来自工具契约（@shared/toolContract.json 的 pool 字段），不再手写。
 * `get_task_output` / `kill_task` 只是读日志文件、给已有进程发信号，不再新建
 * 子进程，因此归 local 池——否则一次 600 秒的轮询会长期占住 process 名额。</p>
 */
const LOCAL_TOOLS = new Set(LOCAL_TOOL_NAMES)

/**
 * 工具 → 资源类别。
 *
 * 未归类的新工具默认进 process 池（保守）：宁可多限，不可漏限——process 池
 * 承载的正是子进程 / MCP 这类真正会耗尽机器资源的调用。MCP 工具（`mcp__` /
 * `mcp_ro__` 前缀）不在这里显式列出，同样由「默认 process」兜住。
 */
export function classifyTool(toolName: string): 'process' | 'local' {
  return LOCAL_TOOLS.has(toolName) ? 'local' : 'process'
}

/** process 池当前在途数。 */
let inflightProcess = 0

/** local 池按会话计数；会话结束后 release 会把计数降为 0 的键删掉。 */
const inflightLocalByConversation = new Map<number, number>()

/**
 * conversationId 缺失时的 local 兜底计数。
 *
 * 单独计数而不用 `Map<undefined, number>`，避免按 undefined 建键后键无限增长。
 */
let inflightLocalUnscoped = 0

/** 准入结果：拿到名额时返回幂等的 release。 */
export type AdmissionResult =
  | { ok: true; release: () => void }
  | { ok: false; error: string }

/** 规范化会话键：只有有限数字才当作有效会话，其余一律走兜底计数。 */
function conversationKey(conversationId?: number): number | undefined {
  return typeof conversationId === 'number' && Number.isFinite(conversationId)
    ? conversationId
    : undefined
}

/**
 * 申请一个执行名额。
 *
 * 拿不到名额时返回可读的中文错误，由调用方作为工具结果回灌模型（不抛异常，
 * 回合要继续）。拿到名额后**必须**在 finally 中 release，且 release 幂等：
 * 重复调用只归还一次，避免名额泄漏。
 */
export function tryAcquire(
  toolName: string,
  conversationId?: number
): AdmissionResult {
  if (classifyTool(toolName) === 'process') {
    if (inflightProcess >= MAX_INFLIGHT_PROCESS) {
      return {
        ok: false,
        error: `工具运行时繁忙（全局并发上限 ${MAX_INFLIGHT_PROCESS}），本次未执行；请稍后重试或改用其它方式`
      }
    }
    inflightProcess += 1
    let released = false
    return {
      ok: true,
      release: () => {
        if (released) return
        released = true
        inflightProcess -= 1
      }
    }
  }

  const key = conversationKey(conversationId)
  const current =
    key === undefined ? inflightLocalUnscoped : (inflightLocalByConversation.get(key) ?? 0)
  if (current >= MAX_LOCAL_PER_CONVERSATION) {
    return {
      ok: false,
      error: `工具运行时繁忙（单会话并发上限 ${MAX_LOCAL_PER_CONVERSATION}），本次未执行；请稍后重试或改用其它方式`
    }
  }

  if (key === undefined) {
    inflightLocalUnscoped += 1
  } else {
    inflightLocalByConversation.set(key, current + 1)
  }

  let released = false
  return {
    ok: true,
    release: () => {
      if (released) return
      released = true
      if (key === undefined) {
        inflightLocalUnscoped = Math.max(0, inflightLocalUnscoped - 1)
        return
      }
      const remaining = (inflightLocalByConversation.get(key) ?? 1) - 1
      if (remaining <= 0) inflightLocalByConversation.delete(key)
      else inflightLocalByConversation.set(key, remaining)
    }
  }
}

/** 仅测试用：清空所有计数，避免用例之间互相影响。 */
export function __resetForTest(): void {
  inflightProcess = 0
  inflightLocalByConversation.clear()
  inflightLocalUnscoped = 0
}
