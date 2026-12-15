/** 流式 token 脱敏：跨 chunk 的密钥不得先以明文进入 SSE */
import { describe, it, expect } from "vitest";
import { StreamRedactor } from "./stream-redactor";

describe("StreamRedactor", () => {
  it("跨 chunk 的 OpenAI key 在下发前被脱敏", () => {
    const r = new StreamRedactor();
    const parts = ["密钥是 sk-", "abcdefghijklmnopqrstuvwxyz", " 结尾"];
    const emitted: string[] = [];
    for (const part of parts) {
      const out = r.push(part);
      if (out) emitted.push(out);
    }
    const tail = r.flush();
    if (tail) emitted.push(tail);
    const joined = emitted.join("");
    expect(joined).toContain("[REDACTED:openai]");
    expect(joined).not.toContain("abcdefghijklmnopqrstuvwxyz");
  });

  it("普通文本全量下发（尾部由 flush 补齐）", () => {
    const r = new StreamRedactor();
    let out = r.push("你好，世界");
    out += r.flush();
    expect(out).toBe("你好，世界");
  });

  it("短密钥不满足长度门限时原样保留", () => {
    const r = new StreamRedactor();
    expect(r.push("sk-short") + r.flush()).toBe("sk-short");
  });
});
