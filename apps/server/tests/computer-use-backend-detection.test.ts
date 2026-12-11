// computer-use-backend-detection.test.ts — 桌面后端可用性探测回归
//
// 历史缺陷：
//   1) robotjs 用 globalThis.require 探测 —— Node 的 require 是模块作用域变量，
//      globalThis.require 恒为 undefined，装了 robotjs 也检测不到。
//   2) nut-js 的 isAvailable() 首次调用恒 false，注释说"调用方应预热"但无人预热，
//      即使装了包也永远不会注册。
// 本文件通过 mock node:module 的 createRequire，模拟"模块已安装"，验证探测生效。

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ── mock node:module.createRequire ──

const hoisted = vi.hoisted(() => ({
  resolveCalls: [] as string[],
  requireCalls: [] as string[],
  availableModules: new Set<string>(),
}));

vi.mock("node:module", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:module")>();
  return {
    ...original,
    createRequire: () => {
      const fakeRequire = ((id: string) => {
        hoisted.requireCalls.push(id);
        if (!hoisted.availableModules.has(id)) {
          const err = new Error(`Cannot find module '${id}'`);
          (err as NodeJS.ErrnoException).code = "MODULE_NOT_FOUND";
          throw err;
        }
        return {};
      }) as NodeRequire;
      fakeRequire.resolve = (id: string) => {
        hoisted.resolveCalls.push(id);
        if (!hoisted.availableModules.has(id)) {
          const err = new Error(`Cannot find module '${id}'`);
          (err as NodeJS.ErrnoException).code = "MODULE_NOT_FOUND";
          throw err;
        }
        return `/mock/node_modules/${id}/index.js`;
      };
      return fakeRequire;
    },
  };
});

import { RobotJsComputerBackend } from "../src/tools/computer-use/robotjs-backend";
import { NutJsComputerBackend } from "../src/tools/computer-use/nut-js-backend";

beforeEach(() => {
  hoisted.resolveCalls.length = 0;
  hoisted.requireCalls.length = 0;
  hoisted.availableModules.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("RobotJsComputerBackend.isAvailable", () => {
  it("robotjs 已安装时返回 true（不再依赖 globalThis.require）", () => {
    hoisted.availableModules.add("robotjs");
    const backend = new RobotJsComputerBackend();
    expect(backend.isAvailable()).toBe(true);
    expect(hoisted.requireCalls).toContain("robotjs");
  });

  it("robotjs 未安装时返回 false 且不抛异常", () => {
    const backend = new RobotJsComputerBackend();
    expect(backend.isAvailable()).toBe(false);
  });
});

describe("NutJsComputerBackend.isAvailable", () => {
  it("@nut-tree-fork/nut-js 已安装时返回 true（不再恒 false）", () => {
    hoisted.availableModules.add("@nut-tree-fork/nut-js");
    const backend = new NutJsComputerBackend();
    expect(backend.isAvailable()).toBe(true);
    expect(hoisted.resolveCalls).toContain("@nut-tree-fork/nut-js");
  });

  it("仅备选包 nut.js 已安装时返回 true", () => {
    hoisted.availableModules.add("nut.js");
    const backend = new NutJsComputerBackend();
    expect(backend.isAvailable()).toBe(true);
    expect(hoisted.resolveCalls).toEqual(["@nut-tree-fork/nut-js", "nut.js"]);
  });

  it("两包都未安装时返回 false 且不抛异常", () => {
    const backend = new NutJsComputerBackend();
    expect(backend.isAvailable()).toBe(false);
  });
});
