// computer-use.test.ts — R30 跨平台诊断与共享安全判定测试
import { describe, it, expect, afterEach } from "vitest";
import {
  computerUseDoctor, detectDisplayKind, detectPlatformKind, detectWsl,
  resetPosixShellCache, resolvePosixShell, validateKeySequence,
  BLOCKED_COMBOS, toX11Keysym,
} from "./computer-use";

describe("computerUseDoctor 平台诊断矩阵", () => {
  const linuxDeps = {
    platform: "linux" as NodeJS.Platform,
    commandExists: (cmd: string) => ["xdotool", "scrot", "wmctrl"].includes(cmd),
    detectWsl: () => false,
    detectDisplayKind: () => "x11" as const,
  };

  it("Linux X11 依赖齐全 → ready", () => {
    const report = computerUseDoctor("native", linuxDeps);
    expect(report.ready).toBe(true);
    expect(report.platform).toBe("linux");
    expect(report.display).toBe("x11");
    expect(report.checks.map((c) => c.id)).toContain("xdotool");
  });

  it("Linux 缺 scrot → 不 ready 且提示可操作", () => {
    const report = computerUseDoctor("native", {
      ...linuxDeps,
      commandExists: (cmd) => cmd !== "scrot",
    });
    expect(report.ready).toBe(false);
    expect(report.hints.join("\n")).toContain("scrot");
  });

  it("WSL + Wayland 无 XWayland → 不 ready 并给出提示", () => {
    const report = computerUseDoctor("native", {
      ...linuxDeps,
      detectWsl: () => true,
      detectDisplayKind: () => "wayland",
      hasX11Display: () => false,
    });
    expect(report.ready).toBe(false);
    expect(report.hints.join("\n")).toContain("WSL");
    expect(report.hints.join("\n")).toContain("Wayland");
  });

  it("Wayland 但存在 XWayland（DISPLAY 已设置）→ ready", () => {
    const report = computerUseDoctor("native", {
      ...linuxDeps,
      detectDisplayKind: () => "wayland",
      hasX11Display: () => true,
    });
    expect(report.ready).toBe(true);
  });

  it("macOS 缺 cliclick → 不 ready，但提示截图仍可用", () => {
    const report = computerUseDoctor("native", {
      platform: "darwin",
      commandExists: (cmd) => cmd === "screencapture",
    });
    expect(report.ready).toBe(false);
    expect(report.hints.join("\n")).toContain("brew install cliclick");
  });

  it("Windows 无 powershell → 不 ready", () => {
    const report = computerUseDoctor("native", {
      platform: "win32",
      commandExists: () => false,
    });
    expect(report.ready).toBe(false);
    expect(report.hints.join("\n")).toContain("powershell.exe");
  });

  it("无后端名时 ready 恒为 false", () => {
    expect(computerUseDoctor("", linuxDeps).ready).toBe(false);
  });
});

describe("平台归一辅助", () => {
  it("detectPlatformKind 覆盖三平台与 unsupported", () => {
    expect(detectPlatformKind("win32")).toBe("windows");
    expect(detectPlatformKind("darwin")).toBe("macos");
    expect(detectPlatformKind("linux")).toBe("linux");
    expect(detectPlatformKind("freebsd")).toBe("unsupported");
  });

  it("detectWsl 读环境变量", () => {
    expect(detectWsl({ WSL_DISTRO_NAME: "Ubuntu" })).toBe(true);
    // 内核探测可注入：本机跑在 WSL 内核上，不能依赖真实 uname 输出做断言
    expect(detectWsl({}, { readKernelRelease: () => "5.15.0-generic" })).toBe(false);
    expect(detectWsl({}, { readKernelRelease: () => "5.15.153.1-microsoft-standard-WSL2" })).toBe(true);
  });

  it("detectDisplayKind 优先 Wayland", () => {
    expect(detectDisplayKind({ WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" })).toBe("wayland");
    expect(detectDisplayKind({ DISPLAY: ":0" })).toBe("x11");
    expect(detectDisplayKind({})).toBe("unknown");
  });
});

describe("resolvePosixShell 多平台回退", () => {
  afterEach(() => resetPosixShellCache());

  it("有 /bin/bash 时保留 PIPESTATUS", () => {
    const shell = resolvePosixShell({ existsSync: () => true });
    expect(shell).toEqual({ shell: "/bin/bash", pipestatus: true });
  });

  it("无 /bin/bash 时回退 /bin/sh 且关闭 PIPESTATUS", () => {
    const shell = resolvePosixShell({ existsSync: () => false });
    expect(shell).toEqual({ shell: "/bin/sh", pipestatus: false });
  });

  it("探测结果缓存", () => {
    let probes = 0;
    const deps = { existsSync: () => { probes++; return false; } };
    const first = resolvePosixShell(deps);
    const second = resolvePosixShell(deps);
    expect(second).toBe(first);
    expect(probes).toBe(1);
  });
});

describe("validateKeySequence 共享判定", () => {
  it("拒绝空按键与非法键", () => {
    expect(validateKeySequence([]).ok).toBe(false);
    expect(validateKeySequence(["f24"]).ok).toBe(false);
  });

  it("拒绝危险组合（归一化排序后匹配）", () => {
    expect(validateKeySequence(["alt", "f4"]).ok).toBe(false);
    expect(validateKeySequence(["CTRL", "ALT", "DELETE"]).ok).toBe(false);
  });
});

// ── R31：按键别名绕过 / 黑名单死条目 / X11 keysym 映射 ──
describe("R31 按键护栏与跨平台键名", () => {
  it("别名形式仍然命中危险组合黑名单（control/command/meta/option）", () => {
    expect(validateKeySequence(["control", "alt", "delete"]).ok).toBe(false);
    expect(validateKeySequence(["command", "option", "esc"]).ok).toBe(false);
    expect(validateKeySequence(["cmd", "alt", "esc"]).ok).toBe(false); // R30 死条目
    expect(validateKeySequence(["alt", "ctrl", "del"]).ok).toBe(false);
    expect(validateKeySequence(["meta", "l"]).ok).toBe(false);
  });

  it("黑名单每条都能被自身书写顺序命中（无死条目）", () => {
    // BLOCKED_COMBOS 经 normalizeCombo 构建，逐条反喂自身必须被拒。
    for (const combo of BLOCKED_COMBOS) {
      expect(validateKeySequence(combo.split("+")).ok, `combo ${combo} 应被拒绝`).toBe(false);
    }
  });

  it("非危险组合仍放行", () => {
    expect(validateKeySequence(["ctrl", "c"]).ok).toBe(true);
    expect(validateKeySequence(["alt", "tab"]).ok).toBe(true);
  });

  it("xdotool 短别名映射到有效 X11 keysym", () => {
    expect(toX11Keysym("esc")).toBe("Escape");
    expect(toX11Keysym("ENTER")).toBe("Return");
    expect(toX11Keysym("del")).toBe("Delete");
    expect(toX11Keysym("pageup")).toBe("Prior");
    expect(toX11Keysym("pagedown")).toBe("Next");
    expect(toX11Keysym(",")).toBe("comma");
    expect(toX11Keysym("'")).toBe("apostrophe");
    expect(toX11Keysym("a")).toBe("a");
    expect(toX11Keysym("f5")).toBe("f5");
  });
});
