/**
 * M2 回归测试：protocol-adapter 模型切换执行侧（2026-12-21 审计修复）。
 *
 * 根因背景：capability-upgrader 的 model_switch 升级动作原实现三重错配
 *（服务 id/方法/配置键）必然失败；修复后升级动作经 EventBus 请求切换，
 * 由本适配器执行——模型状态（savedLLMProviders/currentModelId）由
 * protocol-adapter 独占管理，是运行时模型选择的唯一来源。
 *
 * 覆盖：switchModel 真实切换、resolveCapabilitySwitchTarget 目标解析、
 * 事件请求路径端到端生效、HTTP /api/models/switch 端点行为不变。
 * 注意：拦截 llm-providers.json 落盘（fs.openSync），避免测试污染真实
 * 运行配置（data/config/llm-providers.json 为真实用户配置，git 忽略）。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import type { Server } from "http";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ProtocolAdapter } from "./protocol-adapter";

/**
 * 拦截 llm-providers.json 落盘：persistLLMProviders 内部捕获异常仅记日志，
 * 切换的内存状态更新不受影响，测试不污染真实运行配置
 * （data/config/llm-providers.json 为真实用户配置，git 忽略）。
 * 注意：ESM 命名空间属性不可 redefine，必须用 vi.mock 而非 vi.spyOn。
 */
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      if (String(args[0]).includes("llm-providers.json")) {
        throw new Error("M2 test: 拦截 llm-providers.json 落盘");
      }
      return actual.openSync(...args);
    },
  };
});

/** 构造两个已保存提供商：a（当前，order 0）与 b（备选，order 1） */
function createProviders(): Record<string, unknown>[] {
  return [
    { id: "prov-a", name: "Provider A", enabled: true, order: 0, selectedModel: "model-a", model: "model-a" },
    { id: "prov-b", name: "Provider B", enabled: true, order: 1, selectedModel: "model-b", model: "model-b" },
  ];
}

function injectProviders(adapter: ProtocolAdapter, providers: Record<string, unknown>[]): void {
  (adapter as unknown as { savedLLMProviders: Record<string, unknown>[] }).savedLLMProviders = providers;
}

function setCurrentModel(adapter: ProtocolAdapter, modelId: string): void {
  (adapter as unknown as { currentModelId: string }).currentModelId = modelId;
}

describe("M2 — protocol-adapter 模型切换（2026-12-21 审计修复）", () => {
  let adapter: ProtocolAdapter;
  let eventBus: EventBus;

  beforeEach(() => {
    eventBus = new EventBus();
    adapter = new ProtocolAdapter(new ServiceRegistry(), eventBus);
  });

  it("switchModel 更新目标提供商 selectedModel 并切换 currentModelId", () => {
    injectProviders(adapter, createProviders());
    setCurrentModel(adapter, "model-a");

    const result = adapter.switchModel("model-b");

    expect(result).toEqual({ previous: "model-a", current: "model-b" });
    const saved = (adapter as unknown as { savedLLMProviders: Record<string, unknown>[] }).savedLLMProviders;
    expect(saved.find((p) => p.id === "prov-b")?.selectedModel).toBe("model-b");
    expect(saved.find((p) => p.id === "prov-a")?.selectedModel).toBe("model-a");
    expect((adapter as unknown as { currentModelId: string }).currentModelId).toBe("model-b");
  });

  it("switchModel 对未知模型返回 null 且不改变状态", () => {
    injectProviders(adapter, createProviders());
    setCurrentModel(adapter, "model-a");

    const result = adapter.switchModel("model-unknown");

    expect(result).toBeNull();
    expect((adapter as unknown as { currentModelId: string }).currentModelId).toBe("model-a");
  });

  it("resolveCapabilitySwitchTarget 排除当前模型、取 order 最高的已启用备选", () => {
    injectProviders(adapter, createProviders());
    setCurrentModel(adapter, "model-a");

    expect(adapter.resolveCapabilitySwitchTarget()).toBe("model-b");
  });

  it("resolveCapabilitySwitchTarget 跳过停用提供商，无备选时返回 null", () => {
    injectProviders(adapter, [
      { id: "prov-a", enabled: true, order: 0, selectedModel: "model-a", model: "model-a" },
      { id: "prov-b", enabled: false, order: 5, selectedModel: "model-b", model: "model-b" },
    ]);
    setCurrentModel(adapter, "model-a");

    expect(adapter.resolveCapabilitySwitchTarget()).toBeNull();
  });

  it("事件请求路径端到端：capability-upgrader 发布请求后完成真实切换", async () => {
    injectProviders(adapter, createProviders());
    setCurrentModel(adapter, "model-a");

    await eventBus.publish("claude-code-tools:model-switch-requested", {
      suggestedCapability: "high",
      reason: "当前模型在复杂编程任务上表现不佳",
    }, "test");

    expect((adapter as unknown as { currentModelId: string }).currentModelId).toBe("model-b");
    const saved = (adapter as unknown as { savedLLMProviders: Record<string, unknown>[] }).savedLLMProviders;
    expect(saved.find((p) => p.id === "prov-b")?.selectedModel).toBe("model-b");
  });

  it("事件请求无可用备选时保持现状，不虚构切换", async () => {
    injectProviders(adapter, [
      { id: "prov-a", enabled: true, order: 0, selectedModel: "model-a", model: "model-a" },
    ]);
    setCurrentModel(adapter, "model-a");

    await eventBus.publish("claude-code-tools:model-switch-requested", {
      suggestedCapability: "high",
    }, "test");

    expect((adapter as unknown as { currentModelId: string }).currentModelId).toBe("model-a");
  });

  it("HTTP /api/models/switch 端点行为不变（切换 + 404 语义）", async () => {
    const app = express();
    app.use(express.json());
    adapter.mountREST(app);
    const server: Server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}`;

    try {
      injectProviders(adapter, createProviders());
      setCurrentModel(adapter, "model-a");

      const okRes = await fetch(`${base}/api/models/switch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId: "model-b" }),
      });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ previous: "model-a", current: "model-b" });

      const missRes = await fetch(`${base}/api/models/switch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId: "model-unknown" }),
      });
      expect(missRes.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
