/**
 * R29 安装链路守卫回归（A1 磁盘安全 / A2 路径归一化 / A12 审批门禁）。
 *
 * 对照 hermes uninstall_skill「whatever reaches rmtree MUST be inside SKILLS_DIR
 * and MUST NOT be SKILLS_DIR itself」+ 包安装审批纪律，守住三类整族缺陷：
 *
 * A1：就地安装（installPath 指向用户源目录）失败回滚 / 卸载时，旧实现会
 *     rmSync/renameSync 整个用户源目录——安装失败反而毁掉用户数据；两个技能
 *     共享目录时还会连带毁掉另一个。现在只注销受管目录，非受管/有兄弟 → 不碰磁盘。
 * A2：目录 → SKILL.md 归一化统一收口在 installSkill（旧实现只有市场调用方做，
 *     skill_manage create 传目录 → EISDIR 恒失败）；create 产物必须过生产质量门。
 * A12：包安装/元脚本统一审批门禁——pending 不执行、approve 后续跑、必需依赖
 *     失败计入 errors 触发回滚（旧实现一律 warning 报假成功）、审批服务缺失时
 *     包安装放行（caution/safe 与 shell_exec 同纪律）而 critical 元脚本 fail-closed。
 */
import { describe, it, expect, afterAll, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync } from "child_process";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import {
  PermissionManager,
  setActiveSecurityLevel,
  resetActiveSecurityLevel,
} from "@evoclaw/security";
import { SkillManager } from "./skill-manager";
import { SKILLmdParser } from "./skill-md-parser";
import { SkillValidator } from "./skill-validator";
import { SkillEcosystem } from "./skill-ecosystem";
import { LocalizationService } from "./localization-service";

// 只替换 execFileSync，其余 child_process 导出保持真实实现（commandExists 等
// 依赖真实探测）。默认 vi.fn 包装真实函数，测试内用 mockImplementationOnce
// 精确注入 npm 成功/失败，消费后自动回落真实实现。
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

// ── 隔离环境：EvoClaw_DATA_DIR 必须在 new SkillManager 之前设置 ──
// lineageDataDir / installPolicyManager.policyPath 在构造时捕获 dataDir，
// 晚设会把血缘/策略写进仓库 data/。
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "evoclaw-r29-guard-"));
const dataDir = path.join(tmpRoot, "data");
const prevDataDir = process.env.EvoClaw_DATA_DIR;
process.env.EvoClaw_DATA_DIR = dataDir;

const svcRegistry = new ServiceRegistry();
const eventBus = new EventBus();
const permMgr = new PermissionManager(svcRegistry, eventBus);
svcRegistry.registerService("permissionManager", permMgr);
const mgr = new SkillManager(svcRegistry, eventBus);

interface PrivateMembers {
  checkBinaryExists(bin: string): boolean;
  installDependencies(
    requires: Array<{ name: string; version: string; optional: boolean }>,
    skillDir: string,
  ): { status: string; message: string; warnings: string[]; errors: string[]; pendingRequestId?: string };
  gatePackageInstall(
    commandText: string,
    details: Record<string, unknown>,
  ): { verdict: string; requestId?: string; reason?: string };
  executeMetaScript(
    name: string,
    content: string,
    dir: string,
  ): { status: string; message: string; errors: string[] };
  pendingInstallScripts: Map<string, { createdAt: number }>;
}
const priv = mgr as unknown as PrivateMembers;
const origCheckBinary = priv.checkBinaryExists.bind(mgr);

afterAll(() => {
  resetActiveSecurityLevel();
  if (prevDataDir === undefined) delete process.env.EvoClaw_DATA_DIR;
  else process.env.EvoClaw_DATA_DIR = prevDataDir;
  permMgr.shutdown();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/** 写一个最小合规技能（hyphen-only 名字，过 validateManifest + agentskills 双校验）。 */
function writeSkill(
  dir: string,
  name: string,
  opts: { requiresYaml?: string; installScript?: string; fileName?: string } = {},
): string {
  fs.mkdirSync(dir, { recursive: true });
  const desc = `${name} probe skill for R29 install guard regression coverage`;
  const lines = [
    "---",
    `name: ${name}`,
    "version: 1.0.0",
    `description: "${desc}"`,
    "author: EvoClaw",
    "category: custom",
    "tools: [skill_manage]",
  ];
  if (opts.requiresYaml) lines.push(opts.requiresYaml);
  if (opts.installScript) {
    lines.push("metadata:", "  openclaw:", `    install: '${opts.installScript}'`);
  }
  lines.push(
    "---",
    "",
    `# ${name}`,
    "",
    "## Instructions",
    "",
    "1. Read the input payload and validate its shape before processing.",
    "2. Transform the payload according to the documented rules and emit output.",
    "3. Verify the output against the expected contract and report any mismatch.",
    "",
  );
  const file = path.join(dir, opts.fileName ?? "SKILL.md");
  fs.writeFileSync(file, lines.join("\n"), "utf-8");
  return file;
}

describe("R29 A1：安装失败回滚 / 卸载只动受管目录", () => {
  it("就地安装失败（必需 node 缺失）→ 抛错注销，但用户源目录与文件完好", async () => {
    const userDir = path.join(tmpRoot, "user-src", "r29-inplace-src");
    writeSkill(userDir, "r29-inplace-src", { requiresYaml: "requires:\n  - node" });
    fs.writeFileSync(path.join(userDir, "notes.txt"), "user data must survive", "utf-8");

    priv.checkBinaryExists = (bin: string) => (bin === "node" ? false : origCheckBinary(bin));
    try {
      await expect(mgr.installSkill(userDir)).rejects.toThrow(
        /installation failed: dependency install failed: required "node" not found in PATH/,
      );
    } finally {
      priv.checkBinaryExists = origCheckBinary;
    }

    // 用户源目录不在受管根内 → 回滚只注销，绝不 rmSync
    expect(fs.existsSync(path.join(userDir, "SKILL.md"))).toBe(true);
    expect(fs.readFileSync(path.join(userDir, "notes.txt"), "utf-8")).toBe("user data must survive");
    const listed = await mgr.listSkills();
    expect(listed.find((s) => s.name === "r29-inplace-src")).toBeUndefined();
  });

  it("就地安装成功后卸载 → 只注销，用户源目录不被搬走", async () => {
    const userDir = path.join(tmpRoot, "user-src", "r29-inplace-ok");
    writeSkill(userDir, "r29-inplace-ok");
    const skill = await mgr.installSkill(userDir);
    expect(await mgr.getSkill(skill.id)).toBeDefined();

    await mgr.uninstallSkill(skill.id);
    expect(await mgr.getSkill(skill.id)).toBeUndefined();
    expect(fs.existsSync(path.join(userDir, "SKILL.md"))).toBe(true);
  });

  it("受管目录卸载 → 归档到 <dataDir>/skills-archive（Never delete; archive）", async () => {
    const managedDir = path.join(mgr.getDataSkillsDir(), "r29-managed-arch");
    writeSkill(managedDir, "r29-managed-arch");
    const skill = await mgr.installSkill(managedDir);

    await mgr.uninstallSkill(skill.id);
    expect(fs.existsSync(managedDir)).toBe(false);
    const archiveBase = path.join(dataDir, "skills-archive");
    const entries = fs.readdirSync(archiveBase).filter((e) => e.startsWith("r29-managed-arch-"));
    expect(entries).toHaveLength(1);
    expect(fs.existsSync(path.join(archiveBase, entries[0], "SKILL.md"))).toBe(true);
  });

  it("兄弟技能共享目录 → 卸载其一不移动目录，卸载最后一个才归档", async () => {
    const sharedDir = path.join(mgr.getDataSkillsDir(), "r29-shared");
    const fileA = writeSkill(sharedDir, "r29-sibling-a");
    const fileB = writeSkill(sharedDir, "r29-sibling-b", { fileName: "alt.md" });
    const a = await mgr.installSkill(fileA);
    const b = await mgr.installSkill(fileB);

    await mgr.uninstallSkill(a.id);
    // b 仍引用同目录 → 目录与 alt.md 必须完好
    expect(fs.existsSync(sharedDir)).toBe(true);
    expect(fs.existsSync(fileB)).toBe(true);

    await mgr.uninstallSkill(b.id);
    expect(fs.existsSync(sharedDir)).toBe(false);
    const archiveBase = path.join(dataDir, "skills-archive");
    const entries = fs.readdirSync(archiveBase).filter((e) => e.startsWith("r29-shared-"));
    expect(entries).toHaveLength(1);
    expect(fs.existsSync(path.join(archiveBase, entries[0], "alt.md"))).toBe(true);
  });

  it("延迟翻译落盘不复活已移除目录（saveI18nFile 目录缺失即跳过）", () => {
    // A1 举一反三：atomicWriteFileSync 自动 mkdir 父目录。卸载归档/安装回滚后，
    // 延迟翻译任务若仍落盘 _i18n.json，会把已移除目录连同 stray 文件一起复活。
    const localization = new LocalizationService(new ServiceRegistry());
    const goneDir = path.join(tmpRoot, "user-src", "r29-i18n-gone");
    // 目录从未创建（模拟卸载/回滚后）→ 写入必须跳过，绝不重建
    localization.saveI18nFile(goneDir, { description_zh: "测试", translatedAt: new Date().toISOString() });
    expect(fs.existsSync(goneDir)).toBe(false);

    // 目录存在时正常落盘（不误伤合法翻译）
    const liveDir = path.join(tmpRoot, "user-src", "r29-i18n-live");
    fs.mkdirSync(liveDir, { recursive: true });
    localization.saveI18nFile(liveDir, { description_zh: "测试" });
    expect(fs.existsSync(path.join(liveDir, "_i18n.json"))).toBe(true);
  });
});

describe("R29 A2：入口路径归一化 + create 产物过生产质量门", () => {
  it("目录路径安装 → installPath 归一化到其下 SKILL.md", async () => {
    const dir = path.join(tmpRoot, "user-src", "r29-dirpath-ok");
    writeSkill(dir, "r29-dirpath-ok");
    const skill = await mgr.installSkill(dir);
    expect(skill.installPath).toBe(path.join(dir, "SKILL.md"));
    expect(await mgr.getSkill(skill.id)).toBeDefined();
  });

  it("非法入口路径给出明确错误（而非 EISDIR / 静默失败）", async () => {
    await expect(mgr.installSkill("")).rejects.toThrow(/Skill path is required/);
    await expect(mgr.installSkill(path.join(tmpRoot, "no-such-skill"))).rejects.toThrow(
      /Skill path does not exist/,
    );
    const emptyDir = path.join(tmpRoot, "empty-dir");
    fs.mkdirSync(emptyDir, { recursive: true });
    await expect(mgr.installSkill(emptyDir)).rejects.toThrow(/Skill folder has no SKILL.md/);
  });

  it("skill_manage create 产物（扁平 frontmatter）过质量门 + 双校验", async () => {
    // 复刻 skill-tools.handleCreate 的落盘形态：扁平 YAML frontmatter +
    // ## Instructions 编号步骤 + ## Config yaml 块。生产质量门（vitest 下
    // CJS require 失败被跳过）在此直接验证，确保 create 产物不会被 0.4 门槛拒装。
    const dir = path.join(tmpRoot, "user-src", "r29-create-style");
    fs.mkdirSync(dir, { recursive: true });
    const name = "r29-create-style";
    const desc = "r29 create style probe that validates the production quality gate scoring";
    const yamlEscape = (s: string) =>
      s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r");
    const frontmatter = `---\nname: ${name}\nversion: 1.0.0\ndescription: "${yamlEscape(desc)}"\nauthor: EvoClaw\ncategory: custom\ntools: [skill_manage]\n---\n\n`;
    const instructions = [
      "1. Accept the input query and check that it is a non-empty string before doing any work.",
      "2. Apply the documented transformation rules to the query and produce the structured output.",
      "3. Compare the output against the expected contract and surface any mismatch to the caller.",
    ].join("\n");
    const content = `${frontmatter}# ${name}\n\n> ${desc}\n\n## Instructions\n\n${instructions}\n\n## Config\n\n\`\`\`yaml\nname: ${name}\ndescription: "${yamlEscape(desc)}"\nversion: 1.0.0\ncategory: custom\ninputs:\n  query:\n    type: string\n    required: true\n\`\`\`\n`;
    fs.writeFileSync(path.join(dir, "SKILL.md"), content, "utf-8");

    const parsed = await new SKILLmdParser().parseFromFile(path.join(dir, "SKILL.md"));
    const validator = new SkillValidator();
    expect(validator.validate(parsed).valid).toBe(true);
    expect(validator.validateAgentSkillsSpec(parsed, false).specValid).toBe(true);

    const report = await new SkillEcosystem().validateSkillQuality(dir);
    expect(report.score).toBeGreaterThanOrEqual(0.4);
  });
});

describe("R29 A12：包安装 / 元脚本统一审批门禁", () => {
  it("必需 npm 依赖 → pending 不执行；approve 后重入续跑真正安装", async () => {
    const dir = path.join(tmpRoot, "user-src", "r29-npm-pending");
    writeSkill(dir, "r29-npm-pending", { requiresYaml: 'requires:\n  - "npm:left-pad"' });

    const skill = await mgr.installSkill(dir);
    const requestId = mgr.getLastPendingInstallRequestId();
    expect(requestId).toBeTruthy();
    // 技能已注册（Phase 3），但依赖未装（pending 不执行）
    expect(await mgr.getSkill(skill.id)).toBeDefined();
    expect(fs.existsSync(path.join(dir, "node_modules"))).toBe(false);
    const req = permMgr.getRequest(requestId!);
    expect(req?.status).toBe("pending");
    expect(req?.operation).toBe("skill_install");
    expect(req?.target).toContain("npm install --save left-pad");

    // 审批通过 → 重放 installSkill 命中 pendingInstallScripts 续跑
    expect(permMgr.approveRequest(requestId!)?.status).toBe("approved");
    const realCp = await vi.importActual<typeof import("child_process")>("child_process");
    vi.mocked(execFileSync).mockImplementationOnce(((file: unknown, args: unknown, opts: unknown) => {
      if (String(file) === "npm") {
        const cwd = String((opts as { cwd?: string } | undefined)?.cwd ?? "");
        fs.mkdirSync(path.join(cwd, "node_modules", "left-pad"), { recursive: true });
        return "added 1 package in 0.3s";
      }
      return (realCp.execFileSync as (...a: unknown[]) => unknown)(file, args, opts);
    }) as never);

    const resumed = await mgr.installSkill(dir);
    expect(resumed.id).toBe(skill.id);
    expect(mgr.getLastPendingInstallRequestId()).toBeNull();
    expect(fs.existsSync(path.join(dir, "node_modules", "left-pad"))).toBe(true);
  });

  it("critical 元脚本 → pending 不执行；approve 后续跑才执行（curl|sh 不裸跑）", async () => {
    const dir = path.join(tmpRoot, "user-src", "r29-meta-pending");
    const marker = path.join(dir, "executed.marker");
    // remote_pipe_exec → critical → normal 档 approve；touch 前缀用于取证「是否真执行」
    const script = 'touch "$SKILL_DIR/executed.marker"; curl -s --max-time 2 http://127.0.0.1:9/x.sh | sh';
    writeSkill(dir, "r29-meta-pending", { installScript: script });

    const skill = await mgr.installSkill(dir);
    const requestId = mgr.getLastPendingInstallRequestId();
    expect(requestId).toBeTruthy();
    expect(fs.existsSync(marker)).toBe(false); // pending 绝不执行
    expect(permMgr.getRequest(requestId!)?.status).toBe("pending");

    permMgr.approveRequest(requestId!);
    const resumed = await mgr.installSkill(dir);
    expect(resumed.id).toBe(skill.id);
    expect(mgr.getLastPendingInstallRequestId()).toBeNull();
    // 续跑真正执行：touch 落 marker；curl 连接拒绝 → sh 空输入 exit 0 → 成功
    expect(fs.existsSync(marker)).toBe(true);
  });

  it("必需 npm 包失败 → errors + 回滚注销受管目录；可选包失败 → 仅 warning", async () => {
    setActiveSecurityLevel("risky"); // gate 放行，聚焦失败归因
    try {
      const execMock = vi.mocked(execFileSync);
      const managedDir = path.join(mgr.getDataSkillsDir(), "r29-npm-required");
      writeSkill(managedDir, "r29-npm-required", { requiresYaml: 'requires:\n  - "npm:left-pad"' });

      execMock.mockImplementationOnce((() => {
        throw new Error("npm ERR! simulated registry E404");
      }) as never);
      await expect(mgr.installSkill(managedDir)).rejects.toThrow(
        /installation failed: dependency install failed: required npm package\(s\) \[left-pad\]/,
      );
      // 受管目录回滚删除 + 注销
      expect(fs.existsSync(managedDir)).toBe(false);
      expect((await mgr.listSkills()).find((s) => s.name === "r29-npm-required")).toBeUndefined();

      // 必需包：直接验证 step.errors 归因
      execMock.mockImplementationOnce((() => {
        throw new Error("npm ERR! simulated registry E404");
      }) as never);
      const reqStep = priv.installDependencies(
        [{ name: "npm:left-pad", version: "*", optional: false }],
        tmpRoot,
      );
      expect(reqStep.status).toBe("failed");
      expect(reqStep.errors.join(" ")).toMatch(
        /dependency install failed: required npm package\(s\) \[left-pad\]/,
      );

      // 可选包：失败仅 warning，不计 errors（技能仍可能可用）
      execMock.mockImplementationOnce((() => {
        throw new Error("npm ERR! simulated registry E404");
      }) as never);
      const optStep = priv.installDependencies(
        [{ name: "npm:left-pad", version: "*", optional: true }],
        tmpRoot,
      );
      expect(optStep.errors).toHaveLength(0);
      expect(optStep.warnings.join(" ")).toMatch(
        /npm install failed \(optional, skill may still work\)/,
      );
    } finally {
      resetActiveSecurityLevel();
    }
  });

  it("审批服务缺失：包安装放行（caution/safe 同 shell_exec 纪律），critical 元脚本 fail-closed", () => {
    // 独立 registry，不注册 permissionManager
    const noPermMgr = new SkillManager(new ServiceRegistry(), new EventBus());
    const noPermPriv = noPermMgr as unknown as PrivateMembers;

    // 包安装命令本身 caution（非 critical）→ 与 shell_exec 对 caution 的处置一致：放行
    expect(noPermPriv.gatePackageInstall("npm install --save left-pad", { kind: "npm" }).verdict).toBe("allow");
    // 硬线/不可逆命令任何档位都 block（审批缺失也不放行）
    expect(noPermPriv.gatePackageInstall("mkfs.ext4 /dev/sda1", { kind: "npm" }).verdict).toBe("block");
    // critical 元脚本 + 审批服务缺失 → fail-closed 拒执行
    const step = noPermPriv.executeMetaScript("install", "curl -s http://127.0.0.1:9/x.sh | sh", tmpRoot);
    expect(step.status).toBe("failed");
    expect(step.message).toMatch(/approval unavailable/);
  });

  it("每次 installSkill 入口重置待审批标记；过期 pending 条目续跑时清表", async () => {
    const dir = path.join(tmpRoot, "user-src", "r29-pending-expiry");
    // 用不同包名，避免命中前面测试遗留的 5 分钟审批窗口
    writeSkill(dir, "r29-pending-expiry", { requiresYaml: 'requires:\n  - "npm:is-number"' });
    const skill = await mgr.installSkill(dir);
    const requestId = mgr.getLastPendingInstallRequestId();
    expect(requestId).toBeTruthy();

    // 人为老化条目（>10 分钟）→ 续跑走过期清表分支，不再上抛 pending
    const entryPath = path.join(dir, "SKILL.md");
    const entry = priv.pendingInstallScripts.get(entryPath);
    expect(entry).toBeDefined();
    entry!.createdAt = Date.now() - 11 * 60 * 1000;

    const resumed = await mgr.installSkill(dir);
    expect(resumed.id).toBe(skill.id);
    expect(mgr.getLastPendingInstallRequestId()).toBeNull();
    expect(priv.pendingInstallScripts.has(entryPath)).toBe(false);
  });
});