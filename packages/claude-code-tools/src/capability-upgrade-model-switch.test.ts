/**
 * M2 回归测试：model_switch 升级动作改为事件驱动模型切换请求
 *（2026-12-21 审计修复）。
 *
 * 根因背景：原实现三重错配必然失败——
 * ① 解析从未注册的 "configManager" 服务（注册表实际 id 为 "config"）；
 * ② 调用不存在的 updateConfig() 方法（ConfigManager 真实 API 是异步
 *   set(path, value)）；
 * ③ 写 schema 中不存在的 "llm.preferredModel" 键，值还是能力档位 "high"
 *   而非模型标识。且 ConfigManager 的 llm 段并非运行时模型选择来源——
 * 运行时模型状态由 protocol-adapter 的 savedLLMProviders/currentModelId
 * 独占管理。
 *
 * 修复：capability-upgrader 经 EventBus 发布
 * "claude-code-tools:model-switch-requested"，由 protocol-adapter 订阅后
 * 在已保存提供商内执行真实切换。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { EventBus, ServiceRegistry } from "@evoclaw/core";
import { CapabilityUpgrader, type UpgradeAction } from "./capability-upgrade";

function createModelSwitchAction(): UpgradeAction {
  return {
    type: "model_switch",
    description: "建议切换到更强大的模型",
    target: "model",
    params: {
      reason: "当前模型在复杂编程任务上表现不佳",
      suggestedCapability: "high",
    },
    priority: 10,
    estimatedImpact: 0.6,
  };
}

describe("M2 — model_switch 升级动作（2026-12-21 审计修复）", () => {
  let eventBus: EventBus;
  let registry: ServiceRegistry;
  let upgrader: CapabilityUpgrader;
  let switchHandler: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    eventBus = new EventBus();
    registry = new ServiceRegistry();
    switchHandler = vi.fn(async () => {});
    eventBus.subscribe("claude-code-tools:model-switch-requested", async (event) => {
      switchHandler(event.data);
    });
    upgrader = new CapabilityUpgrader(registry, eventBus);
  });

  it("model_switch 经 EventBus 发布切换请求并报告已应用", async () => {
    const result = await upgrader.applyAction(createModelSwitchAction());

    expect(result.applied).toBe(true);
    expect(result.message).toBe("已建议模型切换");
    expect(switchHandler).toHaveBeenCalledTimes(1);
    expect(switchHandler.mock.calls[0][0]).toMatchObject({
      suggestedCapability: "high",
      reason: "当前模型在复杂编程任务上表现不佳",
    });
  });

  it("不再解析 configManager 服务、不写 llm.preferredModel 键", async () => {
    // 即使注册表里存在「configManager」服务（旧实现的错配点），
    // 请求也必须走事件通道而非配置写入。
    const updateConfig = vi.fn();
    registry.registerService("configManager", { updateConfig });

    const result = await upgrader.applyAction(createModelSwitchAction());

    expect(result.applied).toBe(true);
    expect(switchHandler).toHaveBeenCalledTimes(1);
    expect(updateConfig).not.toHaveBeenCalled();
  });

  it("无 EventBus 时如实报告不可用", async () => {
    const noBusUpgrader = new CapabilityUpgrader(registry, undefined);
    const result = await noBusUpgrader.applyAction(createModelSwitchAction());

    expect(result.applied).toBe(false);
    expect(result.message).toBe("模型切换不可用");
  });
});
