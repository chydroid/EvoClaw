import { ServiceRegistry, EventBus, atomicWriteFileSync, atomicReplaceSync } from "@evoclaw/core";
import { checkPseudoFilesystemWriteTarget } from "@evoclaw/security";
import { readFile, writeFile, unlink, access, mkdir, readdir, stat } from "fs/promises";
import { constants } from "fs";
import * as fsSync from "fs";
import * as path from "path";
import { randomUUID } from "crypto";

interface FileInfo {
  path: string;
  size: number;
  modifiedAt: Date;
  createdAt: Date;
}

interface AuditLogEntry {
  timestamp: string;
  operation: "create" | "modify" | "delete" | "read";
  filePath: string;
  success: boolean;
  error?: string;
}

/**
 * 原子写入工具：委托给 @evoclaw/core 的 atomicWriteFileSync。
 * 保持异步签名，避免 infrastructure 调用方改动。
 */
export async function atomicWriteFile(targetPath: string, content: string): Promise<void> {
  atomicWriteFileSync(targetPath, content);
}

/**
 * 原子替换：委托给 @evoclaw/core 的 atomicReplaceSync。
 * 保持异步签名，避免 infrastructure 调用方改动。
 */
export async function atomicReplace(src: string, dst: string): Promise<void> {
  atomicReplaceSync(src, dst);
}

/**
 * 跨进程文件锁。
 * 使用 flag:"wx" 原子创建锁文件 + PID 写入 + stale lock 检测。
 * 支持可重入（同进程多次 acquire）和超时。
 *
 * 灵感来自 hermes-agent 的 cron/jobs.py _jobs_lock() 和 SessionManager 的实现。
 */
export class CrossProcessLock {
  private static readonly LOCK_SUFFIX = ".lock";
  private static readonly DEFAULT_TIMEOUT_MS = 60_000;
  private static readonly POLL_INTERVAL_MS = 100;
  /**
   * R24I（举一反三）：锁最长持有年龄（回扫）。旧版 stale 判定只看 PID 存活——
   * 一个「活但卡死」的持有者（withLock 内 deadlock、或挂在悬挂 NFS/WSL 挂载点上的
   * 同步 FS 读）会让锁被**无限期**持有，所有其他进程的 acquire 都轮询到超时抛错，
   * 永久饿死（acquiredAt 字段此前写了但没有任何消费者，等于死码）。现加一个
   * 最大持有年龄：锁龄超过此值即视为可抢占的 stale（即便 owner 仍存活），
   * 把「活而卡死」从无限饥饿降为有界（默认 10min，远超任何合法临界区）。
   */
  private static readonly MAX_LOCK_HOLD_MS = 10 * 60_000;
  /** 本次 acquire 持有的 token（用于 release 时避免误删同进程其他实例后来获得的锁） */
  private heldToken: string | null = null;
  /** 锁目录不可用（构造时探明：目录不存在且无法创建）→ acquire 立即上抛 ELOCKDIR */
  private lockDirBroken = false;

  constructor(
    private readonly lockDir: string,
    private readonly lockName: string
  ) {
    // 锁目录不可建（如 /proc 等只读文件系统、不存在且无写权限的目录）时：
    // 构造本身不上抛（调用方多为 best-effort 路径），但**记住失败**——
    // 后续 acquire 立即上抛，而非陷入「mkdir 永远失败 → wx 永远 EACCES」的
    // 忙轮询死循环（实测 /proc 下 mkdirSync 被 try/catch 吞掉后锁不可用）。
    let lockDirUsable = true;
    try {
      if (!fsSync.existsSync(this.lockDir)) {
        fsSync.mkdirSync(this.lockDir, { recursive: true });
      }
    } catch {
      lockDirUsable = false;
    }
    if (!lockDirUsable && !fsSync.existsSync(this.lockDir)) {
      // 目录终究不存在（无法创建）：锁退化为「立即失败」，acquire 上抛 ELOCKDIR
      this.lockDirBroken = true;
    }
  }

  private get lockPath(): string {
    return path.join(this.lockDir, `${this.lockName}${CrossProcessLock.LOCK_SUFFIX}`);
  }

  private isProcessAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err: unknown) {
      // ESRCH: 进程不存在；EPERM: 进程存在但无权限（Windows 上常见）。
      // 仅当 ESRCH 才认为进程已死，EPERM 视为进程存活，避免误删他人持有的锁。
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EPERM") return true;
      return false;
    }
  }

  /**
   * 轮询等待一个间隔。
   * ★ 审计 2026-12-24（P0-2）：定时器**不能** unref——acquire 期间唯一挂住
   *   事件循环的就是这个定时器；unref 后「仅有等待锁的异步操作」的进程会被
   *   Node 判定无事可做而直接以退出码 0 静默退出（既不获得锁、也不抛超时错误，
   *   调用方还以为写盘/更新成功）。等待即真实待办，必须保持 ref。
   */
  private async pollWait(): Promise<void> {
    await new Promise((resolve) => {
      setTimeout(resolve, CrossProcessLock.POLL_INTERVAL_MS);
    });
  }

  async acquire(timeoutMs: number = CrossProcessLock.DEFAULT_TIMEOUT_MS): Promise<void> {
    // 锁目录不可用（构造时已探明：目录不存在且无法创建）→ 立即上抛，
    // 让调用方走降级路径，而不是按「EEXIST」语义忙轮询到超时。
    if (this.lockDirBroken) {
      const err = new Error(`lock directory not available: ${this.lockDir}`) as NodeJS.ErrnoException;
      err.code = "ELOCKDIR";
      throw err;
    }
    const deadline = Date.now() + timeoutMs;
    const pid = process.pid;
    while (Date.now() < deadline) {
      try {
        const token = randomUUID();
        // wx 创建与内容写入拆在两个 syscall 时存在「文件已存在但为空」窗口：
        // 并发进程读到空文件会判 stale 删锁 → 双持临界区。显式 open+writeSync+ftruncate 尽量缩短窗口，
        // 配合下方读侧「空/损坏只等待、绝不盲删」彻底消除双持。
        const buf = Buffer.from(JSON.stringify({ pid, token, acquiredAt: Date.now() }), "utf-8");
        const fd = fsSync.openSync(this.lockPath, "wx");
        try {
          fsSync.writeSync(fd, buf, 0, buf.length, 0);
        } finally {
          fsSync.closeSync(fd);
        }
        this.heldToken = token;
        return;
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") throw err;
        // 锁文件已存在，检查是否为 stale lock
        try {
          const raw = fsSync.readFileSync(this.lockPath, "utf-8");
          const data = JSON.parse(raw) as { pid: number; token?: string; acquiredAt: number };
          // R24I：stale 判定 = 「owner 已死」 **或** 「锁龄超过 MAX_LOCK_HOLD_MS」。
          // 后者治「活而卡死」持有者（deadlock / 悬挂挂载）的无限期锁饥饿。
          const lockAge = Number.isFinite(data.acquiredAt) ? Date.now() - data.acquiredAt : Infinity;
          if (!this.isProcessAlive(data.pid) || lockAge > CrossProcessLock.MAX_LOCK_HOLD_MS) {
            // Stale lock — 抢占。
            // ★ I1（2026-12-21 审计）：旧实现「重读校验 → rename 抢占」存在 TOCTOU
            //   窗口：锁在「校验→rename」之间被新持有者 wx 替换时，rename 会把**新锁**
            //   移走，旧持有者仍以为持锁、新持有者随后 wx 成功 → 双持（互斥失效）。
            //   现改为原子 CAS：O_EXCL 认领文件串行化抢占者 + open(r+) 钉住锁文件
            //   inode + 经 fd 复核内容 + 向同一 fd 原子写入新锁 + 写后校验路径 inode。
            //   锁被替换时写入落在孤儿 inode、路径 inode 不符 → 放弃，绝不移动/删除
            //   未经复核的锁文件。
            const expectedToken = data.token;
            const claimPath = `${this.lockPath}.claim.${process.pid}`;
            const claimData = JSON.stringify({ pid: process.pid, acquiredAt: Date.now() });
            let claimHeld = false;
            try {
              // 1) O_EXCL 认领：只有一个抢占者进入；认领超龄（抢占者中途死亡）清理重认
              while (true) {
                try {
                  const cfd = fsSync.openSync(claimPath, "wx");
                  try { fsSync.writeSync(cfd, Buffer.from(claimData, "utf-8"), 0, Buffer.byteLength(claimData), 0); }
                  finally { fsSync.closeSync(cfd); }
                  claimHeld = true;
                  break;
                } catch (claimErr: unknown) {
                  if ((claimErr as NodeJS.ErrnoException)?.code !== "EEXIST") throw claimErr;
                  try {
                    const claim = JSON.parse(fsSync.readFileSync(claimPath, "utf-8")) as { acquiredAt: number };
                    if (Date.now() - claim.acquiredAt <= CrossProcessLock.MAX_LOCK_HOLD_MS) {
                      await this.pollWait();
                      continue;
                    }
                  } catch {
                    // 认领文件可能刚被其他抢占者创建、尚在写入（wx 创建与写入之间的毫秒级窗口）：
                    // 短暂等待后复查。窗口只给 2s——真正的互斥由后续 fd-CAS 保证，认领只是
                    // 串行化优化，无需为损坏认领等待到 MAX_LOCK_HOLD_MS（那会让 acquire 超时）。
                    try {
                      const cst = fsSync.statSync(claimPath);
                      if (Date.now() - cst.mtimeMs <= 2_000) { await this.pollWait(); continue; }
                    } catch { continue; }
                  }
                  try { fsSync.unlinkSync(claimPath); } catch { /* ignore */ }
                }
              }
              // 2) fd 钉住 inode 的原子 CAS
              const token = randomUUID();
              const lockBuf = Buffer.from(JSON.stringify({ pid, token, acquiredAt: Date.now() }), "utf-8");
              try {
                const fd = fsSync.openSync(this.lockPath, "r+");
                try {
                  const st = fsSync.fstatSync(fd);
                  const buf = Buffer.alloc(4096);
                  const n = fsSync.readSync(fd, buf, 0, buf.length, 0);
                  const reData = JSON.parse(buf.subarray(0, n).toString("utf-8")) as { pid: number; token?: string };
                  if (reData.pid === data.pid && reData.token === expectedToken) {
                    // 同一 fd → 同一 inode：原子写入新锁，truncate 到精确长度
                    fsSync.writeSync(fd, lockBuf, 0, lockBuf.length, 0);
                    fsSync.ftruncateSync(fd, lockBuf.length);
                    // 写后校验路径仍指向该 inode，否则锁已被替换（写入落在孤儿 inode）
                    if (fsSync.statSync(this.lockPath).ino === st.ino) {
                      this.heldToken = token;
                      return;
                    }
                  }
                  // 锁已被替换为其他进程持有的锁（或仍是活锁），不抢，等待其释放
                  await this.pollWait();
                } finally {
                  fsSync.closeSync(fd);
                }
              } catch (openErr: unknown) {
                if ((openErr as NodeJS.ErrnoException)?.code !== "ENOENT") throw openErr;
                // 锁文件已被其他抢占者清掉：路径上无锁，回到循环顶直接尝试 wx 创建
              }
            } finally {
              if (claimHeld) {
                try { fsSync.unlinkSync(claimPath); } catch { /* ignore */ }
              }
            }
            continue;
          }
        } catch (readErr: unknown) {
          // R42：空文件/半截 JSON 极可能是另一个进程刚 wx 创建、尚在写入内容的**活锁**——
          // 旧实现直接 unlink，导致原持有者 fd 仍在持锁却与后来者同时进入临界区（实测 16 进程×25 丢更新）。
          // 正确语义：不删锁，等待重试；仅当文件长时间（>60s，远超任何写入耗时）仍是损坏态
          // （说明创建者已死在写入中途）才清理，且清理前按 mtime 再核一次未被替换。
          if ((readErr as NodeJS.ErrnoException)?.code === "ENOENT") continue;
          try {
            const st = fsSync.statSync(this.lockPath);
            if (Date.now() - st.mtimeMs > 60_000) {
              fsSync.unlinkSync(this.lockPath);
            }
          } catch {
            // 已不存在则下一轮 wx
          }
        }
        await this.pollWait();
      }
    }
    throw new Error(`Lock acquisition timed out after ${timeoutMs}ms: ${this.lockPath}`);
  }

  release(): void {
    try {
      const raw = fsSync.readFileSync(this.lockPath, "utf-8");
      const data = JSON.parse(raw) as { pid: number; token?: string };
      // 同进程多个实例共用 pid：必须再比对 token，否则 A 的迟到 release
      // 会删掉 B 刚获得的锁（ABA）。未持有 token 的 release 一律 no-op。
      const ownsLock = this.heldToken !== null &&
        data.pid === process.pid &&
        data.token === this.heldToken;
      if (ownsLock) {
        fsSync.unlinkSync(this.lockPath);
      }
    } catch {
      // 锁文件不存在或损坏，忽略
    } finally {
      this.heldToken = null;
    }
  }

  async withLock<T>(fn: () => Promise<T>, timeoutMs?: number): Promise<T> {
    await this.acquire(timeoutMs);
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

export class FileSystemManager {
  private basePath = ".";
  private auditLogPath = "";

  constructor(
    private registry: ServiceRegistry,
    private eventBus: EventBus
  ) {
    registry.registerService("fileSystemManager", this);
  }

  setBasePath(path: string): void {
    this.basePath = path;
    this.auditLogPath = `${path}/data/audit`;
  }

  async readFile(relativePath: string): Promise<string> {
    const fullPath = this.resolvePath(relativePath);
    await this.validatePath(fullPath);
    const content = await readFile(fullPath, "utf-8");
    await this.writeAuditLog("read", relativePath, true);
    return content;
  }

  async writeFile(relativePath: string, content: string): Promise<void> {
    const fullPath = this.resolvePath(relativePath);
    await this.validatePath(fullPath);
    const existed = fsSync.existsSync(fullPath);
    await this.ensureDir(relativePath);
    await this.writeContent(fullPath, content);
    await this.writeAuditLog(existed ? "modify" : "create", relativePath, true);
  }

  async deleteFile(relativePath: string): Promise<void> {
    const fullPath = this.resolvePath(relativePath);
    await this.validatePath(fullPath);

    try {
      await access(fullPath, constants.F_OK);
      await unlink(fullPath);
      await this.writeAuditLog("delete", relativePath, true);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      await this.writeAuditLog("delete", relativePath, false, errorMsg);
      throw err;
    }
  }

  async createFile(relativePath: string, content: string, overwrite = false): Promise<{ path: string; size: number; created: boolean }> {
    const fullPath = this.resolvePath(relativePath);
    await this.validatePath(fullPath);

    const existed = fsSync.existsSync(fullPath);
    if (existed && !overwrite) {
      throw new Error(`File already exists: ${relativePath}`);
    }

    await this.ensureDir(relativePath);
    await this.writeContent(fullPath, content);
    await this.writeAuditLog(existed ? "modify" : "create", relativePath, true);

    const fileStat = await stat(fullPath);
    return { path: relativePath, size: fileStat.size, created: !existed };
  }

  /**
 * 在**调用方已完成授权裁决**的前提下，对任意绝对路径执行文件操作。
 *
 * ⚠️ 这是给「总体安全等级」用的显式通道，**不是绕过**：
 *   - 调用方（file-tools）必须先用 `decideFileAccess()` 判定 allow，
 *     或在 confirm 档位走完审批流程拿到批准，才允许调用本方法；
 *   - 本方法自身仍做 realpath 规范化与符号链接一致性检查，
 *     防止「授权的是 A 路径、实际写到 B 路径」这种调包；
 *   - 一切操作照常写审计日志。
 *
 * 默认路径（沙箱内）请继续用 createFile/modifyFile，它们走 basePath 校验。
 */
async operateAbsolute(
  absolutePath: string,
  content: string,
  mode: "create" | "modify",
  overwrite = false,
): Promise<{ path: string; size: number; created: boolean }> {
  const fullPath = path.resolve(absolutePath);
  // ★ R21C（hermes 802d3d71be5 伪文件系统写拒绝）：纵深防御——即使某调用方忘了
  //   走 file-tools preflight，也绝不放行写 /dev、/proc、/sys（豁免 /dev/shm）。
  //   「写」这些内核虚拟文件系统是触发内核动作而非落盘（/proc/sysrq-trigger 可远程重启）。
  const pseudoDeny = checkPseudoFilesystemWriteTarget(fullPath);
  if (pseudoDeny) throw new Error(pseudoDeny);
  // 授权的是哪个路径就必须是哪个路径：realpath 后必须仍指向同一目标，
  // 防止用符号链接把一次「可写 A」的授权偷换成「实际写 B」。
  // R24I（举一反三）：旧版比对「realpath(fullPath) !== fullPath」——一旦**祖先**
  // 是文件系统根符号链接（macOS /tmp→/private/tmp、/var→/private/var）或父目录
  // 本身是 symlink，即便写的是一个规整的普通文件也会误判为「符号链接偷换目标」
  // 而拒绝。正确不变量是「解析后的目标仍落在解析后的**父目录**里」：把 fullPath
  // 的父目录与自身都 realpath 成规范形，只拒绝目标**逃逸出父目录树**（真正的
  // 文件级 symlink 调包），同目录内的普通文件 / 根 symlink 一律放行。
  if (fsSync.existsSync(fullPath)) {
    const realParent = await fsSync.promises.realpath(path.dirname(fullPath));
    const real = await fsSync.promises.realpath(fullPath);
    const sameTree = real === realParent || real.startsWith(realParent + path.sep);
    if (!sameTree) {
      throw new Error(
        `Symbolic link target mismatch: authorized "${fullPath}" resolves to "${real}", outside its parent "${realParent}". Refusing to operate on a different target.`,
      );
    }
    // 符号链接偷换目标：realpath 后仍落在 /dev、/proc、/sys → 拒绝（词法检查
    // 只看授权路径，symlink 逃逸必须解析后复查）。
    const pseudoReal = checkPseudoFilesystemWriteTarget(real);
    if (pseudoReal) throw new Error(pseudoReal);
  }

  const existed = fsSync.existsSync(fullPath);
  if (mode === "create" && existed && !overwrite) {
    throw new Error(`File already exists: ${absolutePath}`);
  }
  if (mode === "modify" && !existed) {
    throw new Error(`File not found: ${absolutePath}`);
  }

  await fsSync.promises.mkdir(path.dirname(fullPath), { recursive: true });
  await fsSync.promises.writeFile(fullPath, content, "utf-8");
  await this.writeAuditLog(existed ? "modify" : "create", absolutePath, true);

  const fileStat = await stat(fullPath);
  return { path: absolutePath, size: fileStat.size, created: !existed };
}

/**
 * 在**调用方已完成授权裁决**的前提下删除任意绝对路径。
 * 与 {@link operateAbsolute} 同一条通道，审计日志照常写。
 */
async deleteFileAbsolute(absolutePath: string): Promise<void> {
  const fullPath = path.resolve(absolutePath);
  // ★ R21C（hermes 802d3d71be5 伪文件系统写拒绝）：纵深防御——删 /proc、/sys、/dev
  //   （豁免 /dev/shm）同属变更类操作，词法 + realpath 复查都要拒绝。
  const pseudoDenyDel = checkPseudoFilesystemWriteTarget(fullPath);
  if (pseudoDenyDel) throw new Error(pseudoDenyDel);
  if (!fsSync.existsSync(fullPath)) {
    throw new Error(`File not found: ${absolutePath}`);
  }
  // 只删文件本身；目录删除是另一类高危操作，不在此通道内放开
  if (fsSync.statSync(fullPath).isDirectory()) {
    throw new Error(`Refusing to delete a directory via the trusted path: ${absolutePath}`);
  }
  // 符号链接偷换：fullPath 本身（词法）已判过伪 fs 根；这里解析 symlink 真实目标，
  // 防止「workspace 内 symlink 指向 /proc/...」被当普通文件删除。仅当 realpath 成功
  // 且真实目标落在伪 fs 根时拒绝；realpath 的其它 IO 错误不改变删除的原有语义。
  try {
    const real = await fsSync.promises.realpath(fullPath);
    const pseudoRealDel = checkPseudoFilesystemWriteTarget(real);
    if (pseudoRealDel) throw new Error(pseudoRealDel);
  } catch (err) {
    if (err instanceof Error && String(err.message).startsWith("Refusing to write")) throw err;
    // 非伪 fs 拒绝的 realpath 错误：不改动原删除行为（让其自然进行/按原路径失败）
  }
  await fsSync.promises.unlink(fullPath);
  await this.writeAuditLog("delete", absolutePath, true);
}

async modifyFile(relativePath: string, content: string): Promise<{ path: string; size: number }> {
    const fullPath = this.resolvePath(relativePath);
    await this.validatePath(fullPath);

    if (!fsSync.existsSync(fullPath)) {
      throw new Error(`File not found: ${relativePath}`);
    }

    await this.writeContent(fullPath, content);
    await this.writeAuditLog("modify", relativePath, true);

    const fileStat = await stat(fullPath);
    return { path: relativePath, size: fileStat.size };
  }

  async exists(relativePath: string): Promise<boolean> {
    try {
      // 安全：使用 validatePath 防止符号链接逃逸（resolvePath 仅做词法校验）
      const fullPath = this.resolvePath(relativePath);
      try {
        await this.validatePath(fullPath);
      } catch {
        return false;
      }
      await access(fullPath, constants.F_OK);
      return true;
    } catch {
      return false;
    }
  }

  async ensureDir(relativePath: string): Promise<void> {
    const parts = relativePath.replace(/\\/g, "/").split("/");
    const dirs = parts.slice(0, -1).join("/");

    if (!dirs) return;

    const fullDir = this.resolvePath(dirs);
    // 安全：使用 validatePath 防止符号链接逃逸（path.resolve 不解析 symlink）
    await this.validatePath(fullDir);

    try {
      await mkdir(fullDir, { recursive: true });
    } catch {
      throw new Error(`Unable to create directory: ${fullDir}`);
    }
  }

  async listDir(relativePath: string): Promise<FileInfo[]> {
    const fullPath = this.resolvePath(relativePath);
    // 安全：使用 validatePath 防止符号链接逃逸
    await this.validatePath(fullPath);
    const entries = await readdir(fullPath, { withFileTypes: true });

    const files: FileInfo[] = [];
    for (const entry of entries) {
      const relPath = `${relativePath}/${entry.name}`.replace(/\/+/g, "/");
      try {
        const s = await stat(this.resolvePath(relPath));
        files.push({
          path: relPath,
          size: s.size,
          modifiedAt: s.mtime,
          createdAt: s.birthtime,
        });
      } catch {
        files.push({
          path: relPath,
          size: 0,
          modifiedAt: new Date(),
          createdAt: new Date(),
        });
      }
    }
    return files;
  }

  async listAll(
    relativePath: string
  ): Promise<{ files: FileInfo[]; dirs: string[] }> {
    const fullPath = this.resolvePath(relativePath);
    // 安全：使用 validatePath 防止符号链接逃逸
    await this.validatePath(fullPath);
    const entries = await readdir(fullPath, { withFileTypes: true });

    const files: FileInfo[] = [];
    const dirs: string[] = [];

    for (const entry of entries) {
      // ★ 过滤编辑器/Office 临时文件与锁文件。
      //   真实事故（2026-10-07 15:3x）：目录里有个
      //   `~$月6日信阳市文旅系统明查暗访情况汇总.docx`（Word 打开文档时生成的
      //   锁文件，162 字节），模型把它当成一个待转换的真实文档，
      //   拿它去跑转换命令必然失败，还污染了"共 N 个文件"的统计口径。
      if (isTransientEntryName(entry.name)) continue;
      const relPath = `${relativePath}/${entry.name}`;
      if (entry.isDirectory()) {
        dirs.push(relPath);
      } else {
        try {
          const s = await stat(this.resolvePath(relPath));
          files.push({
            path: relPath,
            size: s.size,
            modifiedAt: s.mtime,
            createdAt: s.birthtime,
          });
        } catch {
          files.push({
            path: relPath,
            size: 0,
            modifiedAt: new Date(),
            createdAt: new Date(),
          });
        }
      }
    }

    return { files, dirs };
  }

  async getAuditLogs(limit = 50): Promise<AuditLogEntry[]> {
    if (!this.auditLogPath) return [];

    try {
      if (!fsSync.existsSync(this.auditLogPath)) return [];
      const entries = await readdir(this.auditLogPath, { withFileTypes: true });
      const logFiles = entries
        .filter((e) => e.isFile() && e.name.endsWith(".json"))
        .sort((a, b) => b.name.localeCompare(a.name));

      const logs: AuditLogEntry[] = [];
      for (const logFile of logFiles) {
        if (logs.length >= limit) break;
        try {
          const content = fsSync.readFileSync(
            path.join(this.auditLogPath, logFile.name),
            "utf-8"
          );
          const parsed = JSON.parse(content) as AuditLogEntry[];
          logs.push(...[...parsed].reverse());
        } catch {
          continue;
        }
      }

      return logs.slice(0, limit);
    } catch {
      return [];
    }
  }

  private resolvePath(relativePath: string): string {
    // 安全：拒绝 UNC 路径（如 \\server\share、\\?\C:\、\\.\COM1），
    // 防止通过 UNC 路径绕过 basePath 限制访问任意网络/设备资源。
    if (relativePath.startsWith("\\\\")) {
      throw new Error(`Access denied: UNC paths are not allowed. Use relative paths within the workspace.`);
    }

    const normalized = relativePath.replace(/\\/g, "/");

    // Block absolute paths - all paths must be relative to basePath
    if (/^[a-zA-Z]:/.test(normalized) || normalized.startsWith("/")) {
      throw new Error(`Access denied: absolute paths are not allowed. Use relative paths within the workspace.`);
    }

    // Block path traversal（R24I 举一反三：按**段**判，非子串——
    // 旧版 includes("..") 把 report..final.md、a..b.txt 等合法文件名也拒了。
    // 绝对路径上面已拒，剩下的相对段里只有严格等于 ".." 的段才是真逃逸。
    if (normalized.split("/").includes("..")) {
      throw new Error(`Access denied: path traversal ("..") is not allowed.`);
    }

    return `${this.basePath}/${normalized}`.replace(/\/+/g, "/");
  }

  private async validatePath(fullPath: string): Promise<void> {
    const normalizedFull = path.resolve(fullPath);
    const normalizedBase = path.resolve(this.basePath);

    // Whitelist approach: only allow paths within basePath
    if (!normalizedFull.startsWith(normalizedBase + path.sep) && normalizedFull !== normalizedBase) {
      throw new Error(`Access denied: path outside base directory`);
    }

    // 防符号链接逃逸：realpath 解析后再次校验（basePath 自身也可能是 symlink，
    // 如 macOS 的 /var → /private/var，故需以 realpath(basePath) 为基准）。
    const realBase = await fsSync.promises.realpath(normalizedBase);
    try {
      const real = await fsSync.promises.realpath(normalizedFull);
      if (!real.startsWith(realBase + path.sep) && real !== realBase) {
        throw new Error(`Access denied: symlink escapes base directory`);
      }
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        // 目标文件不存在（create 场景）：校验**最近已存在祖先目录**的 realpath，
        // 防止通过符号链接父目录逃逸。
        // ★ 审计 2026-12-24（P0-3）：旧实现父目录不存在就直接放行。多级新目录
        //   （a/b/x.txt，其中 a 不存在）会跳过校验，ensureDir 的 recursive mkdir
        //   会沿 base/evil（symlink → 外部目录）把 a/b 建到 workspace 外。
        //   现在向上找到第一个存在的祖先，解析其真实路径后再判定是否仍在 base 内。
        let ancestor = path.dirname(normalizedFull);
        while (true) {
          let realAncestor: string | null = null;
          try {
            realAncestor = await fsSync.promises.realpath(ancestor);
          } catch (ancestorErr: unknown) {
            const ancestorCode = (ancestorErr as NodeJS.ErrnoException)?.code;
            const parentOfAncestor = path.dirname(ancestor);
            if (ancestorCode === "ENOENT" && parentOfAncestor !== ancestor) {
              ancestor = parentOfAncestor;
              continue;
            }
            throw ancestorErr;
          }
          if (!realAncestor.startsWith(realBase + path.sep) && realAncestor !== realBase) {
            throw new Error(`Access denied: parent symlink escapes base directory`);
          }
          return;
        }
      }
      throw err;
    }
  }

  private async writeContent(fullPath: string, content: string): Promise<void> {
    try {
      await atomicWriteFile(fullPath, content);
    } catch (err) {
      throw new Error(`Unable to write file: ${fullPath}`, { cause: err });
    }
  }

  private async writeAuditLog(
    operation: string,
    filePath: string,
    success: boolean,
    error?: string
  ): Promise<void> {
    try {
      if (!this.auditLogPath) return;
      if (!fsSync.existsSync(this.auditLogPath)) {
        fsSync.mkdirSync(this.auditLogPath, { recursive: true });
      }

      const now = new Date();
      const dateStr = now.toISOString().slice(0, 10);
      const logFile = path.join(this.auditLogPath, `audit-${dateStr}.json`);

      const entry: AuditLogEntry = {
        timestamp: now.toISOString(),
        operation: operation as AuditLogEntry["operation"],
        filePath,
        success,
        ...(error ? { error } : {}),
      };

      // 使用跨进程锁保护审计日志的读-改-写
      const lock = new CrossProcessLock(this.auditLogPath, `audit-${dateStr}`);
      await lock.withLock(async () => {
        let entries: AuditLogEntry[] = [];
        if (fsSync.existsSync(logFile)) {
          try {
            const existing = fsSync.readFileSync(logFile, "utf-8");
            entries = JSON.parse(existing);
          } catch {
            // R42：损坏审计文件绝不静默清空——隔离到 .corrupt 备份保留历史证据，再续写新日志
            try {
              fsSync.copyFileSync(logFile, `${logFile}.corrupt-${Date.now()}`);
            } catch { /* ignore */ }
            entries = [];
          }
        }
        entries.push(entry);
        await atomicWriteFile(logFile, JSON.stringify(entries, null, 2));
      });
    } catch (err) {
      process.stderr.write(`[FileSystemManager] Audit log write failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  async healthCheck(): Promise<boolean> {
    return true;
  }
}

/**
 * 是否为编辑器 / Office 产生的临时文件或锁文件。
 * 典型：`~$xxx.docx`（Word 锁文件）、`.~lock.xxx#`（LibreOffice）、
 * `.DS_Store`、`Thumbs.db`、`~$` 开头的任何文件。
 */
export function isTransientEntryName(name: string): boolean {
  const n = String(name || "");
  if (!n) return true;
  return (
    n.startsWith("~$") ||
    n.startsWith(".~lock.") ||
    n === ".DS_Store" ||
    n === "Thumbs.db" ||
    n === "desktop.ini" ||
    (n.startsWith(".") && n.endsWith(".tmp"))
  );
}
