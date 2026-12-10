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
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const out = await tool.handler({
      action: "extract",
      urls: Array.from({ length: 8 }, (_, i) => `https://a.example/${i}`),
    }) as Record<string, any>;
    expect(out.results).toHaveLength(5);
    expect(fetchSpy).toHaveBeenCalledTimes(5);
  });

  it("全失败时整批报内容不可访问", async () => {
    const { tool } = setup();
    globalThis.fetch = vi.fn(async () => new Response("x", { status: 404 })) as typeof fetch;
    const out = await tool.handler({ action: "extract", urls: ["https://a.example/x"] }) as Record<string, any>;
    expect(out.success).toBe(false);
    expect(out.error).toContain("Content was inaccessible");
    expect(out.results[0].error).toContain("HTTP 404");
  });
});
