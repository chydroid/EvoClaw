/**
 * 自然语言调度解析器测试（R25，对标 hermes cron/jobs.py parse_schedule + CJK 扩展）。
 *
 * 覆盖 hermes 五形（EN 原样）+ EvoClaw CJK 追加形态 + 均匀槽位判定 + 时区钉死。
 */

import { describe, it, expect, afterEach } from "vitest";
import {
  parseNlSchedule,
  intervalMinutesToCron,
  parseClockTime,
  naturalDayTimeToCron,
} from "./schedule-parser";

// 固定 now：2026-12-08T09:00:00Z（Asia/Shanghai = 17:00）
const NOW = Date.parse("2026-12-08T09:00:00Z");
const TZ_SH = "Asia/Shanghai";

function expectCron(input: string, expected: string, nowMs: number = NOW, tz?: string): void {
  const r = parseNlSchedule(input, nowMs, tz);
  expect(r, `「${input}」 应解析为 cron ${expected}`).toMatchObject({ ok: true });
  if (r.ok && r.parsed.kind !== "once" && r.parsed.kind !== "timestamp") {
    expect(r.parsed.cronExpression, `「${input}」 cron 表达式`).toBe(expected);
  }
}

function expectOnceDelay(input: string, delayMs: number, nowMs: number = NOW, tz?: string): void {
  const r = parseNlSchedule(input, nowMs, tz);
  expect(r, `「${input}」 应解析为一次性延迟 ${delayMs}ms`).toMatchObject({ ok: true });
  if (r.ok) {
    expect(r.parsed.kind, `「${input}」 kind`).toBe("once");
    if (r.parsed.kind === "once") {
      expect(r.parsed.delayMs).toBe(delayMs);
      expect(r.parsed.runAtIso).toBe(new Date(nowMs + delayMs).toISOString());
    }
  }
}

describe("parseNlSchedule — hermes 五形（EN，原样契约）", () => {
  it("形 1：裸时长 = 周期间隔（bare 30m → */30）", () => {
    for (const [input, expected] of [
      ["30m", "*/30 * * * *"],
      ["every 30m", "*/30 * * * *"],
      ["2h", "0 */2 * * *"],
      ["every 2h", "0 */2 * * *"],
      ["hour", "0 * * * *"],
      ["every hour", "0 * * * *"],
      ["every 3d", "0 0 */3 * *"],
    ] as const) {
      expectCron(input, expected);
    }
  });

  it("形 1：非均匀间隔如实报错（45 分钟/9 小时 cron 无等价）", () => {
    for (const input of ["45m", "every 45m", "9h", "7h", "every 45分钟"]) {
      const r = parseNlSchedule(input, NOW, TZ_SH);
      expect(r, input).toMatchObject({ ok: false });
      if (!r.ok) expect(r.error).toContain("cronExpression");
    }
  });

  it("形 1：30 天上限（对齐 hermes 1d×30）", () => {
    expectCron("30d", "0 0 */30 * *");
    expect(parseNlSchedule("31d", NOW, TZ_SH)).toMatchObject({ ok: false });
  });

  it("形 2：in N = 一次性延迟（elapsed 语义，不手算时间戳）", () => {
    expectOnceDelay("in 30m", 30 * 60_000);
    expectOnceDelay("in 2h", 2 * 3_600_000);
    expectOnceDelay("in 30s", 30_000);
    expectOnceDelay("IN 45s", 45_000);
  });

  it("形 3：自然日/时刻 → cron（hermes 原样）", () => {
    for (const [input, expected] of [
      ["every monday 9am", "0 9 * * 1"],
      ["every monday 9:30am", "30 9 * * 1"],
      ["weekdays at 9am", "0 9 * * 1-5"],
      ["weekend at noon", "0 12 * * 0,6"],
      ["every day at 9am", "0 9 * * *"],
      ["every day at 7", "0 7 * * *"],
      ["every monday, wednesday at 8:15am", "15 8 * * 1,3"],
      ["every friday midnight", "0 0 * * 5"],
    ] as const) {
      expectCron(input, expected);
    }
  });

  it("形 4：raw cron 原样透传（5/6 字段）", () => {
    for (const input of ["0 9 * * *", "*/5 * * * *", "0 0 1 1 *", "MON FRI * * 9-17 *"]) {
      const r = parseNlSchedule(input, NOW, TZ_SH);
      expect(r, input).toMatchObject({ ok: true });
      if (r.ok) expect(r.parsed.kind).toBe("cron");
    }
  });

  it("形 5：ISO 时间戳（绝对戳原样；naive 戳按任务时区钉死；纯日期 = UTC 零点）", () => {
    const abs = parseNlSchedule("2026-12-31T09:00:00Z", NOW, TZ_SH);
    expect(abs).toMatchObject({ ok: true });
    if (abs.ok && abs.parsed.kind === "timestamp") {
      expect(abs.parsed.runAtIso).toBe("2026-12-31T09:00:00.000Z");
    }
    // naive 2026-12-08T22:00:00 按 Asia/Shanghai(+8) = 14:00Z
    const naive = parseNlSchedule("2026-12-08T22:00:00", NOW, TZ_SH);
    expect(naive).toMatchObject({ ok: true });
    if (naive.ok && naive.parsed.kind === "timestamp") {
      expect(naive.parsed.runAtIso).toBe("2026-12-08T14:00:00.000Z");
    }
    // 纯日期 = UTC 零点（ECMA 语义，与 resolveOneShotRunAtMs 一致）
    const dateOnly = parseNlSchedule("2026-12-01", NOW, TZ_SH);
    expect(dateOnly).toMatchObject({ ok: true });
    if (dateOnly.ok && dateOnly.parsed.kind === "timestamp") {
      expect(dateOnly.parsed.runAtIso).toBe("2026-12-01T00:00:00.000Z");
    }
    // 空格分隔时刻亦合法
    const spaced = parseNlSchedule("2026-06-01 09:30:00Z", NOW, TZ_SH);
    expect(spaced).toMatchObject({ ok: true });
  });
});

describe("parseNlSchedule — CJK 追加形态（EvoClaw 差异点）", () => {
  it("周期间隔：每30分钟 / 每隔2小时 / 每3天 / 每2小时", () => {
    expectCron("每30分钟", "*/30 * * * *");
    expectCron("每隔30分钟", "*/30 * * * *");
    expectCron("每隔2小时", "0 */2 * * *");
    expectCron("每2小时", "0 */2 * * *");
    expectCron("每3天", "0 0 */3 * *");
    expectCron("每隔 2 小时", "0 */2 * * *");
  });

  it("周期日/时刻：每周一上午9点 / 工作日9点 / 周末中午12点 / 每天下午6点", () => {
    expectCron("每周一上午9点", "0 9 * * 1");
    expectCron("每周一上午9点", "0 9 * * 1");
    expectCron("每周一星期三上午9点", "0 9 * * 1,3");
    expectCron("工作日9点", "0 9 * * 1-5");
    expectCron("每工作日早上8点半", "30 8 * * 1-5");
    expectCron("周末中午12点", "0 12 * * 0,6");
    expectCron("每天下午6点", "0 18 * * *");
    expectCron("每天下午6点", "0 18 * * *");
    expectCron("每晚上9点", "0 21 * * *");
  });

  it("一次性延迟：30秒后 / 2小时后（sub-minute 精确到秒）", () => {
    expectOnceDelay("30秒后", 30_000);
    expectOnceDelay("30秒后", 30_000);
    expectOnceDelay("2小时后", 2 * 3_600_000);
    expectOnceDelay("10分钟后", 10 * 60_000);
  });

  it("相对日词：明天上午9点半 / 后天14:00 / 今天18点（按任务时区钉死）", () => {
    const tmr = parseNlSchedule("明天上午9点半", NOW, TZ_SH);
    expect(tmr).toMatchObject({ ok: true });
    if (tmr.ok && tmr.parsed.kind === "once") {
      expect(tmr.parsed.runAtIso).toBe("2026-12-09T01:30:00.000Z");
    }
    const dayAfter = parseNlSchedule("后天14:00", NOW, TZ_SH);
    expect(dayAfter).toMatchObject({ ok: true });
    if (dayAfter.ok && dayAfter.parsed.kind === "once") {
      expect(dayAfter.parsed.runAtIso).toBe("2026-12-10T06:00:00.000Z");
    }
    const today = parseNlSchedule("今天18点", NOW, TZ_SH);
    expect(today).toMatchObject({ ok: true });
    if (today.ok && today.parsed.kind === "once") {
      expect(today.parsed.runAtIso).toBe("2026-12-08T10:00:00.000Z");
    }
  });

  it("无前缀 CJK 时刻（「9点」隐含每天）与 EN 混合（「周一 9am」）", () => {
    expectCron("上午9点", "0 9 * * *");
    expectCron("周一 9am", "0 9 * * 1");
  });

  it("非法输入如实报错（不硬凑）", () => {
    for (const input of ["", "每周五", "周五", "明天", "blah", "每 90 分钟"]) {
      const r = parseNlSchedule(input, NOW, TZ_SH);
      expect(r, `「${input}」`).toMatchObject({ ok: false });
    }
  });
});

describe("intervalMinutesToCron — 均匀槽位判定", () => {
  it("分钟/小时/天均匀映射", () => {
    expect(intervalMinutesToCron(1)).toBe("*/1 * * * *");
    expect(intervalMinutesToCron(30)).toBe("*/30 * * * *");
    expect(intervalMinutesToCron(120)).toBe("0 */2 * * *");
    expect(intervalMinutesToCron(720)).toBe("0 */12 * * *");
    expect(intervalMinutesToCron(1440)).toBe("0 0 */1 * *");
    expect(intervalMinutesToCron(30 * 1440)).toBe("0 0 */30 * *");
  });

  it("非均匀间隔返回 null（不硬凑静默错时）", () => {
    expect(intervalMinutesToCron(45)).toBeNull();
    expect(intervalMinutesToCron(9 * 60)).toBeNull(); // 9h：24 % 9 ≠ 0
    expect(intervalMinutesToCron(7 * 60)).toBeNull(); // 7h：24 % 7 ≠ 0
    expect(intervalMinutesToCron(0.5)).toBeNull(); // sub-minute 周期不支持
    expect(intervalMinutesToCron(31 * 1440)).toBeNull(); // 超 30 天
  });
});

describe("parseClockTime / naturalDayTimeToCron 细节", () => {
  it("12h/24h 前缀判定", () => {
    expect(parseClockTime("下午3点")).toEqual([15, 0]);
    expect(parseClockTime("凌晨1点")).toEqual([1, 0]);
    expect(parseClockTime("14点")).toEqual([14, 0]);
    expect(parseClockTime("14点30")).toEqual([14, 30]);
    expect(parseClockTime("9点半")).toEqual([9, 30]);
    expect(parseClockTime("9:30")).toEqual([9, 30]);
    expect(parseClockTime("noon")).toEqual([12, 0]);
    expect(parseClockTime("midnight")).toEqual([0, 0]);
    expect(parseClockTime("下午1点35分")).toEqual([13, 35]);
    expect(parseClockTime("23点")).toEqual([23, 0]);
    expect(parseClockTime("24点")).toBeNull();
    expect(parseClockTime("上午13点")).toBeNull(); // 带 12h 前缀时 13 非法
  });

  it("naturalDayTimeToCron：EN + CJK 混合输入", () => {
    expect(naturalDayTimeToCron("monday 9am")).toBe("0 9 * * 1");
    expect(naturalDayTimeToCron("周一 9am")).toBe("0 9 * * 1");
    expect(naturalDayTimeToCron("monday 上午9点")).toBe("0 9 * * 1");
    expect(naturalDayTimeToCron("day at 9am")).toBe("0 9 * * *");
    expect(naturalDayTimeToCron("weekdays at 9am")).toBe("0 9 * * 1-5");
    expect(naturalDayTimeToCron("30m")).toBeNull(); // 非日/时刻短语（回落 interval 路径）
    expect(naturalDayTimeToCron("blah")).toBeNull();
  });
});

describe("EVOCLAW_TIMEZONE 回落（naive 时刻无 task 时区时）", () => {
  afterEach(() => {
    delete process.env.EVOCLAW_TIMEZONE;
  });

  it("naive ISO 时刻按 EVOCLAW_TIMEZONE 解释", () => {
    process.env.EVOCLAW_TIMEZONE = "America/New_York"; // 2026-12 EST = UTC-5
    const r = parseNlSchedule("2026-12-08T09:00:00", NOW, undefined);
    expect(r).toMatchObject({ ok: true });
    if (r.ok && r.parsed.kind === "timestamp") {
      expect(r.parsed.runAtIso).toBe("2026-12-08T14:00:00.000Z");
    }
  });
});
