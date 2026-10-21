import { createPublicKey, verify, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'

/**
 * 安装包的分离签名校验（Ed25519 over 整个文件字节）。
 *
 * <p><b>为什么需要这一层</b>：electron-updater 只会拿 `latest.yml` 里的 sha512 校验下载到的字节，
 * 而 `latest.yml` 与安装包放在同一台服务器、同一次上传里 —— 能换安装包的人同样能换哈希，
 * 这道校验只能防传输损坏，防不了更新源被换包。真正能防的只有「用只有发布方能出的私钥签安装包」。</p>
 *
 * <p><b>与 policy.json 签名并存</b>：policy 签名保护的是策略（minVersion / 强制更新 / 公告），
 * 安装包签名保护的是「装进来的到底是什么」。两者用同一对密钥，但覆盖对象不同，缺一不可。</p>
 *
 * <p><b>为什么不签 latest.yml</b>：electron-updater 不接受外部替换清单，签了也没地方用；
 * 而直接签安装包字节更彻底 —— 清单、CDN、缓存中间任何一层被动过，字节校验都对不上。</p>
 *
 * <p><b>代价</b>：Ed25519 是 PureEdDSA，必须把整包读进内存（无法流式）。安装包约 120MB，
 * 只在下载完成的那一刻验一次，可以接受。</p>
 */
export interface ArtifactVerifyResult {
  ok: boolean
  /** 失败原因（写日志与用户提示）；成功时为 undefined。 */
  reason?: string
}

/**
 * 校验 `filePath` 的字节是否与 `signatureBase64` 匹配。
 *
 * @param filePath        下载到本地的安装包路径
 * @param signatureBase64 发布时生成的 `<文件名>.sig` 内容（base64）
 * @param publicKeyBase64 内置在客户端里的公钥（DER/SPKI 的 base64，与 policy 验签同一把）
 */
export function verifyArtifactSignature(
  filePath: string,
  signatureBase64: string,
  publicKeyBase64: string
): ArtifactVerifyResult {
  if (!publicKeyBase64) return { ok: false, reason: '未内置签名公钥' }
  if (!signatureBase64 || !signatureBase64.trim()) return { ok: false, reason: '签名为空' }

  let bytes: Buffer
  try {
    bytes = readFileSync(filePath)
  } catch (e) {
    return { ok: false, reason: `读取安装包失败: ${(e as Error).message}` }
  }

  let key: KeyObject
  try {
    key = createPublicKey({
      key: Buffer.from(publicKeyBase64, 'base64'),
      format: 'der',
      type: 'spki'
    })
  } catch (e) {
    return { ok: false, reason: `公钥不可用: ${(e as Error).message}` }
  }

  try {
    // Ed25519 的 hash 算法必须传 null（内部自带 SHA-512），与签名侧一致
    const ok = verify(null, bytes, key, Buffer.from(signatureBase64.trim(), 'base64'))
    return ok ? { ok: true } : { ok: false, reason: '签名与安装包不匹配' }
  } catch (e) {
    return { ok: false, reason: `验签异常: ${(e as Error).message}` }
  }
}
