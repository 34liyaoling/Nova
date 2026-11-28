# Nova 记忆系统设计方案

> 状态：设计已定稿，待决策项见第 7 节
> 日期：2026-11-28
> 涉及端：llm_Server（记忆后端）、Nova 客户端（本地记忆 + 界面）

---

## 0. 一页结论

| 问题 | 结论 |
|---|---|
| 记忆系统是不是主要改提示词？ | 是，但只占一环。真正的难点在「写什么、何时写、注入多少」 |
| 现有后端能不能用？ | 能用。机制完整，但**没有任何对外接口和界面**，等于没上线 |
| 要不要继续用向量检索？ | **不要**。记忆是状态管理，不是搜索问题。向量在现有实现里连索引作用都没起 |
| 要不要推倒重写？ | **不要**。重写外壳、保留机制。理由见第 6 节 |
| 记忆放云端还是本地？ | **分层**：用户画像走云端，项目记忆走本地 `.nova/` |
| 开关怎么和提示词对齐？ | 开关不改 system prompt，改的是**本轮注入的工具定义**——工具定义本身就是写记忆的提示词 |

---

## 1. 问题从哪来

Nova 后端已经有一套完整的记忆机制，但：

- `memory.enabled=${MEMORY_ENABLED:false}` 默认关闭
- `conversation_memory` 表零 seed 数据，生产从未开启过
- `controller` 层没有任何记忆接口
- 前端没有任何记忆页面

结果：功能全埋在数据库里，用户看不见、摸不到，也无法形成"它记得我"的实感。

同时，这套系统最初的定位是 **RAG（向量检索）**，而记忆场景并不需要这么重的机制。

---

## 2. 业界怎么做的

### 2.1 核心认知

模型本身零状态。所谓"记忆"= 磁盘/数据库上的文本，在每轮请求发出前重新拼进 messages，模型读完回答，再用工具把新结论写回。

```
记忆文本 → 上下文组装 → 模型（无状态）→ 工具回写 → 下一轮重新读取
```

这三家的差异全部发生在「第一阶段拼什么、第四阶段写什么」上。

### 2.2 三种实现对照

| 产品 | 载体 | 写入者 | 注入策略 | 关键设计 |
|---|---|---|---|---|
| **Claude Code** | Markdown 文件 | 手写 `CLAUDE.md` + AI 自写 `MEMORY.md` | 索引只带前 200 行 / 25KB，正文按需工具读取 | 索引常驻 + 正文懒加载，常驻成本封顶 |
| **Trae** | Markdown 文件 + SQLite | AI 自动提取 | 记忆按热度注入；规则全量注入 | **记忆与规则分离**：规则静态不可改，记忆 AI 可覆盖 |
| **WorkBuddy** | 云端画像 + 本地文件 | 服务端隐式学习 + 显式写入 | 索引常驻，日志按需读 | 三层作用域：云端画像 / 用户级 / 工作区 |

### 2.3 最值得抄的两条

**第一，索引 + 懒加载。** 常驻上下文里只放标题清单，正文按需读。记忆总量可以增长而不拖累每轮请求。Nova 的 `MemoryProvider` 现在正是这个形态：**标题全量、正文按预算展开**（见 4.2）。

**第二，记忆与规则分离。** 这是 Trae 社区被投诉最多的地方：用户在规则里反复写"不要修改我的记忆"，官方回复是**无效**——记忆走后台独立提取机制，普通提示词约束不住。唯一有效的办法是让规则在**数据结构层面**就和记忆分开，AI 的写入通道碰不到。

### 2.4 为什么记忆不该用向量检索

多篇针对生产环境的分析结论一致：

- **记忆是状态管理问题，不是搜索问题。** Agent 失败几乎都是"忘了上次那个特定决定"，而不是"找不到语义相近的文档"。
- **向量检索的模糊性造成"自信地答错"。** 查"我们用的什么数据库"，可能返回三段讨论，把决策排在第三四位。答错比不答更糟。
- **知识要分类匹配检索方式**：非结构化长文本 → 向量；结构化记录 → 查询；精确引用（规则、价格、约定）→ 精确查找。把三类都塞进向量库，两类的检索方式就是错的。

参考来源：
- *Why your AI agent probably doesn't need a vector database for memory*（n1n.ai）
- *Giving an agent your knowledge: when a vector database is the wrong answer*（Sapota）
- *Llmem：不依赖 Embeddings 的 AI 编程 Agent 本地持久记忆方案*

---

## 3. 现状盘点

### 3.1 已经有的

| 能力 | 实现 | 状态 |
|---|---|---|
| 写入（版本链、向量、容量淘汰） | `MemoryWriter` 272 行 | 完整 |
| 异步提取 | `MemoryExtractorService` 174 行 | 完整，但提示词未在真实流量调过 |
| 冗余合并 | `MemoryConsolidationService` 223 行 | 完整 |
| 检索（向量 + 关键词） | `MemoryRetrievalService` 179 行 | 需重写（见 3.3） |
| 精简注入 | `MemoryProvider` 142 行 | 完整，思路正确 |
| 工具 | `save_memory` / `read_memory`（`ServerToolDispatcher`） | 已注册 |
| 分支隔离 | `branch_id` + `ChatPathService.branchKey` | 完整 |
| 测试 | `MemoryWriterTest` `MemoryWriterCopyTest` `MemoryExtractorServiceTest` | 有覆盖 |

代码规模合计 1404 行（含 embedding 132 行），被 13 个文件引用，深度嵌入 `ChatTurnRunner`（每轮对话）与 `ConversationRollbackService`（回退）。

### 3.2 缺的

1. **Controller 层零接口** — 前端拿不到任何数据
2. **前端零页面** — 用户看不见记忆
3. **开关默认关闭** — 从未在真实流量下运行
4. **没有"规则"概念** — 用户钉死的东西会被 AI 提取覆盖

### 3.3 架构错配：向量在这里是多余的

`MemoryRetrievalService.vectorRankedIds()` 的实现：

```sql
SELECT id, VECTOR_TO_STRING(embedding) FROM conversation_memory
WHERE status='active' AND embedding IS NOT NULL AND superseded_by IS NULL
```

因为 MySQL 9.7 Community 无向量内积函数，**所有候选记忆的 1024 维向量被整条拉回 Java**，逐条算余弦排序取 Top-5。而记忆容量上限是 **20 条/层**。

即：**用 1024 维空间去区分 20 个点**，向量检索真正的价值（近似最近邻加速）一次都没用上。

由此带来的实际开销：

| 时机 | 多做的一件事 |
|---|---|
| `save_memory` 写入 | 调 DashScope text-embedding-v3 算向量（约 100–300ms） |
| `read_memory` 检索 | 再调一次，把 query 也算成向量 |
| 存储 | 每条记忆多一列 1024 float 的文本，约 10KB |
| 代码 | 1024 维校验、`TO_VECTOR` 原生 SQL（换库即废）、逐行解析 try-catch |
| 可用性 | 多一个外部依赖和失败点 |

最说明问题的一点：**向量失败时的降级路径就是纯 LIKE 关键词检索，而这条路一直是可用的兜底**。真正支撑业务的是 LIKE，向量是叠加的门面。

---

## 4. 目标设计

### 4.1 分层

| 层 | 存哪 | 判定条件 | 谁写 | 注入策略 | 淘汰 |
|---|---|---|---|---|---|
| **用户画像** | 云端 DB | `scope=global` + `project_path` 为空 | AI 提取 / 用户编辑 | **标题全量** + 正文按预算 | 按访问热度 |
| **项目记忆** | 本地 `.nova/memory/` | 文件存在 | AI 提取 / 用户编辑 | 全量注入（量小） | 不淘汰，用户手动删 |
| **会话记忆** | 云端 DB | `scope=conversation` | AI 提取 | 常驻 Top-3，每条截 200 字 | 按访问热度 |
| **规矩** | 随所在层 + `pinned=1` | 用户钉住 | 用户手写 / 用户明确要求时模型代写 | 全量、每轮必到、正文不截断 | 永不淘汰、AI 不得覆盖 |

三层共用 `conversation_memory` 一张表，作用域靠 `project_path` 区分，零结构改动。

### 4.2 为什么是「标题全量 + 正文按预算」

云端画像装得下吗？算一下：`memory_capacity = 20`（V22），`memory_max_tokens = 2000`（V4）。

- 20 条**标题** ≈ 400 token —— 装得下，**全给**
- 20 条**正文** ≈ 3200 token —— 装不下，会挤占 chat

所以策略是分层给：**标题全部注入，正文按预算挑，装不下的标一句「可用 read_memory 检索」**。

这个组合解决的是「模型只记得你 5 件事」的问题：原来 `GLOBAL_TOP_N = 5` 直接截断，模型连第 6 条叫什么都不知道；现在它能看到 20 条的全部标题——这就是**用户整体画像的轮廓**。

结论：标题清单不是多余的检索设施，它恰恰是「记住整体画像」最便宜的手段。正文才是需要按需展开的部分。

### 4.3 条数上限不能删

`memory_capacity = 20` 是从注入预算反算出来的，删掉它会变成「AI 能写 200 条，但注入时只塞得下 20 条」——剩下 180 条**存了但永远看不到**，比不存更糟。

上限存在的意义不是省空间，是保证「存进去的都能被看见」。

### 4.4 标题由 AI 自由起，不做固定主题

曾考虑把云端画像收敛成少数固定主题（语言偏好 / 技术栈 / 代码风格 / 工作方式），好处是不膨胀、不重复。但**用户的画像是开放集合**——固定主题覆盖不到第 6 种偏好，等于用字段设计限制了记忆能力。

因此保留自由标题，靠「标题全量注入」解决「记得不全」的问题，而不是靠收敛字段。


规则层需要新增 `pinned` 列（Flyway V95），但**写入通道必须卡死**：`save_memory` 工具和提取器都不允许产出 `pinned=1`，只有用户接口能设。这一条不可妥协——Trae 的教训就是靠提示词约束 AI 不写某类数据，从来没成功过。

### 4.5 本地项目记忆的文件形态

路径与技能目录并列（`skillHandlers.ts` 已验证这套约定）：

```
<项目根>/.nova/skills/<name>/SKILL.md   技能（可提交 git）
<项目根>/.nova/memory/project.md        项目记忆（单文件）
```

**为什么是单文件而不是一条一文件**：

- 条目量级是数十条，一条一文件要引入文件名 slug 化、重名消歧、索引维护，收益不抵复杂度；
- 单文件每次写入只替换一个 `##` 段落，git diff 落在具体条目上，不会因整体重排产生噪音；
- 用户心智简单：打开一个文件就能看到这个项目记住的所有事。

文件格式（一个 `## 标题` = 一条记忆）：

```markdown
# 项目记忆

## 数据库选 MySQL 不用 Postgres
因为现网运维栈是 MySQL，且迁移成本高于收益。

## 部署走 jar 直挂
gradlew bootJar 后 scp，docker compose up -d --build。
```

**是否进 git**：默认允许（与技能目录一致，这样记忆能随项目走、团队共享）。Nova 不替用户项目写
`.gitignore`——那是用户仓库的决定。敏感项目由用户在设置页提示下自行忽略该目录。

### 4.6 本地记忆的执行链路

```
客户端读 project.md → 随请求体 projectMemory 上行 → 后端 ProjectMemoryProvider 注入
模型调 save_project_memory → 客户端 executeTool → IPC → 主进程写回 project.md
```

三段关键约定：

1. **工具 schema 由客户端定义**（`CLIENT_TOOLS`），随请求 `tools` 上行，后端按 `agent_system.tool_definitions`
   白名单取交集。所以新增工具不需要改后端工具清单，但**需要在白名单里放行**（V95 迁移已处理）。
2. **执行在主进程**：后端跑在云上，碰不到用户本机文件。渲染层不传路径，由主进程按 `conversationId`
   解析项目根——避免模型给的路径与真实沙箱根不一致。
3. **注入走数据段**（user 角色 + 数据边界声明），不能以 system 下发：项目记忆是用户可控文本，
   提升到系统指令层级等于放大提示注入。


### 4.7 开关设计

**核心结论：开关不改 system prompt，改的是本轮注入的工具定义。**

`save_memory` 的 description 就是"什么时候该写记忆"的完整指令，它和 system prompt 走同一个 messages 数组。而工具清单每轮动态拼装：

- 开关开 → 定义进 tools 数组 → 模型看到、会调用
- 开关关 → 定义不进 tools 数组 → 模型完全不知道有这东西

不需要两套提示词，不需要模板分支，system prompt 正文一个字不改。

四种开关状态对应的注入清单：

| 云端 | 本地 | 注入的工具 | 注入的记忆段 |
|---|---|---|---|
| 开 | 开 | `save_memory` `read_memory` `save_project_memory` `read_project_memory` | 画像 + 项目 + 会话 |
| 开 | 关 | 云端两个 | 画像 + 会话 |
| 关 | 开 | 本地两个 | 项目 |
| 关 | 关 | **无** | **无** |

最后一格必须是"干净关闭"：不出现任何"记忆"字样，也不留"记忆功能已禁用"的残留。

### 4.8 工具边界（防止模型写错地方）

模型看到"这个项目用 Redis 做缓存"时，必须能判断这是项目记忆还是用户偏好。不能靠它猜，要把边界写进工具 description：

- `save_memory` → 记录**用户本人的**偏好、习惯、工作方式，跨项目通用
- `save_project_memory` → 记录**这个项目的**技术决策、架构约定、踩过的坑，仅本项目可见

这才是"写记忆需要提示词"的正确落点——在工具定义里，不在系统提示词里。

### 4.9 提示词清单（模型行为的唯一指引）

记忆系统里**没有**一段叫「记忆规则」的 system prompt。模型是否写记忆、写到哪一层、怎么写，全部由工具
description 与注入段标题决定。所以「改提示词」= 改这些位置：

| 位置 | 作用 | 关键约束 |
|---|---|---|
| `CLIENT_TOOLS.save_project_memory` | 何时写项目记忆 | 只记本项目成立的知识；**同标题覆盖**，更新请复用原标题 |
| `CLIENT_TOOLS.read_project_memory` | 何时读项目记忆 | 不传 title 出清单，传了出正文 |
| `buildSaveMemoryToolDef()` | 何时写云端画像 | **只记用户本人跨项目偏好**；项目约定不写这里（交给项目记忆工具）；**用户明确说「记住」时必须调用并回明确认**；`scope` 默认 global、`pinned` 表示永久生效 |
| `buildReadMemoryToolDef()` | 何时读云端记忆 | `query` 可选：留空即清单模式；声明读不到项目记忆 |
| `internal_prompt.memory_extract`（V96） | 后台提取什么 | `global` = 用户本人跨项目通用，**不是**「项目内通用」 |
| `MemoryProvider` 段落标题 | 画像段边界 | 「记忆（用户画像 + 本会话要点…）」 |
| `ProjectMemoryProvider` 段落标题 | 项目段边界 | 「项目记忆（本项目的约定与决策…）」 |

**最容易被忽略的一条**：`save_memory` 与 `save_project_memory` 必须**双向**声明边界。只在一侧写
「不要记对方的领域」，模型会更倾向用先看到的那个工具——单边约束等于没有约束。

**V96 修正的实质问题**：原提取指令把 `global` 定义为「适用于整个项目」，会让后台提取器把项目约定写进
云端，与本地 `project.md` 形成双重记录——同一份知识两处各存一份，改一处另一处就过期。

### 4.10 管理页面

- 位置：设置页独立一页「记忆」
- 范围：**只管云端记忆**（画像 + 会话）
- 功能：列表、编辑、删除、手动新增、设为规则（pinned）
- 页面内需明确提示：「项目记忆位于 `<项目>/.nova/memory/`，可直接用编辑器修改」

本地记忆不做管理界面——它就是文件，用 VSCode 看比任何 UI 都方便。这是文件方案的天然优势，不是缺陷。

---

## 5. 落地路径

分四步，每步独立可验证：

| 步骤 | 内容 | 验证方式 | 状态 |
|---|---|---|---|
| **1. 减法** | 摘掉向量：`MemoryWriter` 删 `writeEmbedding`；`MemoryRetrievalService` 整块重写为纯结构化 + 目录模式 | 写入不再调 embedding API；`read_memory` 返回正确 | ✅ 已完成 |
| **2. 结构** | 新增 `MemoryService` 门面，外部 4 处调用收敛到 1 个入口（未搬包：搬包只产生 import 噪音，不产生约束） | 编译通过，全量 478 例测试全绿 | ✅ 已完成 |
| **3. 本地记忆** | `memoryHandlers.ts` 读写 `.nova/memory/project.md`；请求体加 `projectMemory`；新工具 + 条件注入 | 手动触发保存，文件正确落盘 | ✅ 已完成 |
| **4. 界面** | 云端记忆 CRUD 接口 + 设置页「记忆」 | 列表可增删改 | ✅ 已完成 |

「目录模式」说明：`read_memory` 支持不传关键词、直接返回全部标题清单（title + type + 一句话摘要）。用户说"我之前好像说过计费的事"时，靠这份清单让模型自己挑，比余弦距离更准。记忆只有几十条，全列出来也就一两百 token。

---

## 6. 明确不做的事

### 6.1 不推倒重写

理由：

1. **剩下的机制与数据量无关。** 摘掉向量后约 600 行，解决的是"记忆会写重复、写矛盾、被写坏"——10 条记忆一样有这些问题。
2. **重写会重新踩已修复的坑。** `MemoryWriter` 里有四条注释，每条对应一个真实 bug：
   - 继承旧档热度信号，否则新档 `accessCount` 归零导致最新记忆被优先淘汰
   - 版本链不增加 active 计数，否则触发误淘汰
   - 会话层附加同分支条件，否则分支 B 写同名记忆会作废分支 A
   - 跳过本次刚写入的新档，避免刚保存就被淘汰
3. **这套东西已经重写过一次。** 迁移历史：`V5` 建表 → `V12` 加工具 → `V22__memory_redesign` → `V23` 加向量。如果重写是解药，V22 之后不该还需要 V23。
4. **"重"的感受源于分散，不是设计。** 7 个类 + 13 个引用点，读一遍要半小时。解法是门面，成本是重写的五分之一。
5. **新设计对现有表结构零改动。** 画像 = `scope=global` + `project_path` 空；项目记忆走本地文件不碰表；双开关是条件注入；管理页是纯新增。重写反而要把已解决的问题再解决一遍。

真要做大规模重写，唯一安全前提：**先把上述四条 bug 写成测试用例，让它们在新实现上跑绿**。

### 6.2 不清空 `conversation_memory`

表无存量数据（从未开启），但表结构、索引、迁移历史是对的。清表不解决问题，只会丢掉 `V22` 那次设计的结论。

### 6.3 不给本地记忆做管理界面

文件即界面。

---

## 7. 决策记录

| # | 事项 | 结论 |
|---|---|---|
| 1 | 开关状态传后端还是客户端自决 | **两个开关都传后端**，由后端统一决定本轮注入什么。否则历史里残留的 `save_project_memory` 调用会被误执行 |
| 2 | 项目级覆盖（`.nova/memory.json` 写 `enabled:false`） | **第一版不做**。改为**目录内自带 `.gitignore`**：首次写入记忆时在 `.nova/memory/` 下创建 `.gitignore`（内容 `*` + `!.gitignore`），记忆默认不进版本库；要团队共享就删掉这个文件。理由：Nova 无法替用户的项目仓库改 `.gitignore`，但可以在自己创建的目录里放一个——生效范围精确、用户可随时反悔 |
| 3 | 管理页面入口 | 设置页独立一页「记忆」，不塞侧栏 |
| 4 | 灰度策略 | **先本地测试**，观察提取质量后再放开。提取器提示词从未在真实流量调过 |
| 5 | `AliyunEmbeddingClient` 去留 | **已删除**（连同 `EmbeddingClient` 接口与 `dashscope.*` 四项配置） |
| 6 | `conversation_memory.embedding` 列 | **停止写入，列保留**。观察一两个版本确认无召回质量问题后，再走 V95 删列 |
| 7 | 云端画像用固定主题还是 AI 自由起标题 | **自由标题**。用户画像是开放集合，固定主题会漏掉第 6 种偏好。改为「标题全量注入」解决「只记得前 5 条」（见 4.2、4.4） |

### 7.1 已执行（2026-11-28）

减法步骤完成，编译与相关单测通过（`MemoryWriterTest` / `MemoryWriterCopyTest` / `MemoryExtractorServiceTest` 共 11 例，`ServerToolDispatcher*` / `ContextAssembler*` 全绿）：

| 改动 | 内容 |
|---|---|
| 删除 | `context/embedding/AliyunEmbeddingClient.java`、`EmbeddingClient.java` |
| `MemoryWriter` | 移除 `writeEmbedding`、`entityManager`、`embeddingClient`、`VECTOR_DIM`（-36 行），其余逻辑零改动 |
| `MemoryRetrievalService` | 整块重写为纯结构化检索：`search`（关键词）+ `listCatalog`（目录模式），179 行 → 约 100 行 |
| `ServerToolDispatcher` | `retrieveMemory` 支持 `query` 留空的目录模式（列标题 + 80 字摘要，不计访问热度），新增 `summarize` |
| `ConversationMemoryRepository` | 删除原生查询 `findVectorCandidates`（含 `VECTOR_TO_STRING`） |
| `application.properties` | 删除 `dashscope.api-key` 与三项 `dashscope.embedding.*` |
| `MemoryProvider` | 删 `GLOBAL_TOP_N = 5`：全局画像**条目不截断**，标题全部注入、正文按预算展开（装不下标「详情超出…可用 read_memory 检索」）；`used` 改为逐条累加，预算不足时 `break` 而非 `continue` |
| 新增 `MemoryService` | 门面类，收敛 10 个公开能力（写入 / 检索 / 异步任务 / 生命周期维护），只做转发不承载业务逻辑 |
| `ServerToolDispatcher` / `UnifiedStreamService` / `ContextCleanupTask` / `ConversationRollbackService` | 改为只依赖 `MemoryService`；`ServerToolDispatcher` 构造参数由 (MemoryWriter, MemoryRetrievalService) 收敛为 (MemoryService) |
| `ChatTurnRunner` | 删除 4 个未使用的记忆类 import（上次拆分的残留）；`UnifiedStreamService` 删除未使用的 `memoryWriter` 字段 |
| `MemoryWriter.copyBranchMemories` | 删除（含 `MemoryWriterCopyTest` 3 个用例）：分支式回溯已整体下线，该方法零调用者 |

### 7.2 第 3 步已执行（本地项目记忆）

| 位置 | 改动 |
|---|---|
| **Nova** `src/main/ipc/memoryHandlers.ts`（新增） | 读写 `<项目根>/.nova/memory/project.md`；解析/渲染 `## 标题` 段落；同标题覆盖；目录按需创建（ENOENT 视为空集） |
| **Nova** `utils/constants.ts` | `CLIENT_TOOLS` 新增 `save_project_memory` / `read_project_memory`，description 里写清「项目级 vs 用户级」的边界与「同标题覆盖」规则 |
| **Nova** `services/tools.ts` | 两个工具的客户端执行分支；`read_project_memory` 不传 title 返回清单（标题 + 80 字摘要），传了返回正文 |
| **Nova** `preload/index.ts` + `index.d.ts` + `shared/types.ts` | 三个 IPC 通道（read / save / delete）与 `MemoryEntry` / `MemoryReadResult` / `MemoryOpResult` 类型 |
| **Nova** `stores/chatStore.ts` | 发送前读取本地记忆，随请求体 `projectMemory` 上行；**读取失败不阻断发送**，无条目时不带字段 |
| **后端** `SendMessageRequest` | 新增 `projectMemory` 字段，注释明确「不落库、事实源在用户机器」 |
| **后端** `provider/ProjectMemoryProvider`（新增） | 注入为独立数据段（user 角色 + `DATA_BOUNDARY`）；priority=11 紧随 `MemoryProvider`；硬上限 8000 字符 |
| **后端** `V95__project_memory_tools.sql`（新增） | 把两个工具名追加进 `agent_system.tool_definitions`；只处理「已配白名单且未包含」的行，NULL（全放行）不动 |

**V95 踩坑**：`JSON_CONTAINS(json, '"name"', '$[*].name')` 在 MySQL 报 3149「path expressions may not contain the * tokens」。
必须先用 `JSON_EXTRACT(json, '$[*].name')` 投影成数组再判断包含。失败后需从 `flyway_schema_history`
删掉 `version='95'` 的失败记录才能重跑（Flyway 不会自动 repair）。

**验证**：后端 475 例全绿（较 478 少 3 例 = 删除的 `MemoryWriterCopyTest`）；Nova 双 `tsc --noEmit` 通过；
`npm test` 285 例、279 通过 / 6 跳过（需联网 e2e）；迁移后本地 `agent_system` 的 `coding` 行已含两个新工具。

### 7.3 第 4 步已执行（管理接口）

| 位置 | 改动 |
|---|---|
| `controller/MemoryController`（新增） | `GET /api/memory`、`POST`、`PUT /{id}`、`DELETE /{id}`；范围限定 global 层 |
| `dto/MemoryCreateRequest` / `MemoryUpdateRequest` / `MemoryDto`（新增） | 创建含 title/type/content；**更新只允许改正文**（标题是主键，改标题等于新建） |
| `MemoryService` | 补 `listGlobal` / `saveUserMarked`（source=`user_marked`）/ `archiveOwned` |
| `ConversationMemoryRepository` | 补 `archiveOwned`：**归属条件写进 SQL 的 WHERE**，而不是先查再判 |

**几个刻意的取舍**：

- **只开放 global 层**。会话记忆跟对话绑定，用户看对话即可；项目记忆在本机，由客户端读写。
- **更新只改正文**。标题是版本链的匹配键：允许改标题会导致"新建一条 + 旧条留下"，用户看到两条。
- **删除是软删**（status=archived），由每日清理任务在 30 天后物理回收，误删可救。
- **归属校验放进 SQL**：`archiveOwned` 的 WHERE 带 userId，返回受影响行数；0 行即 404。避免"查到了但忘记判"。

**测试**：`MemoryControllerTest` 7 例，覆盖"userId 一律取自登录态"、"他人条目 404"、
"已被替代的条目不可编辑"、"编辑沿用原 type/title"、"type 缺省 preference"、"首尾空白先 trim"。
未做 HTTP 集成测试——项目没有 `spring-security-test` 依赖，为它造登录态的成本高于收益。

### 7.4 项目记忆测试通道

`memoryFormat.ts` 从 handler 里抽出来，零运行时依赖（`import type` 转译后被擦除），
由现成的 `tests/helpers/load-ts.cjs` 直接加载测试，共 13 例：空文本 / 只有文件头 / 单条 / 多条 /
CRLF / 空标题丢弃 / 标题压平换行 / 超长截断 / 渲染解析往返 / 空集保留文件头 / 覆盖不新增 /
追加 / 删除命中与未命中。

**为什么值得单独搭**：这段是纯字符串处理，`tsc` 只能保证类型，保证不了"下一条的标题不会被上一条的
正文吞掉"这种实际错误；而它每次读写都会跑。

### 7.5 规矩层（pinned）已执行

用户说「记住：以后都这样」时，存成普通记忆是不合适的：普通记忆会按热度淘汰、会被 AI 按同标题覆盖、
注入时可能因预算只留标题。而用户对「固定要求」的预期是**永久生效**——与记忆的语义正好相反。

| 位置 | 改动 |
|---|---|
| `V97__memory_pinned.sql` | `conversation_memory` 加 `pinned BOOLEAN NOT NULL DEFAULT FALSE` |
| `ConversationMemory` | 加 `pinned` 字段（`ddl-auto=validate` 要求同批改） |
| `ConversationMemoryRepository` | 淘汰候选与容量计数全部加 `m.pinned = FALSE`；新增 `setPinnedOwned`（归属条件在 WHERE） |
| `MemoryWriter.save` | 加 pinned 重载；**按通道区分**（见下）；版本链更新时继承 pinned；`source` 记录**本次**写入者 |
| `MemoryProvider` | pinned 单独成段排在最前，**正文不截断**（总长硬上限 3000 字符，防用户钉几十条把对话挤爆） |
| `MemoryController` | 新增 `PATCH /api/memory/{id}/pin`；创建时可带 `pinned`；编辑正文**不改变** pinned 状态 |
| `MemoryDto` / `MemoryCreateRequest` | 暴露 `pinned` |

**pinned 保护的是「存在」，不是「内容不可变」**——这一点初版做错了，值得记下来：

| 通道 | 改 pinned 条目 | 为什么 |
|---|---|---|
| `user_marked`（管理页） | 允许 | 用户自己动手 |
| `agent`（模型在用户明确要求下写） | **允许** | 用户说「以后改成英文」时，拒绝等于让指令静默失效 |
| `extracted`（后台自动提取） | **拒绝** | 后台是猜的，没有用户指令，不该把规矩改走样 |

初版把所有 AI 通道一律拒绝，结果是「用户先说永远用中文、后来说改成英文」这个最常见场景走不通，
而且工具还返回「已写入」——用户以为改了。现在只有后台提取这一个通道被挡。

**顺带修掉一个实现 bug**：`MemoryWriter.saveFromToolCall` 原先把 `scope` 写死为 `conversation`，
导致 `save_memory` 工具**永远写不进全局画像**——工具描述说"跨项目通用"，实际只在当前会话生效。
现在改为按 `scope` 参数落层（默认 `global`，需带 userId/projectPath 归属）。

同时 `handleSaveMemory` 的返回从固定的「执行完成」改为如实回报：写入了哪一层、是否标记为规矩；
缺 title/content 时**返回失败**而不是静默成功——否则模型会对用户说「好的我记住了」但什么都没写。

**提示词同步**：`save_memory` 的 description 增加「用户明确说记住时必须调用并在回复中确认已写入」
与 `scope` / `pinned` 参数说明。

**测试**：`MemoryWriterTest` 加 3 例（agent 通道可更新规矩且保留 pinned、extracted 通道不覆盖规矩、
用户通道可覆盖且保留 pinned）；`MemoryControllerTest` 加 3 例（pin 归属校验、pin 传登录态、
创建透传 pinned）。全量 488 例全绿。

### 7.6 提取触发频率（澄清一个误解）

「一次任务 300 多次 API 调用会不会触发 300 次提取」——不会。提取的**唯一分派点**是
`UnifiedStreamService.dispatchBackgroundPaidWork`，在**回合收尾**调用一次，且带准入策略：

```java
if (shouldRunBackgroundPaidWork(outcome, a)) {
    memoryService.extractAsync(conversation.getId(), a.mode);
}
```

一个回合内部无论跑多少次工具循环，只提取一次。熔断、LLM 失败、用户取消、未超迭代上限，
一律不花钱（有 `BG_PAID_SKIPPED` 指标计数）。

**但累计成本确实存在**：一回合 = 发一条消息。一个 30 轮的任务就是 30 次提取，每次把最近 40 条消息
重发给提取模型。可选的节流方向（尚未实现）：

- 时间节流：距上次提取不足 N 分钟且新增消息 < M 条则跳过；
- 增量提取：只发上次提取之后的新消息，而不是固定 40 条窗口；
- 按信息密度触发：本轮无工具调用、无用户纠正时跳过（多为寒暄或追问）。

第一条成本最低、收益最直接，建议先做。





**未动**：`V23__memory_vector.sql` 与 `conversation_memory.embedding` 列保留（迁移不可删改），实体本就没有映射该列，`ddl-auto=validate` 不受影响。

**注意**：本次改动与工作区中「停机排空」相关的未提交改动（`UnifiedStreamService`、`AgentStreamContext`、`deploy/docker-compose.yml`、`application.properties` 末尾的 drain 配置）是两件事，提交时需分开。

### 7.7 设置页「记忆」（前端）

信息架构融合两个参考产品：**开关置顶**（WorkBuddy）+ **分区卡片与空状态**（Trae）。

```
设置 → 记忆
├─ 记忆开关（两个 toggle）
│   云端记忆 / 项目记忆，各带一句说明
├─ 管理云端记忆                        [编辑]
│   一整块可滚动容器（连续排版，像读文档而不是操作表格）
│   每条：标题 + 类型 + 来源 + hover 出现的小图钉
│   编辑态 = 整篇 Markdown，按 ## 标题解析回条目
└─ 项目记忆（本地，只读）
    <项目根>/.nova/memory/project.md
    标题 + 正文，独立滚动
```

**为什么从「逐条列表」改成「整块文档 + 整篇编辑」**

逐条编辑适合精确改某一条，但用户更常做的是**整体改写**——合并两条、调语气、重排顺序。
这些操作在逐条编辑里极其别扭（要开三个编辑框分别改，还要自己保证风格一致）。

所以呈现做成一份连续文档，点「编辑」切整篇 Markdown，保存时按 `## 标题` 解析回条目。
服务端以标题为键算出「更新 / 新增 / 删除」，在**单事务**里完成——中途失败整体回滚，
不会留下"改了一半"的状态。

**代价**：整篇编辑里改标题等于删旧建新，那条的「长期遵守」标记会丢。编辑态里直接写明。

**「规矩」不再单独成块**：用户判断它和云端记忆列表重复。改为条目上的小图钉（hover 出现），
功能仍在（不淘汰 / 不截断 / AI 不得覆盖），但不再占一整块版面。

| 文件 | 作用 |
|---|---|
| `components/ui/Toggle.tsx`（新增） | 36×20 开关，原生 button + `role="switch"`，键盘与读屏直接可用 |
| `stores/memoryStore.ts`（新增） | 两个开关，localStorage 持久化；`readMemoryPrefs()` 供非组件路径读取 |
| `services/memory.ts`（新增） | 云端记忆 list / create / update / delete / pin |
| `components/settings/MemorySettingsPanel.tsx`（新增） | 主面板，四个区块 |
| `SettingsDialog.tsx` | 注册分区 `id: 'memory'`，图标 `Brain` |
| `utils/constants.ts` | 新增两个 storage key 与 `MEMORY_CLIENT_TOOL_NAMES` |
| `workspaceStore.getClientTools()` | 项目记忆开关关闭时**连 schema 都不下发** |
| `chatStore.sendMessage` | 随请求上送 `memoryOptions`；开关关闭时连本地文件都不读（省一次 IPC） |
| 后端 `SendMessageRequest.MemoryOptions` | `cloud` / `local`，字段为 null 视为开启（兼容旧客户端） |
| 后端 `mergeTools` | 加 `requestCloudMemoryEnabled` 参数，与总开关取交集 |
| 后端两个 Provider | 请求级开关关闭时返回空列表 |
| 后端 `MemoryBatchRequest` + `PUT /api/memory/batch`（新增） | 整篇编辑的批量同步：单事务算「更新 / 新增 / 删除」，标题为键 |
| `services/memory.ts` | 加 `replaceAllCloudMemories` |

**核心设计：开关必须「同源」**

一次开关要同时影响两件事——**下发哪些工具**与**注入哪些记忆**。只做一件就会出「半开状态」：

- 只关注入不关工具 → 模型写了记忆，下一轮读不到，用户以为存上了；
- 只关工具不关注入 → 记忆还在占上下文，但用户已经在设置里关掉了。

所以 `getClientTools()`（工具）与 `mergeTools` / Provider（注入）读的是同一个 `memoryOptions`，
客户端 localStorage 是唯一真值。

**UI 视觉沿用既有设置页语言**：`rounded-lg border border-border p-4` 卡片、`text-[13px]` 标题、
`text-[12px] text-muted-foreground` 说明、`border-primary/50 bg-primary/5` 选中态。
不引入新的色板、阴影或圆角层级。

**验证**：Nova 双 `tsc --noEmit` 通过；`npm test` 298 例 / 292 通过 / 0 失败 / 6 跳过（需联网 e2e）；
后端全量 488 例全绿。

### 7.8 提取去重：带上已有记忆（V98）

用户从本地库数据发现：同一件事实被反复提取成不同标题（「环境为 Windows 且无 ls 命令」与
「运行环境为 Windows，ls 不可用」并存），因为版本链只按标题匹配，近义标题绕过去重。

**根因**：提取器原先只看对话历史，不知道已经记过什么——每轮都在凭空生成。

**修法（从源头解决，而非事后合并）**：

| 位置 | 改动 |
|---|---|
| `MemoryExtractorService` | 注入 `ConversationMemoryRepository`；提取前取 `findGlobalMemoriesByAccess` |
| `chatSync` | 在 instruction 之后拼一段「已记住的内容」：**标题 + 80 字摘要**（给全量正文会让 prompt 翻几倍，判断同条用不着全文） |
| `V98__memory_extract_dedup.sql` | instruction 增加：已有的条目不要重复输出、也不要换个说法重述；修正/补充时**复用原标题**（标题相同即走版本链更新） |

这一步和 pinned 的「版本链更新」正好接上：模型复用标题 → `saveExtracted` 自然走覆盖而不是新建。

**规矩不允许在管理页手改**（用户要求）：整篇编辑的 draft 只含非 pinned 条目；保存时把 pinned 原样并回提交列表，
否则批量同步会把它当成「已删除」；编辑态提示「标有图钉的条目不在编辑范围内，要改请先取消图钉」。
理由：规矩是用户明确要求长期遵守的约束，正文被随手改掉等于约束悄悄变样。

**验证**：后端全量 BUILD SUCCESSFUL，V98 迁移 success=1；前端双 tsc 通过、npm test 292/0。

### 7.9 长对话实测：找到两个真 bug（V98 补丁 + V99）

用本地会话 21（21 轮真实对话）跑了两轮提取，事先清空记忆库：

```
第一轮：3 条，全落 conversation 层
  QQ 安装路径 / 窗口置前应使用 App switch / QQ 客户端为 Chromium 内核
第二轮：6 条 —— 上面 3 条原样重复 + 3 条同义新标题落 global
  QQ 安装路径为本机 D:\QQ\QQ.exe / 切换窗口用 App 工具 switch 模式 / QQ 客户端为 Chromium 内核，无障碍树不可读
```

**bug 1：去重只查了 global 层。** 第一轮全落 conversation，第二轮查 global 得到空集，
去重形同虚设。修法：`MemoryExtractorService` 同时查 `findGlobalMemoriesByAccess` 与
`findConversationMemoriesRecent`（带 branchKey），两层一起拼进 prompt。

**bug 2：提示词把本机环境细节当「硬性事实」。** V96 的“硬性事实”定义过宽，
模型把安装路径、窗口类名、工具用法都算了进去。V99 明确排除三类噪声：
本机环境与操作细节、当前任务状态与产物、只对某项目成立的约定；
“硬性事实”收窄为「关于用户本人、长期稳定、换台机器也成立」。

**修复后重跑**：两轮均提取 0 条。这是正确结果——会话 21 全是环境/工具/任务状态，
本来就没有值得长期记住的用户偏好或决策。

**另一个硬约束**：网关对单条消息有 **10 万字符**上限。把 `memory.extract.max-messages`
从 40 调到 160 时，prompt 超限直接 400（不可重试）。所以 `maxMessages=40` 不能随便加大；
要做长对话提取必须先做内容裁剪（只喂有信息量的部分），而不是扩大窗口。

实测用的一次性测试类 `MemoryExtractManualTest` 跑完已删除，不留进常规测试套件。

### 7.10 提示词定稿：检索四家成熟设计后的收敛

按用户要求先查业界做法再改。参考来源：

| 产品 | 来源 | 关键原则 |
|---|---|---|
| Claude Code | 官方文档 `code.claude.com/docs/zh-CN/memory` | 只记「AI 无法从代码推导出的项目上下文」；上下文≠强制配置，硬规则靠 hooks |
| Cursor | 规则文档原则（经 aitool-blog / CSDN 转述） | 规则要可路由（"后端 RPC 约定"✅ / "后端的东西"❌）；**只在 AI 反复犯错时才加规则**；把「为什么」存在规则之外 |
| Trae | 官方文档 `docs.trae.ai/ide/memories` + [官方社区投诉](https://forum.trae.cn/t/topic/179399) | 三不记：一次性/临时、模糊未定、敏感信息；判断句「未来三个月还会反复起作用吗」 |
| WorkBuddy | 官方公众号 + 设置页（经 2aran.com 整理） | 「以后都/默认」才记，「这次帮我」不记；导入提示词要求「不临时新增、不强加、不脑补」 |

**Trae 社区投诉印证了我们的分层**：用户抱怨「AI 无需同意就改我的记忆」，官方答「记忆本就会被覆盖，
要不可改就写进 Rules」。所以记忆（AI 可更新）与规矩（人定的约束）必须是两类东西——
我们把 pinned 定义为「不被淘汰/不截断，但用户明确要求时 AI 可改」，比 Trae 的「记忆一律可被改」更稳。

**最终写进 `save_project_memory` description 的约束**：

1. 只记代码和文件里读不到的东西（决策原因、被否决方案、反复踩的坑、约定俗成）
2. 不记代码里能查到的事实（技术栈、目录结构、命令）
3. 「以后都/默认」才记，「这次帮我」不记；反复出现才沉淀
4. 不记：一次性/临时、模糊未定、任务状态与产物、本机环境细节、敏感信息
5. 用户偏好交给 `save_memory`；标题是主键，更新复用原标题

**同步收紧云端 `save_memory`**：把 V99 的「硬性事实」定义写进工具 description，
否则本地过滤规则只管后台提取、模型主动写入仍能记进“QQ 安装路径”这类噪声。

**验证**：Nova 双 tsc 通过、npm test 292/0；后端 compileJava 通过。

**超长窗口实测（临时放宽网关上限）**：把 `config_yaml/config.yaml` 的
`limits.max_content_length` 从 10 万临时调到 40 万（该段**不热加载**，必须重启网关），
`memory.extract.max-messages` 从 40 调到 160，对会话 21 跑一次提取：

```
40 条窗口     → 3 条，全是本机环境噪声（V99 修复前）
160 条 + 10万 → 400 报错：messages[1].content 长度超过上限 100000
160 条 + 40万 → 1 条有效偏好：「偏好中文交流：用户习惯用中文提问，并期望助手以中文回复」
```

**结论**：超长窗口能看到 40 条窗口看不到的跨对话稳定特征（用户一直用中文）；
V99 收紧提示词后，即使喂 160 条含大量工具结果的内容也没再提取环境噪声。
若要把长窗口用于生产，必须先调网关上限并重启，同时评估上游 token 成本——
本测试只验证了可行性，样本量不足以断言提取质量。测试后配置已恢复 10 万、网关已重启、
记忆库已清空、测试类已删除。





