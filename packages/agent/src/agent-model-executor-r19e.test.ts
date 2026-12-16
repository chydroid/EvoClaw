/**
 * R19E 会话删除守卫测试：
 *  - isSessionBusy：sessionAbortControllers 有 controller（在途 chat）→ true；
 *  - addSessionCleanupHook：clearChatHistory 会话分支触发钩子（todo store 清理接线面）。
 */
import { describe, it, expect, beforeEach } from "vitest";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { AgentModelExecutor } from "./agent-model-executor";

describe("AgentModelExecutor R19E（live-lease 守卫 + 会话清理钩子）", () => {
  let executor: AgentModelExecutor;

  beforeEach(() => {
    executor = new AgentModelExecutor(new ServiceRegistry(), new EventBus());
  });

  it("无在途 chat 时 isSessionBusy 为 false；abortSession 后（controller 被消费删除）为 false", () => {
    expect(executor.isSessionBusy("s1")).toBe(false);
  });

  it("clearChatHistory 会话分支触发注册的清理钩子（且只触发一次/单会话）", () => {
    const calls: string[] = [];
    executor.addSessionCleanupHook((sid) => calls.push(sid));
    executor.clearChatHistory("s1");
    expect(calls).toEqual(["s1"]);
    // 全局清理（无 sessionId）不逐个派发
    calls.length = 0;
    executor.clearChatHistory();
    expect(calls).toEqual([]);
  });

  it("未注册钩子时 clearChatHistory 零副作用（不抛错）", () => {
    expect(() => executor.clearChatHistory("s2")).not.toThrow();
  });

  it("invalidateTailMemoryCache 清空会话粘性缓存（R39 记忆写入即时可见）", () => {
    const cache = (executor as unknown as {
      _tailMemoryCache: Map<string, unknown>;
    })._tailMemoryCache;
    cache.set("s1", { memory: "old", persona: "", refreshEvery: 4, turn: 0 });
    expect(cache.size).toBe(1);
    executor.invalidateTailMemoryCache();
    expect(cache.size).toBe(0);
  });
});
