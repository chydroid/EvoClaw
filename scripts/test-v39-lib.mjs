/**
 * EvoClaw v39 压测共享库 — 6 条复杂多步任务（领域与 v12–v38 零重叠）：
 *   1. SemVer 约束求解（Python；语义化版本、^ ~ 范围、预发布门禁）
 *   2. Glob 通配符匹配（Node；** 段、字符类、花括号展开、转义）
 *   3. multipart/form-data 解析（Python；边界、头、base64/QP 传输编码）
 *   4. TTL + LRU 缓存模拟（Node；虚拟时钟、确定性淘汰）
 *   5. Damerau-Levenshtein 距离 + 对齐 + 纠错建议（Python；平局规则）
 *   6. Protobuf wire format 编解码（Node；varint/zigzag/packed/未知字段）
 *
 * 纪律（沿用 v33–v38）：
 *   - harness 自带独立参考实现，启动 selfCheck 钉死参考向量（先复算再断言）；
 *   - 夹具哈希 seed 时登记，核验时校验未被改动；
 *   - 任务书钉死契约（字段名/类型/格式/排序/CLI 参数/决胜规则）；
 *   - 语义可验证的产物按语义校验，不比对实现细节。
 */
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  REPO_ROOT, PORT, WS, isFresh, hashFile, sleep, apiRequest,
} from './v14/lib.mjs';

export { REPO_ROOT, PORT, WS, isFresh, hashFile, sleep, apiRequest };

export const taskDirs = Array.from({ length: 6 }, (_, i) => path.join(WS, `v39-t${i + 1}`));

const FIXTURES = new Map(); // path -> sha1

function write(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  FIXTURES.set(p, hashFile(p));
}

function writeJson(p, obj) {
  write(p, JSON.stringify(obj, null, 2) + '\n');
}

function writeBytes(p, buf) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, buf);
  FIXTURES.set(p, hashFile(p));
}

// ── 参考实现 1：SemVer 约束求解 ──────────────────────────────────
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function parseSemver(text) {
  const s = String(text).trim();
  const m = SEMVER_RE.exec(s);
  if (!m) throw new Error(`bad semver: ${s}`);
  return {
    major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

function cmpPrerelease(a, b) {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1; // release > prerelease
  if (b.length === 0) return -1;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i], y = b[i];
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d < 0 ? -1 : 1;
    } else if (xn) return -1; // numeric < alphanumeric
    else if (yn) return 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return a.length - b.length === 0 ? 0 : (a.length < b.length ? -1 : 1);
}

export function compareSemver(a, b) {
  for (const k of ['major', 'minor', 'patch']) {
    if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  }
  return cmpPrerelease(a.prerelease, b.prerelease);
}

function semverTuple(v) { return `${v.major}.${v.minor}.${v.patch}`; }

/** 解析约束表达式：空格 = AND，`||` = OR。支持 ^ ~ = > >= < <= 与精确版本。 */
export function parseSemverConstraint(expr) {
  return String(expr).split('||').map((s) => s.trim()).filter(Boolean).map((part) => {
    const tokens = part.split(/\s+/).filter(Boolean);
    if (!tokens.length) throw new Error(`empty constraint: ${expr}`);
    const comparators = [];
    const prereleaseBases = new Set();
    for (const tok of tokens) {
      let op = '=';
      let body = tok;
      for (const candidate of ['>=', '<=', '>', '<', '^', '~', '=']) {
        if (candidate !== '=' && tok.startsWith(candidate)) { op = candidate; body = tok.slice(candidate.length); break; }
        if (candidate === '=' && tok.startsWith('=')) { op = '='; body = tok.slice(1); break; }
      }
      const v = parseSemver(body);
      if (v.prerelease.length) prereleaseBases.add(semverTuple(v));
      comparators.push({ op, v });
    }
    return { comparators, prereleaseBases };
  });
}

function mkTuple(major, minor, patch) {
  return { major, minor, patch, prerelease: [] };
}

function caretUpper(v) {
  if (v.major > 0) return mkTuple(v.major + 1, 0, 0);
  if (v.minor > 0) return mkTuple(0, v.minor + 1, 0);
  return mkTuple(0, 0, v.patch + 1);
}

function satisfiesComparator(version, { op, v }) {
  if (op === '^') return compareSemver(version, v) >= 0 && compareSemver(version, caretUpper(v)) < 0;
  if (op === '~') return compareSemver(version, v) >= 0 && compareSemver(version, mkTuple(v.major, v.minor + 1, 0)) < 0;
  const c = compareSemver(version, v);
  if (op === '=') return c === 0;
  if (op === '>') return c > 0;
  if (op === '>=') return c >= 0;
  if (op === '<') return c < 0;
  if (op === '<=') return c <= 0;
  throw new Error(`bad op: ${op}`);
}

export function satisfiesSemver(versionText, constraintExpr) {
  const version = typeof versionText === 'string' ? parseSemver(versionText) : versionText;
  const sets = parseSemverConstraint(constraintExpr);
  return sets.some(({ comparators, prereleaseBases }) => {
    if (version.prerelease.length && !prereleaseBases.has(semverTuple(version))) return false;
    return comparators.every((c) => satisfiesComparator(version, c));
  });
}

/** 从版本列表选出满足约束的最高版本；无满足返回 null。 */
export function maxSatisfying(versions, constraintExpr) {
  let best = null;
  for (const raw of versions) {
    const v = parseSemver(raw);
    if (!satisfiesSemver(v, constraintExpr)) continue;
    if (best === null || compareSemver(v, best.version) > 0) best = { raw, version: v };
  }
  return best ? best.raw : null;
}

// ── 参考实现 2：Glob 匹配 ────────────────────────────────────────
function escapeRegexChar(ch) {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? '\\' + ch : ch;
}

/** 展开 {a,b}：不允许嵌套花括号；多个组做笛卡尔展开。 */
export function expandBraces(pattern) {
  let depth = 0;
  let start = -1;
  let end = -1;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
      if (depth > 1) throw new Error('invalid pattern: nested braces');
    } else if (ch === '}') {
      depth--;
      if (depth < 0) throw new Error('invalid pattern: unmatched }');
      if (depth === 0) { end = i; break; }
    }
  }
  if (depth !== 0 || (start >= 0 && end < 0)) throw new Error('invalid pattern: unmatched {');
  if (start < 0) return [pattern];
  const inner = pattern.slice(start + 1, end);
  if (inner.includes('{') || inner.includes('}')) throw new Error('invalid pattern: nested braces');
  const alternatives = inner.split(',');
  if (alternatives.some((a) => a.length === 0)) throw new Error('invalid pattern: empty brace alternative');
  const before = pattern.slice(0, start);
  const after = pattern.slice(end + 1);
  const out = [];
  for (const alt of alternatives) {
    for (const rest of expandBraces(before + alt + after)) out.push(rest);
  }
  return out;
}

function convertGlobSegment(seg) {
  let out = '';
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (ch === '\\') {
      if (i + 1 >= seg.length) throw new Error('invalid pattern: trailing escape');
      out += escapeRegexChar(seg[++i]);
    } else if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      let j = i + 1;
      let neg = false;
      if (seg[j] === '!') { neg = true; j++; }
      const cls = [];
      let closed = false;
      for (; j < seg.length; j++) {
        if (seg[j] === ']' && cls.length > 0) { closed = true; break; }
        if (seg[j] === '\\' || seg[j] === '[' || seg[j] === ']') cls.push('\\' + seg[j]);
        else cls.push(seg[j]);
      }
      if (!closed) { out += '\\['; continue; }
      out += '[' + (neg ? '^' : '') + cls.join('') + ']';
      i = j;
    } else {
      out += escapeRegexChar(ch);
    }
  }
  return out;
}

/** glob → 正则源（锚定整串）。`**` 必须是独立路径段。 */
export function globToRegexSource(pattern) {
  const segments = pattern.split('/');
  for (const seg of segments) {
    if (seg.includes('**') && seg !== '**') throw new Error('invalid pattern: ** must be a whole segment');
  }
  if (segments.length > 1 && segments.some((s, i) => s === '**' && segments[i + 1] === '**')) {
    throw new Error('invalid pattern: adjacent ** segments');
  }
  let re = '';
  let afterMiddleDoubleStar = false;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === '**') {
      const isLast = i === segments.length - 1;
      if (isLast) {
        if (i === 0) re += '.*';
        else re += '(?:/.*)?';
      } else {
        re += i === 0 ? '(?:[^/]+/)*' : '/(?:[^/]+/)*';
        afterMiddleDoubleStar = true;
      }
      continue;
    }
    if (i > 0 && !afterMiddleDoubleStar) re += '/';
    re += convertGlobSegment(seg);
    afterMiddleDoubleStar = false;
  }
  return re;
}

export function globMatch(pattern, p) {
  const sources = expandBraces(pattern).map((pat) => globToRegexSource(pat));
  return sources.some((src) => new RegExp('^' + src + '$').test(p));
}

export function globMatches(patterns, paths) {
  const out = {};
  for (const pat of patterns) out[pat] = paths.filter((p) => globMatch(pat, p)).sort();
  return out;
}

// ── 参考实现 3：multipart/form-data ─────────────────────────────
function parseHeaderParams(value) {
  // 形如: form-data; name="x"; filename="y"；引号内支持反斜杠转义
  const params = {};
  let i = 0;
  const n = value.length;
  while (i < n) {
    while (i < n && (value[i] === ';' || value[i] === ' ' || value[i] === '\t')) i++;
    let key = '';
    while (i < n && value[i] !== '=' && value[i] !== ';') { key += value[i++]; }
    key = key.trim().toLowerCase();
    if (!key) break;
    if (value[i] !== '=') { params[key] = ''; continue; }
    i++;
    let val = '';
    if (value[i] === '"') {
      i++;
      while (i < n && value[i] !== '"') {
        if (value[i] === '\\' && i + 1 < n) { val += value[i + 1]; i += 2; }
        else val += value[i++];
      }
      if (i < n) i++;
    } else {
      while (i < n && value[i] !== ';') val += value[i++];
      val = val.trim();
    }
    params[key] = val;
  }
  return params;
}

function decodeQuotedPrintable(bytes) {
  const out = [];
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    if (b === 0x3d) { // '='
      if (i + 1 < bytes.length && bytes[i + 1] === 0x0d && bytes[i + 2] === 0x0a) { i += 3; continue; }
      if (i + 2 < bytes.length) {
        const hex = String.fromCharCode(bytes[i + 1], bytes[i + 2]);
        if (/^[0-9A-Fa-f]{2}$/.test(hex)) { out.push(parseInt(hex, 16)); i += 3; continue; }
      }
      throw new Error('invalid quoted-printable');
    }
    out.push(b);
    i++;
  }
  return Buffer.from(out);
}

/** 解析 multipart body；boundary 不含前导 "--"。返回 parts 数组。 */
export function parseMultipart(body, boundary) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const delim = Buffer.from('--' + boundary);
  const parts = [];
  // 找第一个分隔行（行首）
  let pos = 0;
  const findLineAt = (from) => {
    let idx = buf.indexOf(delim, from);
    while (idx >= 0) {
      const atLineStart = idx === 0 || (idx >= 1 && buf[idx - 1] === 0x0a);
      if (atLineStart) return idx;
      idx = buf.indexOf(delim, idx + 1);
    }
    return -1;
  };
  let idx = findLineAt(pos);
  if (idx < 0) throw new Error('unterminated multipart: no boundary');
  let sawFinal = false;
  while (idx >= 0) {
    let cur = idx + delim.length;
    let final = false;
    if (buf[cur] === 0x2d && buf[cur + 1] === 0x2d) { final = true; cur += 2; }
    if (buf[cur] === 0x0d && buf[cur + 1] === 0x0a) cur += 2;
    else if (buf[cur] === 0x0a) cur += 1;
    if (final) { sawFinal = true; break; }
    // 头部结束：CRLFCRLF 或 LFLF
    let headerEnd = -1;
    for (let k = cur; k + 1 < buf.length; k++) {
      if (buf[k] === 0x0d && buf[k + 1] === 0x0a && buf[k + 2] === 0x0d && buf[k + 3] === 0x0a) { headerEnd = k; break; }
      if (buf[k] === 0x0a && buf[k + 1] === 0x0a) { headerEnd = k; break; }
    }
    if (headerEnd < 0) throw new Error('unterminated multipart: bad headers');
    const sepLen = buf[headerEnd] === 0x0d ? 4 : 2;
    const headerText = buf.slice(cur, headerEnd).toString('latin1');
    const bodyStart = headerEnd + sepLen;
    const next = findLineAt(bodyStart);
    if (next < 0) throw new Error('unterminated multipart: no closing boundary');
    // 去掉 body 与下一边界之间的 CRLF（属于分隔符的一部分）
    let bodyEnd = next;
    if (bodyEnd >= 2 && buf[bodyEnd - 2] === 0x0d && buf[bodyEnd - 1] === 0x0a) bodyEnd -= 2;
    else if (bodyEnd >= 1 && buf[bodyEnd - 1] === 0x0a) bodyEnd -= 1;
    const rawBody = buf.slice(bodyStart, bodyEnd);
    const headers = {};
    for (const line of headerText.split(/\r?\n/)) {
      if (!line) continue;
      const colon = line.indexOf(':');
      if (colon < 0) throw new Error('bad header line');
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
    const disp = parseHeaderParams(headers['content-disposition'] || '');
    let decoded = rawBody;
    const te = (headers['content-transfer-encoding'] || '').toLowerCase();
    if (te === 'base64') decoded = Buffer.from(rawBody.toString('latin1').replace(/\s+/g, ''), 'base64');
    else if (te === 'quoted-printable') decoded = decodeQuotedPrintable(rawBody);
    parts.push({
      name: disp.name ?? null,
      filename: disp.filename ?? null,
      headers,
      content: decoded.toString('utf8'),
      content_b64: decoded.toString('base64'),
    });
    idx = next;
  }
  if (!sawFinal) throw new Error('unterminated multipart: no final boundary');
  return parts;
}

// ── 参考实现 4：TTL + LRU 缓存 ───────────────────────────────────
/**
 * 虚拟时钟；每次操作前先清理全部过期项（now >= expiresAt），清理计入 expirations。
 * 淘汰：容量超限时逐出「最后访问时间最小」的项，同刻按 key 字典序升序。
 * put 与 get 命中都会更新最后访问时间。ttl 缺省 = 永不过期。
 */
export function simulateCache(ops, capacity) {
  const map = new Map(); // key -> {value, expiresAt, lastAccess}
  const stats = { hits: 0, misses: 0, evictions: 0, expirations: 0 };
  const steps = [];
  const purge = (now) => {
    for (const [key, entry] of [...map]) {
      if (entry.expiresAt !== null && now >= entry.expiresAt) {
        map.delete(key);
        stats.expirations++;
      }
    }
  };
  const evictIfNeeded = () => {
    let evicted = null;
    while (map.size > capacity) {
      let victim = null;
      for (const [key, entry] of map) {
        if (victim === null
          || entry.lastAccess < map.get(victim).lastAccess
          || (entry.lastAccess === map.get(victim).lastAccess && key < victim)) victim = key;
      }
      map.delete(victim);
      stats.evictions++;
      evicted = victim;
    }
    return evicted;
  };
  for (const op of ops) {
    purge(op.t);
    if (op.op === 'put') {
      const expiresAt = op.ttl === undefined || op.ttl === null ? null : op.t + op.ttl;
      map.set(op.key, { value: op.value, expiresAt, lastAccess: op.t });
      const evicted = evictIfNeeded();
      steps.push({ t: op.t, op: 'put', evicted, size: map.size });
    } else if (op.op === 'get') {
      const entry = map.get(op.key);
      if (!entry) {
        stats.misses++;
        steps.push({ t: op.t, op: 'get', hit: false, size: map.size });
      } else {
        stats.hits++;
        entry.lastAccess = op.t;
        steps.push({ t: op.t, op: 'get', hit: true, value: entry.value, size: map.size });
      }
    } else {
      throw new Error(`bad op: ${op.op}`);
    }
  }
  return { steps, stats };
}

// ── 参考实现 5：Damerau-Levenshtein（受限） + 对齐 ────────────────
/**
 * 受限 Damerau-Levenshtein：相邻换位代价 1，每个子串至多参与一次换位。
 * 对齐回溯平局优先级：match > substitute > transpose > delete > insert。
 */
export function dlMatrix(a, b) {
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = 0; i <= n; i++) dp[i][0] = i;
  for (let j = 0; j <= m; j++) dp[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        dp[i][j] = Math.min(dp[i][j], dp[i - 2][j - 2] + 1);
      }
    }
  }
  return dp;
}

export function dlDistance(a, b) {
  return dlMatrix(a, b)[a.length][b.length];
}

export function dlAlign(a, b) {
  const dp = dlMatrix(a, b);
  let i = a.length, j = b.length;
  const ops = [];
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1] && dp[i][j] === dp[i - 1][j - 1]) {
      ops.push({ op: 'match', a: a[i - 1], b: b[j - 1] }); i--; j--; continue;
    }
    if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + 1) {
      ops.push({ op: 'substitute', a: a[i - 1], b: b[j - 1] }); i--; j--; continue;
    }
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1] && dp[i][j] === dp[i - 2][j - 2] + 1) {
      ops.push({ op: 'transpose', a: a[i - 2] + a[i - 1], b: b[j - 2] + b[j - 1] }); i -= 2; j -= 2; continue;
    }
    if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      ops.push({ op: 'delete', a: a[i - 1], b: '' }); i--; continue;
    }
    if (j > 0 && dp[i][j] === dp[i][j - 1] + 1) {
      ops.push({ op: 'insert', a: '', b: b[j - 1] }); j--; continue;
    }
    throw new Error('alignment backtrack failed');
  }
  return ops.reverse();
}

/** 建议词：按 (距离升序, 词字典序升序) 取前 3。 */
export function suggestWords(dict, query) {
  return dict
    .map((word) => ({ word, d: dlDistance(query, word) }))
    .sort((x, y) => (x.d !== y.d ? x.d - y.d : (x.word < y.word ? -1 : x.word > y.word ? 1 : 0)))
    .slice(0, 3)
    .map((x) => x.word);
}

// ── 参考实现 6：Protobuf wire format ────────────────────────────
function encodeVarintBig(v) {
  let value = BigInt.asUintN(64, BigInt(v));
  const out = [];
  while (value >= 0x80n) {
    out.push(Number(value & 0x7fn) | 0x80);
    value >>= 7n;
  }
  out.push(Number(value));
  return Buffer.from(out);
}

function encodeSignedInt32(n) {
  // int32 负数按 64 位符号扩展编码（protobuf 语义）
  return encodeVarintBig(BigInt.asUintN(64, BigInt(n)));
}

function zigzag32(n) {
  return ((n << 1) ^ (n >> 31)) >>> 0;
}

function readVarint(buf, pos) {
  let result = 0n;
  let shift = 0n;
  let count = 0;
  for (;;) {
    if (pos >= buf.length) throw { protoError: 'truncated' };
    const byte = buf[pos++];
    count++;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      if (count > 10) throw { protoError: 'varint_too_long' };
      return { value: result, pos };
    }
    shift += 7n;
    if (count >= 10) throw { protoError: 'varint_too_long' };
  }
}

function decodeInt32(value) {
  return Number(BigInt.asIntN(32, value & 0xffffffffn));
}

function zigzagDecode32(value) {
  const u = Number(value & 0xffffffffn) >>> 0;
  return (u >>> 1) ^ -(u & 1);
}

function tagOf(field) {
  const key = BigInt((field.number << 3) | field.wire);
  return encodeVarintBig(key);
}

function fieldDefault(field) {
  if (field.type === 'repeated_int32') return [];
  if (field.type === 'bool') return false;
  if (field.type === 'string' || field.type === 'bytes') return '';
  return 0;
}

function normalizeFieldValue(field, value) {
  if (field.type === 'bytes') return Buffer.from(String(value || ''), 'base64');
  return value;
}

export function encodeProtobuf(schema, json) {
  const chunks = [];
  const fields = [...schema.fields].sort((a, b) => a.number - b.number);
  for (const field of fields) {
    const raw = json[field.name];
    if (field.type === 'repeated_int32') {
      const list = Array.isArray(raw) ? raw : [];
      const body = Buffer.concat(list.map((n) => encodeSignedInt32(n)));
      if (body.length === 0) continue;
      chunks.push(tagOf({ number: field.number, wire: 2 }));
      chunks.push(encodeVarintBig(body.length));
      chunks.push(body);
      continue;
    }
    const value = raw === undefined || raw === null ? fieldDefault(field) : raw;
    if (field.type === 'int32') {
      if (value === 0) continue;
      chunks.push(tagOf({ number: field.number, wire: 0 }));
      chunks.push(encodeSignedInt32(value));
    } else if (field.type === 'sint32') {
      if (value === 0) continue;
      chunks.push(tagOf({ number: field.number, wire: 0 }));
      chunks.push(encodeVarintBig(zigzag32(value)));
    } else if (field.type === 'bool') {
      if (!value) continue;
      chunks.push(tagOf({ number: field.number, wire: 0 }));
      chunks.push(encodeVarintBig(1));
    } else if (field.type === 'string') {
      const body = Buffer.from(String(value), 'utf8');
      if (body.length === 0) continue;
      chunks.push(tagOf({ number: field.number, wire: 2 }));
      chunks.push(encodeVarintBig(body.length));
      chunks.push(body);
    } else if (field.type === 'bytes') {
      const body = normalizeFieldValue(field, value);
      if (body.length === 0) continue;
      chunks.push(tagOf({ number: field.number, wire: 2 }));
      chunks.push(encodeVarintBig(body.length));
      chunks.push(body);
    } else {
      throw new Error(`bad field type: ${field.type}`);
    }
  }
  return Buffer.concat(chunks);
}

export function decodeProtobuf(schema, buf) {
  const out = {};
  const byNumber = new Map();
  for (const field of schema.fields) {
    out[field.name] = fieldDefault(field);
    byNumber.set(field.number, field);
  }
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.pos;
    const key = Number(tag.value);
    const number = key >>> 3;
    const wire = key & 7;
    if (wire === 0) {
      const r = readVarint(buf, pos);
      pos = r.pos;
      const field = byNumber.get(number);
      if (field) {
        if (field.type === 'int32') out[field.name] = decodeInt32(r.value);
        else if (field.type === 'sint32') out[field.name] = zigzagDecode32(r.value);
        else if (field.type === 'bool') out[field.name] = r.value !== 0n;
        else if (field.type === 'repeated_int32') out[field.name].push(decodeInt32(r.value));
        else throw { protoError: 'wire_type_mismatch' };
      }
    } else if (wire === 1) {
      if (pos + 8 > buf.length) throw { protoError: 'truncated' };
      pos += 8;
    } else if (wire === 2) {
      const len = readVarint(buf, pos);
      pos = len.pos;
      const size = Number(len.value);
      if (!Number.isSafeInteger(size) || size < 0) throw { protoError: 'bad_length' };
      if (pos + size > buf.length) throw { protoError: 'truncated' };
      const body = buf.slice(pos, pos + size);
      pos += size;
      const field = byNumber.get(number);
      if (field) {
        if (field.type === 'string') out[field.name] = body.toString('utf8');
        else if (field.type === 'bytes') out[field.name] = body.toString('base64');
        else if (field.type === 'repeated_int32') {
          if (!Array.isArray(out[field.name])) out[field.name] = [];
          let p = 0;
          while (p < body.length) {
            const r = readVarint(body, p);
            p = r.pos;
            out[field.name].push(decodeInt32(r.value));
          }
        } else {
          throw { protoError: 'wire_type_mismatch' };
        }
      }
    } else if (wire === 5) {
      if (pos + 4 > buf.length) throw { protoError: 'truncated' };
      pos += 4;
    } else {
      throw { protoError: 'invalid_wire_type' };
    }
  }
  return out;
}

/** 跑一个 case：json → encode + decode；hex → decode。错误统一 {error}。 */
export function runProtoCase(schema, c) {
  try {
    if (c.json !== undefined) {
      const buf = encodeProtobuf(schema, c.json);
      return { name: c.name, hex: buf.toString('hex'), decoded: decodeProtobuf(schema, buf) };
    }
    const decoded = decodeProtobuf(schema, Buffer.from(c.hex, 'hex'));
    return { name: c.name, decoded };
  } catch (e) {
    const err = e && e.protoError ? e.protoError : String((e && e.message) || e);
    return { name: c.name, error: err };
  }
}

// ── 夹具 ─────────────────────────────────────────────────────────
const T1_VERSIONS = [
  '1.0.0', '1.2.3', '1.2.4', '1.2.5-beta.1', '1.2.5-beta.2', '1.3.0', '1.4.0',
  '2.0.0', '2.0.0-rc.1', '2.0.0-rc.2', '2.1.0', '0.1.0', '0.1.2', '0.2.0',
  '0.0.5', '0.0.6-alpha',
];
const T1_CONSTRAINTS = [
  '^1.2.3',
  '~1.2.3',
  '>=1.2.4 <1.3.0',
  '^1.2.5-beta.1',
  '^2.0.0-rc.1',
  '1.2.3',
  '>=1.0.0 <2.0.0 || >=2.1.0',
  '^0.1.2',
  '^0.0.5',
  '>1.2.3 <=1.3.0',
];

const T2_PATHS = [
  'src/a.js', 'src/b.ts', 'src/lib/c.js', 'src/lib/deep/d.js',
  'test/a.test.js', 'test/lib/b.test.js', 'README.md', 'docs/guide.md',
  'docs/api/v1.md', 'a.txt', 'b.txt', 'c.log', 'index.js',
];
const T2_PATTERNS = [
  '*.js',
  '**/*.js',
  'src/**/*.js',
  'src/*.js',
  'src/**',
  'test/**/b.test.js',
  '**/*.md',
  'docs/**/v1.md',
  '[ab].txt',
  '{c,d}.*',
  'src/lib/**',
];

const T3_BOUNDARY = 'X9Y7Z';
const T3_BODY = [
  'preamble',
  '--X9Y7Z',
  'Content-Disposition: form-data; name="title"',
  'Content-Type: text/plain',
  '',
  'Hello world',
  '--X9Y7Z',
  'Content-Disposition: form-data; name="payload"; filename="data.json"',
  'Content-Type: application/json',
  '',
  '{"a":1,"b":"x"}',
  '--X9Y7Z',
  'Content-Disposition: form-data; name="avatar"; filename="a.bin"',
  'Content-Type: application/octet-stream',
  'Content-Transfer-Encoding: base64',
  '',
  'QklOQVJZREFUQQ==',
  '--X9Y7Z',
  'Content-Disposition: form-data; name="note"',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  'caf=C3=A9=20ok',
  '--X9Y7Z--',
  'epilogue',
  '',
].join('\r\n');
const T3_BROKEN = [
  '--X9Y7Z',
  'Content-Disposition: form-data; name="title"',
  '',
  'oops',
  '--X9Y7Z',
  '',
].join('\r\n');

const T4_OPS = [
  { t: 0, op: 'put', key: 'a', value: 1 },
  { t: 0, op: 'put', key: 'b', value: 2 },
  { t: 0, op: 'get', key: 'a' },
  { t: 0, op: 'put', key: 'c', value: 3 },
  { t: 0, op: 'get', key: 'b' },
  { t: 10, op: 'put', key: 'd', value: 4, ttl: 5 },
  { t: 14, op: 'get', key: 'd' },
  { t: 15, op: 'get', key: 'd' },
  { t: 16, op: 'put', key: 'e', value: 5 },
  { t: 20, op: 'get', key: 'c' },
  { t: 20, op: 'put', key: 'f', value: 6 },
  { t: 21, op: 'get', key: 'e' },
  { t: 22, op: 'put', key: 'g', value: 7, ttl: 1 },
  { t: 23, op: 'get', key: 'g' },
];
const T4_CAPACITY = 2;

const T5_DICT = [
  'kitten', 'sitting', 'kitchen', 'written', 'bitter', 'better', 'butter',
  'batting', 'reading', 'ready', 'already', 'listen', 'silent', 'enlist',
  'google', 'goggle', 'book', 'back', 'black', 'block', 'clock',
];
const T5_PAIRS = [
  ['kitten', 'sitting'],
  ['book', 'back'],
  ['listen', 'silent'],
  ['ab', 'ba'],
  ['abc', 'acb'],
  ['', 'abc'],
];
const T5_QUERIES = ['kitten', 'bokk', 'silnet', 'blck'];

const T6_SCHEMA = {
  fields: [
    { number: 1, name: 'id', type: 'int32' },
    { number: 2, name: 'name', type: 'string' },
    { number: 3, name: 'active', type: 'bool' },
    { number: 4, name: 'delta', type: 'sint32' },
    { number: 5, name: 'payload', type: 'bytes' },
    { number: 6, name: 'nums', type: 'repeated_int32' },
  ],
};
const T6_CASES = [
  {
    name: 'basic',
    json: {
      id: 150, name: 'abc', active: true, delta: -2,
      payload: Buffer.from('hi').toString('base64'), nums: [1, 2, 300],
    },
  },
  { name: 'defaults', json: { id: 0, name: '', active: false, delta: 0, payload: '', nums: [] } },
  { name: 'negative', json: { id: -1, delta: -2147483648 } },
  {
    name: 'unknown_fields',
    // id=150 (08 96 01) + name=abc (12 03 61 62 63) + field 9 varint 7 (48 07)
    // + field 10 fixed32 (55 de ad be ef) + field 11 fixed64 (59 ...)
    hex: '0896011203616263480755deadbeef590102030405060708',
  },
  { name: 'truncated', hex: '08' },
  { name: 'invalid_wire_type', hex: '0f' },
  {
    name: 'duplicate_singular',
    // name=first (12 05 66 69 72 73 74) + name=second (12 06 73 65 63 6f 6e 64)
    hex: '1205666972737412067365636f6e64',
  },
];

export const EXPECTED = {
  t1: Object.fromEntries(T1_CONSTRAINTS.map((c) => [c, maxSatisfying(T1_VERSIONS, c)])),
  t2: globMatches(T2_PATTERNS, T2_PATHS),
  t3: parseMultipart(Buffer.from(T3_BODY, 'latin1'), T3_BOUNDARY),
  t4: simulateCache(T4_OPS, T4_CAPACITY),
  t5: {
    pairs: T5_PAIRS.map(([a, b]) => ({ a, b, distance: dlDistance(a, b), alignment: dlAlign(a, b) })),
    suggestions: Object.fromEntries(T5_QUERIES.map((q) => [q, suggestWords(T5_DICT, q)])),
  },
  t6: T6_CASES.map((c) => runProtoCase(T6_SCHEMA, c)),
};

/** seed：清空并写入夹具（幂等）。ids 给出时只处理对应任务。 */
export function seed(ids = null) {
  const dirs = ids ? taskDirs.filter((_, i) => ids.has(i + 1)) : taskDirs;
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });

  const t1 = taskDirs[0];
  write(path.join(t1, 'versions.txt'), T1_VERSIONS.join('\n') + '\n');
  write(path.join(t1, 'constraints.txt'), T1_CONSTRAINTS.join('\n') + '\n');

  const t2 = taskDirs[1];
  write(path.join(t2, 'paths.txt'), T2_PATHS.join('\n') + '\n');
  write(path.join(t2, 'patterns.txt'), T2_PATTERNS.join('\n') + '\n');

  const t3 = taskDirs[2];
  writeBytes(path.join(t3, 'body.bin'), Buffer.from(T3_BODY, 'latin1'));
  writeBytes(path.join(t3, 'broken.bin'), Buffer.from(T3_BROKEN, 'latin1'));
  write(path.join(t3, 'boundary.txt'), T3_BOUNDARY + '\n');

  const t4 = taskDirs[3];
  writeJson(path.join(t4, 'ops.json'), T4_OPS);

  const t5 = taskDirs[4];
  write(path.join(t5, 'dictionary.txt'), T5_DICT.join('\n') + '\n');
  writeJson(path.join(t5, 'pairs.json'), T5_PAIRS.map(([a, b]) => ({ a, b })));
  write(path.join(t5, 'queries.txt'), T5_QUERIES.join('\n') + '\n');

  const t6 = taskDirs[5];
  writeJson(path.join(t6, 'schema.json'), T6_SCHEMA);
  writeJson(path.join(t6, 'cases.json'), T6_CASES);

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

/** 参考实现自校准：固定向量逐条复算。 */
export function selfCheck() {
  const bad = [];
  const a = (cond, msg) => { if (!cond) bad.push(msg); };

  // T1：语义化版本比较与范围
  a(compareSemver(parseSemver('1.0.0-alpha'), parseSemver('1.0.0')) < 0, 't1 prerelease < release');
  a(compareSemver(parseSemver('1.0.0-alpha.1'), parseSemver('1.0.0-alpha.beta')) < 0, 't1 numeric < alpha');
  a(compareSemver(parseSemver('1.0.0-beta.2'), parseSemver('1.0.0-beta.11')) < 0, 't1 numeric compare');
  a(maxSatisfying(T1_VERSIONS, '^1.2.3') === '1.4.0', 't1 caret max');
  a(maxSatisfying(T1_VERSIONS, '~1.2.3') === '1.2.4', 't1 tilde max');
  a(maxSatisfying(T1_VERSIONS, '^0.1.2') === '0.1.2', 't1 caret zero');
  a(maxSatisfying(T1_VERSIONS, '^0.0.5') === '0.0.5', 't1 caret zero patch');
  a(maxSatisfying(T1_VERSIONS, '^1.2.5-beta.1') === '1.4.0', 't1 prerelease base');
  a(maxSatisfying(T1_VERSIONS, '>=1.0.0 <2.0.0 || >=2.1.0') === '2.1.0', 't1 or max');
  a(maxSatisfying(T1_VERSIONS, '^1.2.5-beta.1') !== '1.2.5-beta.2', 't1 release beats prerelease');

  // T2：glob 固定向量
  a(globMatch('*.js', 'src/a.js') === false, 't2 * no slash');
  a(globMatch('**/*.js', 'src/lib/deep/d.js') === true, 't2 ** recursive');
  a(globMatch('src/**/*.js', 'src/a.js') === true, 't2 ** zero segment');
  a(globMatch('src/*.js', 'src/lib/c.js') === false, 't2 * single segment');
  a(globMatch('src/**', 'src') === true, 't2 trailing ** matches base');
  a(globMatch('src/**', 'src/lib/c.js') === true, 't2 trailing ** recursive');
  a(globMatch('[ab].txt', 'a.txt') === true && globMatch('[ab].txt', 'c.log') === false, 't2 char class');
  a(globMatch('{c,d}.*', 'c.log') === true && globMatch('{c,d}.*', 'a.txt') === false, 't2 braces');
  a(globMatch('docs/**/v1.md', 'docs/api/v1.md') === true, 't2 middle **');
  let threw = false;
  try { globToRegexSource('src/a**.js'); } catch { threw = true; }
  a(threw, 't2 reject ** inside segment');

  // T3：multipart 解析
  const parts = parseMultipart(Buffer.from(T3_BODY, 'latin1'), T3_BOUNDARY);
  a(parts.length === 4, `t3 part count ${parts.length}`);
  a(parts[0].name === 'title' && parts[0].content === 'Hello world', 't3 text part');
  a(parts[2].filename === 'a.bin' && Buffer.from(parts[2].content_b64, 'base64').toString('utf8') === 'BINARYDATA', 't3 base64 part');
  a(parts[3].content === 'café ok', `t3 qp part ${JSON.stringify(parts[3].content)}`);
  threw = false;
  try { parseMultipart(Buffer.from(T3_BROKEN, 'latin1'), T3_BOUNDARY); } catch { threw = true; }
  a(threw, 't3 unterminated throws');

  // T4：TTL+LRU 固定向量（同刻并列按 key 字典序淘汰）
  const cache = simulateCache(T4_OPS, T4_CAPACITY);
  a(cache.steps[3].evicted === 'a', `t4 first eviction ${JSON.stringify(cache.steps[3])}`);
  a(cache.steps[4].hit === true && cache.steps[4].value === 2, 't4 surviving key hit');
  a(cache.steps[6].hit === true && cache.steps[6].value === 4, 't4 ttl alive');
  a(cache.steps[7].hit === false, 't4 ttl expired');
  a(cache.stats.expirations === 2, `t4 expirations ${cache.stats.expirations}`);
  a(cache.stats.evictions === 4, `t4 evictions ${cache.stats.evictions}`);

  // T5：DL 距离/对齐
  a(dlDistance('kitten', 'sitting') === 3, 't5 kitten/sitting');
  a(dlDistance('ab', 'ba') === 1, 't5 transpose');
  a(dlDistance('abc', 'acb') === 1, 't5 transpose 2');
  a(dlDistance('', 'abc') === 3, 't5 empty');
  const al = dlAlign('ab', 'ba');
  a(al.length === 1 && al[0].op === 'transpose', `t5 align transpose ${JSON.stringify(al)}`);
  a(dlAlign('kitten', 'sitting').map((o) => o.op).join(',') === 'substitute,match,match,match,substitute,match,insert', 't5 align priority');

  // T6：protobuf 固定向量
  const basic = runProtoCase(T6_SCHEMA, T6_CASES[0]);
  a(basic.decoded.id === 150 && basic.decoded.name === 'abc' && basic.decoded.active === true, 't6 basic decode');
  a(basic.decoded.delta === -2 && basic.decoded.payload === Buffer.from('hi').toString('base64'), 't6 basic sint/bytes');
  a(JSON.stringify(basic.decoded.nums) === '[1,2,300]', `t6 packed ${JSON.stringify(basic.decoded.nums)}`);
  const neg = runProtoCase(T6_SCHEMA, { name: 'neg', json: { id: -1 } });
  a(neg.decoded.id === -1 && neg.hex.length === 22, `t6 negative int32 hex=${neg.hex}`);
  const unknown = runProtoCase(T6_SCHEMA, T6_CASES[3]);
  a(unknown.decoded.id === 150 && unknown.decoded.name === 'abc', 't6 unknown skip');
  a(runProtoCase(T6_SCHEMA, { name: 't', hex: '08' }).error === 'truncated', 't6 truncated');
  a(runProtoCase(T6_SCHEMA, { name: 'i', hex: '0f' }).error === 'invalid_wire_type', 't6 invalid wire');
  const dup = runProtoCase(T6_SCHEMA, T6_CASES[6]);
  a(dup.decoded.name === 'second', `t6 duplicate last wins ${dup.decoded.name}`);
  return bad;
}

/** 交叉校验：独立重算关键期望。 */
export function crossCheck() {
  const bad = [];
  // T1：每个期望结果必须自身满足约束，且不存在更高满足者
  for (const c of T1_CONSTRAINTS) {
    const got = EXPECTED.t1[c];
    if (got !== null) {
      if (!satisfiesSemver(got, c)) bad.push(`t1 ${c} result ${got} not satisfying`);
      for (const v of T1_VERSIONS) {
        if (compareSemver(parseSemver(v), parseSemver(got)) > 0 && satisfiesSemver(v, c)) {
          bad.push(`t1 ${c} higher candidate ${v} > ${got}`);
        }
      }
    }
  }
  // T2：每个匹配必须双向验证——正则可匹配，且路径确实被列举
  for (const [pat, list] of Object.entries(EXPECTED.t2)) {
    for (const p of list) if (!T2_PATHS.includes(p)) bad.push(`t2 ${pat} matched non-fixture ${p}`);
    for (const p of T2_PATHS) {
      const isMatch = globMatch(pat, p);
      if (isMatch !== list.includes(p)) bad.push(`t2 ${pat} mismatch on ${p}`);
    }
  }
  // T3：所有 part 的 content 必须能由 content_b64 解码得到
  for (const part of EXPECTED.t3) {
    if (Buffer.from(part.content_b64, 'base64').toString('utf8') !== part.content) bad.push('t3 b64/content mismatch');
  }
  // T4：每一步后 size <= capacity（除非 capacity 为 0）
  for (const s of EXPECTED.t4.steps) if (s.size > T4_CAPACITY) bad.push(`t4 size ${s.size} > ${T4_CAPACITY}`);
  // T5：对齐操作应用后必须得到 b，且操作代价等于距离
  for (const pair of EXPECTED.t5.pairs) {
    let rebuilt = '';
    let cost = 0;
    for (const o of pair.alignment) {
      if (o.op === 'match') rebuilt += o.b;
      else if (o.op === 'substitute') { rebuilt += o.b; cost += 1; }
      else if (o.op === 'delete') cost += 1;
      else if (o.op === 'insert') { rebuilt += o.b; cost += 1; }
      else if (o.op === 'transpose') { rebuilt += o.b; cost += 1; }
    }
    if (rebuilt !== pair.b) bad.push(`t5 alignment rebuild ${pair.a}->${rebuilt}`);
    if (cost !== pair.distance) bad.push(`t5 alignment cost ${cost} != ${pair.distance}`);
  }
  // T6：json case 的编码结果必须能解码回原值（默认值归一后）
  for (const c of T6_CASES.filter((x) => x.json !== undefined)) {
    const r = runProtoCase(T6_SCHEMA, c);
    for (const f of T6_SCHEMA.fields) {
      const want = c.json[f.name] === undefined ? fieldDefault(f) : c.json[f.name];
      if (JSON.stringify(r.decoded[f.name]) !== JSON.stringify(want)) {
        bad.push(`t6 roundtrip ${c.name}.${f.name} ${JSON.stringify(r.decoded[f.name])} != ${JSON.stringify(want)}`);
      }
    }
  }
  return bad;
}

// ── 工具 ─────────────────────────────────────────────────────────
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

/** 对象键序无关的规范化 JSON。 */
export function canon(value) {
  if (Array.isArray(value)) return value.map(canon);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = canon(value[k]);
    return out;
  }
  return value;
}

export function canonEq(a, b) {
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

/** 交付物清单（相对任务目录）。 */
export const DELIVERABLES = {
  1: ['semver_resolve.py', 'test_semver.py', 'resolved.json', 'README.md'],
  2: ['globmatch.js', 'globmatch.test.js', 'matches.json', 'README.md'],
  3: ['multipart.py', 'test_multipart.py', 'parts.json', 'README.md'],
  4: ['cache.js', 'cache.test.js', 'results.json', 'README.md'],
  5: ['fuzzy.py', 'test_fuzzy.py', 'results.json', 'README.md'],
  6: ['pbf.js', 'pbf.test.js', 'results.json', 'README.md'],
};
