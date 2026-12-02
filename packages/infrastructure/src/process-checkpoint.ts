/**
 * process-checkpoint.ts — 后台进程 checkpoint 持久化（崩溃恢复，对标 Hermes
 * tools/process_registry_checkpoint.py 的最小面）+ PID 复用保护的内核 tick 读取。
 *
 * 设计（与 Hermes 的差异写在注释里）：
 *   - Hermes 每个解释器（主 + 每个 worker）都重写全局 checkpoint 并做
 *     read-merge-write 合并；EvoClaw 单进程服务，写方只有一个，直接原子覆盖
 *     （atomicWriteFile：temp + fsync + rename），用 CrossProcessLock 兜住
 *     多实例同时跑时（如测试/运维并启）的写写竞态。
 *   - command 落盘前脱敏（recovery 只用 command 做展示，绝不重跑，脱敏无损）。
 *   - 恢复侧的「命运判定」（running / gone / reused）不在本文件，
 *     在 ProcessRegistry.adoptFromCheckpoint（需要 PID 存活 + host_start_time
 *     两个探针，探针可注入供测试）。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteFileSync } from "@evoclaw/core";
import { CrossProcessLock } from "./filesystem-manager";

// ── host_start_time（内核启动 ticks）读取 ─────────────────────────────────

/**
 * 读取 /proc/<pid>/stat 第 22 列（内核启动以来的 ticks）——PID 复用保护的基准。
 *
 * 解析注意：第 2 列 comm 在括号内且可含空格/括号，必须从「最后一个 ')'」之后
 * 再按空白切分，剩余 token[0]=state(第3列) … 第22列 = token[19]。
 *
 * 非 Linux 平台无 /proc → 返回 null（降级为纯存活探测，语义与 Hermes
 * "no baseline" 一致：无法证伪 PID 复用，按仍属我们处理，绝不向陌生 PID 发信号
 * 的 fail-safe 由 kill 路径的存活+tick 双校验保证）。
 */
export function readHostStartTime(pid: number): number | null {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = raw.lastIndexOf(")");
    if (closeParen < 0) return null;
    const tokens = raw.slice(closeParen + 1).trim().split(/\s+/);
    // tokens[0] = state（第 3 列）；start_time 是第 22 列 → 偏移 22 - 3 = 19
    const value = Number(tokens[19]);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null; // 进程刚好退出 / 无权限 → 无基准，调用方按「不可证伪」处理
  }
}

// ── command 脱敏 ──────────────────────────────────────────────────────────

/** 凭证类键名（--key value / key=value / key: value 的键侧匹配） */
const CREDENTIAL_KEY_RE =
  /(passw?or?d|pwd|secret|token|api[_-]?key|access[_-]?key|auth|credential|cookie)\b/i;

/**
 * 把命令字符串里的内联凭据替换为 ***（对标 Hermes redact_sensitive_text 的
 * 最小实现：recovery 只展示 command、从不重跑，脱敏对恢复语义无损）。
 *
 * 覆盖三类形态：
 *   1. `--token xxx` / `-k xxx`（其后紧跟的单个参数值）
 *   2. `KEY=value` / `KEY value` 形式的环境变量赋值（键名匹配即掩码）
 *   3. `Bearer <token>`
 * 不匹配的命令原样返回（幂等：*** 再脱敏还是 ***）。
 */
export function redactCommand(command: string): string {
  let out = command;
  // 1. Bearer 之后到空白
  out = out.replace(/\bBearer\s+\S+/gi, "Bearer ***");
  // 2. --key value / -k value（键名命中凭证词）：掩码紧随其后的第一个非 - 开头的参数
  out = out.replace(
    /(--?[a-zA-Z][\w.-]*)\s+(?!--)(\S+)/g,
    (whole, key: string, value: string) =>
      CREDENTIAL_KEY_RE.test(key) ? `${key} ***` : whole,
  );
  // 3. KEY=VALUE / KEY VALUE 环境变量形态（KEY 为纯字母下划线且含凭证词）
  out = out.replace(
    /\b([A-Za-z_][\w]*[A-Z_][\w]*)=(\S+)/g,
    (whole, key: string, _v: string) =>
      CREDENTIAL_KEY_RE.test(key) ? `${key}=***` : whole,
  );
  return out;
}

// ── checkpoint 文件存储 ───────────────────────────────────────────────────

const CHECKPOINT_FILE = "processes-checkpoint.json";
/** 锁等待上限：写方只有一个（本服务进程），抢不到说明另有实例在写 → 本次放弃 */
const LOCK_TIMEOUT_MS = 3000;

/**
 * checkpoint 文件存取。调用方（ProcessRegistry）负责序列化内容；
 * 本类只管「原子写 + 跨进程锁 + 容错读」。
 *
 * 全部操作 best-effort：checkpoint 是崩溃恢复的保险，任何失败都不允许
 * 影响前台命令路径（Hermes 同语义：_write_checkpoint 全程 try/except）。
 */
export class ProcessCheckpointStore {
  /** 目录内维护文件；锁落在同目录（lockDir 即 checkpoint 目录） */
  private readonly checkpointPath: string;

  constructor(private readonly dir: string) {
    this.checkpointPath = path.join(dir, CHECKPOINT_FILE);
  }

  /** checkpoint 文件路径（诊断/测试用） */
  get path(): string {
    return this.checkpointPath;
  }

  /** 原子写入（CrossProcessLock 兜多实例写写竞态）。失败仅告警，不上抛。 */
  async save(serialize: () => string): Promise<void> {
    try {
      const lock = new CrossProcessLock(this.dir, CHECKPOINT_FILE);
      await lock.acquire(LOCK_TIMEOUT_MS);
      try {
        atomicWriteFileSync(this.checkpointPath, serialize());
      } finally {
        lock.release();
      }
    } catch (err) {
      // best-effort：锁超时 / 写盘失败都只记日志，不中断命令路径
      process.stderr.write(
        `[ProcessCheckpoint] checkpoint write failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  /** 读取原始 JSON 字符串；不存在 / 损坏 → null（调用方按「无 checkpoint」处理）。 */
  load(): string | null {
    try {
      const raw = fs.readFileSync(this.checkpointPath, "utf8");
      JSON.parse(raw); // 形状校验（损坏文件等同不存在，避免恢复侧拿到半截 JSON）
      return raw;
    } catch {
      return null;
    }
  }

  /** 删除 checkpoint（正常关停、全部进程已清理后调用；失败忽略）。 */
  clear(): void {
    try {
      fs.rmSync(this.checkpointPath, { force: true });
    } catch {
      /* best-effort */
    }
  }
}
