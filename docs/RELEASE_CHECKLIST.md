# Nova 发布清单（1.0.3 起）

> 从 1.0.3 开始，发版只需要**一条命令**，官网不需要重建。
> 本文件替代了此前口头流传的流程，`deploy/upload-update.sh` 已降级为手工兜底。

---

## 0. 通道现状（2026-10-21）

| 项目 | 值 |
|---|---|
| 服务器 | `101.201.113.4`（阿里云北京 · nginx 1.24 · Ubuntu 24.04，2026-11-30 由杭州 112.124.111.154 迁入） |
| 更新源 | `https://dl.thenova.fun/updates/win/stable/` |
| 更新源目录 | `/var/www/nova-updates/updates/win/stable/` |
| 官网目录 | `/opt/nova/website/dist/`（nginx root） |
| 官网清单 | `https://www.thenova.fun/downloads/latest.json` |
| 证书 | `/etc/letsencrypt/live/dl.thenova.fun/`，到期 **2027-01-19**（自动续期已挂） |
| 当前版本 | `1.0.3` |
| 强制线 | `minVersion = 1.0.1`（**非强制**：1.0.1 及以上都不会被遮罩） |
| 签名私钥 | `Nova/scripts/.update-keys/private.pem`（**只在打包机**） |
| 签名公钥指纹 | `2350dfa20df79d5b` |
| SSH 私钥 | `C:/Users/LiKang/.ssh/id_nova_prod`（发版脚本默认读它；2026-12-06 从 Downloads 迁入 ~/.ssh 并改名） |

更新源上的文件：

```
Nova-<version>-setup.exe          安装包
Nova-<version>-setup.exe.sig      Ed25519 签名（客户端按字节校验，缺失即拒装）
Nova-<version>-setup.exe.blockmap 差量更新块图
Nova-<旧版本>-setup.exe.blockmap  旧版本块图（保留！差量下载要用）
latest.yml / latest.yml.sig       版本指针（electron-updater 读）
policy.json / policy.json.sig     策略（强制线、公告；客户端验签）
latest.json                       给官网/其它消费者的运行时清单
```

---

## 1. 发版（一条命令）

```bash
cd D:/Nova_k/Nova
node scripts/release.mjs --note "修复：xxx；优化：yyy"
```

前置：**先退出正在运行的 Nova.exe**。运行中的客户端会锁住 `app.asar`，
electron-builder 会以 `The process cannot access the file` 失败（脚本会先检测并拦住）。

| 参数 | 作用 |
|---|---|
| `--note "…"` | 本次更新说明，展示在客户端更新面板 |
| `--title "…"` | 公告标题，默认 `<版本> 版本发布` |
| `--min-version x.y.z` | 强制线，**默认沿用上一份 `deploy/policy.json`** |
| `--skip-build` | 复用 `release3/` 里已有产物（重传 / 补清单） |
| `--dry-run` | 只做本地准备与签名，不上传 |
| `--force` | 忽略「Nova.exe 在运行」的拦截（不推荐） |

脚本做的六件事：构建 → 生成 `policy.json` / `latest.json` → 三个签名 → 传安装包与 blockmap →
切清单（`policy.json` → `latest.yml` → `latest.json`）→ 校验远端 sha256。

> ⚠️ 脚本会覆盖 `release3/policy.json` 与 `deploy/policy.json`（后者是下次 `minVersion` 的基线）。
> 跑 `--dry-run` 演练时如果没带 `--note`，公告文案会被写成默认值；要么带上一致文案，要么跑完从服务器拉回来覆盖。

---

## 2. 发版后验证（5 分钟）

| # | 检查 | 期望 |
|---|---|---|
| 1 | `curl -sI https://dl.thenova.fun/updates/win/stable/latest.yml` | `200` + `Cache-Control: no-cache` |
| 2 | 同上加 `-r 0-1023` | **`206`**（差量更新依赖 Range） |
| 3 | `curl -s https://dl.thenova.fun/updates/win/stable/latest.yml` | `version:` 与 `size:` 是本次新包 |
| 4 | `curl -sI https://dl.thenova.fun/updates/win/stable/Nova-<ver>-setup.exe` | `application/octet-stream` + `immutable` |
| 5 | `curl -s https://www.thenova.fun/downloads/latest.json` | `version` / `sha256` 是本次新包，`Cache-Control: no-cache` |
| 6 | 官网 `Ctrl+F5` | 首屏版本号、下载区文件名都是新版；点下载能下到新包 |
| 7 | 旧版客户端 → 设置 → 更新 → 检查更新 | 出现新版本 + 本次公告；下载 → 安装 → 版本号更新 |

第 7 步是唯一不能自动化的一步，**每次发版必须真机过一遍**。

---

## 3. 回滚

**只动服务器上的两个清单文件，不要回滚 git、不要删安装包。**

```bash
# 1) 取回上一份清单（本地 release/_archive-<oldver>/ 有留档）
scp -i <key> root@112.124.32.185:/var/www/nova-updates/updates/win/stable/latest.yml ./latest.yml.bad

# 2) 覆盖回旧版 latest.yml + policy.json（连同各自的 .sig）
scp -i <key> release/_archive-1.0.2/latest.yml release/_archive-1.0.2/latest.yml.sig \
    root@112.124.32.185:/var/www/nova-updates/updates/win/stable/
scp -i <key> release/_archive-1.0.2/policy.json release/_archive-1.0.2/policy.json.sig \
    root@112.124.32.185:/var/www/nova-updates/updates/win/stable/

# 3) 官网清单同步回旧值（否则官网还在推新包）
#    直接改服务器上的 latest.json，或本地写好后 scp 到
#    /opt/nova/website/dist/downloads/latest.json 与更新源同目录
```

要点：

- 清单 `.sig` 必须与文件**逐字节配套**，签名不能复用。
- **已经升级到新版的用户无法自动降级**（electron-updater 不做降级）—— 要降级只能让他们手动装旧包。
- 若只是「新包有问题但还没人升」，直接把 `latest.yml` 指回上一版即可，安装包留着别删。

---

## 4. 红线（违反会直接伤到全部用户）

1. **`minVersion` 不得随手改。** 它一旦大于用户的版本，客户端会进入不可关闭的全屏遮罩。
   非强制发布一律沿用上一份值（脚本默认如此），改它必须双人核对。
2. **私钥只在打包机。** 丢了 = 所有用户的更新永久断掉（客户端内置公钥不可换）。
3. **不要删旧版本的 `.blockmap`。** 差量更新要找上一版的块图，删了只是退化成全量下载（不致命，但白费流量）。
4. **不要跳过 `.sig`。** 安装包签名缺失时客户端会直接丢弃更新（fail-closed），表现为「检查到新版但装不上」。
5. **清单与安装包同批上传。** 顺序必须是「先包、后清单」，中途失败最坏情况是用户看不到更新，而不是看到装不上的更新。

---

## 5. 故障排查（都是实际踩过的）

| 现象 | 原因 | 处理 |
|---|---|---|
| `检查更新` 报网络错误 / 一直失败 | 域名没解析，或本机 DNS 有负缓存 | `nslookup dl.thenova.fun 223.5.5.5` 复核；Windows 执行 `Clear-DnsClientCache`（`ipconfig /flushdns` 在 Git Bash 里会被路径转换破坏） |
| 打包报 `app.asar … being used by another process` | 运行中的 Nova.exe / 杀软扫描锁住产物目录 | 退出客户端；输出目录用 `release3/`（`release/`、`release2/` 都可能被锁） |
| 官网改了但看不到新版本 | 浏览器缓存了旧 HTML | 已给 `*.html` 加 `no-cache`；老缓存需一次 `Ctrl+F5` |
| 点旧版本下载链接，下到一个 HTML 文件 | SPA fallback 把 404 变成 200 | 已加 `location /downloads/ { try_files $uri =404; }` |
| `scp` 改了 nginx 配置但线上行为没变 | 传输实际没落地 / 没 reload | **每次下发后 `wc -l` + `grep` 核对服务器上的文件**，再 `nginx -t && systemctl reload nginx` |
| 客户端提示「发现新版本」但下载失败 | 缺 `.sig`、`latest.yml` 的 sha512 与实际包不符、Range 不支持 | 按第 2 节逐项 curl 核对 |
| 网页版本号对但下载按钮指向旧包 | `latest.json` 没更新 / 被缓存 | 确认两份 `latest.json`（www 与更新源）都是新的 |

---

## 6. 首次部署记录（换机重建时照做）

```bash
# 1) DNS：阿里云云解析加 A 记录 dl → 112.124.32.185
# 2) 目录
mkdir -p /var/www/nova-updates/updates/win/stable /var/www/certbot
chown -R www-data:www-data /var/www/nova-updates
# 3) 证书（webroot；先放一个只有 80 端口的 server 块让 ACME 可达）
certbot certonly --webroot -w /var/www/certbot -d dl.thenova.fun --non-interactive --agree-tos
# 4) 启用站点（nginx 1.18 不支持 http2 on;，必须 listen 443 ssl http2）
cp deploy/nginx-updates.conf /etc/nginx/sites-available/nova-updates
ln -s /etc/nginx/sites-available/nova-updates /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
# 5) 官网：deploy/nginx-site-thenova.conf 是生产 www 站点的存档
```

> 申请证书时**不能**直接启用完整配置：443 块引用了还不存在的证书，`nginx -t` 会直接失败。
