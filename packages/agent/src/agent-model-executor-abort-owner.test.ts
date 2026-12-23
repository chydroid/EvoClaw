/**
 * 重叠 chat() 的 abort controller 归属回归：
 * 旧 turn 的 finally 不得删除新 turn 登记的 controller，否则新 turn 不可取消
 * 且 isSessionBusy() 误报空闲（mutation guard 失效）。
 */
import { describe, it, expect } from "vitest";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { AgentModelExecutor } from "./agent-model-executor";

describe("AgentModelExecutor — 重叠 turn 的 abort controller 归属", () => {
  it("旧 turn 收尾不清除新 turn 的 controller", async () => {
    const executor = new AgentModelExecutor(new ServiceRegistry(), new EventBus());
    const controllers = (executor as unknown as {
      sessionAbortControllers: Map<string, AbortController>;
    }).sessionAbortControllers;
    const clear = (executor as unknown as {
      clearSessionAbortController: (sid: string, c: AbortController) => void;
    }).clearSessionAbortController.bind(executor);

    const oldController = new AbortController();
    controllers.set("s1", oldController);
    const newController = new AbortController();
    controllers.set("s1", newController); // 新 turn 覆盖登记

    clear("s1", oldController); // 旧 turn finally
    expect(controllers.get("s1")).toBe(newController);
    expect(executor.isSessionBusy("s1")).toBe(true);
    expect(executor.abortSession("s1")).toBe(true);
    expect(newController.signal.aborted).toBe(true);

    clear("s1", newController); // 新 turn 正常收尾
    expect(executor.isSessionBusy("s1")).toBe(false);
  });
});
