/**
 * 自然语言调度解析器（R25，对标 hermes cron/jobs.py `parse_schedule`）。
 *
 * hermes 的做法：cronjob_manage 工具只收一个自然语言 `schedule` 串，**服务端**按五形解析，
 * 模型不必手算 ISO 时间戳或 cron 表达式：
 *  1. 周期间隔        '30m' / 'every 2h' / 'every hour'（默认永远）
 *  2. 一次性延迟      'in 30m' / 'in 2h'（「N 分钟后提醒我」正路，schema 明示
 *                    "do NOT hand-compute an absolute timestamp"）
 *  3. 自然日/时刻     'every monday 9am' / 'weekdays at 9am'
 *  4. cron 表达式     '0 9 * * *'
 *  5. 绝对 ISO 时刻   '2026-06-01T09:00:00'
 *
 * EvoClaw 差异（不照抄，写明）：
 *  - 追加 CJK 形态（本项目用户主语言）：「每周一上午9点」「30分钟后」「每隔2小时」
 *    「工作日9点」「明天上午9点半」「14点30」（24h 无 12h 前缀亦合法）。
 *  - hermes 的 interval 是 last-run 锚定（重启不漂移、DST 免疫）；EvoClaw 调度层是
 *    node-cron 墙上钟槽位——间隔类映射到 cron 只在「均匀槽位」成立（分钟数须整除 60、
 *    小时数须整除 24），非均匀间隔（如 45 分钟/9 小时）如实报错不硬凑（硬凑会
 *    静默错时），display 里标注「墙上钟槽位」。不另造一套 interval 定时器
 *    （调度层已有 runAt/cron 两种原语，复用不重造）。
 *  - hermes 时间粒度到分钟（最小单位 m）；EvoClaw cron 槽位最小 1 分钟，sub-minute
 *    只用于一次性延迟（「30秒后」= 30000ms，setTimeout 精确到秒），周期类不支持。
 *  - hermes `repeat` 缺省：一次性=1、周期=forever；EvoClaw 对应 repeatCount
 *    （周期任务最大调度运行次数，到点自动停用；一次性任务天然 1，该字段被忽略）。
 *  - hermes 相对日词（tomorrow 9am）由模型算 ISO；EvoClaw 直接解析「明天/后天+时刻」
 *    （CJK 用户主形态），naive 时刻按任务时区钉死（同 resolveOneShotRunAtMs 语义）。
 *
 * 解析器是纯函数（now/timezone 注入，可单测）；消费侧（scheduler 复合工具）把结果
 * 转成 createTask 的 cronExpression/runAt/repeatCount 既有原语，调度层触发机制零改动。
 */

/** 解析成功结果的判别联合（kind 即「该往哪个既有原语走」）。 */
export type ParsedNlSchedule =
  | { kind: "cron"; cronExpression: string; display: string }
  | { kind: "interval"; minutes: number; cronExpression: string; display: string }
  | { kind: "once"; runAtIso: string; delayMs: number; display: string }
  | { kind: "timestamp"; runAtIso: string; display: string };

export interface NlParseError {
  ok: false;
  error: string;
}

export interface NlParseOk {
  ok: true;
  parsed: ParsedNlSchedule;
}

export type NlParseResult = NlParseOk | NlParseError;

const SCHED_INVALID_HINT =
  "（可用形态：「30分钟」/「every 2h」= 周期间隔；「in 30m」/「30分钟后」= 一次性延迟；" +
  "「每周一上午9点」/「every monday 9am」/「工作日9点」= 周期日/时刻；" +
  "「0 9 * * *」= cron 表达式；ISO 时间戳 / 「明天上午9点半」= 一次性定点）";

// ─── 时长解析（hermes parse_duration + CJK 单位；返回分钟，sub-minute 为小数）───
const DURATION_MINUTES: ReadonlyMap<string, number> = new Map([
  ["s", 1 / 60], ["sec", 1 / 60], ["secs", 1 / 60], ["second", 1 / 60], ["seconds", 1 / 60],
  ["秒", 1 / 60],
  ["m", 1], ["min", 1], ["mins", 1], ["minute", 1], ["minutes", 1],
  ["分钟", 1], ["分", 1],
  ["h", 60], ["hr", 60], ["hrs", 60], ["hour", 60], ["hours", 60],
  ["小时", 60], ["时", 60],
  ["d", 1440], ["day", 1440], ["days", 1440],
  ["天", 1440],
]);

/** 「30」「2小时」「90min」「hour」（裸单位=1，hermes 语义）→ 分钟；无法解析返回 -1。 */
function parseDurationToMinutes(input: string): number {
  const m = /^\s*(\d*)\s*([a-zA-Z一-鿿]+)\s*$/.exec(input);
  if (!m) return -1;
  const value = m[1] === "" ? 1 : Number(m[1]);
  if (!Number.isFinite(value) || value <= 0) return -1;
  const perUnit = DURATION_MINUTES.get(m[2].toLowerCase());
  if (perUnit === undefined) return -1;
  return value * perUnit;
}

// ─── 周期间隔 → cron（EvoClaw 差异点：落墙上钟槽位，仅均匀槽位可映射）────

/**
 * 周期间隔（分钟）映射到 5 字段 cron 墙上钟表达式——仅均匀槽位：
 *  - 分钟数须整除 60（1/2/3/4/5/6/10/12/15/20/30）→ 分钟步长
 *  - 小时数须整除 24（1/2/3/4/6/8/12）→ 小时步长（1h = 每小时 0 * * * *）
 *  - 整天 ≤30 天（对齐 hermes 30 天上限）→ 日步长（0 0 加星号步长 D）
 *  非均匀间隔（45 分钟/9 小时等）cron 无等价 → null，调用方如实报错。
 */
export function intervalMinutesToCron(minutes: number): string | null {
  if (minutes < 1 || !Number.isInteger(minutes)) return null; // sub-minute 周期不可映射
  if (minutes < 60) {
    const m = minutes;
    return 60 % m === 0 ? `*/${m} * * * *` : null;
  }
  if (minutes % 60 !== 0) return null;
  const h = minutes / 60;
  if (h < 24 && 24 % h === 0) {
    return h === 1 ? "0 * * * *" : `0 */${h} * * *`;
  }
  const d = h / 24;
  if (Number.isInteger(d) && d <= 30) {
    return `0 0 */${d} * *`;
  }
  return null;
}

// ─── 时钟时间（hermes _parse_clock_time + CJK 时刻）────────────────────────
const CLOCK_WORDS: ReadonlyMap<string, [number, number]> = new Map([
  ["noon", [12, 0]],
  ["midday", [12, 0]],
  ["正午", [12, 0]],
  ["midnight", [0, 0]],
  ["午夜", [0, 0]],
  ["零点", [0, 0]],
]);

/**
 * CJK/EN 混合时钟时间 → 24h [hour, minute]。支持：
 *  hermes 形：9am / 9:30am / 14:00 / 7（裸 24h）/ noon / midnight
 *  CJK 形：上午9点 / 下午3点半 / 晚上9点 / 9点半 / 凌晨1点 / 14点30（无 12h 前缀的
 *          裸数字允许 24h，13–23 合法；带 上午/下午 等前缀时 1–12 制）
 * 无法解析返回 null。
 */
export function parseClockTime(input: string): [number, number] | null {
  const t = input.trim().toLowerCase().replace(/\s+/g, "");
  if (!t) return null;
  const word = CLOCK_WORDS.get(t);
  if (word) return word;
  // EN 12h am/pm：9am / 9:30am / 9pm / 12am（=0h）/ 12pm（=12h）
  const apm = /^(\d{1,2})(?::(\d{1,2}))?(am|pm)$/.exec(t);
  if (apm) {
    let h = Number(apm[1]);
    const mm = apm[2] ? Number(apm[2]) : 0;
    if (h < 1 || h > 12) return null;
    if (mm > 59) return null;
    if (apm[3] === "pm" && h < 12) h += 12;
    if (apm[3] === "am" && h === 12) h = 0;
    return [h, mm];
  }
  // CJK / 24h：上午9点 / 下午3点半 / 晚上9点 / 凌晨1点 / 9点半 / 14点30 / 9:30 / 7（裸 24h）
  const m = /^(上午|早上|中午|下午|晚上|凌晨|傍晚)?(\d{1,2})(?:[点时](\d{1,2}分?|半)?|[：:](\d{1,2}))?$/.exec(t);
  if (!m) return null;
  const period = m[1] ?? "";
  let hour = Number(m[2]);
  const minTok = m[3] ?? m[4];
  let minute = 0;
  if (minTok === "半") minute = 30; // 「9点半」= 9:30
  else if (minTok !== undefined) minute = Number(minTok.replace(/分$/, ""));
  if (period !== "") {
    // 带 12h 语境前缀：裸数字 1–12 制
    if (hour < 1 || hour > 12) return null;
    if (period === "下午" || period === "晚上" || period === "傍晚") {
      if (hour < 12) hour += 12;
    }
    if (period === "凌晨" && hour === 12) hour = 0;
    if (period === "中午" && hour < 12) hour += 12;
  } else if (hour > 23) {
    return null;
  }
  if (minute > 59) return null;
  return [hour, minute];
}

// ─── 星期映射（hermes _WEEKDAY_TO_CRON_DOW / _DAYSPEC_TO_CRON_DOW + CJK）──
const WEEKDAY_TO_CRON_DOW: ReadonlyMap<string, string> = new Map([
  ["sunday", "0"], ["sun", "0"],
  ["monday", "1"], ["mon", "1"],
  ["tuesday", "2"], ["tue", "2"], ["tues", "2"],
  ["wednesday", "3"], ["wed", "3"], ["weds", "3"],
  ["thursday", "4"], ["thu", "4"], ["thur", "4"], ["thurs", "4"],
  ["friday", "5"], ["fri", "5"],
  ["saturday", "6"], ["sat", "6"],
]);

/** 关键词日规 → cron 星期字段（hermes _DAYSPEC_TO_CRON_DOW + CJK；含单复数） */
const DAYSPEC_TO_CRON_DOW: ReadonlyMap<string, string> = new Map([
  ["day", "*"], ["days", "*"], ["daily", "*"], ["everyday", "*"],
  ["weekday", "1-5"], ["weekdays", "1-5"],
  ["weekend", "0,6"], ["weekends", "0,6"],
  ["工作日", "1-5"],
  ["周末", "0,6"],
  ["每天", "*"], ["每日", "*"],
]);

const CJK_WEEKDAY_MAP: ReadonlyMap<string, string> = new Map([
  ["一", "1"], ["二", "2"], ["三", "3"], ["四", "4"], ["五", "5"], ["六", "6"], ["日", "0"], ["天", "0"],
]);

/**
 * CJK 日规 token → 星期字段列表：
 *  - 连写「周一星期三」= 1,3（matchAll 全量扫）
 *  - 单字「一」/「三」= 1 / 3（用户常省「周」字）
 *  - 关键词 工作日/周末/每天 → 固定字段
 *  非 CJK 日规 token 返回 null（调用方据此判定「不是日/时刻短语」）。
 */
function cjkDaySpec(tok: string): string[] | null {
  if (tok === "工作日") return ["1-5"];
  if (tok === "周末") return ["0,6"];
  if (tok === "每天" || tok === "每日" || tok === "天") return ["*"];
  const hits: string[] = [];
  for (const m of tok.matchAll(/(?:周|星期|礼拜)?([一二三四五六日天])/g)) {
    const dow = CJK_WEEKDAY_MAP.get(m[1]);
    if (dow === undefined) return null;
    hits.push(dow);
  }
  return hits.length > 0 ? hits : null;
}

/**
 * CJK 日/时刻路径：日规 token（前导）+ 时刻段（尾部）。
 *  支持三种拼写（分隔符可空）：
 *   "周一 9am" / "周一上午9点"（连写）/ "一、三 上午9点"（省「周」字 + 分隔）
 *  时刻段判定：末 token 整体 parseClockTime 通过即时刻；否则（连写
 *  「周一上午9点」）用尾部后缀正则切出时刻段、剩余前缀并入日规。
 *  "9点"（无日规）→ 每天（EvoClaw 便利差异：C 形无日规默认每天，减少
 *  一句「每天」的输入成本；hermes 要求显式 day 词）。
 */
function cjkDayTimeToCron(input: string): string | null {
  const s = input.toLowerCase().trim();
  if (!s) return null;
  const toks = s.replace(/[,，、]/g, " ").trim().split(/\s+/).filter(Boolean);
  if (toks.length === 0) return null;

  // 时刻段 = 末 token（整体合法时刻）或末 token 的尾部后缀（连写形态）
  let timeText = toks[toks.length - 1];
  let dayToks = toks.slice(0, -1);
  if (parseClockTime(timeText) === null) {
    const suffix = /(?:上午|早上|中午|下午|晚上|凌晨|傍晚)?\d{1,2}(?:[点时](\d{1,2}分?|半)?|[：:]\d{1,2})?$/.exec(timeText);
    if (!suffix) return null;
    const remainder = timeText.slice(0, timeText.length - suffix[0].length).trim();
    timeText = suffix[0];
    if (remainder) dayToks = [...dayToks, remainder];
  }
  const time = parseClockTime(timeText);
  if (time === null) return null;
  const [hour, minute] = time;

  // 前导日规：关键词 / 星期 token（可多个，去重）
  const days: string[] = [];
  let keywordDow: string | null = null;
  for (const tok of dayToks) {
    if (tok === "每" || tok === "每周" || tok === "隔" || tok === "at" || tok === "在") continue;
    const kw = DAYSPEC_TO_CRON_DOW.get(tok);
    if (kw !== undefined) {
      keywordDow = kw;
      continue;
    }
    const wds = cjkDaySpec(tok);
    if (wds === null) return null; // 未知前导 token = 不是日/时刻短语
    for (const w of wds) if (!days.includes(w)) days.push(w);
  }
  let dow: string;
  if (days.length > 0) dow = days.join(",");
  else if (keywordDow !== null) dow = keywordDow;
  else dow = "*"; // 裸时刻 = 每天
  return `${minute} ${hour} * * ${dow}`;
}

/**
 * 自然日/时刻短语 → 5 字段 cron（hermes _natural_every_to_cron 同结构 + CJK）：
 *  "monday 9am" / "monday, wednesday at 9am" / "weekdays at 9am" /
 *  "周一 9am"（EN 星期 + CJK 时刻）/ "工作日 9点" / "一、三 上午9点"（省「周」字）
 *  非 EN 星期序列的输入整体交给 cjkDayTimeToCron（连写/空格皆可）。
 * 返回 null = 不是日/时刻短语（调用方回落 interval/其它路径）。
 */
export function naturalDayTimeToCron(rest: string): string | null {
  const tokens = rest.toLowerCase().replace(/[,，、]\s*/g, " ").trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;

  // ── EN 路径（hermes 原样）：关键词日规 或 星期 token 列表 + [at] + 时刻
  let dow: string | undefined = DAYSPEC_TO_CRON_DOW.get(tokens[0]);
  let idx = 1;
  if (dow === undefined) {
    const days: string[] = [];
    idx = tokens.length;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i] === "and") continue;
      const mapped = WEEKDAY_TO_CRON_DOW.get(tokens[i]);
      if (mapped === undefined) {
        idx = i;
        break;
      }
      if (!days.includes(mapped)) days.push(mapped);
    }
    if (days.length === 0) {
      // 非 EN 星期序列 → 试 CJK（连写/空格皆可）
      return cjkDayTimeToCron(rest);
    }
    dow = days.join(",");
  }
  let timeTokens = tokens.slice(idx);
  if (timeTokens.length > 0 && (timeTokens[0] === "at" || timeTokens[0] === "在")) timeTokens = timeTokens.slice(1);
  if (timeTokens.length === 0) return null;
  const enTime = parseClockTime(timeTokens.join(" "));
  if (enTime === null) return null;
  return `${enTime[1]} ${enTime[0]} * * ${dow}`;
}

// ─── 时区感知（一次性定点：naive 墙上钟按任务时区读，纯 Intl 无三方依赖）──────
const DEFAULT_SCHEDULER_TZ = "Asia/Shanghai";

function zoneOffsetMsForZone(tz: string, probeUtc: number): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const parts = dtf.formatToParts(new Date(probeUtc));
  const get = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
  return asUtc - probeUtc;
}

/** 任务时区（回落 EVOCLAW_TIMEZONE / Asia/Shanghai；非法名由调用方 catch）。 */
function effectiveZone(timezone?: string): string {
  return timezone || process.env.EVOCLAW_TIMEZONE || DEFAULT_SCHEDULER_TZ;
}

/** 任务时区墙上钟 y/m/d + hour:minute → 绝对时刻 ms（同 resolveOneShotRunAtMs 语义）。 */
function wallClockToMs(year: number, month: number, day: number, hour: number, minute: number, zone: string): number {
  // 探测锚点取当天 12:00 UTC，避免 DST 边界取错偏移段
  const anchor = Date.UTC(year, month - 1, day, 12, 0, 0);
  const naiveAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  return naiveAsUtc - zoneOffsetMsForZone(zone, anchor);
}

function delayDisplay(delayMs: number): string {
  const s = Math.round(delayMs / 1000);
  if (s < 60) return `${s} 秒`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} 分钟`;
  return `${Math.round(m / 60)} 小时（${m} 分钟）`;
}

// ─── 主解析器（五形 + CJK；now/timezone 注入，纯函数）────────────────────────

/**
 * 解析自然语言 schedule 串。
 * @param input 原始 schedule 串（工具参数 `schedule`）
 * @param nowMs 当前时刻（注入，免单测 mock Date.now）
 * @param timezone 任务 IANA 时区（naive 时刻/相对日词解释用）
 */
export function parseNlSchedule(input: string, nowMs: number, timezone?: string): NlParseResult {
  const original = input.trim();
  if (original.length === 0) {
    return { ok: false, error: `Invalid schedule: "" ${SCHED_INVALID_HINT}` };
  }
  const lower = original.toLowerCase();

  // ── 形 5：ISO 时间戳（一次性定点；日期前缀或 T后跟 HH:MM；空格分隔亦合法）
  // T 门收紧为 "T后紧跟两位小时:分"：避免大写 T 的英文串（如 "Every Tuesday 9am"）误入此路
  if (/^\d{4}-\d{2}-\d{2}(?:[ T]|$)/.test(original) || /T\d{2}:\d{2}/.test(original)) {
    const normalized = original.replace(" ", "T"); // "2026-06-01 09:30:00" → "2026-06-01T09:30:00"
    let ms: number;
    if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(normalized)) {
      ms = Date.parse(normalized); // 绝对时刻原样
    } else if (normalized.includes(":")) {
      // naive 时刻：按任务时区解释后钉死（与 resolveOneShotRunAtMs 同源语义）
      const naiveAsUtc = Date.parse(normalized + "Z");
      if (!Number.isFinite(naiveAsUtc)) {
        return { ok: false, error: `Invalid timestamp "${original}" ${SCHED_INVALID_HINT}` };
      }
      try {
        ms = naiveAsUtc - zoneOffsetMsForZone(effectiveZone(timezone), naiveAsUtc);
      } catch {
        ms = Date.parse(normalized); // 时区名非法 → host 本地（与既有 runAt 回落同语义）
      }
    } else {
      // 纯日期（"2026-06-01"）：ECMA 语义 = UTC 零点（与 resolveOneShotRunAtMs 一致）
      ms = Date.parse(normalized);
    }
    if (!Number.isFinite(ms)) {
      return { ok: false, error: `Invalid timestamp "${original}" ${SCHED_INVALID_HINT}` };
    }
    return {
      ok: true,
      parsed: {
        kind: "timestamp",
        runAtIso: new Date(ms).toISOString(),
        display: `一次性 ${new Date(ms).toISOString().slice(0, 16).replace("T", " ")}`,
      },
    };
  }

  // ── 形 2a：EN 一次性延迟 "in 30m" / "in 2h" / "in 30s"（hermes 原样：elapsed 语义）
  const inM = /^in\s+(.+)$/i.exec(original);
  if (inM) {
    const minutes = parseDurationToMinutes(inM[1].trim());
    if (minutes <= 0) {
      return { ok: false, error: `Invalid delay "${original}" — 需如「in 30m」「in 2h」「in 30s」${SCHED_INVALID_HINT}` };
    }
    const delayMs = Math.round(minutes * 60_000);
    return {
      ok: true,
      parsed: {
        kind: "once",
        runAtIso: new Date(nowMs + delayMs).toISOString(),
        delayMs,
        display: `一次性：${delayDisplay(delayMs)}后`,
      },
    };
  }

  // ── 形 2b：CJK 一次性延迟 「30分钟后」/「2小时后」/「45秒后」
  const cjkDelayM = /^(.+?)后$/.exec(lower);
  if (cjkDelayM) {
    const minutes = parseDurationToMinutes(cjkDelayM[1].trim());
    if (minutes > 0) {
      const delayMs = Math.round(minutes * 60_000);
      return {
        ok: true,
        parsed: {
          kind: "once",
          runAtIso: new Date(nowMs + delayMs).toISOString(),
          delayMs,
          display: `一次性：${delayDisplay(delayMs)}后`,
        },
      };
    }
  }

  // ── 形 5b：CJK 相对日词 「明天上午9点半」/「后天9点」/「今天14:00」
  const dayWord = /^(今天|明天|后天|大后天)\s*(.*)$/.exec(lower);
  if (dayWord) {
    const offsetMap: ReadonlyMap<string, number> = new Map([
      ["今天", 0], ["明天", 1], ["后天", 2], ["大后天", 3],
    ]);
    const dayOffset = offsetMap.get(dayWord[1]);
    if (dayOffset === undefined) {
      return { ok: false, error: `Invalid schedule "${original}" ${SCHED_INVALID_HINT}` };
    }
    const timePart = dayWord[2].trim();
    const time = timePart === "" ? null : parseClockTime(timePart);
    if (time === null) {
      return {
        ok: false,
        error: `「${dayWord[1]}」需带时刻（如「${dayWord[1]}上午9点半」「${dayWord[1]}14:00」）${SCHED_INVALID_HINT}`,
      };
    }
    const tz = effectiveZone(timezone);
    let ms: number;
    try {
      // 取任务时区的今天 y/m/d，加 dayOffset 后钉成绝对时刻（Date.UTC 自动进位月/年）
      const nowParts = new Intl.DateTimeFormat("en-US", {
        timeZone: tz, hour12: false,
        year: "numeric", month: "2-digit", day: "2-digit",
      }).formatToParts(new Date(nowMs));
      const y = Number(nowParts.find((p) => p.type === "year")?.value);
      const mo = Number(nowParts.find((p) => p.type === "month")?.value);
      const d = Number(nowParts.find((p) => p.type === "day")?.value);
      const dayUtc = new Date(Date.UTC(y, mo - 1, d + dayOffset, 12, 0, 0));
      ms = wallClockToMs(dayUtc.getUTCFullYear(), dayUtc.getUTCMonth() + 1, dayUtc.getUTCDate(), time[0], time[1], tz);
    } catch {
      // 时区不可用 → host 本地墙上钟（与既有 runAt 回落同语义）
      const base = new Date(nowMs);
      base.setDate(base.getDate() + dayOffset);
      base.setHours(time[0], time[1], 0, 0);
      ms = base.getTime();
    }
    return {
      ok: true,
      parsed: {
        kind: "once",
        runAtIso: new Date(ms).toISOString(),
        delayMs: Math.max(0, ms - nowMs),
        display: `一次性：${dayWord[1]} ${String(time[0]).padStart(2, "0")}:${String(time[1]).padStart(2, "0")}`,
      },
    };
  }

  // ── 形 3a：EN "every" 前缀（hermes 原样）：自然日/时刻 → cron；其余 → 周期间隔
  if (lower.startsWith("every")) {
    const rest = lower.slice(5).trim();
    const cronExpr = naturalDayTimeToCron(rest);
    if (cronExpr !== null) {
      return { ok: true, parsed: { kind: "cron", cronExpression: cronExpr, display: `周期 ${cronExpr}（墙上钟槽位）` } };
    }
    const minutes = parseDurationToMinutes(rest);
    if (minutes > 0) {
      const cron = intervalMinutesToCron(minutes);
      if (cron === null) {
        return { ok: false, error: intervalRangeError(original, minutes) };
      }
      return { ok: true, parsed: { kind: "interval", minutes, cronExpression: cron, display: `周期 ${cron}（≈${minutes} 分钟，墙上钟槽位）` } };
    }
    return { ok: false, error: `Invalid schedule "${original}" ${SCHED_INVALID_HINT}` };
  }

  // ── 形 3b：CJK 「每X」：「每周一上午9点」/「每隔2小时」/「每30分钟」/「每3天」
  const cjkEvery = /^(每|每隔)\s*(.*)$/.exec(lower);
  if (cjkEvery) {
    let rest = cjkEvery[2].trim();
    if (rest.startsWith("隔")) rest = rest.slice(1).trim(); // 「每隔2小时」
    // 「每天/每日X时刻」：此处 天/日 属「每」前缀（每天），非「周天/周日」（周天以 周 开头）
    if (rest[0] === "天" || rest[0] === "日") rest = rest.slice(1).trim();
    // 先试周期间隔（「2小时」「30分钟」——避免 "2小时" 被时刻正则误读成 2 点）
    const minutes = parseDurationToMinutes(rest);
    if (minutes > 0) {
      const cron = intervalMinutesToCron(minutes);
      if (cron === null) {
        return { ok: false, error: intervalRangeError(original, minutes) };
      }
      return { ok: true, parsed: { kind: "interval", minutes, cronExpression: cron, display: `周期 ${cron}（≈${minutes} 分钟，墙上钟槽位）` } };
    }
    // 再试自然日/时刻（「周一上午9点」「天上午9点」「工作日9点」）
    const cronExpr = naturalDayTimeToCron(rest);
    if (cronExpr !== null) {
      return { ok: true, parsed: { kind: "cron", cronExpression: cronExpr, display: `周期 ${cronExpr}（墙上钟槽位）` } };
    }
    return { ok: false, error: `Invalid schedule "${original}" — 需指定时刻（如「每周一上午9点」）或间隔（如「每隔2小时」）${SCHED_INVALID_HINT}` };
  }

  // ── 形 3c：无前缀自然日/时刻（hermes 的 "weekdays at 9am" / CJK「工作日9点」「周一9点」「9点」）
  const bareCron = naturalDayTimeToCron(lower);
  if (bareCron !== null) {
    return { ok: true, parsed: { kind: "cron", cronExpression: bareCron, display: `周期 ${bareCron}（墙上钟槽位）` } };
  }

  // ── 形 4：raw cron 表达式（5 或 6 字段；node-cron 支持秒字段）
  const fields = original.split(/\s+/).filter(Boolean);
  if (fields.length >= 5 && fields.slice(0, 6).every((f) => /^[A-Za-z\d*,/-]+$/.test(f))) {
    return { ok: true, parsed: { kind: "cron", cronExpression: original, display: `周期 cron ${original}` } };
  }

  // ── 形 1：裸时长（EN）"30m" / "2h" / "hour" = 周期间隔（hermes 契约：bare = recurring）
  const bareMinutes = parseDurationToMinutes(lower);
  if (bareMinutes > 0) {
    const cron = intervalMinutesToCron(bareMinutes);
    if (cron === null) {
      return { ok: false, error: intervalRangeError(original, bareMinutes) };
    }
    return { ok: true, parsed: { kind: "interval", minutes: bareMinutes, cronExpression: cron, display: `周期 ${cron}（≈${bareMinutes} 分钟，墙上钟槽位）` } };
  }

  return { ok: false, error: `Invalid schedule "${original}" ${SCHED_INVALID_HINT}` };
}

function intervalRangeError(original: string, minutes: number): string {
  const label = minutes < 1 ? `${Math.round(minutes * 60)} 秒` : `${Math.round(minutes)} 分钟`;
  return (
    `周期间隔「${original}」（≈${label}）无固定墙上钟槽位——可映射范围：` +
    `分钟（1~30，须整除 60：1/2/3/4/5/6/10/12/15/20/30）/ 整小时（须整除 24：2/3/4/6/8/12）/ 整天（≤30 天）。` +
    `非均匀间隔可直给 cronExpression；sub-minute 周期不支持，「N 秒后」一次性请用 delayMs${SCHED_INVALID_HINT}`
  );
}
