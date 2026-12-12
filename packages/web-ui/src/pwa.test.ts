/** PWA 注册与离线状态跟踪（用桩模拟浏览器事件，不依赖真实 window/ServiceWorkerContainer）。 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { isOffline, onConnectivityChange, registerServiceWorker } from "./pwa";

describe("pwa 离线状态", () => {
  const originalOnLine = navigator.onLine;
  const originalWindow = globalThis.window;
  let handlers: Record<string, Array<() => void>>;

  const setOnLine = (value: boolean): void => {
    Object.defineProperty(navigator, "onLine", { configurable: true, value });
  };
  const emit = (type: "online" | "offline"): void => {
    for (const h of handlers[type] || []) h();
  };

  beforeEach(() => {
    setOnLine(true);
    handlers = { online: [], offline: [] };
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        isSecureContext: false, // 不触发真实 SW 注册
        addEventListener: (type: string, h: () => void) => { (handlers[type] ||= []).push(h); },
      },
    });
  });

  afterEach(() => {
    setOnLine(originalOnLine);
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
  });

  it("isOffline 读取 navigator.onLine", () => {
    setOnLine(true); expect(isOffline()).toBe(false);
    setOnLine(false); expect(isOffline()).toBe(true);
  });

  it("注册一次后，离线/恢复事件通知订阅者，退订后不再通知", () => {
    registerServiceWorker(); // 模块内 started 幂等，只想调用一次
    const seen: boolean[] = [];
    const off = onConnectivityChange((online) => seen.push(online));

    setOnLine(false); emit("offline");
    setOnLine(true); emit("online");
    expect(seen).toEqual([false, true]);

    off();
    emit("offline");
    expect(seen).toEqual([false, true]);
  });
});
