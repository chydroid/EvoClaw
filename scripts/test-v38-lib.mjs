/**
 * EvoClaw v38 压测共享库 — 7 条复杂多步任务（领域与 v20–v37 零重叠）：
 *   1. Myers/LCS 行级 diff → 统一格式 patch（Node；最小编辑、hunk 合并）
 *   2. Cron 表达式解析 + 下次触发时间（Python；UTC、dom/dow OR 语义）
 *   3. 严格 UTF-8 校验/解码（Node；overlong/代理区/超范围/截断）
 *   4. RFC4180 CSV 解析 + 规范序列化（Python；引号/CRLF/内嵌换行）
 *   5. Dijkstra + A* 一致性与负权检测（Python；字典序决胜）
 *   6. 令牌桶 + 滑动窗口限流器（Node；虚拟时钟）
 *   7. Huffman 编码/解码（Python；前缀码、最优码长）
 *
 * 纪律（沿用 v33–v37）：
 *   - harness 自带独立参考实现，启动 selfCheck 钉死参考向量（先复算再断言）；
 *   - 夹具哈希 seed 时登记，核验时校验未被改动；
 *   - 任务书钉死契约（字段名/类型/格式/排序/CLI 参数/决胜规则）；
 *   - 语义可验证的产物按语义校验（patch 应用后比对、解码回原文），
 *     不比对实现细节（不同合法实现可能生成不同的等价产物）。
 */
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  REPO_ROOT, PORT, WS, isFresh, hashFile, sleep, apiRequest,
} from './v14/lib.mjs';

export { REPO_ROOT, PORT, WS, isFresh, hashFile, sleep, apiRequest };

export const taskDirs = Array.from({ length: 7 }, (_, i) => path.join(WS, `v38-t${i + 1}`));

const FIXTURES = new Map(); // path -> sha1

function write(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  FIXTURES.set(p, hashFile(p));
}

function writeJson(p, obj) {
  write(p, JSON.stringify(obj, null, 2) + '\n');
}

// ── 参考实现 1：LCS diff + 统一格式 ───────────────────────────────
export function splitLines(text) {
  const lines = String(text).split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.map((l) => l.replace(/\r$/, ''));
}

/** 返回 {dels, adds, ops:[{t:'='|'-'|'+', line}]}；平局优先删除。 */
export function lcsDiff(a, b) {
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0, j = 0, dels = 0, adds = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ t: '=', line: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: '-', line: a[i] }); dels++; i++; }
    else { ops.push({ t: '+', line: b[j] }); adds++; j++; }
  }
  while (i < n) { ops.push({ t: '-', line: a[i++] }); dels++; }
  while (j < m) { ops.push({ t: '+', line: b[j++] }); adds++; }
  return { ops, dels, adds };
}

/** 生成统一格式 patch（context=3），hunk 合并规则：变更间隔 <= 2*context。 */
export function unifiedDiff(oldText, newText, ctx = 3) {
  const a = splitLines(oldText), b = splitLines(newText);
  const { ops } = lcsDiff(a, b);
  // 每个 op 在 old/new 中的行号（1-based 前缀）
  const positions = [];
  let oi = 1, ni = 1;
  for (const op of ops) {
    positions.push({ ...op, oldNo: oi, newNo: ni });
    if (op.t === '=') { oi++; ni++; } else if (op.t === '-') oi++; else ni++;
  }
  const changed = positions.map((p, k) => (p.t === '=' ? -1 : k)).filter((k) => k >= 0);
  if (changed.length === 0) return '';
  // 分组：相邻变更索引差 > 2*ctx+1 时断开（中间等号行数 > 2*ctx）
  const groups = [];
  let start = changed[0], prev = changed[0];
  for (const k of changed.slice(1)) {
    if (k - prev > 2 * ctx + 1) { groups.push([start, prev]); start = k; }
    prev = k;
  }
  groups.push([start, prev]);
  const out = [];
  for (const [s, e] of groups) {
    const from = Math.max(0, s - ctx);
    const to = Math.min(positions.length - 1, e + ctx);
    const slice = positions.slice(from, to + 1);
    const oldStart = slice[0].oldNo;
    const newStart = slice[0].newNo;
    const oldCount = slice.filter((p) => p.t !== '+').length;
    const newCount = slice.filter((p) => p.t !== '-').length;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const p of slice) out.push((p.t === '=' ? ' ' : p.t) + p.line);
  }
  return out.join('\n') + '\n';
}

/** 应用统一格式 patch（严格解析），返回新行数组；失败抛错。 */
export function applyUnifiedDiff(oldText, patch) {
  const oldLines = splitLines(oldText);
  const patchLines = splitLines(patch);
  const out = [];
  let cursor = 0; // 0-based 下一旧行
  let i = 0;
  while (i < patchLines.length) {
    const h = patchLines[i];
    const m = h.match(/^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/);
    if (!m) throw new Error(`bad hunk header: ${h}`);
    const oldStart = Number(m[1]), oldCount = Number(m[2]);
    // 统一格式约定：旧侧 0 行时 oldStart 写作 0（纯插入），游标保持在当前位置。
    const target = oldCount === 0 && oldStart === 0 ? cursor : oldStart - 1;
    if (target < cursor) throw new Error('overlapping hunks');
    while (cursor < target) out.push(oldLines[cursor++]);
    i++;
    let seenOld = 0;
    while (i < patchLines.length && !patchLines[i].startsWith('@@')) {
      const line = patchLines[i];
      const tag = line[0];
      const body = line.slice(1);
      if (tag === ' ') { if (oldLines[cursor] !== body) throw new Error(`context mismatch at old line ${cursor + 1}`); out.push(body); cursor++; seenOld++; }
      else if (tag === '-') { if (oldLines[cursor] !== body) throw new Error(`delete mismatch at old line ${cursor + 1}`); cursor++; seenOld++; }
      else if (tag === '+') { out.push(body); }
      else throw new Error(`bad patch line: ${JSON.stringify(line)}`);
      i++;
    }
    if (seenOld !== oldCount) throw new Error(`hunk old count ${seenOld} != ${oldCount}`);
  }
  while (cursor < oldLines.length) out.push(oldLines[cursor++]);
  return out;
}

// ── 参考实现 2：Cron ─────────────────────────────────────────────
const CRON_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];

function parseCronField(field, [lo, hi]) {
  const vals = new Set();
  for (const part of field.split(',')) {
    let step = 1;
    let body = part;
    const slash = part.indexOf('/');
    if (slash >= 0) {
      body = part.slice(0, slash);
      step = Number(part.slice(slash + 1));
      if (!Number.isInteger(step) || step <= 0) throw new Error(`bad step: ${part}`);
    }
    let a, b;
    if (body === '*') { a = lo; b = hi; }
    else if (body.includes('-')) {
      const [x, y] = body.split('-');
      a = Number(x); b = Number(y);
    } else { a = Number(body); b = a; }
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < lo || b > hi || a > b) throw new Error(`bad field: ${part}`);
    for (let v = a; v <= b; v += step) vals.add(v);
  }
  if (vals.size === 0) throw new Error('empty field');
  return vals;
}

/** 解析 5 字段 cron；返回 {minutes,hours,doms,months,dows,domRestricted,dowRestricted}。 */
export function parseCron(expr) {
  const parts = String(expr).trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('expected 5 fields');
  const sets = parts.map((p, k) => parseCronField(p, CRON_RANGES[k]));
  return {
    minutes: sets[0], hours: sets[1], doms: sets[2], months: sets[3], dows: sets[4],
    domRestricted: parts[2] !== '*', dowRestricted: parts[4] !== '*',
  };
}

/** 从 start（Date，UTC）之后严格开始，求接下来的 count 个触发时间（Date 数组）。 */
export function cronNext(expr, start, count) {
  const c = parseCron(expr);
  const out = [];
  const hours = [...c.hours].sort((x, y) => x - y);
  const mins = [...c.minutes].sort((x, y) => x - y);
  // 严格之后：从下一分钟开始
  const cursor = new Date(start.getTime());
  cursor.setUTCMilliseconds(0);
  cursor.setUTCSeconds(0);
  cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
  // 按天推进、每天只枚举允许的时/分（闰日类表达式需要数十年窗口）
  const limitDays = 60 * 366;
  let day = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), cursor.getUTCDate()));
  for (let n = 0; out.length < count; n++) {
    if (n > limitDays) throw new Error('no match within 60 years');
    const dom = day.getUTCDate(), mon = day.getUTCMonth() + 1, dow = day.getUTCDay();
    const domOk = c.doms.has(dom), dowOk = c.dows.has(dow);
    const dayOk = c.domRestricted && c.dowRestricted ? (domOk || dowOk) : (domOk && dowOk);
    if (dayOk && c.months.has(mon)) {
      for (const h of hours) {
        for (const mi of mins) {
          const cand = new Date(day.getTime() + h * 3600000 + mi * 60000);
          if (cand < cursor) continue;
          out.push(cand);
          if (out.length >= count) return out;
        }
      }
    }
    day = new Date(day.getTime() + 24 * 3600000);
  }
  return out;
}

export function isoUtc(d) {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// ── 参考实现 3：严格 UTF-8 校验/解码 ─────────────────────────────
/**
 * 严格 UTF-8 解码。返回 {ok, text, errorIndex, errorReason}。
 * 规则：拒绝 overlong、代理区 U+D800–DFFF、>U+10FFFF、截断序列、孤立续字节。
 */
export function strictUtf8Decode(bytes) {
  const out = [];
  let i = 0;
  const bad = (idx, reason) => ({ ok: false, text: null, errorIndex: idx, errorReason: reason });
  while (i < bytes.length) {
    const b0 = bytes[i];
    if (b0 <= 0x7f) { out.push(b0); i++; continue; }
    let need, cp, min;
    if (b0 >= 0xc2 && b0 <= 0xdf) { need = 1; cp = b0 & 0x1f; min = 0x80; }
    else if (b0 >= 0xe0 && b0 <= 0xef) { need = 2; cp = b0 & 0x0f; min = 0x800; }
    else if (b0 >= 0xf0 && b0 <= 0xf4) { need = 3; cp = b0 & 0x07; min = 0x10000; }
    else if (b0 >= 0x80 && b0 <= 0xbf) return bad(i, 'unexpected_continuation');
    else return bad(i, 'invalid_lead');
    // 逐字节校验续字节（Unicode 最大子部分语义）：续字节**在场但非法** →
    // invalid_continuation 指向该字节；只有字节**用尽**才是 truncated（指向首字节）。
    // ★ 2026-11-30（v38 T3）：此前先判「长度不足」再逐个校验，e4 41 这类
    //   「续字节在场但非法」会被误报成 truncated@0，与标准语义相反。
    for (let k = 1; k <= need; k++) {
      const bk = bytes[i + k];
      if (bk === undefined) return bad(i, 'truncated');
      if ((bk & 0xc0) !== 0x80) return bad(i + k, 'invalid_continuation');
      cp = (cp << 6) | (bk & 0x3f);
    }
    if (cp < min) return bad(i, 'overlong');
    if (cp >= 0xd800 && cp <= 0xdfff) return bad(i, 'surrogate');
    if (cp > 0x10ffff) return bad(i, 'out_of_range');
    out.push(cp);
    i += need + 1;
  }
  let text = '';
  for (const cp of out) text += String.fromCodePoint(cp);
  return { ok: true, text, errorIndex: -1, errorReason: null };
}

// ── 参考实现 4：RFC4180 CSV ──────────────────────────────────────
/**
 * 解析 CSV（RFC4180）：逗号分隔、双引号包裹、"" 转义、记录以 CRLF 或 LF 分隔、
 * 引号内可含逗号/换行。返回二维数组（字符串）。空输入 → []。
 */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;
  let i = 0;
  const s = String(text);
  if (s.length === 0) return [];
  while (i < s.length) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"') {
      if (fieldStarted && field.length > 0) throw new Error(`unexpected quote at ${i}`);
      inQuotes = true; fieldStarted = true; i++; continue;
    }
    if (ch === ',') { row.push(field); field = ''; fieldStarted = false; i++; continue; }
    if (ch === '\r' && s[i + 1] === '\n') { row.push(field); rows.push(row); row = []; field = ''; fieldStarted = false; i += 2; continue; }
    if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; fieldStarted = false; i++; continue; }
    field += ch; fieldStarted = true; i++;
  }
  if (inQuotes) throw new Error('unterminated quote');
  if (fieldStarted || field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

/** 规范序列化：一律 CRLF、必要时加引号、"" 转义。 */
export function serializeCsv(rows) {
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return rows.map((r) => r.map(esc).join(',')).join('\r\n') + '\r\n';
}

// ── 参考实现 5：Dijkstra + A* ───────────────────────────────────
/**
 * 图：{nodes:[...], edges:[{from,to,weight}]}（有向，允许多重边取最小）。
 * Dijkstra 返回 {dist:{node:number}, path:{node:string[]}}；不可达节点 dist=null。
 * 负权 → 抛错 {code:'negative_weight'}。
 * 决胜：候选距离相同取节点名字典序较小者。
 */
export function buildAdj(graph) {
  const adj = new Map();
  for (const n of graph.nodes) adj.set(n, []);
  for (const e of graph.edges) {
    if (e.weight < 0) throw new Error('negative_weight');
    if (!adj.has(e.from)) adj.set(e.from, []);
    adj.get(e.from).push({ to: e.to, w: e.weight });
  }
  return adj;
}

export function dijkstra(graph, source) {
  const adj = buildAdj(graph);
  const dist = new Map();
  const prev = new Map();
  for (const n of adj.keys()) dist.set(n, Infinity);
  dist.set(source, 0);
  const visited = new Set();
  while (visited.size < adj.size) {
    let u = null, best = Infinity;
    for (const [n, d] of dist) {
      if (visited.has(n)) continue;
      if (d < best || (d === best && u !== null && n < u)) { best = d; u = n; }
    }
    if (u === null || best === Infinity) break;
    visited.add(u);
    for (const { to, w } of adj.get(u)) {
      const nd = best + w;
      const cur = dist.get(to) ?? Infinity;
      if (nd < cur || (nd === cur && u < (prev.get(to) ?? '￿'))) { dist.set(to, nd); prev.set(to, u); }
    }
  }
  const pathOf = (target) => {
    if (!dist.has(target) || dist.get(target) === Infinity) return null;
    const p = [];
    let cur = target;
    while (cur !== undefined) { p.push(cur); cur = prev.get(cur); }
    return p.reverse();
  };
  return {
    dist: Object.fromEntries([...dist].map(([k, v]) => [k, v === Infinity ? null : v])),
    pathOf,
  };
}

/** A*（heuristic 由调用方给函数）；返回 {cost, path}，不可达 {cost:null,path:null}。 */
export function astar(graph, source, target, h) {
  const adj = buildAdj(graph);
  const gScore = new Map([[source, 0]]);
  const prev = new Map();
  const open = new Set([source]);
  const closed = new Set();
  while (open.size) {
    let u = null, best = Infinity;
    for (const n of open) {
      const f = gScore.get(n) + h(n);
      if (f < best || (f === best && (u === null || n < u))) { best = f; u = n; }
    }
    if (u === target) {
      const p = [];
      let cur = target;
      while (cur !== undefined) { p.push(cur); cur = prev.get(cur); }
      return { cost: gScore.get(target), path: p.reverse() };
    }
    open.delete(u);
    closed.add(u);
    for (const { to, w } of adj.get(u) ?? []) {
      if (closed.has(to)) continue;
      const tentative = gScore.get(u) + w;
      if (tentative < (gScore.get(to) ?? Infinity)) {
        gScore.set(to, tentative);
        prev.set(to, u);
        open.add(to);
      }
    }
  }
  return { cost: null, path: null };
}

// ── 参考实现 6：令牌桶 + 滑动窗口（虚拟时钟，毫秒）──────────────
/**
 * 令牌桶：capacity、refillPerSec（浮点），初始满桶。
 * 事件 {t, cost}。返回 {allowed:[bool], tokens:[剩余令牌（4 位小数）]}。
 * 补充规则：每次事件先按 (t - lastT)/1000*refillPerSec 补充，上限 capacity。
 * 允许条件：tokens >= cost；允许后 tokens -= cost。
 */
export function tokenBucket(events, capacity, refillPerSec, initial = capacity) {
  let tokens = initial;
  let last = events.length ? events[0].t : 0;
  const allowed = [], left = [];
  for (const e of events) {
    const dt = (e.t - last) / 1000;
    if (dt > 0) tokens = Math.min(capacity, tokens + dt * refillPerSec);
    last = e.t;
    const ok = tokens + 1e-9 >= e.cost;
    if (ok) tokens -= e.cost;
    allowed.push(ok);
    left.push(Number(tokens.toFixed(4)));
  }
  return { allowed, tokens: left };
}

/**
 * 滑动窗口：windowMs 内允许至多 limit 次（事件成本恒为 1）。
 * 采用「左闭右开」窗口：保留 (t - windowMs, t] 内的事件。
 * 返回 {allowed:[bool], inWindow:[当前窗口内计数]}。
 */
export function slidingWindow(events, limit, windowMs) {
  const kept = []; // 时间戳队列
  const allowed = [], counts = [];
  for (const e of events) {
    while (kept.length && kept[0] <= e.t - windowMs) kept.shift();
    const ok = kept.length < limit;
    if (ok) kept.push(e.t);
    allowed.push(ok);
    counts.push(kept.length);
  }
  return { allowed, inWindow: counts };
}

// ── 参考实现 7：Huffman ──────────────────────────────────────────
/**
 * 由频率表构造 Huffman 码。决胜：权重相同取符号字典序较小者（合并时新节点
 * 排在同权叶子之后，用递增序号打破平局）。
 * 返回 {codes:{sym:bitstring}, encoded, decoded, avgLen, encodedBits}。
 * 单符号输入：码长为 1（"0"）。
 */
export function huffmanEncode(text) {
  const freq = new Map();
  for (const ch of text) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  const syms = [...freq.keys()].sort();
  if (syms.length === 0) return { codes: {}, encoded: '', decoded: '', avgLen: 0, encodedBits: 0 };
  if (syms.length === 1) {
    const codes = { [syms[0]]: '0' };
    const encoded = '0'.repeat(text.length);
    return { codes, encoded, decoded: text, avgLen: 1, encodedBits: encoded.length };
  }
  let seq = 0;
  const nodes = syms.map((s) => ({ w: freq.get(s), sym: s, order: seq++, left: null, right: null }));
  const less = (x, y) => x.w < y.w || (x.w === y.w && (x.order < y.order));
  while (nodes.length > 1) {
    nodes.sort((x, y) => (less(x, y) ? -1 : less(y, x) ? 1 : 0));
    const a = nodes.shift(), b = nodes.shift();
    nodes.push({ w: a.w + b.w, sym: null, order: seq++, left: a, right: b });
  }
  const codes = {};
  const walk = (n, prefix) => {
    if (n.sym !== null) { codes[n.sym] = prefix || '0'; return; }
    walk(n.left, prefix + '0');
    walk(n.right, prefix + '1');
  };
  walk(nodes[0], '');
  let encoded = '';
  for (const ch of text) encoded += codes[ch];
  let decoded = '';
  let cur = nodes[0];
  for (const bit of encoded) {
    cur = bit === '0' ? cur.left : cur.right;
    if (cur.sym !== null) { decoded += cur.sym; cur = nodes[0]; }
  }
  const total = text.length;
  const avgLen = Number(([...freq].reduce((s, [ch, f]) => s + f * codes[ch].length, 0) / total).toFixed(4));
  return { codes, encoded, decoded, avgLen, encodedBits: encoded.length };
}

/** 最优码长下界（信息熵，bits/符号，4 位小数）。 */
export function entropy(text) {
  const freq = new Map();
  for (const ch of text) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const f of freq.values()) { const p = f / text.length; h -= p * Math.log2(p); }
  return Number(h.toFixed(4));
}

// ── 夹具 ─────────────────────────────────────────────────────────
const T1_OLD = 'alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\neta\ntheta\niota\nkappa\n';
const T1_NEW = 'alpha\nbeta\ngamma changed\ndelta\nepsilon\nzeta\neta\ntheta\niota\nkappa\nlambda\n';
const T1_EDGE = {
  emptyToTwo: ['', 'one\ntwo\n'],
  noChange: ['a\nb\nc\n', 'a\nb\nc\n'],
  deleteAll: ['x\ny\n', ''],
};

const T2_EXPRS = [
  '*/15 * * * *',
  '0 9 * * 1-5',
  '0 0 1 * *',
  '30 2 * * *',
  '0 0 29 2 *',
  '0 12 15 * 0',
  '*/20 3-5 * * *',
];
const T2_AFTER = '2026-12-01T00:00:00Z';

const hex = (s) => Buffer.from(s, 'utf8').toString('hex');
const T3_CASES = [
  { name: 'ascii', hex: hex('Hello') },
  { name: 'cjk', hex: hex('你好') },
  { name: 'emoji', hex: hex('😀') },
  { name: 'overlong', hex: 'e080af' },
  { name: 'surrogate', hex: 'eda080' },
  { name: 'out_of_range', hex: 'f4908080' },
  { name: 'truncated', hex: 'e4bda0e4bd' },
  { name: 'bad_cont', hex: 'e4bd41' },
  { name: 'stray_cont', hex: '80' },
  { name: 'invalid_lead', hex: 'ff' },
];

const T4_CSV = 'name,age,note\r\nAlice,30,"hello, world"\r\nBob,25,"line1\nline2"\r\nCarol,40,"say ""hi"""\r\n';

const T5_GRAPH = {
  nodes: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'],
  edges: [
    { from: 'A', to: 'B', weight: 4 }, { from: 'A', to: 'C', weight: 2 },
    { from: 'B', to: 'C', weight: 1 }, { from: 'B', to: 'D', weight: 5 },
    { from: 'C', to: 'D', weight: 8 }, { from: 'C', to: 'E', weight: 10 },
    { from: 'D', to: 'E', weight: 2 }, { from: 'D', to: 'F', weight: 6 },
    { from: 'E', to: 'F', weight: 3 }, { from: 'F', to: 'G', weight: 1 },
    { from: 'G', to: 'H', weight: 2 }, { from: 'E', to: 'H', weight: 9 },
  ],
};
const T5_NEG = {
  nodes: ['A', 'B', 'C'],
  edges: [{ from: 'A', to: 'B', weight: 1 }, { from: 'B', to: 'C', weight: -2 }],
};

const T6_BUCKET_EVENTS = [0, 100, 200, 300, 400].map((t) => ({ t, cost: 2 }));
const T6_WINDOW_EVENTS = [0, 200, 400, 600, 800, 1000].map((t) => ({ t, cost: 1 }));

const T7_CORPUS = 'abracadabra abracadabra banana bandana\n';

export const EXPECTED = {
  t1: {
    main: { ...lcsDiff(splitLines(T1_OLD), splitLines(T1_NEW)), patch: unifiedDiff(T1_OLD, T1_NEW) },
    edges: Object.fromEntries(Object.entries(T1_EDGE).map(([k, [o, n]]) => [k, {
      ...lcsDiff(splitLines(o), splitLines(n)), patch: unifiedDiff(o, n),
    }])),
  },
  t2: Object.fromEntries(T2_EXPRS.map((e) => [e, cronNext(e, new Date(T2_AFTER), 5).map(isoUtc)])),
  t3: Object.fromEntries(T3_CASES.map((c) => {
    const r = strictUtf8Decode(Buffer.from(c.hex, 'hex'));
    return [c.name, { ok: r.ok, text: r.text, errorIndex: r.errorIndex, errorReason: r.errorReason }];
  })),
  t4: parseCsv(T4_CSV),
  t5: dijkstra(T5_GRAPH, 'A'),
  t6: {
    bucket: tokenBucket(T6_BUCKET_EVENTS, 5, 1),
    window: slidingWindow(T6_WINDOW_EVENTS, 3, 1000),
  },
  t7: huffmanEncode(T7_CORPUS),
};

/** seed：清空并写入夹具（幂等）。ids 给出时只处理对应任务。 */
export function seed(ids = null) {
  const dirs = ids ? taskDirs.filter((_, i) => ids.has(i + 1)) : taskDirs;
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });

  const t1 = taskDirs[0];
  write(path.join(t1, 'old.txt'), T1_OLD);
  write(path.join(t1, 'new.txt'), T1_NEW);
  for (const [k, [o, n]] of Object.entries(T1_EDGE)) {
    write(path.join(t1, `edge_${k}_old.txt`), o);
    write(path.join(t1, `edge_${k}_new.txt`), n);
  }

  const t2 = taskDirs[1];
  write(path.join(t2, 'crons.txt'), T2_EXPRS.join('\n') + '\n');
  write(path.join(t2, 'base.txt'), T2_AFTER + '\n');

  const t3 = taskDirs[2];
  writeJson(path.join(t3, 'cases.json'), T3_CASES);

  const t4 = taskDirs[3];
  write(path.join(t4, 'input.csv'), T4_CSV);

  const t5 = taskDirs[4];
  writeJson(path.join(t5, 'graph.json'), T5_GRAPH);
  writeJson(path.join(t5, 'negative.json'), T5_NEG);
  writeJson(path.join(t5, 'queries.json'), { source: 'A', targets: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'], astar_target: 'H' });

  const t6 = taskDirs[5];
  writeJson(path.join(t6, 'bucket_events.json'), T6_BUCKET_EVENTS);
  writeJson(path.join(t6, 'window_events.json'), T6_WINDOW_EVENTS);

  const t7 = taskDirs[6];
  write(path.join(t7, 'corpus.txt'), T7_CORPUS);

  return FIXTURES;
}

export function saveFixtureHashes(outPath) {
  fs.writeFileSync(outPath, JSON.stringify(Object.fromEntries(FIXTURES), null, 2));
}

export function checkFixturesIntact() {
  const bad = [];
  for (const [p, h] of FIXTURES) if (hashFile(p) !== h) bad.push(p);
  return bad;
}

/** 参考实现自校准：固定向量逐条复算（先复算再断言）。 */
export function selfCheck() {
  const bad = [];
  const a = (cond, msg) => { if (!cond) bad.push(msg); };

  // T1：patch 必须能应用到 old 并得到 new；空变更产出空 patch
  for (const [label, oldT, newT] of [
    ['main', T1_OLD, T1_NEW],
    ...Object.entries(T1_EDGE).map(([k, [o, n]]) => [k, o, n]),
  ]) {
    const p = unifiedDiff(oldT, newT);
    if (!p) { if (splitLines(oldT).join('\n') !== splitLines(newT).join('\n')) bad.push(`t1 ${label} empty patch`); continue; }
    try {
      if (applyUnifiedDiff(oldT, p).join('\n') !== splitLines(newT).join('\n')) bad.push(`t1 ${label} apply mismatch`);
    } catch (e) { bad.push(`t1 ${label} apply threw: ${e.message}`); }
  }

  // T2：*/15 从整点起 5 个应为 00:15,00:30,00:45,01:00,01:15
  const n = cronNext('*/15 * * * *', new Date(T2_AFTER), 5).map(isoUtc);
  a(JSON.stringify(n) === JSON.stringify([
    '2026-12-01T00:15:00Z', '2026-12-01T00:30:00Z', '2026-12-01T00:45:00Z',
    '2026-12-01T01:00:00Z', '2026-12-01T01:15:00Z',
  ]), `t2 */15 got ${n.join(',')}`);
  // dom+dow 双限制 = OR：每月 15 日或每周日 12:00
  const both = cronNext('0 12 15 * 0', new Date('2026-12-01T00:00:00Z'), 4);
  a(both.every((d) => d.getUTCHours() === 12 && (d.getUTCDate() === 15 || d.getUTCDay() === 0)), 't2 dom/dow OR');

  // T3：合法样本必须 ok 且回原文；非法样本必须 !ok
  a(strictUtf8Decode(Buffer.from(hex('你好'), 'hex')).text === '你好', 't3 cjk');
  a(strictUtf8Decode(Buffer.from('f09f9880', 'hex')).text === '😀', 't3 emoji');
  for (const c of T3_CASES.slice(3)) a(!strictUtf8Decode(Buffer.from(c.hex, 'hex')).ok, `t3 ${c.name} should fail`);

  // T4：解析后重序列化应稳定；内嵌换行保留在字段里
  const rows = parseCsv(T4_CSV);
  a(rows.length === 4 && rows[2][2] === 'line1\nline2' && rows[3][2] === 'say "hi"', 't4 parse');
  a(JSON.stringify(parseCsv(serializeCsv(rows))) === JSON.stringify(rows), 't4 roundtrip');

  // T5：有向图。A→B=4, A→C=2, B→D=5, D→E=2, E→F=3 → A-B-D-E-F = 14；
  // A→C→D=8 后同 → 15；B→C 不可逆（无 C→B）。故最优 14，路径 A>B>D>E>F。
  const dj = dijkstra(T5_GRAPH, 'A');
  a(dj.dist.F === 14, `t5 dist F=${dj.dist.F}`);
  a(dj.pathOf('F').join('>') === 'A>B>D>E>F', `t5 path ${dj.pathOf('F').join('>')}`);
  const h0 = () => 0;
  const as = astar(T5_GRAPH, 'A', 'F', h0);
  a(as.cost === 14 && as.path.join('>') === 'A>B>D>E>F', `t5 astar ${JSON.stringify(as)}`);

  // T6：桶容量 5、补充 1/s、每 100ms 花 2 → 初始 5：t0 花2→3，t100 补0.1→3.1 花2→1.1，t200 补0.1→1.2 不够2 → 拒绝
  const b = tokenBucket(T6_BUCKET_EVENTS, 5, 1);
  a(JSON.stringify(b.allowed) === JSON.stringify([true, true, false, false, false]), `t6 bucket ${JSON.stringify(b)}`);
  const w = slidingWindow(T6_WINDOW_EVENTS, 3, 1000);
  a(JSON.stringify(w.allowed) === JSON.stringify([true, true, true, false, false, true]), `t6 window ${JSON.stringify(w)}`);

  // T7：解码回原文、前缀码、码长最优
  const hf = huffmanEncode(T7_CORPUS);
  a(hf.decoded === T7_CORPUS, 't7 decode');
  const codeList = Object.values(hf.codes);
  a(codeList.every((c1) => !codeList.some((c2) => c1 !== c2 && c2.startsWith(c1))), 't7 prefix-free');
  a(hf.encodedBits < T7_CORPUS.length * 8, 't7 compressed');

  return bad;
}

/** 交叉校验：独立重算路径复核关键期望。 */
export function crossCheck() {
  const bad = [];
  // T1：patch 统计必须与 LCS 最小编辑数一致
  const { dels, adds } = lcsDiff(splitLines(T1_OLD), splitLines(T1_NEW));
  const patch = unifiedDiff(T1_OLD, T1_NEW);
  const pDels = splitLines(patch).filter((l) => l.startsWith('-')).length;
  const pAdds = splitLines(patch).filter((l) => l.startsWith('+')).length;
  if (pDels !== dels || pAdds !== adds) bad.push(`t1 stats ${pDels}/${pAdds} != ${dels}/${adds}`);
  // T7：Huffman 总位数必须等于各符号 freq*len 之和（独立复算）
  const hf = huffmanEncode(T7_CORPUS);
  const freq = new Map();
  for (const ch of T7_CORPUS) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const [ch, f] of freq) bits += f * hf.codes[ch].length;
  if (bits !== hf.encodedBits) bad.push('t7 bit accounting');
  // T5：A* 与 Dijkstra 对所有目标一致
  for (const t of T5_GRAPH.nodes) {
    const d = dijkstra(T5_GRAPH, 'A');
    const x = astar(T5_GRAPH, 'A', t, () => 0);
    const dv = d.dist[t];
    if (x.cost !== dv) bad.push(`t5 astar/dijkstra mismatch at ${t}: ${x.cost} != ${dv}`);
  }
  return bad;
}

/** 运行 Python / Node 脚本。 */
export function runPython(scriptPath, args, cwd, timeoutMs = 120000) {
  try {
    const stdout = execFileSync('python3', [scriptPath, ...args], {
      cwd, encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, code: 0, stdout, stderr: '' };
  } catch (e) {
    return { ok: false, code: typeof e.status === 'number' ? e.status : -1, stdout: (e.stdout || '').toString(), stderr: (e.stderr || '').toString() };
  }
}

export function runNode(scriptPath, args, cwd, timeoutMs = 120000) {
  try {
    const stdout = execFileSync('node', [scriptPath, ...args], {
      cwd, encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, code: 0, stdout, stderr: '' };
  } catch (e) {
    return { ok: false, code: typeof e.status === 'number' ? e.status : -1, stdout: (e.stdout || '').toString(), stderr: (e.stderr || '').toString() };
  }
}

export function near(a, b, tol = 1e-4) { return Math.abs(Number(a) - Number(b)) <= tol; }
export function readJsonSafe(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
export function minBytes(p, n) { try { return fs.statSync(p).size >= n; } catch { return false; } }
export function exists(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }
export function readText(p) { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } }

/** 交付物清单（相对任务目录）。 */
export const DELIVERABLES = {
  1: ['mydiff.py', 'test_mydiff.py', 'change.patch', 'stats.json', 'README.md'],
  2: ['cron.py', 'test_cron.py', 'crons.json', 'README.md'],
  3: ['utf8check.js', 'utf8check.test.js', 'results.json', 'README.md'],
  4: ['csvparse.py', 'test_csv.py', 'parsed.json', 'canonical.csv', 'README.md'],
  5: ['shortest.py', 'test_shortest.py', 'result.json', 'README.md'],
  6: ['limiter.js', 'limiter.test.js', 'bucket.json', 'window.json', 'README.md'],
  7: ['huffman.py', 'test_huffman.py', 'codes.json', 'README.md'],
};
