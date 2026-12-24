/**
 * Concurrency Primitives — lightweight synchronization utilities
 * for coordinating async operations.
 *
 * Features:
 *  - Semaphore: limit concurrent access to N resources
 *  - Mutex: exclusive lock (binary semaphore)
 *  - ConcurrencyLimiter: dynamic concurrency adjustment
 *  - tryAcquire() — non-blocking attempt
 *  - withResource() — RAII-style auto-release
 */

// ── Types ─────────────────────────────────────────────────

export interface SemaphoreConfig {
  /** Maximum concurrent permits */
  maxConcurrency: number;
  /** Queue type: "fifo" (default) or "lifo" */
  queueType: "fifo" | "lifo";
  /** Whether to emit events on acquire/release */
  debug: boolean;
}

export interface SemaphoreStats {
  available: number;
  waiting: number;
  maxConcurrency: number;
}

// ── Defaults ──────────────────────────────────────────────

const DEFAULT_CONFIG: SemaphoreConfig = {
  maxConcurrency: 1,
  queueType: "fifo",
  debug: false,
};

interface Waiter {
  resolve: () => void;
  reject: (e: Error) => void;
}

// ── Semaphore ─────────────────────────────────────────────

export class Semaphore {
  private config: SemaphoreConfig;
  /**
   * 当前活跃持有者数（已 acquire 尚未 release 的 permit 数）。
   *
   * ★ P2-1（2026-12-24 审计）：此前用「available + excessPermits」两套计数描述
   * 容量，缩容/扩容组合时账本会漂移——典型超发：max=2 有 2 个活跃 + 1 个等待者，
   * 先缩容到 1 再扩容回 2，扩容分支把 excessPermits 清零、并按旧 available 推算
   * 出 1 个空位唤醒等待者，此时活跃仍是 2（=新上限），第 3 个请求被放行 → 超发。
   * 改为只跟踪活跃数 active，空位 = max(0, maxConcurrency - active) 现算，
   * 缩容后 active 超过上限时自然不会再放行，账本无法漂移。
   */
  private active = 0;
  private waiters: Waiter[] = [];

  constructor(maxConcurrency: number);
  constructor(config: Partial<SemaphoreConfig>);
  constructor(arg: number | Partial<SemaphoreConfig>) {
    if (typeof arg === "number") {
      this.config = { ...DEFAULT_CONFIG, maxConcurrency: arg };
    } else {
      this.config = { ...DEFAULT_CONFIG, ...arg };
    }
  }

  /** 当前可用空位（缩容后 active 超过上限时收敛为 0，绝不出现负值/超发）。 */
  private get available(): number {
    return Math.max(0, this.config.maxConcurrency - this.active);
  }

  /**
   * Acquire a permit. Resolves when a permit becomes available.
   * Use with try/finally or withPermit() to ensure release.
   */
  async acquire(): Promise<() => void> {
    if (this.active < this.config.maxConcurrency) {
      this.active++;
      return () => this.release();
    }

    // Queue for a permit
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        // 唤醒即完成交接：调用方（release / setMaxConcurrency）已把 active 计到
        // 本等待者名下，这里不再改动计数，直接交出 release 函数。
        resolve: () => {
          resolve(() => this.release());
        },
        reject,
      };

      if (this.config.queueType === "lifo") {
        this.waiters.unshift(waiter);
      } else {
        this.waiters.push(waiter);
      }
    });
  }

  /**
   * Non-blocking attempt to acquire. Returns release function or null.
   */
  tryAcquire(): (() => void) | null {
    if (this.active < this.config.maxConcurrency) {
      this.active++;
      return () => this.release();
    }
    return null;
  }

  /**
   * Release a permit back to the pool.
   */
  release(): void {
    this.active = Math.max(0, this.active - 1);
    // 仅当降到新上限以下、且确有等待者时才把腾出的空位交接给等待者；
    // 缩容导致 active 仍 >= max 时，空位不发放，等待者继续排队。
    if (this.waiters.length > 0 && this.active < this.config.maxConcurrency) {
      const waiter = this.waiters.shift()!;
      this.active++;
      waiter.resolve();
    }
  }

  /**
   * Execute a function under semaphore protection.
   * Auto-releases the permit when done (success or error).
   */
  async withPermit<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Adjust max concurrency dynamically.
   */
  setMaxConcurrency(max: number): void {
    this.config.maxConcurrency = max;
    // 空位由 active 现算：扩容后把新增空位交接给等待者；缩容后空位自然消失，
    // 现有活跃持有者在 release 时收敛回新上限（不再需要单独的超发抵扣计数）。
    while (this.active < this.config.maxConcurrency && this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      this.active++;
      waiter.resolve();
    }
  }

  /**
   * Get current semaphore stats.
   */
  getStats(): SemaphoreStats {
    return {
      available: this.available,
      waiting: this.waiters.length,
      maxConcurrency: this.config.maxConcurrency,
    };
  }

  /**
   * Discard all pending waiters.
   */
  cancelAll(reason = "Cancelled"): void {
    const waiters = [...this.waiters];
    this.waiters = [];
    for (const w of waiters) {
      w.reject(new Error(reason));
    }
  }
}

// ── Mutex ─────────────────────────────────────────────────

/**
 * Mutex — a binary semaphore (maxConcurrency = 1).
 * Convenience wrapper around Semaphore for exclusive locks.
 */
export class Mutex {
  private sem: Semaphore;

  constructor() {
    this.sem = new Semaphore(1);
  }

  /**
   * Acquire the lock. Returns a release function.
   */
  async lock(): Promise<() => void> {
    return this.sem.acquire();
  }

  /**
   * Non-blocking lock attempt. Returns release function or null.
   */
  tryLock(): (() => void) | null {
    return this.sem.tryAcquire();
  }

  /**
   * Execute a function under mutex protection.
   */
  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.sem.withPermit(fn);
  }

  /**
   * Whether the mutex is currently locked.
   */
  isLocked(): boolean {
    return this.sem.getStats().available === 0;
  }

  /**
   * Get number of waiters.
   */
  get waiterCount(): number {
    return this.sem.getStats().waiting;
  }
}

// ── ConcurrencyLimiter ────────────────────────────────────

/**
 * ConcurrencyLimiter — limits concurrent execution of a function
 * without queueing. Excess calls are either rejected or wait for
 * a slot with optional timeout.
 */
export class ConcurrencyLimiter {
  private sem: Semaphore;

  constructor(maxConcurrent: number) {
    this.sem = new Semaphore(maxConcurrent);
  }

  /**
   * Run a function if concurrency allows, fails if all slots are taken.
   */
  async runOrReject<T>(fn: () => Promise<T>): Promise<T> {
    const release = this.sem.tryAcquire();
    if (!release) {
      throw new Error("Concurrency limit reached — no available slots");
    }

    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Run a function, waiting for an available slot.
   */
  async runOrWait<T>(fn: () => Promise<T>): Promise<T> {
    return this.sem.withPermit(fn);
  }

  /**
   * Current number of available slots.
   */
  get available(): number {
    return this.sem.getStats().available;
  }

  /**
   * Current number of waiters.
   */
  get waiting(): number {
    return this.sem.getStats().waiting;
  }

  /**
   * Set a new limit.
   */
  setLimit(max: number): void {
    this.sem.setMaxConcurrency(max);
  }
}