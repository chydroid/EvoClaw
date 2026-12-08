/**
 * R24A 回归测试 —— ssh-sandbox 远端进程组击杀（hermes d64bf481423 同族治本）。
 *
 * 不变量：杀本地 `ssh` 客户端不会波及无 pty 的远端会话（sshd 不发信号，
 * 远端 shell 树 reparent 成孤儿）。因此：
 *  - execute 的命令必须包一层 recordExecGroup（shell 自记 PID + .stop marker 竞态位）
 *  - 超时/截断两条路径必须经**独立连接**补发 execGroupKillScript（fire-and-forget）
 *  - 击杀脚本须 dash 兼容（`kill -N` 裸负数组目标，不依赖 `--` 选项语法）
 *
 * spawn 全 mock，不依赖真实 sshd。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));

vi.mock("child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...(args as [unknown, unknown[], unknown])),
}));

import { SSHSandbox, recordExecGroup, execGroupKillScript } from "./ssh-sandbox";

/** 假 ssh 子进程：stdout/stderr 可驱动，kill 记录信号并关流 */
class FakeSshChild extends EventEmitter {
  pid = 4242;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killSignals: string[] = [];

  kill(signal?: string | number): boolean {
    this.killSignals.push(typeof signal === "string" ? signal : `code=${signal}`);
    this.emit("close", 137);
    return true;
  }

  unref(): void {
    /* fire-and-forget 击杀连接不拖累事件循环 */
  }
}

/** 取调用里 wrapper/击杀脚本中内嵌的 pidfile（同一次 execute 两处共用同一值） */
function extractPidfile(args: string[]): string {
  const m = args[args.length - 1].match(/\/tmp\/\.evoclaw-exec-[0-9a-f]{16}\.pid/);
  expect(m, "ssh 参数尾部必须内嵌 pidfile").not.toBeNull();
  return m![0];
}

describe("R24A：远端进程组击杀", () => {
  let callSeq: number;

  beforeEach(() => {
    spawnMock.mockReset();
    callSeq = 0;
  });

  it("正常成功：命令包 recordExecGroup，不发出击杀连接", async () => {
    const ssh = new SSHSandbox({ host: "10.0.0.9", user: "u" });
    let child!: FakeSshChild;
    spawnMock.mockImplementation((_bin: string, _args: string[]) => {
      child = new FakeSshChild();
      setTimeout(() => {
        child.stdout.emit("data", Buffer.from("ok\n"));
        child.emit("close", 0);
      }, 10);
      return child;
    });

    const result = await ssh.execute("echo ok", { timeoutMs: 3000 });
    expect(result.success).toBe(true);
    expect(result.stdout).toBe("ok");

    // 只有一条主连接，无击杀连接
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const args = spawnMock.mock.calls[0]![1] as string[];
    const pidfile = extractPidfile(args);
    const wrapper = args[args.length - 1];
    expect(wrapper).toBe(recordExecGroup("echo ok", pidfile));
  });

  it("超时：独立连接补发击杀脚本（同 pidfile），本地 SIGKILL 主会话", async () => {
    const ssh = new SSHSandbox({ host: "10.0.0.9", user: "u" });
    let mainChild!: FakeSshChild;
    spawnMock.mockImplementation((_bin: string, _args: string[]) => {
      const c = new FakeSshChild();
      callSeq += 1;
      if (callSeq === 1) {
        mainChild = c; // 主会话挂死到超时
      } else {
        setTimeout(() => c.emit("close", 0), 5); // 击杀连接秒退
      }
      return c;
    });

    const result = await ssh.execute("sleep 30", { timeoutMs: 50 });
    expect(result.timedOut).toBe(true);
    expect(result.success).toBe(false);
    expect(mainChild.killSignals).toContain("SIGKILL");

    // 第二条连接：-n 非交互 + BatchMode（密码认证 best-effort）+ 击杀脚本
    expect(spawnMock).toHaveBeenCalledTimes(2);
    const killArgs = spawnMock.mock.calls[1]![1] as string[];
    const pidfile = extractPidfile(spawnMock.mock.calls[0]![1] as string[]);
    expect(killArgs).toContain("-n");
    expect(killArgs).toContain("BatchMode=yes");
    expect(killArgs[killArgs.length - 1]).toBe(execGroupKillScript(pidfile));
  });

  it("截断：同触发独立击杀连接，本地 SIGTERM 主会话", async () => {
    const ssh = new SSHSandbox({ host: "10.0.0.9", user: "u" });
    let mainChild!: FakeSshChild;
    spawnMock.mockImplementation((_bin: string, _args: string[]) => {
      const c = new FakeSshChild();
      callSeq += 1;
      if (callSeq === 1) {
        mainChild = c;
        setTimeout(() => c.stdout.emit("data", Buffer.from("x".repeat(500))), 5);
      } else {
        setTimeout(() => c.emit("close", 0), 5);
      }
      return c;
    });

    const result = await ssh.execute("yes", { timeoutMs: 3000, maxOutputBytes: 100 });
    expect(result.stdout).toContain("[output truncated]");
    expect(mainChild.killSignals).toContain("SIGTERM");

    expect(spawnMock).toHaveBeenCalledTimes(2);
    const killArgs = spawnMock.mock.calls[1]![1] as string[];
    expect(killArgs).toContain("BatchMode=yes");
    const pidfile = extractPidfile(spawnMock.mock.calls[0]![1] as string[]);
    expect(killArgs[killArgs.length - 1]).toBe(execGroupKillScript(pidfile));
  });

  it("击杀脚本 dash 兼容：裸负数组目标（无 `--`），TERM 先于 KILL，1s 宽限", () => {
    const script = execGroupKillScript("/tmp/.evoclaw-exec-0.pid");
    // 组目标形如 -PID/-PGID 的裸负数（dash/busybox 的 kill 内建不认 `--`）
    expect(script).toContain('kill -TERM "$t"');
    expect(script).toContain('t="-$g"');
    expect(script).toContain('t="-$p"');
    expect(script).not.toContain('--"');
    // 语义：TERM 先、KILL 后、10 × 0.1s 宽限、pgid 查询
    expect(script.indexOf("kill -TERM")).toBeLessThan(script.indexOf("kill -KILL"));
    expect(script).toContain("pgid=");
    expect(script).toContain("sleep 0.1");
    // 竞态位：先落 .stop 再读 pid（后行者必见先行者）
    expect(script.indexOf(".stop")).toBeLessThan(script.indexOf("cat "));
  });

  it("recordExecGroup marker 竞态：先写 PID 再查 .stop，marker 在场 exit 130", () => {
    const wrapped = recordExecGroup("sleep 30", "/tmp/x.pid");
    // shell 侧纪律：先写 PID 再查 marker
    expect(wrapped.indexOf("echo $$")).toBeLessThan(wrapped.indexOf(".stop"));
    expect(wrapped).toContain("exit 130");
    // 子 shell 包裹：命令在 ( ... ) 内，exec/EXIT trap 不污染 pidfile 清理
    expect(wrapped).toContain("(\nsleep 30\n)");
  });
});
