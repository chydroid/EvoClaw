/**
 * FuzzyMatch — 多策略模糊匹配链。
 *
 * 对标 Hermes v0.18.0 `tools/fuzzy_match.py` 的 `fuzzy_find_and_replace`：
 * LLM 生成的 old_string 经 JSON 序列化后常出现空白/转义/Unicode 漂移，
 * 精确匹配失败时按以下顺序回退：
 *
 * 1. exact               — 直接字符串比较
 * 2. line_trimmed        — 每行去首尾空白后比较
 * 3. whitespace_normalized — 多空白折叠为单空格
 * 4. indentation_flexible — 忽略缩进差异
 * 5. escape_normalized   — `\n` 字面量转真换行
 * 6. trimmed_boundary    — 仅首尾行去空白
 * 7. unicode_normalized  — 智能引号/em-dash 等 Unicode 归一化
 * 8. block_anchor        — 首尾行锚定 + 中间相似度
 * 9. context_aware       — 锚定逐行相似度（每非空行 ≥0.80，hermes 安全地板）
 *
 * 命中后：
 * - escape-drift 检测：阻止 `\'` / `\"` 序列化伪影污染文件
 * - 缩进自动调整：根据匹配区域的实际缩进平移 new_string
 * - Unicode 保留：策略 7 命中时保留文件原有 Unicode 字符
 */

/** 匹配结果 */
export interface FuzzyMatchResult {
  /** 是否成功 */
  success: boolean;
  /** 替换后的完整内容（失败时为原 content） */
  newContent: string;
  /** 匹配次数 */
  matchCount: number;
  /** 命中的策略名 */
  strategy: FuzzyStrategy | null;
  /** 错误信息 */
  error: string | null;
}

/** 9 种策略名 */
export type FuzzyStrategy =
  | "exact"
  | "line_trimmed"
  | "whitespace_normalized"
  | "indentation_flexible"
  | "escape_normalized"
  | "trimmed_boundary"
  | "unicode_normalized"
  | "block_anchor"
  | "context_aware";

/** 匹配位置 [start, end) */
export type Match = [number, number];

/** Unicode → ASCII 归一化映射 */
const UNICODE_MAP: Record<string, string> = {
  "\u201c": '"', "\u201d": '"',  // 智能双引号
  "\u2018": "'", "\u2019": "'",  // 智能单引号
  "\u2014": "--", "\u2013": "-", // em-dash / en-dash
  "\u2026": "...",                // 省略号
  "\u00a0": " ",                  // 不间断空格
};

function unicodeNormalize(text: string): string {
  let out = text;
  for (const [from, to] of Object.entries(UNICODE_MAP)) {
    out = out.split(from).join(to);
  }
  return out;
}

/** 行首空白 */
function leadingWhitespace(line: string): string {
  const m = line.match(/^[ \t]*/);
  return m ? m[0] : "";
}

/** 公共缩进量（空格数，tab 算 4） */
function commonIndent(lines: string[]): number {
  let min = Infinity;
  for (const line of lines) {
    if (line.trim() === "") continue;
    const ws = leadingWhitespace(line);
    let n = 0;
    for (const ch of ws) n += ch === "\t" ? 4 : 1;
    if (n < min) min = n;
  }
  return min === Infinity ? 0 : min;
}

/** 缩进平移：将 new_string 的缩进对齐到 targetIndent */
function reindent(text: string, targetIndent: string): string {
  const lines = text.split("\n");
  const srcIndent = commonIndent(lines.filter(l => l.trim() !== ""));
  if (srcIndent === 0 && !targetIndent) return text;
  return lines
    .map((line) => {
      if (line.trim() === "") return "";
      let consumed = 0;
      let stripped = "";
      for (const ch of line) {
        if (consumed >= srcIndent) { stripped = line.slice(consumed); break; }
        const step = ch === "\t" ? 4 : 1;
        if (consumed + step > srcIndent) { stripped = line.slice(consumed); break; }
        consumed += step;
        stripped = line.slice(consumed);
      }
      return targetIndent + stripped;
    })
    .join("\n");
}

// ── 9 策略实现 ────────────────────────────────────────────

/** 1. exact — 直接字符串比较 */
function strategyExact(content: string, oldStr: string): Match[] {
  const matches: Match[] = [];
  if (!oldStr) return matches;
  let from = 0;
  while (true) {
    const idx = content.indexOf(oldStr, from);
    if (idx === -1) break;
    matches.push([idx, idx + oldStr.length]);
    // 推进到匹配末尾，避免重叠匹配（与 Python fuzzy_match.py 一致）
    from = idx + oldStr.length;
  }
  return matches;
}

/** 2. line_trimmed — 每行去首尾空白后比较 */
function strategyLineTrimmed(content: string, oldStr: string): Match[] {
  return findViaLineNormalization(content, oldStr, (line) => line.trim());
}

/** 3. whitespace_normalized — 多空白折叠为单空格 */
function strategyWhitespaceNormalized(content: string, oldStr: string): Match[] {
  const norm = (s: string) => s.replace(/\s+/g, " ");
  return findViaLineNormalization(content, oldStr, norm);
}

/** 4. indentation_flexible — 忽略缩进差异 */
function strategyIndentationFlexible(content: string, oldStr: string): Match[] {
  const norm = (s: string) => s.replace(/^[ \t]+/, "");
  return findViaLineNormalization(content, oldStr, norm);
}

/** 5. escape_normalized — `\n` 字面量转真换行 */
function strategyEscapeNormalized(content: string, oldStr: string): Match[] {
  if (!oldStr.includes("\\n") && !oldStr.includes("\\t")) return [];
  const unescaped = oldStr
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'");
  return strategyExact(content, unescaped);
}

/** 6. trimmed_boundary — 仅首尾行去空白 */
function strategyTrimmedBoundary(content: string, oldStr: string): Match[] {
  const oldLines = oldStr.split("\n");
  if (oldLines.length <= 1) return [];
  const firstTrimmed = oldLines[0].trim();
  const lastTrimmed = oldLines[oldLines.length - 1].trim();
  const middle = oldLines.slice(1, -1).join("\n");

  const lines = content.split("\n");
  const matches: Match[] = [];
  let charIdx = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === firstTrimmed) {
      // 寻找结束行
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim() === lastTrimmed) {
          // 检查中间内容是否匹配（行级相似度 > 0.7）
          const middleLines = lines.slice(i + 1, j);
          if (middle && middleLines.length > 0) {
            const actual = middleLines.join("\n");
            const sim = similarity(middle, actual);
            if (sim < 0.7) continue;
          }
          const start = charIdx;
          const end = charIdx + lines.slice(i, j + 1).join("\n").length;
          matches.push([start, end]);
          break;
        }
      }
    }
    charIdx += lines[i].length + 1;
  }
  return matches;
}

/** 7. unicode_normalized — 智能引号/em-dash 等 Unicode 归一化 */
function strategyUnicodeNormalized(content: string, oldStr: string): Match[] {
  const normContent = unicodeNormalize(content);
  const normOld = unicodeNormalize(oldStr);
  if (normContent === content && normOld === oldStr) return [];
  // ★ R29（对齐 hermes _strategy_unicode_normalized）：归一化可能**变长**
  //   （em-dash→"--"、省略号→"..."），旧 findViaStringMatch 在长度变化时直接
  //   放弃 → 策略 7 对含 em-dash/省略号的文件整体失效。现按 hermes
  //   _build_orig_to_norm_map 建位置映射，把归一化空间的命中映射回原文区间；
  //   并补 hermes 的 line_trimmed 回退（exact 不中时按行去空白再试）。
  const normMatches =
    strategyExact(normContent, normOld).length > 0
      ? strategyExact(normContent, normOld)
      : strategyLineTrimmed(normContent, normOld);
  if (normMatches.length === 0) return [];
  return mapNormSpansToOrig(content, normMatches);
}

/**
 * 原文索引 → 归一化索引映射（长度 len(content)+1，末位哨兵）。
 * 对标 hermes `_build_orig_to_norm_map`：单字符可展开成多字符。
 */
function buildOrigToNormMap(original: string): number[] {
  const result: number[] = [];
  let normPos = 0;
  for (const ch of original) {
    result.push(normPos);
    const repl = UNICODE_MAP[ch];
    normPos += repl !== undefined ? repl.length : ch.length;
  }
  result.push(normPos);
  return result;
}

/** 归一化空间命中区间 → 原文区间（对标 hermes _map_positions_norm_to_orig） */
function mapNormSpansToOrig(original: string, normMatches: Match[]): Match[] {
  const origToNorm = buildOrigToNormMap(original);
  const normToOrigStart = new Map<number, number>();
  for (let origPos = 0; origPos < origToNorm.length - 1; origPos++) {
    const n = origToNorm[origPos];
    if (!normToOrigStart.has(n)) normToOrigStart.set(n, origPos);
  }
  const results: Match[] = [];
  for (const [normStart, normEnd] of normMatches) {
    const origStart = normToOrigStart.get(normStart);
    if (origStart === undefined) continue;
    let origEnd = origStart;
    while (origEnd < origToNorm.length - 1 && origToNorm[origEnd] < normEnd) origEnd++;
    results.push([origStart, origEnd]);
  }
  return results;
}

/** 8. block_anchor — 首尾行锚定 + 中间相似度 */
function strategyBlockAnchor(content: string, oldStr: string): Match[] {
  // ★ R29（对齐 hermes _strategy_block_anchor）：
  //   - 锚行在**归一化**空间比较（em-dash 等漂移不破坏锚定），区间仍按原文行计算；
  //   - 候选唯一时阈值 0.50，多候选 0.70（hermes 注释：0.10/0.30 曾匹配无关块，
  //     这是安全地板）；旧实现固定 0.6 且只取首个尾锚，漏配/误配两头都占。
  const oldLines = unicodeNormalize(oldStr).split("\n");
  if (oldLines.length < 2) return [];
  const firstLine = oldLines[0].trim();
  const lastLine = oldLines[oldLines.length - 1].trim();
  const n = oldLines.length;

  const lines = content.split("\n");
  const normLines = unicodeNormalize(content).split("\n");
  const candidates: number[] = [];
  for (let i = 0; i + n <= normLines.length; i++) {
    if (normLines[i].trim() === firstLine && normLines[i + n - 1].trim() === lastLine) {
      candidates.push(i);
    }
  }
  const threshold = candidates.length === 1 ? 0.5 : 0.7;
  const patternMiddle = oldLines.slice(1, -1).join("\n");

  const matches: Match[] = [];
  let charIdx = 0;
  const offsets: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    offsets.push(charIdx);
    charIdx += lines[i].length + 1;
  }
  for (const i of candidates) {
    if (n > 2) {
      const contentMiddle = normLines.slice(i + 1, i + n - 1).join("\n");
      if (similarity(contentMiddle, patternMiddle) < threshold) continue;
    }
    const block = lines.slice(i, i + n).join("\n");
    matches.push([offsets[i], offsets[i] + block.length]);
  }
  return matches;
}

/**
 * 9. context_aware — 锚定逐行相似度（最后手段）。
 * ★ R29（对齐 hermes _strategy_context_aware 安全地板）：旧实现「50% 的行
 *   相似度 ≥0.5 即接受」会把**无关块**当成匹配（实证：search `function baz() {}`
 *   命中 `function foo() {}`，LCS≈0.82）——静默改错位置比匹配失败更危险。
 *   hermes 判据：首/尾锚行 ≥0.80，且**每个非空行** ≥0.80（空行豁免）。
 */
function strategyContextAware(content: string, oldStr: string): Match[] {
  const oldLines = oldStr.split("\n");
  const lines = content.split("\n");
  const n = oldLines.length;
  if (n > lines.length) return [];
  const firstPat = oldLines[0].trim();
  const lastPat = oldLines[n - 1].trim();

  const matches: Match[] = [];
  let charIdx = 0;
  for (let i = 0; i <= lines.length - n; i++) {
    const block = lines.slice(i, i + n);
    if (
      similarity(firstPat, block[0].trim()) >= 0.8 &&
      similarity(lastPat, block[n - 1].trim()) >= 0.8 &&
      oldLines.every((p, k) => !p.trim() || similarity(p.trim(), block[k].trim()) >= 0.8)
    ) {
      const joined = block.join("\n");
      matches.push([charIdx, charIdx + joined.length]);
    }
    charIdx += lines[i].length + 1;
  }
  return matches;
}

// ── 工具函数 ──────────────────────────────────────────────

/** 行级归一化匹配 */
function findViaLineNormalization(
  content: string,
  oldStr: string,
  normalize: (s: string) => string,
): Match[] {
  const contentLines = content.split("\n");
  const oldLines = oldStr.split("\n");
  if (oldLines.length === 0 || oldLines.length > contentLines.length) return [];

  const normOldLines = oldLines.map(normalize);
  const matches: Match[] = [];
  let charIdx = 0;

  for (let i = 0; i <= contentLines.length - oldLines.length; i++) {
    let allMatch = true;
    for (let k = 0; k < oldLines.length; k++) {
      if (normalize(contentLines[i + k]) !== normOldLines[k]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      const block = contentLines.slice(i, i + oldLines.length).join("\n");
      matches.push([charIdx, charIdx + block.length]);
    }
    charIdx += contentLines[i].length + 1;
  }
  return matches;
}

/** SequenceMatcher 风格的相似度（0-1） */
function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (!a || !b) return 0;
  // 简化 LCS 比率
  const m = a.length;
  const n = b.length;
  if (m === 0 || n === 0) return 0;
  const dp: number[] = new Array(n + 1).fill(0);
  for (let i = 1; i <= m; i++) {
    let prev = 0;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prev + 1;
      } else {
        dp[j] = Math.max(dp[j], dp[j - 1]);
      }
      prev = tmp;
    }
  }
  return (2 * dp[n]) / (m + n);
}

/** escape-drift 检测 */
function detectEscapeDrift(
  content: string,
  matches: Match[],
  oldStr: string,
  newStr: string,
): string | null {
  if (!newStr.includes("\\'") && !newStr.includes('\\"')) return null;
  const matchedRegions = matches.map(([s, e]) => content.slice(s, e)).join("");
  for (const suspect of ["\\'", '\\"'] as const) {
    if (newStr.includes(suspect) && oldStr.includes(suspect) && !matchedRegions.includes(suspect)) {
      const plain = suspect[1];
      return (
        `Escape-drift detected: old_string 和 new_string 都包含字面序列 ${JSON.stringify(suspect)}，` +
        `但文件匹配区域不包含该序列。这通常是工具调用序列化时为 ${JSON.stringify(plain)} 添加了多余反斜杠。` +
        `请重新读取文件后传入不含反斜杠转义的 old_string/new_string。`
      );
    }
  }
  return null;
}

/** 应用替换 */
function applyReplacements(
  content: string,
  matches: Match[],
  newStr: string,
  keepIndent: boolean,
): string {
  if (matches.length === 0) return content;
  const parts: string[] = [];
  let last = 0;
  for (const [start, end] of matches) {
    parts.push(content.slice(last, start));
    if (keepIndent) {
      // 提取匹配区域的实际缩进
      const matched = content.slice(start, end);
      const firstLine = matched.split("\n")[0];
      const indent = leadingWhitespace(firstLine);
      parts.push(reindent(newStr, indent));
    } else {
      parts.push(newStr);
    }
    last = end;
  }
  parts.push(content.slice(last));
  return parts.join("");
}

/** Unicode 保留：对策略 7 命中时，将 new_string 中被归一化的字符还原为文件中的原字符 */
function preserveUnicodeInReplacement(
  content: string,
  matches: Match[],
  oldStr: string,
  newStr: string,
): string {
  if (matches.length === 0) return newStr;
  const [start, end] = matches[0];
  const matchedRegion = content.slice(start, end);
  // 仅在 new_string 中保留 ASCII 等价的部分；其他部分使用文件原字符
  // 简化：若 new_string 与 old_string 仅在 ASCII 部分不同，保留 Unicode 区域
  let result = newStr;
  for (const [unicode, ascii] of Object.entries(UNICODE_MAP)) {
    if (matchedRegion.includes(unicode) && newStr.includes(ascii)) {
      // new_string 中的 ASCII 等价字符替换为文件的 Unicode 字符（仅在 old_string 也含 ASCII 等价字符的位置）
      result = result.split(ascii).join(unicode);
    }
  }
  return result;
}

/**
 * 把匹配位置渲染成 `L<行号>: <片段>` 行（对标 hermes `_format_match_locations`）。
 *
 * 为什么需要：只说「找到 N 处匹配」模型不知道该加哪段上下文，只能重读整个文件
 * 再猜一次（历史 file_write 失败里这一类共 15 次，全部靠重试收敛）。
 * 给出具体行号与片段后，模型可以直接把相邻行加进 old_string。
 */
export function formatMatchLocations(content: string, matches: Match[], cap = 5): string {
  const rows: string[] = [];
  for (const [start] of matches.slice(0, cap)) {
    const lineNo = content.slice(0, start).split("\n").length;
    const lineStart = content.lastIndexOf("\n", start - 1) + 1;
    const lineEndIdx = content.indexOf("\n", lineStart);
    const lineEnd = lineEndIdx === -1 ? content.length : lineEndIdx;
    let snippet = content.slice(lineStart, lineEnd).trim();
    if (snippet.length > 80) snippet = snippet.slice(0, 77) + "...";
    rows.push(`  L${lineNo}: ${snippet}`);
  }
  const extra = matches.length - cap;
  if (extra > 0) rows.push(`  ... and ${extra} more`);
  return rows.join("\n");
}

// ── 主入口 ────────────────────────────────────────────────

/**
 * 多策略模糊查找并替换。
 *
 * @param content 原始文件内容
 * @param oldString 要查找的文本
 * @param newString 替换文本
 * @param replaceAll 是否替换所有匹配（默认 false，要求唯一匹配）
 */
export function fuzzyFindAndReplace(
  content: string,
  oldString: string,
  newString: string,
  replaceAll = false,
): FuzzyMatchResult {
  if (!oldString) {
    return { success: false, newContent: content, matchCount: 0, strategy: null, error: "old_string 不能为空" };
  }
  if (oldString === newString) {
    return { success: false, newContent: content, matchCount: 0, strategy: null, error: "old_string 和 new_string 相同" };
  }

  const strategies: Array<{ name: FuzzyStrategy; fn: (c: string, o: string) => Match[] }> = [
    { name: "exact", fn: strategyExact },
    { name: "line_trimmed", fn: strategyLineTrimmed },
    { name: "whitespace_normalized", fn: strategyWhitespaceNormalized },
    { name: "indentation_flexible", fn: strategyIndentationFlexible },
    { name: "escape_normalized", fn: strategyEscapeNormalized },
    { name: "trimmed_boundary", fn: strategyTrimmedBoundary },
    { name: "unicode_normalized", fn: strategyUnicodeNormalized },
    { name: "block_anchor", fn: strategyBlockAnchor },
    { name: "context_aware", fn: strategyContextAware },
  ];

  for (const { name, fn } of strategies) {
    const matches = fn(content, oldString);
    if (matches.length === 0) continue;

    if (matches.length > 1 && !replaceAll) {
      return {
        success: false,
        newContent: content,
        matchCount: 0,
        strategy: null,
        error:
          `找到 ${matches.length} 处匹配。请提供更多上下文使其唯一，或使用 replace_all=true。\n` +
          `匹配位置：\n${formatMatchLocations(content, matches)}`,
      };
    }

    // escape-drift 检测（非 exact 策略时）
    if (name !== "exact") {
      const driftErr = detectEscapeDrift(content, matches, oldString, newString);
      if (driftErr) {
        return { success: false, newContent: content, matchCount: 0, strategy: null, error: driftErr };
      }
    }

    // 应用替换（非 exact 策略时进行缩进对齐）
    let effectiveNew = newString;
    if (name === "unicode_normalized") {
      effectiveNew = preserveUnicodeInReplacement(content, matches, oldString, newString);
    }
    const newContent = applyReplacements(content, matches, effectiveNew, name !== "exact");

    return {
      success: true,
      newContent,
      matchCount: matches.length,
      strategy: name,
      error: null,
    };
  }

  return {
    success: false,
    newContent: content,
    matchCount: 0,
    strategy: null,
    error: "未能在文件中找到 old_string 的匹配（所有 9 种策略均失败）",
  };
}

/**
 * 该编辑是否**已经落盘**（重发的同一编辑 → 成功形状的空操作）。
 *
 * 对标 hermes `tools/fuzzy_match.py:is_already_applied`。保守判据：
 * - new_string 非平凡（去空白后 >= 8 字符），否则太容易在文件里偶然命中；
 * - new_string 必须**逐字**出现在当前内容中；
 * - old_string 已经不在内容中（说明替换确实发生了），或 old/new 相同。
 *
 * 为什么需要：生产中最常见的 patch 失败是「上一次编辑其实已经成功，模型没看懂
 * 结果又发了一遍」。此时报「找不到 old_string」会把模型推去重读文件、重发、
 * 甚至整文件重写，白烧好几轮。返回成功形状的空操作让它直接继续。
 */
export function isAlreadyApplied(content: string, oldString: string, newString: string): boolean {
  if (!newString || newString.trim().length < 8) return false;
  if (!content.includes(newString)) return false;
  return oldString === newString || !content.includes(oldString);
}

/** 仅查找（不替换），返回所有匹配位置 */
export function fuzzyFind(content: string, oldString: string): { matches: Match[]; strategy: FuzzyStrategy | null } {
  const strategies: Array<{ name: FuzzyStrategy; fn: (c: string, o: string) => Match[] }> = [
    { name: "exact", fn: strategyExact },
    { name: "line_trimmed", fn: strategyLineTrimmed },
    { name: "whitespace_normalized", fn: strategyWhitespaceNormalized },
    { name: "indentation_flexible", fn: strategyIndentationFlexible },
    { name: "escape_normalized", fn: strategyEscapeNormalized },
    { name: "trimmed_boundary", fn: strategyTrimmedBoundary },
    { name: "unicode_normalized", fn: strategyUnicodeNormalized },
    { name: "block_anchor", fn: strategyBlockAnchor },
    { name: "context_aware", fn: strategyContextAware },
  ];
  for (const { name, fn } of strategies) {
    const matches = fn(content, oldString);
    if (matches.length > 0) return { matches, strategy: name };
  }
  return { matches: [], strategy: null };
}
