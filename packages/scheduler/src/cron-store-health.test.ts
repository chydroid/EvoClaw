/**
 * Cron store health 回归（Hermes cron/store_health.py 对齐）。
 *
 * 缺陷：磁盘只读/写满时每次 tick 各站点重复报错且照常派发，at-most-once 认领
 * 从未落盘，崩溃恢复语义失效。修复：单次 WARN + 60s 节流重探测 + 派发门禁 +
 * 状态通过 getStats 暴露。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  degradedStatus,
  dispatchBlocked,
  isUnwritableError,
  noteUnwritable,
  noteWritable,
  resetStoreHealth,
} from "./cron-store-health";

describe("isUnwritableError", () => {
  it("只认 EROFS/EACCES/EPERM/ENOSPC/EDQUOT", () => {
    for (const code of ["EROFS", "EACCES", "EPERM", "ENOSPC", "EDQUOT"]) {
      expect(isUnwritableError(Object.assign(new Error("x"), { code }))).toBe(true);
    }
    expect(isUnwritableError(Object.assign(new Error("x"), { code: "ENOENT" }))).toBe(false);
    expect(isUnwritableError(new Error("x"))).toBe(false);
  });
});

describe("store 降级生命周期", () => {
  let dir: string;
  beforeEach(() => {
    resetStoreHealth();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cron-health-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    resetStoreHealth();
  });

  it("首次失败进入 degraded 并告警一次；写成功清除", () => {
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(noteUnwritable(dir, Object.assign(new Error("read-only"), { code: "EROFS" }), "save failed", "save")).toBe(true);
      expect(noteUnwritable(dir, Object.assign(new Error("read-only"), { code: "EROFS" }), "save failed", "save")).toBe(false);
      const warnings = err.mock.calls.map((c) => String(c[0])).filter((s) => s.includes("unwritable"));
      expect(warnings).toHaveLength(1);
      expect(degradedStatus(dir).degraded).toBe(true);
      noteWritable(dir);
      expect(degradedStatus(dir).degraded).toBe(false);
    } finally {
      err.mockRestore();
    }
  });

  it("dispatch 失败后门禁生效；60s 后探测通过即放行", () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      noteUnwritable(dir, Object.assign(new Error("full"), { code: "ENOSPC" }), "claim failed", "claim", ["job-1:2026-01-01"]);
      expect(dispatchBlocked(dir, ["job-2:2026-01-02"])).toBe(true);
      expect(degradedStatus(dir).skippedRuns).toBe(2);

      // 模拟 61 秒后磁盘恢复：真探测会创建 .write-probe 并成功删除
      const realNow = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 61_000);
      try {
        expect(dispatchBlocked(dir)).toBe(false);
      } finally {
        clock.mockRestore();
      }
    } finally {
      vi.restoreAllMocks();
    }
  });
});
