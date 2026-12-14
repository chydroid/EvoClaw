/**
 * 2026-12-14 回归：email send 漏传 accountId 时按「第一个账户」兜底。
 * 真实事故：定时任务发科技日报，模型第一发未带 accountId → "accountId is required"
 * 整轮报废；工具 schema 与描述明明写着「缺省时用第一个可用账户」。
 */
import { describe, it, expect } from "vitest";
import { registerEmailTools } from "../src/tools/email-tools";

type Handler = (params: Record<string, unknown>) => Promise<unknown>;

function mount(accounts: Array<{ id: string; email: string }>) {
  const captured: { handler?: Handler; spec?: Record<string, unknown> } = {};
  const executor = {
    registerTool(_name: string, spec: Record<string, unknown>, handler: Handler) {
      captured.handler = handler;
      captured.spec = spec;
    },
  } as never;
  const sent: Array<Record<string, unknown>> = [];
  const emailClient = {
    listAccounts: () => accounts,
    sendEmail: async (opts: Record<string, unknown>) => {
      sent.push(opts);
      return { messageId: "m1", accepted: [opts.to], rejected: [] };
    },
  } as never;
  const permissionManager = {
    requestPermission: () => ({ status: "approved" as const, id: "p1" }),
  } as never;
  registerEmailTools(executor, emailClient, permissionManager);
  return { handler: captured.handler!, spec: captured.spec!, sent };
}

describe("email send × 缺省账户兜底（2026-12-14 回归）", () => {
  it("仅配置一个账户且未传 accountId 时自动选用，不再报 accountId is required", async () => {
    const { handler, sent } = mount([{ id: "acct-only", email: "a@example.com" }]);
    const r = (await handler({
      action: "send",
      to: "dest@example.com",
      subject: "日报",
      body: "内容",
    })) as Record<string, unknown>;
    expect(r.success).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0].accountId).toBe("acct-only");
  });

  it("多账户且未指名 → 返回可选账户清单（对齐 hermes No default，不替模型猜身份）", async () => {
    const { handler, sent } = mount([
      { id: "acct-first", email: "a@example.com" },
      { id: "acct-second", email: "b@example.com" },
    ]);
    const r = (await handler({
      action: "send",
      to: "dest@example.com",
      subject: "日报",
      body: "内容",
    })) as Record<string, unknown>;
    expect(r.success).toBe(false);
    expect(String(r.error)).toContain("acct-first");
    expect(String(r.error)).toContain("acct-second");
    expect(sent).toHaveLength(0);
  });

  it("显式 accountId 优先于默认值", async () => {
    const { handler, sent } = mount([
      { id: "acct-first", email: "a@example.com" },
      { id: "acct-second", email: "b@example.com" },
    ]);
    const r = (await handler({
      action: "send",
      accountId: "acct-second",
      to: "dest@example.com",
      subject: "日报",
      body: "内容",
    })) as Record<string, unknown>;
    expect(r.success).toBe(true);
    expect(sent[0].accountId).toBe("acct-second");
  });

  it("无账户时返回可执行的错误，而非 accountId is required", async () => {
    const { handler, sent } = mount([]);
    const r = (await handler({
      action: "send",
      to: "dest@example.com",
      subject: "日报",
      body: "内容",
    })) as Record<string, unknown>;
    expect(r.success).toBe(false);
    expect(String(r.error)).toContain("No email accounts configured");
    expect(sent).toHaveLength(0);
  });
});
