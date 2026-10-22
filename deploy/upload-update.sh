#!/usr/bin/env bash
# ⚠️ 已降级为手工兜底：日常发版请用 `node scripts/release.mjs`（见 docs/RELEASE_CHECKLIST.md）。
#    本脚本只做上传，不构建、不生成清单、不签名，且不再上传官网需要的 latest.json ——
#    误用它会出现「更新源有新版、官网还显示旧版」的不一致。
#
# Nova 更新发布上传脚本（设计 §5.1 渐进放量）—— 在 Nova 目录、打包完成后运行。
#
# 用法：
#   export NOVA_UPDATE_HOST=root@<服务器IP>
#   bash deploy/upload-update.sh
#
# 前置：npm run dist 已完成；deploy/policy.json 已按本次发布改好
#       （latestVersion / minVersion / 公告），且已并入 release/ 并签名。
#
# 关键顺序（§5.1）：先传 exe/blockmap（对用户无感知），全部就位后最后切
# latest.yml + policy.json 放量 —— 中途失败不会让客户端看到半套更新。
# 回滚 = 服务器上把 latest.yml / policy.json 换回旧版内容（§5.2，只动文件不回滚 git）。

set -euo pipefail

HOST="${NOVA_UPDATE_HOST:?请先 export NOVA_UPDATE_HOST=user@<服务器IP>}"
REMOTE_DIR="/var/www/nova-updates/updates/win/stable"
NOVA_DIR="$(cd "$(dirname "$0")/.." && pwd)"
RELEASE="$NOVA_DIR/release"

# ── 产物核对 ────────────────────────────────────────────────────────────────
for f in latest.yml; do
  [ -f "$RELEASE/$f" ] || { echo "[x] 缺少 $RELEASE/$f —— 先 npm run dist"; exit 1; }
done
EXE=$(ls "$RELEASE"/Nova-*-setup.exe 2>/dev/null | head -1 || true)
[ -n "$EXE" ] || { echo "[x] 未找到 Nova-*-setup.exe"; exit 1; }
EXE_NAME=$(basename "$EXE")

# 签名检查（Ed25519，公钥内置客户端）：清单 + 安装包本身都要签。
# 安装包签名客户端会强制校验，缺了等于新版本对所有用户不可装。
for f in latest.yml.sig policy.json.sig "$EXE_NAME.sig"; do
  [ -f "$RELEASE/$f" ] || { echo "[x] 缺少 $f —— 先 node scripts/sign-update.mjs release"; exit 1; }
done
[ -f "$RELEASE/policy.json" ] || { echo "[x] 缺少 policy.json —— 从 deploy/policy.json 复制并按本次发布修改"; exit 1; }

echo "[1/3] 上传安装包、签名与 blockmap（此时对用户无感知，latest.yml 未动）"
scp "$EXE" "$EXE.sig" "$EXE.blockmap" "$HOST:$REMOTE_DIR/"

echo "[2/3] 上传策略与签名"
scp "$RELEASE/policy.json" "$RELEASE/policy.json.sig" "$HOST:$REMOTE_DIR/"

echo "[3/3] 切换 latest.yml 放量（此刻起客户端开始收到新版本）"
scp "$RELEASE/latest.yml" "$RELEASE/latest.yml.sig" "$HOST:$REMOTE_DIR/"

echo ""
echo "✔ 上传完成。发布验证（RELEASE_CHECKLIST 第 5 步）："
echo "  ssh $HOST 'ls -la $REMOTE_DIR'"
echo "  curl -sI https://dl.thenova.fun/updates/win/stable/latest.yml | grep -i cache-control   # 应为 no-cache"
echo "  curl -sI -r 0-1023 https://dl.thenova.fun/updates/win/stable/$EXE_NAME | head -1        # 应为 HTTP 206"
echo "  真机：旧版手动「检查更新」→ 差量下载 → 安装 → 版本号/数据完好"
