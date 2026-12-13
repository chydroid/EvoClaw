// computer-use.ts — Computer Use 跨平台诊断与共享安全判定（R30）
// 借鉴 hermes-agent/tools/computer_use/permissions.py + doctor.py：
//   "ready" 是唯一可用信号；每个检查都要给出可操作的修复提示。
// 与 hermes 的差异：EvoClaw 没有外部 cua-driver，直接探测本机命令，
//   因此不提供 can_grant（CLI 无法代用户点 TCC 授权）。

import { execFileSync } from "node:child_process";
import { existsSync as fsExistsSync } from "node:fs";

export type PlatformKind = "windows" | "macos" | "linux" | "unsupported";

export interface DiagnosticCheck {
  id: string;
  ok: boolean;
  hint?: string;
}

/**
 * 后端能力矩阵（R30，对标 hermes 的 per-capability 发现层）。
 * 放在 core 是为了让 server 工具层与 gateway REST 层共用同一份定义。
 */
export interface ComputerCapabilities {
  /** 截屏 */
  screenshot: boolean;
  /** 鼠标/键盘输入注入 */
  input: boolean;
  /** 窗口枚举 */
  windowList: boolean;
  /** 窗口聚焦 */
  windowFocus: boolean;
}

export interface ComputerUseDoctorReport {
  platform: NodeJS.Platform;
  kind: PlatformKind;
  display: "x11" | "wayland" | "unknown";
  wsl: boolean;
  ready: boolean;
  backend: string;
  checks: DiagnosticCheck[];
  hints: string[];
}

/** 平台归一：单一真相，禁止各文件再写散落的 process.platform 判断 */
export function detectPlatformKind(platform: NodeJS.Platform = process.platform): PlatformKind {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  if (platform === "linux") return "linux";
  return "unsupported";
}

/** WSL 检测：内核版本含 microsoft，或存在 WSL_DISTRO_NAME */
export function detectWsl(
  env: NodeJS.ProcessEnv = process.env,
  deps: { readKernelRelease?: () => string | null } = {},
): boolean {
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  const read = deps.readKernelRelease ?? (() => {
    try {
      return execFileSync("uname", ["-r"], { stdio: "pipe", timeout: 3000 }).toString("utf8");
    } catch {
      return null;
    }
  });
  const release = read();
  if (!release) return false;
  const lower = release.toLowerCase();
  return lower.includes("microsoft") || lower.includes("wsl");
}

/** 显示服务器类型：Wayland 优先（WSL 下仍可能有 XWayland） */
export function detectDisplayKind(env: NodeJS.ProcessEnv = process.env): "x11" | "wayland" | "unknown" {
  if (env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === "wayland") return "wayland";
  if (env.DISPLAY) return "x11";
  return "unknown";
}

/** 检查命令是否存在于 PATH（where / which），无副作用、不抛异常 */
export function commandExists(cmd: string): boolean {
  const probe = detectPlatformKind() === "windows" ? "where" : "which";
  try {
    execFileSync(probe, [cmd], { stdio: "pipe", timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * 生成诊断报告。backendName 由服务层传入实际选中的后端，避免循环依赖。
 * 所有耗时探测都有 3s 上限（对齐 hermes doctor 的 bounded probe 原则）。
 */
/** 可注入依赖：让平台矩阵测试无需伪造 process.platform */
export interface DoctorDeps {
  platform?: NodeJS.Platform;
  commandExists?: (cmd: string) => boolean;
  detectWsl?: () => boolean;
  detectDisplayKind?: () => "x11" | "wayland" | "unknown";
  /** Wayland 下是否同时存在 XWayland（DISPLAY 已设置） */
  hasX11Display?: () => boolean;
}

export function computerUseDoctor(backendName: string, deps: DoctorDeps = {}): ComputerUseDoctorReport {
  const platform = deps.platform ?? process.platform;
  const kind = detectPlatformKind(platform);
  const exists = deps.commandExists ?? commandExists;
  const wsl = kind === "linux" ? (deps.detectWsl?.() ?? detectWsl()) : false;
  const display = kind === "linux" ? (deps.detectDisplayKind?.() ?? detectDisplayKind()) : "unknown";
  const checks: DiagnosticCheck[] = [];
  const hints: string[] = [];

  const add = (name: string, ok: boolean, hint?: string): void => {
    checks.push({ id: name, ok, ...(hint ? { hint } : {}) });
    if (!ok && hint) hints.push(hint);
  };

  add("platform_supported", kind !== "unsupported", "当前操作系统不受 computer_use 支持（仅 Windows/macOS/Linux）");

  if (kind === "windows") {
    const ps = exists("powershell.exe");
    add("powershell", ps, "未找到 powershell.exe，Windows 原生控制后端不可用");
  } else if (kind === "macos") {
    add("screencapture", exists("screencapture"), "缺少系统自带 screencapture，请确认 macOS 版本");
    const cliclick = exists("cliclick");
    add("cliclick", cliclick, "缺少 cliclick：brew install cliclick（截图只读能力不需要它）");
    if (!cliclick) hints.push("macOS 辅助功能授权：系统设置 → 隐私与安全性 → 辅助功能 / 屏幕录制；授权变动后可执行 tccutil reset 重新申请");
  } else if (kind === "linux") {
    add("xdotool", exists("xdotool"), "缺少 xdotool：sudo apt install xdotool（或对应发行版包管理器）");
    add("scrot", exists("scrot"), "缺少 scrot：sudo apt install scrot（或 gnome-screenshot / grim 另配）");
    add("wmctrl", exists("wmctrl"), "缺少 wmctrl：sudo apt install wmctrl（窗口列表与聚焦需要）");
    add("display", display !== "unknown", "未设置 DISPLAY/WAYLAND_DISPLAY：无图形会话时无法截图与注入输入");
    if (display === "wayland") {
      // Wayland 会话下 xdotool/scrot 只能经 XWayland 生效；无 DISPLAY 即无 XWayland。
      const x11 = deps.hasX11Display?.() ?? Boolean(process.env.DISPLAY);
      add("xwayland", x11, "Wayland 会话但未检测到 XWayland（DISPLAY 未设置）：xdotool/scrot 无法注入输入，请改用 grim/wtype 或切回 X11 会话");
      if (wsl) hints.push("WSL 环境：需要 Windows 侧 X 服务器（WSLg / VcXsrv）且 DISPLAY 正确指向它");
      hints.push("Wayland 会话：xdotool/scrot 依赖 XWayland；纯 Wayland 需要 grim/wtype/ydotool 后端（本版本尚未内置）");
    } else if (wsl) {
      hints.push("WSL 环境：需要 Windows 侧 X 服务器（WSLg / VcXsrv）且 DISPLAY 正确指向它");
    }
  }

  const ready = checks.filter((c) => c.id !== "platform_supported").every((c) => c.ok) && kind !== "unsupported";
  return {
    platform,
    kind,
    backend: backendName,
    ready: ready && backendName.length > 0,
    wsl,
    display,
    checks,
    hints,
  };
}

// ── 按键判定单一真相（工具层与 REST 层共用，避免两套规则漂移） ──

/**
 * 别名归一：白名单接受 control/command/meta 等写法，但黑名单只写规范形式。
 * R31：此前别名直接进归一化 combo，导致 control+alt+delete / command+alt+esc
 * 绕过黑名单（R30 只修了排序，没修别名与死条目）。
 */
const KEY_ALIASES: Readonly<Record<string, string>> = {
  control: "ctrl",
  command: "cmd",
  meta: "super",
  option: "alt",
};

/** 修饰键集合（用于组合键规范化：修饰键在前，普通键在后） */
const MODIFIER_KEYS: ReadonlySet<string> = new Set([
  "ctrl", "control", "shift", "alt", "option", "cmd", "command", "win", "meta", "super",
]);

export const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "ctrl", "control", "shift", "alt", "option", "cmd", "command", "win", "meta", "super",
  "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m",
  "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z",
  "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
  "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
  "enter", "return", "tab", "space", "backspace", "delete", "del",
  "esc", "escape", "up", "down", "left", "right", "home", "end",
  "pageup", "pagedown", "pgup", "pgdn",
  "-", "=", "[", "]", "\\", ";", "'", ",", ".", "/", "`",
]);

/**
 * 危险组合键黑名单（规范形式：别名已归一，修饰键在前、普通键在后）。
 * R31：黑名单统一经同一规范化函数构建，杜绝「书写顺序与归一化顺序不一致」
 * 造成的死条目（如 cmd+alt+esc 归一成 alt+cmd+esc 后永远匹配不上）。
 */
function normalizeCombo(combo: string): string {
  return combo.split("+")
    .map((k) => KEY_ALIASES[k] ?? k)
    .sort((a, b) => {
      const ai = MODIFIER_KEYS.has(a) ? 0 : 1;
      const bi = MODIFIER_KEYS.has(b) ? 0 : 1;
      // 用码元比较而非 localeCompare：安全护栏的归一化必须跨 locale 确定
      if (ai !== bi) return ai - bi;
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .join("+");
}

export const BLOCKED_COMBOS: ReadonlySet<string> = new Set(
  [
    "alt+ctrl+delete",       // Windows 安全屏幕 / 锁定
    "ctrl+alt+delete",
    "alt+ctrl+del",
    "ctrl+alt+del",
    "ctrl+shift+escape",     // Windows 任务管理器
    "ctrl+shift+esc",
    "alt+f4",                // 关闭窗口（高风险，可能关闭正在编辑的内容）
    "cmd+q",                 // macOS 退出应用
    "cmd+option+esc",        // macOS 强制退出
    "cmd+alt+esc",
    "win+l",                 // Windows 锁屏
    "super+l",
    "meta+l",
    "ctrl+alt+sysrq",
  ].map(normalizeCombo),
);

/**
 * 校验按键序列：白名单 + 危险组合黑名单（工具层与 REST 层共用）。
 *
 * 组合键规范化：**先归一别名，再修饰键在前、普通键在后**（ctrl+shift+esc，
 * 而不是 ctrl+esc+shift）。R30 只修了排序，R31 补齐别名归一与黑名单死条目。
 */
export function validateKeySequence(keys: string[]): { ok: boolean; error?: string } {
  if (keys.length === 0) return { ok: false, error: "按键不能为空" };
  const normalized: string[] = [];
  for (const raw of keys) {
    const k = String(raw).trim().toLowerCase();
    if (!k) return { ok: false, error: `空按键名: "${raw}"` };
    if (!ALLOWED_KEYS.has(k)) {
      return { ok: false, error: `按键不在白名单中: "${raw}"（仅允许字母/数字/功能键/方向键等）` };
    }
    normalized.push(KEY_ALIASES[k] ?? k);
  }
  const combo = normalizeCombo(normalized.join("+"));
  if (BLOCKED_COMBOS.has(combo)) {
    return { ok: false, error: `危险组合键被禁止: ${normalized.join("+")}` };
  }
  return { ok: true };
}

/**
 * xdotool 键名规范（R31 实测）：xdotool 只认 X11 keysym 名，esc/enter/del/
 * pageup 等短别名会打印 "No such key name ... Ignoring it" 但**退出码为 0**
 * —— 工具层照常返回 success:true，实际什么都没按。这里统一映射到有效 keysym。
 */
const X11_KEYSYM: Readonly<Record<string, string>> = {
  esc: "Escape", escape: "Escape", enter: "Return", return: "Return",
  del: "Delete", delete: "Delete", pageup: "Prior", pgup: "Prior",
  pagedown: "Next", pgdn: "Next", ctrl: "ctrl", control: "ctrl",
  shift: "shift", alt: "alt", cmd: "super", command: "super",
  win: "super", meta: "super", super: "super",
  "-": "minus", "=": "equal", "[": "bracketleft", "]": "bracketright",
  "\\": "backslash", ";": "semicolon", "'": "apostrophe", ",": "comma",
  ".": "period", "/": "slash", "`": "grave",
};

/** 把规范按键名映射到 xdotool 可识别的 keysym（字母/数字/功能键原样）。 */
export function toX11Keysym(key: string): string {
  const k = String(key).trim().toLowerCase();
  return X11_KEYSYM[k] ?? k;
}

/** 滚动量上限（工具层与 REST 层共用，防止 amount 驱动无界 exec 循环） */
export const MAX_COMPUTER_SCROLL_AMOUNT = 100;

/** 坐标校验单一真相（工具层与 REST 层共用） */
export function validateCoords(
  x: number,
  y: number,
  size: { width: number; height: number },
): { ok: boolean; error?: string } {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return { ok: false, error: `坐标无效: x=${x}, y=${y}（必须为有限数字）` };
  }
  if (x < 0 || y < 0) {
    return { ok: false, error: `坐标越界: x=${x}, y=${y}（不能为负数）` };
  }
  if (x >= size.width || y >= size.height) {
    return { ok: false, error: `坐标越界: x=${x}, y=${y}（屏幕尺寸 ${size.width}x${size.height}）` };
  }
  return { ok: true };
}

/** 文本长度上限（工具层与 REST 层共用） */
export const MAX_COMPUTER_TEXT_LEN = 2000;

/**
 * POSIX shell 解析（R30 多平台）。
 *
 * 生产 Docker 镜像 node:24-alpine 只有 /bin/sh（busybox ash），没有
 * /bin/bash。旧代码硬编码 bash 且用 bash 数组 `${PIPESTATUS[@]}` 包装命令，
 * dash/ash 下语法错误 → 所有 shell_exec 全崩。这里统一探测：
 * - 有 bash：保留 PIPESTATUS 全能力；
 * - 无 bash：回退 /bin/sh，PIPESTATUS 包装关闭（退出码走顶层 $?）。
 * 探测结果按路径缓存一次，避免每条命令都做 fs 检查。
 */
let posixShellCache: { shell: string; pipestatus: boolean } | null = null;

export function resolvePosixShell(deps: { existsSync?: (p: string) => boolean } = {}): { shell: string; pipestatus: boolean } {
  if (posixShellCache) return posixShellCache;
  const exists = deps.existsSync ?? existsOnDisk;
  posixShellCache = exists("/bin/bash")
    ? { shell: "/bin/bash", pipestatus: true }
    : { shell: "/bin/sh", pipestatus: false };
  return posixShellCache;
}

function existsOnDisk(p: string): boolean {
  // 直接用 node:fs 的 existsSync。
  // 不用 process.getBuiltinModule("fs")：该 API 自 Node 20.16 才提供，
  // 而本仓 engines 允许 Node >= 20.0.0 —— 在 20.0~20.15 上会静默返回
  // false，导致明明有 bash 也回退到 /bin/sh（静默降级比报错更难查）。
  try {
    return fsExistsSync(p);
  } catch {
    return false;
  }
}

/** 测试用：清空 POSIX shell 解析缓存 */
export function resetPosixShellCache(): void {
  posixShellCache = null;
}
