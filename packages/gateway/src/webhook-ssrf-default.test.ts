/**
 * ★ 审计 2026-12-24（F-7）：出站 webhook 的默认解析校验器走真实 DNS。
 *
 * 同步校验只看 URL 字面（IP / localhost / 尾点归一），看不到「公网域名解析到
 * 内网地址」——恶意方注册 attacker.example 解析到 127.0.0.1 即可借 webhook 打
 * 本机服务。默认校验器必须实际解析并按 SSRF 策略阻断。
 *
 * 这里 mock `node:dns`（SSRFProtection.checkDNS 动态 import 该模块），用确定性
 * 假解析验证：私网解析 → 阻断；公网解析 → 放行。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

const resolve4 = vi.fn(async (_host: string): Promise<string[]> => ["93.184.216.34"]);
const resolve6 = vi.fn(async (_host: string): Promise<string[]> => []);

vi.mock("node:dns", () => ({
  promises: { resolve4, resolve6 },
  default: { promises: { resolve4, resolve6 } },
}));

import { WebhookManager } from "./webhook-manager";

function makeManager(): WebhookManager {
  return new WebhookManager("test-signing-key");
}

describe("WebhookManager 默认解析校验器（F-7）", () => {
  beforeEach(() => {
    resolve4.mockReset();
    resolve6.mockReset();
    resolve6.mockResolvedValue([]);
  });

  it("公网域名注册 + 投递：解析到公网地址 → 放行（fetch 被调用）", async () => {
    resolve4.mockResolvedValue(["93.184.216.34"]);
    const wm = makeManager();
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      expect(wm.register({ id: "ok", url: "https://public.example.com/hook", events: [], maxRetries: 1 })).toBe(true);
      await wm.dispatchSync({ type: "t", timestamp: Date.now(), data: {}, source: "test" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(resolve4).toHaveBeenCalledWith("public.example.com");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("域名解析到回环地址 → 投递被阻断（fetch 不发出）", async () => {
    resolve4.mockResolvedValue(["127.0.0.1"]);
    const wm = makeManager();
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      expect(wm.register({ id: "rebind", url: "https://attacker.example.com/hook", events: [], maxRetries: 1 })).toBe(true);
      await wm.dispatchSync({ type: "t", timestamp: Date.now(), data: {}, source: "test" });
      expect(fetchMock).not.toHaveBeenCalled();
      const [delivery] = wm.getDeliveries("rebind");
      expect(delivery.status).toBe("failed");
      expect(delivery.error).toMatch(/DNS rebinding|Loopback|private\/internal/i);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("域名解析到云元数据地址（169.254.169.254）→ 阻断", async () => {
    resolve4.mockResolvedValue(["169.254.169.254"]);
    const wm = makeManager();
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      wm.register({ id: "meta", url: "https://meta.attacker.example.com/x", events: [], maxRetries: 1 });
      await wm.dispatchSync({ type: "t", timestamp: Date.now(), data: {}, source: "test" });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(wm.getDeliveries("meta")[0].error).toMatch(/Metadata endpoint/i);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("IPv6 解析到 ULA（fd00::1）→ 阻断", async () => {
    resolve4.mockResolvedValue([]);
    resolve6.mockResolvedValue(["fd00::1"]);
    const wm = makeManager();
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      wm.register({ id: "v6", url: "https://v6.attacker.example.com/x", events: [], maxRetries: 1 });
      await wm.dispatchSync({ type: "t", timestamp: Date.now(), data: {}, source: "test" });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("字面 IP 与 localhost 不触发 DNS 解析（同步校验已处理）", async () => {
    const wm = makeManager();
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      // 8.8.8.8 是公网字面 IP：注册通过，投递时不应再解析
      wm.register({ id: "ip", url: "https://8.8.8.8/hook", events: [], maxRetries: 1 });
      await wm.dispatchSync({ type: "t", timestamp: Date.now(), data: {}, source: "test" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(resolve4).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
