/**
 * ★ R41（hermes `/stop` → `interrupt_all` / `interrupt_for_session`）：
 * 用户按 Stop 时必须同时中止本会话派生的**运行中**子代理，而不只是父会话
 * 在途 turn（父会话空闲时旧实现连 abort 都没有，后台子代理照跑不误）。
 */
import { describe, it, expect, vi } from "vitest";
import { DelegateEngine } from "./delegate-engine";

describe("DelegateEngine.stopByParentSession", () => {
  function makeEngine() {
    const aborted: string[] = [];
    const executor = {
      chat: vi.fn(async () => ({ reply: "ok", tokensUsed: 0 })),
      abortSession: (sid: string) => { aborted.push(sid); },
    };
    const eventBus = { publish: vi.fn(async () => undefined) } as never;
    const subagentRegistry = {
      spawn: vi.fn(), get: vi.fn(), list: vi.fn(() => []), stop: vi.fn(),
      steer: vi.fn(() => true), cleanupIdle: vi.fn(() => 0),
    } as never;
    const engine = new DelegateEngine({
      executor,
      eventBus,
      subagentRegistry,
      sessionsDir: "/tmp/r41-delegate-test",
    });
    return { engine, aborted };
  }

  /** 直接写入内部运行表（只测分组/状态判定，不真正派发子代理）。 */
  function seedRun(engine: DelegateEngine, run: Record<string, unknown>): void {
    const runs = (engine as unknown as { runs: Map<string, unknown> }).runs;
    runs.set(String(run.id), run);
  }

  function run(id: string, parent: string | undefined, status: string) {
    return {
      id,
      goal: `goal-${id}`,
      role: "executor",
      status,
      sessionId: `child-${id}`,
      parentSessionId: parent,
      startedAt: 0,
      stopRequested: false,
      backgroundDispatch: true,
    };
  }

  it("中止本会话全部运行中子代理，不碰其它会话/已结束/前台", () => {
    const { engine, aborted } = makeEngine();
    seedRun(engine, run("a", "parent-1", "running"));
    seedRun(engine, run("b", "parent-1", "running"));
    seedRun(engine, run("c", "parent-2", "running")); // 其它会话
    seedRun(engine, run("d", "parent-1", "completed")); // 已结束
    seedRun(engine, run("e", undefined, "running")); // 无父会话

    expect(engine.stopByParentSession("parent-1")).toBe(2);
    expect(aborted.sort()).toEqual(["child-a", "child-b"]);
  });

  it("无运行中子代理返回 0（不抛错）", () => {
    const { engine, aborted } = makeEngine();
    seedRun(engine, run("d", "parent-1", "completed"));
    expect(engine.stopByParentSession("parent-1")).toBe(0);
    expect(aborted).toEqual([]);
  });
});
