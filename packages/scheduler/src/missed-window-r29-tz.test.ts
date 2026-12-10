/**
 * R29 A11 回归：countMissedSlots 必须按任务时区而非宿主时区匹配 cron 墙上钟。
 */

import { describe, it, expect } from "vitest";
import { countMissedSlots } from "./missed-window";

describe("R29 A11：missed 窗口任务时区", () => {
  const from = Date.parse("2026-12-01T00:00:00Z");
  const to = Date.parse("2026-12-04T00:00:00Z");

  it("0 9 * * * 在 Asia/Shanghai 三天命中 3 次（UTC 宿主会算成 0 次）", () => {
    const shanghai = countMissedSlots("0 9 * * *", from, to, "Asia/Shanghai");
    expect(shanghai.count).toBe(3);
  });

  it("0 9 * * * 在 UTC 时区同窗口也命中 3 次，但命中时刻相差 8 小时", () => {
    const utc = countMissedSlots("0 9 * * *", from, to, "UTC");
    const shanghai = countMissedSlots("0 9 * * *", from, to, "Asia/Shanghai");
    expect(utc.count).toBe(3);
    expect(utc.lastMissedAt! - shanghai.lastMissedAt!).toBe(8 * 3600_000);
  });
});
