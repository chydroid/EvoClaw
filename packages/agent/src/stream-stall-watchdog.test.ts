/**
 * R43 回归：LLM 流式「无进展」看门狗（hermes ChatStreamWatchdog 同族）。
 *
 * 缺陷：EvoClaw 主循环的流只有整请求超时（默认 30 分钟），`reader.read()` 裸
 * await。provider 回 200 头后中途静默时，调用会 pending 到 30 分钟，
 * isSessionBusy 全程 true。看门狗按「相邻 chunk 间隔」判故障并 abort。
 *
 * 语义（与 hermes consume_chat_stream 一致）：
 *   - 首 token 前用放宽的 firstChunkWindow（推理模型静默 thinking 不被误杀）；
 *   - 首 token 后按 windowMs；
 *   - 终态（finish_reason）之后挂住属收尾，不 abort。
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import {
  StreamStallWatchdog,
  resolveStreamStallMs,
  resolveStreamStallConfig,
  DEFAULT_STALL_SECONDS,
  STALL_ENV,
} from "./stream-stall-watchdog";

afterEach(() => {
  vi.useRealTimers();
});

describe("resolveStreamStallMs / resolveStreamStallConfig（R43 窗口推导）", () => {
  it("默认窗口 = DEFAULT_STALL_SECONDS（env 未设）", () => {
    expect(resolveStreamStallMs(1_800_000, 0, undefined)).toBe(DEFAULT_STALL_SECONDS * 1000);
  });

  it("推理模型 floor 抬高窗口（但不覆盖 env 显式值）", () => {
    expect(resolveStreamStallMs(1_800_000, 600_000, undefined)).toBe(600_000);
    expect(resolveStreamStallMs(1_800_000, 600_000, "90")).toBe(90_000);
  });

  it("窗口不超过整请求超时（超时本会先触发）", () => {
    expect(resolveStreamStallMs(30_000, 0, undefined)).toBe(30_000);
  });

  it("env 非法 / 0 回默认；合法值按秒生效", () => {
    expect(resolveStreamStallMs(1_800_000, 0, "abc")).toBe(DEFAULT_STALL_SECONDS * 1000);
    expect(resolveStreamStallMs(1_800_000, 0, "0")).toBe(DEFAULT_STALL_SECONDS * 1000);
    expect(resolveStreamStallMs(1_800_000, 0, "45")).toBe(45_000);
  });

  it("首 token 窗口不低于推理 floor（thinking 静默不被中途窗口误杀）", () => {
    const cfg = resolveStreamStallConfig(1_800_000, 600_000, "90");
    expect(cfg.windowMs).toBe(90_000);
    expect(cfg.firstChunkWindowMs).toBe(600_000);
  });

  it("env 名与默认常量对外稳定（文档/运维依赖）", () => {
    expect(STALL_ENV).toBe("EVOCLAW_LLM_STALL_TIMEOUT_SECONDS");
    expect(DEFAULT_STALL_SECONDS).toBe(180);
  });
});

describe("StreamStallWatchdog（R43 行为）", () => {
  it("首 chunk 前静默超过 firstChunkWindow → 触发 onStall", () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    new StreamStallWatchdog({ windowMs: 1_000, firstChunkWindowMs: 5_000, onStall });
    vi.advanceTimersByTime(4_999);
    expect(onStall).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2);
    expect(onStall).toHaveBeenCalledTimes(1);
    expect(onStall.mock.calls[0][0]).toBeGreaterThanOrEqual(5_000);
  });

  it("首个 chunk 后改用 windowMs（首 token 窗口不再生效）", () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const wd = new StreamStallWatchdog({ windowMs: 1_000, firstChunkWindowMs: 5_000, onStall });
    vi.advanceTimersByTime(500);
    wd.onProgress(); // 首个 chunk 到达 → 重置为 1s
    vi.advanceTimersByTime(900);
    expect(onStall).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(onStall).toHaveBeenCalledTimes(1);
    expect(wd.progressed).toBe(true);
    expect(wd.tripped).toBe(true);
  });

  it("chunk 持续到达时永不触发（每个 chunk 顺延截止期）", () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const wd = new StreamStallWatchdog({ windowMs: 1_000, onStall });
    for (let i = 0; i < 50; i++) {
      vi.advanceTimersByTime(500);
      wd.onProgress();
    }
    expect(onStall).not.toHaveBeenCalled();
    wd.finish();
  });

  it("finish() 后永不触发（终态之后挂住属收尾）", () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const wd = new StreamStallWatchdog({ windowMs: 1_000, onStall });
    vi.advanceTimersByTime(500);
    wd.finish();
    vi.advanceTimersByTime(10_000);
    expect(onStall).not.toHaveBeenCalled();
  });

  it("触发后不再重复触发（单次 abort 语义）", () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    new StreamStallWatchdog({ windowMs: 1_000, onStall });
    vi.advanceTimersByTime(1_001);
    vi.advanceTimersByTime(10_000);
    expect(onStall).toHaveBeenCalledTimes(1);
  });
});
