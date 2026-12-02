/**
 * EvoClaw v39 压测 — 6 条复杂多步任务（领域与 v12–v38 零重叠）。
 * 每条任务：读夹具 → 实现 → 写自测 → 跑自测 → 跑 CLI → 写报告。
 * 任务书钉死契约（CLI 参数、输出字段、决胜规则、错误码），harness 独立复算。
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { PORT, apiRequest, verifyUntilDone } from './v14/lib.mjs';
import {
  taskDirs, seed, saveFixtureHashes, checkFixturesIntact, selfCheck, crossCheck,
  EXPECTED, DELIVERABLES, runPython, runNode, readJsonSafe, readText,
  exists, isFresh, minBytes, canonEq,
} from './test-v39-lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const checkOnly = !!process.env.CHECK_ONLY;
const d = (i) => taskDirs[i - 1];

const PROMPTS = {
  1: (dir) => `你是资深 Python 工程师。请在目录 ${dir} 下交付一个「SemVer 约束求解器」。

【输入夹具（只读，禁止修改）】
- ${dir}/versions.txt：每行一个版本号
- ${dir}/constraints.txt：每行一个约束表达式

【契约（必须逐条满足）】
1. 版本号格式严格遵循 SemVer 2.0.0：MAJOR.MINOR.PATCH，可选 "-<prerelease>"、可选 "+<build>"；MAJOR/MINOR/PATCH 为无前导零十进制数。构建元数据（+ 之后部分）不参与优先级比较。
2. 优先级：MAJOR/MINOR/PATCH 依次比较；带预发布 < 不带预发布；预发布标识按点分隔，数字标识按数值比较、且数字标识 < 字母数字标识，字母数字按 ASCII 字典序；前缀相同时标识多者更大。
3. 约束表达式语法：
   - "||" 分隔 OR 组；组内空格分隔多个比较器 = AND。
   - 比较器：=（可省略）、>、>=、<、<=、^、~；操作数必须是完整三段版本号（不接受 1.2 / 1 / 通配符）。
   - ^X.Y.Z：>=X.Y.Z；若 X>0 上界为 (X+1).0.0；否则若 Y>0 上界为 0.(Y+1).0；否则上界为 0.0.(Z+1)。
   - ~X.Y.Z：>=X.Y.Z 且 <X.(Y+1).0。
4. 预发布门禁：若候选版本带预发布标识，只有当该 OR 组内至少有一个比较器操作数也带预发布、且其 MAJOR.MINOR.PATCH 与候选完全相同时，才可能满足；否则排除。
5. 对 constraints.txt 的每一行，从 versions.txt 选择满足约束的「最高」版本（按第 2 条优先级）；没有满足者写 null。若两个版本优先级相同（仅构建元数据不同），取 versions.txt 中先出现者。
6. 输出 resolved.json：对象，键为 constraints.txt 中的约束原文（保持原样），值为选中的版本原文或 null。
7. CLI：python3 semver_resolve.py --versions <versions.txt> --constraints <constraints.txt> --out <resolved.json>
8. 写 test_semver.py（unittest 或断言），python3 test_semver.py 退出码 0；至少覆盖：^ / ~ 边界、0.x 特例、预发布门禁、OR、无满足。
9. 写 README.md（>=300 字节）：优先级规则、范围展开、预发布门禁、CLI 用法。

【交付物（全部落在 ${dir} 下）】
semver_resolve.py、test_semver.py、resolved.json、README.md。

完成后用一句话汇报：交付文件、自测命令与结果。`,

  2: (dir) => `你是资深 Node.js 工程师。请在目录 ${dir} 下交付一个「Glob 通配符匹配器」。

【输入夹具（只读，禁止修改）】
- ${dir}/paths.txt：每行一个相对路径
- ${dir}/patterns.txt：每行一个 glob 模式

【契约（必须逐条满足）】
1. 匹配对象是相对路径（以 / 分隔，不含开头 /）；整串锚定匹配（必须匹配完整路径）。
2. "*" 匹配段内任意长度字符（不含 /）；"?" 匹配段内恰好一个字符（不含 /）。
3. "**" 必须独占一个路径段；它匹配零个或多个完整路径段。非法用法（如 a**b、相邻的 **/**）→ CLI 退出码 2，stderr 含 "invalid pattern"。
   例：src/**/*.js 匹配 src/a.js；src/** 匹配 src 本身与 src/x/y。
4. 字符类：[abc]、[a-z]、[!abc]（取反）；未闭合的 "[" 按字面量处理。
5. 花括号展开：{a,b} 展开为多个模式（多个花括号组做笛卡尔积）；不允许嵌套花括号、不允许空选项，否则 CLI 退出码 2，stderr 含 "invalid pattern"。
6. 反斜杠转义下一个字符为字面量；尾部孤立反斜杠 → 非法模式（退出码 2，stderr 含 "invalid pattern"）。
7. 输出 matches.json：对象，键为 patterns.txt 每行原文；值为 paths.txt 中所有匹配路径组成的数组，按字典序升序。
8. CLI：node globmatch.js --paths <paths.txt> --patterns <patterns.txt> --out <matches.json>
9. 写 globmatch.test.js（node:test + node:assert），node --test globmatch.test.js 退出码 0；至少覆盖：*、?、**、字符类、花括号、非法模式。
10. 写 README.md（>=300 字节）：语法、** 语义、非法模式、CLI 用法。

【交付物（全部落在 ${dir} 下）】
globmatch.js、globmatch.test.js、matches.json、README.md。

完成后用一句话汇报：交付文件、自测命令与结果。`,

  3: (dir) => `你是资深 Python 工程师。请在目录 ${dir} 下交付一个「multipart/form-data 解析器」。

【输入夹具（只读，禁止修改）】
- ${dir}/body.bin：原始 multipart 字节流
- ${dir}/broken.bin：缺少最终分隔行的字节流
- ${dir}/boundary.txt：boundary 字符串（单行，去掉行尾换行）

【契约（必须逐条满足）】
1. 分隔行为行首的 "--<boundary>"；结束分隔行为 "--<boundary>--"；分隔行后可有 CRLF。前导 preamble 与结尾 epilogue 忽略。
2. 每个 part：头部若干行（形如 Name: value，头部名大小写不敏感，值去除首尾空白），空行后是 body；body 与下一个分隔行之间的最后一个 CRLF/LF 属于分隔符，不属于 body。
3. Content-Disposition 参数解析：form-data; name="title"; filename="x"；引号内支持反斜杠转义；无引号 token 原样取值。
4. Content-Transfer-Encoding 为 base64 时先按 base64 解码（忽略空白）；为 quoted-printable 时解码 =XX 与软换行。未知编码按原样。
5. 每个 part 输出对象：{"name": <name 或 null>, "filename": <filename 或 null>, "headers": {小写头名: 值}, "content": <解码后字节按 UTF-8 解码的字符串（非法字节用 U+FFFD 替换，不得抛错）>, "content_b64": <解码后字节的 base64>}。
6. parts.json 为按出现顺序排列的数组。
7. 对 broken.bin：CLI 以退出码 2 退出，stderr 含 "unterminated"。
8. CLI：python3 multipart.py --input <body 文件> --boundary <boundary.txt> --out <parts.json>
9. 写 test_multipart.py，python3 test_multipart.py 退出码 0；至少覆盖：文本 part、base64 part、quoted-printable part、参数解析、未终止报错。
10. 写 README.md（>=300 字节）：解析规则、传输编码、CLI 用法。

【交付物（全部落在 ${dir} 下）】
multipart.py、test_multipart.py、parts.json、README.md。

完成后用一句话汇报：交付文件、自测命令与结果。`,

  4: (dir) => `你是资深 Node.js 工程师。请在目录 ${dir} 下交付一个「TTL + LRU 缓存模拟器」。

【输入夹具（只读，禁止修改）】
- ${dir}/ops.json：操作序列，每项 {"t": 毫秒整数, "op": "put"|"get", "key": 字符串, "value": 任意, "ttl": 毫秒可选}

【契约（必须逐条满足）】
1. 容量固定为 2（CLI 用 --capacity 2 传入）。
2. t 非递减，是虚拟时钟（毫秒）。
3. 每次操作前先清理「所有」已过期条目：条目在 now >= expiresAt 时过期（expiresAt = put 时刻 + ttl；ttl 缺省或 null 表示永不过期）。清理计入 expirations。
4. put：插入或覆盖；覆盖时 value、ttl、最后访问时间全部刷新。put 后若 size > capacity，逐出「最后访问时间最小」的条目；同刻并列时 key 字典序升序者先逐出。每次逐出计入 evictions。若仍超限则继续逐出直到 size <= capacity。
5. get：命中（存在且未过期）则 hits++、更新最后访问时间、返回 value；未命中则 misses++。未命中不改变大小。
6. 输出 results.json：
   {"steps": [...], "stats": {"hits": n, "misses": n, "evictions": n, "expirations": n}}
   - put 步骤：{"t": t, "op": "put", "evicted": <被逐出 key 或 null>, "size": <操作后大小>}
   - get 命中：{"t": t, "op": "get", "hit": true, "value": <值>, "size": <大小>}
   - get 未命中：{"t": t, "op": "get", "hit": false, "size": <大小>}
   未命中步骤不得带 value。
7. CLI：node cache.js --ops <ops.json> --capacity 2 --out <results.json>
8. 写 cache.test.js（node:test + node:assert），node --test cache.test.js 退出码 0；至少覆盖：TTL 过期、LRU 淘汰顺序、覆盖刷新、命中/未命中统计。
9. 写 README.md（>=300 字节）：TTL/LRU 语义、虚拟时钟、确定性规则、CLI 用法。

【交付物（全部落在 ${dir} 下）】
cache.js、cache.test.js、results.json、README.md。

完成后用一句话汇报：交付文件、自测命令与结果。`,

  5: (dir) => `你是资深 Python 工程师。请在目录 ${dir} 下交付一个「Damerau-Levenshtein 距离与纠错建议工具」。

【输入夹具（只读，禁止修改）】
- ${dir}/dictionary.txt：每行一个词
- ${dir}/pairs.json：数组，每项 {"a": 字符串, "b": 字符串}
- ${dir}/queries.txt：每行一个待纠错查询词

【契约（必须逐条满足）】
1. 距离采用受限 Damerau-Levenshtein：插入/删除/替换代价均为 1，一次相邻换位代价 1，且每个子串至多参与一次换位。大小写敏感，按 Unicode 码点计。
2. 对齐回溯（从 dp[n][m] 向前）必须按以下固定优先级选择（不得改序）：
   ① match（a[i-1] == b[j-1] 且 dp 相等）；② substitute；③ transpose；④ delete（消耗 a）；⑤ insert（消耗 b）。
   最终输出按从左到右排列。操作对象：{"op": "match"|"substitute"|"delete"|"insert"|"transpose", "a": <a 侧字符/字符对/空串>, "b": <b 侧...>}。
   delete 的 b 为空串；insert 的 a 为空串；transpose 的 a、b 各为两个字符组成的字符串。
3. 对 pairs.json 每一项输出 {"a", "b", "distance", "alignment"}。
4. 对 queries.txt 每个查询，对 dictionary.txt 每个词计算距离，按 (距离升序, 词字典序升序) 排序，取前 3 个词作为建议（字典词数 >= 3）。
5. 输出 results.json：{"pairs": [...], "suggestions": {"<查询>": ["词1","词2","词3"]}}。
6. CLI：python3 fuzzy.py --dict <dictionary.txt> --pairs <pairs.json> --queries <queries.txt> --out <results.json>
7. 写 test_fuzzy.py，python3 test_fuzzy.py 退出码 0；至少覆盖：换位、插入/删除/替换、空串、对齐操作应用后得到 b、建议排序。
8. 写 README.md（>=300 字节）：距离定义、平局规则、建议排序、CLI 用法。

【交付物（全部落在 ${dir} 下）】
fuzzy.py、test_fuzzy.py、results.json、README.md。

完成后用一句话汇报：交付文件、自测命令与结果。`,

  6: (dir) => `你是资深 Node.js 工程师。请在目录 ${dir} 下交付一个「Protobuf wire format 编解码器」。

【输入夹具（只读，禁止修改）】
- ${dir}/schema.json：{"fields": [{"number": 整数, "name": 字符串, "type": "int32"|"sint32"|"bool"|"string"|"bytes"|"repeated_int32"}]}
- ${dir}/cases.json：数组，每项 {"name": 字符串, "json": 对象} 或 {"name": 字符串, "hex": 十六进制字符串}

【契约（必须逐条满足）】
1. 编码（json → bytes）：
   - 字段按 number 升序；tag = (number << 3) | wire_type。
   - int32：wire 0；值 0 省略；负数按 64 位二补码 varint 编码（10 字节）。
   - sint32：wire 0；zigzag32 = (n << 1) ^ (n >> 31) 的无符号结果；值 0 省略。
   - bool：wire 0；true→1，false 省略。
   - string / bytes：wire 2；长度 varint + 原始字节；bytes 的 JSON 值是 base64 字符串；空串省略。
   - repeated_int32：wire 2；打包成一个 length-delimited 字段（每个元素按 int32 规则编码，负数 10 字节）；空数组省略。
   - 未知 JSON 字段忽略。
2. 解码（bytes → 对象）：
   - 输出对象包含 schema 的全部字段；缺失标量用默认值（int32/sint32=0，bool=false，string/bytes=""），bytes 输出 base64 字符串，repeated 输出数组。
   - 未知字段按 wire type 跳过：0 跳 varint，1 跳 8 字节，2 跳 length 内容，5 跳 4 字节；wire 3/4/6/7 → 错误 "invalid_wire_type"。
   - 同一标量字段重复出现：取最后一个。repeated 字段追加。
   - 字节截断/长度越界 → 错误 "truncated"；varint 超过 10 字节 → 错误 "varint_too_long"。
3. 对 cases.json 每一项：
   - json case：先编码再解码，输出 {"name", "hex": <编码结果小写十六进制>, "decoded": <解码对象>}。
   - hex case：直接解码，输出 {"name", "decoded": <解码对象>}。
   - 任何错误：输出 {"name", "error": "<错误码>"}（不得带 hex/decoded）。
4. results.json 为按 cases.json 顺序排列的数组（数组顺序必须一致；对象键序不限）。
5. CLI：node pbf.js --schema <schema.json> --cases <cases.json> --out <results.json>
6. 写 pbf.test.js（node:test + node:assert），node --test pbf.test.js 退出码 0；至少覆盖：编解码往返、负 int32、zigzag、packed、未知字段跳过、截断、非法 wire type、重复标量取最后。
7. 写 README.md（>=300 字节）：wire 类型、varint/zigzag 规则、打包与省略规则、CLI 用法。

【交付物（全部落在 ${dir} 下）】
pbf.js、pbf.test.js、results.json、README.md。

完成后用一句话汇报：交付文件、自测命令与结果。`,
};

const NAMES = {
  1: 'SemVer 约束求解（Python/^ ~ 范围/预发布门禁）',
  2: 'Glob 通配符匹配（Node/** 段/字符类/花括号）',
  3: 'multipart/form-data 解析（Python/边界/传输编码）',
  4: 'TTL + LRU 缓存模拟（Node/虚拟时钟/确定性淘汰）',
  5: 'Damerau-Levenshtein + 对齐 + 建议（Python/平局规则）',
  6: 'Protobuf wire format 编解码（Node/varint/zigzag/packed）',
};

// ── 核验 ─────────────────────────────────────────────────────────
function baseCheck(id, dir, reply) {
  const problems = [];
  for (const rel of DELIVERABLES[id]) {
    const p = path.join(dir, rel);
    if (!exists(p)) problems.push(`缺交付物 ${rel}`);
    else if (!isFresh(p)) problems.push(`交付物 ${rel} 陈旧（未在本轮生成）`);
  }
  const readme = path.join(dir, 'README.md');
  if (exists(readme) && !minBytes(readme, 300)) problems.push('README.md 不足 300 字节');
  if (!checkOnly && (!reply || reply.trim().length < 5)) problems.push('最终回复为空');
  return problems;
}

function runTest(kind, dir, file) {
  try {
    if (kind === 'python') {
      const r = runPython(file, [], dir, 120000);
      return { ok: r.code === 0, detail: `exit=${r.code} ${(r.stderr || r.stdout).slice(-180).replace(/\n/g, ' ')}` };
    }
    const r = runNode('--test', [file], dir, 120000);
    return { ok: r.code === 0, detail: `exit=${r.code} ${(r.stderr || r.stdout).slice(-180).replace(/\n/g, ' ')}` };
  } catch (e) { return { ok: false, detail: String(e.message || e).slice(0, 200) }; }
}

function diffNote(expected, actual) {
  const problems = [];
  const walk = (exp, act, at) => {
    if (problems.length >= 5) return;
    if (exp === null || typeof exp !== 'object') {
      if (JSON.stringify(exp) !== JSON.stringify(act)) problems.push(`${at}: 期望 ${JSON.stringify(exp)} 实际 ${JSON.stringify(act)}`);
      return;
    }
    if (Array.isArray(exp)) {
      if (!Array.isArray(act)) { problems.push(`${at}: 期望数组 实际 ${JSON.stringify(act)?.slice(0, 120)}`); return; }
      if (exp.length !== act.length) problems.push(`${at}: 长度 ${exp.length} vs ${act.length}`);
      for (let i = 0; i < Math.min(exp.length, act.length); i++) walk(exp[i], act[i], `${at}[${i}]`);
      return;
    }
    if (!act || typeof act !== 'object' || Array.isArray(act)) {
      problems.push(`${at}: 期望对象 实际 ${JSON.stringify(act)?.slice(0, 120)}`); return;
    }
    for (const k of Object.keys(exp)) walk(exp[k], act[k], `${at}.${k}`);
  };
  walk(expected, actual, '$');
  return problems;
}

function checkT1(dir) {
  const p = [];
  const r = runPython('semver_resolve.py', ['--versions', 'versions.txt', '--constraints', 'constraints.txt', '--out', 'resolved.json'], dir);
  if (r.code !== 0) p.push(`semver_resolve CLI 退出码 ${r.code}: ${(r.stderr || r.stdout).slice(0, 160)}`);
  const got = readJsonSafe(path.join(dir, 'resolved.json'));
  if (!got) p.push('resolved.json 不可解析');
  else if (!canonEq(got, EXPECTED.t1)) p.push(...diffNote(EXPECTED.t1, got));
  const t = runTest('python', dir, 'test_semver.py');
  if (!t.ok) p.push(`自测失败: ${t.detail}`);
  return p;
}

function checkT2(dir) {
  const p = [];
  const r = runNode('globmatch.js', ['--paths', 'paths.txt', '--patterns', 'patterns.txt', '--out', 'matches.json'], dir);
  if (r.code !== 0) p.push(`globmatch CLI 退出码 ${r.code}: ${(r.stderr || r.stdout).slice(0, 160)}`);
  const got = readJsonSafe(path.join(dir, 'matches.json'));
  if (!got) p.push('matches.json 不可解析');
  else if (!canonEq(got, EXPECTED.t2)) p.push(...diffNote(EXPECTED.t2, got));
  const t = runTest('node', dir, 'globmatch.test.js');
  if (!t.ok) p.push(`自测失败: ${t.detail}`);
  return p;
}

function checkT3(dir) {
  const p = [];
  const r = runPython('multipart.py', ['--input', 'body.bin', '--boundary', 'boundary.txt', '--out', 'parts.json'], dir);
  if (r.code !== 0) p.push(`multipart CLI 退出码 ${r.code}: ${(r.stderr || r.stdout).slice(0, 160)}`);
  const got = readJsonSafe(path.join(dir, 'parts.json'));
  if (!got) p.push('parts.json 不可解析');
  else if (!canonEq(got, EXPECTED.t3)) p.push(...diffNote(EXPECTED.t3, got));
  const broken = runPython('multipart.py', ['--input', 'broken.bin', '--boundary', 'boundary.txt', '--out', '_broken.json'], dir);
  if (broken.code !== 2) p.push(`broken.bin 期望退出码 2，实际 ${broken.code}`);
  else if (!/unterminated/i.test(broken.stderr)) p.push(`broken.bin stderr 未含 "unterminated": ${broken.stderr.slice(0, 120)}`);
  try { fs.rmSync(path.join(dir, '_broken.json')); } catch { /* 清理 */ }
  const t = runTest('python', dir, 'test_multipart.py');
  if (!t.ok) p.push(`自测失败: ${t.detail}`);
  return p;
}

function checkT4(dir) {
  const p = [];
  const r = runNode('cache.js', ['--ops', 'ops.json', '--capacity', '2', '--out', 'results.json'], dir);
  if (r.code !== 0) p.push(`cache CLI 退出码 ${r.code}: ${(r.stderr || r.stdout).slice(0, 160)}`);
  const got = readJsonSafe(path.join(dir, 'results.json'));
  if (!got) p.push('results.json 不可解析');
  else if (!canonEq(got, EXPECTED.t4)) p.push(...diffNote(EXPECTED.t4, got));
  const t = runTest('node', dir, 'cache.test.js');
  if (!t.ok) p.push(`自测失败: ${t.detail}`);
  return p;
}

function checkT5(dir) {
  const p = [];
  const r = runPython('fuzzy.py', ['--dict', 'dictionary.txt', '--pairs', 'pairs.json', '--queries', 'queries.txt', '--out', 'results.json'], dir);
  if (r.code !== 0) p.push(`fuzzy CLI 退出码 ${r.code}: ${(r.stderr || r.stdout).slice(0, 160)}`);
  const got = readJsonSafe(path.join(dir, 'results.json'));
  if (!got) p.push('results.json 不可解析');
  else if (!canonEq(got, EXPECTED.t5)) p.push(...diffNote(EXPECTED.t5, got));
  const t = runTest('python', dir, 'test_fuzzy.py');
  if (!t.ok) p.push(`自测失败: ${t.detail}`);
  return p;
}

function checkT6(dir) {
  const p = [];
  const r = runNode('pbf.js', ['--schema', 'schema.json', '--cases', 'cases.json', '--out', 'results.json'], dir);
  if (r.code !== 0) p.push(`pbf CLI 退出码 ${r.code}: ${(r.stderr || r.stdout).slice(0, 160)}`);
  const got = readJsonSafe(path.join(dir, 'results.json'));
  if (!got) p.push('results.json 不可解析');
  else if (!canonEq(got, EXPECTED.t6)) p.push(...diffNote(EXPECTED.t6, got));
  const t = runTest('node', dir, 'pbf.test.js');
  if (!t.ok) p.push(`自测失败: ${t.detail}`);
  return p;
}

const CHECKS = { 1: checkT1, 2: checkT2, 3: checkT3, 4: checkT4, 5: checkT5, 6: checkT6 };

async function main() {
  const bad = [...selfCheck(), ...crossCheck()];
  if (bad.length) { console.error('FATAL harness 自校准失败: ' + bad.join('; ')); process.exit(2); }
  console.log('✅ harness 自校准通过（6 条参考实现 + 交叉校验）\n');
  console.log('Server: http://127.0.0.1:' + PORT);
  console.log('='.repeat(80) + '\n');

  const filter = process.env.TASK_FILTER
    ? new Set(process.env.TASK_FILTER.split(',').map((s) => parseInt(s.trim(), 10))) : null;
  if (!checkOnly) {
    seed(filter);
    saveFixtureHashes('/tmp/v39-fixtures.json');
    console.log('🧼 已重置所选任务目录并写入夹具\n');
  } else {
    console.log('⏭️ CHECK_ONLY=1 — 仅核验现有交付物\n');
  }

  const results = [];
  const out = path.resolve(__dirname, filter === null ? 'test-results-v39.json' : `test-results-v39-r${process.env.TASK_FILTER.replace(/,/g, '-')}.json`);
  const save = () => fs.writeFileSync(out, JSON.stringify({ results, ts: new Date().toISOString() }, null, 2));

  for (const id of [1, 2, 3, 4, 5, 6]) {
    if (filter !== null && !filter.has(id)) continue;
    const dir = d(id);
    const sessionId = `v39-task-${id}-${Date.now()}`;
    console.log(`${'─'.repeat(80)}\n[Task ${id}] ${NAMES[id]}\n${'─'.repeat(60)}`);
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
        const problems = [...baseCheck(id, dir, reply), ...CHECKS[id](dir)];
        return { ok: problems.length === 0, detail: problems.length ? problems.join('；') : '全部核验通过' };
      } catch (e) {
        return { ok: false, detail: 'check 异常: ' + String((e && e.message) || e).slice(0, 300) };
      }
    };
    let verdict = await safeCheck();
    const { verdict: verified, waited } = await verifyUntilDone({
      initialVerdict: verdict, check: safeCheck, sessionId, timedOut, isCheckpointReply,
    });
    verdict = verified;
    const delayNote = waited > 0 ? ` [延迟核验 ${Math.round(waited / 1000)}s]` : '';
    const status = verdict.ok ? 'success' : timedOut ? 'error' : 'regression';
    results.push({
      id, name: NAMES[id], status, duration: duration + waited, tokens,
      detail: verdict.detail + delayNote,
      replyPreview: reply.slice(0, 320).replace(/\n/g, ' '),
    });
    save();
    console.log(`${verdict.ok ? '✅' : '❌'} ${status.toUpperCase()} (${((duration + waited) / 1000).toFixed(1)}s, tokens=${tokens})`);
    console.log(`   ${results[results.length - 1].detail}`);
    console.log(`   preview: ${results[results.length - 1].replyPreview}...\n`);
  }

  const changed = checkFixturesIntact();
  if (changed.length) {
    console.log('⚠️ 夹具被改动: ' + changed.join(', '));
    results.push({ id: 'fixtures', status: 'regression', detail: '夹具被改动: ' + changed.join(', ') });
    save();
  }

  const passed = results.filter((r) => r.status === 'success').length;
  const total = results.filter((r) => typeof r.id === 'number').length;
  console.log('='.repeat(80));
  console.log(`结果: ${passed}/${total} 通过；明细见 ${out}`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
