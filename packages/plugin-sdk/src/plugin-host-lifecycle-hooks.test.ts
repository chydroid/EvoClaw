/**
 * M1（2026-12-21 审计）：plugin-sdk 生命周期钩子（onInit/onShutdown）生产委托路径静默丢失。
 *
 * 根因：核心 PluginHook 联合不含生命周期类型，SDK_TO_CORE_HOOK_MAP 无
 * onInit/onShutdown 映射；且 emitHook 委托分支对无映射钩子直接 return、
 * registerPlugin 委托分支不登记本地 hookHandlers，activate/deactivate 的
 * 委托分支也从不补发 → 生产（带 PluginManager）路径下生命周期钩子恒不触发。
 * 修复：生命周期钩子始终走本地分发；委托分支登记 hookHandlers 并补发
 * onInit/onShutdown（本地分发要求状态仍为 Active，补发在置 Disabled 前）。
 * 本测试以真实 PluginHost + mock PluginManager 钉住行为，防回归。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { PluginHost } from "./plugin-host";
import type { PluginManifest, PluginState, PluginHookContext } from "./types";
import { PluginStatus } from "./types";
import type { Plugin } from "./plugin";
import { createManifest } from "./plugin";

function createLifecyclePlugin(id: string, hooks: string[], onHook: (ctx: PluginHookContext) => void): Plugin {
  const manifest = createManifest(id, "LC Plugin", "1.0.0");
  return {
    manifest,
    get state(): PluginState {
      return { manifest, status: PluginStatus.Registered };
    },
    init: vi.fn().mockResolvedValue(undefined),
    shutdown: vi.fn().mockResolvedValue(undefined),
    getHooks: vi.fn().mockReturnValue(hooks),
    // emitHook 对返回值调用 .catch()，onHook 必须返回 Promise
    onHook: vi.fn(async (ctx: PluginHookContext) => { onHook(ctx); }),
  };
}

function createMockPluginManager(): {
  registerPlugin: ReturnType<typeof vi.fn>;
  unregisterPlugin: ReturnType<typeof vi.fn>;
  runHooks: ReturnType<typeof vi.fn>;
} {
  return {
    registerPlugin: vi.fn().mockResolvedValue(undefined),
    unregisterPlugin: vi.fn().mockResolvedValue(undefined),
    runHooks: vi.fn().mockResolvedValue(undefined),
  };
}

describe("PluginHost 生命周期钩子委托路径（M1 回归）", () => {
  let host: PluginHost;
  let pm: ReturnType<typeof createMockPluginManager>;

  beforeEach(() => {
    pm = createMockPluginManager();
    host = new PluginHost({ autoActivate: false }, pm as never);
  });

  it("委托路径激活时触发 onInit 钩子", async () => {
    const seen: PluginHookContext[] = [];
    const plugin = createLifecyclePlugin("lc-plugin", ["onInit", "onMessageReceived"], (ctx) => seen.push(ctx));

    host.registerPlugin(plugin);
    await host.activate("lc-plugin");

    const initCalls = seen.filter((c) => c.hookName === "onInit");
    expect(initCalls).toHaveLength(1);
    expect(initCalls[0].pluginId).toBe("lc-plugin");
    expect(plugin.onHook).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: "lc-plugin", hookName: "onInit" })
    );
  });

  it("委托路径停用时触发 onShutdown 钩子", async () => {
    const seen: PluginHookContext[] = [];
    const plugin = createLifecyclePlugin("lc-plugin", ["onShutdown"], (ctx) => seen.push(ctx));

    host.registerPlugin(plugin);
    await host.activate("lc-plugin");
    await host.deactivate("lc-plugin");

    const shutdownCalls = seen.filter((c) => c.hookName === "onShutdown");
    expect(shutdownCalls).toHaveLength(1);
    expect(shutdownCalls[0].pluginId).toBe("lc-plugin");
    expect(pm.unregisterPlugin).toHaveBeenCalledWith("lc-plugin");
  });

  it("生命周期钩子不广播给其他插件（仅目标插件触发）", async () => {
    const seenA: string[] = [];
    const seenB: string[] = [];
    const pluginA = createLifecyclePlugin("plugin-a", ["onInit"], (ctx) => seenA.push(ctx.pluginId));
    const pluginB = createLifecyclePlugin("plugin-b", ["onInit"], (ctx) => seenB.push(ctx.pluginId));

    host.registerPlugin(pluginA);
    host.registerPlugin(pluginB);
    await host.activate("plugin-a"); // A 先激活，其 onInit 命中 A
    await host.activate("plugin-b"); // B 激活：onInit 只应命中 B，不得波及 A

    expect(seenA).toEqual(["plugin-a"]);
    expect(seenB).toEqual(["plugin-b"]);
  });

  it("事件钩子仍委托 PluginManager（生命周期修复不影响事件钩子委托）", async () => {
    const plugin = createLifecyclePlugin("lc-plugin", ["onMessageReceived"], () => {});
    host.registerPlugin(plugin);
    await host.activate("lc-plugin");

    await host.emitHook("onMessageReceived", { text: "hi" });

    expect(pm.runHooks).toHaveBeenCalledTimes(1);
    const hook = pm.runHooks.mock.calls[0][0];
    expect(hook.type).toBe("message_received");
  });

  it("非委托路径（无 PluginManager）停用也触发 onShutdown", async () => {
    const seen: PluginHookContext[] = [];
    const plainHost = new PluginHost({ autoActivate: false });
    const plugin = createLifecyclePlugin("lc-plugin", ["onShutdown"], (ctx) => seen.push(ctx));

    plainHost.registerPlugin(plugin);
    await plainHost.activate("lc-plugin");
    await plainHost.deactivate("lc-plugin");

    expect(seen.filter((c) => c.hookName === "onShutdown")).toHaveLength(1);
  });
});
