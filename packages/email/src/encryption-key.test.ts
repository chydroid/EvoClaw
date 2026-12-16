import { describe, expect, it } from "vitest";
import { deriveEmailEncryptionKey } from "./encryption-key";

describe("deriveEmailEncryptionKey — 历史密钥兼容性", () => {
  it("64 位 hex 密钥按字节解码后截取 32 字节（与历史落盘密文一致）", () => {
    const hex = "ab".repeat(32);
    expect(deriveEmailEncryptionKey(hex)).toEqual(Buffer.from(hex, "hex").subarray(0, 32));
  });

  it("hex 解码结果与 UTF-8 字节不同——回归保护：不得退回 UTF-8 派生", () => {
    const hex = "ab".repeat(32);
    expect(deriveEmailEncryptionKey(hex)).not.toEqual(Buffer.from(hex, "utf-8").subarray(0, 32));
  });

  it("非 hex 口令按 UTF-8 字节截取，缺参得到空 Buffer（调用方给出明确错误）", () => {
    expect(deriveEmailEncryptionKey("passw0rd!中文key")).toEqual(
      Buffer.from("passw0rd!中文key", "utf-8").subarray(0, 32),
    );
    expect(deriveEmailEncryptionKey(undefined)).toHaveLength(0);
    expect(deriveEmailEncryptionKey("")).toHaveLength(0);
  });
});
