/**
 * 审计 2026-12-24 P1-2：云端沙箱 executeScript 统一用 "-c"，python 无此/被当
 * 语法检查语义 → 脚本不执行。scriptInvocation 按解释器选正确标志。
 */
import { describe, it, expect } from "vitest";
import { scriptInvocation, buildSingularityExecArgs, joinApiUrl } from "./cloud-sandboxes";

describe("joinApiUrl：基地址拼接（v47 回归：尾斜杠不得拼出双斜杠）", () => {
  it("无尾斜杠原样拼接", () => {
    expect(joinApiUrl("https://api.daytona.io", "/v0/sandboxes")).toBe("https://api.daytona.io/v0/sandboxes");
  });

  it("有尾斜杠（含多个）先剥掉再拼", () => {
    expect(joinApiUrl("https://gw.local/", "/v0/sandboxes")).toBe("https://gw.local/v0/sandboxes");
    expect(joinApiUrl("https://gw.local///", "/v0/sandboxes")).toBe("https://gw.local/v0/sandboxes");
  });

  it("路径缺前导斜杠与带前导斜杠等价；空 base 只剩路径", () => {
    expect(joinApiUrl("https://gw.local", "v0/x")).toBe("https://gw.local/v0/x");
    expect(joinApiUrl("", "/v0/x")).toBe("/v0/x");
  });
});

describe("审计 2026-12-24 P1-2：云端沙箱脚本调用", () => {
  it("python/python3 使用 -c", () => {
    expect(scriptInvocation("python", "print(1)")).toEqual(["python", "-c", "print(1)"]);
    expect(scriptInvocation("python3", "print(1)")).toEqual(["python3", "-c", "print(1)"]);
    expect(scriptInvocation("/usr/bin/python3", "print(1)")).toEqual(["/usr/bin/python3", "-c", "print(1)"]);
  });

  it("node 使用 -e（-c 只查语法不执行）", () => {
    expect(scriptInvocation("node", "console.log(1)")).toEqual(["node", "-e", "console.log(1)"]);
  });
});

describe("审计 2026-12-24 P2-8：Singularity exec 参数", () => {
  it("无持久化 overlay 时不传 --writable-overlay（旧实现传不存在的 .sif → 容器拒绝启动）", () => {
    const args = buildSingularityExecArgs({ workdir: "/w", image: "img", command: ["node", "-e", "1"] });
    expect(args).not.toContain("--writable-overlay");
  });

  it("持久化 overlay 目录存在时带 --writable-overlay <dir>", () => {
    const args = buildSingularityExecArgs({ overlayDir: "/ovl", workdir: "/w", image: "img", command: ["x"] });
    const i = args.indexOf("--writable-overlay");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe("/ovl");
  });
});
