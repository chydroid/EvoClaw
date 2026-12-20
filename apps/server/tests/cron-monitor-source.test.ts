/**
 * R20A monitor 源执行器测试：
 *  - monitorScript：黑名单拦截（危险命令单点真相同表）
 *  - monitorUrl：SSRF 服务未注册 fail-closed（拒绝执行）
 *  - script 优先于 url（双源声明时）
 */
import { describe, it, expect } from "vitest";
import { ServiceRegistry } from "@evoclaw/core";
import { runMonitorSource } from "../src/tools/cron-monitor-source";

describe("cron-monitor-source：runMonitorSource", () => {
  it("monitorScript 命中黑名单 → ok=false（与 shell handler 同一张表）", async () => {
    const reg = new ServiceRegistry();
    const out = await runMonitorSource("t1", { monitorScript: "cat x && rm -rf /" }, reg);
    expect(out.ok).toBe(false);
    expect(out.error).toContain("blocked by safety filter");
  });

  it("monitorScript 退出 0 但 stderr 有诊断 → ok=true（2026-12-20 审计：不得永久失败）", async () => {
    const reg = new ServiceRegistry();
    // 实测 echo warn >&2 时 Node err=null、stderr="warn\n"；旧实现据此判 ok:false，
    // 导致任何带 warning 的 monitor 源每 tick 失败、hash 永不更新。
    const out = await runMonitorSource("t7", { monitorScript: "echo warn >&2; printf 'v=1'" }, reg);
    expect(out.ok).toBe(true);
    expect(out.output).toBe("v=1");
  });

  it("monitorScript 非零退出即使 stdout 有内容 → ok=false", async () => {
    const reg = new ServiceRegistry();
    const out = await runMonitorSource("t8", { monitorScript: "printf 'v=1'; exit 3" }, reg);
    expect(out.ok).toBe(false);
    expect(out.error).toContain("monitorScript failed");
  });

  it("monitorUrl：ssrfProtection 未注册 → fail-closed 拒绝", async () => {
    const reg = new ServiceRegistry();
    const out = await runMonitorSource("t2", { monitorUrl: "http://127.0.0.1:9/x" }, reg);
    expect(out.ok).toBe(false);
    expect(out.error).toContain("fail-closed");
  });

  it("无源声明 → ok=false（调用方 hasMonitorSource 已先筛，这里防御性兜底）", async () => {
    const reg = new ServiceRegistry();
    const out = await runMonitorSource("t3", {}, reg);
    expect(out.ok).toBe(false);
    expect(out.error).toContain("no monitor source declared");
  });

  it("双源声明：script 优先（hermes 同序），url 不跑", async () => {
    const reg = new ServiceRegistry();
    // script 命中黑名单 → 直接拒绝（证明 url 路径未被走到——若走到会报 fail-closed）
    const out = await runMonitorSource("t4", { monitorScript: "rm -rf /", monitorUrl: "http://x" }, reg);
    expect(out.error).toContain("blocked by safety filter");
  });

  it("monitorUrl 非法 scheme（file://）→ 拒绝", async () => {
    const reg = new ServiceRegistry();
    const out = await runMonitorSource("t5", { monitorUrl: "file:///etc/passwd" }, reg);
    expect(out.ok).toBe(false);
    expect(out.error).toContain("http/https");
  });

  it("合法 URL 但 ssrf 未注册：不产生网络请求即拒（fail-closed 先于 fetch）", async () => {
    const reg = new ServiceRegistry();
    const out = await runMonitorSource("t6", { monitorUrl: "https://example.invalid/x" }, reg);
    expect(out.ok).toBe(false);
    expect(out.error).toContain("fail-closed");
  });
});
