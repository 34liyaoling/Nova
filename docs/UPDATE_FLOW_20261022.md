# Nova 自动更新流程说明

> 整理日期：2026-10-22 · 对应客户端 `1.0.3` / 更新源 `https://dl.thenova.fun/updates/win/stable/`
>
> 本文是「更新这件事到底怎么跑」的完整说明，分两条线：
> **A. 客户端怎么升**（用户装上之后发生了什么）— 第 3～6 节
> **B. 我们怎么发版 / 怎么回滚**（打包机与服务器上做什么）— 第 7～10 节
>
> 设计背景与取舍见 `D:/Nova_k/UPDATE_SYSTEM_DESIGN_20261013.md`；发版操作速查见
> `Nova/docs/RELEASE_CHECKLIST.md`（本文与它重叠部分以本文的代码事实为准）。

---

## 0. 一句话结论

客户端在启动 5 秒后检查一次（也可以在设置页手动检查）：向静态更新源要两样东西：**`latest.yml`（有没有新版、包在哪）**
和 **`policy.json`（这个版是不是强制的、有没有公告）**；有新版就后台下载、下完用内置公钥验一遍安装包
签名，通过才允许安装。客户端常驻期间不再周期轮询——之后是否有更新，取决于用户重启或手动检查。
发版就是一条命令把「包 + 两个清单」按固定顺序推上去，回滚就是把旧清单盖回去。

---

## 1. 全景图

```
                        ┌──────────────────────────────────────────┐
   ①启动 5s 后自动检查 │  静态更新源（阿里云 ECS + nginx + HTTPS）  │
   ②设置页手动检查      │  /var/www/nova-updates/updates/win/stable │
                        │   ├─ latest.yml       (electron-updater)  │
   ┌─────────────┐      │   ├─ policy.json      (自研策略)          │
   │ Nova 客户端  │─────▶│   ├─ Nova-x.y.z-setup.exe                 │
   │ 主进程       │      │   ├─ ...exe.blockmap  (差量块图)          │
   │ updater.ts  │◀─────│   └─ 各文件的 .sig    (Ed25519)           │
   └──────┬──────┘      └──────────────────────────────────────────┘
          │ IPC: updater:status（单向事件流）          ▲
          ▼                                          │ ④发布/回滚=替换清单
   ┌─────────────┐                                   │   （打包机 scp）
   │ 渲染层 UI    │        ┌──────────────────────────┴───────────┐
   │ 设置页/遮罩  │        │ 官网 www.thenova.fun                  │
   └─────────────┘        │  /downloads/latest.json ← 运行时读     │
                          └──────────────────────────────────────┘
```

三个关键角色分工：

| 角色 | 文件 | 谁写 | 谁读 |
|---|---|---|---|
| 下载什么 | `latest.yml` + `.exe` + `.blockmap` | electron-builder 生成 | electron-updater |
| 能不能不更新 | `policy.json`（`minVersion` / 公告 / 维护 / 间隔） | 自研脚本 | 自研策略模块 |
| 官网展示 | `latest.json`（版本号/直链/sha256） | 自研脚本 | 官网页面运行时 |

**为什么拆两个清单**：`latest.yml` 是 electron-updater 的原生格式，塞自定义字段只能靠 `as any`，
上游一升级就可能崩；策略放 `policy.json` 可以自己做 schema 校验、单独演进。两者职责不重叠。

---

## 2. 更新源上的文件

目录：`/var/www/nova-updates/updates/win/stable/`（平铺，保留最近 3 个版本）

| 文件 | 作用 | 签名 | 缓存策略 |
|---|---|---|---|
| `Nova-<ver>-setup.exe` | 安装包（NSIS，约 120MB） | `*.exe.sig` | `immutable` 一年，必须支持 Range |
| `Nova-<ver>-setup.exe.blockmap` | 差量更新块图 | 无 | 同上 |
| `Nova-<旧ver>-setup.exe.blockmap` | **旧版块图必须留着** | 无 | 同上 |
| `latest.yml` | 版本指针：version / path / sha512 / size | `latest.yml.sig` | `no-cache` |
| `policy.json` | 策略：minVersion / maintenance / 间隔 / 公告 | `policy.json.sig` | `no-cache` |
| `latest.json` | 给官网和其它消费者 | 无 | `no-cache` |

要点：

- 安装包的签名是**对 exe 整字节**签的（`updateArtifactSignature.ts`），不是对清单签的。原因见 §3.7。
- `.sig` 与文件必须**逐字节配套**，不能复用；签名内容为 base64 单行。
- 官网清单在服务器上存两份：`/opt/nova/website/dist/downloads/latest.json`（www 同源读）
  与更新源目录（备用）。

---

## 3. 客户端流程（七步）

代码入口：`src/main/updater.ts`（逻辑）、`src/main/ipc/updaterHandlers.ts`（IPC）、
`src/renderer/src/stores/updateStore.ts`（渲染层桥接）。

### 3.1 启动与初始化

1. `app ready` → 创建主窗口 → `registerUpdaterHandlers()` 注册 IPC；
2. 窗口创建完成后调 `initUpdater()`（`index.ts:607`）。**顺序不能反**：ready 前检查会让事件
   没有监听者而静默丢失，这是 electron-updater 的高频翻车点；
3. 初始化时锁定三个开关：`allowDowngrade=false`（不降级）、`autoDownload=false`（下载由策略决定）、
   `autoInstallOnAppQuit=false`（验签通过前不许关窗自动装）；
4. 未打包环境直接 no-op；联调需 `NOVA_DEV_UPDATE=1`，此时读项目根 `dev-app-update.yml`
   （默认指向 `http://127.0.0.1:8787/`）；
5. 渲染层 `App.tsx` 挂载时调 `useUpdateStore.init()`：先 `getStatus()` 对齐一次快照，再订阅
   `updater:status` 事件流（避免错过窗口建好前已发生的状态变化）。

### 3.2 什么时候检查

| 触发 | 时机 |
|---|---|
| 自动首查 | 启动后 **5 秒**（给首屏让路），每次启动只查一次 |
| 手动 | 设置 → 软件更新 → 「检查更新」 |

守卫（`doCheck` 入口）：

- 正在检查（`checking` 标志）→ 直接返回，防抖；
- 状态已是 `downloading` / `downloaded` → **不做检查**，避免把「待安装」覆盖回
  `checking/available`，导致「立即安装」按钮静默失效；
- 自动检查失败 → 退避重试 **1min / 4min / 15min**；三次用尽后**停止本次启动的自动检查**
  （不会回落到任何周期轮询），之后只能手动检查或下次启动再查；
- 用户在启动 5 秒内先手动检查 → 取消随后的自动首查，避免连续查两次。

### 3.3 拉清单

`autoUpdater.checkForUpdates()` 去读 `latest.yml`。源地址不硬编码在代码里，而是读 electron-updater
自己的配置：打包态 `resources/app-update.yml`（由 `package.json` 的 `build.publish.url` 生成），
dev 态 `dev-app-update.yml`。**换更新源 = 改 publish.url 后重新打包**，不是改运维配置。

- 无新版 → `up-to-date`，排下一次检查；
- 有新版 → 进入 §3.4。

### 3.4 拉策略并验签

拿到 `update-available` 后才去拉 `policy.json`（同一目录，5 秒超时，`Cache-Control: no-cache`）。
顺序是：HTTP → JSON 解析 → schema 校验 → **验签**。四种结果：

| 情况 | 处理 |
|---|---|
| 200 + schema 合法 + 签名正确 | `trusted`，采用 |
| 404 / 非 JSON / schema 不合法 / 超时 | 视为**无策略** |
| 拿不到 `.sig` 或验签失败 | 视为**无策略**，并打错误日志 |
| 公钥未内置（仅一期联调） | 跳过验签，采用解析结果 |

关键语义：**「无策略」= 永不强推**，并且会**清空上一轮残留的 policy**。
残留会让旧 `minVersion` 继续对新清单生效，表现为「莫名其妙被强制」，且完全不可见。

> 注意：`policy.json` 只在「确实有新版本」时才拉。所以 `maintenance=true` 的语义是
> 「有新版本但先别打扰用户」，不是「客户端停止检查」。

### 3.5 分流：强制 / 维护 / 忽略 / 可选

`mandatory = 当前版本 < policy.minVersion`（逐段数字比较，无 semver 依赖）。
判定顺序如下，**先判的优先**：

1. **维护中**（`maintenance=true`）→ 推 `up-to-date`，本次不提示；
2. **可选更新 + 用户已忽略该版本** → 推 `up-to-date`，静默；强制更新**不受忽略影响**；
3. 否则推 `available`（带 `mandatory` 和 `notes = announcement.body`）；
   - 强制 → **立刻自动下载**（不给「不更新」选项）；
   - 可选 → 只提示，等用户点「立即更新」。自动检查在本次启动已经用完，不再排下一次。

### 3.6 下载

- 开始前把 `artifactVerified` 归零、`autoInstallOnAppQuit` 关掉；
- **磁盘预检**：安装包 size × 2 ≤ `userData` 可用空间，不足直接报错（`retriable: true`），
  用户可手动重试，或清理磁盘后下次启动再查；
- 有 `.blockmap` 且服务器支持 Range（206）时走差量下载，否则自动退化为全量；
- 进度事件 → `downloading`（percent / transferred / total）。

### 3.7 下载完成：验签（最关键的一步）

electron-updater 自己会用 `latest.yml` 里的 sha512 校验字节，但这只能防传输损坏——
**清单和安装包同源同批上传，能换包的人也能换哈希**。所以客户端在 `update-downloaded` 之后
额外做一次 Ed25519 验签：

1. 从更新源取 `<安装包文件名>.sig`（8 秒超时；文件名的候选顺序：事件里的 `fileName` → 本地
   `basename`，去重后依次试）；
2. 用内置公钥（`updatePolicyPublicKey.ts`，指纹 `2350dfa20df79d5b`）对**整个 exe 字节**验签；
3. 结果：
   - **通过** → `artifactVerified=true`、打开 `autoInstallOnAppQuit`、推 `downloaded`；
   - **失败/缺签名** → 删除已下载文件、保持 `autoInstallOnAppQuit=false`、推
     `error(retriable:false)`「更新包完整性校验失败，已丢弃」，提示去官网手动下载。

> fail-closed 的含义：宁可用户升不了级，也不许装进一个来源不明的包。
> 缺 `.sig` 在客户端的表现就是「检查到新版，但每次下载完都丢弃」。

### 3.8 安装

- 只有 `downloaded` 相位 + `artifactVerified=true` 才允许安装（双保险，防以后有人绕过状态机）；
- 调 `autoUpdater.quitAndInstall(true, true)`：静默安装 + 装完自动重启；
- 强制更新由遮罩 3 秒倒计时自动触发；可选更新由用户在设置页点「立即安装并重启」；
- 用户一直不点安装、直接关窗 → `autoInstallOnAppQuit` 兜底，退出时装上（仅限已验签的包）。

---

## 4. 状态机（实际实现）

```
idle
 └─启动 5s / 手动→ checking
            ├─无新版──────────→ up-to-date ──(下次启动/手动)→ checking
            ├─维护中/已忽略────→ up-to-date ──(下次启动/手动)→ checking
            ├─可选更新────────→ available ──用户点下载→ downloading
            ├─强制更新────────→ available(mandatory) ──自动→ downloading
            ├─下载完成+验签通过→ downloaded ──安装→ 退出并重启
            └─出错───────────→ error ──启动检查按退避 1/4/15min→ checking
                                     └─退避用尽/手动检查出错：只报错，等手动或下次启动
```

`UpdateStatus` 类型定义在 `src/shared/update.ts`，主进程 → 渲染层单向推送，
channel = `updater:status`；渲染层的动作（check / download / install / dismiss）走
`ipcRenderer.invoke` 到主进程。

---

## 5. 界面行为

### 5.1 设置 → 软件更新（`UpdateSettingsPanel`）

| 相位 | 显示 |
|---|---|
| idle | 右上角「检查更新」 |
| checking | Spinner +「正在检查更新…」 |
| up-to-date | 绿勾 +「已是最新版本」 |
| available（可选） | 新版本号 + 更新说明（`notes`）+「立即更新」/「忽略此版本」 |
| available（强制） | 一行说明，操作交给全屏遮罩 |
| downloading | 进度条 + `已下载 / 总量 (百分比)` |
| downloaded | 「更新已就绪，重启后生效」+「立即安装并重启」 |
| error | 友好化文案（sha512 / 断网 / 超时做了翻译）+「重试」 |

### 5.2 强制更新遮罩（`MandatoryUpdateOverlay`）

- 触发：`mandatory && phase ∈ {available, downloading, downloaded, error}`，z-index 200 全屏、
  **无关闭按钮、无跳过**；
- 在 `available` 时锁定 `mandatory` 标志，后续相位保持遮罩，不会因为相位变化漏掉；
- `downloaded` → **3 秒倒计时**自动安装（期间可点「立即安装」提前）；提示语明确「会重启」；
- **会话宽限**：不打断正在生成的回复（提示「正在生成的回复不受影响」），遮罩只挡新输入；
  真正的中断点只有 `quitAndInstall` 一次；
- **兜底出口**：`error && retriable === false`（例如签名不通过、包装不上）时给
  「继续使用当前版本」——强制的目的是逼升级，不是把用户关在一个装不上的版本里。

### 5.3 忽略此版本

「忽略此版本」把版本号写进 `userData/nova-update-prefs.json`（`ignoredVersion`），下次遇到同版本
不再提示；**强制更新不看这个字段**。文件损坏即重置，不影响升级。

---

## 6. 失败与自愈矩阵

| 现象 | 原因 | 客户端行为 | 自愈 |
|---|---|---|---|
| 启动检查失败 | DNS / 断网 / 源站 5xx | `error(retriable:true)` | 1/4/15min 退避，用尽即停 |
| 手动检查失败 | 同上 | `error(retriable:false)` | 用户自己再点 |
| 磁盘空间不足 | 剩余 < 包大小×2 | 直接报错，不下载 | 手动重试，或下次启动 |
| 下载中断 | 网络 / Range 不支持 | `error` + 退避 | 手动重试；差量退化全量 |
| 检查到新版但装不上 | 缺 `.sig` / 签名不匹配 / 包被换 | 删除安装包 + `error(不可重试)` | **只能官网手动下载** |
| 用户反复看到同一版 | `ignoredVersion` 未写入（只读目录） | 下次启动再提示 | 可接受，无副作用 |
| 策略文件损坏 | 部署错误 | 按「无策略」处理：不强推不遮罩 | 手动检查或下次启动 |
| 强制更新期间关窗 | 用户主动 | 放弃本次升级 | 下次启动重新进遮罩 |

---

## 7. 发版流程（一条命令）

### 7.1 前置

1. **手动改版本号**：`Nova/package.json` 的 `version`（发版脚本只读不改，忘了改就会重复发同一版）；
2. **退出正在运行的 `Nova.exe`**（否则 `app.asar` 被锁，electron-builder 报
   `The process cannot access the file`；脚本会先检测并拦住）；
3. 私钥在 `Nova/scripts/.update-keys/private.pem`（**只在打包机**），SSH 私钥默认
   `C:/Users/LiKang/.ssh/id_nova_prod`（2026-12-06 从 Downloads/_Nova.pem 迁入并改名）。

### 7.2 执行

```bash
cd D:/Nova_k/Nova
node scripts/release.mjs --note "修复：xxx；优化：yyy"
```

| 参数 | 作用 |
|---|---|
| `--note "…"` | 更新说明，会作为 `policy.announcement.body` 显示在客户端更新面板 |
| `--title "…"` | 公告标题，默认 `<版本> 版本发布` |
| `--min-version x.y.z` | 强制线，**默认沿用 `deploy/policy.json` 里的上一份值** |
| `--skip-build` | 复用 `release3/` 已有产物（重传 / 补清单） |
| `--dry-run` | 只做本地准备与签名，不上传 |
| `--force` | 忽略「Nova.exe 在运行」的拦截（不推荐） |

### 7.3 脚本的六个步骤与顺序理由

| 步 | 动作 | 为什么是这个顺序 |
|---|---|---|
| 1/6 | `electron-vite build` | 渲染层与主进程必须先构建 |
| 2/6 | `electron-builder --win --publish never --config.directories.output=release3` | `release/` 常被系统扫描/运行中客户端锁住，`release3/` 干净 |
| 3/6 | 校验产物并生成 `policy.json` 与 `latest.json`（校验点：exe 存在、`latest.yml` 的 version/sha512 与实际字节一致） | 防「拿着旧产物发新版」 |
| 4/6 | 签名三件：`policy.json`、`latest.yml`、`exe` | 策略防伪造、包防换包 |
| 5/6 | **先传** exe + `.sig` + `.blockmap`（此时客户端还看不到新清单） | 中途失败 = 用户看不到更新（无害），而不是看到装不上的更新（灾难） |
| 6/6 | **再切清单**：`policy.json` → `latest.yml` → `latest.json`（更新源 + 官网各一份）→ `sed` 改官网 JSON-LD 版本号 | 清单是开关，最后一个拨 |
| 收尾 | 校验：远端 `sha256sum` 与本地一致；`curl` 一次 `latest.yml` 的 HTTP 码 | 防 scp 静默失败 |

传完后脚本会把 `release3/policy.json` 复制回 `deploy/policy.json` 作为下次 `minVersion` 基线。

> ⚠️ `--dry-run` 若没带 `--note`，公告文案会被写成默认值并落到 `deploy/policy.json`。
> 演练要么带上一致文案，要么跑完从服务器拉回来覆盖。

### 7.4 渐进放量（替代灰度）

一期没有灰度通道，用发布节奏代替：
**先传包并验证可下载（外部无感知）→ 再切 latest.yml 放量**。
脚本已经把这两步拆成 5/6 两段，手动介入时照这个顺序即可。

> ⚠️ 客户端只在启动时检查一次更新（没有周期轮询），所以「放量」实际取决于用户重启客户端。
> 切完 `latest.yml` 不等于所有在线用户都会在短时间内看到更新，发版公告与强制线的到达时间要按
> 「用户下次启动」来估算。

---

## 8. 发版后验证（5 分钟）

| # | 命令 / 动作 | 期望 |
|---|---|---|
| 1 | `curl -sI .../latest.yml` | `200` + `Cache-Control: no-cache` |
| 2 | `curl -sI -r 0-1023 .../latest.yml` | **`206`**（差量更新依赖 Range） |
| 3 | `curl -s .../latest.yml` | `version` / `size` 是本次新包 |
| 4 | `curl -sI .../Nova-<ver>-setup.exe` | `application/octet-stream` + `immutable` |
| 5 | `curl -s https://www.thenova.fun/downloads/latest.json` | `version` / `sha256` 是新包，`no-cache` |
| 6 | 官网 `Ctrl+F5` | 首屏版本号、下载文件名是新版，点下载能下到新包 |
| 7 | **旧版客户端 → 设置 → 更新 → 检查更新** | 出现新版本 + 说明 → 下载 → 安装 → 版本号更新 |

第 7 步不可自动化，**每次发版必须真机过一遍**（重点看差量率与安装后数据完好）。

---

## 9. 回滚

**只动服务器上的清单文件，不回滚 git、不重新打包、不删安装包。**

```bash
# 1) 把旧版 latest.yml + policy.json（连同各自的 .sig）盖回去
scp -i <key> latest.yml latest.yml.sig policy.json policy.json.sig \
    root@112.124.32.185:/var/www/nova-updates/updates/win/stable/

# 2) 官网清单同步回旧值（否则官网还在推新包）
scp -i <key> latest.json \
    root@112.124.32.185:/opt/nova/website/dist/downloads/latest.json

# 3) 验证
curl -s https://dl.thenova.fun/updates/win/stable/latest.yml | head -3
```

边界（必须清楚）：

- **已经升级到新版的用户无法自动降级**（`allowDowngrade=false`）——回滚只保护「还没升的人」；
  已升级的用户只能公告引导手动装旧包；
- `.sig` 必须与文件逐字节配套，签名不能复用；
- 坏版本发布后**立即回滚**比「先让用户升上去再修」影响面小得多。

---

## 10. 红线（违反直接伤到全部用户）

1. **`minVersion` 不得随手改。** 一旦大于用户版本，客户端进入不可关闭的全屏遮罩。
   非强制发布一律沿用上一份（脚本默认如此），改它必须双人核对。
2. **私钥只在打包机。** 丢了 = 所有用户永久断更新（公钥内置在已发布的客户端里，不可更换）。
3. **不要删旧版 `.blockmap`。** 删了不致命，但差量退化为全量，白费带宽。
4. **不要跳过 `.sig`。** 缺签名 = 客户端 fail-closed 丢弃更新，表现为「能查到新版但装不上」。
5. **顺序必须是先包后清单。** 中途失败最坏是「用户看不到更新」，不能是「看到装不上的更新」。
6. **不要用降级做回滚。** 版本号会写错，事故面扩大。

---

## 11. 常数速查

| 项 | 值 | 位置 |
|---|---|---|
| 首查延迟 | 5s | `updater.ts` `FIRST_CHECK_DELAY_MS` |
| 默认检查间隔 | **无周期**（仅启动一次） | `updater.ts` |
| 退避序列 | 1min / 4min / 15min，共 3 次，用尽即停 | `RETRY_DELAYS_MS` |
| policy 拉取超时 | 5s | `POLICY_TIMEOUT_MS` |
| 安装包签名拉取超时 | 8s | `ARTIFACT_SIG_TIMEOUT_MS` |
| 磁盘预检系数 | 包大小 × 2 | `DISK_SPACE_FACTOR` |
| 强制安装倒计时 | 3s | `MandatoryUpdateOverlay` |
| 公钥指纹 | `2350dfa20df79d5b` | `updatePolicyPublicKey.ts` |
| dev 联调 | `NOVA_DEV_UPDATE=1` + `dev-app-update.yml` | `updater.ts` |

---

## 12. 已知偏差 / 待办（代码与文档不一致处）

这些是整理时核对出来的真实差异，不影响当前可用性，但会误导后来的人：

1. **公告去重未接线**：`updater:seen-announcement` + `prefs.seenAnnouncementId` 主进程已具备，
   但渲染层没有任何地方调用 `seenAnnouncement`。现状是公告正文（`announcement.body`）
   作为 `notes` 随设置页展示，**不会弹一次性公告**（设计 §4.4 里的「一次性弹窗 / 托盘红点」未实现）。
2. **`nginx-updates.conf` 证书路径过期**：仓库里仍写
   `/etc/letsencrypt/live/dl.thenova.fun/`，线上已合并为单张 SAN 证书
   （`cert-name=thenova.fun`，覆盖 `thenova.fun + www + dl`）。改配置前以服务器上的实际文件为准；
   `RELEASE_CHECKLIST.md` 第 0 节那张表的证书行同样待更新。
3. **设计文档的 channel 名过时**：设计 §4.2 写 `updater:status-changed`，实现是 `updater:status`。
4. **发版归档需手工**：`release.mjs` 只 `mkdir release/`，不会自动把上一版清单归档到
   `release/_archive-<ver>/`；回滚要用归档时得自己留。
5. **`latest.json` 未签名**：它只喂官网展示与下载直链，不参与客户端升级决策，因此未做签名。
   若将来有其它消费者按它做自动化，需要补签名。
6. **强制更新下载失败的手动路径**：强制更新若由「手动检查」触发且下载失败，按当前错误路由
   走的是手动分支（只报错、不自动重试），遮罩会给「继续使用当前版本」出口。属有意兜底，
   但和「强制=不可退出」的直觉不一致，改动前先想清楚。
7. **会话宽限与设计表述不同**：设计写「遮罩在会话空闲时才接管」，实现是遮罩立即全屏、
   只挡新输入、不打断正在生成的回复（`MandatoryUpdateOverlay` 注释已按实现更新）。
8. **设计文档仍按周期检查描述**：`UPDATE_SYSTEM_DESIGN_20261013.md` §4 写的是 4 小时周期与
   `checkIntervalMinutes`；实现已改为「仅启动后检查一次」，该字段客户端已忽略（仅保留契约兼容）。

---

## 13. 首次部署（换机重建时照做）

```bash
# 1) DNS：阿里云解析加 A 记录 dl -> 112.124.32.185
# 2) 目录
mkdir -p /var/www/nova-updates/updates/win/stable /var/www/certbot
chown -R www-data:www-data /var/www/nova-updates
# 3) 证书（webroot；先只开 80 端口的 server 块让 ACME 可达，否则 443 引用不存在的证书会让 nginx -t 失败）
certbot certonly --webroot -w /var/www/certbot -d dl.thenova.fun --non-interactive --agree-tos
# 4) 启用站点（nginx 1.18 不支持 http2 on;，必须 listen 443 ssl http2）
cp deploy/nginx-updates.conf /etc/nginx/sites-available/nova-updates
ln -s /etc/nginx/sites-available/nova-updates /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
# 5) 官网：deploy/nginx-site-thenova.conf 是生产 www 站点存档
# 6) 下发任何 nginx 配置后，都要 wc -l + grep 核对服务器上的文件，再 reload
```

> 冷启动提醒：`1.0.1` 没有内置更新器，`1.0.2` 只能官网手动下载（最后一次手动升级）；
> 从 `1.0.3` 起走本文这套自动流程。
