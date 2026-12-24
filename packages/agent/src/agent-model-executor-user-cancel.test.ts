/**
 * 回归：用户显式「停止」（WebUI Stop 按钮 / /api/chat/cancel）绝不能把任务转入后台 durable 续跑。
 *
 * 压测实证（2026-12-24 v45）：WebUI handleStop 先 abort SSE 再发 /api/chat/cancel，
 * 服务端 res.close 处理器先触发 requestDurablePause 把任务转入后台续跑，随后 cancel 只调
 * abortSession()（不清 durablePauseRequested），于是任务在后台把 3000 字文章写完了。
 * 以及会话键位的 boolean 标志无 turn 归属，旧 turn 的标志会误伤后启动的新 turn。
 */
import { describe, it, expect } from "vitest";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { AgentModelExecutor } from "./agent-model-executor";

type Priv = {
  currentTurnToken: Map<string, object>;
  durablePauseRequested: Map<string, object>;
  userCancelledTurns: Set<object>;
  registerSessionAbortController(sid: string): AbortController;
  cancelSessionByUser(sid: string): boolean;
  requestDurablePause(sid: string, msg?: string, ctx?: Record<string, unknown>, tok?: object): void;
  enterDurablePause(...args: unknown[]): { durableTaskId?: string };
};

function make(): { ex: AgentModelExecutor; priv: Priv } {
  const ex = new AgentModelExecutor(new ServiceRegistry(), new EventBus());
  return { ex, priv: ex as unknown as Priv };
}

describe("AgentModelExecutor — 用户显式取消与 durable 暂停隔离", () => {
  it("显式取消后，同 turn 后到的 requestDurablePause 被忽略（不转后台续跑）", () => {
    const { ex, priv } = make();
    const tok = {};
    priv.currentTurnToken.set("s-stop", tok);
    const controller = priv.registerSessionAbortController("s-stop");

    const aborted = priv.cancelSessionByUser("s-stop");
    expect(aborted).toBe(true);
    expect(controller.signal.aborted).toBe(true);

    // WebUI Stop 时序：SSE close 先于或晚于 cancel 到达 —— 两种情况都不得再置暂停标志
    priv.requestDurablePause("s-stop", "写长文", undefined, tok);
    expect(priv.durablePauseRequested.get("s-stop")).toBeUndefined();
    ex.cancelSessionByUser("s-stop"); // 公开方法同样生效
  });

  it("未显式取消时，断连 pause 正常归属当前 turn 并中止在飞 LLM（原 durable 语义保留）", () => {
    const { priv } = make();
    const tok = {};
    priv.currentTurnToken.set("s-disconnect", tok);
    const controller = priv.registerSessionAbortController("s-disconnect");

    priv.requestDurablePause("s-disconnect");
    expect(priv.durablePauseRequested.get("s-disconnect")).toBe(tok);
    expect(controller.signal.aborted).toBe(true);
  });

  it("无在飞 turn 时到达的迟到 pause 不会残留给下一个新消息", () => {
    const { priv } = make();
    // 会话没有 currentTurnToken（上一 turn 已结束）
    priv.requestDurablePause("s-late");
    expect(priv.durablePauseRequested.get("s-late")).toBeUndefined();
  });
});
