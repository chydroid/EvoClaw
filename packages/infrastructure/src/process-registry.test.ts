import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  ProcessRegistry,
  processRegistry,
  formatUptimeShort,
} from "./process-registry";
import { ProcessCheckpointStore, readHostStartTime } from "./process-checkpoint";

describe("process-registry", () => {
  describe("formatUptimeShort", () => {
    it("formats sub-minute seconds with an 's' suffix", () => {
      expect(formatUptimeShort(0)).toBe("0s");
      expect(formatUptimeShort(30)).toBe("30s");
      expect(formatUptimeShort(59)).toBe("59s");
    });

    it("regression: formats 65 seconds as '1m 5s' (param is seconds, not ms)", () => {
      // The function takes SECONDS — 65 → "1m 5s" (contains "1m").
      const out = formatUptimeShort(65);
      expect(out).toContain("1m");
      expect(out).toBe("1m 5s");
    });

    it("formats hours and minutes", () => {
      expect(formatUptimeShort(3700)).toBe("1h 1m");
      expect(formatUptimeShort(7200)).toBe("2h");
    });

    it("clamps negative input to 0s", () => {
      expect(formatUptimeShort(-5)).toBe("0s");
    });
  });

  describe("singleton", () => {
    it("processRegistry is a ProcessRegistry instance", () => {
      expect(processRegistry).toBeInstanceOf(ProcessRegistry);
    });
  });

  describe("register / poll / readLog / appendOutput", () => {
    let reg: ProcessRegistry;

    beforeEach(() => {
      reg = new ProcessRegistry();
    });

    it("registers a session and exposes it via poll", () => {
      const session = reg.register({ command: "echo hi", sessionKey: "s1" });
      expect(session.id).toMatch(/^proc_/);
      expect(session.command).toBe("echo hi");
      expect(session.exited).toBe(false);
      expect(session.finishedAt).toBeNull();

      const polled = reg.poll(session.id);
      expect(polled).not.toBeNull();
      expect(polled!.id).toBe(session.id);
    });

    it("appendOutput accumulates into the rolling buffer and readLog returns it", () => {
      const session = reg.register({ command: "echo hi" });
      reg.appendOutput(session.id, "first line\n");
      reg.appendOutput(session.id, "second line\n");
      expect(reg.readLog(session.id)).toContain("first line");
      expect(reg.readLog(session.id)).toContain("second line");
    });

    it("appendOutput is a no-op for an unknown session", () => {
      expect(() => reg.appendOutput("nope", "data")).not.toThrow();
    });

    it("strips bash shell-noise lines from the output buffer", () => {
      const session = reg.register({ command: "bash -c echo" });
      reg.appendOutput(
        session.id,
        "bash: cannot set terminal process group: Not a tty\nreal output\n",
      );
      const log = reg.readLog(session.id);
      expect(log).not.toContain("cannot set terminal process group");
      expect(log).toContain("real output");
    });
  });

  describe("markCompleted", () => {
    let reg: ProcessRegistry;

    beforeEach(() => {
      reg = new ProcessRegistry();
    });

    it("moves the session from running to finished and sets finishedAt", () => {
      const session = reg.register({ command: "echo hi" });
      reg.markCompleted(session.id, 0, "exited", "");
      expect(reg.listRunning().find((s) => s.id === session.id)).toBeUndefined();
      const finished = reg.listFinished().find((s) => s.id === session.id);
      expect(finished).toBeDefined();
      expect(finished!.exited).toBe(true);
      expect(finished!.exitCode).toBe(0);
      expect(finished!.finishedAt).not.toBeNull();
    });

    it("queues a completion notification when notifyOnComplete is true", () => {
      const session = reg.register({ command: "echo hi", notifyOnComplete: true });
      reg.markCompleted(session.id, 0);
      const events = reg.drainNotifications();
      expect(events.some((e) => e.sessionId === session.id && e.type === "completion")).toBe(true);
    });
  });

  describe("kill — ESRCH handling (regression)", () => {
    let reg: ProcessRegistry;

    beforeEach(() => {
      reg = new ProcessRegistry();
    });

    it("regression: an ESRCH from kill() still marks the session finished and returns true", async () => {
      // The bug: when the process had already exited, ChildProcess.kill()
      // throws ESRCH. The fix catches ESRCH/ENOENT, marks the session
      // completed (already_exited), and returns true — instead of leaving the
      // session stranded in the running map.
      const esrchErr = Object.assign(new Error("ESRCH"), { code: "ESRCH" as const });
      const mockProc = {
        kill: vi.fn(() => {
          throw esrchErr;
        }),
      } as unknown as ChildProcess;

      const session = reg.register({ command: "sleep 10", process: mockProc });
      const result = await reg.kill(session.id);

      expect(result).toBe(true);
      expect(mockProc.kill).toHaveBeenCalledTimes(1);
      // Session must NOT remain in running.
      expect(reg.listRunning().find((s) => s.id === session.id)).toBeUndefined();
      // Session must be in finished with reason already_exited.
      const finished = reg.listFinished().find((s) => s.id === session.id);
      expect(finished).toBeDefined();
      expect(finished!.completionReason).toBe("already_exited");
      expect(finished!.terminationSource).toBe("process.kill");
    });

    it("a normal kill marks the session finished with reason 'killed'", async () => {
      const mockProc = {
        kill: vi.fn(() => true),
      } as unknown as ChildProcess;
      const session = reg.register({ command: "sleep 10", process: mockProc });
      const result = await reg.kill(session.id);
      expect(result).toBe(true);
      const finished = reg.listFinished().find((s) => s.id === session.id);
      expect(finished).toBeDefined();
      expect(finished!.completionReason).toBe("killed");
    });

    it("returns false when the session has no process handle", async () => {
      const session = reg.register({ command: "sleep 10", process: null });
      expect(await reg.kill(session.id)).toBe(false);
    });

    it("returns false for a non-ESRCH kill error", async () => {
      const otherErr = Object.assign(new Error("EPERM"), { code: "EPERM" as const });
      const mockProc = {
        kill: vi.fn(() => {
          throw otherErr;
        }),
      } as unknown as ChildProcess;
      const session = reg.register({ command: "sleep 10", process: mockProc });
      expect(await reg.kill(session.id)).toBe(false);
      // Session stays in running.
      expect(reg.listRunning().find((s) => s.id === session.id)).toBeDefined();
    });
  });

  describe("pruneExpired — uses finishedAt (regression)", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("regression: a long-running task that JUST finished is NOT pruned", () => {
      // The bug: pruneExpired used startedAt, so a long task that just
      // finished was immediately pruned (startedAt old > TTL). The fix uses
      // finishedAt as the TTL anchor.
      const reg = new ProcessRegistry();
      const session = reg.register({ command: "long-running" }); // startedAt = T0

      // Advance well past the finished-session TTL (1800s) so startedAt is old.
      vi.advanceTimersByTime(2_000_000);

      // NOW the task finishes — finishedAt is recent.
      reg.markCompleted(session.id, 0);

      // pruneExpired must NOT remove it (finishedAt age < TTL).
      expect(reg.pruneExpired()).toBe(0);
      expect(reg.listFinished().find((s) => s.id === session.id)).toBeDefined();

      // Advance past the TTL measured from finishedAt.
      vi.advanceTimersByTime(1_800_000 + 1);
      expect(reg.pruneExpired()).toBe(1);
      expect(reg.listFinished().find((s) => s.id === session.id)).toBeUndefined();
    });

    it("prunes nothing when there are no finished sessions", () => {
      const reg = new ProcessRegistry();
      expect(reg.pruneExpired()).toBe(0);
    });

    it("R29 P5：完成通知未送达的过期会话豁免剪枝；markConsumed 后才可剪", () => {
      // 旧实现 pruneExpired 直接删 finished + 伴生状态：takeNotificationsForSession
      // 查不到 sessionKey → 通知滞留队列永不投递（后台结果丢失）。
      const reg = new ProcessRegistry();
      const session = reg.register({ command: "bg job", sessionKey: "S1", notifyOnComplete: true });
      reg.markCompleted(session.id, 0);
      vi.advanceTimersByTime(1_800_000 + 1); // 超过 finished TTL

      expect(reg.pruneExpired()).toBe(0); // 在途通知 → 豁免
      expect(reg.listFinished().some((s) => s.id === session.id)).toBe(true);

      // 按会话取走通知即视为已投递（审计 2026-12-24 P1-11：take 同事务 markConsumed）→ 可剪。
      // 旧实现取走不标记，finished 永久豁免、pruneExpired 永不回收。
      const taken = reg.takeNotificationsForSession("S1");
      expect(taken.some((e) => e.sessionId === session.id)).toBe(true);
      expect(reg.pruneExpired()).toBe(1);
      expect(reg.listFinished().some((s) => s.id === session.id)).toBe(false);
    });
  });

  describe("R29 P1：容量剪枝只淘汰 finished，绝不杀运行中进程（hermes _prune_if_needed 对齐）", () => {
    it("running 满 64 后注册第 65 个 → 不 kill 任何运行中进程", async () => {
      // 旧实现 pruneOldestRunning 会 fire-and-forget kill 最旧运行进程——
      // 注册新后台任务静默终止一个仍在工作的用户任务（数据丢失）。
      const reg = new ProcessRegistry();
      const killSpy = vi.spyOn(reg, "kill");
      const mk = (): ChildProcess => ({ kill: vi.fn(() => true) } as unknown as ChildProcess);
      const sessions = Array.from({ length: 64 }, (_, i) =>
        reg.register({ command: `job-${i}`, process: mk() }),
      );
      const extra = reg.register({ command: "job-64", process: mk() });

      expect(killSpy).not.toHaveBeenCalled();
      for (const s of sessions) {
        expect(reg.listRunning().some((r) => r.id === s.id)).toBe(true);
        expect(s.exited).toBe(false);
      }
      expect(reg.listRunning().some((r) => r.id === extra.id)).toBe(true);
      killSpy.mockRestore();
    });

    it("running+finished 合计达上限 → 淘汰最旧 finished（非最旧 running）", () => {
      const reg = new ProcessRegistry();
      // 60 条 finished（startedAt 递增）+ 4 条 running = 64
      const finishedIds: string[] = [];
      for (let i = 0; i < 60; i++) {
        const s = reg.register({ command: `done-${i}` });
        reg.markCompleted(s.id, 0);
        finishedIds.push(s.id);
      }
      const runningIds = Array.from({ length: 4 }, (_, i) =>
        reg.register({ command: `live-${i}` }).id,
      );

      const extra = reg.register({ command: "new-job" });
      // 最旧 finished 被淘汰，running 一个不少
      expect(reg.listFinished().some((s) => s.id === finishedIds[0])).toBe(false);
      expect(reg.listFinished().some((s) => s.id === finishedIds[1])).toBe(true);
      for (const id of runningIds) {
        expect(reg.listRunning().some((s) => s.id === id)).toBe(true);
      }
      expect(reg.listRunning().some((s) => s.id === extra.id)).toBe(true);
      expect(reg.listRunning().length + reg.listFinished().length).toBe(64);
    });

    it("finished 全部在途通知 → 允许暂时超限，不丢通知也不杀进程", () => {
      const reg = new ProcessRegistry();
      const pendingIds: string[] = [];
      for (let i = 0; i < 64; i++) {
        const s = reg.register({ command: `notify-${i}`, sessionKey: "S1", notifyOnComplete: true });
        reg.markCompleted(s.id, 0);
        pendingIds.push(s.id);
      }
      const extra = reg.register({ command: "over-cap" });
      // 全部受保护 → 超限但一条不丢
      expect(reg.listFinished().length).toBe(64);
      expect(reg.listRunning().some((s) => s.id === extra.id)).toBe(true);
      // 消费后回落：下一条注册触发剪枝
      for (const id of pendingIds) reg.markConsumed(id);
      reg.register({ command: "after-consume" });
      expect(reg.listRunning().length + reg.listFinished().length).toBeLessThanOrEqual(64);
    });
  });

  describe("killAll", () => {
    it("kills all running sessions for a sessionKey and returns the count", async () => {
      const reg = new ProcessRegistry();
      const mk = (): ChildProcess => ({ kill: vi.fn(() => true) } as unknown as ChildProcess);
      const a = reg.register({ command: "a", sessionKey: "S1", process: mk() });
      const b = reg.register({ command: "b", sessionKey: "S2", process: mk() });
      const c = reg.register({ command: "c", sessionKey: "S1", process: mk() });

      const killed = await reg.killAll("S1");
      expect(killed).toBe(2);
      expect(reg.listRunning().find((s) => s.id === a.id)).toBeUndefined();
      expect(reg.listRunning().find((s) => s.id === c.id)).toBeUndefined();
      expect(reg.listRunning().find((s) => s.id === b.id)).toBeDefined();
    });
  });

  describe("kill — 幸存者验证 fail-closed（Hermes ProcessTerminationMixin 对齐）", () => {
    let reg: ProcessRegistry;

    beforeEach(() => {
      reg = new ProcessRegistry();
    });

    it("settle 复查后仍存活 → 不写 killed 收据、会话保留在 running", async () => {
      const mockProc = { pid: 424900, kill: vi.fn(() => true) } as unknown as ChildProcess;
      const session = reg.register({ command: "sleep 10", process: mockProc });
      const result = await reg.kill(session.id, {
        gracePeriodMs: 50,
        killSettleMs: 80,
        isAlive: async () => true,
      });
      expect(result).toBe(false);
      expect(session.exited).toBe(false);
      expect(reg.listRunning().some((s) => s.id === session.id)).toBe(true);
      expect(reg.drainNotifications()).toEqual([]); // 无 killed 收据、也无完成通知
      expect(mockProc.kill).toHaveBeenCalledTimes(1);
    });

    it("injected probe 异常（不可验证）→ fail-closed 同样保留会话", async () => {
      const mockProc = { pid: 424901, kill: vi.fn(() => true) } as unknown as ChildProcess;
      const session = reg.register({ command: "sleep 10", process: mockProc });
      const result = await reg.kill(session.id, {
        gracePeriodMs: 50,
        killSettleMs: 60,
        isAlive: async () => {
          throw new Error("EPERM");
        },
      });
      expect(result).toBe(false);
      expect(reg.listRunning().some((s) => s.id === session.id)).toBe(true);
    });

    it("真实子进程树：kill 成功 → killed 收据", async () => {
      const bash = spawn("bash", ["-c", "sleep 30 & wait"], { stdio: "ignore" });
      await new Promise((r) => setTimeout(r, 150));
      const mockProc = {
        pid: bash.pid,
        kill: vi.fn(((sig: NodeJS.Signals) => bash.kill(sig)) as ChildProcess["kill"]),
      } as unknown as ChildProcess;
      const session = reg.register({ command: "bash tree", process: mockProc });

      const result = await reg.kill(session.id, { gracePeriodMs: 1000, killSettleMs: 300 });
      expect(result).toBe(true);
      const finished = reg.listFinished().find((s) => s.id === session.id);
      expect(finished).toBeDefined();
      expect(finished!.completionReason).toBe("killed");
    });
  });

  describe("wait policy 集成（wait() + poll() 观察）", () => {
    let reg: ProcessRegistry;

    beforeEach(() => {
      reg = new ProcessRegistry();
    });

    it("appendOutput 累计 totalOutputChars（Hermes 静默判定依据）", () => {
      const session = reg.register({ command: "cat" });
      reg.appendOutput(session.id, "hello");
      reg.appendOutput(session.id, " world");
      expect(session.totalOutputChars).toBe(11);
    });

    it("连续两次静默 wait 后晋升：notify_on_complete + stop note", async () => {
      const session = reg.register({ command: "sleep 60" });
      const s1 = await reg.wait(session.id, 20);
      expect(s1).not.toBeNull();
      expect(session.notifyOnComplete).toBe(false);
      const s2 = await reg.wait(session.id, 20);
      expect(s2).not.toBeNull();
      expect(session.notifyOnComplete).toBe(true);
      expect(reg.isWaitPromoted(session.id)).toBe(true);
      expect(reg.getStopNote(session.id)).toContain("主动通知");
    });

    it("期间有输出 → 基线推进、不晋升", async () => {
      const session = reg.register({ command: "long" });
      await reg.wait(session.id, 15);
      reg.appendOutput(session.id, "output-now"); // 推进基线
      const after = await reg.wait(session.id, 15);
      expect(session.notifyOnComplete).toBe(false);
      expect(after!.totalOutputChars).toBe(10);
    });

    it("等待期间退出 → forget，返回快照", async () => {
      const session = reg.register({ command: "short" });
      await reg.wait(session.id, 10);
      const p = reg.wait(session.id, 500);
      reg.markCompleted(session.id, 0, "exited", "");
      const snap = await p;
      expect(snap).not.toBeNull();
      expect(snap!.exited).toBe(true);
      expect(reg.isWaitPromoted(session.id)).toBe(false);
    });

    it("poll 的静默推进也能晋升（2 次无输出 poll）", () => {
      const session = reg.register({ command: "sleep 60" });
      reg.poll(session.id);
      expect(session.notifyOnComplete).toBe(false);
      reg.poll(session.id);
      expect(session.notifyOnComplete).toBe(true);
      expect(reg.getStopNote(session.id)).toContain("主动通知");
    });
  });

  describe("后台通知路由 + stdin", () => {
    let reg: ProcessRegistry;

    beforeEach(() => {
      reg = new ProcessRegistry();
    });

    afterEach(() => {
      reg.dispose();
    });

    it("P1-11：takeNotificationsForSession 取走后视为已消费 → finished 会话可被 prune", () => {
      // 旧实现取走事件不 markConsumed：finished 被 retainedForDelivery 永久豁免，
      // pruneExpired 永远剪不掉（进程表只增不减）。
      vi.useFakeTimers();
      try {
        const a = reg.register({ command: "a", sessionKey: "s1", notifyOnComplete: true });
        reg.markCompleted(a.id, 0);
        expect(reg.takeNotificationsForSession("s1").map((e) => e.sessionId)).toEqual([a.id]);
        vi.advanceTimersByTime(1_800_000 + 1);
        expect(reg.pruneExpired()).toBe(1);
        expect(reg.listFinished().some((x) => x.id === a.id)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("takeNotificationsForSession 只取本会话，其余保留", () => {
      const a = reg.register({ command: "a", sessionKey: "s1", notifyOnComplete: true });
      const b = reg.register({ command: "b", sessionKey: "s2", notifyOnComplete: true });
      reg.markCompleted(a.id, 0);
      reg.markCompleted(b.id, 0);

      expect(reg.takeNotificationsForSession("s1").map((e) => e.sessionId)).toEqual([a.id]);
      expect(reg.drainNotifications().map((e) => e.sessionId)).toEqual([b.id]);
    });

    it("markConsumed 清掉已排队的同会话完成通知", () => {
      const a = reg.register({ command: "a", sessionKey: "s1", notifyOnComplete: true });
      reg.markCompleted(a.id, 0);
      reg.markConsumed(a.id);
      expect(reg.drainNotifications()).toEqual([]);
    });

    it("无 stdin 管道时 write/submit/close 返回 false", () => {
      const s = reg.register({ command: "x" });
      expect(reg.writeStdin(s.id, "data")).toBe(false);
      expect(reg.submitStdin(s.id, "data")).toBe(false);
      expect(reg.closeStdin(s.id)).toBe(false);
    });
  });

  // ── 崩溃恢复（checkpoint adopt + detached kill 双校验，对标 Hermes recover_from_checkpoint）──
  describe("checkpoint adopt + detached kill", () => {
    let reg: ProcessRegistry;
    let store: ProcessCheckpointStore;
    let dir: string;

    beforeEach(() => {
      reg = new ProcessRegistry();
      dir = mkdtempSync(join(tmpdir(), "evoclaw-proc-ckpt-"));
      store = new ProcessCheckpointStore(dir);
      reg.setCheckpointStore(store);
    });

    afterEach(() => {
      reg.dispose();
      reg.setCheckpointStore(null);
      rmSync(dir, { recursive: true, force: true });
    });

    /** 写一个指定命运（pid 生死 / tick 是否相符）的 checkpoint 文件 */
    async function seedCheckpoint(entries: Array<{
      id: string; command: string; pid: number | null; hostStartTime: number | null;
      exited?: boolean; exitCode?: number | null; completionReason?: string;
    }>): Promise<void> {
      await store.save(() =>
        JSON.stringify({
          version: 1,
          savedAt: Date.now(),
          sessions: entries.map((e) => ({
            id: e.id, command: e.command, pid: e.pid,
            hostStartTime: e.hostStartTime, pidScope: "host",
            exited: e.exited ?? false, exitCode: e.exitCode ?? null,
            completionReason: e.completionReason ?? "exited",
            totalOutputChars: 0,
          })),
        }),
      );
    }

    it("adoptFromCheckpoint 无 store / 无文件 → 0，不上抛", async () => {
      const bare = new ProcessRegistry();
      expect(await bare.adoptFromCheckpoint()).toBe(0);
      bare.dispose();
      // 有 store 但 checkpoint 文件不存在
      expect(await reg.adoptFromCheckpoint()).toBe(0);
    });

    it("PID 存活 + tick 相符 → 认领为 running（detached 会话进 running 表）", async () => {
      const ticks = process.platform === "linux" ? readHostStartTime(process.pid) : null;
      await seedCheckpoint([{ id: "proc_a", command: "sleep 30", pid: process.pid, hostStartTime: ticks }]);
      reg.setPidAliveProbe(async (pid) => pid === process.pid);
      const adopted = await reg.adoptFromCheckpoint();
      expect(adopted).toBe(1);
      const s = reg.get("proc_a")!;
      expect(s.detached).toBe(true);
      expect(s.exited).toBe(false);
      expect(reg.listRunning().some((x) => x.id === "proc_a")).toBe(true);
    });

    it("PID 已死（gone）→ 记 lost 完成，进 finished 表且不出现在 running", async () => {
      await seedCheckpoint([{ id: "proc_gone", command: "x", pid: 424242, hostStartTime: null }]);
      reg.setPidAliveProbe(async () => false);
      expect(await reg.adoptFromCheckpoint()).toBe(1);
      const s = reg.get("proc_gone")!;
      expect(s.exited).toBe(true);
      expect(s.completionReason).toBe("lost");
      expect(reg.listRunning().some((x) => x.id === "proc_gone")).toBe(false);
    });

    it("PID 复用（tick 正性不符）→ adopt 即判 lost，且**绝不向陌生 PID 发信号**", async () => {
      // 真实 sleep 进程做「陌生 PID」：记录值给一个错 tick，制造正性不符。
      // 非 Linux 读不到 /proc → tick 不可证伪 → 判 running（本分支不可测，跳过断言）。
      const child = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
      await new Promise((r) => setTimeout(r, 150));
      const pid = child.pid!;
      const childTicks = readHostStartTime(pid);
      if (childTicks == null) {
        child.kill("SIGKILL");
        try { await child; } catch { /* ignore */ }
        return; // 非 Linux：双校验降级为不可证伪
      }
      await seedCheckpoint([{ id: "proc_reused", command: "x", pid, hostStartTime: childTicks + 1 }]);
      reg.setPidAliveProbe(async (p) => p === pid);
      await reg.adoptFromCheckpoint();
      // 命运判定在 adopt 入口做（比旧 restoreFromCheckpoint 的「信任原样重建」更安全）：
      // tick 正性不符 → 不认领进 running，直接记 lost（无退出码）。
      const s = reg.get("proc_reused")!;
      expect(s.exited).toBe(true);
      expect(s.completionReason).toBe("lost");
      expect(s.exitCode).toBeNull();
      expect(reg.listRunning().some((x) => x.id === "proc_reused")).toBe(false);
      // 关键安全属性：从未向陌生 PID 发信号 → sleep 仍活着
      const { pidExists } = await import("./process-tree-killer.js");
      expect(await pidExists(pid)).toBe(true);
      // 已在 finished（不在 running）→ kill 走旧契约 false（不假装杀过它）
      expect(await reg.kill("proc_reused")).toBe(false);
      child.kill("SIGKILL");
      try { await child; } catch { /* SIGKILL 退出即 settle */ }
    });

    it("detached kill：存活 + tick 相符 → 真信号（真实 sleep 进程）后 killed 收据", async () => {
      const child = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
      await new Promise((r) => setTimeout(r, 150));
      const pid = child.pid!;
      const childTicks = readHostStartTime(pid);
      await seedCheckpoint([{ id: "proc_k", command: "x", pid, hostStartTime: childTicks ?? 0 }]);
      reg.setPidAliveProbe(async (p) => p === pid);
      await reg.adoptFromCheckpoint();
      // tick 相符（或不可证伪）→ 双校验放行 → 真信号（SIGTERM→SIGKILL）终止 sleep
      const ok = await reg.kill("proc_k", { killSettleMs: 20 });
      expect(ok).toBe(true);
      const finished = reg.listFinished().find((x) => x.id === "proc_k")!;
      expect(finished.completionReason).toBe("killed");
      child.kill("SIGKILL");
      try { await child; } catch { /* 已死 → close/error 即 settle */ }
    });

    it("register 后自动写 checkpoint（attach 时）；未 attach 时为 no-op", async () => {
      const s = reg.register({ command: "sleep 5" });
      await new Promise((r) => setTimeout(r, 80)); // saveCheckpoint 是 fire-and-forget
      const loaded = store.load();
      expect(loaded).not.toBeNull();
      expect(loaded!).toContain(s.id);
      expect(loaded!).toContain("sleep 5");
      // 未 attach 的 registry：register 不产生文件
      const bare = new ProcessRegistry();
      const s2 = bare.register({ command: "sleep 5" });
      bare.markCompleted(s2.id, 0);
      await new Promise((r) => setTimeout(r, 30));
      // bare 无 store：无写入（store 里仍只有 s.id）
      expect(store.load() ?? "").not.toContain(s2.id);
      bare.dispose();
    });

    it("register 自动补 hostStartTime（Linux：存活 pid 读得到内核 tick）", () => {
      if (process.platform !== "linux") return; // 非 Linux 降级为 null，不假断言
      const s = reg.register({ command: "x", pid: process.pid });
      expect(s.hostStartTime).toBeTypeOf("number");
      expect(s.hostStartTime!).toBeGreaterThan(0);
    });

    it("serializeCheckpoint 对 command 脱敏（内联凭据不落盘）", () => {
      const s = reg.register({ command: "deploy --api-key supersecret123" });
      const json = reg.serializeCheckpoint();
      expect(json).not.toContain("supersecret123");
      expect(json).toContain("--api-key ***");
    });

    it("P2-5：serializeCheckpoint 保留 finishedAt，往返恢复后按完成时刻计龄", () => {
      // 旧实现 serializeCheckpoint 丢弃 finishedAt → restoreFromCheckpoint 回填 null
      // → pruneExpired 退到 startedAt 计龄，长任务一恢复即过期被剪，日志读取窗口丢失。
      const json = JSON.stringify({
        version: 1,
        savedAt: Date.now(),
        sessions: [{
          id: "proc_old",
          command: "long-job",
          startedAt: Date.now() - 2_000_000, // 启动于很久以前（> TTL）
          finishedAt: Date.now() - 1_000,     // 刚刚完成
          exited: true,
          exitCode: 0,
        }],
      });
      const r = new ProcessRegistry();
      try {
        expect(r.restoreFromCheckpoint(json)).toBe(1);
        // 再序列化 → 反序列化往返，finishedAt 必须仍存活
        expect(r.serializeCheckpoint()).toContain('"finishedAt"');
        expect(r.pruneExpired()).toBe(0);
        expect(r.listFinished().some((x) => x.id === "proc_old")).toBe(true);
      } finally {
        r.dispose();
      }
    });

    it("markCompleted 自动写 checkpoint（完成态落盘）", async () => {
      const s = reg.register({ command: "x" });
      reg.markCompleted(s.id, 0);
      await new Promise((r) => setTimeout(r, 80));
      expect(store.load() ?? "").toContain(s.id);
    });
  });
});

describe("R33: 管道 EPIPE 不崩溃（对齐 Hermes pm/client.py 759a620fb99）", () => {
  it("stdin 异步 error 被吞掉并记入 stopNote，writeStdin 统一返回 false", () => {
    const reg = new ProcessRegistry();
    // 用 EventEmitter 承载管道语义（write/destroyed/end 由 writeStdin 读取）
    const stdin = new EventEmitter() as EventEmitter & {
      write(data: string): boolean;
      destroyed: boolean;
      end(): void;
    };
    stdin.write = () => true;
    stdin.destroyed = false;
    stdin.end = () => {};
    const proc = { pid: 12345, stdin, stdout: null, stderr: null } as unknown as ChildProcess;
    const s = reg.register({ command: "worker", process: proc, pid: 12345 });
    // 模拟工作进程在请求写完前死亡：stdout/stdin 触发 EPIPE
    stdin.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
    expect(reg.writeStdin(s.id, "x")).toBe(false);
    expect(reg.getStopNote(s.id)).toContain("EPIPE");
    reg.dispose();
  });
});
