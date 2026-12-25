/**
 * R20A cron monitor hash 抑制门纯逻辑测试（对标 hermes cron/monitor.py）：
 *  - 不变 → 抑制（changed=false，不写任何状态）
 *  - 变了 / 首跑 → contextBlock + newState（仅 changed 时持久化）
 *  - 源失败 → monitorSourceError（hash 绝不动）
 *  - diff/输出注入上限（4000/8000 字符）
 */
import { describe, it, expect } from "vitest";
import {
  checkMonitorChange,
  evaluateMonitorChange,
  hashMonitorOutput,
  buildMonitorDiff,
  monitorSourceError,
  hasMonitorSource,
  MONITOR_MAX_DIFF_CHARS,
  MONITOR_MAX_OUTPUT_CHARS,
  type MonitorState,
  type MonitorTaskView,
} from "./cron-monitor";

const FIXED_NOW = "2026-12-05T00:00:00.000Z";

describe("cron-monitor：hash 抑制门纯逻辑", () => {
  it("首跑：无历史 hash → firstRun + baseline context block + newState", () => {
    const view: MonitorTaskView = {};
    let persisted: MonitorState | null = null;
    const out = evaluateMonitorChange({
      output: "v=100",
      view,
      readSnapshot: () => "",
      persistState: (s) => { persisted = s; },
      now: FIXED_NOW,
    });
    expect(out.ok).toBe(true);
    expect(out.changed).toBe(true);
    expect(out.firstRun).toBe(true);
    expect(out.contextBlock).toContain("Monitor Baseline (first run)");
    expect(out.contextBlock).toContain("v=100");
    expect(persisted).toEqual({ lastOutputHash: hashMonitorOutput("v=100"), lastChangedAt: FIXED_NOW });
  });

  it("输出不变：changed=false、无 newState、不触发 persistState", () => {
    const snapshot: MonitorState = { lastOutputHash: hashMonitorOutput("v=100"), lastChangedAt: FIXED_NOW };
    const view: MonitorTaskView = { monitorState: snapshot };
    let persistCalls = 0;
    const out = evaluateMonitorChange({
      output: "v=100",
      view,
      readSnapshot: () => "v=100",
      persistState: () => { persistCalls++; },
      now: FIXED_NOW,
    });
    expect(out.ok).toBe(true);
    expect(out.changed).toBe(false);
    expect(out.firstRun).toBe(false);
    expect(out.contextBlock).toBeUndefined();
    expect(out.newState).toBeUndefined();
    expect(persistCalls).toBe(0);
  });

  it("输出变化：changed + diff context block + newState，旧快照参与 diff", () => {
    const snapshot: MonitorState = { lastOutputHash: hashMonitorOutput("old"), lastChangedAt: FIXED_NOW };
    const view: MonitorTaskView = { monitorState: snapshot };
    let persisted: MonitorState | null = null;
    const out = evaluateMonitorChange({
      output: "new",
      view,
      readSnapshot: () => "old",
      persistState: (s) => { persisted = s; },
      now: FIXED_NOW,
    });
    expect(out.changed).toBe(true);
    expect(out.firstRun).toBe(false);
    expect(out.contextBlock).toContain("MONITOR CHANGE DETECTED");
    expect(out.contextBlock).toContain("-old");
    expect(out.contextBlock).toContain("+new");
    expect(persisted).toEqual({ lastOutputHash: hashMonitorOutput("new"), lastChangedAt: FIXED_NOW });
  });

  it("hash 是精确字节语义：大小写/空白差异都判变化", () => {
    expect(hashMonitorOutput("abc")).not.toBe(hashMonitorOutput("ABC"));
    expect(hashMonitorOutput("a\nb")).not.toBe(hashMonitorOutput("a b"));
    const view: MonitorTaskView = { monitorState: { lastOutputHash: hashMonitorOutput("same"), lastChangedAt: FIXED_NOW } };
    expect(checkMonitorChange({ output: "same", view, readOldSnapshot: () => "same", now: FIXED_NOW }).changed).toBe(false);
  });

  it("源失败：monitorSourceError（ok=false、changed=false、无 newState——hash 绝不动）", () => {
    const out = monitorSourceError("script exited 1");
    expect(out).toEqual({ ok: false, changed: false, firstRun: false, error: "script exited 1" });
  });

  it("diff 注入上限：巨型输出退化 + 4000 字符封顶", () => {
    const big = Array.from({ length: 5000 }, (_, i) => `line-${i}`).join("\n");
    const diff = buildMonitorDiff("seed", big);
    // 注记计入预算：总长绝不超过 MONITOR_MAX_DIFF_CHARS
    expect(diff.length).toBeLessThanOrEqual(MONITOR_MAX_DIFF_CHARS);
    expect(diff.endsWith("... [diff truncated]")).toBe(true);
    // 行数积超预算 → 退化为前 20 行
    const hugeA = Array.from({ length: 2000 }, (_, i) => `a${i}`).join("\n");
    const hugeB = Array.from({ length: 2000 }, (_, i) => `b${i}`).join("\n");
    const d2 = buildMonitorDiff(hugeA, hugeB);
    expect(d2).toContain("[diff too large; showing first lines of new output]");
    expect(d2).toContain("+b0");
    expect(d2).not.toContain("+b1999");
  });

  it("输出注入上限 8000 字符（context block 内 Current output 截断）", () => {
    const view: MonitorTaskView = {};
    const out = checkMonitorChange({
      output: "x".repeat(MONITOR_MAX_OUTPUT_CHARS + 500),
      view,
      readOldSnapshot: () => "",
      now: FIXED_NOW,
    });
    expect(out.contextBlock).toContain("... [output truncated:");
    expect(out.contextBlock).toContain(`${MONITOR_MAX_OUTPUT_CHARS} of ${MONITOR_MAX_OUTPUT_CHARS + 500} chars`);
    expect(out.contextBlock).not.toContain("x".repeat(MONITOR_MAX_OUTPUT_CHARS + 1));
  });

  it("输出截断时指名快照路径（agent 可 file_read 回读全文）", () => {
    const out = checkMonitorChange({
      output: "x".repeat(MONITOR_MAX_OUTPUT_CHARS + 500),
      view: {},
      readOldSnapshot: () => "",
      now: FIXED_NOW,
      snapshotPath: "/tmp/monitor-snap.md",
    });
    expect(out.contextBlock).toContain("/tmp/monitor-snap.md");
    expect(out.contextBlock).toContain("file_read");
  });

  it("hasMonitorSource：仅 monitorScript/monitorUrl 非空串判真", () => {
    expect(hasMonitorSource({ monitorScript: "echo 1" })).toBe(true);
    expect(hasMonitorSource({ monitorUrl: "https://x" })).toBe(true);
    expect(hasMonitorSource({ monitorScript: "   " })).toBe(false);
    expect(hasMonitorSource({ prompt: "x" })).toBe(false);
    expect(hasMonitorSource(null)).toBe(false);
    expect(hasMonitorSource(undefined)).toBe(false);
  });

  it("checkMonitorChange 不持久化（纯判定；persist 走 evaluateMonitorChange）", () => {
    const view: MonitorTaskView = {};
    const out = checkMonitorChange({ output: "z", view, readOldSnapshot: () => "", now: FIXED_NOW });
    expect(out.changed).toBe(true);
    expect(out.newState?.lastOutputHash).toBe(hashMonitorOutput("z"));
  });
});
