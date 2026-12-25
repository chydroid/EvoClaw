/**
 * R29 A3 回归：DLQ 重试必须真投递，杜绝「只标记不发送」的假重试。
 *
 * 治本缺陷：/api/dlq/:id/retry 与 retry-all 旧实现只调 markReplayed(id, true)，
 * 死信被永远标成 dead 但内容从未重新发给目标渠道（用户丢消息 + UI 假成功）。
 * 修复经 ChannelManager.adapter.sendMessage 真发：成功才标记，失败保留在队列；
 * 渠道未启用时如实报告 skipped，绝不假成功。本文件锁住上述三类语义。
 */

import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { ServiceRegistry } from "@evoclaw/core";
import { DeadLetterQueue } from "./dead-letter-queue";
import { retryDeadLetter, retryAllDeadLetters } from "./protocol-adapter";

const registry = {
  resolveService: () => undefined,
} as unknown as ServiceRegistry;

function makeDlq(dir: string): DeadLetterQueue {
  return new DeadLetterQueue({ storageDir: dir });
}

function makeChannelManager(
  send: (target: string, text: string) => Promise<{ success: boolean; error?: string }>,
  channel: string = "telegram",
) {
  return {
    getAdapter(type: string) {
      if (type !== channel) return undefined;
      return { sendMessage: send };
    },
  };
}

const entry = (channel = "telegram") => ({
  channel,
  target: "user123",
  content: "投递失败的消息",
  contentType: "text" as const,
  error: "timeout",
  retryCount: 0,
  originalSentAt: new Date().toISOString(),
  failureType: "timeout" as const,
});

async function withTmp<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlq-r29-"));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("R29 A3：DLQ 单条重试真投递", () => {
  it("adapter 投递成功 → 真发送 + 标记 replayed", async () => {
    await withTmp(async (dir) => {
      const dlq = makeDlq(dir);
      const dl = dlq.enqueue(entry());
      const sent: Array<[string, string]> = [];
      const cm = makeChannelManager(async (target, text) => {
        sent.push([target, text]);
        return { success: true };
      });
      const result = await retryDeadLetter(registry, dl.id, { dlq, channelManager: cm });
      expect(result).toMatchObject({ success: true, id: dl.id, sent: true });
      expect(sent).toEqual([["user123", "投递失败的消息"]]);
      expect(dlq.get(dl.id)?.replayed).toBe(true);
    });
  });

  it("adapter 投递失败 → 保留在队列（retryCount++）且返回失败，不假成功", async () => {
    await withTmp(async (dir) => {
      const dlq = makeDlq(dir);
      const dl = dlq.enqueue(entry());
      const cm = makeChannelManager(async () => ({ success: false, error: "rate limited" }));
      const result = await retryDeadLetter(registry, dl.id, { dlq, channelManager: cm });
      expect(result).toMatchObject({ success: false, error: "rate limited" });
      const updated = dlq.get(dl.id);
      expect(updated?.replayed).toBe(false);
      expect(updated?.retryCount).toBe(1);
    });
  });

  it("adapter.sendMessage 抛异常 → 保留在队列，异常信息透传", async () => {
    await withTmp(async (dir) => {
      const dlq = makeDlq(dir);
      const dl = dlq.enqueue(entry());
      const cm = makeChannelManager(async () => {
        throw new Error("adapter crashed");
      });
      const result = await retryDeadLetter(registry, dl.id, { dlq, channelManager: cm });
      expect(result).toMatchObject({ success: false, error: "adapter crashed" });
      expect(dlq.get(dl.id)?.replayed).toBe(false);
    });
  });

  it("渠道无 active adapter → 跳过（不标记），返回显式错误", async () => {
    await withTmp(async (dir) => {
      const dlq = makeDlq(dir);
      const dl = dlq.enqueue(entry());
      const result = await retryDeadLetter(registry, dl.id, {
        dlq,
        channelManager: makeChannelManager(async () => ({ success: true }), "discord"),
      });
      expect(result?.success).toBe(false);
      expect(result?.error).toContain("No active adapter");
      expect(dlq.get(dl.id)?.replayed).toBe(false);
    });
  });

  it("不存在的 id → null（路由层据此回 404）", async () => {
    await withTmp(async (dir) => {
      const dlq = makeDlq(dir);
      expect(await retryDeadLetter(registry, "nope", { dlq })).toBeNull();
    });
  });
});

describe("R29 A3：批量重试逐条真投递与分类计数", () => {
  it("成功/失败/无 adapter 三类分别计数，失败的条目保留在队列", async () => {
    await withTmp(async (dir) => {
      const dlq = makeDlq(dir);
      const ok = dlq.enqueue(entry("telegram"));
      const bad = dlq.enqueue(entry("telegram"));
      const skipped = dlq.enqueue(entry("discord"));
      const cm = {
        getAdapter(type: string) {
          if (type !== "telegram") return undefined;
          return {
            async sendMessage(_target: string, text: string) {
              // bad 条目的内容做失败标记
              return { success: text !== "BAD", error: text === "BAD" ? "send failed" : undefined };
            },
          };
        },
      };
      // 改 bad 的内容以触发失败
      const badPath = path.join(dir, `${bad.id}.json`);
      const badRaw = JSON.parse(fs.readFileSync(badPath, "utf-8")) as { content: string };
      badRaw.content = "BAD";
      fs.writeFileSync(badPath, JSON.stringify(badRaw));

      const result = await retryAllDeadLetters(registry, { dlq, channelManager: cm });
      expect(result).toMatchObject({ success: true, retried: 1, failed: 1, skipped: 1, total: 3 });
      expect(dlq.get(ok.id)?.replayed).toBe(true);
      expect(dlq.get(bad.id)?.replayed).toBe(false);
      expect(dlq.get(skipped.id)?.replayed).toBe(false);
    });
  });
});
describe("R42：重投互斥 / 护栏 / 保留时钟", () => {
  it("已被安全钩子拦截的死信禁止重投（点 DLQ retry 不得绕过 ContentGuard）", async () => {
    await withTmp(async (dir) => {
      const dlq = makeDlq(dir);
      const dl = dlq.enqueue({ ...entry(), error: "Blocked by message_sending hook: contains API key" });
      const sent: string[] = [];
      const cm = makeChannelManager(async (_t, text) => { sent.push(text); return { success: true }; });
      const result = await retryDeadLetter(registry, dl.id, { dlq, channelManager: cm });
      expect(result).toMatchObject({ success: false, statusCode: 403 });
      expect(sent).toEqual([]);
      expect(dlq.get(dl.id)?.replayed).toBe(false);
    });
  });

  it("已重投过的死信拒绝二次重投（409），target 为空拒绝（422）", async () => {
    await withTmp(async (dir) => {
      const dlq = makeDlq(dir);
      const done = dlq.enqueue(entry());
      dlq.markReplayed(done.id, true);
      const cm = makeChannelManager(async () => ({ success: true }));
      expect((await retryDeadLetter(registry, done.id, { dlq, channelManager: cm }))?.statusCode).toBe(409);

      const noTarget = dlq.enqueue({ ...entry(), target: "" });
      expect((await retryDeadLetter(registry, noTarget.id, { dlq, channelManager: cm }))?.statusCode).toBe(422);
    });
  });

  it("并发重投同一死信只真发一次（在飞互斥）", async () => {
    await withTmp(async (dir) => {
      const dlq = makeDlq(dir);
      const dl = dlq.enqueue(entry());
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let sends = 0;
      const cm = makeChannelManager(async () => { sends++; await gate; return { success: true }; });
      const first = retryDeadLetter(registry, dl.id, { dlq, channelManager: cm });
      const second = await retryDeadLetter(registry, dl.id, { dlq, channelManager: cm });
      release();
      const firstResult = await first;
      expect(second.statusCode).toBe(409);
      expect(firstResult.success).toBe(true);
      expect(sends).toBe(1);
    });
  });

  it("优先走 ChannelManager.sendMessage（保留出站钩子），失败重投不刷新 deadLetteredAt", async () => {
    await withTmp(async (dir) => {
      const dlq = makeDlq(dir);
      const dl = dlq.enqueue(entry());
      const before = dlq.get(dl.id)!.deadLetteredAt;
      const calls: string[] = [];
      const cm = {
        async sendMessage(channel: string, target: string) { calls.push(`cm:${channel}:${target}`); return { success: false, error: "boom" }; },
        getAdapter() { return { sendMessage: async () => { calls.push("adapter"); return { success: true }; } }; },
      };
      await new Promise((r) => setTimeout(r, 5));
      const result = await retryDeadLetter(registry, dl.id, { dlq, channelManager: cm });
      expect(result.success).toBe(false);
      expect(calls).toEqual(["cm:telegram:user123"]);
      expect(dlq.get(dl.id)!.deadLetteredAt).toBe(before);
    });
  });
});
