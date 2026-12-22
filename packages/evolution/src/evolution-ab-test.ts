/**
 * EvolutionABTest — 进化 A/B 测试 + 自动回滚
 *
 * 为进化结果实现 A/B 测试框架：
 *   - Variant A = 原始行为（baseline）
 *   - Variant B = 新进化行为
 *   - 当 B 的成功率显著低于 A 时自动建议回滚
 *   - 超过 24 小时的测试自动结束
 *
 * Hermes R38 对齐：A/B 测试从「只 startTest 从不回收」变成真闭环——
 *   - toJSON()/loadFrom() 跨重启持久化（与 EvolutionEngine state.json 同源）；
 *   - skillId 把测试关联到具体技能，recordSkillResult 直接按技能名记录；
 *   - consumeDueRollbacks() 供引擎/网关轮询，shouldRollback 命中即发出回滚事件。
 */

import { randomUUID } from "crypto";

// ── Types ──────────────────────────────────────────────────

interface TestRecord {
  testId: string;
  evolutionId: string;
  /** 被测试的技能 ID（持久化后用于跨重启的结果归因） */
  skillId?: string;
  variantA: { successes: number; failures: number };
  variantB: { successes: number; failures: number };
  metricsA: Array<Record<string, number>>;
  metricsB: Array<Record<string, number>>;
  startedAt: Date;
  concluded: boolean;
  winner?: "A" | "B";
  /** 已对外发布的回滚决定，避免重复回滚 */
  rollbackEmitted?: boolean;
}

export interface TestStatus {
  testId: string;
  variantA: { successes: number; failures: number };
  variantB: { successes: number; failures: number };
  winner?: "A" | "B";
  confidence: number;
}

// ── Constants ──────────────────────────────────────────────

const TEST_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours
const MIN_SAMPLES_FOR_ROLLBACK = 5;
const ROLLBACK_THRESHOLD = 0.7; // B's success rate must be < A's * 0.7

// ── EvolutionABTest ────────────────────────────────────────

export class EvolutionABTest {
  private tests: Map<string, TestRecord> = new Map();

  /**
   * 启动一个 A/B 测试。
   * @returns testId
   */
  startTest(evolutionId: string, _originalBehavior: string, _newBehavior: string, skillId?: string): string {
    this.expireOldTests();

    const testId = `abt-${randomUUID()}`;

    this.tests.set(testId, {
      testId,
      evolutionId,
      skillId,
      variantA: { successes: 0, failures: 0 },
      variantB: { successes: 0, failures: 0 },
      metricsA: [],
      metricsB: [],
      startedAt: new Date(),
      concluded: false,
    });

    return testId;
  }

  /**
   * 记录一次测试结果。
   */
  recordResult(testId: string, variant: "A" | "B", success: boolean, metrics?: Record<string, number>): void {
    this.expireOldTests();
    const test = this.tests.get(testId);
    if (!test || test.concluded) return;

    const bucket = variant === "A" ? test.variantA : test.variantB;
    const metricsBucket = variant === "A" ? test.metricsA : test.metricsB;

    if (success) {
      bucket.successes++;
    } else {
      bucket.failures++;
    }

    if (metrics) {
      metricsBucket.push(metrics);
    }

    // Check if we can conclude the test
    this.maybeConcludeTest(test);
  }

  /**
   * 按技能 ID 归因一次真实执行结果（B 组）。
   * 引擎在技能使用成功/失败时调用：找到该技能最近的未结束测试并记录。
   * 没有关联测试时静默返回 false（普通技能使用不产生 A/B 样本）。
   */
  recordSkillResult(skillId: string, success: boolean): boolean {
    this.expireOldTests();
    // ★ S3（2026-12-21 审计）：Map 按插入序遍历，此前命中第一个（最旧）
    // 未结束测试即返回，同一技能在飞的多个测试中，新测试永远收不到归因，
    // 与注释「找到该技能最近的未结束测试」相反。改为逆序（最新优先）。
    const tests = Array.from(this.tests.values()).reverse();
    for (const test of tests) {
      if (test.skillId !== skillId || test.concluded) continue;
      this.recordResult(test.testId, "B", success);
      return true;
    }
    return false;
  }

  /** 有该技能在飞的测试（供引擎判断是否进入 A/B 观测期） */
  hasActiveTest(skillId: string): boolean {
    this.expireOldTests();
    return [...this.tests.values()].some((t) => t.skillId === skillId && !t.concluded);
  }

  /**
   * 拉取所有「B 显著差于 A 且尚未对外发布」的回滚决定。
   * 引擎消费后发 EVOLUTION_ROLLBACK 事件；重复调用不会重复发布。
   */
  consumeDueRollbacks(): Array<{ testId: string; cycleId: string; skillId?: string; rateA: number; rateB: number }> {
    this.expireOldTests();
    const due: Array<{ testId: string; cycleId: string; skillId?: string; rateA: number; rateB: number }> = [];
    for (const test of this.tests.values()) {
      if (test.rollbackEmitted || !this.shouldRollback(test.testId)) continue;
      const totalA = test.variantA.successes + test.variantA.failures;
      const totalB = test.variantB.successes + test.variantB.failures;
      test.rollbackEmitted = true;
      test.concluded = true;
      test.winner = "A";
      due.push({
        testId: test.testId,
        cycleId: test.evolutionId,
        skillId: test.skillId,
        rateA: totalA > 0 ? test.variantA.successes / totalA : 0,
        rateB: totalB > 0 ? test.variantB.successes / totalB : 0,
      });
    }
    return due;
  }

  /** 序列化全部测试状态（与 EvolutionEngine state.json 同源持久化） */
  toJSON(): unknown[] {
    return [...this.tests.values()];
  }

  /** 从持久化状态恢复（坏数据逐条跳过，不影响其余测试） */
  loadFrom(data: unknown): void {
    this.tests.clear();
    if (!Array.isArray(data)) return;
    for (const raw of data) {
      if (!raw || typeof raw !== "object") continue;
      const t = raw as Partial<TestRecord> & { startedAt?: string };
      if (typeof t.testId !== "string" || typeof t.evolutionId !== "string") continue;
      this.tests.set(t.testId, {
        testId: t.testId,
        evolutionId: t.evolutionId,
        skillId: typeof t.skillId === "string" ? t.skillId : undefined,
        variantA: {
          successes: Number(t.variantA?.successes) || 0,
          failures: Number(t.variantA?.failures) || 0,
        },
        variantB: {
          successes: Number(t.variantB?.successes) || 0,
          failures: Number(t.variantB?.failures) || 0,
        },
        metricsA: [],
        metricsB: [],
        startedAt: t.startedAt ? new Date(t.startedAt) : new Date(),
        concluded: Boolean(t.concluded),
        winner: t.winner === "A" || t.winner === "B" ? t.winner : undefined,
        rollbackEmitted: Boolean(t.rollbackEmitted),
      });
    }
  }

  /** 所有测试的快照（用于状态观测与效果实测） */
  getAllStatuses(): TestStatus[] {
    this.expireOldTests();
    return [...this.tests.keys()].map((id) => this.getTestStatus(id));
  }

  /**
   * 获取当前测试状态。
   */
  getTestStatus(testId: string): TestStatus {
    this.expireOldTests();
    const test = this.tests.get(testId);

    if (!test) {
      return {
        testId,
        variantA: { successes: 0, failures: 0 },
        variantB: { successes: 0, failures: 0 },
        confidence: 0,
      };
    }

    const totalA = test.variantA.successes + test.variantA.failures;
    const totalB = test.variantB.successes + test.variantB.failures;
    const rateA = totalA > 0 ? test.variantA.successes / totalA : 0;
    const rateB = totalB > 0 ? test.variantB.successes / totalB : 0;

    // Simple confidence: based on sample size and rate difference
    const minSamples = Math.min(totalA, totalB);
    const confidence = this.computeConfidence(rateA, rateB, minSamples);

    return {
      testId: test.testId,
      variantA: { ...test.variantA },
      variantB: { ...test.variantB },
      winner: test.winner,
      confidence,
    };
  }

  /**
   * 判断是否应该回滚（variant B 显著差于 variant A）。
   *
   * 条件：B 的成功率 < A 的成功率 * 0.7，且至少有 5 个样本。
   */
  shouldRollback(testId: string): boolean {
    const test = this.tests.get(testId);
    if (!test) return false;

    const totalA = test.variantA.successes + test.variantA.failures;
    const totalB = test.variantB.successes + test.variantB.failures;

    if (totalA < MIN_SAMPLES_FOR_ROLLBACK || totalB < MIN_SAMPLES_FOR_ROLLBACK) {
      return false;
    }

    const rateA = totalA > 0 ? test.variantA.successes / totalA : 0;
    const rateB = totalB > 0 ? test.variantB.successes / totalB : 0;

    // If A has zero success rate, B can't be "significantly worse" relative to A
    if (rateA === 0) return false;

    return rateB < rateA * ROLLBACK_THRESHOLD;
  }

  // ── Private Methods ──────────────────────────────────────

  /**
   * Compute a simple confidence score (0-1) based on rate difference and sample size.
   * Uses a heuristic: larger sample sizes and larger rate differences yield higher confidence.
   */
  private computeConfidence(rateA: number, rateB: number, minSamples: number): number {
    if (minSamples === 0) return 0;

    const rateDiff = Math.abs(rateA - rateB);
    // Sample size factor: confidence grows with sqrt(minSamples), capped at 1
    const sampleFactor = Math.min(1, Math.sqrt(minSamples) / 10);
    // Rate difference factor: larger differences = more confident
    const diffFactor = Math.min(1, rateDiff * 2);

    return Math.min(1, sampleFactor * diffFactor);
  }

  /**
   * Try to conclude a test if we have enough data.
   */
  private maybeConcludeTest(test: TestRecord): void {
    const totalA = test.variantA.successes + test.variantA.failures;
    const totalB = test.variantB.successes + test.variantB.failures;

    // Need at least 10 samples per variant to conclude
    if (totalA < 10 || totalB < 10) return;

    const rateA = totalA > 0 ? test.variantA.successes / totalA : 0;
    const rateB = totalB > 0 ? test.variantB.successes / totalB : 0;

    // Conclude if there's a clear winner (difference > 20%)
    if (Math.abs(rateA - rateB) > 0.2) {
      test.concluded = true;
      test.winner = rateB > rateA ? "B" : "A";
    }
  }

  /**
   * Auto-cleanup: expire tests older than 24 hours.
   */
  private expireOldTests(): void {
    const now = Date.now();

    for (const [testId, test] of this.tests) {
      const age = now - test.startedAt.getTime();
      if (age > TEST_EXPIRY_MS && !test.concluded) {
        test.concluded = true;

        // Determine winner at expiry time
        const totalA = test.variantA.successes + test.variantA.failures;
        const totalB = test.variantB.successes + test.variantB.failures;
        const rateA = totalA > 0 ? test.variantA.successes / totalA : 0;
        const rateB = totalB > 0 ? test.variantB.successes / totalB : 0;

        test.winner = rateB >= rateA ? "B" : "A";
      }

      // Remove concluded tests that are very old (> 48h) to prevent unbounded growth
      if (age > TEST_EXPIRY_MS * 2) {
        this.tests.delete(testId);
      }
    }
  }
}
