/**
 * R29 A6 回归：retention 过期判据（stats/run 同源）不得删活跃老会话。
 */

import { describe, it, expect } from "vitest";
import { isSessionExpiredForRetention } from "./protocol-adapter";

const NOW = Date.parse("2026-12-10T00:00:00Z");
const POLICY = { maxAgeDays: 30, maxInactiveDays: 7 };
const daysAgo = (n: number) => new Date(NOW - n * 86400000).toISOString();

describe("R29 A6：retention AND 判据", () => {
  it("30 天前创建但昨天还活跃 → 不过期（旧 OR 判据会误删）", () => {
    expect(isSessionExpiredForRetention(
      { createdAt: daysAgo(60), updatedAt: daysAgo(1) }, NOW, POLICY,
    )).toBe(false);
  });

  it("创建够老且长期不活跃 → 过期", () => {
    expect(isSessionExpiredForRetention(
      { createdAt: daysAgo(60), updatedAt: daysAgo(20) }, NOW, POLICY,
    )).toBe(true);
  });

  it("新会话长期无活动（若更新字段存在）→ 不过期：必须同时满足 maxAge", () => {
    expect(isSessionExpiredForRetention(
      { createdAt: daysAgo(2), updatedAt: daysAgo(2) }, NOW, POLICY,
    )).toBe(false);
  });

  it("时间字段缺失或非法 → 不过期（宁可漏清，绝不误删）", () => {
    expect(isSessionExpiredForRetention({}, NOW, POLICY)).toBe(false);
    expect(isSessionExpiredForRetention({ createdAt: "nope", updatedAt: "nope" }, NOW, POLICY)).toBe(false);
  });
});
