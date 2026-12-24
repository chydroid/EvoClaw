/**
 * P2-14（2026-12-24 审计）回归：library loadConfig 调用不存在的 getConfig()。
 *
 * ConfigManager 没有 getConfig()（只有 get(section) 与 getAll()），旧实现
 * 调用会抛 "getConfig is not a function"。修复后返回 getAll() 的整份配置。
 */
import { describe, it, expect } from "vitest";
import { loadConfig } from "../src/library";

describe("library loadConfig（P2-14）", () => {
  it("返回整份配置对象（不再抛 getConfig is not a function）", async () => {
    const cfg = await loadConfig();
    expect(cfg).toBeTruthy();
    expect(typeof cfg).toBe("object");
  });
});
