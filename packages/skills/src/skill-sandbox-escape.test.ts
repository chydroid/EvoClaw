import { describe, it, expect } from "vitest";
import { ServiceRegistry, EventBus, type Skill } from "@evoclaw/core";
import { SkillSandbox } from "./skill-sandbox";

function makeSkill(source: string): Skill {
  return {
    id: "skill-escape",
    name: "escape-probe",
    version: "1.0.0",
    description: "sandbox escape vectors",
    category: "test",
    tags: [],
    body: { instructions: "", scripts: { main: source } },
    sandboxPolicy: {
      allowNetwork: false,
      allowFileSystem: false,
      allowSubprocess: false,
      maxExecutionTime: 5000,
      maxMemoryMB: 64,
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as Skill;
}

describe("SkillSandbox 跨 realm 逃逸防护", () => {
  const vectors = [
    "require.constructor('return process')()",
    "console.log.constructor('return process')()",
    "Object.constructor('return process')()",
    "({}).constructor.constructor('return process')()",
    "[].constructor.constructor('return process')()",
    "JSON.parse('{}').constructor.constructor('return process')()",
    "Math.constructor.constructor('return process')()",
    "Date.constructor.constructor('return process')()",
    "Error('x').constructor.constructor('return process')()",
    "Promise.resolve().constructor.constructor('return process')()",
    "skillConfig.constructor.constructor('return process')()",
    "params.constructor.constructor('return process')()",
    "require('assert').ok.constructor('return process')()",
    "require('path').join.constructor('return process')()",
    "Buffer.constructor('return process')()",
    "Buffer.from('r').constructor.constructor('return process')()",
    "Buffer.from('r').toString.constructor('return process')()",
    "Buffer.from.constructor('return process')()",
    "Buffer.alloc(4).constructor.constructor('return process')()",
    "Buffer.from('r').subarray(0).constructor.constructor('return process')()",
  ];

  for (const vector of vectors) {
    it(`阻断宿主构造器逃逸：${vector}`, async () => {
      const sandbox = new SkillSandbox(new ServiceRegistry(), new EventBus());
      const result = await sandbox.execute(
        makeSkill(`const p = (() => { try { return ${vector}; } catch (e) { return null; } })(); if (p && typeof p.pid === 'number') throw new Error('SANDBOX_ESCAPED');`),
        {}
      );
      expect(result.success).toBe(true);
    });
  }
});
