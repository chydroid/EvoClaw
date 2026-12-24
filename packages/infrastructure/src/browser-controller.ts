import * as fs from "node:fs";
import * as path from "node:path";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { ServiceRegistry, EventBus, getWorkspaceDir } from "@evoclaw/core";
import { SSRFProtection } from "@evoclaw/security";

export interface BrowserPage {
  url: string;
  title: string;
  status: number;
  headers: Record<string, string>;
}

export interface BrowserElement {
  tag: string;
  text: string;
  attributes: Record<string, string>;
  selector: string;
}

export interface NavigationResult {
  success: boolean;
  url: string;
  title: string;
  status: number;
  bodyPreview: string;
  /** 完整原始 HTML。findElements/getText 的 selector 匹配必须基于原始标签，
   *  bodyPreview 是剥掉标签后的预览文本，在其上做 class/id/tag 匹配恒为 0。 */
  rawHtml: string;
  links: Array<{ text: string; href: string }>;
  forms: Array<{ action: string; method: string; fields: string[] }>;
  error?: string;
}

export interface FormData {
  action: string;
  method: string;
  fields: Record<string, string>;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export class BrowserController {
  private static readonly MAX_COOKIES = 1000;
  /**
   * 按 host 隔离的 cookie 罐：host → (name → value)。
   * ★ 审计 2026-12-24（P1-1）：旧实现单一全局 Map，navigate 到 A 站捕获的 Set-Cookie
   *   会随后续任意站点的 navigate/submitForm/fetchJSON 一并发出——共享服务器实例上
   *   即跨站会话 cookie 泄漏。改为仅在**目标同 host** 时附带。
   */
  private cookiesByHost: Map<string, Map<string, string>> = new Map();
  private userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36 EvoClaw/1.0";
  private currentPage: NavigationResult | null = null;
  private tabs: Map<string, NavigationResult> = new Map();
  private activeTabId: string = "default";
  /** SSRF 防护：阻止浏览器导航到内网 IP / 元数据端点 */
  private ssrfProtection = new SSRFProtection();

  constructor(
    private registry: ServiceRegistry,
    private eventBus: EventBus
  ) {}

  setUserAgent(ua: string): void {
    this.userAgent = ua;
  }

  /** 无 host 上下文时存入默认桶（仅向后兼容显式 setCookie 调用；不参与任何请求） */
  setCookie(name: string, value: string, host?: string): void {
    const key = host ?? "";
    let jar = this.cookiesByHost.get(key);
    if (!jar) {
      jar = new Map();
      this.cookiesByHost.set(key, jar);
    }
    jar.set(name, value);
    this.enforceCookieLimit();
  }

  private enforceCookieLimit(): void {
    let total = 0;
    for (const jar of this.cookiesByHost.values()) total += jar.size;
    while (total > BrowserController.MAX_COOKIES) {
      const firstHost = this.cookiesByHost.keys().next().value;
      if (!firstHost) break;
      const jar = this.cookiesByHost.get(firstHost)!;
      const firstName = jar.keys().next().value;
      if (firstName) jar.delete(firstName);
      if (jar.size === 0) this.cookiesByHost.delete(firstHost);
      total--;
    }
  }

  /** 只返回与 url 同 host 的 cookie（跨站不泄漏） */
  private getCookieHeader(url: string): string {
    const host = BrowserController.hostOf(url);
    const jar = this.cookiesByHost.get(host);
    if (!jar) return "";
    return Array.from(jar.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  /** 为某个 URL 克隆 headers 并替换为该 host 专属的 Cookie（重定向跨站时防止泄漏） */
  private headersFor(url: string, base: Record<string, string>): Record<string, string> {
    const out = { ...base };
    const cookieHeader = this.getCookieHeader(url);
    if (cookieHeader) out["Cookie"] = cookieHeader;
    else delete out["Cookie"];
    return out;
  }

  private static hostOf(url: string): string {
    try {
      return new URL(url).host.toLowerCase();
    } catch {
      return "";
    }
  }

  /**
   * ★ R17：读本地文件为页面（file:// 导航）。
   *
   * 与 file_read 同谓词的 workspace 根约束：路径必须落在当前 workspace 根内
   * （含 symlink 逃逸检查），否则拒绝——SSRF checker 放行 file:// scheme 是
   * 有意的（本地页面是产品能力，hermes image_source/vision_tools 同款口径），
   * 路径遍历防护放在这里而不是 scheme 层。
   * 成功返回 NavigationResult（复用 extractLinks/extractForms 与网络路径同形）；
   * 任何失败（越界 / ENOENT / 非普通文件）返回 null，由 navigate 走网络路径报错。
   */
  private readLocalFilePage(url: string): NavigationResult | null {
    let filePath: string;
    try {
      filePath = fileURLToPath(url);
    } catch {
      return null;
    }
    // R31：用 path.isAbsolute 而非 startsWith("/")——Windows 上 fileURLToPath
    // 得到 "C:\..."，POSIX 式判断会让本地导航恒失效（功能完全不可用）。
    if (!filePath || !isAbsolute(filePath)) return null;
    const root = (() => {
      try {
        // 单点真相：与 file_read/shell_exec 同根的 workspace 解析
        return getWorkspaceDir();
      } catch {
        return null;
      }
    })();
    if (root && !this.pathInside(filePath, root)) {
      return {
        success: false,
        url,
        title: "",
        status: 0,
        bodyPreview: "",
        rawHtml: "",
        links: [],
        forms: [],
        error: `Local file navigation blocked: ${filePath} is outside the workspace root (${root}). Use a path inside the workspace or an http(s) URL.`,
      };
    }
    let body: string;
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile()) throw new Error("not a regular file");
      body = fs.readFileSync(filePath, "utf8");
    } catch (err) {
      return {
        success: false,
        url,
        title: "",
        status: 0,
        bodyPreview: "",
        rawHtml: "",
        links: [],
        forms: [],
        error: `Local file not readable: ${filePath} (${err instanceof Error ? err.message : String(err)}). Check the path exists and is inside the workspace.`,
      };
    }
    const titleMatch = body.match(/<title[^>]*>([^<]*)<\/title>/i);
    const title = (titleMatch?.[1] || filePath).trim();
    const bodyText = body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    return {
      success: true,
      url,
      title,
      status: 200,
      bodyPreview: bodyText.slice(0, 2000),
      // 与网络路径同上限（rawHtml 供 findElements/getText 匹配）
      rawHtml: body.slice(0, 200_000),
      links: this.extractLinks(body),
      forms: this.extractForms(body),
    };
  }

  /** filePath 是否落在 root 内（含 symlink 逃逸检查，file-tools 同谓词） */
  private pathInside(filePath: string, root: string): boolean {
    const normalizedRoot = path.resolve(root).replace(/[\\/]+$/, "");
    const resolved = path.resolve(filePath);
    if (resolved !== normalizedRoot && !resolved.startsWith(normalizedRoot + path.sep)) return false;
    // workspace 内 symlink 指向外部目录的逃逸检查（file-tools.ts 同款）。
    // 只对**已存在**的路径做 realpath——不存在的路径没有 symlink 可逃逸，
    // 误判成「越界」会把 ENOENT 误报成路径越权（下方 read 分支会给出
    // 正确的 Local file not readable）。
    try {
      fs.statSync(resolved); // 不存在则抛，落到下方 return true（交给 read 分支报错）
    } catch {
      return true;
    }
    try {
      const real = fs.realpathSync(resolved);
      const realRoot = fs.realpathSync(normalizedRoot);
      return real === realRoot || real.startsWith(realRoot + path.sep);
    } catch {
      return false;
    }
  }

  async navigate(url: string): Promise<NavigationResult> {
    try {
      // ★ R17：file:// 本地页面导航——SSRF checker 已放行 scheme，
      //   本地路径遍历由各工具的 workspace 根约束负责（对齐 hermes
      //   image_source / vision_tools 的 file:// 直读本地路径口径）。
      //   路径必须落在 workspace 根内（逃逸即拒绝），与 file_read 同谓词。
      if (url.startsWith("file://")) {
        const local = this.readLocalFilePage(url);
        if (local) return local;
      }

      const normalizedUrl = url.startsWith("http") ? url : `https://${url}`;

      // SSRF 防护：阻止导航到内网 IP / 元数据端点（如 169.254.169.254）
      const ssrfCheck = await this.ssrfProtection.checkURL(normalizedUrl);
      if (!ssrfCheck.allowed) {
        return {
          success: false,
          url: normalizedUrl,
          title: "",
          status: 0,
          bodyPreview: "",
          rawHtml: "",
          links: [],
          forms: [],
          error: `Blocked by SSRF protection: ${ssrfCheck.reason}`,
        };
      }

      const headers: Record<string, string> = {
        "User-Agent": this.userAgent,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      };

      const cookieHeader = this.getCookieHeader(normalizedUrl);
      if (cookieHeader) {
        headers["Cookie"] = cookieHeader;
      }

      const response = await fetch(normalizedUrl, {
        method: "GET",
        headers,
        // 手动处理重定向：对每个 3xx Location 执行 SSRF 二次检查，
        // 防止外部服务器 302 到内网/元数据端点绕过初始 URL 校验。
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });

      // 手动跟随重定向链（最多 5 跳），每跳都做 SSRF 检查
      let finalResponse = response;
      let currentUrl = normalizedUrl;
      let redirectCount = 0;
      while ([301, 302, 303, 307, 308].includes(finalResponse.status) && redirectCount < 5) {
        const location = finalResponse.headers.get("location");
        if (!location) break;
        const redirectUrl = new URL(location, currentUrl).toString();
        const redirectSsrf = await this.ssrfProtection.checkURL(redirectUrl);
        if (!redirectSsrf.allowed) {
          return {
            success: false,
            url: redirectUrl,
            title: "",
            status: finalResponse.status,
            bodyPreview: "",
            rawHtml: "",
            links: [],
            forms: [],
            error: `Blocked by SSRF protection on redirect: ${redirectSsrf.reason}`,
          };
        }
        currentUrl = redirectUrl;
        finalResponse = await fetch(redirectUrl, { method: "GET", headers: this.headersFor(redirectUrl, headers), redirect: "manual", signal: AbortSignal.timeout(30_000) });
        redirectCount++;
      }

      const body = await finalResponse.text();

      const titleMatch = body.match(/<title[^>]*>([^<]*)<\/title>/i);
      const title = titleMatch ? titleMatch[1].trim() : currentUrl;

      const setCookie = finalResponse.headers.get("set-cookie");
      if (setCookie) {
        const match = setCookie.match(/^([^=]+)=([^;]+)/);
        if (match) {
          this.setCookie(match[1], match[2], BrowserController.hostOf(currentUrl));
        }
      }

      const links = this.extractLinks(body);
      const forms = this.extractForms(body);

      const bodyText = body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      const bodyPreview = bodyText.slice(0, 2000);

      const result: NavigationResult = {
        success: finalResponse.ok,
        url: currentUrl,
        title,
        status: finalResponse.status,
        bodyPreview,
        // 上限 200KB：覆盖绝大多数页面的完整 HTML（供 findElements/getText 匹配），
        // 同时避免超大页面让工具结果 JSON 膨胀进 LLM 上下文
        rawHtml: body.slice(0, 200_000),
        links,
        forms,
      };

      this.currentPage = result;
      this.tabs.set(this.activeTabId, result);

      this.eventBus?.publish(
        "browser.navigated",
        { url: currentUrl, status: finalResponse.status, title },
        "browser-controller"
      )?.catch((err) => process.stderr.write('[BrowserController] event publish failed: ' + err + '\n'));

      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        url,
        title: "",
        status: 0,
        bodyPreview: "",
        rawHtml: "",
        links: [],
        forms: [],
        error: message,
      };
    }
  }

  async getPageContent(url?: string): Promise<string> {
    const targetUrl = url || this.currentPage?.url;
    if (!targetUrl) throw new Error("No URL specified and no current page");
    return this.navigate(targetUrl).then((r) => r.bodyPreview);
  }

  async findElements(selector: string): Promise<BrowserElement[]> {
    if (!this.currentPage) throw new Error("No page loaded. Call navigate() first.");

    // 回归（2026-10-15 browser-eval b01）：此前在 bodyPreview（剥掉标签后的预览文本）上
    // 做 selector 匹配，class="x"/id="x"/<tag> 模式恒不命中 → count 恒为 0，
    // 只读浏览器工具被彻底废掉，agent 只能绕过浏览器去 shell+fetch。
    // 现在优先在原始 HTML 上匹配；未加载 rawHtml 时退化为预览文本（兼容旧调用方）。
    const source = this.currentPage.rawHtml || this.currentPage.bodyPreview;
    const html = source.includes("<") ? source : "";

    const elements: BrowserElement[] = [];

    if (selector.startsWith(".")) {
      const className = selector.slice(1);
      // 带标签名的类选择器（如 span.text）与纯类选择器（.text）分别匹配
      const classRe = `class=["'][^"']*\\b${escapeRegExp(className)}\\b[^"']*["']`;
      if (html) {
        // 提取每个含该 class 的开标签及其直接文本（最多 20 条）
        const openRe = new RegExp(`<([a-zA-Z][\\w-]*)\\b[^>]*${classRe}[^>]*>`, "gi");
        let m;
        while ((m = openRe.exec(html)) !== null && elements.length < 20) {
          const innerTag = m[1];
          const closeRe = new RegExp(`</${escapeRegExp(innerTag)}\\s*>`, "i");
          const rest = html.slice(openRe.lastIndex);
          const closeIdx = rest.search(closeRe);
          const inner = closeIdx >= 0 ? rest.slice(0, closeIdx) : "";
          const text = inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
          elements.push({
            tag: innerTag,
            text: text || `Element with class "${className}"`,
            attributes: { class: className },
            selector,
          });
        }
        if (elements.length === 0) {
          const matches = html.match(new RegExp(classRe, "gi"));
          if (matches?.length) {
            elements.push({
              tag: "element",
              text: `Elements with class "${className}"`,
              attributes: { class: className },
              selector,
            });
          }
        }
      } else {
        const matches = source.match(new RegExp(classRe, "gi"));
        if (matches) {
          elements.push({
            tag: "element",
            text: `Elements with class "${className}"`,
            attributes: { class: className },
            selector,
          });
        }
      }
    } else if (selector.startsWith("#")) {
      const id = selector.slice(1);
      const regex = new RegExp(`id=["']${escapeRegExp(id)}["']`, "gi");
      const matches = (html || source).match(regex);
      if (matches) {
        elements.push({
          tag: "element",
          text: `Element with id "${id}"`,
          attributes: { id },
          selector,
        });
      }
    } else {
      // 标签计数：开标签出现次数减去自闭合标签数，即真实元素个数。
      // 支持复合选择器 tag / tag.class（如 div.quote）——旧代码只处理裸标签，
      // "div.quote" 会被 escapeRegExp 后当成字面字符串在 HTML 里找，恒 0 命中。
      const compound = selector.match(/^([a-zA-Z][\w-]*)(?:\.([\w-]+))?$/);
      const tag = compound ? compound[1] : selector;
      const tagClass = compound?.[2];

      if (html) {
        // 开标签计数（复合选择器 tag.class 需带 class 属性匹配；裸标签匹配全部开标签）
        const openRe = tagClass
          ? new RegExp(`<${escapeRegExp(tag)}\\b[^>]*class=["'][^"']*\\b${escapeRegExp(tagClass)}\\b[^"']*["'][^>]*>`, "gi")
          : new RegExp(`<${escapeRegExp(tag)}\\b[^>]*>`, "gi");
        const selfClosedRe = new RegExp(`<${escapeRegExp(tag)}\\b[^>]*\\/>`, "gi");
        const count = Math.max(0, (html.match(openRe) || []).length - (html.match(selfClosedRe) || []).length);

        // 提取每个匹配元素的直接文本（剥掉嵌套标签），最多 20 条。
        // 负向前瞻 (?![^>]*\/>) 排除自闭合开标签；嵌套同名标签取最内层对。
        const classRe = tagClass
          ? `class=["'][^"']*\\b${escapeRegExp(tagClass)}\\b[^"']*["']`
          : "";
        const itemRe = new RegExp(
          `<${escapeRegExp(tag)}\\b(?![^>]*\\/)[^>]*>([\\s\\S]*?)</${escapeRegExp(tag)}\\s*>`,
          "gi"
        );
        let m;
        while ((m = itemRe.exec(html)) !== null && elements.length < 20) {
          const head = m[0].slice(0, m[0].indexOf(">") + 1);
          if (tagClass && !head.match(new RegExp(classRe, "i"))) continue;
          const text = m[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
          elements.push({ tag: selector, text, attributes: {}, selector });
        }
        if (elements.length === 0 && count > 0) {
          elements.push({
            tag: selector,
            text: `${count} elements (tag match)`,
            attributes: { count: String(count) },
            selector,
          });
        }
      } else {
        const tagRegex = new RegExp(`<${escapeRegExp(selector)}[^>]*>.*?</${escapeRegExp(selector)}>|<${escapeRegExp(selector)}[^>]*/>`, "gis");
        const matches = source.match(tagRegex);
        if (matches) {
          for (const match of matches) {
            const textMatch = match.match(/>([^<]*)</);
            elements.push({
              tag: selector,
              text: textMatch ? textMatch[1].trim().slice(0, 200) : "",
              attributes: {},
              selector,
            });
          }
        }
      }
    }

    return elements;
  }

  async getText(selector: string): Promise<string> {
    const elements = await this.findElements(selector);
    return elements.map((e) => e.text).join("\n");
  }

  async submitForm(formData: FormData): Promise<NavigationResult> {
    if (!formData.action) throw new Error("Form action URL is required");

    try {
      const url = formData.action.startsWith("http")
        ? formData.action
        : this.currentPage?.url
          ? new URL(formData.action, this.currentPage.url).href
          : formData.action;

      // 安全：SSRF 校验，防止表单提交到内网/元数据端点
      const ssrfCheck = await this.ssrfProtection.checkURL(url);
      if (!ssrfCheck.allowed) {
        return { success: false, url, title: "", status: 0, bodyPreview: "", rawHtml: "", links: [], forms: [], error: `Blocked by SSRF protection: ${ssrfCheck.reason}` };
      }

      const headers: Record<string, string> = {
        "User-Agent": this.userAgent,
        "Content-Type": formData.method === "post" ? "application/x-www-form-urlencoded" : "text/plain",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      };

      const cookieHeader = this.getCookieHeader(url);
      if (cookieHeader) headers["Cookie"] = cookieHeader;

      const method = formData.method || "get";

      // 手动处理重定向：对每个 3xx Location 执行 SSRF 二次检查，
      // 防止外部服务器 302 到内网/元数据端点绕过初始 URL 校验。
      // 与 navigate() 一致。
      const fetchOpts: RequestInit = { method, headers, redirect: "manual", signal: AbortSignal.timeout(30_000) };
      if (method === "post") {
        fetchOpts.body = new URLSearchParams(formData.fields).toString();
      }

      // 用 URL 对象拼接 GET 查询参数，避免 action 已带 ?q=1 时产生 ?q=1?page=2
      const submitUrl = new URL(url);
      for (const [k, v] of Object.entries(formData.fields)) submitUrl.searchParams.set(k, String(v));

      let response = await fetch(
        method === "post" ? url : submitUrl.toString(),
        fetchOpts
      );

      // 手动跟随重定向链（最多 5 跳），每跳都做 SSRF 检查
      let currentUrl = url;
      let redirectCount = 0;
      while ([301, 302, 303, 307, 308].includes(response.status) && redirectCount < 5) {
        const location = response.headers.get("location");
        if (!location) break;
        const redirectUrl = new URL(location, currentUrl).toString();
        const redirectSsrf = await this.ssrfProtection.checkURL(redirectUrl);
        if (!redirectSsrf.allowed) {
          return {
            success: false,
            url: redirectUrl,
            title: "",
            status: response.status,
            bodyPreview: "",
            rawHtml: "",
            links: [],
            forms: [],
            error: `Blocked by SSRF protection on redirect: ${redirectSsrf.reason}`,
          };
        }
        currentUrl = redirectUrl;
        response = await fetch(redirectUrl, { method: "GET", headers: this.headersFor(redirectUrl, headers), redirect: "manual", signal: AbortSignal.timeout(30_000) });
        redirectCount++;
      }

      const body = await response.text();
      const titleMatch = body.match(/<title[^>]*>([^<]*)<\/title>/i);
      const title = titleMatch ? titleMatch[1].trim() : currentUrl;
      const bodyText = body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      const bodyPreview = bodyText.slice(0, 2000);

      const result: NavigationResult = {
        success: response.ok,
        url: currentUrl,
        title,
        status: response.status,
        bodyPreview,
        rawHtml: body.slice(0, 200_000),
        links: this.extractLinks(body),
        forms: this.extractForms(body),
      };

      this.currentPage = result;

      this.eventBus?.publish(
        "browser.form_submitted",
        { url: currentUrl, method, status: response.status },
        "browser-controller"
      )?.catch((err) => process.stderr.write('[BrowserController] event publish failed: ' + err + '\n'));

      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        url: formData.action,
        title: "",
        status: 0,
        bodyPreview: "",
        rawHtml: "",
        links: [],
        forms: [],
        error: message,
      };
    }
  }

  newTab(tabId: string): void {
    this.activeTabId = tabId;
    this.tabs.set(tabId, this.currentPage ? { ...this.currentPage } : {
      success: false,
      url: "",
      title: "",
      status: 0,
      bodyPreview: "",
      rawHtml: "",
      links: [],
      forms: [],
    });
  }

  switchTab(tabId: string): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;
    this.activeTabId = tabId;
    this.currentPage = tab;
    return true;
  }

  listTabs(): Array<{ id: string; url: string; title: string }> {
    return Array.from(this.tabs.entries()).map(([id, page]) => ({
      id,
      url: page.url,
      title: page.title,
    }));
  }

  closeTab(tabId: string): boolean {
    if (this.tabs.size <= 1) return false;
    this.tabs.delete(tabId);
    if (this.activeTabId === tabId) {
      const first = this.tabs.keys().next().value;
      if (first) {
        this.activeTabId = first;
        this.currentPage = this.tabs.get(first) || null;
      }
    }
    return true;
  }

  async fetchJSON(url: string): Promise<unknown> {
    try {
      const normalizedUrl = url.startsWith("http") ? url : `https://${url}`;
      // 安全：SSRF 校验，防止 JSON 请求到内网/元数据端点
      const ssrfCheck = await this.ssrfProtection.checkURL(normalizedUrl);
      if (!ssrfCheck.allowed) {
        return { error: `Blocked by SSRF protection: ${ssrfCheck.reason}`, url: normalizedUrl };
      }
      const headers: Record<string, string> = {
        "User-Agent": this.userAgent,
        "Accept": "application/json",
      };
      const cookieHeader = this.getCookieHeader(normalizedUrl);
      if (cookieHeader) headers["Cookie"] = cookieHeader;

      const response = await fetch(normalizedUrl, { headers, redirect: "manual", signal: AbortSignal.timeout(30_000) });

      // 手动跟随重定向链（最多 5 跳），每跳都做 SSRF 检查
      // 与 navigate()/submitForm() 一致，防止重定向到内网/元数据端点
      let finalResponse = response;
      let currentUrl = normalizedUrl;
      let redirectCount = 0;
      while ([301, 302, 303, 307, 308].includes(finalResponse.status) && redirectCount < 5) {
        const location = finalResponse.headers.get("location");
        if (!location) break;
        const redirectUrl = new URL(location, currentUrl).toString();
        const redirectSsrf = await this.ssrfProtection.checkURL(redirectUrl);
        if (!redirectSsrf.allowed) {
          return { error: `Blocked by SSRF protection on redirect: ${redirectSsrf.reason}`, url: redirectUrl };
        }
        currentUrl = redirectUrl;
        finalResponse = await fetch(redirectUrl, { headers: this.headersFor(redirectUrl, headers), redirect: "manual", signal: AbortSignal.timeout(30_000) });
        redirectCount++;
      }

      if (!finalResponse.ok) {
        return { error: `HTTP ${finalResponse.status}`, url: currentUrl };
      }
      // ★ 2026-11-26 取证（weixin 会话）：目标端点返回的是 `v_sh601106="1~中国一重~..."`
      //   这类 JSONP/纯文本，`response.json()` 抛 SyntaxError，整个 web_fetch 变成
      //   一次失败调用——可数据其实就在响应体里。非 JSON 响应改为回传原始文本。
      const raw = await finalResponse.text();
      try {
        return JSON.parse(raw);
      } catch {
        return {
          url: currentUrl,
          status: finalResponse.status,
          text: raw.slice(0, 20000),
          length: raw.length,
          format_note:
            "Response is not valid JSON — returning the raw body as text (action=json was requested). " +
            "If the body is JSONP like `v_key={...}`, strip the `v_key=` prefix and parse the object yourself.",
        };
      }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  async searchAndScrape(
    query: string,
    sites: string[] = []
  ): Promise<Array<{ site: string; results: Array<{ title: string; url: string; snippet: string }> }>> {
    const results: Array<{ site: string; results: Array<{ title: string; url: string; snippet: string }> }> = [];

    const searchUrls: Record<string, string> = {
      google: `https://www.google.com/search?q=${encodeURIComponent(query)}`,
      bing: `https://www.bing.com/search?q=${encodeURIComponent(query)}`,
      duckduckgo: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
    };

    const targetSites = sites.length > 0
      ? sites.filter((s) => searchUrls[s])
      : ["duckduckgo"];

    for (const site of targetSites) {
      try {
        const url = searchUrls[site];
        if (!url) continue;

        const result = await this.navigate(url);
        if (!result.success) continue;

        const snippets = this.extractSearchSnippets(result.bodyPreview);

        results.push({ site, results: snippets });
      } catch {
        continue;
      }
    }

    return results;
  }

  private extractLinks(html: string): Array<{ text: string; href: string }> {
    const links: Array<{ text: string; href: string }> = [];
    const regex = /<a[^>]+href=["']([^"']+)["'][^>]*>([^<]*)<\/a>/gi;
    let match;

    while ((match = regex.exec(html)) !== null) {
      links.push({ text: match[2].trim().slice(0, 100), href: match[1] });
      if (links.length >= 50) break;
    }

    return links;
  }

  private extractForms(html: string): Array<{ action: string; method: string; fields: string[] }> {
    const forms: Array<{ action: string; method: string; fields: string[] }> = [];
    const formRegex = /<form[^>]*>([\s\S]*?)<\/form>/gi;
    let match;

    while ((match = formRegex.exec(html)) !== null) {
      const formTag = match[0];
      const formBody = match[1];
      const actionMatch = formTag.match(/action=["']([^"']*)["']/i);
      const methodMatch = formTag.match(/method=["']([^"']*)["']/i);

      const fieldRegex = /<input[^>]+name=["']([^"']+)["'][^>]*>/gi;
      const fields: string[] = [];
      let fieldMatch;
      while ((fieldMatch = fieldRegex.exec(formBody)) !== null) {
        fields.push(fieldMatch[1]);
      }

      const textareaRegex = /<textarea[^>]+name=["']([^"']+)["'][^>]*>/gi;
      let taMatch;
      while ((taMatch = textareaRegex.exec(formBody)) !== null) {
        fields.push(taMatch[1]);
      }

      forms.push({
        action: actionMatch ? actionMatch[1] : "",
        method: (methodMatch ? methodMatch[1] : "get").toLowerCase(),
        fields,
      });
    }

    return forms;
  }

  private extractSearchSnippets(body: string): Array<{ title: string; url: string; snippet: string }> {
    const results: Array<{ title: string; url: string; snippet: string }> = [];

    const resultRegex = /<a[^>]+class=["']result__a["'][^>]+href=["']([^"']+)["'][^>]*>([^<]+)<\/a>/gi;
    let match;
    while ((match = resultRegex.exec(body)) !== null) {
      results.push({ title: match[2].trim(), url: match[1], snippet: "" });
    }

    if (results.length === 0) {
      const linkRegex = /<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]*>([^<]+)<\/a>/gi;
      let lMatch;
      let count = 0;
      while ((lMatch = linkRegex.exec(body)) !== null && count < 15) {
        const text = lMatch[2].trim();
        if (text.length > 5 && !text.includes("<")) {
          results.push({ title: text.slice(0, 100), url: lMatch[1], snippet: "" });
          count++;
        }
      }
    }

    return results.slice(0, 10);
  }

  getCurrentPage(): NavigationResult | null {
    return this.currentPage;
  }

  async healthCheck(): Promise<boolean> {
    return true;
  }
}