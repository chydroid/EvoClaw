/**
 * X Search 工具（A3，对齐 hermes tools/x_search_tool.py）。
 *
 * 走 xAI Responses API 内置 `x_search` 工具，只读搜索 X 上的公开帖子/话题。
 * checkFn 要求 XAI_API_KEY（无本地 OAuth 等价能力）；handler 自检避免绕过
 * checkFn 时发出无凭证请求。日期/句柄参数在请求前严格校验，避免花掉一次
 * 计费调用却拿到空引用。degraded 语义：有过滤条件但 xAI 未返回任何引用时
 * 标记 true，提示答案为模型知识而非 X 索引。
 */

import type { AgentModelExecutor } from "@evoclaw/agent";

const DEFAULT_MODEL = "grok-4.5";
const DEFAULT_BASE_URL = "https://api.x.ai/v1";
const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_HANDLES = 10;
const MAX_RESPONSE_CHARS = 200_000;

interface Citation {
  url: string;
  title?: string;
  start_index?: number;
  end_index?: number;
}

export interface XSearchResult {
  success: boolean;
  provider: "xai";
  tool: "x_search";
  model?: string;
  query?: string;
  answer?: string;
  citations?: Citation[];
  inline_citations?: Citation[];
  degraded?: boolean;
  degraded_reason?: string | null;
  error?: string;
  error_type?: string;
}

function cleanHandles(raw: unknown, field: string): string[] {
  if (raw === undefined || raw === null) return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  const cleaned = arr
    .map((h) => String(h ?? "").trim().replace(/^@/, ""))
    .filter(Boolean);
  if (cleaned.length > MAX_HANDLES) throw new Error(`${field} supports at most ${MAX_HANDLES} handles`);
  return cleaned;
}

function parseDate(value: unknown, field: string): string | undefined {
  const raw = String(value ?? "").trim();
  if (!raw) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new Error(`${field} must be YYYY-MM-DD (got ${raw})`);
  const parsed = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw) {
    throw new Error(`${field} must be YYYY-MM-DD (got ${raw})`);
  }
  return raw;
}

function extractText(payload: Record<string, unknown>): string {
  const direct = payload["output_text"];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const contents: Array<Record<string, unknown>> = [];
  for (const item of (Array.isArray(payload["output"]) ? payload["output"] : []) as Array<Record<string, unknown>>) {
    if (item["type"] !== "message") continue;
    for (const c of (Array.isArray(item["content"]) ? item["content"] : []) as Array<Record<string, unknown>>) {
      if (c["type"] === "output_text" || c["type"] === "text") contents.push(c);
    }
  }
  return contents.map((c) => String(c["text"] ?? "").trim()).filter(Boolean).join("\n\n");
}

function extractInlineCitations(payload: Record<string, unknown>): Citation[] {
  const out: Citation[] = [];
  for (const item of (Array.isArray(payload["output"]) ? payload["output"] : []) as Array<Record<string, unknown>>) {
    if (item["type"] !== "message") continue;
    for (const c of (Array.isArray(item["content"]) ? item["content"] : []) as Array<Record<string, unknown>>) {
      for (const a of (Array.isArray(c["annotations"]) ? c["annotations"] : []) as Array<Record<string, unknown>>) {
        if (a["type"] !== "url_citation") continue;
        out.push({
          url: String(a["url"] ?? ""),
          title: String(a["title"] ?? ""),
          start_index: typeof a["start_index"] === "number" ? a["start_index"] : undefined,
          end_index: typeof a["end_index"] === "number" ? a["end_index"] : undefined,
        });
      }
    }
  }
  return out;
}

/** 暴露给测试与 handler：执行单次 xAI Responses x_search 调用 */
export async function executeXSearch(
  apiKey: string,
  params: Record<string, unknown>,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<XSearchResult> {
  if (!apiKey) return { success: false, provider: "xai", tool: "x_search", error: "XAI_API_KEY not configured", error_type: "Error" };
  const query = String(params.query ?? "").trim();
  if (!query) return { success: false, provider: "xai", tool: "x_search", error: "query is required for x_search", error_type: "Error" };
  try {
    const allowed = cleanHandles(params.allowed_x_handles, "allowed_x_handles");
    const excluded = cleanHandles(params.excluded_x_handles, "excluded_x_handles");
    if (allowed.length > 0 && excluded.length > 0) throw new Error("allowed_x_handles and excluded_x_handles cannot be used together");
    const fromDate = parseDate(params.from_date, "from_date");
    const toDate = parseDate(params.to_date, "to_date");
    if (fromDate && toDate && fromDate > toDate) throw new Error(`from_date (${fromDate}) must be on or before to_date (${toDate})`);
    const today = new Date().toISOString().slice(0, 10);
    if (fromDate && fromDate > today) throw new Error(`from_date (${fromDate}) is in the future; X Search only indexes past posts`);

    const toolDef: Record<string, unknown> = { type: "x_search" };
    const activeFilters: string[] = [];
    for (const [key, value] of Object.entries({ allowed_x_handles: allowed, excluded_x_handles: excluded, from_date: fromDate, to_date: toDate })) {
      if (Array.isArray(value) ? value.length > 0 : !!value) {
        toolDef[key] = value;
        activeFilters.push(key);
      }
    }
    if (params.enable_image_understanding === true) toolDef["enable_image_understanding"] = true;
    if (params.enable_video_understanding === true) toolDef["enable_video_understanding"] = true;

    const model = String(process.env.XAI_MODEL?.trim() || DEFAULT_MODEL);
    const baseUrl = String(process.env.XAI_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
    const payload: Record<string, unknown> = {
      model,
      input: [{ role: "user", content: query }],
      tools: [toolDef],
      store: false,
    };
    const response = await fetchImpl(`${baseUrl}/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    const raw = await response.text();
    if (!response.ok) {
      return {
        success: false, provider: "xai", tool: "x_search",
        error: `xAI HTTP ${response.status}: ${raw.slice(0, 500)}`,
        error_type: "HttpError",
      };
    }
    // ★ 2026-12-22 审计修复：此前先 `slice(0, MAX_RESPONSE_CHARS)` 再
    // JSON.parse——截断点落在 JSON 中间时必抛 SyntaxError，上游完全有效
    // 的响应被整体报废。raw 经 response.text() 已完整载入内存，截断应在
    // 解析后对结果做（answer 提取天然有界），此处解析完整响应。
    const data = JSON.parse(raw) as Record<string, unknown>;
    const answer = extractText(data);
    const cappedAnswer =
      typeof answer === "string" && answer.length > MAX_RESPONSE_CHARS
        ? answer.slice(0, MAX_RESPONSE_CHARS)
        : answer;
    const citations = Array.isArray(data["citations"]) ? (data["citations"] as Citation[]) : [];
    const inline = extractInlineCitations(data);
    const degraded = activeFilters.length > 0 && citations.length === 0 && inline.length === 0;
    return {
      success: true, provider: "xai", tool: "x_search", model, query,
      answer: cappedAnswer,
      citations, inline_citations: inline, degraded,
      degraded_reason: degraded ? `no citations returned despite filters: ${activeFilters.join(", ")}` : null,
    };
  } catch (err) {
    return {
      success: false, provider: "xai", tool: "x_search",
      error: err instanceof Error ? err.message : String(err),
      error_type: err instanceof Error ? err.constructor.name : typeof err,
    };
  }
}

export function checkXSearchRequirements(): boolean {
  return !!process.env.XAI_API_KEY?.trim();
}

export function registerXSearchTools(executor: AgentModelExecutor): void {
  executor.registerTool(
    "x_search",
    {
      name: "x_search",
      description:
        "Search X (Twitter) posts, profiles and threads via xAI's built-in X Search. Read-only discovery only: " +
        "use this for current discussion, reactions, or claims on public X rather than general web pages. " +
        "Do not use it to post, reply, like, DM, upload media, delete, or inspect the user's authenticated X account. " +
        "Available when XAI_API_KEY is configured.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "What to look up on X.", required: true },
          allowed_x_handles: { type: "array", items: { type: "string" }, description: "Optional X handles to include exclusively (max 10).", required: false },
          excluded_x_handles: { type: "array", items: { type: "string" }, description: "Optional X handles to exclude (max 10).", required: false },
          from_date: { type: "string", description: "Optional start date in YYYY-MM-DD.", required: false },
          to_date: { type: "string", description: "Optional end date in YYYY-MM-DD.", required: false },
          enable_image_understanding: { type: "boolean", description: "Whether xAI analyzes images attached to matching posts.", required: false },
          enable_video_understanding: { type: "boolean", description: "Whether xAI analyzes videos attached to matching posts.", required: false },
        },
        required: ["query"],
      },
    },
    async (params) => executeXSearch(process.env.XAI_API_KEY?.trim() ?? "", params),
    () => checkXSearchRequirements(),
  );
}
