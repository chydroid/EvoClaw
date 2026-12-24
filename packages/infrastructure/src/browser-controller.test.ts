/**
 * BrowserController.findElements / getText 回归测试
 *
 * 事故（2026-10-15 browser-eval b01）：findElements 曾在 bodyPreview 上匹配——
 * bodyPreview 是剥掉全部 HTML 标签后的预览文本，class="x" / id="x" / <tag> 三种
 * selector 模式**永远命中 0 次**，browser_find_elements/browser_get_text 形同虚设，
 * agent 被逼去用 shell_exec + node fetch 绕过浏览器工具。
 * 修复后 selector 匹配基于 rawHtml（navigate/submitForm 时保存的完整 HTML）。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { BrowserController } from "./browser-controller";

const QUOTES_HTML = `<html><head><title>Quotes to Scrape</title></head><body>
${Array.from({ length: 10 }, (_, i) =>
  `<div class="quote"><span class="text">“Quote text number ${i}.”</span><small class="author">Author ${i}</small></div>`
).join("")}
<a href="/tag/life">life</a>
</body></html>`;

/** 旧 bug 的复现数据：bodyPreview 是剥标签后的文本，不含任何 class=/id=/开标签。 */
const PREVIEW_ONLY = "Quotes to Scrape Quotes to Scrape Quote text number 0.";

function setControllerPage(ctrl: BrowserController, rawHtml: string, bodyPreview: string): void {
  // 直接置入 currentPage，绕开 navigate() 的真实网络请求
  (ctrl as unknown as { currentPage: unknown }).currentPage = {
    success: true,
    url: "https://example.test/",
    title: "Quotes to Scrape",
    status: 200,
    bodyPreview,
    rawHtml,
    links: [],
    forms: [],
  };
}

describe("BrowserController.findElements / getText 基于 rawHtml 匹配（回归）", () => {
  let ctrl: BrowserController;

  beforeEach(() => {
    ctrl = new BrowserController(new ServiceRegistry(), new EventBus());
  });

  it("标签选择器：div.quote 在原始 HTML 上精确计数 10 条（旧实现在预览文本上恒为 0）", async () => {
    setControllerPage(ctrl, QUOTES_HTML, PREVIEW_ONLY);
    const elements = await ctrl.findElements("div.quote");
    expect(elements.length).toBe(10);
    expect(elements[0].text).toContain("Quote text number 0");
  });

  it("类选择器：.text 命中 span class=\"text\"（预览文本里无 class= 属性，旧实现必为 0）", async () => {
    setControllerPage(ctrl, QUOTES_HTML, PREVIEW_ONLY);
    const elements = await ctrl.findElements(".text");
    expect(elements.length).toBeGreaterThan(0);
    expect(elements[0].attributes.class).toBe("text");
  });

  it("id 选择器：#main 在 rawHtml 的 id=\"main\" 上命中", async () => {
    setControllerPage(ctrl, `<html><body id="main"><p>x</p></body></html>`, "x");
    const elements = await ctrl.findElements("#main");
    expect(elements.length).toBe(1);
    expect(elements[0].attributes.id).toBe("main");
  });

  it("getText：.quote 选择器能聚合出引用文本（旧实现返回空字符串）", async () => {
    setControllerPage(ctrl, QUOTES_HTML, PREVIEW_ONLY);
    const text = await ctrl.getText(".quote");
    expect(text.length).toBeGreaterThan(0);
    expect(text).toContain("Quote text number 0");
  });

  it("退化路径：无 rawHtml 的旧调用方数据（仅 bodyPreview）仍可用类/标签正则兜底", async () => {
    const legacy = {
      success: true,
      url: "https://example.test/",
      title: "t",
      status: 200,
      bodyPreview: `<title>t</title> text only`,
      links: [] as Array<{ text: string; href: string }>,
      forms: [] as Array<{ action: string; method: string; fields: string[] }>,
    };
    (ctrl as unknown as { currentPage: unknown }).currentPage = legacy;
    // legacy 数据没有 rawHtml 字段（旧结构）→ source 退化到 bodyPreview，
    // 只要 preview 里恰好含标签片段仍可匹配；这是向后兼容而非新能力
    const elements = await ctrl.findElements("title");
    expect(elements.length).toBeGreaterThanOrEqual(1);
  });

  it("未导航时 findElements 抛 No page loaded", async () => {
    await expect(ctrl.findElements("div")).rejects.toThrow("No page loaded");
  });
});

// ─── ★ R17：file:// 本地页面导航（SSRF checker 放行 scheme，路径根约束在工具层） ───
import * as fs from "node:fs";
import * as os from "node:os";
import * as nodePath from "node:path";
import { setWorkspaceDir, clearWorkspaceOverride } from "@evoclaw/core";

describe("BrowserController.navigate — file:// 本地页面导航（★ R17）", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), "evoclaw-bc-"));
  });

  afterEach(() => {
    clearWorkspaceOverride();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("workspace 内 file:// 文件返回页面（title/rawHtml/links 与网络路径同形）", async () => {
    const file = nodePath.join(tmpRoot, "page.html");
    fs.writeFileSync(file, `<html><head><title>Local</title></head><body><a href="/x">link</a><p>hi</p></body></html>`);
    setWorkspaceDir(tmpRoot);
    const ctrl = new BrowserController(new ServiceRegistry(), new EventBus());
    const r = await ctrl.navigate(`file://${file}`);
    expect(r.success).toBe(true);
    expect(r.title).toBe("Local");
    expect(r.rawHtml).toContain("<a href=\"/x\">");
    expect(r.links.length).toBeGreaterThanOrEqual(1);
  });

  it("越出 workspace 根的 file:// 路径拒绝（与 file_read 同谓词）", async () => {
    const outside = nodePath.join(os.tmpdir(), "evoclaw-outside-page.html");
    fs.writeFileSync(outside, "<html><title>x</title></html>");
    setWorkspaceDir(tmpRoot);
    const ctrl = new BrowserController(new ServiceRegistry(), new EventBus());
    const r = await ctrl.navigate(`file://${outside}`);
    expect(r.success).toBe(false);
    expect(r.error).toContain("outside the workspace root");
    fs.rmSync(outside, { force: true });
  });

  it("不存在的 file:// 路径返回明确错误（不伪装成网络请求）", async () => {
    setWorkspaceDir(tmpRoot);
    const ctrl = new BrowserController(new ServiceRegistry(), new EventBus());
    const r = await ctrl.navigate(`file://${nodePath.join(tmpRoot, "no-such-page.html")}`);
    expect(r.success).toBe(false);
    expect(r.error).toContain("Local file not readable");
  });
});

describe("审计 2026-12-24 P1-1：cookie 按 host 隔离（跨站不泄漏）", () => {
  it("A 站 Set-Cookie 不会随后续对 B 站的请求发出", async () => {
    const ctrl = new BrowserController(new ServiceRegistry(), new EventBus());
    // 放行 SSRF（本用例不走真实网络，仅验证请求头）
    (ctrl as unknown as { ssrfProtection: { checkURL: (u: string) => Promise<{ allowed: boolean }> } })
      .ssrfProtection.checkURL = async () => ({ allowed: true });

    const seen: Array<{ url: string; cookie?: string }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const h = new Headers(init?.headers);
      seen.push({ url, cookie: h.get("cookie") ?? undefined });
      const headers = new Headers();
      if (url.includes("a.example")) headers.set("set-cookie", "sid=SECRET_A; Path=/");
      return new Response("<html><title>t</title></html>", { status: 200, headers });
    }) as typeof fetch;
    try {
      await ctrl.navigate("https://a.example/");
      await ctrl.navigate("https://b.example/");
      const bReq = seen.find((r) => r.url.includes("b.example"))!;
      expect(bReq.cookie ?? "").not.toContain("SECRET_A");
      // 同站仍应带上
      const aReq2 = seen.filter((r) => r.url.includes("a.example"))[1];
      if (aReq2) expect(aReq2.cookie).toContain("sid=SECRET_A");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

});
