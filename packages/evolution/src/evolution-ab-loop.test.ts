/**
 * A/B 测试闭环回归（Hermes R38 对齐）。
 * 覆盖：按技能归因结果、达到阈值只发布一次回滚、重启后状态恢复。
 */
import { describe, it, expect } from "vitest";
import { EvolutionABTest } from "./evolution-ab-test";
import { ServiceRegistry, EventBus, SystemEvents } from "@evoclaw/core";
import { EvolutionEngine } from "./evolution-engine";
import * as os from "os";
import * as path from "path";
import * as fs from "fs";

describe("EvolutionABTest 闭环", () => {
  it("recordSkillResult 归因到关联技能的 B 组", () => {
    const ab = new EvolutionABTest();
    const id = ab.startTest("cycle-1", "orig", "evolved", "skill-a");
    expect(ab.recordSkillResult("skill-a", true)).toBe(true);
    expect(ab.recordSkillResult("unrelated", true)).toBe(false);
    expect(ab.getTestStatus(id).variantB.successes).toBe(1);
  });

  it("B 显著差于 A 时 consumeDueRollbacks 只返回一次", () => {
    const ab = new EvolutionABTest();
    const id = ab.startTest("cycle-2", "orig", "evolved", "skill-b");
    for (let i = 0; i < 6; i++) {
      ab.recordResult(id, "A", true);
      ab.recordResult(id, "B", false);
    }
    expect(ab.shouldRollback(id)).toBe(true);
    const due = ab.consumeDueRollbacks();
    expect(due).toHaveLength(1);
    expect(due[0].skillId).toBe("skill-b");
    expect(ab.consumeDueRollbacks()).toHaveLength(0);
  });

  it("toJSON/loadFrom 跨重启保留样本与回滚决定", () => {
    const source = new EvolutionABTest();
    const id = source.startTest("cycle-3", "orig", "evolved", "skill-c");
    source.recordSkillResult("skill-c", false);
    const restored = new EvolutionABTest();
    restored.loadFrom(source.toJSON());
    expect(restored.getTestStatus(id).variantB.failures).toBe(1);
    expect(restored.hasActiveTest("skill-c")).toBe(true);
  });
});

describe("EvolutionEngine A/B 回收", () => {
  it("consumeABRollbacks 发布符合 HotReloadEvent 契约的回滚事件", async () => {
    const registry = new ServiceRegistry();
    const bus = new EventBus();
    registry.registerService("eventBus", bus);
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-ab-test-"));
    try {
      const engine = new EvolutionEngine(registry, bus, { storeDir });
      const events: unknown[] = [];
      bus.subscribe(SystemEvents.EVOLUTION_ROLLBACK, (e) => { events.push(e.data); return Promise.resolve(); });
      const ab = (engine as unknown as { evolutionABTest: EvolutionABTest }).evolutionABTest;
      const id = ab.startTest("cycle-4", "orig", "evolved", "skill-d");
      for (let i = 0; i < 6; i++) {
        ab.recordResult(id, "A", true);
        ab.recordResult(id, "B", false);
      }
      expect(await engine.consumeABRollbacks()).toBe(1);
      expect(events).toHaveLength(1);
      const payload = events[0] as Record<string, unknown>;
      // HotReloadEvent 契约：action/strategy 缺失 → Applier switch 静默忽略。
      expect(payload.action).toBe("rollback");
      expect(payload.strategy).toBe("ab_test");
      expect(payload.skillId).toBe("skill-d");
      expect(await engine.consumeABRollbacks()).toBe(0);
      engine.stop();
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  });
});

describe("EvolutionEngine A/B 基线播种", () => {
  it("发布前用质量库历史冻结 A 组，使回滚判定在真实数据下可达", () => {
    const registry = new ServiceRegistry();
    const bus = new EventBus();
    registry.registerService("eventBus", bus);
    registry.registerService("skillQualityStore", {
      get: () => ({ totalSelections: 10, totalApplied: 10, totalCompleted: 8, totalFailures: 2 }),
    });
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-ab-baseline-"));
    try {
      const engine = new EvolutionEngine(registry, bus, { storeDir });
      const ab = (engine as unknown as { evolutionABTest: EvolutionABTest }).evolutionABTest;
      const testId = ab.startTest("cycle-baseline", "orig", "evolved", "skill-baseline");
      (engine as unknown as {
        seedABaseline(skillId: string, testId: string): void;
      }).seedABaseline("skill-baseline", testId);
      expect(ab.getTestStatus(testId).variantA.successes).toBe(8);
      expect(ab.getTestStatus(testId).variantA.failures).toBe(2);
      engine.stop();
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  });
});
