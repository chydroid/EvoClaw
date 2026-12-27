/**
 * SessionManager — OpenClaw-style session lifecycle management.
 *
 * Features:
 * - File-based session write locks (process-aware, catches cross-process writers)
 * - JSONL transcript persistence
 * - Session rotation / successor chaining
 * - Concurrent access protection
 * - Compaction + pruning integration
 */

import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { atomicWriteFileSync } from "@evoclaw/core";
import { redactSessionTurn } from "./transcript-redactor";
import type { ThinkingStep } from "./thinking-trace";
import { applyDerivedTitle, deriveTitle, isTitleableUserMessage } from "./session-title";
import { isSyntheticUserRow } from "./synthetic-user";
import { deleteFlatSessionTranscript } from "./session-persistence";

// ★ R29（A7）：树形 transcript 与扁平 <sid>.jsonl 共享同一 sessionsDir；
// 删除会话必须同时清两处，否则 loadSessionHistory 会复活已删历史。

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SessionConfig {
  /** Root directory for session storage */
  sessionsDir: string;
  /** Default max turns before triggering auto-compaction */
  maxTurnsBeforeCompaction?: number;
  /** Write lock acquire timeout in ms */
  writeLockTimeoutMs?: number;
  /** Whether to enable successor transcripts on compaction */
  truncateAfterCompaction?: boolean;
  /** Max active transcript bytes before triggering byte guard */
  maxActiveTranscriptBytes?: number;
}

export interface SessionLock {
  /** ★ 审计 Q5：锁归属的 agent。同一 sessionId 跨 agent 是两棵树，必须各自持锁。 */
  agentId: string;
  sessionId: string;
  lockPath: string;
  acquiredAt: number;
  processId: number;
  reentrant: boolean;
  reentrantCount: number;
}

export interface SessionInfo {
  sessionId: string;
  agentId: string;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
  status: "active" | "compacted" | "archived" | "error";
  predecessorSessionId?: string;
  successorSessionId?: string;
  compactionCount: number;
  tokenEstimate: number;
  preview?: string;
  customName?: string;
  /** 自动派生的会话标题（对标 hermes title_generator 的即时标题）。 */
  title?: string;
  /** 标题来源权威：derived < llm < user（user 手输即 customName，永不覆盖）。 */
  titleSource?: "derived" | "llm" | "user";
}

export interface SessionInsights {
  sessionId: string;
  agentId: string;
  transcriptSizeBytes: number;
  turnCount: number;
  tokenEstimate: number;
  averageTokensPerTurn: number;
  compressionRatio: number;
}

export interface GlobalSessionInsights {
  totalSessions: number;
  totalTurns: number;
  totalTokens: number;
  totalTranscriptBytes: number;
  averageCompressionRatio: number;
}

export interface SessionTurn {
  turnIndex: number;
  role: "user" | "assistant" | "tool" | "system";
  content: string | null;
  timestamp: string;
  toolCalls?: Array<{
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  }>;
  toolCallId?: string;
  toolResult?: unknown;
  metadata?: Record<string, unknown>;
  /**
   * 思考轨迹（可折叠时间线）。
   * 用户诉求（2026-10-08）：任务完成后整个思考过程要完整保留、可展开查看。
   * 此前 transcript 只存 role/content/toolCalls，思考信息**完全不落盘**，
   * 刷新或重新打开会话后无从查看。
   */
  thinkingTrace?: ThinkingStep[];
  /** 折叠态显示的一行摘要（默认 30 字） */
  thinkingSummary?: string;
}

export interface SessionLoadResult {
  session: SessionInfo;
  turns: SessionTurn[];
  predecessorId?: string;
  successorId?: string;
}

// ─── Defaults ─────────────────────────────────────────────────────────────────

const DEFAULT_CONFIG: Partial<SessionConfig> = {
  maxTurnsBeforeCompaction: 100,
  writeLockTimeoutMs: 60000,
  truncateAfterCompaction: true,
  maxActiveTranscriptBytes: 10 * 1024 * 1024, // 10 MB
};

// ─── Session Manager ──────────────────────────────────────────────────────────

export class SessionManager {
  private config: SessionConfig;
  private activeLocks = new Map<string, SessionLock>();
  /** 缓存键：agentId::sessionId（同 sessionId 跨 agent 不串味）。 */
  private static cacheKey(agentId: string, sessionId: string): string {
    return `${agentId}::${sessionId}`;
  }

  /** 会话元数据缓存。**键必须含 agentId**——同一 sessionId 可被多个 agent 使用
   *  （客户端自选 id 常见），只按 sessionId 索引会让 A 的元数据被 B 读走并
   *  写回 A 的目录（跨 agent 元数据串味 + 计数错乱）。 */
  private sessionCache = new Map<string, SessionInfo>();
  private pendingCompactions = new Set<string>();
  /** sessionCache 最大条目数。Bug 4.2 修复：原 Map 无上限，长运行进程
   *  累积大量会话会导致 OOM。LRU 淘汰：每次 set 后超限时删除最旧条目。 */
  private static readonly MAX_SESSION_CACHE_SIZE = 500;

  constructor(config: SessionConfig) {
    this.config = { ...DEFAULT_CONFIG, ...config };

    // Ensure sessions directory exists
    if (!fs.existsSync(this.config.sessionsDir)) {
      fs.mkdirSync(this.config.sessionsDir, { recursive: true });
    }
  }

  // ─── Session Lifecycle ────────────────────────────────────────────────────

  /** Create a new session */
  createSession(agentId: string, options?: {
    sessionId?: string;
    predecessorSessionId?: string;
  }): SessionInfo {
    const sessionId = options?.sessionId ?? this.generateSessionId();
    // R23H：穿越防线——agentId 与自定义 sessionId 的归一化目录必须仍在
    // sessionsDir 之内（与 JSONL 层 sessionFilePath 的 sanitize 双门同口径；
    // 防 `..` 建目录/写文件出界）。agentId **无条件**校验：它同样来自
    // 请求体（POST /api/sessions 的 agentId），只在给了 sessionId 时校验
    // 会漏掉「只传 agentId」的穿越形态。
    if (this.resolveSessionDir(agentId, sessionId) === null) {
      throw new Error(`Invalid session path: agentId="${agentId}" sessionId="${sessionId}"（路径逃逸会话目录，拒绝创建）`);
    }
    const now = new Date().toISOString();

    const session: SessionInfo = {
      sessionId,
      agentId,
      createdAt: now,
      updatedAt: now,
      turnCount: 0,
      status: "active",
      predecessorSessionId: options?.predecessorSessionId,
      compactionCount: 0,
      tokenEstimate: 0,
    };

    // Create session directory
    const agentDir = this.getAgentDir(agentId);
    // R23H：目录/meta/transcript 已存在时**不覆盖**（getOrCreateSession 对
    // 非 active 会话先原地复活再走此路——若此处写全新 session.json 会把
    // turnCount/compactionCount/predecessor/successor/title 冲掉）
    if (!fs.existsSync(agentDir)) {
      fs.mkdirSync(agentDir, { recursive: true });
    }

    const metaPath = this.getSessionMetaPath(agentId, sessionId);
    if (!fs.existsSync(metaPath)) {
      this.writeSessionMeta(session);
    }

    const transcriptPath = this.getTranscriptPath(agentId, sessionId);
    if (!fs.existsSync(transcriptPath)) {
      try {
        fs.writeFileSync(transcriptPath, "", "utf-8");
      } catch (err) {
        process.stderr.write(`[SessionManager] Failed to create empty transcript: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }

    // Cache
    this.cacheSession(agentId, sessionId, session);

    process.stdout.write(`[SessionManager] Created session ${sessionId} for agent "${agentId}"\n`);
    return session;
  }

  /** Get or create a session */
  getOrCreateSession(agentId: string, sessionId?: string): SessionInfo {
    if (sessionId) {
      const existing = this.loadSessionMeta(agentId, sessionId);
      if (existing) {
        if (existing.status !== "active") {
          // R23H：archived/compacted/error 的会话再次被写入时**原地复活**，
          // 而不是「重建全新 meta」（旧行为会把 turnCount/compactionCount/
          // predecessor/successor/title 全部冲掉——ACP unlink 归档后下一条
          // 消息即触发）。对齐「归档不删除」不变量：只翻状态位，元数据链保留。
          const reactivated: SessionInfo = { ...existing, status: "active" };
          this.updateSessionMeta(reactivated);
          return reactivated;
        }
        return existing;
      }
    }
    return this.createSession(agentId, { sessionId });
  }

  /** Load session metadata */
  loadSessionMeta(agentId: string, sessionId: string): SessionInfo | null {
    // Check cache first
    const cached = this.sessionCache.get(SessionManager.cacheKey(agentId, sessionId));
    if (cached) return cached;

    const metaPath = this.getSessionMetaPath(agentId, sessionId);
    if (!fs.existsSync(metaPath)) return null;

    try {
      const data = JSON.parse(fs.readFileSync(metaPath, "utf-8"));
      this.cacheSession(agentId, sessionId, data);
      return data as SessionInfo;
    } catch (err) {
      // 元数据损坏时记录到 stderr，避免静默吞错
      process.stderr.write("[SessionManager] loadSessionMeta corrupt: " + err + "\n");
      return null;
    }
  }

  /**
   * 将 session 写入缓存，并在超过 MAX_SESSION_CACHE_SIZE 时淘汰最旧条目。
   * Bug 4.2 修复：原 sessionCache Map 无上限，长运行进程会累积所有会话导致 OOM。
   * 利用 Map 的插入顺序实现 LRU：set 已存在的 key 会更新值但不改变顺序，
   * 因此仅在新增 key 时检查并淘汰。
   */
  private cacheSession(agentId: string, sessionId: string, session: SessionInfo): void {
    const key = SessionManager.cacheKey(agentId, sessionId);
    const wasNew = !this.sessionCache.has(key);
    this.sessionCache.set(key, session);
    if (wasNew && this.sessionCache.size > SessionManager.MAX_SESSION_CACHE_SIZE) {
      // Map 保持插入顺序，删除第一个（最旧）条目
      const oldestKey = this.sessionCache.keys().next().value;
      if (oldestKey !== undefined && oldestKey !== key) {
        this.sessionCache.delete(oldestKey);
      }
    }
  }

  /** Update session metadata under a write lock. */
  updateSessionMeta(session: SessionInfo): void {
    this.withLock(session.agentId, session.sessionId, () => {
      session.updatedAt = new Date().toISOString();
      this.writeSessionMeta(session);
      this.cacheSession(session.agentId, session.sessionId, session);
    });
  }

  /**
   * updateSessionMeta 的异步版本：使用 withLockAsync 获取锁，
   * 等待期间不阻塞事件循环。HTTP handler 应优先使用此版本。
   */
  async updateSessionMetaAsync(session: SessionInfo): Promise<void> {
    await this.withLockAsync(session.agentId, session.sessionId, () => {
      session.updatedAt = new Date().toISOString();
      this.writeSessionMeta(session);
      this.cacheSession(session.agentId, session.sessionId, session);
    });
  }

  /** Archive a session */
  archiveSession(agentId: string, sessionId: string, reason: string): void {
    const session = this.loadSessionMeta(agentId, sessionId);
    if (!session) return;

    session.status = "archived";
    this.updateSessionMeta(session);
    process.stdout.write(`[SessionManager] Archived session ${sessionId}: ${reason}\n`);
  }

  /** Delete a session completely */
  deleteSession(agentId: string, sessionId: string): boolean {
    // 使用 withLock 确保删除操作与其他并发操作互斥，
    // 防止删除正在写入的会话文件导致状态不一致。
    const result = this.withLock(agentId, sessionId, () => {
      try {
        // R23H：穿越防线——归一化后必须仍在 sessionsDir 之内（防 `..` 递归删全库）
        const sessionDir = this.resolveSessionDir(agentId, sessionId);
        if (!sessionDir) {
          process.stderr.write(`[SessionManager] Refusing to delete session "${sessionId}": path escapes sessions dir\n`);
          return false;
        }
        if (!fs.existsSync(sessionDir)) {
          process.stderr.write(`[SessionManager] Session ${sessionId} not found for deletion\n`);
          return false;
        }

        // Remove session directory recursively
        this.rmdirRecursive(sessionDir);
        deleteFlatSessionTranscript(this.config.sessionsDir, sessionId);

        // Remove from cache
        this.sessionCache.delete(SessionManager.cacheKey(agentId, sessionId));

        process.stdout.write(`[SessionManager] Deleted session ${sessionId} for agent "${agentId}"\n`);
        return true;
      } catch (err) {
        process.stderr.write(`[SessionManager] Failed to delete session ${sessionId}:` + " " + err + "\n");
        return false;
      }
    });

    // withLock 返回 null 表示获取锁失败，此时不应继续删除
    if (result === null) {
      process.stderr.write(`[SessionManager] Could not acquire lock to delete session ${sessionId}\n`);
      return false;
    }

    // Bug 4.1 修复：原代码在此处重复检查并删除锁文件，但 releaseLock 已删除锁文件。
    // 两步操作之间存在 TOCTOU 竞态：另一进程可能在 releaseLock 删除锁文件后、
    // 此处 existsSync 检查前重新创建锁文件（acquire 同 sessionId 的锁），
    // 此处的 unlinkSync 会误删另一进程刚创建的锁文件。
    // 修复：信任 releaseLock 已正确清理，不再重复检查/删除锁文件。
    return result;
  }

  /**
   * deleteSession 的异步版本：使用 withLockAsync 获取锁，
   * 等待期间不阻塞事件循环。HTTP handler 应优先使用此版本。
   */
  async deleteSessionAsync(agentId: string, sessionId: string): Promise<boolean> {
    const result = await this.withLockAsync(agentId, sessionId, () => {
      try {
        // R23H：穿越防线（与同步版 deleteSession 同门）
        const sessionDir = this.resolveSessionDir(agentId, sessionId);
        if (!sessionDir) {
          process.stderr.write(`[SessionManager] Refusing to delete session "${sessionId}": path escapes sessions dir\n`);
          return false;
        }
        if (!fs.existsSync(sessionDir)) {
          process.stderr.write(`[SessionManager] Session ${sessionId} not found for deletion\n`);
          return false;
        }

        this.rmdirRecursive(sessionDir);
        deleteFlatSessionTranscript(this.config.sessionsDir, sessionId);
        this.sessionCache.delete(SessionManager.cacheKey(agentId, sessionId));

        process.stdout.write(`[SessionManager] Deleted session ${sessionId} for agent "${agentId}"\n`);
        return true;
      } catch (err) {
        process.stderr.write(`[SessionManager] Failed to delete session ${sessionId}:` + " " + err + "\n");
        return false;
      }
    });

    if (result === null) {
      process.stderr.write(`[SessionManager] Could not acquire lock to delete session ${sessionId}\n`);
      return false;
    }

    // Bug 4.1 修复：不再重复检查/删除锁文件（releaseLock 已处理），
    // 避免与并发 acquireLock 产生 TOCTOU 竞态导致误删他人锁文件。
    return result;
  }

  private rmdirRecursive(dir: string): void {
    if (!fs.existsSync(dir)) return;

    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        this.rmdirRecursive(fullPath);
      } else {
        fs.unlinkSync(fullPath);
      }
    }
    fs.rmdirSync(dir);
  }

  // ─── Transcript I/O ───────────────────────────────────────────────────────

  /**
   * 近期已写入的 assistant turn 指纹（sessionId → {key, ts}）。
   * 仅用于抑制同一轮内的重复/包含式写入，不做持久化，进程重启即失效。
   */
  private recentTurnKeys = new Map<string, { key: string; ts: number }>();

  /** 同一轮（10 秒）内，内容指纹相同或新内容被已写内容完整包含 → 视为重复 */
  private isDuplicateRecentTurn(agentId: string, sessionId: string, turn: SessionTurn): boolean {
    if (turn.role !== "assistant") return false;
    const content = typeof turn.content === "string" ? turn.content.trim() : "";
    if (content.length < 40) return false;
    const prior = this.recentTurnKeys.get(`${agentId}::${sessionId}`);
    if (!prior) return false;
    if (Date.now() - prior.ts > 10_000) return false;
    if (content === prior.key) return true;
    // 新内容只是已写内容的一部分（汇总里嵌套了子任务原文）→ 也判为重复
    if (prior.key.includes(content)) return true;
    return false;
  }

  private rememberRecentTurn(agentId: string, sessionId: string, turn: SessionTurn): void {
    if (turn.role !== "assistant") return;
    const content = typeof turn.content === "string" ? turn.content.trim() : "";
    if (!content) return;
    this.recentTurnKeys.set(`${agentId}::${sessionId}`, { key: content, ts: Date.now() });
    // 防止无限增长
    if (this.recentTurnKeys.size > 500) this.recentTurnKeys.clear();
  }

  /** Load all turns from a session transcript */
  loadTranscript(agentId: string, sessionId: string): SessionTurn[] {
    const transcriptPath = this.getTranscriptPath(agentId, sessionId);
    if (!fs.existsSync(transcriptPath)) return [];

    const turns: SessionTurn[] = [];
    const content = fs.readFileSync(transcriptPath, "utf-8");
    const lines = content.split("\n").filter((l) => l.trim());

    for (const line of lines) {
      try {
        turns.push(JSON.parse(line) as SessionTurn);
      } catch {
        // Skip malformed lines
      }
    }

    return turns;
  }

  /** Append a turn to the transcript with automatic write-lock protection. */
  appendTurn(agentId: string, sessionId: string, turn: SessionTurn): void {
    const done = this.withLock(agentId, sessionId, () => {
      // ── 短时窗重复写入保护 ──
      // 事故：一条用户消息被拆成 2 个子任务时，每个子任务各自持久化了一条
      // assistant turn，随后外层汇总又把这两段完整内容再写一遍，
      // 同一轮在 transcript 里留下 3 条 assistant 消息（内容高度重复）。
      if (this.isDuplicateRecentTurn(agentId, sessionId, turn)) return;

      const transcriptPath = this.getTranscriptPath(agentId, sessionId);
      // 安全：落盘前脱敏，防止授权码/密码/token 明文写入 transcript。
      // 真实事故：用户提供的 163 授权码曾以明文出现在 transcript 与工具参数中。
      const line = JSON.stringify(redactSessionTurn(turn)) + "\n";
      fs.appendFileSync(transcriptPath, line, "utf-8");
      this.rememberRecentTurn(agentId, sessionId, turn);

      // Update session metadata
      const session = this.loadSessionMeta(agentId, sessionId);
      if (session) {
        session.turnCount++;
        session.tokenEstimate += this.estimateTurnTokens(turn);
        // 自动派生会话标题（对标 hermes title_generator）：首条可 title 的用户消息，
        // provenance derived < llm < user；用户手输 customName 永不覆盖。
        // applyDerivedTitle 自身保证：已有 title/customName 时返回 null，不会覆写。
        if (turn.role === "user" && typeof turn.content === "string" && !session.title) {
          const derivedTitle = applyDerivedTitle(session, turn.content);
          if (derivedTitle) {
            session.title = derivedTitle.title;
            session.titleSource = derivedTitle.titleSource;
          }
        }
        this.updateSessionMeta(session);
      }
      return true;
    });
    // ★ 审计 Q5：拿不到锁时 withLock 返回 null，此前 appendTurn 静默返回——这一轮
    // 问答在 transcript 里永久缺失且无人知晓。抛错让调用方（均已 try/catch）记账。
    if (!done) {
      throw new Error(`[SessionManager] appendTurn skipped: write lock unavailable for session "${sessionId}" (agent "${agentId}")`);
    }
  }

  /** Load full session (metadata + turns) */
  loadSession(agentId: string, sessionId: string): SessionLoadResult | null {
    return this.withLock(agentId, sessionId, () => {
      const session = this.loadSessionMeta(agentId, sessionId);
      if (!session) return null;

      const turns = this.loadTranscript(agentId, sessionId);

      return {
        session,
        turns,
        predecessorId: session.predecessorSessionId,
        successorId: session.successorSessionId,
      };
    }) ?? null;
  }

  /** Rewrite the entire transcript (used by compaction) with write-lock protection. */
  rewriteTranscript(agentId: string, sessionId: string, turns: SessionTurn[]): void {
    this.withLock(agentId, sessionId, () => {
      const transcriptPath = this.getTranscriptPath(agentId, sessionId);
      const lines = turns.map((t) => JSON.stringify(t) + "\n").join("");
      atomicWriteFileSync(transcriptPath, lines, { encoding: "utf-8" });

      // Update metadata
      const session = this.loadSessionMeta(agentId, sessionId);
      if (session) {
        session.turnCount = turns.length;
        session.tokenEstimate = turns.reduce((sum, t) => sum + this.estimateTurnTokens(t), 0);
        this.updateSessionMeta(session);
      }
    });
  }

  // ─── Write Locks ──────────────────────────────────────────────────────────

  /**
   * Acquire a write lock for a session. The lock is file-based and process-aware,
   * so it catches writers from other processes.
   */
  acquireLock(agentId: string, sessionId: string, options?: {
    allowReentrant?: boolean;
    timeoutMs?: number;
  }): SessionLock | null {
    const timeoutMs = options?.timeoutMs ?? this.config.writeLockTimeoutMs ?? 60000;
    const allowReentrant = options?.allowReentrant ?? false;
    const lockKey = this.lockKey(agentId, sessionId);

    // Check if already held by this process
    const existing = this.activeLocks.get(lockKey);
    if (existing) {
      if (allowReentrant) {
        existing.reentrant = true;
        existing.reentrantCount++;
        return existing;
      }
      return null; // Non-reentrant by default
    }

    const lockDir = this.getLockDir();
    if (!fs.existsSync(lockDir)) {
      fs.mkdirSync(lockDir, { recursive: true });
    }

    // R23H：锁文件名与 JSONL 层 sessionFilePath 同 sanitize 纪律（sessionId 里的
    // `..`/`/` 此前可让锁文件逃出 .locks 目录）——锁是并发护栏，撞名合并可接受
    const lockPath = path.join(lockDir, `${lockKey}.lock`);
    const pid = process.pid;
    const startedAt = Date.now();

    while (Date.now() - startedAt < timeoutMs) {
      try {
        // Try to create lock file directly (atomic operation with wx flag)
        try {
          fs.writeFileSync(lockPath, String(pid), { flag: "wx" });
          const lock: SessionLock = {
            agentId,
            sessionId,
            lockPath,
            acquiredAt: Date.now(),
            processId: pid,
            reentrant: false,
            reentrantCount: 1,
          };
          this.activeLocks.set(lockKey, lock);
          return lock;
        } catch (writeErr: any) {
          if (writeErr.code !== "EEXIST") throw writeErr;
          // Lock file already exists, check for stale lock below
        }

        // Check for stale lock (process no longer exists)
        try {
          const lockPid = parseInt(fs.readFileSync(lockPath, "utf-8"), 10);
          // parseInt 返回 NaN 时（lock 文件损坏/篡改），视为 stale 让重试流程接管
          if (!Number.isFinite(lockPid) || !this.isProcessAlive(lockPid)) {
            // Stale lock — 原子地 rename 到唯一临时名后删除，避免 TOCTOU 竞态。
            // 两个进程可能同时判断 lock 为 stale，rename 是原子的，
            // 只有一个会成功，另一个会因 ENOENT 失败（被 catch 后 continue）。
            const staleTmp = `${lockPath}.${process.pid}.${Date.now()}.stale`;
            try {
              fs.renameSync(lockPath, staleTmp);
              try { fs.unlinkSync(staleTmp); } catch { /* ignore */ }
            } catch (renameErr: unknown) {
              const code = (renameErr as NodeJS.ErrnoException)?.code;
              if (code === "ENOENT") {
                // 另一个进程已经处理了 stale lock，直接重试创建
              } else {
                throw renameErr;
              }
            }
            continue;
          }
        } catch {
          // If we can't read the lock file, just remove it
          try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
          continue;
        }

        // Wait and retry
        const waitMs = Math.min(100, timeoutMs - (Date.now() - startedAt));
        this.sleepSync(waitMs);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("EEXIST") && !msg.includes("ENOENT")) {
          process.stderr.write(`[SessionManager] Lock error for ${sessionId}:` + " " + err + "\n");
        }
      }
    }

    process.stderr.write(`[SessionManager] Failed to acquire lock for ${sessionId} after ${timeoutMs}ms\n`);
    return null;
  }

  /**
   * acquireLock 的异步版本：用 await this.sleepAsync 替代同步 sleepSync，
   * 等待期间不阻塞事件循环。新代码应优先使用此版本（配合 withLockAsync）。
   * 保留同步 acquireLock 仅为不破坏既有同步调用方（见下方 sleepSync 的 TODO）。
   */
  async acquireLockAsync(agentId: string, sessionId: string, options?: {
    allowReentrant?: boolean;
    timeoutMs?: number;
  }): Promise<SessionLock | null> {
    const timeoutMs = options?.timeoutMs ?? this.config.writeLockTimeoutMs ?? 60000;
    const allowReentrant = options?.allowReentrant ?? false;
    const lockKey = this.lockKey(agentId, sessionId);

    // Check if already held by this process
    const existing = this.activeLocks.get(lockKey);
    if (existing) {
      if (allowReentrant) {
        existing.reentrant = true;
        existing.reentrantCount++;
        return existing;
      }
      return null; // Non-reentrant by default
    }

    const lockDir = this.getLockDir();
    if (!fs.existsSync(lockDir)) {
      fs.mkdirSync(lockDir, { recursive: true });
    }

    // R23H：锁文件名与 JSONL 层 sessionFilePath 同 sanitize 纪律（sessionId 里的
    // `..`/`/` 此前可让锁文件逃出 .locks 目录）——锁是并发护栏，撞名合并可接受
    const lockPath = path.join(lockDir, `${lockKey}.lock`);
    const pid = process.pid;
    const startedAt = Date.now();

    while (Date.now() - startedAt < timeoutMs) {
      try {
        // Try to create lock file directly (atomic operation with wx flag)
        try {
          fs.writeFileSync(lockPath, String(pid), { flag: "wx" });
          const lock: SessionLock = {
            agentId,
            sessionId,
            lockPath,
            acquiredAt: Date.now(),
            processId: pid,
            reentrant: false,
            reentrantCount: 1,
          };
          this.activeLocks.set(lockKey, lock);
          return lock;
        } catch (writeErr: any) {
          if (writeErr.code !== "EEXIST") throw writeErr;
          // Lock file already exists, check for stale lock below
        }

        // Check for stale lock (process no longer exists)
        try {
          const lockPid = parseInt(fs.readFileSync(lockPath, "utf-8"), 10);
          // parseInt 返回 NaN 时（lock 文件损坏/篡改），视为 stale 让重试流程接管
          if (!Number.isFinite(lockPid) || !this.isProcessAlive(lockPid)) {
            // Stale lock — 原子地 rename 到唯一临时名后删除，避免 TOCTOU 竞态。
            const staleTmp = `${lockPath}.${process.pid}.${Date.now()}.stale`;
            try {
              fs.renameSync(lockPath, staleTmp);
              try { fs.unlinkSync(staleTmp); } catch { /* ignore */ }
            } catch (renameErr: unknown) {
              const code = (renameErr as NodeJS.ErrnoException)?.code;
              if (code === "ENOENT") {
                // 另一个进程已经处理了 stale lock，直接重试创建
              } else {
                throw renameErr;
              }
            }
            continue;
          }
        } catch {
          // If we can't read the lock file, just remove it
          try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
          continue;
        }

        // Wait and retry — 异步等待，不阻塞事件循环
        const waitMs = Math.min(100, timeoutMs - (Date.now() - startedAt));
        await this.sleepAsync(waitMs);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("EEXIST") && !msg.includes("ENOENT")) {
          process.stderr.write(`[SessionManager] Lock error for ${sessionId}:` + " " + err + "\n");
        }
      }
    }

    process.stderr.write(`[SessionManager] Failed to acquire lock for ${sessionId} after ${timeoutMs}ms\n`);
    return null;
  }

  /** Release a write lock. Reentrant locks must be released as many times as they were acquired. */
  releaseLock(lock: SessionLock): void {
    lock.reentrantCount--;
    const lockKey = this.lockKey(lock.agentId, lock.sessionId);
    if (lock.reentrantCount > 0) {
      this.activeLocks.set(lockKey, lock);
      return;
    }

    this.activeLocks.delete(lockKey);
    try {
      if (fs.existsSync(lock.lockPath)) {
        fs.unlinkSync(lock.lockPath);
      }
    } catch (err) {
      process.stderr.write(`[SessionManager] Failed to release lock for ${lock.sessionId}:` + " " + err + "\n");
    }
  }

  /** Execute a function while holding the session write lock. Reentrant-safe. */
  withLock<T>(agentId: string, sessionId: string, fn: () => T): T | null {
    const lock = this.acquireLock(agentId, sessionId, { allowReentrant: true });
    if (!lock) {
      process.stderr.write(`[SessionManager] Could not acquire lock for ${sessionId}\n`);
      return null;
    }
    try {
      return fn();
    } finally {
      this.releaseLock(lock);
    }
  }

  /**
   * withLock 的异步版本：通过 acquireLockAsync 获取锁（等待期间不阻塞事件循环），
   * 并支持返回 Promise 的回调。新代码应优先使用此版本以避免 sleepSync 阻塞。
   */
  async withLockAsync<T>(agentId: string, sessionId: string, fn: () => T | Promise<T>): Promise<T | null> {
    const lock = await this.acquireLockAsync(agentId, sessionId, { allowReentrant: true });
    if (!lock) {
      process.stderr.write(`[SessionManager] Could not acquire lock for ${sessionId}\n`);
      return null;
    }
    try {
      return await fn();
    } finally {
      this.releaseLock(lock);
    }
  }

  /**
   * 锁键/锁文件名：agentId::sessionId。
   *
   * ★ 审计 Q5（2026-12-24）：此前只用 sessionId——SessionManager 明确支持
   * 「同一 sessionId 跨 agent 不串味」（各自 sessions/<agentId>/<sessionId>），
   * 但锁却把两棵树合并成一把：A 写锁期间 B 的 appendTurn 直接拿锁失败、
   * 被 withLock 静默吞掉（turn 丢失）。锁必须与落盘树一一对应。
   */
  private lockKey(agentId: string, sessionId: string): string {
    const sanitize = (v: string): string => v.replace(/[^a-zA-Z0-9_-]/g, "_") || "empty";
    return `${sanitize(agentId)}::${sanitize(sessionId)}`;
  }

  /** Check if a session is currently locked */
  isLocked(sessionId: string, agentId?: string): boolean {
    if (agentId !== undefined) return this.activeLocks.has(this.lockKey(agentId, sessionId));
    // 未给 agentId：任一 agent 持有即视为锁定（旧签名兼容）
    for (const lock of this.activeLocks.values()) {
      if (lock.sessionId === sessionId) return true;
    }
    return false;
  }

  /** Get the lock holder PID (if any) */
  getLockHolder(sessionId: string, agentId?: string): number | null {
    if (agentId !== undefined) {
      const lock = this.activeLocks.get(this.lockKey(agentId, sessionId));
      if (lock) return lock.processId;
    } else {
      for (const lock of this.activeLocks.values()) {
        if (lock.sessionId === sessionId) return lock.processId;
      }
    }
    agentId ??= "default";

    const lockPath = path.join(this.getLockDir(), `${this.lockKey(agentId, sessionId)}.lock`);
    if (!fs.existsSync(lockPath)) return null;

    try {
      const pid = parseInt(fs.readFileSync(lockPath, "utf-8"), 10);
      // parseInt 对损坏/篡改的 lock 文件返回 NaN，应视为无 holder（与文件不存在等价）
      return Number.isFinite(pid) ? pid : null;
    } catch {
      return null;
    }
  }

  // ─── Compaction Helpers ────────────────────────────────────────────────────

  /** Check if the session transcript exceeds the byte guard limit */
  checkByteGuard(agentId: string, sessionId: string): boolean {
    if (!this.config.maxActiveTranscriptBytes) return false;
    if (!this.config.truncateAfterCompaction) return false;

    const transcriptPath = this.getTranscriptPath(agentId, sessionId);
    if (!fs.existsSync(transcriptPath)) return false;

    const stats = fs.statSync(transcriptPath);
    return stats.size > this.config.maxActiveTranscriptBytes;
  }

  /** Mark a session as compacted and create successor link */
  markCompacted(
    agentId: string,
    parentSessionId: string,
    successorSessionId: string,
    compactionSummary: string,
  ): void {
    const parent = this.loadSessionMeta(agentId, parentSessionId);
    if (parent) {
      parent.status = "compacted";
      parent.successorSessionId = successorSessionId;
      parent.compactionCount++;
      this.updateSessionMeta(parent);
    }

    // Mark the successor's predecessor
    const successor = this.loadSessionMeta(agentId, successorSessionId);
    if (successor) {
      successor.predecessorSessionId = parentSessionId;
      this.updateSessionMeta(successor);
    }

    process.stdout.write(`[SessionManager] Compaction chain: ${parentSessionId} -> ${successorSessionId}\n`);
  }

  // ─── List / Query ──────────────────────────────────────────────────────────

  /** List all sessions for an agent */
  listSessions(agentId: string): SessionInfo[] {
    const agentDir = this.getAgentDir(agentId);
    if (!fs.existsSync(agentDir)) return [];

    const sessions: SessionInfo[] = [];
    const entries = fs.readdirSync(agentDir, { withFileTypes: true });

    for (const entry of entries) {
      if (entry.isDirectory()) {
        const session = this.loadSessionMeta(agentId, entry.name);
        if (session) {
          // Get the first message preview
          const preview = this.getFirstMessagePreview(agentId, entry.name);
          if (preview) {
            session.preview = preview;
          }
          // 兼容历史会话：标题机制上线前创建的会话没有 title 字段；
          // 列表读取时按同一派生规则补出可读标题，但仍尊重 customName/llm 标题。
          if (!session.title && !session.customName) {
            // preview 已被截到 23 字，不能当派生输入（会在句中硬切）；
            // 从 transcript 取完整首条用户消息，走和实时落盘同一条规则。
            const firstUser = this.loadTranscript(agentId, entry.name)
              .find((t) => t.role === "user" && typeof t.content === "string" && isTitleableUserMessage(t.content!));
            const derived = firstUser?.content ? deriveTitle(firstUser.content) : null;
            if (derived) {
              session.title = derived;
              session.titleSource = "derived";
            }
          }
          sessions.push(session);
        }
      }
    }

    return sessions.sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );
  }

  /** Get the first user message preview (first 23 chars by word count) */
  private getFirstMessagePreview(agentId: string, sessionId: string): string | null {
    const turns = this.loadTranscript(agentId, sessionId);
    if (turns.length === 0) return null;

    // Find the first user message（R45：跳过运行时合成行，如 "Cronjob Response: ..."，
    // 对标 hermes timeline 的 _PLAIN_ELIGIBLE_SQL 过滤——否则会话列表显示空白/机器提示预览）
    const firstUserTurn = turns.find(
      (t) => t.role === "user" && t.content && !isSyntheticUserRow(t.content),
    );
    let content: string;
    
    if (firstUserTurn && firstUserTurn.content) {
      content = String(firstUserTurn.content).trim();
    } else {
      // Fallback to first message if no user message
      const firstTurn = turns.find((t) => t.content);
      if (!firstTurn || !firstTurn.content) return null;
      content = String(firstTurn.content).trim();
    }

    // Skip if content is too long (likely a web scrape)
    if (content.length > 5000) return null;

    // Normalize whitespace: collapse multiple spaces to one, trim
    const cleanContent = content.replace(/\s+/g, " ").trim();
    
    // Check if content looks valid (at least some Chinese or English characters)
    if (!/[\u4e00-\u9fa5a-zA-Z]/.test(cleanContent) || cleanContent.length === 0) {
      return null;
    }

    // Simple implementation: return first 23 characters directly
    if (cleanContent.length <= 23) {
      return cleanContent;
    }
    return cleanContent.substring(0, 23) + "...";
  }

  /** Calculate preview length based on word count rules */
  private calculatePreviewLength(content: string, targetWordCount: number): number {
    let wordCount = 0;
    let charIndex = 0;
    let englishBuffer = 0;
    
    while (charIndex < content.length && wordCount < targetWordCount) {
      const char = content[charIndex];
      
      if (/[\u4e00-\u9fa5]/.test(char)) {
        // Chinese character = 1 word
        wordCount++;
        charIndex++;
      } else if (/[a-zA-Z]/.test(char)) {
        // English letter - 2 letters = 1 word
        englishBuffer++;
        charIndex++;
        if (englishBuffer >= 2) {
          wordCount++;
          englishBuffer = 0;
        }
      } else {
        // Other characters (numbers, symbols) - count as part of word but not as word boundary
        charIndex++;
      }
    }
    
    // If we have remaining English letters, count them as a word
    if (englishBuffer > 0 && wordCount < targetWordCount) {
      wordCount++;
    }
    
    return charIndex;
  }

  /** List all agent directories */
  listAgents(): string[] {
    if (!fs.existsSync(this.config.sessionsDir)) return [];

    const entries = fs.readdirSync(this.config.sessionsDir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  }

  // ─── Insights ─────────────────────────────────────────────────────────────

  /** Get storage and compression insights for a single session. */
  getSessionInsights(agentId: string, sessionId: string): SessionInsights | null {
    const session = this.loadSessionMeta(agentId, sessionId);
    if (!session) return null;

    const transcriptPath = this.getTranscriptPath(agentId, sessionId);
    let transcriptSizeBytes = 0;
    if (fs.existsSync(transcriptPath)) {
      transcriptSizeBytes = fs.statSync(transcriptPath).size;
    }

    const turnCount = session.turnCount;
    const tokenEstimate = session.tokenEstimate;
    const averageTokensPerTurn = turnCount > 0 ? tokenEstimate / turnCount : 0;
    // Approximate bytes per token for a JSONL file; ratio > 1 means we store less
    // bytes than raw token count (compressed/efficient), ratio < 1 means verbose.
    const compressionRatio = tokenEstimate > 0 && transcriptSizeBytes > 0
      ? tokenEstimate / (transcriptSizeBytes / 4)
      : 0;

    return {
      sessionId,
      agentId,
      transcriptSizeBytes,
      turnCount,
      tokenEstimate,
      averageTokensPerTurn,
      compressionRatio,
    };
  }

  /** Aggregate insights across all agents and sessions. */
  getGlobalInsights(): GlobalSessionInsights {
    const agents = this.listAgents();
    let totalSessions = 0;
    let totalTurns = 0;
    let totalTokens = 0;
    let totalTranscriptBytes = 0;

    for (const agentId of agents) {
      for (const session of this.listSessions(agentId)) {
        totalSessions++;
        totalTurns += session.turnCount;
        totalTokens += session.tokenEstimate;
        const insights = this.getSessionInsights(agentId, session.sessionId);
        if (insights) {
          totalTranscriptBytes += insights.transcriptSizeBytes;
        }
      }
    }

    const averageCompressionRatio = totalTokens > 0 && totalTranscriptBytes > 0
      ? totalTokens / (totalTranscriptBytes / 4)
      : 0;

    return {
      totalSessions,
      totalTurns,
      totalTokens,
      totalTranscriptBytes,
      averageCompressionRatio,
    };
  }

  // ─── Internal Helpers ─────────────────────────────────────────────────────

  /**
   * 会话目录解析（R23H 治本：路径穿越防线）。
   * agentId/sessionId 任一含 `..` 或绝对路径形态时，join 后可能逃出
   * sessionsDir（如 `DELETE /api/sessions/default/..` → sessionDir 落回
   * data/sessions 本身 → rmdirRecursive 递归删掉**全部** agent 目录）。
   * 与 JSONL 层 `sessionFilePath` 的 sanitize+startsWith 双门同口径：
   * 归一化后必须仍在 sessionsDir 之内，否则拒绝。
   */
  private resolveSessionDir(agentId: string, sessionId: string): string | null {
    if (!agentId || !sessionId) return null;
    const root = path.resolve(this.config.sessionsDir);
    const agentDir = path.resolve(root, agentId);
    const resolved = path.resolve(agentDir, sessionId);
    // agentId 不得逃出 root 本身（`..` 形式 → agentDir 落在 root 之外/即 root）
    if (agentDir === root || !agentDir.startsWith(root + path.sep)) return null;
    // 会话目录必须**严格**位于 agentDir 之内：`..`/`../agent-1` 等归一化到
    // 父目录的形态（agentDir 或 root）全部拒绝——那会被 rmdirRecursive 递归
    // 删掉整个 agent 树/全库（本防线要治的正是此形态）
    if (!resolved.startsWith(agentDir + path.sep)) return null;
    return resolved;
  }

  private getAgentDir(agentId: string): string {
    return path.join(this.config.sessionsDir, agentId);
  }

  private getTranscriptPath(agentId: string, sessionId: string): string {
    return path.join(this.getAgentDir(agentId), sessionId, "transcript.jsonl");
  }

  private getSessionMetaPath(agentId: string, sessionId: string): string {
    return path.join(this.getAgentDir(agentId), sessionId, "session.json");
  }

  private getLockDir(): string {
    return path.join(this.config.sessionsDir, ".locks");
  }

  private writeSessionMeta(session: SessionInfo): void {
    const dir = path.join(this.getAgentDir(session.agentId), session.sessionId);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const metaPath = path.join(dir, "session.json");
    atomicWriteFileSync(metaPath, JSON.stringify(session, null, 2));
  }

  private generateSessionId(): string {
    const timestamp = Date.now().toString(36);
    const random = crypto.randomBytes(4).toString("hex");
    return `sess_${timestamp}_${random}`;
  }

  private estimateTurnTokens(turn: SessionTurn): number {
    const content = turn.content ?? "";
    // CJK characters use ~1.5 tokens each, other characters ~4 chars per token
    const cjkChars = (content.match(/[\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/g) || []).length;
    const otherChars = content.length - cjkChars;
    const toolCallTokens = Math.ceil(JSON.stringify(turn.toolCalls ?? {}).length / 4);
    return Math.ceil(cjkChars * 1.5 + otherChars / 4) + toolCallTokens;
  }

  private isProcessAlive(pid: number): boolean {
    try {
      // On Windows, process.kill with 0 just checks existence
      process.kill(pid, 0);
      return true;
    } catch (err: unknown) {
      // ESRCH: 进程不存在；EPERM: 进程存在但无权限（Windows 上对提权进程常见）。
      // 仅 ESRCH 才认为进程已死，EPERM 视为存活，避免误删活跃会话锁。
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EPERM") return true;
      return false;
    }
  }

  /**
   * 异步睡眠，不阻塞事件循环。优先在 async 调用方使用。
   * 注意：acquireLock/withLock 为同步签名，无法 await，仍需使用 sleepSync。
   */
  private sleepAsync(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
    });
  }

  /**
   * 同步睡眠，会阻塞 Node.js 主线程（仅用于无法 await 的同步锁等待路径）。
   * 缓解：单次等待上限已限制为 100ms（见 acquireLock / acquireLockAsync 中的
   * `Math.min(100, ...)` 轮询），避免长时冻结事件循环。
   *
   * NOTE(已知限制，非阻塞级)：withLock / acquireLock 为同步签名，调用方分布在
   * agent / gateway / memory 多个包；全量改为 async 影响面大，暂缓。新代码应优先
   * 使用 async 版本（withLockAsync / acquireLockAsync），其等待期间不阻塞事件循环。
   */
  private sleepSync(ms: number): void {
    // Use Atomics.wait for non-busy synchronous sleep (Node.js only)
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    } catch {
      // Fallback: busy-wait for environments where Atomics.wait is unavailable
      const end = Date.now() + ms;
      while (Date.now() < end) { /* busy-wait */ }
    }
  }
}