/**
 * 2026-12-22 审计修复回归：email-tools 参数校验族。
 * - addAccount 的 provider 纯类型断言：非法值使 addAccount 崩溃（读
 *   PROVIDER_DEFAULTS[provider] 得 undefined 后抛 TypeError）。
 * - analyze 的 rawEmails 未校验为数组：非数组 JSON 触发 TypeError。
 */
import { describe, it, expect } from "vitest";
import { registerEmailTools } from "../src/tools/email-tools";

type Handler = (params: Record<string, unknown>) => Promise<unknown>;

function mount() {
  const captured: { handler?: Handler } = {};
  const executor = {
    registerTool(_name: string, _spec: Record<string, unknown>, handler: Handler) {
      captured.handler = handler;
    },
  } as never;
  const accounts: Array<Record<string, unknown>> = [];
  const emailClient = {
    addAccount: (email: string, password: string, provider: string, displayName?: string) => {
      if (provider === "gmail") {
        const acc = { id: "acc-gmail", email, provider, displayName };
        accounts.push(acc);
        return acc;
      }
      throw new TypeError(`Cannot read properties of undefined (reading 'smtpHost')`);
    },
    parseRawEmail: async (raw: string) => ({ raw, subject: "", from: "" }),
    analyzeEmails: () => ({ totalEmails: 0, categories: [], senders: [], keywords: [], actionItems: [] }),
  } as never;
  const permissionManager = {
    requestPermission: () => ({ status: "approved" as const, id: "p1" }),
  } as never;
  registerEmailTools(executor, emailClient, permissionManager);
  return { handler: captured.handler! };
}

describe("email-tools 参数校验（2026-12-22 审计修复）", () => {
  it("addAccount 非法 provider 显式报错，不崩溃", async () => {
    const { handler } = mount();
    const r = (await handler({
      action: "add_account",
      email: "a@example.com",
      password: "pw",
      provider: "gmail2",
    })) as Record<string, unknown>;
    expect(r.success).toBe(false);
    expect(String(r.error)).toContain("Unsupported provider");
    expect(String(r.error)).toContain("gmail2");
  });

  it("addAccount 合法 provider 正常通过", async () => {
    const { handler } = mount();
    const r = (await handler({
      action: "add_account",
      email: "a@example.com",
      password: "pw",
      provider: "gmail",
    })) as Record<string, unknown>;
    expect(r.success).toBe(true);
  });

  it("analyze 非数组 rawEmails 显式报错，不抛 TypeError", async () => {
    const { handler } = mount();
    const r = (await handler({
      action: "analyze",
      rawEmails: JSON.stringify({ a: 1 }),
    })) as Record<string, unknown>;
    expect(r.success).toBe(false);
    expect(String(r.error)).toContain("JSON array");
  });

  it("analyze 合法数组正常通过", async () => {
    const { handler } = mount();
    const r = (await handler({
      action: "analyze",
      rawEmails: JSON.stringify([{ from: "x@y.com", subject: "s", body: "b" }]),
    })) as Record<string, unknown>;
    expect(r.success).toBe(true);
  });
});
