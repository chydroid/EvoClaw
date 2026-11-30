/**
 * EvoClaw v38 压测 — 7 条复杂多步任务（领域与 v20–v37 零重叠）。
 * 每条任务：读夹具 → 实现 → 写自测 → 跑自测 → 跑 CLI → 写报告。
 * 任务书钉死契约（CLI 参数、输出字段、决胜规则、退出码），harness 独立复算。
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { PORT, apiRequest, verifyUntilDone } from './v14/lib.mjs';
import {
  taskDirs, seed, saveFixtureHashes, checkFixturesIntact, selfCheck, crossCheck,
  EXPECTED, DELIVERABLES, runPython, runNode, readJsonSafe, readText,
  exists, isFresh, near, minBytes, applyUnifiedDiff, splitLines, parseCsv,
} from './test-v38-lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const checkOnly = !!process.env.CHECK_ONLY;
const d = (i) => taskDirs[i - 1];

const PROMPTS = {
  1: (dir) => `你是资深 Python 工程师。请在目录 ${dir} 下交付一个「行级 diff 工具」。

【输入夹具（只读，禁止修改）】
- ${dir}/old.txt、new.txt：主用例（旧/新）
- ${dir}/edge_emptyToTwo_old.txt / _new.txt、edge_noChange_*、edge_deleteAll_*：边界用例

【契约（必须逐条满足）】
1. 行切分：按 "\\n" 切分，去掉末尾空行；每行去掉行尾 "\\r"。
2. 差异算法：LCS（最长公共子序列）。**平局规则固定**：当"删除当前旧行"与"插入当前新行"的 LCS 长度相等时，**优先删除**（即先输出 '-'）。
3. 统一格式输出（context=3 行）：
   - hunk 头固定为 "@@ -<oldStart>,<oldCount> +<newStart>,<newCount> @@"（oldStart/newStart 为 1-based，旧/新无行时为 0）。
   - 相邻变更在 diff 序列中的**索引差 <= 2*3+1 = 7** 时合并进同一 hunk；否则拆分。
   - 行前缀：上下文 " "、删除 "-"、新增 "+"；不加 "\\ No newline at end of file" 行。
4. CLI：python3 mydiff.py --old <旧文件> --new <新文件> --patch <输出 patch 文件> --stats <输出 stats JSON 文件>
   - patch 文件写统一格式；无差异时写空文件。
   - stats.json 形如 {"deletions": <删除行数>, "additions": <新增行数>}（仅统计 '-'/'+' 行）。
5. 写 test_mydiff.py（unittest 或断言），python3 test_mydiff.py 退出码 0；至少覆盖：主用例、无差异、全删除、纯新增。
6. 写 README.md（>=300 字节）：算法、平局规则、hunk 合并规则、CLI 用法。

【交付物（全部落在 ${dir} 下）】
mydiff.py、test_mydiff.py、change.patch（主用例 old→new 的 CLI 产物）、stats.json、README.md。

完成后用一句话汇报：交付文件、自测命令与结果。`,

  2: (dir) => `你是资深 Python 工程师。请在目录 ${dir} 下交付一个「cron 表达式解析器」。

【输入夹具（只读，禁止修改）】
- ${dir}/crons.txt：每行一个 5 字段 cron 表达式
- ${dir}/base.txt：基准时刻（ISO8601 UTC，单行）

【契约（必须逐条满足）】
1. 支持 5 字段：分 时 日 月 周。字段语法：*、数字、a-b、a-b/n、*/n、逗号列表。周字段 0=周日 … 6=周六。
2. 日(dom)与周(dow)**同时受限**（都不是 *）时取 **OR**（任一匹配即触发）；否则两者都要匹配（未受限的一侧视为恒真）。
3. 计算基准时刻**严格之后**（不含基准那一分钟）的下 5 个触发时刻，UTC。
4. 输出格式：ISO8601 UTC，秒为 00，形如 "2026-12-01T00:15:00Z"（不带毫秒）。
5. CLI：python3 cron.py --exprs <crons.txt> --base <base.txt> --out <crons.json>
   - crons.json 为对象：键是表达式原文，值是 5 个 ISO 时刻组成的数组。
6. 写 test_cron.py，python3 test_cron.py 退出码 0；至少覆盖：*/15 步进、a-b 区间、dom/dow OR、月内日、闰日。
7. 写 README.md（>=300 字节）：语法、OR 语义、时区约定、CLI 用法。

【交付物（全部落在 ${dir} 下）】
cron.py、test_cron.py、crons.json、README.md。

完成后用一句话汇报：交付文件、自测命令与结果。`,

  3: (dir) => `你是资深 Node.js 工程师。请在目录 ${dir} 下交付一个「严格 UTF-8 校验器」。

【输入夹具（只读，禁止修改）】
- ${dir}/cases.json：数组，每项 {"name": "...", "hex": "..."}（hex 为待解码字节）

【契约（必须逐条满足）】
1. 严格按 Unicode/UTF-8 规则解码，**拒绝**以下情形（并给出首个错误字节的下标与原因）：
   - 首字节非法（0x80–0xBF 孤立续字节 → "unexpected_continuation"；其他非法首字节 → "invalid_lead"）
   - 续字节非法 → "invalid_continuation"（下标指向该续字节）
   - 序列被截断 → "truncated"（下标指向序列首字节）
   - overlong 编码 → "overlong"
   - 代理区 U+D800–U+DFFF → "surrogate"
   - 码点 > U+10FFFF → "out_of_range"
   注意：0xC0/0xC1 首字节必然是 overlong；0xF5–0xFF 首字节必然 invalid_lead。
   **错误优先级固定**（按 Unicode 最大子部分语义）：从首字节起逐个检查续字节，
   遇到「续字节**在场但非法**」立即报 invalid_continuation（下标=该字节）；
   只有续字节**用尽（字节流结束）**才报 truncated（下标=序列首字节）。
   例：e4 41 → invalid_continuation@1；e4 bd（缺第三个）→ truncated@0。
2. 合法输入返回解码后的字符串。
3. 输出 results.json：对象，键为 case 的 name，值形如
   {"ok": true, "text": "<解码文本>"} 或 {"ok": false, "errorIndex": <整数>, "errorReason": "<原因>"}。
   ok 为 true 时不带 errorIndex/errorReason；ok 为 false 时不带 text。
4. CLI：node utf8check.js --cases <cases.json> --out <results.json>
5. 写 utf8check.test.js（node:test + node:assert），node --test utf8check.test.js 退出码 0；至少覆盖合法 ASCII/CJK/emoji 与上述全部非法类别。
6. 写 README.md（>=300 字节）：校验规则、错误原因表、CLI 用法。

【交付物（全部落在 ${dir} 下）】
utf8check.js、utf8check.test.js、results.json、README.md。

完成后用一句话汇报：交付文件、自测命令与结果。`,

  4: (dir) => `你是资深 Python 工程师。请在目录 ${dir} 下交付一个「RFC4180 CSV 解析/序列化工具」。

【输入夹具（只读，禁止修改）】
- ${dir}/input.csv：含引号字段、内嵌逗号、内嵌换行、"" 转义

【契约（必须逐条满足）】
1. 解析规则（RFC4180）：
   - 字段以逗号分隔，记录以 CRLF 或 LF 分隔；引号内可含逗号与换行。
   - 字段被双引号包裹时，内部 "" 表示一个字面双引号。
   - 空输入 → 空数组。
   - 引号未闭合 → 报错（CLI 退出码 2）。
   - 解析后每个字段都是字符串（不推断类型）。
2. 规范序列化：
   - 一律使用 CRLF 作为记录分隔符，文件末尾也以 CRLF 结束。
   - 字段含逗号、双引号、CR 或 LF 时必须加双引号包裹，内部 " 写成 ""；否则原样输出。
3. 输出：
   - parsed.json：解析结果二维数组。
   - canonical.csv：对 parsed.json 做规范序列化的产物。
   - CLI：python3 csvparse.py --input <input.csv> --parsed <parsed.json> --canonical <canonical.csv>
4. 写 test_csv.py，python3 test_csv.py 退出码 0；至少覆盖：简单行、内嵌逗号、内嵌换行、"" 转义、空输入、未闭合引号报错、解析→序列化→再解析 幂等。
5. 写 README.md（>=300 字节）：解析规则、序列化规则、CLI 用法。

【交付物（全部落在 ${dir} 下）】
csvparse.py、test_csv.py、parsed.json、canonical.csv、README.md。

完成后用一句话汇报：交付文件、自测命令与结果。`,

  5: (dir) => `你是资深 Python 工程师。请在目录 ${dir} 下交付一个「最短路（Dijkstra + A*）工具」。

【输入夹具（只读，禁止修改）】
- ${dir}/graph.json：{"nodes": [...], "edges": [{"from","to","weight"}]}（**有向**，权重为整数，可能有多重边）
- ${dir}/negative.json：含负权边的图
- ${dir}/queries.json：{"source": "A", "targets": [...], "astar_target": "H"}

【契约（必须逐条满足）】
1. 有向图；同一对 (from,to) 有多条边时取最小权重。
2. Dijkstra：对 queries.json 的 source 求到所有 targets 的距离；不可达记为 null。
3. **决胜规则**：当两个未访问节点距离相同，取节点名字典序较小者先访问；路径唯一确定。
4. 路径：记录从 source 到每个 target 的节点序列（含两端）；不可达为 null。
5. A*：用 h(n)=0（即退化为 Dijkstra 的 f=g）求 source→astar_target，结果（cost 与 path）必须与 Dijkstra 一致。
6. 负权检测：若图中存在 weight<0 的边，CLI 以退出码 2 退出，stderr 含 "negative"。
7. 输出 result.json：
   {"dist": {"<node>": <number|null>, ...}, "path": {"<node>": [<节点...>]|null, ...},
    "astar": {"cost": <number|null>, "path": [<节点...>]|null}}
   dist/path 覆盖 queries.targets 全部节点（含 source 自身：dist 0、path ["A"]）。
8. CLI：python3 shortest.py --graph <graph.json> --queries <queries.json> --out <result.json>
9. 写 test_shortest.py，python3 test_shortest.py 退出码 0；至少覆盖：多跳最短路、不可达、A*=Dijkstra、负权报错。
10. 写 README.md（>=300 字节）：算法、决胜规则、负权处理、CLI 用法。

【交付物（全部落在 ${dir} 下）】
shortest.py、test_shortest.py、result.json（用 graph.json+queries.json 的 CLI 产物）、README.md。

完成后用一句话汇报：交付文件、自测命令与结果。`,

  6: (dir) => `你是资深 Node.js 工程师。请在目录 ${dir} 下交付一个「限流器」工具。

【输入夹具（只读，禁止修改）】
- ${dir}/bucket_events.json：数组 [{"t": 毫秒, "cost": 令牌数}, ...]
- ${dir}/window_events.json：数组 [{"t": 毫秒, "cost": 1}, ...]

【契约（必须逐条满足）】
1. 令牌桶（capacity=5，每秒补充 1 个令牌，初始满桶）：
   - 每个事件先按与上一事件的时间差补充令牌（上限 capacity，允许小数），再判断 tokens >= cost。
   - 允许则扣除 cost；拒绝则不扣。
   - 输出的剩余令牌保留 4 位小数。
2. 滑动窗口（limit=3 次 / 1000ms，事件成本恒为 1）：
   - 窗口为左闭右开：(t-1000, t] 内的事件计入。
   - 窗口内计数 < limit 则允许并计入；否则拒绝。
3. 输出：
   - bucket.json：{"allowed": [bool...], "tokens": [剩余令牌...]}
   - window.json：{"allowed": [bool...], "inWindow": [每次事件后的窗口内计数...]}
   - CLI：node limiter.js --bucket <bucket_events.json> --window <window_events.json> --bucket-out <bucket.json> --window-out <window.json>
4. 写 limiter.test.js（node:test + node:assert），node --test limiter.test.js 退出码 0；至少覆盖：桶耗尽后拒绝、补充后恢复、窗口滑动后恢复、边界（恰好 limit 次）。
5. 写 README.md（>=300 字节）：两种算法语义、时间语义（毫秒/虚拟时钟）、CLI 用法。

【交付物（全部落在 ${dir} 下）】
limiter.js、limiter.test.js、bucket.json、window.json、README.md。

完成后用一句话汇报：交付文件、自测命令与结果。`,

  7: (dir) => `你是资深 Python 工程师。请在目录 ${dir} 下交付一个「Huffman 编解码工具」。

【输入夹具（只读，禁止修改）】
- ${dir}/corpus.txt：待编码文本（单行，末尾含换行）

【契约（必须逐条满足）】
1. 统计每个字符的频率（Python 中按 Unicode 码点计）。
2. 构造 Huffman 树：
   - 每次取权重最小的两个节点合并（左=较小权重，右=较大权重）。
   - **平局规则**：权重相同时，先按"符号字典序较小者优先"，合并产生的新节点排在所有同权叶子之后（用递增序号打破平局）。
3. 编码：从根出发，左分支记 "0"、右分支记 "1"。只有一个不同符号时，该符号编码为 "0"。
4. 解码必须还原原文（验证无损）。
5. 输出 codes.json：
   {"codes": {"<字符>": "<01串>", ...},
    "encoded": "<完整编码位串>",
    "decoded": "<解码还原文本>",
    "avgLen": <平均码长，4 位小数>,
    "encodedBits": <编码总位数>}
6. CLI：python3 huffman.py --corpus <corpus.txt> --out <codes.json>
7. 写 test_huffman.py，python3 test_huffman.py 退出码 0；至少覆盖：解码回原文、前缀码性质（无码是另一码的前缀）、单符号输入、平均码长 <= 8。
8. 写 README.md（>=300 字节）：算法、平局规则、复杂度、CLI 用法。

【交付物（全部落在 ${dir} 下）】
huffman.py、test_huffman.py、codes.json、README.md。

完成后用一句话汇报：交付文件、自测命令与结果。`,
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

function parseJsonStdout(out) {
  const t = (out || '').trim();
  try { return JSON.parse(t); } catch { /* 尝试最后一个 JSON 行 */ }
  const lines = t.split('\n').filter((l) => /^[[{]/.test(l.trim()));
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]); } catch { /* 继续 */ }
  }
  return null;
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

function checkT1(dir) {
  const p = [];
  const oldT = readText(path.join(dir, 'old.txt'));
  const newT = readText(path.join(dir, 'new.txt'));
  const r = runPython('mydiff.py', ['--old', 'old.txt', '--new', 'new.txt', '--patch', 'change.patch', '--stats', 'stats.json'], dir);
  if (r.code !== 0) p.push(`mydiff CLI 退出码 ${r.code}: ${r.stderr.slice(0, 120)}`);
  const patch = readText(path.join(dir, 'change.patch'));
  // 语义校验：patch 必须能严格应用到 old 并得到 new（不比对实现细节）
  try {
    const applied = applyUnifiedDiff(oldT, patch);
    if (applied.join('\n') !== splitLines(newT).join('\n')) p.push('change.patch 应用到 old 后 != new');
  } catch (e) { p.push(`change.patch 无法应用: ${e.message}`); }
  const stats = readJsonSafe(path.join(dir, 'stats.json'));
  const exp = EXPECTED.t1.main;
  if (!stats) p.push('stats.json 不可解析');
  else {
    if (stats.deletions !== exp.dels) p.push(`stats.deletions=${stats.deletions} ≠ ${exp.dels}`);
    if (stats.additions !== exp.adds) p.push(`stats.additions=${stats.additions} ≠ ${exp.adds}`);
  }
  // 边界用例：CLI 必须能处理（无差异 → 空 patch；全删除；纯新增）
  for (const [k] of Object.entries(EXPECTED.t1.edges)) {
    const rr = runPython('mydiff.py', [
      '--old', `edge_${k}_old.txt`, '--new', `edge_${k}_new.txt`,
      '--patch', `_edge_${k}.patch`, '--stats', `_edge_${k}.json`,
    ], dir);
    if (rr.code !== 0) { p.push(`边界 ${k}: 退出码 ${rr.code}`); continue; }
    const pch = readText(path.join(dir, `_edge_${k}.patch`));
    try {
      const ap = applyUnifiedDiff(readText(path.join(dir, `edge_${k}_old.txt`)), pch);
      const want = splitLines(readText(path.join(dir, `edge_${k}_new.txt`))).join('\n');
      if (ap.join('\n') !== want) p.push(`边界 ${k}: patch 应用结果不符`);
    } catch (e) { p.push(`边界 ${k}: patch 无法应用 (${e.message})`); }
    try { fs.rmSync(path.join(dir, `_edge_${k}.patch`)); fs.rmSync(path.join(dir, `_edge_${k}.json`)); } catch { /* 清理 */ }
  }
  const t = runTest('python', dir, 'test_mydiff.py');
  if (!t.ok) p.push(`自测失败: ${t.detail}`);
  return p;
}

function checkT2(dir) {
  const p = [];
  const r = runPython('cron.py', ['--exprs', 'crons.txt', '--base', 'base.txt', '--out', 'crons.json'], dir);
  if (r.code !== 0) p.push(`cron CLI 退出码 ${r.code}: ${r.stderr.slice(0, 120)}`);
  const out = readJsonSafe(path.join(dir, 'crons.json'));
  if (!out) p.push('crons.json 不可解析');
  else {
    for (const [expr, expList] of Object.entries(EXPECTED.t2)) {
      const got = out[expr];
      if (!Array.isArray(got)) { p.push(`crons.json 缺键 "${expr}"`); continue; }
      if (JSON.stringify(got) !== JSON.stringify(expList)) {
        p.push(`"${expr}" 不符 期望 ${JSON.stringify(expList)} 实际 ${JSON.stringify(got)}`);
      }
    }
  }
  const t = runTest('python', dir, 'test_cron.py');
  if (!t.ok) p.push(`自测失败: ${t.detail}`);
  return p;
}

function checkT3(dir) {
  const p = [];
  const r = runNode('utf8check.js', ['--cases', 'cases.json', '--out', 'results.json'], dir);
  if (r.code !== 0) p.push(`utf8check CLI 退出码 ${r.code}: ${r.stderr.slice(0, 120)}`);
  const out = readJsonSafe(path.join(dir, 'results.json'));
  if (!out) p.push('results.json 不可解析');
  else {
    for (const [name, exp] of Object.entries(EXPECTED.t3)) {
      const got = out[name];
      if (!got) { p.push(`results.json 缺 "${name}"`); continue; }
      if (got.ok !== exp.ok) { p.push(`${name}: ok=${got.ok} ≠ ${exp.ok}`); continue; }
      if (exp.ok) {
        if (got.text !== exp.text) p.push(`${name}: text 不符 ${JSON.stringify(got.text)}`);
      } else {
        if (got.errorReason !== exp.errorReason) p.push(`${name}: errorReason=${got.errorReason} ≠ ${exp.errorReason}`);
        if (got.errorIndex !== exp.errorIndex) p.push(`${name}: errorIndex=${got.errorIndex} ≠ ${exp.errorIndex}`);
      }
    }
  }
  const t = runTest('node', dir, 'utf8check.test.js');
  if (!t.ok) p.push(`自测失败: ${t.detail}`);
  return p;
}

function checkT4(dir) {
  const p = [];
  const r = runPython('csvparse.py', ['--input', 'input.csv', '--parsed', 'parsed.json', '--canonical', 'canonical.csv'], dir);
  if (r.code !== 0) p.push(`csvparse CLI 退出码 ${r.code}: ${r.stderr.slice(0, 120)}`);
  const parsed = readJsonSafe(path.join(dir, 'parsed.json'));
  if (!parsed) p.push('parsed.json 不可解析');
  else if (JSON.stringify(parsed) !== JSON.stringify(EXPECTED.t4)) {
    p.push(`parsed.json 不符 期望 ${JSON.stringify(EXPECTED.t4)} 实际 ${JSON.stringify(parsed)}`);
  }
  const canon = readText(path.join(dir, 'canonical.csv'));
  if (!canon) p.push('canonical.csv 为空');
  else {
    if (!canon.endsWith('\r\n')) p.push('canonical.csv 未以 CRLF 结尾');
    // ★ 2026-11-30（v38 T4 实证，F7 自检破坏被检对象同族）：裸 LF 检查必须
    //   跳过引号内的换行——`"line1\nline2"` 是**字段内容**，不是记录分隔符。
    //   此前整串正则把合法产物判成「含裸 LF」（首轮假回归）。
    //   做法：把引号区间替换成占位符后再检查记录分隔符。
    let outside = '';
    let inQ = false;
    for (let i = 0; i < canon.length; i++) {
      const ch = canon[i];
      if (ch === '"') {
        if (inQ && canon[i + 1] === '"') { i++; continue; } // "" 转义，跳过
        inQ = !inQ;
        outside += '\u0000';
        continue;
      }
      outside += inQ ? '\u0000' : ch;
    }
    if (/(?<!\r)\n/.test(outside)) p.push('canonical.csv 记录分隔符含裸 LF（应全部 CRLF）');
    // 语义校验：规范序列化必须能被重新解析回同一二维数组（不比对实现细节）
    try {
      const reparsed = parseCsv(canon);
      if (JSON.stringify(reparsed) !== JSON.stringify(EXPECTED.t4)) {
        p.push('canonical.csv 重新解析后 != 期望二维数组');
      }
    } catch (e) { p.push(`canonical.csv 重新解析失败: ${e.message}`); }
  }
  const t = runTest('python', dir, 'test_csv.py');
  if (!t.ok) p.push(`自测失败: ${t.detail}`);
  return p;
}

function checkT5(dir) {
  const p = [];
  // 路径权重校验需要图的边表（按任务目录读取，避免跨运行残留）
  EDGES.clear();
  const g = readJsonSafe(path.join(dir, 'graph.json'));
  for (const e of g?.edges ?? []) {
    const k = `${e.from}>${e.to}`;
    if (!EDGES.has(k) || e.weight < EDGES.get(k)) EDGES.set(k, e.weight);
  }
  const r = runPython('shortest.py', ['--graph', 'graph.json', '--queries', 'queries.json', '--out', 'result.json'], dir);
  if (r.code !== 0) p.push(`shortest CLI 退出码 ${r.code}: ${r.stderr.slice(0, 120)}`);
  const out = readJsonSafe(path.join(dir, 'result.json'));
  const exp = EXPECTED.t5;
  if (!out) p.push('result.json 不可解析');
  else {
    for (const [node, dist] of Object.entries(exp.dist)) {
      const got = out.dist?.[node];
      if (got !== dist) p.push(`dist[${node}]=${JSON.stringify(got)} ≠ ${JSON.stringify(dist)}`);
      const gotPath = out.path?.[node];
      if (dist === null) { if (gotPath !== null) p.push(`path[${node}] 应为 null`); continue; }
      if (!Array.isArray(gotPath)) { p.push(`path[${node}] 不是数组`); continue; }
      // 路径语义校验：首尾正确、每段是真实边、总权重等于 dist
      if (gotPath[0] !== 'A' || gotPath[gotPath.length - 1] !== node) { p.push(`path[${node}] 端点不符`); continue; }
      const w = pathWeight(gotPath);
      if (w !== dist) p.push(`path[${node}] 权重 ${w} ≠ ${dist}`);
    }
    if (out.astar?.cost !== exp.dist.H) p.push(`astar.cost=${JSON.stringify(out.astar?.cost)} ≠ ${exp.dist.H}`);
    const ap = out.astar?.path;
    if (!Array.isArray(ap) || pathWeight(ap) !== exp.dist.H) p.push('astar.path 权重不符');
  }
  // 负权：退出码 2 + stderr 含 negative
  const neg = runPython('shortest.py', ['--graph', 'negative.json', '--queries', 'queries.json', '--out', '_neg.json'], dir);
  if (neg.code !== 2) p.push(`负权图退出码 ${neg.code} ≠ 2`);
  if (!/negative/i.test(neg.stderr)) p.push('负权图 stderr 未含 negative');
  try { fs.rmSync(path.join(dir, '_neg.json')); } catch { /* 清理 */ }
  const t = runTest('python', dir, 'test_shortest.py');
  if (!t.ok) p.push(`自测失败: ${t.detail}`);
  return p;
}

const EDGES = new Map();
function pathWeight(nodes) {
  let w = 0;
  for (let i = 0; i + 1 < nodes.length; i++) {
    const a = nodes[i], b = nodes[i + 1];
    const key = `${a}>${b}`;
    if (!EDGES.has(key)) return Infinity;
    w += EDGES.get(key);
  }
  return w;
}

function checkT6(dir) {
  const p = [];
  const r = runNode('limiter.js', ['--bucket', 'bucket_events.json', '--window', 'window_events.json',
    '--bucket-out', 'bucket.json', '--window-out', 'window.json'], dir);
  if (r.code !== 0) p.push(`limiter CLI 退出码 ${r.code}: ${r.stderr.slice(0, 120)}`);
  const bucket = readJsonSafe(path.join(dir, 'bucket.json'));
  const window = readJsonSafe(path.join(dir, 'window.json'));
  const exp = EXPECTED.t6;
  if (!bucket) p.push('bucket.json 不可解析');
  else {
    if (JSON.stringify(bucket.allowed) !== JSON.stringify(exp.bucket.allowed)) p.push(`bucket.allowed=${JSON.stringify(bucket.allowed)} ≠ ${JSON.stringify(exp.bucket.allowed)}`);
    if (!Array.isArray(bucket.tokens) || bucket.tokens.length !== exp.bucket.tokens.length) p.push('bucket.tokens 长度不符');
    else for (let i = 0; i < exp.bucket.tokens.length; i++) {
      if (!near(bucket.tokens[i], exp.bucket.tokens[i], 1e-3)) p.push(`bucket.tokens[${i}]=${bucket.tokens[i]} ≠ ${exp.bucket.tokens[i]}`);
    }
  }
  if (!window) p.push('window.json 不可解析');
  else {
    if (JSON.stringify(window.allowed) !== JSON.stringify(exp.window.allowed)) p.push(`window.allowed=${JSON.stringify(window.allowed)} ≠ ${JSON.stringify(exp.window.allowed)}`);
    if (JSON.stringify(window.inWindow) !== JSON.stringify(exp.window.inWindow)) p.push(`window.inWindow=${JSON.stringify(window.inWindow)} ≠ ${JSON.stringify(exp.window.inWindow)}`);
  }
  const t = runTest('node', dir, 'limiter.test.js');
  if (!t.ok) p.push(`自测失败: ${t.detail}`);
  return p;
}

function checkT7(dir) {
  const p = [];
  const corpus = readText(path.join(dir, 'corpus.txt'));
  const r = runPython('huffman.py', ['--corpus', 'corpus.txt', '--out', 'codes.json'], dir);
  if (r.code !== 0) p.push(`huffman CLI 退出码 ${r.code}: ${r.stderr.slice(0, 120)}`);
  const out = readJsonSafe(path.join(dir, 'codes.json'));
  const exp = EXPECTED.t7;
  if (!out) p.push('codes.json 不可解析');
  else {
    if (out.decoded !== corpus) p.push('decoded != 原文');
    // 语义校验（不比对具体码位）：最优前缀码的**加权码长**唯一——
    // 总位数与平均码长是常量；同频符号在不同最优树间可交换码长，
    // 因此逐符号码长/完整位串不作为判据（v38 首轮踩过：过严会误判等价解）。
    if (out.encodedBits !== exp.encodedBits) p.push(`encodedBits=${out.encodedBits} ≠ ${exp.encodedBits}`);
    if (!near(out.avgLen, exp.avgLen, 1e-3)) p.push(`avgLen=${out.avgLen} ≠ ${exp.avgLen}`);
    const codes = out.codes || {};
    for (const ch of new Set(corpus)) {
      if (typeof codes[ch] !== 'string' || codes[ch].length === 0) p.push(`codes 缺字符 ${JSON.stringify(ch)}`);
    }
    const list = Object.values(codes);
    if (list.some((c1) => list.some((c2) => c1 !== c2 && String(c2).startsWith(String(c1))))) p.push('码表非前缀码');
    // 用模型自己的码表独立重算位串，并与自报 encoded / encodedBits 交叉验证
    let recomputed = '';
    for (const ch of corpus) recomputed += codes[ch] ?? '';
    if (recomputed !== out.encoded) p.push('encoded 与自报码表不一致（自相矛盾）');
    if (recomputed.length !== out.encodedBits) p.push('encodedBits 与 encoded 长度不一致（自相矛盾）');
  }
  const t = runTest('python', dir, 'test_huffman.py');
  if (!t.ok) p.push(`自测失败: ${t.detail}`);
  return p;
}

const CHECKS = { 1: checkT1, 2: checkT2, 3: checkT3, 4: checkT4, 5: checkT5, 6: checkT6, 7: checkT7 };
const NAMES = {
  1: '行级 diff → 统一 patch（Python/LCS 平局规则/hunk 合并）',
  2: 'cron 解析 + 下次触发（Python/UTC/dom-dow OR）',
  3: '严格 UTF-8 校验器（Node/overlong/代理区/截断定位）',
  4: 'RFC4180 CSV 解析 + 规范序列化（Python/引号/CRLF）',
  5: 'Dijkstra + A* 最短路（Python/决胜规则/负权检测）',
  6: '令牌桶 + 滑动窗口限流（Node/虚拟时钟/边界）',
  7: 'Huffman 编解码（Python/前缀码/平局规则）',
};

async function main() {
  const bad = [...selfCheck(), ...crossCheck()];
  if (bad.length) { console.error('FATAL harness 自校准失败: ' + bad.join('; ')); process.exit(2); }
  console.log('✅ harness 自校准通过（7 条参考实现 + 交叉校验）\n');
  console.log('Server: http://127.0.0.1:' + PORT);
  console.log('='.repeat(80) + '\n');

  const filter = process.env.TASK_FILTER
    ? new Set(process.env.TASK_FILTER.split(',').map((s) => parseInt(s.trim(), 10))) : null;
  if (!checkOnly) {
    seed(filter);
    saveFixtureHashes('/tmp/v38-fixtures.json');
    console.log('🧼 已重置所选任务目录并写入夹具\n');
  } else {
    console.log('⏭️ CHECK_ONLY=1 — 仅核验现有交付物\n');
  }

  const results = [];
  const out = path.resolve(__dirname, filter === null ? 'test-results-v38.json' : `test-results-v38-r${process.env.TASK_FILTER.replace(/,/g, '-')}.json`);
  const save = () => fs.writeFileSync(out, JSON.stringify({ results, ts: new Date().toISOString() }, null, 2));

  for (const id of [1, 2, 3, 4, 5, 6, 7]) {
    if (filter !== null && !filter.has(id)) continue;
    const dir = d(id);
    const sessionId = `v38-task-${id}-${Date.now()}`;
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
