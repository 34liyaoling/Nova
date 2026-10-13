/**
 * policy.json 清单签名公钥（Ed25519，SPKI/DER 的 base64 形态）。
 *
 * 生成与回填流程（设计 §7.1、UPDATE_SYSTEM_DESIGN_20261013.md）：
 *   1. node scripts/update-keys.mjs   → 生成密钥对到 scripts/.update-keys/
 *      （私钥留在本机 scripts/.update-keys/，严禁提交、严禁外发）
 *   2. 脚本会自动把公钥回填到本文件
 *   3. 发布时 node scripts/sign-update.mjs <release目录> → 生成 policy.json.sig
 *
 * 空串 = 未配置：客户端跳过验签并告警（仅限一期联调；发布 checklist 含核对项）。
 */
export const UPDATE_POLICY_PUBLIC_KEY = 'MCowBQYDK2VwAyEA8LwuBhRCvdKtNN87AkFbdVu6qfM7achVIyJSDyfCPAE='
