/**
 * R32 三态更新检查回归（对标 hermes 586b5efc1bb：
 * 「未经检查的机器绝不称其为 up to date」）。
 *
 * 旧实现把 searchRemote 失败静默吞掉 → checkUpdates() 返回空数组 →
 * WebUI / CLI 宣称「所有技能均为最新版本」。现在区分
 * updates（确认落后）/ upToDate（确认已最新）/ unchecked（无法判断），
 * 上层只能按实际检查过的集合发言。
 */
import { describe, it, expect, afterAll, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { ServiceRegistry, EventBus, type Skill } from "@evoclaw/core";
import { SkillManager } from "./skill-manager";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-r32-updates-"));
const prevDataDir = process.env.EvoClaw_DATA_DIR;
process.env.EvoClaw_DATA_DIR = path.join(tmpRoot, "data");

const svcRegistry = new ServiceRegistry();
const eventBus = new EventBus();
const mgr = new SkillManager(svcRegistry, eventBus);

function makeSkill(id: string, name: string, version: string): Skill {
  return {
    id, name, version, description: "", author: "", license: "MIT",
    keywords: [], category: "custom", entryPoint: "", triggers: [],
    provides: [], requires: [],
    stats: {
      invocationCount: 0, successCount: 0, failureCount: 0,
      averageDuration: 0, lastInvocation: null, userRating: 0,
    },
    config: {},
    body: { instructions: "", scripts: {}, examples: [], hooks: {} },
  } as unknown as Skill;
}

const priv = mgr as unknown as { skills: Map<string, Skill> };

afterAll(() => {
  if (prevDataDir === undefined) delete process.env.EvoClaw_DATA_DIR;
  else process.env.EvoClaw_DATA_DIR = prevDataDir;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("R32 checkUpdates 三态语义", () => {
  it("远端不可达 → unchecked，不伪装成 up-to-date", async () => {
    priv.skills.clear();
    priv.skills.set("s1", makeSkill("s1", "alpha", "1.0.0"));
    const searchRemote = vi.spyOn(
      (mgr as unknown as { registry: { searchRemote(q: unknown): Promise<unknown> } }).registry,
      "searchRemote",
    ).mockRejectedValueOnce(new Error("ECONNREFUSED"));

    const result = await mgr.checkUpdates();
    expect(result).toEqual({ updates: [], upToDate: [], unchecked: ["s1"] });
    searchRemote.mockRestore();
  });

  it("远端有响应但查无条目 → unchecked（未知，不是最新）", async () => {
    priv.skills.clear();
    priv.skills.set("s2", makeSkill("s2", "beta", "1.0.0"));
    const searchRemote = vi.spyOn(
      (mgr as unknown as { registry: { searchRemote(q: unknown): Promise<unknown> } }).registry,
      "searchRemote",
    ).mockResolvedValueOnce({ entries: [{ name: "other", version: "2.0.0" }] });

    const result = await mgr.checkUpdates();
    expect(result).toEqual({ updates: [], upToDate: [], unchecked: ["s2"] });
    searchRemote.mockRestore();
  });

  it("三态可同时出现：一份落后、一份已最新、一份不可达", async () => {
    priv.skills.clear();
    priv.skills.set("a", makeSkill("a", "alpha", "1.0.0"));
    priv.skills.set("b", makeSkill("b", "beta", "2.0.0"));
    priv.skills.set("c", makeSkill("c", "gamma", "1.0.0"));
    const registry = (mgr as unknown as { registry: { searchRemote(q: unknown): Promise<unknown> } }).registry;
    const searchRemote = vi.spyOn(registry, "searchRemote")
      .mockResolvedValueOnce({ entries: [{ name: "alpha", version: "1.2.0" }] })
      .mockResolvedValueOnce({ entries: [{ name: "beta", version: "2.0.0" }] })
      .mockRejectedValueOnce(new Error("timeout"));

    const result = await mgr.checkUpdates();
    expect(result.updates).toEqual([
      { skillId: "a", skillName: "alpha", currentVersion: "1.0.0", latestVersion: "1.2.0" },
    ]);
    expect(result.upToDate).toEqual(["b"]);
    expect(result.unchecked).toEqual(["c"]);
    searchRemote.mockRestore();
  });
});
