import { describe, it, expect } from "vitest";
import { ToolOutputPruner, type ToolMessage } from "./tool-output-pruner";

/**
 * R12（hermes compression archive 对齐）：
 * - exec 单行 JSON 摘要必须保留 exitCode/error 与 output 尾部；
 * - 摘要前归档原文并在 stub 里给出回读路径；
 * - 归档/摘要结果幂等（下一轮不得二次压缩，否则前缀缓存字节漂移）。
 */
describe("ToolOutputPruner — exec 摘要与归档", () => {
  const small = (i: number): ToolMessage => ({
    role: "tool",
    name: "file_read",
    content: `small result ${i}`,
  });

  it("exec JSON 摘要保留 exitCode 与 output 尾行，并附归档路径", () => {
    const output = "HEAD_MARKER\n" + "filler\n".repeat(800) + "TAIL_ERROR_MARKER";
    const big = JSON.stringify({ success: false, exitCode: 2, output, stderr: "boom" });
    const pruner = new ToolOutputPruner({ summaryThreshold: 100, keepRecentN: 1 });
    let archived = 0;

    const result = pruner.prune(
      [{ role: "tool", name: "shell_exec", content: big }, small(1)],
      {
        archive: () => {
          archived++;
          return "/tmp/pruned-archive.log";
        },
      },
    );

    expect(result.stats.summarized).toBe(1);
    const content = result.messages[0].content as string;
    expect(content).toContain('"exitCode":2');
    expect(content).toContain('"stderr":"boom"');
    expect(content).toContain("TAIL_ERROR_MARKER");
    expect(content).toContain("[Full output archived at: /tmp/pruned-archive.log");
    expect(content.length).toBeLessThan(big.length);
    expect(archived).toBe(1);
  });

  it("二次裁剪幂等：不再摘要、不再归档", () => {
    const big = JSON.stringify({ success: true, exitCode: 0, output: "x".repeat(6000) });
    const pruner = new ToolOutputPruner({ summaryThreshold: 100, keepRecentN: 1 });
    let archived = 0;
    const first = pruner.prune(
      [{ role: "tool", name: "shell_exec", content: big }, small(1)],
      { archive: () => { archived++; return "/tmp/a.log"; } },
    );

    const second = pruner.prune(first.messages, {
      archive: () => { archived++; return "/tmp/b.log"; },
    });

    expect(second.stats.summarized).toBe(0);
    expect(second.messages[0].content).toBe(first.messages[0].content);
    expect(archived).toBe(1);
  });

  it("archive 返回 null 时保留原文不摘要（★ R15 fail-closed keep-whole）", () => {
    const big = "y".repeat(5000);
    const pruner = new ToolOutputPruner({ summaryThreshold: 100, keepRecentN: 1 });
    const result = pruner.prune(
      [{ role: "tool", name: "web_fetch", content: big }, small(1)],
      { archive: () => null },
    );
    // ★ R15（hermes keep-whole / write-fail 语义）：归档失败 → 原文保留，
    // 不摘要——否则原文销毁且无回读路径（旧 best-effort 行为在此翻转）。
    expect(result.stats.summarized).toBe(0);
    expect(result.messages[0].content).toBe(big);
  });
});

/**
 * ★ R15（hermes context_compressor_prune 门控族）：
 * - turnStart 运行轮保护：user 行起的一切不被 stub；非 user 行 fail-closed 整轮跳过；
 * - 并行批次边界对齐：计数尾不劈开一个 assistant 步骤的并行 tool 结果组；
 * - min-reclaim 门：省下不足门槛 → 不产出改动（原对象 + 零 stats + belowGate）；
 * - args 截断同样受保护下界约束（运行轮内模型刚发出的入参不截断）。
 */
describe("ToolOutputPruner — R15 运行轮保护与门控", () => {
  const big = () => "z".repeat(6000);

  it("turnStart 有效：运行轮内（user 行起）的旧工具结果不被摘要/占位", () => {
    const big1 = () => "z".repeat(6000);
    const big2 = () => "w".repeat(6000);
    const msgs: ToolMessage[] = [
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "shell_exec", arguments: "{}" } }] },
      { role: "tool", name: "shell_exec", content: big1() },
      { role: "user", content: "继续跑" },
      { role: "tool", name: "shell_exec", content: big2() },
    ];
    const pruner = new ToolOutputPruner({ summaryThreshold: 100, keepRecentN: 1 });
    const result = pruner.prune(msgs, {
      turnStart: 2,
      archive: () => "/tmp/a.log",
    });
    // user 行起（idx 3）受保护；idx 1 在保护下界外 → 摘要
    expect(result.stats.summarized).toBe(1);
    expect((result.messages[1].content as string)).not.toBe(big1());
    expect(result.messages[3].content).toBe(big2());
  });

  it("turnStart 指向非 user 行 → fail-closed 整轮跳过（不退回计数尾）", () => {
    const msgs: ToolMessage[] = [
      { role: "tool", name: "shell_exec", content: big() },
      { role: "tool", name: "shell_exec", content: "v".repeat(6000) },
      { role: "assistant", content: "thinking..." },
      { role: "tool", name: "shell_exec", content: big() },
    ];
    const pruner = new ToolOutputPruner({ summaryThreshold: 100, keepRecentN: 1 });
    const result = pruner.prune(msgs, {
      turnStart: 2, // idx 2 是 assistant，不是 user 行
      archive: () => "/tmp/a.log",
    });
    // hermes prune:running_turn_unknown 同语义：无法定位运行轮起点 → 本轮不裁剪
    expect(result.stats.summarized).toBe(0);
    expect(result.stats.belowGate).toBe(true);
    expect(result.messages).toBe(msgs);
  });

  it("计数尾不劈并行批次：保护边界落在 tool 组中间时前移到父 assistant 步骤", () => {
    // 一个 assistant 步骤发出 5 个并行调用（5 条 tool 结果）；keepRecentN=3
    // 的纯计数尾会把 idx 0/1 两条 stub 掉——批次劈开。对齐后整组受保护。
    const msgs: ToolMessage[] = [
      { role: "assistant", content: null, tool_calls: [1, 2, 3, 4, 5].map((i) => ({ id: `c${i}`, type: "function", function: { name: "shell_exec", arguments: `{}` } })) },
      { role: "tool", name: "shell_exec", content: big() },
      { role: "tool", name: "shell_exec", content: big() },
      { role: "tool", name: "shell_exec", content: big() },
      { role: "tool", name: "shell_exec", content: big() },
      { role: "tool", name: "shell_exec", content: big() },
      { role: "assistant", content: "done" },
    ];
    const pruner = new ToolOutputPruner({ summaryThreshold: 100, keepRecentN: 3 });
    const result = pruner.prune(msgs, { archive: () => "/tmp/a.log" });
    // 批次对齐：保护边界前移到 idx 0（父 assistant 步骤）→ 0 条可摘要
    expect(result.stats.summarized).toBe(0);
  });

  const shellBig = (filler = 5000) =>
    JSON.stringify({ success: true, exitCode: 0, output: "r".repeat(filler), stderr: "" });

  it("min-reclaim 门：省下不足门槛 → 不产出（原对象 + 零 stats + belowGate）", () => {
    const msgs: ToolMessage[] = [
      { role: "tool", name: "shell_exec", content: shellBig() },
      { role: "assistant", content: "ok" },
    ];
    const pruner = new ToolOutputPruner({ summaryThreshold: 100, keepRecentN: 0 });
    const result = pruner.prune(msgs, {
      archive: () => "/tmp/a.log",
      minReclaimChars: 100_000, // 远超本次可回收量 → 挡下
    });
    expect(result.messages).toBe(msgs);
    expect(result.stats.deduplicated).toBe(0);
    expect(result.stats.summarized).toBe(0);
    expect(result.stats.belowGate).toBe(true);
  });

  it("min-reclaim 门：省下达到门槛 → 正常产出", () => {
    const msgs: ToolMessage[] = [
      { role: "tool", name: "shell_exec", content: shellBig(8000) },
      { role: "assistant", content: "ok" },
    ];
    const pruner = new ToolOutputPruner({ summaryThreshold: 100, keepRecentN: 0 });
    const result = pruner.prune(msgs, {
      archive: () => "/tmp/a.log",
      minReclaimChars: 1000, // 8000→~摘要 1K，回收 > 门槛
    });
    expect(result.messages).not.toBe(msgs);
    expect(result.stats.summarized).toBe(1);
    expect(result.stats.belowGate).not.toBe(true);
  });

  it("args 截断受保护下界约束：运行轮内的 tool_calls args 不截断", () => {
    const args = JSON.stringify({ command: "echo " + "a".repeat(500) });
    const msgs: ToolMessage[] = [
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "shell_exec", arguments: args } }] },
      { role: "tool", name: "shell_exec", content: "out" },
    ];
    const pruner = new ToolOutputPruner({
      summaryThreshold: 100,
      keepRecentN: 0,
      argsTruncationThreshold: 100,
      argsTruncationHead: 50,
    });
    // 无保护（默认）→ args 截断
    const unprot = pruner.prune(msgs);
    expect(unprot.stats.argsTruncated).toBe(1);
    // protectFrom 覆盖 assistant 行 → 不截断
    const protected_ = pruner.prune(msgs, { turnStart: 0 });
    expect(protected_.stats.argsTruncated).toBe(0);
  });
});
