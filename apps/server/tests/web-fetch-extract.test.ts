/** A2：web_fetch action=extract 批量抓取契约（hermes web_extract 对齐）。 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { AgentModelExecutor } from "@evoclaw/agent";
import { registerWebTools } from "../src/tools/web-tools";
import { ServiceRegistry } from "@evoclaw/core";

interface Registered {
  name: string;
  definition: { name: string; description: string; parameters: Record<string, unknown> };
  handler: (params: Record<string, unknown>) => Promise<unknown>;
}

function setup() {
  const registered: Registered[] = [];
  const executor = {
    registerTool(name: string, definition: Registered["definition"], handler: Registered["handler"]) {
      registered.push({ name, definition, handler });
    },
  };
  const registry = new ServiceRegistry();
  registry.registerService("ssrfProtection", {
    checkURL: vi.fn(async () => ({ allowed: true })),
  });
  registerWebTools(executor as unknown as AgentModelExecutor, {} as never, registry);
  const tool = registered.find((r) => r.name === "web_fetch")!;
  return { tool };
}

describe("web_fetch action=extract", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      return new Response(`<html><head><title>${url}</title></head><body><p>content of ${url}</p></body></html>`, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("schema 暴露 extract / urls / char_limit", () => {
    const { tool } = setup();
    const params = tool.definition.parameters as Record<string, any>;
    expect(params.action.enum).toContain("extract");
    expect(params.urls.type).toBe("array");
    expect(params.char_limit.type).toBe("number");
    expect(params.url.required).toBe(false);
  });

  it("批量按输入顺序返回，单条 HTTP 错误不拖垮整批", async () => {
    const { tool } = setup();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("bad")) return new Response("nope", { status: 500 });
      return new Response(`<html><title>${url}</title><body>hello ${url}</body></html>`, { status: 200 });
    }) as typeof fetch;

    const out = await tool.handler({
      action: "extract",
      urls: ["https://a.example/1", "https://a.example/bad", "https://a.example/2"],
      char_limit: 2000,
    }) as Record<string, any>;
    expect(out.success).toBe(true);
    expect(out.results).toHaveLength(3);
    expect(out.results[0].url).toBe("https://a.example/1");
    expect(out.results[0].content).toContain("hello https://a.example/1");
    expect(out.results[1].error).toContain("HTTP 500");
    expect(out.results[2].url).toBe("https://a.example/2");
    expect(out.results[2].content).toContain("hello https://a.example/2");
  });

  it("urls 最多取前 5 个", async () => {
    const { tool } = setup();
    // ★ 2026-12-22 审计修复：不能用 vi.spyOn(globalThis, "fetch")。
    // 该调用会把 spy 注册进 Vitest **进程级**的 spy 注册表（@vitest/spy 的
    // module-level `mocks` Set），且 spy 的「原值」是本文件 beforeEach 装的
    // mock。本仓库 vitest 跑在 `pool: forks` + `singleFork: true`（同一进程
    // 串行跑所有文件）下，注册表跨文件存活：后续任一文件调用
    // vi.restoreAllMocks() 就会把这个 mock 还原回 globalThis.fetch，
    // 于是网关路由测试收到伪造的 HTML 响应（401 期望变成 200）。
    // 治本：改用普通计数器统计调用次数，不污染全局注册表。
    let callCount = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      callCount++;
      const url = String(input);
      return new Response(`<html><title>${url}</title><body>hello ${url}</body></html>`, { status: 200 });
    }) as typeof fetch;

    const out = await tool.handler({
      action: "extract",
      urls: Array.from({ length: 8 }, (_, i) => `https://a.example/${i}`),
    }) as Record<string, any>;
    expect(out.results).toHaveLength(5);
    expect(callCount).toBe(5);
  });

  it("全失败时整批报内容不可访问", async () => {
    const { tool } = setup();
    globalThis.fetch = vi.fn(async () => new Response("x", { status: 404 })) as typeof fetch;
    const out = await tool.handler({ action: "extract", urls: ["https://a.example/x"] }) as Record<string, any>;
    expect(out.success).toBe(false);
    expect(out.error).toContain("Content was inaccessible");
    expect(out.results[0].error).toContain("HTTP 404");
  });

  // ★ 2026-12-22 审计回归：Content-Type 不是 pdf 但带 %PDF- 魔数时，
  // 必须把原始字节交给 pdf 提取（旧实现先 text() UTF-8 解码再 latin1
  // 重编码，非 ASCII 字节被腐蚀，pdf 必解析失败）。
  //
  // 夹具说明：下面是一份最小可解析 PDF（单页 + FlateDecode 压缩内容流 +
  // 经典二进制标记 `%âãÏÓ`），刻意含 ≥0x80 的字节。旧实现把响应体
  // `text()` 按 UTF-8 解码后再 `Buffer.from(text, "latin1")` 重编码，
  // 这些字节被腐蚀成 U+FFFD → 流内容解压缩失败 → 抽不出任何文本；
  // 新实现直接用原始字节，pdfjs 能正常抽出 "PDFMAGICOK"。
  const PDF_FIXTURE_B64 =
    "JVBERi0xLjQKJeLjz9MKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4K" +
    "ZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4K" +
    "ZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAg" +
    "MCAyMDAgMjAwXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAw" +
    "IFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA0NyAvRmlsdGVyIC9GbGF0ZURl" +
    "Y29kZSA+PgpzdHJlYW0KeJxzClHQdzNUMDRSCElTMDQAIgOFkBQFjQAXN19Hd09nf29NhZAsBdcQ" +
    "AL9+CaEKZW5kc3RyZWFtCmVuZG9iago1IDAgb2JqCjw8IC9UeXBlIC9Gb250IC9TdWJ0eXBlIC9U" +
    "eXBlMSAvQmFzZUZvbnQgL0hlbHZldGljYSA+PgplbmRvYmoKeHJlZgowIDYKMDAwMDAwMDAwMCA2" +
    "NTUzNSBmIAowMDAwMDAwMDE1IDAwMDAwIG4gCjAwMDAwMDAwNjQgMDAwMDAgbiAKMDAwMDAwMDEy" +
    "MSAwMDAwMCBuIAowMDAwMDAwMjQ3IDAwMDAwIG4gCnRyYWlsZXIKPDwgL1NpemUgNiAvUm9vdCAx" +
    "IDAgUiA+PgpzdGFydHhyZWYKNDM1CiUlRU9GCg==";

  it("PDF 魔数走原始字节提取（不被 UTF-8/latin1 往返腐蚀）", async () => {
    const pdfBuf = Buffer.from(PDF_FIXTURE_B64, "base64");
    globalThis.fetch = vi.fn(async () =>
      new Response(pdfBuf as unknown as BodyInit, { status: 200, headers: { "content-type": "application/octet-stream" } })
    ) as typeof fetch;

    const { tool } = setup();
    const out = await tool.handler({ url: "https://a.example/doc.pdf", maxLength: 5000 }) as Record<string, any>;
    // 走魔数分支 + 原始字节 → pdfjs 必须能抽出夹具里的文本。
    // （旧实现会得到空文本 → 报 "PDF 中没有可提取的文本"）
    expect(out.success).not.toBe(false);
    expect(String(out.text ?? "")).toContain("PDFMAGICOK");
  });

  // ★ 2026-12-22 审计回归：extract 的 json/html 格式响应不含 text 字段，
  // 旧实现 `record.text ?? ""` 恒为空串却报成功——content 必须按实际字段填充。
  it("extract format=json：content 取自 data 字段而非空串", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ a: 1, b: [2, 3] }), { status: 200, headers: { "content-type": "application/json" } })
    ) as typeof fetch;

    const { tool } = setup();
    const out = await tool.handler({ action: "extract", urls: ["https://a.example/api"], format: "json" }) as Record<string, any>;
    expect(out.success).toBe(true);
    expect(out.results[0].error).toBeUndefined();
    expect(out.results[0].content).toContain('"a":1');
    expect(out.results[0].content).toContain('"b":[2,3]');
  });

  it("extract format=html：content 取自 html 字段", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response("<html><head><title>T</title></head><body><p>hi</p></body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })
    ) as typeof fetch;

    const { tool } = setup();
    const out = await tool.handler({ action: "extract", urls: ["https://a.example/page"], format: "html" }) as Record<string, any>;
    expect(out.success).toBe(true);
    expect(out.results[0].error).toBeUndefined();
    expect(out.results[0].content).toContain("<p>hi</p>");
  });
});
