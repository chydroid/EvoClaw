/**
 * ★ 2026-12-23 全面审计 P0 回归：S3 输出层 PII 脱敏、S4 未分类工具 fail-closed、
 *   S5 HITL 超时自动放行一次性信任规则。
 */
import { describe, it, expect, vi } from "vitest";
import * as http from "http";
import { GuardrailsManager } from "./guardrails";
import { ToolPolicyManager } from "@evoclaw/security";
import { HumanApprovalManager, type PendingApproval } from "./human-approval";
import { callLLMOnce, type LLMCallerDeps } from "./llm-caller";

describe("S3：输出层 PII 命中时真实脱敏", () => {
  it("邮箱 / 手机号 / SSN 不再明文返回给用户", () => {
    const gm = new GuardrailsManager();
    const r = gm.checkOutput("联系 alice@example.com，电话 13800138000，SSN 123-45-6789");
    expect(r.triggeredRules).toContain("output-pii-email");
    expect(r.sanitizedOutput).toBeDefined();
    expect(r.sanitizedOutput).not.toContain("alice@example.com");
    expect(r.sanitizedOutput).not.toContain("13800138000");
    expect(r.sanitizedOutput).not.toContain("123-45-6789");
  });
});

describe("S4：allowlist 受限策略下未分类工具 fail-closed", () => {
  it("tools:['*'] + allowBrowser:false 不得放行 browser_exec / apply_patch", () => {
    const pm = new ToolPolicyManager();
    const r1 = pm.canUseTool("a1", "browser_exec", {
      mode: "allowlist",
      tools: ["*"],
      allowBrowser: false,
    });
    const r2 = pm.canUseTool("a1", "apply_patch", {
      mode: "allowlist",
      tools: ["*"],
      allowBrowser: false,
    });
    expect(r1).toBe(false);
    expect(r2).toBe(false);
  });

  it("无限制策略下 tools:['*'] 仍放行未分类工具（不引入误杀）", () => {
    const pm = new ToolPolicyManager();
    expect(pm.canUseTool("a1", "browser_exec", { mode: "allowlist", tools: ["*"] })).toBe(true);
  });
});

describe("S5：HITL 超时自动放行补发一次性信任规则", () => {
  it("registerPendingApproval 超时 + timeoutAction:allow → 同参数重试免二次审批", async () => {
    vi.useFakeTimers();
    const mgr = new HumanApprovalManager({
      approvalTimeout: 1000,
      timeoutAction: "allow",
      requireApproval: { critical: true, high: true, medium: true, low: true },
    });
    try {
      const pending: PendingApproval = {
        id: "hitl-audit-timeout",
        sessionId: "s",
        toolName: "file_delete",
        toolArgs: { path: "/tmp/a.txt" },
        riskLevel: "critical",
        reason: "high risk",
        createdAt: Date.now(),
        requestedBy: "agent",
        status: "pending",
      };
      expect(mgr.registerPendingApproval(pending)).toBe(true);
      expect(mgr.requiresApproval("file_delete", { path: "/tmp/a.txt" })).toBe(true);

      // 清理定时器每 30s 触发一次，超时判定用 now - createdAt > approvalTimeout
      await vi.advanceTimersByTimeAsync(31_000);
      expect(mgr.getApproval(pending.id)?.status).toBe("approved");
      // 同参数重试应被 5 分钟一次性信任规则放行
      expect(mgr.requiresApproval("file_delete", { path: "/tmp/a.txt" })).toBe(false);
      // 不同参数仍需审批（argsHash 精确匹配）
      expect(mgr.requiresApproval("file_delete", { path: "/tmp/b.txt" })).toBe(true);
    } finally {
      mgr.destroy();
      vi.useRealTimers();
    }
  });
});

describe("S1：流式响应头返回后 body 挂起时超时与外部 abort 仍生效", () => {
  function makeProvider(port: number) {
    return {
      name: "s1-provider",
      provider: "openai",
      model: "gpt-4o-mini",
      apiKey: "sk-test",
      baseURL: `http://127.0.0.1:${port}/v1`,
      id: "s1-1",
      enabled: true,
      order: 0,
      timeout: 200,
      maxTokens: 64,
      temperature: 0.1,
    } as unknown as LLMCallerDeps["providers"][number];
  }

  function makeDeps(overrides: Partial<LLMCallerDeps> = {}): LLMCallerDeps {
    return {
      registry: undefined,
      recordProviderSuccess: vi.fn(),
      recordProviderFailure: vi.fn(),
      ...overrides,
    } as unknown as LLMCallerDeps;
  }

  async function startHangingServer(): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      // 只发响应头，永不写 body、永不 end —— 模拟流式 body 挂起
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    return {
      server,
      port,
      close: () => new Promise<void>((r) => server.close(() => r())),
    };
  }

  it("provider 超时（Request timeout）在 body 消费阶段触发，分类为 TIMEOUT 而非 ABORT", async () => {
    const srv = await startHangingServer();
    try {
      const t0 = Date.now();
      const result = await callLLMOnce(
        makeProvider(srv.port),
        [{ role: "user", content: "hi" }],
        [],
        "auto",
        () => {}, // 传入 onProgress → 启用 streamBody
        makeDeps(),
      );
      expect(Date.now() - t0).toBeLessThan(3000);
      // 关键：body 挂起阶段超时也要被识别成 TIMEOUT（可重试），而非 ABORT（用户取消）
      expect(result?.classifiedError?.type).toBe("timeout");
      expect(result?.classifiedError?.retryable).toBe(true);
    } finally {
      await srv.close();
    }
  }, 10_000);

  it("外部 abortSignal 在 body 消费阶段可中断挂起请求", async () => {
    const srv = await startHangingServer();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("user cancelled")), 80);
    try {
      const t0 = Date.now();
      await callLLMOnce(
        makeProvider(srv.port),
        [{ role: "user", content: "hi" }],
        [],
        "auto",
        () => {},
        makeDeps({ abortSignal: controller.signal }),
      );
      expect(Date.now() - t0).toBeLessThan(3000);
    } finally {
      clearTimeout(timer);
      await srv.close();
    }
  }, 10_000);
});
