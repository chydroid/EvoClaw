import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { trimTurnToolBodies, pruneUnpairedToolMessages } from "./llm-caller";

/**
 * R44（hermes 压缩族对齐）：回合内溢出压缩后，保留最新工具结果与调用参数，
 * 只把较早的超大工具正文落 spill 再换可回读 stub（确定性、无 LLM）。
 */
describe("R44 trimTurnToolBodies — 回合内工具正文裁剪", () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const tmp = (): string => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "r44-trim-"));
    tmpDirs.push(d);
    return d;
  };

  const tool = (id: string, size: number, marker: string) => ({
    role: "tool",
    tool_call_id: id,
    name: "shell_exec",
    content: `${marker}\n` + "x".repeat(size),
  });
  const call = (id: string) => ({
    role: "assistant",
    content: "",
    tool_calls: [{ id, type: "function", function: { name: "shell_exec", arguments: '{"command":"ls"}' } }],
  });
  const stubPath = (stub: string): string => {
    const prefix = "Full output archived at: ";
    return stub.slice(stub.indexOf(prefix) + prefix.length, stub.indexOf(" —"));
  };

  it("较旧的大正文被落盘 + stub，最新 keepRecentN 与调用参数原样保留", () => {
    const workspace = tmp();
    const messages = [
      { role: "system", content: "sys" },
      { role: "user", content: "do it" },
      call("c1"), tool("c1", 40_000, "OLD_BODY"),
      call("c2"), tool("c2", 40_000, "MID_BODY"),
      call("c3"), tool("c3", 40_000, "NEW1"),
      call("c4"), tool("c4", 40_000, "NEW2"),
      call("c5"), tool("c5", 40_000, "NEW3"),
    ];
    const out = trimTurnToolBodies(messages as never, 2, { workspacePath: workspace });
    expect(out).not.toBeNull();
    const bodies = out!.map((m) => (typeof m.content === "string" ? m.content : ""));
    // 最新的 keepRecentN=3 条工具结果（c3/c4/c5）原样
    expect(bodies[7]).toContain("NEW1");
    expect(bodies[9]).toContain("NEW2");
    expect(bodies[11]).toContain("NEW3");
    // 较早的 c1/c2 被 stub：正文主体被省略、保留 600 字头 + 回读路径
    expect(bodies[3]).toContain("turn-internal tool result demoted");
    expect(bodies[3]).toContain("chars omitted");
    expect(bodies[3]).toContain("Full output archived at:");
    expect(bodies[3].length).toBeLessThan(2000); // 40K 正文压到头部 excerpt
    expect(bodies[5]).toContain("turn-internal tool result demoted");
    // 调用参数一律不动
    expect(out![2].tool_calls?.[0].function.arguments).toBe('{"command":"ls"}');
    // stub 指向的文件存在且含原文标记
    const p = stubPath(bodies[3]);
    expect(fs.readFileSync(p, "utf-8")).toContain("OLD_BODY");
  });

  it("spill 落在调用方给定的工作区（与 pruner 归档同路径约定）", () => {
    const workspace = tmp();
    const messages = [
      call("c1"), tool("c1", 40_000, "A"),
      call("c2"), tool("c2", 10, "B"),
      call("c3"), tool("c3", 10, "C"),
      call("c4"), tool("c4", 10, "D"),
    ];
    const out = trimTurnToolBodies(messages as never, 0, { workspacePath: workspace });
    expect(out).not.toBeNull();
    const p = stubPath(out![1].content as string);
    expect(path.resolve(p).startsWith(path.resolve(workspace))).toBe(true);
  });

  it("无可裁剪候选（全部在保护尾内）→ 返回 null（不改引用）", () => {
    const messages = [call("c1"), tool("c1", 40_000, "A"), call("c2"), tool("c2", 40_000, "B")];
    expect(trimTurnToolBodies(messages as never, 0)).toBeNull();
  });

  it("regionStart 之前的行（压缩后 history）一律不动", () => {
    const workspace = tmp();
    const messages = [
      { role: "user", content: "history-user" },
      call("h1"), tool("h1", 40_000, "HISTORY_BODY"),
      { role: "user", content: "current" },
      call("c1"), tool("c1", 40_000, "TURN1"),
      call("c2"), tool("c2", 40_000, "TURN2"),
      call("c3"), tool("c3", 40_000, "TURN3"),
      call("c4"), tool("c4", 40_000, "TURN4"),
    ];
    const out = trimTurnToolBodies(messages as never, 3, { workspacePath: workspace });
    expect(out).not.toBeNull();
    // 区域外（index 2）原文不动
    expect(out![2].content).toContain("HISTORY_BODY");
    expect(out![2].content).not.toContain("demoted");
    // 区域内最旧一条被裁剪
    expect(out![5].content).toContain("demoted");
  });

  it("已归档/spill 的结果不二次处理（幂等）", () => {
    const messages = [
      call("c1"), tool("c1", 40_000, "A"),
      call("c2"), tool("c2", 10, "B"),
      call("c3"), tool("c3", 10, "C"),
      call("c4"), tool("c4", 10, "D"),
    ];
    const first = trimTurnToolBodies(messages as never, 0);
    expect(first).not.toBeNull();
    // 对已裁剪结果再跑：stub 已带归档标记 → 无新候选
    expect(trimTurnToolBodies(first!, 0)).toBeNull();
  });
});

/**
 * R44 调用点不变量：回合内溢出压缩重建消息时，接回的「进展切片」取自当前
 * user 行之后（含更早 provider 的接力段），并经过配对裁剪保证 wire 合法。
 */
describe("R44 回合内压缩进展切片 — 调用点形状", () => {
  const call = (id: string) => ({
    role: "assistant",
    content: "",
    tool_calls: [{ id, type: "function", function: { name: "shell_exec", arguments: "{}" } }],
  });

  it("孤立 tool 行（无配对 assistant）被丢弃，完整配对整段保留", () => {
    const progress = [
      call("c1"),
      { role: "tool", tool_call_id: "c1", name: "shell_exec", content: "r1" },
      { role: "tool", tool_call_id: "orphan", name: "shell_exec", content: "loose" },
      call("c2"),
      { role: "tool", tool_call_id: "c2", name: "shell_exec", content: "r2" },
    ];
    const kept = pruneUnpairedToolMessages(progress as never);
    expect(kept.map((m) => (m as { content: string }).content)).toEqual(["", "r1", "", "r2"]);
  });

  it("缺 tool 结果的 assistant 步骤整段丢弃（不产生 400 形态）", () => {
    const progress = [
      call("a"),
      { role: "tool", tool_call_id: "a", name: "shell_exec", content: "ok" },
      call("b"), // 结果尚未产生（provider 在工具执行前失败）
    ];
    const kept = pruneUnpairedToolMessages(progress as never);
    expect(kept).toHaveLength(2);
    expect((kept[1] as { tool_call_id: string }).tool_call_id).toBe("a");
  });
});
