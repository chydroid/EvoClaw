// native-backend.ts — 使用系统原生命令的 ComputerBackend 实现
// 默认实现（无需原生编译）。借鉴 hermes-agent/computer_use_tool.py 的平台分发思路。
//
// 平台工具链：
//   Windows: PowerShell + .NET (System.Windows.Forms / System.Drawing / user32.dll P/Invoke)
//   macOS:   screencapture + cliclick
//   Linux:   xdotool + scrot/import
//
// 约束：所有外部命令通过 execFileSync 执行（非 execSync），带超时与 stdio:"pipe"。
// isAvailable() 无副作用、不抛异常，用于 checkFn 服务门控。

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "child_process";
import { ALLOWED_KEYS, commandExists, toX11Keysym } from "@evoclaw/core";
import type {
  ComputerBackend,
  ComputerCapabilities,
  MouseButton,
  ScrollDirection,
  ScreenSize,
  WindowInfo,
} from "./computer-backend";

const EXEC_TIMEOUT_MS = 10_000;

/**
 * R32：xdotool type 默认 --delay 12ms，2000 字符约需 24s，必然撞 10s 超时被
 * SIGKILL —— 屏幕留在半截文本，工具却报失败，模型随后无意义重试。实测
 * --delay 1 时 2000 字符约 2.5s。按 400 字符分片进一步限制单次 exec 时长，
 * 且分片间保留最小延迟，避免目标应用来不及处理。
 */
const XDOTYPE_DELAY_MS = 1;
const XDOTYPE_CHUNK_SIZE = 400;

/**
 * 缓存可用性检测结果，避免每次 checkFn 都 execFileSync 阻塞事件循环。
 * R30：加 TTL——此前缓存永久粘住，服务启动后再装上 xdotool/cliclick 也
 * 永远探测不到，只能重启服务才生效。
 */
let availabilityCache: { value: boolean; expiresAt: number } | null = null;

/** 可用性缓存有效期（毫秒） */
const AVAILABILITY_TTL_MS = 60_000;


/** Windows PowerShell 执行：使用 -EncodedCommand 避免 shell 引号转义问题。
 *  返回 stdout（Buffer 或解码为字符串）。 */
function runPowerShell(script: string): string {
  // PowerShell -EncodedCommand 接收 UTF-16LE 的 base64
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const out = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    { stdio: "pipe", timeout: EXEC_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
  );
  return out.toString("utf8").trim();
}

function isWindows(): boolean {
  return process.platform === "win32";
}
function isMacos(): boolean {
  return process.platform === "darwin";
}
function isLinux(): boolean {
  return process.platform === "linux";
}

// ── Windows PowerShell 脚本片段 ──

/** 加载 .NET 程序集（Windows Forms / Drawing） */
const PS_LOAD_FORMS =
  "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing;";

/** Windows 截图 PowerShell 脚本：截取主屏 → PNG → base64 输出到 stdout */
const PS_SCREENSHOT = `${PS_LOAD_FORMS}
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds;
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height;
$g = [System.Drawing.Graphics]::FromImage($bmp);
$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size);
$ms = New-Object System.IO.MemoryStream;
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png);
[Console]::Out.Write([Convert]::ToBase64String($ms.ToArray()));`;

/** Windows 获取屏幕尺寸 */
const PS_SCREENSIZE = `${PS_LOAD_FORMS}
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds;
[Console]::Out.Write("$($b.Width)x$($b.Height)");`;

/** Windows 鼠标操作 PowerShell 脚本（P/Invoke user32.dll SetCursorPos + mouse_event） */
function psMouseScript(
  x: number,
  y: number,
  button: MouseButton,
  doubleClick: boolean,
): string {
  const flags: string[] = [];
  const downUp = (dn: string, up: string) => {
    flags.push(dn, up);
    if (doubleClick) flags.push(dn, up);
  };
  if (button === "left") downUp("0x0002", "0x0004");
  else if (button === "right") downUp("0x0008", "0x0010");
  else downUp("0x0020", "0x0040"); // middle

  return `Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class WinMouse {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint cButtons, IntPtr dwExtraInfo);
}
"@
[WinMouse]::SetCursorPos(${x}, ${y});
${flags.map((f) => `[WinMouse]::mouse_event(${f}, 0, 0, 0, [IntPtr]::Zero);`).join("\n")}`;
}

/** Windows 鼠标移动脚本 */
function psMouseMoveScript(x: number, y: number): string {
  return `Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class WinMouseM {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
}
"@
[WinMouseM]::SetCursorPos(${x}, ${y});`;
}

/** Windows 拖拽脚本：移动到起点 → 按下 → 移动到终点 → 释放 */
function psMouseDragScript(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): string {
  return `Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class WinDrag {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint cButtons, IntPtr dwExtraInfo);
}
"@
[WinDrag]::SetCursorPos(${fromX}, ${fromY});
Start-Sleep -Milliseconds 50;
[WinDrag]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero);
[WinDrag]::SetCursorPos(${toX}, ${toY});
Start-Sleep -Milliseconds 50;
[WinDrag]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero);`;
}

/** Windows 滚动脚本：mouse_event MOUSEEVENTF_WHEEL (0x0800)，dwData 为 amount*WHEEL_DELTA(120) */
function psMouseScrollScript(
  x: number,
  y: number,
  direction: ScrollDirection,
  amount: number,
): string {
  const delta = (direction === "up" ? 1 : -1) * Math.max(1, Math.floor(amount)) * 120;
  return `Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class WinWheel {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, IntPtr dwExtraInfo);
}
"@
[WinWheel]::SetCursorPos(${x}, ${y});
[WinWheel]::mouse_event(0x0800, 0, 0, ${delta}, [IntPtr]::Zero);`;
}

/** 转义 SendKeys 特殊字符：{ } [ ] ( ) + ^ % ~ \ */
function escapeSendKeys(text: string): string {
  // R31：换行/制表符必须处理——它们在 PowerShell 单引号字符串里会原样进入
  // 脚本（真实换行），SendKeys 收到后行为未定义（可能抛 ArgumentException
  // 或被吞）。顺序要点：先转义用户文本里的花括号等特殊字符，**再**插入
  // {ENTER}/{TAB} —— 否则刚插入的花括号会被再次转义成 {{ENTER}}。
  // R32：反斜杠 \ 在 SendKeys 中也是需转义字符（ALLOWED_KEYS 合法键），
  // 之前漏掉导致 keyPress(["\\"]) 裸拼后被当语法解释。
  // ★ T4（2026-12-21 审计）：反引号是 PowerShell 双引号字符串的转义符，
  // 而 ALLOWED_KEYS 含反引号键——未转义时裸拼进 psKeyPressScript 的双引号
  // 串会被当作转义符，导致 PowerShell 解析错误。加入转义集合。
  const escaped = text.replace(/([{}[\]()+\^%~\\`])/g, "{$1}");
  return escaped
    .replace(/\r\n|\r|\n/g, "{ENTER}")
    .replace(/\t/g, "{TAB}");
}

/** Windows 输入文本：SendKeys.SendWait（先转义特殊字符） */
function psKeyTypeScript(text: string): string {
  const escaped = escapeSendKeys(text).replace(/'/g, "''");
  return `${PS_LOAD_FORMS}
[System.Windows.Forms.SendKeys]::SendWait('${escaped}');`;
}

/** 按键名 → SendKeys 表示法 */
const KEY_SENDKEYS_MAP: Record<string, string> = {
  ctrl: "^",
  shift: "+",
  alt: "%",
  enter: "{ENTER}",
  esc: "{ESC}",
  escape: "{ESC}",
  tab: "{TAB}",
  backspace: "{BACKSPACE}",
  delete: "{DELETE}",
  del: "{DELETE}",
  up: "{UP}",
  down: "{DOWN}",
  left: "{LEFT}",
  right: "{RIGHT}",
  home: "{HOME}",
  end: "{END}",
  pageup: "{PGUP}",
  pagedown: "{PGDN}",
  space: " ",
  win: "{LWIN}",
  cmd: "{LWIN}",
  meta: "{LWIN}",
  super: "{LWIN}",
  // R35：f1…f12 在白名单里，但 SendKeys 不认裸 "f1"（会当文本输入）。
  // 与 macOS/Linux 同口径，显式映射到 SendKeys 功能键语法。
  f1: "{F1}", f2: "{F2}", f3: "{F3}", f4: "{F4}",
  f5: "{F5}", f6: "{F6}", f7: "{F7}", f8: "{F8}",
  f9: "{F9}", f10: "{F10}", f11: "{F11}", f12: "{F12}",
};

/** Windows 按组合键：ctrl/shift/alt 作为前缀修饰键，最后一个键为普通键 */
function psKeyPressScript(keys: string[]): string {
  const parts: string[] = [];
  let prefix = "";
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i].toLowerCase();
    const mapped = KEY_SENDKEYS_MAP[k];
    if (mapped === "^" || mapped === "+" || mapped === "%") {
      prefix += mapped;
    } else if (mapped) {
      parts.push(prefix + mapped);
      prefix = "";
    } else {
      // R32（同族 B）：SendKeys 的 { } [ ] ( ) + ^ % ~ 是语法元字符。
      // R31 只给 keyType 加了 escapeSendKeys，keyPress 仍把单字符键裸拼进去，
      // 导致 keyPress(["["]) 等被当成语法、按错键或抛异常。复用同一转义函数。
      const ch = keys[i].length === 1 ? keys[i] : keys[i].toLowerCase();
      parts.push(prefix + sendKeysChar(ch));
      prefix = "";
    }
  }
  if (prefix) parts.push(prefix); // 仅修饰键
  const expr = parts.map((p) => `"${p}"`).join(",");
  return `${PS_LOAD_FORMS}
[System.Windows.Forms.SendKeys]::SendWait(${expr});`;
}

/** Windows 窗口枚举：列出有主窗口标题的进程（PID|标题） */
const PS_WINDOW_LIST = `${PS_LOAD_FORMS}
Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | ForEach-Object {
  "$($_.Id)|$($_.MainWindowTitle)"
}`;

/** Windows 窗口聚焦：按 PID 激活其主窗口（user32 SetForegroundWindow）。★ T5 测试钩子。 */
export function psWindowFocusScript(pid: number): string {
  return `Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class WinFocus {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@
$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue;
if ($p -and $p.MainWindowHandle -ne 0) {
  [void][WinFocus]::ShowWindow($p.MainWindowHandle, 9);
  [void][WinFocus]::SetForegroundWindow($p.MainWindowHandle);
} else {
  [Console]::Error.Write("no-main-window");
  // ★ T5（2026-12-21 审计）：此前只写 stderr 不设退出码，PowerShell 仍以 0
  // 退出，execFileSync 不抛错、工具层误报 success:true。显式 exit 1 让
  // 无主窗口的聚焦失败以非零码暴露。
  exit 1;
}`;
}

// ── cliclick 按键映射 (macOS) ──
/**
 * 按键名 → cliclick 按键代码。
 *
 * R35（2026-12-14）：此前只覆盖部分命名键，而 core 的 ALLOWED_KEYS 接受
 * control/option/command/pgup/f1…/标点等写法——它们在 Windows/Linux 能按键，
 * macOS 却在 keyPress 里抛 `Unsupported key`。同一个白名单在三平台行为必须一致：
 * 别名归一到 cliclick 命名，功能键/标点用 cliclick 的字面键名。
 */
function cliclickKeyCode(key: string): string | null {
  const k = key.toLowerCase();
  const map: Record<string, string> = {
    // 修饰键别名（与 core KEY_ALIASES 同口径）
    ctrl: "ctrl",
    control: "ctrl",
    shift: "shift",
    alt: "alt",
    option: "alt",
    cmd: "cmd",
    command: "cmd",
    win: "cmd",
    meta: "cmd",
    super: "cmd",
    enter: "return",
    return: "return",
    esc: "esc",
    escape: "esc",
    tab: "tab",
    backspace: "delete",
    delete: "forwarddelete",
    del: "forwarddelete",
    up: "arrow_up",
    down: "arrow_down",
    left: "arrow_left",
    right: "arrow_right",
    home: "home",
    end: "end",
    pageup: "page_up",
    pagedown: "page_down",
    pgup: "page_up",
    pgdn: "page_down",
    space: "space",
  };
  if (map[k]) return map[k];
  // 功能键：cliclick 用 f1…f12；字母/数字/标点走字面键名（与单字符键同判）。
  if (/^f([1-9]|1[0-2])$/.test(k)) return k;
  if (key.length === 1 && ALLOWED_KEYS.has(k)) return k;
  return null;
}

// ── 后端实现 ──

export class NativeComputerBackend implements ComputerBackend {
  readonly name = "native";

  /**
   * 能力矩阵（R30）：按平台逐项探测实际依赖，而不是「一个开关管全部」。
   * - macOS：screencapture 系统自带；cliclick 需 brew install
   *   （只缺 cliclick 时截图仍然可用，不应把整个工具门控掉）
   * - Linux：截图 scrot、输入 xdotool、窗口 wmctrl（Wayland 缺 XWayland 时全部不可用）
   * - Windows：PowerShell 自带，窗口枚举用 Get-Process
   */
  capabilities(): ComputerCapabilities {
    if (isWindows()) {
      const ps = commandExists("powershell.exe");
      return { screenshot: ps, input: ps, windowList: ps, windowFocus: ps };
    }
    if (isMacos()) {
      const shot = commandExists("screencapture");
      const click = commandExists("cliclick");
      return {
        screenshot: shot,
        input: click,
        windowList: shot,
        windowFocus: click,
      };
    }
    if (isLinux()) {
      return {
        screenshot: commandExists("scrot"),
        input: commandExists("xdotool"),
        windowList: commandExists("wmctrl"),
        windowFocus: commandExists("wmctrl"),
      };
    }
    return { screenshot: false, input: false, windowList: false, windowFocus: false };
  }

  isAvailable(): boolean {
    const now = Date.now();
    if (availabilityCache !== null && availabilityCache.expiresAt > now) {
      return availabilityCache.value;
    }
    let value = false;
    try {
      // 任一能力可用即视为后端可用；具体动作再按能力逐项门控，
      // 避免「缺 cliclick ⇒ 连截图都不可用」这类过度门控。
      const caps = this.capabilities();
      value = caps.screenshot || caps.input;
    } catch {
      value = false;
    }
    availabilityCache = { value, expiresAt: now + AVAILABILITY_TTL_MS };
    return value;
  }

  async screenshot(): Promise<Buffer> {
    if (isWindows()) {
      const b64 = runPowerShell(PS_SCREENSHOT);
      return Buffer.from(b64, "base64");
    }
    if (isMacos()) {
      // screencapture -x 静默截屏，-t png 输出 png；写到 stdout
      const buf = execFileSync("screencapture", ["-x", "-t", "png", "-"], {
        stdio: "pipe",
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      });
      return buf;
    }
    if (isLinux()) {
      // scrot 的 "-" 输出走 /dev/stdout，在 execFileSync 的 pipe fd 上
      // 重开会失败（ENXIO: No such device or address）—— shell 管道可行，
      // Node 直接 spawn 不可行。故改用临时文件，读完立即清理。
      const tmpDir = mkdtempSync(join(tmpdir(), "evoclaw-shot-"));
      const shotPath = join(tmpDir, "screen.png");
      try {
        execFileSync("scrot", ["-z", "-o", shotPath], {
          stdio: "pipe",
          timeout: EXEC_TIMEOUT_MS,
        });
        return readFileSync(shotPath);
      } finally {
        try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 清理失败不影响结果 */ }
      }
    }
    throw new Error(`screenshot not supported on platform: ${process.platform}`);
  }

  async mouseClick(
    x: number,
    y: number,
    button: MouseButton,
    doubleClick: boolean,
  ): Promise<void> {
    if (isWindows()) {
      runPowerShell(psMouseScript(x, y, button, doubleClick));
      return;
    }
    if (isMacos()) {
      // cliclick: c:x,y = 单击；dc:x,y = 双击；rc: 右键；mc: 中键
      const prefix = doubleClick ? "d" : "";
      const btn = button === "left" ? "c" : button === "right" ? "rc" : "mc";
      execFileSync("cliclick", [`${prefix}${btn}:${x},${y}`], {
        stdio: "pipe",
        timeout: EXEC_TIMEOUT_MS,
      });
      return;
    }
    if (isLinux()) {
      // 先移动再点击；button 映射 1=left 2=middle 3=right
      const btnNum = button === "left" ? 1 : button === "middle" ? 2 : 3;
      execFileSync("xdotool", ["mousemove", String(x), String(y)], {
        stdio: "pipe",
        timeout: EXEC_TIMEOUT_MS,
      });
      const clickArgs = ["click", String(btnNum)];
      if (doubleClick) clickArgs.push("--repeat", "2");
      execFileSync("xdotool", clickArgs, { stdio: "pipe", timeout: EXEC_TIMEOUT_MS });
      return;
    }
    throw new Error(`mouseClick not supported on platform: ${process.platform}`);
  }

  async mouseMove(x: number, y: number): Promise<void> {
    if (isWindows()) {
      runPowerShell(psMouseMoveScript(x, y));
      return;
    }
    if (isMacos()) {
      execFileSync("cliclick", [`m:${x},${y}`], {
        stdio: "pipe",
        timeout: EXEC_TIMEOUT_MS,
      });
      return;
    }
    if (isLinux()) {
      execFileSync("xdotool", ["mousemove", String(x), String(y)], {
        stdio: "pipe",
        timeout: EXEC_TIMEOUT_MS,
      });
      return;
    }
    throw new Error(`mouseMove not supported on platform: ${process.platform}`);
  }

  async mouseDrag(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
  ): Promise<void> {
    if (isWindows()) {
      runPowerShell(psMouseDragScript(fromX, fromY, toX, toY));
      return;
    }
    if (isMacos()) {
      // cliclick: dd: 按下，du: 释放，配合 m: 移动
      execFileSync(
        "cliclick",
        [`dd:${fromX},${fromY}`, `m:${toX},${toY}`, `du:${toX},${toY}`],
        { stdio: "pipe", timeout: EXEC_TIMEOUT_MS },
      );
      return;
    }
    if (isLinux()) {
      // xdotool: mousemove → mousedown 1 → mousemove → mouseup 1
      execFileSync("xdotool", ["mousemove", String(fromX), String(fromY)], {
        stdio: "pipe",
        timeout: EXEC_TIMEOUT_MS,
      });
      execFileSync("xdotool", ["mousedown", "1"], {
        stdio: "pipe",
        timeout: EXEC_TIMEOUT_MS,
      });
      execFileSync("xdotool", ["mousemove", String(toX), String(toY)], {
        stdio: "pipe",
        timeout: EXEC_TIMEOUT_MS,
      });
      execFileSync("xdotool", ["mouseup", "1"], {
        stdio: "pipe",
        timeout: EXEC_TIMEOUT_MS,
      });
      return;
    }
    throw new Error(`mouseDrag not supported on platform: ${process.platform}`);
  }

  async mouseScroll(
    x: number,
    y: number,
    direction: ScrollDirection,
    amount: number,
  ): Promise<void> {
    const amt = Math.max(1, Math.floor(amount));
    if (isWindows()) {
      runPowerShell(psMouseScrollScript(x, y, direction, amt));
      return;
    }
    if (isMacos()) {
      // cliclick scroll: 正数向上，负数向下
      const delta = direction === "up" ? amt : -amt;
      execFileSync("cliclick", [`m:${x},${y}`, `scroll:${delta}`], {
        stdio: "pipe",
        timeout: EXEC_TIMEOUT_MS,
      });
      return;
    }
    if (isLinux()) {
      // xdotool click 4=up 5=down，重复 amt 次
      const btn = direction === "up" ? 4 : 5;
      execFileSync("xdotool", ["mousemove", String(x), String(y)], {
        stdio: "pipe",
        timeout: EXEC_TIMEOUT_MS,
      });
      for (let i = 0; i < amt; i++) {
        execFileSync("xdotool", ["click", String(btn)], {
          stdio: "pipe",
          timeout: EXEC_TIMEOUT_MS,
        });
      }
      return;
    }
    throw new Error(`mouseScroll not supported on platform: ${process.platform}`);
  }

  async keyType(text: string): Promise<void> {
    if (isWindows()) {
      runPowerShell(psKeyTypeScript(text));
      return;
    }
    if (isMacos()) {
      // R32：R31 只修了 Windows 的换行/Tab。cliclick 的 t: 参数是单条指令，
      // 内嵌换行会被吞或截断——把文本按行拆成多条 t:/return: 指令，保持与
      // Windows {ENTER} 一致的语义。空行也发 return，避免丢行。
      const seq = cliclickTypeCommands(text);
      for (const cmd of seq) {
        execFileSync("cliclick", [cmd], { stdio: "pipe", timeout: EXEC_TIMEOUT_MS });
      }
      return;
    }
    if (isLinux()) {
      // R32：--delay 1 + 分片，确保工具宣称的 2000 字符上限真实可达。
      // 用 --clearmodifiers 避免误带 NATO/AltGr 状态；分片用 substring 而非
      // 按字节切片，避免切开 UTF-8 多字节序列（CJK/emoji）。
      for (const chunk of splitXdotypeText(text)) {
        execFileSync(
          "xdotool",
          ["type", "--clearmodifiers", "--delay", String(XDOTYPE_DELAY_MS), "--", chunk],
          { stdio: "pipe", timeout: EXEC_TIMEOUT_MS },
        );
      }
      return;
    }
    throw new Error(`keyType not supported on platform: ${process.platform}`);
  }

  async keyPress(keys: string[]): Promise<void> {
    if (keys.length === 0) throw new Error("keyPress requires at least one key");
    if (isWindows()) {
      runPowerShell(psKeyPressScript(keys));
      return;
    }
    if (isMacos()) {
      // cliclick: kd:ctrl kp:c ku:ctrl
      const codes = keys.map((k) => cliclickKeyCode(k));
      if (codes.some((c) => c === null)) {
        throw new Error(`Unsupported key in: ${keys.join("+")}`);
      }
      const seq: string[] = [];
      const heldDown: string[] = [];
      for (let i = 0; i < codes.length; i++) {
        const code = codes[i] as string;
        const isModifier = ["ctrl", "shift", "alt", "cmd"].includes(keys[i].toLowerCase());
        if (isModifier) {
          seq.push(`kd:${code}`);
          heldDown.push(`ku:${code}`);
        } else {
          seq.push(`kp:${code}`);
        }
      }
      seq.push(...heldDown.reverse());
      execFileSync("cliclick", seq, { stdio: "pipe", timeout: EXEC_TIMEOUT_MS });
      return;
    }
    if (isLinux()) {
      // R31：xdotool 只认 X11 keysym 名。esc/enter/del/pageup 等短别名会被
      // xdotool 打印 "No such key name ... Ignoring it" 并**以退出码 0 结束**
      // → 工具层返回 success:true 但实际什么都没按。此处统一映射。
      const xdoKeys = keys.map((k) => toX11Keysym(k));
      execFileSync("xdotool", ["key", xdoKeys.join("+")], {
        stdio: "pipe",
        timeout: EXEC_TIMEOUT_MS,
      });
      return;
    }
    throw new Error(`keyPress not supported on platform: ${process.platform}`);
  }

  async windowList(): Promise<WindowInfo[]> {
    if (isMacos()) {
      // osascript 获取可见进程（即应用）列表。
      // R30：id 用「应用名」而非数组下标——此前 id 是序号，而 windowFocus()
      // 走 `open -a <id>` 需要应用名，两边语义不一致导致聚焦必然失败。
      const script =
        'tell application "System Events" to get name of every process whose visible is true';
      const out = execFileSync("osascript", ["-e", script], {
        stdio: "pipe",
        timeout: EXEC_TIMEOUT_MS,
      })
        .toString("utf8")
        .trim();
      if (!out) return [];
      return out.split(", ").map((title) => ({
        id: title,
        title,
        bounds: { x: 0, y: 0, width: 0, height: 0 },
      }));
    }
    if (isWindows()) {
      // R30：Windows 此前直接返回空数组（等于「功能不存在」而不是「没有窗口」）。
      // 用 Get-Process 列出有主窗口标题的进程；id 用进程 PID，
      // windowFocus 走 user32 SetForegroundWindow 激活其主窗口。
      const out = runPowerShell(PS_WINDOW_LIST);
      if (!out) return [];
      return out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const sep = line.indexOf("|");
          const pid = sep >= 0 ? line.slice(0, sep).trim() : line.trim();
          const title = sep >= 0 ? line.slice(sep + 1).trim() : "";
          return {
            id: pid,
            title,
            bounds: { x: 0, y: 0, width: 0, height: 0 },
          };
        });
    }
    if (isLinux()) {
      // wmctrl -l
      const out = execFileSync("wmctrl", ["-l"], {
        stdio: "pipe",
        timeout: EXEC_TIMEOUT_MS,
      })
        .toString("utf8")
        .trim();
      if (!out) return [];
      return parseWmctrlList(out);
    }
    // Windows 窗口列表需要更复杂的 EnumWindows，暂不支持，返回空
    return [];
  }

  async windowFocus(windowId: string): Promise<void> {
    if (isLinux()) {
      execFileSync("wmctrl", ["-i", "-a", windowId], {
        stdio: "pipe",
        timeout: EXEC_TIMEOUT_MS,
      });
      return;
    }
    if (isMacos()) {
      execFileSync("open", ["-a", windowId], {
        stdio: "pipe",
        timeout: EXEC_TIMEOUT_MS,
      });
      return;
    }
    if (isWindows()) {
      // R30：Windows 此前直接抛「不支持」；改为按 PID 激活主窗口。
      const pid = Number(windowId);
      if (!Number.isInteger(pid) || pid <= 0) {
        throw new Error(`Windows 窗口聚焦需要 PID 形式的 windowId，收到: ${windowId}`);
      }
      runPowerShell(psWindowFocusScript(pid));
      return;
    }
    throw new Error(`windowFocus not supported on platform: ${process.platform}`);
  }

  async getScreenSize(): Promise<ScreenSize> {
    if (isWindows()) {
      const out = runPowerShell(PS_SCREENSIZE);
      const [w, h] = out.split("x").map((n) => parseInt(n, 10));
      if (!Number.isFinite(w) || !Number.isFinite(h)) {
        throw new Error(`Failed to parse screen size: ${out}`);
      }
      return { width: w, height: h };
    }
    if (isMacos()) {
      const out = execFileSync(
        "osascript",
        ["-e", 'tell application "Finder" to get bounds of window of desktop'],
        { stdio: "pipe", timeout: EXEC_TIMEOUT_MS },
      )
        .toString("utf8")
        .trim();
      // "0, 0, 2560, 1440"
      const parts = out.split(",").map((s) => parseInt(s.trim(), 10));
      return { width: parts[2] - parts[0], height: parts[3] - parts[1] };
    }
    if (isLinux()) {
      const out = execFileSync("xdotool", ["getdisplaygeometry"], {
        stdio: "pipe",
        timeout: EXEC_TIMEOUT_MS,
      })
        .toString("utf8")
        .trim();
      const [w, h] = out.split(/\s+/).map((n) => parseInt(n, 10));
      return { width: w, height: h };
    }
    throw new Error(`getScreenSize not supported on platform: ${process.platform}`);
  }
}

/** 重置可用性缓存（仅供测试使用） */
/**
 * R32 测试钩子：把 Linux xdotool type 的分片策略暴露出来，使跨平台 CI
 * 也能回归「长文本必须分片 + --delay 1」这条约束，不需要真的装 X11。
 */
export function splitXdotypeText(text: string): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += XDOTYPE_CHUNK_SIZE) {
    chunks.push(text.slice(i, i + XDOTYPE_CHUNK_SIZE));
  }
  return chunks;
}

/** R32 测试钩子：cliclick 多行文本拆成的指令序列（末行不额外回车）。 */
export function cliclickTypeCommands(text: string): string[] {
  const seq: string[] = [];
  for (const line of text.split(/\r\n|\r|\n/)) {
    seq.push(`t:${line}`);
    seq.push("return");
  }
  seq.pop();
  return seq;
}

/** R32 测试钩子：SendKeys 单字符键转义（keyPress 与 keyType 同判）。 */
export function sendKeysChar(key: string): string {
  return escapeSendKeys(key);
}

/**
 * 解析 `wmctrl -l` 输出为窗口列表。
 * 行格式：`<window-id>  <desktop>  <hostname>  <title>`。
 * ★ T3（2026-12-21 审计）测试钩子：旧实现 slice(1) 只去掉桌面号，
 * hostname 被拼进标题；slice(2) 去掉桌面号与 hostname 两段。
 */
export function parseWmctrlList(
  out: string,
): Array<{ id: string; title: string; bounds: { x: number; y: number; width: number; height: number } }> {
  return out.split("\n").map((line) => {
    const id = line.slice(0, 10).trim();
    const rest = line.slice(11).trim();
    const title = rest.split(/\s{2,}/).slice(2).join(" ") || rest;
    return {
      id,
      title,
      bounds: { x: 0, y: 0, width: 0, height: 0 },
    };
  });
}

/** R35 测试钩子：core 白名单里的每个键在 macOS 都必须有 cliclick 映射。 */
export function macosKeyCode(key: string): string | null {
  return cliclickKeyCode(key);
}

/** R35 测试钩子：Windows SendKeys 映射（含功能键/别名，不能退化成裸文本）。 */
export function windowsSendKeys(key: string): string {
  const k = key.toLowerCase();
  if (KEY_SENDKEYS_MAP[k]) return KEY_SENDKEYS_MAP[k];
  // 与 psKeyPressScript 同判：单字符保持原样转义，多字符（如 F13）按小写处理。
  return sendKeysChar(key.length === 1 ? key : k);
}

export function resetNativeBackendAvailabilityCache(): void {
  availabilityCache = null;
}

/** 强制下次调用重新探测（安装依赖后无需重启服务即可生效） */
export function invalidateNativeBackendAvailabilityCache(): void {
  availabilityCache = null;
}
