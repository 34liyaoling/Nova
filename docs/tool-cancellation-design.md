# 工具取消与窗口关闭安全设计（Tool Cancellation Design）

> 状态：**已实施**（2026-10-13 当晚完成，类型检查 + electron-vite build 全绿）
> 日期：2026-10-13
> 背景：审计确认「终止任务不终止正在执行的工具」「关窗无任务检查」两个 P1 问题。

## 9. 实施记录（2026-10-13）

| 层 | 文件 | 改动 |
|---|---|---|
| 主进程 | `main/ipc/fileHandlers.ts` | 命令注册表 `runningCommands`（会话→子进程集合）；`execWithTimeout` 登记/反注册 + 取消死因标记（stderr 追加 `[Process terminated: user cancelled]`）；新 IPC `tool:cancel-running-commands`；导出 `killRunningCommandsForConversation` / `killAllRunningCommands` |
| 主进程 | `main/mcp/McpClient.ts` | `inflightByConv` 在途登记；`request()` 统一 settle 出口清理；`cancelByConversation()` 发 `notifications/cancelled` + 本地 reject；`stop()` 清理 inflight |
| 主进程 | `main/mcp/McpManager.ts` | conversationId 全链路透传至 `client.callTool`；`cancelConversationTools()` 聚合各 server |
| 主进程 | `main/ipc/mcpHandlers.ts` | 新 IPC `mcp:cancel-tools` |
| 主进程 | `main/index.ts` | close 拦截 + 确认流程（`app:confirm-quit` 询问 / `app:quit` 放行 / 5s 超时放行）；`will-quit` 与 `render-process-gone` 双兜底 `killAllRunningCommands()` |
| 桥接 | `preload/index.ts` + `index.d.ts` | `cancelRunningCommands` / `mcp.cancelTools` / `onConfirmQuit` / `app.quit` + 类型 |
| 渲染层 | `services/tools.ts` | `executeTool` / `executeAndSubmitTool` 加 `signal` 三道闸（不启动 / 不执行 / 不提交）；`ToolRunOutcome.cancelled` |
| 渲染层 | `stores/chatStore.ts` | `cancelStream` 重排（先杀本地工具 → 断 SSE → 后端 /cancel）；`StreamingStatus` 加 `cancelling`；两段式幂等（再点=force）；主管/子代理路径透传 signal；`ToolExecOutcome.cancelled` |
| 渲染层 | `App.tsx` | 订阅 `onConfirmQuit`：有活跃任务弹确认框，确认后逐会话 cancelStream 再 `app.quit` |
| 渲染层 | `StreamingMessage.tsx` / `ChatInput.tsx` / `StepTimeline.tsx` / `tools/ToolCallCard.tsx` / `chatStore.InspectedToolInfo` | cancelling 态文案与转圈；工具卡片「已取消」档位（灰点，非红色错误） |

验证：`tsc --noEmit`（web + node 双配置）零错误；`electron-vite build` 全量通过。
待实机验证项：见 §8（run_command 中断 / MCP 取消通知 / 关窗确认落库 / 迟到取消竞态 / 多会话隔离）。

---

## 1. 问题回顾

| # | 问题 | 现状 |
|---|------|------|
| P1-1 | 终止任务不终止正在执行的工具 | `cancelStream` 只 abort SSE + POST /cancel；`executeAndSubmitTool` 全链路无 AbortSignal；`run_command` 仅超时 killProcessTree；MCP callTool 超时只 reject 不发取消通知 |
| P1-2 | 关窗无任务检查 | 主进程无 close 拦截、renderer 无 beforeunload；关窗后后端 agent 跑完白烧 token，run_command 子进程成孤儿 |
| P2 | MCP 取消不传播 | server 内任务继续跑 |
| P3 | 已取消回合仍接收工具结果提交 | 无效流量，有存活守卫无 UI 危害 |

## 2. 业界参考（调研结论）

### 2.1 MCP 官方规范（Cancellation）
- stdio 传输**必须**用 `notifications/cancelled` 通知（`{ requestId, reason }`），即发即忘；
- 接收方 SHOULD 停止处理；**MAY 忽略**（请求未知 / 已完成 / 不可取消）；
- 发送方应忽略取消之后迟到的响应 —— 竞态是规范内预期行为。

### 2.2 Claude Code（与 Nova 架构最同构：客户端执行工具）
- **单一 AbortController 贯穿整个 loop**，所有并行动作共享同一个 signal；
- 检查点放在「每个要开始新工作的位置」（启动新工具前检查 `signal.aborted`）；
- 两种取消姿势：① 主动检查 signal 返回合成取消结果；② 把 signal 传给底层 API
  （`fetch` / `child_process.spawn` 原生支持 signal）→ 真正中断在飞的操作；
- 中断时**不留悬空 tool_use**：每个 tool_use 都要合成对应 tool_result。

### 2.3 Rowboat：两段式停止
- 第一次停止 = graceful（AbortSignal + SIGTERM 子进程）；
- 第二次停止 = force（SIGKILL + 强制断开 MCP）；
- AbortRegistry 按运行实例管理 AbortController。

### 2.4 取消语义共识（EgoistAI《Cancellation Semantics for AI Agent Tools》）
- 「取消按钮改变意图，不逆转现实」——副作用开始后粗暴终止可能比让它跑完更糟；
- **不可中断的不是工具，是提交点（commit point）**；
- 微小临界区（原子写）内不检查取消：完成原子转换、记录、再响应信号；
- 每工具声明取消边界：`before-commit | after-checkpoint | never`。

## 3. 设计决策：为什么不用静态白名单

用户提问「做检查还是做白名单」。结论：**都不做静态白名单，改为「分层取消语义 + 每工具取消策略」**。

| 白名单的缺陷 | 说明 |
|---|---|
| 只回答"能不能"，不回答"怎么中断" | run_command 的正确取消是 kill 进程树，MCP 是发协议通知，文件写是保护提交点 —— 三者动作完全不同，白名单给不出动作 |
| MCP 工具动态注册 | 工具名前缀 `mcp__<server>__<tool>` 无法预先枚举，新装 server 白名单就失效 |
| 同一工具不同阶段语义不同 | run_command 启动前 = 不启动；运行中 = kill；收集输出阶段 = 不可中断。静态名单表达不了阶段 |

替代方案本质上是「**带动作的白名单**」：分类依据是**副作用边界**（工具实现自己声明），而不是工具名（外部硬编码）。新增工具 / MCP 工具天然获得默认策略（协作式取消），无需维护名单。

## 4. 核心设计：三层取消架构

### 第 1 层：信号贯穿（AbortSignal Plumbing）

```
用户点停止
  └─ cancelStream(convId)                     [chatStore]
       ├─ ① cancelLocalTools(convId)          [新增：IPC 通知主进程]
       │     ├─ command:cancel(convId)        → killProcessTree(所有在跑命令)
       │     └─ mcp:cancel-tools(convId)      → notifications/cancelled
       ├─ ② abortController.abort()           [SSE 中断，信号传播给后续检查点]
       ├─ ③ POST /conversations/{id}/cancel   [后端翻标志、落库 interrupted]
       └─ ④ 状态机进入 cancelling → cancelled
```

- `run.abortController.signal` 是唯一取消信号源，从 `sendMessage` 创建后贯穿：
  `onToolCalls` / `onAgentToolExecute`（子代理路径）→ `executeAndSubmitTool` → `executeTool`。
- IPC invoke 无法传 signal，主进程侧取消走**显式 cancel channel**（按 conversationId 粒度；
  同一会话同时只有一个回合，工具串行，convId 粒度足够）。

### 第 2 层：每类工具的取消策略（cancellation policy）

| 工具 | 策略名 | 副作用边界 | 取消动作 |
|---|---|---|---|
| `read_file` / `list_directory` / `run_skill` | `cooperative` | 无 | 执行前检查 `signal.aborted` → 返回「已取消」；本身瞬时，几乎不会撞上 |
| `write_file` / `edit_file` | `atomic-commit` | 单次原子写 | **执行前**检查 aborted；**一旦开始写就写完**（临界区不检查，避免半成品文件 —— 中断比写完更糟）。执行体 <100ms，用户无感知 |
| `run_command` | `force-kill` | 进程边界 | kill 进程树（Windows `taskkill /T /F`）+ **收集已产生的 stdout/stderr**，结果标记「用户中断」 |
| MCP `callTool` | `protocol-cancel` | 协议层 | 发 `notifications/cancelled`（MCP 标准）→ 3s grace period 无响应则客户端侧 reject「已取消」。server 内是否真停不可控，协议义务已尽 |

关键点：**run_command 用 kill 而不是"让它跑完"**。命令的副作用发生在命令内部（git commit、
npm install……），Nova 无法回滚也无法等待 —— 用户明确说停，唯一正确动作是杀掉并如实回报
已产生的输出。这与「保护 write_file 提交点」不矛盾：前者没有可保护的提交点，后者有。

### 第 3 层：两段式停止 + 取消可观测

- 状态机新增 `cancelling` 中间态：
  `running → (点停止) → cancelling → (工具取消完成 / grace period 到) → cancelled`
- `cancelling` 期间停止按钮变为「正在取消…」，仍可点击 = **强制终止**
  （直接 kill 全部 + 清理，对齐 Rowboat 的 force 段）；
- MCP grace period（3s）超时自动转 force，用户不需要学习成本；
- 工具卡片显示取消来源与已收集的部分输出（`signal.reason` = 'user'）。

### 第 4 层：结果一致性（对齐 Claude Code「不留悬空 tool_use」）

- 工具被取消后 `executeAndSubmitTool` 检查 `signal.aborted` → **跳过提交**（后端已落库
  interrupted，不再等 tool_result）；
- 若取消信号在工具**完成后**才到达（迟到取消）：结果照常提交，后端忽略 —— 竞态无害，
  与 MCP 规范的迟到取消语义一致。

## 5. 窗口关闭联动（P1-2）

```
用户点关闭
  └─ 主进程 close 事件 preventDefault
       └─ IPC 查询渲染层活跃 runs（isStreaming / status 非终态）
            ├─ 无活跃 → win.destroy() 放行
            └─ 有活跃 → 弹确认框（native dialog：「有任务正在执行，退出将中断」）
                 ├─ 取消 → 不关窗
                 └─ 确认 → 渲染层对所有活跃会话 cancelStream（走同一套取消链路，
                           工具被杀、后端落库 interrupted）→ Promise.allSettled
                           → 主进程放行 close
```

兜底（无论走哪条路都执行）：
- `will-quit`：`mcpManager.stop()`（已有）+ **新增** kill 全部 run_command 注册表子进程；
- 渲染进程崩溃（`render-process-gone`）：主进程直接 kill 全部注册表子进程 —— 孤儿问题的
  最终兜底，不依赖渲染层活着。

## 6. 实施清单（重构路径，非补丁）

### 主进程
1. `src/main/ipc/fileHandlers.ts`
   - 新增命令注册表 `Map<conversationId, Set<ChildProcess>>`（execute 时注册，退出时清理）；
   - `execWithTimeout` 拆出 `kill` 入口供外部取消复用（超时与用户取消共用 killProcessTree）；
   - 新增 `command:cancel` IPC handler。
2. `src/main/mcp/McpClient.ts`
   - `request()` 的 pending entry 增加 `cancel(reason)`：向 stdin 写
     `notifications/cancelled` + reject；
   - `callTool` 返回可取消句柄；grace period 3s。
3. `src/main/ipc/mcpHandlers.ts`
   - in-flight map：`Map<conversationId, Array<{client, requestId}>>`；
   - 新增 `mcp:cancel-tools` IPC handler。
4. `src/main/index.ts`
   - close 拦截 + 确认流程 + `will-quit` 全量 kill + render-process-gone 兜底 kill。

### 桥接层
5. `src/preload/index.ts` + `index.d.ts`：暴露 `cancelRunningCommands(conversationId)`、
   `mcp.cancelTools(conversationId)`。

### 渲染层
6. `src/renderer/src/services/tools.ts`
   - `executeTool` / `executeAndSubmitTool` 增加 `signal?: AbortSignal` 参数；
   - 按工具策略表分发；已取消返回结构化 `{ cancelled: true }`（不是 error）。
7. `src/renderer/src/stores/chatStore.ts`
   - `cancelStream` 重排：先 `cancelLocalTools` → abort → POST /cancel；
   - 状态机加 `cancelling`；`onToolCalls` / `onAgentToolExecute` 透传 signal；
   - `signal.aborted` 时跳过 `submitToolResult`。
8. `src/renderer/src/components/chat/ChatInput.tsx`
   - 停止按钮支持 `cancelling` 态（再点 = 强制终止）。

### 实施顺序
1️⃣ 主进程取消能力（注册表 + 两个 cancel channel）→ 2️⃣ preload 桥接 →
3️⃣ 渲染层 signal 贯穿 + cancelStream 重排 → 4️⃣ 窗口关闭联动 → 5️⃣ UI 两段式。

## 7. 风险与边界

| 风险 | 处理 |
|---|---|
| run_command 被杀时命令内部状态不可控（如 git 半途） | 用户主动停止的固有代价；已收集部分输出如实回报；高危黑名单已有（assertCommandSafe） |
| MCP server 不处理 cancelled 通知 | grace period + 自动 force；server 侧行为超出客户端控制（规范允许 MAY ignore） |
| write/edit 的"不可中断窗口" | 临界区 <100ms 无感知；未来若出现长时写，演进为「临时文件 + rename」原子化 |
| 取消与完成的竞态 | 迟到取消 = 无害 no-op（业界统一语义）；结果照常提交由后端忽略 |
| 后端 `/cancel` 与前端取消的时序 | 前端先杀本地工具再 POST /cancel；后端翻标志落库逻辑不变 |

## 8. 验证方案

1. **run_command 中断**：让 agent 跑 `ping -n 30 127.0.0.1`，中途点停止 → 命令立即结束，
   工具卡片显示部分输出 + 「用户中断」；
2. **write_file 提交点**：构造大文件写入中停止 → 文件要么不存在要么完整，无半成品；
3. **MCP 取消**：接入一个 sleep 型 MCP 工具，中断后观察 stdin 出现
   `notifications/cancelled`，客户端 3s 内返回已取消；
4. **关窗检查**：任务运行中点关闭 → 弹确认框；确认后后端日志出现 interrupted 落库，
   无孤儿进程（任务管理器验证）；
5. **迟到取消竞态**：工具完成后 1ms 内取消 → 无报错，结果被后端忽略；
6. **回归**：正常完成/出错路径不受影响；多会话并行互不误杀（convId 隔离）。
