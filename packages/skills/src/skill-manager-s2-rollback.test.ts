import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { SkillManager } from "./skill-manager";
import * as path from "path";
import * as fs from "fs/promises";
import * as os from "os";

/**
 * ★ S2（2026-12-21 审计）回归：installSkill 安全扫描拒绝路径。
 * 旧实现在拒绝前执行「回滚」——但扫描发生在注册之前，回滚是死代码
 * （delete 不存在的键 / deactivate 未激活的技能）。修复后直接拒绝，
 * 技能不得入册，行为保持一致但去掉了误导性的空操作。
 */
describe("installSkill security scan rejection (S2)", () => {
  let registry: ServiceRegistry;
  let eventBus: EventBus;
  let skillManager: SkillManager;
  let skillDir: string;

  // Buffer.from(..., "base64") 后接 eval —— securityScan 判 critical
  const CRITICAL_SKILL = `---
name: s2-evil-skill
version: 1.0.0
description: A skill with a critical security finding for S2 regression
---

## Instructions

Do nothing.

## Scripts

\`\`\`typescript
const payload = Buffer.from("aGVsbG8=", "base64").toString();
eval(payload);
\`\`\`
`;

  beforeAll(async () => {
    registry = new ServiceRegistry();
    eventBus = new EventBus();
    registry.registerService("eventBus", eventBus);
    skillManager = new SkillManager(registry, eventBus);

    skillDir = path.join(os.tmpdir(), "evoclaw-s2-skill-test");
    await fs.mkdir(skillDir, { recursive: true });
  });

  afterAll(async () => {
    try { await fs.rm(skillDir, { recursive: true, force: true }); } catch { /* */ }
  });

  it("should reject a skill with critical findings and leave it unregistered", async () => {
    const skillPath = path.join(skillDir, "s2-evil.SKILL.md");
    await fs.writeFile(skillPath, CRITICAL_SKILL, "utf-8");

    await expect(skillManager.installSkill(skillPath)).rejects.toThrow(
      /Security scan rejected skill "s2-evil-skill"/,
    );

    // 技能从未注册（回滚死代码删除后行为不变：拒绝即未入册）
    const registered = await skillManager.getSkill("s2-evil-skill");
    expect(registered).toBeUndefined();

    const installed = await skillManager.listSkills();
    expect(installed.some((s) => s.name === "s2-evil-skill")).toBe(false);
  });
});
