#!/usr/bin/env node
/**
 * 跨平台启动器 —— 替代 package.json 里写死 Windows 路径的
 * `chcp 65001 > nul && C:/PROGRA~1/nodejs/node.exe ...`。
 *
 * 背景：README 让所有平台的用户都执行 `pnpm start`，但旧脚本在
 * Linux/macOS 上必然失败（chcp 不存在 + node 路径是 Windows 的）。
 * Windows 仍需要 chcp 65001 才能让中文日志在控制台正常显示，
 * 因此按平台分流，而不是让用户自己记住 start:unix / start:win。
 *
 * 用法：
 *   node scripts/launch.mjs server   # 启动主服务
 *   node scripts/launch.mjs cli [args...]  # 透传参数给 CLI
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = process.argv[2];
const passthrough = process.argv.slice(3);
const isWindows = process.platform === "win32";

const TARGETS = {
  server: { entry: "apps/server/dist/index.js", nodeArgs: ["--max-old-space-size=4096"] },
  cli: { entry: "apps/cli/dist/index.js", nodeArgs: [] },
};

const spec = TARGETS[target];
if (!spec) {
  process.stderr.write(`[launch] unknown target "${target ?? ""}"; expected: ${Object.keys(TARGETS).join(" | ")}\n`);
  process.exit(2);
}

const entry = path.join(root, spec.entry);
if (!existsSync(entry)) {
  process.stderr.write(`[launch] ${spec.entry} not found — run \`pnpm build\` first.\n`);
  process.exit(1);
}

const nodeArgs = [...spec.nodeArgs];
// --env-file 需要 Node >= 20.6；文件不存在时显式跳过，避免 Node 直接报错。
const envFile = path.join(root, ".env");
if (existsSync(envFile)) nodeArgs.push(`--env-file=${envFile}`);
nodeArgs.push(entry, ...passthrough);

let child;
if (isWindows) {
  // R30：不再依赖 PATH 里的裸 `node`（常指向 node.exe 兼容 shim 或根本不在 PATH），
  // 用 process.execPath 锁定启动当前 Node。cmd 引号规则：% 需 %% 转义（否则
  // %VAR% 被展开成环境变量值）、内嵌双引号用 "" 转义；/d 禁用 AutoRun 注入。
  const cmdArg = (a) => `"${a.replace(/%/g, "%%").replace(/"/g, '""')}"`;
  child = spawn("cmd", [
    "/d",
    "/c",
    `chcp 65001 >nul && ${cmdArg(process.execPath)} ${nodeArgs.map(cmdArg).join(" ")}`,
  ], {
    stdio: "inherit",
    cwd: root,
  });
} else {
  child = spawn(process.execPath, nodeArgs, { stdio: "inherit", cwd: root });
}

child.on("error", (err) => {
  process.stderr.write(`[launch] failed to start: ${err.message}\n`);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  if (signal) {
    // R30：SIGUSR1/SIGUSR2 默认动作会直接杀死 Node 进程（退出码 138/139），
    // 导致重启协调器拿不到子进程退出语义。只转发会正常终止进程的信号。
    const forwarding = new Set(["SIGTERM", "SIGINT", "SIGHUP"]);
    if (forwarding.has(signal)) {
      process.kill(process.pid, signal);
      return;
    }
    process.stderr.write(`[launch] child exited by ${signal}; not forwarding\n`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});
