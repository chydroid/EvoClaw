/**
 * Capability Upgrade — 能力评估与自动提升机制
 * 
 * 当检测到当前插件能力不足以支撑特定任务时，自动触发能力提升流程。
 * 包括：策略优化、提示词改进、模型参数调整、技能学习等。
 */

import { ServiceRegistry, EventBus } from "@evoclaw/core";
import type { CapabilityAssessment, ExecutionResult } from "./task-orchestrator";
import type { TaskType } from "./task-decomposer";

// ── Types ──────────────────────────────────────────────────

export interface UpgradeAction {
  type: "prompt_refinement" | "decomposition_adjustment" | "model_switch" | "context_enrichment" | "skill_learning" | "strategy_change";
  description: string;
  target: string;  // What to upgrade
  params: Record<string, unknown>;
  priority: number; // 1-10
  estimatedImpact: number; // 0-1
}

export interface UpgradeResult {
  action: UpgradeAction;
  applied: boolean;
  beforeAssessment: CapabilityAssessment;
  afterAssessment?: CapabilityAssessment;
  message: string;
}

export interface CapabilityProfile {
  level: number;
  taskTypeSuccessRates: Map<string, number>;
  totalExecutions: number;
  totalSuccesses: number;
  totalFailures: number;
  averageDurationMs: number;
  recentTrend: "improving" | "stable" | "declining";
  upgradeHistory: UpgradeResult[];
  lastUpgradeAt?: Date;
}

// ── Capability Upgrader ────────────────────────────────────

/** 保留的最大升级历史数，防止 upgradeHistory 无限增长 */
const MAX_UPGRADE_HISTORY = 500;

export class CapabilityUpgrader {
  private profile: CapabilityProfile;
  private pendingActions: UpgradeAction[] = [];

  constructor(
    private registry?: ServiceRegistry,
    private eventBus?: EventBus,
  ) {
    this.profile = {
      level: 5,
      taskTypeSuccessRates: new Map(),
      totalExecutions: 0,
      totalSuccesses: 0,
      totalFailures: 0,
      averageDurationMs: 0,
      recentTrend: "stable",
      upgradeHistory: [],
    };
  }

  /**
   * Analyze an execution result and determine if upgrade is needed.
   */
  analyzeExecution(result: ExecutionResult): UpgradeAction[] {
    const actions: UpgradeAction[] = [];
    const assessment = result.capabilityAssessment;

    // Update profile
    this.updateProfile(result);

    // Check for upgrade triggers
    if (assessment.needsUpgrade) {
      // 1. Prompt refinement for weak task types
      for (const weakness of assessment.weaknesses) {
        const taskTypeMatch = weakness.match(/^(\w+)\s/);
        if (taskTypeMatch) {
          actions.push({
            type: "prompt_refinement",
            description: `优化 ${taskTypeMatch[1]} 类型任务的系统提示`,
            target: taskTypeMatch[1],
            params: {
              currentSuccessRate: assessment.failureRate,
              weakness,
            },
            priority: 7,
            estimatedImpact: 0.3,
          });
        }
      }

      // 2. Decomposition adjustment if tasks are too complex
      if (result.failedTasks.some(f => f.task.estimatedComplexity >= 7)) {
        actions.push({
          type: "decomposition_adjustment",
          description: "降低子任务复杂度，增加分解粒度",
          target: "decomposer",
          params: {
            maxComplexity: 5,
            increaseGranularity: true,
          },
          priority: 8,
          estimatedImpact: 0.4,
        });
      }

      // 3. Context enrichment if tasks lack context
      if (result.failedTasks.some(f => f.error.includes("context") || f.error.includes("上下文"))) {
        actions.push({
          type: "context_enrichment",
          description: "增强任务上下文注入，提供更多项目信息",
          target: "dispatcher",
          params: {
            includeProjectStructure: true,
            includeRelatedFiles: true,
            maxContextTokens: 8000,
          },
          priority: 6,
          estimatedImpact: 0.25,
        });
      }

      // 4. Strategy change if sequential tasks are failing
      if (assessment.failureRate > 0.6) {
        actions.push({
          type: "strategy_change",
          description: "切换到更保守的顺序执行策略",
          target: "orchestrator",
          params: {
            strategy: "sequential",
            maxConcurrentTasks: 1,
            maxRetriesPerTask: 3,
          },
          priority: 9,
          estimatedImpact: 0.5,
        });
      }

      // 5. Model switch if performance is consistently poor
      if (this.profile.recentTrend === "declining" && assessment.failureRate > 0.7) {
        actions.push({
          type: "model_switch",
          description: "建议切换到更强大的模型",
          target: "model",
          params: {
            reason: "当前模型在复杂编程任务上表现不佳",
            suggestedCapability: "high",
          },
          priority: 10,
          estimatedImpact: 0.6,
        });
      }
    }

    // Sort by priority
    actions.sort((a, b) => b.priority - a.priority);
    this.pendingActions = actions;

    return actions;
  }

  /**
   * Apply an upgrade action.
   */
  async applyAction(action: UpgradeAction): Promise<UpgradeResult> {
    const beforeAssessment = this.getCurrentAssessment();
    let applied = false;
    let message = "";

    try {
      switch (action.type) {
        case "prompt_refinement":
          applied = await this.applyPromptRefinement(action);
          message = applied ? `已优化 ${action.target} 类型的系统提示` : `优化 ${action.target} 提示失败`;
          break;

        case "decomposition_adjustment":
          applied = await this.applyDecompositionAdjustment(action);
          message = applied ? "已调整分解策略，降低子任务复杂度" : "分解策略调整失败";
          break;

        case "context_enrichment":
          applied = await this.applyContextEnrichment(action);
          message = applied ? "已增强上下文注入" : "上下文增强失败";
          break;

        case "strategy_change":
          applied = true; // Strategy changes are applied at orchestrator level
          message = `已标记策略变更: ${action.params.strategy}`;
          break;

        case "model_switch":
          applied = await this.applyModelSwitch(action);
          message = applied ? "已建议模型切换" : "模型切换不可用";
          break;

        case "skill_learning":
          applied = await this.applySkillLearning(action);
          message = applied ? "已学习新技能" : "技能学习失败";
          break;

        default:
          message = `未知升级类型: ${action.type}`;
      }
    } catch (err) {
      message = `升级失败: ${err instanceof Error ? err.message : String(err)}`;
    }

    const result: UpgradeResult = {
      action,
      applied,
      beforeAssessment,
      message,
    };

    this.profile.upgradeHistory.push(result);
    // 限制历史数量，保留最近 MAX_UPGRADE_HISTORY 条
    if (this.profile.upgradeHistory.length > MAX_UPGRADE_HISTORY) {
      this.profile.upgradeHistory = this.profile.upgradeHistory.slice(-MAX_UPGRADE_HISTORY);
    }
    this.profile.lastUpgradeAt = new Date();

    this.eventBus?.publish("claude-code-tools:capability-upgraded", {
      actionType: action.type,
      applied,
      message,
    }, "capability-upgrader").catch(() => {});

    return result;
  }

  /**
   * Apply all pending upgrade actions.
   */
  async applyAllPending(): Promise<UpgradeResult[]> {
    const results: UpgradeResult[] = [];
    const actions = [...this.pendingActions];
    this.pendingActions = [];

    for (const action of actions) {
      const result = await this.applyAction(action);
      results.push(result);
    }

    return results;
  }

  /**
   * Get current capability profile.
   */
  getProfile(): CapabilityProfile {
    return {
      ...this.profile,
      taskTypeSuccessRates: new Map(this.profile.taskTypeSuccessRates),
      upgradeHistory: [...this.profile.upgradeHistory],
    };
  }

  /**
   * Get current assessment summary.
   */
  getCurrentAssessment(): CapabilityAssessment {
    const successRate = this.profile.totalExecutions > 0
      ? this.profile.totalSuccesses / this.profile.totalExecutions
      : 1;

    return {
      level: this.profile.level,
      strengths: this.getStrengths(),
      weaknesses: this.getWeaknesses(),
      failureRate: 1 - successRate,
      averageTaskDurationMs: this.profile.averageDurationMs,
      recommendation: this.getRecommendation(successRate),
      needsUpgrade: successRate < 0.5,
    };
  }

  /**
   * Get pending upgrade actions.
   */
  getPendingActions(): UpgradeAction[] {
    return [...this.pendingActions];
  }

  // ── Private Methods ──────────────────────────────────────

  private updateProfile(result: ExecutionResult): void {
    this.profile.totalExecutions++;
    
    const successCount = result.completedTasks.length;
    const failCount = result.failedTasks.length;
    // 统一为执行级别计数：成功/失败执行数而非任务数，与 totalExecutions 粒度一致，
    // 避免 successRate = totalSuccesses / totalExecutions 混用两种粒度。
    // 互斥计数：含失败任务的执行计为失败，否则计为成功。
    if (failCount > 0) {
      this.profile.totalFailures++;
    } else if (successCount > 0) {
      this.profile.totalSuccesses++;
    }

    // Update average duration
    const totalTasks = successCount + failCount;
    if (totalTasks > 0) {
      this.profile.averageDurationMs = Math.round(
        (this.profile.averageDurationMs * (this.profile.totalExecutions - 1) + result.totalDurationMs / totalTasks) /
        this.profile.totalExecutions
      );
    }

    // 按任务类型聚合本次执行的成功/失败数，再对每个类型应用一次 EMA 更新，
    // 避免逐任务连续应用 EMA 导致失真（如一次执行 10 个同类成功任务会被拉到接近 1.0）
    const typeStats = new Map<string, { success: number; fail: number }>();
    for (const completed of result.completedTasks) {
      const type = completed.taskType;
      if (!type) continue;
      const stats = typeStats.get(type) ?? { success: 0, fail: 0 };
      stats.success++;
      typeStats.set(type, stats);
    }
    for (const failed of result.failedTasks) {
      const type = failed.task.type;
      const stats = typeStats.get(type) ?? { success: 0, fail: 0 };
      stats.fail++;
      typeStats.set(type, stats);
    }

    // 对每个任务类型基于本次批次的成功率应用一次 EMA
    for (const [type, stats] of typeStats) {
      const total = stats.success + stats.fail;
      if (total <= 0) continue;
      const batchSuccessRate = stats.success / total;
      const current = this.profile.taskTypeSuccessRates.get(type) ?? 0.5;
      // Exponential moving average
      this.profile.taskTypeSuccessRates.set(type, current * 0.8 + batchSuccessRate * 0.2);
    }

    // Update trend
    const recentHistory = this.profile.upgradeHistory.slice(-5);
    if (recentHistory.length >= 3) {
      const recentApplied = recentHistory.filter(r => r.applied).length;
      if (recentApplied >= 3) {
        this.profile.recentTrend = "improving";
      } else if (recentApplied <= 1) {
        this.profile.recentTrend = "declining";
      } else {
        this.profile.recentTrend = "stable";
      }
    }

    // Update level
    const successRate = this.profile.totalSuccesses / Math.max(this.profile.totalExecutions, 1);
    this.profile.level = Math.max(1, Math.min(10, Math.round(successRate * 8 + 2)));
  }

  private getStrengths(): string[] {
    const strengths: string[] = [];
    for (const [type, rate] of this.profile.taskTypeSuccessRates) {
      if (rate >= 0.8) {
        strengths.push(`${type} 成功率 ${(rate * 100).toFixed(0)}%`);
      }
    }
    if (this.profile.averageDurationMs < 15000) {
      strengths.push("响应速度快");
    }
    return strengths;
  }

  private getWeaknesses(): string[] {
    const weaknesses: string[] = [];
    for (const [type, rate] of this.profile.taskTypeSuccessRates) {
      if (rate < 0.5) {
        weaknesses.push(`${type} 成功率低 (${(rate * 100).toFixed(0)}%)`);
      }
    }
    if (this.profile.averageDurationMs > 60000) {
      weaknesses.push("响应速度慢");
    }
    return weaknesses;
  }

  private getRecommendation(successRate: number): string {
    if (successRate >= 0.9) return "能力优秀，可处理高复杂度任务";
    if (successRate >= 0.7) return "能力良好，建议优化弱项任务类型";
    if (successRate >= 0.5) return "能力一般，建议增强上下文和提示策略";
    return "能力不足，需要升级模型或优化任务规划";
  }

  private async applyPromptRefinement(action: UpgradeAction): Promise<boolean> {
    // In a real implementation, this would modify the system prompts
    // For now, we emit an event so the LLMDispatcher can pick it up
    this.eventBus?.publish("claude-code-tools:prompt-refinement", {
      taskType: action.target,
      params: action.params,
    }, "capability-upgrader").catch(() => {});
    return true;
  }

  private async applyDecompositionAdjustment(action: UpgradeAction): Promise<boolean> {
    this.eventBus?.publish("claude-code-tools:decomposition-adjustment", {
      params: action.params,
    }, "capability-upgrader").catch(() => {});
    return true;
  }

  private async applyContextEnrichment(action: UpgradeAction): Promise<boolean> {
    this.eventBus?.publish("claude-code-tools:context-enrichment", {
      params: action.params,
    }, "capability-upgrader").catch(() => {});
    return true;
  }

  private async applyModelSwitch(action: UpgradeAction): Promise<boolean> {
    // ★ M2（2026-12-21 审计）：原实现三重错配必然失败——
    // ① 服务 id：解析 "configManager"，但注册表实际注册 id 为 "config"
    //   （apps/server/src/index.ts:339），resolveService 恒 undefined；
    // ② 方法：调用不存在的 updateConfig()，ConfigManager 真实 API 是异步
    //   set(path, value, options)（packages/core/src/config.ts:410）；
    // ③ 配置键：写 "llm.preferredModel"（schema 无此键），值还是能力档位
    //   "high" 而非模型标识。且 ConfigManager 的 llm 段并非运行时模型选择
    //   来源——运行时模型状态由 protocol-adapter 的 savedLLMProviders /
    //   currentModelId 独占管理（data/llm-providers.json）。
    // 修复：改为通过 EventBus 向模型切换的所有者 protocol-adapter 发出
    // 切换请求（其订阅后在已保存提供商内解析并执行真实切换，复用
    // /api/models/switch 的同一套逻辑）。无 EventBus 时如实报告不可用。
    if (!this.eventBus) return false;

    this.eventBus.publish("claude-code-tools:model-switch-requested", {
      suggestedCapability: action.params.suggestedCapability,
      reason: action.params.reason,
    }, "capability-upgrader").catch(() => {});
    return true;
  }

  private async applySkillLearning(action: UpgradeAction): Promise<boolean> {
    // 技能学习：检索注册表，找到匹配技能后确保它**已安装**。
    // 旧实现只确认技能存在就返回 true，升级动作实际什么都没做。
    if (!this.registry) return false;

    const skillManager = this.registry.resolveService<{
      searchSkills(query: Record<string, unknown>): Promise<{ entries?: Array<{ skillId?: string; name?: string }> } | unknown[]>;
      listSkills(): Promise<Array<{ id: string; name: string }>>;
      installSkill(path: string): Promise<unknown>;
      installOptionalSkill(name: string): Promise<unknown>;
      installFromMarketplace(name: string): Promise<unknown>;
    }>("skillManager");

    if (!skillManager || !action.target) return false;

    try {
      const result = await skillManager.searchSkills({ keyword: action.target });
      const entries: Array<{ skillId?: string; name?: string }> = Array.isArray(result)
        ? (result as Array<{ skillId?: string; name?: string }>)
        : (result?.entries ?? []);
      if (entries.length === 0) return false;

      const installed = await skillManager.listSkills();
      const installedIds = new Set(installed.map((s) => s.id));
      const installedNames = new Set(installed.map((s) => s.name));
      const best = entries[0];
      const name = typeof best.name === "string" ? best.name : "";

      // 1. 已安装（注册表条目或同名本地技能）→ 技能学习已生效
      if ((best.skillId && installedIds.has(best.skillId)) || (name && installedNames.has(name))) {
        return true;
      }
      if (!name) return false;

      // 2. 未安装：优先按名字激活 optional 技能，其次从 marketplace 安装。
      //    两条路径都可能因「本地没有该技能 / 网络不可用」失败，失败即如实返回 false。
      try {
        await skillManager.installOptionalSkill(name);
        return true;
      } catch { /* not an optional skill */ }
      try {
        await skillManager.installFromMarketplace(name);
        return true;
      } catch (err) {
        process.stderr.write(
          `[CapabilityUpgrader] skill_learning install failed for "${name}": ${err instanceof Error ? err.message : String(err)}\n`,
        );
        return false;
      }
    } catch {
      return false;
    }
  }
}
