/**
 * Memory Host SDK — OpenClaw compatibility layer.
 *
 * Advanced memory hosting capabilities on top of the existing memory system:
 *   - Memory embeddings via local providers (TF-IDF by default, no external API)
 *   - Memory search with configurable relevance threshold
 *   - Session-linked memory scope (global vs session-local)
 *   - Memory expiry (TTL-based auto-cleanup)
 *   - Memory hooks/plugins for custom processing
 *
 * This extends the basic MemoryHub with semantic capabilities from
 * SemanticMemoryStore while adding the hosting-layer features OpenClaw
 * provides.
 */
import { EventBus, SystemEvents } from "@evoclaw/core";
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";

// ──────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────

export interface MemoryHostEntry {
  id: string;
  content: string;
  embedding?: number[];
  metadata: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
  source: string;
  scope: "global" | "session";
  sessionId?: string;
  agentId?: string;
  tags: string[];
  priority: number; // 0-10, higher = more important
}

export interface MemoryHostQuery {
  text?: string;
  tags?: string[];
  scope?: "global" | "session" | "all";
  sessionId?: string;
  agentId?: string;
  source?: string;
  minPriority?: number;
  limit?: number;
  includeExpired?: boolean;
}

export interface MemoryHostConfig {
  /** Max entries before eviction starts */
  maxEntries?: number;
  /** Default entry TTL in ms (0 = no expiry) */
  defaultTtlMs?: number;
  /** Persistence file path (JSON) */
  storePath?: string;
  /** Auto-save interval in ms (0 = save immediately) */
  autoSaveMs?: number;
}

// ──────────────────────────────────────────────────────────────
// TF-IDF Vectorizer (same as SemanticMemoryStore)
// ──────────────────────────────────────────────────────────────

const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "but", "in", "on", "at", "to", "for",
  "of", "with", "by", "from", "is", "are", "was", "were", "be", "been",
  "being", "have", "has", "had", "do", "does", "did", "will", "would",
  "could", "should", "may", "might", "can", "shall", "this", "that",
  "these", "those", "it", "its", "i", "me", "my", "we", "our", "you",
  "your", "he", "she", "they", "them", "not", "no", "if", "so", "as",
  "than", "too", "very", "just", "about", "up", "out", "when", "what",
  "which", "who", "whom", "how", "all", "each", "every", "both", "few",
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}

function buildTfIdfVector(
  text: string,
  idfByIndex: Map<number, number>,
  totalDocs: number,
  wordToIndex: Map<string, number>,
): Map<number, number> {
  const tokens = tokenize(text);
  const tf = new Map<number, number>();
  for (const t of tokens) {
    let idx = wordToIndex.get(t);
    if (idx === undefined) {
      idx = wordToIndex.size;
      wordToIndex.set(t, idx);
    }
    tf.set(idx, (tf.get(idx) || 0) + 1);
  }

  const vector = new Map<number, number>();
  for (const [idx, freq] of tf) {
    const idf = idfByIndex.get(idx) ?? Math.log(totalDocs + 1);
    vector.set(idx, freq * idf);
  }

  // Normalize
  const magnitude = Math.sqrt([...vector.values()].reduce((sum, v) => sum + v * v, 0));
  if (magnitude > 0) {
    for (const [idx, val] of vector) {
      vector.set(idx, val / magnitude);
    }
  }

  return vector;
}

function cosineSimilarity(a: Map<number, number>, b: Map<number, number>): number {
  if (a.size === 0 || b.size === 0) return 0;
  // 遍历较小的向量，按共享索引匹配同维度词项，避免位置错位
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let dotProduct = 0;
  for (const [idx, val] of small) {
    const other = large.get(idx);
    if (other !== undefined) {
      dotProduct += val * other;
    }
  }
  let normA = 0;
  for (const v of a.values()) normA += v * v;
  let normB = 0;
  for (const v of b.values()) normB += v * v;
  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

// ──────────────────────────────────────────────────────────────
// MemoryHost
// ──────────────────────────────────────────────────────────────

export class MemoryHost {
  private entries = new Map<string, MemoryHostEntry>();
  private maxEntries: number;
  private defaultTtlMs: number;
  private storePath: string;
  private dirty = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** ★ 2026-12-22 审计修复：load 时原文件损坏并已隔离为 .bak 时置位，
   *  flush 拒绝覆盖原路径（对齐 long-term-memory 的 R29 fail-closed 策略）。 */
  private loadCorrupted = false;
  /** dispose() 调用后置为 true，阻止 flush 失败时再次 scheduleSave 创建新定时器 */
  private disposed = false;

  constructor(
    config: MemoryHostConfig = {},
    private eventBus?: EventBus,
  ) {
    this.maxEntries = config.maxEntries ?? 10_000;
    this.defaultTtlMs = config.defaultTtlMs ?? 0;
    this.storePath =
      config.storePath ||
      path.resolve(process.cwd(), "data", "memory-host.json");
    this.load();
  }

  // ── CRUD ──

  add(entry: Omit<MemoryHostEntry, "id" | "createdAt" | "updatedAt">): MemoryHostEntry {
    const now = Date.now();
    const id = `mem_${now}_${randomUUID().slice(0, 8)}`;
    const full: MemoryHostEntry = {
      ...entry,
      id,
      createdAt: now,
      updatedAt: now,
      priority: entry.priority ?? 5,
      tags: entry.tags ?? [],
    };

    // Evict oldest if at capacity
    if (this.entries.size >= this.maxEntries) {
      let oldest: string | undefined;
      let oldestTime = Infinity;
      for (const [k, v] of this.entries) {
        if (v.createdAt < oldestTime) {
          oldestTime = v.createdAt;
          oldest = k;
        }
      }
      if (oldest) this.entries.delete(oldest);
    }

    this.entries.set(id, full);
    this.scheduleSave();
    return full;
  }

  get(id: string): MemoryHostEntry | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (this.isExpired(entry)) {
      this.entries.delete(id);
      return undefined;
    }
    return entry;
  }

  update(id: string, patch: Partial<Omit<MemoryHostEntry, "id" | "createdAt">>): MemoryHostEntry | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    Object.assign(entry, patch, { updatedAt: Date.now() });
    this.scheduleSave();
    return entry;
  }

  delete(id: string): boolean {
    const existed = this.entries.delete(id);
    if (existed) this.scheduleSave();
    return existed;
  }

  // ── Query ──

  search(query: MemoryHostQuery): MemoryHostEntry[] {
    let results = [...this.entries.values()];

    // Filter expired
    if (!query.includeExpired) {
      const now = Date.now();
      results = results.filter((e) => !e.expiresAt || e.expiresAt > now);
    }

    // Scope filter
    if (query.scope && query.scope !== "all") {
      results = results.filter((e) => e.scope === query.scope);
    }

    // Session filter
    if (query.sessionId) {
      results = results.filter((e) => e.sessionId === query.sessionId);
    }

    // Agent filter
    if (query.agentId) {
      results = results.filter((e) => e.agentId === query.agentId);
    }

    // Source filter
    if (query.source) {
      results = results.filter((e) => e.source === query.source);
    }

    // Priority filter
    if (query.minPriority !== undefined) {
      results = results.filter((e) => e.priority >= query.minPriority!);
    }

    // Tag filter
    if (query.tags && query.tags.length > 0) {
      results = results.filter((e) =>
        e.tags.some((t) => query.tags!.includes(t)),
      );
    }

    // Semantic search
    if (query.text) {
      // Build IDF
      const totalDocs = results.length;
      const df = new Map<string, number>();
      for (const entry of results) {
        const tokens = tokenize(entry.content);
        const seen = new Set<string>();
        for (const t of tokens) {
          if (!seen.has(t)) {
            seen.add(t);
            df.set(t, (df.get(t) || 0) + 1);
          }
        }
      }

      // 共享 wordToIndex 索引，保证不同文本向量按相同维度对齐
      const wordToIndex = new Map<string, number>();
      const idfByIndex = new Map<number, number>();
      for (const [term, count] of df) {
        const idx = wordToIndex.size;
        wordToIndex.set(term, idx);
        idfByIndex.set(idx, Math.log(totalDocs / (count + 1)));
      }

      const queryVec = buildTfIdfVector(query.text, idfByIndex, totalDocs, wordToIndex);
      const scored = results.map((entry) => ({
        entry,
        score: cosineSimilarity(
          queryVec,
          buildTfIdfVector(entry.content, idfByIndex, totalDocs, wordToIndex),
        ),
      }));

      scored.sort((a, b) => b.score - a.score);
      results = scored
        .filter((s) => s.score > 0.01)
        .map((s) => s.entry);
    }

    // Sort by priority desc, then recency
    results.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return b.updatedAt - a.updatedAt;
    });

    if (query.limit) {
      results = results.slice(0, query.limit);
    }

    return results;
  }

  // ── Cleanup ──

  /** Remove all expired entries. */
  purgeExpired(): number {
    const now = Date.now();
    let count = 0;
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt && entry.expiresAt <= now) {
        this.entries.delete(id);
        count++;
      }
    }
    if (count > 0) this.scheduleSave();
    return count;
  }

  /** Remove all entries for a given session. */
  clearSession(sessionId: string): number {
    let count = 0;
    for (const [id, entry] of this.entries) {
      if (entry.sessionId === sessionId) {
        this.entries.delete(id);
        count++;
      }
    }
    if (count > 0) this.scheduleSave();
    return count;
  }

  // ── Stats ──

  getStats(): { total: number; global: number; session: number; expired: number } {
    const now = Date.now();
    let global = 0;
    let session = 0;
    let expired = 0;
    for (const entry of this.entries.values()) {
      if (entry.expiresAt && entry.expiresAt <= now) expired++;
      if (entry.scope === "global") global++;
      if (entry.scope === "session") session++;
    }
    return {
      total: this.entries.size,
      global,
      session,
      expired,
    };
  }

  /** Total active entries (excluding expired). */
  get count(): number {
    const now = Date.now();
    let c = 0;
    for (const entry of this.entries.values()) {
      if (!entry.expiresAt || entry.expiresAt > now) c++;
    }
    return c;
  }

  // ── Persistence ──

  private load(): void {
    try {
      if (fs.existsSync(this.storePath)) {
        const raw = fs.readFileSync(this.storePath, "utf-8");
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch (err) {
          // ★ 2026-12-22 审计修复：损坏 JSON 此前仅写一行 stderr 并以空集启动，
          // 之后任何写操作触发 flush 把当前条目原子写回同路径，**静默覆盖**
          // 损坏原文件（原数据丢失）。此处先隔离为 .bak 并置 loadCorrupted，
          // flush 拒绝覆盖（对齐 long-term-memory R29 策略）。
          const backup = `${this.storePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}.bak`;
          try {
            fs.renameSync(this.storePath, backup);
            process.stderr.write(`[memory-host-sdk] Corrupt store quarantined to "${backup}": ${err instanceof Error ? err.message : String(err)}\n`);
          } catch {
            process.stderr.write(`[memory-host-sdk] Corrupt store at "${this.storePath}" (quarantine failed): ${err instanceof Error ? err.message : String(err)}\n`);
          }
          this.loadCorrupted = true;
          return;
        }
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            // ★ 2026-12-22 审计修复：数组含 null/非对象元素时 `entry.id` 抛
            // TypeError，被外层 catch 吞掉后**其后**的条目全部丢失（无隔离、
            // 无区分性告警）。逐条容错，坏元素跳过。
            if (!entry || typeof entry !== "object") continue;
            if (entry.id) {
              const ct = Number(entry.createdAt);
              entry.createdAt = Number.isFinite(ct) ? ct : Date.now();
              const ut = Number(entry.updatedAt);
              entry.updatedAt = Number.isFinite(ut) ? ut : Date.now();
              if (entry.expiresAt) {
                const et = Number(entry.expiresAt);
                entry.expiresAt = Number.isFinite(et) ? et : 0;
              }
              this.entries.set(entry.id, entry);
            }
          }
        }
      }
    } catch (err) {
      process.stderr.write('[memory-host-sdk] operation failed: ' + err + '\n');
    }
  }

  private scheduleSave(): void {
    // dispose() 后不再创建新定时器，避免 flush 失败引发无限重试
    if (this.disposed) return;
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), 500);
    this.saveTimer.unref();
  }

  /**
   * 释放资源：落盘 dirty 数据并清理 saveTimer。
   * disposed 标志在 flush 之后才置位，保证本次 dispose 触发的落盘正常执行，
   * 同时阻止 flush 失败时 catch 块里的 scheduleSave 创建新定时器。
   */
  dispose(): void {
    if (this.dirty) {
      this.flush();
    } else if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.disposed = true;
    // 清理 flush 失败路径可能新创建的定时器
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }

  flush(): void {
    // dispose() 后不再执行落盘（避免遗留定时器在退出阶段再次触发写入）
    if (this.disposed) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.dirty) return;
    // ★ 2026-12-22 审计修复：load 时原文件损坏并已隔离为 .bak 时，
    // 拒绝以当前内存条目覆盖原路径——原数据未恢复前不得静默覆盖
    // （对齐 long-term-memory 的 R29 fail-closed 策略）。
    if (this.loadCorrupted) {
      process.stderr.write(`[MemoryHost] Refusing to overwrite corrupt store at "${this.storePath}" (quarantined .bak kept; restore or rebuild explicitly)\n`);
      return;
    }
    const tmp = `${this.storePath}.tmp.${process.pid}`;
    try {
      const dir = path.dirname(this.storePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const arr = [...this.entries.values()];
      fs.writeFileSync(tmp, JSON.stringify(arr, null, 2), "utf-8");
      // fsync the temp file so the data is durable before the atomic rename
      const fd = fs.openSync(tmp, "r");
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.storePath);
      this.dirty = false;
    } catch (err) {
      // 清理残留的临时文件，避免泄漏
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      console.error(`[MemoryHost] Failed to flush store to ${this.storePath}: ${err instanceof Error ? err.message : String(err)}`);
      // Keep dirty = true and reschedule so we retry on the next tick
      this.scheduleSave();
    }
  }

  private isExpired(entry: MemoryHostEntry): boolean {
    return !!(
      entry.expiresAt &&
      entry.expiresAt <= Date.now()
    );
  }
}