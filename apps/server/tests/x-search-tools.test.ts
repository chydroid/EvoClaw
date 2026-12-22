/** A3：x_search 工具（xAI Responses API）契约与降级语义。 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { executeXSearch, checkXSearchRequirements } from "../src/tools/x-search-tools";

const originalKey = process.env.XAI_API_KEY;

afterEach(() => {
  if (originalKey === undefined) delete process.env.XAI_API_KEY;
  else process.env.XAI_API_KEY = originalKey;
});

function fakeFetch(body: Record<string, unknown>, status = 200): typeof fetch {
  return vi.fn(async () => new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" },
  })) as typeof fetch;
}

describe("x_search", () => {
  it("checkFn：仅有 XAI_API_KEY 时暴露", () => {
    delete process.env.XAI_API_KEY;
    expect(checkXSearchRequirements()).toBe(false);
    process.env.XAI_API_KEY = "key";
    expect(checkXSearchRequirements()).toBe(true);
  });

  it("无 key / 空 query 在请求前拒绝", async () => {
    const fetchMock = fakeFetch({});
    expect((await executeXSearch("", { query: "x" }, fetchMock)).error).toContain("XAI_API_KEY");
    process.env.XAI_API_KEY = "k";
    expect((await executeXSearch("k", {}, fetchMock)).error).toContain("query is required");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("构造 xAI Responses 请求并归一 answer + citations", async () => {
    const fetchMock = fakeFetch({
      output_text: "posts say ...",
      citations: [{ url: "https://x.com/a/status/1" }],
      output: [{ type: "message", content: [{ type: "output_text", text: "posts say ...", annotations: [
        { type: "url_citation", url: "https://x.com/a/status/1", title: "t", start_index: 1, end_index: 2 },
      ] }] }],
    });
    const out = await executeXSearch("tok", {
      query: "hello",
      allowed_x_handles: ["@alice"],
      from_date: "2026-01-01",
    }, fetchMock);
    expect(out.success).toBe(true);
    expect(out.answer).toBe("posts say ...");
    expect(out.inline_citations).toHaveLength(1);
    expect(out.degraded).toBe(false);
    const [url, init] = vi.mocked(fetchMock).mock.calls[0];
    expect(String(url)).toBe("https://api.x.ai/v1/responses");
    const payload = JSON.parse(String(init?.body));
    expect(payload.model).toBe("grok-4.5");
    expect(payload.store).toBe(false);
    expect(payload.tools[0]).toMatchObject({ type: "x_search", allowed_x_handles: ["alice"], from_date: "2026-01-01" });
  });

  it("有过滤条件但零引用 → degraded=true", async () => {
    const out = await executeXSearch("tok", { query: "x", to_date: "2026-12-01" }, fakeFetch({ output_text: "from model knowledge" }));
    expect(out.success).toBe(true);
    expect(out.degraded).toBe(true);
    expect(out.degraded_reason).toContain("to_date");
  });

  it("非法日期 / 互斥句柄 / 未来起始日期在请求前失败", async () => {
    const fetchMock = fakeFetch({});
    for (const params of [
      { query: "x", from_date: "2026/01/01" },
      { query: "x", allowed_x_handles: ["a"], excluded_x_handles: ["b"] },
      { query: "x", from_date: "2999-01-01" },
      { query: "x", from_date: "2026-12-02", to_date: "2026-12-01" },
    ]) {
      const out = await executeXSearch("tok", params, fetchMock);
      expect(out.success).toBe(false);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("HTTP 错误带状态码与截断正文", async () => {
    const out = await executeXSearch("tok", { query: "x" }, fakeFetch({ error: "denied" }, 403));
    expect(out.success).toBe(false);
    expect(out.error).toContain("403");
    expect(out.error).toContain("denied");
  });

  it("超长响应（>MAX_RESPONSE_CHARS）完整解析不报废（2026-12-22 审计修复）", async () => {
    // 修复前先 slice(0, 200000) 再 JSON.parse，截断点落在 JSON 中间必抛
    // SyntaxError，上游完全有效的响应被整体报废
    const bigText = "x".repeat(300_000);
    const out = await executeXSearch("tok", { query: "x" }, fakeFetch({
      output_text: bigText,
      citations: [{ url: "https://x.com/a/status/1" }],
    }));
    expect(out.success).toBe(true);
    expect(out.answer.length).toBe(200_000); // 解析后截断，而非解析前
    expect(out.citations).toHaveLength(1);
  });
});
