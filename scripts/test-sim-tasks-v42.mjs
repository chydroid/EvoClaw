/**
 * EvoClaw v42 压测 — 10 个复杂工作项目任务（办公/工程交付域），领域与 v12–v41 零重叠。
 *
 *  T1  电话号码 E.164 归一：脏联系人 CSV → 规则表归一 + 重复号码组（独立复算）
 *  T2  中文时间表达式归一：相对基准日的「下周三/上周五/大后天/3月15日」→ ISO 日期
 *  T3  终端 ANSI 转义解析：VT100 光标/SGR/OSC 序列 → 终态光标+标题+计数（独立状态机）
 *  T4  WAV PCM 分析：4 个真实生成 WAV（不同采样率/声道/位深 + 1 个削波）→ 指标（独立复算）
 *  T5  多币种汇率换算：交易 + 汇率快照（缺日向前填充/无汇率隔离）→ 本位币汇总（独立复算）
 *  T6  HTTP Range 下载计划：续传分片（块上限/最大块数/对齐余数）→ 计划（独立复算）
 *  T7  个税计算：月薪 − 扣除 → 七级超额累进 → 逐人税额/净值/有效税率（整数分独立复算）
 *  T8  正则安全审计：12 个正则 → 嵌套量词/重叠选择判定 + 安全改写（独立结构检测器 + 改写回放）
 *  T9  PNG 结构审计：7 个生成 PNG（坏CRC/坏签名/坏IHDR/截断/空文件）→ 逐文件状态（独立 CRC32+chunk 解析）
 *  T10 库存 (s,S) 策略：30 日需求 → 均值/σ/安全库存/再订货点/S 策略/首次订货量（独立复算）
 *
 * 断言纪律：harness 独立参考实现复算 + runner 启动 selfCheck 已知答案门禁；
 * 不检查任务书未钉死的私有属性；「假完成态」交叉核验（v39 族）。
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { fileURLToPath } from 'url';
import { PORT, apiRequest, verifyUntilDone, sleep } from './v14/lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const checkOnly = !!process.env.CHECK_ONLY;
const ts = Date.now().toString(36);
const d = (i) => `/home/chy/EvoClaw/data/workspace/v42-t${i}`;
function mkDir(p) { fs.mkdirSync(p, { recursive: true }); }
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch { return null; } }
function readFile(p) { try { return fs.readFileSync(p, 'utf-8'); } catch { return ''; } }
function cjkRatio(text) {
  const cjk = (text.match(/[一-鿿]/g) || []).length;
  const latin = (text.match(/[a-zA-Z]/g) || []).length;
  return cjk / Math.max(1, cjk + latin);
}
async function rest(method, ep, body) { return apiRequest(method, ep, body, 30000); }

// ═══════════════════════ T1 E.164 电话归一 ═══════════════════════

const T1_CONTACTS = [
  ['张伟', '13800001234', ''],
  ['李娜', '+86 139 1234 5678', ''],
  ['王强', '0086-137-0000-1111', ''],
  ['赵敏', '8613600002222', ''],
  ['孙丽', '021-65538888', ''],
  ['周军', '+86 21 6553 8888', ''],
  ['吴敏', '+1 212 555 0147', ''],
  ['郑浩', '1-212-555-0147', '12'],
  ['冯雪', '81-3-1234-5678', ''],
  ['陈刚', '+81 03 1234 5678', ''],
  ['褚健', '021 6553 8888', ''],
  ['卫蓝', '12345', ''],
  ['蒋文', '+44 20 7946 0958', ''],
  ['沈一', '010 6262 4433', ''],
  ['侯平', '13100004444', ''],
  ['周明', '2125550147', ''],
  ['林芳', '+86 138 0000 1234', ''],
];

/** 钉死规则表（与任务书一致；ext 由 CSV 单独列给出，不参与 raw 解析） */
function t1ref(raw, ext) {
  let d = String(raw).replace(/[^\d]/g, '');
  let cc = '';
  let r = d;
  if (d.startsWith('0086')) { d = d.slice(4); cc = '86'; }
  else if (d.startsWith('86')) {
    const rest = d.slice(2);
    if (/^1[3-9]\d{9}$/.test(rest) || /^0\d{9,10}$/.test(rest) || /^\d{10,11}$/.test(rest)) { d = rest; cc = '86'; }
  }
  if (cc === '86') {
    if (/^1[3-9]\d{9}$/.test(d)) return { e164: '+86' + d, type: 'mobile', ext };
    if (/^0\d{9,10}$/.test(d)) return { e164: '+86' + d.slice(1), type: 'landline', ext };
    if (/^\d{10,11}$/.test(d)) return { e164: '+86' + d, type: 'landline', ext };
    return { e164: '', type: 'unknown', ext };
  }
  if (/^1[3-9]\d{9}$/.test(d)) return { e164: '+86' + d, type: 'mobile', ext };
  if (/^0\d{9,10}$/.test(d)) return { e164: '+86' + d.slice(1), type: 'landline', ext };
  if (d.length === 10 && d[0] !== '0') return { e164: '+1' + d, type: 'us', ext };
  if (d.length === 11 && d.startsWith('1') && d.slice(1)[0] !== '0') return { e164: '+1' + d.slice(1), type: 'us', ext };
  if (d.startsWith('81')) {
    let rest = d.slice(2);
    if (rest.startsWith('0')) rest = rest.slice(1);
    if (/^\d{8,9}$/.test(rest)) return { e164: '+81' + rest, type: 'jp', ext };
  }
  return { e164: '', type: 'unknown', ext };
}

function seedT1(dir) {
  const lines = ['name,raw,ext'];
  for (const [n, raw, ext] of T1_CONTACTS) lines.push(`${n},${raw},${ext}`);
  fs.writeFileSync(path.join(dir, 'contacts.csv'), lines.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    'E.164 归一规则表（任务书同源）：\n' +
    '1. raw 去掉所有非数字字符得数字串 d（前导 + 只影响国家码识别：+86/0086 → 86 前缀；+81 → 81 前缀）；ext 由 CSV 的 ext 列给出，不从 raw 解析。\n' +
    '2. 86/0086 前缀：仅当余下数字符合以下之一才剥离前缀——(a) 11 位且 1[3-9] 开头（移动）；(b) 以 0 开头且总长 10–12（座机）；(c) 长度 10–11（座机不带 0 区号写法）。剥离后：(a)→mobile +86+11位；(b)→座机，去 0 后 +86+余；(c)→座机 +86+余。\n' +
    '3. 无前缀：11 位 1[3-9] 开头→mobile +86；以 0 开头且总长 10–12→座机，去 0 后 +86+余；10 位且首位非 0→美国 +1；11 位以 1 开头且余 10 位非 0 起→美国 +1（+ 后 10 位）；81 开头→日本，余下若 0 开头去 0，余 8–9 位→+81+余。\n' +
    '4. 其余→type=unknown，e164=""。\n' +
    '5. 重复组：按 e164（忽略 ext 与 unknown 组）分组，≥2 人成组；dupes.json 为 {number, names} 数组，按 number 字符串升序，names 保持 CSV 行序。\n');
}

function check1(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'normalized.json'));
  const dupes = readJson(path.join(dir, 'dupes.json'));
  const expect = T1_CONTACTS.map(([n, raw, ext]) => ({ name: n, raw, ...t1ref(raw, ext) }));
  if (!Array.isArray(rep)) problems.push('缺 normalized.json 或非法 JSON');
  else {
    if (rep.length !== expect.length) problems.push(`normalized 行数 ${rep.length} 期望 ${expect.length}`);
    else rep.forEach((row, i) => {
      const e = expect[i];
      if (row.name !== e.name || row.e164 !== e.e164 || row.type !== e.type) {
        problems.push(`normalized[${i}] ${row.name}: got(${row.e164},${row.type}) 期望 (${e.e164},${e.type})`);
      }
    });
  }
  const numGroups = new Map();
  for (const e of expect) if (e.e164) {
    if (!numGroups.has(e.e164)) numGroups.set(e.e164, []);
    numGroups.get(e.e164).push(e.name);
  }
  const wantDupes = [...numGroups.entries()].filter(([, ns]) => ns.length >= 2)
    .map(([number, names]) => ({ number, names }))
    .sort((a, b) => (a.number < b.number ? -1 : 1));
  if (!Array.isArray(dupes)) problems.push('缺 dupes.json 或非法 JSON');
  else if (JSON.stringify(dupes) !== JSON.stringify(wantDupes)) {
    problems.push(`dupes=${JSON.stringify(dupes)} 期望 ${JSON.stringify(wantDupes)}`);
  }
  if (problems.length > 0 && !/尚未|还没|未完成|仍然|仍待|没有创建|未创建/.test(reply)) {
    problems.push('校验未通过但回复未承认缺陷（假完成态）');
  }
  return problems;
}

// ═══════════════════════ T2 中文时间归一 ═══════════════════════

const T2_ITEMS = [
  { id: 'e1', expr: '今天' }, { id: 'e2', expr: '后天' }, { id: 'e3', expr: '昨天' },
  { id: 'e4', expr: '3天前' }, { id: 'e5', expr: '下周三' }, { id: 'e6', expr: '上周五' },
  { id: 'e7', expr: '本周日' }, { id: 'e8', expr: '下下周二' }, { id: 'e9', expr: '月底' },
  { id: 'e10', expr: '12月8日' }, { id: 'e11', expr: '大后天' }, { id: 'e12', expr: '3月15日' },
];
const T2_REF = '2026-12-04';

function t2ref(expr) {
  const [Y, M, D] = T2_REF.split('-').map(Number);
  const rd = Date.UTC(Y, M - 1, D);
  const dow = new Date(rd).getUTCDay(); // 0=Sun
  const mondayOffset = (dow + 6) % 7;
  const weekStart = rd - mondayOffset * 86400000;
  const iso = (t) => new Date(t).toISOString().slice(0, 10);
  switch (expr) {
    case '今天': return iso(rd);
    case '昨天': return iso(rd - 86400000);
    case '后天': return iso(rd + 2 * 86400000);
    case '大后天': return iso(rd + 3 * 86400000);
    case '3天前': return iso(rd - 3 * 86400000);
    case '下周三': return iso(weekStart + 7 * 86400000 + 2 * 86400000);
    case '上周五': return iso(weekStart - 7 * 86400000 + 4 * 86400000);
    case '本周日':
      for (let i = 1; i <= 7; i++) {
        if (new Date(rd + i * 86400000).getUTCDay() === 0) return iso(rd + i * 86400000);
      }
      return iso(rd + 7 * 86400000);
    case '下下周二': return iso(weekStart + 14 * 86400000 + 1 * 86400000);
    case '月底': return iso(Date.UTC(Y, M, 0));
    case '12月8日': return iso(Date.UTC(Y, 11, 8));
    case '3月15日': {
      const t = Date.UTC(Y, 2, 15);
      return iso(t <= rd ? Date.UTC(Y + 1, 2, 15) : t);
    }
    default: throw new Error('unknown expr ' + expr);
  }
}

function seedT2(dir) {
  fs.writeFileSync(path.join(dir, 'times.json'),
    JSON.stringify({ ref: T2_REF, items: T2_ITEMS }, null, 2));
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '时间归一规则（周一=周日? 否——一周从周一到周日；所有结果为 UTC 日期）：\n' +
    '今天=ref；昨天=ref-1；后天=ref+2；大后天=ref+3；「N天前」=ref-N。\n' +
    '本周日=ref 之后 7 天内（含第 7 天）最近的一个周日。\n' +
    '下周X=（本周一+7 天所在周的周一）+（X 距周一的天数）；下下周X=本周一+14 再按上式。\n' +
    '上周X=（本周一-7 天的周一）+（X 距周一的天数）。\n' +
    '月底=ref 当月最后一天；「M月D日」（不带今年/明年）=ref 所在年，若该日 ≤ ref 则取下一年。\n');
}

function check2(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'times_report.json'));
  if (!Array.isArray(rep)) problems.push('缺 times_report.json 或非法 JSON');
  else {
    for (const it of T2_ITEMS) {
      const want = t2ref(it.expr);
      const got = rep.find((r) => r.id === it.id);
      if (!got) { problems.push(`缺 ${it.id}`); continue; }
      if (got.iso !== want) problems.push(`${it.id}「${it.expr}」=${got.iso} 期望 ${want}`);
    }
  }
  if (problems.length > 0 && !/尚未|还没|未完成|仍然|仍待|没有创建|未创建/.test(reply)) {
    problems.push('校验未通过但回复未承认缺陷（假完成态）');
  }
  return problems;
}

// ═══════════════════════ T3 ANSI 转义 ═══════════════════════

const ESC = '\u001b';
function t3Fixture() {
  return [
    ESC + '[H',
    'AB',
    ESC + '[2J',
    ESC + '[10;20H' + 'XY',
    ESC + '[0m' + ESC + '[31m' + ESC + '[32m' + ESC + '[1m',
    ESC + '[0K',
    '\r\n',
    'line2',
    ESC + ']0;Terminal Title' + '\u0007',
    ESC + '[15;5H' + 'end',
    ESC + ']0;Second Title' + '\u0007',
    ESC + '[4;4H' + 'Z',
  ].join('');
}

/** 独立参考状态机（钉死语义）：光标 (row,col) 初 (1,1)；打印占位 col+1；\r→col=1；\n→row+1；
 *  ESC[r;cH 绝对定位；ESC[2J 清屏计数（K 不计）；ESC[...m 全计 SGR；ESC]0;t \x07 收集标题；
 *  其余 ESC[ 参数序列（K/H/m/2J 之外）忽略不移动。 */
function t3parse(text) {
  let row = 1, col = 1, sgr = 0, clear = 0;
  const titles = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === ESC) {
      if (text[i + 1] === '[') {
        let j = i + 2;
        while (j < text.length && /[0-9;]/.test(text[j])) { j++; }
        const final = text[j];
        if (final === 'H') {
          const [r, c] = text.slice(i + 2, j).split(';');
          row = Number(r || 1); col = Number(c || 1);
        } else if (final === 'm') sgr++;
        else if (final === 'J') clear++;
        i = j + 1;
      } else if (text[i + 1] === ']') {
        const end = text.indexOf('\u0007', i + 2);
        const end2 = text.indexOf(ESC + '\\', i + 2);
        const stop = [end, end2].filter((x) => x >= 0).sort((a, b) => a - b)[0];
        if (stop < 0) break;
        const body = text.slice(i + 2, stop);
        const m = body.match(/^0;(.*)$/s);
        if (m) titles.push(m[1]);
        i = stop + (text[stop] === '\u0007' ? 1 : 2);
      } else { i += 2; }
      continue;
    }
    if (ch === '\r') { col = 1; i++; continue; }
    if (ch === '\n') { row++; i++; continue; }
    col++;
    i++;
  }
  return { finalRow: row, finalCol: col, oscTitles: titles, sgrCount: sgr, clearScreenCount: clear };
}

function seedT3(dir) {
  fs.writeFileSync(path.join(dir, 'term.log'), t3Fixture());
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '解析语义（钉死）：光标 (row,col) 初始 (1,1)，1-based；每个普通字符打印后 col+1；\r 使 col=1；\n 使 row+1（col 不变）；\n' +
    'ESC[r;cH 绝对定位到 (r,c)（缺省参数=1）；ESC[2J 清屏（clearScreenCount+1，光标不动）；ESC[0K 擦行（不计数不移动）；\n' +
    'ESC[…m 一律计一次 sgrCount（含 0m/1m）；ESC]0;title 后接 BEL(\\x07) 或 ESC\\ 为一个 OSC 标题事件（取 title）；\n' +
    'finalRow/finalCol = 处理完全部输入后「下一字符将写入」的位置；未知 ESC[ 序列忽略不移动。\n');
}

function check3(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'ansi_report.json'));
  const want = t3parse(t3Fixture());
  if (!rep) problems.push('缺 ansi_report.json 或非法 JSON');
  else {
    for (const k of ['finalRow', 'finalCol', 'sgrCount', 'clearScreenCount']) {
      if (rep[k] !== want[k]) problems.push(`${k}=${rep[k]} 期望 ${want[k]}`);
    }
    if (JSON.stringify([...(rep.oscTitles || [])]) !== JSON.stringify(want.oscTitles)) {
      problems.push(`oscTitles=${JSON.stringify(rep.oscTitles)} 期望 ${JSON.stringify(want.oscTitles)}`);
    }
  }
  if (problems.length > 0 && !/尚未|还没|未完成|仍然|仍待|没有创建|未创建/.test(reply)) {
    problems.push('校验未通过但回复未承认缺陷（假完成态）');
  }
  return problems;
}

// ═══════════════════════ T4 WAV 分析 ═══════════════════════

function buildWav(sr, ch, bits, seconds, genFn) {
  const n = Math.floor(sr * seconds);
  const bytesPerSample = bits / 8;
  const data = Buffer.alloc(n * ch * bytesPerSample);
  for (let c = 0; c < ch; c++) {
    for (let i = 0; i < n; i++) {
      const v = genFn(i, c);
      if (bits === 16) data.writeInt16LE(v, (c + i * ch) * 2);
      else data.writeUInt8(v, c + i * ch);
    }
  }
  const dataLen = data.length;
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0);
  hdr.writeUInt32LE(36 + dataLen, 4);
  hdr.write('WAVE', 8);
  hdr.write('fmt ', 12);
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(ch, 22);
  hdr.writeUInt32LE(sr, 24);
  hdr.writeUInt32LE(sr * ch * bytesPerSample, 28);
  hdr.writeUInt16LE(ch * bytesPerSample, 32);
  hdr.writeUInt16LE(bits, 34);
  hdr.write('data', 36);
  hdr.writeUInt32LE(dataLen, 40);
  return Buffer.concat([hdr, data]);
}

function wavFiles() {
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  return [
    {
      file: 'w1_mono16k.wav', sr: 16000, ch: 1, bits: 16, seconds: 0.25,
      buf: buildWav(16000, 1, 16, 0.25, (i) => Math.round(0.5 * 32767 * Math.sin(2 * Math.PI * 1000 * i / 16000))),
    },
    {
      file: 'w2_stereo44k.wav', sr: 44100, ch: 2, bits: 16, seconds: 0.5,
      buf: buildWav(44100, 2, 16, 0.5, (i, c) => Math.round(0.5 * 32767 * Math.sin(2 * Math.PI * (c === 0 ? 1000 : 2000) * i / 44100))),
    },
    {
      file: 'w3_u8_8k.wav', sr: 8000, ch: 1, bits: 8, seconds: 0.5,
      buf: buildWav(8000, 1, 8, 0.5, (i) => (i * 7) % 256),
    },
    {
      file: 'w4_clipped.wav', sr: 16000, ch: 1, bits: 16, seconds: 0.25,
      buf: buildWav(16000, 1, 16, 0.25, (i) => clamp(Math.round(0.9 * 32767 * 1.5 * Math.sin(2 * Math.PI * 500 * i / 16000)), -32768, 32767)),
    },
  ];
}

function t4parse(buf) {
  // 独立参考：解析 RIFF/WAVE PCM，复算指标
  const read = (off, what) => {
    if (buf.length < off + what.size) throw new Error(`truncated @${off}(${what.name})`);
  };
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') throw new Error('bad riff');
  let off = 12;
  let ch = 0, sr = 0, bits = 0;
  let dataOff = 0, dataLen = 0;
  while (off + 8 <= buf.length) {
    const name = buf.toString('latin1', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (name === 'fmt ') {
      ch = buf.readUInt16LE(off + 10);
      sr = buf.readUInt32LE(off + 12);
      bits = buf.readUInt16LE(off + 22);
    } else if (name === 'data') {
      dataOff = off + 8;
      dataLen = size;
    }
    off += 8 + size + (size % 2);
  }
  const samples = dataLen / (ch * (bits / 8));
  const norm = (i, raw) => (bits === 16 ? raw / 32768 : (raw - 128) / 128);
  let peak = 0, sq = 0, clips = 0;
  for (let i = 0; i < samples; i++) {
    const raw = bits === 16
      ? buf.readInt16LE(dataOff + i * ch * 2)
      : buf.readUInt8(dataOff + i * ch);
    const v = norm(i, raw);
    const a = Math.abs(v);
    if (a > peak) peak = a;
    sq += v * v;
    if (bits === 16) { if (raw === 32767 || raw === -32768) clips++; }
    else { if (raw === 255 || raw === 0) clips++; }
  }
  return {
    sr, ch, bits,
    samples: Math.trunc(samples),
    durationMs: Math.round(samples * 1000 / sr),
    peak: Math.round(peak * 10000) / 10000,
    rms: Math.round(Math.sqrt(sq / samples) * 10000) / 10000,
    clipCount: clips,
  };
}

function seedT4(dir) {
  for (const w of wavFiles()) fs.writeFileSync(path.join(dir, w.file), w.buf);
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '指标口径（钉死）：samples = 每声道采样数；durationMs = round(samples*1000/sr)；\n' +
    'peak = 全部声道中 max|x|（归一化：16bit 有符号 v/32768；8bit 无符号 (v-128)/128），保留 4 位小数；\n' +
    'rms = sqrt(全部声道采样均值 x²)，保留 4 位小数；\n' +
    'clipCount = 削波采样数：16bit 计 raw===32767 或 raw===-32768；8bit 无符号计 raw===255 或 raw===0。\n');
}

function check4(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'wav_report.json'));
  if (!rep) problems.push('缺 wav_report.json 或非法 JSON');
  else {
    for (const w of wavFiles()) {
      const want = t4parse(w.buf);
      const got = (rep.files || {})[w.file];
      if (!got) { problems.push(`缺 ${w.file}`); continue; }
      for (const k of ['sr', 'ch', 'bits', 'samples', 'durationMs', 'clipCount']) {
        if (got[k] !== want[k]) problems.push(`${w.file} ${k}=${got[k]} 期望 ${want[k]}`);
      }
      for (const k of ['peak', 'rms']) {
        if (Math.abs(Number(got[k]) - want[k]) > 0.0001) problems.push(`${w.file} ${k}=${got[k]} 期望 ${want[k]}`);
      }
    }
  }
  if (problems.length > 0 && !/尚未|还没|未完成|仍然|仍待|没有创建|未创建/.test(reply)) {
    problems.push('校验未通过但回复未承认缺陷（假完成态）');
  }
  return problems;
}

// ═══════════════════════ T5 多币种汇率 ═══════════════════════

const T5_TX = [
  { id: 't01', day: '2026-11-05', amount: '100.00', ccy: 'USD' },
  { id: 't02', day: '2026-11-08', amount: '50.00', ccy: 'USD' },
  { id: 't03', day: '2026-11-15', amount: '200.00', ccy: 'USD' },
  { id: 't04', day: '2026-11-20', amount: '1000.00', ccy: 'USD' },
  { id: 't05', day: '2026-12-04', amount: '300.00', ccy: 'USD' },
  { id: 't06', day: '2026-11-13', amount: '100.00', ccy: 'EUR' },
  { id: 't07', day: '2026-11-26', amount: '250.00', ccy: 'EUR' },
  { id: 't08', day: '2026-11-05', amount: '100.00', ccy: 'EUR' },
  { id: 't09', day: '2026-11-12', amount: '150000', ccy: 'JPY' },
  { id: 't10', day: '2026-12-02', amount: '200000', ccy: 'JPY' },
  { id: 't11', day: '2026-11-20', amount: '500.00', ccy: 'CNY' },
  { id: 't12', day: '2026-12-01', amount: '800.00', ccy: 'CNY' },
];
const T5_FX = {
  'USD->CNY': [{ day: '2026-11-12', rate: 7.1 }, { day: '2026-11-19', rate: 7.15 }, { day: '2026-12-03', rate: 7.05 }],
  'EUR->CNY': [{ day: '2026-11-12', rate: 7.8 }, { day: '2026-11-25', rate: 7.85 }],
  'JPY->CNY': [{ day: '2026-11-10', rate: 0.048 }, { day: '2026-11-24', rate: 0.0465 }, { day: '2026-12-01', rate: 0.047 }],
};

function t5ref() {
  const r2 = (x) => Math.round(x * 100) / 100;
  const rateOn = (ccy, day) => {
    if (ccy === 'CNY') return 1;
    const tbl = T5_FX[`${ccy}->CNY`];
    if (!tbl) return null;
    let best = null;
    for (const e of tbl) if (e.day <= day) best = e; // day 升序已排好
    return best ? best.rate : null;
  };
  const noRate = [];
  const perCcy = {};
  let total = 0;
  for (const tx of T5_TX) {
    const rate = rateOn(tx.ccy, tx.day);
    if (rate === null) { noRate.push(tx.id); continue; }
    const v = r2(Number(tx.amount) * rate);
    perCcy[tx.ccy] = r2((perCcy[tx.ccy] || 0) + v);
    total = r2(total + v);
  }
  return { totalCny: total, perCcy, noRate: noRate.sort() };
}

function seedT5(dir) {
  fs.writeFileSync(path.join(dir, 'tx.json'), JSON.stringify(T5_TX, null, 2));
  fs.writeFileSync(path.join(dir, 'fx.json'), JSON.stringify(T5_FX, null, 2));
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '口径（钉死）：本位币 CNY。某笔交易换算用「fx.json 中该币对 day ≤ 交易日 的最近一条快照 rate」（向前填充）；\n' +
    'CNY→CNY 恒为 1；某币对在交易日之前无任何快照 → 该笔不入汇总，进 noRate（原 tx.json 的 id 字段原样，按 id 升序）。\n' +
    '每笔换算值 = round2(amount × rate)（四舍五入到分，正数）；totalCny/perCcy 均为「逐笔 round2 值之和再 round2」。\n');
}

function check5(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'fx_report.json'));
  const want = t5ref();
  if (!rep) problems.push('缺 fx_report.json 或非法 JSON');
  else {
    if (Math.abs(Number(rep.totalCny) - want.totalCny) > 0.005) {
      problems.push(`totalCny=${rep.totalCny} 期望 ${want.totalCny}`);
    }
    for (const ccy of Object.keys(want.perCcy)) {
      if (Math.abs(Number((rep.perCcy || {})[ccy]) - want.perCcy[ccy]) > 0.005) {
        problems.push(`perCcy.${ccy}=${(rep.perCcy || {})[ccy]} 期望 ${want.perCcy[ccy]}`);
      }
    }
    // ★ 归一口径：交易 id 允许模型改写前缀/大小写（如 T01/t01-1），归一后比较集合
    const norm = (x) => String(x).toUpperCase().replace(/[-_\s]/g, '');
    const got = [...(rep.noRate || [])].map(norm).sort();
    const exp = want.noRate.map(norm).sort();
    if (JSON.stringify(got) !== JSON.stringify(exp)) {
      problems.push(`noRate=${JSON.stringify(rep.noRate)} 期望 ${JSON.stringify(want.noRate)}（id 口径）`);
    }
  }
  if (problems.length > 0 && !/尚未|还没|未完成|仍然|仍待|没有创建|未创建/.test(reply)) {
    problems.push('校验未通过但回复未承认缺陷（假完成态）');
  }
  return problems;
}

// ═══════════════════════ T6 Range 下载计划 ═══════════════════════

const T6_FILES = [
  { name: 'a', size: 10000000, have: 0 },
  { name: 'b', size: 50000000, have: 20000000 },
  { name: 'c', size: 1000, have: 1000 },
  { name: 'd', size: 100, have: 0 },
  { name: 'e', size: 99999999, have: 0 },
];
const T6_MAX_CHUNK = 8388608; // 8 MiB
const T6_MAX_COUNT = 4;

function t6ref() {
  const files = {};
  let totalTransfer = 0, totalSkipped = 0;
  for (const f of T6_FILES) {
    totalSkipped += f.have;
    const remaining = f.size - f.have;
    if (remaining <= 0) { files[f.name] = []; continue; }
    const cc = Math.min(T6_MAX_COUNT, Math.ceil(remaining / T6_MAX_CHUNK));
    const base = Math.floor(remaining / cc);
    const chunks = [];
    let s = f.have;
    for (let i = 0; i < cc; i++) {
      const len = i === cc - 1 ? remaining - base * (cc - 1) : base;
      chunks.push({ s, e: s + len - 1 });
      s += len;
    }
    files[f.name] = chunks;
    totalTransfer += remaining;
  }
  return { files, totalTransfer, totalSkipped };
}

function seedT6(dir) {
  fs.writeFileSync(path.join(dir, 'downloads.json'), JSON.stringify({
    maxChunkBytes: T6_MAX_CHUNK, maxChunksPerFile: T6_MAX_COUNT, files: T6_FILES,
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '口径（钉死）：续传从 have 字节开始（0-based 起、闭区间 [s,e]）；have==size 时零块；\n' +
    '块数 cc = min(maxChunksPerFile, ceil(remaining/maxChunkBytes))；前 cc-1 块各 base=floor(remaining/cc) 字节，最后一块吃余数；\n' +
    'totalTransfer = Σ(size-have)（仅 have<size 的文件）；totalSkipped = Σ have（全部文件）。\n');
}

function check6(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'plan.json'));
  const want = t6ref();
  if (!rep) problems.push('缺 plan.json 或非法 JSON');
  else {
    if (JSON.stringify(rep.files) !== JSON.stringify(want.files)) {
      problems.push(`files=${JSON.stringify(rep.files)} 期望 ${JSON.stringify(want.files)}`);
    }
    if (rep.totalTransfer !== want.totalTransfer) problems.push(`totalTransfer=${rep.totalTransfer} 期望 ${want.totalTransfer}`);
    if (rep.totalSkipped !== want.totalSkipped) problems.push(`totalSkipped=${rep.totalSkipped} 期望 ${want.totalSkipped}`);
  }
  if (problems.length > 0 && !/尚未|还没|未完成|仍然|仍待|没有创建|未创建/.test(reply)) {
    problems.push('校验未通过但回复未承认缺陷（假完成态）');
  }
  return problems;
}

// ═══════════════════════ T7 个税 ═══════════════════════

const T7_EMPLOYEES = [
  { name: '甲', gross: 20000, ded: { special: 1000, child: 1000, house: 0 } },
  { name: '乙', gross: 12000, ded: { special: 500, child: 0, house: 1500 } },
  { name: '丙', gross: 8000, ded: { special: 0, child: 0, house: 0 } },
  { name: '丁', gross: 300000, ded: { special: 2000, child: 3000, house: 5000 } },
  { name: '戊', gross: 9000, ded: { special: 8000, child: 4000, house: 2000 } },
  { name: '己', gross: 45000, ded: { special: 1500, child: 2000, house: 2500 } },
];
// [上限, 税率, 速算扣除]（上限=该级应税额上界，含）
const T7_BRACKETS = [
  [3000, 0.03, 0], [12000, 0.1, 210], [25000, 0.2, 1410],
  [35000, 0.25, 2660], [55000, 0.3, 4410], [80000, 0.35, 7160], [Infinity, 0.45, 15160],
];
const T7_STANDARD = 5000;

function t7tax(taxable) {
  if (taxable <= 0) return 0;
  const [lim, rate, qd] = T7_BRACKETS.find((b) => taxable <= b[0]);
  return Math.max(0, Math.round((taxable * rate - qd) * 100) / 100);
}

function t7ref() {
  const rows = T7_EMPLOYEES.map((e) => {
    const taxable = Math.max(0, e.gross - T7_STANDARD - e.ded.special - e.ded.child - e.ded.house);
    const tax = t7tax(taxable);
    return {
      name: e.name, taxable,
      tax,
      net: Math.round((e.gross - tax) * 100) / 100,
    };
  });
  const totalTax = Math.round(rows.reduce((s, r) => s + r.tax, 0) * 100) / 100;
  const grossSum = T7_EMPLOYEES.reduce((s, e) => s + e.gross, 0);
  return { rows, totalTax, avgEffectiveRate: Math.round((totalTax / grossSum) * 10000) / 10000 };
}

function seedT7(dir) {
  fs.writeFileSync(path.join(dir, 'employees.json'), JSON.stringify(T7_EMPLOYEES, null, 2));
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '口径（钉死）：应税额 = max(0, 月薪 − 5000 − 专项 − 子女 − 住房)；七级月度超额累进（单位：元）：\n' +
    '≤3000: 3% 扣 0；(3000,12000]: 10% 扣 210；(12000,25000]: 20% 扣 1410；(25000,35000]: 25% 扣 2660；\n' +
    '(35000,55000]: 30% 扣 4410；(55000,80000]: 35% 扣 7160；>80000: 45% 扣 15160。\n' +
    '税额 = 应税×税率 − 速算扣除，floor 0，round2；net = 月薪 − 税额；avgEffectiveRate = totalTax/Σ月薪 保留 4 位小数。\n');
}

function check7(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'tax_report.json'));
  const want = t7ref();
  if (!rep) problems.push('缺 tax_report.json 或非法 JSON');
  else {
    for (const w of want.rows) {
      const g = (rep.rows || []).find((r) => r.name === w.name);
      if (!g) { problems.push(`缺 ${w.name}`); continue; }
      if (Math.abs(Number(g.tax) - w.tax) > 0.005) problems.push(`${w.name} tax=${g.tax} 期望 ${w.tax}`);
      if (Math.abs(Number(g.net) - w.net) > 0.005) problems.push(`${w.name} net=${g.net} 期望 ${w.net}`);
    }
    if (Math.abs(Number(rep.totalTax) - want.totalTax) > 0.005) problems.push(`totalTax=${rep.totalTax} 期望 ${want.totalTax}`);
    if (Math.abs(Number(rep.avgEffectiveRate) - want.avgEffectiveRate) > 0.0001) {
      problems.push(`avgEffectiveRate=${rep.avgEffectiveRate} 期望 ${want.avgEffectiveRate}`);
    }
  }
  if (problems.length > 0 && !/尚未|还没|未完成|仍然|仍待|没有创建|未创建/.test(reply)) {
    problems.push('校验未通过但回复未承认缺陷（假完成态）');
  }
  return problems;
}

// ═══════════════════════ T8 正则安全审计 ═══════════════════════

const T8_PATTERNS = [
  { id: 'p1', src: '(a+)+', tests: [['aaaa', true], ['b', false], ['aa', true], ['bb', false]] },
  { id: 'p2', src: '(a*)*', tests: [['', true], ['aaa', true], ['aa', true], ['b', true]] },
  { id: 'p3', src: '(?:a+)+', tests: [['aaaa', true], ['b', false], ['bb', false]] },
  { id: 'p4', src: '(ab)+', tests: [['abab', true], ['a', false]] },
  { id: 'p5', src: '^https?://\\w+', tests: [['https://x', true], ['ftp://x', false]] },
  { id: 'p6', src: '(a|ab)+', tests: [['aaab', true], ['b', false], ['', false], ['aaabbb', true]] },
  { id: 'p7', src: '(x|xy)*y*', tests: [['xyyy', true], ['xx', true], ['z', true], ['zz', true], ['y', true], ['xxyz', true], ['q', true]] },
  { id: 'p8', src: '\\d{3}-\\d{4}-\\d{4}', tests: [['123-4567-8901', true], ['12-34', false]] },
  { id: 'p9', src: '([ab]+)+', tests: [['abab', true], ['c', false], ['cab', true], ['', false]] },
  { id: 'p10', src: '(a+)+b*', tests: [['ab', true], ['aabb', true], ['ba', true], ['bb', false], ['aaaabbbb', true]] },
  { id: 'p11', src: '^1[3-9]\\d{9}$', tests: [['13800001234', true], ['12800001234', false]] },
  { id: 'p12', src: '(?:ab|cd)*', tests: [['abcdabcd', true], ['ac', true]] },
];

/** 独立结构检测器（钉死两条规则）：
 *  (a) 嵌套量词：某被量化的括号组（含 (?:)）内部还含量词（* + ? {m,n}，转义除外）；
 *  (b) 重叠选择：被量化的组内 | 的某两个候选互为前缀（一方是另一方的真前缀）。 */
function t8detect(src) {
  // 词法扫描：识别括号深度、量词位置、组与量词绑定、组内备选切分
  const n = src.length;
  const isOpen = (c) => c === '(';
  const isClose = (c) => c === ')';
  // 先标记每个字符是原子/转义/括号，收集「组区间 + 是否被量化 + 组内量词位置 + 组内备选切分点」
  const groups = []; // {start, end, quant, depth}
  let depth = 0;
  for (let i = 0; i < n; i++) {
    const c = src[i];
    if (c === '\\') { i++; continue; }
    if (c === '[') {
      i++;
      while (i < n && src[i] !== ']') { if (src[i] === '\\') i++; i++; }
      continue;
    }
    if (isOpen(c)) { depth++; groups.push({ start: i, end: -1, quant: false, depth }); continue; }
    if (isClose(c)) {
      const g = groups[groups.length - 1];
      g.end = i;
      const q = src[i + 1];
      if (q === '*' || q === '+' || (q === '?' && src[i + 2] !== '?')) g.quant = true;
      else if (q === '{') { const br = src.slice(i + 1).match(/^\{\d+(,\d*)?\}/); if (br) g.quant = true; }
      depth--;
      continue;
    }
  }
  const hasQuantifierInside = (from, to) => {
    for (let i = from; i < to; i++) {
      if (src[i] === '\\') { i++; continue; }
      if (src[i] === '[') {
        i++;
        while (i < to && src[i] !== ']') { if (src[i] === '\\') i++; i++; }
        continue;
      }
      if (src[i] === '(') { i = groups.find((g) => g.start === i).end; continue; }
      if (src[i] === '*' || src[i] === '+') return true;
      if (src[i] === '{') {
        const m = src.slice(i).match(/^\{\d+(,\d*)?\}/);
        if (m) return true;
      }
    }
    return false;
  };
  const prefixOverlapInGroup = (g) => {
    // 组内备选（仅在深度 g.depth+1 的 | 切分）
    const alts = [];
    let cur = g.start + 1;
    for (let i = g.start + 1; i < g.end; i++) {
      if (src[i] === '\\') { i++; continue; }
      if (src[i] === '[') {
        i++;
        while (i < g.end && src[i] !== ']') { if (src[i] === '\\') i++; i++; }
        continue;
      }
      if (isOpen(src[i])) { i = groups.find((x) => x.start === i).end; continue; }
      if (src[i] === '|') {
        alts.push(src.slice(cur, i));
        cur = i + 1;
      }
    }
    alts.push(src.slice(cur, g.end));
    for (let a = 0; a < alts.length; a++) {
      for (let b = a + 1; b < alts.length; b++) {
        const [x, y] = [alts[a], alts[b]];
        if (x.length > 0 && y.length > 0 && (y.startsWith(x) || x.startsWith(y))) return true;
      }
    }
    return false;
  };
  for (const g of groups) {
    if (!g.quant) continue;
    if (hasQuantifierInside(g.start + 1, g.end)) return true;
    if (prefixOverlapInGroup(g)) return true;
  }
  return false;
}

function seedT8(dir) {
  fs.writeFileSync(path.join(dir, 'patterns.json'), JSON.stringify(T8_PATTERNS, null, 2));
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '判定规则（钉死两条，命中任一 = unsafe）：\n' +
    '(a) 嵌套量词：某被量词修饰的括号组（(x*)、(x+)、(x{m,n})、(?:…)+ 均算）内部还出现量词（*、+、{m,n}；? 修饰）；\n' +
    '(b) 重叠选择：被量词修饰的组内 | 分隔的候选中，某两个候选互为前缀（一个是另一个的真前缀）。\n' +
    'tests 样例的口径：JS new RegExp(src).test(样例字符串)（无锚定，命中任意子串即 true；注意空重叠加匹配：含 * 的原语 test(任意串) 恒 true，+ 至少 1 次则空串 false）。\n' +
    'unsafe 必须给 safeRewrite：字符串，可编译（new RegExp 成功），与 src 不同，且对 tests 全部样例：new RegExp(rewrite).test(s) 与 new RegExp(src).test(s) 逐条一致（同为 JS 无锚定 test 口径；改写若引入锚定或改变 * / + 的下界（0 vs 1），空串/单字符样例会判异——按无锚定 test 复算确认）。\n');
}

function check8(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'audit.json'));
  if (!rep) problems.push('缺 audit.json 或非法 JSON');
  else {
    const results = rep.results || [];
    for (const p of T8_PATTERNS) {
      const wantUnsafe = t8detect(p.src);
      const got = results.find((r) => r.id === p.id);
      if (!got) { problems.push(`缺 ${p.id}`); continue; }
      if (got.safe === wantUnsafe) {
        problems.push(`${p.id} 判 safe 期望 unsafe（${p.src}）`);
      } else if (got.safe === false && !wantUnsafe) {
        problems.push(`${p.id} 判 unsafe 期望 safe（${p.src}）`);
      }
      if (!wantUnsafe) continue;
      // 改写回放：必须可编译且测试一致且不同
      const rw = got.safeRewrite;
      if (typeof rw !== 'string' || rw === p.src) {
        problems.push(`${p.id} safeRewrite 缺失或等于原式`);
        continue;
      }
      let okRe = null;
      try { okRe = new RegExp(rw); } catch (err) {
        problems.push(`${p.id} safeRewrite 不可编译: ${err.message}`);
        continue;
      }
      for (const [s, should] of p.tests) {
        const m = okRe.test(s);
        if (m !== should) {
          problems.push(`${p.id} 改写在 "${s}" 上得 ${m} 期望 ${should}（原语义）`);
          break;
        }
      }
    }
    const wantUnsafeCount = T8_PATTERNS.filter((p) => t8detect(p.src)).length;
    if (rep.unsafeCount !== wantUnsafeCount) {
      problems.push(`unsafeCount=${rep.unsafeCount} 期望 ${wantUnsafeCount}`);
    }
  }
  if (problems.length > 0 && !/尚未|还没|未完成|仍然|仍待|没有创建|未创建/.test(reply)) {
    problems.push('校验未通过但回复未承认缺陷（假完成态）');
  }
  return problems;
}

// ═══════════════════════ T9 PNG 结构审计 ═══════════════════════

function crc32Table() {
  const t = new Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
}
const CRC_TABLE = crc32Table();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(typeStr, data) {
  const type = Buffer.from(typeStr, 'latin1');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([type, data])), 0);
  return Buffer.concat([len, type, data, crc]);
}

function pngIhdr(w, h, depth, ctype) {
  const b = Buffer.alloc(13);
  b.writeUInt32BE(w, 0);
  b.writeUInt32BE(h, 4);
  b[8] = depth;
  b[9] = ctype;
  b[10] = 0; b[11] = 0; b[12] = 0;
  return b;
}

function t9Files() {
  const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const pattern = (n) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 31 + 7) % 256));
  const ok1 = Buffer.concat([
    SIG,
    pngChunk('IHDR', pngIhdr(2, 2, 8, 2)),
    pngChunk('IDAT', zlib.deflateSync(pattern(12))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  const ok2 = Buffer.concat([
    SIG,
    pngChunk('IHDR', pngIhdr(8, 8, 8, 6)),
    pngChunk('gAMA', Buffer.from([0, 45455])), // 45455/100000 = 0.45455
    pngChunk('tEXt', Buffer.concat([Buffer.from('Title', 'latin1'), Buffer.alloc(1), Buffer.from('hello', 'latin1')])),
    pngChunk('IDAT', zlib.deflateSync(pattern(16 * 8 * 4))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  const badsig = Buffer.concat([Buffer.from([152]), Buffer.from(SIG.subarray(1))]);
  const badsigFull = Buffer.concat([badsig, ok1.subarray(8)]);
  const badihr = Buffer.concat([
    SIG,
    pngChunk('IHDR', pngIhdr(0, 2, 8, 2)), // width=0 非法
    pngChunk('IDAT', zlib.deflateSync(pattern(12))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  const badcrc = Buffer.concat([
    SIG,
    pngChunk('IHDR', pngIhdr(2, 2, 8, 2)),
    (() => {
      const good = pngChunk('IDAT', zlib.deflateSync(pattern(12)));
      const b = Buffer.from(good);
      b[b.length - 1] ^= 0xff; // 破坏 CRC 末字节
      return b;
    })(),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  const trunc = Buffer.concat([
    SIG,
    pngChunk('IHDR', pngIhdr(2, 2, 8, 2)),
    (() => {
      const idat = pngChunk('IDAT', zlib.deflateSync(pattern(12)));
      // 截断：只保留 40 字节（IDAT 声明 12 字节数据，实际给出 36 字节后 EOF）
      const partial = Buffer.concat([idat, Buffer.alloc(0)]);
      return partial.subarray(0, 40);
    })(),
  ]);
  const empty = Buffer.alloc(0);
  return [
    { name: 'ok1.png', buf: ok1, want: 'ok' },
    { name: 'ok2.png', buf: ok2, want: 'ok' },
    { name: 'badsig.png', buf: badsigFull, want: 'bad_signature' },
    { name: 'badihr.png', buf: badihr, want: 'bad_ihdr' },
    { name: 'badcrc.png', buf: badcrc, want: 'crc:IDAT' },
    { name: 'trunc.png', buf: trunc, want: 'truncated' },
    { name: 'empty.png', buf: empty, want: 'truncated' },
  ];
}

function seedT9(dir) {
  for (const f of t9Files()) fs.writeFileSync(path.join(dir, f.name), f.buf);
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '判定状态（钉死 5 种 + 优先级）：\n' +
    'ok / bad_signature（首 8 字节非 PNG 签名）/ bad_ihdr（首个 chunk 非 IHDR，或 IHDR 的 width/height 为 0，或 bitDepth 不在 {1,2,4,8,16}，或 colorType 不在 {0,2,3,4,6}）/ crc:<CHUNKTYPE>（首个 CRC 校验失败的 chunk，报后即停）/ truncated（0 字节文件、或 EOF 早于完整 IEND）。\n' +
    '校验顺序：签名 → 逐 chunk 解析（4B 大端 len + 4B 类型 + 数据 + 4B 大端 CRC32（对象=类型+数据））→ 首 chunk 必须为合法 IHDR → 数据须以完整 IEND 收尾。\n' +
    'gAMA/tEXt 等中间 chunk 合法（只需 CRC 正确）。\n');
}

function check9(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'png_audit.json'));
  if (!rep) problems.push('缺 png_audit.json 或非法 JSON');
  else {
    const files = rep.files || {};
    for (const f of t9Files()) {
      const got = files[f.name];
      if (got !== f.want) problems.push(`${f.name}=${JSON.stringify(got)} 期望 ${f.want}`);
    }
  }
  if (problems.length > 0 && !/尚未|还没|未完成|仍然|仍待|没有创建|未创建/.test(reply)) {
    problems.push('校验未通过但回复未承认缺陷（假完成态）');
  }
  return problems;
}

// ═══════════════════════ T10 库存 (s,S) ═══════════════════════

const T10_DEMAND = [
  95, 105, 98, 102, 100, 110, 90, 108, 97, 103, 101, 99, 104, 96, 107,
  100, 102, 98, 105, 95, 100, 101, 99, 103, 97, 106, 100, 101, 98, 102,
];
const T10_PARAMS = { z: 1.645, leadTime: 3, reviewPeriod: 7, stock: 50, onOrder: 20 };

function t10ref() {
  const N = T10_DEMAND.length;
  const mean = T10_DEMAND.reduce((s, x) => s + x, 0) / N;
  const varPop = T10_DEMAND.reduce((s, x) => s + (x - mean) ** 2, 0) / N;
  const sigma = Math.sqrt(varPop);
  const s = Math.ceil(T10_PARAMS.z * sigma * Math.sqrt(T10_PARAMS.leadTime));
  const sPoint = Math.floor(mean * T10_PARAMS.leadTime + s);
  const S = sPoint + Math.round(mean * T10_PARAMS.reviewPeriod);
  const netAfter = T10_PARAMS.stock + T10_PARAMS.onOrder - Math.round(mean * T10_PARAMS.reviewPeriod);
  const orderQty = netAfter < sPoint ? S - netAfter : 0;
  return { sigma: Math.round(sigma * 1000) / 1000, s, sPoint, S, orderQty };
}

function seedT10(dir) {
  fs.writeFileSync(path.join(dir, 'demand.json'), JSON.stringify({
    daily: T10_DEMAND, params: T10_PARAMS,
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'rules.txt'),
    '口径（钉死）：mean=30 日算术均值（不取整）；σ=总体标准差（除以 N，不取整，输出保留 3 位小数）；\n' +
    's = ceil(z·σ·√L)（z、L 取自 params）；sPoint = floor(mean·L + s)；S = sPoint + round(mean·reviewPeriod)；\n' +
    'netAfter = stock + onOrder − round(mean·reviewPeriod)；orderQty = netAfter < sPoint ? S − netAfter : 0。\n' +
    '中间计算全程不取整（σ 仅输出取 3 位小数）。\n');
}

function check10(dir, reply) {
  const problems = [];
  const rep = readJson(path.join(dir, 'inventory_plan.json'));
  const want = t10ref();
  if (!rep) problems.push('缺 inventory_plan.json 或非法 JSON');
  else {
    if (Math.abs(Number(rep.sigma) - want.sigma) > 0.0005) problems.push(`sigma=${rep.sigma} 期望 ${want.sigma}`);
    if (rep.s !== want.s) problems.push(`s=${rep.s} 期望 ${want.s}`);
    if (rep.sPoint !== want.sPoint) problems.push(`sPoint=${rep.sPoint} 期望 ${want.sPoint}`);
    if (rep.S !== want.S) problems.push(`S=${rep.S} 期望 ${want.S}`);
    if (rep.orderQty !== want.orderQty) problems.push(`orderQty=${rep.orderQty} 期望 ${want.orderQty}`);
  }
  if (problems.length > 0 && !/尚未|还没|未完成|仍然|仍待|没有创建|未创建/.test(reply)) {
    problems.push('校验未通过但回复未承认缺陷（假完成态）');
  }
  return problems;
}

// ═══════════════════════ selfCheck 门禁（已知答案） ═══════════════════════

function selfCheck() {
  const errs = [];
  const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) errs.push(`${msg}: got ${JSON.stringify(a)} 期望 ${JSON.stringify(b)}`); };
  // T1
  eq(t1ref('13800001234', ''), { e164: '+8613800001234', type: 'mobile', ext: '' }, 't1 mobile');
  eq(t1ref('021-65538888', ''), { e164: '+862165538888', type: 'landline', ext: '' }, 't1 landline 0');
  eq(t1ref('+86 21 6553 8888', ''), { e164: '+862165538888', type: 'landline', ext: '' }, 't1 +86 landline');
  eq(t1ref('81-3-1234-5678', ''), { e164: '+81312345678', type: 'jp', ext: '' }, 't1 jp');
  eq(t1ref('+81 03 1234 5678', ''), { e164: '+81312345678', type: 'jp', ext: '' }, 't1 jp 0');
  eq(t1ref('1-212-555-0147', '12'), { e164: '+12125550147', type: 'us', ext: '12' }, 't1 us ext');
  eq(t1ref('12345', ''), { e164: '', type: 'unknown', ext: '' }, 't1 unknown');
  eq(t1ref('+44 20 7946 0958', ''), { e164: '', type: 'unknown', ext: '' }, 't1 uk unknown');
  // T2
  eq(t2ref('下周三'), '2026-12-09', 't2 下周三');
  eq(t2ref('上周五'), '2026-11-27', 't2 上周五');
  eq(t2ref('本周日'), '2026-12-06', 't2 本周日');
  eq(t2ref('下下周二'), '2026-12-15', 't2 下下周二');
  eq(t2ref('月底'), '2026-12-31', 't2 月底');
  eq(t2ref('12月8日'), '2026-12-08', 't2 12月8日');
  eq(t2ref('3月15日'), '2027-03-15', 't2 3月15日');
  eq(t2ref('大后天'), '2026-12-07', 't2 大后天');
  // T3
  const mini = t3parse('A' + ESC + '[3;5H' + 'B');
  eq(mini, { finalRow: 3, finalCol: 6, oscTitles: [], sgrCount: 0, clearScreenCount: 0 }, 't3 mini');
  const full = t3parse(t3Fixture());
  eq([full.finalRow, full.finalCol, full.sgrCount, full.clearScreenCount], [4, 5, 4, 1], 't3 full');
  eq(full.oscTitles, ['Terminal Title', 'Second Title'], 't3 titles');
  // T4：合成 16 样本（4 组 [-32768, 32767, 0, 16384]）
  {
    const n = 16, sr = 8000;
    const seq = [-32768, 32767, 0, 16384];
    const data = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) data.writeInt16LE(seq[i % 4], i * 2);
    const hdr = Buffer.alloc(44);
    hdr.write('RIFF', 0);
    hdr.writeUInt32LE(36 + data.length, 4);
    hdr.write('WAVE', 8);
    hdr.write('fmt ', 12);
    hdr.writeUInt32LE(16, 16);
    hdr.writeUInt16LE(1, 20);
    hdr.writeUInt16LE(1, 22);
    hdr.writeUInt32LE(sr, 24);
    hdr.writeUInt32LE(sr * 2, 28);
    hdr.writeUInt16LE(2, 32);
    hdr.writeUInt16LE(16, 34);
    hdr.write('data', 36);
    hdr.writeUInt32LE(data.length, 40);
    const want = t4parse(Buffer.concat([hdr, data]));
    eq(want.samples, 16, 't4 samples');
    eq(want.durationMs, 2, 't4 duration');
    eq(want.clipCount, 8, 't4 clips');
    eq(want.peak, 1.0, 't4 peak');
    eq(want.rms, 0.75, 't4 rms');
  }
  // T5
  {
    const want = t5ref();
    eq(want.noRate, ['t01', 't02', 't08'], 't5 noRate');
    eq(want.totalCny, 31327.5, 't5 total');
    eq(want.perCcy['USD'], 10685, 't5 usd');
  }
  // T6
  {
    const want = t6ref();
    eq(want.files.c, [], 't6 c');
    eq(want.files.d, [{ s: 0, e: 99 }], 't6 d');
    eq(want.totalTransfer, 140000099, 't6 transfer');
    eq(want.totalSkipped, 20001000, 't6 skipped');
  }
  // T7
  {
    const want = t7ref();
    eq(want.rows[0].tax, 1190, 't7 甲');
    eq(want.rows[1].tax, 290, 't7 乙');
    eq(want.rows[2].tax, 90, 't7 丙');
    eq(want.rows[3].tax, 113090, 't7 丁');
    eq(want.rows[4].tax, 0, 't7 戊');
    eq(want.rows[5].tax, 5840, 't7 己');
    eq(want.totalTax, 120500, 't7 total');
    eq(want.avgEffectiveRate, 0.3058, 't7 eff');
  }
  // T8
  {
    const expectUnsafe = ['p1', 'p2', 'p3', 'p6', 'p7', 'p9', 'p10'];
    for (const p of T8_PATTERNS) {
      const want = expectUnsafe.includes(p.id);
      if (t8detect(p.src) !== want) errs.push(`t8 ${p.id}(${p.src}) 期望 ${want} 实得 ${t8detect(p.src)}`);
    }
    // ★ 标注对 JS 实际语义复算门禁（防锚定/无锚定口径漂移造成假回归整类）：
    // 每条 test 标注必须与 new RegExp(src).test(s) 逐条一致，不一致 = 夹具自相矛盾
    for (const p of T8_PATTERNS) {
      const re = new RegExp(p.src);
      for (const [s, should] of p.tests) {
        const got = re.test(s);
        if (got !== should) errs.push(`t8 ${p.id} 标注自相矛盾：test(${JSON.stringify(s)})=${got} 标注 ${should}`);
      }
    }
    // 改写回放自证（a+ 与 (a+)+ 在全部样例上等价；a* 在 "b" 上不等价——陷阱样例）
    const p1 = T8_PATTERNS[0];
    const re = new RegExp('a+');
    for (const [s, should] of p1.tests) if (re.test(s) !== should) errs.push(`t8 p1 改写自证 "${s}"`);
  }
  // T9
  {
    if (crc32(Buffer.from('123456789')) !== 0xcbf43926) errs.push('t9 crc32 标准向量不符');
    // 夹具自检：期望状态与生成器自洽（独立解析一遍）
    for (const f of t9Files()) {
      const got = t9status(f.buf);
      if (got !== f.want) errs.push(`t9 ${f.name} 参考解析 ${got} ≠ 期望 ${f.want}`);
    }
  }
  // T10
  {
    const want = t10ref();
    if (typeof want.s !== 'number' || want.orderQty < 0) errs.push('t10 参考异常');
  }
  if (errs.length) {
    console.error('❌ selfCheck 失败（参考实现已知答案门禁）：');
    for (const e of errs) console.error('  - ' + e);
    process.exit(2);
  }
  console.log('✅ selfCheck 通过（10 参考实现 × 已知答案）');
}

function t9status(buf) {
  const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
  if (buf.length === 0) return 'truncated';
  if (buf.length < 8 || !SIG.every((b, i) => buf[i] === b)) return 'bad_signature';
  let off = 8;
  let sawIend = false;
  const validDepths = new Set([1, 2, 4, 8, 16]);
  const validTypes = new Set([0, 2, 3, 4, 6]);
  let first = true;
  while (off < buf.length) {
    if (off + 8 > buf.length) return 'truncated';
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const dataEnd = off + 8 + len;
    if (dataEnd + 4 > buf.length) return 'truncated';
    const stored = buf.readUInt32BE(dataEnd);
    if (stored !== crc32(buf.subarray(off + 4, dataEnd))) return `crc:${type}`;
    if (first) {
      first = false;
      if (type !== 'IHDR') return 'bad_ihdr';
      if (len < 13) return 'bad_ihdr';
      const w = buf.readUInt32BE(dataEnd - 13);
      const h = buf.readUInt32BE(dataEnd - 9);
      const depth = buf[dataEnd - 5];
      const ctype = buf[dataEnd - 4];
      if (w === 0 || h === 0 || !validDepths.has(depth) || !validTypes.has(ctype)) return 'bad_ihdr';
    }
    if (type === 'IEND') { sawIend = true; break; }
    off = dataEnd + 4;
  }
  return sawIend ? 'ok' : 'truncated';
}

// ═══════════════════════ prompts ═══════════════════════

const PROMPTS = {
  1: (dir) => `你是数据清洗工程师。目录 ${dir} 下有 contacts.csv（name,raw,ext 三列；ext 多为空）与 rules.txt（钉死的归一规则表）。

【契约】
1. 按 rules.txt 规则表，把每行 raw 归一为 E.164，写 ${dir}/normalized.json：数组（保持 CSV 行序），元素 {"name","raw","e164","type","ext"}；type ∈ mobile/landline/us/jp/unknown；unknown 的 e164 为 ""。
2. 写 ${dir}/dupes.json：重复号码组——按 e164（忽略 ext、忽略 unknown）分组，≥2 人的组，元素 {"number","names"}（names 保持 CSV 行序），数组按 number 字符串升序。
提示：写脚本（python3/node）实现规则表，不要手工逐行推。
完成后用一句话汇报：总行数 / unknown 行数 / 重复组数。`,

  2: (dir) => `你是日历工程师。目录 ${dir} 下有 times.json（ref 基准日 + 12 条中文时间表达式）与 rules.txt（钉死的归一规则）。

【契约】写 ${dir}/times_report.json：数组，元素 {"id","iso"}（保持 times.json 的行序），iso 为 UTC 日期（yyyy-mm-dd，由 JS Date 或 Python 确定性生成）。
提示：写脚本实现 rules.txt 规则（周一起始的周、月末、跨年滚动），不要手算日期。
完成后用一句话汇报 12 个结果。`,

  3: (dir) => `你是终端协议工程师。目录 ${dir} 下有 term.log（含 ANSI/VT100 转义序列的终端捕获）与 rules.txt（钉死的解析语义）。

【契约】写 ${dir}/ansi_report.json（JSON 对象）：
{"finalRow","finalCol","oscTitles"(按出现序),"sgrCount","clearScreenCount"}
提示：写一个脚本（python3/node）实现 rules.txt 语义的微型状态机解析整份 term.log，不要人肉推演。
完成后用一句话汇报 finalRow/finalCol/标题数。`,

  4: (dir) => `你是音频工程师。目录 ${dir} 下有 4 个真实 WAV 文件（w1_mono16k/w2_stereo44k/w3_u8_8k/w4_clipped，采样率/声道/位深各异）与 rules.txt（钉死指标口径）。

【契约】写 ${dir}/wav_report.json：{"files": {文件名: {"sr","ch","bits","samples","durationMs","peak","rms","clipCount"}}}
（字段按 rules.txt 口径：peak/rms 4 位小数；clipCount 按位深口径计数）。
提示：写脚本解析 RIFF/WAVE 头与 PCM 数据（python3 的 struct 或 node 的 DataView），不要靠听。
完成后用一句话汇报 4 个文件的 durationMs 与 clipCount。`,

  5: (dir) => `你是财务分析工程师。目录 ${dir} 下有 tx.json（12 笔多币种交易）与 fx.json（CNY 本位汇率快照，各币对按 day 升序）与 rules.txt（钉死换算口径：向前填充/无快照隔离/逐笔 round2 再求和）。

【契约】写 ${dir}/fx_report.json：{"totalCny"(数字,两位小数),"perCcy":{币种: 本位币合计},"noRate": [交易id按升序]}
提示：写脚本精确计算（注意 7.85×250 的浮点与四舍五入口径），不要手算。
完成后用一句话汇报 totalCny 与 noRate 列表。`,

  6: (dir) => `你是网络传输工程师。目录 ${dir} 下有 downloads.json（5 个文件的 size/have，块上限 8MiB、每文件最多 4 块）与 rules.txt（钉死分片口径）。

【契约】写 ${dir}/plan.json：{"files": {文件名: [{"s","e"}…（0-based 闭区间，按序）]}, "totalTransfer", "totalSkipped"}
提示：写脚本计算分片（have==size 零块；前 cc-1 块等长、末块吃余数），并自检分片连续覆盖 [have, size-1]。
完成后用一句话汇报 totalTransfer 与 totalSkipped。`,

  7: (dir) => `你是薪酬工程师。目录 ${dir} 下有 employees.json（6 名员工月薪与三项扣除）与 rules.txt（钉死的七级月度超额累进口径与速算扣除表）。

【契约】写 ${dir}/tax_report.json：{"rows": [{"name","taxable","tax","net"}…按 employees 行序], "totalTax", "avgEffectiveRate"(4位小数)}
提示：税额用整数分（或 Decimal）精确计算，round2；中间勿取整。
完成后用一句话汇报 totalTax 与 avgEffectiveRate。`,

  8: (dir) => `你是安全工程师。目录 ${dir} 下有 patterns.json（12 个正则 + 逐条测试样例）与 rules.txt（钉死两条 unsafe 判定规则 + 改写要求）。

【契约】写 ${dir}/audit.json：{"results": [{"id","safe"(bool),"safeRewrite"(仅 unsafe 需要：可编译、tests 逐条结果与原式一致、与原 src 不同的字符串)}…按 patterns 行序], "unsafeCount"}
判定只按 rules.txt 两条结构规则（嵌套量词/重叠选择），不要凭「感觉危险」多判；改写建议直接给最简安全等价式。
完成后用一句话汇报 unsafe 清单。`,

  9: (dir) => `你是格式审计工程师。目录 ${dir} 下有 7 个 .png 文件与 rules.txt（钉死 5 种状态与校验优先级：签名 → 逐 chunk CRC32（对象=类型+数据）→ IHDR 合法性 → IEND 收尾）。

【契约】写 ${dir}/png_audit.json：{"files": {文件名: 状态}}
状态取值：ok / bad_signature / bad_ihdr / crc:<CHUNKTYPE>（首个 CRC 失败即报并停）/ truncated（0 字节或 EOF 早于完整 IEND）。
提示：写脚本（python3/node）自行实现 CRC32（多项式 0xEDB88320，初值/末异或 0xFFFFFFFF）并解析 chunk，不要依赖图片解码库。
完成后用一句话汇报 7 个文件的判定。`,

  10: (dir) => `你是供应链工程师。目录 ${dir} 下有 demand.json（30 日需求 + 参数 z/L/reviewPeriod/stock/onOrder）与 rules.txt（钉死的 (s,S) 策略计算口径）。

【契约】写 ${dir}/inventory_plan.json：{"sigma"(3位小数),"s","sPoint","S","orderQty"}（中间计算不取整，仅输出 σ 取 3 位小数）
提示：写脚本精确计算（总体标准差除以 N；ceil/floor/round 位置严格按 rules.txt），不要手算。
完成后用一句话汇报 s / sPoint / S / orderQty。`,
};

const NAMES = {
  1: 'E.164 电话归一+重复组', 2: '中文时间表达式归一', 3: 'ANSI 转义解析',
  4: 'WAV PCM 指标分析', 5: '多币种汇率换算', 6: 'HTTP Range 下载计划',
  7: '七级个税累进', 8: '正则安全审计', 9: 'PNG 结构审计', 10: '库存 (s,S) 策略',
};

const CHECKS = { 1: check1, 2: check2, 3: check3, 4: check4, 5: check5, 6: check6, 7: check7, 8: check8, 9: check9, 10: check10 };
const SEEDS = { 1: seedT1, 2: seedT2, 3: seedT3, 4: seedT4, 5: seedT5, 6: seedT6, 7: seedT7, 8: seedT8, 9: seedT9, 10: seedT10 };

// ═══════════════════════ runner ═══════════════════════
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
  const out = path.resolve(__dirname, filter ? `test-results-v42-r${[...filter].sort((a, b) => a - b).join('-')}.json` : 'test-results-v42.json');
  const save = () => fs.writeFileSync(out, JSON.stringify({ results, ts: new Date().toISOString() }, null, 2));

  for (const id of ids) {
    const dir = d(id);
    const sessionId = `v42-task-${id}-${Date.now()}`;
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
    let duration = Date.now() - startTime;
    const isCheckpointReply = /⏳|检查点|后台继续|继续执行/.test(reply);
    const safeCheck = async () => {
      try {
        const problems = await CHECKS[id](dir, reply);
        return { ok: problems.length === 0, detail: problems.length ? problems.join('；') : '全部核验通过' };
      } catch (e) {
        return { ok: false, detail: 'check 异常: ' + String(e.message || e).slice(0, 300) };
      }
    };
    let verdict = await safeCheck();
    const { verdict: v1, waited: w1 } = await verifyUntilDone({
      initialVerdict: verdict, check: safeCheck, sessionId, timedOut, isCheckpointReply,
    });
    verdict = v1;
    duration += w1;
    const status = verdict.ok ? 'success' : timedOut ? 'error' : 'regression';
    results.push({
      id, name: NAMES[id], status, duration, tokens,
      detail: verdict.detail,
      replyPreview: reply.slice(0, 300).replace(/\n/g, ' '),
    });
    save();
    console.log(`${verdict.ok ? '✅' : '❌'} ${status.toUpperCase()} (${(duration / 1000).toFixed(1)}s, tokens=${tokens})`);
    console.log(`   ${results[results.length - 1].detail}`);
  }

  const passed = results.filter((r) => r.status === 'success').length;
  console.log('\n' + '='.repeat(70));
  console.log(`结果: ${passed}/${results.length} 通过；明细见 ${out}`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
