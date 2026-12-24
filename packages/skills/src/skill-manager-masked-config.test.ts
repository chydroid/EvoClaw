/**
 * ★ 审计 2026-12-24（P0）：技能配置掩码回写。
 *
 * GET /api/skills/:id 经 maskSkillConfig 把敏感键回传为 "****"；WebUI 把详情原样
 * 填进表单，用户不改动直接保存 → PUT /api/skills/:id/config 把 "****" 当真实值，
 * saveSkillConfig 旧实现逐键覆盖并落盘 _config.json，技能鉴权永久失败且无法自愈
 * （GET 恒掩码 → 前端拿不到原值）。修法：提交值仍是掩码占位符 = 用户未修改 →
 * 保留磁盘原值；真正的新明文照常覆盖。
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { SkillManager } from "./skill-manager";

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-skillcfg-"));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeManagerWithSkill(config: Record<string, unknown>): {
  mgr: SkillManager;
  installPath: string;
} {
  const mgr = new SkillManager(new ServiceRegistry(), new EventBus());
  const skillDir = path.join(tmpRoot, "demo-skill");
  fs.mkdirSync(skillDir, { recursive: true });
  const installPath = path.join(skillDir, "SKILL.md");
  fs.writeFileSync(installPath, "# demo-skill\n");
  const internal = mgr as unknown as {
    skills: Map<string, Record<string, unknown>>;
  };
  internal.skills.set("demo-skill", {
    id: "demo-skill",
    name: "demo-skill",
    installPath,
    config,
    openclawMeta: { requires: { env: ["DEMO_API_KEY"] } },
  });
  return { mgr, installPath };
}

describe("SkillManager.saveSkillConfig 掩码回写（审计 P0）", () => {
  it("提交 \"****\"（未修改）→ 保留磁盘原值，_config.json 不落掩码", () => {
    const { mgr, installPath } = makeManagerWithSkill({ DEMO_API_KEY: "sk-real-123456", REGION: "cn" });
    const ok = mgr.saveSkillConfig("demo-skill", { DEMO_API_KEY: "****", REGION: "cn" });
    expect(ok).toBe(true);
    const persisted = JSON.parse(fs.readFileSync(path.join(path.dirname(installPath), "_config.json"), "utf-8"));
    expect(persisted.DEMO_API_KEY).toBe("sk-real-123456");
    expect(persisted.REGION).toBe("cn");
    const internal = mgr as unknown as { skills: Map<string, { config: Record<string, unknown> }> };
    expect(internal.skills.get("demo-skill")!.config.DEMO_API_KEY).toBe("sk-real-123456");
  });

  it("提交新明文 → 正常覆盖（用户确实修改了）", () => {
    const { mgr, installPath } = makeManagerWithSkill({ DEMO_API_KEY: "sk-old" });
    mgr.saveSkillConfig("demo-skill", { DEMO_API_KEY: "sk-new-999" });
    const persisted = JSON.parse(fs.readFileSync(path.join(path.dirname(installPath), "_config.json"), "utf-8"));
    expect(persisted.DEMO_API_KEY).toBe("sk-new-999");
  });

  it("原值不存在时提交 \"****\" → 不写入掩码（避免凭空制造 \"****\" 凭证）", () => {
    const { mgr, installPath } = makeManagerWithSkill({ REGION: "cn" });
    mgr.saveSkillConfig("demo-skill", { DEMO_API_KEY: "****", REGION: "us" });
    const persisted = JSON.parse(fs.readFileSync(path.join(path.dirname(installPath), "_config.json"), "utf-8"));
    expect(persisted.DEMO_API_KEY).toBeUndefined();
    expect(persisted.REGION).toBe("us");
  });

  it("非敏感键值里含 \"****\"（如掩码文案）→ 不因含掩码而被跳过", () => {
    const { mgr, installPath } = makeManagerWithSkill({ NOTE: "a" });
    mgr.saveSkillConfig("demo-skill", { NOTE: "说明 **** 为占位" });
    const persisted = JSON.parse(fs.readFileSync(path.join(path.dirname(installPath), "_config.json"), "utf-8"));
    expect(persisted.NOTE).toBe("说明 **** 为占位");
  });
});
