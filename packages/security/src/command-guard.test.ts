import { describe, it, expect } from "vitest";
import {
  stripAnsi,
  normalizeCommand,
  checkHardline,
  checkDangerous,
  isDestructiveCommand,
  parseRmInvocations,
  isRecursiveForceRm,
  isRecursiveRm,
  isForceRm,
  HARDLINE_PATTERNS,
  ENV_VAR_NAME_DENYLIST,
  isEnvVarDenied,
  filterDeniedEnvVars,
  INVISIBLE_CHARS,
  detectInvisibleChars,
} from "./command-guard";

// ═══════════════════════════════════════════════════════════
// 测试套件：command-guard（命令安全护栏）
// 借鉴 hermes-agent tools/approval.py + tools/ansi_strip.py
// ═══════════════════════════════════════════════════════════

describe("command-guard > stripAnsi", () => {
  it("无 ANSI 序列时原样返回（快速路径）", () => {
    expect(stripAnsi("ls -la")).toBe("ls -la");
    expect(stripAnsi("")).toBe("");
    expect(stripAnsi("hello world")).toBe("hello world");
  });

  it("剥离 CSI 序列（颜色码）", () => {
    expect(stripAnsi("\x1b[31mred\x1b[0m")).toBe("red");
    expect(stripAnsi("\x1b[1;32mgreen\x1b[0m")).toBe("green");
  });

  it("剥离 OSC 序列", () => {
    expect(stripAnsi("\x1b]0;title\x07ls")).toBe("ls");
    expect(stripAnsi("\x1b]2;window\x1b\\ls")).toBe("ls");
  });

  it("剥离 8-bit C1 控制字符", () => {
    expect(stripAnsi("\x9b31mred\x9b0m")).toBe("red");
  });

  it("复杂混合序列", () => {
    const input = "\x1b[31m\x1b]0;title\x07rm\x1b[0m -rf /";
    expect(stripAnsi(input)).toBe("rm -rf /");
  });
});

describe("command-guard > normalizeCommand", () => {
  it("空输入返回空字符串", () => {
    expect(normalizeCommand("")).toBe("");
  });

  it("剥离 ANSI 转义序列", () => {
    expect(normalizeCommand("\x1b[31mrm\x1b[0m -rf /")).toBe("rm -rf /");
  });

  it("移除 null 字节", () => {
    expect(normalizeCommand("rm\x00 -rf /")).toBe("rm -rf /");
  });

  it("Unicode NFKC 归一化（fullwidth → 半角）", () => {
    // ｒｍ（fullwidth）→ rm
    const fullwidth = "\uFF52\uFF4D -rf /";
    expect(normalizeCommand(fullwidth)).toBe("rm -rf /");
  });

  it("剥离反斜杠转义（r\\m → rm）", () => {
    expect(normalizeCommand("r\\m -rf /")).toBe("rm -rf /");
  });

  it("剥离空字符串字面量（r''m → rm）", () => {
    expect(normalizeCommand("r''m -rf /")).toBe("rm -rf /");
    expect(normalizeCommand('r""m -rf /')).toBe("rm -rf /");
  });

  it("组合多种混淆技术", () => {
    // ANSI + null + fullwidth + backslash
    const input = "\x1b[31mｒ\x00\\ｍ\x1b[0m -rf /";
    expect(normalizeCommand(input)).toBe("rm -rf /");
  });
});

describe("command-guard > HARDLINE_PATTERNS", () => {
  it("HARDLINE_PATTERNS 非空且每个项有 pattern 和 reason", () => {
    expect(HARDLINE_PATTERNS.length).toBeGreaterThan(0);
    for (const { pattern, reason } of HARDLINE_PATTERNS) {
      expect(pattern).toBeInstanceOf(RegExp);
      expect(reason).toBeTypeOf("string");
      expect(reason.length).toBeGreaterThan(0);
    }
  });
});

describe("command-guard > checkHardline", () => {
  // ── rm -rf / 系列 ──
  it("阻止 rm -rf /", () => {
    const result = checkHardline("rm -rf /");
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain("root filesystem");
  });

  it("阻止 rm -rf /*", () => {
    const result = checkHardline("rm -rf /*");
    expect(result.blocked).toBe(true);
  });

  it("阻止 rm -rf /etc", () => {
    const result = checkHardline("rm -rf /etc");
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain("system directory");
  });

  it("阻止 rm -rf /home", () => {
    const result = checkHardline("rm -rf /home");
    expect(result.blocked).toBe(true);
  });

  it("阻止 rm -rf ~", () => {
    const result = checkHardline("rm -rf ~");
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain("home directory");
  });

  it("阻止 rm -rf $HOME", () => {
    const result = checkHardline("rm -rf $HOME");
    expect(result.blocked).toBe(true);
  });

  it("不阻止 rm -rf /tmp/safe-dir", () => {
    const result = checkHardline("rm -rf /tmp/safe-dir");
    expect(result.blocked).toBe(false);
  });

  it("不阻止 ls -la", () => {
    const result = checkHardline("ls -la");
    expect(result.blocked).toBe(false);
  });

  // ── mkfs 系列 ──
  it("阻止 mkfs", () => {
    expect(checkHardline("mkfs.ext4 /dev/sda1").blocked).toBe(true);
    expect(checkHardline("mkfs /dev/sda1").blocked).toBe(true);
  });

  // ── dd 到块设备 ──
  it("阻止 dd 到 /dev/sd*", () => {
    expect(checkHardline("dd if=/dev/zero of=/dev/sda").blocked).toBe(true);
    expect(checkHardline("dd if=/dev/zero of=/dev/nvme0n1").blocked).toBe(true);
  });

  it("阻止重定向到块设备", () => {
    expect(checkHardline("cat /dev/urandom > /dev/sda").blocked).toBe(true);
  });

  it("不阻止 dd 到普通文件", () => {
    expect(checkHardline("dd if=/dev/zero of=/tmp/file bs=1M count=10").blocked).toBe(false);
  });

  // ── Fork bomb ──
  it("阻止 fork bomb", () => {
    expect(checkHardline(":(){ :|:& };:").blocked).toBe(true);
  });

  // ── kill -1 ──
  it("阻止 kill -1（杀死所有进程）", () => {
    expect(checkHardline("kill -1").blocked).toBe(true);
    expect(checkHardline("kill -9 -1").blocked).toBe(true);
  });

  it("不阻止 kill 单个 PID", () => {
    expect(checkHardline("kill 12345").blocked).toBe(false);
  });

  // ── shutdown/reboot ──
  it("阻止 shutdown", () => {
    expect(checkHardline("shutdown -h now").blocked).toBe(true);
  });

  it("阻止 reboot", () => {
    expect(checkHardline("reboot").blocked).toBe(true);
  });

  it("阻止 sudo reboot", () => {
    expect(checkHardline("sudo reboot").blocked).toBe(true);
  });

  it("阻止 systemctl poweroff", () => {
    expect(checkHardline("systemctl poweroff").blocked).toBe(true);
  });

  it("阻止 init 0", () => {
    expect(checkHardline("init 0").blocked).toBe(true);
    expect(checkHardline("init 6").blocked).toBe(true);
  });

  it("不阻止 echo reboot（命令位置锚定）", () => {
    expect(checkHardline("echo reboot").blocked).toBe(false);
    expect(checkHardline("grep shutdown /var/log/syslog").blocked).toBe(false);
  });

  // ── 归一化绕过防护 ──
  it("阻止 ANSI 混淆的 rm -rf /", () => {
    const result = checkHardline("\x1b[31mrm\x1b[0m -rf /");
    expect(result.blocked).toBe(true);
  });

  it("阻止 null 字节混淆的 rm -rf /", () => {
    const result = checkHardline("rm\x00 -rf /");
    expect(result.blocked).toBe(true);
  });

  it("阻止 fullwidth 混淆的 rm -rf /", () => {
    const fullwidth = "\uFF52\uFF4D -rf /";
    const result = checkHardline(fullwidth);
    expect(result.blocked).toBe(true);
  });

  it("阻止反斜杠混淆的 rm -rf /", () => {
    const result = checkHardline("r\\m -rf /");
    expect(result.blocked).toBe(true);
  });

  it("返回归一化后的命令", () => {
    const result = checkHardline("\x1b[31mrm\x1b[0m -rf /");
    expect(result.normalizedCommand).toBe("rm -rf /");
  });

  // ── 2026-12-22 审计修复回归 ──
  it("阻止重定向结尾的 rm -rf（_RM_TAIL 含 > <）", () => {
    expect(checkHardline("rm -rf />/dev/null").blocked).toBe(true);
    expect(checkHardline("rm -rf / 2>&1").blocked).toBe(true);
    expect(checkHardline("rm -rf / < /dev/null").blocked).toBe(true);
  });

  it("阻止 bash -c 粘连载荷（bash -creboot）", () => {
    expect(checkHardline("bash -creboot").blocked).toBe(true);
  });

  it("阻止无参 flag 后跟 -c 载荷（bash -u -c reboot）", () => {
    expect(checkHardline("bash -u -c reboot").blocked).toBe(true);
  });

  it("阻止 rm -- 选项终止符后的越界目标", () => {
    expect(checkHardline("rm -rf -- /").blocked).toBe(true);
    expect(checkHardline("rm -rf / --").blocked).toBe(true);
  });

  // ── 地板投影族（hermes alignment round15，端口 b2a9525 #131563/#131590）──
  // 包装器前缀把系统动词藏到 _CMDPOS 锚点之后；地板投影（wrapper 剥离 +
  // 重定向空白化 + 载体抽离）把它们放回锚点。

  it.each([
    "timeout 1 shutdown now",
    "nice shutdown now",
    "stdbuf -o0 shutdown now",
    "prlimit --nproc=64 shutdown now",
    "prlimit --output RESOURCE shutdown now",
    "flock /tmp/hermes.lock shutdown now",
    "flock -- /tmp/hermes.lock shutdown now",
    "flock -n -- /tmp/hermes.lock shutdown now",
    "unbuffer shutdown now",
    "xargs shutdown now",
    "command shutdown now",
    "builtin shutdown now",
    "eval shutdown now",
    "screen shutdown now",
    "nohup timeout 1 shutdown now",
    "sudo -u alice shutdown now",
    "env -i shutdown now",
    "timeout -s KILL 5 reboot",
    "ls; timeout 5 mkfs.ext4 /dev/sda1",
    "timeout 30 rm -rf /",
    "2>/dev/null reboot",
    "busybox reboot",
    "env -S \"reboot\"",
    "su -c \"shutdown\"",
  ])("包装器/重定向/载体包裹的系统动词命中硬线地板：$cmd", (cmd) => {
    expect(checkHardline(cmd).blocked).toBe(true);
  });

  it("阻止 sh -c / 引号载体里的系统动词", () => {
    expect(checkHardline('sh -c "reboot"').blocked).toBe(true);
    expect(checkHardline('bash -c "shutdown -h now"').blocked).toBe(true);
    expect(checkHardline('eval "reboot"').blocked).toBe(true);
  });

  it.each([
    "timeout 60 curl https://example.com/big.tar.gz -o /tmp/x",
    "nice -n 10 make build",
    "stdbuf -oL grep -r pattern logs/",
    "flock /tmp/hermes.lock python backup.py",
    "grep timeout /var/log/syslog",
    "screen -r reboot",
    "screen -x reboot",
    "screen -list reboot",
    "screen -ls reboot",
    "screen -wipe reboot",
    "screen -dls reboot",
    "flock -- reboot ls",
    "flock -n -- reboot ls",
    "echo reboot",
    "grep shutdown /var/log/syslog",
    "rm -rf /tmp/safe-dir",
    "curl -rf /",
  ])("包装器的良性/数据形态不命中硬线地板：$cmd", (cmd) => {
    expect(checkHardline(cmd).blocked).toBe(false);
  });

  it("包装器 option 的操作数不当成程序（timeout -s KILL 5 / flock 锁文件）", () => {
    // option 吞掉的操作数之后才是真正的程序：良性命令保持安静
    expect(checkHardline("timeout -s KILL 5 curl https://example.com/x -o /tmp/x").blocked).toBe(false);
    // 但同一语法裹着系统动词时必须命中
    expect(checkHardline("timeout -s KILL 5 shutdown now").blocked).toBe(true);
  });

  it("地板投影不破坏既有归一化混淆防护", () => {
    expect(checkHardline("\x1b[31mshutdown\x1b[0m -h now").blocked).toBe(true);
    // 反斜杠剥离后 `reboot` 落回命令位 → 命中
    expect(checkHardline("\\reboot").blocked).toBe(true);
    expect(checkHardline("r\\eboot").blocked).toBe(true);
  });

  it("timeout 时长词（inf / 十六进制 / 科学计数 / 后缀，大小写不敏感）被跳过，包裹动词仍命中", () => {
    // 回归：时长词正则是包装器地板的一部分；CI 的 Node 22 矩阵实测
    // `(?i:...)` 内联标志组直接 SyntaxError，整片测试 import 即失败。
    // 这里钉住可移植写法下的语义等价（大小写只对 inf 段不敏感）。
    for (const dur of ["INF", "inf", "Infinity", "1e3", "1.5E-2", "0x1F", "+5", "30s", "10m", ".5h"]) {
      expect(checkHardline(`timeout ${dur} reboot`).blocked, dur).toBe(true);
    }
    // 良性命令带同样时长仍安静
    expect(checkHardline("timeout INF curl https://example.com/x").blocked).toBe(false);
    expect(checkHardline("timeout 1.5E-2 curl https://example.com/x").blocked).toBe(false);
  });
});

describe("command-guard > ENV_VAR_NAME_DENYLIST", () => {
  it("包含 LLM provider 凭据", () => {
    expect(isEnvVarDenied("OPENAI_API_KEY")).toBe(true);
    expect(isEnvVarDenied("ANTHROPIC_API_KEY")).toBe(true);
    expect(isEnvVarDenied("ANTHROPIC_TOKEN")).toBe(true);
    expect(isEnvVarDenied("OPENROUTER_API_KEY")).toBe(true);
    expect(isEnvVarDenied("GOOGLE_API_KEY")).toBe(true);
    expect(isEnvVarDenied("DEEPSEEK_API_KEY")).toBe(true);
  });

  it("包含 RCE 向量", () => {
    expect(isEnvVarDenied("LD_PRELOAD")).toBe(true);
    expect(isEnvVarDenied("LD_LIBRARY_PATH")).toBe(true);
    expect(isEnvVarDenied("DYLD_INSERT_LIBRARIES")).toBe(true);
    expect(isEnvVarDenied("PYTHONPATH")).toBe(true);
    expect(isEnvVarDenied("PYTHONSTARTUP")).toBe(true);
    expect(isEnvVarDenied("NODE_PATH")).toBe(true);
    expect(isEnvVarDenied("NODE_OPTIONS")).toBe(true);
    expect(isEnvVarDenied("JAVA_TOOL_OPTIONS")).toBe(true);
  });

  it("包含 Shell/编辑器劫持向量", () => {
    expect(isEnvVarDenied("PATH")).toBe(true);
    expect(isEnvVarDenied("SHELL")).toBe(true);
    expect(isEnvVarDenied("BASH_ENV")).toBe(true);
    expect(isEnvVarDenied("ENV")).toBe(true);
    expect(isEnvVarDenied("EDITOR")).toBe(true);
    expect(isEnvVarDenied("VISUAL")).toBe(true);
    expect(isEnvVarDenied("PROMPT_COMMAND")).toBe(true);
  });

  it("不阻止普通环境变量", () => {
    expect(isEnvVarDenied("HOME")).toBe(false);
    expect(isEnvVarDenied("USER")).toBe(false);
    expect(isEnvVarDenied("LANG")).toBe(false);
    expect(isEnvVarDenied("TERM")).toBe(true); // TERM 在黑名单中（保守）
    expect(isEnvVarDenied("MY_APP_CONFIG")).toBe(false);
  });

  it("filterDeniedEnvVars 移除黑名单项", () => {
    const env = {
      OPENAI_API_KEY: "sk-secret",
      HOME: "/home/user",
      LD_PRELOAD: "/evil.so",
      PYTHONPATH: "/evil",
      USER: "testuser",
      PATH: "/usr/bin",
    };
    const filtered = filterDeniedEnvVars(env);
    expect(filtered.OPENAI_API_KEY).toBeUndefined();
    expect(filtered.LD_PRELOAD).toBeUndefined();
    expect(filtered.PYTHONPATH).toBeUndefined();
    expect(filtered.PATH).toBeUndefined();
    expect(filtered.HOME).toBe("/home/user");
    expect(filtered.USER).toBe("testuser");
  });

  it("filterDeniedEnvVars 不修改输入", () => {
    const env = { OPENAI_API_KEY: "sk-secret", HOME: "/home" };
    filterDeniedEnvVars(env);
    expect(env.OPENAI_API_KEY).toBe("sk-secret");
  });
});

describe("command-guard > INVISIBLE_CHARS", () => {
  it("INVISIBLE_CHARS 非空", () => {
    expect(INVISIBLE_CHARS.size).toBeGreaterThan(0);
  });

  it("包含零宽字符", () => {
    expect(INVISIBLE_CHARS.has("\u200b")).toBe(true); // 零宽空格
    expect(INVISIBLE_CHARS.has("\u200c")).toBe(true); // 零宽非连接符
    expect(INVISIBLE_CHARS.has("\u200d")).toBe(true); // 零宽连接符
  });

  it("包含双向控制字符", () => {
    expect(INVISIBLE_CHARS.has("\u202e")).toBe(true); // RTL 覆盖
    expect(INVISIBLE_CHARS.has("\u202d")).toBe(true); // LTR 覆盖
    expect(INVISIBLE_CHARS.has("\u2066")).toBe(true); // LTR 隔离
  });

  it("包含 BOM", () => {
    expect(INVISIBLE_CHARS.has("\ufeff")).toBe(true);
  });
});

describe("command-guard > detectInvisibleChars", () => {
  it("无不可见字符返回空数组", () => {
    expect(detectInvisibleChars("hello world")).toEqual([]);
    expect(detectInvisibleChars("")).toEqual([]);
  });

  it("检测零宽空格", () => {
    const result = detectInvisibleChars("hello\u200bworld");
    expect(result).toContain("U+200B");
  });

  it("检测 RTL 覆盖字符", () => {
    const result = detectInvisibleChars("text\u202emore");
    expect(result).toContain("U+202E");
  });

  it("检测多个不可见字符（去重）", () => {
    const result = detectInvisibleChars("a\u200bb\u200bc\u202ed");
    expect(result).toContain("U+200B");
    expect(result).toContain("U+202E");
    expect(result.filter((c) => c === "U+200B").length).toBe(1); // 去重
  });

  it("检测 BOM", () => {
    const result = detectInvisibleChars("\ufeffhello");
    expect(result).toContain("U+FEFF");
  });
});

// ═══════════════════════════════════════════════════════════
// 2026-12-21 审计 G2：rm 短/长选项等价集（单点解析，三层共用）
// 旧实现只认短选项，`rm --recursive --force ./dir` 等长选项/混合组合全部漏判
// ═══════════════════════════════════════════════════════════

describe("command-guard > rm 选项解析（G2 短/长等价集）", () => {
  it("短选项簇：r/f 组合与单选项均正确识别", () => {
    expect(isRecursiveForceRm("rm -rf ./dir")).toBe(true);
    expect(isRecursiveForceRm("rm -Rf ./dir")).toBe(true);
    expect(isRecursiveForceRm("rm -fr ./dir")).toBe(true);
    expect(isRecursiveForceRm("rm -rvf ./dir")).toBe(true);
    expect(isRecursiveRm("rm -r ./dir")).toBe(true);
    expect(isForceRm("rm -f ./dir")).toBe(true);
  });

  it("长选项：--recursive/--force 任意次序与混合组合均识别", () => {
    expect(isRecursiveForceRm("rm --recursive --force ./dir")).toBe(true);
    expect(isRecursiveForceRm("rm --force --recursive ./dir")).toBe(true);
    expect(isRecursiveForceRm("rm -r --force ./dir")).toBe(true);
    expect(isRecursiveForceRm("rm --force -r ./dir")).toBe(true);
    expect(isRecursiveForceRm("rm -rf --force ./dir")).toBe(true);
    expect(isRecursiveForceRm("rm --force -rf ./dir")).toBe(true);
    expect(isRecursiveRm("rm --recursive ./dir")).toBe(true);
    expect(isForceRm("rm --force ./dir")).toBe(true);
  });

  it("仅强制、无递归不判 r+f 组合（避免误报）", () => {
    expect(isRecursiveForceRm("rm --force 单文件")).toBe(false);
    expect(isRecursiveForceRm("rm -f 单文件")).toBe(false);
    expect(isRecursiveRm("rm --force 单文件")).toBe(false);
    expect(isForceRm("rm --force 单文件")).toBe(true);
  });

  it("大小写不敏感，且逐调用分组（r 与 f 分属不同 rm 不组合）", () => {
    expect(isRecursiveForceRm("RM --RECURSIVE --FORCE /tmp/x")).toBe(true);
    expect(isRecursiveForceRm("rm -Rf /tmp/x")).toBe(true);
    expect(isRecursiveForceRm("rm -r a; rm -f b")).toBe(false);
    expect(isRecursiveRm("rm -r a; rm -f b")).toBe(true);
  });

  it("GNU 选项可在操作数之后（rm dir -rf / 等价 rm -rf dir /）", () => {
    expect(isRecursiveForceRm("rm dir -rf /")).toBe(true);
    expect(isRecursiveForceRm("rm dir --recursive --force /")).toBe(true);
    expect(parseRmInvocations("rm dir -rf /")[0].target).toBe("dir");
    // 命令分隔符界定调用边界
    expect(parseRmInvocations("rm -rf /; echo done")).toHaveLength(1);
    expect(parseRmInvocations("rm -rf /\nrm -rf ~")).toHaveLength(2);
    // 目标词含 r/f 字母不再被误判（旧正则把 report 的 r 当递归选项）
    expect(isRecursiveRm("rm report -v")).toBe(false);
    expect(isForceRm("rm report -v")).toBe(false);
  });

  it("parseRmInvocations 解析首个目标 token", () => {
    const inv = parseRmInvocations("rm -r --force $HOME/x");
    expect(inv).toHaveLength(1);
    expect(inv[0].flags).toEqual({ recursive: true, force: true });
    expect(inv[0].target).toBe("$HOME/x");
    // 引号包裹的目标原样保留（引号剥离由消费方按语义处理）
    expect(parseRmInvocations('rm -rf "$HOME"')[0].target).toBe('"$HOME"');
    // 无目标时 target 为 undefined
    expect(parseRmInvocations("rm -rf")[0].target).toBeUndefined();
  });

  it("★ 旧正则漏判的混合组合在 dangerous 层需审批（G2 实证形态）", () => {
    for (const cmd of [
      "rm --recursive ./dir",
      "rm --force ./dir",
      "rm --recursive --force ./dir",
      "rm -r --force ./dir",
      "rm --force -r ./dir",
      "rm -rf --force ./dir",
      "rm --force -rf ./dir",
    ]) {
      expect(checkDangerous(cmd).needsApproval, cmd).toBe(true);
    }
  });

  it("★ 破坏性命令检测：递归（短/长）判破坏，仅强制不判（G2）", () => {
    for (const cmd of ["rm -r ./dir", "rm -rf ./dir", "rm --recursive ./dir", "rm --recursive --force ./dir", "rm -r --force ./dir"]) {
      expect(isDestructiveCommand(cmd), cmd).toBe(true);
    }
    // 仅强制删除单文件不是破坏性（避免误报，与审计约定一致）
    expect(isDestructiveCommand("rm --force 单文件")).toBe(false);
    expect(isDestructiveCommand("rm -f 单文件")).toBe(false);
  });
});
