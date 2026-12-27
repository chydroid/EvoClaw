import { describe, expect, it } from "vitest";
import { ConfigSaveGate, configSaveGate } from "./save-gate";

describe("ConfigSaveGate（R45：多文件配置保存栅栏）", () => {
  it("临界区内同步执行并返回结果", () => {
    const gate = new ConfigSaveGate();
    expect(gate.runExclusive(() => 42)).toBe(42);
    expect(gate.active).toBe(false);
  });

  it("异常后释放栅栏，不污染后续读写", () => {
    const gate = new ConfigSaveGate();
    expect(() => gate.runExclusive(() => { throw new Error("disk full"); })).toThrow("disk full");
    expect(gate.active).toBe(false);
    expect(gate.runExclusive(() => "ok")).toBe("ok");
  });

  it("重入调用 fail-closed（抛错而非静默观察半保存态）", () => {
    const gate = new ConfigSaveGate();
    expect(() => gate.runExclusive(() => gate.runExclusive(() => "nested"))).toThrow(/重入/);
    expect(gate.active).toBe(false);
  });

  it("进程级单实例供所有配置读写入口共享", () => {
    expect(configSaveGate).toBeInstanceOf(ConfigSaveGate);
  });
});
