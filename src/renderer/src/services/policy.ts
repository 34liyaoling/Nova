import { API_BASE_URL } from '@/utils/constants'
import { apiGet } from './api'

/**
 * 服务端权限策略快照。
 *
 * <p>权限页里的「后端审批等待时间」必须从这里读，不能写死：那个值来自服务端
 * `agent.approval.timeout-seconds`，运维改过配置后前端无从得知。写死就等于
 * 给用户看一个可能早就过期的数字。</p>
 */
export interface AgentPolicySnapshot {
  /** 审批卡在服务端最多等待多少秒，超时按拒绝处理。 */
  approvalTimeoutSeconds: number
  /** 市场专家（插件市场 type=agent）总开关；缺失/拉取失败时前端按 false 处理。 */
  marketAgentEnabled: boolean
}

export function getAgentPolicy(): Promise<AgentPolicySnapshot> {
  // skipRefresh：这是一次**只读展示**，401（未登录/过期）不该触发续期与登出广播。
  // 打开设置页看一眼权限就把用户踢下线，代价远大于「这一行显示成『由服务端配置』」。
  return apiGet<AgentPolicySnapshot>(`${API_BASE_URL}/agent/policy`, { skipRefresh: true })
}
