import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SessionManager } from "./session-manager";
import type { SessionConfig, SessionInfo, SessionTurn, SessionInsights, GlobalSessionInsights } from "./session-manager";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

function createTestConfig(): SessionConfig {
  const tmpDir = path.join(os.tmpdir(), `evoclaw-session-test-${Date.now()}`);
  return {
    sessionsDir: tmpDir,
    maxTurnsBeforeCompaction: 100,
    writeLockTimeoutMs: 5000,
    truncateAfterCompaction: true,
    maxActiveTranscriptBytes: 10 * 1024 * 1024,
  };
}

describe("SessionManager", () => {
  let sm: SessionManager;
  let config: SessionConfig;

  beforeEach(() => {
    config = createTestConfig();
    sm = new SessionManager(config);
  });

  afterEach(() => {
    // Cleanup test directories
    try {
      if (fs.existsSync(config.sessionsDir)) {
        fs.rmSync(config.sessionsDir, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup errors
    }
  });

  describe("Session Lifecycle", () => {
    it("should create a session", () => {
      const session = sm.createSession("agent-1");
      expect(session.agentId).toBe("agent-1");
      expect(session.status).toBe("active");
      expect(session.turnCount).toBe(0);
      expect(session.compactionCount).toBe(0);
      expect(session.sessionId).toMatch(/^sess_/);
    });

    it("should create session with custom ID", () => {
      const session = sm.createSession("agent-1", { sessionId: "my-custom-id" });
      expect(session.sessionId).toBe("my-custom-id");
    });

    it("拒绝 agentId 路径穿越（含未给 sessionId 形态），不在 sessionsDir 外建目录", () => {
      const outside = path.join(config.sessionsDir, "..", "pwned-agent");
      expect(() => sm.createSession("../../pwned-agent")).toThrow(/路径逃逸/);
      expect(fs.existsSync(outside)).toBe(false);
    });

    it("同一 sessionId 跨 agent 不串味：B 的回合不写进 A 的元数据", () => {
      const a = sm.createSession("agent-1", { sessionId: "shared-id" });
      const b = sm.createSession("agent-2", { sessionId: "shared-id" });
      expect(a.agentId).toBe("agent-1");
      expect(b.agentId).toBe("agent-2");

      sm.appendTurn("agent-2", "shared-id", {
        turnIndex: 0,
        role: "user",
        content: "only B",
        timestamp: new Date().toISOString(),
      });

      const metaA = sm.loadSessionMeta("agent-1", "shared-id")!;
      const metaB = sm.loadSessionMeta("agent-2", "shared-id")!;
      expect(metaA.agentId).toBe("agent-1");
      expect(metaB.agentId).toBe("agent-2");
      expect(metaA.turnCount).toBe(0);
      expect(metaB.turnCount).toBe(1);
      // 元数据写入必须落在各自 agent 的目录
      expect(fs.existsSync(path.join(config.sessionsDir, "agent-1", "shared-id", "session.json"))).toBe(true);
      expect(fs.existsSync(path.join(config.sessionsDir, "agent-2", "shared-id", "session.json"))).toBe(true);
    });

    it("should create session with predecessor", () => {
      const session = sm.createSession("agent-1", { predecessorSessionId: "old-session" });
      expect(session.predecessorSessionId).toBe("old-session");
    });

    it("should get or create session", () => {
      const s1 = sm.getOrCreateSession("agent-1", "fixed-id");
      expect(s1.sessionId).toBe("fixed-id");

      const s2 = sm.getOrCreateSession("agent-1", "fixed-id");
      expect(s2.sessionId).toBe("fixed-id");
      expect(s2).toEqual(s1);
    });

    it("should load session metadata", () => {
      const created = sm.createSession("agent-1");
      const loaded = sm.loadSessionMeta("agent-1", created.sessionId);
      expect(loaded).toBeDefined();
      expect(loaded!.agentId).toBe("agent-1");
    });

    it("should return null for unknown session", () => {
      const loaded = sm.loadSessionMeta("agent-1", "nonexistent");
      expect(loaded).toBeNull();
    });

    it("历史会话无 title 时，列表读取按首条消息补出可读标题", () => {
      const session = sm.createSession("agent-1");
      sm.appendTurn("agent-1", session.sessionId, {
        turnIndex: 0,
        role: "user",
        content: "在D:\\develop\\pyprojects\\edu-cool里有一个\"中医养生时钟.py\"文件，帮我运行看看效果",
        timestamp: new Date().toISOString(),
      });
      const meta = sm.loadSessionMeta("agent-1", session.sessionId)!;
      delete meta.title;
      delete meta.titleSource;
      sm.updateSessionMeta(meta);
      // 绕过缓存，模拟服务重启后读取历史 session.json
      const fresh = new SessionManager(config);
      const listed = fresh.listSessions("agent-1").find((s) => s.sessionId === session.sessionId)!;
      expect(listed.title).toBe("帮我运行看看效果");
      expect(listed.titleSource).toBe("derived");
    });

    it("首条用户消息落盘时派生 8–16 字可读标题", () => {
      const session = sm.createSession("agent-1");
      sm.appendTurn("agent-1", session.sessionId, {
        turnIndex: 0,
        role: "user",
        content: "在D:\\develop\\pyprojects\\edu-cool里有一个\"中医养生时钟.py\"文件，帮我运行看看效果",
        timestamp: new Date().toISOString(),
      });
      const loaded = sm.loadSessionMeta("agent-1", session.sessionId)!;
      expect(loaded.title).toBe("帮我运行看看效果");
      expect(loaded.titleSource).toBe("derived");
      sm.appendTurn("agent-1", session.sessionId, {
        turnIndex: 1,
        role: "user",
        content: "换个任务",
        timestamp: new Date().toISOString(),
      });
      expect(sm.loadSessionMeta("agent-1", session.sessionId)!.title).toBe("帮我运行看看效果");
    });

    it("should archive a session", () => {
      const session = sm.createSession("agent-1");
      sm.archiveSession("agent-1", session.sessionId, "Testing archive");

      const reloaded = sm.loadSessionMeta("agent-1", session.sessionId);
      expect(reloaded!.status).toBe("archived");
    });

    it("should delete a session", () => {
      const session = sm.createSession("agent-1");
      expect(fs.existsSync(path.join(config.sessionsDir, "agent-1", session.sessionId))).toBe(true);

      const result = sm.deleteSession("agent-1", session.sessionId);
      expect(result).toBe(true);
      expect(fs.existsSync(path.join(config.sessionsDir, "agent-1", session.sessionId))).toBe(false);
    });

    it("should return false when deleting non-existent session", () => {
      const result = sm.deleteSession("agent-1", "nonexistent");
      expect(result).toBe(false);
    });

    // ── R23H 回归：路径穿越防线 + 归档会话原地复活 ──

    it("R23H: `..` sessionId 不得逃出会话目录（删除拒绝，不误删 agent 目录）", () => {
      const victim = sm.createSession("agent-1", { sessionId: "victim" });
      const victimDir = path.join(config.sessionsDir, "agent-1", "victim");
      expect(fs.existsSync(victimDir)).toBe(true);

      // 穿越到父目录（agent-1 目录）的删除请求必须被拒
      expect(sm.deleteSession("agent-1", "..")).toBe(false);
      expect(fs.existsSync(victimDir)).toBe(true); // 受害者仍在
      // 穿越到 sessionsDir 根同样被拒
      expect(sm.deleteSession("agent-1", "../agent-1")).toBe(false);
      expect(fs.existsSync(victimDir)).toBe(true);
    });

    it("R23H: 自定义 sessionId 含 `..` 时 createSession 拒绝创建（不出界建目录）", () => {
      expect(() => sm.createSession("agent-1", { sessionId: "../escape" })).toThrow(/路径逃逸/);
      expect(fs.existsSync(path.join(config.sessionsDir, "escape"))).toBe(false);
    });

    it("R23H: archived 会话再次 getOrCreate 时原地复活（元数据链保留，不冲掉 title/turnCount）", () => {
      const session = sm.createSession("agent-1", { sessionId: "to-arch" });
      sm.appendTurn("agent-1", session.sessionId, {
        turnIndex: 0, role: "user", content: "hello", timestamp: new Date().toISOString(),
      });
      sm.archiveSession("agent-1", session.sessionId, "test");
      let meta = sm.loadSessionMeta("agent-1", session.sessionId);
      expect(meta!.status).toBe("archived");
      expect(meta!.turnCount).toBe(1);

      const revived = sm.getOrCreateSession("agent-1", session.sessionId);
      expect(revived.status).toBe("active");
      expect(revived.turnCount).toBe(1); // 计数保留（旧行为会冲回 0）
      expect(revived.predecessorSessionId).toBe(meta!.predecessorSessionId);
    });

    it("R23H: 正常 sessionId 的删除/读取路径不受影响", () => {
      const s = sm.createSession("agent-1", { sessionId: "ok" });
      sm.appendTurn("agent-1", s.sessionId, {
        turnIndex: 0, role: "user", content: "x", timestamp: new Date().toISOString(),
      });
      expect(sm.loadSessionMeta("agent-1", s.sessionId)?.turnCount).toBe(1);
      expect(sm.deleteSession("agent-1", s.sessionId)).toBe(true);
    });
  });

  describe("Transcript I/O", () => {
    it("should append and load turns", () => {
      const session = sm.createSession("agent-1");

      const turn: SessionTurn = {
        turnIndex: 0,
        role: "user",
        content: "Hello",
        timestamp: new Date().toISOString(),
      };

      sm.appendTurn("agent-1", session.sessionId, turn);

      const turns = sm.loadTranscript("agent-1", session.sessionId);
      expect(turns).toHaveLength(1);
      expect(turns[0].content).toBe("Hello");
      expect(turns[0].role).toBe("user");
    });

    it("should handle tool calls in turns", () => {
      const session = sm.createSession("agent-1");

      const turn: SessionTurn = {
        turnIndex: 0,
        role: "assistant",
        content: null,
        timestamp: new Date().toISOString(),
        toolCalls: [{
          id: "call-1",
          name: "web_search",
          arguments: { query: "test" },
        }],
      };

      sm.appendTurn("agent-1", session.sessionId, turn);

      const turns = sm.loadTranscript("agent-1", session.sessionId);
      expect(turns).toHaveLength(1);
      expect(turns[0].toolCalls).toBeDefined();
      expect(turns[0].toolCalls![0].name).toBe("web_search");
    });

    it("should update turn count on append", () => {
      const session = sm.createSession("agent-1");

      sm.appendTurn("agent-1", session.sessionId, {
        turnIndex: 0, role: "user", content: "A", timestamp: new Date().toISOString(),
      });
      sm.appendTurn("agent-1", session.sessionId, {
        turnIndex: 1, role: "assistant", content: "B", timestamp: new Date().toISOString(),
      });

      const reloaded = sm.loadSessionMeta("agent-1", session.sessionId);
      expect(reloaded!.turnCount).toBe(2);
    });

    it("should load full session with turns", () => {
      const session = sm.createSession("agent-1");

      sm.appendTurn("agent-1", session.sessionId, {
        turnIndex: 0, role: "user", content: "Q", timestamp: new Date().toISOString(),
      });

      const loaded = sm.loadSession("agent-1", session.sessionId);
      expect(loaded).toBeDefined();
      expect(loaded!.session.sessionId).toBe(session.sessionId);
      expect(loaded!.turns).toHaveLength(1);
    });

    it("should rewrite transcript", () => {
      const session = sm.createSession("agent-1");

      sm.appendTurn("agent-1", session.sessionId, {
        turnIndex: 0, role: "user", content: "Old", timestamp: new Date().toISOString(),
      });

      const newTurns: SessionTurn[] = [
        { turnIndex: 0, role: "system", content: "Summary", timestamp: new Date().toISOString() },
        { turnIndex: 1, role: "user", content: "New", timestamp: new Date().toISOString() },
      ];

      sm.rewriteTranscript("agent-1", session.sessionId, newTurns);

      const turns = sm.loadTranscript("agent-1", session.sessionId);
      expect(turns).toHaveLength(2);
      expect(turns[0].content).toBe("Summary");
    });
  });

  describe("Write Locks", () => {
    it("should acquire and release a lock", () => {
      const session = sm.createSession("agent-1");

      const lock = sm.acquireLock("agent-1", session.sessionId);
      expect(lock).toBeDefined();
      expect(lock!.sessionId).toBe(session.sessionId);
      expect(sm.isLocked(session.sessionId)).toBe(true);

      sm.releaseLock(lock!);
      expect(sm.isLocked(session.sessionId)).toBe(false);
    });

    it("should support reentrant locks", () => {
      const session = sm.createSession("agent-1");

      const lock1 = sm.acquireLock("agent-1", session.sessionId, { allowReentrant: true });
      expect(lock1).toBeDefined();

      const lock2 = sm.acquireLock("agent-1", session.sessionId, { allowReentrant: true });
      expect(lock2).toBeDefined();
      expect(lock2!.reentrant).toBe(true);

      sm.releaseLock(lock2!);
      sm.releaseLock(lock1!);
      expect(sm.isLocked(session.sessionId)).toBe(false);
    });

    it("should block non-reentrant reacquisition", () => {
      const session = sm.createSession("agent-1");

      const lock1 = sm.acquireLock("agent-1", session.sessionId);
      expect(lock1).toBeDefined();

      const lock2 = sm.acquireLock("agent-1", session.sessionId);
      expect(lock2).toBeNull(); // Not reentrant by default

      sm.releaseLock(lock1!);
    });

    it("should get lock holder PID", () => {
      const session = sm.createSession("agent-1");
      const lock = sm.acquireLock("agent-1", session.sessionId);

      const holder = sm.getLockHolder(session.sessionId);
      expect(holder).toBe(process.pid);

      sm.releaseLock(lock!);
    });
  });

  describe("Compaction Helpers", () => {
    it("should check byte guard", () => {
      const session = sm.createSession("agent-1");
      expect(sm.checkByteGuard("agent-1", session.sessionId)).toBe(false); // empty transcript
    });

    it("should mark session as compacted", () => {
      const parent = sm.createSession("agent-1", { sessionId: "parent" });
      const child = sm.createSession("agent-1", { sessionId: "child" });

      sm.markCompacted("agent-1", "parent", "child", "Compaction summary");

      const parentReloaded = sm.loadSessionMeta("agent-1", "parent");
      expect(parentReloaded!.status).toBe("compacted");
      expect(parentReloaded!.successorSessionId).toBe("child");

      const childReloaded = sm.loadSessionMeta("agent-1", "child");
      expect(childReloaded!.predecessorSessionId).toBe("parent");
    });
  });

  describe("List / Query", () => {
    it("should list sessions for an agent", () => {
      sm.createSession("agent-1", { sessionId: "sess-a" });
      sm.createSession("agent-1", { sessionId: "sess-b" });
      sm.createSession("agent-2", { sessionId: "sess-c" });

      const sessions = sm.listSessions("agent-1");
      expect(sessions).toHaveLength(2);
      expect(sessions.map((s) => s.sessionId).sort()).toEqual(["sess-a", "sess-b"]);
    });

    it("should list all agents", () => {
      sm.createSession("agent-1", { sessionId: "a" });
      sm.createSession("agent-2", { sessionId: "b" });

      const agents = sm.listAgents();
      expect(agents).toContain("agent-1");
      expect(agents).toContain("agent-2");
    });

    it("should return empty list for unknown agent", () => {
      const sessions = sm.listSessions("nonexistent");
      expect(sessions).toHaveLength(0);
    });
  });

  describe("Concurrency Safety", () => {
    it("should keep turn count consistent when appending many turns", () => {
      const session = sm.createSession("agent-1");
      for (let i = 0; i < 50; i++) {
        sm.appendTurn("agent-1", session.sessionId, {
          turnIndex: i,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `turn ${i}`,
          timestamp: new Date().toISOString(),
        });
      }

      const meta = sm.loadSessionMeta("agent-1", session.sessionId);
      const turns = sm.loadTranscript("agent-1", session.sessionId);
      expect(meta!.turnCount).toBe(50);
      expect(turns).toHaveLength(50);
    });

    it("★ 审计 Q5：同一 sessionId 跨 agent 不共享写锁（锁键 = agentId::sessionId）", () => {
      const a = sm.createSession("agent-1", { sessionId: "shared-id" });
      const b = sm.createSession("agent-2", { sessionId: "shared-id" });
      const lockA = sm.acquireLock("agent-1", "shared-id");
      expect(lockA).not.toBeNull();
      // 非重入模式下，B 的树不受 A 的锁阻塞
      const lockB = sm.acquireLock("agent-2", "shared-id");
      expect(lockB).not.toBeNull();
      // A 写锁期间 B 的 appendTurn 不丢
      sm.appendTurn("agent-2", b.sessionId, {
        turnIndex: 0, role: "user", content: "B only", timestamp: new Date().toISOString(),
      });
      expect(sm.loadTranscript("agent-2", "shared-id")).toHaveLength(1);
      expect(sm.loadTranscript("agent-1", "shared-id")).toHaveLength(0);
      sm.releaseLock(lockB!);
      sm.releaseLock(lockA!);
      void a;
    });

    it("★ 审计 Q5：锁被外部进程持有且超时 → appendTurn 抛错而不是静默丢轮次", () => {
      // 外部进程持有：直接落一个指向存活进程（本进程父级 pid 1 兜底）的锁文件
      const lockDir = path.join(config.sessionsDir, ".locks");
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(path.join(lockDir, "agent-1::busy.lock"), String(process.ppid || 1));
      const fast = new SessionManager({ ...config, writeLockTimeoutMs: 200 });
      expect(() => fast.appendTurn("agent-1", "busy", {
        turnIndex: 0, role: "user", content: "x", timestamp: new Date().toISOString(),
      })).toThrow(/write lock unavailable/);
      fs.unlinkSync(path.join(lockDir, "agent-1::busy.lock"));
      const session = sm.createSession("agent-1");
      sm.appendTurn("agent-1", session.sessionId, {
        turnIndex: 0, role: "user", content: "y", timestamp: new Date().toISOString(),
      });
      expect(sm.loadTranscript("agent-1", session.sessionId)).toHaveLength(1);
    });

    it("should not deadlock when updateSessionMeta is called inside withLock", () => {
      const session = sm.createSession("agent-1");
      const result = sm.withLock("agent-1", session.sessionId, () => {
        sm.updateSessionMeta(session);
        return "ok";
      });
      expect(result).toBe("ok");
      expect(sm.isLocked(session.sessionId)).toBe(false);
    });
  });

  describe("Insights", () => {
    it("should report per-session insights", () => {
      const session = sm.createSession("agent-1");
      sm.appendTurn("agent-1", session.sessionId, {
        turnIndex: 0, role: "user", content: "Hello world", timestamp: new Date().toISOString(),
      });

      const insights = sm.getSessionInsights("agent-1", session.sessionId);
      expect(insights).toBeDefined();
      expect(insights!.turnCount).toBe(1);
      expect(insights!.tokenEstimate).toBeGreaterThan(0);
      expect(insights!.transcriptSizeBytes).toBeGreaterThan(0);
      expect(insights!.compressionRatio).toBeGreaterThan(0);
    });

    it("should aggregate global insights", () => {
      const s1 = sm.createSession("agent-1", { sessionId: "sess-insight-1" });
      const s2 = sm.createSession("agent-2", { sessionId: "sess-insight-2" });
      sm.appendTurn("agent-1", s1.sessionId, { turnIndex: 0, role: "user", content: "Hi", timestamp: new Date().toISOString() });
      sm.appendTurn("agent-2", s2.sessionId, { turnIndex: 0, role: "user", content: "Hello", timestamp: new Date().toISOString() });

      const global = sm.getGlobalInsights();
      expect(global.totalSessions).toBe(2);
      expect(global.totalTurns).toBe(2);
      expect(global.totalTokens).toBeGreaterThan(0);
      expect(global.totalTranscriptBytes).toBeGreaterThan(0);
    });
  });
});