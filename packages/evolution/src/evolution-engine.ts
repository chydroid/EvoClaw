import {
  ServiceRegistry,
  EventBus,
  SystemEvents,
  atomicWriteFileSync,
  type EventHandler,
  type EvoEvent,
  type EvolutionCycle,
  type ReinforcementFeedback,
  type LearningEntry,
  type LearningSession,
  type LearningTrigger,
  type LearningCategory,
  type HotReloadEvent,
} from "@evoclaw/core";
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { RequirementMiner } from "./requirement-miner";
import { EvolutionProposer } from "./evolution-proposer";
import { EvolutionEvaluator } from "./evolution-evaluator";
import { HotReloadManager } from "./hot-reload-manager";
import { ExperienceAnalyzer } from "./experience-analyzer";
import { ReinforcementFeedbackSystem } from "./reinforcement-feedback";
import { LearningJournal } from "./learning-journal";
import { ProgressReporter } from "./progress-reporter";
import { ConstraintGate } from "./constraint-gate";
import { ExternalReflector } from "./external-reflector";
import type { ExecutionTrace } from "./external-reflector";
import { LLMReflector } from "./llm-reflector";
import { EvolutionThreshold, type EvolutionThresholdConfig } from "./evolution-threshold";
import { SandboxExecutor } from "./sandbox-executor";
import { GeneticEvolutionEngine, type FitnessScore } from "./genetic-engine";
import { ExperienceDistiller } from "./experience-distiller";
import { EvolutionABTest, type TestStatus } from "./evolution-ab-test";
import { EvolutionApplier } from "./evolution-applier";
import type { ExperienceAnalysis } from "./experience-analyzer";
import type { SkillExecutionResult } from "@evoclaw/core";

export class EvolutionEngine {
  requirementMiner: RequirementMiner;
  proposer: EvolutionProposer;
  evaluator: EvolutionEvaluator;
  hotReload: HotReloadManager;
  experienceAnalyzer: ExperienceAnalyzer;
  reinforcement: ReinforcementFeedbackSystem;
  learningJournal: LearningJournal;
  progressReporter: ProgressReporter;
  private constraintGate: ConstraintGate;
  private externalReflector: ExternalReflector;
  private llmReflector: LLMReflector;
  private evolutionThreshold: EvolutionThreshold;
  private sandboxExecutor: SandboxExecutor;
  private geneticEngine: GeneticEvolutionEngine;
  private experienceDistiller: ExperienceDistiller;
  private applier: EvolutionApplier;
  private evolutionABTest: EvolutionABTest | null = null;

  private cycles = new Map<string, EvolutionCycle>();
  private feedbackStore: ReinforcementFeedback[] = [];
  private maxFeedbackStoreEntries = 500;
  // 内存中 cycles 条目上限，与磁盘持久化的 slice(-500) 对齐，防止无界增长
  private readonly maxCyclesEntries = 500;
  private storeDir: string;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  // 保存 EventBus 订阅 ID，stop() 时逐一取消订阅
  private subscriptionIds: string[] = [];

  constructor(
    private registry: ServiceRegistry,
    private eventBus: EventBus,
    private runtimeOptions: { storeDir?: string } = {}
  ) {
    this.storeDir = this.runtimeOptions.storeDir || path.resolve(process.cwd(), "data", "evolution");
    this.requirementMiner = new RequirementMiner(registry, eventBus);
    this.proposer = new EvolutionProposer(registry, eventBus);
    this.evaluator = new EvolutionEvaluator(registry, eventBus);
    this.hotReload = new HotReloadManager(registry, eventBus);
    this.experienceAnalyzer = new ExperienceAnalyzer(registry, eventBus);
    this.reinforcement = new ReinforcementFeedbackSystem(registry, eventBus);
    this.learningJournal = new LearningJournal(registry, eventBus, {
      journalPath: path.join(this.storeDir, "LEARNINGS.md"),
    });
    this.progressReporter = new ProgressReporter(registry, eventBus);
    this.constraintGate = new ConstraintGate();
    this.externalReflector = new ExternalReflector(registry, eventBus);
    this.llmReflector = new LLMReflector(registry, eventBus);
    this.evolutionThreshold = new EvolutionThreshold();
    this.sandboxExecutor = new SandboxExecutor(registry, eventBus);
    this.geneticEngine = new GeneticEvolutionEngine(registry, eventBus);
    this.experienceDistiller = new ExperienceDistiller(registry, eventBus);
    this.applier = new EvolutionApplier(registry, eventBus, this.storeDir);

    this.evolutionABTest = new EvolutionABTest();

    registry.registerService("evolutionEngine", this);
    this.loadFromDisk();
    this.subscribeToEvents();
  }

  private schedulePersist(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => this.persistToDisk(), 5000);
    this.persistTimer.unref();
  }

  private persistToDisk(): void {
    try {
      const state = {
        cycles: Array.from(this.cycles.values()).slice(-500),
        feedback: this.feedbackStore.slice(-500),
        abTests: this.evolutionABTest?.toJSON() ?? [],
        savedAt: new Date().toISOString(),
      };
      const statePath = path.join(this.storeDir, "state.json");
      atomicWriteFileSync(statePath, JSON.stringify(state));
    } catch (err) {
      process.stderr.write(`[EvolutionEngine] Failed to persist: ${err}\n`);
    }
  }

  private loadFromDisk(): void {
    try {
      const filePath = path.join(this.storeDir, "state.json");
      if (!fs.existsSync(filePath)) return;
      const raw = fs.readFileSync(filePath, "utf-8");
      const data = JSON.parse(raw);
      const toDate = (v: unknown) => (v instanceof Date ? v : (v ? new Date(v as string) : null));
      if (Array.isArray(data.cycles)) {
        for (const c of data.cycles) {
          if (c && c.id) {
            c.startedAt = toDate(c.startedAt);
            c.completedAt = toDate(c.completedAt);
            this.cycles.set(c.id, c);
          }
        }
      }
      if (Array.isArray(data.feedback)) {
        // data 来自磁盘 JSON.parse(any)；逐项做类型守卫，避免直接 trust any
        const feedbackList = data.feedback as unknown[];
        this.feedbackStore = feedbackList
          .filter((f: unknown): f is Record<string, unknown> => f !== null && typeof f === "object")
          .map((f): ReinforcementFeedback => ({
            ...(f as unknown as ReinforcementFeedback),
            collectedAt: toDate(f.collectedAt) ?? new Date(),
          }));
      }
      // A/B 测试跨重启恢复：否则 startTest 后进程重启，所有观测样本和回滚决定全丢。
      if (Array.isArray(data.abTests)) {
        this.evolutionABTest?.loadFrom(data.abTests);
      }
    } catch (err) {
      process.stderr.write(`[EvolutionEngine] Failed to load from disk: ${err}\n`);
    }
  }

  /** IService 三件套（start/stop/healthCheck）：让 registry.stopAll() 能自动收尾。 */
  async start(): Promise<void> {
    this.stopped = false;
  }

  stop(): void {
    this.stopped = true;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.persistToDisk();
    // 取消所有 EventBus 订阅，避免停止后仍接收事件
    for (const id of this.subscriptionIds) {
      this.eventBus.unsubscribe(id);
    }
    this.subscriptionIds = [];
    this.learningJournal.stop();
  }

  private subscribeToEvents(): void {
    // 订阅辅助：subscribe 后记录 ID，便于 stop() 时取消订阅
    const track = (eventType: string, handler: EventHandler) => {
      const sub = this.eventBus.subscribe(eventType, handler);
      this.subscriptionIds.push(sub.id);
    };

    track(SystemEvents.TASK_FAILED, async (event) => {
      if (this.stopped) return;
      const taskData = event.data as Record<string, unknown>;
      if (taskData?.error) {
        const skillId = taskData.skillId ? String(taskData.skillId) : null;
        const source = String(taskData.source || "task-executor");

        // 记录失败到进化门槛
        this.evolutionThreshold.recordFailure(skillId, source);

        const session = this.learningJournal.startSession(
          String(taskData.taskId || randomUUID()),
          String(taskData.description || "任务执行失败")
        );

        const entry = this.learningJournal.recordLearning({
          trigger: "task_failure",
          category: "error_fix",
          title: `任务执行失败: ${String(taskData.description || taskData.error).slice(0, 80)}`,
          context: `在执行任务时发生错误`,
          error: String(taskData.error),
          rootCause: taskData.rootCause ? String(taskData.rootCause) : undefined,
          source: String(taskData.source || taskData.skillId || "task-executor"),
          tags: ["task-failure", "auto-detected"],
          metadata: { taskData },
        });

        this.learningJournal.addEntryToSession(session.id, entry);

        const similarEntries = this.learningJournal.findSimilarEntries(
          String(taskData.error),
          String(taskData.source || taskData.skillId || "")
        );

        if (similarEntries.length > 0) {
          const entryForCorrection = similarEntries[0];
          if (!entryForCorrection.resolved) {
            this.learningJournal.resolveEntry(
              entryForCorrection.id,
              "evolution-engine",
              `发现相似错误模式，自动关联: ${entry.id}`
            );
          }
        }

        this.learningJournal.completeSession(session.id, false);

        // 使用 LLM 驱动的反思分析
        const trace: ExecutionTrace = {
          taskId: String(taskData.taskId || event.id),
          skillId: taskData.skillId ? String(taskData.skillId) : undefined,
          error: taskData.error ? String(taskData.error) : undefined,
          steps: [],
          context: taskData,
        };
        const reflection = await this.llmReflector.reflect(trace);

        if (!reflection.shouldEvolve) {
          return;
        }

        // 进化门槛检查
        const currentSuccessRate = taskData.successRate !== undefined
          ? Number(taskData.successRate)
          : undefined;
        const thresholdCheck = this.evolutionThreshold.check(
          "task_failure",
          skillId,
          currentSuccessRate
        );

        if (!thresholdCheck.allowed) {
          process.stdout.write(`[EvolutionEngine] Evolution threshold blocked: ${thresholdCheck.reason}\n`);
          return;
        }

        this.evolutionThreshold.recordEvolution(skillId ?? undefined, "task_failure");
        await this.startEvolutionCycle("task_failure", {
          taskData,
          reflection,
          thresholdCheck,
        });
      }
    });

    track(SystemEvents.USER_CORRECTION_RECEIVED, async (event) => {
      if (this.stopped) return;
      const data = event.data as Record<string, unknown>;

      const session = this.learningJournal.startSession(
        String(data.taskId || randomUUID()),
        String(data.description || "用户纠正")
      );

      const entry = this.learningJournal.recordLearning({
        trigger: "user_correction",
        category: "correction",
        title: `用户纠正: ${String(data.title || data.context || "").slice(0, 80)}`,
        context: String(data.context || "用户提供了纠正"),
        error: data.originalError ? String(data.originalError) : undefined,
        correction: data.correction ? String(data.correction) : undefined,
        solution: data.preferredApproach ? String(data.preferredApproach) : undefined,
        source: String(data.source || "user-interaction"),
        tags: ["user-correction", ...(Array.isArray(data.tags) ? data.tags as string[] : [])],
        metadata: { userData: data },
      });

      this.learningJournal.addEntryToSession(session.id, entry);
      this.learningJournal.completeSession(session.id, true);

      if (data.triggerEvolution !== false) {
        // 用户反馈直接允许进化（用户主动触发）
        this.evolutionThreshold.recordEvolution(undefined, "user_feedback");
        await this.startEvolutionCycle("user_feedback", {
          correctionEvent: data,
          description: data.description || data.context,
        });
      }
    });

    track(SystemEvents.CAPABILITY_GAP_DETECTED, async (event) => {
      if (this.stopped) return;
      const data = event.data as Record<string, unknown>;

      const existingGaps = this.learningJournal.getEntries({
        trigger: "capability_gap",
        resolved: false,
      });

      const isDuplicate = existingGaps.some(
        (e) => e.title.includes(String(data.capability || "").slice(0, 30))
      );

      if (!isDuplicate) {
        const session = this.learningJournal.startSession(
          String(data.taskId || randomUUID()),
          String(data.description || "能力缺口检测")
        );

        const entry = this.learningJournal.recordLearning({
          trigger: "capability_gap",
          category: "new_capability_needed",
          title: `缺少能力: ${String(data.capability || data.title || "").slice(0, 80)}`,
          context: String(data.context || "用户请求了当前系统不具备的能力"),
          solution: data.suggestedSolution ? String(data.suggestedSolution) : undefined,
          source: String(data.source || "capability-detector"),
          tags: ["capability-gap", "feature-request", ...(Array.isArray(data.tags) ? data.tags as string[] : [])],
          metadata: { capabilityData: data },
        });

        this.learningJournal.addEntryToSession(session.id, entry);
        this.learningJournal.completeSession(session.id, true);

        if (data.triggerEvolution !== false) {
          const thresholdCheck = this.evolutionThreshold.check("usage_pattern", null);
          if (!thresholdCheck.allowed) {
            process.stdout.write(`[EvolutionEngine] Evolution threshold blocked (capability gap): ${thresholdCheck.reason}\n`);
            return;
          }
          this.evolutionThreshold.recordEvolution(undefined, "usage_pattern");
          await this.startEvolutionCycle("usage_pattern", {
            capabilityGap: data,
            gapDescription: data.description || data.context,
          });
        }
      }
    });

    track(SystemEvents.EXTERNAL_FAILURE_DETECTED, async (event) => {
      if (this.stopped) return;
      const data = event.data as Record<string, unknown>;

      const session = this.learningJournal.startSession(
        String(data.taskId || randomUUID()),
        String(data.description || "外部依赖失败")
      );

      const entry = this.learningJournal.recordLearning({
        trigger: "api_failure",
        category: "external_dependency",
        title: `外部依赖失败: ${String(data.service || data.endpoint || "").slice(0, 80)}`,
        context: String(data.context || "调用外部服务或API时发生错误"),
        error: data.error ? String(data.error) : undefined,
        rootCause: data.rootCause ? String(data.rootCause) : undefined,
        solution: data.fallback ? String(data.fallback) : "考虑添加降级策略或备用方案",
        codeSnippet: data.fallbackCode ? String(data.fallbackCode) : undefined,
        source: String(data.source || data.service || "external-dependency"),
        severity: data.severity as "critical" | "high" | "medium" | "low" | "info" | undefined,
        tags: ["api-failure", "external-dependency", ...(Array.isArray(data.tags) ? data.tags as string[] : [])],
        metadata: { externalData: data },
      });

      this.learningJournal.addEntryToSession(session.id, entry);

      if (data.solution || data.fallback) {
        this.learningJournal.resolveEntry(
          entry.id,
          "evolution-engine",
          String(data.solution || data.fallback || "已提供降级方案")
        );
      }

      this.learningJournal.completeSession(session.id, !!data.solution);

      if (data.triggerEvolution !== false) {
        const thresholdCheck = this.evolutionThreshold.check("performance_degradation", null);
        if (!thresholdCheck.allowed) {
          process.stdout.write(`[EvolutionEngine] Evolution threshold blocked (external failure): ${thresholdCheck.reason}\n`);
          return;
        }
        this.evolutionThreshold.recordEvolution(undefined, "performance_degradation");
        await this.startEvolutionCycle("performance_degradation", {
          externalFailure: data,
          errorInfo: data.error,
        });
      }
    });

    track(SystemEvents.KNOWLEDGE_IMPROVEMENT_FOUND, async (event) => {
      if (this.stopped) return;
      const data = event.data as Record<string, unknown>;

      const session = this.learningJournal.startSession(
        String(data.taskId || randomUUID()),
        String(data.description || "知识改进发现")
      );

      const entry = this.learningJournal.recordLearning({
        trigger: data.isOutdated ? "knowledge_outdated" : "pattern_improvement",
        category: data.isOutdated ? "knowledge_update" : "better_approach",
        title: `${data.isOutdated ? "知识过时" : "更优方法"}: ${String(data.title || data.description || "").slice(0, 80)}`,
        context: String(data.context || "发现了更好的实现方式或知识需要更新"),
        correction: data.newApproach ? String(data.newApproach) : undefined,
        solution: data.recommendedAction ? String(data.recommendedAction) : undefined,
        codeSnippet: data.improvedCode ? String(data.improvedCode) : undefined,
        source: String(data.source || "knowledge-scanner"),
        tags: [data.isOutdated ? "outdated-knowledge" : "better-approach", "improvement", ...(Array.isArray(data.tags) ? data.tags as string[] : [])],
        metadata: { knowledgeData: data },
      });

      this.learningJournal.addEntryToSession(session.id, entry);

      if (data.solution || data.recommendedAction) {
        this.learningJournal.resolveEntry(
          entry.id,
          "evolution-engine",
          String(data.solution || data.recommendedAction || "已记录改进方案")
        );
      }

      this.learningJournal.completeSession(session.id, true);

      if (data.triggerEvolution !== false) {
        const thresholdCheck = this.evolutionThreshold.check("manual", null);
        if (!thresholdCheck.allowed) {
          process.stdout.write(`[EvolutionEngine] Evolution threshold blocked (knowledge improvement): ${thresholdCheck.reason}\n`);
          return;
        }
        this.evolutionThreshold.recordEvolution(undefined, "manual");
        await this.startEvolutionCycle("manual", {
          improvement: data,
          description: data.description || data.context,
        });
      }
    });

    // ── 应用层：EVOLUTION_PUBLISHED / evolution.hotreload / evolution.rollback 的真实消费者 ──
    // 修复热重载断裂：候选通过评估 + 沙箱后，由 EvolutionApplier 真正落地。
    track(SystemEvents.EVOLUTION_PUBLISHED, async (event) => {
      if (this.stopped) return;
      const data = event.data as Record<string, unknown>;
      const cycleId = String(data.cycleId || "");
      const candidateId = String(data.candidateId || "");
      const cycle = this.cycles.get(cycleId);
      const candidate = cycle?.candidates.find((c) => c.id === candidateId);
      if (!cycle || !candidate) return;

      const result = await this.applier.applyCandidate(cycle, candidate);
      process.stdout.write(
        `[EvolutionEngine] Evolution ${candidateId.slice(0, 8)} applied → ${result.mode}: ${result.detail}\n`
      );

      if (result.applied) {
        // 应用成功 → 强化反馈（供 reinforcement / experience 分析）
        await this.recordFeedback({
          cycleId,
          skillId: cycle.targetSkill || candidate.id,
          successRate: 0.9,
          userAdoptionRate: 0,
          tokenConsumption: 0,
          errorRate: 0.1,
        });
      }
    });

    // 注意 HotReloadManager 对 rollback 发的是 `evolution.rollback`（而非 hotreload），
    // 只订阅 hotreload 会让 EvolutionApplier 的 rollback 分支成为死代码。两个事件都要订阅。
    const handleHotReloadEvent = async (event: EvoEvent): Promise<void> => {
      if (this.stopped) return;
      await this.applier.handleHotReload(event.data as HotReloadEvent);
    };
    track("evolution.hotreload", handleHotReloadEvent);
    track(SystemEvents.EVOLUTION_ROLLBACK, handleHotReloadEvent);
  }

  /**
   * 三触发器演化建议的 LLM 二次确认入口。
   * 由 EvolutionTriggers 的 LlmConfirmationFn 调用（服务端接线）。
   */
  async confirmEvolutionSuggestion(suggestion: {
    type: string;
    targetSkillIds: string[];
    reason: string;
    proposedChange: string;
    triggeredBy: string;
  }): Promise<{ confirmed: boolean; reason: string }> {
    return this.llmReflector.confirmSuggestion(suggestion);
  }

  /**
   * 把已确认的触发器建议送入正常演化周期（评估 + 沙箱 + 发布）。
   * 不绕过 EvolutionEngine 的 threshold/evaluator/applier 链路。
   */
  async submitTriggeredEvolution(suggestion: {
    type: string;
    targetSkillIds: string[];
    reason: string;
    proposedChange: string;
    triggeredBy: string;
    triggerMetrics?: Record<string, unknown>;
  }): Promise<EvolutionCycle> {
    return this.startEvolutionCycle("performance_degradation", {
      description: suggestion.reason,
      suggestionType: suggestion.type,
      targetSkillIds: suggestion.targetSkillIds,
      proposedChange: suggestion.proposedChange,
      triggeredBy: suggestion.triggeredBy,
      triggerMetrics: suggestion.triggerMetrics ?? {},
    });
  }

  async startEvolutionCycle(
    source: "task_failure" | "user_feedback" | "usage_pattern" | "performance_degradation" | "manual",
    input: Record<string, unknown>
  ): Promise<EvolutionCycle> {
    const cycle: EvolutionCycle = {
      id: randomUUID(),
      status: "mining",
      source,
      targetSkill: null,
      input: {
        triggerEvent: source,
        context: input,
        failureLogs: [],
        successRate: 0,
        relatedSkills: [],
      },
      candidates: [],
      selectedCandidate: null,
      evaluation: null,
      feedback: null,
      startedAt: new Date(),
      completedAt: null,
    };

    this.cycles.set(cycle.id, cycle);
    // 裁剪内存中过期的 cycles，保留最近 maxCyclesEntries 条，防止无界增长
    if (this.cycles.size > this.maxCyclesEntries) {
      const overflow = this.cycles.size - this.maxCyclesEntries;
      // cycles 为插入顺序 Map，删除最早插入的条目
      const keysToRemove = Array.from(this.cycles.keys()).slice(0, overflow);
      for (const key of keysToRemove) {
        this.cycles.delete(key);
      }
    }
    this.schedulePersist();
    await this.eventBus.publish(SystemEvents.EVOLUTION_STARTED, cycle, "evolution-engine");

    await this.runEvolutionPipeline(cycle);

    return cycle;
  }

  private async runEvolutionPipeline(cycle: EvolutionCycle): Promise<void> {
    try {
      cycle.status = "analyzing";
      const analyzed = await this.requirementMiner.analyze(cycle.input);

      // 传播目标技能：让应用（EvolutionApplier）与提炼（SkillCurator）
      // 环节知道该修改哪个技能。此前 targetSkill 永远为 null，
      // skill_update/code_patch 候选无处落地。
      const targetSkill =
        analyzed.find((r) => r.relatedSkills.length > 0)?.relatedSkills[0] ?? null;
      if (targetSkill) {
        cycle.targetSkill = cycle.targetSkill || targetSkill;
        if (cycle.input.relatedSkills.length === 0) {
          cycle.input.relatedSkills = [targetSkill];
        }
      }

      const recentFailures = this.feedbackStore
        .filter((f) => f.errorRate > 0.3)
        .slice(-10)
        .map((f) => ({
          skillId: f.skillId,
          skillName: f.skillId,
          error: `Success rate: ${Math.round((1 - f.errorRate) * 100)}%`,
          context: { feedback: f },
        }));

      let experienceAnalysis: ExperienceAnalysis | null = null;
      if (recentFailures.length > 0) {
        experienceAnalysis = await this.experienceAnalyzer.analyzeFailures(
          recentFailures
        );

        if (experienceAnalysis.recommendations.length > 0) {
          await this.eventBus.publish(
            "evolution.experience_insights",
            { cycleId: cycle.id, recommendations: experienceAnalysis.recommendations },
            "evolution-engine"
          );
        }
      }

      cycle.status = "generating";
      const candidates = await this.proposer.generate(analyzed);

      for (const candidate of candidates) {
        cycle.candidates.push(candidate);
        try {
          await this.eventBus.publish(
            SystemEvents.EVOLUTION_CANDIDATE_GENERATED,
            { cycleId: cycle.id, candidate },
            "evolution-engine"
          );
        } catch (err) {
          // 单个事件发布失败不应中断候选生成，否则 cycle.candidates 与后续评估列表不一致
          process.stderr.write(`[EvolutionEngine] Failed to publish candidate event for ${candidate.id}: ${err instanceof Error ? err.message : String(err)}\n`);
        }
      }

      cycle.status = "evaluating";
      // 门禁失败原因收集：周期 rejected 时写入 cycle.feedback，
      // 让 /api/evolution/dashboard 与经验系统能看到「为什么全被拦」，
      // 而不是 42 个周期清一色 rejected 且零信息。
      const gateFailures: string[] = [];
      for (const candidate of candidates) {
        let evaluation;
        try {
          evaluation = await this.evaluator.evaluate(candidate);
        } catch (err) {
          // 评估器崩溃不应中断整个循环，跳过该候选继续下一个
          process.stderr.write(`[EvolutionEngine] Evaluator crashed for candidate ${candidate.id}: ${err instanceof Error ? err.message : String(err)}\n`);
          continue;
        }
        if (evaluation.passed) {
          let gateResult;
          try {
            gateResult = await this.constraintGate.validate(candidate);
          } catch (err) {
            process.stderr.write(`[EvolutionEngine] Constraint gate crashed for candidate ${candidate.id}: ${err instanceof Error ? err.message : String(err)}\n`);
            continue;
          }
          if (!gateResult.passed) {
            const failedGates = gateResult.results
              .filter((r) => !r.passed)
              .map((r) => `${r.gateName}: ${r.reason}`)
              .join("; ");
            gateFailures.push(`candidate ${candidate.id.slice(0, 8)}: ${failedGates}`);
            process.stderr.write(`[EvolutionEngine] Candidate ${candidate.id} failed constraint gate: ${failedGates}\n`);
            await this.eventBus.publish(
              "evolution.constraint_gate_failed" as any,
              { cycleId: cycle.id, candidateId: candidate.id, gateResults: gateResult.results },
              "evolution-engine"
            );
            continue;
          }

          cycle.selectedCandidate = candidate.id;
          cycle.evaluation = evaluation;
          break;
        }
      }

      if (cycle.selectedCandidate) {
        cycle.status = "publishing";
        const candidate = cycle.candidates.find((c) => c.id === cycle.selectedCandidate);
        if (candidate) {
          // 沙箱执行验证：在实际环境中运行候选代码
          const sandboxResult = await this.sandboxExecutor.execute(candidate);
          if (!sandboxResult.success) {
            // 沙箱执行失败，拒绝候选并阻断发布
            cycle.status = "rejected";
            cycle.feedback = { ...cycle.feedback, rejectionReason: `Sandbox validation failed: ${sandboxResult.error}` };
            process.stderr.write(
              `[EvolutionEngine] Evolution candidate rejected: sandbox validation failed for candidate ${candidate.id} - ${sandboxResult.error}\n`
            );

            // 将沙箱失败记录为反馈
            await this.recordFeedback({
              cycleId: cycle.id,
              skillId: "unknown",
              successRate: sandboxResult.testResults.length > 0
                ? sandboxResult.testResults.filter((t) => t.passed).length / sandboxResult.testResults.length
                : 0,
              userAdoptionRate: 0,
              tokenConsumption: 0,
              errorRate: sandboxResult.testResults.length > 0
                ? sandboxResult.testResults.filter((t) => !t.passed).length / sandboxResult.testResults.length
                : 1,
            });

            // 沙箱失败轨迹加入经验蒸馏器
            const sandboxReflection = await this.llmReflector.reflect(sandboxResult.executionTrace);
            this.experienceDistiller.addTrajectory(
              sandboxResult.executionTrace,
              sandboxReflection
            ).catch((err: unknown) => {
              process.stderr.write("[EvolutionEngine] addTrajectory failed:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
            });

            // E1 修复：早退前必须打完成时间戳并持久化——否则 rejected 周期
            // 一直停留在「运行中」（completedAt=null），进程崩溃前状态全丢。
            cycle.completedAt = new Date();
            this.schedulePersist();
            return;
          }

          // 沙箱执行成功，记录轨迹供经验蒸馏
          const successTrace = sandboxResult.executionTrace;
          this.experienceDistiller.addTrajectory(
            successTrace,
            {
              rootCause: "Sandbox execution successful",
              failureCategory: "unknown",
              suggestedImprovements: [],
              confidenceScore: 1.0,
              shouldEvolve: false,
            }
          ).catch((err: unknown) => {
            process.stderr.write("[EvolutionEngine] addTrajectory (success) failed:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
          });

          // 仅当沙箱验证通过时才发布
          await this.hotReload.publish(candidate);
          await this.eventBus.publish(
            SystemEvents.EVOLUTION_PUBLISHED,
            { cycleId: cycle.id, candidateId: candidate.id },
            "evolution-engine"
          );

          // 注意：技能生成与安装由 EVOLUTION_PUBLISHED 订阅中的
          // EvolutionApplier 完成（应用层落地），此处不再直接调用生成器。

          // Start A/B test for the evolution
          if (this.evolutionABTest) {
            try {
              const testId = this.evolutionABTest.startTest(
                cycle.id,
                "original",
                "evolved",
                cycle.targetSkill || undefined,
              );
              process.stdout.write(`[EvolutionEngine] A/B test started: ${testId} for evolution ${cycle.id}\n`);
              this.seedABaseline(cycle.targetSkill || undefined, testId);
            } catch (err) {
              process.stderr.write(`[EvolutionEngine] A/B test start failed: ${err}\n`);
            }
          }

          await this.curateFromEvolutionCandidate(candidate, cycle);
        }
        cycle.status = "completed";
        // 闭环：完成的进化周期主动 resolve 相关学习条目
        // （43 条 0 解决的连锁根因：管线从不 completed → 无人闭环）
        this.resolveLearningEntriesForCompletedCycle(cycle);
      } else {
        // 无候选方案通过评估，尝试遗传算法优化
        if (cycle.candidates.length > 0) {
          process.stdout.write(`[EvolutionEngine] No candidates passed evaluation, attempting genetic optimization...\n`);
          const geneticResult = await this.geneticEngine.tryGeneticOptimization(cycle.candidates);
          if (geneticResult && geneticResult.bestCandidate) {
            cycle.candidates.push(geneticResult.bestCandidate);
            const evalResult = await this.evaluator.evaluate(geneticResult.bestCandidate);
            if (evalResult.passed) {
              const gateResult = await this.constraintGate.validate(geneticResult.bestCandidate);
              if (gateResult.passed) {
                cycle.selectedCandidate = geneticResult.bestCandidate.id;
                cycle.evaluation = evalResult;
                cycle.status = "publishing";

                const sandboxResult = await this.sandboxExecutor.execute(geneticResult.bestCandidate);
                if (!sandboxResult.success) {
                  process.stderr.write(
                    `[EvolutionEngine] Genetic candidate sandbox failed: ${sandboxResult.error}\n`
                  );
                  // 沙箱执行失败，拒绝候选并阻断发布
                  cycle.status = "rejected";
                  cycle.feedback = { ...cycle.feedback, rejectionReason: `Sandbox validation failed (genetic): ${sandboxResult.error}` };
                  process.stderr.write(
                    `[EvolutionEngine] Evolution candidate rejected: sandbox validation failed for genetic candidate - ${sandboxResult.error}\n`
                  );

                  // 将遗传优化的沙箱失败轨迹加入经验蒸馏器
                  const sandboxReflection = await this.llmReflector.reflect(sandboxResult.executionTrace);
                  this.experienceDistiller.addTrajectory(
                    sandboxResult.executionTrace,
                    sandboxReflection
                  ).catch((err: unknown) => {
              process.stderr.write("[EvolutionEngine] addTrajectory failed:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
            });

                  // E1 修复：同 612 行——早退前打完成时间戳并持久化 rejected 周期
                  cycle.completedAt = new Date();
                  this.schedulePersist();
                  return;
                }

                this.experienceDistiller.addTrajectory(
                  sandboxResult.executionTrace,
                  {
                    rootCause: "Genetic optimization sandbox successful",
                    failureCategory: "unknown",
                    suggestedImprovements: [],
                    confidenceScore: 1.0,
                    shouldEvolve: false,
                  }
                ).catch((err: unknown) => {
              process.stderr.write("[EvolutionEngine] addTrajectory failed:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
            });

                // 仅当沙箱验证通过时才发布
                await this.hotReload.publish(geneticResult.bestCandidate);
                await this.eventBus.publish(
                  SystemEvents.EVOLUTION_PUBLISHED,
                  { cycleId: cycle.id, candidateId: geneticResult.bestCandidate.id, source: "genetic" },
                  "evolution-engine"
                );

                // 技能生成与安装同样由 EvolutionApplier（EVOLUTION_PUBLISHED 订阅）完成。

                // Start A/B test for the genetic evolution
                if (this.evolutionABTest) {
                  try {
                    const testId = this.evolutionABTest.startTest(
                      cycle.id,
                      "original",
                      "evolved",
                      cycle.targetSkill || undefined,
                    );
                    process.stdout.write(`[EvolutionEngine] A/B test started (genetic): ${testId} for evolution ${cycle.id}\n`);
                  this.seedABaseline(cycle.targetSkill || undefined, testId);
                  } catch (err) {
                    process.stderr.write(`[EvolutionEngine] A/B test start failed (genetic): ${err}\n`);
                  }
                }

                await this.curateFromEvolutionCandidate(geneticResult.bestCandidate, cycle);
                cycle.status = "completed";
                this.resolveLearningEntriesForCompletedCycle(cycle);
              }
            }
          }
        }

        if (cycle.status !== "completed") {
          cycle.status = "rejected";
        }
        if (gateFailures.length > 0 && cycle.status === "rejected") {
          cycle.feedback = {
            ...cycle.feedback,
            rejectionReason: `constraint gate rejected all ${cycle.candidates.length} candidate(s): ${gateFailures.join(" | ")}`,
          };
        }
      }
    } catch (err) {
      cycle.status = "failed";
      process.stderr.write("[EvolutionEngine] Cycle failed:" + " " + err + "\n");
    }

    cycle.completedAt = new Date();
    this.schedulePersist();
  }

  async recordFeedback(feedback: Omit<ReinforcementFeedback, "collectedAt">): Promise<void> {
    const fullFeedback: ReinforcementFeedback = {
      ...feedback,
      collectedAt: new Date(),
    };
    this.feedbackStore.push(fullFeedback);
    this.schedulePersist();

    // Hermes R38 对齐：A/B 测试真实回收——把每次技能执行结果归到 B 组，
    // 让 shouldRollback 真正有输入（此前 startTest 后 recordResult 全仓无调用）。
    if (this.evolutionABTest && fullFeedback.skillId && fullFeedback.skillId !== "unknown") {
      const success = fullFeedback.errorRate <= 0.3 && fullFeedback.successRate >= 0.7;
      this.evolutionABTest.recordSkillResult(fullFeedback.skillId, success);
    }

    if (this.feedbackStore.length > this.maxFeedbackStoreEntries) {
      this.feedbackStore = this.feedbackStore.slice(-this.maxFeedbackStoreEntries);
    }

    if (fullFeedback.errorRate > 0.3) {
      const recentFailures = [
        {
          skillId: fullFeedback.skillId,
          skillName: fullFeedback.skillId,
          error: `Error rate: ${Math.round(fullFeedback.errorRate * 100)}%, Success rate: ${Math.round(fullFeedback.successRate * 100)}%`,
          context: { feedback: fullFeedback },
        },
      ];

      try {
        await this.experienceAnalyzer.analyzeFailures(recentFailures);
      } catch (analyzeErr) {
        process.stderr.write("[EvolutionEngine] Experience analysis failed:" + " " + analyzeErr + "\n");
      }
    }

    try {
      await this.reinforcement.processFeedback(fullFeedback);
    } catch (reinforceErr) {
      process.stderr.write("[EvolutionEngine] Reinforcement feedback processing failed:" + " " + reinforceErr + "\n");
    }
  }

  async getCycleHistory(): Promise<EvolutionCycle[]> {
    return Array.from(this.cycles.values());
  }

  getFeedbackHistory(): ReinforcementFeedback[] {
    return [...this.feedbackStore];
  }

  private async onTaskFailure(
    traceId: string,
    taskData: Record<string, unknown>
  ): Promise<void> {
    const trace: ExecutionTrace = {
      taskId: String(taskData.taskId || traceId),
      skillId: taskData.skillId ? String(taskData.skillId) : undefined,
      error: taskData.error ? String(taskData.error) : undefined,
      steps: [],
      context: taskData,
    };

    const reflection = await this.externalReflector.reflect(trace);

    if (!reflection.shouldEvolve) {
      return;
    }

    const recentFailures = this.feedbackStore.filter(
      (f) => f.errorRate > 0.5
    );

    if (recentFailures.length >= 3) {
      await this.startEvolutionCycle("task_failure", {
        traceId,
        failedTask: taskData,
        recentFailures,
        reflection,
      });
    }
  }

  async analyzeFailureWithReflection(trace: ExecutionTrace): Promise<import("./external-reflector").ReflectionResult> {
    const reflection = await this.llmReflector.reflect(trace);

    await this.eventBus.publish(
      "evolution.failure_reflection" as any,
      { taskId: trace.taskId, reflection },
      "evolution-engine"
    );

    return reflection;
  }

  /** 获取进化门槛状态 */
  getEvolutionThreshold(): EvolutionThreshold {
    return this.evolutionThreshold;
  }

  /** 配置进化门槛 */
  configureEvolutionThreshold(config: Partial<EvolutionThresholdConfig>): void {
    this.evolutionThreshold.configure(config);
  }

  /** 获取 LLM 反思器 */
  getLLMReflector(): LLMReflector {
    return this.llmReflector;
  }

  /** 获取经验蒸馏器 */
  getExperienceDistiller(): ExperienceDistiller {
    return this.experienceDistiller;
  }

  async triggerManualEvolution(
    targetSkill: string | null,
    description: string,
    source: "task_failure" | "user_feedback" | "usage_pattern" | "performance_degradation" | "manual" = "manual"
  ): Promise<EvolutionCycle> {
    return this.startEvolutionCycle(source, {
      targetSkill,
      description,
      triggerReason: "user_triggered",
    });
  }

  /**
   * 闭环：进化周期 completed（候选通过评估+门禁+沙箱并落地）后，
   * 主动 resolve 与该周期相关的未解决学习条目——此前 43 条 0 解决的
   * 连锁根因之一（管线从不 completed → resolveEntry 无人触发）。
   * 匹配口径保守：失败日志 / 目标技能 / 触发事件 任一命中才 resolve，
   * 避免把无关条目标绿；单次周期上限 5 条防误伤批量。
   */
  private resolveLearningEntriesForCompletedCycle(cycle: EvolutionCycle): void {
    try {
      const approach = `进化周期 ${cycle.id.slice(0, 8)} 完成落地：${
        String((cycle.input as { description?: unknown })?.description || cycle.input?.triggerEvent || "")
      }`.trim();
      const unresolved = this.learningJournal.getEntries({ resolved: false, limit: 200 });

      const targetSkill = cycle.targetSkill || undefined;
      const trigger = String(cycle.input?.triggerEvent || "");
      const logs = (cycle.input?.failureLogs || []).filter((l) => l.length > 0);
      const matchers: Array<(e: { error: string | null; source: string; context: string; title: string }) => boolean> = [];
      for (const log of logs) {
        const head = log.slice(0, 40);
        matchers.push((e) => e.error != null && e.error.includes(head));
      }
      if (targetSkill) {
        matchers.push((e) => e.source === targetSkill || e.context.includes(targetSkill) || e.title.includes(targetSkill));
      }
      if (trigger) {
        matchers.push((e) => e.context.includes(trigger) || e.title.includes(trigger));
      }
      if (matchers.length === 0) return;

      let resolved = 0;
      for (const entry of unresolved) {
        if (resolved >= 5) break;
        if (matchers.some((m) => m(entry))) {
          this.learningJournal.resolveEntry(entry.id, "evolution-engine", approach);
          resolved++;
        }
      }
      if (resolved > 0) {
        process.stdout.write(`[EvolutionEngine] Cycle ${cycle.id.slice(0, 8)} completed: resolved ${resolved} related learning entrie(s)\n`);
      }
    } catch (err) {
      process.stderr.write("[EvolutionEngine] resolveLearningEntriesForCompletedCycle failed:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
    }
  }

  async triggerSkillEvolution(skillId: string, skillName: string, errorInfo?: string): Promise<EvolutionCycle> {
    const input: Record<string, unknown> = {
      targetSkill: skillId,
      skillName,
      description: `针对技能 "${skillName}" 的进化优化`,
    };

    if (errorInfo) {
      input.failureLogs = [errorInfo];
      input.successRate = 0;
      input.relatedSkills = [skillName];
    } else {
      input.successRate = 0.5;
      input.relatedSkills = [skillName];
    }

    return this.startEvolutionCycle("usage_pattern", input);
  }

  async submitUserFeedback(
    cycleId: string,
    adopted: boolean,
    comment?: string
  ): Promise<void> {
    const cycle = this.cycles.get(cycleId);
    if (!cycle) return;

    const feedback: Omit<ReinforcementFeedback, "collectedAt"> = {
      cycleId,
      skillId: cycle.targetSkill || "unknown",
      successRate: adopted ? 1.0 : 0.0,
      userAdoptionRate: adopted ? 1.0 : 0.0,
      tokenConsumption: 0,
      errorRate: adopted ? 0.0 : 1.0,
    };

    await this.recordFeedback(feedback);

    if (!adopted) {
      await this.curateImproveFromFeedback(cycle, comment);
    }

    if (comment) {
      this.learningJournal.recordLearning({
        trigger: "user_feedback",
        category: adopted ? "better_approach" : "correction",
        title: `用户反馈: 进化周期 ${cycleId.slice(0, 8)}`,
        context: `用户${adopted ? "采纳" : "拒绝"}了进化建议`,
        correction: adopted ? undefined : comment,
        solution: adopted ? comment : undefined,
        source: "user-feedback",
        tags: ["evolution-feedback", adopted ? "adopted" : "rejected"],
        metadata: { cycleId, adopted, comment },
      });
    }

    await this.eventBus.publish(
      "evolution.user_feedback" as any,
      { cycleId, adopted, comment },
      "evolution-engine"
    );
  }

  /**
   * 播种 A 组样本（R39 对齐）：A/B 回滚要求 A、B 各 ≥5 样本。
   * B 组来自发布后的真实反馈；A 组必须在发布前从技能历史质量快照冻结，
   * 否则回滚判定永远无法触发（此前 A 组全仓无 recordResult 调用）。
   */
  private seedABaseline(skillId: string | undefined, testId: string): void {
    if (!this.evolutionABTest || !skillId || skillId === "unknown") return;
    try {
      const quality = this.registry.resolveService<{
        get(idOrName: string): {
          totalSelections?: number;
          totalCompleted?: number;
          totalApplied?: number;
          totalFailures?: number;
        } | null;
      }>("skillQualityStore");
      const entry = quality?.get(skillId);
      if (!entry) return;
      const successes = Math.max(0, Math.min(1000, Math.round(entry.totalCompleted ?? 0)));
      const failures = Math.max(0, Math.min(1000, Math.round(entry.totalFailures ?? 0)));
      for (let i = 0; i < successes; i++) this.evolutionABTest.recordResult(testId, "A", true);
      for (let i = 0; i < failures; i++) this.evolutionABTest.recordResult(testId, "A", false);
    } catch {
      // 基线是不可用时的可选增强，绝不能阻断发布。
    }
  }

  /**
   * 轮询 A/B 回滚决定并发事件（供服务器定时器/网关手动触发）。
   * 只有 B 组样本 ≥5 且成功率显著低于 A 时才返回；每决定只发布一次。
   */
  async consumeABRollbacks(): Promise<number> {
    if (!this.evolutionABTest) return 0;
    const due = this.evolutionABTest.consumeDueRollbacks();
    for (const item of due) {
      await this.eventBus.publish(
        SystemEvents.EVOLUTION_ROLLBACK,
        {
          // HotReloadEvent 契约（packages/core/src/types/evolution.ts）：
          // 缺 action 会让 Applier 的 switch 落入空分支，回滚静默失效。
          action: "rollback" as const,
          skillId: item.skillId,
          strategy: "ab_test" as const,
          candidateId: item.cycleId,
          reason: `A/B 自动回滚: B 成功率 ${(item.rateB * 100).toFixed(0)}% < A ${(item.rateA * 100).toFixed(0)}% (${item.testId})`,
        },
        "evolution-engine",
      );
      process.stdout.write(`[EvolutionEngine] A/B rollback emitted: ${item.testId} for ${item.skillId ?? item.cycleId}\n`);
    }
    if (due.length > 0) this.schedulePersist();
    return due.length;
  }

  getEvolutionStats() {
    const cycles = Array.from(this.cycles.values());
    const completed = cycles.filter(c => c.status === "completed");
    const rejected = cycles.filter(c => c.status === "rejected");
    const failed = cycles.filter(c => c.status === "failed");

    return {
      totalCycles: cycles.length,
      completedCycles: completed.length,
      rejectedCycles: rejected.length,
      failedCycles: failed.length,
      successRate: cycles.length > 0 ? completed.length / cycles.length : 0,
      totalCandidates: cycles.reduce((sum, c) => sum + c.candidates.length, 0),
      averageCandidatesPerCycle: cycles.length > 0
        ? cycles.reduce((sum, c) => sum + c.candidates.length, 0) / cycles.length
        : 0,
      recentCycles: cycles.slice(-10).map(c => ({
        id: c.id,
        source: c.source,
        status: c.status,
        candidatesCount: c.candidates.length,
        startedAt: c.startedAt,
        completedAt: c.completedAt,
        duration: c.completedAt
          ? c.completedAt.getTime() - c.startedAt.getTime()
          : null,
      })),
    };
  }

  getLearningStats() {
    return this.learningJournal.getStats();
  }

  /** A/B 测试快照（供 /api/evolution/ab 与效果实测） */
  getABStatus(): Array<TestStatus> {
    return this.evolutionABTest?.getAllStatuses() ?? [];
  }

  /** 手动消费到期回滚（供实测/网关手动触发；正常由 10 分钟定时器驱动） */
  async checkABRollbacks(): Promise<number> {
    return this.consumeABRollbacks();
  }

  getLearningEntries(filter?: Parameters<LearningJournal["getEntries"]>[0]) {
    return this.learningJournal.getEntries(filter);
  }

  getLearningSessions() {
    return this.learningJournal.getSessions();
  }

  getActiveProgressReports() {
    return this.progressReporter.getActiveReports();
  }

  private async curateFromEvolutionCandidate(
    candidate: import("@evoclaw/core").EvolutionCandidate,
    cycle: EvolutionCycle
  ): Promise<void> {
    const skillCurator = this.registry.resolveService<{
      extractSkillFromSolution(task: string, solution: string, context: Record<string, unknown>): Promise<unknown>;
    }>("skillCurator");

    if (!skillCurator) return;

    try {
      const task = cycle.input.triggerEvent || candidate.proposedChanges.description || "evolution-candidate";
      const solution = candidate.proposedChanges.description || candidate.codeArtifacts.map((a) => a.source).join("\n") || "";
      const context: Record<string, unknown> = {
        cycleId: cycle.id,
        source: cycle.source,
        candidateType: candidate.type,
        riskLevel: candidate.risk.level,
      };

      await skillCurator.extractSkillFromSolution(task, solution, context);
    } catch (err) {
      process.stderr.write("[EvolutionEngine] SkillCurator extraction failed:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
    }
  }

  private async curateImproveFromFeedback(
    cycle: EvolutionCycle,
    comment: string | undefined
  ): Promise<void> {
    const skillCurator = this.registry.resolveService<{
      improveSkill(skillId: string, executionResult: SkillExecutionResult, userFeedback: string | null): Promise<unknown>;
    }>("skillCurator");

    if (!skillCurator || !cycle.targetSkill) return;

    try {
      const executionResult: SkillExecutionResult = {
        skillId: cycle.targetSkill,
        success: false,
        output: null,
        errors: comment ? [comment] : ["用户拒绝进化建议"],
        duration: 0,
        resourceUsage: { cpuTime: 0, peakMemoryMB: 0, networkBytes: 0 },
      };

      await skillCurator.improveSkill(cycle.targetSkill, executionResult, comment || null);
    } catch (err) {
      process.stderr.write("[EvolutionEngine] SkillCurator improvement failed:" + " " + (err instanceof Error ? err.message : String(err)) + "\n");
    }
  }

  async healthCheck(): Promise<boolean> {
    return true;
  }
}