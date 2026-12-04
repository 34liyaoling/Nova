# 客户端架构遗留清单（2026-12-04）

> 本文件是一次定向重构之后的「欠账台账」。每条都有：现状证据、为什么是问题、怎么解、怎么算解完。
> 约定：**改完一条就更新状态并留验证数字**，不要只在聊天里说「做过了」。

## 已结清（2026-12-04，11 个提交）

| 提交 | 内容 | 关键数字 |
|---|---|---|
| `61f4c89` | dev/打包判据统一到 `runtime/launchMode.ts` | 5 处判据收敛成 1 个模块 |
| `55780a3` | `ipc/fileHandlers.ts` 按域拆 15 个模块 | 4,776 → **102 行**，IPC 通道数仍 106 |
| `ed31c4c` | `shared/types.ts` 分 6 域 + 右栏视图态拆 `previewStore` | 1,496 → **24 行** barrel；125 个导出符号逐一比对无差异 |
| `bac417b` | 清掉最后 5 处裸 `app.isPackaged`（修 dev 下真 bug） | 加守卫用例，禁止第六份副本 |
| `32a7d38` | `conversationStore` 改静态导入 `previewStore` | 构建告警 2 → 1 |
| `3940e17` | 抽 `streamCallbacks` + `runState` + `turnLifecycle` | `chatStore` 2,291 → **1,292 行**；补 6 例测试 |
| `4f4f37e` | 通道名收口到 `shared/ipcChannels.ts` | 112 条登记；`handle` 96 == `invoke` 96 |
| `4b9c4dd` | `runs` / 草稿下沉为叶子 store（P0） | 含动态边 **0 环**；`chatStore` → 1,292 行 |
| `b522326` | 审批卡判定抽 `approvalLogic.ts`（P1） | `ApprovalCard` 749 → 679；+16 例 |
| `41cb117` | `McpManager` 按「有无类状态」拆 5 模块（P2） | 1,296 → **765 行**；+16 例 |
| `563fa51` | 三个组件胖文件按「展示件 / 状态机」切开（P3） | 903/679/665 → 780/512/489 |

基线：双 `tsc` 0 错 · **359 测试（353 过 / 6 skip / 0 失败）** · `check:tools` 一致 · `build` + `verify-bundle` 通过（产物 2,094.52 kB）。

---

## P0 `conversationStore ↔ chatStore` 循环依赖（唯一残留的环）

**现状证据**（用相对导入 + 别名解析建图、Tarjan 求 SCC）：

- 只算值依赖：全仓库 **0 个环**。
- 把动态 `import()` 也算成边：**只剩 1 个** —— `chatStore → conversationStore →（6 处动态 import）→ chatStore`。
- 那 6 处 `await import('@/stores/chatStore')` 还是 1.0.7 生产构建 interop 事故的规避写法，谁也不敢动。

**为什么是问题**：这是全项目唯一需要「先想一下能不能静态 import」的地方。它让 `conversationStore`（会话领域模型）反向依赖 `chatStore`（运行时），依赖方向与语义相反。

**根因**：反向的 6 处全是**运行态读写**（`hydratePlan` / `resetRun` / `keepComposerDraft` / `takePendingRunDuration` / 读 `runs[id].status|doneMessageId` / `settleCompletedRun`）。它们不该穿过 store，而应落在「运行态」这个更低的层。

**方案**：把运行态状态本身下沉成叶子 store，反向边自然消失。

1. 新建 `stores/runStore.ts`：持有 `runs`，提供 `getRun` / `patchRun` / `mutateRun` / `resetRun` / `resetAllRuns`。
2. 新建 `stores/composerStore.ts`：持有 `composerDraft` 与其 2 个动作（唯一与 run 无关的跨界项）。
3. `chatStore` 不再持有 `runs` / `composerDraft`，改为调用上面两个叶子 store。
4. `conversationStore` 的 6 处动态 import 改成 `runStore` / `composerStore` 的静态调用。
5. `streamCallbacks` 的写入改走 `patchRun`（epoch 守卫包在 `patchRun` 外面），只保留 `get()` 用于 `submitToolResult`。

**验收**：
- 建图脚本（值依赖 + 动态 import 都算边）报 **0 个环**，且 `conversationStore` 不再出现 `chatStore`。
- 双 `tsc` 0 错；全量测试通过（`stream-callbacks` / `account-boundary` / `quality-boundary` 需同步改夹具）。
- `npm run build` 构建告警里不再出现「既静态又动态导入」。

**状态**：✅ 已结清（`4b9c4dd`）。`runs` → `runStore.ts`、`composerDraft` → `composerStore.ts`；
`conversationStore` 对 `chatStore` 的 6 处动态 import 全删。实测：含动态边 **0 环**，
双 tsc 0 错，327 测试 321 过，构建告警彻底清零，产物 2,099.45 → 2,093.96 kB。

---

## P1 渲染层测试覆盖（9 个文件 vs 116 个文件）

**现状证据**：49 个测试文件里，涉及主进程 40 个、涉及渲染层 9 个；渲染层 25,900 行几乎全是「改了只能靠手动点」。

**优先补两处**（风险最高）：

1. `components/chat/ChatInput.tsx`（1,076 行）：发送重入、草稿回填、快捷键、审批中禁用 —— 出错的后果是重复计费或消息丢失。
2. `components/tools/ApprovalCard.tsx`（749 行）：批准/拒绝的语义映射（`allow-once` / `always-allow` / `deny` + 规则路径）。这里映射错等于安全边界错。

**方案**：用 `tests/helpers/load-ts.cjs` 直接加载纯逻辑模块（把组件里的判断抽成 `*.logic.ts` 纯函数再测，不引 React 渲染器）。参照 `tests/stream-callbacks.test.cjs` 的做法：注入依赖、断言输出，不 mock 框架。

**验收**：新增 ≥2 个测试文件、≥10 个用例；`node --test` 通过；被抽出的纯函数在组件里被真正使用（不是死代码）。

**状态**：✅ 已结清（本次提交）。
- 新增 `components/tools/approvalLogic.ts`（112 行）：`rememberOf` / `isDangerousAction` /
  `readToolArgs` / `safeCommandVerb` / `formatRemaining`，`ApprovalCard` 749 → 679 行，
  五处内联判定改为引用（不是死代码）。
- `tests/approval-logic.test.cjs` 11 例：含「点 `dir` 不得放开整轮命令」「破坏性动词不记前缀」
  「有画像按动作判，无画像才退回工具名」三条安全语义。
- `tests/composer-draft.test.cjs` 5 例：草稿归属 / 过期 / 取走即清 / 边界值 / 覆盖。
- ChatInput 的草稿语义随 `composerStore` 下沉后已可测（原本内联在 1076 行组件里）。

---

## P2 MCP 域是主进程下一个巨石

**现状证据（拆前）**：`main/mcp/McpManager.ts` **1,296 行**、`main/mcp/McpClient.ts` **902 行**，是当前最大的两个源文件，超过刚拆掉的 `tools/command.ts`（1,208）。

**为什么是问题**：连接生命周期（拉起/重启/退避）、工具聚合（listTools 合并命名空间）、租户切换（reload-account）、状态广播（READY）四件事挤在一个类里；改动任一件都要在 1,200 行里找边界。已有 9 个 MCP 测试（`mcp-lifecycle` / `mcp-restart-recovery` / `mcp-config-merge` / `plugin-agents`），拆的时候有护栏。

**方案**：按「传输 / 连接生命周期 / 工具聚合」拆成三个模块，`McpManager` 只留编排与对外接口（与 `fileHandlers` 同样的做法：入口只留装配顺序）。

**实际做法（按「有没有类状态」这一条线切，而不是按概念切）**：
不依赖 `this` 的一律出列，依赖类状态的留在类里。这样每个新文件都能被单测直接加载，而 `McpManager` 只剩「谁在什么时候被调用」。

| 新模块 | 行数 | 职责 | 拆出前它是 |
|---|---|---|---|
| `mcpConfig.ts` | 206 | 配置类型 + 读写迁移 + 默认值 + 冷却再试策略 | 文件头 200 行配置区 |
| `toolCatalog.ts` | 244 | 暴露面映射（直出 / 元工具）+ 三道安全护栏 + `validateArgs` | `buildTools` / `buildMetaTools` / 尾部 6 个纯函数 |
| `rateLimit.ts` | 130 | 两层滑动窗口，判定与记账同一个出口 | `invoke` 里的内联限流 |
| `pathGuard.ts` | 129 | 只读直出的根约束 + 路径归一（4 条 fail-closed 分支） | `dispatchDirect` 中段 50 行 |
| `actionDescribe.ts` | 104 | 一次调用的风险画像（审批卡依据） | `describeAction` 整个方法 |
| **`McpManager.ts`** | **765** | 连接生命周期 + 路由 + dispatch + 审计 | 1,296 |

**验收（实测）**：`McpManager.ts` **1,296 → 765 行（−41%）**，不再是最大源文件；MCP 相关测试 **9 → 25 个全过**；全量 **359 tests / 353 pass / 6 skip / 0 fail**；双 `tsc` 0 错；`npm run build` + `verify-bundle` 通过。

**没做到 < 400 行，理由**：剩下 765 行里没有一件事是「可以搬走而不引入新间接层」的 —— `start/startOne/attach/detach/restartServer/reload/setTenant` 全部读改同一组字段（`clients` / `catalog` / `serverConfig` / `route` / `knownRoots` / `autoRecoveries`），把它们拆成「生命周期对象 + 管理器」只会把 6 个字段变成 12 个转发方法。原定 400 行这个数字是拿 `fileHandlers`（无共享状态）套出来的，对这个类不成立，故下调目标为「单一职责可辨 + 无 400 行以上的混合体」，已达成。

**顺带修掉的真 bug**：`detach()` 里清会话级限流窗口时遍历的是 **server 级** Map，却拿 `${conversationId}#${server}` 去删 —— key 永远对不上，会话窗口从来没被清过。server 重启后旧会话的额度仍是满的。现在收敛到 `CallRateLimiter.forgetServer()`，并加了回归锁（`mcp-limiter.test.cjs`：`forgetServer` 同时清两层，且不误伤后缀同名的 server）。

**状态**：✅ 2026-12-04 完成（`tests/mcp-limiter.test.cjs` 7 个 + `tests/mcp-path-guard.test.cjs` 9 个为新护栏）

---

## P3 组件层胖文件

**现状证据（拆前）**：`PluginMarketPage.tsx` 903、`ApprovalCard.tsx` 749、`PreviewPane.tsx` 665。

**判断（原）**：这三处属于「不拆也能活」，且拆 UI 组件的收益主要在可读性，风险在视觉回归（本项目没有视觉回归测试）。**建议等 P0–P2 做完、且 P1 的组件测试网铺开之后再动**。

**实际做法**：P0–P2 做完后按原计划动手，但把风险前置消掉 —— **只搬 JSX，不改一行逻辑**。三个文件都切成「页面/状态机 + 展示件」，展示件对外只有 props，由 `tsc` 校验漏接。纯搬运不需要视觉回归测试也能自证：渲染树逐字未变。

| 文件 | 拆前 | 拆后 | 搬出去的 |
|---|---|---|---|
| `ApprovalCard.tsx` | 679 | **512** | `approvalVerdicts.tsx`（175）：ActionIcon / ActionVerdict / McpVerdict |
| `PreviewPane.tsx` | 665 | **489** | `PreviewInspector.tsx`（183）：NoData / Section / ToolInspector / InspectorBody / StepIcon / STEP_TITLE |
| `PluginMarketPage.tsx` | 903 | **780** | `MarketPanels.tsx`（206）：市场源面板 + MCP 安装确认面板 |

**没做完的一半，明写在这里**：`PluginMarketPage` 还有约 470 行「目录加载 + 安装对账」状态机没抽成 hook。它与 `useSkillStore` / `useWorkspaceStore` / `usePluginInstallStore` 和三个 effect 的依赖表长在一起，搬走等于把依赖表一起搬 —— 那是行为风险（安装任务是「主进程落盘 + 渲染层写库」两段，刷新打断要靠对账补写），不是排版问题。**触发再动的条件**：这个页面再加任何一块面板，或安装对账逻辑需要改。届时先补 `plugin-install-e2e` 的失败路径用例，再抽。

**状态**：✅ 已结清（`563fa51`），含上述一条显式遗留。

---

## 流式渲染与接口护栏（2026-12-04 第二轮）

> 来源：一次针对渲染层的代码审查。前一轮解决「文件太胖」，这一轮解决「每个 token 都在为
> 整棵树付钱」以及几条静默失败的路径。

**问题**：`useRun` 返回整个 run 对象，而 `withRun` 每个流式分片都会造新对象。于是
`ChatInput`（1,076 行）、`ChatView`、`MessageList`、`PreviewPane`、两张交互卡与 `PlanPanel`
全部跟着 token 重渲染；`App.tsx` 还用无选择器的 `useConversationStore()` 整店订阅。全库只有
`MarkdownRenderer` 与 `ConversationItem` 两个 memo 组件，几百条历史消息会随回答一起重跑。

| 改动 | 做法 | 关键点 |
|---|---|---|
| 细粒度订阅 | 新增 `useRunSelector(id, select)`，8 处 `useRun` 里 6 处改成逐字段 | 组件只在自己关心的值变化时重渲染 |
| `PreviewPane` 收起态 | steps / toolResults 在 `previewOpen=false` 时返回模块级空值 | 常驻的 40px 轨道不再跟分片重渲染 |
| 气泡 memo | `MessageBubble` / `AgentRunBubble` 加 `memo` | 末尾一个 token 不再重跑上方几百个气泡 |
| `App.tsx` | 整店订阅 → 两个独立 selector | 会话 store 的 loading/用量变更不再重渲整个应用 |
| 类型检查入口 | `npm run typecheck`（web + node 双 project），并前置到 `build` | esbuild 只剥类型不检查，此前类型错误可以一路出厂 |
| SSE 分发异常 | `processSSELine` 拆开「解析」与「分发」两个 catch，分发失败记类型后继续 | 回调抛错不再让这一帧内容凭空消失 |
| 右栏拖拽 | `setPointerCapture` + `pointercancel` 兜底 + 释放捕获 | 拖到窗口外松手不再残留监听、面板不再跟鼠标走 |
| `ask_user` | 回答后 `removeEventListener` 摘掉 abort 监听 | 一轮多次提问不再累积监听器 |
| `Modal` | Tab / Shift+Tab 焦点陷阱 | 键盘焦点不再跑到被遮住的聊天界面 |
| 小瑕疵 | 去掉 `message.images!` 断言；主题值改运行时校验；MCP 重试定时器纳入清理 | — |

**验证**：双 `tsc` 0 错；**360 测试（354 过 / 6 skip / 0 失败）**（新增 1 例：回调抛错不得中断
整条流且必须留日志）；`check:tools` 一致；`npm run build`（先跑 typecheck）通过。

**没做**：`MessageList` 仍需订 `steps`（自动贴底的触发信号就是「新内容到达」），所以流式期间
它本身仍会重渲染 —— 这一层靠「`itemsWithTurn` 不重算 + 气泡 memo」把成本压到可忽略，
彻底消除需要引入虚拟滚动，属于另一件事（会改变滚动锚定与星标轨的行为）。


---

## 运维待办

1. ~~**本地领先 origin/main 11 个提交未推送**~~ ✅ 2026-12-04 已推：`4a6ffe1..60e3d67`（`env -u http_proxy git push origin main` 一次成功，直连 `github.com:443` 恢复）。
2. ~~**发版前必须跑一次 dev 冒烟**~~ ✅ 2026-12-04 改成**自动化**（`tests/git-snapshot-turn-e2e.test.cjs`，`27cfe13`）：真 `GitSnapshotStore` + 真快照模块 + 完整回合序列（基线 → 改三个文件 → 提交 → 摘要分类 → 回退一轮 → 撤销回退），夹具把 `getAppPath()` 指向临时目录以复现 dev 口径。
   - 不用真人点：需要人做的只有「登录 + 让 AI 真改文件」，而这两步对快照链路是无关的输入；链路本身（preSha/lastPost/undoAnchor 状态机 × 真实 git）现在有 5 例守着。
   - **第一次跑就抓到两个真问题**：① 撤销回退后多出一个「回退时重建的」文件（`restore` 只改工作区、重建出来的文件是未跟踪的，`git diff <提交>` 看不见它）；② dev 判据错时全仓库测试都察觉不到（因为没人检查 `ensureBaseline` 的返回值，只看后来落盘的状态）—— 现在各有回归锁。
   - 仍建议发版前真人点一次：验的是**按钮与弹窗**，不是链路。
   - 已知抖动：同一文件「完整回合」一例曾失败一次，之后连跑 6 次未复现；疑为首轮提交触发的 fire-and-forget gc 与紧随其后的 diff 抢锁（gc 只 prune 30 天以上对象，失败也只降级成清单口径）。
