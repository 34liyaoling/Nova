# Nova 更新发布 Checklist（每次发版照此执行）

> 配套：设计 `UPDATE_SYSTEM_DESIGN_20261013.md` §5；脚本 `scripts/sign-update.mjs`、`deploy/upload-update.sh`；nginx `deploy/nginx-updates.conf`。
> 红线：**回滚只动服务器上 `latest.yml` + `policy.json` 两个文件，不回滚 git、不重新打包。**

## 0. 首次部署（一次性，主域备案通过后执行）

- [ ] DNS：`dl.thenova.fun` A 记录 → llm_Server 服务器公网 IP
- [ ] `mkdir -p /var/www/nova-updates/updates/win/stable /var/www/certbot`
- [ ] `certbot certonly --webroot -w /var/www/certbot -d dl.thenova.fun`
- [ ] 安装 `deploy/nginx-updates.conf` → `/etc/nginx/conf.d/`（按文件头注释改证书路径）
- [ ] `nginx -t && systemctl reload nginx`
- [ ] 校验（见第 6 步 curl 三连），全过才算部署完成

## 1. 准备（打包前）

- [ ] `package.json` version 升版（如 1.0.1 → 1.0.2）
- [ ] 更新 `deploy/policy.json`：`latestVersion`、`minVersion`（**双人核对！误推=全体强制遮罩**）、公告 `announcement`（id 必须换新，如 `rel-1.0.2`）
- [ ] `artifactName` 模板未改（跨版本一致，否则差量退全量；1.0.2 起已冻结为 `${productName}-${version}-setup.${ext}`）
- [ ] CHANGELOG 更新

## 2. 打包与核对

- [ ] `npm run dist`（产物在 `release/`）
- [ ] 产物三件齐：`Nova-x.y.z-setup.exe` + `.exe.blockmap` + `latest.yml`
- [ ] `latest.yml` 的 `version` 是本次版本、`sha512` 与 exe 匹配（electron-builder 生成，勿手改）
- [ ] 真机试装 exe：可安装、版本号正确、旧数据完好

## 3. 并入策略并签名

- [ ] `cp deploy/policy.json release/policy.json`
- [ ] `node scripts/sign-update.mjs release` → 生成 `policy.json.sig`、`latest.yml.sig`
- [ ] 上传脚本会核对四件套（缺 .sig 会拒绝）

## 4. 上传（渐进放量）

- [ ] `export NOVA_UPDATE_HOST=root@<IP> && bash deploy/upload-update.sh`
- [ ] 脚本顺序 = 先包后清单；任何一步失败即停，此时线上仍是旧版，无影响

## 5. 放量后验证

- [ ] 真机（装旧版）：手动「检查更新」→ 差量/全量下载 → 安装 → 版本号与用户数据完好
- [ ] 观察日志差量率：`File has N changed blocks ... To download: X%`——常态 >50% 记录待办（二期 electron-builder 27 + store-asar）

## 6. curl 三连（部署/发布后必做，防缓存劫持 §8#2）

```bash
# ① 清单必须 no-cache（源站与 CDN 各查一次，内容应一致）
curl -sI https://dl.thenova.fun/updates/win/stable/latest.yml | grep -iE "cache-control|etag"
# ② exe 必须长缓存
curl -sI https://dl.thenova.fun/updates/win/stable/Nova-1.0.2-setup.exe | grep -i cache-control
# ③ Range 必须返回 206 且 Content-Type: application/octet-stream（差量依赖）
curl -sI -r 0-1023 https://dl.thenova.fun/updates/win/stable/Nova-1.0.2-setup.exe | head -3
```

## 7. 观察期 24h

- [ ] 服务器日志：`206` 差量正常；`404` = 上传不完整；`latest.yml` 请求量 = 检查次数
- [ ] 用户侧反馈：下载失败/安装报错（常见：sha512 不符 → 缓存或上传损坏，重传并重签）

## 8. 回滚（2 分钟，坏版本救急）

```bash
# 服务器上把两个文件换回上一版内容（旧版内容应提前备份在同目录 rollback/ 下）
ssh $HOST
cd /var/www/nova-updates/updates/win/stable
cp rollback/latest.yml rollback/policy.json .   # minVersion 同步降回旧版
```
- [ ] **边界**：已升级到坏版本的用户无法自动降级（electron-updater 不支持）——公告引导手动装回旧包
- [ ] 复盘后再定是否重新放量

## 9. 安全备忘

- [ ] 私钥只在打包机 `scripts/.update-keys/`（已 gitignore）；换机器 = 重新生成密钥 + 全量用户重装，**严禁丢失**
- [ ] 更新前若改过 `latest.yml`/`policy.json`，**必须重签**（.sig 与内容逐字节一致）
- [ ] 公钥指纹核对：`sha256(public.der.b64)` 前 16 位 = `2350dfa20df79d5b`（2026-10-13 轮换后）
- [ ] 发布前一键自检：`node scripts/verify-keypair.mjs`（校验私钥↔内置公钥配对 + 指纹 + 签名往返，任何 ❌ 都禁止发版）
- [ ] 密钥**无过期时间，不要主动轮换**——公钥内置每个客户端，换 = 全量用户断更新通道
- [ ] **仅当私钥泄露/疑似泄露时轮换**，顺序：① 生成新密钥对 → ② 新公钥写入版本 N 源码 → ③ 发布 N（N 的清单仍用**旧私钥**签，保证旧客户端可升级）→ ④ N 发布后改用新私钥签所有后续清单 → ⑤ 比 N 更旧的客户端收不到新提示，用公告引导升到 N
