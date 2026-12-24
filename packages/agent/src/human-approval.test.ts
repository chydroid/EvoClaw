import { describe, it, expect, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { HumanApprovalManager, type PendingApproval } from "./human-approval";
import { setActiveSecurityLevel } from "@evoclaw/security";
import { stableHash } from "./stable-stringify";

/**
 * P0 — HITL 审批可解析化。
 *
 * 复现的真实缺陷：llm-caller 生成 `hitl-*` 审批请求后从不登记到
 * HumanApprovalManager，导致 /api/approvals/:id/approve|reject 一律 404。
 * 这里锁定登记、状态流转、以及「批准后重试必须放行」的信任规则语义。
 */
describe("HumanApprovalManager — HITL 非阻塞审批登记", () => {
  let manager: HumanApprovalManager | null = null;

  afterEach(() => {
    manager?.destroy();
    manager = null;
    vi.useRealTimers();
    setActiveSecurityLevel("normal");
  });

  function makePending(overrides: Partial<PendingApproval> = {}): PendingApproval {
    return {
      id: `hitl-${Math.random().toString(16).slice(2)}`,
      sessionId: "sess-1",
      toolName: "file_delete",
      toolArgs: { path: "/tmp/a.txt" },
      riskLevel: "critical",
      reason: 'Tool "file_delete" requires approval',
      createdAt: Date.now(),
      requestedBy: "agent",
      status: "pending",
      ...overrides,
    };
  }

  it("登记后出现在 getPendingApprovals(sessionId)", () => {
    manager = new HumanApprovalManager();
    const pending = makePending();
    expect(manager.registerPendingApproval(pending)).toBe(true);

    const list = manager.getPendingApprovals("sess-1");
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe(pending.id);
    expect(list[0].toolName).toBe("file_delete");
    // 其他会话不可见
    expect(manager.getPendingApprovals("sess-2")).toHaveLength(0);
  });

  it("遵守 maxPendingPerSession（超限 fail-closed）", () => {
    manager = new HumanApprovalManager({ maxPendingPerSession: 1 });
    expect(manager.registerPendingApproval(makePending())).toBe(true);
    expect(manager.registerPendingApproval(makePending({ id: "hitl-second" }))).toBe(false);
    expect(manager.getPendingApprovals("sess-1")).toHaveLength(1);
  });

  it("批准后：仅完全相同的 tool+args 放行（5 分钟窗口），其他参数仍需审批", () => {
    setActiveSecurityLevel("normal");
    manager = new HumanApprovalManager();
    const args = { path: "/tmp/a.txt" };
    const pending = makePending({ toolArgs: args });
    manager.registerPendingApproval(pending);

    // 批准前必须审批
    expect(manager.requiresApproval("file_delete", args)).toBe(true);

    expect(manager.approve(pending.id, "tester")).toBe(true);
    expect(manager.getApproval(pending.id)?.status).toBe("approved");

    // 重试（同一参数）放行
    expect(manager.requiresApproval("file_delete", args)).toBe(false);
    // 相同工具、不同参数不继承信任
    expect(manager.requiresApproval("file_delete", { path: "/tmp/b.txt" })).toBe(true);
  });

  it("修改参数批准：信任只锚定修改后的参数，原始危险参数仍须审批", () => {
    setActiveSecurityLevel("normal");
    manager = new HumanApprovalManager();
    const originalArgs = { command: "rm -rf /tmp/important" };
    const modifiedArgs = { command: "echo safe" };
    const pending = makePending({
      toolName: "file_delete",
      toolArgs: originalArgs,
      riskLevel: "critical",
    });
    manager.registerPendingApproval(pending);

    expect(manager.approve(pending.id, "tester", false, modifiedArgs)).toBe(true);
    expect(manager.getApproval(pending.id)?.status).toBe("modified");
    expect(manager.getApproval(pending.id)?.modifiedArgs).toEqual(modifiedArgs);
    // 模型原样重发危险命令不得借「修改后的批准」免审
    expect(manager.requiresApproval("file_delete", originalArgs)).toBe(true);
    // 经批准的安全参数放行
    expect(manager.requiresApproval("file_delete", modifiedArgs)).toBe(false);
  });

  it("修改参数 + trustFuture=true：仅永久信任修改后的参数，原参数不继承", () => {
    setActiveSecurityLevel("normal");
    manager = new HumanApprovalManager();
    const originalArgs = { command: "rm -rf /tmp/important" };
    const modifiedArgs = { command: "echo safe" };
    const pending = makePending({
      toolName: "file_delete",
      toolArgs: originalArgs,
      riskLevel: "critical",
    });
    manager.registerPendingApproval(pending);

    expect(manager.approve(pending.id, "tester", true, modifiedArgs)).toBe(true);
    expect(manager.requiresApproval("file_delete", originalArgs)).toBe(true);
    expect(manager.requiresApproval("file_delete", modifiedArgs)).toBe(false);
    expect(manager.getTrustRules().filter((r) => r.toolName === "file_delete"))
      .toEqual([expect.objectContaining({ argsHash: stableHash(modifiedArgs), expiresAt: 0 })]);
  });

  it("trustFuture=true 时登记永久工具级信任", () => {
    setActiveSecurityLevel("normal");
    manager = new HumanApprovalManager();
    const pending = makePending();
    manager.registerPendingApproval(pending);

    expect(manager.approve(pending.id, "tester", true)).toBe(true);
    expect(manager.requiresApproval("file_delete", { path: "/tmp/other.txt" })).toBe(false);
    const rules = manager.getTrustRules().filter((r) => r.toolName === "file_delete");
    expect(rules.some((r) => r.expiresAt === 0 && r.argsHash === undefined)).toBe(true);
  });

  it("精确参数信任 5 分钟后失效", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-12T00:00:00Z"));
    setActiveSecurityLevel("normal");
    manager = new HumanApprovalManager();
    const args = { path: "/tmp/a.txt" };
    const pending = makePending({ toolArgs: args });
    manager.registerPendingApproval(pending);
    manager.approve(pending.id, "tester");

    expect(manager.requiresApproval("file_delete", args)).toBe(false);
    vi.setSystemTime(new Date("2026-11-12T00:06:00Z"));
    expect(manager.requiresApproval("file_delete", args)).toBe(true);
  });

  it("拒绝：状态落 rejected，不再放行，且不会新增信任规则", () => {
    setActiveSecurityLevel("normal");
    manager = new HumanApprovalManager();
    const pending = makePending();
    manager.registerPendingApproval(pending);
    const before = manager.getTrustRules().length;

    expect(manager.reject(pending.id, "tester", "nope")).toBe(true);
    expect(manager.getApproval(pending.id)?.status).toBe("rejected");
    expect(manager.getTrustRules().length).toBe(before);
    expect(manager.requiresApproval("file_delete", pending.toolArgs)).toBe(true);
  });

  it("argsHash 信任规则与 stableHash 的序列化一致", () => {
    setActiveSecurityLevel("normal");
    manager = new HumanApprovalManager();
    manager.addTrustRule({
      toolName: "file_delete",
      argsHash: stableHash({ path: "/tmp/a.txt", recursive: true }),
      trustedBy: "tester",
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    // 键序不同也应命中（stableStringify 保证）
    expect(manager.requiresApproval("file_delete", { recursive: true, path: "/tmp/a.txt" })).toBe(false);
    expect(manager.requiresApproval("file_delete", { path: "/tmp/a.txt", recursive: false })).toBe(true);
  });

  it("★ 审计 Q9：过期信任规则被剪掉（新增规则时与落盘时），不再无限累积", async () => {
    setActiveSecurityLevel("normal");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-approval-q9-"));
    const storePath = path.join(dir, "state.json");
    manager = new HumanApprovalManager({ storePath });
    const now = Date.now();
    manager.addTrustRule({ toolName: "file_delete", trustedBy: "x", createdAt: now - 10_000, expiresAt: now - 5_000 });
    // 过期规则不参与信任判定（仍要求审批）
    expect(manager.requiresApproval("file_delete", { path: "/tmp/q9.txt" })).toBe(true);
    // 后续新增规则时剪掉已过期的 file_delete
    manager.addTrustRule({ toolName: "t2", trustedBy: "x", createdAt: now, expiresAt: now + 60_000 });
    expect(manager.getTrustRules().map(r => r.toolName)).toEqual(["t2"]);
    // 落盘同样不含过期规则
    (manager as unknown as { flush(): void }).flush();
    const saved = JSON.parse(fs.readFileSync(storePath, "utf-8")) as { trustRules: Array<{ toolName: string }> };
    expect(saved.trustRules.map(r => r.toolName)).toEqual(["t2"]);
    // 载入端过滤过期规则
    manager.destroy();
    fs.writeFileSync(storePath, JSON.stringify({ trustRules: [
      { toolName: "old", trustedBy: "x", createdAt: now - 10_000, expiresAt: now - 5_000 },
      { toolName: "new", trustedBy: "x", createdAt: now, expiresAt: now + 60_000 },
    ] }));
    manager = new HumanApprovalManager({ storePath });
    expect(manager.getTrustRules().map(r => r.toolName)).toEqual(["new"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("同一个 id 重复登记不会产生重复条目", () => {
    manager = new HumanApprovalManager();
    const pending = makePending({ id: "hitl-dup" });
    expect(manager.registerPendingApproval(pending)).toBe(true);
    expect(manager.registerPendingApproval(pending)).toBe(true);
    expect(manager.getPendingApprovals("sess-1")).toHaveLength(1);
  });
});

describe("HumanApprovalManager — 超时动作 / 决策历史 / 配置持久化", () => {
  let manager: HumanApprovalManager | null = null;
  let dir: string;

  afterEach(() => {
    manager?.destroy();
    manager = null;
    vi.useRealTimers();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  function makePending(overrides: Partial<PendingApproval> = {}): PendingApproval {
    return {
      id: `hitl-${Math.random().toString(16).slice(2)}`,
      sessionId: "sess-1",
      toolName: "file_delete",
      toolArgs: { path: "/tmp/a.txt" },
      riskLevel: "critical",
      reason: "requires approval",
      createdAt: Date.now(),
      requestedBy: "agent",
      status: "pending",
      ...overrides,
    };
  }

  it("timeoutAction=deny（默认）：等待超时按拒绝解析并记录历史", async () => {
    vi.useFakeTimers();
    manager = new HumanApprovalManager({ approvalTimeout: 50 });
    const promise = manager.requestApproval("sess-1", "file_delete", { path: "/tmp/a.txt" }, "agent");
    await vi.advanceTimersByTimeAsync(60);
    const decision = await promise;
    expect(decision.decision).toBe("rejected");
    const entry = manager.getDecisionHistory().find((d) => d.toolName === "file_delete");
    expect(entry?.decision).toBe("expired");
  });

  it("timeoutAction=allow：等待超时自动放行并记 approved", async () => {
    vi.useFakeTimers();
    manager = new HumanApprovalManager({ approvalTimeout: 50, timeoutAction: "allow" });
    const promise = manager.requestApproval("sess-1", "file_delete", { path: "/tmp/a.txt" }, "agent");
    await vi.advanceTimersByTimeAsync(60);
    const decision = await promise;
    expect(decision.decision).toBe("approved");
    const entry = manager.getDecisionHistory().find((d) => d.toolName === "file_delete");
    expect(entry?.decision).toBe("approved");
  });

  it("approve/reject 写入决策历史（含响应时间）", () => {
    manager = new HumanApprovalManager();
    manager.registerPendingApproval(makePending({ id: "hitl-a" }));
    manager.registerPendingApproval(makePending({ id: "hitl-b" }));
    expect(manager.approve("hitl-a", "op")).toBe(true);
    expect(manager.reject("hitl-b", "op", "no")).toBe(true);
    const history = manager.getDecisionHistory();
    expect(history.find((d) => d.id === "hitl-a")?.decision).toBe("approved");
    expect(history.find((d) => d.id === "hitl-b")?.decision).toBe("rejected");
    expect(history.find((d) => d.id === "hitl-a")?.responseMs).toBeGreaterThanOrEqual(0);
  });

  it("配置持久化：approvalTimeout / timeoutAction 重启后恢复", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hitl-cfg-"));
    const storePath = path.join(dir, "state.json");
    manager = new HumanApprovalManager({ storePath, approvalTimeout: 120_000 });
    manager.updateConfig({ approvalTimeout: 90_000, timeoutAction: "allow", maxPendingPerSession: 3 });
    // 触发防抖落盘
    vi.useFakeTimers();
    vi.advanceTimersByTime(2000);
    manager.destroy();
    manager = null;

    manager = new HumanApprovalManager({ storePath });
    const cfg = manager.getConfig();
    expect(cfg.approvalTimeout).toBe(90_000);
    expect(cfg.timeoutAction).toBe("allow");
    expect(cfg.maxPendingPerSession).toBe(3);
  });

  it("updateConfig 忽略非法值（负超时/未知动作）", () => {
    manager = new HumanApprovalManager({ approvalTimeout: 60_000 });
    manager.updateConfig({ approvalTimeout: -5, timeoutAction: "maybe" as never });
    expect(manager.getConfig().approvalTimeout).toBe(60_000);
    expect(manager.getConfig().timeoutAction).toBe("deny");
  });
});
