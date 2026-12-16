/**
 * 邮件凭据加密密钥派生（单点真相）。
 *
 * 历史行为必须保持：.env 中的 EvoClaw_EMAIL_KEY 是 64 位 hex 字符串时，
 * 按**字节**解码后截取 32 字节作为 AES-256 密钥。若直接取 UTF-8 字节，
 * 会得到完全不同的密钥，已落盘的 encryptedPassword 将全部无法解密。
 *
 * 非 hex 的口令按 UTF-8 字节截取；不足 32 字节由调用方给出明确错误。
 */
export function deriveEmailEncryptionKey(raw: string | undefined | null): Buffer {
  const value = raw || "";
  if (/^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0) {
    return Buffer.from(value, "hex").subarray(0, 32);
  }
  return Buffer.from(value, "utf-8").subarray(0, 32);
}
