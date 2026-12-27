/**
 * ConfigSaveGate — 串行化多文件配置保存与读取（对标 hermes `web_routers/save_gate.py`）。
 *
 * 背景：`.env` 凭据与 `data/config/*.json` 里的 `${VAR}` 引用是两次独立的
 * atomicWriteFileSync；若读取落在两次写之间，会看到「引用已是新值、密钥还是旧值」
 * 的半保存态（hermes 同款问题：工具的两个键、模型端点与密钥）。
 *
 * 语义：一次性互斥栅栏（等价于同一把同步锁），保证一个多文件保存（.env + JSON）
 * 的全部写操作对读端不可交错；读只读内存缓存或单个文件，不跨多个文件，故共享读锁
 * 不是为了并发读吞吐，而是为了在单线程事件循环里表达「临界区」边界。
 *
 * JS 单线程 + 同步回调 = 临界区天然不可交错：只需保证所有读/写入口都经过 runExclusive，
 * 不存在 async 间隙即可。与 hermes 的 RW 栅栏不同，这里不需要条件变量：同步函数
 * 一旦进入就不会被另一同步函数打断，等待只可能发生在重入（直接抛错 fail-closed）。
 */
export class ConfigSaveGate {
  private inCritical = false;

  /** 同步执行临界区；重入直接抛错（fail-closed，避免半保存态被重入观察）。 */
  runExclusive<T>(fn: () => T): T {
    if (this.inCritical) {
      throw new Error("[ConfigSaveGate] 检测到重入调用；多文件保存临界区不可嵌套");
    }
    this.inCritical = true;
    try {
      return fn();
    } finally {
      this.inCritical = false;
    }
  }

  get active(): boolean {
    return this.inCritical;
  }
}

/** 进程级单实例，与 protocol-adapter 的 .env / JSON 配置读写共享。 */
export const configSaveGate = new ConfigSaveGate();
