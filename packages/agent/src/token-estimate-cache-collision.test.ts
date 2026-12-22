/**
 * 2026-12-22 审计修复回归：token 估算缓存键碰撞。
 * 长文本键此前仅用「前缀 + 长度」，同前缀不同尾部的文本碰撞，
 * 返回另一批内容的估算值；消息数组键仅取每条内容前 200 字符同理。
 * 修复：键中追加全量 FNV-1a 哈希。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { estimateTokensCached, estimateMessagesTokensCached, clearTokenEstimateCache } from "./token-estimate-cache";

describe("token-estimate-cache 键碰撞（2026-12-22 审计修复）", () => {
  beforeEach(() => {
    clearTokenEstimateCache();
  });

  it("长文本：同前缀同长度不同尾部，估算不互相污染", () => {
    const prefix = "abcdefgh".repeat(125); // 1000 字符前缀
    // 尾部全 CJK（约 1 token/1.5 字）与全 ASCII（约 4 字符/token）估算差异大
    const textCjk = prefix + "中".repeat(500);
    const textAscii = prefix + "a".repeat(500);
    expect(textCjk.length).toBe(textAscii.length);

    const cjk = estimateTokensCached(textCjk);
    const ascii = estimateTokensCached(textAscii);
    // 修复前同键碰撞：ascii 命中 cjk 的缓存，返回相同值
    expect(cjk).not.toBe(ascii);
  });

  it("消息数组：同前缀不同内容不碰撞", () => {
    const prefix = "tool-result-".repeat(30); // 每条前 200 字符一致
    const a = [{ role: "tool", content: prefix + "中".repeat(300) }]; // 660 字符
    const b = [{ role: "tool", content: prefix + "短".repeat(100) }];  // 460 字符
    const estA = estimateMessagesTokensCached(a);
    const estB = estimateMessagesTokensCached(b);
    // 修复前键只取每条内容前 200 字符 → 两条消息键相同，返回值串用
    expect(estA).not.toBe(estB);
  });

  it("相同输入仍命中缓存（正确性不回归）", () => {
    const text = "x".repeat(2000);
    const first = estimateTokensCached(text);
    const second = estimateTokensCached(text);
    expect(second).toBe(first);
  });
});
