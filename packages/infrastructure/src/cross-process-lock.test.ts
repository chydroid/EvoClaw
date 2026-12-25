/**
 * CrossProcessLock 同进程多实例的 ABA 防护：
 * A 的迟到 release 不得删除 B 后来获得的同名锁。
 */

import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn } from "child_process";
import { pathToFileURL } from "url";
import { CrossProcessLock } from "./filesystem-manager";

/**
 * 子进程以 Node 类型转换模式直接加载**源码**（dist 是修复前产物，不能用于验证修复）。
 * 复现 P0-2：轮询定时器 unref 后，仅有等待锁的进程被 Node 判定无事可做，
 * 以退出码 0 静默退出。
 *
 * ★ CI 实证：filesystem-manager.ts 裸 import `@evoclaw/core` / `@evoclaw/security`
 *   （只有 dist 入口，CI test 任务不 build），workspace 源码之间又是 NodeNext
 *   无扩展名相对 import——原生 ESM 解析两样都会 MODULE_NOT_FOUND、子进程退出 1。
 *   故用 `--import` 注册 loader hook（`module.register`，Node 20.6+）：源码别名
 *   与无扩展名补全，和 vitest 的解析口径一致。
 */
const ISOLATED_RUNNER = `
import(process.argv[1]).then(({ CrossProcessLock }) => {
  const lock = new CrossProcessLock(process.argv[2], "p02");
  return lock.acquire(30000);
}).then(() => { process.stdout.write("ACQUIRED\\n"); });
`.trim();
const LOCK_SOURCE = path.resolve(__dirname, "filesystem-manager.ts");
const SRC_ROOT = path.resolve(__dirname, "../..");

/** 注册源码别名的 loader hook（真实文件，子进程 --import 加载） */
const REGISTER_SOURCE = [
  "import { register } from \"node:module\";",
  "import { pathToFileURL } from \"node:url\";",
  "register(pathToFileURL(process.env.EVOCLAW_TEST_LOADER).href);",
  "",
].join("\n");

/** loader：@evoclaw/<pkg> → packages/<pkg>/src；相对无扩展名 → 探测 .ts/.tsx/目录 index.ts */
const LOADER_SOURCE = `
import { statSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";

const srcRoot = process.env.EVOCLAW_TEST_SRC_ROOT;
// 只接受**文件**："" / 目录会命中 existsSync 但读取时 EISDIR
const CANDIDATES = [".ts", ".tsx", "/index.ts", "/index.tsx"];

function pickFile(base) {
  // NodeNext 源码写 "./x.js" 实际落盘是 x.ts——按扩展名换名再探
  const stems = base.endsWith(".js") ? [base.slice(0, -3), base] : [base];
  for (const stem of stems) {
    for (const ext of CANDIDATES) {
      const p = stem + ext;
      try {
        if (statSync(p).isFile()) return pathToFileURL(p).href;
      } catch {
        // 不存在则试下一个候选
      }
    }
  }
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  const m = /^@evoclaw\\/([a-z0-9-]+)(\\/.*)?$/.exec(specifier);
  if (m) {
    const url = pickFile(srcRoot + "/" + m[1] + "/src" + (m[2] ?? ""));
    if (url) return { url, shortCircuit: true };
  }
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
    const url = pickFile(fileURLToPath(new URL(specifier, context.parentURL)));
    if (url) return { url, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`;

function writeLoader(dir: string): { registerUrl: string; env: NodeJS.ProcessEnv } {
  const loaderPath = path.join(dir, "evoclaw-src-loader.mjs");
  const registerPath = path.join(dir, "evoclaw-register-loader.mjs");
  fs.writeFileSync(loaderPath, LOADER_SOURCE);
  fs.writeFileSync(registerPath, REGISTER_SOURCE);
  return {
    registerUrl: pathToFileURL(registerPath).href,
    env: { ...process.env, EVOCLAW_TEST_SRC_ROOT: SRC_ROOT, EVOCLAW_TEST_LOADER: loaderPath },
  };
}

describe("CrossProcessLock", () => {
  it("stale release 不删除其他实例持有的锁", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-aba-"));
    try {
      const a = new CrossProcessLock(dir, "t");
      const b = new CrossProcessLock(dir, "t");
      const c = new CrossProcessLock(dir, "t");

      await a.acquire(2000);
      a.release();

      await b.acquire(2000);
      // A 的迟到 release（未持有 token）不应影响 B 的锁
      a.release();

      // C 无法获得仍被 B 持有的锁
      await expect(c.acquire(250)).rejects.toThrow(/timed out/);

      b.release();
      await c.acquire(2000);
      c.release();
      expect(fs.existsSync(path.join(dir, "t.lock"))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("R24I：锁龄超过 MAX_LOCK_HOLD_MS 即视为可抢占（活而卡死的持有者不再无限饿死）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-age-"));
    const lockPath = path.join(dir, "hung.lock");
    try {
      // 伪造一把「owner 仍存活但持有已超 10min」的锁（acquiredAt 回扫的触发面）
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, token: "hung-token", acquiredAt: Date.now() - 11 * 60_000 }),
      );
      const lock = new CrossProcessLock(dir, "hung");
      await lock.acquire(5000); // 旧实现会轮询到超时——锁龄判定让它立即抢占
      lock.release();
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("R24I：新鲜锁（owner 存活、未超龄）仍不可抢占（不误伤正常持有）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-fresh-"));
    try {
      const lockPath = path.join(dir, "f.lock");
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, token: "fresh-token", acquiredAt: Date.now() }),
      );
      const lock = new CrossProcessLock(dir, "f");
      await expect(lock.acquire(300)).rejects.toThrow(/timed out/);
      expect(fs.existsSync(lockPath)).toBe(true); // 未越权删除活锁
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P0-2：仅有等待锁的异步操作时进程不得静默退出（旧实现轮询定时器 unref → exit 0）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-exit-"));
    const lockPath = path.join(dir, "p02.lock");
    try {
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "held", acquiredAt: Date.now() }));
      const loader = writeLoader(dir);
      const child = spawn(
        process.execPath,
        ["--experimental-transform-types", "--no-warnings", "--import", loader.registerUrl,
          "-e", ISOLATED_RUNNER, pathToFileURL(LOCK_SOURCE).href, dir],
        { stdio: ["ignore", "pipe", "pipe"], env: loader.env },
      );
      let out = "";
      let err = "";
      child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
      child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
      const exitCode = await new Promise<number>((resolve) => {
        const t = setTimeout(() => { child.kill("SIGKILL"); resolve(-999); }, 6000);
        child.on("close", (code) => { clearTimeout(t); resolve(code ?? -1); });
      });
      // 持锁者不死也不超龄 → 子进程必须仍阻塞等待，而不是静默退出
      expect(exitCode, `child exited early with ${exitCode}; stdout=${out}; stderr=${err}`).toBe(-999);
      expect(out).not.toContain("ACQUIRED");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

// ★ R42：wx 创建与内容写入之间的「空文件」窗口不得触发盲删（双持临界区根因，
// v14 压测实测 16 进程×25 丢更新）。读侧遇到空/半截 JSON 只等待；只有长时间
// 损坏（>60s，创建者死在写入中途）才按 mtime 复核后清理。
describe("CrossProcessLock — 空/损坏锁文件读侧语义（R42）", () => {
  it("活 pid + 新鲜 mtime 的空锁文件：不盲删，等待到超时", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-r42-"));
    try {
      const lockPath = path.join(dir, "empty.lock");
      // 0 字节（模拟 wx 刚创建、内容尚未写入的窗口），mtime 为当前时刻
      fs.writeFileSync(lockPath, "");
      const lock = new CrossProcessLock(dir, "empty");
      const start = Date.now();
      await expect(lock.acquire(400)).rejects.toThrow(/timed out/i);
      // 读侧从未删除过该文件（不是 stale 抢占）
      expect(fs.existsSync(lockPath)).toBe(true);
      expect(Date.now() - start).toBeGreaterThanOrEqual(300);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("损坏锁文件 mtime 超过 60s：按陈旧锁清理后可正常获取", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpl-r42b-"));
    try {
      const lockPath = path.join(dir, "dead.lock");
      fs.writeFileSync(lockPath, "{ half");
      const old = new Date(Date.now() - 120_000);
      fs.utimesSync(lockPath, old, old);
      const lock = new CrossProcessLock(dir, "dead");
      await expect(lock.acquire(5_000)).resolves.toBeUndefined();
      lock.release();
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
