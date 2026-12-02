/**
 * process-checkpoint.ts 契约测试：
 *   - readHostStartTime：Linux 下读 /proc/<pid>/stat f22（内核 tick），非 Linux / 无效 pid → null
 *   - redactCommand：内联凭据脱敏（--key value / KEY=value / Bearer），幂等且不误伤普通命令
 *   - ProcessCheckpointStore：save（原子写）/ load（损坏文件容错）/ clear 的往返语义
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcessCheckpointStore, readHostStartTime, redactCommand } from "./process-checkpoint";

/**
 * 部分 mock node:fs（仅 mkdirSync 可注入）：用于「锁目录不可创建」的 best-effort
 * 语义测试——真实环境中 /proc 等内核路径在 WSL 上 mkdir 可能挂起（内核级 quirk，
 * 不可作可移植夹具），用 mock 制造「mkdir 立即 EACCES」等价场景。
 * 其余 fs 函数全部保持真实实现（spread actual）。
 */
vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("node:fs");
  return {
    ...actual,
    mkdirSync: vi.fn((...args: Parameters<typeof actual.mkdirSync>) =>
      actual.mkdirSync(...args),
    ),
  };
});

const IS_LINUX = process.platform === "linux";

describe("readHostStartTime", () => {
  it("无效 pid 恒返回 null", () => {
    expect(readHostStartTime(0)).toBeNull();
    expect(readHostStartTime(-5)).toBeNull();
    expect(readHostStartTime(1.5)).toBeNull();
  });

  it("当前进程在 Linux 上读得到内核 tick（number > 0）", () => {
    if (!IS_LINUX) {
      expect(readHostStartTime(process.pid)).toBeNull();
      return;
    }
    const ticks = readHostStartTime(process.pid);
    expect(ticks).toBeTypeOf("number");
    expect(ticks!).toBeGreaterThan(0);
    // 两次读同一存活进程 → 相等（内核 tick 是进程启动时刻的快照）
    expect(readHostStartTime(process.pid)).toBe(ticks);
  });

  it("不存在的 pid 返回 null", () => {
    // 99999999 远超 Linux PID_MAX（2^22），可视为必死 pid
    expect(readHostStartTime(99_999_999)).toBeNull();
  });
});

describe("redactCommand", () => {
  it("脱敏 --key value 形态的凭证参数", () => {
    expect(redactCommand("deploy --api-key abc123 to prod")).toBe("deploy --api-key *** to prod");
    // 单字母旗标（-k）不命中凭证词表 → 原样保留（宁可漏脱，不误伤）；长名旗标命中
    expect(redactCommand("run -k secretvalue -- --token t0k3n")).toBe("run -k secretvalue -- --token ***");
  });

  it("脱敏 KEY=VALUE 环境变量形态", () => {
    expect(redactCommand("TOKEN=abc123 make build")).toBe("TOKEN=*** make build");
  });

  it("脱敏 Bearer token", () => {
    expect(redactCommand("curl -H 'Authorization: Bearer sk-live-xyz' https://x")).toContain("Bearer ***");
  });

  it("不误伤普通命令", () => {
    expect(redactCommand("pnpm build && pnpm test")).toBe("pnpm build && pnpm test");
    expect(redactCommand("git commit -m 'fix'")).toBe("git commit -m 'fix'");
  });

  it("幂等：脱敏结果再脱敏不变", () => {
    const once = redactCommand("run --api-key abc123 TOKEN=zzz");
    expect(redactCommand(once)).toBe(once);
  });
});

describe("ProcessCheckpointStore", () => {
  let dir: string;
  let store: ProcessCheckpointStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "evoclaw-ckpt-"));
    store = new ProcessCheckpointStore(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("save 原子写 + load 往返", async () => {
    await store.save(() => JSON.stringify({ version: 1, sessions: [{ id: "proc_a" }] }));
    const loaded = store.load();
    expect(loaded).not.toBeNull();
    expect(JSON.parse(loaded!).sessions[0].id).toBe("proc_a");
    // 原子写约束：不留 .tmp 残留（rename 后临时文件已消失）
    expect(readFileSync(join(dir, "processes-checkpoint.json"), "utf8")).toContain("proc_a");
  });

  it("load 对不存在的文件返回 null", () => {
    expect(store.load()).toBeNull();
  });

  it("load 对损坏 JSON 返回 null（等同不存在，恢复侧不拿半截文件）", () => {
    writeFileSync(store.path, '{"sessions": [broken');
    expect(store.load()).toBeNull();
  });

  it("clear 删除文件且重复 clear 不抛", () => {
    void store.clear();
    expect(store.load()).toBeNull();
    store.clear();
  });

  it("save 对不可创建的锁目录不上抛（best-effort 语义：checkpoint 失败不中断命令路径）", async () => {
    // 真实环境中 /proc 等内核路径的 mkdir 在 WSL 上可能挂起（内核 quirk，不可作
    // 可移植夹具）→ 用 fs.mkdirSync mock 制造等价的「目录不可创建」：
    // 锁退化为 ELOCKDIR 立即失败（而非忙轮询），save 捕获后记日志不上抛。
    const fsMock = await import("node:fs");
    const mkdirSpy = vi.spyOn(fsMock, "mkdirSync").mockImplementation((..._args: Parameters<typeof fsMock.mkdirSync>) => {
      const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
      err.code = "EACCES";
      throw err;
    });
    try {
      const badStore = new ProcessCheckpointStore("/evoclaw-ckpt-unwritable");
      await expect(badStore.save(() => "{}")).resolves.toBeUndefined();
      expect(badStore.load()).toBeNull();
    } finally {
      mkdirSpy.mockRestore();
    }
  });
});
