/**
 * 自然语言「明天/后天+时刻」的时区口径回归（DST 切换日）。
 *
 * 根因：schedule-parser 的相对日词路径用「当天 12:00 UTC」锚点求时区偏移，
 * 而调度层 resolveOneShotRunAtMs（及同函数内 ISO 写法）用「墙上钟当 UTC」探针。
 * DST 切换日两者取到不同偏移段 → 同一句自然语言与 ISO 写法落到不同绝对时刻，
 * 且最多差 1 小时（美东案例甚至落到前一天）。
 *
 * 治本：偏移求值抽到 zone-offset.ts 单一真相，两侧共用 resolveZonedWallClockMs。
 */
import { describe, it, expect } from "vitest";
import { parseNlSchedule } from "./schedule-parser";
import { resolveOneShotRunAtMs } from "./schedule-manager";

/** 取某个 IANA 时区「今天 y-m-d」对应的 now（当地正午附近，保证当地日期 = y-m-d）。 */
function nowMsBeforeLocalDate(tz: string, y: number, m: number, d: number): number {
  // 12:00 UTC 对绝大多数时区都落在同一当地日（东西半球 ±12h 内仍安全）
  void tz;
  return Date.UTC(y, m - 1, d, 12, 0, 0);
}

describe("自然语言相对日词 × 时区 DST 口径一致", () => {
  it("美东 DST 切换日：CJK「明天01:30」与 ISO 写法、与 resolveOneShotRunAtMs 同刻", () => {
    const tz = "America/New_York";
    // 目标墙钟 = 2026-03-08 01:30（美东 2026-03-08 02:00 跳到 03:00，01:30 在切换前）
    const now = nowMsBeforeLocalDate(tz, 2026, 3, 7);
    const cjk = parseNlSchedule("明天01:30", now, tz);
    expect(cjk.ok).toBe(true);
    if (!cjk.ok) return;
    const expected = resolveOneShotRunAtMs("2026-03-08T01:30:00", tz);
    expect(cjk.parsed.kind).toBe("once");
    if (cjk.parsed.kind !== "once") return;
    expect(Date.parse(cjk.parsed.runAtIso)).toBe(expected);
    // 同函数内 ISO 写法必须同刻
    const iso = parseNlSchedule("2026-03-08T01:30:00", now, tz);
    expect(iso.ok).toBe(true);
    if (!iso.ok || iso.parsed.kind !== "once") return;
    expect(Date.parse(iso.parsed.runAtIso)).toBe(Date.parse(cjk.parsed.runAtIso));
    // 落到的当地墙钟必须真的是 01:30（不是 00:30）
    const local = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hour12: false, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit",
    }).format(new Date(expected));
    expect(local).toContain("03/08/2026");
    expect(local).toContain("01:30");
  });

  it("美东 DST 回拨日（fall-back）：CJK 与 ISO 写法同刻（fold=0 取较早一次）", () => {
    const tz = "America/New_York";
    const now = nowMsBeforeLocalDate(tz, 2026, 10, 31);
    const cjk = parseNlSchedule("明天01:30", now, tz);
    expect(cjk.ok).toBe(true);
    if (!cjk.ok) return;
    const expected = resolveOneShotRunAtMs("2026-11-01T01:30:00", tz);
    expect(cjk.parsed.kind).toBe("once");
    if (cjk.parsed.kind !== "once") return;
    expect(Date.parse(cjk.parsed.runAtIso)).toBe(expected);
  });

  it("柏林 DST 切换日：CJK 与 ISO 写法同刻", () => {
    const tz = "Europe/Berlin";
    // 柏林 2026-03-29 02:00 → 03:00（切换前墙钟 00:30 落在 CET 段）
    const now2 = nowMsBeforeLocalDate(tz, 2026, 3, 28);
    const cjk = parseNlSchedule("明天00:30", now2, tz);
    expect(cjk.ok).toBe(true);
    if (!cjk.ok) return;
    const expected = resolveOneShotRunAtMs("2026-03-29T00:30:00", tz);
    expect(cjk.parsed.kind).toBe("once");
    if (cjk.parsed.kind !== "once") return;
    expect(Date.parse(cjk.parsed.runAtIso)).toBe(expected);
  });

  it("无 DST 时区（Asia/Shanghai）行为不变：墙钟 = 解释结果", () => {
    const tz = "Asia/Shanghai";
    const now = nowMsBeforeLocalDate(tz, 2026, 6, 30);
    const cjk = parseNlSchedule("明天09:00", now, tz);
    expect(cjk.ok).toBe(true);
    if (!cjk.ok) return;
    expect(cjk.parsed.kind).toBe("once");
    if (cjk.parsed.kind !== "once") return;
    expect(Date.parse(cjk.parsed.runAtIso)).toBe(Date.parse("2026-07-01T01:00:00.000Z"));
  });
});
