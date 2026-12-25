/**
 * ★ R42 回归：nextOccurrenceMs（nextRun 从未被写入的根因）与 DST 切换日墙上钟求值。
 */

import { describe, it, expect } from "vitest";
import { nextOccurrenceMs } from "./missed-window";
import { resolveZonedWallClockMs } from "./zone-offset";


describe("★ R42 nextOccurrenceMs（替代 node-cron 3.0.3 缺失的 nextDate）", () => {
  // 背景（已实证）：node-cron@3.0.3 的 ScheduledTask 只有 now/start/stop，**没有 nextDate**
  // （@types/node-cron 声明了它——类型撒谎）。旧 calculateNextRun 调用即抛 TypeError 被吞，
  // → 所有周期任务 nextRun 恒为 undefined：reconcile/missed/catchUp/dispatch 去重/Web UI
  // 「下次执行」全部失效。下方断言钉住「给定表达式 → 对齐的下一个发生时刻」。
  const now = Date.UTC(2026, 0, 1, 12, 53, 3); // 2026-01-01T12:53:03Z
  const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

  it("每 30 分钟：对齐到下一个 :00/:30 分钟边界（严格晚于 now）", () => {
    expect(iso(nextOccurrenceMs("*/30 * * * *", now, "UTC"))).toBe("2026-01-01T13:00:00.000Z");
  });

  it("恰在整分上 → 取下一个发生时刻，不返回当前分钟", () => {
    expect(iso(nextOccurrenceMs("* * * * *", Date.UTC(2026, 0, 1, 12, 0, 0), "UTC"))).toBe("2026-01-01T12:01:00.000Z");
  });

  it("时区生效：每天 09:00 上海 = 01:00Z；纽约（1 月 EST）= 14:00Z", () => {
    expect(iso(nextOccurrenceMs("0 9 * * *", now, "Asia/Shanghai"))).toBe("2026-01-02T01:00:00.000Z");
    expect(iso(nextOccurrenceMs("0 9 * * *", now, "America/New_York"))).toBe("2026-01-01T14:00:00.000Z");
  });

  it("非法表达式 → null（不抛）", () => {
    expect(nextOccurrenceMs("not a cron", now, "UTC")).toBeNull();
    expect(nextOccurrenceMs("0 0 31 2 *", now, "UTC")).toBeNull(); // 2 月没有 31 日 → 一年内无匹配
  });
});

describe("★ R42 DST 切换日的墙上钟求值", () => {
  it("gap（2026-03-08 NY 02:30 不存在）→ 前段偏移平移 = 03:30 EDT", () => {
    expect(new Date(resolveZonedWallClockMs(Date.UTC(2026, 2, 8, 2, 30), "America/New_York")).toISOString())
      .toBe("2026-03-08T07:30:00.000Z");
  });
  it("fold（2026-11-01 NY 01:30 出现两次）→ 取较早一次（05:30Z EDT）", () => {
    expect(new Date(resolveZonedWallClockMs(Date.UTC(2026, 10, 1, 1, 30), "America/New_York")).toISOString())
      .toBe("2026-11-01T05:30:00.000Z");
  });
  it("常规日期不受影响：09:00 NY 冬令 = 14:00Z，夏令 = 13:00Z", () => {
    expect(new Date(resolveZonedWallClockMs(Date.UTC(2026, 0, 15, 9, 0), "America/New_York")).toISOString())
      .toBe("2026-01-15T14:00:00.000Z");
    expect(new Date(resolveZonedWallClockMs(Date.UTC(2026, 6, 15, 9, 0), "America/New_York")).toISOString())
      .toBe("2026-07-15T13:00:00.000Z");
  });
});
