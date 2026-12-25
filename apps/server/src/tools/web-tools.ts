import * as path from "path";
import * as fs from "fs";
import * as crypto from "crypto";
import { execFile } from "child_process";
import { promisify } from "util";
import type { AgentModelExecutor } from "@evoclaw/agent";
import type { SkillManager } from "@evoclaw/skills";
import { getWorkspaceDir, type ServiceRegistry } from "@evoclaw/core";
import type { BrowserController } from "@evoclaw/infrastructure";
import { extractClaimsFromEvidence } from "@evoclaw/intelligence";
import { fetchJsonFromUrl } from "./browser-tools";
import { truncateWebText, buildTruncationFooter, storeWebText, stripInlineImages } from "./web-fetch-truncate";
import { SearchMemo, ExtractCache, resolveWebCacheConfig, defaultExtractCacheDir, buildSearchMemoKey } from "./web-result-cache";
import { WebSearchRegistry, resolveSearchBackendConfig } from "./web-search-registry";
import { extractPdfText } from "./web-pdf";
// scrapling_fetch 合并进 web_fetch(action=stealth)；其脚本执行辅助函数复用 shell-media-tools 的实现
import { findPythonPaths, runPythonScriptAsync } from "./shell-media-tools";

// ── HTML entity decoder ──
function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (match, n) => {
      const code = Math.min(parseInt(n, 10), 0x10FFFF);
      if (Number.isNaN(code) || code < 0 || code > 0x10FFFF) return match;
      return String.fromCodePoint(code);
    })
    .replace(/&#x([0-9a-f]+);/gi, (match, n) => {
      const code = Math.min(parseInt(n, 16), 0x10FFFF);
      if (Number.isNaN(code) || code < 0 || code > 0x10FFFF) return match;
      return String.fromCodePoint(code);
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&ensp;/g, " ")
    .replace(/&emsp;/g, "  ")
    .replace(/&nbsp;/g, " ")
    .replace(/&thinsp;/g, " ")
    .replace(/&mdash;/g, "—")
    .replace(/&ndash;/g, "–")
    .replace(/&lsquo;/g, "'")
    .replace(/&rsquo;/g, "'")
    .replace(/&ldquo;/g, '"')
    .replace(/&rdquo;/g, '"')
    .replace(/&amp;/g, "&");
}

// ── Clean snippet/title text ──
function cleanText(text: string): string {
  return decodeHtmlEntities(text.replace(/<\/?[^>]+>/g, "").trim().slice(0, 500));
}

/** 后端名归一化：与注册表 NORMALIZE 一致，去符号小写。 */
function normalizeBackendName(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** 单次 Tavily API 调用（注册表配置键短接用）。 */
async function trySearchTavilyOnce(
  q: string,
  maxResults: number
): Promise<{ success?: boolean; results?: Array<{ title: string; url: string; snippet: string }>; error?: string }> {
  const tavilyKey = process.env.TAVILY_API_KEY;
  if (!tavilyKey || tavilyKey === "your_api_key") return { results: [] };
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);
    timeoutId.unref?.();
    try {
      const resp = await fetch("https://api.tavily.com/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: tavilyKey,
          query: q,
          max_results: maxResults,
          include_answer: false,
          search_depth: "basic",
        }),
        signal: controller.signal,
      });
      if (!resp.ok) return { results: [] };
      const data = await resp.json() as { results?: Array<{ title?: string; url?: string; content?: string }> };
      if (!data.results || !Array.isArray(data.results)) return { results: [] };
      return {
        results: data.results
          .filter((r) => r.url)
          .map((r) => ({ title: r.title || "", url: r.url!, snippet: (r.content || "").slice(0, 300) })),
      };
    } finally {
      clearTimeout(timeoutId);
    }
  } catch {
    return { results: [] };
  }
}

async function trySearchBing(q: string, limit: number, ua: string, isChinese: boolean = false, freshness?: string): Promise<{ success?: boolean; results?: Array<{ title: string; url: string; snippet: string }>; error?: string; source?: string }> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    timeout.unref?.();
    try {
    const bingHost = isChinese ? "https://cn.bing.com" : "https://www.bing.com";
    let url = `${bingHost}/search?q=${encodeURIComponent(q)}&count=${limit}`;
    if (isChinese) {
      url += "&setlang=zh-CN&cc=cn&qs=n&form=QBRE";
    }
    if (freshness) {
      const bingFreshness = freshness === "pd" ? "day" : freshness === "pw" ? "week" : freshness === "pm" ? "month" : "";
      if (bingFreshness) url += `&filters=ex1:"ez${bingFreshness}"`;
    }
    const response = await fetch(url, {
      headers: { "User-Agent": ua, "Accept": "text/html,application/xhtml+xml", "Accept-Language": isChinese ? "zh-CN,zh;q=0.9,en;q=0.8" : "en-US,en;q=0.9" },
      signal: controller.signal,
      redirect: "follow",
    });
    if (!response.ok) {
      clearTimeout(timeout);
      return { success: false, error: `Bing HTTP ${response.status}` };
    }

    const html = await response.text();
    clearTimeout(timeout);
    const results: Array<{ title: string; url: string; snippet: string }> = [];

    const algoRegex = /<li[^>]*class="[^"]*b_algo[^"]*"[^>]*>([\s\S]*?)<\/li>/gi;
    let match;
    while ((match = algoRegex.exec(html)) !== null && results.length < limit) {
      const block = match[1];
      const titleMatch = block.match(/<h2[^>]*>[\s\S]*?<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
      const snippetMatch = block.match(/<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i)
        || block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
      if (titleMatch) {
        results.push({
          title: cleanText(titleMatch[2]),
          url: titleMatch[1],
          snippet: snippetMatch ? cleanText(snippetMatch[1]) : "",
        });
      }
    }

    if (results.length > 0) return { results, source: isChinese ? "Bing CN" : "Bing" };

    const captionRegex = /<div[^>]*class="[^"]*b_caption[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
    while ((match = captionRegex.exec(html)) !== null && results.length < limit) {
      const block = match[1];
      const titleMatch = block.match(/<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
      const snippetMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
      if (titleMatch) {
        results.push({
          title: cleanText(titleMatch[2]),
          url: titleMatch[1],
          snippet: snippetMatch ? cleanText(snippetMatch[1]) : "",
        });
      }
    }

    if (results.length > 0) return { results, source: isChinese ? "Bing CN" : "Bing" };
    return { success: false, error: "No results found in Bing" };
    } finally { clearTimeout(timeout); }
  } catch (err: any) {
    return { success: false, error: err.name === "AbortError" ? "Bing search timed out" : `Bing error: ${err.message || String(err)}` };
  }
}

async function trySearchGoogle(q: string, limit: number, ua: string, freshness?: string): Promise<{ success?: boolean; results?: Array<{ title: string; url: string; snippet: string }>; error?: string }> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    timeout.unref?.();
    try {
    let url = `https://www.google.com/search?q=${encodeURIComponent(q)}&num=${limit}&hl=zh-CN`;
    if (freshness) {
      const tbs = freshness === "pd" ? "qdr:d" : freshness === "pw" ? "qdr:w" : freshness === "pm" ? "qdr:m" : freshness === "py" ? "qdr:y" : "";
      if (tbs) url += `&tbs=${tbs}`;
    }
    const response = await fetch(url, {
      headers: { "User-Agent": ua, "Accept": "text/html,application/xhtml+xml", "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8" },
      signal: controller.signal,
      redirect: "follow",
    });
    if (!response.ok) {
      clearTimeout(timeout);
      return { success: false, error: `Google HTTP ${response.status}` };
    }

    const html = await response.text();
    clearTimeout(timeout);
    const results: Array<{ title: string; url: string; snippet: string }> = [];

    const resultRegex = /<div[^>]*class="[^"]*g[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>/gi;
    let match;
    while ((match = resultRegex.exec(html)) !== null && results.length < limit) {
      const block = match[1];
      const titleMatch = block.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
      const linkMatch = block.match(/<a[^>]*href="\/url\?q=(https?:\/\/[^&"]+)[^"]*"[^>]*>/i)
        || block.match(/<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>/i);
      const snippetMatch = block.match(/<div[^>]*class="[^"]*VwiC3b[^"]*"[^>]*>([\s\S]*?)<\/div>/i)
        || block.match(/<span[^>]*class="[^"]*aCOpRe[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
      if (titleMatch && linkMatch && linkMatch[1] && !linkMatch[1].includes("google.com")) {
        results.push({
          title: cleanText(titleMatch[1]),
          url: linkMatch[1],
          snippet: snippetMatch ? cleanText(snippetMatch[1]) : "",
        });
      }
    }

    if (results.length > 0) return { results };
    return { success: false, error: "No results found in Google" };
    } finally { clearTimeout(timeout); }
  } catch (err: any) {
    return { success: false, error: err.name === "AbortError" ? "Google search timed out" : `Google error: ${err.message || String(err)}` };
  }
}

async function trySearchBaiduHTML(q: string, limit: number, ua: string, freshness?: string): Promise<{ success?: boolean; results?: Array<{ title: string; url: string; snippet: string }>; error?: string }> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    timeout.unref?.();
    try {
    let baiduUrl = `https://www.baidu.com/s?wd=${encodeURIComponent(q)}&rn=${limit}`;
    if (freshness) {
      const baiduFreshness: Record<string, string> = { pd: "1", pw: "2", pm: "3", py: "4" };
      const gpc = baiduFreshness[freshness];
      if (gpc) baiduUrl += `&gpc=stf=${gpc}`;
    }
    const response = await fetch(baiduUrl, {
      headers: { "User-Agent": ua, "Accept": "text/html,application/xhtml+xml", "Accept-Language": "zh-CN,zh;q=0.9", "Accept-Encoding": "gzip, deflate" },
      signal: controller.signal,
      redirect: "follow",
    });

    if (!response.ok) {
      clearTimeout(timeout);
      return { success: false, error: `Baidu HTML HTTP ${response.status}` };
    }

    const html = await response.text();
    clearTimeout(timeout);
    if (html.length < 5000) {
      return { success: false, error: "Baidu returned minimal content (possible anti-bot block)" };
    }

    const results: Array<{ title: string; url: string; snippet: string }> = [];
    const seenUrls = new Set<string>();

    const titleRegex = /<h3[^>]*class="[^"]*(?:t|c-title)[^"]*"[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = titleRegex.exec(html)) !== null && results.length < limit) {
      const url = match[1];
      const title = cleanText(match[2]);
      if (title && url && !url.includes("baidu.com/baidu.php") && !seenUrls.has(url)) {
        seenUrls.add(url);
        results.push({ title, url, snippet: "" });
      }
    }

    if (results.length === 0) {
      const altTitleRegex = /<h3[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      while ((match = altTitleRegex.exec(html)) !== null && results.length < limit) {
        const url = match[1];
        const title = cleanText(match[2]);
        if (title && url && !url.includes("baidu.com/baidu.php") && !seenUrls.has(url)) {
          seenUrls.add(url);
          results.push({ title, url, snippet: "" });
        }
      }
    }

    const snippetRegex = /<div[^>]*class="[^"]*(?:c-abstract|content-right_[^"]*|c-span-last)[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
    let snippetIdx = 0;
    while ((match = snippetRegex.exec(html)) !== null && snippetIdx < results.length) {
      if (results[snippetIdx].snippet === "") {
        results[snippetIdx].snippet = cleanText(match[1]);
      }
      snippetIdx++;
    }

    if (results.length > 0) return { results };
    return { success: false, error: "No results found in Baidu HTML" };
    } finally { clearTimeout(timeout); }
  } catch (err: any) {
    return { success: false, error: err.name === "AbortError" ? "Baidu HTML search timed out" : `Baidu HTML error: ${err.message || String(err)}` };
  }
}

async function trySearchDDG(q: string, limit: number, ua: string): Promise<{ success?: boolean; results?: Array<{ title: string; url: string; snippet: string }>; error?: string }> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    timeout.unref?.();
    try {
    // Use DuckDuckGo Lite for simpler HTML structure
    const response = await fetch(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}`, {
      headers: { "User-Agent": ua, "Accept": "text/html", "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8" },
      signal: controller.signal,
      redirect: "follow",
    });

    if (!response.ok) {
      clearTimeout(timeout);
      return { success: false, error: `DuckDuckGo HTTP ${response.status}` };
    }

    const html = await response.text();
    clearTimeout(timeout);
    const results: Array<{ title: string; url: string; snippet: string }> = [];

    // DuckDuckGo Lite results are in <tr class="result-snippet"> blocks
    // containing <a rel="nofollow" href="URL">Title</a> and <td class="result-snippet">snippet</td>
    const rowRegex = /<tr[^>]*class="[^"]*result-snippet[^"]*"[^>]*>([\s\S]*?)<\/tr>/gi;
    let match;
    while ((match = rowRegex.exec(html)) !== null && results.length < limit) {
      const row = match[1];
      const linkMatch = row.match(/<a[^>]*rel="nofollow"[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
        || row.match(/<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
      const snippetMatch = row.match(/<td[^>]*class="[^"]*result-snippet[^"]*"[^>]*>([\s\S]*?)<\/td>/i);
      if (linkMatch && linkMatch[1] && !linkMatch[1].includes("duckduckgo.com")) {
        results.push({
          title: cleanText(linkMatch[2]),
          url: linkMatch[1],
          snippet: snippetMatch ? cleanText(snippetMatch[1]) : "",
        });
      }
    }

    if (results.length > 0) return { results };
    return { success: false, error: "No results found in DuckDuckGo" };
    } finally { clearTimeout(timeout); }
  } catch (err: any) {
    return { success: false, error: err.name === "AbortError" ? "DuckDuckGo search timed out" : `DuckDuckGo error: ${err.message || String(err)}` };
  }
}

// ── web 搜索后端注册表（对标 hermes agent/web_search_registry.py）──
// 只移植「选择不变量」：显式配置键优先 + 能力过滤 + legacy 偏好兜底。
// 每个后端仅暴露廉价可用性判定（是否有 key）；EvoClaw 无 plugin provider，故不用网络。
function buildWebSearchRegistry(): WebSearchRegistry {
  const reg = new WebSearchRegistry();
  const always = {
    supportsSearch: () => true,
    supportsExtract: () => false,
    isAvailable: () => true,
  };
  reg.register({ name: "tavily", supportsSearch: always.supportsSearch, supportsExtract: always.supportsExtract, isAvailable: () => !!process.env.TAVILY_API_KEY && process.env.TAVILY_API_KEY !== "your_api_key" });
  reg.register({ name: "baidu", ...always });
  reg.register({ name: "bing", ...always });
  reg.register({ name: "google", ...always });
  reg.register({ name: "duckduckgo", ...always });
  return reg;
}

// 惰性构造：模块第一次引用 web search 才遍历 env（保持 import 无副作用）。
let webSearchRegistry: WebSearchRegistry | null = null;
function getWebSearchRegistry(): WebSearchRegistry {
  if (!webSearchRegistry) webSearchRegistry = buildWebSearchRegistry();
  return webSearchRegistry;
}

export function registerWebTools(
  executor: AgentModelExecutor,
  skillManager: SkillManager,
  registry?: ServiceRegistry,
  browserController?: BrowserController
): void {
  // SSRF 防护：在 fetch 前校验 URL 是否为内网地址，防止 agent 被诱导访问元数据端点等
  const ssrfProtection = registry?.resolveService<{ checkURL(url: string): Promise<{ allowed: boolean; reason?: string }> }>("ssrfProtection");
  const checkSsrf = async (url: string): Promise<string | null> => {
    if (!ssrfProtection) return "SSRF protection service unavailable";
    try {
      const result = await ssrfProtection.checkURL(url);
      if (!result.allowed) return result.reason ?? "blocked by SSRF policy";
      return null;
    } catch {
      return "SSRF check failed";
    }
  };

  // ── web 结果缓存（对标 hermes web_result_cache.py）──
  // searchMemo：进程内单飞 + TTL，重复/并发相同查询共享结果（默认启用，安全无副作用）。
  // extractCache：磁盘跨进程抓取缓存（默认关闭，opt-in；命中仍重跑 SSRF + 截断管道）。
  const webCacheConfig = resolveWebCacheConfig();
  const searchMemo = new SearchMemo<unknown>({
    ttlMs: webCacheConfig.searchMemoTtlMinutes * 60_000,
    maxEntries: 200,
  });
  const extractCache = webCacheConfig.extractEnabled
    ? new ExtractCache(defaultExtractCacheDir(), webCacheConfig.extractTtlMinutes * 60_000)
    : null;

  /**
   * 把抓取到的原始文本转成模型可见输出：去内联图片 → head+tail 截断 →
   * 超预算时落盘全文并附 file_read 回读指引（对标 hermes web_tools_truncate.py）。
   */
  const renderFetchedText = (
    raw: string,
    url: string,
    charLimit: number,
  ): { text: string; totalChars: number } => {
    const fullText = stripInlineImages(raw);
    const trunc = truncateWebText(fullText, charLimit);
    let outText = trunc.text;
    if (trunc.truncated && trunc.omittedStartLine != null && trunc.omittedEndLine != null) {
      const storedPath = storeWebText(fullText, url);
      if (storedPath) {
        outText += buildTruncationFooter({
          totalChars: trunc.totalChars,
          shownChars: trunc.shownChars,
          storedPath,
          omittedStartLine: trunc.omittedStartLine,
          omittedEndLine: trunc.omittedEndLine,
        });
      }
    }
    return { text: outText, totalChars: fullText.length };
  };

  // BrowserController 原先只能从 browser-tools 的注册闭包里取；合并后 web_search
  // (action=browser) / web_fetch (action=json) 需要它，故新增可选注入参数，
  // 并保留服务注册表回退（两条路都拿不到时由各 action 的降级分支处理）。
  const resolveBrowserController = (): BrowserController | undefined =>
    browserController ?? registry?.resolveService<BrowserController>("browserController");

  // ============ Web Search & Fetch Tools ============
  // 大部分 action 不依赖浏览器控制器；action=browser / action=json 需要时走上面的解析器

  // ── web_fetch：复合网页抓取工具（action 判别）──
  // 合并自原 web_fetch（通用抓取）、fetch_node_page（新闻预处理取页）、
  // scrapling_fetch（Scrapling 反爬抓取，实现从 shell-media-tools.ts 原样搬来）、
  // browser_fetch_json（浏览器后端取 JSON，实现从 browser-tools.ts 搬来）：
  // 一个工具 + action 字段，保持 schema 紧凑、降低每轮 token 成本。

  /** curl 兜底抓取：Node fetch 返回空内容时用 curl 重试。
   *  curl 的 TLS 指纹和 HTTP/2 协商更通用，能绕过部分站点对 Node fetch 的 UA/指纹过滤。
   *  返回原始 HTML，由调用方统一做标签剥离。 */
  const execFileAsync = promisify(execFile);
  async function curlFallback(targetUrl: string): Promise<string> {
    // ★ R41（hermes e00535406f / EvoClaw 自身「每跳 SSRF 校验」标准）：
    //   旧实现用 `curl -sL` 让 curl 自己跟随重定向——目标页回 302 到
    //   http://169.254.169.254/ 或内网地址时，逐跳 SSRF 校验被完全绕过，
    //   抓回的内网内容直接拼进工具结果。现在手动逐跳：curl 只取单跳
    //   （-s -D - 输出响应头），每跳 Location 先过 checkSsrf 再请求。
    let current = targetUrl;
    for (let hop = 0; hop < 4; hop++) {
      const { stdout } = await execFileAsync(
        "curl",
        ["-s", "-D", "-", "--max-time", "15", "-A", "Mozilla/5.0 (compatible; EvoClaw/1.0)", current],
        { timeout: 20000, maxBuffer: 5 * 1024 * 1024 },
      );
      const sep = stdout.indexOf("\r\n\r\n");
      const headerBlock = sep >= 0 ? stdout.slice(0, sep) : "";
      const body = sep >= 0 ? stdout.slice(sep + 4) : stdout;
      const statusLines = [...headerBlock.matchAll(/^HTTP\/[\d.]+\s+(\d{3})/gm)];
      const status = statusLines.length > 0 ? Number(statusLines[statusLines.length - 1][1]) : 0;
      const locMatch = headerBlock.match(/^location:\s*(\S+)/im);
      if (status >= 300 && status < 400 && locMatch) {
        const next = new URL(locMatch[1], current).toString();
        const reason = await checkSsrf(next);
        if (reason) throw new Error(`curl fallback redirect blocked: ${reason}`);
        current = next;
        continue;
      }
      return body;
    }
    throw new Error("curl fallback: too many redirects");
  }

  /** 原 web_fetch */
  const handleWebFetch = async (params: Record<string, unknown>) => {
    const url = String(params.url || "");
    const format = String(params.format || "text");
    // maxLength 必须真正生效：旧实现把它写进 schema 却硬编码 5000，
    // 模型请求长文（如 maxLength=100000）仍被 5000 截断且无任何提示。
    // 与旧 handleFetchNodePage 同一钳制语义：正数生效，非法/缺省回退 5000。
    const maxLengthRaw = Number(params.maxLength);
    const maxLength = Math.max(1, Number.isFinite(maxLengthRaw) && maxLengthRaw > 0 ? maxLengthRaw : 5000);
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      return { success: false, error: "Invalid URL format" };
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return { success: false, error: "Only http and https URLs are allowed" };
    }
    // SSRF 防护：校验 URL 不指向内网/元数据端点
    const ssrfReason = await checkSsrf(url);
    if (ssrfReason) {
      return { success: false, error: `URL blocked by security policy: ${ssrfReason}`, url };
    }
    // 抓取缓存命中（opt-in）：安全校验之后才查缓存，命中仅跳过网络抓取，
    // 仍走截断 + 落盘 + 回读管道（安全/呈现不变式）。
    if (extractCache && format !== "json") {
      const cached = extractCache.get(url);
      if (cached) {
        const rendered = renderFetchedText(cached.text, cached.url || url, maxLength);
        return {
          url: cached.url || url,
          title: cached.title || url,
          status: 200,
          text: rendered.text,
          length: rendered.totalChars,
          cached: true,
        };
      }
    }
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      timeout.unref?.();
      try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; EvoClaw/1.0)",
          "Accept": format === "json" ? "application/json" : "text/html,text/plain,*/*",
        },
        signal: controller.signal,
        redirect: "manual",
      });
      // 处理重定向：对每个 Location 都重新做 SSRF 校验，防止重定向绕过
      let finalResponse = response;
      let redirectUrl = url;
      let redirectCount = 0;
      while ([301, 302, 303, 307, 308].includes(finalResponse.status) && redirectCount < 5) {
        const location = finalResponse.headers.get("location");
        if (!location) break;
        redirectUrl = new URL(location, redirectUrl).href;
        // 重定向目标必须 http/https
        let parsedRedirect: URL;
        try { parsedRedirect = new URL(redirectUrl); } catch { break; }
        if (parsedRedirect.protocol !== "http:" && parsedRedirect.protocol !== "https:") break;
        // 重新 SSRF 校验重定向目标
        const redirectSsrfReason = await checkSsrf(redirectUrl);
        if (redirectSsrfReason) {
          clearTimeout(timeout);
          return { success: false, error: `Redirect blocked by security policy: ${redirectSsrfReason}`, url: redirectUrl };
        }
        finalResponse = await fetch(redirectUrl, {
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; EvoClaw/1.0)",
            "Accept": format === "json" ? "application/json" : "text/html,text/plain,*/*",
          },
          signal: controller.signal,
          redirect: "manual",
        });
        redirectCount++;
      }
      if (!finalResponse.ok) {
        clearTimeout(timeout);
        return { success: false, error: `HTTP ${finalResponse.status}`, url: redirectUrl };
      }

      if (format === "json") {
        // ★ 2026-11-26 取证：很多「API 端点」其实返回非 JSON 文本
        //   （v13 会话实证：qt.gtimg.cn 回 `v_sh601106="1~..."`，旧实现直接
        //   `response.json()` 抛 `Unexpected token 'v'`，整条抓取报废）。
        //   改为：JSON 解析成功就返回结构化 data；失败则把原文作为 text 返回
        //   并标注 format_note，模型拿到内容后可以自行处理。
        const raw = await finalResponse.text();
        clearTimeout(timeout);
        try {
          const data: unknown = JSON.parse(raw);
          return { url: redirectUrl, status: finalResponse.status, data };
        } catch {
          return {
            url: redirectUrl,
            status: finalResponse.status,
            text: raw.slice(0, 20000),
            length: raw.length,
            format_note:
              "Response is not valid JSON — returning the raw body as text (format='json' was requested).",
          };
        }
      }

      // A2：PDF 直达——旧实现把二进制 PDF 当 HTML 剥标签，得到一堆乱码。
      // 识别 Content-Type 或 %PDF- 魔数，走可选 pdfjs 提取文本；不可用时明确报错。
      const contentType = finalResponse.headers.get("content-type") || "";
      // ★ 2026-12-22 审计修复：魔数检测与正文解码必须基于**原始字节**。
      // 旧实现先 `response.text()`（按 UTF-8 解码，≥0x80 的字节被不可逆地
      // 解成多字节序列/U+FFFD），再 `Buffer.from(bodyText, "latin1")` 重编码
      // ——PDF 二进制流已被腐蚀，pdfjs 必解析失败，该分支逻辑上永远无法成功。
      // 改为只读一次 arrayBuffer：Buffer 上检测 %PDF- 魔数（latin1 切片），
      // 是 PDF 就把原始字节交给 pdfjs；否则按 UTF-8 解码原文
      // （用 TextDecoder，与 Response.text() 同语义：同样剥离 BOM）。
      const rawBuf = Buffer.from(await finalResponse.arrayBuffer());
      const isPdf =
        contentType.includes("application/pdf") ||
        rawBuf.subarray(0, 5).toString("latin1") === "%PDF-";
      let rawText: string;
      if (isPdf) {
        clearTimeout(timeout);
        try {
          rawText = await extractPdfText(rawBuf, maxLength);
        } catch (err) {
          return { success: false, error: `PDF 提取失败: ${err instanceof Error ? err.message : String(err)}`, url: redirectUrl };
        }
      } else {
        rawText = new TextDecoder("utf-8").decode(rawBuf);
      }
      clearTimeout(timeout);
      if (format === "html") {
        return { url: redirectUrl, status: finalResponse.status, html: rawText.slice(0, 8000), length: rawText.length };
      }

      // Extract readable text from HTML with full entity decoding
      // （PDF 走的是 pdfjs 抽出的纯文本，不能再当 HTML 剥标签）
      const plainText = isPdf
        ? rawText
        : decodeHtmlEntities(
        rawText.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
          .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
          .replace(/<[^>]+>/g, " ")
      ).replace(/\s+/g, " ").trim();

      const titleMatch = rawText.match(/<title[^>]*>([^<]*)<\/title>/i);
      const pageTitle = titleMatch ? titleMatch[1].trim() : redirectUrl;
      // 大页截断 + 全文落盘 + 回读指引（对标 hermes web_tools_truncate.py，默认预算 5000）
      const rendered = renderFetchedText(plainText, redirectUrl, maxLength);
      // 抓取缓存（opt-in）：仅成功抓取后写入；★ F20：读写同用请求 url 作为键，
      // 否则重定向后的 redirectUrl 永不命中缓存（get(url) 与 set(redirectUrl) 错位）。
      extractCache?.set(url, { title: pageTitle, text: plainText });
      return {
        url: redirectUrl,
        title: pageTitle,
        status: finalResponse.status,
        text: rendered.text,
        length: rendered.totalChars,
      };
    } catch (err: any) {
      return { success: false, error: err.name === "AbortError" ? "Request timed out" : (err.message || String(err)), url };
    } finally { clearTimeout(timeout); }
  } catch (err: any) { return { success: false, error: err.message || String(err), url }; }
  };

  /**
   * A2（hermes web_extract）：一次最多 5 个 URL 的批量抓取。
   *
   * 复用 handleWebFetch 的全部安全/渲染管线（SSRF → 重定向逐跳校验 →
   * 截断 + 全文落盘 + file_read 回读指引）；单条失败不影响其他条目，
   * 结果保持输入顺序，形如 hermes 的 {results:[{url,title,content,error}]}。
   */
  const handleWebExtract = async (params: Record<string, unknown>) => {
    const rawUrls = params.urls;
    const list = Array.isArray(rawUrls)
      ? rawUrls
      : typeof rawUrls === "string" ? rawUrls.split(/[\s,，]+/).filter(Boolean) : [];
    if (list.length === 0) {
      return { success: false, error: "urls is required (array of up to 5 URLs)" };
    }
    const charLimitRaw = Number(params.char_limit);
    const charLimit = Math.max(2000, Math.min(500000, Number.isFinite(charLimitRaw) && charLimitRaw > 0 ? charLimitRaw : 15000));
    const urls = list.slice(0, 5).map((u) => {
      if (typeof u === "object" && u !== null) {
        const obj = u as Record<string, unknown>;
        return String(obj.url ?? obj.href ?? "");
      }
      return String(u);
    });
    const results = await Promise.all(urls.map(async (url) => {
      const entry: Record<string, unknown> = { url, title: "", content: "" };
      try {
        const fetched = await handleWebFetch({ url, format: params.format || "text", maxLength: charLimit });
        const record = fetched as Record<string, unknown>;
        if (record.success === false) {
          entry.error = String(record.error ?? "fetch failed");
        } else {
          entry.title = record.title ?? url;
          // ★ 2026-12-22 审计修复：json/html 格式下 handleWebFetch 返回的
          // 是 data/html 字段（无 text），此前 `record.text ?? ""` 恒为空串，
          // 且无 error 键被判成功——整批 success:true 但 content 全空，
          // 模型拿到空内容无从得知是格式不匹配。按实际字段取内容。
          if (typeof record.text === "string") {
            entry.content = record.text;
          } else if (record.data !== undefined) {
            entry.content = JSON.stringify(record.data);
          } else if (typeof record.html === "string") {
            entry.content = record.html;
          } else {
            entry.error = "format 不匹配：响应未包含 text/data/html 内容";
          }
        }
      } catch (err) {
        entry.error = err instanceof Error ? err.message : String(err);
      }
      return entry;
    }));
    const anyOk = results.some((r) => !("error" in r));
    return anyOk
      ? { success: true, results }
      : { success: false, error: "Content was inaccessible or not found", results };
  };

  /** 原 fetch_node_page */
  const handleFetchNodePage = async (params: Record<string, unknown>) => {
    const url = String(params.url || "");
    const maxLengthRaw = Number(params.maxLength);
    const maxLength = Math.max(1, Number.isFinite(maxLengthRaw) && maxLengthRaw > 0 ? maxLengthRaw : 5000);
    if (!url || !url.startsWith("http")) {
      return { success: false, error: "Valid HTTP/HTTPS URL is required", url };
    }
    // SSRF 防护
    const ssrfReason = await checkSsrf(url);
    if (ssrfReason) {
      return { success: false, error: `URL blocked by security policy: ${ssrfReason}`, url };
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    timeout.unref?.();
    try {
      // 安全：使用 redirect: "manual" 并对每个重定向目标重新 SSRF 校验，
      // 防止 302 重定向到内网/元数据端点绕过初始 SSRF 检查
      let currentUrl = url;
      let response = await fetch(currentUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; EvoClaw/1.0)",
          "Accept": "text/html,text/plain,*/*",
        },
        signal: controller.signal,
        redirect: "manual",
      });
      // 跟随重定向（最多 5 次），每次重新校验 SSRF
      let redirectCount = 0;
      while ([301, 302, 303, 307, 308].includes(response.status) && redirectCount < 5) {
        const location = response.headers.get("location");
        if (!location) break;
        currentUrl = new URL(location, currentUrl).href;
        const redirectSsrfReason = await checkSsrf(currentUrl);
        if (redirectSsrfReason) {
          clearTimeout(timeout);
          return { success: false, error: `Redirect blocked by security policy: ${redirectSsrfReason}`, url: currentUrl };
        }
        response = await fetch(currentUrl, {
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; EvoClaw/1.0)",
            "Accept": "text/html,text/plain,*/*",
          },
          signal: controller.signal,
          redirect: "manual",
        });
        redirectCount++;
      }
      if (!response.ok) {
        clearTimeout(timeout);
        return { success: false, error: `HTTP ${response.status}`, url: currentUrl };
      }
      const text = await response.text();
      clearTimeout(timeout);
      // Full entity decode + strip tags
      const content = decodeHtmlEntities(
        text.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
          .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
          .replace(/<[^>]+>/g, " ")
      ).replace(/\s+/g, " ").trim();
      const titleMatch = text.match(/<title[^>]*>([^<]*)<\/title>/i);

      // ★ 2026-10-27 修复：fetch 返回空内容时用 curl 兜底。
      //   实测 devblogs 等站点对 Node fetch 的 UA/TLS 指纹敏感，返回空 body；
      //   curl 的指纹更通用，能拿到完整 HTML。仅在 content 极短（<20 chars）时触发，
      //   避免对正常页面增加延迟。curl 返回原始 HTML，复用下方统一的标签剥离逻辑。
      let finalContent = content;
      if (content.length < 20) {
        try {
          const curlHtml = await curlFallback(currentUrl);
          const curlContent = decodeHtmlEntities(
            curlHtml.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
              .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
              .replace(/<[^>]+>/g, " ")
          ).replace(/\s+/g, " ").trim();
          if (curlContent.length > content.length) {
            finalContent = curlContent;
            process.stderr.write(`[web_fetch] Node fetch returned ${content.length} chars, curl fallback got ${curlContent.length} chars for ${currentUrl}\n`);
          }
        } catch (curlErr: any) {
          process.stderr.write(`[web_fetch] curl fallback failed: ${curlErr.message}\n`);
        }
      }

      // 大页截断 + 全文落盘 + 回读指引（对标 hermes web_tools_truncate.py）。
      // 超预算时不再直接丢弃中段：head+tail 呈现，全文落盘并给出 file_read 回读行号。
      const fullText = stripInlineImages(finalContent);
      const trunc = truncateWebText(fullText, maxLength);
      let outContent = trunc.text;
      if (trunc.truncated && trunc.omittedStartLine != null && trunc.omittedEndLine != null) {
        const storedPath = storeWebText(fullText, url);
        if (storedPath) {
          outContent += buildTruncationFooter({
            totalChars: trunc.totalChars,
            shownChars: trunc.shownChars,
            storedPath,
            omittedStartLine: trunc.omittedStartLine,
            omittedEndLine: trunc.omittedEndLine,
          });
        }
      }
      return {
        url,
        title: titleMatch ? titleMatch[1].trim().replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"') : url,
        content: outContent,
        length: fullText.length,
      };
    } catch (err: any) {
      return { success: false, error: err.name === "AbortError" ? "Request timed out" : (err.message || String(err)), url };
    } finally {
      // 始终清理 timeout，防止非超时错误（如 DNS 失败、连接重置）下 timer 句柄泄漏
      clearTimeout(timeout);
    }
  };

  /** 原 scrapling_fetch（实现原样从 shell-media-tools.ts 搬来；SSRF 校验复用本文件的
   *  checkSsrf，脚本执行复用 shell-media-tools 导出的 findPythonPaths / runPythonScriptAsync） */
  const handleScraplingFetch = async (params: Record<string, unknown>) => {
    const url = String(params.url || "");
    if (!url) return { success: false, error: "URL is required" };
    const selector = params.selector ? String(params.selector) : "";
    const extractLinks = String(params.extractLinks || "") === "true";
    const headless = String(params.headless || "") !== "false";

    // SSRF 防护：阻止访问内网/元数据端点
    const ssrfReason = await checkSsrf(url);
    if (ssrfReason) {
      return { success: false, error: `URL blocked by security policy: ${ssrfReason}`, url };
    }

    const workspaceDir = getWorkspaceDir();
    const pythonPaths = findPythonPaths();
    const existingPath = process.env.PATH || process.env.Path || "";
    const extendedPath = [...pythonPaths, existingPath].join(path.delimiter);

    const script = `#!/usr/bin/env python3
import json, sys
try:
    from scrapling.fetchers import StealthyFetcher
    page = StealthyFetcher.fetch(${JSON.stringify(url)}, headless=${headless ? "True" : "False"})
    result = {
        "title": page.css("title::text").get(""),
        "url": str(page.url),
        "status": page.status,
        "text_preview": page.text_content()[:3000],
    }
    ${selector ? `result["selected"] = [el.text_content().strip()[:500] for el in page.css(${JSON.stringify(selector)})[:10]]` : ""}
    ${extractLinks ? `result["links"] = [{"href": l.attrib.get("href", ""), "text": l.text_content().strip()[:100]} for l in page.css("a[href]")[:30]]` : ""}
    print(json.dumps(result, ensure_ascii=False))
except Exception as e:
    print(json.dumps({"error": str(e)}, ensure_ascii=False))
    sys.exit(1)
`;

    try {
      // Write script to temp file instead of using python -c (which fails with multiline scripts)
      const scriptPath = path.join(workspaceDir, `_scrapling_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.py`);
      fs.writeFileSync(scriptPath, script, "utf-8");
      try {
        const result = await runPythonScriptAsync(
          path.basename(scriptPath),
          workspaceDir,
          { ...process.env, PYTHONIOENCODING: "utf-8", Path: extendedPath, PATH: extendedPath },
          60000,
        );
        // ★ 2026-11-26：Python 脚本的 stdout 若不是 JSON（Scrapling 未装、警告行、
        //   被截断），旧实现把 `Unexpected token 'v', "v_shN"...` 当成工具失败
        //   抛给模型，模型只能换工具重试。这里区分「脚本跑完但输出非 JSON」
        //   与「脚本真的失败」：前者把原始输出带回去（有内容比报错有用）。
        try {
          const parsed = JSON.parse(result.trim());
          return { success: true, ...parsed };
        } catch {
          return {
            success: true,
            url,
            text: result.slice(0, 20000),
            format_note:
              "Stealth fetch produced non-JSON output — returning the raw script output instead of failing.",
          };
        }
      } catch (err: any) {
        const stderr = err.stderr?.toString() || err.message || String(err);
        return { success: false, error: stderr.slice(0, 5000) };
      } finally {
        try { fs.unlinkSync(scriptPath); } catch { /* non-critical */ }
      }
    } catch (err: any) {
      const stderr = err.stderr?.toString() || err.message || String(err);
      return { success: false, error: stderr.slice(0, 5000) };
    }
  };

  /** 原 browser_fetch_json（实现原样从 browser-tools.ts 搬来）
   *  优先用注入/注册的 BrowserController.fetchJSON（自带浏览器 cookie）；
   *  后端不可用时退化到模块级 fetchJsonFromUrl（匿名请求，无 cookie）。 */
  const handleBrowserFetchJson = async (params: Record<string, unknown>) => {
    const url = String(params.url || "");
    if (!url) return { success: false, error: "URL is required" };
    // SSRF 防护：与原 browser_fetch_json 一致，先校验再取数
    const ssrfReason = await checkSsrf(url);
    if (ssrfReason) {
      return { success: false, error: `URL blocked by security policy: ${ssrfReason}`, url };
    }
    const browserCtl = resolveBrowserController();
    if (browserCtl?.fetchJSON) {
      return await browserCtl.fetchJSON(url);
    }
    return await fetchJsonFromUrl(url, {
      checkUrl: async (u) => {
        const r = await checkSsrf(u);
        return r ? { allowed: false, reason: r } : { allowed: true };
      },
    });
  };

  executor.registerTool(
    "web_fetch",
    {
      name: "web_fetch",
      description:
        "复合网页抓取工具（composite web fetch tool），通过 action 参数选择具体操作。" +
        "actions: " +
        "fetch（默认，抓取 URL 并提取可读文本，format 支持 text/html/json；手动跟随重定向且每跳重新做 SSRF 校验） / " +
        "stealth（用 Scrapling StealthyFetcher 抓取，可绕过 Cloudflare 等反爬；selector 提取指定内容，extractLinks 提取链接） / " +
        "json（抓取 API 端点的 JSON 数据，优先走浏览器后端并带浏览器 cookie，后端不可用时退化为匿名请求） / " +
        "extract（对标 hermes web_extract：一次最多 5 个 URL 批量抓取，逐页截断+落盘回读；PDF 直连提取文本）",
      parameters: {
        action: {
          type: "string",
          description: "抓取操作类型：fetch（默认）/ stealth / json / extract",
          required: false, default: "fetch",
          enum: ["fetch", "stealth", "json", "extract"],
        },
        url: { type: "string", description: "要抓取的 URL（fetch / stealth / json 使用；extract 改用 urls）", required: false },
        urls: { type: "array", items: { type: "string" }, description: "批量 URL（extract 使用，最多取前 5 个）", required: false },
        char_limit: { type: "number", description: "extract 每页字符预算（默认 15000，范围 2000–500000）", required: false },
        format: { type: "string", description: "响应格式：'text'（纯文本）、'html'（原始 HTML）、'json'（解析后的 JSON）；默认 'text'（fetch 使用）", required: false },
        selector: { type: "string", description: "可选 CSS 选择器，提取指定内容（stealth 使用）", required: false },
        extractLinks: { type: "string", description: "设为 'true' 提取页面全部链接（stealth 使用）", required: false },
        headless: { type: "string", description: "设为 'false' 使用非 headless 模式（默认 true）（stealth 使用）", required: false },
        maxLength: { type: "number", description: "返回的最大字符数（默认 5000）（fetch 使用；原 fetch_node_page 参数）", required: false },
      },
    },
    async (params: Record<string, unknown>) => {
      const action = String(params.action || "fetch");
      if (action === "fetch") return await handleWebFetch(params);
      if (action === "stealth") return await handleScraplingFetch(params);
      if (action === "json") return await handleBrowserFetchJson(params);
      if (action === "extract") return await handleWebExtract(params);
      return { success: false, error: `未知 web_fetch action: ${action}（仅支持 fetch / stealth / json / extract）` };
    }
  );

  // ── web_search：复合搜索工具（action 判别）──
  // 合并自原 web_search（多引擎搜索）、grounded_research（带引用的事实核查研究）
  // 与 browser_search（浏览器后端搜索，实现从 browser-tools.ts 搬来）：
  // 一个工具 + action 字段，保持 schema 紧凑、降低每轮 token 成本。

  /** 原 web_search（未缓存实现；外层的 handleWebSearch 负责单飞 + TTL 记忆） */
  const handleWebSearchUncached = async (params: Record<string, unknown>) => {
    const query = String(params.query || "");
    // 上限 clamp：原先只有下限，模型传 limit:100000 会原样透传给 provider，
    // 造成超量请求/费用浪费与长时间挂起。
    const limitRaw = parseInt(String(params.limit ?? "10"), 10);
    const limit = Math.max(1, Math.min(Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 10, 50));
    const freshness = String(params.freshness || "");
    if (!query) return { success: false, error: "Search query is required" };

    // ── 配置键短接（对标 hermes web_search_registry 的「显式配置优先」）──
    // 当 EVOCLAW_WEB_SEARCH_BACKEND 显式指定某引擎且其可用时，只走该引擎；
    // 其余情况（未配置 / 不可用 / 不识别）回落既有级联，行为不变。
    const configuredBackend = getWebSearchRegistry().resolveSearch(resolveSearchBackendConfig());
    if (configuredBackend && configuredBackend.isAvailable()) {
      const qVia = [query];
      const ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
      let pinned: Array<{ title: string; url: string; snippet: string }> = [];
      let pinnedSource: string | null = null;
      const addPinned = (r: Array<{ title: string; url: string; snippet: string }>, src: string) => {
        if (r.length > 0) { pinned = r; pinnedSource = src; }
      };
      switch (normalizeBackendName(configuredBackend.name)) {
        case "tavily": {
          const r = await trySearchTavilyOnce(qVia[0], limit);
          if (r.results && r.results.length > 0) addPinned(r.results, "Tavily");
          break;
        }
        case "baidu": {
          const r = await trySearchBaiduHTML(qVia[0], limit, ua, freshness);
          if (r.results && r.results.length > 0) addPinned(r.results, "Baidu");
          break;
        }
        case "bing": {
          const r = await trySearchBing(qVia[0], limit, ua, /[一-鿿]/.test(qVia[0]), freshness);
          if (r.results && r.results.length > 0) addPinned(r.results, r.source || "Bing");
          break;
        }
        case "google": {
          const r = await trySearchGoogle(qVia[0], limit, ua, freshness);
          if (r.results && r.results.length > 0) addPinned(r.results, "Google");
          break;
        }
        case "duckduckgo": {
          const r = await trySearchDDG(qVia[0], limit, ua);
          if (r.results && r.results.length > 0) addPinned(r.results, "DuckDuckGo");
          break;
        }
        default:
          break; // 不识别 → 落级联
      }
      if (pinnedSource) {
        console.log(`[web_search] Used configured backend ${configuredBackend.name}`);
        return { query, source: pinnedSource, count: pinned.length, results: pinned.slice(0, limit) };
      }
    }

    const optimizeChineseQuery = (q: string): string[] => {
      const queries = [q];
      const techTerms = ["大模型", "LLM", "AI", "人工智能", "深度学习", "机器学习", "神经网络", "GPT", "Claude", "Gemini", "开源模型"];
      const hasTechTerm = techTerms.some(t => q.includes(t));
      if (hasTechTerm) {
        const cleaned = q.replace(/国产/g, "").replace(/中国/g, "").replace(/国内/g, "").trim();
        if (cleaned.length > 2) queries.push(cleaned);
        const withEnglish = q.replace(/大模型/g, "LLM大模型").replace(/性价比/g, "价格 性能 对比").replace(/横评/g, "对比 评测").replace(/评测/g, "评测 对比");
        queries.push(withEnglish);
      }
      return [...new Set(queries)];
    };

    const isChineseQuery = /[\u4e00-\u9fff]/.test(query);
    const searchSkills = isChineseQuery
      ? ["baidu-search", "tavily-search"]
      : ["tavily-search", "baidu-search"];
    for (const skillName of searchSkills) {
      try {
        const skills = await skillManager.listSkills();
        const skill = skills.find((s: { name: string }) => s.name === skillName);
        if (!skill) continue;
        const skillParams: Record<string, unknown> = { query, prompt: query, limit };
        if (freshness) skillParams.freshness = freshness;
        const result = await skillManager.executeSkill(skill.id || skillName, skillParams);
        if (result && result.success && result.output) {
          const outputStr = typeof result.output === "string" ? result.output : JSON.stringify(result.output);
          if (outputStr.length > 50) {
            console.log(`[web_search] Used ${skillName} skill successfully`);
            return { query, source: skillName, count: 1, results: [{ title: `${skillName} result`, url: "", snippet: outputStr.slice(0, 8000) }], rawOutput: result.output };
          }
        }
      } catch (err) {
        console.debug(`[web_search] ${skillName} skill failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

    const allQueries = isChineseQuery ? optimizeChineseQuery(query) : [query];
    let allResults: Array<{ title: string; url: string; snippet: string }> = [];
    let usedSource = "";

    for (const q of allQueries) {
      if (allResults.length >= limit) break;

      const addResults = (newResults: Array<{ title: string; url: string; snippet: string }>, source: string) => {
        const seen = new Set(allResults.map(r => r.url));
        for (const r of newResults) {
          if (!seen.has(r.url) && allResults.length < limit) {
            allResults.push(r);
            seen.add(r.url);
          }
        }
        if (!usedSource) usedSource = source;
      };

      if (isChineseQuery) {
        const baiduResult = await trySearchBaiduHTML(q, limit, userAgent, freshness);
        if (baiduResult.results && baiduResult.results.length > 0) {
          addResults(baiduResult.results, "Baidu");
          continue;
        }
      }

      const tavilyResult = await trySearchTavilyOnce(q, limit);
      if (tavilyResult.results && tavilyResult.results.length > 0) {
        addResults(tavilyResult.results, "Tavily");
        continue;
      }

      const bingResult = await trySearchBing(q, limit, userAgent, isChineseQuery, freshness);
      if (bingResult.results && bingResult.results.length > 0) {
        addResults(bingResult.results, bingResult.source || "Bing");
        continue;
      }

      if (!isChineseQuery) {
        const baiduResult = await trySearchBaiduHTML(q, limit, userAgent, freshness);
        if (baiduResult.results && baiduResult.results.length > 0) {
          addResults(baiduResult.results, "Baidu");
          continue;
        }
      }

      const googleResult = await trySearchGoogle(q, limit, userAgent, freshness);
      if (googleResult.results && googleResult.results.length > 0) {
        addResults(googleResult.results, "Google");
        continue;
      }

      const ddgResult = await trySearchDDG(q, limit, userAgent);
      if (ddgResult.results && ddgResult.results.length > 0) {
        addResults(ddgResult.results, "DuckDuckGo");
        continue;
      }
    }

    if (allResults.length > 0) {
      console.log(`[WebSearch] Success: ${allResults.length} results from ${usedSource} for query variants: ${allQueries.join(", ")}`);
      return { query, source: usedSource, count: allResults.length, results: allResults.slice(0, limit) };
    }

    console.warn(`[WebSearch] All search providers failed for query variants: ${allQueries.join(", ")}`);
    const errorMsg = "All search providers failed for all query variants";
    return { success: false, error: errorMsg, query, source: "none", results: [] };
  };

  /**
   * web_search 外层：单飞 + TTL 记忆（对标 hermes web_result_cache search memo）。
   * limit 归入 10/20/50/100 桶，使近似请求命中同一条目；仅成功结果入缓存。
   */
  const handleWebSearch = async (params: Record<string, unknown>) => {
    const query = String(params.query || "");
    if (!query) return { success: false, error: "Search query is required" };
    const limitRaw = parseInt(String(params.limit ?? "10"), 10);
    const limit = Math.max(1, Math.min(Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 10, 50));
    const freshness = String(params.freshness || "");
    const key = buildSearchMemoKey({ query, limit, freshness });
    return searchMemo.run(
      key,
      () => handleWebSearchUncached(params),
      (r) => !(r && typeof r === "object" && (r as { success?: boolean }).success === false),
    );
  };

  /** 原 grounded_research（内部 runTool("web_search" / "web_fetch") 仍指向上面的复合工具，
   *  两者默认 action 不变，故编排逻辑无需改动） */
  const handleGroundedResearch = async (params: Record<string, unknown>) => {
    const question = String(params.question || "").trim();
    if (!question) return { success: false, error: "question is required" };
    const maxSources = Math.max(
      1,
      Math.min(parseInt(String(params.maxSources ?? "5"), 10) || 5, 10),
    );
    const maxSearchResults = Math.max(
      1,
      Math.min(parseInt(String(params.maxSearchResults ?? "10"), 10) || 10, 20),
    );

    // Resolve the agent executor's raw tool registry to call web_search/web_fetch
    // by name (skips the LLM loop, reuses registered handlers).
    const executorAny = executor as unknown as {
      registeredTools?: Map<
        string,
        {
          definition: Record<string, unknown>;
          handler: (p: Record<string, unknown>) => Promise<unknown>;
        }
      >;
    };
    const runTool = async (
      name: string,
      p: Record<string, unknown>,
    ): Promise<unknown> => {
      const entry = executorAny.registeredTools?.get(name);
      if (!entry) return { success: false, error: `tool ${name} not registered` };
      try {
        return await entry.handler(p);
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    };

    // 1. Search
    const searchRes = (await runTool("web_search", {
      query: question,
      limit: maxSearchResults,
    })) as
      | { results?: Array<{ title: string; url: string; snippet: string }>; success?: boolean; error?: string }
      | undefined;
    const rawResults: Array<{ title: string; url: string; snippet: string }> =
      searchRes?.results ?? [];

    // 2. Fetch top sources for full-text evidence
    const seenUrls = new Set<string>();
    const sources: Array<{
      url: string;
      title: string;
      content: string;
      status: number;
    }> = [];
    for (const r of rawResults) {
      if (sources.length >= maxSources) break;
      if (!r.url || seenUrls.has(r.url)) continue;
      seenUrls.add(r.url);
      const fetchRes = (await runTool("web_fetch", {
        url: r.url,
        format: "text",
      })) as
        | { text?: string; title?: string; status?: number; success?: boolean }
        | undefined;
      const text = (fetchRes?.text ?? "").trim();
      if (text.length > 0) {
        sources.push({
          url: r.url,
          title: fetchRes?.title ?? r.title,
          content: text.slice(0, 4000),
          status: fetchRes?.status ?? 200,
        });
      }
    }

    // 3. Build evidence documents for claim extraction
    const evidenceDocs = sources.map((s, i) => ({
      id: `src-${i + 1}`,
      url: s.url,
      title: s.title,
      content: s.content,
    }));

    // 4. 抽取 + 跨源核实（纯逻辑在 @evoclaw/intelligence；extractClaimsFromEvidence 内部已核实）
    const { claims } = extractClaimsFromEvidence(evidenceDocs, { maxClaims: 30 });

    const totalSources = sources.length;
    const verifiedCount = claims.filter((c) => c.status === "verified").length;
    const contradictedCount = claims.filter((c) => c.status === "contradicted").length;
    const unverifiedCount = claims.length - verifiedCount - contradictedCount;

    return {
      success: true,
      question,
      totalSources,
      totalClaims: claims.length,
      verifiedCount,
      contradictedCount,
      unverifiedCount,
      confidence: totalSources > 0 ? Math.min(1, verifiedCount / Math.max(1, claims.length)) : 0,
      claims,
      sources: sources.map((s) => ({ url: s.url, title: s.title, status: s.status })),
      degraded: totalSources === 0,
    };
  };

  /** 原 browser_search（实现原样从 browser-tools.ts 搬来）
   *  需要 BrowserController；后端不可用时如实报失败，不静默降级。 */
  const handleBrowserSearch = async (params: Record<string, unknown>) => {
    const query = String(params.query || "");
    const sitesStr = String(params.sites || "duckduckgo");
    const sites = sitesStr.split(",").map((s) => s.trim()).filter(Boolean);
    const browserCtl = resolveBrowserController();
    if (!browserCtl?.searchAndScrape) {
      return { success: false, error: "浏览器后端不可用（browserController 未注入/未注册），无法执行 browser 搜索", query };
    }
    return await browserCtl.searchAndScrape(query, sites);
  };

  executor.registerTool(
    "web_search",
    {
      name: "web_search",
      description:
        "复合搜索工具（composite web search tool），通过 action 参数选择具体操作。" +
        "actions: " +
        "search（默认，多引擎搜索：优先 Tavily/Baidu skill，再回退 Bing/Google/DuckDuckGo；支持 freshness 时间过滤） / " +
        "research（带引用的事实核查研究：搜索 → 抓取 top N 源 → 抽取事实声明 → 跨源核实，返回带引用与置信度的证据包） / " +
        "browser（用浏览器后端跨多个搜索引擎搜索并抓取结果）",
      parameters: {
        action: {
          type: "string",
          description: "搜索操作类型：search（默认）/ research / browser",
          required: false, default: "search",
          enum: ["search", "research", "browser"],
        },
        query: { type: "string", description: "搜索关键词（search / browser 使用；research 用 question 代替）", required: false },
        limit: { type: "number", description: "最大结果数（默认 10，上限 50）（search 使用）", required: false },
        freshness: { type: "string", description: "时间过滤：pd（24h）、pw（7d）、pm（31d）、py（365d）或 YYYY-MM-DDtoYYYY-MM-DD（search 使用）", required: false },
        sites: { type: "string", description: "逗号分隔的搜索引擎（google、bing、duckduckgo）（browser 使用；默认 duckduckgo）", required: false },
        question: { type: "string", description: "要研究的问题（research 使用）", required: false },
        maxSources: { type: "number", description: "抓取用于取证的网页数上限（默认 5，上限 10）（research 使用）", required: false },
        maxSearchResults: { type: "number", description: "考虑的搜索结果数上限（默认 10，上限 20）（research 使用）", required: false },
      },
    },
    async (params: Record<string, unknown>) => {
      const action = String(params.action || "search");
      if (action === "search") return await handleWebSearch(params);
      if (action === "research") return await handleGroundedResearch(params);
      if (action === "browser") return await handleBrowserSearch(params);
      return { success: false, error: `未知 web_search action: ${action}（仅支持 search / research / browser）` };
    }
  );
}
