/**
 * allowlist 模式的类别否决优先级回归：
 * tools:["*"] 或显式列入工具名都不得绕过 allowShell/allowFileOps 等=false 开关。
 */
import { describe, it, expect } from "vitest";
import { ToolPolicyManager } from "./tool-policy-manager";

describe("ToolPolicyManager — allowlist 类别否决优先于通配符", () => {
  const manager = new ToolPolicyManager();

  it('tools:["*"] + allowShell:false 仍拒绝 shell_exec', () => {
    const decision = manager.evaluate({
      agentId: "agent", toolName: "shell_exec",
      agentPolicy: { mode: "allowlist", tools: ["*"], allowShell: false },
    });
    expect(decision.allowed).toBe(false);
  });

  it("显式列入 + allowFileOps:false 仍拒绝 file_write", () => {
    const decision = manager.evaluate({
      agentId: "agent", toolName: "file_write",
      agentPolicy: { mode: "allowlist", tools: ["file_write"], allowFileOps: false },
    });
    expect(decision.allowed).toBe(false);
  });

  it("未设类别否决时 allowlist 行为不变", () => {
    expect(manager.evaluate({
      agentId: "agent", toolName: "shell_exec",
      agentPolicy: { mode: "allowlist", tools: ["*"] },
    }).allowed).toBe(true);
    expect(manager.evaluate({
      agentId: "agent", toolName: "other_tool",
      agentPolicy: { mode: "allowlist", tools: ["shell_exec"] },
    }).allowed).toBe(false);
  });
});
