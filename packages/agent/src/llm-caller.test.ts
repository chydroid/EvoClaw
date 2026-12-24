import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import * as fs from "fs";
import { isProviderSafetyRejection, nativeFetch, ProviderHealthTracker, buildOpenAITools, validateToolParams, describeAcceptedParameters, findUnknownToolArguments, listAcceptedParameterNames, flagUnknownToolArguments, normalizeToolParameters, lookupCachedToolResult, NO_RESULT_CACHE_TOOLS, parseStreamingResponse, tryCallLLM, callLLMOnce, extractClaimedFilePaths, reconcileClaimedAgainstReceipts, extractExecutedShellCommands, truncateToolResult, formatToolResultSummary, resolveToolTimeoutMs, resolveLlmRequestTimeoutMs, needsSyntaxProbe, probeDeliverableSyntax, runScriptSyntaxProbe, judgeCreativeTask, looksLikeWritePathRequest, computeDynamicToolLimitCached, pruneUnpairedToolMessages, getLiveProviderHealthSnapshot, resetLiveProviderCircuit } from "./llm-caller";
import { getProviderSkipList, resetProviderSkipList } from "./provider-skip-list";
import { FAILED_TURN_NOTICE } from "./turn-failure-copy";
import type { LLMCallerDeps } from "./llm-caller";

// ProviderSkipList 单例默认持久化到仓库 data/provider-skip-list.json（进程 cwd 相对）。
// 测试中 401 失败会把条目写进该文件（TTL 5 分钟），残留条目会让后续运行/并行
// 工作进程直接跳过同名 provider（sessionId 跨运行固定）→ 兜底盖码退化成
// unclassified。两道隔离：
//   ① 指向临时文件（isolateSkipList）——不写仓库 data/，也不读历史残留；
//   ② sessionId 每轮唯一（RUN_TAG）——任何来源的残留条目都匹配不上。
function isolateSkipList(): void {
  resetProviderSkipList();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-skiplist-"));
  getProviderSkipList({ filePath: path.join(tmpDir, "provider-skip-list.json") });
}

/** 每轮运行唯一的 tag：sessionId 带上它，杜绝跨运行的 skip list 残留命中。 */
const RUN_TAG = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

// ═══════════════════════════════════════════════════════════
// 测试套件：LLM Caller 安全过滤拒绝检测
// 覆盖：Mimo 等远程提供商返回的纯文本拒绝信息
// ═══════════════════════════════════════════════════════════

describe("llm-caller > isProviderSafetyRejection", () => {
  // TC-001: 精确匹配 Mimo 高风险拒绝文案
  it("TC-001: 应识别 Mimo 高风险拒绝文案", () => {
    expect(
      isProviderSafetyRejection(
        "The request was rejected because it was considered high risk",
      ),
    ).toBe(true);
  });

  // TC-002: 大小写不敏感
  it("TC-002: 大小写不敏感", () => {
    expect(
      isProviderSafetyRejection(
        "the request was rejected because it was considered high risk",
      ),
    ).toBe(true);
    expect(
      isProviderSafetyRejection(
        "THE REQUEST WAS REJECTED BECAUSE IT WAS CONSIDERED HIGH RISK",
      ),
    ).toBe(true);
  });

  // TC-003: 部分匹配
  it("TC-003: 应识别包含核心短语的拒绝文案", () => {
    expect(isProviderSafetyRejection("This request was considered high risk.")).toBe(true);
    expect(isProviderSafetyRejection("rejected due to safety concerns")).toBe(true);
    expect(isProviderSafetyRejection("content filter triggered")).toBe(true);
    expect(isProviderSafetyRejection("Your input was blocked by the filter")).toBe(true);
    expect(isProviderSafetyRejection("request was blocked")).toBe(true);
  });

  // TC-006: ★ v34 实证 —— DOTS3 网关把安全拒绝当正文返回（不是 4xx）
  it("TC-006: 识别网关以正文形式返回的安全拒绝", () => {
    expect(
      isProviderSafetyRejection(
        "DOTS3: Your request was rejected as a result of our safety system. " +
          "Your prompt may contain text that is not allowed by our safety system.",
      ),
    ).toBe(true);
  });

  // TC-007: 误报预算——正文里的普通叙述不触发
  it("TC-007: 正文中的技术性提及不算安全拒绝", () => {
    expect(isProviderSafetyRejection("这段代码里的 content_filter 字段是配置项。")).toBe(false);
    expect(isProviderSafetyRejection("我们讨论了 policy 引擎的设计。")).toBe(false);
  });

  // TC-004: 非拒绝文案不应误伤
  it("TC-004: 正常回复不应被识别为安全拒绝", () => {
    expect(isProviderSafetyRejection("信阳市平桥区明天日出 05:20，日落 19:35。")).toBe(false);
    expect(isProviderSafetyRejection("这是一个高风险投资，请谨慎。")).toBe(false);
    expect(isProviderSafetyRejection("")).toBe(false);
  });

  // TC-005: 空值处理
  it("TC-005: 空值/未定义值应返回 false", () => {
    expect(isProviderSafetyRejection(null)).toBe(false);
    expect(isProviderSafetyRejection(undefined)).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════
// 测试套件：nativeFetch 超时控制
// ═══════════════════════════════════════════════════════════

describe("llm-caller > nativeFetch", () => {
  it("应在指定超时时间内中断慢响应请求", async () => {
    const server = http.createServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200);
        res.end("ok");
      }, 500);
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      await expect(
        nativeFetch(`http://127.0.0.1:${port}/slow`, { timeout: 100 })
      ).rejects.toThrow(/timeout|aborted/i);
    } finally {
      server.close();
    }
  });

  it("v30-T1：provider 自身超时必须 reject 'Request timeout...'（而非被误判为外部取消）", async () => {
    // 回归根因：Node 的 abort 监听器回调参数是 Event 对象（reason 在
    // signal.reason 上）。旧实现把监听器参数当 reason 检查
    // （typeof reason === "string" / instanceof Error）→ 恒落入
    // externallyAborted 分支 → provider 自身超时被 reject 成 "Request aborted"
    // → error-classifier 按 ABORT（deliberate cancellation）快速返回「⏹️ 操作已取消。」，
    // failover/退避永不发生。修复后：内联定时器 signal.reason 携带
    // "Request timeout after Nms"，必须走 timeout 分支。
    const server = http.createServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200);
        res.end("late");
      }, 400);
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      let errMsg = "";
      try {
        await nativeFetch(`http://127.0.0.1:${port}/slow`, { timeout: 100 });
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }
      // 必须是 timeout 类文案，绝不能是外部取消文案
      expect(errMsg).toMatch(/^Request timeout after \d+ms$/);
      expect(errMsg).not.toMatch(/aborted/i);
    } finally {
      server.close();
    }
  }, 10_000);

  it("v30-T1：外部 AbortSignal 取消仍 reject 'Request aborted'（deliberate-cancel 语义不变）", async () => {
    const server = http.createServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200);
        res.end("late");
      }, 400);
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error("Session s aborted by user")), 20);
      let errMsg = "";
      try {
        // 不设 timeout：只由外部 signal 驱动，证明取消路径仍报 Request aborted
        await nativeFetch(`http://127.0.0.1:${port}/slow`, { signal: ac.signal });
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }
      expect(errMsg).toBe("Request aborted");
    } finally {
      server.close();
    }
  }, 10_000);

  it("正常响应不应被短超时误杀", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("pong");
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const res = await nativeFetch(`http://127.0.0.1:${port}/fast`, { timeout: 2000 });
      expect(res.ok).toBe(true);
      expect(await res.text()).toBe("pong");
    } finally {
      server.close();
    }
  });

  it("GAP-20：!ok 错误体在 64KB 处截断（fetch 层缓冲上限）", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("K".repeat(2 * 1024 * 1024)); // 2MB 错误体
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const res = await nativeFetch(`http://127.0.0.1:${port}/boom`);
      expect(res.ok).toBe(false);
      expect(res.status).toBe(500);
      const text = await res.text();
      // 上限 64KB + 最后一个 chunk 的超冲（loopback chunk 可达 ~64KB）
      expect(text.length).toBeLessThan(160 * 1024);
      expect(text.startsWith("K")).toBe(true);
    } finally {
      server.close();
    }
  });

  it("GAP-20：!ok 但错误体小于上限 → 完整保留", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end('{"error":"rate limited"}');
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const res = await nativeFetch(`http://127.0.0.1:${port}/rl`);
      expect(res.ok).toBe(false);
      expect(await res.text()).toBe('{"error":"rate limited"}');
    } finally {
      server.close();
    }
  });

  it("★ P0-5：streamBody 模式应在响应头到达后即 resolve，body 增量推送不等待尾部完整缓冲", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      // 分 5 个 chunk 逐步写入，每次间隔 80ms，模拟 LLM SSE
      res.write("data: {\"choices\":[{\"delta\":{\"content\":\"Hello\"}}]}\n\n");
      setTimeout(() => {
        res.write("data: {\"choices\":[{\"delta\":{\"content\":\" world\"}}]}\n\n");
      }, 80);
      setTimeout(() => {
        res.write("data: {\"choices\":[{\"delta\":{\"content\":\" from SSE\"}}]}\n\n");
      }, 160);
      setTimeout(() => {
        res.write("data: {\"choices\":[{\"delta\":{\"content\":\" chunks\"}}]}\n\n");
      }, 240);
      setTimeout(() => {
        res.write("data: [DONE]\n\n");
        res.end();
      }, 320);
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const t0 = Date.now();

    try {
      const res = await nativeFetch(`http://127.0.0.1:${port}/sse`, {
        timeout: 5000,
        streamBody: true,
      });
      // ★ 关键断言：resolve 只发生在收到响应头时，远早于最后一个 chunk 到达
      // 默认非流式模式下此时服务端还没写完全部数据
      const resolveMs = Date.now() - t0;
      expect(res.ok).toBe(true);
      expect(resolveMs, `resolve should occur early (got ${resolveMs}ms)`).toBeLessThan(250);

      // body 增量读取应不阻塞等待尾部完整缓冲
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      const received: string[] = [];
      let firstChunkMs = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!firstChunkMs) firstChunkMs = Date.now() - t0;
        received.push(decoder.decode(value, { stream: true }));
      }
      const allText = received.join("");
      expect(allText).toContain("Hello");
      expect(allText).toContain(" from SSE");
      expect(allText).toContain(" chunks");
      expect(allText).toContain("[DONE]");
      // 第一 chunk 应在 320ms 尾部之前到达
      expect(firstChunkMs, `first chunk should arrive early (got ${firstChunkMs}ms)`).toBeLessThan(250);

      // .text() 在 streamBody 模式下也可正常工作，且返回完整响应
      // （此时 stream 已 close，bodyCompleted 应已 resolve）
      const fullText = await res.text();
      expect(fullText).toContain("Hello");
      expect(fullText).toContain("[DONE]");
    } finally {
      server.close();
    }
  });

  it("★ P0-5：streamBody 模式下 .text()/.json() 在响应未结束时应能等到完整 buffer", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"first":"h"');
      setTimeout(() => {
        res.write(',"second":"w"}');
        res.end();
      }, 80);
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const res = await nativeFetch(`http://127.0.0.1:${port}/stream-json`, {
        timeout: 5000,
        streamBody: true,
      });
      // resolve 仅在收到头部发生，body 还没完 → .json() 必须等到 end
      const parsed = await res.json() as { first?: string; second?: string };
      expect(parsed.first).toBe("h");
      expect(parsed.second).toBe("w");
    } finally {
      server.close();
    }
  });

  it("★ P0-5：streamBody 模式下 res.on(error) 应注入到 body stream，不挂起 reader", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n");
      // 80ms 后主动 destroy socket 模拟连接中断
      setTimeout(() => {
        const err = new Error("socket hang up");
        res.destroy(err);
      }, 80);
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const t0 = Date.now();

    try {
      const res = await nativeFetch(`http://127.0.0.1:${port}/stream-error`, {
        timeout: 5000,
        streamBody: true,
      });
      expect(res.ok).toBe(true);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let partialText = "";
      let readFails = false;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          partialText += decoder.decode(value, { stream: true });
        }
      } catch {
        readFails = true;
      }
      // body 必须以失败终止，否则 consumer 会挂起
      expect(readFails, "reader.read() should reject after socket error").toBe(true);
      expect(partialText).toContain("partial");

      // .text() 也不应该挂，需以部分内容 resolve
      const finalText = await res.text();
      expect(finalText).toContain("partial");
    } finally {
      server.close();
    }
  });
});

// ═══════════════════════════════════════════════════════════
// 测试套件：ProviderHealthTracker 熔断与健康度评估
// ═══════════════════════════════════════════════════════════

describe("llm-caller > ProviderHealthTracker", () => {
  let tracker: ProviderHealthTracker;

  beforeEach(() => {
    tracker = new ProviderHealthTracker(2, 1000);
  });

  it("连续成功应重置失败计数", () => {
    tracker.recordFailure("p1");
    tracker.recordSuccess("p1");
    tracker.recordFailure("p1");
    expect(tracker.isTripped("p1")).toBe(false);
    tracker.recordFailure("p1");
    expect(tracker.isTripped("p1")).toBe(true);
  });

  it("熔断冷却后应恢复可用", async () => {
    tracker.recordFailure("p1");
    tracker.recordFailure("p1");
    expect(tracker.isTripped("p1")).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(tracker.isTripped("p1")).toBe(false);
  });

  it("应正确统计成功率与平均响应时间", () => {
    tracker.recordSuccess("p1", 100);
    tracker.recordSuccess("p1", 200);
    tracker.recordFailure("p1");

    const snap = tracker.getSnapshot("p1");
    expect(snap.totalSuccesses).toBe(2);
    expect(snap.totalFailures).toBe(1);
    expect(snap.consecutiveFailures).toBe(1);
    expect(snap.averageResponseMs).toBe(150);
    expect(snap.tripped).toBe(false);
  });

  it("reset 应清空指定 provider 状态", () => {
    tracker.recordFailure("p1");
    tracker.recordFailure("p1");
    tracker.reset("p1");
    expect(tracker.isTripped("p1")).toBe(false);
    expect(tracker.getSnapshot("p1").totalFailures).toBe(0);
  });
});

// ─── 回归：工具下发裁剪不得吃掉「创建/添加」类能力 ───
// 事故：「添加邮箱账户」因 email 组关键词缺「邮箱」而未激活该组，
// email_add_account 被静默裁剪，模型遂称「系统没有添加接口」。
describe("buildOpenAITools — 关键词激活不得吃掉创建类能力（回归）", () => {
  const mk = (names: string[]) =>
    new Map(names.map((n) => [n, { definition: { name: n, description: "d", parameters: {} }, handler: async () => ({}) }]));

  const REG = mk([
    "web_search", "web_fetch", "file_read", "file_write",
    "file_list", "file_delete", "shell_exec", "sequential_thinking",
    "skill_manage", "skill_list", "skill_view",
    "email", "scheduler", "kanban", "memory",
  ]);
  const sent = (msg?: string) =>
    buildOpenAITools(REG, msg, (fn) => fn()).map((t) => t.function.name as string);

  it("★ 说「添加邮箱账户」时 email 必须下发", () => {
    expect(sent("帮我添加邮箱账户 chydroid@163.com")).toContain("email");
  });

  it("★ 各种中文措辞下 email 都不丢失", () => {
    for (const msg of ["添加邮箱", "配置邮箱", "注册个邮箱", "把我的邮箱接进来",
                       "添加邮箱账号", "设置邮箱", "163邮箱", "imap 收信"]) {
      expect(sent(msg), `消息「${msg}」下发了 email`).toContain("email");
    }
  });

  it("★ 完全无关的消息也不会裁掉创建类工具（白名单兜底）", () => {
    const names = sent("今天天气怎么样");
    expect(names).toContain("email");
    expect(names).toContain("scheduler");
    expect(names).toContain("kanban");
    expect(names).toContain("file_write");
  });

  it("未激活的组内非创建类工具仍可被裁剪（保留裁剪省 token 的能力）", () => {
    // memory 在 memory 组且非创建类：无关消息下应被裁剪
    expect(sent("今天天气怎么样")).not.toContain("memory");
  });

  it("命中关键词时整组恢复下发", () => {
    expect(sent("发邮件给张三")).toContain("email");
    expect(sent("帮我记住这个约定")).toContain("memory");
  });

  it("checkFn 返回 false 的工具仍然不下发（白名单不覆盖可用性门禁）", () => {
    const reg = mk(["email", "web_search"]);
    reg.get("email")!.checkFn = () => false;
    const names = buildOpenAITools(reg, "添加邮箱", (fn) => fn()).map((t) => t.function.name as string);
    expect(names).not.toContain("email");
  });

  it("R28 agent 工具策略：被拒工具连定义都不下发（创建类白名单也不覆盖）", () => {
    const reg = mk(["email", "email_add_account", "scheduler", "shell_exec", "web_search"]);
    const denied = (name: string) => name === "email_add_account";
    const names = buildOpenAITools(reg, "添加邮箱并跑个命令", (fn) => fn(), undefined, undefined, denied)
      .map((t) => t.function.name as string);
    expect(names).toContain("email_add_account");
    expect(names).not.toContain("email");
    expect(names).not.toContain("scheduler");
    expect(names).not.toContain("shell_exec");
    expect(names).not.toContain("web_search");
  });
});

// ═══════════════════════════════════════════════════════════
// validateToolParams / buildOpenAITools — "Optional" 描述参数
// 不得进入 required 列表（回归：eval15 t13，shell_exec 的
// timeout/sandbox 描述含 "Optional" 却仍被当成必填，
// LLM 反复触发 "Missing required parameter" 空转 6+ 轮）
// ═══════════════════════════════════════════════════════════
describe("llm-caller > Optional 参数不进 required", () => {
  const SHELL_PARAMS = {
    command: { type: "string", description: "The shell command to execute." },
    cwd: { type: "string", description: "Optional working directory (default: workspace)" },
    timeout: { type: "string", description: "Optional timeout in seconds (default: 120, max: 1200)." },
    sandbox: { type: "boolean", description: "Optional. When true, execute via LocalSandboxBackend." },
  };
  const def = { definition: { name: "shell_exec", description: "Execute a shell command", parameters: SHELL_PARAMS }, handler: async () => ({}) };

  it("validateToolParams：缺省 Optional 参数不再报 Missing required", () => {
    const err = validateToolParams("shell_exec", { command: "ls" }, def.definition);
    expect(err).toBeNull();
  });

  it("validateToolParams：缺省必填参数仍报错", () => {
    const err = validateToolParams("shell_exec", {}, def.definition);
    expect(err).toMatch(/Missing required parameter "command"/);
  });

  it("buildOpenAITools：Optional 参数不进 required 列表，必填仍在", () => {
    const reg = new Map([["shell_exec", def]]);
    const out = buildOpenAITools(reg, "跑个命令", (fn) => fn());
    const fn = out.find((t) => t.function.name === "shell_exec")!;
    const required = (fn.function.parameters as { required: string[] }).required;
    expect(required).toContain("command");
    expect(required).not.toContain("cwd");
    expect(required).not.toContain("timeout");
    expect(required).not.toContain("sandbox");
  });

  it("显式 required:true 的描述不被 Optional 正则误放（必填标注优先）", () => {
    const p = { x: { type: "string", description: "Required field", required: true } };
    const reg = new Map([["t", { definition: { name: "t", description: "d", parameters: p }, handler: async () => ({}) }]]);
    const out = buildOpenAITools(reg, "m", (fn) => fn());
    const fn = out.find((t) => t.function.name === "t")!;
    expect((fn.function.parameters as { required: string[] }).required).toContain("x");
    expect(validateToolParams("t", {}, reg.get("t")!.definition)).toMatch(/Missing required parameter "x"/);
  });

  // ★ R29（hermes _sanitize_node legacy 提升）：stripNestedRequired 旧实现只删不升——
  //   嵌套 items.properties 里作者声明的 required:true 被静默丢弃（document-tools
  //   表格行/单元格子字段必填性对模型不可见）。现在删除前提升进父级 required 列表。
  it("R29：嵌套 required:true 提升进父级 required 列表（不再只删不升）", () => {
    const p = {
      rows: {
        type: "array",
        description: "table rows",
        items: {
          type: "object",
          properties: {
            text: { type: "string", required: true },
            note: { type: "string" },
          },
        },
      },
    };
    const reg = new Map([["t", { definition: { name: "t", description: "d", parameters: p }, handler: async () => ({}) }]]);
    const out = buildOpenAITools(reg, "m", (fn) => fn());
    const fn = out.find((t) => t.function.name === "t")!;
    const params = fn.function.parameters as { properties: Record<string, Record<string, unknown>> };
    const items = params.properties.rows.items as { required?: string[]; properties: Record<string, Record<string, unknown>> };
    expect(items.required).toEqual(["text"]);
    expect(items.properties.text.required).toBeUndefined(); // legacy 标志已剥（400 防护不回退）
    expect(items.properties.note.required).toBeUndefined();
  });

  it("R29：嵌套已有 required 数组时提升去重合并，非数组 required 仍剥除", () => {
    const p = {
      cfg: {
        type: "object",
        description: "config",
        required: ["a"],
        properties: {
          a: { type: "string", required: true },
          b: { type: "number", required: true },
          c: { type: "string", required: false },
        },
      },
    };
    const reg = new Map([["t", { definition: { name: "t", description: "d", parameters: p }, handler: async () => ({}) }]]);
    const out = buildOpenAITools(reg, "m", (fn) => fn());
    const fn = out.find((t) => t.function.name === "t")!;
    const params = fn.function.parameters as { properties: Record<string, Record<string, unknown>> };
    const cfg = params.properties.cfg as { required?: string[]; properties: Record<string, Record<string, unknown>> };
    expect(cfg.required).toEqual(["a", "b"]); // a 去重，b 提升，c(false) 不进
    expect(cfg.properties.c.required).toBeUndefined(); // required:false 也剥（Agnes 400 防护）
  });

  // ★ 2026-11-26 取证：62 次「Missing required parameter action for file_write」
  //   中，模型多数在收到旧文案（"Check the parameter types and required fields."）
  //   后原样重发。校验失败必须回一份**该工具当前真实接受的参数清单**，模型一次
  //   就能改对，而不是整段大文件内容再来一遍。
  it("★ 参数校验失败时能列出工具真实接受的参数名与类型（供错误回执）", () => {
    const lines = describeAcceptedParameters(def.definition);
    expect(lines).toContain("command: string [required]");
    expect(lines).toContain("cwd: string [optional]");
    expect(lines).toContain("sandbox: boolean [optional]");
    expect(lines).toHaveLength(4);
  });

  it("★ describeAcceptedParameters 渲染 enum 取值；空定义返回空数组", () => {
    const withEnum = describeAcceptedParameters({
      parameters: { action: { type: "string", enum: ["create", "edit"], required: false, default: "create" } },
    });
    expect(withEnum).toEqual(["action: string (create|edit) [optional]"]);
    expect(describeAcceptedParameters(undefined)).toEqual([]);
    expect(describeAcceptedParameters({})).toEqual([]);
  });

  // ★ 2026-11-26 取证（192 会话参数名普查）：模型会传 schema 未声明的键——
  //   next_thought_needed(1) / total_thoughts(1) / overwritable(1) / taskId(1) /
  //   nextThoughtNeeded(11)。旧实现静默忽略，模型以为生效按错误假设继续。
  //   对齐 hermes `flag_unknown_args`：不拒绝，但在结果里点名。
  it("★ 未声明参数名被识别（下划线内部键与已消化别名除外）", () => {
    const def = {
      parameters: {
        thought: { type: "string", required: true },
        totalThoughts: { type: "number", required: false },
      },
    };
    expect(
      findUnknownToolArguments(def, { thought: "x", total_thoughts: 3, next_thought_needed: false }),
    ).toEqual(["total_thoughts", "next_thought_needed"]);
    // 内部注入键（_signal/_sessionId）不算未知
    expect(findUnknownToolArguments(def, { thought: "x", _signal: {} })).toEqual([]);
    // 别名归一化已消化的键不算未知（workdir 就是 shell_exec 认的 cwd）
    expect(findUnknownToolArguments(def, { thought: "x", workdir: "sub" }, ["workdir"])).toEqual([]);
    expect(listAcceptedParameterNames(def)).toEqual(["thought", "totalThoughts"]);
  });

  it("★ 未声明参数写进结果 _warning，且排在最前（长结果头部截断不丢）", () => {
    const out = flagUnknownToolArguments(
      JSON.stringify({ success: true, content: "ok" }),
      "file_write",
      ["overwritable"],
      ["action", "path", "content"],
    );
    const parsed = JSON.parse(out) as Record<string, unknown>;
    expect(String(parsed._warning)).toContain("overwritable: not a parameter of file_write and was ignored");
    expect(String(parsed._warning)).toContain("Valid parameters: action, path, content");
    expect(out.startsWith("{\"_warning\":")).toBe(true);
    expect(parsed.success).toBe(true);
  });

  it("★ 包裹在 arguments 字段里的调用给出解包提示；非 JSON / 数组结果原样返回", () => {
    const wrapped = JSON.parse(
      flagUnknownToolArguments(JSON.stringify({ ok: 1 }), "t", ["arguments"], ["query"]),
    ) as Record<string, unknown>;
    expect(String(wrapped._warning)).toContain("Do not wrap the arguments");
    expect(flagUnknownToolArguments("plain text", "t", ["x"], ["y"])).toBe("plain text");
    expect(flagUnknownToolArguments("[1,2]", "t", ["x"], ["y"])).toBe("[1,2]");
    // 无未知参数 → 逐字返回（不重排 JSON）
    const untouched = JSON.stringify({ b: 1, a: 2 });
    expect(flagUnknownToolArguments(untouched, "t", [], ["b", "a"])).toBe(untouched);
  });
});

// ═══════════════════════════════════════════════════════════
// wrapped schema — 顶层 required 数组保留（回归 P1-2，2026-10-30）
// delegate_task 等 wrapped 风格工具：parameters = { type:"object",
// properties:{...}, required:[...] }。此前 normalizeToolParameters 解包时
// 丢弃顶层 required 数组，导致 tasks 被逐属性启发式误判为必填，
// action=list/steer/stop 等无参调用全部失败。
// ═══════════════════════════════════════════════════════════
describe("llm-caller > wrapped schema 顶层 required 数组保留", () => {
  // delegate_task 真实 schema：顶层 required:[] 表达"无参数无条件必填"
  const DELEGATE_DEF = {
    definition: {
      name: "delegate_task",
      description: "Delegate tasks to subagents",
      parameters: {
        type: "object",
        properties: {
          tasks: { type: "array", description: "Tasks to delegate" },
          action: { type: "string", description: "Optional action" },
          subagent_id: { type: "string", description: "Optional subagent" },
          message: { type: "string", description: "Optional message" },
        },
        required: [],
      },
    },
    handler: async () => ({}),
  };

  it("normalizeToolParameters 保留顶层 required 数组", () => {
    const norm = normalizeToolParameters(DELEGATE_DEF.definition.parameters);
    expect(norm.required).toEqual([]);
    expect(Object.keys(norm.properties)).toEqual(["tasks", "action", "subagent_id", "message"]);
  });

  it("validateToolParams：action=list 不带 tasks 不报错", () => {
    const err = validateToolParams("delegate_task", { action: "list" }, DELEGATE_DEF.definition);
    expect(err).toBeNull();
  });

  it("validateToolParams：空参数不报错", () => {
    const err = validateToolParams("delegate_task", {}, DELEGATE_DEF.definition);
    expect(err).toBeNull();
  });

  it("buildOpenAITools：顶层 required:[] → required 列表为空", () => {
    const reg = new Map([["delegate_task", DELEGATE_DEF]]);
    const out = buildOpenAITools(reg, "delegate", (fn) => fn());
    const fn = out.find((t) => t.function.name === "delegate_task")!;
    const required = (fn.function.parameters as { required: string[] }).required;
    expect(required).toEqual([]);
    expect(required).not.toContain("tasks");
  });

  it("wrapped schema 顶层 required:[\"tasks\"] → tasks 进 required 列表", () => {
    const def = {
      definition: {
        name: "wrapped_req",
        description: "d",
        parameters: {
          type: "object",
          properties: {
            tasks: { type: "array", description: "Tasks" },
            action: { type: "string", description: "Optional action" },
          },
          required: ["tasks"],
        },
      },
      handler: async () => ({}),
    };
    const reg = new Map([["wrapped_req", def]]);
    const out = buildOpenAITools(reg, "m", (fn) => fn());
    const fn = out.find((t) => t.function.name === "wrapped_req")!;
    const required = (fn.function.parameters as { required: string[] }).required;
    expect(required).toEqual(["tasks"]);
    expect(required).not.toContain("action");
    // 缺 tasks 应报错
    expect(validateToolParams("wrapped_req", { action: "list" }, def.definition)).toMatch(/Missing required parameter "tasks"/);
  });
});

// ═══════════════════════════════════════════════════════════
// formatToolResultSummary — 信息性退出码不得显示为「命令失败」
// 事故（v34 同类）：shell_exec 已给 grep/diff/test 的 1 标 non_error_exit +
// exit_code_meaning，但进度行仍按 success:false 渲染「❌ 命令失败」，
// 在 UI 层把刚消掉的误判又加回来。
// ═══════════════════════════════════════════════════════════
describe("formatToolResultSummary — 信息性退出码", () => {
  it("non_error_exit 显示完成 + 语义，不显示失败", () => {
    const out = formatToolResultSummary(
      "shell_exec",
      { command: "grep -c foo f" },
      JSON.stringify({ success: false, exitCode: 1, non_error_exit: true, exit_code_meaning: "没有匹配（不是错误）", output: "" }),
    );
    expect(out).toContain("✅");
    expect(out).toContain("没有匹配");
    expect(out).not.toContain("❌");
  });

  it("真失败仍然显示失败", () => {
    const out = formatToolResultSummary(
      "shell_exec",
      { command: "python x.py" },
      JSON.stringify({ success: false, exitCode: 127, error: "command not found" }),
    );
    expect(out).toContain("❌");
  });

  it("退出码 0 正常完成不带语义括号", () => {
    const out = formatToolResultSummary(
      "shell_exec",
      { command: "node x.js" },
      JSON.stringify({ success: true, exitCode: 0, output: "ok" }),
    );
    expect(out).toContain("✅ 命令完成");
    expect(out).not.toContain("（");
  });
});

// ═══════════════════════════════════════════════════════════
// truncateToolResult — JSON 结构感知截断（回归 2026-10-28）
// 事故：list_inbox 22K 字符被旧的"首尾拼接"截断，模型只能看到头尾两段邮件，
// 中间整段丢失，邮箱整理摘要因此不完整。改为保留前 N 条完整元素 + 总数标记。
// ═══════════════════════════════════════════════════════════
describe("truncateToolResult — JSON 结构感知截断", () => {
  it("短结果原样返回", () => {
    expect(truncateToolResult("short", 100)).toBe("short");
  });

  it("JSON 对象里的数组：保留前 N 条完整元素 + 总数标记", () => {
    const emails = Array.from({ length: 50 }, (_, i) => ({
      uid: `u${i}`,
      subject: `主题${i}`,
      from: "a@b.c",
      snippet: "x".repeat(200),
    }));
    const text = JSON.stringify({ success: true, emails, account: { id: "acct-1" } });
    const out = truncateToolResult(text, 2000);
    expect(out.length).toBeLessThan(2400); // 标记允许小幅超出预算
    expect(out).toContain("共 50 条");

    const jsonPart = out.split("...[结果过长已截断")[0];
    const parsed = JSON.parse(jsonPart) as { emails: Array<Record<string, unknown>> };
    expect(parsed.emails.length).toBeLessThan(emails.length);
    // 保留的条目必须完整（不是残片）
    for (const e of parsed.emails.slice(0, -1)) {
      expect(String(e.uid)).toMatch(/^u\d+$/);
      expect(String(e.snippet).length).toBe(200);
    }
    // 末尾是总数标记字符串
    expect(String(parsed.emails[parsed.emails.length - 1])).toContain("仅保留前");
  });

  it("root 为数组时同样按结构截断", () => {
    const text = JSON.stringify(Array.from({ length: 50 }, (_, i) => ({ i, v: "x".repeat(100) })));
    const out = truncateToolResult(text, 1500);
    expect(out).toContain("共 50 条");
    const jsonPart = out.split("...[结果过长已截断")[0];
    const parsed = JSON.parse(jsonPart) as Array<Record<string, unknown>>;
    expect(parsed.length).toBeLessThan(50);
    expect(String(parsed[parsed.length - 1])).toContain("共 50 条");
  });

  it("不超预算的 JSON 原样返回", () => {
    const text = JSON.stringify({ success: true, emails: [{ uid: "1", subject: "s" }] });
    expect(truncateToolResult(text, 1000)).toBe(text);
  });

  it("非法 JSON（shell 输出）：保留头部，尾部丢弃并如实告知", () => {
    const text = "a".repeat(5000);
    const out = truncateToolResult(text, 1000);
    expect(out.startsWith("a".repeat(840))).toBe(true); // budget = 1000 - 160
    expect(out).toContain("尾部");
    expect(out).toContain("已丢弃");
    expect(out.length).toBeLessThan(1200);
  });

  it("exec JSON：只压缩 output，exitCode/error 与输出尾部保留", () => {
    const output = "HEAD\n" + "x".repeat(20000) + "\nTAIL: 2 failures";
    const text = JSON.stringify({
      success: false,
      exitCode: 2,
      output,
      stderr: "AssertionError",
      error: "test suite failed",
      command: "node test.js",
      cwd: "/ws",
    });
    const out = truncateToolResult(text, 5000);
    const parsed = JSON.parse(out) as Record<string, unknown>;
    expect(parsed.success).toBe(false);
    expect(parsed.exitCode).toBe(2);
    expect(parsed.stderr).toBe("AssertionError");
    expect(parsed.error).toBe("test suite failed");
    expect(parsed.command).toBe("node test.js");
    expect(String(parsed.output)).toContain("TAIL: 2 failures");
    expect(String(parsed.output)).toContain("[OUTPUT TRUNCATED -");
  });
});

describe("resolveToolTimeoutMs — 声明 deadline 地板", () => {
  it("shell_exec 的 timeout 参数抬高外层超时（+5s 宽限）", () => {
    expect(resolveToolTimeoutMs("shell_exec", { timeout: 600 })).toBe(605_000);
    expect(resolveToolTimeoutMs("shell_exec", { timeout: 1200 })).toBe(1_205_000);
  });

  it("未声明/低于地板时至少 300s；上限 1260s", () => {
    expect(resolveToolTimeoutMs("shell_exec", {})).toBe(300_000);
    expect(resolveToolTimeoutMs("shell_exec", { timeout: 30 })).toBe(300_000);
    expect(resolveToolTimeoutMs("shell_exec", { timeout: 99999 })).toBe(1_260_000);
  });

  it("其他工具维持原超时：浏览器 300s，普通 30s", () => {
    expect(resolveToolTimeoutMs("browser_navigate", {})).toBe(300_000);
    expect(resolveToolTimeoutMs("file_read", {})).toBe(30_000);
  });

  it("process_manage 的 wait 上限 300s 不被 30s 默认超时截断", () => {
    expect(resolveToolTimeoutMs("process_manage", { action: "wait", timeout: 300 })).toBe(310_000);
  });
});

// ═══════════════════════════════════════════════════════════
// 工具结果缓存豁免（回归：eval15 t01，shell_exec 修复后重跑
// 命中修复前的旧输出，误判「修复无效」空转 5+ 轮）
// ═══════════════════════════════════════════════════════════
describe("lookupCachedToolResult — 副作用工具豁免", () => {
  const cache = new Map([
    ["shell_exec:{\"command\":\"node x.js add 3 4\"}", { result: '{"success":true,"output":"7"}', timestamp: Date.now() }],
    ["file_read:{\"path\":\"x.js\"}", { result: "abc", timestamp: Date.now() }],
  ]);

  it("NO_RESULT_CACHE_TOOLS 覆盖命令执行类工具", () => {
    for (const t of ["shell_exec", "execute_code", "run_python", "run_node"]) {
      expect(NO_RESULT_CACHE_TOOLS.has(t)).toBe(true);
    }
  });

  it("NO_RESULT_CACHE_TOOLS 覆盖浏览器工具（页面状态是活对象，结果非 args 纯函数）", () => {
    // 评测事故（2026-10-15 browser-eval b05/b07）：browser_navigate 命中结果缓存
    // → 导航被跳过 → js_eval/get 作用在旧页面上。
    for (const t of ["browser_navigate", "browser_get", "browser_js_eval", "browser_tabs", "browser_screenshot", "browser_act"]) {
      expect(NO_RESULT_CACHE_TOOLS.has(t)).toBe(true);
    }
    const r = lookupCachedToolResult(
      new Map([["browser_navigate:{\"url\":\"https://x/\"}", { result: "{}", timestamp: Date.now() }]]),
      "browser_navigate",
      { url: "https://x/" },
      300_000
    );
    expect(r).toBeNull();
  });

  it("shell_exec 即使缓存命中也不复用（结果非 args 纯函数）", () => {
    const r = lookupCachedToolResult(cache, "shell_exec", { command: "node x.js add 3 4" }, 300_000);
    expect(r).toBeNull();
  });

  // ★ 2026-11-22（v23 EEXIST 在线探针）：file_read 命中 300s 结果缓存 →
  //   file_write modify 后同参读拿到写前旧内容（磁盘已是 final，模型收到 seed）。
  //   文件内容是活状态，与 shell_exec/浏览器同类，必须豁免结果缓存；
  //   file_list（目录内容随 create/delete 变化）同理。
  it("file_read / file_list 即使缓存命中也不复用（写后读必须见新内容）", () => {
    expect(NO_RESULT_CACHE_TOOLS.has("file_read")).toBe(true);
    expect(NO_RESULT_CACHE_TOOLS.has("file_list")).toBe(true);
    expect(lookupCachedToolResult(cache, "file_read", { path: "x.js" }, 300_000)).toBeNull();
    expect(lookupCachedToolResult(
      new Map([["file_list:{\"path\":\".\"}", { result: "[]", timestamp: Date.now() }]]),
      "file_list", { path: "." }, 300_000,
    )).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════
// 工具参数 JSON 字符串自动解析（回归：实例任务 worktemp.zip，
// docx_create 的 paragraphs/tables 被模型以 JSON 字符串下发，
// 旧校验直接报 "expected array, got string" 导致成品无法生成）
// ═══════════════════════════════════════════════════════════
describe("validateToolParams — array/object 参数的 JSON 字符串自动解析", () => {
  const DOCX_PARAMS = {
    path: { type: "string", description: "Relative file path to create", required: true },
    paragraphs: {
      type: "array",
      description: "Optional. List of paragraphs.",
      items: { type: "object" },
    },
    meta: { type: "object", description: "Optional. Metadata object." },
  };
  const def = { definition: { name: "docx_create", description: "d", parameters: DOCX_PARAMS }, handler: async () => ({}) };

  it("array 参数收到合法 JSON 数组字符串时自动解析为真数组", () => {
    const args = {
      path: "a.docx",
      paragraphs: '[{"text":"标题","heading":true},{"text":"正文"}]',
    };
    expect(validateToolParams("docx_create", args, def.definition)).toBeNull();
    expect(Array.isArray(args.paragraphs)).toBe(true);
    expect((args.paragraphs as unknown[]).length).toBe(2);
  });

  it("object 参数收到合法 JSON 对象字符串时自动解析", () => {
    const args = { path: "a.docx", meta: '{"a":1}' };
    expect(validateToolParams("docx_create", args, def.definition)).toBeNull();
    expect((args.meta as Record<string, unknown>).a).toBe(1);
  });

  it("非法 JSON 字符串仍报类型错误（不得静默吞掉真错）", () => {
    const err = validateToolParams(
      "docx_create",
      { path: "a.docx", paragraphs: "not json" },
      def.definition
    );
    expect(err).toMatch(/wrong type: expected array, got string/);
  });

  it("JSON 字符串但形态不符（object 期望却给到 array）仍报类型错误", () => {
    const err = validateToolParams(
      "docx_create",
      { path: "a.docx", meta: "[1,2]" },
      def.definition
    );
    expect(err).toMatch(/wrong type: expected object, got string/);
  });

  it("本来就是真数组/真对象时行为不变", () => {
    expect(
      validateToolParams("docx_create", { path: "a.docx", paragraphs: ["x"] }, def.definition)
    ).toBeNull();
    expect(
      validateToolParams("docx_create", { path: "a.docx", meta: { a: 1 } }, def.definition)
    ).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════
// P0-2/P0-3 缓存前缀稳定性（2026-10-16）
// 不变量：同一会话稳态下 tools JSON 逐轮字节恒定；
// Anthropic 断点拆到 system 稳定段末尾，易变尾不进缓存块。
// ═══════════════════════════════════════════════════════════
import { applyAnthropicCacheControl } from "./prompt-cache";

describe("P0-2 buildOpenAITools — 会话级单调并集（tools JSON 字节稳定）", () => {
  const mk = (names: string[]) =>
    new Map(names.map((n) => [n, { definition: { name: n, description: "d", parameters: {} }, handler: async () => ({}) }]));
  const REG = mk([
    "web_search", "web_fetch", "file_read", "file_write",
    "email", "scheduler",
    "kanban", "skill_manage", "shell_exec", "memory",
  ]);
  const evalFn = (fn: () => boolean) => fn();

  it("turn2/turn3 的 tools JSON 与 turn1 完全相同（话题切换不再漂移）", () => {
    const out1: { activeTools?: Set<string> } = {};
    const tools1 = JSON.stringify(buildOpenAITools(REG, "帮我发邮件给张三", evalFn, undefined, out1));
    const base = out1.activeTools!;

    const out2: { activeTools?: Set<string> } = {};
    const tools2 = JSON.stringify(buildOpenAITools(REG, "今天天气怎么样", evalFn, base, out2));
    const out3: { activeTools?: Set<string> } = {};
    const tools3 = JSON.stringify(buildOpenAITools(REG, "再查一下日程", evalFn, out2.activeTools, out3));

    expect(tools2).toBe(tools1); // 话题换了，但并集种子保留 email 组
    expect(tools3).toBe(tools1);
  });

  it("并集只增不减：新话题激活的组在后续轮保留（单调性）", () => {
    const out1: { activeTools?: Set<string> } = {};
    buildOpenAITools(REG, "帮我发邮件给张三", evalFn, undefined, out1);
    const out2: { activeTools?: Set<string> } = {};
    const tools2 = JSON.stringify(buildOpenAITools(REG, "帮我建个定时任务", evalFn, out1.activeTools, out2));
    const out3: { activeTools?: Set<string> } = {};
    const tools3 = JSON.stringify(buildOpenAITools(REG, "完全无关的消息", evalFn, out2.activeTools, out3));
    expect(tools3).toBe(tools2); // 稳态后字节恒定
    const names3 = JSON.parse(tools3).map((t: { function: { name: string } }) => t.function.name);
    expect(names3).toContain("email");       // email 组不丢
    expect(names3).toContain("scheduler"); // scheduler 组保留
  });

  it("fresh session（base 为空）行为与旧语义一致", () => {
    const out: { activeTools?: Set<string> } = {};
    const names = JSON.parse(
      JSON.stringify(buildOpenAITools(REG, "今天天气怎么样", evalFn, undefined, out))
    ).map((t: { function: { name: string } }) => t.function.name);
    // 无关消息：非创建类 memory 被裁剪（旧行为）
    expect(names).not.toContain("memory");
    // 创建类工具白名单兜底保留
    expect(names).toContain("email");
    expect(names).toContain("scheduler");
  });

  it("message === undefined（/health 计数路径）仍全量下发", () => {
    const names = JSON.parse(JSON.stringify(buildOpenAITools(REG, undefined, evalFn)))
      .map((t: { function: { name: string } }) => t.function.name);
    expect(names).toContain("email");
    expect(names).toContain("scheduler");
  });
});

describe("P1-4 applyAnthropicCacheControl — 稳定段拆分断点", () => {
  const msgs = () => [
    { role: "system", content: "STABLE_BODY" + "VVVVVVVV" },
    { role: "user", content: "q1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "q2" },
  ];

  it("缺省（无 stableLength）：旧行为——整条 system 1 断点 + 尾部 3 断点", () => {
    const r = applyAnthropicCacheControl(msgs());
    expect(r).toHaveLength(4);
    expect(r[0].cache_control).toEqual({ type: "ephemeral" });
    const marked = r.filter((m) => m.cache_control).length;
    expect(marked).toBeLessThanOrEqual(4);
  });

  it("stableLength=9：system 拆成稳定段(前9字符)+尾(其余)，断点只在稳定段", () => {
    const r = applyAnthropicCacheControl(msgs(), 9);
    expect(r).toHaveLength(5);
    // "STABLE_BODYVVVVVVV".slice(0,9) === "STABLE_BO"；易变尾 = "DYVVVVVVVV"
    expect(r[0]).toMatchObject({ role: "system", content: "STABLE_BO", cache_control: { type: "ephemeral" } });
    expect(r[1]).toMatchObject({ role: "system", content: "DYVVVVVVVV" });
    expect(r[1].cache_control).toBeUndefined(); // 易变尾不带断点
    const marked = r.filter((m) => m.cache_control).length;
    expect(marked).toBeLessThanOrEqual(4);
  });

  it("stableLength 越界（>= 全文长度）不拆分，保持旧行为", () => {
    const r = applyAnthropicCacheControl(msgs(), 999);
    expect(r).toHaveLength(4);
    expect(r[0].content).toBe("STABLE_BODYVVVVVVVV");
    expect(r[0].cache_control).toEqual({ type: "ephemeral" });
  });

  it("拆分后输入数组不被原地修改（纯函数）", () => {
    const m = msgs();
    applyAnthropicCacheControl(m, 9);
    expect(m).toHaveLength(4);
    expect(m[0].content).toBe("STABLE_BODYVVVVVVVV");
  });
});

describe("P0-7 applyAnthropicCacheControl — 新布局下 history 尾部断点", () => {
  // P0-7 布局：[sys_frozen, skills?, tail?, ...history, user]
  // 断点 2-4 落在最后 3 条非 system 消息（history 尾部，排除末尾 user）。
  const layoutMsgs = () => [
    { role: "system", content: "SYS_FROZEN" },
    { role: "system", content: "SKILLS_SECTION" },
    { role: "system", content: "DYNAMIC_TAIL" },
    { role: "user", content: "h1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "h2" },
    { role: "assistant", content: "a2" },
    { role: "user", content: "h3" },
    { role: "user", content: "current-question" },
  ];

  it("断点 2-4 落在 history 尾部（h3/a2/h2），不落在 volatile 区域", () => {
    const r = applyAnthropicCacheControl(layoutMsgs());
    // system 断点
    expect(r[0].cache_control).toEqual({ type: "ephemeral" });
    // history 尾部（索引 7=h3, 6=a2, 5=h2）挂断点
    expect(r[7].cache_control).toEqual({ type: "ephemeral" }); // h3
    expect(r[6].cache_control).toEqual({ type: "ephemeral" }); // a2
    expect(r[5].cache_control).toEqual({ type: "ephemeral" }); // h2
    // volatile 区域（skills=1, tail=2）不带断点
    expect(r[1].cache_control).toBeUndefined();
    expect(r[2].cache_control).toBeUndefined();
    // 末尾 user 不带断点
    expect(r[8].cache_control).toBeUndefined();
  });

  it("末尾 user 消息永不挂断点（逐轮必变）", () => {
    const r = applyAnthropicCacheControl(layoutMsgs());
    expect(r[r.length - 1].cache_control).toBeUndefined();
  });

  it("无 skills/tail 时断点顺延给 history 尾部（排除末尾 user）", () => {
    const msgs = [
      { role: "system", content: "SYS" },
      { role: "user", content: "h1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "q" },
    ];
    const r = applyAnthropicCacheControl(msgs);
    expect(r[0].cache_control).toEqual({ type: "ephemeral" });
    // 非 system 消息：h1(1), a1(2), q(3)。排除最后一条（q）→ h1, a1 挂断点
    expect(r[1].cache_control).toEqual({ type: "ephemeral" });
    expect(r[2].cache_control).toEqual({ type: "ephemeral" });
    expect(r[3].cache_control).toBeUndefined();
  });

  it("断点总数 ≤ 4（Anthropic 限制）", () => {
    const r = applyAnthropicCacheControl(layoutMsgs());
    const marked = r.filter((m) => m.cache_control).length;
    expect(marked).toBeLessThanOrEqual(4);
  });

  it("history 不足 3 条时无剩余断点（skills/tail 是 system 角色，不参与本步）", () => {
    const msgs = [
      { role: "system", content: "SYS" },
      { role: "user", content: "q" },
      { role: "system", content: "SKILLS" },
      { role: "system", content: "TAIL" },
    ];
    const r = applyAnthropicCacheControl(msgs);
    expect(r[0].cache_control).toEqual({ type: "ephemeral" });
    // 非 system：q(1)。排除最后一条（q）→ 无剩余 → skills/tail 不带断点
    expect(r[1].cache_control).toBeUndefined();
    expect(r[2].cache_control).toBeUndefined();
    expect(r[3].cache_control).toBeUndefined();
  });
});

// ═══════════════════════════════════════════════════════════
// 流式 usage 捕获回归（P1-1，会话审计 2026-10-17）：
// OpenAI 原生流式末块携带 usage 时 `choices` 为空（`{"choices":[],
// "usage":{...}}`），旧 guard `if (!choice?.delta) continue` 在该块上
// 直接跳过 → usage/prompt/finish_reason 永远读不到，provider 侧缓存
// 命中真值链路（3d3588b）在原生 OpenAI 流式路径上失效。修复后在
// guard 之前读取 usage。
// ═══════════════════════════════════════════════════════════
describe("llm-caller > parseStreamingResponse 流式 usage 捕获（P1-1）", () => {
  const sse = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;

  // 构造一条「末块 choices 为空、只带 usage」的流，断言末块 usage 被捕获
  function makeStreamWithTrailingUsage() {
    const encoder = new TextEncoder();
    const chunks: Uint8Array[] = [
      encoder.encode(sse({ choices: [{ delta: { content: "Hi" } }] })),
      encoder.encode(sse({ choices: [{ delta: { content: " there" }, finish_reason: "stop" }] })),
      // OpenAI 原生流式约定：include_usage 末块 choices 为空
      encoder.encode(sse({ choices: [], usage: { total_tokens: 42, prompt_tokens: 30, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 1000, cache_write_tokens: 50 } } })),
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(c) { chunks.forEach((x) => c.enqueue(x)); c.close(); },
    });
    return stream as unknown as NodeJS.ReadableStream & ReadableStream<Uint8Array>;
  }

  function fakeDeps() {
    return {
      registry: undefined,
      recordProviderFailure: vi.fn(),
      recordProviderSuccess: vi.fn(),
    } as unknown as LLMCallerDeps;
  }

  it("末块 choices 为空时 usage/prompt/finish 仍被捕获", async () => {
    const provider = {
      name: "openai", model: "gpt-4o", baseURL: "https://api.openai.com/v1",
      provider: "openai", id: "p1",
    } as unknown as Parameters<typeof parseStreamingResponse>[1];
    const body = makeStreamWithTrailingUsage();
    const response = {
      ok: true, status: 200, statusText: "OK",
      body,
      text: async () => "", json: async () => ({}),
    } as unknown as Parameters<typeof parseStreamingResponse>[0];
    const onProgress = vi.fn();
    const result = await parseStreamingResponse(response, provider, Date.now(), onProgress, fakeDeps());
    expect(result).not.toBeNull();
    expect(result!.promptTokens).toBe(30);
    expect(result!.tokensUsed).toBe(42); // 取流末块 usage.total_tokens，而非 ceil(len/4) 估算
    expect(result!.usageDetails).toMatchObject({ prompt_tokens_details: { cached_tokens: 1000, cache_write_tokens: 50 } });
  });

  // ── R37（hermes f4af35f90d1 / 5cbbade24c8）：零事件流不得伪装成功 ──
  function emptyEventStream(events: string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(c) { events.forEach((e) => c.enqueue(encoder.encode(e))); c.close(); },
    });
  }
  function fakeParseDeps() {
    const recordProviderFailure = vi.fn();
    const recordProviderSuccess = vi.fn();
    return { deps: { registry: undefined, recordProviderFailure, recordProviderSuccess } as unknown as LLMCallerDeps, recordProviderFailure, recordProviderSuccess };
  }
  const streamProvider = {
    name: "empty-stream-provider", model: "gpt-4o", baseURL: "https://api.openai.com/v1",
    provider: "openai", id: "p-empty-stream",
  } as unknown as Parameters<typeof parseStreamingResponse>[1];
  // ── ★ 审计 2026-12-24（P1-5）：工具调用聚合 ──
  it("缺 index 的两个 delta 调用不被并成一个（参数 JSON 不损坏）", async () => {
    const stream = [
      sse({ choices: [{ delta: { tool_calls: [{ id: "call_a", function: { name: "read_a", arguments: "{\"path\":\"a\"}" } }] } }] }),
      sse({ choices: [{ delta: { tool_calls: [{ id: "call_b", function: { name: "read_b", arguments: "{\"path\":\"b\"}" } }] } }] }),
      "data: [DONE]\n\n",
    ];
    const result = await parseStreamingResponse(fakeResponse(emptyEventStream(stream)), streamProvider, Date.now(), vi.fn(), fakeParseDeps().deps);
    expect(result).not.toBeNull();
    const calls = (result!.message as { tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> }).tool_calls ?? [];
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.function.name)).toEqual(["read_a", "read_b"]);
    expect(calls[0].function.arguments).toBe("{\"path\":\"a\"}");
    expect(calls[1].function.arguments).toBe("{\"path\":\"b\"}");
  });

  it("缺 id 的多个调用回退 id 互异（不再同循环内重复）", async () => {
    const stream = [
      sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "x", arguments: "{}" } }] } }] }),
      sse({ choices: [{ delta: { tool_calls: [{ index: 1, function: { name: "y", arguments: "{}" } }] } }] }),
      "data: [DONE]\n\n",
    ];
    const result = await parseStreamingResponse(fakeResponse(emptyEventStream(stream)), streamProvider, Date.now(), vi.fn(), fakeParseDeps().deps);
    const calls = (result!.message as { tool_calls?: Array<{ id: string }> }).tool_calls ?? [];
    expect(calls).toHaveLength(2);
    expect(calls[0].id).toBeTruthy();
    expect(calls[1].id).toBeTruthy();
    expect(calls[0].id).not.toBe(calls[1].id);
  });

  it("Anthropic 缺 index 的 input_json_delta 归并到最近开始的工具块（不拼到第一个块）", async () => {
    const stream = [
      sse({ type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 0 } } }),
      sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_0", name: "a" } }),
      sse({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_1", name: "b" } }),
      sse({ type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{\"k\":2}" } }),
      sse({ type: "message_stop" }),
    ];
    const result = await parseStreamingResponse(fakeResponse(emptyEventStream(stream)), streamProvider, Date.now(), vi.fn(), fakeParseDeps().deps);
    const calls = (result!.message as { tool_calls?: Array<{ function: { name: string; arguments: string } }> }).tool_calls ?? [];
    expect(calls).toHaveLength(2);
    const byName = Object.fromEntries(calls.map((c) => [c.function.name, c.function.arguments]));
    expect(byName.b).toBe("{\"k\":2}");
    expect(byName.a).toBe("");
  });

  /** 先发一个 chunk 再让流 error（模拟 SSE body 阶段读取中断）。 */
  function erroringStream(firstChunk: string): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode(firstChunk));
        c.error(new Error("aborted"));
      },
    });
  }

  it("★ 审计 2026-12-24（P1-2）：用户取消（abortSignal 已触发）期间 body 读错不记 provider 失败、不返回半截工具调用", async () => {
    const { deps, recordProviderFailure } = fakeParseDeps();
    const ac = new AbortController();
    ac.abort();
    (deps as unknown as { abortSignal?: AbortSignal }).abortSignal = ac.signal;
    // 半截 tool_call（参数 JSON 未闭合），随后流 error
    const first = sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_x", function: { name: "shell_exec", arguments: "{\"command\":\"rm -rf /tmp/b" } }] } }] });
    const result = await parseStreamingResponse(fakeResponse(erroringStream(first)), streamProvider, Date.now(), vi.fn(), deps);
    // 取消：不返回可执行的 tool_calls，也不把失败记到 provider 健康度
    expect(result).toBeNull();
    expect(recordProviderFailure).not.toHaveBeenCalled();
  });

  it("对照：非取消（无 abort）的 body 读错仍记账并可部分恢复", async () => {
    const { deps, recordProviderFailure } = fakeParseDeps();
    const first = sse({ choices: [{ delta: { content: "Hello partial" } }] });
    await parseStreamingResponse(fakeResponse(erroringStream(first)), streamProvider, Date.now(), vi.fn(), deps);
    // 非取消：body 读错照常计入 provider 健康度（与取消路径形成对照）
    expect(recordProviderFailure).toHaveBeenCalledTimes(1);
  });

  function fakeResponse(stream: ReadableStream<Uint8Array>) {
    return { ok: true, status: 200, statusText: "OK", body: stream, text: async () => "", json: async () => ({}) } as unknown as Parameters<typeof parseStreamingResponse>[0];
  }

  it("零 chunk 的 SSE 流视为瞬时失败并记账，不返回成功空回复", async () => {
    const { deps, recordProviderFailure } = fakeParseDeps();
    const result = await parseStreamingResponse(fakeResponse(emptyEventStream([])), streamProvider, Date.now(), vi.fn(), deps);
    expect(result).toBeNull();
    expect(recordProviderFailure).toHaveBeenCalledWith(streamProvider.id, expect.stringContaining("empty stream"), "empty_response");
  });

  it("只有 [DONE] 而无任何事件的流同样视为瞬时失败", async () => {
    const { deps, recordProviderFailure } = fakeParseDeps();
    const result = await parseStreamingResponse(
      fakeResponse(emptyEventStream([sse({ choices: [] }), "data: [DONE]\n\n"])),
      streamProvider, Date.now(), vi.fn(), deps,
    );
    // usage-only 事件算合法事件但无完成原因/内容 —— 仍属零可用载荷
    expect(result).toBeNull();
    expect(recordProviderFailure).toHaveBeenCalledWith(streamProvider.id, expect.stringContaining("empty stream"), "empty_response");
  });

  it("合法空完成（finish_reason=stop）不受零事件守卫影响", async () => {
    const { deps, recordProviderFailure } = fakeParseDeps();
    const result = await parseStreamingResponse(
      fakeResponse(emptyEventStream([sse({ choices: [{ delta: {}, finish_reason: "stop" }] })])),
      streamProvider, Date.now(), vi.fn(), deps,
    );
    expect(result).not.toBeNull();
    expect(recordProviderFailure).not.toHaveBeenCalled();
  });

  it("Anthropic 无事件流（无 message_start/stop_reason）同样视为瞬时失败", async () => {
    const { deps, recordProviderFailure } = fakeParseDeps();
    const result = await parseStreamingResponse(fakeResponse(emptyEventStream([])), {
      ...streamProvider, provider: "anthropic",
    } as unknown as Parameters<typeof parseStreamingResponse>[1], Date.now(), vi.fn(), deps);
    expect(result).toBeNull();
    expect(recordProviderFailure).toHaveBeenCalled();
  });

  it("空流不得先把 provider 记成成功（熔断计数不被成功记录冲抵）", async () => {
    const { deps, recordProviderFailure, recordProviderSuccess } = fakeParseDeps();
    await parseStreamingResponse(fakeResponse(emptyEventStream([])), streamProvider, Date.now(), vi.fn(), deps);
    expect(recordProviderSuccess).not.toHaveBeenCalled();
    expect(recordProviderFailure).toHaveBeenCalled();
  });

  it("仅推理内容（无正文、无 finish_reason）不算空流——推理晋升为正文", async () => {
    const { deps, recordProviderFailure } = fakeParseDeps();
    const result = await parseStreamingResponse(
      fakeResponse(emptyEventStream([sse({ choices: [{ delta: { reasoning_content: "推理里的答案" } }] })])),
      streamProvider, Date.now(), vi.fn(), deps,
    );
    expect(result).not.toBeNull();
    expect(result!.message.content).toContain("推理里的答案");
    expect(recordProviderFailure).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════
// P2-1 回归（会话审计 2026-10-17）：CE 分支下当前 user 消息只应出现
// **一次**——ContextEngine 已在 assembleContext 末尾追加 currentTask，
// llm-caller 旧逻辑再 push 一条，导致请求里出现两条连续 user 消息。
// 修复：CE 分支不再二次 push（纯文本把 CE 追加的 currentTask 替换为
// 传入 message 的增强版；多模态把末条 user 换成 parts 版）。
// 测试用本地 http server 捕获真实请求体直接断言。
// ═══════════════════════════════════════════════════════════
describe("llm-caller > CE 分支 user 消息去重（P2-1）", () => {
  function ceResult(currentTask: string) {
    const messages: Array<{ role: string; content: string }> = [
      { role: "system", content: "SYS" },
      { role: "user", content: "old-user" },
      { role: "assistant", content: "old-ai" },
      { role: "user", content: currentTask },
    ];
    return { messages, tokenEstimate: 10, truncated: false, warnings: [], frozenContent: "SYS" } as unknown as LLMCallerDeps["contextEngineResult"];
  }

  function minimalDeps(overrides: Partial<LLMCallerDeps>): LLMCallerDeps {
    return {
      registry: { resolveService: () => null } as unknown as LLMCallerDeps["registry"],
      conversationHistory: new Map(),
      pendingOperations: new Map(),
      toolResultCache: new Map(),
      registeredTools: new Map(),
      buildSkillsPromptForRun: async () => "",
      recordProviderSuccess: () => {},
      recordProviderFailure: () => {},
      getEventLedger: () => null,
      providers: [],
      config: { maxTokens: 4096 } as LLMCallerDeps["config"],
      persona: { name: "t", style: "s", formatConstraints: "" } as LLMCallerDeps["persona"],
      sessionManager: null,
      pluginManager: null,
      maxHistoryLength: 200,
      sessionDataDir: "/tmp",
      sessionPersistenceEnabled: false,
      autoCompactionEnabled: false,
      compactionTokenThreshold: 0,
      compactionManager: null,
      lifecycleManager: null,
      memoryHub: null,
      ...overrides,
    };
  }

  it("CE 纯文本分支：请求体里当前 user 消息只有一条（且为传入 message 增强版）", async () => {
    // 本地 server 捕获请求体，回一个最小 OpenAI 非流式补全
    const captured: Array<{ role: string; content: unknown }> = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        const body = JSON.parse(raw);
        captured.push(...(body.messages as Array<{ role: string; content: unknown }>));
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
          usage: { total_tokens: 5, prompt_tokens: 3 },
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as { port: number }).port;

    const dep = minimalDeps({
      contextEngineResult: ceResult("CURRENT_TASK_RAW"),
      providers: [
        { name: "p1", provider: "openai", model: "m", baseURL: `http://127.0.0.1:${port}/v1`, enabled: true, order: 0, timeout: 5000 } as unknown as LLMCallerDeps["providers"][number],
      ],
    });
    const res = await tryCallLLM(dep, {
      message: "ENHANCED_FINAL_MESSAGE",
      systemPrompt: "SYS",
      installedSkills: [],
      providers: dep.providers!,
      startTime: Date.now(),
      sessionId: `p2-1-test-${RUN_TAG}`,
      pendingPermissions: [],
    });
    server.close();

    expect(res).not.toBeNull();
    const userMsgs = captured.filter((m) => m.role === "user");
    // 「old-user」（history）+ 当前 user 一条；**不是**两条当前 user
    expect(userMsgs).toHaveLength(2);
    expect(userMsgs[0].content).toBe("old-user");
    // CE 追加的 currentTask 被替换为 llm-caller 传入的 message（增强版）
    expect(userMsgs[1].content).toBe("ENHANCED_FINAL_MESSAGE");
    expect(JSON.stringify(captured)).not.toContain("CURRENT_TASK_RAW");
  });
});

// ═══════════════════════════════════════════════════════════
// 过载自动恢复阶梯（2026-10-18，借鉴 hermes turn_recovery.py auto-recovery）：
// provider 瞬时过载（429/5xx/超时）时不立即 failover，而是原地
// jittered backoff 等待后重试（Retry-After 契约优先），阶梯耗尽才
// 退回旧行为（短退避 + failover 到下一个 provider）。
// 本回归验证「阶梯实际生效」：provider1 持续 429 时，请求体应被
// 重复发起（远多于 3 次），最终 failover 到 provider2 成功。
// ═══════════════════════════════════════════════════════════
describe("llm-caller > 过载自动恢复阶梯（原地重试）", () => {
  function providerConfig(port: number, name: string) {
    return {
      name, provider: "openai", model: "m",
      baseURL: `http://127.0.0.1:${port}/v1`,
      enabled: true, order: 0, timeout: 5000,
    } as unknown as LLMCallerDeps["providers"][number];
  }

  it("429 限流时原地重试 5 个周期，耗尽后 failover 到下一个 provider", async () => {
    let p1Calls = 0;
    let p2Calls = 0;
    const p1 = http.createServer((_req, res) => {
      p1Calls++;
      // 持续 429；Retry-After: 1 让阶梯等待仅 1s（测试提速）
      res.statusCode = 429;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: { message: "rate limited, retry after 1 second" } }));
    });
    await new Promise<void>((r) => p1.listen(0, r));
    const port1 = (p1.address() as { port: number }).port;

    const p2 = http.createServer((_req, res) => {
      p2Calls++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "ok-from-p2" }, finish_reason: "stop" }],
        usage: { total_tokens: 1, prompt_tokens: 1 },
      }));
    });
    await new Promise<void>((r) => p2.listen(0, r));
    const port2 = (p2.address() as { port: number }).port;

    // 复用 P2-1 夹具里的 minimalDeps 思路（同文件定义不可达 → 本地重建最小 deps）
    const dep = {
      registry: { resolveService: () => null } as unknown as LLMCallerDeps["registry"],
      conversationHistory: new Map(),
      pendingOperations: new Map(),
      toolResultCache: new Map(),
      registeredTools: new Map(),
      buildSkillsPromptForRun: async () => "",
      recordProviderSuccess: () => {},
      recordProviderFailure: () => {},
      getEventLedger: () => null,
      config: { maxTokens: 4096 } as LLMCallerDeps["config"],
      persona: { name: "t", style: "s", formatConstraints: "" } as LLMCallerDeps["persona"],
      sessionManager: null,
      pluginManager: null,
      maxHistoryLength: 200,
      sessionDataDir: "/tmp",
      sessionPersistenceEnabled: false,
      autoCompactionEnabled: false,
      compactionTokenThreshold: 0,
      compactionManager: null,
      lifecycleManager: null,
      memoryHub: null,
      providers: [providerConfig(port1, "p1"), providerConfig(port2, "p2")],
    } as unknown as LLMCallerDeps;

    const res = await tryCallLLM(dep, {
      message: "hi",
      systemPrompt: "SYS",
      installedSkills: [],
      providers: [providerConfig(port1, "p1"), providerConfig(port2, "p2")],
      startTime: Date.now(),
      sessionId: `overload-ladder-test-${RUN_TAG}`,
      pendingPermissions: [],
    });
    p1.close();
    p2.close();

    expect(res).not.toBeNull();
    expect(res!.reply).toContain("ok-from-p2");
    // 关键断言：p1 被原地重试（5 个阶梯周期 + 3 次阶梯耗尽后的短退避重试）
    // 远多于旧行为的「3 连败即 failover」。若阶梯被移除，p1Calls 会 == 3。
    expect(p1Calls).toBeGreaterThanOrEqual(5);
    expect(p2Calls).toBe(1);
  }, 60_000);
});

// ═══════════════════════════════════════════════════════════
// 空响应确定性短路（2026-10-18，借鉴 hermes empty_response_guard）：
// 同一 provider 连续 2 次零输出（无 message / 空 content）即判「对本上下文
// 确定性无输出」，跳过第 3 次盲重试直接 failover。回归断言 p1 恰好 2 次
// 调用——旧行为（MAX_CONSECUTIVE_ERRORS=3）会发起 3 次才 break。
// ═══════════════════════════════════════════════════════════
describe("llm-caller > 空响应确定性短路（deterministic empty failover）", () => {
  // ★ 跨测试隔离（两组进程级共享状态）：
  // 1. ProviderHealthTracker（熔断器）：「2 连败即熔断 120s」会把后续测试的
  //    同名 provider 直接跳过 → provider 名必须唯一。
  // 2. ProviderSkipList（持久化到 data/provider-skip-list.json）：401 会把
  //    provider.id 写进 skip list（TTL 5 分钟，磁盘跨进程存活）→ 每个测试
  //    前 resetProviderSkipList()，且 runTag 让本轮 provider id 全唯一。
  const runTag = Date.now();
  beforeEach(() => isolateSkipList());
  function emptyDeps(port1: number, port2: number, name1: string, name2: string) {
    const provider1 = { id: name1, name: name1, provider: "openai", model: "m", baseURL: `http://127.0.0.1:${port1}/v1`, enabled: true, order: 0, timeout: 5000 } as unknown as LLMCallerDeps["providers"][number];
    const provider2 = { id: name2, name: name2, provider: "openai", model: "m", baseURL: `http://127.0.0.1:${port2}/v1`, enabled: true, order: 0, timeout: 5000 } as unknown as LLMCallerDeps["providers"][number];
    return {
      dep: {
        registry: { resolveService: () => null } as unknown as LLMCallerDeps["registry"],
        conversationHistory: new Map(),
        pendingOperations: new Map(),
        toolResultCache: new Map(),
        // 测试工具：echo_ping 返回非空 results → 工具执行路径正常产出，
        // 让「空成功 + 工具调用交替」的混合证据路径可被验证。
        registeredTools: new Map([
          [
            "echo_ping",
            {
              definition: { name: "echo_ping", description: "test echo tool", parameters: {} },
              handler: async () => JSON.stringify({ results: [{ content: "pong" }], success: true }),
            },
          ],
          // fail_tool 抛错 → 进入 failedTools，用于验证「失败写入脚注」
          [
            "fail_tool",
            {
              definition: { name: "fail_tool", description: "test failing tool", parameters: {} },
              handler: async () => {
                throw new Error("boom");
              },
            },
          ],
        ]),
        buildSkillsPromptForRun: async () => "",
        recordProviderSuccess: () => {},
        recordProviderFailure: () => {},
        getEventLedger: () => null,
        config: { maxTokens: 4096 } as LLMCallerDeps["config"],
        persona: { name: "t", style: "s", formatConstraints: "" } as LLMCallerDeps["persona"],
        sessionManager: null,
        pluginManager: null,
        maxHistoryLength: 200,
        sessionDataDir: "/tmp",
        sessionPersistenceEnabled: false,
        autoCompactionEnabled: false,
        compactionTokenThreshold: 0,
        compactionManager: null,
        lifecycleManager: null,
        memoryHub: null,
        providers: [provider1, provider2],
      } as unknown as LLMCallerDeps,
      provider1,
      provider2,
    };
  }

  it("连续 2 次空 message 即 failover（p1 恰好 2 次，第 3 次盲重试被省掉）", async () => {
    let p1Calls = 0;
    let p2Calls = 0;
    // p1：永远返回「无 message」的空响应（choices[0] 存在但 message 缺失）
    const p1 = http.createServer((_req, res) => {
      p1Calls++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        choices: [{ finish_reason: "stop" }],
        usage: { total_tokens: 1 },
      }));
    });
    await new Promise<void>((r) => p1.listen(0, r));
    const port1 = (p1.address() as { port: number }).port;

    const p2 = http.createServer((_req, res) => {
      p2Calls++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "ok-from-p2" }, finish_reason: "stop" }],
        usage: { total_tokens: 1, prompt_tokens: 1 },
      }));
    });
    await new Promise<void>((r) => p2.listen(0, r));
    const port2 = (p2.address() as { port: number }).port;

    const { dep, provider1, provider2 } = emptyDeps(port1, port2, "p1-null", "p2-null");
    const res = await tryCallLLM(dep, {
      message: "hi",
      systemPrompt: "SYS",
      installedSkills: [],
      providers: [provider1, provider2],
      startTime: Date.now(),
      sessionId: `deterministic-empty-null-test-${RUN_TAG}`,
      pendingPermissions: [],
    });
    p1.close();
    p2.close();

    expect(res).not.toBeNull();
    expect(res!.reply).toContain("ok-from-p2");
    // 关键断言：p1 恰好 2 次（第 2 次即短路 failover）。
    // 若确定性短路被移除，p1Calls 会 == 3（MAX_CONSECUTIVE_ERRORS 才 break）。
    expect(p1Calls).toBe(2);
    expect(p2Calls).toBe(1);
  });

  it("工具后连续 2 次空成功即 failover（省掉第 3 个盲 nudge 轮）", async () => {
    let p1Calls = 0;
    let p2Calls = 0;
    // p1：第 1 次返回 echo_ping 工具调用（执行成功），之后永远空 content 成功补全。
    // 期望：第 2/3 轮空成功累计到 2 → 确定性短路 break（旧行为第 4 轮 nudge
    // 耗尽才 break，p1Calls 会 == 4）。
    const p1 = http.createServer((_req, res) => {
      p1Calls++;
      res.setHeader("Content-Type", "application/json");
      if (p1Calls === 1) {
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "tc1", type: "function", function: { name: "echo_ping", arguments: "{}" } }],
            },
            finish_reason: "tool_calls",
          }],
          usage: { total_tokens: 2, prompt_tokens: 1 },
        }));
      } else {
        res.end(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "" }, finish_reason: "stop" }],
          usage: { total_tokens: 1, prompt_tokens: 1 },
        }));
      }
    });
    await new Promise<void>((r) => p1.listen(0, r));
    const port1 = (p1.address() as { port: number }).port;

    const p2 = http.createServer((_req, res) => {
      p2Calls++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "ok-from-p2" }, finish_reason: "stop" }],
        usage: { total_tokens: 1, prompt_tokens: 1 },
      }));
    });
    await new Promise<void>((r) => p2.listen(0, r));
    const port2 = (p2.address() as { port: number }).port;

    const { dep, provider1, provider2 } = emptyDeps(port1, port2, "p1-succ", "p2-succ");
    const res = await tryCallLLM(dep, {
      message: "hi",
      systemPrompt: "SYS",
      installedSkills: [],
      providers: [provider1, provider2],
      startTime: Date.now(),
      sessionId: `deterministic-empty-success-test-${RUN_TAG}`,
      pendingPermissions: [],
    });
    p1.close();
    p2.close();

    expect(res).not.toBeNull();
    expect(res!.reply).toContain("ok-from-p2");
    // 关键断言：p1 恰好 3 次（1 工具轮 + 2 空成功即短路）。
    // 若确定性短路被移除，第 4 轮 nudge 耗尽才 break，p1Calls 会 == 4。
    expect(p1Calls).toBe(3);
    expect(p2Calls).toBe(1);
  });

  // ★ 2026-11-26 取证（192 会话参数名普查）：模型传 schema 未声明的键
  //   （next_thought_needed / total_thoughts / overwritable / taskId）时旧实现
  //   静默忽略，模型以为生效按错误假设继续。对齐 hermes `flag_unknown_args`：
  //   不拒绝内置工具，把「这些名字不是参数、已被忽略」写进结果 _warning。
  it("未声明参数名写进工具结果 _warning（下一轮请求体可验证）", async () => {
    const bodies: string[] = [];
    let p1Calls = 0;
    const p1 = http.createServer((req, res) => {
      p1Calls++;
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        bodies.push(raw);
        res.setHeader("Content-Type", "application/json");
        if (p1Calls === 1) {
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: "assistant",
                content: null,
                // total_thoughts / overwritable 都不是 echo_ping 的参数
                tool_calls: [{ id: "tc1", type: "function", function: { name: "echo_ping", arguments: JSON.stringify({ total_thoughts: 3, overwritable: true }) } }],
              },
              finish_reason: "tool_calls",
            }],
            usage: { total_tokens: 2, prompt_tokens: 1 },
          }));
        } else {
          res.end(JSON.stringify({
            choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
            usage: { total_tokens: 1, prompt_tokens: 1 },
          }));
        }
      });
    });
    await new Promise<void>((r) => p1.listen(0, r));
    const port1 = (p1.address() as { port: number }).port;

    const { dep, provider1 } = emptyDeps(port1, port1, "p1-unknown", "p2-unknown");
    // echo_ping 的 definition 声明空 parameters → 任何键都是未知参数
    const res = await tryCallLLM(dep, {
      message: "hi",
      systemPrompt: "SYS",
      installedSkills: [],
      providers: [provider1],
      startTime: Date.now(),
      sessionId: `unknown-args-warning-test-${RUN_TAG}`,
      pendingPermissions: [],
    });
    p1.close();

    expect(res).not.toBeNull();
    // 第 2 轮请求体里应带上第 1 轮的工具结果消息
    const round2 = bodies[1] ?? "";
    expect(round2).toContain("not a parameter of echo_ping and was ignored");
    expect(round2).toContain("total_thoughts");
    expect(round2).toContain("overwritable");
    expect(round2).toContain("Valid parameters: none");
  });

  it("混合证据 fail-open：空响应与出错交替时确定性计数清零，不提前短路", async () => {
    let p1Calls = 0;
    let p2Calls = 0;
    // p1 交替返回：空 message（null）→ 429 出错（混合证据，计数清零）→ 空 message…
    // 计数永远到不了 2，走旧行为：3 次连续错误才 break（429 先入过载阶梯——
    // 为避免阶梯拖长测试，这里 p1Calls 上限只断言「没有提前短路 failover」：
    // p2 在第 3 个 provider 循环 break 后才接到请求。
    const p1 = http.createServer((_req, res) => {
      p1Calls++;
      if (p1Calls % 2 === 1) {
        // 奇数次：空 message → null
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ choices: [{ finish_reason: "stop" }], usage: { total_tokens: 1 } }));
      } else {
        // 偶数次：非瞬时错误 401（AUTH non-transient 不入阶梯、不 backoff）
        res.statusCode = 401;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: { message: "invalid api key" } }));
      }
    });
    await new Promise<void>((r) => p1.listen(0, r));
    const port1 = (p1.address() as { port: number }).port;

    const p2 = http.createServer((_req, res) => {
      p2Calls++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "ok-from-p2" }, finish_reason: "stop" }],
        usage: { total_tokens: 1, prompt_tokens: 1 },
      }));
    });
    await new Promise<void>((r) => p2.listen(0, r));
    const port2 = (p2.address() as { port: number }).port;

    const { dep, provider1, provider2 } = emptyDeps(port1, port2, `p1-mix-${runTag}`, `p2-mix-${runTag}`);
    const res = await tryCallLLM(dep, {
      message: "hi",
      systemPrompt: "SYS",
      installedSkills: [],
      providers: [provider1, provider2],
      startTime: Date.now(),
      sessionId: `deterministic-empty-mixed-test-${RUN_TAG}`,
      pendingPermissions: [],
    });
    p1.close();
    p2.close();

    expect(res).not.toBeNull();
    // 401 AUTH → shouldSkipProvider 直接 break（跳过 p1 剩余重试）→ p2 兜底
    expect(res!.reply).toContain("ok-from-p2");
    expect(p2Calls).toBe(1);
    // 混合证据未触发确定性短路：空响应计数被 401 清零，failover 由
    // shouldSkipProvider 驱动（p1 至少尝试 2 次：1 次空 + 1 次 401）
    expect(p1Calls).toBeGreaterThanOrEqual(2);
  });
});

// ═══════════════════════════════════════════════════════════
// 收尾三件套（2026-10-18，借鉴 hermes turn_finalizer）：
//   - 静默停止显式说明：工具跑过但没产出正文时，如实说明而非误导性
//     「所有模型都未能响应」
//   - 失败写入脚注：失败的工具名列进兜底回复
//   - 回复优先 guarded cleanup：persistSessionTurnFn / checkpointStore
//     completeExecution 独立 try/catch，清理失败不得丢掉已组装好的 reply
// ═══════════════════════════════════════════════════════════
describe("llm-caller > 收尾三件套（静默停止显式说明 / 失败写入脚注）", () => {
  // ★ ProviderHealthTracker 熔断器按 provider.name 键控（进程级共享）：
  // 两个兜底测试的 provider 名必须互不重复，否则 2 连败熔断会让第二个
  // 测试的同名 provider 直接被跳过。用独立序号保证唯一。
  // ★ ProviderSkipList：401 失败会把 (session, providerId) 写进持久化文件，
  // 残留条目（TTL 5 分钟）会让下一次运行的相同固定 id 直接被 skip →
  // lastFailureEvidence 为 null → 盖码 unclassified。指向临时文件隔离。
  beforeEach(() => isolateSkipList());
  let finalizerSeq = 0;
  function finalizerDeps(port1: number, port2: number) {
    finalizerSeq++;
    const tag = `final-${finalizerSeq}`;
    const provider1 = { id: `p1-${tag}`, name: `p1-${tag}`, provider: "openai", model: "m", baseURL: `http://127.0.0.1:${port1}/v1`, enabled: true, order: 0, timeout: 5000 } as unknown as LLMCallerDeps["providers"][number];
    const provider2 = { id: `p2-${tag}`, name: `p2-${tag}`, provider: "openai", model: "m", baseURL: `http://127.0.0.1:${port2}/v1`, enabled: true, order: 0, timeout: 5000 } as unknown as LLMCallerDeps["providers"][number];
    return {
      dep: {
        registry: { resolveService: () => null } as unknown as LLMCallerDeps["registry"],
        conversationHistory: new Map(),
        pendingOperations: new Map(),
        toolResultCache: new Map(),
        registeredTools: new Map([
          [
            "echo_ping",
            {
              definition: { name: "echo_ping", description: "test echo tool", parameters: {} },
              handler: async () => JSON.stringify({ results: [{ content: "pong" }], success: true }),
            },
          ],
          [
            "fail_tool",
            {
              definition: { name: "fail_tool", description: "test failing tool", parameters: {} },
              handler: async () => { throw new Error("boom"); },
            },
          ],
        ]),
        buildSkillsPromptForRun: async () => "",
        recordProviderSuccess: () => {},
        recordProviderFailure: () => {},
        getEventLedger: () => null,
        config: { maxTokens: 4096 } as LLMCallerDeps["config"],
        persona: { name: "t", style: "s", formatConstraints: "" } as LLMCallerDeps["persona"],
        sessionManager: null,
        pluginManager: null,
        maxHistoryLength: 200,
        sessionDataDir: "/tmp",
        sessionPersistenceEnabled: false,
        autoCompactionEnabled: false,
        compactionTokenThreshold: 0,
        compactionManager: null,
        lifecycleManager: null,
        memoryHub: null,
        providers: [provider1, provider2],
      } as unknown as LLMCallerDeps,
      provider1,
      provider2,
    };
  }

  // p1：第 1 次返回工具调用，之后永远返回空 message（连续 2 次即确定性短路 failover）
  function makeEmptyAfterToolServer(p1CallsRef: { v: number }, toolName: string) {
    return http.createServer((_req, res) => {
      p1CallsRef.v++;
      res.setHeader("Content-Type", "application/json");
      if (p1CallsRef.v === 1) {
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "tc1", type: "function", function: { name: toolName, arguments: "{}" } }],
            },
            finish_reason: "tool_calls",
          }],
          usage: { total_tokens: 2, prompt_tokens: 1 },
        }));
      } else {
        // 空 message → null（连续 2 次即确定性短路）
        res.end(JSON.stringify({ choices: [{ finish_reason: "stop" }], usage: { total_tokens: 1 } }));
      }
    });
  }

  it("工具跑过但没产出正文：兜底如实说明「已执行 N 次工具 + 失败工具脚注」", async () => {
    const p1Calls = { v: 0 };
    const p1 = makeEmptyAfterToolServer(p1Calls, "echo_ping");
    await new Promise<void>((r) => p1.listen(0, r));
    const port1 = (p1.address() as { port: number }).port;

    // p2：永远空 message（连续 2 次即确定性短路）
    const p2Calls = { v: 0 };
    const p2 = http.createServer((_req, res) => {
      p2Calls.v++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop" }], usage: { total_tokens: 1 } }));
    });
    await new Promise<void>((r) => p2.listen(0, r));
    const port2 = (p2.address() as { port: number }).port;

    const { dep, provider1, provider2 } = finalizerDeps(port1, port2);
    const res = await tryCallLLM(dep, {
      message: "hi",
      systemPrompt: "SYS",
      installedSkills: [],
      providers: [provider1, provider2],
      startTime: Date.now(),
      sessionId: `finalizer-silent-stop-test-${RUN_TAG}`,
      pendingPermissions: [],
    });
    p1.close();
    p2.close();

    expect(res).not.toBeNull();
    // ★ 关键断言：工具明明执行过（echo_ping 成功），不得返回误导性的
    // 「所有模型都未能响应」，必须如实说明已执行 1 次工具且无失败。
    expect(res!.reply).toContain("本轮已执行 1 次工具");
    expect(res!.reply).toContain("未能生成最终文字回复");
    expect(res!.reply).toContain("执行已停止");
    expect(res!.reply).toContain("失败的工具：（无）");
    // 不得出现旧的误导性兜底文案
    expect(res!.reply).not.toContain("所有已启用的模型提供商均未能响应");
  });

  it("失败工具名列进兜底回复（失败写入脚注）", async () => {
    const p1Calls = { v: 0 };
    const p1 = makeEmptyAfterToolServer(p1Calls, "fail_tool");
    await new Promise<void>((r) => p1.listen(0, r));
    const port1 = (p1.address() as { port: number }).port;

    const p2Calls = { v: 0 };
    const p2 = http.createServer((_req, res) => {
      p2Calls.v++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop" }], usage: { total_tokens: 1 } }));
    });
    await new Promise<void>((r) => p2.listen(0, r));
    const port2 = (p2.address() as { port: number }).port;

    const { dep, provider1, provider2 } = finalizerDeps(port1, port2);
    const res = await tryCallLLM(dep, {
      message: "hi",
      systemPrompt: "SYS",
      installedSkills: [],
      providers: [provider1, provider2],
      startTime: Date.now(),
      sessionId: `finalizer-failed-write-test-${RUN_TAG}`,
      pendingPermissions: [],
    });
    p1.close();
    p2.close();

    expect(res).not.toBeNull();
    // fail_tool 抛错 → 进入 failedTools → 兜底回复必须带失败工具名
    expect(res!.reply).toContain("fail_tool");
    expect(res!.reply).toContain("失败的工具：");
    expect(res!.reply).toContain("本轮已执行 0 次工具");
  });

  // ═══════════════════════════════════════════════════════════
  // 终态失败盖码 + 人话文案（hermes turn_failure_copy，第四轮 Top5 #5）：
  // 全 provider 失败且最后错误带 ClassifiedError 时，兜底回复按终态
  // reason 给具体描述 + 下一步指引，结果盖 failure_reason / failure_retryable
  // ═══════════════════════════════════════════════════════════
  it("全 provider 失败 + 最后 401 auth → 盖码 + 非可重试 API Key 指引", async () => {
    let p1Calls = 0;
    let p2Calls = 0;
    const failSeq = `ffail-${finalizerSeq + 100}`; // 熔断器隔离：与前面所有 provider 名不重复
    const p1 = http.createServer((_req, res) => {
      p1Calls++;
      res.statusCode = 401;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: { message: "invalid api key" } }));
    });
    await new Promise<void>((r) => p1.listen(0, r));
    const port1 = (p1.address() as { port: number }).port;

    const p2 = http.createServer((_req, res) => {
      p2Calls++;
      res.statusCode = 401;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: { message: "invalid api key" } }));
    });
    await new Promise<void>((r) => p2.listen(0, r));
    const port2 = (p2.address() as { port: number }).port;

    const provider1 = { id: `p1-${failSeq}`, name: `p1-${failSeq}`, provider: "openai", model: "m", baseURL: `http://127.0.0.1:${port1}/v1`, enabled: true, order: 0, timeout: 5000 } as unknown as LLMCallerDeps["providers"][number];
    const provider2 = { id: `p2-${failSeq}`, name: `p2-${failSeq}`, provider: "openai", model: "m", baseURL: `http://127.0.0.1:${port2}/v1`, enabled: true, order: 0, timeout: 5000 } as unknown as LLMCallerDeps["providers"][number];
    const dep = {
      registry: { resolveService: () => null } as unknown as LLMCallerDeps["registry"],
      conversationHistory: new Map(),
      pendingOperations: new Map(),
      toolResultCache: new Map(),
      registeredTools: new Map<string, unknown>(),
      buildSkillsPromptForRun: async () => "",
      recordProviderSuccess: () => {},
      recordProviderFailure: () => {},
      getEventLedger: () => null,
      config: { maxTokens: 4096 } as LLMCallerDeps["config"],
      persona: { name: "t", style: "s", formatConstraints: "" } as LLMCallerDeps["persona"],
      sessionManager: null,
      pluginManager: null,
      maxHistoryLength: 200,
      sessionDataDir: "/tmp",
      sessionPersistenceEnabled: false,
      autoCompactionEnabled: false,
      compactionTokenThreshold: 0,
      compactionManager: null,
      lifecycleManager: null,
      memoryHub: null,
      providers: [provider1, provider2],
    } as unknown as LLMCallerDeps;

    const res = await tryCallLLM(dep, {
      message: "hi",
      systemPrompt: "SYS",
      installedSkills: [],
      providers: [provider1, provider2],
      startTime: Date.now(),
      sessionId: `turn-failure-stamp-test-${RUN_TAG}`,
      pendingPermissions: [],
    });
    p1.close();
    p2.close();

    expect(res).not.toBeNull();
    // ★ 盖码不变式：终态失败结果必带 failure_reason + failure_retryable
    expect(res!.failureReason).toBe("auth");
    expect(res!.failureRetryable).toBe(false);
    // ★ 人话文案：非可重试 auth 指引（检查 API Key），而非通用三条
    expect(res!.reply).toContain("API Key");
    expect(res!.reply).toContain(FAILED_TURN_NOTICE); // 没跑过工具 → 完全失败边界文案
    // 不得再出现旧的通用误导文案
    expect(res!.reply).not.toContain("所有已启用的模型提供商均未能响应");
  });

  it("全 provider 失败 + 最后 429 限流 → 盖码 retryable=true + 耗尽分句", async () => {
    const failSeq = `ffail2-${finalizerSeq + 200}`;
    const p1 = http.createServer((_req, res) => {
      res.statusCode = 429;
      res.setHeader("Content-Type", "application/json");
      // Retry-After: 1 写在消息体（error-classifier 从错误文本解析），阶梯等待仅 1s
      res.end(JSON.stringify({ error: { message: "rate limited, retry after 1 second" } }));
    });
    await new Promise<void>((r) => p1.listen(0, r));
    const port1 = (p1.address() as { port: number }).port;

    const provider1 = { id: `p1-${failSeq}`, name: `p1-${failSeq}`, provider: "openai", model: "m", baseURL: `http://127.0.0.1:${port1}/v1`, enabled: true, order: 0, timeout: 5000 } as unknown as LLMCallerDeps["providers"][number];
    const dep = {
      registry: { resolveService: () => null } as unknown as LLMCallerDeps["registry"],
      conversationHistory: new Map(),
      pendingOperations: new Map(),
      toolResultCache: new Map(),
      registeredTools: new Map<string, unknown>(),
      buildSkillsPromptForRun: async () => "",
      recordProviderSuccess: () => {},
      recordProviderFailure: () => {},
      getEventLedger: () => null,
      config: { maxTokens: 4096 } as LLMCallerDeps["config"],
      persona: { name: "t", style: "s", formatConstraints: "" } as LLMCallerDeps["persona"],
      sessionManager: null,
      pluginManager: null,
      maxHistoryLength: 200,
      sessionDataDir: "/tmp",
      sessionPersistenceEnabled: false,
      autoCompactionEnabled: false,
      compactionTokenThreshold: 0,
      compactionManager: null,
      lifecycleManager: null,
      memoryHub: null,
      providers: [provider1],
    } as unknown as LLMCallerDeps;

    const res = await tryCallLLM(dep, {
      message: "hi",
      systemPrompt: "SYS",
      installedSkills: [],
      providers: [provider1],
      startTime: Date.now(),
      sessionId: `turn-failure-rate-limit-test-${RUN_TAG}`,
      pendingPermissions: [],
    });
    p1.close();

    expect(res).not.toBeNull();
    // 429 → rate_limit（transient）→ retryable=true
    expect(res!.failureReason).toBe("rate_limit");
    expect(res!.failureRetryable).toBe(true);
    // 耗尽文案按 reason 分句 + 通用「稍后重试」出口（无 Retry-After 头 → 不点名重置时间）
    expect(res!.reply).toContain("被限流");
    expect(res!.reply).toContain("稍后重试");
  });
});

// ═══════════════════════════════════════════════════════════
// Anthropic 原生 Messages API（2026-10-26）
// 此前 Anthropic provider 走 OpenAI 兼容的 /v1/chat/completions，
// 官方端点并不支持该路径（一律 404/400），provider 实际不可用。
// 现改为原生 POST /v1/messages：system 顶层字段、tool_use/tool_result
// content blocks、tools 用 input_schema、SSE 事件为 message_start /
// content_block_* / message_delta / message_stop。
// 测试用本地 http server 捕获真实请求体/响应，覆盖请求格式、
// 非流式/流式响应解析、工具往返（tool_use → tool_result → 文本）。
// ═══════════════════════════════════════════════════════════
describe("llm-caller > Anthropic 原生 Messages API", () => {
  // 最小 deps：callLLMOnce 只需要 recordProviderSuccess/Failure + registry
  function minimalDeps(overrides: Partial<LLMCallerDeps> = {}): LLMCallerDeps {
    return {
      registry: undefined,
      recordProviderSuccess: vi.fn(),
      recordProviderFailure: vi.fn(),
      ...overrides,
    } as unknown as LLMCallerDeps;
  }

  function anthropicProvider(port: number, baseURL?: string) {
    return {
      name: "claude",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      apiKey: "sk-ant-test",
      baseURL: baseURL ?? `http://127.0.0.1:${port}`,
      id: "anthropic-1",
      enabled: true,
      order: 0,
      timeout: 5000,
      maxTokens: 4096,
      temperature: 0.3,
    } as unknown as LLMCallerDeps["providers"][number];
  }

  // 启动本地 server，返回 capture 工具
  function captureServer(
    responder: (req: http.IncomingMessage, res: http.ServerResponse, raw: string) => void,
  ): { server: http.Server; captured: Array<{ url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }>; port: number; close: () => void } {
    const captured: Array<{ url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        captured.push({ url: req.url || "", headers: req.headers, body: JSON.parse(raw || "{}") });
        responder(req, res, raw);
      });
    });
    server.listen(0);
    const port = (server.address() as { port: number }).port;
    return { server, captured, port, close: () => server.close() };
  }

  it("请求格式：端点 /v1/messages、system 顶层字段、tools/tool_choice 转换、cache_control 落在 content blocks", async () => {
    const { server, captured, port, close } = captureServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 2 },
      }));
    });
    await new Promise<void>((r) => server.on("listening", r));

    const result = await callLLMOnce(
      anthropicProvider(port),
      [
        { role: "system", content: "SYS-PROMPT" },
        { role: "user", content: "你好" },
      ],
      [{ type: "function", function: { name: "shell_exec", description: "run a command", parameters: { type: "object", properties: {} } } }],
      "auto",
      undefined,
      minimalDeps(),
    );
    close();

    expect(result).not.toBeNull();
    // 端点：/v1/messages（baseURL 无 /v1 时自动补）
    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe("/v1/messages");
    // 认证头：Anthropic 原生格式
    expect(captured[0].headers["x-api-key"]).toBe("sk-ant-test");
    expect(captured[0].headers["anthropic-version"]).toBe("2023-06-01");
    expect(captured[0].headers.authorization).toBeUndefined();

    const body = captured[0].body;
    expect(body.model).toBe("claude-sonnet-4-6");
    expect(body.max_tokens).toBe(4096);
    expect(body.temperature).toBe(0.3);
    expect(body.stream).toBe(false);

    // system 提到顶层（content blocks 数组），且首条 system 带 cache_control 断点
    expect(Array.isArray(body.system)).toBe(true);
    const sysBlocks = body.system as Array<Record<string, unknown>>;
    expect(sysBlocks[0]).toMatchObject({ type: "text", text: "SYS-PROMPT" });
    expect(sysBlocks[0].cache_control).toEqual({ type: "ephemeral" });

    // messages 不含 system 角色
    const msgs = body.messages as Array<Record<string, unknown>>;
    expect(msgs.every((m) => m.role !== "system")).toBe(true);
    expect(msgs[0].role).toBe("user");
    // cache_control 从 message 对象移到 content block 上（Anthropic 断点语义）。
    // ★ P0-5 策略更新：末尾 user 消息逐轮必变，永不挂断点（断点 2-4 只挂
    // volatile 区域之前的 history 尾部）。本用例无 history，仅 system 断点生效。
    expect(msgs[0].cache_control).toBeUndefined();
    const userBlocks = msgs[0].content as Array<Record<string, unknown>>;
    expect(userBlocks[0]).toMatchObject({ type: "text", text: "你好" });
    expect(userBlocks[0].cache_control).toBeUndefined();

    // tools：input_schema 而非 function.parameters
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools[0]).toMatchObject({ name: "shell_exec", description: "run a command" });
    expect(tools[0].input_schema).toBeDefined();
    expect(tools[0].function).toBeUndefined();
    // tool_choice：{type:"auto"} 对象
    expect(body.tool_choice).toEqual({ type: "auto" });

    // 响应解析：content text → content；usage input+output → total/prompt
    expect(result!.message.content).toBe("ok");
    expect(result!.tokensUsed).toBe(12);
    expect(result!.promptTokens).toBe(10);
  });

  it("请求格式：baseURL 已含 /v1 或 OpenAI 兼容路径时端点归一化为 /v1/messages", async () => {
    const { server, captured, port, close } = captureServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ content: [{ type: "text", text: "x" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
    await new Promise<void>((r) => server.on("listening", r));

    // baseURL 带 /v1 后缀
    await callLLMOnce(
      anthropicProvider(port, `http://127.0.0.1:${port}/v1`),
      [{ role: "user", content: "q" }],
      [],
      "auto",
      undefined,
      minimalDeps(),
    );
    // baseURL 是 OpenAI 兼容路径（/v1/chat/completions）
    await callLLMOnce(
      anthropicProvider(port, `http://127.0.0.1:${port}/v1/chat/completions`),
      [{ role: "user", content: "q" }],
      [],
      "auto",
      undefined,
      minimalDeps(),
    );
    close();

    expect(captured[0].url).toBe("/v1/messages");
    expect(captured[1].url).toBe("/v1/messages");
  });

  it("非流式响应：tool_use content block → 通用 tool_calls", async () => {
    const { server, port, close } = captureServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        content: [
          { type: "text", text: "让我执行：" },
          { type: "tool_use", id: "toolu_123", name: "shell_exec", input: { command: "ls" } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 30, output_tokens: 12, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 },
      }));
    });
    await new Promise<void>((r) => server.on("listening", r));

    const result = await callLLMOnce(
      anthropicProvider(port),
      [{ role: "user", content: "列目录" }],
      [],
      "auto",
      undefined,
      minimalDeps(),
    );
    close();

    expect(result).not.toBeNull();
    expect(result!.message.content).toBe("让我执行：");
    expect(result!.message.tool_calls).toHaveLength(1);
    expect(result!.message.tool_calls?.[0]).toMatchObject({
      id: "toolu_123",
      type: "function",
      function: { name: "shell_exec", arguments: JSON.stringify({ command: "ls" }) },
    });
    // usage：total = input + output；cache 字段透传（normalizeUsage 识别）
    expect(result!.tokensUsed).toBe(42);
    expect(result!.promptTokens).toBe(30);
    expect(result!.usageDetails).toMatchObject({
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 5,
    });
  });

  it("流式响应：Anthropic SSE 事件解析（文本增量 + 工具调用分片 + usage）", async () => {
    const events = [
      { type: "message_start", message: { id: "msg_1", role: "assistant", content: [], usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 80, cache_creation_input_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " world" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_s1", name: "shell_exec", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"command"' } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: ':"ls"}' } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 25 } },
      { type: "message_stop" },
    ];
    const sse = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
    const { server, port, close } = captureServer((_req, res) => {
      res.setHeader("Content-Type", "text/event-stream");
      res.end(sse);
    });
    await new Promise<void>((r) => server.on("listening", r));

    const onProgress = vi.fn();
    const result = await callLLMOnce(
      anthropicProvider(port),
      [{ role: "user", content: "hello" }],
      [],
      "auto",
      onProgress,
      minimalDeps(),
    );
    close();

    expect(result).not.toBeNull();
    // 文本增量拼接
    expect(result!.message.content).toBe("Hello world");
    // 工具调用：id/name 来自 content_block_start，参数由 input_json_delta 累积
    expect(result!.message.tool_calls).toHaveLength(1);
    expect(result!.message.tool_calls?.[0]).toMatchObject({
      id: "toolu_s1",
      type: "function",
      function: { name: "shell_exec", arguments: '{"command":"ls"}' },
    });
    // usage：message_start 的 input + message_delta 的累计 output
    expect(result!.promptTokens).toBe(100);
    expect(result!.tokensUsed).toBe(125);
    expect(result!.usageDetails).toMatchObject({
      input_tokens: 100,
      output_tokens: 25,
      cache_read_input_tokens: 80,
    });
    // token 事件下发（流式可见性）
    const tokenEvents = onProgress.mock.calls.filter((c) => (c[0] as { type?: string }).type === "token");
    expect(tokenEvents.length).toBeGreaterThan(0);
  });

  it("工具往返：tool_use → tool_result → 最终文本（第二次请求体校验）", async () => {
    let call = 0;
    const { server, captured, port, close } = captureServer((_req, res) => {
      call++;
      if (call === 1) {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          content: [{ type: "tool_use", id: "toolu_rt", name: "echo_tool", input: { msg: "hi" } }],
          stop_reason: "tool_use",
          usage: { input_tokens: 10, output_tokens: 5 },
        }));
      } else {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          content: [{ type: "text", text: "done" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 20, output_tokens: 3 },
        }));
      }
    });
    await new Promise<void>((r) => server.on("listening", r));

    const dep = minimalDeps({
      conversationHistory: new Map(),
      pendingOperations: new Map(),
      toolResultCache: new Map(),
      registeredTools: new Map([
        ["echo_tool", {
          definition: { name: "echo_tool", description: "echo back", parameters: {} },
          handler: async () => "echo-result",
        }],
      ]),
      buildSkillsPromptForRun: async () => "",
      getEventLedger: () => null,
      config: { maxTokens: 4096 } as LLMCallerDeps["config"],
      persona: { name: "t", style: "s", formatConstraints: "" } as LLMCallerDeps["persona"],
      maxHistoryLength: 200,
      sessionDataDir: "/tmp",
    });

    const res = await tryCallLLM(dep, {
      message: "echo hi",
      systemPrompt: "SYS",
      installedSkills: [],
      providers: [anthropicProvider(port)],
      startTime: Date.now(),
      sessionId: `anthropic-rt-${RUN_TAG}`,
      pendingPermissions: [],
    });
    close();

    expect(res).not.toBeNull();
    expect(res!.reply).toBe("done");
    expect(res!.toolsExecuted).toBe(true);
    expect(captured).toHaveLength(2);

    // 第二次请求体：assistant 消息含 tool_use block；user 消息含 tool_result block
    const msgs = captured[1].body.messages as Array<Record<string, unknown>>;
    const assistantWithToolUse = msgs.find((m) =>
      m.role === "assistant" &&
      Array.isArray(m.content) &&
      (m.content as Array<Record<string, unknown>>).some((b) => b.type === "tool_use"),
    );
    expect(assistantWithToolUse).toBeDefined();
    expect((assistantWithToolUse!.content as Array<Record<string, unknown>>)[0]).toMatchObject({
      type: "tool_use",
      id: "toolu_rt",
      name: "echo_tool",
      input: { msg: "hi" },
    });
    const toolResultMsg = msgs.find((m) =>
      m.role === "user" &&
      Array.isArray(m.content) &&
      (m.content as Array<Record<string, unknown>>).some((b) => b.type === "tool_result"),
    );
    expect(toolResultMsg).toBeDefined();
    expect((toolResultMsg!.content as Array<Record<string, unknown>>)[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "toolu_rt",
      content: "echo-result",
    });
  });

  it("OpenAI 兼容路径不受 Anthropic 分支影响（回归）", async () => {
    const { server, captured, port, close } = captureServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "openai-ok" }, finish_reason: "stop" }],
        usage: { total_tokens: 7, prompt_tokens: 5 },
      }));
    });
    await new Promise<void>((r) => server.on("listening", r));

    const result = await callLLMOnce(
      { ...anthropicProvider(port), provider: "openai", name: "openai-test", baseURL: `http://127.0.0.1:${port}/v1` } as unknown as LLMCallerDeps["providers"][number],
      [{ role: "user", content: "q" }],
      [],
      "auto",
      undefined,
      minimalDeps(),
    );
    close();

    expect(result!.message.content).toBe("openai-ok");
    expect(captured[0].url).toBe("/v1/chat/completions");
    expect(captured[0].headers.authorization).toBe("Bearer sk-ant-test");
  });
});

// ═══════════════════════════════════════════════════════════
// P0-5 缓存稳定性回归：tc="none"（nudge 收尾）时 tools 段必须保持稳定
//
// 背景：曾用「tc="none" 时传空 tools 数组」强制禁用工具调用——理由是部分
// OpenAI 兼容网关在不设 tool_choice 时按规范回退默认 "auto"，模型照常输出
// tool_calls（agnes-3.0-flash 实测）。但 tools 是请求体的固定段，逐轮在
// 「有/无」之间翻转会让前缀缓存在 tools 段处分叉；而 nudge 在 2 次成功
// 工具调用后即触发，等于**每个编码轮都翻转一次**，缓存命中率在收尾阶段
// 骤降（这正是「命中率上不去」的主因之一）。
//
// 修复：tools 始终下发 + 显式 tool_choice:"none"（网关真正收到禁用指令，
// 请求体字节稳定）；个别网关若仍无视 tool_choice，由 toolCallsNoneRefusals
// 兜底拒绝执行——语义与「置空 tools」等价，但不再击穿缓存。
//
// ★ 2026-10-28 架构演进（v5 Task 3/10 事故）：nudge 只对创造性任务生效
//  （Fix 2），而创造性任务在 4194 行已硬禁用 tools（tools=[]）——nudge 的
//  「保留 tools + tool_choice:none」在生产路径不可达，仅当网关无视 tools
//  缺失仍返回 tool_calls 时由拒绝兜底拦截。请求体构建层的「tools + 显式
//  tool_choice:none」仍由下方 callLLMOnce 单测（toolChoice='none'/'auto'）
//  直接覆盖；本 describe 的 tryCallLLM 集成测试验证拒绝兜底的回灌行为。
// ═══════════════════════════════════════════════════════════
describe("llm-caller > tc=none 时 tools 段保持稳定（P0-5 缓存回归）", () => {
  function captureServer(
    responder: (req: http.IncomingMessage, res: http.ServerResponse, raw: string) => void,
  ): { server: http.Server; captured: Array<Record<string, unknown>>; port: number; close: () => void } {
    const captured: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        captured.push(JSON.parse(raw || "{}"));
        responder(req, res, raw);
      });
    });
    server.listen(0);
    const port = (server.address() as { port: number }).port;
    return { server, captured, port, close: () => server.close() };
  }

  function openAIProvider(port: number) {
    return {
      name: "local", provider: "openai", model: "m",
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: "sk-test",
      enabled: true, order: 0, timeout: 5000, maxTokens: 4096, temperature: 0.3,
    } as unknown as LLMCallerDeps["providers"][number];
  }

  function minimalDeps(overrides: Partial<LLMCallerDeps> = {}): LLMCallerDeps {
    return {
      config: { maxTokens: 4096 } as LLMCallerDeps["config"],
      providers: [],
      persona: { name: "t", style: "s", formatConstraints: "" } as LLMCallerDeps["persona"],
      registeredTools: new Map(),
      conversationHistory: new Map(),
      maxHistoryLength: 200,
      providerStats: new Map(),
      pluginManager: null,
      registry: { resolveService: () => null } as unknown as LLMCallerDeps["registry"],
      sessionManager: null,
      pendingOperations: new Map(),
      toolResultCache: new Map(),
      sessionDataDir: "/tmp",
      sessionPersistenceEnabled: false,
      autoCompactionEnabled: false,
      compactionTokenThreshold: 0,
      compactionManager: null,
      lifecycleManager: null,
      memoryHub: null,
      recordProviderSuccess: () => {},
      recordProviderFailure: () => {},
      getEventLedger: () => null,
      ...overrides,
    } as unknown as LLMCallerDeps;
  }

  const TOOLS = [
    { type: "function", function: { name: "shell_exec", description: "run a command", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } } },
    { type: "function", function: { name: "file_read", description: "read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  ];

  const okReply = (content: string) => JSON.stringify({
    choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { total_tokens: 10, prompt_tokens: 8 },
  });

  const toolCallReply = (id: string, name: string, args: Record<string, unknown>) => JSON.stringify({
    choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }],
    usage: { total_tokens: 10, prompt_tokens: 8 },
  });

  it("callLLMOnce：toolChoice='none' 时仍下发完整 tools 数组 + 显式 tool_choice='none'", async () => {
    const { server, captured, port, close } = captureServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(okReply("done"));
    });
    await new Promise<void>((r) => server.on("listening", r));

    const result = await callLLMOnce(openAIProvider(port), [{ role: "user", content: "q" }], TOOLS, "none", undefined, minimalDeps());
    close();

    expect(result).not.toBeNull();
    const body = captured[0];
    // 回归核心：tools 段不得因 toolChoice="none" 被摘掉（摘掉 = 逐轮翻转击穿缓存）
    expect(body.tools).toEqual(TOOLS);
    // 且必须显式下发 "none"——不设时网关按规范回退 "auto"，模型继续调工具
    expect(body.tool_choice).toBe("none");
  });

  it("callLLMOnce：toolChoice='auto' 时行为不变（tools + tool_choice:'auto'）", async () => {
    const { server, captured, port, close } = captureServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(okReply("done"));
    });
    await new Promise<void>((r) => server.on("listening", r));

    const result = await callLLMOnce(openAIProvider(port), [{ role: "user", content: "q" }], TOOLS, "auto", undefined, minimalDeps());
    close();

    expect(result).not.toBeNull();
    expect(captured[0].tools).toEqual(TOOLS);
    expect(captured[0].tool_choice).toBe("auto");
  });

  it("tryCallLLM：创造性任务禁用 tools 后，网关无视禁用仍返回 tool_calls 时拒绝执行并回灌拒绝结果", async () => {
    // 轮次剧本：
    //   round0/round1 → 网关无视 tools 禁用仍返回工具调用（成功执行 → successfulToolCalls=2）
    //   round2         → nudge 生效（tc 变 "none"），网关仍返回 tool_calls → 必须被拒绝
    //   round3         → 返回文本收尾
    // 创造性任务（设计 API）→ isCreativeTask=true → tools 置空（硬禁用，4194 行）。
    // 个别网关无视请求中缺失的 tools 仍返回 tool_calls——拒绝兜底
    // （toolCallsNoneRefusals，4842 行）负责拦截，并把拒绝结果回灌
    // （保持 OpenAI 消息格式合法——否则下一轮请求会带无人应答的 tool_calls 被网关 400）。
    // 注意：每轮工具参数必须互不相同——工具结果缓存以 args 为键，参数相同会
    //   命中缓存而跳过 handler（本回归曾因此误判为「工具未执行」）。
    let call = 0;
    const handler = vi.fn(async () => ({ ok: true }));
    const { server, captured, port, close } = captureServer((_req, res) => {
      call++;
      res.setHeader("Content-Type", "application/json");
      if (call === 1) {
        res.end(toolCallReply("tc-1", "my_test_tool", { cmd: "echo first" }));
      } else if (call === 2) {
        res.end(toolCallReply("tc-2", "my_test_tool", { cmd: "echo second" }));
      } else if (call === 3) {
        res.end(toolCallReply("tc-3", "my_test_tool", { cmd: "echo should-not-run" }));
      } else {
        res.end(okReply("FINAL"));
      }
    });
    await new Promise<void>((r) => server.on("listening", r));

    // 自定义工具名不在任何 TOOL_GROUP 内 → buildOpenAITools 无条件下发
    const registeredTools = new Map([
      ["my_test_tool", {
        definition: { name: "my_test_tool", description: "test tool", parameters: { cmd: { type: "string", description: "command to run" } } },
        handler,
      }],
    ]);
    const dep = minimalDeps({ registeredTools });
    const res = await tryCallLLM(dep, {
      message: "设计一个 RESTful API 并给出完整方案",
      systemPrompt: "SYS",
      installedSkills: [],
      providers: [openAIProvider(port)],
      startTime: Date.now(),
      sessionId: `p0-5-tc-none-${RUN_TAG}`,
      pendingPermissions: [],
    });
    close();

    // 前两轮工具调用被真正执行（非合规网关无视 tools 缺失仍返回 tool_calls；
    // handler 收到的是带 _signal 的 args，只断言 cmd）
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls.map((c) => (c[0] as { cmd?: string }).cmd)).toEqual(["echo first", "echo second"]);

    // 创造性任务硬禁用：所有轮次请求均不下发 tools/tool_choice
    // （tools 在请求体末尾，置空只丢 tools 段自身的缓存、不影响 messages 前缀）
    expect(captured.every((b) => b.tools === undefined)).toBe(true);
    expect(captured.every((b) => b.tool_choice === undefined)).toBe(true);

    // 被拒绝的那次调用不得触达 handler，且拒绝结果已回灌给模型
    // （tool 角色 + 拒绝说明），保证下一轮请求格式合法（无人应答的 tool_calls 会被网关 400）
    const lastMsgs = captured[3].messages as Array<{ role: string; content: unknown }>;
    const refusal = lastMsgs.filter((m) => m.role === "tool").pop();
    expect(refusal).toBeDefined();
    expect(String(refusal!.content)).toContain("tool_choice=none");
    expect(String(refusal!.content)).toContain("已拒绝执行");

    expect(res?.reply).toBe("FINAL");
  });
});

describe("P0-5 buildOpenAITools — 领域工具分组瘦身 + 输出分档（缓存前缀稳定）", () => {
  const mk = (names: string[]) =>
    new Map(names.map((n) => [n, { definition: { name: n, description: `desc of ${n}`, parameters: {} }, handler: async () => ({}) }]));

  // 取真实注册集的一批：core + 刻意常驻的编码基座 + 各分组代表（含创建类）
  const REG = mk([
    // core
    "web_search", "web_fetch", "file_read", "file_write",
    "file_list", "file_delete", "shell_exec", "sequential_thinking",
    // ★ 刻意保留常驻的编码基座工具（未分组 → 恒定下发）
    "apply_patch", "code_search", "dev_check", "execute_code", "verify_project",
    "todo_list", "document", "task_plan", "report", "classify_task",
    // browser / email / media
    "browser_navigate", "browser_wait", "browser_scroll",
    "email", "video", "music", "image_generate",
    // P0-5 收进分组的领域工具
    "git", "kanban", "vision_analyze", "computer_use",
    "checkpoint", "scheduler", "memory", "workflow",
    "skill_manage", "skill_list", "skill_view",
  ]);
  const evalFn = (fn: () => boolean) => fn();

  const run = (msg: string | undefined, base?: Set<string> | null) => {
    const out: { activeTools?: Set<string> } = {};
    const names = buildOpenAITools(REG, msg, evalFn, base, out).map((t) => t.function.name as string);
    return { names, active: out.activeTools };
  };

  /** 常驻编码基座：任何措辞（哪怕完全无关）都必须在手（core 组 + 创建类白名单） */
  const ALWAYS_ON = [
    "web_search", "web_fetch", "file_write", "file_read",
    "file_list", "file_delete", "shell_exec", "sequential_thinking",
    "execute_code", "todo_list",
    // 创建类白名单恒定下发
    "email", "git", "kanban", "skill_manage", "scheduler",
  ];
  /** 领域工具：关键词不命中时必须被裁掉（这正是本次瘦身的目标） */
  const DOMAIN_GATED = [
    // dev 组
    "dev_check", "code_search", "verify_project",
    // report 组
    "report",
    // planning 组
    "task_plan", "classify_task",
    // memory / vision / media 组
    "memory", "vision_analyze", "computer_use", "checkpoint",
    "workflow", "video", "music", "image_generate",
    "browser_navigate", "browser_wait", "browser_scroll",
  ];

  it("无关消息：常驻编码基座全在，领域工具全裁", () => {
    const { names } = run("今天天气怎么样");
    for (const n of ALWAYS_ON) expect(names).toContain(n);
    for (const n of DOMAIN_GATED) expect(names).not.toContain(n);
  });

  it("创建类工具（白名单）即使所属组未激活也恒定下发", () => {
    const { names } = run("今天天气怎么样");
    expect(names).toContain("email");
    expect(names).toContain("scheduler");
    expect(names).toContain("kanban");
    expect(names).toContain("git");
    expect(names).toContain("skill_manage");
    expect(names).toContain("file_write");
  });

  it("关键词命中即下发对应组的全部工具", () => {
    const git = run("帮我看看这个仓库的改动并提交").names;
    expect(git).toContain("git");

    const mail = run("帮我收一下邮件").names;
    expect(mail).toContain("email");

    const shot = run("帮我分析这张截图").names;
    expect(shot).toContain("vision_analyze");

    const mem = run("帮我记住这个约定").names;
    expect(mem).toContain("memory");

    const web = run("打开网页看看").names;
    expect(web).toContain("browser_navigate");
    expect(web).toContain("browser_wait");
    expect(web).toContain("browser_scroll");

    const song = run("下载一首歌").names;
    expect(song).toContain("music");
  });

  it("新激活的组排在数组末尾 → 前缀只增不改（缓存不失配）", () => {
    const r1 = run("帮我看看这个仓库的改动");
    expect(r1.names).toContain("git");

    // turn2 激活 vision 组：git 工具位置必须原封不动，vision 工具只能追加在末尾
    const r2 = run("顺便帮我分析这张截图", r1.active!);
    expect(r2.names).toContain("vision_analyze");
    expect(r2.names.slice(0, r1.names.length)).toEqual(r1.names);
    expect(r2.names.indexOf("vision_analyze")).toBeGreaterThan(r2.names.indexOf("git"));
  });

  it("同轮激活多个组：按组声明序排列，稳态后字节恒定", () => {
    const r1 = run("帮我看看这个仓库的改动");
    const r2 = run("顺便帮我分析这张截图并记住这个约定", r1.active!);
    expect(r2.names).toContain("vision_analyze");
    expect(r2.names).toContain("memory");
    // 声明序：memory 在 vision 之前
    expect(r2.names.indexOf("memory")).toBeLessThan(r2.names.indexOf("vision_analyze"));
    // 但 git 组声明在 memory **之后**、却**先**被激活 → 必须仍排在它们前面：
    // 组位次按「首次激活序」（baseTools 插入序）而非「组声明序」。
    // 若按声明序排，git 会在下一轮「转为已激活」时插到中间 → 缓存全量失配。
    expect(r2.names.indexOf("git")).toBeLessThan(r2.names.indexOf("memory"));
    expect(r2.names.indexOf("git")).toBeLessThan(r2.names.indexOf("vision_analyze"));

    const r3 = run("再随便说点什么", r2.active!);
    expect(r3.names).toEqual(r2.names);
  });

  it("message === undefined（/health 计数路径）仍全量下发", () => {
    const { names } = run(undefined);
    for (const n of DOMAIN_GATED) expect(names).toContain(n);
    for (const n of ALWAYS_ON) expect(names).toContain(n);
  });
});

describe("llm-caller > prompt cache 命中率指标（P0-5：网关未上报缓存字段时不得记 0%）", () => {
  function captureServer(
    responder: (req: http.IncomingMessage, res: http.ServerResponse, raw: string) => void,
  ): { server: http.Server; captured: Array<Record<string, unknown>>; port: number; close: () => void } {
    const captured: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        captured.push(JSON.parse(raw || "{}"));
        responder(req, res, raw);
      });
    });
    server.listen(0);
    const port = (server.address() as { port: number }).port;
    return { server, captured, port, close: () => server.close() };
  }

  const openAIProvider = (port: number) =>
    ({
      name: "local", provider: "openai", model: "m",
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: "sk-test", enabled: true, order: 0, timeout: 5000,
      maxTokens: 4096, temperature: 0.3,
    }) as unknown as LLMCallerDeps["providers"][number];

  const replyWithUsage = (usage: Record<string, unknown>) => JSON.stringify({
    choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
    usage,
  });

  /** 记录 recordLLMCacheHit 调用的假 observability 服务 */
  const fakeObservability = () => {
    const calls: Array<{ provider: string; model: string; hit: number; miss: number }> = [];
    return {
      calls,
      service: {
        recordLLMCacheHit: (provider: string, model: string, hit: number, miss: number) => {
          calls.push({ provider, model, hit, miss });
        },
      },
    };
  };

  async function runOnce(port: number, obs: ReturnType<typeof fakeObservability>) {
    const dep: LLMCallerDeps = {
      config: { maxTokens: 4096 } as LLMCallerDeps["config"],
      providers: [openAIProvider(port)],
      persona: { name: "t", style: "s", formatConstraints: "" } as LLMCallerDeps["persona"],
      registeredTools: new Map(),
      conversationHistory: new Map(),
      maxHistoryLength: 200,
      providerStats: new Map(),
      pluginManager: null,
      registry: {
        resolveService: (name: string) => (name === "observability" ? obs.service : null),
      } as unknown as LLMCallerDeps["registry"],
      sessionManager: null,
      pendingOperations: new Map(),
      toolResultCache: new Map(),
      sessionDataDir: "/tmp",
      sessionPersistenceEnabled: false,
      autoCompactionEnabled: false,
      compactionTokenThreshold: 0,
      compactionManager: null,
      lifecycleManager: null,
      memoryHub: null,
      recordProviderSuccess: () => {},
      recordProviderFailure: () => {},
      getEventLedger: () => null,
    } as unknown as LLMCallerDeps;

    return tryCallLLM(dep, {
      message: "q",
      systemPrompt: "SYS",
      installedSkills: [],
      providers: [openAIProvider(port)],
      startTime: Date.now(),
      sessionId: `cache-metric-${RUN_TAG}`,
      pendingPermissions: [],
    });
  }

  it("网关回传 prompt_tokens_details.cached_tokens → 指标按真值发射", async () => {
    const { server, port, close } = captureServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(replyWithUsage({ total_tokens: 8, prompt_tokens: 8, prompt_tokens_details: { cached_tokens: 6 } }));
    });
    await new Promise<void>((r) => server.on("listening", r));

    const obs = fakeObservability();
    await runOnce(port, obs);
    close();

    expect(obs.calls).toHaveLength(1);
    expect(obs.calls[0]).toMatchObject({ hit: 6, miss: 2 });
  });

  it("网关完全不回传缓存字段 → 不发指标（不得把「未上报」记成「0 命中」）", async () => {
    const { server, port, close } = captureServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      // 典型「不上报缓存」的 OpenAI 兼容 usage：只有 token 总数
      res.end(replyWithUsage({ total_tokens: 8, prompt_tokens: 8, completion_tokens: 0 }));
    });
    await new Promise<void>((r) => server.on("listening", r));

    const obs = fakeObservability();
    await runOnce(port, obs);
    close();

    expect(obs.calls).toHaveLength(0);
  });

  it("网关回传 cached_tokens:0（会话首轮冷启动）→ 必须按 0 命中计入分母", async () => {
    // 旧实现用 `canon.cacheReadTokens || undefined` 把真实的 0 塌成 undefined →
    // 指标不发 → 命中率分母只含命中轮次 → 命中率虚高到接近 100%。
    // 真实数据佐证：data/token-usage/records.json 4273 条里从未出现显式 0。
    const { server, port, close } = captureServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(replyWithUsage({ total_tokens: 8, prompt_tokens: 8, prompt_tokens_details: { cached_tokens: 0 } }));
    });
    await new Promise<void>((r) => server.on("listening", r));

    const obs = fakeObservability();
    await runOnce(port, obs);
    close();

    expect(obs.calls).toHaveLength(1);
    expect(obs.calls[0]).toMatchObject({ hit: 0, miss: 8 });
  });
});

// ═══════════════════════════════════════════════════════════
// 测试套件：extractClaimedFilePaths / extractExecutedShellCommands
// 覆盖：v4 压测 Task 7/8 磁盘核验漏检回归（2026-10-28）
// ═══════════════════════════════════════════════════════════

describe("extractClaimedFilePaths — 裸文件名 + 目录拼接（v4 Task 7/8 回归）", () => {
  it("★ Task 7 实录：反引号裸文件名 + 同行目录 → 拼接出绝对路径", () => {
    const reply =
      "已创建完成。在 `/tmp/v4-monitor/` 目录下，已生成 `monitor.sh`（监控脚本）和 `notify.sh`（告警通知脚本）。接下来是第三个文件（systemd service）以及部署验证说明。";
    const paths = extractClaimedFilePaths(reply);
    expect(paths).toContain("/tmp/v4-monitor/monitor.sh");
    expect(paths).toContain("/tmp/v4-monitor/notify.sh");
  });

  it("★ Task 8 实录：无反引号裸文件名 + 同行目录", () => {
    const reply =
      "🎉 所有 5 个子任务已成功完成！\n✅ **创建目录 /tmp/v4-ratelimit 并初始化 ratelimit.js 文件，实现 TokenBucket 类**";
    const paths = extractClaimedFilePaths(reply);
    expect(paths).toContain("/tmp/v4-ratelimit/ratelimit.js");
  });

  it("跨行：目录在前一行，文件名在后一行", () => {
    const reply = "在 /tmp/v4-x 目录下工作。\n已生成 `report.md`。";
    const paths = extractClaimedFilePaths(reply);
    expect(paths).toContain("/tmp/v4-x/report.md");
  });

  it("否定语境（不存在/未创建）不拼接", () => {
    const reply = "在 /tmp/v4-monitor 下，monitor.sh 不存在，未创建。";
    const paths = extractClaimedFilePaths(reply);
    expect(paths).not.toContain("/tmp/v4-monitor/monitor.sh");
  });

  // ★ v26 smoke 实证：模型照抄任务原文的相对写法 `data/workspace/x`，
  //   工具侧会剥前缀落到 workspace 根；声称核验必须同源解析，否则拼出
  //   `<ws>/data/workspace/x` 双前缀 → 虚假 disk_files_missing 续跑 3 次。
  it("相对路径带 data/workspace/ 前缀时不二次拼接", () => {
    const ws = "/home/chy/EvoClaw/data/workspace";
    const paths = extractClaimedFilePaths("已创建 `data/workspace/v26-smoke2/a.txt` 并验证。", ws);
    expect(paths).toContain(`${ws}/v26-smoke2/a.txt`);
    expect(paths).not.toContain(`${ws}/data/workspace/v26-smoke2/a.txt`);
  });

  // ★ 2026-11-23 v29 T4 实证：模型自述「在 data/workspace 下创建 ratelimit.js」
  //   （无尾斜杠、无子段，工具默认 cwd 写法）——裸名须拼到 baseDir 本身，
  //   而非不存在的 `<root>/data/workspace/` 段。
  it("★ v29 T4：`data/workspace` 别名（无子段）登记为 baseDir 提及，裸名拼到工作区根", () => {
    const ws = "/home/chy/EvoClaw/data/workspace";
    // 根级裸名与显式相对路径不同名（同名会被 v22 守卫视为引用跳过，属既有保守行为）
    const reply =
      "已完成。所有文件都在 `data/workspace` 目录下：\n" +
      "- 已创建 `v29-t4/ratelimit.js`：滑动窗口限流器\n" +
      "- 已创建 `cleanup.sh`：根级清理脚本。";
    const paths = extractClaimedFilePaths(reply, ws);
    // 子段写法走 explicitRelativePaths；根级裸名拼 baseDir（而非 <root>/data/workspace/…）
    expect(paths).toContain(`${ws}/v29-t4/ratelimit.js`);
    expect(paths).toContain(`${ws}/cleanup.sh`);
    expect(paths).not.toContain(`${ws}/data/workspace/cleanup.sh`);
  });

  // ★ 2026-11-23 v29 T4 实证（D2）：模型按容器/约定路径写 `/workspace/…`——
  //   盘上不存在 `/workspace` 根，工具契约里它即 workspace 根别名。
  it("★ v29 T4：`/workspace/…` 提及归一化到 baseDir（幻觉根不再产生缺失误报）", () => {
    const ws = "/home/chy/EvoClaw/data/workspace";
    const reply = "已创建 `/workspace/v29-t4/ratelimit.js`。";
    const paths = extractClaimedFilePaths(reply, ws);
    expect(paths).toContain(`${ws}/v29-t4/ratelimit.js`);
    expect(paths).not.toContain("/workspace/v29-t4/ratelimit.js");
  });

  // ★ 2026-11-23 v29b T3 实证（D2 补漏）：行内目录拼接基准（lineDir）旧代码
  //   未归一化 `/workspace/…`，跨行回退基准归一化了但行内没跟上 → 裸名仍拼到
  //   不存在的 /workspace 根 → 落点漂移误报。bullet 绝对路径条目（策略 2.7）
  //   同理。
  it("★ v29b T3：行内 `/workspace/…` 提及 + 裸名拼接归一化到 baseDir（lineDir 补漏）", () => {
    const ws = "/home/chy/EvoClaw/data/workspace";
    const reply = [
      "已完成。`data/workspace/v29b-t3/scanner.js` 与 `data/workspace/v29b-t3/scanner.test.js` 已创建，",
      "fixtures/ 下生成 3 个样例文件 leak.txt、clean.txt、encoded.txt。自测通过。",
    ].join("\n");
    const paths = extractClaimedFilePaths(reply, ws);
    expect(paths).toContain(`${ws}/v29b-t3/scanner.js`);
    expect(paths).toContain(`${ws}/v29b-t3/scanner.test.js`);
    // 裸名不再拼到幻觉 /workspace 根
    expect(paths.filter((p) => p.startsWith("/workspace/"))).toEqual([]);
  });

  it("★ v29b T3：bullet 行 `/workspace/…` 绝对路径条目同口径归一化", () => {
    const ws = "/home/chy/EvoClaw/data/workspace";
    const reply = "完成。文件：\n- /workspace/v29b-t3/out.md";
    const paths = extractClaimedFilePaths(reply, ws);
    expect(paths).toContain(`${ws}/v29b-t3/out.md`);
    expect(paths).not.toContain("/workspace/v29b-t3/out.md");
  });

  it("★ 运行时写目标（记录到/输出到）不视为声称创建的文件", () => {
    // 复测 Task 7 误报：monitor.sh 脚本运行期把告警写入 alert.log，
    // 回复「超阈值时记录到 `/tmp/v4-monitor/alert.log`」是脚本行为描述，
    // 不是模型声称创建的文件——不得触发磁盘核验更正。
    const reply =
      "三个文件都放在 /tmp/v4-monitor/ 下。\n`monitor.sh`：超阈值时记录到 `/tmp/v4-monitor/alert.log` 并调用 `notify.sh` 发告警。";
    const paths = extractClaimedFilePaths(reply);
    expect(paths).not.toContain("/tmp/v4-monitor/alert.log");
  });

  it("★ v7 复测 Task 7 实录：「会尝试写」运行期行为不触发更正脚注", () => {
    // v7 复测最终回复（recovery 摘要）含「且会尝试写 `/tmp/v4-monitor/alert.log`
    // 并调用 `alert.sh`」——alert.log 是脚本运行期输出，「尝试写」前缀区别于
    // 完成声明「已写入」。修复前被误提取 → 触发虚假「⚠️ 任务未完成」更正脚注。
    const reply =
      "验证完成。`/tmp/v4-monitor/` 下 4 个文件全部就位：\n" +
      "- `monitor.sh`、`alert.sh`（脚本）\n" +
      "- `evomon.service`、`evomon.timer`（systemd 单元）\n" +
      "一点说明：`monitor.sh` 会尝试写 `/tmp/v4-monitor/alert.log` 并调用 `alert.sh`。";
    const paths = extractClaimedFilePaths(reply);
    expect(paths).toContain("/tmp/v4-monitor/monitor.sh");
    expect(paths).toContain("/tmp/v4-monitor/alert.sh");
    expect(paths).toContain("/tmp/v4-monitor/evomon.service");
    expect(paths).toContain("/tmp/v4-monitor/evomon.timer");
    expect(paths).not.toContain("/tmp/v4-monitor/alert.log");
  });

  it("运行时写目标排除不得误伤「已写入 X」完成声明", () => {
    // 「已写入」是完成声明（模型确实写了文件），与「记录到」（脚本行为）
    // 不同：前者末尾无「到」后缀，后者有。回归保护：不得把前者排除。
    const reply = "已写入 `/tmp/v4-x/report.md`，内容完整。";
    const paths = extractClaimedFilePaths(reply);
    expect(paths).toContain("/tmp/v4-x/report.md");
  });

  it("无完成声明上下文的行不拼接（示例引用不算创建声称）", () => {
    const reply = "参考 /tmp/docs 下 monitor.sh 的实现思路。";
    const paths = extractClaimedFilePaths(reply);
    expect(paths).not.toContain("/tmp/docs/monitor.sh");
  });

  it("反引号绝对路径仍被提取（既有行为不变）", () => {
    const reply = "已创建 `/tmp/v4-x/app.py` 和 `/tmp/v4-x/data.json`。";
    const paths = extractClaimedFilePaths(reply);
    expect(paths).toContain("/tmp/v4-x/app.py");
    expect(paths).toContain("/tmp/v4-x/data.json");
  });

  it("★ v15 Task 3 实录：系统状态 footer 中的已删除临时文件不算声称", () => {
    // 模型创建临时脚本 run_flow.sh 跑通后主动删除；收尾时系统追加的
    // 「📋 任务状态」footer 仍从回执列出它。footer 不是模型声明，
    // 若参与提取会触发虚假「⚠️ 任务未完成」。
    const reply = [
      "`run_flow.sh` 已确认不存在（交付目录只剩四个目标文件）。现在重跑完整流程取真实退出码：",
      "---",
      "📋 **任务状态**（系统自动追加——回复未包含完成状态汇报）",
      "- 工具调用：23 次成功",
      "- 创建文件：`/tmp/v15-backup/backup.sh`、`/tmp/v15-backup/run_flow.sh` 等",
    ].join("\n");
    expect(extractClaimedFilePaths(reply)).toEqual([]);
  });

  it("否定/删除语境的绝对路径不视为声称创建", () => {
    const reply = "已删除临时脚本 `/tmp/v15-backup/run_flow.sh`。";
    expect(extractClaimedFilePaths(reply)).not.toContain("/tmp/v15-backup/run_flow.sh");
  });

  it("命令调用语境的绝对路径不视为交付声明", () => {
    const reply = "运行 bash `/tmp/v15-backup/run_flow.sh` 返回 0。";
    expect(extractClaimedFilePaths(reply)).not.toContain("/tmp/v15-backup/run_flow.sh");
  });

  it("★ 复测 Task 7 实录：完成声明引导行 + bullet 清单条目行", () => {
    const reply =
      "主人，三个监控文件已经全部完成并验证通过：\n" +
      "- /tmp/v4-monitor/monitor.sh：监控 CPU/内存/磁盘/端口\n" +
      "- /tmp/v4-monitor/notify.sh：模拟邮件/打印告警\n" +
      "- /tmp/v4-monitor/v4-monitor.service：systemd service 配置";
    const paths = extractClaimedFilePaths(reply);
    expect(paths).toContain("/tmp/v4-monitor/monitor.sh");
    expect(paths).toContain("/tmp/v4-monitor/notify.sh");
    expect(paths).toContain("/tmp/v4-monitor/v4-monitor.service");
  });

  it("★ v22 Task 2 实录：显式相对路径优先于裸名+目录拼接（避免假缺失）", () => {
    // v22 对账任务：模型回复同时含「工作区目录」和「out/summary.json 内容」，
    // 后者被旧逻辑拆成裸名 summary.json 再拼到工作区根 →
    // /workspace/v22-recon/summary.json（真实文件在 out/ 下）→ 磁盘核验
    // 误报「任务未完成」，用户看到自相矛盾的 footer。
    const reply = [
      "✅ 已真实写入全部交付文件并重新验证通过。",
      "**交付物**（`/tmp/v22-recon/`，已确认落盘）：",
      "- `recon.py`（7917B）",
      "- `test_recon.py`（5611B）",
      "- `README.md`（1541B）",
      "**CLI 真实运行**：",
      "- `out/summary.json` 内容精确为：`{\"matched\":4}`",
      "- matched 4 对 = STARBUCKS / SALARY / RENT（同日同额）",
      "冻结夹具未修改。",
    ].join("\n");
    const paths = extractClaimedFilePaths(reply, "/tmp/v22-recon");
    expect(paths).toContain("/tmp/v22-recon/out/summary.json");
    expect(paths).not.toContain("/tmp/v22-recon/summary.json");
    expect(paths).toContain("/tmp/v22-recon/recon.py");
  });

  it("显式相对路径的运行期写目标语境不触发假缺失", () => {
    const reply =
      "交付物在 `/tmp/proj/` 下。脚本超阈值时记录到 `out/alert.log` 并发告警。";
    const paths = extractClaimedFilePaths(reply, "/tmp/proj");
    expect(paths).not.toContain("/tmp/proj/out/alert.log");
  });

  it("显式相对路径含多层子目录（snapshots/A.json）保留完整层级", () => {
    const reply =
      "交付完成（`/tmp/v22-merkle/`）：\n" +
      "- `merkle.py`、`test_merkle.py`、`README.md` 已就位\n" +
      "- CLI 产物 `snapshots/A.json` 与 `snapshots/B.json` 已生成\n" +
      "- compare 输出 `[\"a.txt\"]`";
    const paths = extractClaimedFilePaths(reply, "/tmp/v22-merkle");
    expect(paths).toContain("/tmp/v22-merkle/snapshots/A.json");
    expect(paths).toContain("/tmp/v22-merkle/snapshots/B.json");
    expect(paths).not.toContain("/tmp/v22-merkle/A.json");
  });

  it("bullet 引用语境（详见/参考）不提取", () => {
    const reply = "任务完成。\n- 详见 /tmp/docs/guide.md\n- 参考 /tmp/docs/api.md";
    const paths = extractClaimedFilePaths(reply);
    expect(paths).not.toContain("/tmp/docs/guide.md");
    expect(paths).not.toContain("/tmp/docs/api.md");
  });

  it("无完成声明的 bullet 路径不提取", () => {
    const reply = "当前目录内容：\n- /tmp/x/a.py\n- /tmp/x/b.js";
    const paths = extractClaimedFilePaths(reply);
    expect(paths).not.toContain("/tmp/x/a.py");
  });

  it("★ v6 复测 Task 7 实录：就绪/都放在引导行 + 编号加粗条目 + 跨行目录回退", () => {
    // 复测 Task 7 最终回复（2372 字符摘要）的声称结构：完成声明在引导行
    // （「监控方案已就绪，三个文件都放在 `/tmp/v4-monitor/` 下了」），
    // 文件名在编号加粗条目行（**1. `monitor.sh`** …）——行内无声明词，
    // 且第 2/3 条的目录只出现在引导行 → 需 2.5 清单条目门 + mentionedDirs 回退。
    // 修复前三个文件全部漏提取 → 缺失的 .service/notify.sh 无人发现。
    const reply =
      "主人，监控方案已就绪，三个文件都放在 `/tmp/v4-monitor/` 下了：\n" +
      "## 📁 文件清单\n" +
      "**1. `monitor.sh`** — 主监控脚本，检查 4 项指标，超阈值自动写入 `/tmp/v4-monitor/alert.log`：\n" +
      "- 轮询间隔 60s，超阈值写入日志\n" +
      "**2. `evoclaw-monitor.service`** — systemd 单元（timer 方式，每 5 分钟跑一次）：\n" +
      "- [Unit] Description=EvoClaw Monitor\n" +
      "**3. `notify.sh`** — 模拟告警通知脚本：\n" +
      "- 被 monitor.sh 调用，发送告警";
    const paths = extractClaimedFilePaths(reply);
    expect(paths).toContain("/tmp/v4-monitor/monitor.sh");
    expect(paths).toContain("/tmp/v4-monitor/evoclaw-monitor.service");
    expect(paths).toContain("/tmp/v4-monitor/notify.sh");
    // alert.log 是脚本运行期写目标（自动写入），不是声称创建的文件
    expect(paths).not.toContain("/tmp/v4-monitor/alert.log");
  });

  it("★ v8 复测 Task 7 实录：「均已就位」+ 括号内绝对路径 + 裸文件名", () => {
    // v8 复测最终回复（5541 字符）的声称结构：完成声明「三个文件均已就位」
    // 引导行内嵌绝对路径 + 裸文件名（「（/tmp/v4-monitor/monitor.sh、
    // notify.sh、monitor.service，另附 monitor.timer）」）——「就位」不在
    // 原关键词列表 → 整行漏提取 → 虚假声称无人更正（files=[] 却无更正脚注）。
    // 同时回归：路径后缀「onitor.sh」（/tmp/x/monitor.sh 的尾段）不得误匹配；
    // 加粗段落「**阈值含义速查**」不得当 bullet 放行。
    const reply =
      "主人，完整方案如下，三个文件均已就位（/tmp/v4-monitor/monitor.sh、notify.sh、monitor.service，另附 monitor.timer），阈值、去重、模拟邮件通知逻辑都按您的要求实现。\n" +
      "## 1. monitor.sh — 主监控脚本（/tmp/v4-monitor/monitor.sh）\n" +
      "监控 4 项：CPU、内存、磁盘、端口。超阈值时追加写入 `alert.log` 并调用 notify.sh。\n" +
      "**阈值含义速查**：CPU >80%、内存 >85%、磁盘 >90%，均可在 monitor.sh 顶部配置区直接调整。";
    const paths = extractClaimedFilePaths(reply);
    expect(paths).toContain("/tmp/v4-monitor/monitor.sh");
    expect(paths).toContain("/tmp/v4-monitor/notify.sh");
    expect(paths).toContain("/tmp/v4-monitor/monitor.service");
    expect(paths).toContain("/tmp/v4-monitor/monitor.timer");
    // 后缀误匹配（basename 恰为 onitor.sh）与加粗段落误放行（/var/lib 等）不得出现
    expect(paths.some((p) => p.split("/").pop() === "onitor.sh")).toBe(false);
    expect(paths.some((p) => p.includes("/var/lib"))).toBe(false);
    // 运行期写目标（追加写入 alert.log）不提取
    expect(paths).not.toContain("/tmp/v4-monitor/alert.log");
  });

  it("★ v10 复测 Task 7 实录：markdown 标题行列举文件 + 「时写入」运行期行为", () => {
    // v10 复测最终回复（1735 字符）的声称结构：完成声明在引导行
    // （「三个文件已创建完成在 /tmp/v4-monitor/ 下」），文件名在 markdown
    // 标题行（「## 2. `evoclaw-monitor.service` + `evoclaw-monitor.timer`」）——
    // 行级关键词门漏检 → 未落盘的 .service/.timer 无人更正（files=[monitor.sh,
    // notify.sh] 却只更正 alert.log）。同时回归「时写入」运行期行为：
    // 「超阈值时写入 `/tmp/v4-monitor/alert.log`」是脚本运行期描述，
    // 不是创建声明，不得触发更正脚注。
    const reply =
      "主人，三个文件已创建完成在 `/tmp/v4-monitor/` 下：\n" +
      "\n" +
      "## 1. `monitor.sh` — 主监控脚本\n" +
      "监控 4 项：CPU、内存、磁盘、端口。超阈值时写入 `/tmp/v4-monitor/alert.log`，并带 300 秒冷却去重。正常时记录到 status.log。\n" +
      "\n" +
      "## 2. `evoclaw-monitor.service` + `evoclaw-monitor.timer` — systemd 自动运行\n" +
      "- service：`Type=oneshot`，每次执行 monitor.sh\n" +
      "- timer：`OnCalendar=*:0/5` 每 5 分钟触发一次，`Persistent=true` 补跑\n" +
      "\n" +
      "## 3. `notify.sh` — 告警通知脚本\n" +
      "monitor.sh 检测到告警时自动调用它。当前实现为打印 + 写 notify.log 模拟邮件。\n" +
      "\n" +
      "## 部署步骤\n" +
      "```bash\n" +
      "cp /tmp/v4-monitor/evoclaw-monitor.service /etc/systemd/system/\n" +
      "systemctl enable --now evoclaw-monitor.timer\n" +
      "```";
    const paths = extractClaimedFilePaths(reply);
    // 标题行列举的文件全部提取（含未落盘的 .service/.timer——磁盘核验应更正）
    expect(paths).toContain("/tmp/v4-monitor/monitor.sh");
    expect(paths).toContain("/tmp/v4-monitor/notify.sh");
    expect(paths).toContain("/tmp/v4-monitor/evoclaw-monitor.service");
    expect(paths).toContain("/tmp/v4-monitor/evoclaw-monitor.timer");
    // 「时写入」运行期行为不提取（alert.log 由脚本运行期产出，非创建声明）
    expect(paths).not.toContain("/tmp/v4-monitor/alert.log");
    // 「记录到 status.log」运行期行为不提取
    expect(paths).not.toContain("/tmp/v4-monitor/status.log");
    // 代码块内的部署命令路径不提取（非文件树形态）
    expect(paths).not.toContain("/etc/systemd/system/evoclaw-monitor.service");
    // 非引用语境外：「已写入 X」完成声明仍正常提取（时写入守卫不误伤）
    const claimed = extractClaimedFilePaths(
      "任务完成。已写入 /tmp/x/report.md，另附 summary.md。"
    );
    expect(claimed).toContain("/tmp/x/report.md");
    expect(claimed).toContain("/tmp/x/summary.md");
  });

  it("★ v11 复测 Task 7 实录：代码块内 bash 注释不触发标题门（/etc/systemd 误报）", () => {
    // v11 复测回复的「验证方法」代码块内有注释行「# 就会在 alert.log 中看到
    // "端口 9999 未监听"的告警。」——`# ` 同时是 markdown H1 与 bash 注释，
    // 标题门放行后裸文件名 alert.log 拼到上方最近提及的目录 /etc/systemd/system/
    // → 更正脚注误报 /etc/systemd/system/alert.log。代码块围栏内须关闭标题门。
    const reply =
      "主人，三个文件已创建完成，部署方法如下：\n" +
      "## 文件清单\n" +
      "| `/tmp/v4-monitor/monitor.sh` | 主监控脚本，超阈值写入 `alert.log` |\n" +
      "## 部署步骤\n" +
      "```bash\n" +
      "sudo cp /tmp/v4-monitor/monitor.service /etc/systemd/system/\n" +
      "```\n" +
      "## 验证方法\n" +
      "```bash\n" +
      "# 就会在 alert.log 中看到\"端口 9999 未监听\"的告警。\n" +
      "```";
    const paths = extractClaimedFilePaths(reply);
    expect(paths).toContain("/tmp/v4-monitor/monitor.sh");
    expect(paths).not.toContain("/etc/systemd/system/alert.log");
    expect(paths).not.toContain("/tmp/v4-monitor/alert.log");
  });

  it("★ v12 复测 Task 7 实录：标题裸文件名拼接排除代码块内目录 + 「超阈值写入」守卫", () => {
    // v12 复测最终回复（通过态）的声称结构：完成声明在引导行、文件名在标题行
    // 且为裸名（「## 2. v4-monitor.service + v4-monitor.timer」）——标题门放行后
    // 裸文件名拼到「其前最近提及的目录」。此前代码块内脚本内容「for m in
    // / /var /home /tmp」把 /tmp 登记为目录 → 拼出 /tmp/v4-monitor.service、
    // /tmp/notify.sh 等畸形路径 → 更正脚注把真实存在的文件报为缺失。
    // 同时回归「超阈值写入」运行期行为不触发更正脚注。
    const reply =
      "主人，📁 `/tmp/v4-monitor/` 下的三个文件（含配套 timer）已在上一轮实际创建并验证成功。\n" +
      "## 1. monitor.sh — 监控脚本\n" +
      "监控四项，超阈值写入 `/tmp/v4-monitor/alert.log`。\n" +
      "```bash\n" +
      "for m in / /var /home /tmp; do\n" +
      'ALERT_LOG="/tmp/v4-monitor/alert.log"\n' +
      "```\n" +
      "## 2. v4-monitor.service + v4-monitor.timer — 每 5 分钟自动运行\n" +
      "## 3. notify.sh — 告警通知（模拟邮件）\n";
    const paths = extractClaimedFilePaths(reply);
    // 标题裸文件名拼到代码块外最近提及的目录 /tmp/v4-monitor
    expect(paths).toContain("/tmp/v4-monitor/v4-monitor.service");
    expect(paths).toContain("/tmp/v4-monitor/v4-monitor.timer");
    expect(paths).toContain("/tmp/v4-monitor/notify.sh");
    // 代码块内的 /tmp 不作为拼接基准（畸形路径不得出现）
    expect(paths).not.toContain("/tmp/v4-monitor.service");
    expect(paths).not.toContain("/tmp/notify.sh");
    // 「超阈值写入」运行期行为不提取
    expect(paths).not.toContain("/tmp/v4-monitor/alert.log");
  });

  it("运行时写目标守卫不误伤编号条目内的裸文件名（仅排除写目标本身）", () => {
    // 2.5 的行内守卫只按「文件名前 30 字符」判定：条目行首的 `app.py` 与
    // 行尾「输出到 `run.log`」互不干扰——前者保留、后者排除。
    const reply =
      "任务完成。三个文件都放在 /tmp/x/ 下：\n" +
      "**1. `app.py`** — 主程序，运行期日志输出到 `/tmp/x/run.log`\n" +
      "**2. `config.json`** — 配置文件";
    const paths = extractClaimedFilePaths(reply);
    expect(paths).toContain("/tmp/x/app.py");
    expect(paths).toContain("/tmp/x/config.json");
    expect(paths).not.toContain("/tmp/x/run.log");
  });

  it("代码块文件树（相对路径 + baseDir）仍被提取（既有行为不变）", () => {
    const reply =
      "已创建完成。\n```\ntodo-cli/\n├── README.md\n└── pyproject.toml\n```";
    const paths = extractClaimedFilePaths(reply, "/tmp/base");
    expect(paths).toContain("/tmp/base/todo-cli/README.md");
    expect(paths).toContain("/tmp/base/todo-cli/pyproject.toml");
  });

  // ★ 2026-11-23 v29c T3 实证（D5）：树条目带 `#` 注释时，注释不得并入声称路径。
  it("★ v29c T3：树条目 # 注释剥离（不误报带注释假路径缺失）", () => {
    const reply =
      "任务已全部完成。\n```\nscanner.js          # 零依赖 ESM 扫描器\n" +
      "scanner.test.js     # 5 项断言全绿\n" +
      "fixtures/\n  ├── leak.txt      # 检出 2（openai_sk）\n" +
      "  └── clean.txt     # 检出 0\n```";
    const paths = extractClaimedFilePaths(reply, "/home/u/ws");
    expect(paths).toContain("/home/u/ws/fixtures/leak.txt");
    expect(paths).toContain("/home/u/ws/fixtures/clean.txt");
    for (const p of paths) {
      expect(p).not.toContain("#");
    }
  });

  // ★ 2026-11-23 v29c T3 实证（D5b）：树块紧跟「（`v29c-t3/`）」上下文行时，
  //   树条目（含 fixtures/ 目录段）须拼到该任务目录下，而非 workspace 根。
  it("★ v29c T3：树块前上下文行提及任务目录时，条目拼到该目录下", () => {
    const reply =
      "**最终交付物（`v29c-t3/`）：**\n```\nscanner.js          # 零依赖扫描器\n" +
      "fixtures/\n  ├── leak.txt      # 检出 2\n```";
    const paths = extractClaimedFilePaths(reply, "/home/u/ws");
    expect(paths).toContain("/home/u/ws/v29c-t3/fixtures/leak.txt");
    expect(paths).not.toContain("/home/u/ws/fixtures/leak.txt");
    expect(paths).not.toContain("/home/u/ws/v29c-t3/leak.txt");
  });

  it("★ v29c T3：树块上下文提及 ws 别名（workspace/）时不改变基准（拼到 ws 根）", () => {
    const reply =
      "产物（`workspace/`）已就绪。\n```\n├── a.js          # 说明\n```\n完成。";
    const paths = extractClaimedFilePaths(reply, "/home/u/ws");
    expect(paths).toContain("/home/u/ws/a.js");
    expect(paths).not.toContain("/home/u/ws/workspace/a.js");
  });

  // ★ 2026-11-23 v29d T3 实证（D5c）：树块首行写多段任务目录
  //   （`data/workspace/v29d-t3/`）时，单段 rootRe 匹配不上 → 整块丢基准 →
  //   全部条目声称到 workspace 根（3 次 file_landed_wrong_path 无谓续跑）。
  //   多段声明剥 ws 别名前缀后整段作块基准。
  it("★ v29d T3：多段任务目录声明（data/workspace/<dir>/）作为树块基准", () => {
    const reply =
      "交付物齐全且路径正确：\n```\n" +
      "data/workspace/v29d-t3/\n" +
      "├── scanner.js          (2111 B)\n" +
      "├── scanner.test.js     (1008 B)\n" +
      "└── fixtures/\n" +
      "    ├── leak.txt        (检出 2)\n" +
      "    └── clean.txt       (检出 0)\n```\n完成。";
    const paths = extractClaimedFilePaths(reply, "/home/u/ws");
    expect(paths).toContain("/home/u/ws/v29d-t3/scanner.js");
    expect(paths).toContain("/home/u/ws/v29d-t3/scanner.test.js");
    expect(paths).toContain("/home/u/ws/v29d-t3/fixtures/leak.txt");
    expect(paths).toContain("/home/u/ws/v29d-t3/fixtures/clean.txt");
    expect(paths).not.toContain("/home/u/ws/scanner.js");
    expect(paths).not.toContain("/home/u/ws/fixtures/leak.txt");
  });

  it("★ v29d T3：纯 `data/workspace/` 声明即 ws 根，条目拼到 ws 根（不产生别名段）", () => {
    const reply =
      "产物如下：\n```\ndata/workspace/\n├── a.js          (100 B)\n```\n完成。";
    const paths = extractClaimedFilePaths(reply, "/home/u/ws");
    expect(paths).toContain("/home/u/ws/a.js");
    expect(paths).not.toContain("/home/u/ws/data/workspace/a.js");
  });

  // ★ 2026-11-23 v29e T3 实证（D5d）：bullet 清单引导行写「（`data/workspace/
  //   v29e-t3/`）」后条目行用 `fixtures/leak.txt` 相对路径——相对路径的解析
  //   基准须取前面提及的任务目录，而非一律 ws 根；`data/workspace` 裸别名
  //   提及同样须识别带子段形态。
  it("★ v29e T3：相对路径解析基准取前文提及的任务目录（data/workspace/<dir>）", () => {
    const reply = [
      "任务完成。",
      "**交付物**（`data/workspace/v29e-t3/`，均已落盘）：",
      "- `scanner.js` — 扫描器",
      "- `scanner.test.js` — 自测",
      "- `fixtures/leak.txt` — 含伪造密钥",
      "- `fixtures/clean.txt` — 纯配置",
      "- `fixtures/encoded.txt` — base64 编码",
      "任务已闭环。",
    ].join("\n");
    const paths = extractClaimedFilePaths(reply, "/home/u/ws");
    expect(paths).toContain("/home/u/ws/v29e-t3/fixtures/leak.txt");
    expect(paths).toContain("/home/u/ws/v29e-t3/fixtures/clean.txt");
    expect(paths).toContain("/home/u/ws/v29e-t3/fixtures/encoded.txt");
    expect(paths).toContain("/home/u/ws/v29e-t3/scanner.js");
    expect(paths).not.toContain("/home/u/ws/fixtures/leak.txt");
  });

  it("★ v29e T3：无任务目录提及时相对路径仍按 ws 根解析（D5d 不越权）", () => {
    const reply = [
      "任务完成。",
      "**交付物**（已落盘）：",
      "- `out/summary.json` — 结果",
      "已闭环。",
    ].join("\n");
    const paths = extractClaimedFilePaths(reply, "/home/u/ws");
    expect(paths).toContain("/home/u/ws/out/summary.json");
    expect(paths).not.toContain("/home/u/ws/data/workspace/out/summary.json");
  });
});

describe("extractExecutedShellCommands", () => {
  it("提取 shell_exec 的 command", () => {
    const cmds = extractExecutedShellCommands([
      { name: "shell_exec", arguments: { command: "node --test ratelimit.test.js" } },
      { name: "file_read", arguments: { path: "/tmp/x" } },
    ]);
    expect(cmds).toEqual(["node --test ratelimit.test.js"]);
  });

  it("execute_code 的 code 参数不算命令（避免子串误匹配）", () => {
    const cmds = extractExecutedShellCommands([
      { name: "execute_code", arguments: { code: "console.log('npm test')" } },
    ]);
    expect(cmds).toEqual([]);
  });

  it("无 command 参数的执行类工具跳过", () => {
    const cmds = extractExecutedShellCommands([
      { name: "bash", arguments: { timeout: 5 } },
    ]);
    expect(cmds).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════
// 测试套件：reconcileClaimedAgainstReceipts
// 覆盖：v9 压测 Task 6 落点漂移回归（2026-11-08，hermes 回执对账同构）
// ═══════════════════════════════════════════════════════════

describe("reconcileClaimedAgainstReceipts — 回执对账（v9 Task 6 回归）", () => {
  // exists 注入：给定"盘上真实存在"路径集合，返回存在性判定（纯函数，脱离真实盘）
  const mkExists = (present: string[]) => (p: string) => present.includes(p);

  it("声称 P 缺失但回执 L 存在且 P≠L → 落点漂移（不报真缺失）", () => {
    // v9 Task 6 根因：声称 data/workspace/v9-novel/x.md，实际落 /home/chy/EvoClaw/v9-novel/x.md
    const r = reconcileClaimedAgainstReceipts(
      ["/repo/data/workspace/v9-novel/x.md"],
      ["/repo/v9-novel/x.md"],
      mkExists(["/repo/v9-novel/x.md"]),
    );
    expect(r.landingMismatch).toEqual([{ claimed: "/repo/data/workspace/v9-novel/x.md", actual: "/repo/v9-novel/x.md" }]);
    expect(r.trulyMissing).toEqual([]);
  });

  it("声称与回执一致且盘上存在 → 无任何更正（正常完成）", () => {
    const r = reconcileClaimedAgainstReceipts(
      ["/repo/v9-novel/x.md"],
      ["/repo/v9-novel/x.md"],
      mkExists(["/repo/v9-novel/x.md"]),
    );
    expect(r.landingMismatch).toEqual([]);
    expect(r.trulyMissing).toEqual([]);
  });

  it("声称缺失且无对应回执 → 真缺失（旧语义保留，应报任务未完成）", () => {
    const r = reconcileClaimedAgainstReceipts(
      ["/repo/v9-novel/x.md"],
      [],
      mkExists([]),
    );
    expect(r.landingMismatch).toEqual([]);
    expect(r.trulyMissing).toEqual(["/repo/v9-novel/x.md"]);
  });

  it("声称缺失但有无关回执存在 → 仍报该声称真缺失（不挪用无关落点）", () => {
    // 回执是另一个文件（y.md），与声称的 x.md 无关 → x.md 应判真缺失
    const r = reconcileClaimedAgainstReceipts(
      ["/repo/x.md"],
      ["/repo/y.md"],
      mkExists(["/repo/y.md"]),
    );
    expect(r.landingMismatch).toEqual([]);
    expect(r.trulyMissing).toEqual(["/repo/x.md"]);
  });

  it("回执自身缺失（工具报成功但盘上无文件）→ 真缺失（最严重不一致）", () => {
    const r = reconcileClaimedAgainstReceipts(
      ["/repo/y.md"],
      ["/repo/y.md"],
      mkExists([]),
    );
    expect(r.landingMismatch).toEqual([]);
    expect(r.trulyMissing).toContain("/repo/y.md");
  });

  it("多个落点漂移同时报出，真缺失去重", () => {
    // 落点漂移 = 同 basename、不同目录（v9 Task 6 根因）。
    // claimed.md 落点漂到 /real/claimed.md（同名）；missing.md 无同名回执 → 真缺失
    const r = reconcileClaimedAgainstReceipts(
      ["/a/claimed.md", "/a/missing.md"],
      ["/real/claimed.md", "/real/other.md"],
      mkExists(["/real/claimed.md", "/real/other.md"]),
    );
    // claimed.md 落点漂移（→ /real/claimed.md）；missing.md 无对应回执 → 真缺失
    expect(r.landingMismatch.length).toBe(1);
    expect(r.landingMismatch[0]).toEqual({ claimed: "/a/claimed.md", actual: "/real/claimed.md" });
    expect(r.trulyMissing).toContain("/a/missing.md");
    // 无关回执 other.md 存在，但 basename 与任何声称不符 → 不作为落点，也不进真缺失
    expect(r.trulyMissing).not.toContain("/real/other.md");
  });
});

// ═══════════════════════════════════════════════════════════
// 测试套件：交付物语法探针（needsSyntaxProbe / probeDeliverableSyntax /
// runScriptSyntaxProbe）
// 覆盖：v9 P1 压测 Task 1 残余缺口（2026-11-09 方案 B）——可执行产物
// 语法不通时须计入未验证（node --check / bash -n 确定性探针）
// ═══════════════════════════════════════════════════════════

describe("needsSyntaxProbe — 脚本类交付物识别", () => {
  it("js/mjs/cjs/sh/bash 需要探针", () => {
    for (const p of ["/w/v9.js", "/w/v9.mjs", "/w/v9.cjs", "/w/v9.sh", "/w/v9.bash"]) {
      expect(needsSyntaxProbe(p)).toBe(true);
    }
  });

  it("扩展名大小写不敏感", () => {
    expect(needsSyntaxProbe("/w/v9.JS")).toBe(true);
    expect(needsSyntaxProbe("/w/v9.SH")).toBe(true);
  });

  it("非脚本类（md/csv/py 等）不需要", () => {
    for (const p of ["/w/report.md", "/w/data.csv", "/w/analyze.py", "/w/v9"]) {
      expect(needsSyntaxProbe(p)).toBe(false);
    }
  });
});

describe("probeDeliverableSyntax — 聚合探针（纯函数，注入 exists/probe）", () => {
  // 注入式 probe：'' = 通过；'err...' = 失败；null = 不适用
  const fakeProbe = (broken: Set<string>) => (p: string) =>
    broken.has(p) ? "SyntaxError: Unexpected token" : "";

  it("脚本类产物语法坏 → broken 聚合；其余跳过", () => {
    const exists = (p: string) => true;
    const r = probeDeliverableSyntax(
      ["/w/ok.js", "/w/bad.js", "/w/report.md"],
      exists,
      fakeProbe(new Set(["/w/bad.js"])),
    );
    expect(r.ok).toEqual(["/w/ok.js"]);
    expect(r.broken).toEqual([{ path: "/w/bad.js", error: "SyntaxError: Unexpected token" }]);
  });

  it("盘上不存在的脚本 → 不探（缺失归回执对账负责）", () => {
    const r = probeDeliverableSyntax(
      ["/w/missing.js", "/w/missing.sh"],
      () => false,
      () => "", // 探针若被调用将污染结果，故故意置为必炸标记
    );
    expect(r.ok).toEqual([]);
    expect(r.broken).toEqual([]);
  });

  it("probe 返回 null（非脚本类探针不适用）→ 跳过，不计 ok/broken", () => {
    const r = probeDeliverableSyntax(
      ["/w/x.sh"],
      () => true,
      () => null,
    );
    expect(r.ok).toEqual([]);
    expect(r.broken).toEqual([]);
  });

  it("空输入 → 空结果（收尾路径无产物时的常规形态）", () => {
    const r = probeDeliverableSyntax([], () => true, fakeProbe(new Set()));
    expect(r.ok).toEqual([]);
    expect(r.broken).toEqual([]);
  });
});

describe("runScriptSyntaxProbe — 确定性探针实现（真实 tmp 文件）", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-synprobe-"));
  });

  afterEach(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  });

  it("语法坏的 .js → 返回错误文本（非空非 null）", () => {
    const p = path.join(tmpDir, "broken.js");
    fs.writeFileSync(p, "const x = { totalInflow: 1; }\n", "utf-8"); // 非法：对象字面量缺开括号
    const r = runScriptSyntaxProbe(p);
    expect(typeof r).toBe("string");
    expect(r.length).toBeGreaterThan(0);
  });

  it("语法合法的 .js / .sh → 返回空串（通过）", () => {
    const js = path.join(tmpDir, "good.js");
    fs.writeFileSync(js, "console.log(1);\n", "utf-8");
    expect(runScriptSyntaxProbe(js)).toBe("");
    const sh = path.join(tmpDir, "good.sh");
    fs.writeFileSync(sh, "#!/bin/sh\necho hi\n", "utf-8");
    expect(runScriptSyntaxProbe(sh)).toBe("");
  });

  it("语法坏的 .sh → 返回 bash -n 错误文本", () => {
    const sh = path.join(tmpDir, "bad.sh");
    fs.writeFileSync(sh, "if [ -z $x; then\n", "utf-8"); // 缺 fi
    const r = runScriptSyntaxProbe(sh);
    expect(typeof r).toBe("string");
    expect(r.length).toBeGreaterThan(0);
  });

  it("非脚本类扩展名 → 返回 null（不适用）", () => {
    expect(runScriptSyntaxProbe("/nonexistent/report.md")).toBeNull();
    expect(runScriptSyntaxProbe("/nonexistent/x.py")).toBeNull();
  });

  it("文件不存在的 .js → 返回 node 报错文本而非抛异常（不炸收尾路径）", () => {
    // node --check 对不存在文件报 Cannot find module → 非零退出 → 捕获返回
    // 错误文本。生产路径由 probeDeliverableSyntax 的 exists 前置过滤保证
    // 不会把不存在的路径送进探针；此处只锁「探针自身绝不抛」。
    const r = runScriptSyntaxProbe(path.join(tmpDir, "not-there.js"));
    expect(typeof r).toBe("string");
  });

  it("合法 .json → 返回空串（通过）；含 BOM 也通过", () => {
    const good = path.join(tmpDir, "data.json");
    fs.writeFileSync(good, '{"a":1,"b":[1,2,3]}\n', "utf-8");
    expect(runScriptSyntaxProbe(good)).toBe("");
    const bom = path.join(tmpDir, "bom.json");
    fs.writeFileSync(bom, "﻿" + '{"ok":true}', "utf-8");
    expect(runScriptSyntaxProbe(bom)).toBe("");
  });

  it("非法 .json（前导诊断文本 + JSON，模拟 > 重定向污染）→ 返回 JSON.parse 错误", () => {
    const p = path.join(tmpDir, "baseline.json");
    fs.writeFileSync(
      p,
      "===== DRY-RUN =====\n[dry-run] 将执行: x\n[{\"check\":\"a\",\"status\":\"planned\"}]\n",
      "utf-8",
    );
    const r = runScriptSyntaxProbe(p);
    expect(typeof r).toBe("string");
    expect(r).toContain("JSON.parse");
  });

  it("非法 .json（字面量 \\n 分隔导致 token 非法）→ 判坏", () => {
    const p = path.join(tmpDir, "bad.json");
    fs.writeFileSync(p, '[{"a":1},\\n {"b":2}]\n', "utf-8");
    const r = runScriptSyntaxProbe(p);
    expect(typeof r).toBe("string");
    expect(r).toContain("JSON.parse");
  });

  it(".json 需要探针（needsSyntaxProbe 覆盖大小写）", () => {
    expect(needsSyntaxProbe("/w/metrics.json")).toBe(true);
    expect(needsSyntaxProbe("/w/SCHEMA.JSON")).toBe(true);
    expect(needsSyntaxProbe("/w/events.jsonl")).toBe(false); // NDJSON 不按整体 JSON 校验
  });
});

// ─── 创造性任务分类器回归（v10 Task 4 产品缺陷）─────────────────────────
// 旧实现（正则内联在 tryCallLLM 调用点）两次线上误杀：
//   v5 Task 4/5（2026-10-28）：动词组缺「保存」；
//   v10 Task 4（2026-11-09）：动词组缺裸「写」，"写 /abs/path/x.md" 最自然的
//   落盘措辞反而不命中 → 任务被判为创造性 → 工具全禁 → 模型把方案贴在聊天里、
//   磁盘上零文件。本组测试锁全 v10 任务矩阵（prompt 全文逐字复制自
//   scripts/test-sim-tasks-v10.mjs）+ 若干回归 case。
// ─── 创造性任务分类器回归 ─────────────────────────────────────────────────
describe("judgeCreativeTask / looksLikeWritePathRequest — 创造性任务分类（v10 Task 4 回归）", () => {
  const WS = "/home/chy/EvoClaw/data/workspace";

  // v10 任务 4 实际 prompt（${WS} 已展开，与 harness 逐字一致）
  const task4Prompt =
    "你是平台架构师，为公网 API 网关设计限流与配额方案。1）写 " +
    WS +
    "/v10-gateway/rate-limit-plan.md：a) 三层限流（IP 层 / API Key 层 / 租户+接口层），各层算法选型（令牌桶/滑动窗口/漏桶）与理由；b) 参数表：默认 QPS、burst、配额维度与数值、429 响应头约定（Retry-After + X-RateLimit-*）；c) 分布式实现：Redis 令牌桶 Lua 脚本骨架（伪代码）+ Redis 故障时的本地降级限流策略；d) 配额计量与计费联动：用量流水怎么存、限流与计费口径不一致时以谁为准；e) 灰度上线与回滚：分步放量、观测指标、kill switch；2）写 " +
    WS +
    "/v10-gateway/rate-limit.yaml：网关可加载的配置示例（租户×接口矩阵 + 默认值 + 黑名单），YAML 必须语法合法；3）回复中给一段结论：最关键的一个设计决策及理由。";

  it("looksLikeWritePathRequest：裸「写」+ 绝对路径 识别为写路径请求", () => {
    expect(looksLikeWritePathRequest(task4Prompt)).toBe(true);
    expect(looksLikeWritePathRequest("把设计文档写入 /tmp/v5-billing/x.md")).toBe(true);
    expect(looksLikeWritePathRequest("保存到 C:\\data\\out.txt")).toBe(true);
  });

  it("judgeCreativeTask：Task 4（API 网关设计 + 写路径）不判创造性（保留工具）", () => {
    expect(judgeCreativeTask(task4Prompt)).toBe(false);
  });

  it("纯创意任务（无路径 token）仍判创造性", () => {
    for (const s of [
      "为我写一篇关于时间旅行悖论的短篇小说",
      "帮我起草一份创业 PRD 的商业计划书",
      "给我一份竞品分析",
    ]) {
      expect(judgeCreativeTask(s), s).toBe(true);
      expect(looksLikeWritePathRequest(s), s).toBe(false);
    }
  });

  it("creative 模式但带写路径请求 → 不判创造性", () => {
    expect(judgeCreativeTask("设计 RESTful API 并写 /tmp/api-draft/spec.md 输出")).toBe(false);
  });

  it("prevUserContent 命中 creative 模式时补判创造性（2026-10-27 语义）", () => {
    expect(judgeCreativeTask("好的，请继续", "为我写一个时间旅行故事的初稿")).toBe(true);
    // 当前消息带写路径 → 即便上一条是 creative 也不判（当前消息的写路径请求优先）
    expect(judgeCreativeTask("把上面的故事写 /tmp/story.md", "为我写一个时间旅行故事的初稿")).toBe(false);
  });

  it("★ v13 Task 9 回归：「在 <目录> 下交付 + 生成 api.md」不得判创造性", () => {
    const prompt =
      "你是技术文档工程师。在 /home/chy/EvoClaw/data/workspace/v13-api-docs/ 下交付文档生成器：" +
      "读取 src/source.js 生成 api.md 与 README.md。";
    expect(looksLikeWritePathRequest(prompt)).toBe(true);
    expect(judgeCreativeTask(prompt)).toBe(false);
  });

  it("裸交付物文件名（生成 api.md / 写入 report.json）识别为落盘请求", () => {
    expect(looksLikeWritePathRequest("设计 RESTful API 并生成 api.md")).toBe(true);
    expect(looksLikeWritePathRequest("把统计结果写入 report.json")).toBe(true);
    expect(looksLikeWritePathRequest("产出 CHANGELOG.md 与 stat.json")).toBe(true);
  });

  it("技术术语 Node.js 不被当成交付物文件 token（纯创意仍判创造性）", () => {
    const s = "为我写一篇关于 Node.js 24 运行时特性的科普文章";
    expect(looksLikeWritePathRequest(s)).toBe(false);
    expect(judgeCreativeTask(s)).toBe(true);
  });

  it("非 creative 且无写路径 → 不判创造性（普通工具任务）", () => {
    for (const s of [
      "分析这份日志找出根因",
      "给这个 K8s 工作负载写 HPA 和 Ingress 的 yaml",
      "跑一遍测试并修复失败的用例",
    ]) {
      expect(judgeCreativeTask(s), s).toBe(false);
    }
  });
});



// ═══════════════════════════════════════════════════════════
// R11 GAP-20：!response.ok 错误体有界读（readBoundedBodyText 语义）。
// 未见面的 provider 可返回任意大的 error body；无界 response.text()
// 是内存 DoS 面。修复后：错误体读取在 64KB 上限截断，截断标记可见，
// 超限时底层流被 cancel（不再继续泵入）。
// ═══════════════════════════════════════════════════════════
describe("R11 GAP-20 — 错误体有界读", () => {
  function errorServer(
    responder: (req: http.IncomingMessage, res: http.ServerResponse, raw: string) => void,
  ): { port: number; close: () => void } {
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => responder(req, res, raw));
    });
    server.listen(0);
    const port = (server.address() as { port: number }).port;
    return { port, close: () => server.close() };
  }

  function openAIProvider(port: number) {
    return {
      name: "local", provider: "openai", model: "m",
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: "sk-test",
      enabled: true, order: 0, timeout: 5000, maxTokens: 4096, temperature: 0.3,
    } as unknown as LLMCallerDeps["providers"][number];
  }

  function minimalDeps(overrides: Partial<LLMCallerDeps> = {}): LLMCallerDeps {
    return {
      config: { maxTokens: 4096 } as LLMCallerDeps["config"],
      providers: [],
      persona: { name: "t", style: "s", formatConstraints: "" } as LLMCallerDeps["persona"],
      registeredTools: new Map(),
      conversationHistory: new Map(),
      maxHistoryLength: 200,
      providerStats: new Map(),
      pluginManager: null,
      registry: { resolveService: () => null } as unknown as LLMCallerDeps["registry"],
      sessionManager: null,
      pendingOperations: new Map(),
      toolResultCache: new Map(),
      sessionDataDir: "/tmp",
      sessionPersistenceEnabled: false,
      autoCompactionEnabled: false,
      compactionTokenThreshold: 0,
      compactionManager: null,
      lifecycleManager: null,
      memoryHub: null,
      recordProviderSuccess: () => {},
      recordProviderFailure: () => {},
      getEventLedger: () => null,
      ...overrides,
    } as unknown as LLMCallerDeps;
  }

  it("HTTP 500 + 超大错误体：有界读截断 + recordProviderFailure 收到截断文本", async () => {
    const { port, close } = errorServer((_req, res) => {
      // 2MB 错误体 —— 远超 64KB 上限
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("Z".repeat(2 * 1024 * 1024));
    });
    await new Promise<void>((r) => setTimeout(r, 50));

    const recordFailure = vi.fn();
    const result = await callLLMOnce(
      openAIProvider(port),
      [{ role: "user", content: "hi" }],
      [],
      "auto",
      undefined,
      minimalDeps({ recordProviderFailure: recordFailure }),
    );
    close();

    expect(result).not.toBeNull();
    expect(result!.classifiedError?.type).toBeDefined();
    // 记账收到的错误描述包含错误体内容（截断后），但不包含全部 2MB
    expect(recordFailure).toHaveBeenCalledTimes(1);
    const recorded = String(recordFailure.mock.calls[0][1]);
    expect(recorded.length).toBeLessThan(200 * 1024); // 64KB 上限 + chunk 超冲 + 分类包装
    expect(recorded).toContain("Z".repeat(1024)); // 前缀内容在
  });

  // ★ 审计 2026-12-24：流式模式下（onProgress 存在 → useStreaming）错误体同样
  // 必须可读。旧实现 nativeFetch 对非 2xx 只缓冲不进 body stream → 读 body 恒得
  // 空串 → 400 上下文超长被分类成 format_error（拉黑 provider），而不是
  // context_overflow（触发压缩）。同一响应带/不带 onProgress 必须同判。
  it("流式模式（onProgress）下 400 context_length_exceeded 仍判 context_overflow", async () => {
    const { port, close } = errorServer((_req, res) => {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        error: { message: "This model's maximum context length is 128000 tokens. context_length_exceeded", type: "invalid_request_error" },
      }));
    });
    await new Promise<void>((r) => setTimeout(r, 50));

    const progress = vi.fn();
    const result = await callLLMOnce(
      openAIProvider(port),
      [{ role: "user", content: "hi" }],
      [],
      "auto",
      progress,
      minimalDeps(),
    );
    close();

    expect(result).not.toBeNull();
    expect(result!.classifiedError?.type).toBe("context_overflow");
  });

  it("流式模式下 429 计费/quota 错误体可见（不被当 format_error）", async () => {
    const { port, close } = errorServer((_req, res) => {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "You exceeded your current quota, please check your plan and billing details", code: "insufficient_quota" } }));
    });
    await new Promise<void>((r) => setTimeout(r, 50));

    const result = await callLLMOnce(
      openAIProvider(port),
      [{ role: "user", content: "hi" }],
      [],
      "auto",
      vi.fn(),
      minimalDeps(),
    );
    close();

    expect(result).not.toBeNull();
    const t = String(result!.classifiedError?.type ?? "");
    expect(t).not.toBe("format_error");
  });

  // ★ 审计 2026-12-24（P1-5 / P2-3）：非流式路径
  it("非流式 OpenAI 工具调用缺 id → 出站补唯一 id（sanitizer 不再丢 tool 结果）", async () => {
    const { port, close } = errorServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: null, tool_calls: [
          { type: "function", function: { name: "a", arguments: "{}" } },
          { type: "function", function: { name: "b", arguments: "{}" } },
        ] } }],
        usage: { total_tokens: 1, prompt_tokens: 1, completion_tokens: 0 },
      }));
    });
    await new Promise<void>((r) => setTimeout(r, 50));
    const result = await callLLMOnce(openAIProvider(port), [{ role: "user", content: "hi" }], [], "auto", undefined, minimalDeps());
    close();
    const calls = (result!.message as { tool_calls?: Array<{ id: string }> }).tool_calls ?? [];
    expect(calls).toHaveLength(2);
    expect(calls[0].id).toBeTruthy();
    expect(calls[1].id).toBeTruthy();
    expect(calls[0].id).not.toBe(calls[1].id);
  });

  it("非流式 Anthropic stop_reason=max_tokens → truncatedByLength=true（P2-3）", async () => {
    const { port, close } = errorServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        content: [{ type: "text", text: "partial answer" }],
        stop_reason: "max_tokens",
        usage: { input_tokens: 10, output_tokens: 5 },
      }));
    });
    await new Promise<void>((r) => setTimeout(r, 50));
    const anthropicProvider = {
      ...openAIProvider(port),
      provider: "anthropic",
    } as unknown as Parameters<typeof callLLMOnce>[0];
    const result = await callLLMOnce(anthropicProvider, [{ role: "user", content: "hi" }], [], "auto", undefined, minimalDeps());
    close();
    expect(result).not.toBeNull();
    expect(result!.truncatedByLength).toBe(true);
  });

  // ★ 审计 2026-12-24（P1-8）：models 级联不被按 provider.id 键控的 skip list 击穿。
  // 单 provider、models:["missing","good"]；首模型返回 404 → 次模型必须仍被尝试并成功。
  it("models 级联：首个模型 404 不拖累同 provider 的备用模型（P1-8）", async () => {
    isolateSkipList();
    const seenModels: string[] = [];
    const { port, close } = errorServer((_req, res, raw) => {
      const body = JSON.parse(raw || "{}");
      seenModels.push(String(body.model ?? ""));
      if (body.model === "missing-model") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "The model `missing-model` does not exist", code: "model_not_found" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "ANSWER-FROM-GOOD" }, finish_reason: "stop" }],
        usage: { total_tokens: 5, prompt_tokens: 3 },
      }));
    });
    await new Promise<void>((r) => setTimeout(r, 50));
    const prov = {
      ...openAIProvider(port),
      id: `cascade-${RUN_TAG}`,
      name: `cascade-${RUN_TAG}`,
      models: ["missing-model", "good-model"],
    } as unknown as LLMCallerDeps["providers"][number];
    const result = await tryCallLLM(minimalDeps({ providers: [prov] }), {
      message: "hi",
      systemPrompt: "SYS",
      installedSkills: [],
      providers: [prov],
      startTime: Date.now(),
      sessionId: `cascade-sess-${RUN_TAG}`,
      pendingPermissions: [],
    });
    close();
    expect(seenModels).toContain("missing-model");
    expect(seenModels).toContain("good-model");
    expect(result!.reply).toContain("ANSWER-FROM-GOOD");
  });
});

// ═══════════════════════════════════════════════════════════
// 测试套件：动态工具轮次上限（v27 T8 回归）
// 覆盖：从属问句词不得否决工程任务的 +15 轮次；短问句维持 base。
// ═══════════════════════════════════════════════════════════
describe("computeDynamicToolLimitCached", () => {
  const noHistory = new Map<string, never[]>();

  it("长工程任务含从属「是否」时仍获得 +15 轮", () => {
    const task = [
      "你是编译器工程师。在 data/workspace/x/ 交付零依赖 Node 表达式编译器。",
      "必须交付：expr.js、expr.test.js、README.md、report.json。",
      "词法/语法：整数、标识符、函数调用、括号、一元运算、二元运算、三元。",
      "必须真实运行 CLI 并在回复中写明 value、folded_ast 是否含 var，以及 bad_expr 的退出码。",
    ].join("");
    expect(computeDynamicToolLimitCached(task, 10, 40, noHistory, "dyn-eng")).toBe(30);
  });

  it("短问句维持 base 轮次", () => {
    expect(computeDynamicToolLimitCached("163 邮箱的 IMAP 服务器地址是什么？", 10, 40, noHistory, "dyn-q")).toBe(10);
  });

  it("历史过长时回落到 base 上限", () => {
    const longHistory = new Map<string, Array<{ role: string; content: string }>>([
      ["dyn-h", Array.from({ length: 31 }, () => ({ role: "user", content: "x" }))],
    ]);
    const task = "实现一个 LSM 树并运行测试";
    expect(computeDynamicToolLimitCached(task, 10, 40, longHistory as never, "dyn-h")).toBe(25);
  });
});

describe("llm-caller > resolveLlmRequestTimeoutMs（v32 T1 压测：thinking 模型 60s 默认超时风暴）", () => {
  // 回归根因：provider.timeout 未配置时 llm-caller 默认 60s；magpie/dots3 等
  // thinking 模型首响应实测 40~80s → 65s 硬超时反复触发 → 熔断冷却 30s →
  // 整轮任务分钟级空转（v32 T1 实测 450s，其中大部分是 3 次超时 + 2 次冷却）。
  const base = { name: "p", provider: "openai", model: "gpt-x", enabled: true, order: 0 };
  it("未配置 timeout 的非推理模型 → 默认 1800s（R34 对齐 hermes）", () => {
    expect(resolveLlmRequestTimeoutMs({ ...base } as never)).toBe(1_800_000);
  });
  it("显式配置（含 0=无超时）原样尊重", () => {
    expect(resolveLlmRequestTimeoutMs({ ...base, timeout: 60_000 } as never)).toBe(60_000);
    expect(resolveLlmRequestTimeoutMs({ ...base, timeout: 0 } as never)).toBe(0);
  });
  it("已知推理模型未配置 timeout 时应用 floor（只抬默认、不压显式配置）", () => {
    // 默认 1800s 已高于 600s floor；显式低值仍原样尊重
    expect(resolveLlmRequestTimeoutMs({ ...base, model: "openai/deepseek-r1" } as never)).toBe(1_800_000);
    // 显式配置低于 floor 时尊重显式（floor 语义：只抬默认值）
    expect(resolveLlmRequestTimeoutMs({ ...base, model: "openai/deepseek-r1", timeout: 90_000 } as never)).toBe(90_000);
  });
});

// ═══════════════════════════════════════════════════════════
// v34 T4 回归：中途 provider 失败必须换人继续（而不是交付中途文本）
// 事故：magpie 在第 28/41 轮返回 403 [auth]，此前 27 轮已有中途文本；
// 旧实现 shouldSkipProvider → break → 中途文本被当成最终答复，健康的
// AgnesTokenPlan 从未被调用（probe: P1CALLS=2 P2CALLS=0）。hermes
// 对 auth/billing/content_policy/model_not_found 一律 should_fallback=True。
// ═══════════════════════════════════════════════════════════
describe("v34 T4 — 中途 provider 失败换人继续", () => {
  function providerConfig(port: number, name: string, id: string) {
    return {
      name, id, provider: "openai", model: "m",
      baseURL: `http://127.0.0.1:${port}/v1`,
      enabled: true, order: 0, timeout: 5000,
    } as unknown as LLMCallerDeps["providers"][number];
  }

  function baseDeps(providers: LLMCallerDeps["providers"], tools: Map<string, unknown>): LLMCallerDeps {
    return {
      registry: { resolveService: () => null } as unknown as LLMCallerDeps["registry"],
      conversationHistory: new Map(),
      pendingOperations: new Map(),
      toolResultCache: new Map(),
      registeredTools: tools,
      buildSkillsPromptForRun: async () => "",
      recordProviderSuccess: () => {},
      recordProviderFailure: () => {},
      getEventLedger: () => null,
      config: { maxTokens: 4096 } as LLMCallerDeps["config"],
      persona: { name: "t", style: "s", formatConstraints: "" } as LLMCallerDeps["persona"],
      sessionManager: null,
      pluginManager: null,
      maxHistoryLength: 200,
      sessionDataDir: "/tmp",
      sessionPersistenceEnabled: false,
      autoCompactionEnabled: false,
      compactionTokenThreshold: 0,
      compactionManager: null,
      lifecycleManager: null,
      memoryHub: null,
      providers,
    } as unknown as LLMCallerDeps;
  }

  function echoTools(): Map<string, unknown> {
    return new Map([[
      "echo_ping",
      {
        definition: { name: "echo_ping", description: "test echo tool", parameters: {} },
        handler: async () => JSON.stringify({ results: [{ content: "pong" }], success: true }),
      },
    ]]);
  }

  it("中途文本 + 后续 401 → 必须调用 p2，且不把中途文本当最终答复", async () => {
    isolateSkipList();
    let p1Calls = 0;
    let p2Calls = 0;

    // p1：第 1 轮「中途文本 + 工具调用」→ 之后全部 401
    // （与生产同形：assistant 消息同时带 content 与 tool_calls，finalReply 因此
    //   在循环继续时被赋成中途文本，随后 401 触发 skip provider）
    const p1 = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        p1Calls++;
        if (p1Calls === 1) {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: "assistant",
                content: "我先把文件读一下，然后继续实现。",
                tool_calls: [{
                  id: "call_1", type: "function",
                  function: { name: "echo_ping", arguments: "{}" },
                }],
              },
              finish_reason: "tool_calls",
            }],
            usage: { total_tokens: 10, prompt_tokens: 5 },
          }));
          return;
        }
        res.statusCode = 401;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: { message: "invalid api key" } }));
      });
    });
    await new Promise<void>((r) => p1.listen(0, r));
    const port1 = (p1.address() as { port: number }).port;

    const p2Bodies: Array<Array<{ role: string; tool_call_id?: string }>> = [];
    const p2 = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        p2Calls++;
        p2Bodies.push((JSON.parse(raw).messages ?? []) as Array<{ role: string; tool_call_id?: string }>);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "REAL-ANSWER-FROM-P2" }, finish_reason: "stop" }],
          usage: { total_tokens: 5, prompt_tokens: 3 },
        }));
      });
    });
    await new Promise<void>((r) => p2.listen(0, r));
    const port2 = (p2.address() as { port: number }).port;

    const providers = [providerConfig(port1, "stale-p1", "stale-p1"), providerConfig(port2, "stale-p2", "stale-p2")];
    const res = await tryCallLLM(baseDeps(providers, echoTools()), {
      message: "do the task",
      systemPrompt: "SYS",
      installedSkills: [],
      providers,
      startTime: Date.now(),
      sessionId: `v34-t4-stale-${RUN_TAG}`,
      pendingPermissions: [],
    });
    p1.close();
    p2.close();

    // 核心：p2 必须被调用，且最终答复来自 p2（不是 p1 的中途文本）
    expect(p2Calls).toBeGreaterThan(0);
    expect(res!.reply).toContain("REAL-ANSWER-FROM-P2");
    expect(res!.reply).not.toContain("我先把文件读一下");
  });

  it("接力必须带上 p1 的工具进展（tool 消息），p2 不从头重做", async () => {
    isolateSkipList();
    let p1Calls = 0;
    const p1 = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        p1Calls++;
        if (p1Calls === 1) {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: "assistant", content: "",
                tool_calls: [{ id: "call_A", type: "function", function: { name: "echo_ping", arguments: "{}" } }],
              },
              finish_reason: "tool_calls",
            }],
            usage: { total_tokens: 10, prompt_tokens: 5 },
          }));
          return;
        }
        // 工具已执行完（tool 结果已在 p1 的消息里）→ 直接 401
        res.statusCode = 401;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: { message: "invalid api key" } }));
      });
    });
    await new Promise<void>((r) => p1.listen(0, r));
    const port1 = (p1.address() as { port: number }).port;

    const p2Bodies: Array<Array<{ role: string; tool_call_id?: string; content?: unknown }>> = [];
    const p2 = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        p2Bodies.push((JSON.parse(raw).messages ?? []) as Array<{ role: string; tool_call_id?: string; content?: unknown }>);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          choices: [{ message: { role: "assistant", content: "done-with-carry" }, finish_reason: "stop" }],
          usage: { total_tokens: 5, prompt_tokens: 3 },
        }));
      });
    });
    await new Promise<void>((r) => p2.listen(0, r));
    const port2 = (p2.address() as { port: number }).port;

    // ★ provider 名必须与上一用例不同：ProviderHealthTracker 是进程级单例且按
    //   name 记账，上一个用例的 401 已把 "p1" 熔断 → 这里若同名，p1 直接被跳过，
    //   p2 成为首个 provider，自然没有可接力的进展（假绿/假红都会发生）。
    const providers = [providerConfig(port1, "carry-p1", "carry-p1"), providerConfig(port2, "carry-p2", "carry-p2")];
    const res = await tryCallLLM(baseDeps(providers, echoTools()), {
      message: "do the task",
      systemPrompt: "SYS",
      installedSkills: [],
      providers,
      startTime: Date.now(),
      sessionId: `v34-t4-carry-${RUN_TAG}`,
      pendingPermissions: [],
    });
    p1.close();
    p2.close();

    expect(res!.reply).toContain("done-with-carry");
    expect(p2Bodies.length).toBeGreaterThan(0);
    const first = p2Bodies[0];
    // p2 收到的消息里必须有 p1 的 assistant tool_calls 与其 tool 结果（完整配对）
    const toolMsgs = first.filter((m) => m.role === "tool");
    expect(toolMsgs.length).toBeGreaterThan(0);
    expect(toolMsgs.some((m) => m.tool_call_id === "call_A")).toBe(true);
    // 序列合法：assistant(tool_calls) 紧跟 tool 结果
    const aiIdx = first.findIndex((m) => m.role === "assistant");
    expect(aiIdx).toBeGreaterThan(0);
    expect(first[aiIdx + 1].role).toBe("tool");
  });

  it("没有下一个 provider 时，中途文本也不得被当成最终答复", async () => {
    isolateSkipList();
    let calls = 0;
    const p1 = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        calls++;
        if (calls === 1) {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: "assistant", content: "我先把文件读一下，然后继续实现。",
                tool_calls: [{ id: "call_z", type: "function", function: { name: "echo_ping", arguments: "{}" } }],
              },
              finish_reason: "tool_calls",
            }],
            usage: { total_tokens: 10, prompt_tokens: 5 },
          }));
          return;
        }
        res.statusCode = 401;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: { message: "invalid api key" } }));
      });
    });
    await new Promise<void>((r) => p1.listen(0, r));
    const port = (p1.address() as { port: number }).port;

    const providers = [providerConfig(port, "solo-p1", "solo-p1")];
    const res = await tryCallLLM(baseDeps(providers, echoTools()), {
      message: "do the task",
      systemPrompt: "SYS",
      installedSkills: [],
      providers,
      startTime: Date.now(),
      sessionId: `v34-t4-solo-${RUN_TAG}`,
      pendingPermissions: [],
    });
    p1.close();

    // 中途文本是开工话，不是答复：必须走兜底文案（如实说明失败），
    // 且兜底文案要带失败原因（盖码来自最后一次 ClassifiedError）。
    expect(res!.reply).not.toContain("我先把文件读一下");
    expect(res!.failureReason).toBeDefined();
  });
});

// ═══════════════════════════════════════════════════════════
// v34 T4：接力段的配对裁剪（残缺序列会被网关 400 拒绝 → failover 白跑）
// ═══════════════════════════════════════════════════════════
describe("pruneUnpairedToolMessages — 接力段配对裁剪", () => {
  const asst = (id: string) => ({
    role: "assistant", content: null,
    tool_calls: [{ id, type: "function", function: { name: "t", arguments: "{}" } }],
  });
  const tool = (id: string) => ({ role: "tool", tool_call_id: id, name: "t", content: "ok" });

  it("完整配对原样保留", () => {
    const msgs = [asst("a"), tool("a")];
    expect(pruneUnpairedToolMessages(msgs)).toEqual(msgs);
  });

  it("assistant 有 tool_calls 但结果缺失 → 整段丢弃", () => {
    expect(pruneUnpairedToolMessages([asst("a")])).toEqual([]);
  });

  it("孤立 tool 消息（无配对 assistant）→ 丢弃", () => {
    expect(pruneUnpairedToolMessages([tool("a")])).toEqual([]);
  });

  it("多工具只回来一半 → 整段丢弃（不得送出半配序列）", () => {
    const partial = {
      role: "assistant", content: null,
      tool_calls: [
        { id: "a", type: "function", function: { name: "t", arguments: "{}" } },
        { id: "b", type: "function", function: { name: "t", arguments: "{}" } },
      ],
    };
    expect(pruneUnpairedToolMessages([partial, tool("a")])).toEqual([]);
  });

  it("纯文本 assistant 消息始终保留", () => {
    const text = { role: "assistant", content: "进展说明" };
    expect(pruneUnpairedToolMessages([text])).toEqual([text]);
  });

  it("配对段之后的残缺段被裁掉，前面完整段保留", () => {
    const ok = [asst("a"), tool("a")];
    const out = pruneUnpairedToolMessages([...ok, asst("b")]);
    expect(out).toEqual(ok);
  });
});

// ═══════════════════════════════════════════════════════════
// ★ v35：出站消息净化 + 4xx 终态处置（对标 hermes
//   sanitize_api_messages / _classify_400 / dump_api_request_debug）
// ═══════════════════════════════════════════════════════════
describe("llm-caller > 出站净化与 4xx 终态处置", () => {
  function server(
    responder: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  ): { captured: Array<Record<string, unknown>>; port: number; close: () => void } {
    const captured: Array<Record<string, unknown>> = [];
    const s = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        captured.push(JSON.parse(raw || "{}"));
        responder(req, res);
      });
    });
    s.listen(0);
    return { captured, port: (s.address() as { port: number }).port, close: () => s.close() };
  }

  function provider(port: number, id: string) {
    return {
      id, name: id, provider: "openai", model: "m",
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: "sk-test", enabled: true, order: 0, timeout: 5000, maxTokens: 4096, temperature: 0.3,
    } as unknown as LLMCallerDeps["providers"][number];
  }

  function deps(overrides: Partial<LLMCallerDeps> = {}): LLMCallerDeps {
    return {
      config: { maxTokens: 4096 } as LLMCallerDeps["config"],
      providers: [],
      persona: { name: "t", style: "s", formatConstraints: "" } as LLMCallerDeps["persona"],
      registeredTools: new Map(),
      conversationHistory: new Map(),
      maxHistoryLength: 200,
      providerStats: new Map(),
      pluginManager: null,
      registry: { resolveService: () => null } as unknown as LLMCallerDeps["registry"],
      sessionManager: null,
      pendingOperations: new Map(),
      toolResultCache: new Map(),
      sessionDataDir: os.tmpdir(),
      sessionPersistenceEnabled: false,
      autoCompactionEnabled: false,
      compactionTokenThreshold: 0,
      compactionManager: null,
      lifecycleManager: null,
      memoryHub: null,
      recordProviderSuccess: vi.fn(),
      recordProviderFailure: vi.fn(),
      getEventLedger: () => null,
      ...overrides,
    } as unknown as LLMCallerDeps;
  }

  const okBody = JSON.stringify({
    choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { total_tokens: 5, prompt_tokens: 4 },
  });

  it("出站前修复污染历史（content: null / tool_calls: [] / 悬空 tool 结果）", async () => {
    const { captured, port, close } = server((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(okBody);
    });
    await callLLMOnce(
      provider(port, "sanitize-1"),
      [
        { role: "user", content: "hi" },
        { role: "assistant", content: null, tool_calls: [] },
        { role: "tool", tool_call_id: "ghost", content: "orphan" },
        { role: "user", content: "next" },
      ] as unknown as Parameters<typeof callLLMOnce>[1],
      [],
      "auto",
      undefined,
      deps(),
    );
    close();

    const msgs = captured[0]!.messages as Array<Record<string, unknown>>;
    // null content 被补占位符；空 tool_calls 数组被删；悬空 tool 结果被丢
    expect(msgs.every((m) => m.content !== null && m.content !== undefined)).toBe(true);
    expect(msgs.some((m) => Array.isArray(m.tool_calls) && m.tool_calls.length === 0)).toBe(false);
    expect(msgs.some((m) => m.role === "tool")).toBe(false);
  });

  it("未污染历史不被改写（缓存字节稳定）", async () => {
    const { captured, port, close } = server((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(okBody);
    });
    const input = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ];
    await callLLMOnce(
      provider(port, "sanitize-2"),
      input as unknown as Parameters<typeof callLLMOnce>[1],
      [],
      "auto",
      undefined,
      deps(),
    );
    close();
    const msgs = captured[0]!.messages as Array<Record<string, unknown>>;
    expect(msgs.map((m) => m.content)).toEqual(["hi", "hello"]);
    expect(msgs[0]!.cache_control).toBeDefined(); // 断点仍在（未被净化路径破坏）
  });

  it("非可重试 4xx 落盘请求快照（EVOCLAW_REQUEST_DUMP_DIR 隔离）", async () => {
    const dumpDir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-reqdump-"));
    const prev = process.env.EVOCLAW_REQUEST_DUMP_DIR;
    process.env.EVOCLAW_REQUEST_DUMP_DIR = dumpDir;
    try {
      const { port, close } = server((_req, res) => {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: { message: "invalid request body: malformed json" } }));
      });
      const result = await callLLMOnce(
        provider(port, "dump-1"),
        [{ role: "user", content: "hi" }] as unknown as Parameters<typeof callLLMOnce>[1],
        [],
        "auto",
        undefined,
        deps(),
      );
      close();

      expect(result!.classifiedError?.reason).toBe("format_error");
      const files = fs.readdirSync(dumpDir).filter((f) => f.startsWith("request_dump_"));
      expect(files.length).toBe(1);
      const payload = JSON.parse(fs.readFileSync(path.join(dumpDir, files[0]!), "utf-8"));
      expect(payload.reason).toBe("non_retryable_client_error");
      expect(payload.request.body.messages[0].content).toBe("hi");
      expect(payload.error.status).toBe(400);
    } finally {
      if (prev === undefined) delete process.env.EVOCLAW_REQUEST_DUMP_DIR;
      else process.env.EVOCLAW_REQUEST_DUMP_DIR = prev;
      fs.rmSync(dumpDir, { recursive: true, force: true });
    }
  });

  it("auth / model_not_found 不落盘（与请求形态无关）", async () => {
    const dumpDir = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-reqdump-"));
    const prev = process.env.EVOCLAW_REQUEST_DUMP_DIR;
    process.env.EVOCLAW_REQUEST_DUMP_DIR = dumpDir;
    try {
      const { port, close } = server((_req, res) => {
        res.statusCode = 401;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: { message: "invalid api key" } }));
      });
      await callLLMOnce(
        provider(port, "dump-2"),
        [{ role: "user", content: "hi" }] as unknown as Parameters<typeof callLLMOnce>[1],
        [],
        "auto",
        undefined,
        deps(),
      );
      close();
      expect(fs.readdirSync(dumpDir).filter((f) => f.startsWith("request_dump_"))).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.EVOCLAW_REQUEST_DUMP_DIR;
      else process.env.EVOCLAW_REQUEST_DUMP_DIR = prev;
      fs.rmSync(dumpDir, { recursive: true, force: true });
    }
  });

  it("无状态码的不可识别错误不再被记为 provider 成功", async () => {
    const recordSuccess = vi.fn();
    const recordFailure = vi.fn();
    // 200 + 非 JSON 体：响应成功但无法解析 → 无 status code、无措辞可归类
    // （hermes `_V_UNKNOWN`）。旧实现把它排除在错误分支外，直接落进成功
    // 路径（recordProviderSuccess + 空回复），整轮空转不 failover。
    const s = http.createServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end("not json at all");
    });
    await new Promise<void>((r) => s.listen(0, r));
    const port = (s.address() as { port: number }).port;

    const p = provider(port, "unknown-err-1");
    const res = await tryCallLLM(
      deps({
        providers: [p],
        recordProviderSuccess: recordSuccess,
        recordProviderFailure: recordFailure,
      }),
      {
        message: "hi",
        systemPrompt: "SYS",
        installedSkills: [],
        providers: [p],
        startTime: Date.now(),
        sessionId: `unknown-err-test-${RUN_TAG}`,
        pendingPermissions: [],
      },
    );
    s.close();

    expect(res).not.toBeNull();
    expect(recordSuccess).not.toHaveBeenCalled();
    expect(recordFailure).toHaveBeenCalled();
  }, 60_000);
});

// ═══════════════════════════════════════════════════════════
// ★ v36：403 不得把健康 provider 拉黑（hermes `_ABORT_FALLBACK`）
// 事故：magpie 一次**空响应体** 403 被判 auth → skip list 300s，同 session
// 后续 6 次请求全部跳过健康 provider（日志实证：`in skip list (reason: auth,
// expires in 300s)` ×6）。同一份错误还会经 deps.recordProviderFailure 喂
// providerStats 与 ModelFailoverManager（failureThreshold=5 会开熔断）。
// 三处都必须在「凭证没被判失效」时豁免——本测试把三处一起钉死。
// ═══════════════════════════════════════════════════════════
describe("v36 — 403 换人但不熔断（skip list / providerStats / 熔断器三处同免）", () => {
  function provider(id: string, port: number) {
    return {
      id, name: id, provider: "openai", model: "m",
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: "sk-test", enabled: true, order: 0, timeout: 5000, maxTokens: 4096, temperature: 0.3,
    } as unknown as LLMCallerDeps["providers"][number];
  }

  function deps(providers: LLMCallerDeps["providers"], recordFailure: (id: string, e: string, t?: string) => void): LLMCallerDeps {
    return {
      config: { maxTokens: 4096 } as LLMCallerDeps["config"],
      providers,
      persona: { name: "t", style: "s", formatConstraints: "" } as LLMCallerDeps["persona"],
      registeredTools: new Map(),
      conversationHistory: new Map(),
      maxHistoryLength: 200,
      providerStats: new Map(),
      pluginManager: null,
      registry: { resolveService: () => null } as unknown as LLMCallerDeps["registry"],
      sessionManager: null,
      pendingOperations: new Map(),
      toolResultCache: new Map(),
      sessionDataDir: os.tmpdir(),
      sessionPersistenceEnabled: false,
      autoCompactionEnabled: false,
      compactionTokenThreshold: 0,
      compactionManager: null,
      lifecycleManager: null,
      memoryHub: null,
      recordProviderSuccess: vi.fn(),
      recordProviderFailure: recordFailure,
      getEventLedger: () => null,
    } as unknown as LLMCallerDeps;
  }

  /** p1 恒定返回给定状态码；p2 正常答复。返回两侧调用计数与端口。 */
  async function twoProviders(status: number, body: string, p1Name: string, p2Name: string) {
    let p1Calls = 0;
    const p1 = http.createServer((_req, res) => {
      p1Calls++;
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json");
      res.end(body);
    });
    await new Promise<void>((r) => p1.listen(0, r));
    const port1 = (p1.address() as { port: number }).port;

    let p2Calls = 0;
    const p2 = http.createServer((_req, res) => {
      p2Calls++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "ANSWER-FROM-P2" }, finish_reason: "stop" }],
        usage: { total_tokens: 5, prompt_tokens: 3 },
      }));
    });
    await new Promise<void>((r) => p2.listen(0, r));
    const port2 = (p2.address() as { port: number }).port;

    return {
      providers: [provider(p1Name, port1), provider(p2Name, port2)],
      calls: () => ({ p1Calls, p2Calls }),
      close: () => { p1.close(); p2.close(); },
    };
  }

  it("裸 403：换人成功，skip list / providerStats / 熔断器三处都不记账", async () => {
    isolateSkipList();
    const p1 = `waf403-p1-${RUN_TAG}`;
    const p2 = `waf403-p2-${RUN_TAG}`;
    const { providers, calls, close } = await twoProviders(403, "{}", p1, p2);
    const recordFailure = vi.fn();
    const sessionId = `v36-403-${RUN_TAG}`;

    const res = await tryCallLLM(deps(providers, recordFailure), {
      message: "hi",
      systemPrompt: "SYS",
      installedSkills: [],
      providers,
      startTime: Date.now(),
      sessionId,
      pendingPermissions: [],
    });
    close();

    // 换人确实发生，且答复来自 p2
    expect(calls().p1Calls).toBeGreaterThan(0);
    expect(calls().p2Calls).toBeGreaterThan(0);
    expect(res!.reply).toContain("ANSWER-FROM-P2");
    // ① 持久化 skip list：不得有 p1 条目（事故里正是它 300s 内挡掉 6 次）
    expect(getProviderSkipList().shouldSkip(sessionId, p1)).toBeUndefined();
    // ② deps 记账出口（providerStats + ModelFailoverManager 的唯一入口）
    expect(recordFailure).not.toHaveBeenCalled();
    // ③ 进程级 ProviderHealthTracker：连记录都不该建
    expect(getLiveProviderHealthSnapshot(p1)).toBeNull();
  });

  it("连续两次裸 403 仍不熔断（同 session 第二轮 p1 必须照常被尝试）", async () => {
    isolateSkipList();
    const p1 = `waf403x-p1-${RUN_TAG}`;
    const p2 = `waf403x-p2-${RUN_TAG}`;
    const { providers, calls, close } = await twoProviders(403, "Forbidden", p1, p2);
    const recordFailure = vi.fn();
    const sessionId = `v36-403x-${RUN_TAG}`;

    for (let i = 0; i < 2; i++) {
      const res = await tryCallLLM(deps(providers, recordFailure), {
        message: `round ${i}`,
        systemPrompt: "SYS",
        installedSkills: [],
        providers,
        startTime: Date.now(),
        sessionId,
        pendingPermissions: [],
      });
      expect(res!.reply).toContain("ANSWER-FROM-P2");
    }
    close();

    // 两轮各调一次 p1：没有被 skip list / 熔断器提前挡掉
    expect(calls().p1Calls).toBe(2);
    expect(getProviderSkipList().shouldSkip(sessionId, p1)).toBeUndefined();
    expect(getLiveProviderHealthSnapshot(p1)?.tripped ?? false).toBe(false);
    expect(recordFailure).not.toHaveBeenCalled();
  });

  it("WAF/CDN 挑战页 403 同口径（upstream_blocked 也不 bench）", async () => {
    isolateSkipList();
    const p1 = `wafcdn-p1-${RUN_TAG}`;
    const p2 = `wafcdn-p2-${RUN_TAG}`;
    const { providers, calls, close } = await twoProviders(
      403,
      "<html><title>Attention Required! | Cloudflare</title></html>",
      p1,
      p2,
    );
    const recordFailure = vi.fn();
    const sessionId = `v36-cdn-${RUN_TAG}`;

    const res = await tryCallLLM(deps(providers, recordFailure), {
      message: "hi",
      systemPrompt: "SYS",
      installedSkills: [],
      providers,
      startTime: Date.now(),
      sessionId,
      pendingPermissions: [],
    });
    close();

    expect(res!.reply).toContain("ANSWER-FROM-P2");
    expect(calls().p2Calls).toBeGreaterThan(0);
    expect(getProviderSkipList().shouldSkip(sessionId, p1)).toBeUndefined();
    expect(recordFailure).not.toHaveBeenCalled();
  });

  it("对照：401 仍如实拉黑（skip list 有条目 + deps 记账被调用）", async () => {
    isolateSkipList();
    const p1 = `auth401-p1-${RUN_TAG}`;
    const p2 = `auth401-p2-${RUN_TAG}`;
    const { providers, close } = await twoProviders(
      401,
      JSON.stringify({ error: { message: "invalid api key" } }),
      p1,
      p2,
    );
    const recordFailure = vi.fn();
    const sessionId = `v36-401-${RUN_TAG}`;

    const res = await tryCallLLM(deps(providers, recordFailure), {
      message: "hi",
      systemPrompt: "SYS",
      installedSkills: [],
      providers,
      startTime: Date.now(),
      sessionId,
      pendingPermissions: [],
    });
    close();

    // 401 是确定的凭证失败：照常换人，但 p1 必须被记账/拉黑
    expect(res!.reply).toContain("ANSWER-FROM-P2");
    expect(getProviderSkipList().shouldSkip(sessionId, p1)?.reason).toBe("auth");
    expect(recordFailure).toHaveBeenCalled();
  });
});
