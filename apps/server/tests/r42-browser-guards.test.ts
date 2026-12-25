/**
 * R42（hermes 2b3c112b 对齐）浏览器工具回归测试。
 *
 * 覆盖：
 * - browser_cdp 的 SSRF 预扫（Page.navigate 到元数据端点 / params 里的内网 URL）；
 * - browser_launch 换实例后所有工具从注册表取活实例（不再指向已 shutdown 的旧浏览器）；
 * - browser_extract_dom 在原生对话框打开时立即返回 pending_dialogs 而非挂起；
 * - browser_navigate 结果附带 pending_dialogs。
 */
import { describe, it, expect, vi } from "vitest";
import { ServiceRegistry } from "@evoclaw/core";
import { registerBrowserCompletionTools } from "../src/tools/browser-completion-tools";
import { registerBrowserTools } from "../src/tools/browser-tools";

interface Registered {
  name: string;
  definition: { name: string; description: string; parameters: Record<string, unknown> };
  handler: (params: Record<string, unknown>) => Promise<unknown>;
  checkFn?: () => boolean;
}

function makeExecutor() {
  const registered: Registered[] = [];
  return {
    registered,
    byName: (n: string) => registered.find((r) => r.name === n)!,
    executor: {
      registerTool(
        name: string,
        definition: Registered["definition"],
        handler: Registered["handler"],
        checkFn?: () => boolean
      ) {
        registered.push({ name, definition, handler, checkFn });
      },
    },
  };
}

function makeBrowser(overrides: Record<string, unknown> = {}) {
  return {
    isLaunched: true,
    listDialogs: vi.fn(() => []),
    listRecentDialogs: vi.fn(() => []),
    extractDom: vi.fn(async () => ({ url: "https://a.example.com", title: "A", count: 0, flatTree: "", selectorMap: {} })),
    cdpSend: vi.fn(async (method: string) => ({ ok: method })),
    goBack: vi.fn(async () => ({ url: "https://prev.example.com", title: "Prev" })),
    ...overrides,
  };
}

function registryWith(ssrfAllowed: boolean, services: Record<string, unknown> = {}) {
  const registry = new ServiceRegistry();
  registry.registerService("ssrfProtection", {
    checkURL: vi.fn(async (url: string) => ({
      allowed: ssrfAllowed && !/169\.254\.169\.254|127\.0\.0\.1|localhost/.test(url),
      reason: "private target",
    })),
  });
  for (const [k, v] of Object.entries(services)) registry.registerService(k, v as never);
  return registry;
}

function registerCompletion(browser: unknown, registry: ServiceRegistry) {
  const ex = makeExecutor();
  registerBrowserCompletionTools({
    executor: ex.executor as never,
    playwrightBrowser: browser as never,
    registry,
    eventBus: { publish: async () => undefined } as never,
  });
  return ex;
}

describe("R42 browser_cdp SSRF 预扫", () => {
  it("Page.navigate 到云元数据端点被拒，cdpSend 不执行", async () => {
    const browser = makeBrowser();
    const ex = registerCompletion(browser, registryWith(true));
    const out = (await ex.byName("browser_cdp").handler({
      method: "Page.navigate",
      params: { url: "http://169.254.169.254/latest/meta-data/" },
    })) as Record<string, unknown>;
    expect(out.success).toBe(false);
    expect(String(out.error)).toMatch(/blocked by security policy/);
    expect(browser.cdpSend).not.toHaveBeenCalled();
  });

  it("Runtime.evaluate 表达式里出现内网 URL 被拒", async () => {
    const browser = makeBrowser();
    const ex = registerCompletion(browser, registryWith(true));
    const out = (await ex.byName("browser_cdp").handler({
      method: "Runtime.evaluate",
      params: { expression: "fetch('http://127.0.0.1:8080/admin')" },
    })) as Record<string, unknown>;
    expect(out.success).toBe(false);
    expect(String(out.error)).toMatch(/SSRF guard/);
    expect(browser.cdpSend).not.toHaveBeenCalled();
  });

  it("普通 CDP 命令与对话框处理不受影响", async () => {
    const browser = makeBrowser();
    const ex = registerCompletion(browser, registryWith(true));
    for (const call of [
      { method: "Page.handleJavaScriptDialog", params: { accept: true } },
      { method: "Target.getTargets", params: {} },
      { method: "Page.navigate", params: { url: "https://example.com" } },
    ]) {
      const out = (await ex.byName("browser_cdp").handler(call)) as Record<string, unknown>;
      expect(out.success).toBe(true);
    }
  });
});

describe("R42 browser_launch 换实例后工具取活实例", () => {
  it("registry 中注册了新浏览器后 browser_cdp 调用新实例", async () => {
    const oldBrowser = makeBrowser();
    const newBrowser = makeBrowser();
    const registry = registryWith(true);
    registry.registerService("playwrightBrowser", oldBrowser as never);
    const ex = registerCompletion(oldBrowser, registry);
    registry.replaceService("playwrightBrowser", newBrowser as never);
    const out = (await ex.byName("browser_cdp").handler({ method: "Target.getTargets" })) as Record<string, unknown>;
    expect(out.success).toBe(true);
    expect(newBrowser.cdpSend).toHaveBeenCalled();
    expect(oldBrowser.cdpSend).not.toHaveBeenCalled();
  });

  it("browser_extract_dom 使用注册表活实例，且对话框打开时立即返回提示", async () => {
    const ex = makeExecutor();
    const registry = new ServiceRegistry();
    registry.registerService("permissionManager", { requestPermission: vi.fn(() => ({ id: "r", status: "approved" })) } as never);
    const controller = { navigate: vi.fn(async () => ({ success: true, url: "https://a", title: "A", status: 200 })) };
    const dead = makeBrowser();
    const live = makeBrowser({
      listDialogs: vi.fn(() => [{ id: "dialog-1", type: "alert", message: "hi", appearedAt: 1 }]),
    });
    registry.registerService("playwrightBrowser", live as never);
    registerBrowserTools(
      ex.executor as never,
      controller as never,
      dead as never,
      registry,
      { publish: async () => undefined } as never,
      {} as never
    );
    const out = (await ex.byName("browser_extract_dom").handler({ action: "extract" })) as Record<string, unknown>;
    expect(out.success).toBe(true);
    expect((out.pending_dialogs as unknown[]).length).toBe(1);
    expect(String(out.hint)).toMatch(/browser_dialog/);
    expect(live.extractDom).not.toHaveBeenCalled();
    expect(dead.extractDom).not.toHaveBeenCalled();
  });

  it("browser_navigate 结果附带 pending_dialogs", async () => {
    const ex = makeExecutor();
    const registry = new ServiceRegistry();
    registry.registerService("permissionManager", { requestPermission: vi.fn(() => ({ id: "r", status: "approved" })) } as never);
    registry.registerService("ssrfProtection", { checkURL: vi.fn(async () => ({ allowed: true })) } as never);
    const controller = { navigate: vi.fn(async () => ({ success: true, url: "https://a", title: "A", status: 200 })) };
    const live = makeBrowser({
      navigate: vi.fn(async () => ({ url: "https://a", title: "A", status: 200, content: "" })),
      listDialogs: vi.fn(() => [{ id: "dialog-1", type: "confirm", message: "sure?", appearedAt: 1 }]),
    });
    registry.registerService("playwrightBrowser", live as never);
    registerBrowserTools(
      ex.executor as never,
      controller as never,
      live as never,
      registry,
      { publish: async () => undefined } as never,
      {} as never
    );
    const out = (await ex.byName("browser_navigate").handler({ url: "https://a" })) as Record<string, unknown>;
    expect(out.success).toBe(true);
    expect((out.pending_dialogs as unknown[]).length).toBe(1);
  });
});
