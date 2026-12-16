/**
 * R39 自进化效果模拟实测（不依赖 LLM/网络）。
 *
 * 模拟一个真实闭环：
 *   1. 技能历史质量基线写入 SkillQualityStore（磁盘持久化）
 *   2. EvolutionEngine 启动 A/B 测试并从质量库冻结 A 组
 *   3. 模拟发布后连续 6 次「进化技能失败」反馈进入 B 组
 *   4. 触发 A/B 回收 → 校验事件契约 + 回滚决定
 *   5. 重启引擎（进程内新建实例）→ 校验 A/B 状态从 state.json 恢复且回滚不重复发布
 *
 * 运行：node scripts/r39-evolution-simulation.mjs
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(__dirname, "../packages/evolution/dist");
const coreDist = path.resolve(__dirname, "../packages/core/dist");

const { ServiceRegistry, EventBus, SystemEvents } = await import(path.join(coreDist, "index.js"));
const { EvolutionEngine } = await import(path.join(dist, "evolution-engine.js"));
const { SkillQualityStore } = await import(path.join(dist, "skill-quality-store.js"));
const { EvolutionABTest } = await import(path.join(dist, "evolution-ab-test.js"));
const skillsDist = path.resolve(__dirname, "../packages/skills/dist");
const { SkillIndex } = await import(path.join(skillsDist, "skill-index.js"));
const { EvolutionApplier } = await import(path.join(dist, "evolution-applier.js"));
const { SkillAutoGenerator } = await import(path.join(dist, "skill-auto-generator.js"));

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-r39-sim-"));
const log = (...args) => process.stdout.write(args.join(" ") + "\n");

try {
  // ── Step 1: 历史基线（技能在进化前 8 成功 / 2 失败）──
  const quality = new SkillQualityStore({ dataDir });
  quality.recordAnalysis({
    taskId: "baseline-1",
    taskCompleted: true,
    executionNote: "baseline success",
    skillJudgments: [
      { skillId: "skill-sim", skillName: "skill-sim", skillApplied: true, note: "ok" },
    ],
    suggestions: [],
    toolIssues: [],
    analyzedAt: Date.now(),
  });
  // 再补 7 成功 + 2 失败（共 8/2），直接构造持久化条目更稳定：
  const entry = quality.get("skill-sim");
  assert.ok(entry, "质量库应记录基线技能");
  entry.totalCompleted = 8;
  entry.totalFailures = 2;
  entry.totalApplied = 10;
  entry.totalSelections = 10;
  await quality.flush();
  log(`[sim] baseline seeded: completed=${entry.totalCompleted}, failures=${entry.totalFailures}`);

  // ── Step 2: 引擎启动 + A/B 测试 + 基线播种 ──
  const registry = new ServiceRegistry();
  const bus = new EventBus();
  registry.registerService("eventBus", bus);
  registry.registerService("skillQualityStore", quality);

  const rollbacks = [];
  bus.subscribe(SystemEvents.EVOLUTION_ROLLBACK, (event) => {
    rollbacks.push(event.data);
    return Promise.resolve();
  });

  const engine = new EvolutionEngine(registry, bus, { storeDir: dataDir });
  const ab = engine.evolutionABTest;
  assert.ok(ab instanceof EvolutionABTest, "A/B 组件应实例化");
  const testId = ab.startTest("cycle-sim", "baseline", "evolved", "skill-sim");
  engine.seedABaseline("skill-sim", testId);
  const baseline = ab.getTestStatus(testId);
  log(`[sim] A-group frozen: A=${baseline.variantA.successes}ok/${baseline.variantA.failures}fail`);
  assert.equal(baseline.variantA.successes, 8);
  assert.equal(baseline.variantA.failures, 2);

  // ── Step 3: 发布后 B 组连续失败反馈 ──
  for (let i = 0; i < 6; i++) {
    await engine.recordFeedback({
      cycleId: "cycle-sim",
      skillId: "skill-sim",
      successRate: 0,
      userAdoptionRate: 0,
      tokenConsumption: 0,
      errorRate: 1,
    });
  }
  const before = ab.getTestStatus(testId);
  log(`[sim] post-evolution feedback: B=${before.variantB.successes}ok/${before.variantB.failures}fail`);
  assert.equal(before.variantB.failures, 6, "6 次失败反馈应全部归因到 B 组");

  // ── Step 4: 回滚判定 + 事件契约 ──
  const emitted = await engine.consumeABRollbacks();
  assert.equal(emitted, 1, "应发出 1 次回滚");
  assert.equal(rollbacks.length, 1);
  const event = rollbacks[0];
  assert.equal(event.action, "rollback", "回滚事件必须带 action=rollback，否则 Applier 静默忽略");
  assert.equal(event.strategy, "ab_test");
  assert.equal(event.skillId, "skill-sim");
  log(`[sim] rollback emitted: ${event.reason}`);

  // 幂等：重复调用不再发
  assert.equal(await engine.consumeABRollbacks(), 0);
  assert.equal(rollbacks.length, 1);

  // ── Step 5: 跨重启恢复 ──
  engine.stop();
  const registry2 = new ServiceRegistry();
  const bus2 = new EventBus();
  registry2.registerService("eventBus", bus2);
  registry2.registerService("skillQualityStore", quality);
  const rollbacks2 = [];
  bus2.subscribe(SystemEvents.EVOLUTION_ROLLBACK, (event) => {
    rollbacks2.push(event.data);
    return Promise.resolve();
  });
  const engine2 = new EvolutionEngine(registry2, bus2, { storeDir: dataDir });
  const restored = engine2.getABStatus().find((t) => t.testId === testId);
  assert.ok(restored, "重启后 A/B 状态应从 state.json 恢复");
  assert.equal(restored.variantB.failures, 6);
  assert.equal(await engine2.consumeABRollbacks(), 0, "已发布的回滚不得重复");
  assert.equal(rollbacks2.length, 0);
  engine2.stop();

  log("[sim] RESULT: PASS — A/B 闭环在模拟实例中真实达成（基线冻结→反馈归因→回滚→重启幂等）");

  // ── Step 6: 技能补丁落地 → 热刷新 → 索引即时可见 ──
  const skillDir = path.join(dataDir, "skills", "patch-sim");
  fs.mkdirSync(skillDir, { recursive: true });
  const skillMd = path.join(skillDir, "SKILL.md");
  fs.writeFileSync(skillMd, "---\nname: patch-sim\nversion: 1.0.0\ndescription: simulation skill\n---\n\n# patch-sim\nOriginal instructions.\n", "utf-8");

  const reg2 = new ServiceRegistry();
  const bus3 = new EventBus();
  reg2.registerService("eventBus", bus3);
  const skillIndex = new SkillIndex();
  const reloaded = [];
  let updatedSeen = false;
  bus3.subscribe("skill.updated", async () => {
    updatedSeen = true;
    // 模拟 server 的 SKILL_UPDATED → indexSkill 订阅（R39 修复点）
    const refreshed = reg2.resolveService("skillManager").getSyncSkillForSim();
    skillIndex.indexSkill(refreshed);
    return Promise.resolve();
  });
  const syncSkill = {
    id: "patch-sim-id",
    name: "patch-sim",
    version: "1.0.0",
    installPath: skillMd,
    lineage: { source: "simulation", generation: 0, parentIds: [] },
    tags: [],
    description: "simulation skill",
    category: "custom",
    keywords: [],
    body: { instructions: "Original instructions." },
    stats: { invocationCount: 0, successCount: 0, failureCount: 0, lastInvocation: null },
    lifecycle: { version: "1.0.0", lastUpdated: new Date(), status: "active" },
  };
  const skillManager = {
    async getSkill() { return syncSkill; },
    async installSkill() { throw new Error("not needed"); },
    async reloadSkillFromDisk() {
      reloaded.push("patch-sim-id");
      const parsed = fs.readFileSync(skillMd, "utf-8");
      // 复刻真实 SkillManager.reloadSkillFromDisk：校验 frontmatter 后发布 SKILL_UPDATED。
      if (!/^---[\s\S]*?---/.test(parsed)) throw new Error("invalid frontmatter");
      syncSkill.body.instructions = parsed.includes("Evolution Patch")
        ? "Patched instructions from evolution."
        : "Original instructions.";
      await bus3.publish("skill.updated", syncSkill, "skill-manager");
      return syncSkill;
    },
    getSyncSkillForSim() { return syncSkill; },
  };
  reg2.registerService("skillManager", skillManager);
  skillIndex.indexSkill(syncSkill);
  assert.ok(skillIndex.search("Original instructions")[0]?.entry.level2.includes("Original instructions"));

  const applier = new EvolutionApplier(reg2, bus3, path.join(dataDir, "evolution-sim"), new SkillAutoGenerator(path.join(dataDir, "auto-gen")));
  const candidate = {
    id: "patch-candidate",
    type: "skill_update",
    proposedChanges: { description: "patch instructions", codeChanges: [], configChanges: {} },
    codeArtifacts: [{ name: "patch.md", language: "markdown", source: "Patched instructions from evolution.", tests: "", dependencies: [] }],
    risk: { level: "low", factors: [], mitigation: "sandbox" },
    generatedAt: new Date(),
  };
  const cycle = {
    id: "patch-cycle",
    status: "publishing",
    source: "task_failure",
    targetSkill: "patch-sim-id",
    input: { triggerEvent: "task_failure", context: {}, failureLogs: [], successRate: 0, relatedSkills: [] },
    candidates: [candidate],
    selectedCandidate: candidate.id,
    evaluation: null,
    feedback: null,
    startedAt: new Date(),
    completedAt: null,
  };
  const applyResult = await applier.applyCandidate(cycle, candidate);
  assert.equal(applyResult.mode, "skill_updated");
  assert.deepEqual(reloaded, ["patch-sim-id"], "补丁后必须热刷新内存技能");
  assert.ok(updatedSeen, "热刷新应发 SKILL_UPDATED 事件");
  const indexAfter = skillIndex.search("Patched instructions")[0];
  log(`[sim] skill patch: reloaded=${reloaded.length}, updatedEvent=${updatedSeen}, indexedLevel2="${indexAfter?.entry.level2.slice(0, 60)}"`);
  assert.equal(indexAfter?.entry.level2, "Patched instructions from evolution.", "补丁内容应在同进程立即可检索");
  log("[sim] RESULT: PASS — 技能补丁在同进程热刷新并即时进入索引");

  // ── Step 7: A/B 判负回滚也要刷新内存与索引（防止「磁盘回滚、执行仍用失败版」）──
  await applier.handleHotReload({ skillId: "patch-sim-id", action: "rollback", strategy: "ab_test" });
  assert.equal(reloaded.length, 2, "回滚后必须再次热刷新内存技能");
  const indexAfterRollback = skillIndex.search("Original instructions")[0];
  log(`[sim] rollback refresh: reloaded=${reloaded.length}, indexedLevel2="${indexAfterRollback?.entry.level2}"`);
  assert.equal(indexAfterRollback?.entry.level2, "Original instructions.", "回滚内容应在同进程立即恢复");
  log("[sim] RESULT: PASS — A/B 回滚在同进程即时恢复内存技能与索引");
} finally {
  fs.rmSync(dataDir, { recursive: true, force: true });
}
