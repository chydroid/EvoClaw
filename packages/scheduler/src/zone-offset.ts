/**
 * 时区偏移求值（Intl 实现，无三方依赖）——**单一真相**。
 *
 * 为什么抽成独立模块：naive 墙上钟 → 绝对时刻的偏移求值必须处处同口径。
 * 历史上 schedule-manager（`resolveOneShotRunAtMs`）与 schedule-parser
 * （自然语言「明天01:30」解析）各有一份实现，后者用「当天 12:00 UTC」作锚点取偏移，
 * 于是在 DST 切换日与前者差出 1 小时（甚至落到前一天）——同一句自然语言，
 * ISO 写法与 CJK 写法落到的绝对时刻不同。抽成单一实现后两处口径永远一致。
 */

/**
 * IANA 时区在 probeUtc 时刻相对 UTC 的偏移（ms，东为正）。
 * @throws RangeError（时区名不被 Intl 识别时由 Intl 抛出）
 */
export function zoneOffsetMs(tz: string, probeUtc: number): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const parts = dtf.formatToParts(new Date(probeUtc));
  const get = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  // en-US hour12:false 个别 ICU 构建午夜回 "24"，% 24 归零
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
  return asUtc - probeUtc;
}

/**
 * naive 墙上钟（以 UTC 解释的 ms）→ 该时区下的绝对时刻 ms。
 *
 * 探针点 = 墙上钟当 UTC（**不是**当天正午锚点）：正午锚点在 DST 切换日会取到
 * 与墙上钟本身不同段的偏移，导致结果差 1 小时。
 *
 * 两个 DST corner 取标准语义：
 *   - 不存在墙上钟（gap）→ 按后段偏移平移（= Java/Python ZonedDateTime gap-shift）
 *   - 歧义墙上钟（fall-back 两次出现）→ 取较早一次（fold=0）
 *
 * @throws RangeError（时区名不可识别）
 */
export function resolveZonedWallClockMs(naiveAsUtc: number, tz: string): number {
  return naiveAsUtc - zoneOffsetMs(tz, naiveAsUtc);
}
