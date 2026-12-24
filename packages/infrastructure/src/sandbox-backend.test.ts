/**
 * 沙箱抽象层测试 —— ISandboxBackend / LocalSandboxBackend / SandboxManager process 后端。
 *
 * 验证：
 *  - LocalSandboxBackend 基本执行（node -e / echo）
 *  - SandboxPolicy 路径越界拒绝
 *  - timeout 强制 kill
 *  - maxOutputBytes 输出截断
 *  - SandboxManager process 后端端到端
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { SandboxManager } from "./sandbox-manager";
import { LocalSandboxBackend } from "./sandbox-backend";
import type { SandboxPolicy } from "@evoclaw/core";
import * as path from "node:path";
import * as os from "node:os";

const RESTRICTIVE_POLICY: SandboxPolicy = {
  allowNetwork: false,
  allowFileSystem: true,
  allowSubprocess: true,
  maxExecutionTime: 5000,
  maxMemoryMB: 256,
  allowedHosts: [],
  allowedPaths: [],
};

describe("LocalSandboxBackend", () => {
  let backend: LocalSandboxBackend;

  beforeEach(() => {
    backend = new LocalSandboxBackend();
  });

  afterEach(async () => {
    await backend.dispose();
  });

  it("isAvailable 始终返回 true", async () => {
    expect(await backend.isAvailable()).toBe(true);
  });

  it("执行 node -e 打印 hello", async () => {
    const result = await backend.execute(
      process.platform === "win32" ? ["node", "-e", "console.log('hello')"] : ["node", "-e", "console.log('hello')"],
      { timeoutMs: 5000, workdir: os.tmpdir() },
    );

    expect(result.success).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("hello");
    expect(result.timedOut).toBe(false);
  });

  it("type 属性为 process", () => {
    expect(backend.type).toBe("process");
  });

  it("空命令返回错误", async () => {
    const result = await backend.execute([], { workdir: os.tmpdir() });
    expect(result.success).toBe(false);
    expect(result.error).toContain("empty");
  });

  it("不存在的工作目录返回错误", async () => {
    const result = await backend.execute(["node", "-e", "1"], {
      workdir: "/nonexistent/path/that/does/not/exist",
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain("does not exist");
  });

  it("timeout 超时后 kill 进程", async () => {
    // node 死循环，5s 超时
    const result = await backend.execute(
      ["node", "-e", "while(true){}"],
      { timeoutMs: 500, workdir: os.tmpdir() },
    );

    expect(result.timedOut).toBe(true);
    expect(result.success).toBe(false);
    expect(result.durationMs).toBeGreaterThanOrEqual(400);
  });

  // R24A 举一反三：detached spawn 后超时/截断须整组击杀——
  // sh -c 的孙进程（sleep）若只杀顶层会 reparent 成孤儿烧 CPU。
  it.skipIf(process.platform === "win32")("timeout 后孙进程随组覆灭（无孤儿）", async () => {
    const { spawnSync } = await import("node:child_process");
    // 唯一化时长，防 pgrep -f 匹配到并发测试的同形命令
    const secs = `47.${Date.now() % 1000}`;
    const result = await backend.execute(
      ["sh", "-c", `sleep ${secs} & sleep ${secs} & wait`],
      { timeoutMs: 400, workdir: os.tmpdir() },
    );
    expect(result.timedOut).toBe(true);
    // 等组 KILL 生效
    await new Promise((r) => setTimeout(r, 300));

    // 方括号字面不命中自身 cmdline：pgrep -f "sleep 4[7].NNN" 只匹配真实 sleep
    const alive = spawnSync("sh", ["-c", `pgrep -f "sleep 4[7].${secs.slice(4)}"`], {
      encoding: "utf-8",
    });
    expect(alive.stdout.trim()).toBe("");
  });

  it.skipIf(process.platform === "win32")("截断后孙进程随组覆灭（无孤儿）", async () => {
    const { spawnSync } = await import("node:child_process");
    const secs = `48.${Date.now() % 1000}`;
    const result = await backend.execute(
      // 先狂打印触发截断，树里还挂着 sleep 孙进程
      ["sh", "-c", `sleep ${secs} & sleep ${secs} & yes | head -c 10000`],
      { timeoutMs: 5000, workdir: os.tmpdir(), maxOutputBytes: 100 },
    );
    expect(result.error).toContain("truncated");
    await new Promise((r) => setTimeout(r, 300));

    const alive = spawnSync("sh", ["-c", `pgrep -f "sleep 4[8].${secs.slice(4)}"`], {
      encoding: "utf-8",
    });
    expect(alive.stdout.trim()).toBe("");
  });

  it("maxOutputBytes 截断输出", async () => {
    // 输出 10000 字符，限制 100 字节
    const result = await backend.execute(
      ["node", "-e", "process.stdout.write('x'.repeat(10000))"],
      { timeoutMs: 5000, workdir: os.tmpdir(), maxOutputBytes: 100 },
    );

    expect(result.stdout.length).toBeLessThanOrEqual(100);
    expect(result.error).toContain("truncated");
  });

  it("maxOutputBytes 对 UTF-8 中文按字节截断且不产生 U+FFFD", async () => {
    // 每字符 3 字节，100 字节上限最多容纳 33 个完整汉字
    const result = await backend.execute(
      ["node", "-e", "process.stdout.write('中'.repeat(1000))"],
      { timeoutMs: 5000, workdir: os.tmpdir(), maxOutputBytes: 100 },
    );

    expect(Buffer.byteLength(result.stdout, "utf8")).toBeLessThanOrEqual(100);
    expect(result.stdout).not.toContain("�");
    expect(result.stdout).toBe("中".repeat(33));
    expect(result.error).toContain("truncated");
  });

  it("SandboxPolicy allowedPaths 越界拒绝", async () => {
    const policy: SandboxPolicy = {
      ...RESTRICTIVE_POLICY,
      allowedPaths: [os.tmpdir()], // 只允许 tmpdir
    };
    // 引用 tmpdir 之外的路径
    const outsidePath = path.resolve(os.tmpdir(), "..", "..", "etc", "passwd");
    const result = await backend.execute(["cat", outsidePath], {
      workdir: os.tmpdir(),
      policy,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("allowedPaths");
  });

  it("SandboxPolicy allowFileSystem=false 拒绝路径参数", async () => {
    const policy: SandboxPolicy = {
      ...RESTRICTIVE_POLICY,
      allowFileSystem: false,
    };
    const result = await backend.execute(["node", "/usr/local/bin/node"], {
      workdir: os.tmpdir(),
      policy,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("file system access");
  });

  it("executeScript 执行 node 脚本", async () => {
    const result = await backend.executeScript(
      "console.log('script-output:' + (1 + 2))",
      { interpreter: "node", timeoutMs: 5000, workdir: os.tmpdir() },
    );

    expect(result.success).toBe(true);
    expect(result.stdout.trim()).toBe("script-output:3");
  });

  it("executeScript 识别 CommonJS 脚本（require → .cjs，ESM 下 require 不存在）", async () => {
    // 评测事故 2026-10-15：脚本写 require('fs') 被当 ESM 跑 → ReferenceError
    const result = await backend.executeScript(
      "const fs = require('fs');\nconsole.log('cjs-ok', typeof process.stdout !== 'undefined');",
      { interpreter: "node", timeoutMs: 5000, workdir: os.tmpdir() },
    );

    expect(result.success).toBe(true);
    expect(result.stdout.trim()).toContain("cjs-ok true");
  });

  it("exitCode 非零时 success=false", async () => {
    const result = await backend.execute(
      ["node", "-e", "process.exit(3)"],
      { timeoutMs: 5000, workdir: os.tmpdir() },
    );

    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(3);
  });
});

describe("SandboxManager process 后端", () => {
  let manager: SandboxManager;

  beforeEach(() => {
    manager = new SandboxManager();
  });

  afterEach(async () => {
    await manager.dispose();
  });

  it("createSession 创建 process 会话", async () => {
    const session = await manager.createSession({
      backend: "process",
      policy: RESTRICTIVE_POLICY,
    });

    expect(session.backend).toBe("process");
    expect(session.status).toBe("ready");
    expect(session.policy).toEqual(RESTRICTIVE_POLICY);
  });

  it("execute 通过 process 后端执行命令", async () => {
    const session = await manager.createSession({
      backend: "process",
      policy: RESTRICTIVE_POLICY,
    });

    const result = await manager.execute(
      session.id,
      ["node", "-e", "console.log('via-manager')"],
      { timeoutMs: 5000, workdir: os.tmpdir() },
    );

    expect(result.success).toBe(true);
    expect(result.stdout.trim()).toBe("via-manager");
  });

  it("executeScript 通过 process 后端执行脚本", async () => {
    const session = await manager.createSession({
      backend: "process",
    });

    const result = await manager.executeScript(
      session.id,
      "console.log('script-via-manager')",
      { interpreter: "node", timeoutMs: 5000 },
    );

    expect(result.success).toBe(true);
    expect(result.stdout.trim()).toBe("script-via-manager");
  });

  it("destroySession 销毁会话", async () => {
    const session = await manager.createSession({ backend: "process" });
    await manager.destroySession(session.id);

    const retrieved = manager.getSession(session.id);
    expect(retrieved).toBeUndefined();
  });

  it("不存在的 sessionId 返回错误", async () => {
    const result = await manager.execute("nonexistent", ["node", "-e", "1"]);
    expect(result.success).toBe(false);
    expect(result.error).toContain("Session not found");
  });

  it("listBackends 包含 process 且 available=true", async () => {
    const backends = await manager.listBackends();
    const processBackend = backends.find((b) => b.type === "process");
    expect(processBackend).toBeDefined();
    expect(processBackend?.available).toBe(true);
  });

  it("会话绑定 policy 在 execute 时自动应用", async () => {
    const policy: SandboxPolicy = {
      ...RESTRICTIVE_POLICY,
      allowedPaths: [os.tmpdir()],
    };
    const session = await manager.createSession({
      backend: "process",
      policy,
    });

    // 引用 tmpdir 外的路径，应被 policy 拒绝
    const outsidePath = path.resolve(os.tmpdir(), "..", "..", "etc", "passwd");
    const result = await manager.execute(session.id, ["cat", outsidePath], {
      workdir: os.tmpdir(),
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("allowedPaths");
  });

  it("P1-6：executeScript 后端抛错 → 返回错误结果而非 reject，且会话不卡在 executing", async () => {
    // 旧实现无 try-catch：localBackend.executeScript 抛错直接冒泡给调用方，
    // 且 session.status 无人复位（此后 execute() 因 status !== ready 一直拒执行）。
    const session = await manager.createSession({ backend: "process" });
    const backend = (manager as unknown as { localBackend: { executeScript: () => Promise<never> } }).localBackend;
    const spy = vi.spyOn(backend, "executeScript").mockRejectedValue(new Error("boom"));
    try {
      const result = await manager.executeScript(session.id, "x", { interpreter: "node" });
      expect(result.success).toBe(false);
      expect(String(result.error)).toContain("boom");
      expect(manager.getSession(session.id)?.status).toBe("ready");
    } finally {
      spy.mockRestore();
    }
  });
});

// ── 审计 2026-12-24（P1-3 / P1-5）──────────────────────────────────────────

describe("审计 2026-12-24：runSpawn 超时结算 + CommonJS 判定", () => {
  it("P1-3：超时后孙进程持管道不退出 → 仍按超时有界返回（旧实现永久挂起）", async () => {
    const backend = new LocalSandboxBackend();
    const start = Date.now();
    // setsid + & 让 sleep 成为脱离进程组的孙进程：进程组击杀够不着它，
    // 它继承的 stdout 管道持续打开 → close 永不触发。
    const result = await backend.execute(
      ["sh", "-c", "setsid sleep 30 & echo started"],
      { timeoutMs: 300, workdir: os.tmpdir() },
    );
    const elapsed = Date.now() - start;
    expect(result.timedOut).toBe(true);
    expect(result.success).toBe(false);
    expect(elapsed).toBeLessThan(5000);
  }, 15_000);

  it("P1-5：字符串/注释/属性访问里的 require( 不再把 ESM 脚本误判为 CJS", async () => {
    const backend = new LocalSandboxBackend();
    const script = [
      "// 旧实现会把注释里的 require( 当 CJS 证据",
      "const note = \"call require('x') later\";",
      "const obj = { require: () => 1 };",
      "const v = await Promise.resolve(41);",
      "console.log('esm-ok', v + 1, note.length > 0, obj.require());",
    ].join("\n");
    const result = await backend.executeScript(script, {
      interpreter: "node",
      timeoutMs: 5000,
      workdir: os.tmpdir(),
    });
    // .cjs 以 CommonJS 解析：顶层 await → SyntaxError
    expect(result.success).toBe(true);
    expect(result.stdout).toContain("esm-ok 42 true 1");
  });

  it("P1-4：截断边界恰为完整字符时不多丢字节（ASCII 恰好 100 字节应保留 100）", async () => {
    const backend = new LocalSandboxBackend();
    const result = await backend.execute(
      ["node", "-e", "process.stdout.write('x'.repeat(10000))"],
      { timeoutMs: 5000, workdir: os.tmpdir(), maxOutputBytes: 100 },
    );
    // 旧实现无条件 cut-- → 只保留 99 字节
    expect(result.stdout).toBe("x".repeat(100));
  });

});
