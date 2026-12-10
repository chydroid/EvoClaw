/**
 * R29 C2 回归：反抖熔断不得永久锁死压缩。
 *
 * 旧缺陷：ineffectiveCompressionCount >= 2 后 shouldSkipCompaction 永远 true，
 * resetCompactionState 全仓零调用——会话一旦两次无效压缩就再也无法压缩，
 * 最终撞 provider 硬上限。hermes #14694：熔断 300s 后允许 ONE 探针（计数降 1），
 * 探针仍无效则立即重新熔断。本文件锁定该恢复语义。
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CompactionManager } from "./compaction-manager";

function withTmp<T>(fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compaction-c2-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("R29 C2：反抖熔断 5min  probation 探针", () => {
  it("两次无效压缩后熔断；5min 内仍跳过；到期允许一次探针；探针无效立即重熔断", () => {
    withTmp((dir) => {
      vi.useFakeTimers();
      const cm = new CompactionManager({ dataDir: dir });
      cm.recordCompressionEffect(1000, 990); // 节省 1% < 10%
      cm.recordCompressionEffect(1000, 990);
      expect(cm.shouldSkipCompaction()).toBe(true);

      vi.advanceTimersByTime(299_000);
      expect(cm.shouldSkipCompaction()).toBe(true);

      vi.advanceTimersByTime(2_000); // ≥ 300s
      expect(cm.shouldSkipCompaction()).toBe(false); // 探针获准
      // 探针仍无效 → 再累积 1 strike 即从 1 → 2 重新熔断
      cm.recordCompressionEffect(1000, 990);
      expect(cm.shouldSkipCompaction()).toBe(true);
    });
  });

  it("探针有效压缩 → 计数器清零，恢复常态", () => {
    withTmp((dir) => {
      vi.useFakeTimers();
      const cm = new CompactionManager({ dataDir: dir });
      cm.recordCompressionEffect(1000, 990);
      cm.recordCompressionEffect(1000, 990);
      expect(cm.shouldSkipCompaction()).toBe(true); // 惰性挂恢复截止
      vi.advanceTimersByTime(301_000);
      expect(cm.shouldSkipCompaction()).toBe(false);
      cm.recordCompressionEffect(1000, 500); // 节省 50% → 有效
      expect(cm.shouldSkipCompaction()).toBe(false);
      // 后续一次无效不应立即熔断（计数已从 0 重新累积到 1）
      cm.recordCompressionEffect(1000, 990);
      expect(cm.shouldSkipCompaction()).toBe(false);
    });
  });

  it("resetCompactionState 清除恢复截止时间（无残留延迟）", () => {
    withTmp((dir) => {
      vi.useFakeTimers();
      const cm = new CompactionManager({ dataDir: dir });
      cm.recordCompressionEffect(1000, 990);
      cm.recordCompressionEffect(1000, 990);
      expect(cm.shouldSkipCompaction()).toBe(true);
      cm.resetCompactionState();
      expect(cm.shouldSkipCompaction()).toBe(false);
    });
  });
});
