import { describe, it, expect } from "vitest";
import { ServiceRegistry, EventBus, type EvolutionCandidate } from "@evoclaw/core";
import { SandboxExecutor } from "./sandbox-executor";

function makeCandidate(source: string): EvolutionCandidate {
  return {
    id: "cand-escape",
    type: "code_patch",
    proposedChanges: { description: "escape probe", codeChanges: [], configChanges: {} },
    codeArtifacts: [{ name: "probe.js", language: "javascript", source, tests: "", dependencies: [] }],
    risk: { level: "low", factors: [], mitigation: "" },
    generatedAt: new Date(),
  };
}

describe("SandboxExecutor 跨 realm 逃逸防护", () => {
  const vectors = [
    "setTimeout.constructor('return process')()",
    "require.constructor('return process')()",
    "console.log.constructor('return process')()",
    "console.error.constructor('return process')()",
    "Object.constructor('return process')()",
    "({}).constructor.constructor('return process')()",
    "[].constructor.constructor('return process')()",
    "JSON.parse('{}').constructor.constructor('return process')()",
    "Math.constructor.constructor('return process')()",
    "Date.constructor.constructor('return process')()",
    "Error('x').constructor.constructor('return process')()",
    "Promise.resolve().constructor.constructor('return process')()",
    "process.constructor.constructor('return process')()",
    "process.cwd.constructor('return process')()",
    "module.exports.constructor.constructor('return process')()",
    "require('assert').ok.constructor('return process')()",
    "require('path').join.constructor('return process')()",
  ];

  for (const vector of vectors) {
    it(`阻断宿主构造器逃逸：${vector}`, async () => {
      const eventBus = new EventBus();
      const registry = new ServiceRegistry();
      registry.registerService("eventBus", eventBus);
      const executor = new SandboxExecutor(registry, eventBus);
      const result = await executor.execute(
        makeCandidate(`const p = (() => { try { return ${vector}; } catch (e) { return null; } })(); if (p && typeof p.pid === 'number') throw new Error('SANDBOX_ESCAPED');`)
      );
      expect(result.success).toBe(true);
    });
  }
});
