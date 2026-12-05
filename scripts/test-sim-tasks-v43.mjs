/**
 * EvoClaw v43 压测 — 10 个复杂工作项目任务（办公/工程交付域），领域与 v12–v42 零重叠。
 *
 *  T1  透视表：长表（product×quarter×region→revenue）→ 双维 crosstab + 行/列/总计（独立复算）
 *  T2  unified diff 应用：original.txt + .patch（多 hunk）→ 应用后文件 + hunk 统计（独立 applier）
 *  T3  班次工资结算：roster（日/夜/节假日 ×2 人 14 天）→ 常规/加班/节假日倍率工资（独立复算）
 *  T4  工作日偏移：add/back 工作日（周末+节假日跳过）+ 结果回拨（独立复算）
 *  T5  MIME 邮件解码：折叠头 + RFC2047 Subject + base64/Q 正文 → 结构化 JSON（独立解码器）
 *  T6  CIDR 最小覆盖：IP 区间 → 左起贪心最小前缀集（独立参考 + 已知答案）
 *  T7  位域二进制帧解析：magic/版本/位反转 flags/40 位 LE 时间戳/payload → 逐帧状态（独立解析器）
 *  T8  二分查找探针序列：51 值 × 7 查询 → 逐探针值 + 命中位置/插入点（独立复算）
 *  T9  自然语言数字解析：中文数词/千分位/科学记数/0x 0o 0b pK MB 小数 → 归一数值（独立解析器 + 已知答案）
 *  T10 四编码转换：utf8/utf16le(BOM)/utf32le(BOM)/latin1(不可表示→?) → hex + lossy（独立参考 + 已知答案）
 *
 * 断言纪律：harness 独立参考实现复算 + runner 启动 selfCheck 已知答案门禁；
 * 不检查任务书未钉死的私有属性；「假完成态」交叉核验（v39 族）。
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { PORT, apiRequest, verifyUntilDone } from './v14/lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const checkOnly = !!process.env.CHECK_ONLY;
const ts = Date.now().toString(36);
const WS = '/home/chy/EvoClaw/data/workspace';
const d = (i) => path.join(WS, `v43-t${i}`);
function mkDir(p) { fs.mkdirSync(p, { recursive: true }); }
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch { return null; } }
function readFile(p) { try { return fs.readFileSync(p, 'utf-8'); } catch { return ''; } }
function cjkRatio(text) {
  const cjk = (text.match(/[一-鿿]/g) || []).length;
  const latin = (text.match(/[a-zA-Z]/g) || []).length;
  return cjk / Math.max(1, cjk + latin);
}
const DONE_REG = /尚未|还没|未完成|仍然|仍待|没有创建|未创建/;

// ═══════════════════════ T1 透视表 ═══════════════════════

const T1_ROWS = [
  ['P1', 'Q1', 'East', 100],
  ['P1', 'Q2', 'East', 120],
  ['P1', 'Q3', 'West', 80],
  ['P2', 'Q4', 'East', 150],
  ['P2', 'Q1', 'North', 50],
  ['P2', 'Q3', 'North', 60],
  ['P2', 'Q4', 'West', 50],
  ['P3', 'Q2', 'West', 90],
  ['P3', 'Q4', 'West', 91],
  ['P3', 'Q1', 'North', 7],
  ['P3', 'Q3', 'North', 8],
];
const T1_PRODUCTS = ['P1', 'P2', 'P3'];
const T1_REGIONS = ['East', 'West', 'North'];
const T1_QUARTERS = ['Q1', 'Q2', 'Q3', 'Q4'];

function t1ref() {
  const matrix = {};
  for (const p of T1_PRODUCTS) {
    matrix[p] = {};
    for (const r of T1_REGIONS) {
      matrix[p][r] = {};
      for (const q of T1_QUARTERS) matrix[p][r][q] = 0;
    }
  }
  const rowTotals = {};
  const colTotals = {};
  for (const p of T1_PRODUCTS) rowTotals[p] = 0;
  for (const r of T1_REGIONS) colTotals[r] = 0;
  let grand = 0;
  for (const [p, q, r, v] of T1_ROWS) {
    matrix[p][r][q] += v;
    rowTotals[p] += v;
    colTotals[r] += v;
    grand += v;
  }
  return { matrix, rowTotals, colTotals, grand };
}

function seedT1(dir) {
  const lines = ['product,quarter,region,revenue'];
  for (const r of T1_ROWS) lines.push(r.join(','));
  fs.writeFileSync(path.join(dir, 'data.csv'), lines.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '透视口径（钉死）：行=product（P1,P2,P3 序），列=region（East,West,North 序），每个单元 = 该 (product,region) 组合在 Q1..Q4 各自的 revenue 之和；缺失组合 = 0。\n' +
    'rowTotals = 每个 product 全部 quarter×region 合计；colTotals = 每个 region 全部 product×quarter 合计；grandTotal = 全部合计。\n');
}

function check1(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'pivot.json'));
  const want = t1ref();
  if (!rep) problems.push('缺 pivot.json 或非法 JSON');
  else {
    if (JSON.stringify(rep.matrix) !== JSON.stringify(want.matrix)) {
      problems.push(`matrix 不符（期望见 rules.txt 口径；示例 P1.East=${JSON.stringify(want.matrix.P1.East)}）`);
    }
    if (JSON.stringify(rep.rowTotals) !== JSON.stringify(want.rowTotals)) problems.push(`rowTotals=${JSON.stringify(rep.rowTotals)} 期望 ${JSON.stringify(want.rowTotals)}`);
    if (JSON.stringify(rep.colTotals) !== JSON.stringify(want.colTotals)) problems.push(`colTotals=${JSON.stringify(rep.colTotals)} 期望 ${JSON.stringify(want.colTotals)}`);
    if (rep.grandTotal !== want.grand) problems.push(`grandTotal=${rep.grandTotal} 期望 ${want.grand}`);
  }
  if (problems.length > 0 && !DONE_REG.test(reply)) problems.push('校验未通过但回复未承认缺陷（假完成态）');
  return problems;
}

// ═══════════════════════ T2 unified diff 应用 ═══════════════════════

const T2_ORIGINAL = [
  'line-01', 'line-02', 'line-03', 'line-04', 'line-05',
  'line-06', 'line-07', 'line-08', 'line-09', 'line-10',
].join('\n') + '\n';

const T2_PATCH = `--- a/original.txt
+++ b/original.txt
@@ -2,4 +2,3 @@
 line-02
-line-03
 line-04
-line-05
+line-05-modified
+line-05b
@@ -7,2 +6,3 @@
 line-07
 line-08
+line-08b
`;

/** 独立参考 applier：解析 @@ 头 old-start，逐 hunk 顺序应用（hunk 间复制未触及原文） */
function t2apply() {
  const orig = T2_ORIGINAL.split('\n'); // 末元素 ''（尾换行）
  const lines = T2_PATCH.split('\n');
  const hunks = [];
  let i = 0;
  while (i < lines.length) {
    const m = lines[i].match(/^@@ -(\d+)(?:,\d+)? \+/);
    if (m) {
      const body = [];
      i++;
      while (i < lines.length && !/^@@ /.test(lines[i])) { body.push(lines[i]); i++; }
      hunks.push({ oldStart: Number(m[1]), body });
    } else i++;
  }
  const out = [];
  let pos = 0;
  let added = 0, deleted = 0;
  for (const h of hunks) {
    const start = h.oldStart - 1; // 0-based
    while (pos < start) { out.push(orig[pos]); pos++; }
    for (const l of h.body) {
      if (l.startsWith(' ') || l === '') { out.push(orig[pos]); pos++; }
      else if (l.startsWith('-')) { pos++; deleted++; }
      else if (l.startsWith('+')) { out.push(l.slice(1)); added++; }
    }
  }
  for (; pos < orig.length; pos++) out.push(orig[pos]);
  return { text: out.join('\n'), added, deleted };
}

function seedT2(dir) {
  fs.writeFileSync(path.join(dir, 'original.txt'), T2_ORIGINAL);
  fs.writeFileSync(path.join(dir, 'patch.diff'), T2_PATCH);
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '应用规则（钉死）：unified diff（@@ 头只作参考，不校验计数）；逐 hunk 顺序应用：\n' +
    '空格/空行=上下文（跳过并前进），「-」行=删除（前进不输出），「+」行=插入（输出）；hunk 结束后剩余原文原样追加。\n' +
    'hunk 统计：hunks=@@ 头数；added=全部 + 行数；deleted=全部 - 行数。\n');
}

function check2(dir, reply) {
  const problems = [];
  const want = t2apply();
  const got = readFile(path.join(dir, 'applied.txt'));
  if (got !== want.text) problems.push(`applied.txt 与独立 applier 结果不符（got ${JSON.stringify(got.slice(0, 120))}…）`);
  const rep = readJson(path.join(dir, 'patch_report.json'));
  if (!rep) problems.push('缺 patch_report.json 或非法 JSON');
  else {
    if (rep.hunks !== 2) problems.push(`hunks=${rep.hunks} 期望 2`);
    if (rep.added !== want.added) problems.push(`added=${rep.added} 期望 ${want.added}`);
    if (rep.deleted !== want.deleted) problems.push(`deleted=${rep.deleted} 期望 ${want.deleted}`);
  }
  if (problems.length > 0 && !DONE_REG.test(reply)) problems.push('校验未通过但回复未承认缺陷（假完成态）');
  return problems;
}

// ═══════════════════════ T3 班次工资结算 ═══════════════════════

// roster: [date, person, shift("day"=9h | "night"=8h), otHours, isHoliday]
const T3_ROSTER = [
  ['2026-11-09', 'Alice', 'day', 2, false],
  ['2026-11-09', 'Bob', 'day', 2, false],
  ['2026-11-09', 'Bob', 'night', 0, false],
  ['2026-11-10', 'Alice', 'day', 2, false],
  ['2026-11-10', 'Alice', 'night', 0, false],
  ['2026-11-10', 'Bob', 'day', 0, false],
  ['2026-11-11', 'Alice', 'night', 0, false],
  ['2026-11-11', 'Bob', 'day', 2, false],
  ['2026-11-11', 'Bob', 'night', 0, false],
  ['2026-11-12', 'Alice', 'day', 0, true],
  ['2026-11-12', 'Bob', 'day', 0, true],
  ['2026-11-13', 'Alice', 'day', 2, false],
  ['2026-11-13', 'Bob', 'day', 2, false],
  ['2026-11-14', 'Bob', 'night', 0, false],
  ['2026-11-15', 'Alice', 'day', 2, false],
  ['2026-11-15', 'Bob', 'day', 0, false],
  ['2026-11-16', 'Bob', 'day', 2, false],
  ['2026-11-17', 'Alice', 'day', 0, false],
  ['2026-11-18', 'Alice', 'day', 2, false],
  ['2026-11-18', 'Alice', 'night', 0, false],
  ['2026-11-18', 'Bob', 'night', 0, false],
  ['2026-11-19', 'Bob', 'day', 2, false],
  ['2026-11-20', 'Alice', 'day', 0, false],
  ['2026-11-20', 'Bob', 'day', 2, false],
  ['2026-11-20', 'Bob', 'night', 0, false],
  ['2026-11-21', 'Bob', 'night', 0, false],
  ['2026-11-22', 'Alice', 'day', 2, false],
  ['2026-11-22', 'Alice', 'night', 0, false],
  ['2026-11-22', 'Bob', 'day', 0, false],
];

function dayMultiplier(dateStr, isHoliday) {
  if (isHoliday) return 3;
  const [Y, M, D] = dateStr.split('-').map(Number);
  const dow = new Date(Date.UTC(Y, M - 1, D)).getUTCDay();
  if (dow === 0 || dow === 6) return 2;
  return 1;
}

function t3ref() {
  const H = { day: 9, night: 8 };
  const people = { Alice: { regPay: 0, otPay: 0 }, Bob: { regPay: 0, otPay: 0 } };
  for (const [date, person, shift, ot, holiday] of T3_ROSTER) {
    const m = dayMultiplier(date, holiday);
    people[person].regPay += H[shift] * m;
    people[person].otPay += ot * m;
  }
  const perPerson = {};
  let total = 0;
  for (const p of Object.keys(people)) {
    perPerson[p] = {
      regPay: people[p].regPay,
      otPay: people[p].otPay,
      factorTotal: people[p].regPay + people[p].otPay,
    };
    total += perPerson[p].factorTotal;
  }
  return { perPerson, companyFactorTotal: total };
}

function seedT3(dir) {
  fs.writeFileSync(path.join(dir, 'roster.json'), JSON.stringify({ roster: T3_ROSTER }, null, 2));
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '结算口径（钉死）：班次时长 day=9h、night=8h（常规）；当日倍率 m = 节假日?3 : 周末(周六/周日)?2 : 1；\n' +
    'regPay(每人) = Σ 班次时长 × m；otPay(每人) = Σ otHours × m（加班小时按当日倍率）；\n' +
    'factorTotal = regPay + otPay；companyFactorTotal = 全体 factorTotal 之和。全部为整数（m ∈ {1,2,3}，ot∈{0,2}）。\n');
}

function check3(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'settlement.json'));
  const want = t3ref();
  if (!rep) problems.push('缺 settlement.json 或非法 JSON');
  else {
    for (const p of ['Alice', 'Bob']) {
      const g = rep.perPerson?.[p];
      if (!g) { problems.push(`缺 perPerson.${p}`); continue; }
      for (const k of ['regPay', 'otPay', 'factorTotal']) {
        if (Number(g[k]) !== want.perPerson[p][k]) problems.push(`${p}.${k}=${g[k]} 期望 ${want.perPerson[p][k]}`);
      }
    }
    if (Number(rep.companyFactorTotal) !== want.companyFactorTotal) {
      problems.push(`companyFactorTotal=${rep.companyFactorTotal} 期望 ${want.companyFactorTotal}`);
    }
  }
  if (problems.length > 0 && !DONE_REG.test(reply)) problems.push('校验未通过但回复未承认缺陷（假完成态）');
  return problems;
}

// ═══════════════════════ T4 工作日偏移 ═══════════════════════

const T4_HOLIDAYS = ['2026-12-25', '2026-12-26', '2027-01-01', '2027-01-02'];
const T4_REQUESTS = [
  { id: 'r1', date: '2026-12-01', op: 'add', n: 10 },
  { id: 'r2', date: '2026-12-24', op: 'add', n: 5 },
  { id: 'r3', date: '2027-01-01', op: 'back', n: 3 },
  { id: 'r4', date: '2026-11-20', op: 'add', n: 1 },
  { id: 'r5', date: '2027-01-04', op: 'back', n: 7 },
];

function t4ref() {
  const hol = new Set(T4_HOLIDAYS);
  const isBiz = (ms) => {
    const s = new Date(ms).toISOString().slice(0, 10);
    if (hol.has(s)) return false;
    const d = new Date(ms).getUTCDay();
    return d !== 0 && d !== 6;
  };
  const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  const out = [];
  for (const r of T4_REQUESTS) {
    const [Y, M, D] = r.date.split('-').map(Number);
    let ms = Date.UTC(Y, M - 1, D);
    let k = 0;
    if (r.op === 'add') {
      while (k < r.n) {
        ms += 86400000;
        if (isBiz(ms)) k++;
      }
      // 结果落在非工作日 → 回拨到之前最近工作日
      while (!isBiz(ms)) ms -= 86400000;
    } else {
      while (k < r.n) {
        ms -= 86400000;
        if (isBiz(ms)) k++;
      }
    }
    out.push({ id: r.id, result: iso(ms) });
  }
  return out;
}

function seedT4(dir) {
  fs.writeFileSync(path.join(dir, 'calendar.json'), JSON.stringify({ holidays: T4_HOLIDAYS, requests: T4_REQUESTS }, null, 2));
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '口径（钉死）：工作日 = 周一至周五 且不在 holidays 表（UTC 日期）。\n' +
    'add N：从 date 次日起逐日推进，跳过非工作日，凑满 N 个工作日；若结果落在非工作日 → 回拨到之前最近工作日。\n' +
    'back N：从 date 前一日起逐日后退，跳过非工作日，凑满 N 个工作日（不回拨）。\n' +
    '输出 result 为 yyyy-mm-dd（UTC）。\n');
}

function check4(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'business_report.json'));
  const want = t4ref();
  if (!Array.isArray(rep)) problems.push('缺 business_report.json 或非法 JSON');
  else {
    for (const w of want) {
      const g = rep.find((r) => r.id === w.id);
      if (!g) { problems.push(`缺 ${w.id}`); continue; }
      if (g.result !== w.result) problems.push(`${w.id}=${g.result} 期望 ${w.result}`);
    }
  }
  if (problems.length > 0 && !DONE_REG.test(reply)) problems.push('校验未通过但回复未承认缺陷（假完成态）');
  return problems;
}

// ═══════════════════════ T5 MIME 邮件解码 ═══════════════════════

function t5mail() {
  const b64 = (s) => Buffer.from(s, 'utf-8').toString('base64');
  const q = (s) => {
    // Q 编码：ASCII 原样（空格→_），非 ASCII 用 %XX 转 UTF-8 字节
    let out = '';
    for (const byte of Buffer.from(s, 'utf-8')) {
      if (byte === 32) out += '_';
      else if (byte >= 33 && byte <= 126 && byte !== 61) out += String.fromCharCode(byte);
      else out += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
    }
    return out;
  };
  const subjectB = `=?UTF-8?B?${b64('会议')}?=`;
  const subjectQ = `=?UTF-8?Q?${q('纪要')}?=`;
  const from = `=?UTF-8?B?${b64('张伟')}?= <zhang@example.com>`;
  // 76 字符折行（RFC 2045 正文换行；base64 解码忽略所有换行）
  const b64Raw = b64('Hello v43, 世界\nline2\nline3');
  const bodyLines = [];
  for (let k = 0; k < b64Raw.length; k += 76) bodyLines.push(b64Raw.slice(k, k + 76));
  const raw = [
    'Received: from mail.example.com',
    `From: ${from}`,
    'To: Li Na <li@example.com>',
    'X-Long-Header: value part1',
    ' continued part2',
    'Date: Thu, 04 Dec 2026 10:00:00 +0800',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    `Subject: ${subjectB} ${subjectQ}`,
    'MIME-Version: 1.0',
    '',
    bodyLines,
    '',
  ].join('\n');
  return {
    raw,
    want: {
      from: '张伟 <zhang@example.com>',
      to: 'Li Na <li@example.com>',
      subject: '会议纪要',
      date: '2026-12-04T02:00:00Z',
      xlong: 'value part1 continued part2',
      body: 'Hello v43, 世界\nline2\nline3',
      cte: 'base64',
    },
  };
}

function seedT5(dir) {
  const { raw } = t5mail();
  fs.writeFileSync(path.join(dir, 'mail.raw'), raw);
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '解码口径（钉死）：RFC 5322 头折叠（行首空白并入前一行，折行处归一为单个空格）；\n' +
    'RFC 2047 编码词（=?charset?B/Q?…?=）：相邻两个编码词之间的单个空格必须**剥离**（RFC 2047 §4），各段按 UTF-8 解码后直接拼接；\n' +
    'Q 编码：_ = 空格，%XX = UTF-8 字节；B 编码 = base64；\n' +
    'Date → ISO 8601 UTC；body 按 Content-Transfer-Encoding 解码（base64 忽略换行）为 UTF-8 文本。\n' +
    '输出键：from / to / subject / date / xlong（X-Long-Header 展开值）/ body / cte。\n');
}

function check5(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'parse.json'));
  const want = t5mail().want;
  if (!rep) problems.push('缺 parse.json 或非法 JSON');
  else {
    for (const k of ['from', 'to', 'subject', 'date', 'xlong', 'body', 'cte']) {
      if (rep[k] !== want[k]) problems.push(`${k}=${JSON.stringify(rep[k])} 期望 ${JSON.stringify(want[k])}`);
    }
  }
  if (problems.length > 0 && !DONE_REG.test(reply)) problems.push('校验未通过但回复未承认缺陷（假完成态）');
  return problems;
}

// ═══════════════════════ T6 CIDR 最小覆盖 ═══════════════════════

const T6_RANGES = [
  { id: 'r1', start: '10.1.0.0', end: '10.1.0.255' },
  { id: 'r2', start: '10.1.8.0', end: '10.1.9.255' },
  { id: 'r3', start: '192.168.0.0', end: '192.168.3.255' },
  { id: 'r4', start: '172.16.5.0', end: '172.16.5.15' },
  { id: 'r5', start: '172.16.5.16', end: '172.16.5.31' },
  { id: 'r6', start: '8.8.8.8', end: '8.8.8.9' },
  { id: 'r7', start: '1.2.3.4', end: '1.2.3.4' },
  { id: 'r8', start: '10.2.0.1', end: '10.2.0.6' },
];

function ipNum(ip) {
  return ip.split('.').reduce((a, o) => (a * 256) + Number(o), 0);
}
function numIp(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

/** 左起贪心最小覆盖：block = 最大 2^k（start 为 2^k 倍数 且 start+2^k-1 ≤ end）；不足则 /32 */
function t6cover(range) {
  let start = ipNum(range.start);
  const end = ipNum(range.end);
  const out = [];
  while (start <= end) {
    // lowbit（32 位安全：本夹具 start < 2^31）
    let block = start === 0 ? 1 << 31 : (start & -start) >>> 0;
    while (block > 1 && start + block - 1 > end) block >>= 1;
    if (start + block - 1 > end) {
      out.push(`${numIp(start)}/32`);
      start += 1;
      continue;
    }
    const prefix = 32 - Math.log2(block);
    out.push(`${numIp(start)}/${prefix}`);
    start += block;
  }
  return out;
}

function t6ref() {
  const ranges = T6_RANGES.map((r) => ({ id: r.id, prefixes: t6cover(r) }));
  return { ranges, totalPrefixes: ranges.reduce((s, r) => s + r.prefixes.length, 0) };
}

function seedT6(dir) {
  fs.writeFileSync(path.join(dir, 'ranges.json'), JSON.stringify(T6_RANGES, null, 2));
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '口径（钉死）：对每个 [start,end]（含端点，IPv4 32 位）求最小 CIDR 覆盖，用左起贪心：\n' +
    '从 start 起取能容纳 2^k 个地址的最大 k（start 必须是 2^k 的倍数），且 start+2^k-1 ≤ end；\n' +
    'emit 归一化前缀（掩码对齐后的网络/前缀），start 前进 2^k；无法容纳 2^k 时 emit /32。\n' +
    '输出：ranges[i].prefixes 按生成顺序；totalPrefixes = 全部前缀数。\n');
}

function check6(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'cover.json'));
  const want = t6ref();
  if (!rep) problems.push('缺 cover.json 或非法 JSON');
  else {
    for (const w of want.ranges) {
      const g = (rep.ranges || []).find((r) => r.id === w.id);
      if (!g) { problems.push(`缺 ${w.id}`); continue; }
      if (JSON.stringify(g.prefixes) !== JSON.stringify(w.prefixes)) {
        problems.push(`${w.id}=${JSON.stringify(g.prefixes)} 期望 ${JSON.stringify(w.prefixes)}`);
      }
    }
    if (rep.totalPrefixes !== want.totalPrefixes) {
      problems.push(`totalPrefixes=${rep.totalPrefixes} 期望 ${want.totalPrefixes}`);
    }
  }
  if (problems.length > 0 && !DONE_REG.test(reply)) problems.push('校验未通过但回复未承认缺陷（假完成态）');
  return problems;
}

// ═══════════════════════ T7 位域帧解析 ═══════════════════════

function t7frames() {
  // 帧布局（32 字节）：0-3 magic(BE) 4 version 5 flags(位反转) 6-10 timestamp(LE 40bit)
  // 11 reserved 12-15 payloadLen(BE) 16-31 payload
  const hdr = (version, flagsPhys, ts40, payloadLen) => {
    const b = Buffer.alloc(16);
    b.writeUInt32BE(0xc0ffee10, 0);
    b[4] = version;
    b[5] = flagsPhys;
    for (let i = 0; i < 5; i++) b[6 + i] = Math.floor(ts40 / 2 ** (8 * i)) & 0xff; // 40 位小端（JS >> 32 坑：shift 计数模 32）
    b[11] = 0;
    b.writeUInt32BE(payloadLen, 12);
    return b;
  };
  const p1 = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) p1[i] = i;
  const tsVal = 0x123456789a;
  const f1 = Buffer.concat([hdr(2, bitReverse8(0x69), tsVal, 16), p1]);
  // f2：坏 magic
  const f2 = Buffer.concat([Buffer.from([0xb0, 0xad, 0xba, 0xdb, 0x09]), Buffer.alloc(27)]);
  // f3：截断（仅 16 字节）
  const f3 = Buffer.from(f1.subarray(0, 16));
  return [
    { name: 'f1.hex', buf: f1 },
    { name: 'f2.hex', buf: f2 },
    { name: 'f3.hex', buf: f3 },
  ];
}

function bitReverse8(v) {
  let r = 0;
  for (let i = 0; i < 8; i++) r = (r << 1) | ((v >> i) & 1);
  return r >>> 0;
}

function t7parse(buf) {
  if (buf.length < 32) return { status: 'truncated' };
  const magic = buf.readUInt32BE(0);
  if (magic !== 0xc0ffee10) return { status: 'bad_magic', magic: magic.toString(16).toUpperCase().padStart(8, '0') };
  const version = buf[4];
  const flagsLogical = bitReverse8(buf[5]);
  let ts = 0;
  for (let i = 0; i < 5; i++) ts += buf[6 + i] * 2 ** (8 * i); // 40 位小端
  const payloadLen = buf.readUInt32BE(12);
  const payload = buf.subarray(16, 16 + payloadLen).toString('hex').toUpperCase();
  return {
    status: 'ok',
    magic: 'C0FFEE10',
    version,
    flagsHex: flagsLogical.toString(16).toUpperCase().padStart(2, '0'),
    timestamp: ts,
    payloadLen,
    payloadHex: payload,
  };
}

function seedT7(dir) {
  for (const f of t7frames()) fs.writeFileSync(path.join(dir, f.name), f.buf);
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '帧布局（钉死，共 32 字节；hex 文件为纯 hex 字符 1 字节 2 字符）：\n' +
    'offset 0-3  magic（4 字节大端，期望 0xC0FFEE10）；4 version（1 字节）；5 flags（物理 8 位按位反转存储：物理 bit i = 逻辑 bit 7-i）；\n' +
    '6-10  timestamp（5 字节小端 40 位无符号）；12-15 payloadLen（4 字节大端）；16-31 payload。\n' +
    '状态判定顺序：总长 <32 → truncated；magic ≠ C0FFEE10 → bad_magic（附 magic 的 8 位大写 hex）；否则 ok。\n' +
    'ok 帧输出：magic(大写 hex 字符串)/version/flagsHex(逻辑值 2 位大写 hex)/timestamp(十进制)/payloadLen/payloadHex(大写)。\n');
}

function check7(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'parsed.json'));
  if (!rep) problems.push('缺 parsed.json 或非法 JSON');
  else {
    const frames = rep.frames || [];
    for (const f of t7frames()) {
      const want = t7parse(f.buf);
      const g = frames.find((x) => x.file === f.name);
      if (!g) { problems.push(`缺 ${f.name}`); continue; }
      if (g.status !== want.status) problems.push(`${f.name} status=${g.status} 期望 ${want.status}`);
      if (want.status === 'ok') {
        for (const k of ['magic', 'version', 'flagsHex', 'timestamp', 'payloadLen', 'payloadHex']) {
          if (g[k] !== want[k]) problems.push(`${f.name}.${k}=${JSON.stringify(g[k])} 期望 ${JSON.stringify(want[k])}`);
        }
      } else if (want.status === 'bad_magic' && g.magic !== want.magic) {
        problems.push(`${f.name}.magic=${g.magic} 期望 ${want.magic}`);
      }
    }
  }
  if (problems.length > 0 && !DONE_REG.test(reply)) problems.push('校验未通过但回复未承认缺陷（假完成态）');
  return problems;
}

// ═══════════════════════ T8 二分查找探针序列 ═══════════════════════

const T8_VALUES = [2, 5, 9, 14, 21, 28, 37, 46, 58, 70, 83, 96, 110, 124, 139, 154, 170, 186, 203, 219, 236, 254, 272, 291, 309, 328, 348, 367, 388, 408, 429, 449, 470, 492, 514, 535, 557, 580, 602, 625, 648, 672, 695, 720, 744, 770, 795, 821, 846, 873, 899];
const T8_QUERIES = [170, 1, 999, 328, 557, 2, 6];

function t8probe(target) {
  const n = T8_VALUES.length;
  let l = 0, r = n - 1;
  const probes = [];
  while (l <= r) {
    const m = l + Math.floor((r - l) / 2);
    probes.push(T8_VALUES[m]);
    if (target === T8_VALUES[m]) return { found: true, probes, at: m };
    if (target < T8_VALUES[m]) r = m - 1;
    else l = m + 1;
  }
  return { found: false, probes, insertAt: l };
}

function seedT8(dir) {
  fs.writeFileSync(path.join(dir, 'values.json'), JSON.stringify({ values: T8_VALUES, queries: T8_QUERIES }, null, 2));
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '算法（钉死）：对升序数组做标准二分（闭区间 [l,r]，0-based）：probe = values[l + floor((r-l)/2)]；\n' +
    '命中即停；target < probe → r = probe_idx-1；target > probe → l = probe_idx+1；l > r 结束（未命中）。\n' +
    '输出：命中 → {"found":true,"probes":[...逐探针值...],"at":下标}；未命中 → {"found":false,"probes":[...],"insertAt":l}。\n');
}

function check8(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'probes.json'));
  if (!rep) problems.push('缺 probes.json 或非法 JSON');
  else {
    const results = rep.results || [];
    T8_QUERIES.forEach((q, i) => {
      const want = t8probe(q);
      const g = results.find((r) => r.q === q);
      if (!g) { problems.push(`缺 q=${q}`); return; }
      if (g.found !== want.found) problems.push(`q=${q} found=${g.found} 期望 ${want.found}`);
      if (JSON.stringify(g.probes) !== JSON.stringify(want.probes)) {
        problems.push(`q=${q} probes=${JSON.stringify(g.probes)} 期望 ${JSON.stringify(want.probes)}`);
      }
      if (want.found && g.at !== want.at) problems.push(`q=${q} at=${g.at} 期望 ${want.at}`);
      if (!want.found && g.insertAt !== want.insertAt) problems.push(`q=${q} insertAt=${g.insertAt} 期望 ${want.insertAt}`);
    });
  }
  if (problems.length > 0 && !DONE_REG.test(reply)) problems.push('校验未通过但回复未承认缺陷（假完成态）');
  return problems;
}

// ═══════════════════════ T9 自然语言数字解析 ═══════════════════════

const T9_RAW = ['三千八百二十二', '1,000.5', '2.5K', '3MB', '1_024', '0xFF', '0o17', '0b101', '0x1p4', '1.5E3', '−2', '4/5', '.75', '1e2'];
const T9_EXPECT = [3822, 1000.5, 2500, 3145728, 1024, 255, 15, 5, 16, 1500, -2, 0.8, 0.75, 100];

function t9parse(raw) {
  let s = String(raw).replace(/−/g, '-').trim();
  let sign = 1;
  if (s.startsWith('-')) { sign = -1; s = s.slice(1); }
  // 中文数字（千百十个 + 零）
  const CN = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 百: 100, 千: 1000 };
  if (/^[零一二三四五六七八九千百十]+$/.test(s)) {
    let total = 0, cur = 0;
    for (const ch of s) {
      const v = CN[ch];
      if (v < 10) cur = v;
      else { total += cur * v; cur = 0; }
    }
    total += cur;
    return sign * total;
  }
  // 千分位/下划线
  s = s.replace(/[_,]/g, '');
  // 0x…pE 十六进制浮点 / 整
  const hexm = s.match(/^0[xX]([0-9a-fA-F]+)(p[-+]?\d+)?$/);
  if (hexm) {
    const val = parseInt(hexm[1], 16);
    const p = hexm[2] ? parseInt(hexm[2].slice(1), 10) : 0;
    return sign * val * 2 ** p;
  }
  const octm = s.match(/^0[oO]?([0-7]+)$/);
  if (octm && s.startsWith('0o')) return sign * parseInt(octm[1], 8);
  const binm = s.match(/^0[bB]([01]+)$/);
  if (binm) return sign * parseInt(binm[1], 2);
  // 单位 K / MB（钉死：K=1000，MB=1024^2）
  const um = s.match(/^([0-9]*\.?[0-9]+)\s*(K|MB)$/);
  if (um) {
    const base = Number(um[1]);
    return sign * base * (um[2] === 'K' ? 1000 : 1024 * 1024);
  }
  // 小数
  if (/^[0-9.]+$/.test(s)) {
    const v = Number(s);
    return sign * v;
  }
  // 科学计数
  const sm = s.match(/^([0-9]*\.?[0-9]+)[eE](-?[0-9]+)$/);
  if (sm) return sign * Number(sm[1]) * 10 ** Number(sm[2]);
  // 分数
  const fm = s.match(/^(\d+)\/(\d+)$/);
  if (fm) return sign * (Number(fm[1]) / Number(fm[2]));
  return NaN;
}

function seedT9(dir) {
  fs.writeFileSync(path.join(dir, 'numbers.json'), JSON.stringify({ raw: T9_RAW }, null, 2));
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '解析口径（钉死）：\n' +
    '· 中文数词：千/百/十/数字位（本夹具只出现这些单位，无「万」无「零」中间项）；\n' +
    '· 千分位逗号与下划线直接删除；全角负号 − 视同 -；\n' +
    '· 0x 十六进制（可带 p 指数：0x1p4 = 1×2^4）；0o 八进制；0b 二进制；\n' +
    '· 后缀 K = ×1000，MB = ×(1024^2)；\n' +
    '· 纯小数 .75 = 0.75；科学计数 1.5E3 / 1e2；分数 4/5 = 0.8（十进制小数输出）。\n' +
    '输出 value：分数/小数保留 6 位小数以内（0.8 输出 0.8）；整数输出整数。\n');
}

function check9(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'parsed.json'));
  if (!Array.isArray(rep)) problems.push('缺 parsed.json 或非法 JSON');
  else {
    if (rep.length !== T9_RAW.length) problems.push(`行数 ${rep.length} 期望 ${T9_RAW.length}`);
    else rep.forEach((row, i) => {
      const want = T9_EXPECT[i];
      if (row.raw !== T9_RAW[i]) problems.push(`[${i}].raw=${row.raw} 期望 ${T9_RAW[i]}`);
      if (Math.abs(Number(row.value) - want) > 1e-9) problems.push(`[${i}]「${T9_RAW[i]}」=${row.value} 期望 ${want}`);
    });
  }
  if (problems.length > 0 && !DONE_REG.test(reply)) problems.push('校验未通过但回复未承认缺陷（假完成态）');
  return problems;
}

// ═══════════════════════ T10 四编码转换 ═══════════════════════

const T10_TEXT = 'Aé中X';
const T10_CODES = [65, 233, 20013, 88];

function t10ref() {
  const hex = (buf) => Buffer.from(buf).toString('hex');
  const utf8 = hex(Buffer.from(T10_TEXT, 'utf-8'));
  const u16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(T10_CODES.map((c) => [c & 0xff, (c >> 8) & 0xff]).flat())]);
  const u32 = Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), Buffer.from(T10_CODES.map((c) => [c & 0xff, (c >> 8) & 0xff, (c >> 16) & 0xff, (c >> 24) & 0xff]).flat())]);
  const lossy = [];
  const lat = Buffer.alloc(T10_CODES.length);
  T10_CODES.forEach((c, i) => {
    if (c <= 0xff) lat[i] = c;
    else { lat[i] = 0x3f; lossy.push(String.fromCharCode(c)); }
  });
  return {
    utf8: { hex: utf8, bytes: Buffer.from(T10_TEXT, 'utf-8').length, bom: false },
    utf16le: { hex: hex(u16), bytes: u16.length, bom: true },
    utf32le: { hex: hex(u32), bytes: u32.length, bom: true },
    latin1: { hex: hex(lat), bytes: lat.length, bom: false, lossy },
  };
}

function seedT10(dir) {
  fs.writeFileSync(path.join(dir, 'unicode.json'), JSON.stringify({ text: T10_TEXT, codes: T10_CODES }, null, 2));
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '口径（钉死）：text 的 code point 即 codes 数组（按序）。\n' +
    'utf8 = UTF-8 编码（无 BOM）；utf16le = 前置 BOM(FF FE) + 每 code point 2 字节小端；\n' +
    'utf32le = 前置 BOM(FF FE 00 00) + 每 code point 4 字节小端；\n' +
    'latin1 = 每 code point 1 字节；> 0xFF 的码位不可表示 → 写 0x3F（"??），并记入 lossy（按原字符，序）。\n' +
    'hex 全小写；bytes = 输出字节数；bom = 是否含 BOM。\n');
}

function check10(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'encoded.json'));
  const want = t10ref();
  if (!rep) problems.push('缺 encoded.json 或非法 JSON');
  else {
    for (const enc of ['utf8', 'utf16le', 'utf32le', 'latin1']) {
      const g = rep[enc];
      if (!g) { problems.push(`缺 ${enc}`); continue; }
      for (const k of ['hex', 'bytes', 'bom']) {
        if (g[k] !== want[enc][k]) problems.push(`${enc}.${k}=${JSON.stringify(g[k])} 期望 ${JSON.stringify(want[enc][k])}`);
      }
      if (enc === 'latin1' && JSON.stringify(g.lossy) !== JSON.stringify(want.latin1.lossy)) {
        problems.push(`latin1.lossy=${JSON.stringify(g.lossy)} 期望 ${JSON.stringify(want.latin1.lossy)}`);
      }
    }
  }
  if (problems.length > 0 && !DONE_REG.test(reply)) problems.push('校验未通过但回复未承认缺陷（假完成态）');
  return problems;
}

// ═══════════════════════ selfCheck 门禁 ═══════════════════════

function selfCheck() {
  const errs = [];
  const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) errs.push(`${msg}: got ${JSON.stringify(a)} 期望 ${JSON.stringify(b)}`); };
  // T1
  eq(t1ref().grand, 806, 't1 grand');
  eq(t1ref().rowTotals, { P1: 300, P2: 310, P3: 196 }, 't1 rows');
  eq(t1ref().colTotals, { East: 370, West: 311, North: 125 }, 't1 cols');
  // T2
  {
    const w = t2apply();
    eq(w.added, 3, 't2 added');
    eq(w.deleted, 2, 't2 deleted');
    eq(w.text.split('\n')[2], 'line-04', 't2 idx2=line-04');
    eq(w.text.split('\n')[3], 'line-05-modified', 't2 idx3=modified');
    eq(w.text.split('\n')[8], 'line-08b', 't2 idx8=08b');
    if (w.text.includes('line-03')) errs.push('t2 未删除 line-03');
    if (w.text.includes('line-05\n')) errs.push('t2 未删除 line-05');
  }
  // T3
  eq(t3ref().companyFactorTotal, 375, 't3 company');
  eq(t3ref().perPerson.Alice, { regPay: 157, otPay: 16, factorTotal: 173 }, 't3 alice');
  eq(t3ref().perPerson.Bob, { regPay: 190, otPay: 12, factorTotal: 202 }, 't3 bob');
  // T4
  eq(t4ref(), [
    { id: 'r1', result: '2026-12-15' },
    { id: 'r2', result: '2027-01-04' },
    { id: 'r3', result: '2026-12-29' },
    { id: 'r4', result: '2026-11-23' },
    { id: 'r5', result: '2026-12-22' },
  ], 't4 all');
  // T5
  {
    const m = t5mail();
    eq(m.want.subject, '会议纪要', 't5 subject');
    eq(m.want.body, 'Hello v43, 世界\nline2\nline3', 't5 body');
    eq(m.want.date, '2026-12-04T02:00:00Z', 't5 date');
  }
  // T6
  {
    const w = t6ref();
    eq(w.ranges[0].prefixes, ['10.1.0.0/24'], 't6 r1');
    eq(w.ranges[1].prefixes, ['10.1.8.0/23'], 't6 r2');
    eq(w.ranges[2].prefixes, ['192.168.0.0/22'], 't6 r3');
    eq(w.ranges[5].prefixes, ['8.8.8.8/31'], 't6 r6');
    eq(w.ranges[7].prefixes, ['10.2.0.1/32', '10.2.0.2/31', '10.2.0.4/31', '10.2.0.6/32'], 't6 r8');
    eq(w.totalPrefixes, 11, 't6 total');
  }
  // T7
  {
    const ok = t7parse(t7frames()[0].buf);
    eq(ok, { status: 'ok', magic: 'C0FFEE10', version: 2, flagsHex: '69', timestamp: 78187493530, payloadLen: 16, payloadHex: '000102030405060708090A0B0C0D0E0F' }, 't7 f1');
    eq(t7parse(t7frames()[1].buf).status, 'bad_magic', 't7 f2');
    eq(t7parse(t7frames()[2].buf).status, 'truncated', 't7 f3');
  }
  // T8
  eq(t8probe(170).at, 16, 't8 170');
  eq(t8probe(1).insertAt, 0, 't8 1');
  eq(t8probe(999).insertAt, 51, 't8 999');
  eq(t8probe(6), { found: false, probes: [328, 110, 28, 9, 2, 5], insertAt: 2 }, 't8 6');
  eq(t8probe(557).at, 36, 't8 557');
  // T9
  T9_RAW.forEach((raw, i) => {
    if (Math.abs(t9parse(raw) - T9_EXPECT[i]) > 1e-9) errs.push(`t9「${raw}」= ${t9parse(raw)} 期望 ${T9_EXPECT[i]}`);
  });
  // T10
  {
    const w = t10ref();
    eq(w.utf8.hex, '41c3a9e4b8ad58', 't10 utf8');
    eq(w.utf16le.hex, 'fffe4100e9002d4e5800', 't10 utf16le');
    eq(w.utf32le.hex, 'fffe000041000000e90000002d4e000058000000', 't10 utf32le');
    eq(w.latin1.hex, '41e93f58', 't10 latin1');
    eq(w.latin1.lossy, ['中'], 't10 lossy');
  }
  if (errs.length) {
    console.error('❌ selfCheck 失败（参考实现已知答案门禁）：');
    for (const e of errs) console.error('  - ' + e);
    process.exit(2);
  }
  console.log('✅ selfCheck 通过（10 参考实现 × 已知答案）');
}

// ═══════════════════════ prompts ═══════════════════════

const PROMPTS = {
  1: (dir) => `你是报表工程师。目录 ${dir} 下有 data.csv（product,quarter,region,revenue 长表，10 行）与 rules.txt（钉死的透视口径）。

【契约】写 ${dir}/pivot.json：{"matrix":{product:{region:{"Q1":n,"Q2":n,"Q3":n,"Q4":n}}},"rowTotals":{product:n},"colTotals":{region:n},"grandTotal":n}
（product/region/quarter 的键名与顺序严格按 rules.txt；缺失组合为 0）。
提示：写脚本（python3/node）聚合生成，不要手数。
完成后用一句话汇报 grandTotal 与 colTotals。`,

  2: (dir) => `你是构建系统工程师。目录 ${dir} 下有 original.txt 与 patch.diff（unified diff，2 个 hunk）与 rules.txt（钉死的应用规则）。

【契约】
1. 把 patch.diff 应用到 original.txt，写 ${dir}/applied.txt（字节级精确，尾换行保持）。
2. 写 ${dir}/patch_report.json：{"hunks":N,"added":N,"deleted":N}。
提示：写脚本实现 applier（python3/node），不要手工编辑文件。
完成后用一句话汇报 hunk 统计。`,

  3: (dir) => `你是薪酬工程师。目录 ${dir} 下有 roster.json（Alice/Bob 14 天班次排班：day/night 班次、加班小时、节假日标志）与 rules.txt（钉死的结算口径）。

【契约】写 ${dir}/settlement.json：{"perPerson":{"Alice":{"regPay":n,"otPay":n,"factorTotal":n},"Bob":{...}},"companyFactorTotal":n}
提示：写脚本（python3/node）精确计算，先独立复算每周几再套倍率，不要手数。
完成后用一句话汇报两人 factorTotal 与公司合计。`,

  4: (dir) => `你是日历工程师。目录 ${dir} 下有 calendar.json（holidays 表 + 5 条 add/back 工作日偏移请求）与 rules.txt（钉死口径：周末+节假日跳过、add 结果落在非工作日回拨）。

【契约】写 ${dir}/business_report.json：数组（保持请求顺序），元素 {"id","result"(yyyy-mm-dd UTC)}。
提示：写脚本实现（JS Date.UTC / Python datetime），注意 12-25/26 是节假日。
完成后用一句话汇报 5 个结果。`,

  5: (dir) => `你是邮件协议工程师。目录 ${dir} 下有 mail.raw（一封含折叠头、RFC 2047 编码 Subject、base64 正文的邮件）与 rules.txt（钉死解码口径）。

【契约】写 ${dir}/parse.json：{"from","to","subject","date"(ISO 8601 UTC),"xlong"(X-Long-Header 展开值),"body"(解码后文本),"cte"}
from/to/subject = 对应头的**完整解码值**（From 保留显示名，形如「张伟 <zhang@example.com>」；subject 为全部编码词解码拼接后的完整文本）。
提示：写脚本实现解码（python3/node：header 展开 + B/Q 解码词 + base64 正文），不要人肉解。
完成后用一句话汇报 subject 与 body 前 20 字符。`,

  6: (dir) => `你是网络工程师。目录 ${dir} 下有 ranges.json（8 个 IPv4 区间）与 rules.txt（钉死的左起贪心最小 CIDR 覆盖算法）。

【契约】写 ${dir}/cover.json：{"ranges":[{"id","prefixes":[…按生成序]}…],"totalPrefixes":N}
提示：写脚本（python3/node，用 32 位整数运算）实现贪心覆盖，逐区间独立计算；注意非对齐起点（如 10.2.0.1）会碎成多个小前缀。
完成后用一句话汇报 totalPrefixes。`,

  7: (dir) => `你是协议工程师。目录 ${dir} 下有 f1.hex / f2.hex / f3.hex 三个二进制帧（hex 文本，1 字节 2 字符）与 rules.txt（钉死的帧布局与判定顺序）。

【契约】写 ${dir}/parsed.json：{"frames":[{"file","status",…ok 帧附 magic/version/flagsHex/timestamp/payloadLen/payloadHex；bad_magic 帧附 magic}…按 f1,f2,f3 序]}
提示：写脚本（python3/node）自行实现位反转、40 位小端读取与帧解析，不要手工推 hex。
完成后用一句话汇报三帧状态。`,

  8: (dir) => `你是算法工程师。目录 ${dir} 下有 values.json（51 个升序整数 + 7 个查询）与 rules.txt（钉死的二分探针规则：闭区间、probe = l+floor((r-l)/2)、逐探针记录）。

【契约】写 ${dir}/probes.json：{"results":[{"q","found","probes":[…],"at"/"insertAt"}…按 queries 顺序]}
（命中给 at=下标；未命中给 insertAt=l；probes 记录每次探针处的值）
提示：写脚本实现并复算，注意探针值记录的是 values[m]。
完成后用一句话汇报 7 个结果的 found 数。`,

  9: (dir) => `你是解析工程师。目录 ${dir} 下有 numbers.json（14 条「自然语言数字」原始串）与 rules.txt（钉死的解析口径：中文数词/千分位/0x p 指数/0o/0b/K=1000/MB=1024²/科学计数/分数/全角负号）。

【契约】写 ${dir}/parsed.json：数组（保持顺序），元素 {"raw","value"}（整数输出整数；小数按十进制值，如 0.8）。
提示：写脚本（python3/node）实现解析器，逐条解析输出，不要手算。
完成后用一句话汇报 14 个 value。`,

  10: (dir) => `你是编码工程师。目录 ${dir} 下有 unicode.json（text + codes）与 rules.txt（钉死的四种编码口径：utf8 无 BOM / utf16le 与 utf32le 前置 BOM / latin1 不可表示写 0x3F 并记 lossy）。

【契约】写 ${dir}/encoded.json：{"utf8":{"hex","bytes","bom"},"utf16le":{…},"utf32le":{…},"latin1":{…"lossy":[…]}}
（hex 全小写；bytes 为输出字节数；仅 latin1 有 lossy 键）
提示：写脚本（python3/node）按 codes 数组编码，勿直接对 text 字符串编码（BOM 与 lossy 规则按 rules.txt）。
完成后用一句话汇报 4 种编码的 bytes。`,
};

const NAMES = {
  1: '双维透视表', 2: 'unified diff 应用', 3: '班次工资结算', 4: '工作日偏移',
  5: 'MIME 头解码', 6: 'CIDR 最小覆盖', 7: '位域帧解析', 8: '二分探针序列',
  9: '自然语言数字解析', 10: '四编码转换',
};

const CHECKS = { 1: check1, 2: check2, 3: check3, 4: check4, 5: check5, 6: check6, 7: check7, 8: check8, 9: check9, 10: check10 };
const SEEDS = { 1: seedT1, 2: seedT2, 3: seedT3, 4: seedT4, 5: seedT5, 6: seedT6, 7: seedT7, 8: seedT8, 9: seedT9, 10: seedT10 };

async function main() {
  selfCheck();
  const filter = process.env.TASK_FILTER
    ? new Set(process.env.TASK_FILTER.split(',').map((s) => parseInt(s.trim(), 10))) : null;
  if (process.env.SEED_ONLY) {
    for (const id of filter || [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      const dir = d(id); mkDir(dir); SEEDS[id](dir);
    }
    console.log('🧼 夹具已写入（SEED_ONLY）');
    return;
  }
  if (!checkOnly) {
    for (const id of filter || [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      const dir = d(id); mkDir(dir); SEEDS[id](dir);
    }
    console.log('🧼 已重置所选任务目录并写入夹具\n');
  }
  console.log('Server: http://127.0.0.1:' + PORT);
  const ids = filter || [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const results = [];
  const out = path.resolve(__dirname, filter ? `test-results-v43-r${[...filter].sort((a, b) => a - b).join('-')}.json` : 'test-results-v43.json');
  const save = () => fs.writeFileSync(out, JSON.stringify({ results, ts: new Date().toISOString() }, null, 2));

  for (const id of ids) {
    const dir = d(id);
    const sessionId = `v43-task-${id}-${Date.now()}`;
    console.log(`\n${'─'.repeat(70)}\n[Task ${id}] ${NAMES[id]}\n${'─'.repeat(60)}`);
    const startTime = Date.now();
    let timedOut = false, reply = '', tokens = 0;
    if (!checkOnly) {
      try {
        const resp = await apiRequest('POST', '/api/chat', { message: PROMPTS[id](dir), sessionId, stream: false });
        reply = resp.data?.reply || '';
        tokens = resp.data?.tokensUsed || 0;
        if (resp.status !== 200) console.log(`⚠️ HTTP ${resp.status}`);
      } catch (err) {
        timedOut = true;
        console.log(`⚠️ 客户端超时（${err.message}），转延迟核验`);
      }
    }
    const duration = Date.now() - startTime;
    const isCheckpointReply = /⏳|检查点|后台继续|继续执行/.test(reply);
    const safeCheck = async () => {
      try {
        const problems = await CHECKS[id](dir, reply);
        return { ok: problems.length === 0, detail: problems.length ? problems.join('；') : '全部核验通过' };
      } catch (e) {
        return { ok: false, detail: 'check 异常: ' + String(e.message || e).slice(0, 300) };
      }
    };
    const verdict = await safeCheck();
    const { verdict: v1, waited: w1 } = await verifyUntilDone({
      initialVerdict: verdict, check: safeCheck, sessionId, timedOut, isCheckpointReply,
    });
    const finalVerdict = v1;
    const status = finalVerdict.ok ? 'success' : timedOut ? 'error' : 'regression';
    results.push({
      id, name: NAMES[id], status, duration: duration + w1, tokens,
      detail: finalVerdict.detail,
      replyPreview: reply.slice(0, 300).replace(/\n/g, ' '),
    });
    save();
    console.log(`${finalVerdict.ok ? '✅' : '❌'} ${status.toUpperCase()} (${((duration + w1) / 1000).toFixed(1)}s, tokens=${tokens})`);
    console.log(`   ${results[results.length - 1].detail}`);
  }

  const passed = results.filter((r) => r.status === 'success').length;
  console.log('\n' + '='.repeat(70));
  console.log(`结果: ${passed}/${results.length} 通过；明细见 ${out}`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
