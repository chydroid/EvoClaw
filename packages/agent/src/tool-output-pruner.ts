/**
 * ToolOutputPruner — 工具输出 3-pass 裁剪器
 *
 * 借鉴 hermes-agent agent/context_compressor.py _prune_old_tool_results（3-pass pruning）：
 *
 * Pass 1: 去重（dedup）
 *   - 对所有工具输出计算 MD5 哈希
 *   - 反向遍历（从最新到最旧）
 *   - 保留每个哈希的最新一份，旧重复替换为占位符
 *   - 这保证了最新上下文优先
 *
 * Pass 2: 信息摘要（informative summary）
 *   - 对超过阈值的工具输出应用工具特定的摘要
 *   - 18+ 工具特定的摘要模式（shell、web_search、web_fetch、email、json 等）
 *   - 保留关键信息，去除冗余
 *
 * Pass 3: 参数 JSON 截断（args truncation）
 *   - 对 tool_calls 中的 args JSON 字段进行截断
 *   - 保持 JSON 有效性（不破坏结构）
 *   - 保留前 N 个字符 + 尾部闭合括号
 *
 * 这三 pass 的顺序很重要：
 *   - 先去重避免对重复内容做无用摘要
 *   - 再摘要减少后续截断的工作量
 *   - 最后截断 args 防止 tool_call 参数膨胀
 */

import { createHash } from "crypto";

// ── 类型 ────────────────────────────────────────────────────────────────────

export interface ToolMessage {
  role: string;
  content: string | unknown[] | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: string;
    function: {
      name: string;
      arguments: string;
    };
  }>;
  name?: string;
}

export interface PruningStats {
  deduplicated: number;
  summarized: number;
  argsTruncated: number;
  originalChars: number;
  prunedChars: number;
  /**
   * ★ R15（hermes #101889 no-op lockout 诊断）：本轮**有**可裁剪产出但被
   * minReclaimChars 门挡下（返回输入原对象 + 零 stats）——调用方据此按会话
   * 去重发「回收量不足门槛」警告（上下文可能继续膨胀直到过门/压缩接管）。
   */
  belowGate?: boolean;
}

/**
 * 归档回调：摘要前把原文落盘，返回可读路径（失败返回 null）。
 * 由调用方注入（pruner 本身不依赖文件系统，保持纯逻辑可测）。
 */
export type PruneArchive = (content: string, toolName: string) => string | null;

export interface PruneOptions {
  archive?: PruneArchive;
  /**
   * ★ R15（hermes context_compressor_prune._keep_running_turn）：当前运行轮
   * （in-progress turn）的 user 行在 messages 中的下标；该下标起的一切消息
   * 受保护，不被 3-pass 裁剪/摘要/stub。
   *
   * 此前保护只有 keepRecentN 纯计数尾部：中断恢复的会话里，上一轮遗留的
   * 「未消化」工具结果（模型尚未基于它们做过推理）可能落在计数尾部之外，
   * 被 stub 后 P0-5 写回使其**永久**驻留 history → 模型重跑或盲答。
   *
   * hermes fail-closed 语义（_keep_running_turn 返回 None 的分支）：
   * 该下标不是 user 行（越界/无 user 行）→ **整轮跳过**，不退回计数尾部。
   * EvoClaw 调用方传 -1 表示「本 messages 无运行轮」（纯 history 裁剪场景）
   * → 回退 keepRecentN 计数保护。
   *
   * 边界对齐（hermes _align_boundary_backward）：保护尾部**不得劈开一个
   * assistant 步骤的并行 tool 结果组**——turnStart 落在连续 tool 行中间时，
   * 向前对齐到该组前的非 tool 行（该 assistant 步骤的 tool_calls 行），
   * 整组同进同出。
   */
  turnStart?: number;
  /**
   * ★ R15（hermes proactive_prune_min_reclaim / _COLD_CACHE_MIN_RECLAIM_TOKENS 简化对位）：
   * 本次裁剪省下的字符数低于此门时**不产出改动**（返回原 messages + 零 stats，
   * 调用方据此跳过写回与请求体改写）——省 300 字符也击穿前缀缓存毫无意义，
   * 缓存击穿应保持偶发（P0-7 纯追加布局下每次 commit 是唯一合法改写点）。
   * 0/未设置 = 关闭（保持旧行为）。调用方按冷/热缓存选门（hermes 同参数）：
   *   - 冷缓存（空闲 ≥5min 恢复，provider 前缀已过期）：16K tokens ≈ 64_000 chars
   *   - 热缓存：4K tokens ≈ 16_000 chars
   * 门控只抑制**本轮**产出：被挡的轮次对未裁剪内容重裁剪产生相同结果
   * （P0-5 字节稳定不变量不受影响；回收量随内容单调增长，过门即一次性提交）。
   */
  minReclaimChars?: number;
}

export interface ToolOutputPrunerConfig {
  /** 启用 Pass 1 去重 */
  enableDedup: boolean;
  /** 启用 Pass 2 摘要 */
  enableSummary: boolean;
  /** 启用 Pass 3 args 截断 */
  enableArgsTruncation: boolean;
  /** 工具输出触发摘要的字符阈值 */
  summaryThreshold: number;
  /** args JSON 截断的字符阈值 */
  argsTruncationThreshold: number;
  /** args 截断后保留的头部字符数 */
  argsTruncationHead: number;
  /** 保留最近 N 条工具消息不裁剪 */
  keepRecentN: number;
}

export const DEFAULT_PRUNER_CONFIG: ToolOutputPrunerConfig = {
  enableDedup: true,
  enableSummary: true,
  enableArgsTruncation: true,
  summaryThreshold: 2000,
  argsTruncationThreshold: 500,
  argsTruncationHead: 300,
  keepRecentN: 3,
};

// ── 保护边界计算（★ R15，hermes context_compressor_prune）────────────────

/**
 * hermes `_align_boundary_backward`：保护尾边界落在**并行 tool 结果组**的
 * 中间时（边界行是 tool 行），向前对齐到该组父步骤——组的最后一个非 tool
 * 行若为带 tool_calls 的 assistant，边界移到该 assistant 之前（整组同进
 * 同出，不劈开一个并行步骤的结果）；否则保持原边界。
 */
export function alignProtectionBoundary(messages: ToolMessage[], boundaryIdx: number): number {
  if (boundaryIdx <= 0 || boundaryIdx >= messages.length) return boundaryIdx;
  if (messages[boundaryIdx].role !== "tool") return boundaryIdx;
  // 向前找 tool 连续段的上一行
  let check = -1;
  for (let i = boundaryIdx - 1; i >= 0; i--) {
    if (messages[i].role !== "tool") {
      check = i;
      break;
    }
  }
  if (check >= 0) {
    const row = messages[check];
    if (row.role === "assistant" && Array.isArray(row.tool_calls) && row.tool_calls.length > 0) {
      return check; // 保护边界前移到父 assistant 步骤
    }
  }
  return boundaryIdx;
}

/**
 * 计算受保护的行起点（protectFrom）：
 * - 计数尾：最新 keepRecentN 条 tool 行起点（比 hermes 的「最新 N 行」更保守，
 *   保留既有语义），经 alignProtectionBoundary 不劈并行批次；
 * - ★ R15 运行轮保护（hermes _keep_running_turn）：turnStart（本 messages 的
 *   user 行下标；-1/undefined = 无运行轮）有效时，protectFrom = min(两来源)——
 *   运行轮及其之后的 tool 行一律不裁剪（模型尚未消化的调用不能被 stub）。
 *
 * @returns protectFrom 行下标；或 skippedReason（fail-closed：turnStart 指向
 *   非 user 行——无法确定运行轮起点，整轮跳过，不退回计数尾——hermes
 *   `prune:running_turn_unknown` 同语义）。
 */
function computeProtection(
  messages: ToolMessage[],
  keepRecentN: number,
  turnStart?: number,
): { protectFrom: number; skippedReason?: "running_turn_unknown" } {
  let protectFrom = 0;
  if (turnStart !== undefined && turnStart >= 0) {
    const row = messages[turnStart];
    if (!row || row.role !== "user") {
      return { protectFrom: 0, skippedReason: "running_turn_unknown" };
    }
  }
  // 计数尾：tool 行升序下标，最新 keepRecentN 条的起点
  // （keepRecentN<=0 = 计数尾不保护任何行；tool 行不足 N 条 = 全保护）
  let countTailFrom = 0;
  if (keepRecentN > 0) {
    const toolIndices: number[] = [];
    for (let i = 0; i < messages.length; i++) {
      if (messages[i].role === "tool") toolIndices.push(i);
    }
    if (toolIndices.length > keepRecentN) {
      countTailFrom = alignProtectionBoundary(messages, toolIndices[toolIndices.length - keepRecentN]);
    }
  } else if (keepRecentN === 0) {
    countTailFrom = messages.length;
  }
  protectFrom = countTailFrom;
  if (turnStart !== undefined && turnStart >= 0) {
    // user 行不是 tool 行，align 为恒等；直接取 min（运行轮保护优先）
    protectFrom = Math.min(protectFrom, turnStart);
  }
  return { protectFrom };
}

// ── Pass 1: 去重 ────────────────────────────────────────────────────────────

/**
 * 计算 MD5 哈希。
 */
function md5Hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Pass 1: 工具输出去重。
 *
 * 借鉴 hermes-agent _prune_old_tool_results Pass 1：
 *   - 反向遍历（从最新到最旧）
 *   - 用 Set 跟踪已见哈希
 *   - 重复的旧消息替换为占位符
 *
 * 保护下界（行下标）：≥ protectFrom 的行（运行轮 + 计数尾）不被占位符
 * 替换——hermes pass 1 是 tail-agnostic 的（去重无损，最新一份始终全文），
 * 但 EvoClaw 的占位符替换会写回 history（P0-5），运行轮里的重复调用
 * 占位后模型看不到结果 → 重跑。故 EvoClaw 比 hermes 更保守：受保护行
 * 不做占位替换（其哈希仍登记，供更早的重复项识别）。
 *
 * @param messages 消息列表
 * @param protectFrom 受保护行起点（行下标）
 * @returns 去重后的消息列表 + 去重计数
 */
function dedupToolOutputs(
  messages: ToolMessage[],
  protectFrom: number,
): { messages: ToolMessage[]; deduplicated: number } {
  const seenHashes = new Set<string>();
  let deduplicated = 0;

  // 反向遍历：从最新到最旧
  const result = [...messages];
  const toolIndices: number[] = [];
  for (let i = result.length - 1; i >= 0; i--) {
    if (result[i].role === "tool" && typeof result[i].content === "string") {
      toolIndices.push(i);
    }
  }

  for (const idx of toolIndices) {
    const content = result[idx].content as string;
    const protectedRow = idx >= protectFrom;
    if (protectedRow) {
      // 仍要记录哈希，避免更早的重复项误判（保护行自身不被替换）
      seenHashes.add(md5Hash(content));
      continue;
    }

    // 幂等守卫（Hermes）：带「头尾截断 + spill 全文路径」标记的结果是
    // 模型重读全文的唯一入口（file_read/code_search full_output_path），
    // 不能被去重占位符替换——否则丢失重读通道。
    if (content.includes('"full_output_path"')) {
      seenHashes.add(md5Hash(content));
      continue;
    }
    const hash = md5Hash(content);

    if (seenHashes.has(hash)) {
      // 重复，替换为占位符
      result[idx] = {
        ...result[idx],
        content: `[duplicate tool output removed — ${content.length} chars]`,
      };
      deduplicated++;
    } else {
      seenHashes.add(hash);
    }
  }

  return { messages: result, deduplicated };
}

// ── Pass 2: 信息摘要 ────────────────────────────────────────────────────────

/**
 * Pass 2: 对超长工具输出应用工具特定摘要。
 *
 * 借鉴 hermes-agent _prune_old_tool_results Pass 2：
 *   - 18+ 工具特定的摘要模式
 *   - 保留关键信息，去除冗余
 *
 * EvoClaw 已有 summarizeToolResult（text-processor.ts），这里做轻量级分发。
 */
function summarizeToolOutput(
  toolName: string,
  content: string,
  threshold: number,
): string {
  if (!content || content.length < threshold) return content;

  // 根据工具名称选择摘要策略
  const name = toolName.toLowerCase();

  // shell/exec 类：保留首尾行
  if (name.includes("shell") || name.includes("exec") || name.includes("bash") || name.includes("terminal")) {
    return summarizeShellOutput(content);
  }

  // web_search 类：提取结构化结果
  if (name.includes("search")) {
    return summarizeSearchOutput(content);
  }

  // web_fetch/browser 类：保留首尾段落
  if (name.includes("fetch") || name.includes("browser") || name.includes("scrape")) {
    return summarizeWebOutput(content);
  }

  // email 类：保留邮件头
  if (name.includes("email") || name.includes("mail")) {
    return summarizeEmailOutput(content);
  }

  // file read 类：保留首尾
  if (name.includes("read") || name.includes("file") || name.includes("cat")) {
    return summarizeFileOutput(content);
  }

  // list/glob 类：压缩重复模式
  if (name.includes("list") || name.includes("glob") || name.includes("find")) {
    return summarizeListOutput(content);
  }

  // 默认：智能截断
  return summarizeDefault(content);
}

function summarizeShellOutput(content: string): string {
  const maxLen = 4000;
  if (content.length <= maxLen) return content;
  // ★ 2026-11-22（hermes 对齐 R12）：exec 结果是 JSON.stringify 后的**单行**
  //   文本，按行切分只有 1 行，旧实现会把整条结果压成 300 字符——退出码、
  //   error、失败摘要全部丢失。结构化结果只压缩 output 字段（头 40%/尾 60%），
  //   其余字段（exitCode/stderr/error/command/cwd）原样保留。
  try {
    const parsed: unknown = JSON.parse(content);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const output = rec.output;
      if (typeof output === "string" && output.length > 200) {
        const skeleton = JSON.stringify({ ...rec, output: "" }).length;
        const budget = Math.max(600, maxLen - skeleton - 800);
        if (output.length <= budget) return content;
        const headLen = Math.floor(budget * 0.4);
        const tailLen = budget - headLen;
        return JSON.stringify({
          ...rec,
          output:
            output.slice(0, headLen) +
            `\n...[${output.length - budget} chars omitted]...\n` +
            output.slice(-tailLen),
          output_original_length: output.length,
          _pruned: true,
        });
      }
    }
  } catch {
    // 非 JSON 输出，走文本路径
  }
  const lines = content.split("\n");
  if (lines.length <= 30) {
    return lines.map((l) => l.length > 300 ? l.slice(0, 300) + "...[truncated]" : l).join("\n").slice(0, maxLen);
  }
  const head = lines.slice(0, 15);
  const tail = lines.slice(-10);
  const middleCount = lines.length - 25;
  return [...head, `  ... [${middleCount} lines omitted] ...`, ...tail].join("\n").slice(0, maxLen);
}

function summarizeSearchOutput(content: string): string {
  const maxLen = 3000;
  try {
    const parsed = JSON.parse(content);
    if (Array.isArray(parsed)) {
      const summarized = parsed.slice(0, 5).map((item: Record<string, unknown>, i: number) => {
        const title = String(item.title || item.name || `Result ${i + 1}`);
        const snippet = String(item.snippet || item.content || "").slice(0, 150);
        const url = String(item.url || item.link || "");
        return `${i + 1}. ${title}\n   ${snippet}${url ? `\n   ${url}` : ""}`;
      });
      const more = parsed.length > 5 ? `\n\n... [${parsed.length - 5} more results]` : "";
      return (summarized.join("\n\n") + more).slice(0, maxLen);
    }
  } catch {
    // 非 JSON
  }
  return content.slice(0, maxLen) + "\n... [truncated]";
}

function summarizeWebOutput(content: string): string {
  const maxLen = 4000;
  if (content.length <= maxLen) return content;
  const head = content.slice(0, Math.floor(maxLen * 0.6));
  const tail = content.slice(-Math.floor(maxLen * 0.3));
  return `${head}\n\n... [content truncated ${content.length - maxLen} chars] ...\n\n${tail}`;
}

function summarizeEmailOutput(content: string): string {
  const maxLen = 3000;
  try {
    const parsed = JSON.parse(content);
    if (Array.isArray(parsed)) {
      const summarized = parsed.slice(0, 5).map((email: Record<string, unknown>, i: number) => {
        const subject = String(email.subject || "(no subject)");
        const from = String(email.from || "");
        const date = String(email.date || "");
        const body = String(email.body || "").slice(0, 100);
        return `${i + 1}. [${date}] ${from}: ${subject}\n   ${body}${body.length >= 100 ? "..." : ""}`;
      });
      return summarized.join("\n\n").slice(0, maxLen);
    }
  } catch {
    // 非 JSON
  }
  return content.slice(0, maxLen) + "\n... [truncated]";
}

function summarizeFileOutput(content: string): string {
  const maxLen = 4000;
  if (content.length <= maxLen) return content;
  const lines = content.split("\n");
  if (lines.length <= 40) {
    return content.slice(0, maxLen) + "\n... [truncated]";
  }
  const head = lines.slice(0, 20);
  const tail = lines.slice(-10);
  const middleCount = lines.length - 30;
  return [...head, `  ... [${middleCount} lines omitted] ...`, ...tail].join("\n").slice(0, maxLen);
}

function summarizeListOutput(content: string): string {
  const maxLen = 3000;
  if (content.length <= maxLen) return content;
  const lines = content.split("\n");
  if (lines.length <= 50) return content.slice(0, maxLen);
  // 保留首尾 + 采样中间
  const head = lines.slice(0, 20);
  const tail = lines.slice(-10);
  const middleCount = lines.length - 30;
  return [...head, `  ... [${middleCount} entries omitted] ...`, ...tail].join("\n").slice(0, maxLen);
}

function summarizeDefault(content: string): string {
  const maxLen = 4000;
  if (content.length <= maxLen) return content;
  const head = content.slice(0, Math.floor(maxLen * 0.7));
  const tail = content.slice(-Math.floor(maxLen * 0.2));
  return `${head}\n\n... [truncated ${content.length - maxLen} chars] ...\n\n${tail}`;
}

/**
 * 应用 Pass 2 摘要到所有工具消息。
 */
function applySummaryPass(
  messages: ToolMessage[],
  config: ToolOutputPrunerConfig,
  archive?: PruneArchive,
  protectFrom = 0,
): { messages: ToolMessage[]; summarized: number } {
  let summarized = 0;
  // ★ R15：保护下界（行下标）取代纯计数尾部——运行轮（turnStart 起）与
  // 批次对齐后的计数尾都不摘要（见 computeProtection）。
  const result = messages.map((msg, idx) => {
    if (msg.role !== "tool" || typeof msg.content !== "string") return msg;
    if (idx >= protectFrom) return msg;
    if (msg.content.length < config.summaryThreshold) return msg;
    // 跳过已是被裁剪的占位符
    if (msg.content.startsWith("[duplicate tool output removed")) return msg;
    // 幂等守卫（Hermes）：带头尾截断/spill 全文路径标记的 exec 结果，
    // 摘要会破坏 full_output_path / [OUTPUT TRUNCATED] 重读通道 → 跳过。
    if (msg.content.includes('"full_output_path"') || msg.content.includes("[OUTPUT TRUNCATED -")) return msg;
    // ★ R12 幂等守卫：本裁剪器产出的摘要（_pruned 标记 / 归档路径）不得
    //   二次摘要——否则每轮对同一历史重新压缩，字节漂移击穿前缀缓存。
    if (msg.content.includes('"_pruned":true') || msg.content.includes("[Full output archived at:")) return msg;

    const toolName = msg.name || "";
    const summarized_content = summarizeToolOutput(toolName, msg.content, config.summaryThreshold);
    if (summarized_content.length < msg.content.length) {
      // ★ R15（hermes keep-whole / write-fail 语义）：摘要前先归档原文；
      // 归档失败 → **保留原文不摘要**（fail-closed）——旧实现摘要即销毁，
      // writeToolSpill 返回 null 时原文无回读路径、摘要又永久改写，双输。
      const archivedPath = archive ? archive(msg.content, toolName) : null;
      if (archive && !archivedPath) {
        return msg;
      }
      summarized++;
      let content = summarized_content;
      if (archivedPath) {
        content += `\n\n[Full output archived at: ${archivedPath} — use file_read or code_search to inspect it]`;
      }
      return { ...msg, content };
    }
    return msg;
  });

  return { messages: result, summarized };
}

// ── Pass 3: args JSON 截断 ──────────────────────────────────────────────────

/**
 * 安全截断 JSON 字符串，保证输出仍是有效 JSON。
 *
 * 对标 Hermes agent/tool_executor.py 的 JSON 结构感知截断。
 *
 * 旧实现问题：
 *   - 在任意位置切片 → 可能切断 key/value
 *   - 末尾插入 `,"_truncated":true` → 在 key 中间或 value 中间时无效
 *   - 中间插入纯文本 `\n... [args truncated N chars] ...\n` → JSON 解析失败
 *
 * 新实现策略：
 *   1. 尝试 JSON.parse 原始字符串
 *   2. 成功 → walk parsed value，按 key-value/element 边界累加预算，截断后加 _truncated 标记
 *   3. 失败 → 退回保守策略：在最后一个安全边界（逗号、对象闭合、数组闭合）后截断
 *
 * @param jsonStr 原始 JSON 字符串
 * @param headChars 保留的头部字符数预算
 * @returns 截断后的有效 JSON 字符串（含 _truncated 标记）
 */
function truncateJsonSafely(jsonStr: string, headChars: number): string {
  if (jsonStr.length <= headChars) return jsonStr;

  // 策略 1：尝试解析后按结构边界截断（最优路径）
  try {
    const parsed = JSON.parse(jsonStr);
    return truncateParsedJson(parsed, headChars);
  } catch {
    // 原始字符串不是有效 JSON（罕见）→ 退回策略 2
  }

  // 策略 2：保守边界查找 — 在最后一个安全边界（逗号、对象闭合、数组闭合）后截断
  return truncateByBoundary(jsonStr, headChars);
}

/**
 * 对已解析的 JSON 值进行预算感知截断。
 * - 对象：逐 key-value 重新序列化，超过预算时停止并加 _truncated
 * - 数组：逐 element 重新序列化，超过预算时停止
 * - 原始值：直接返回（已经很短）
 */
function truncateParsedJson(value: unknown, headChars: number): string {
  if (Array.isArray(value)) {
    // 数组：保留前 N 个完整 element
    const kept: unknown[] = [];
    let serialized = "[";
    let first = true;
    for (const el of value) {
      const piece = first ? JSON.stringify(el) : "," + JSON.stringify(el);
      if (serialized.length + piece.length + 2 > headChars) break; // +2 for "]"
      serialized += piece;
      kept.push(el);
      first = false;
    }
    if (kept.length < value.length) {
      // 部分截断：加 _truncated 标记（在数组中作为对象元素，避免破坏数组类型）
      serialized += `${first ? "" : ","}{"_truncated":true,"_dropped":${value.length - kept.length}}]`;
    } else {
      serialized += "]";
    }
    return serialized;
  }

  if (value !== null && typeof value === "object") {
    // 对象：逐 key-value 重新序列化
    const entries = Object.entries(value as Record<string, unknown>);
    const kept: Array<[string, unknown]> = [];
    let serialized = "{";
    let first = true;
    for (const [k, v] of entries) {
      const piece = first ? JSON.stringify(k) + ":" + JSON.stringify(v) : "," + JSON.stringify(k) + ":" + JSON.stringify(v);
      if (serialized.length + piece.length + 2 > headChars) break; // +2 for "}"
      serialized += piece;
      kept.push([k, v]);
      first = false;
    }
    if (kept.length < entries.length) {
      serialized += `${first ? "" : ","}"_truncated":true,"_dropped":${entries.length - kept.length}}`;
    } else {
      serialized += "}";
    }
    return serialized;
  }

  // 原始值（string/number/bool/null）：直接 stringify，应该已足够短
  return JSON.stringify(value);
}

/**
 * 边界查找策略：当 JSON.parse 失败时使用。
 * 在 headChars 预算内查找最后一个安全截断点（逗号后或对象/数组闭合后）。
 */
function truncateByBoundary(jsonStr: string, headChars: number): string {
  const head = jsonStr.slice(0, headChars);

  // 扫描 head，跟踪字符串上下文和括号深度
  let lastSafeCut = -1;
  let depth = 0;
  let inString = false;
  let escapeNext = false;

  for (let i = 0; i < head.length; i++) {
    const ch = head[i];
    if (escapeNext) {
      escapeNext = false;
      continue;
    }
    if (ch === "\\") {
      escapeNext = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      depth--;
      // 闭合后是一个安全截断点（如果是顶层或接近顶层）
      if (depth <= 1) lastSafeCut = i + 1;
    } else if (ch === "," && depth <= 1) {
      // 逗号后是安全截断点（在顶层或一级嵌套）
      lastSafeCut = i + 1;
    }
  }

  if (lastSafeCut <= 0) {
    // 没找到安全边界 → 返回空对象作为 fallback（避免无效 JSON）
    return '{"_truncated":true,"_reason":"no_safe_boundary"}';
  }

  const partial = jsonStr.slice(0, lastSafeCut);
  // 计算需要闭合的括号数
  let openBraces = 0;
  let openBrackets = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < partial.length; i++) {
    const ch = partial[i];
    if (esc) { esc = false; continue; }
    if (ch === "\\") { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === "{") openBraces++;
    else if (ch === "}") openBraces--;
    else if (ch === "[") openBrackets++;
    else if (ch === "]") openBrackets--;
  }

  // 移除末尾悬空的逗号
  let trimmed = partial.replace(/,\s*$/, "");

  // 在末尾加 _truncated 字段（如果当前在对象中）
  let closing = "";
  if (openBraces > 0) {
    closing = `,"_truncated":true`;
  }
  for (let i = 0; i < openBrackets; i++) closing += "]";
  for (let i = 0; i < openBraces; i++) closing += "}";

  return trimmed + closing;
}

/**
 * Pass 3: 截断 tool_calls 中的 args JSON。
 *
 * ★ R15：保护下界（行下标）——idx >= protectFrom 的 assistant 消息
 * （运行轮内模型刚发出的「canonical execution record」）不截断 args；
 * 更早的历史 args 照常截断。
 */
function truncateToolCallArgs(
  messages: ToolMessage[],
  config: ToolOutputPrunerConfig,
  protectFrom = 0,
): { messages: ToolMessage[]; argsTruncated: number } {
  let argsTruncated = 0;

  const result = messages.map((msg, idx) => {
    if (!msg.tool_calls || !Array.isArray(msg.tool_calls)) return msg;
    if (idx >= protectFrom) return msg; // 运行轮内：保留模型自己的入参全文

    let modified = false;
    const newToolCalls = msg.tool_calls.map((tc) => {
      const args = tc.function?.arguments;
      if (!args || typeof args !== "string") return tc;
      if (args.length < config.argsTruncationThreshold) return tc;

      const truncated = truncateJsonSafely(args, config.argsTruncationHead);
      if (truncated !== args) {
        modified = true;
        argsTruncated++;
        return {
          ...tc,
          function: {
            ...tc.function,
            arguments: truncated,
          },
        };
      }
      return tc;
    });

    return modified ? { ...msg, tool_calls: newToolCalls } : msg;
  });

  return { messages: result, argsTruncated };
}

// ── 主类 ────────────────────────────────────────────────────────────────────

/**
 * 工具输出 3-pass 裁剪器。
 *
 * 借鉴 hermes-agent agent/context_compressor.py _prune_old_tool_results。
 */
export class ToolOutputPruner {
  private config: ToolOutputPrunerConfig;

  constructor(config: Partial<ToolOutputPrunerConfig> = {}) {
    this.config = { ...DEFAULT_PRUNER_CONFIG, ...config };
  }

  /**
   * 执行 3-pass 裁剪。
   *
   * @param messages 消息列表
   * @param options 归档回调 + ★ R15 保护/门控选项（turnStart / minReclaimChars）
   * @returns 裁剪后的消息列表 + 统计
   */
  prune(messages: ToolMessage[], options: PruneOptions = {}): { messages: ToolMessage[]; stats: PruningStats } {
    const originalChars = this.countChars(messages);
    const stats: PruningStats = {
      deduplicated: 0,
      summarized: 0,
      argsTruncated: 0,
      originalChars,
      prunedChars: 0,
    };

    // ★ R15：计算保护下界（行下标）——计数尾（批次对齐）与运行轮（turnStart）
    //   取 min。运行轮 fail-closed：turnStart 指向非 user 行 → 整轮跳过。
    const { protectFrom, skippedReason } = computeProtection(
      messages,
      this.config.keepRecentN,
      options.turnStart,
    );
    if (skippedReason) {
      stats.belowGate = true; // 复用诊断位：本轮未裁剪（原因不同，仅记「未产出」）
      return { messages, stats };
    }

    let current = messages;
    let changed = false;

    // Pass 1: 去重
    if (this.config.enableDedup) {
      const result = dedupToolOutputs(current, protectFrom);
      if (result.deduplicated > 0) {
        current = result.messages;
        stats.deduplicated = result.deduplicated;
        changed = true;
      }
    }

    // Pass 2: 摘要
    if (this.config.enableSummary) {
      const result = applySummaryPass(current, this.config, options.archive, protectFrom);
      if (result.summarized > 0) {
        current = result.messages;
        stats.summarized = result.summarized;
        changed = true;
      }
    }

    // Pass 3: args 截断（assistant.tool_calls；同样受运行轮保护——运行轮内
    // 的参数是模型刚发出的「canonical execution record」，截断会让模型丢失
    // 自己上一步的入参。保护下界之外的旧 args 照常截断。）
    if (this.config.enableArgsTruncation) {
      const result = truncateToolCallArgs(current, this.config, protectFrom);
      if (result.argsTruncated > 0) {
        current = result.messages;
        stats.argsTruncated = result.argsTruncated;
        changed = true;
      }
    }

    if (!changed) {
      // 无产出：返回输入原对象（调用方据此短路下游 ContextPruningManager）
      return { messages, stats };
    }

    stats.prunedChars = originalChars - this.countChars(current);

    // ★ R15：min-reclaim 门（hermes warm/cold min-reclaim 简化对位）——
    // 省下字符数低于门 → 不产出（返回原对象 + 零 stats + belowGate 诊断位），
    // 避免为微小回收击穿前缀缓存。被挡的轮次下轮重裁剪同内容得同结果，
    // P0-5 字节稳定不变量不受影响。
    if (typeof options.minReclaimChars === "number" && options.minReclaimChars > 0
        && stats.prunedChars < options.minReclaimChars) {
      stats.belowGate = true;
      stats.deduplicated = 0;
      stats.summarized = 0;
      stats.argsTruncated = 0;
      stats.prunedChars = 0;
      return { messages, stats };
    }

    return { messages: current, stats };
  }

  private countChars(messages: ToolMessage[]): number {
    let total = 0;
    for (const msg of messages) {
      if (typeof msg.content === "string") {
        total += msg.content.length;
      }
      if (msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          if (tc.function?.arguments) {
            total += tc.function.arguments.length;
          }
        }
      }
    }
    return total;
  }

  /**
   * 更新配置。
   */
  updateConfig(config: Partial<ToolOutputPrunerConfig>): void {
    this.config = { ...this.config, ...config };
  }

  /**
   * 获取配置。
   */
  getConfig(): ToolOutputPrunerConfig {
    return { ...this.config };
  }
}

// ── 单例 ────────────────────────────────────────────────────────────────────

let singleton: ToolOutputPruner | null = null;

export function getToolOutputPruner(config?: Partial<ToolOutputPrunerConfig>): ToolOutputPruner {
  if (!singleton) {
    singleton = new ToolOutputPruner(config);
  } else if (config) {
    singleton.updateConfig(config);
  }
  return singleton;
}

export function resetToolOutputPruner(): void {
  singleton = null;
}
