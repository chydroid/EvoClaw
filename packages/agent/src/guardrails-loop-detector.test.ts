import { describe, it, expect } from "vitest";
import {
  ToolCallLoopDetector,
  PROGRESS_RESET_TOOLS,
} from "./guardrails";

type Step = [toolName: string, success: boolean, result: string];

/** 依次喂入工具调用，返回每步的检测结果。 */
function run(detector: ToolCallLoopDetector, steps: Step[]) {
  return steps.map(([toolName, success, result]) => detector.check(toolName, {}, success, result));
}

describe("ToolCallLoopDetector — identical_cycle（hermes oh-my-pi#10521 对齐）", () => {
  it("交替 A,B 循环不足 3 个完整周期时不告警", () => {
    const d = new ToolCallLoopDetector();
    // 2 laps（A,B,A,B）+ 一次 A：历史长度 5 < 2×3，窗口不够。
    // 结果交替变化（r_a/r_b）→ 不会先被 no_progress 抢报。
    const results = run(d, [
      ["tool_a", true, "r_a"],
      ["tool_b", true, "r_b"],
      ["tool_a", true, "r_a"],
      ["tool_b", true, "r_b"],
      ["tool_a", true, "r_a"],
    ]);
    expect(results.every(r => r.detection === "none")).toBe(true);
  });

  it("交替 A,B 循环 3 个完整周期时告警（默认 warn 阈值）", () => {
    const d = new ToolCallLoopDetector();
    const results = run(d, [
      ["tool_a", true, "r_a"],
      ["tool_b", true, "r_b"],
      ["tool_a", true, "r_a"],
      ["tool_b", true, "r_b"],
      ["tool_a", true, "r_a"],
      ["tool_b", true, "r_b"], // 第 6 次 = 3 laps → warn
    ]);
    expect(results[5]).toMatchObject({ detection: "identical_cycle", action: "warn", count: 3 });
    // warn 消息标注周期长度（尾部工具序列仅 halt 消息携带）
    expect(results[5]!.message).toContain("2 步周期");
  });

  it("交替 A,B 循环 5 个完整周期时 steer（★ R14 hermes #96247：identical-call 家族不再 halt 终结 turn）", () => {
    const d = new ToolCallLoopDetector();
    const steps: Step[] = [];
    for (let lap = 0; lap < 5; lap++) {
      steps.push(["tool_a", true, "r_a"], ["tool_b", true, "r_b"]);
    }
    const results = run(d, steps);
    const steer = results.find(r => r.action === "steer");
    expect(steer).toMatchObject({ detection: "identical_cycle", count: 5 });
    // steer 文案带换招指令（不再「已停止循环」）
    expect(steer!.message).toContain("换一种方法");
  });

  it("结果与工具序列都在变化时不判为周期循环（no_progress 与 cycle 均不误报）", () => {
    const d = new ToolCallLoopDetector();
    const results = run(d, [
      ["tool_a", true, "r1"],
      ["tool_b", true, "r2"],
      ["tool_a", true, "r3"],
      ["tool_b", true, "r4"],
      ["tool_a", true, "r5"],
      ["tool_b", true, "r6"],
    ]);
    expect(results.every(r => r.detection === "none")).toBe(true);
  });
});

describe("ToolCallLoopDetector — web_search_cap（hermes LoopCapConfig 对齐）", () => {
  it("web_search 类工具达到硬顶 50 前放行，第 51 次阻断", () => {
    const d = new ToolCallLoopDetector();
    const results: import("./guardrails").ToolLoopCheckResult[] = [];
    for (let i = 1; i <= 50; i++) {
      results.push(d.check("web_search", { q: `q${i}` }, true, `res${i}`));
    }
    expect(results.every(r => r.detection === "none")).toBe(true);
    const over = d.check("web_search", { q: "q51" }, true, "res51");
    expect(over).toMatchObject({ detection: "web_search_cap", action: "halt", count: 51, threshold: 50 });
  });

  it("计数按工具名归并（web_search 与 web_fetch 共享硬顶）", () => {
    const d = new ToolCallLoopDetector({ maxWebSearchesPerTurn: 3 });
    const steps: Step[] = [
      ["web_search", true, "a"],
      ["web_fetch", true, "b"],
      ["web_fetch", true, "c"],
    ];
    const results = run(d, steps);
    expect(results.every(r => r.detection === "none")).toBe(true);
    // 第 4 次检索（无论叫 web_search 还是 web_fetch）超限阻断
    const over = d.check("web_search", {}, true, "d");
    expect(over).toMatchObject({ detection: "web_search_cap", action: "halt" });
  });

  it("已合并的检索工具不再单独计数（scrapling_fetch / browser_search 已不存在）", () => {
    // 合并后抓取类能力并入 web_fetch（action=fetch/stealth/json）、
    // 浏览器搜索并入 web_search（action=browser）——硬顶只看工具名，
    // 因此旧名字既不会出现，也不会被重复计数。
    const d = new ToolCallLoopDetector({ maxWebSearchesPerTurn: 1 });
    expect(d.check("web_fetch", {}, true, "a").detection).toBe("none");
    expect(d.check("web_fetch", {}, true, "b").detection).toBe("web_search_cap");
  });

  it("maxWebSearchesPerTurn=0 表示不限制", () => {
    const d = new ToolCallLoopDetector({ maxWebSearchesPerTurn: 0 });
    const results = run(d, Array.from({ length: 60 }, (_, i) => ["web_search", true, `r${i}`] as Step));
    expect(results.every(r => r.detection === "none")).toBe(true);
  });
});

describe("ToolCallLoopDetector — 成功 mutation 进度重置（hermes PROGRESS_RESET 语义）", () => {
  it("成功 shell_exec 清空精确/同名失败计数（改完再跑是新实验）", () => {
    const d = new ToolCallLoopDetector();
    // 同一调用失败 2 次 → 第 2 次触发 exact_failure 告警
    const r1 = d.check("deploy_tool", { v: "1" }, false, "boom");
    const r2 = d.check("deploy_tool", { v: "1" }, false, "boom");
    expect(r1!.detection).toBe("none");
    expect(r2!).toMatchObject({ detection: "exact_failure", action: "warn" });
    // 成功 mutation（PROGRESS_RESET_TOOLS）重置
    const r3 = d.check("shell_exec", { cmd: "fix" }, true, "ok");
    expect(r3!.detection).toBe("none");
    // 失败计数从 1 重新起算 → 不再告警
    const r4 = d.check("deploy_tool", { v: "1" }, false, "boom");
    expect(r4!.detection).toBe("none");
    expect(d.getExactFailureCount("deploy_tool", { v: "1" })).toBe(1);
  });

  it("成功 mutation 同时重置停滞计数（consecutiveSameResults）", () => {
    const d = new ToolCallLoopDetector();
    const same = "identical-output";
    const steps: Step[] = [
      ["read_tool", true, same],
      ["read_tool", true, same], // 连续相同 1 次
      ["file_write", true, "wrote"], // PROGRESS_RESET：清空停滞状态
      ["read_tool", true, same], // 计数重新开始，不构成 no_progress
    ];
    const results = run(d, steps);
    expect(results.every(r => r.detection === "none")).toBe(true);
  });

  it("PROGRESS_RESET_TOOLS 覆盖文件/shell/办公文档/浏览器动作与复合工具", () => {
    expect(PROGRESS_RESET_TOOLS.has("shell_exec")).toBe(true);
    expect(PROGRESS_RESET_TOOLS.has("file_write")).toBe(true);
    expect(PROGRESS_RESET_TOOLS.has("document")).toBe(true);
    expect(PROGRESS_RESET_TOOLS.has("browser_act")).toBe(true);
    // 复合工具：任一 action 成功都意味着世界状态可能已改变
    expect(PROGRESS_RESET_TOOLS.has("email")).toBe(true);
    expect(PROGRESS_RESET_TOOLS.has("scheduler")).toBe(true);
    expect(PROGRESS_RESET_TOOLS.has("git")).toBe(true);
    expect(PROGRESS_RESET_TOOLS.has("kanban")).toBe(true);
    expect(PROGRESS_RESET_TOOLS.has("skill_manage")).toBe(true);
    expect(PROGRESS_RESET_TOOLS.has("music")).toBe(true);
    expect(PROGRESS_RESET_TOOLS.has("video")).toBe(true);
    // 只读工具不在重置集合（重复读不应清空失败证据）
    expect(PROGRESS_RESET_TOOLS.has("file_read")).toBe(false);
    expect(PROGRESS_RESET_TOOLS.has("web_search")).toBe(false);
  });
});

describe("ToolCallLoopDetector — resetTurn 清场", () => {
  it("resetTurn 后 web_search 计数与周期历史全部清零", () => {
    const d = new ToolCallLoopDetector({ maxWebSearchesPerTurn: 2 });
    d.check("web_search", { q: "1" }, true, "r1");
    d.check("web_search", { q: "2" }, true, "r1");
    // 3 次超限阻断
    expect(d.check("web_search", { q: "3" }, true, "r1")).toMatchObject({ detection: "web_search_cap", action: "halt" });
    d.resetTurn();
    // 新 turn：计数归零，前 2 次放行
    expect(d.check("web_search", { q: "1" }, true, "r1").detection).toBe("none");
    expect(d.check("web_search", { q: "2" }, true, "r1").detection).toBe("none");
    expect(d.check("web_search", { q: "3" }, true, "r1").detection).toBe("web_search_cap");
  });
});

describe("ToolCallLoopDetector — R14 hermes #96247：identical-call steer + beforeCall 拒绝", () => {
  it("exact_failure 达到阈值返回 steer（不再 halt 终结 turn）", () => {
    const d = new ToolCallLoopDetector(); // 默认 exactFailureHaltAfter=5
    const results: import("./guardrails").ToolLoopCheckResult[] = [];
    for (let i = 1; i <= 4; i++) {
      results.push(d.check("api_call", { url: "x" }, false, "boom"));
    }
    // 第 2 次起 warn（exactFailureWarnAfter=2），第 4 次仍非 steer
    expect(results[1]).toMatchObject({ detection: "exact_failure", action: "warn" });
    expect(results[3]!.action).toBe("warn");
    // 第 5 次达到阈值 → steer（hermes 旧行为是 halt）
    const steer = d.check("api_call", { url: "x" }, false, "boom");
    expect(steer).toMatchObject({ detection: "exact_failure", action: "steer", count: 5 });
    expect(steer.message).toContain("换一种方法");
  });

  it("beforeCall：阈值前放行，阈值后拒绝同参调用且计数递增", () => {
    const d = new ToolCallLoopDetector();
    for (let i = 1; i <= 5; i++) {
      d.check("deploy", { v: "1" }, false, "fail"); // 5 次同参失败
    }
    expect(d.beforeCall("deploy", { v: "1" })).toMatchObject({
      action: "steer",
      detection: "exact_failure",
      count: 6, // 拒绝本身使计数递增（hermes 同款：忽略 steer 的重发读到更大计数）
    });
    expect(d.beforeCall("deploy", { v: "1" })).toMatchObject({ count: 7 });
    // 不同参数放行（steer 指令就是「换参数」——换参后是新的实验）
    expect(d.beforeCall("deploy", { v: "2" })).toBeNull();
    // 其他工具不受影响
    expect(d.beforeCall("file_read", { path: "a" })).toBeNull();
  });

  it("no_progress 与 identical_cycle 达到阈值均 steer", () => {
    // no_progress（默认阈值 5）：consecutiveSameResults 在第 N 次调用 = N-1，
    // 故 steer 在第 6 次调用触发。
    const d1 = new ToolCallLoopDetector();
    let r = d1.check("reader", {}, true, "same");
    for (let i = 0; i < 5; i++) r = d1.check("reader", {}, true, "same");
    expect(r).toMatchObject({ detection: "no_progress", action: "steer", count: 5 });

    // identical_cycle（默认阈值 5 laps）
    const d2 = new ToolCallLoopDetector();
    let c = d2.check("a", {}, true, "ra");
    for (let lap = 0; lap < 4; lap++) {
      c = d2.check("b", {}, true, "rb");
      c = d2.check("a", {}, true, "ra");
    }
    c = d2.check("b", {}, true, "rb");
    expect(c).toMatchObject({ detection: "identical_cycle", action: "steer", count: 5 });
  });

  it("same_tool_failure（不同参数反复失败）保留 halt 语义", () => {
    const d = new ToolCallLoopDetector(); // 默认 sameToolFailureHaltAfter=8
    let r: import("./guardrails").ToolLoopCheckResult;
    for (let i = 1; i <= 8; i++) {
      r = d.check("tool", { attempt: i }, false, `fail-${i}`); // 不同参数
    }
    expect(r).toMatchObject({ detection: "same_tool_failure", action: "halt", count: 8 });
  });

  it("hardStopEnabled=false 时 beforeCall 恒放行、阈值检测不产生 steer", () => {
    const d = new ToolCallLoopDetector({ hardStopEnabled: false });
    for (let i = 1; i <= 6; i++) d.check("x", { a: 1 }, false, "fail");
    expect(d.beforeCall("x", { a: 1 })).toBeNull();
    // steer 检测受 hardStopEnabled 门控 → 只有 warn 级结果
    expect(d.check("x", { a: 1 }, false, "fail").action).toBe("warn");
  });
});

describe("ToolCallLoopDetector — ★ R16 同参同果 stub + 轮询器豁免（hermes tool_guardrails 对位）", () => {
  const big = "X".repeat(500); // > 200 字符阈值，stub 才有收益

  it("第 2 次同参同果起返回引用 stub；首调返回 null", () => {
    const d = new ToolCallLoopDetector();
    d.check("process_manage", { action: "poll" }, true, big, "tc-1");
    expect(d.resultReferenceStub("process_manage", { action: "poll" })).toBeNull();
    d.check("process_manage", { action: "poll" }, true, big, "tc-2");
    const stub = d.resultReferenceStub("process_manage", { action: "poll" });
    expect(stub).not.toBeNull();
    expect(stub!).toContain("结果未变化");
    expect(stub!).toContain("第 3 次调用");
    // stub 本身远小于原文
    expect(stub!.length).toBeLessThan(big.length);
  });

  it("结果变短于 200 字符时不去重（stub 本身比原文长）", () => {
    const d = new ToolCallLoopDetector();
    d.check("t", {}, true, "ok", "a");
    d.check("t", {}, true, "ok", "b");
    expect(d.resultReferenceStub("t", {})).toBeNull();
  });

  it("结果已变化时 streak 重置，不再出 stub", () => {
    const d = new ToolCallLoopDetector();
    d.check("t", {}, true, big, "a");
    d.check("t", {}, true, big, "b");
    d.check("t", {}, true, "Y".repeat(500), "c");
    expect(d.resultReferenceStub("t", {})).toBeNull();
  });

  it("持久化路径登记后 stub 附回读入口（防悬空）", () => {
    const d = new ToolCallLoopDetector();
    d.check("t", {}, true, big, "tc-first");
    d.recordPersistedResult("tc-first", "/tmp/evoclaw-results/tc-first.txt");
    d.check("t", {}, true, big, "tc-2");
    const stub = d.resultReferenceStub("t", {});
    expect(stub).toContain("/tmp/evoclaw-results/tc-first.txt");
  });

  it("轮询器（process_manage / *_get_result / *_poll）豁免 no_progress 告警", () => {
    const d = new ToolCallLoopDetector();
    const results = [
      d.check("process_manage", {}, true, "still running"),
      d.check("process_manage", {}, true, "still running"),
      d.check("process_manage", {}, true, "still running"),
      d.check("subagent_get_result", {}, true, "same"),
      d.check("subagent_get_result", {}, true, "same"),
      d.check("subagent_get_result", {}, true, "same"),
      d.check("queue_poll", {}, true, "empty"),
      d.check("queue_poll", {}, true, "empty"),
      d.check("queue_poll", {}, true, "empty"),
    ];
    // 全部保持 none：轮询同参同果是合法语义
    expect(results.every((r) => r.detection === "none")).toBe(true);
    // 非轮询工具同参同果连续 3 次达到 warnAfter=2 判 no_progress
    // （选 read_file——shell_exec 成功走 PROGRESS_RESET 会清零计数）
    const other = new ToolCallLoopDetector();
    other.check("read_file", {}, true, "out");
    other.check("read_file", {}, true, "out");
    expect(other.check("read_file", {}, true, "out").detection).toBe("no_progress");
  });

  it("resetTurn 清零 streak 与持久化台账", () => {
    const d = new ToolCallLoopDetector();
    d.check("t", {}, true, big, "a");
    d.check("t", {}, true, big, "b");
    d.resetTurn();
    expect(d.resultReferenceStub("t", {})).toBeNull();
  });
});

describe("ToolCallLoopDetector — ★ R17 成功重放 + 限流 + failure-tolerant（hermes tool_guardrails 对位）", () => {
  const big = "X".repeat(500);

  it("有副作用工具同参成功 ×3 起 warn、×5 起 steer（hermes #137170 successful-replay）", () => {
    const d = new ToolCallLoopDetector();
    const r = [
      d.check("file_write", { path: "/a.txt" }, true, big),
      d.check("file_write", { path: "/a.txt" }, true, big),
      d.check("file_write", { path: "/a.txt" }, true, big),
    ];
    expect(r[2].detection).toBe("identical_success_streak"); // 第 3 次（≥3 warn）
    expect(r[2].action).toBe("warn");
    const r5 = [
      d.check("file_write", { path: "/a.txt" }, true, big), // 4
      d.check("file_write", { path: "/a.txt" }, true, big), // 5 → steer
    ];
    expect(r5[1].detection).toBe("identical_success_streak");
    expect(r5[1].action).toBe("steer");
  });

  it("无副作用工具（file_read）同参成功重放不触发成功重放检测（no-effect 白名单豁免）", () => {
    const d = new ToolCallLoopDetector();
    const r = [
      d.check("file_read", { path: "/a.txt" }, true, big),
      d.check("file_read", { path: "/a.txt" }, true, big),
      d.check("file_read", { path: "/a.txt" }, true, big),
      d.check("file_read", { path: "/a.txt" }, true, big),
      d.check("file_read", { path: "/a.txt" }, true, big),
    ];
    // file_read 属 no-effect 白名单：成功重放不算（字节级相同结果由 no_progress 家族管）
    expect(r.every((x) => x.detection !== "identical_success_streak")).toBe(true);
  });

  it("只读 action 复合工具同参成功重放豁免（hermes _READ_ONLY_ACTIONS）", () => {
    const d = new ToolCallLoopDetector();
    const r = [
      d.check("kanban", { action: "list", boardId: "b" }, true, big),
      d.check("kanban", { action: "list", boardId: "b" }, true, big),
      d.check("kanban", { action: "list", boardId: "b" }, true, big),
    ];
    expect(r.every((x) => x.detection !== "identical_success_streak")).toBe(true);
  });

  it("限流失败计入 exact 同参 streak 但豁免「换招」warn（hermes f398febd545）", () => {
    const d = new ToolCallLoopDetector();
    const throttle = JSON.stringify({ success: false, status: 429, retryAfter: 30, error: "rate limit exceeded" });
    const r = [
      d.check("web_fetch", { url: "https://x" }, false, throttle), // 1
      d.check("web_fetch", { url: "https://x" }, false, throttle), // 2 → 限流，exact warn 被抑制（hermes f398febd545）
      d.check("web_fetch", { url: "https://x" }, false, throttle), // 3
    ];
    // 限流失败不出 exact_failure warn（冷却后重试是正确动作），但 exact streak 照常累计
    expect(r.every((x) => x.detection !== "exact_failure")).toBe(true);
    // 对照：非限流失败第 2 次即出 exact warn
    const d2 = new ToolCallLoopDetector();
    const fail = JSON.stringify({ success: false, error: "boom" });
    const r2 = [
      d2.check("web_fetch", { url: "https://y" }, false, fail),
      d2.check("web_fetch", { url: "https://y" }, false, fail),
    ];
    expect(r2[1].detection).toBe("exact_failure");
    expect(r2[1].action).toBe("warn");
  });

  it("failure-tolerant 工具（shell_exec）不同参数反复失败不出 halt（hermes FAILURE_TOLERANT）", () => {
    const d = new ToolCallLoopDetector();
    let last;
    for (let i = 0; i < 10; i++) {
      last = d.check("shell_exec", { command: `test -n ${i}` }, false, "exit 1");
    }
    // same_tool_failure 达 8 次阈值——shell_exec 是诊断型工具，只 warn 不 halt
    expect(last.detection).toBe("same_tool_failure");
    expect(last.action).not.toBe("halt");
  });

  it("beforeCall：成功重放达阈值后同参调用被拒绝（hermes argument-only replay 门）", () => {
    const d = new ToolCallLoopDetector();
    for (let i = 0; i < 5; i++) {
      // 同参同果成功：去标识字段后指纹不变，streak 累加（第 5 次出 steer）
      d.check("file_write", { path: "/a.txt" }, true, JSON.stringify({ ok: true, n: 1 }));
    }
    // beforeCall 拒绝：第 6 次同参调用（hermes argument-only replay 门）
    const refusal = d.beforeCall("file_write", { path: "/a.txt" });
    expect(refusal).not.toBeNull();
    expect(refusal!.detection).toBe("identical_success_streak");
    expect(refusal!.action).toBe("steer");
  });
});

describe("ToolCallLoopDetector — ★ R18 execute_code 簿记剥离 + 不同签名计数 + 子代理硬顶 + live-UI 豁免", () => {
  it("execute_code 结果剥 durationMs + kernel.execution_count 后同代码重放形成同参同果 streak（hermes _without_execute_code_metadata 对位）", () => {
    const d = new ToolCallLoopDetector();
    const body = "x".repeat(300); // >= 200 字符才进 stub
    const base = { success: true, exitCode: 0, stdout: body, stderr: "", kernel: { mode: "session", reused: true, execution_count: 1, state_reset: false }, persistent: true };
    // 第一次：基线
    let r = d.check("execute_code", { code: "print(1)" }, true, JSON.stringify({ ...base, durationMs: 12 }));
    expect(r.detection).toBe("none");
    // 第二次：同代码重放，簿记字段变了（durationMs/execution_count）但剥后哈希相同 → streak 累加
    r = d.check("execute_code", { code: "print(1)" }, true, JSON.stringify({ ...base, durationMs: 25, kernel: { mode: "session", reused: true, execution_count: 2, state_reset: false } }));
    expect(r.detection).toBe("none");
    // 同参同果 streak 已形成 → 结果引用 stub 可用（旧实现因簿记字段每次必变，streak 永不形成）
    const stub = d.resultReferenceStub("execute_code", { code: "print(1)" });
    expect(stub).not.toBeNull();
  });

  it("execute_code 剥簿记不影响其他工具的 durationMs 键（其他工具原样哈希）", () => {
    const d = new ToolCallLoopDetector();
    const a = d.check("shell_exec", { command: "x" }, true, JSON.stringify({ durationMs: 1, out: "same" }));
    const b = d.check("shell_exec", { command: "x" }, true, JSON.stringify({ durationMs: 999, out: "same" }));
    // shell_exec 不做簿记剥离：durationMs 变了 → 结果不同 → 无 no_progress
    expect(a.detection).toBe("none");
    expect(b.detection).toBe("none");
  });

  it("same_tool_failure 按不同签名计数：同参重复失败不喂大 halt（hermes _same_tool_failure_sigs）", () => {
    const d = new ToolCallLoopDetector({ sameToolFailureWarnAfter: 2 });
    // 同一参数（args {v:1}）失败 10 次 + 第二个参数失败 1 次：
    // 不同签名数 = 2，远低于 halt 阈值 8；旧实现 total 次数 = 11 会误 halt
    let last;
    for (let i = 0; i < 10; i++) last = d.check("mytool", { v: 1 }, false, "fail-1");
    last = d.check("mytool", { v: 2 }, false, "fail-2");
    expect(last.detection).toBe("same_tool_failure");
    expect(last.action).toBe("warn"); // 2 个不同签名 ≥ warn 阈值 2，但 < halt 8
    expect(last.count).toBe(2);
  });

  it("subagent_cap：delegate_task 批量 spawn 计入 tasks 总数，控制面 action 不计", () => {
    const d = new ToolCallLoopDetector({ maxSubagentsPerTurn: 4 });
    // 两次 spawn 共 4 个 task：计数到 4，未超顶（结果各异避免 no_progress 干扰）
    let r = d.check("delegate_task", { action: "spawn", tasks: [{ goal: "a" }, { goal: "b" }] }, true, "dispatched-ab");
    expect(r.detection).toBe("none");
    r = d.check("delegate_task", { action: "spawn", tasks: [{ goal: "c" }, { goal: "d" }] }, true, "dispatched-cd");
    expect(r.detection).toBe("none");
    // 控制面 action 不计数（结果同样各异）
    r = d.check("delegate_task", { action: "list" }, true, "running-ab-cd");
    expect(r.detection).toBe("none");
    // 第 5 个 task 超顶
    r = d.check("delegate_task", { action: "spawn", tasks: [{ goal: "e" }] }, true, "dispatched-e");
    expect(r).toMatchObject({ detection: "subagent_cap", action: "halt", count: 5, threshold: 4 });
  });

  it("live-UI 驱动工具（browser_* / *__browser_*）成功重放豁免（hermes _drives_live_ui）", () => {
    const d = new ToolCallLoopDetector();
    // browser_act 同参成功 ×5（旧实现会计入成功重放并在第 5 次 steer）
    for (let i = 0; i < 5; i++) {
      const r = d.check("browser_act", { action: "click", sel: "#x" }, true, JSON.stringify({ ok: true, ts: Date.now() + i }));
      expect(r.detection).toBe("none");
    }
    // MCP 侧 *__browser_navigate 同豁免
    const r2 = d.check("mcp__site__browser_navigate", { url: "https://x" }, true, "{}");
    expect(r2.detection).toBe("none");
  });
});
