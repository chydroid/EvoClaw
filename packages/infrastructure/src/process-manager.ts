import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { ChildProcess, spawn } from "child_process";
import { randomUUID } from "crypto";

interface ProcessInfo {
  id: string;
  name: string;
  command: string;
  args: string[];
  status: "running" | "stopped" | "crashed";
  pid: number | null;
  startTime: Date | null;
  childProcess: ChildProcess | null;
}

export class ProcessManager {
  private processes = new Map<string, ProcessInfo>();
  // 已退出进程条目的保留上限，避免 Map 无限增长 + 持有已死 ChildProcess 引用
  private readonly maxExitedEntries = 100;

  constructor(
    private registry: ServiceRegistry,
    private eventBus: EventBus
  ) {
    registry.registerService("processManager", this);
  }

  async spawn(
    name: string,
    command: string,
    args: string[] = []
  ): Promise<string> {
    const id = randomUUID();
    const childProcess = spawn(command, args, {
      stdio: "pipe",
    });

    const processInfo: ProcessInfo = {
      id,
      name,
      command,
      args,
      status: "running",
      pid: childProcess.pid || null,
      startTime: new Date(),
      childProcess,
    };

    childProcess.on("exit", (code) => {
      processInfo.status = code === 0 ? "stopped" : "crashed";
      // 释放已死 ChildProcess 引用，允许 GC 回收底层资源
      processInfo.childProcess = null;
      processInfo.pid = null;
      this.eventBus.publish(
        "process.exited",
        { id, name, exitCode: code },
        "process-manager"
      ).catch((err) => process.stderr.write('[ProcessManager] event publish failed: ' + err + '\n'));
      this.trimExited();
    });

    childProcess.on("error", (err) => {
      processInfo.status = "crashed";
      processInfo.childProcess = null;
      processInfo.pid = null;
      this.eventBus.publish(
        "process.error",
        { id, name, error: err.message },
        "process-manager"
      ).catch((err) => process.stderr.write('[ProcessManager] event publish failed: ' + err + '\n'));
      this.trimExited();
    });

    // R24I（举一反三）：按**行**缓冲再回显——旧版每个 data chunk 直接
    // `trim()` + 补 \n 写一行：chunk 在行中间切边就把一行拆成多行、
    // 行内空白被吞（缩进丢失），调试日志完全不可读。此处累积到换行边界
    // 才整行输出；进程结束时剩余残行（无尾换行）也要冲刷，不能丢。
    const echoLine = (streamName: "stdout" | "stderr") => (buf: string) => {
      let start = 0;
      for (let i = 0; i < buf.length; i++) {
        if (buf[i] === "\n") {
          const line = buf.slice(start, i + 1);
          if (streamName === "stdout") process.stdout.write(`[${name}] ${line}`);
          else process.stderr.write(`[${name}] ${line}`);
          start = i + 1;
        }
      }
      return buf.slice(start);
    };
    let stdoutCarry = "";
    const stdoutFlush = () => {
      if (stdoutCarry) {
        stdoutCarry = stdoutCarry.replace(/\n$/, "");
        process.stdout.write(`[${name}] ${stdoutCarry}\n`);
        stdoutCarry = "";
      }
    };
    childProcess.stdout?.on("data", (data: Buffer) => {
      stdoutCarry = echoLine("stdout")(stdoutCarry + data.toString());
    });

    let stderrCarry = "";
    const stderrFlush = () => {
      if (stderrCarry) {
        stderrCarry = stderrCarry.replace(/\n$/, "");
        process.stderr.write(`[${name}] ${stderrCarry}\n`);
        stderrCarry = "";
      }
    };
    childProcess.stderr?.on("data", (data: Buffer) => {
      stderrCarry = echoLine("stderr")(stderrCarry + data.toString());
    });

    // R24I：close 在 stdio 全部关闭后才触发（exit 之后）——冲刷残行
    //（子进程最后一段可能不带 \n），此时 stdout/stderr 再无数据进来。
    // 只做冲刷，不动 status / 不发事件（那是上面 exit 处理器的事）。
    childProcess.on("close", () => {
      stdoutFlush();
      stderrFlush();
    });

    childProcess.stdout?.on("error", (err: Error) => {
      process.stderr.write(`[ProcessManager] stdout error for "${name}": ${err.message}\n`);
    });

    childProcess.stderr?.on("error", (err: Error) => {
      process.stderr.write(`[ProcessManager] stderr error for "${name}": ${err.message}\n`);
    });

    this.processes.set(id, processInfo);
    return id;
  }

  /**
   * 当已退出进程条目超过上限时，按 FIFO 丢弃最旧的已退出条目，防止 Map 无限增长。
   * 仍在运行的进程条目不会被清理。
   */
  private trimExited(): void {
    const exited: string[] = [];
    for (const [id, info] of this.processes) {
      if (info.status !== "running") exited.push(id);
    }
    if (exited.length <= this.maxExitedEntries) return;
    const toRemove = exited.length - this.maxExitedEntries;
    for (let i = 0; i < toRemove; i++) {
      this.processes.delete(exited[i]);
    }
  }

  async kill(processId: string): Promise<void> {
    const proc = this.processes.get(processId);
    if (proc && proc.childProcess) {
      const child = proc.childProcess;
      // 安全：若进程已退出，立即返回而非等满 5s SIGKILL 定时器。
      // 修复：已退出的进程状态可能已被 exit/error 监听器标记为 "crashed"
      // （非 0 退出码）——kill 不应把它改写成 "stopped"，否则崩溃被误报
      // 为正常停止。
      if (child.exitCode !== null || child.signalCode !== null) {
        if (proc.status === "running") proc.status = "stopped";
        return;
      }
      // 先 SIGTERM，等待最多 5s，若未退出则 SIGKILL 强制终止。
      try { child.kill("SIGTERM"); } catch { /* already dead */ }
      await new Promise<void>((resolve) => {
        const sigkillTimer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* already dead */ }
          resolve();
        }, 5000);
        sigkillTimer.unref();
        child.once("exit", () => {
          clearTimeout(sigkillTimer);
          resolve();
        });
      });
      proc.status = "stopped";
    }
  }

  async killAll(): Promise<void> {
    // 并行 kill 所有进程，避免 N 个进程串行等待 5s×N。
    // 先快照 ID 列表，防止 kill() 修改 processes Map 导致迭代器失效。
    const ids = Array.from(this.processes.keys());
    await Promise.all(ids.map((id) => this.kill(id)));
  }

  list(): ProcessInfo[] {
    return Array.from(this.processes.values());
  }

  getStatus(processId: string): ProcessInfo | undefined {
    return this.processes.get(processId);
  }

  async healthCheck(): Promise<boolean> {
    return true;
  }
}