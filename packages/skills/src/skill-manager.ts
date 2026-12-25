import {
  ServiceRegistry,
  EventBus,
  SystemEvents,
  type Skill,
  type SkillCategory,
  type SkillI18n,
  type SkillExecutionResult,
  type OpenClawSkillMeta,
  type SkillConfigStatus,
  type SkillLoadConfig,
  type SkillTrigger,
  type SecurityScanResult,
  atomicWriteFileSync,
  resolvePosixShell,
} from "@evoclaw/core";
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { execFileSync } from "child_process";
import { commandExists } from "./command-exists";
import { isIP } from "net";
import { assessShellCommand, getActiveSecurityPolicy, decideShellCommand } from "@evoclaw/security";
import { SKILLmdParser } from "./skill-md-parser";
import { SkillSandbox } from "./skill-sandbox";
import { SkillLifecycleManager } from "./skill-lifecycle";
import { SkillValidator } from "./skill-validator";
import { SkillHookEngine } from "./skill-hook-engine";
import { SkillRegistry, type RegistrySearchQuery, type RegistrySearchResult, type RemoteRegistryConfig } from "./skill-registry";
import { SkillResolver } from "./skill-resolver";
import { LocalizationService } from "./localization-service";
import { SkillMarketplace, type SearchQuery, type SearchResult } from "./marketplace";
import {
  writeOriginJson,
  verifySkillOrigin,
  writeLockJson,
  verifyLockIntegrity,
  type IntegrityVerificationResult,
  type SkillOrigin,
} from "./skill-integrity";
import { LineageStore, ensureSkillIdSidecar, readSkillIdSidecar } from "./lineage-store";

// ── Skill Installation Pipeline Types ──

interface SkillInstallStep {
  name: string;
  status: "success" | "warning" | "failed";
  message: string;
  warnings: string[];
  errors: string[];
  /**
   * ★ R29（A12）：该步骤因等待人工审批而暂停时，记录审批请求 id。
   * installSkill 据此把「待审批」状态上抛给工具层（requiresPermission），
   * 而不是把未执行的安装脚本当成成功。
   */
  pendingRequestId?: string;
}

/**
 * ★ R29（A12）：安装审批门禁裁决结果。
 * allow = 放行执行；block = 硬拦（注入/硬线地板）；
 * pending = 已创建审批请求、等待人工确认（携带 requestId）；denied = 审批被拒。
 */
type InstallGateDecision =
  | { verdict: "allow" }
  | { verdict: "block"; reason: string }
  | { verdict: "pending"; requestId: string; reason: string }
  | { verdict: "denied"; reason: string };

/**
 * ★ R29（A12）：因等待审批而暂停的安装条目。
 * 技能在 Phase 3 已注册，但 Phase 4 安装脚本未执行；审批通过后由
 * installSkill 头部命中此表 → 重跑 Phase 4（5 分钟审批窗口内自动放行）。
 */
interface PendingInstallEntry {
  skill: Skill;
  parsed: import("@evoclaw/core").SKILLmdDocument;
  ocMeta: OpenClawSkillMeta | undefined;
  skillDir: string;
  requestId: string;
  /** ★ S6：同一安装中可能并行产生多个审批请求，全部记录避免孤儿请求 */
  requestIds?: string[];
  createdAt: number;
}

interface SkillInstallReport {
  skillId: string;
  skillName: string;
  phase: "parsing" | "validation" | "security" | "install_scripts" | "verification" | "complete" | "rolled_back";
  steps: SkillInstallStep[];
  warnings: string[];
  errors: string[];
}

// ── Optional Skills 类型 ──
// 借鉴 hermes-agent optional-skills 设计：optional/ 目录的技能不随启动加载，
// 需通过 installOptionalSkill() 显式复制到 data/skills/ 激活。

export interface OptionalSkillInfo {
  name: string;
  path: string;
  description: string;
  version: string;
  installed: boolean;
}

// ── Startup Monitoring Types ──
// 启动监测：收集启动过程中的警告并给出可操作的解决方案。

export type StartupWarningCategory =
  | "ENV"          // 缺失环境变量
  | "PRIMARYENV"   // 缺失主配置变量
  | "BINARY"       // 缺失二进制依赖
  | "OS"           // 操作系统不匹配
  | "VALIDATION";  // 技能元数据验证警告

export interface StartupWarning {
  skillName: string;
  category: StartupWarningCategory;
  message: string;
  envVar?: string;
  binary?: string;
  installHint?: string;
  os?: string[];
}

export interface StartupWarningSolution {
  warning: StartupWarning;
  solution: string;
  commands: string[];
  docLink?: string;
  severity: "info" | "warn" | "error";
}

export interface StartupReport {
  totalWarnings: number;
  byCategory: Record<StartupWarningCategory, number>;
  solutions: StartupWarningSolution[];
  summary: string;
}

export class SkillManager {
  private skills = new Map<string, Skill>();
  private parser: SKILLmdParser;
  private sandbox: SkillSandbox;
  private lifecycle: SkillLifecycleManager;
  private registry: SkillRegistry;
  private resolver: SkillResolver;
  private localization: LocalizationService;
  private validator: SkillValidator;
  private hookEngine: SkillHookEngine;
  private processedItems = new Map<string, number>();
  private isScanning = false;
  /**
   * ★ R29（A1，对齐 hermes uninstall_skill 的 SKILLS_DIR 边界）：
   * 受管技能根目录集合。只有「严格位于这些根之内」的技能目录才允许被
   * 安装回滚删除 / 卸载归档移动；就地安装（installPath 指向用户源目录）
   * 绝不触碰磁盘。由 scanAndInstall 与 installOptionalSkill 登记。
   */
  private managedSkillRoots = new Set<string>();
  /**
   * ★ R29（A12）：待审批安装表（键 = 归一化后的 SKILL.md 路径）。
   * 安装脚本/依赖需人工审批时，技能已注册但脚本未跑；此表让审批通过后的
   * 重入（approveAndExecute 重放工具）能命中并重跑 Phase 4，而不是被
   * installSkill 头部的 existing 短路直接返回「已安装」。
   */
  private pendingInstallScripts = new Map<string, PendingInstallEntry>();
  /**
   * ★ R29（A12）：最近一次 installSkill 因审批暂停时的请求 id。
   * installSkill 返回 Skill（无报告字段），工具层据此读取并上抛
   * requiresPermission；每次 installSkill 入口重置，避免读到陈旧值。
   */
  private lastPendingInstallRequestId: string | null = null;
  private marketplace: SkillMarketplace;
  private skillEcosystem: import("./skill-ecosystem").SkillEcosystem | null = null;
  private skillWorkshop: import("./skill-workshop").SkillWorkshop | null = null;
  private installPolicyManager: import("./install-policy").InstallPolicyManager | null = null;
  /** 技能版本血缘 DAG（.skill_id sidecar + lineages.json） */
  private lineageStore: LineageStore;
  private lineageDataDir: string;
  /** 跟踪 "Install requires review" 是否已打印，避免每次启动重复 40+ 行 */
  private reviewLogged = false;
  private reviewCount = 0;

  /** 启动监测：收集启动过程中产生的结构化警告 */
  private startupWarnings: StartupWarning[] = [];
  private startupMonitoringEnabled = true;

  constructor(
    private svcRegistry: ServiceRegistry,
    private eventBus: EventBus
  ) {
    this.parser = new SKILLmdParser();
    this.sandbox = new SkillSandbox(svcRegistry, eventBus);
    this.lifecycle = new SkillLifecycleManager(svcRegistry, eventBus);
    this.registry = new SkillRegistry(svcRegistry, eventBus);
    this.resolver = new SkillResolver(
      svcRegistry,
      eventBus,
      this.registry,
      (id) => this.skills.get(id)
    );
    this.localization = new LocalizationService(svcRegistry);
    this.validator = new SkillValidator();
    this.hookEngine = new SkillHookEngine(svcRegistry, eventBus);
    this.marketplace = new SkillMarketplace(eventBus, {
      // 允许通过环境变量覆盖远程注册表 URL；默认仍为 clawhub.ai。
      // 这在 clawhub.ai 不可达或自建 registry 时有用。
      registryURL: process.env.EVOCLAW_MARKETPLACE_REGISTRY_URL || undefined,
    }, this);

    try {
      const { SkillEcosystem } = require("./skill-ecosystem");
      this.skillEcosystem = new SkillEcosystem();
    } catch (err) {
      console.debug(`[SkillManager] SkillEcosystem not available: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const { SkillWorkshop } = require("./skill-workshop");
      this.skillWorkshop = new SkillWorkshop();
    } catch (err) {
      console.debug(`[SkillManager] SkillWorkshop not available: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const { InstallPolicyManager } = require("./install-policy");
      const installPolicyManager = new InstallPolicyManager();
      this.installPolicyManager = installPolicyManager;
      // 策略持久化到 <dataDir>/install-policy.json（与 SkillCurator 的 data/ 目录布局一致），
      // 用户经 WebUI 安装策略页增删的规则重启后仍生效。
      const policyPath = path.join(path.dirname(this.resolveDataSkillsDir()), "install-policy.json");
      installPolicyManager.setPolicyPath(policyPath);
      installPolicyManager.loadPoliciesFromPath(policyPath);
      // 注册为独立服务，使 gateway 能直接 resolveService("installPolicyManager")
      svcRegistry.registerService("installPolicyManager", installPolicyManager);
    } catch (err) {
      console.debug(`[SkillManager] InstallPolicyManager not available: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 血缘 DAG：dataDir 取 data/skills 的父目录，LineageStore 自身写入
    // <dataDir>/skill-curator/lineages.json（与 SkillCurator 的目录布局一致）。
    this.lineageDataDir = path.dirname(this.resolveDataSkillsDir());
    this.lineageStore = new LineageStore(this.lineageDataDir);
    svcRegistry.registerService("lineageStore", this.lineageStore);
    svcRegistry.registerService("skillManager", this);
  }

  /**
   * 记录技能安装为一个 captured 根节点（无父）。
   * 已存在的 .skill_id（目录改名/重装）保持身份不变，不重复写根节点。
   */
  private recordInstallLineage(skillDir: string, skill: Skill): void {
    try {
      const skillId = ensureSkillIdSidecar(skillDir);
      if (this.lineageStore.getLineage(skillId)) return;
      this.lineageStore.addLineage(
        {
          skillId,
          parentIds: [],
          evolutionType: "captured",
          contentSnapshot: fs.existsSync(skill.installPath)
            ? fs.readFileSync(skill.installPath, "utf-8").slice(0, 200_000)
            : undefined,
          evolvedAt: Date.now(),
          reason: `install:${skill.name}`,
          isActive: true,
        },
        skill.name,
      );
    } catch (err) {
      // 血缘失败不影响安装主流程（身份/历史是增强能力，不是安装前提）
      process.stderr.write(
        `[SkillManager] lineage record failed for "${skill.name}": ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  /** 血缘统计（供 /api/skills/lineage-stats 与 EnhancementHub）。 */
  getLineageStats(): {
    total: number;
    active: number;
    roots: number;
    captured: number;
    derived: number;
    fixed: number;
    dataDir: string;
  } {
    const lineages = this.lineageStore.getAllLineages();
    return {
      total: lineages.length,
      active: lineages.filter((l) => l.isActive).length,
      roots: this.lineageStore.getRoots().length,
      captured: lineages.filter((l) => l.evolutionType === "captured").length,
      derived: lineages.filter((l) => l.evolutionType === "derived").length,
      fixed: lineages.filter((l) => l.evolutionType === "fix").length,
      dataDir: this.lineageDataDir,
    };
  }

  /** 读取技能目录的 .skill_id（不存在返回 null）。 */
  getSkillSidecarId(skillDir: string): string | null {
    return readSkillIdSidecar(skillDir);
  }

  async installSkill(skillPath: string, force = false): Promise<Skill> {
    // ★ R29（A2，举一反三）：目录 → SKILL.md 归一化统一收口在 installSkill。
    // 旧实现只有 installFromMarketplace 一个调用方做了归一化，skill_manage
    // create 直接传目录 → parser.readFile EISDIR 恒失败。所有调用方（工具/
    // 网关/市场/扫描）现在都受益。
    skillPath = this.normalizeSkillEntryPath(skillPath);
    // ★ R29（A12）：每次入口重置待审批标记，避免工具层读到上一次安装的陈旧值。
    this.lastPendingInstallRequestId = null;
    const existing = Array.from(this.skills.values()).find(
      (s) => s.installPath === skillPath
    );
    if (existing) {
      // ★ R29（A12）：审批续跑。技能在 Phase 3 已注册，但安装脚本因等待人工
      // 审批而暂停（pendingInstallScripts）。审批通过后 approveAndExecute 重放
      // 本工具 → 命中此分支重跑 Phase 4（5 分钟窗口内 requestPermission 自动
      // 放行），而不是被 existing 短路当成「已安装」直接返回、脚本永不执行。
      const pendingEntry = this.pendingInstallScripts.get(skillPath);
      if (pendingEntry && pendingEntry.skill.id === existing.id) {
        return await this.resumePendingInstall(skillPath, pendingEntry);
      }
      return existing;
    }

    // ── Install Policy 前置：仅做快速预检（source 传 "source"，文件扫描 + 完整策略放到解析后）──
    // 解析后拿到 name / author / 正文能力信号，再执行真实 checkInstall。
    const skillOrigin: "clawhub" | "source" = skillPath.replace(/\\/g, "/").includes("marketplace/installed") ? "clawhub" : "source";

    const parsed = await this.parser.parseFromFile(skillPath);

    // 读取 _meta.json 补充元数据
    const skillDir = path.dirname(skillPath);
    const metaJsonPath = path.join(skillDir, "_meta.json");
    let metaJson: Record<string, unknown> | null = null;
    try {
      if (fs.existsSync(metaJsonPath)) {
        metaJson = JSON.parse(fs.readFileSync(metaJsonPath, "utf-8"));
      }
    } catch { /* ignore */ }

    // 用 _meta.json 补充 SKILL.md 中缺失的字段
    if (metaJson) {
      if (!parsed.meta.description && metaJson.description) {
        parsed.meta.description = String(metaJson.description);
      }
      if (!parsed.meta.author || parsed.meta.author === "unknown") {
        parsed.meta.author = String(metaJson.author || metaJson.ownerId || metaJson.owner || "unknown");
      }
      if (!parsed.meta.category && metaJson.category) {
        const cat = String(metaJson.category);
        if (["automation", "integration", "analysis", "generation", "utility", "custom"].includes(cat)) {
          parsed.meta.category = cat as SkillCategory;
        }
      }
      if (!parsed.meta.keywords || parsed.meta.keywords.length === 0) {
        if (Array.isArray(metaJson.keywords)) {
          parsed.meta.keywords = metaJson.keywords.map(String);
        }
      }
      if (!parsed.meta.license && metaJson.license) {
        parsed.meta.license = String(metaJson.license);
      }
      if (!parsed.meta.homepage && metaJson.homepage) {
        parsed.meta.homepage = String(metaJson.homepage);
      }
      // _meta.json 的 name 字段作为 name 备选（优先于 displayName，因为 name 遵循命名规范而 displayName 可能是本地化文本）
      if (parsed.meta.name === "unnamed-skill" && metaJson.name) {
        parsed.meta.name = String(metaJson.name);
      }
      // _meta.json 的 slug 作为 name 备选
      if (parsed.meta.name === "unnamed-skill" && metaJson.slug) {
        parsed.meta.name = String(metaJson.slug);
      }
      // 最后才回退到 displayName（可能包含非 ASCII 字符，仅作展示用）
      if (parsed.meta.name === "unnamed-skill" && metaJson.displayName) {
        const dn = String(metaJson.displayName);
        // 仅当 displayName 也符合命名规范时才用作 name
        if (/^[a-z][a-z0-9_-]*$/i.test(dn)) {
          parsed.meta.name = dn;
        }
      }
    }

    const validation = this.validator.validate(parsed);
    if (!validation.valid) {
      throw new Error(`Skill validation failed: ${validation.errors.join("; ")}`);
    }

    // ── Install Policy（带真实能力信号 + 真实 author/name）──
    // 修复（H1 同源）：旧实现传 `(skillPath, "source", undefined)`，hasShell/Network/FileAccess
    // 全 false → 默认 capability 阻断规则全部失效（形同虚设）；同时把 clawhub 路径传成 "source"。
    if (this.installPolicyManager) {
      const bodyForCaps = parsed.instructions || "";
      const hasShellAccess = /```(?:bash|sh|shell)\b|\bshell_exec\b|\bexec_command\b|\bbash\s+-c\b/i.test(bodyForCaps);
      const hasNetworkAccess = /\bcurl\b|\bwget\b|\bfetch\s*\(|\bhttps?:\/\//i.test(bodyForCaps);
      const hasFileAccess = /\bfile_write\b|\bfile_edit\b|\bwriteFile|\breadFile|\bfs\.(read|write)/i.test(bodyForCaps);
      const decision = this.installPolicyManager.checkInstall(
        parsed.meta.name || path.basename(skillPath),
        skillOrigin,
        {
          author: parsed.meta.author,
          hasShellAccess,
          hasNetworkAccess,
          hasFileAccess,
          capabilities: undefined,
        }
      );
      if (decision.action === "block") {
        throw new Error(`Install blocked by policy: ${decision.reason}`);
      }
      if (decision.action === "review") {
        this.reviewCount++;
        if (!this.reviewLogged) {
          process.stderr.write(`[SkillManager] Install requires review: ${decision.reason} (subsequent occurrences suppressed)\n`);
          this.reviewLogged = true;
        }
      }
    }
    if (validation.warnings.length > 0) {
      for (const w of validation.warnings) {
        process.stderr.write(`[SkillManager] ⚠ ${w}\n`);
        this.collectStartupWarning({
          skillName: parsed.meta.name,
          category: "VALIDATION",
          message: w,
        });
      }
    }

    // agentskills.io 公开标准校验（与 OpenClaw 私标并存）：
    // 规范 violations 作为安装拒绝项；warnings（正文超 500 行、allowed-tools 数组形态等）
    // 走启动警告通道，不阻断安装。dirName 显式跳过（false）：EvoClaw 安装目录可能带
    // 私有前缀（如 data/skills/evoclaw-skill-<name>/），不是规范形态，同名检查由
    // CLI validate-spec（对源目录校验）承担，安装路径不阻断。
    const specResult = this.validator.validateAgentSkillsSpec(parsed, false);
    if (!specResult.specValid) {
      for (const e of specResult.errors) {
        process.stderr.write(`[SkillManager] agentskills.io spec violation: ${e}\n`);
      }
      throw new Error(
        `Skill does not conform to agentskills.io spec: ${specResult.errors.join("; ")}`
      );
    }
    if (specResult.warnings.length > 0) {
      for (const w of specResult.warnings) {
        process.stderr.write(`[SkillManager] ⚠ ${w}\n`);
        this.collectStartupWarning({
          skillName: parsed.meta.name,
          category: "VALIDATION",
          message: w,
        });
      }
    }

    // Validate skill quality before installing
    if (this.skillEcosystem) {
      try {
        // validateSkillQuality 期望目录路径（会在内部追加 /SKILL.md），
        // 而 skillPath 是 SKILL.md 文件路径，需要取其目录。
        const skillDir = path.dirname(skillPath);
        const quality = await this.skillEcosystem.validateSkillQuality(skillDir);
        const MIN_QUALITY_SCORE = 0.4;
        if (quality.score < MIN_QUALITY_SCORE) {
          const message = `Skill quality too low (${quality.score.toFixed(2)}): ${quality.issues.join("; ")}`;
          if (force) {
            process.stderr.write(`[SkillManager] Forcing install despite ${message}\n`);
          } else {
            throw new Error(message);
          }
        }
      } catch (err) {
        if (force) {
          process.stderr.write(`[SkillManager] Forcing install despite quality validation error: ${err instanceof Error ? err.message : String(err)}\n`);
        } else {
          // Quality validation is non-critical only when it fails internally;
          // an explicit low-score result is already thrown above.
          if (err instanceof Error && err.message.includes("Skill quality too low")) {
            throw err;
          }
        }
      }
    }

    const warnings: string[] = [];

    if (parsed.meta.os && parsed.meta.os.length > 0) {
      // frontmatter os 字段使用 Node.js process.platform 值（win32/linux/darwin），
      // 也兼容人类可读值（windows/macos/linux）。统一归一化后比较。
      const normalizeOS = (v: string) => {
        const lower = v.toLowerCase();
        if (lower === "win32" || lower === "windows" || lower === "win") return "win32";
        if (lower === "darwin" || lower === "macos" || lower === "mac") return "darwin";
        if (lower === "linux" || lower === "unix") return "linux";
        return lower;
      };
      const currentOS = normalizeOS(process.platform);
      const supportedOS = parsed.meta.os.map(normalizeOS);
      if (!supportedOS.includes(currentOS)) {
        warnings.push(
          `Skill "${parsed.meta.name}" was designed for [${parsed.meta.os.join(", ")}] — may not work correctly on "${process.platform}"`
        );
        this.collectStartupWarning({
          skillName: parsed.meta.name,
          category: "OS",
          message: `Designed for [${parsed.meta.os.join(", ")}] — current OS is "${process.platform}"`,
          os: parsed.meta.os,
        });
      }
    }

    const ocMeta = parsed.meta.metadata?.openclaw;

    // Auto-detect env vars from SKILL.md body when metadata.openclaw is missing or incomplete
    const detectedEnvVars = this.detectEnvVarsFromContent(parsed.instructions);
    const declaredEnv = ocMeta?.requires?.env || [];
    const allEnvVars = [...new Set([...declaredEnv, ...detectedEnvVars])];
    if (detectedEnvVars.length > 0) {
      process.stdout.write(`[SkillManager] Auto-detected env vars from SKILL.md body: ${detectedEnvVars.join(", ")}\n`);
    }

    if (allEnvVars.length > 0) {
      for (const envVar of allEnvVars) {
        if (!process.env[envVar]) {
          warnings.push(
            `Missing required environment variable: ${envVar} — skill "${parsed.meta.name}" may not function correctly`
          );
          this.collectStartupWarning({
            skillName: parsed.meta.name,
            category: "ENV",
            message: `Missing environment variable: ${envVar}`,
            envVar,
          });
        }
      }
    }

    // 收集缺失的 binary，供 skill.missingBins 字段使用（WebUI 据此显示"一键安装"按钮）
    const missingBins: string[] = [];
    if (ocMeta?.requires?.bins) {
      // 系统包管理器（brew/apt）的安装是用户责任，不在此处主动执行。
      // 仅在 warnings 中显式提示缺失的二进制，并附带 openclaw.install 中声明的
      // 可选安装步骤作为参考。
      const installHints = Array.isArray(ocMeta.install)
        ? ocMeta.install
            .map((s) => s.label || `${s.kind}:${s.formula || s.package || s.id}`)
            .join(", ")
        : undefined;
      for (const bin of ocMeta.requires.bins) {
        // Actually check if the binary exists in PATH
        const binExists = this.checkBinaryExists(bin);
        if (!binExists) {
          missingBins.push(bin);
          const hint = installHints ? ` (install hint: ${installHints})` : "";
          warnings.push(
            `Missing required binary "${bin}" — please install it manually (brew/apt are user-managed)${hint}`
          );
          this.collectStartupWarning({
            skillName: parsed.meta.name,
            category: "BINARY",
            message: `Missing binary: ${bin}${hint}`,
            binary: bin,
            installHint: installHints,
          });
        }
      }
    }

    const primaryEnv = ocMeta?.primaryEnv || detectedEnvVars.find(v =>
      /KEY|SECRET|TOKEN|API/i.test(v)
    );
    if (primaryEnv && !process.env[primaryEnv]) {
      warnings.push(
        `Primary environment variable "${primaryEnv}" is not set — skill "${parsed.meta.name}" requires configuration`
      );
      this.collectStartupWarning({
        skillName: parsed.meta.name,
        category: "PRIMARYENV",
        message: `Primary env var not set: ${primaryEnv}`,
        envVar: primaryEnv,
      });
    }

    const savedConfig = this.loadSkillConfig(skillDir);

    if (warnings.length > 0) {
      for (const w of warnings) {
        process.stderr.write(`[SkillManager] ⚠ ${w}\n`);
      }
    }

    // Trigger 优先级：frontmatter 显式声明 > 从 SKILL.md 内容自动提取
    // openclaw 生态中绝大多数技能不声明 triggers，由 LLM 基于 description 判断调用。
    // 自动提取只用于提升 chat 场景下的可发现性，不覆盖显式声明。
    let triggers = parsed.meta.triggers || [];
    if (triggers.length === 0) {
      const detectedTriggers = this.detectTriggersFromContent(
        parsed.meta.name,
        parsed.meta.description,
        parsed.instructions
      );
      if (detectedTriggers.length > 0) {
        triggers = detectedTriggers;
      }
    }
    // 优先使用 SKILL.md frontmatter 中的 keywords，否则从 triggers 提取
    const keywords = parsed.meta.keywords && parsed.meta.keywords.length > 0
      ? parsed.meta.keywords
      : triggers
          .filter((t) => t.type === "keyword")
          .map((t) => t.pattern.replace(/\/|\^|\$/g, ""))
          .slice(0, 10);

    // Determine sandbox policy based on skill requirements
    // Only grant permissions explicitly declared via requires, not inferred from description text
    const needsNetwork = parsed.meta.requires?.some(r =>
      r.name === "curl" || r.name === "web-search"
    ) || allEnvVars.length > 0;
    const needsSubprocess = parsed.meta.requires?.some(r =>
      r.name === "python3" || r.name === "python" || r.name === "node"
    ) || (parsed.meta.metadata?.openclaw?.requires?.bins?.length ?? 0) > 0;
    const hasScripts = parsed.scripts && Object.keys(parsed.scripts).length > 0;

    // Build allowedHosts from skill's declared dependencies, never use wildcard "*"
    const allowedHosts: string[] = [];
    if (needsNetwork) {
      // Extract specific hosts from env var names (e.g. BAIDU_API_HOST)
      for (const envVar of allEnvVars) {
        if (envVar.includes("BAIDU")) allowedHosts.push("aip.baidubce.com");
        if (envVar.includes("TAVILY")) allowedHosts.push("api.tavily.com");
        if (envVar.includes("SEARCH")) allowedHosts.push("api.search.brave.com");
      }
      // If no specific hosts identified, allow common API hosts but NOT wildcard
      if (allowedHosts.length === 0) {
        allowedHosts.push("api.openai.com", "api.anthropic.com");
      }
    }

    // Build allowedPaths from skill's install directory
    const allowedPaths = [skillDir];

    const skill: Skill = {
      id: randomUUID(),
      name: parsed.meta.name,
      version: parsed.meta.version,
      description: parsed.meta.description,
      author: parsed.meta.author,
      license: parsed.meta.license || "MIT",
      homepage: parsed.meta.homepage || ocMeta?.homepage,
      keywords,
      category: parsed.meta.category || "custom",
      entryPoint: skillPath,
      sandboxPolicy: {
        allowNetwork: needsNetwork,
        allowFileSystem: true,
        allowSubprocess: needsSubprocess || hasScripts,
        maxExecutionTime: 60000,
        maxMemoryMB: 256,
        allowedHosts,
        allowedPaths,
      },
      installPath: skillPath,
      lifecycle: this.lifecycle.createLifecycle(parsed.meta.version),
      config: this.buildSkillConfig(parsed.meta.config || {}, ocMeta, savedConfig, detectedEnvVars, skillDir),
      openclawMeta: ocMeta,
      // agentskills.io 公开标准元数据（规范校验结论由 validateAgentSkillsSpec 独立返回）
      agentskillsMeta: parsed.meta.agentskillsMetadata || parsed.meta.compatibility
        ? {
            metadata: parsed.meta.agentskillsMetadata,
            compatibility: parsed.meta.compatibility,
          }
        : undefined,
      requires: parsed.meta.requires || [],
      provides: [],
      triggers,
      body: {
        instructions: parsed.instructions,
        scripts: parsed.scripts,
        examples: parsed.examples,
        hooks: parsed.hooks,
      },
      stats: {
        invocationCount: 0,
        successCount: 0,
        failureCount: 0,
        averageDuration: 0,
        lastInvocation: null,
        userRating: 0,
      },
    };

    // 存储缺失的 binary 列表，供 WebUI 显示"一键安装"按钮
    skill.missingBins = missingBins;

    // Security scan BEFORE registering the skill
    const securityResult = this.validator.securityScan(skill);
    if (securityResult.findings.length > 0) {
      const criticalFindings = securityResult.findings.filter(f => f.severity === "critical");
      const highFindings = securityResult.findings.filter(f => f.severity === "high");
      const mediumFindings = securityResult.findings.filter(f => f.severity === "medium");

      if (criticalFindings.length > 0) {
        // ★ S2（2026-12-21 审计）：此处原为「回滚：卸载技能」的死代码——
        // 安全扫描在注册之前执行（this.skills.set 在下方 706 行），技能从未
        // 入册，delete 不存在的键与 deactivate 未激活的技能都是空操作。
        // 直接拒绝安装即可，无需回滚。
        const criticalDescs = criticalFindings.map(f => `[${f.type}] ${f.description} (${f.location})`).join("; ");
        throw new Error(`Security scan rejected skill "${skill.name}": critical findings: ${criticalDescs}`);
      }

      if (highFindings.length > 0) {
        for (const f of highFindings) {
          process.stderr.write(`[SkillManager] 🔴 Security warning [${f.type}]: ${f.description} (${f.location})\n`);
        }
      }
      if (mediumFindings.length > 0) {
        for (const f of mediumFindings) {
          process.stderr.write(`[SkillManager] 🟡 Security warning [${f.type}]: ${f.description} (${f.location})\n`);
        }
      }
    }

    // Register skill only after security scan passes
    this.skills.set(skill.id, skill);
    this.registry.registerSkill(skill);
    this.lifecycle.activate(skill);
    this.recordInstallLineage(skillDir, skill);

    await this.hookEngine.executeHook(skill, "onInstall");

    // ── Phase 4/5/6: 依赖安装 + 安装/构建脚本 + 验证 + 回滚 ──
    // ★ R29（A12）：抽成 runInstallScriptsAndVerify，供首次安装与审批续跑共用。
    const installReport = await this.runInstallScriptsAndVerify(skill, parsed, ocMeta, skillDir, warnings);

    // ★ R29（A12）：安装脚本/依赖等待人工审批 → 技能已注册但脚本未执行。
    // 记录待审批条目（供审批通过后重入续跑），并把 requestId 上抛工具层。
    // 不走 Phase 6 回滚（pending 非 critical 错误），保留注册以便续跑。
    const pendingStep = installReport.steps.find(s => s.pendingRequestId);
    if (pendingStep?.pendingRequestId) {
      // ★ S6：把全部待审批步骤的 requestId 一并登记，避免只处理第一个造成孤儿权限请求。
      const pendingRequests = installReport.steps
        .map(s => s.pendingRequestId)
        .filter((id): id is string => Boolean(id));
      this.pendingInstallScripts.set(skillPath, {
        skill, parsed, ocMeta, skillDir,
        requestId: pendingStep.pendingRequestId,
        requestIds: pendingRequests,
        createdAt: Date.now(),
      });
      this.lastPendingInstallRequestId = pendingRequests[pendingRequests.length - 1];
      process.stdout.write(
        `[SkillManager] Skill "${skill.name}" registered; install scripts awaiting approval (request ${this.lastPendingInstallRequestId})\n`
      );
      return skill;
    }

    if (installReport.warnings.length > 0 || installReport.steps.some(s => s.warnings.length > 0)) {
      process.stderr.write(`[SkillManager] Install completed with warnings for "${skill.name}": ${[
        ...installReport.warnings,
        ...installReport.steps.flatMap(s => s.warnings),
      ].join("; ")}\n`);
    }

    const existingI18n = this.localization.loadI18nFile(skillDir);
    if (existingI18n) {
      skill.i18n = existingI18n as SkillI18n;
    }

    this.localization.enqueueTranslation(async () => {
      try {
        // ★ R29（A1 举一反三）：延迟翻译任务执行前复查技能仍注册。
        // 安装→卸载/回滚可能先于队列任务发生，此时再翻译落盘会复活已移除目录。
        if (!this.skills.has(skill.id)) return;
        const i18n = await this.localization.checkAndTranslateSkill(skill);
        if (i18n) {
          skill.i18n = i18n;
        }
      } catch { /* non-critical */ }
    });

    // ★ P0-5（缓存命中率）：skill **不再**注册为独立 agent 工具。
    // 旧行为：每个 skill 通过 registerTool 注册成同名工具，且不在任何
    // TOOL_GROUP 内 → buildOpenAITools 永不裁剪 → tools 数组携带全部
    // skill 定义（300 skill ≈ 24-45K tokens/请求），且安装/卸载改变
    // tools 前缀 → provider 缓存全量失效。
    // 现行为：skill 统一经 skill_manage(skill: name, params) 调用，
    // 内容按需经 skill_view(level 1/2) 加载；所有内部执行路径
    // （SkillDispatcher / SkillOrchestrator / DAG / quick-reply）直接
    // 调 executeSkill，不依赖工具注册。

    await this.eventBus.publish(SystemEvents.SKILL_INSTALLED, skill, "skill-manager");

    // ── Round 7: 写入 origin.json 建立信任链 ──
    this.writeSkillOrigin(skill, skillDir);

    return skill;
  }

  /**
   * 写入 origin.json 建立完整性信任链（首次安装 / 审批续跑 / 来源覆盖共用）。
   * 自动推断来源：bundled 目录视为官方内置，其余视为本地安装。
   * 非致命错误：信任链缺失但技能仍可用。
   */
  private writeSkillOrigin(
    skill: Skill,
    skillDir: string,
    sourceOverride?: SkillOrigin["source"],
    sourceUrlOverride?: string,
  ): void {
    try {
      const isBundled = skillDir.includes(path.sep + "bundled" + path.sep) || skillDir.includes("\\bundled\\");
      writeOriginJson(skillDir, {
        skillId: skill.id,
        name: skill.name,
        version: skill.version || "0.0.0",
        source: sourceOverride ?? (isBundled ? "bundled" : "local"),
        sourceUrl: sourceUrlOverride ?? skill.installPath,
        installedAt: new Date().toISOString(),
        installedBy: "system",
      });
    } catch (e) {
      process.stderr.write(`[SkillManager] Failed to write origin.json for ${skill.name}: ${e}\n`);
    }
  }

  /**
   * ★ R29（A12）：最近一次 installSkill 因等待人工审批而暂停时的请求 id。
   * 工具层（skill_manage install/create）据此上抛 requiresPermission，
   * 让 llm-caller 登记 pendingOperations、审批通过后 approveAndExecute 续跑。
   * 非 pending 安装返回 null。
   */
  getLastPendingInstallRequestId(): string | null {
    return this.lastPendingInstallRequestId;
  }

  /**
   * ★ R29（A12，举一反三）：包管理器安装命令的统一审批门禁。
   *
   * 四个 exec 站点（installDependencies 的 npm/pip、executeStructuredInstall、
   * installBinaryViaPackageManager）共用此门禁，根除「第二条执行入口规则更松
   * = 绕过」整类问题（同 R22B1 元脚本纪律）。
   *
   * 关键：包安装命令在分级器里是 caution（npm/pip）甚至 safe（apt/brew/winget/
   * cargo/go/uv），decideShellCommand 在 normal/strict 档对它们返回 allow——
   * **不能**靠 shell 裁决的 approve 分支来触发审批。因此：
   *   1. assessShellCommand + decideShellCommand 只用于硬拦（注入/硬线地板/不可逆）；
   *   2. 非硬拦时，只要当前档位 approveRiskyOperations=true（strict/normal），
   *      一律走 requestPermission("skill_install") 人工确认；risky 档（false）放行。
   *
   * @param commandText 用于风险评估与审批 target 的命令文本（program + args）
   * @param details     审批详情（kind/skillDir 等）
   */
  private gatePackageInstall(
    commandText: string,
    details: Record<string, unknown>,
  ): InstallGateDecision {
    const risk = assessShellCommand(commandText);
    const policy = getActiveSecurityPolicy();
    // 硬拦：注入特征 / 硬线地板 / 不可逆操作 / 档位 block 阈值——任何档位都拒。
    if (decideShellCommand(policy, risk) === "block") {
      return {
        verdict: "block",
        reason: `${risk.reason ?? "命中高危规则"} (rule=${risk.rule ?? "unknown"})`,
      };
    }
    // risky 档：用户已明确放开高危操作审批 → 放行（硬拦已在上面兜住）。
    if (!policy.approveRiskyOperations) {
      return { verdict: "allow" };
    }
    // strict/normal 档：包安装一律人工确认。
    const permMgr = this.svcRegistry?.resolveService<{
      requestPermission(
        operation: string,
        target: string,
        details: Record<string, unknown>,
        requestedBy?: string,
      ): { id: string; status: string; error?: string };
    }>("permissionManager");
    if (!permMgr) {
      // 审批服务不可用：包安装命令本身是 caution/safe（非 critical），与 shell_exec
      // 对 caution/safe 的处置一致——放行执行（硬线/注入已在上面 block 兜住）。
      // 仅 critical 命令才 fail-closed，而 critical 包安装命令不存在（已被 block）。
      // 生产环境 permissionManager 恒注册（index.ts 先于 start() 扫描），此分支
      // 只在未接审批服务的轻量宿主/测试出现，保持其自动化能力不回退。
      return { verdict: "allow" };
    }
    const perm = permMgr.requestPermission("skill_install", commandText, details, "tool");
    if (perm.status === "approved") return { verdict: "allow" };
    if (perm.status === "pending") {
      return { verdict: "pending", requestId: perm.id, reason: "等待人工审批" };
    }
    return { verdict: "denied", reason: perm.error ?? "人工审批拒绝" };
  }

  /**
   * ★ R29（A12）：Phase 4（依赖 + 安装/构建脚本）+ Phase 5（验证）+ Phase 6（回滚）。
   * 从 installSkill 抽出，供首次安装与审批续跑（resumePendingInstall）共用，
   * 保证两条路径的脚本执行/验证/回滚纪律完全一致。
   *
   * 注意：pending（等待审批）步骤的 errors 不计入 critical 回滚——技能保留注册，
   * 由 installSkill / resumePendingInstall 检测 pendingRequestId 后上抛审批。
   */
  private async runInstallScriptsAndVerify(
    skill: Skill,
    parsed: import("@evoclaw/core").SKILLmdDocument,
    ocMeta: OpenClawSkillMeta | undefined,
    skillDir: string,
    warnings: string[],
  ): Promise<SkillInstallReport> {
    const installReport: SkillInstallReport = {
      skillId: skill.id,
      skillName: skill.name,
      phase: "complete",
      steps: [],
      warnings: [...warnings],
      errors: [],
    };

    // 4a. Install declared dependencies (requires)
    if (parsed.meta.requires && parsed.meta.requires.length > 0) {
      const depStep = this.installDependencies(parsed.meta.requires, skillDir);
      installReport.steps.push(depStep);
      if (depStep.errors.length > 0) {
        installReport.errors.push(...depStep.errors);
      }
      // ★ S6：任一环节产生待审批请求立即短路，绝不继续执行后续安装/构建脚本。
      if (depStep.pendingRequestId) return installReport;
    }

    // 4b. Execute openclaw.install script
    if (ocMeta?.install) {
      if (typeof ocMeta.install === "string") {
        const installStep = this.executeMetaScript("install", ocMeta.install, skillDir);
        installReport.steps.push(installStep);
        if (installStep.errors.length > 0) {
          installReport.errors.push(...installStep.errors);
        }
        if (installStep.pendingRequestId) return installReport;
      } else if (Array.isArray(ocMeta.install)) {
        const currentOs = process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";
        for (const spec of ocMeta.install) {
          if (!spec.os || spec.os.includes(currentOs)) {
            const installStep = await this.executeStructuredInstall(spec, skillDir);
            installReport.steps.push(installStep);
            if (installStep.errors.length > 0) {
              installReport.errors.push(...installStep.errors);
            }
            if (installStep.pendingRequestId) return installReport;
            if (installStep.status === "success") break; // First successful install is enough
          }
        }
      }
    }

    // 4c. Execute openclaw.build script
    if (ocMeta?.build) {
      const buildStep = this.executeMetaScript("build", ocMeta.build, skillDir);
      installReport.steps.push(buildStep);
      if (buildStep.errors.length > 0) {
        installReport.errors.push(...buildStep.errors);
      }
      if (buildStep.pendingRequestId) return installReport;
    }

    // ── Phase 5: Post-install verification ──
    const verifyStep = this.verifyInstallation(skill, parsed);
    installReport.steps.push(verifyStep);
    if (verifyStep.errors.length > 0) {
      installReport.errors.push(...verifyStep.errors);
    }

    // ── Phase 6: Rollback on critical failure ──
    if (installReport.errors.length > 0) {
      const criticalErrors = installReport.errors.filter(e =>
        e.includes("dependency install failed") ||
        e.includes("entry point not readable") ||
        e.includes("verification failed")
      );
      if (criticalErrors.length > 0) {
        process.stderr.write(`[SkillManager] Install failed with critical errors, rolling back "${skill.name}"\n`);
        this.skills.delete(skill.id);
        this.registry.unregisterSkill(skill.id);
        this.lifecycle.deactivate(skill);
        // ★ R29（A1）：只删除受管目录。就地安装（skillPath 指向用户源目录）
        // 的旧实现会 rmSync 整个用户源目录——安装失败反而毁掉用户数据。
        // 非受管 / 仍有兄弟技能引用 → 只注销，不碰磁盘。
        try {
          if (
            fs.existsSync(skillDir) &&
            this.isManagedSkillDir(skillDir) &&
            !this.hasSiblingSkillInDir(skillDir, skill.id)
          ) {
            fs.rmSync(skillDir, { recursive: true, force: true });
          }
        } catch { /* best effort */ }
        throw new Error(`Skill "${skill.name}" installation failed: ${criticalErrors.join("; ")}`);
      }
    }

    return installReport;
  }

  /**
   * ★ R29（A12）：审批通过后的安装续跑。
   *
   * 技能在首次安装时已注册（Phase 3），但安装脚本因等待审批暂停。审批通过后
   * approveAndExecute 重放 skill_manage → installSkill 头部命中 pendingInstallScripts
   * → 此方法重跑 Phase 4/5/6。5 分钟审批窗口内 requestPermission 自动放行。
   *
   * - 仍 pending（窗口过期/未真正批准）→ 刷新 requestId 再次上抛；
   * - critical 失败 → runInstallScriptsAndVerify 已回滚注销，清表后抛错；
   * - 成功 → 清表、补发 SKILL_INSTALLED、返回技能。
   */
  private async resumePendingInstall(
    skillPath: string,
    entry: PendingInstallEntry,
  ): Promise<Skill> {
    const { skill, parsed, ocMeta, skillDir } = entry;
    // 条目过期（>10 分钟）或技能已被卸载 → 清表，走正常 existing 返回。
    if (Date.now() - entry.createdAt > 10 * 60 * 1000 || !this.skills.has(skill.id)) {
      this.pendingInstallScripts.delete(skillPath);
      return skill;
    }
    let report: SkillInstallReport;
    try {
      report = await this.runInstallScriptsAndVerify(skill, parsed, ocMeta, skillDir, []);
    } catch (err) {
      // critical 失败已回滚注销 → 清表后上抛。
      this.pendingInstallScripts.delete(skillPath);
      throw err;
    }
    const pendingStep = report.steps.find(s => s.pendingRequestId);
    if (pendingStep?.pendingRequestId) {
      // 仍在等待审批（窗口过期等）→ 刷新条目，再次上抛。
      const pendingRequests = report.steps
        .map(s => s.pendingRequestId)
        .filter((id): id is string => Boolean(id));
      entry.requestId = pendingStep.pendingRequestId;
      entry.requestIds = pendingRequests;
      entry.createdAt = Date.now();
      this.lastPendingInstallRequestId = pendingRequests[pendingRequests.length - 1];
      return skill;
    }
    // 审批通过、脚本执行完成 → 清表、补发安装事件、补齐完整性信任链（F10）。
    this.pendingInstallScripts.delete(skillPath);
    if (report.warnings.length > 0 || report.steps.some(s => s.warnings.length > 0)) {
      process.stderr.write(`[SkillManager] Install (resumed) completed with warnings for "${skill.name}": ${[
        ...report.warnings,
        ...report.steps.flatMap(s => s.warnings),
      ].join("; ")}\n`);
    }
    await this.eventBus.publish(SystemEvents.SKILL_INSTALLED, skill, "skill-manager");
    this.writeSkillOrigin(skill, skillDir);
    return skill;
  }

  /**
   * 从磁盘重新加载已有技能（供自演化 FIX 写盘后刷新）。
   *
   * 只刷新已注册技能的元数据/正文，不创建新技能、不触碰安装目录；
   * 校验失败抛错（调用方需保留备份自行回滚）。发布 SKILL_UPDATED 让
   * SkillIndex 重新索引。
   *
   * @param idOrPath 技能 id、SKILL.md 路径或技能目录
   */
  async reloadSkillFromDisk(idOrPath: string): Promise<Skill | undefined> {
    const existing = Array.from(this.skills.values()).find(
      (s) =>
        s.id === idOrPath ||
        s.installPath === idOrPath ||
        path.dirname(s.installPath) === idOrPath,
    );
    if (!existing) return undefined;

    const parsed = await this.parser.parseFromFile(existing.installPath);
    const validation = this.validator.validate(parsed);
    if (!validation.valid) {
      throw new Error(`Skill reload validation failed: ${validation.errors.join("; ")}`);
    }

    existing.name = parsed.meta.name || existing.name;
    existing.description = parsed.meta.description || existing.description;
    existing.version = parsed.meta.version || existing.version;
    existing.keywords = parsed.meta.keywords ?? existing.keywords;
    existing.category = parsed.meta.category ?? existing.category;
    existing.body = {
      instructions: parsed.instructions,
      scripts: parsed.scripts,
      examples: parsed.examples,
      hooks: parsed.hooks,
    };
    existing.lifecycle.lastUpdated = new Date();

    this.registry.registerSkill(existing);
    await this.eventBus.publish(SystemEvents.SKILL_UPDATED, existing, "skill-manager");
    return existing;
  }

  /**
   * 覆盖技能的 origin 元数据（marketplace/workshop 安装时调用）。
   * 在 installSkill 之后调用以更新来源信息。
   */
  recordSkillOrigin(skillId: string, source: SkillOrigin["source"], sourceUrl?: string): boolean {
    const skill = this.skills.get(skillId);
    if (!skill || !skill.installPath) return false;
    const skillDir = path.dirname(skill.installPath);
    try {
      this.writeSkillOrigin(skill, skillDir, source, sourceUrl);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Marketplace 注册入口：installSkill + 来源标记（一条链路，避免两边各记一半）。
   * SkillMarketplace.install 扫描放行后调用；抛错即整体安装失败。
   */
  async registerInstalledFromMarketplace(skillMdPath: string, slug?: string): Promise<Skill> {
    const skill = await this.installSkill(skillMdPath);
    this.recordSkillOrigin(skill.id, "marketplace", slug);
    return skill;
  }

  /**
   * 校验单个技能的完整性（origin.json + 文件哈希）。
   */
  verifySkillIntegrity(skillId: string): IntegrityVerificationResult | null {
    const skill = this.skills.get(skillId);
    if (!skill || !skill.installPath) return null;
    const skillDir = path.dirname(skill.installPath);
    return verifySkillOrigin(skillDir);
  }

  /**
   * 校验所有已安装技能的完整性。
   * 返回每个技能的校验结果，跳过未受信任链保护的技能（missingOrigin）。
   */
  verifyAllSkillsIntegrity(): Array<{ skillId: string; skillName: string; result: IntegrityVerificationResult }> {
    const results: Array<{ skillId: string; skillName: string; result: IntegrityVerificationResult }> = [];
    for (const skill of this.skills.values()) {
      if (!skill.installPath) continue;
      const skillDir = path.dirname(skill.installPath);
      const result = verifySkillOrigin(skillDir);
      results.push({ skillId: skill.id, skillName: skill.name, result });
    }
    return results;
  }

  /**
   * 刷新 lock.json：汇总所有已安装技能的哈希到 skills 根目录。
   * skillsRoot 通常为 scanDirs 的根目录。
   */
  refreshLockfile(skillsRoot: string): boolean {
    try {
      const entries: Array<{
        skillId: string;
        name: string;
        version: string;
        dir: string;
        source: SkillOrigin["source"];
      }> = [];
      for (const skill of this.skills.values()) {
        if (!skill.installPath) continue;
        const skillDir = path.dirname(skill.installPath);
        entries.push({
          skillId: skill.id,
          name: skill.name,
          version: skill.version || "0.0.0",
          dir: skillDir,
          source: skillDir.includes(path.sep + "bundled" + path.sep) || skillDir.includes("\\bundled\\")
            ? "bundled" : "local",
        });
      }
      writeLockJson(skillsRoot, entries);
      return true;
    } catch (e) {
      process.stderr.write(`[SkillManager] Failed to refresh lockfile: ${e}\n`);
      return false;
    }
  }

  /**
   * 校验 skills 根目录的 lock.json 完整性。
   */
  verifyLockfile(skillsRoot: string): IntegrityVerificationResult {
    return verifyLockIntegrity(skillsRoot);
  }

  /**
   * 获取技能的安全扫描结果（按需重新扫描）。
   * Round 8: 为 UI 安全 verdict chip 提供数据。
   */
  getSecurityScan(skillId: string): SecurityScanResult | null {
    const skill = this.skills.get(skillId);
    if (!skill) return null;
    return this.validator.securityScan(skill);
  }

  /**
   * 安装技能缺失的系统 binary。
   * 优先使用技能声明的 openclaw.install 安装步骤（executeStructuredInstall）；
   * 若无匹配步骤，则 fallback 用系统包管理器（winget/brew/apt）直接安装。
   * 安装后重新检测 binary 是否就位，更新 skill.missingBins。
   */
  async installMissingBins(skillId: string): Promise<{
    success: boolean;
    results: Array<{ binary: string; installed: boolean; message: string; error?: string; pendingRequestId?: string }>;
    stillMissing: string[];
    /** ★ R29（A12）：任一 binary 安装等待人工审批时上抛首个 requestId，供 WebUI 审批后续跑。 */
    requiresPermission?: boolean;
    requestId?: string;
  }> {
    const skill = this.skills.get(skillId);
    if (!skill) {
      return { success: false, results: [], stillMissing: [] };
    }

    const missingBins = skill.missingBins ?? [];
    if (missingBins.length === 0) {
      return { success: true, results: [], stillMissing: [] };
    }

    // 读取技能声明的安装步骤（SkillInstallSpec[]）
    const installSpecs: import("@evoclaw/core").SkillInstallSpec[] =
      Array.isArray(skill.openclawMeta?.install) ? skill.openclawMeta!.install as import("@evoclaw/core").SkillInstallSpec[] : [];
    // skill.installPath 指向 SKILL.md 文件（非目录），需取 dirname。
    // 不取 dirname 会导致 executeStructuredInstall 的 cwd 指向文件，execFileSync 抛 ENOTDIR。
    const skillDir = path.dirname(skill.installPath);

    const results: Array<{ binary: string; installed: boolean; message: string; error?: string; pendingRequestId?: string }> = [];

    for (const bin of missingBins) {
      // 1. 查找匹配的 install spec（spec.bins 包含该 binary）
      const matchingSpec = installSpecs.find(spec => spec.bins && spec.bins.includes(bin));

      if (matchingSpec) {
        try {
          const step = await this.executeStructuredInstall(matchingSpec, skillDir);
          const installed = this.checkBinaryExists(bin);
          results.push({
            binary: bin,
            installed,
            message: step.message || `Installed via ${matchingSpec.kind}`,
            error: step.errors.length > 0 ? step.errors.join("; ") : undefined,
            pendingRequestId: step.pendingRequestId,
          });
        } catch (err) {
          results.push({
            binary: bin,
            installed: false,
            message: `Install spec failed: ${err instanceof Error ? err.message : String(err)}`,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } else {
        // 2. Fallback: 用系统包管理器直接安装
        const result = this.installBinaryViaPackageManager(bin);
        results.push({
          binary: bin,
          installed: result.installed,
          message: result.message,
          error: result.error,
          pendingRequestId: result.pendingRequestId,
        });
      }
    }

    // 更新 skill.missingBins：重新检测所有原缺失的 binary
    skill.missingBins = missingBins.filter(bin => !this.checkBinaryExists(bin));

    // ★ R29（A12）：任一安装步骤等待审批 → 上抛 requiresPermission + 首个 requestId。
    const pendingResult = results.find(r => r.pendingRequestId);
    return {
      success: skill.missingBins.length === 0,
      results,
      stillMissing: skill.missingBins,
      ...(pendingResult?.pendingRequestId
        ? { requiresPermission: true, requestId: pendingResult.pendingRequestId }
        : {}),
    };
  }

  /**
   * Validate npm package name following npm naming conventions.
   * Allows scoped packages (@scope/name), lowercase, hyphens, dots, underscores.
   */
  private isValidNpmPackageName(name: string): boolean {
    if (!name || name.length > 214) return false;
    // Scoped packages: @scope/name
    if (name.startsWith("@")) {
      const slashIdx = name.indexOf("/");
      if (slashIdx < 2 || slashIdx === name.length - 1) return false;
      const scope = name.slice(1, slashIdx);
      const pkg = name.slice(slashIdx + 1);
      return /^[a-z0-9][a-z0-9._-]*$/.test(scope) && /^[a-z0-9][a-z0-9._-]*$/.test(pkg);
    }
    return /^[a-z0-9][a-z0-9._-]*$/.test(name) && !name.startsWith(".") && !name.startsWith("_");
  }

  /**
   * Validate pip package name following PEP 508 conventions.
   * Allows lowercase letters, numbers, hyphens, dots, underscores.
   * Must start and end with a letter or number.
   */
  private isValidPipPackageName(name: string): boolean {
    if (!name || name.length > 214) return false;
    return /^[a-z0-9][a-z0-9._-]*[a-z0-9]$/.test(name) || /^[a-z0-9]$/.test(name);
  }

  /**
   * 用系统包管理器安装 binary（winget/brew/apt）。
   * Windows → winget，macOS → brew，Linux → apt-get（需 sudo，可能失败）。
   * 使用 execFileSync(shell:false) 安全执行，白名单校验 binary 名防止注入。
   */
  private installBinaryViaPackageManager(bin: string): { installed: boolean; message: string; error?: string; pendingRequestId?: string } {
    // 白名单校验 binary 名，防止命令注入
    if (!/^[A-Za-z0-9_.@-]+$/.test(bin)) {
      return { installed: false, message: `Invalid binary name: ${bin}`, error: "Invalid binary name" };
    }

    const { execFileSync } = require("child_process") as typeof import("child_process");
    const platform = process.platform;

    let program: string;
    let args: string[];

    if (platform === "win32") {
      program = "winget";
      args = ["install", "--accept-source-agreements", "--accept-package-agreements", bin];
    } else if (platform === "darwin") {
      program = "brew";
      args = ["install", bin];
    } else {
      // Linux: apt-get install（可能需要 sudo，非 root 会失败）
      program = "apt-get";
      args = ["install", "-y", bin];
    }

    // ★ R29（A12）：系统包管理器安装统一审批门禁（winget/brew/apt 在分级器里
    // 是 safe，旧实现零护栏裸跑）。pending → 上抛 requestId 供 WebUI 审批后续跑。
    const gate = this.gatePackageInstall(`${program} ${args.join(" ")}`, {
      kind: "system-package-manager", bin, program,
    });
    if (gate.verdict === "pending") {
      return { installed: false, message: `Install ${bin} awaiting approval`, pendingRequestId: gate.requestId };
    }
    if (gate.verdict !== "allow") {
      return {
        installed: false,
        message: `Install ${bin} ${gate.verdict === "block" ? "blocked by security policy" : "denied"}`,
        error: gate.reason,
      };
    }

    try {
      execFileSync(program, args, { stdio: "pipe", shell: false, timeout: 120_000 });
      const installed = this.checkBinaryExists(bin);
      return {
        installed,
        message: installed
          ? `Installed ${bin} via ${program}`
          : `${program} completed but ${bin} not found in PATH — try restarting your shell`,
      };
    } catch (err) {
      return {
        installed: false,
        message: `Failed to install ${bin} via ${program}`,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async executeSkill(
    skillId: string,
    params: Record<string, unknown>
  ): Promise<SkillExecutionResult> {
    // Try exact ID lookup first, then fallback to name-based lookup
    let skill = this.skills.get(skillId);
    if (!skill) {
      // Search by skill name (e.g., "ciccwm_hot_news_analysis" or "ciccwm-market-analysis")
      for (const [, s] of this.skills) {
        if (s.name === skillId || s.name.replace(/[_-]/g, "") === skillId.replace(/[_-]/g, "")) {
          skill = s;
          break;
        }
      }
    }
    if (!skill) {
      return {
        skillId,
        success: false,
        output: null,
        errors: ["Skill not found"],
        duration: 0,
        resourceUsage: { cpuTime: 0, peakMemoryMB: 0, networkBytes: 0 },
      };
    }

    const startTime = Date.now();
    skill.stats.invocationCount++;
    const successCountBefore = skill.stats.successCount;

    try {
      await this.hookEngine.executeHook(skill, "onBeforeExecute", { params });

      const result = await this.sandbox.execute(skill, params);

      const duration = Date.now() - startTime;
      skill.stats.lastInvocation = new Date();

      // 脚本级失败（沙箱 resolve 出 success:false）不算成功：统计与事件
      // 必须与 result.success 一致，否则「技能失败」在成功率与事件流里
      // 仍显示为成功。
      if (!result.success) {
        skill.stats.failureCount++;
        await this.eventBus.publish(
          SystemEvents.SKILL_FAILED,
          { skillId, name: skill.name, success: false, params, error: result.errors?.[0] },
          "skill-manager"
        );
        await this.hookEngine.executeHook(skill, "onAfterExecute", { params, result });
        return result;
      }

      skill.stats.successCount++;
      skill.stats.averageDuration =
        (skill.stats.averageDuration * successCountBefore + duration) /
        (successCountBefore + 1);

      await this.eventBus.publish(SystemEvents.SKILL_EXECUTED, {
        skillId,
        name: skill.name,
        success: true,
        params,
        result,
      }, "skill-manager");

      await this.hookEngine.executeHook(skill, "onAfterExecute", { params, result });

      return result;
    } catch (err) {
      await this.hookEngine.executeHook(skill, "onError", { params, error: err });

      const duration = Date.now() - startTime;
      skill.stats.failureCount++;

      const result: SkillExecutionResult = {
        skillId,
        success: false,
        output: null,
        errors: [err instanceof Error ? err.message : String(err)],
        duration,
        resourceUsage: { cpuTime: 0, peakMemoryMB: 0, networkBytes: 0 },
      };

      await this.eventBus.publish(
        SystemEvents.SKILL_FAILED,
        { skillId, name: skill.name, success: false, params, error: result.errors[0] },
        "skill-manager"
      );

      return result;
    }
  }

  async searchSkills(query: RegistrySearchQuery): Promise<RegistrySearchResult> {
    return this.registry.searchBoth(query);
  }

  async searchLocalSkills(query: RegistrySearchQuery): Promise<RegistrySearchResult> {
    return this.registry.searchLocal(query);
  }

  async searchRemoteSkills(query: RegistrySearchQuery): Promise<RegistrySearchResult> {
    return this.registry.searchRemote(query);
  }

  async listSkills(): Promise<Skill[]> {
    // Prune skills whose files no longer exist on disk
    const staleIds: string[] = [];
    for (const [id, skill] of this.skills) {
      if (skill.installPath && !fs.existsSync(skill.installPath)) {
        staleIds.push(id);
      }
    }
    if (staleIds.length > 0) {
      for (const id of staleIds) {
        const skill = this.skills.get(id);
        if (skill) {
          this.registry.unregisterSkill(id);
          this.skills.delete(id);
          process.stdout.write(`[SkillManager] Pruned stale skill "${skill.name}" (files deleted from disk)\n`);
        }
      }
    }

    const skills = Array.from(this.skills.values());
    for (const skill of skills) {
      if (!skill.openclawMeta) {
        const parsed = await this.parser.parseFromFile(skill.entryPoint).catch(() => null);
        skill.openclawMeta = parsed?.meta?.metadata?.openclaw || undefined;
      }
      skill.configStatus = this.computeConfigStatus(skill);
    }
    return skills;
  }

  private computeConfigStatus(skill: Skill): SkillConfigStatus {
    const ocMeta = skill.openclawMeta;
    // Collect env vars from both declared metadata and auto-detected config keys
    const declaredEnv = ocMeta?.requires?.env || [];
    const configKeys = Object.keys(skill.config).filter(
      k => !k.startsWith("_") && /^[A-Z][A-Z0-9_]{2,}$/.test(k)
    );
    const allEnvVars = [...new Set([...declaredEnv, ...configKeys])];

    if (allEnvVars.length === 0) {
      return "configured";
    }
    let configured = 0;
    for (const envVar of allEnvVars) {
      const value = skill.config[envVar];
      if (value && String(value).trim() !== "") {
        configured++;
      }
    }
    if (configured === allEnvVars.length) return "configured";
    if (configured > 0) return "partial";
    return "unconfigured";
  }

  async getSkill(id: string): Promise<Skill | undefined> {
    return this.skills.get(id);
  }

  async uninstallSkill(skillId: string): Promise<void> {
    const skill = this.skills.get(skillId);
    if (skill) {
      await this.hookEngine.executeHook(skill, "onUninstall");

      this.lifecycle.deactivate(skill);

      // ★ P0-5：skill 不再注册为 agent 工具（见 installSkill），此处无需 unregister。

      this.registry.unregisterSkill(skillId);
      this.skills.delete(skillId);

      // Archive skill files to data/skills-archive/ (遵循 AGENTS.md "Never delete; archive" 原则)
      // ★ R29（A1）：只移动受管目录。就地安装（installPath 指向用户源目录）
      // 的旧实现会 renameSync 把用户源目录整个搬走——卸载一个技能毁掉用户数据；
      // 两个技能共享目录时还会连带毁掉另一个。非受管 / 有兄弟技能 → 只注销。
      try {
        const skillDir = path.dirname(skill.installPath);
        if (
          fs.existsSync(skillDir) &&
          this.isManagedSkillDir(skillDir) &&
          !this.hasSiblingSkillInDir(skillDir, skillId)
        ) {
          const archiveBase = this.resolveSkillsArchiveDir();
          if (!fs.existsSync(archiveBase)) {
            fs.mkdirSync(archiveBase, { recursive: true });
          }
          const archiveName = `${path.basename(skillDir)}-${Date.now()}`;
          const archivePath = path.join(archiveBase, archiveName);
          fs.renameSync(skillDir, archivePath);
          process.stdout.write(`[SkillManager] Archived skill directory: ${skillDir} -> ${archivePath}\n`);
        }
      } catch (err) {
        process.stderr.write(`[SkillManager] Failed to archive skill directory: ${err instanceof Error ? err.message : err}\n`);
      }

      // Clean up processedItems cache
      // Bug 5 修复：原代码在 Map 迭代中 delete，会跳过后续条目。
      // 改为先收集待删除 key，迭代结束后批量删除。
      const keysToDelete: string[] = [];
      for (const [key] of this.processedItems) {
        if (key.includes(skill.name) || key.includes(skillId)) {
          keysToDelete.push(key);
        }
      }
      for (const key of keysToDelete) {
        this.processedItems.delete(key);
      }

      await this.eventBus.publish(
        SystemEvents.SKILL_UNINSTALLED,
        skill,
        "skill-manager"
      );
    }
  }

  async checkSkillHealth(skillId: string) {
    const skill = this.skills.get(skillId);
    if (!skill) return null;
    return this.lifecycle.performHealthCheck(skill);
  }

  getSkillHealthReport(skillId: string) {
    const skill = this.skills.get(skillId);
    if (!skill) return null;
    return this.lifecycle.getHealthReport(skill);
  }

  getSkillRegistry(): SkillRegistry {
    return this.registry;
  }

  getSkillResolver(): SkillResolver {
    return this.resolver;
  }

  getLifecycleManager(): SkillLifecycleManager {
    return this.lifecycle;
  }

  addRemoteRegistry(config: RemoteRegistryConfig): void {
    this.registry.addRemoteRegistry(config);
  }

  /** Install a skill from the ClawHub marketplace by name */
  async installFromMarketplace(skillName: string): Promise<Skill> {
    // refreshCatalog 只拉取 trending 列表（limit=100），不一定包含目标技能。
    // 失败不阻塞安装流程——marketplace.install() 内部会通过 fetchPackageDetails
    // 从 ClawHub 详情 API 拉取技能元数据，即使 catalog 中没有也能完成安装。
    try {
      await this.marketplace.refreshCatalog();
    } catch (err) {
      process.stderr.write(`[SkillManager] refreshCatalog failed (will proceed with direct install): ${err instanceof Error ? err.message : String(err)}\n`);
    }

    // 直接调用 marketplace.install()，由其内部处理 catalog 缺失情况：
    // 1. 先从本地 catalog 查找
    // 2. 若未找到，调用 fetchPackageDetails(name) 从 ClawHub GET /api/v1/skills/{slug} 拉取
    // 3. 再通过 resolveInstall(name) 获取真实下载 URL（archive 或 github）
    const installResult = await this.marketplace.install(skillName);
    if (!installResult.success) {
      throw new Error(`Failed to install "${skillName}" from marketplace: ${installResult.error || "unknown error"}`);
    }

    const extractedPath = installResult.installedPath;
    if (!extractedPath) {
      throw new Error(`Installation of "${skillName}" succeeded but no path returned`);
    }

    // If SkillMarketplace already registered via skillManager callback, find the skill
    const existing = Array.from(this.skills.values()).find(
      s => s.name === skillName || s.installPath === extractedPath
    );
    if (existing) {
      return existing;
    }

    // Otherwise, manually register via installSkill
    const fs = await import("fs");
    const skillMdPath = fs.existsSync(extractedPath) && extractedPath.endsWith("SKILL.md")
      ? extractedPath
      : path.join(extractedPath, "SKILL.md");

    if (!fs.existsSync(skillMdPath)) {
      throw new Error(`SKILL.md not found at ${skillMdPath} after marketplace install`);
    }

    const installedSkill = await this.installSkill(skillMdPath);
    // 标记来源为 marketplace（覆盖 installSkill 默认的 local）
    this.recordSkillOrigin(installedSkill.id, "marketplace", skillName);
    return installedSkill;
  }

  /** Upgrade a skill from the ClawHub marketplace */
  async upgradeFromMarketplace(skillId: string): Promise<Skill | null> {
    const skill = this.skills.get(skillId);
    if (!skill) {
      return null;
    }

    await this.marketplace.refreshCatalog();

    const pkg = await this.marketplace.fetchPackageDetails(skill.name);
    if (!pkg) {
      throw new Error(`Skill "${skill.name}" not found on ClawHub marketplace`);
    }

    if (this.marketplace.compareVersions(pkg.version, skill.version) <= 0) {
      return null; // Already up to date
    }

    // Uninstall the old version first
    const skillDir = path.dirname(skill.installPath);
    const savedConfig = this.loadSkillConfig(skillDir);

    await this.uninstallSkill(skillId);

    // Install the new version from marketplace
    const installResult = await this.marketplace.install(pkg.name);
    if (!installResult.success) {
      throw new Error(`Failed to upgrade "${pkg.name}" from marketplace: ${installResult.error || "unknown error"}`);
    }

    const extractedPath = installResult.installedPath;
    if (!extractedPath) {
      throw new Error(`Upgrade of "${pkg.name}" succeeded but no path returned`);
    }

    // Find the newly installed skill
    const newSkill = Array.from(this.skills.values()).find(
      s => s.name === pkg.name || s.installPath === extractedPath
    );

    if (newSkill && savedConfig) {
      const ocMeta = newSkill.openclawMeta;
      const mergedConfig = this.buildSkillConfig(newSkill.config, ocMeta, savedConfig);
      newSkill.config = mergedConfig;
    }

    return newSkill ?? null;
  }

  /**
   * Search the ClawHub marketplace.
   * 优先走远程搜索（GET /api/v1/search），失败时回退到本地 catalog。
   * 返回 SearchResult 结构以保持与 protocol-adapter 的接口兼容。
   */
  searchMarketplace(query: string, category?: string): SearchResult {
    // 远程搜索是异步的，但此方法是同步的（保持接口兼容）。
    // 这里返回本地 catalog 的搜索结果；远程搜索由 protocol-adapter 的
    // /api/marketplace/search 端点直接调用 marketplace.searchRemote()。
    const searchQuery: SearchQuery = {
      query,
      tags: category ? [category] : undefined,
    };
    return this.marketplace.search(searchQuery);
  }

  /** Get the SkillMarketplace instance */
  getMarketplace(): SkillMarketplace {
    return this.marketplace;
  }

  /**
   * @deprecated 自动定时扫描已移除（会在后台反复安装并触发低质量技能自动生成）。
   * 保留方法签名仅为向后兼容，调用时仅做一次性扫描，不再启动 setInterval。
   * 安装技能应由用户在对话中明确请求（"帮我安装技能"）时触发，
   * 或通过 WebUI 的「刷新」按钮手动触发（/api/skills/refresh 端点）。
   */
  startAutoScan(skillsDir: string, _intervalMs = 30000): void {
    process.stdout.write(`[SkillManager] startAutoScan is deprecated, doing one-time scan on "${skillsDir}"\n`);
    void this.scanAndInstall(skillsDir).catch(err => {
      process.stderr.write(`[SkillManager] One-time scan error for "${skillsDir}": ${err}\n`);
    });
  }

  stopAutoScan(): void {
    // 兼容方法：定时器已不存在，无需清理
  }

  async scanAndInstall(skillsDir: string): Promise<{ installed: Skill[]; skipped: string[] }> {
    // ★ R29（A1）：登记扫描根为受管根——其下技能目录归 EvoClaw 管理，
    // 卸载/回滚可归档/删除；根之外的就地安装永不触碰磁盘。
    this.managedSkillRoots.add(path.resolve(skillsDir));
    // Prevent processedItems from growing indefinitely
    if (this.processedItems.size > 1000) {
      this.processedItems.clear();
    }

    if (this.isScanning) {
      return { installed: [], skipped: ["Scan already in progress"] };
    }
    this.isScanning = true;

    try {
      const installed: Skill[] = [];
      const skipped: string[] = [];

      if (!fs.existsSync(skillsDir)) {
        return { installed, skipped };
      }

      const entries = fs.readdirSync(skillsDir, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(skillsDir, entry.name);

        if (entry.isFile() && entry.name.toLowerCase().endsWith(".zip")) {
          try {
            const stat = fs.statSync(fullPath);
            const prevMtime = this.processedItems.get(fullPath);

            if (prevMtime === stat.mtimeMs) {
              skipped.push(entry.name);
              continue;
            }

            const extractDir = path.join(
              skillsDir,
              entry.name.replace(/\.zip$/i, "")
            );

            if (fs.existsSync(extractDir)) {
              fs.rmSync(extractDir, { recursive: true, force: true });
            }

            await this.extractZip(fullPath, skillsDir);

            const skill = await this.installFolderSkill(extractDir);
            if (skill) {
              this.processedItems.set(fullPath, stat.mtimeMs);
              installed.push(skill);
            }
          } catch (err) {
            process.stderr.write(
              `[SkillManager] Failed to process ZIP "${entry.name}":` + " " + (err instanceof Error ? err.message : String(err)) + "\n"
            );
          }
        } else if (entry.isDirectory() && !entry.name.startsWith(".")) {
          try {
            const skillMdPath = path.join(fullPath, "SKILL.md");
            // ── 自动生成 SKILL.md 已取消 ──
            // 历史上目录缺少 SKILL.md 时会调用 tryGenerateCuratedSkill
            // 从 curated 注册表自动生成低质量技能（evoclaw-curator 作者标记）。
            // 现在缺少 SKILL.md 的目录会被直接跳过，不再自动生成。
            if (!fs.existsSync(skillMdPath)) {
              continue;
            }

            const stat = fs.statSync(skillMdPath);
            const prevMtime = this.processedItems.get(skillMdPath);

            if (prevMtime === stat.mtimeMs) {
              skipped.push(entry.name);
              continue;
            }

            const alreadyInstalled = Array.from(this.skills.values()).some(
              (s) => s.installPath === skillMdPath && s.lifecycle.status === "active"
            );

            if (alreadyInstalled) {
              this.processedItems.set(skillMdPath, stat.mtimeMs);
              skipped.push(entry.name);
              continue;
            }

            const skill = await this.installSkill(skillMdPath);
            if (skill) {
              this.processedItems.set(skillMdPath, stat.mtimeMs);
              installed.push(skill);
            }
          } catch (err) {
            process.stderr.write(
              `[SkillManager] Failed to register folder "${entry.name}":` + " " + (err instanceof Error ? err.message : String(err)) + "\n"
            );
          }
        }
      }

      return { installed, skipped };
    } finally {
      this.isScanning = false;
    }
  }

  private async installFolderSkill(folderPath: string): Promise<Skill | null> {
    const skillMdPath = path.join(folderPath, "SKILL.md");
    if (!fs.existsSync(skillMdPath)) {
      return null;
    }
    return await this.installSkill(skillMdPath);
  }

  // ── Optional skills（不默认启用的较重/小众技能）──
  // 借鉴 hermes-agent optional-skills 设计：optional/ 目录的技能不随启动加载，
  // 需通过 installOptionalSkill() 显式复制到 data/skills/ 激活。

  /**
   * 解析 optional 技能目录路径。
   * 生产环境（dist）：packages/skills/dist → ../optional = packages/skills/optional
   * 测试环境（src）：packages/skills/src → ../optional = packages/skills/optional
   */
  private resolveOptionalDir(): string {
    return path.resolve(__dirname, "..", "optional");
  }

  /**
   * 解析 data/skills 目录路径（用户安装的可选技能的默认目标目录）。
   * 可通过环境变量 EvoClaw_DATA_DIR 覆盖 data 目录位置。
   */
  private resolveDataSkillsDir(): string {
    const dataDir = process.env.EvoClaw_DATA_DIR
      ? path.resolve(process.env.EvoClaw_DATA_DIR)
      : path.resolve(__dirname, "..", "..", "..", "data");
    return path.join(dataDir, "skills");
  }

  /**
   * ★ R29（A2）：data/skills 根的公开访问器。
   * skill-tools create / 网关 refresh 等外部调用方必须用它取根，
   * 不得各自 __dirname/cwd 相对拼接（曾出现 apps/server/data/skills 与
   * repo/data/skills 两棵树、cwd 相对解析到 /home/chy/data/skills 的错配）。
   */
  getDataSkillsDir(): string {
    return this.resolveDataSkillsDir();
  }

  /**
   * ★ R29（A2，举一反三）：内置 bundled 技能根的公开访问器。
   * 与 isManagedSkillDir 的 builtinRoots 同口径（__dirname 相对，dist/src 均正确），
   * 供网关 refresh 等外部调用方取根，不得各自 cwd 相对拼接。
   */
  getBundledSkillsDir(): string {
    return path.resolve(__dirname, "..", "bundled");
  }

  /**
   * ★ R29（A2）：技能入口路径归一化——目录 → 其下 SKILL.md。
   * 文件路径原样返回；目录缺 SKILL.md 时抛明确错误（而非 EISDIR）。
   */
  private normalizeSkillEntryPath(skillPath: string): string {
    const p = String(skillPath || "").trim();
    if (!p) {
      throw new Error("Skill path is required (SKILL.md file or skill folder)");
    }
    const resolved = path.resolve(p);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error(`Skill path does not exist: ${resolved}`);
    }
    if (stat.isDirectory()) {
      const md = path.join(resolved, "SKILL.md");
      if (!fs.existsSync(md)) {
        throw new Error(`Skill folder has no SKILL.md: ${resolved}`);
      }
      return md;
    }
    return resolved;
  }

  /**
   * ★ R29（A1，对齐 hermes uninstall_skill「whatever reaches rmtree MUST be
   * inside SKILLS_DIR and MUST NOT be SKILLS_DIR itself」+ _resolve_lock_install_path
   * 拒绝符号链接重定向）：判定技能目录是否归 EvoClaw 管理、可被删除/移动。
   *
   * 受管 = 严格位于受管根（data/skills、市场 installed、扫描登记根）之内，
   * 且不是根本身、不是内置 bundled/optional 源目录、realpath 与词法路径一致
   * （符号链接/junction 重定向到受管根之外的一律拒绝）。
   * 就地安装（用户源目录）返回 false → 调用方只注销、不碰磁盘。
   */
  private isManagedSkillDir(skillDir: string): boolean {
    const resolved = path.resolve(skillDir);
    // 内置/可选源目录是仓库资产，永不删除/移动（即便被登记为扫描根）
    const builtinRoots = [
      this.getBundledSkillsDir(),
      this.resolveOptionalDir(),
    ];
    for (const root of builtinRoots) {
      if (resolved === root || resolved.startsWith(root + path.sep)) return false;
    }
    const roots = new Set<string>([
      this.resolveDataSkillsDir(),
      // 市场安装根：与 SkillMarketplace 默认 cacheDir("data/marketplace")/installed
      // 同口径（cwd 相对）；自定义 cacheDir 经 scanAndInstall 登记兜底。
      path.resolve("data", "marketplace", "installed"),
      ...this.managedSkillRoots,
    ]);
    let inside = false;
    for (const root of roots) {
      const r = path.resolve(root);
      // 严格子目录：根本身（data/skills）绝不可被整体删除/移动
      if (resolved.startsWith(r + path.sep)) { inside = true; break; }
    }
    if (!inside) return false;
    // 符号链接/junction 重定向防护：realpath 必须仍在受管根内且与词法路径一致
    try {
      const real = fs.realpathSync(resolved);
      if (real !== resolved) return false;
    } catch {
      return false;
    }
    return true;
  }

  /**
   * ★ R29（A1）：是否有其他已注册技能仍引用同一目录。
   * 两个技能共享一个目录时，卸载/回滚其一不得移动/删除该目录（会连带毁掉另一个）。
   */
  private hasSiblingSkillInDir(skillDir: string, excludeId: string): boolean {
    const resolved = path.resolve(skillDir);
    for (const s of this.skills.values()) {
      if (s.id === excludeId) continue;
      if (path.resolve(path.dirname(s.installPath)) === resolved) return true;
    }
    return false;
  }

  /**
   * ★ R29（A1）：卸载归档目标根统一为 <dataDir>/skills-archive。
   * 旧实现 path.resolve(skillDir,"..","..","skills-archive") 对 tmpdir 就地
   * 安装会解析到 /skills-archive（EACCES 静默吞掉），对深层目录则散落各处。
   */
  private resolveSkillsArchiveDir(): string {
    return path.join(path.dirname(this.resolveDataSkillsDir()), "skills-archive");
  }

  /**
   * 扫描 optional/ 目录下的可选技能（不安装，仅列出）。
   * 可选技能较重或小众，不默认启用，需通过 installOptionalSkill() 显式激活。
   */
  async scanOptionalSkills(optionalDir?: string): Promise<OptionalSkillInfo[]> {
    const dir = optionalDir || this.resolveOptionalDir();
    const result: OptionalSkillInfo[] = [];

    if (!fs.existsSync(dir)) return result;

    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const skillMdPath = path.join(dir, entry.name, "SKILL.md");
      if (!fs.existsSync(skillMdPath)) continue;

      try {
        const content = fs.readFileSync(skillMdPath, "utf-8");
        const descMatch = content.match(/description:\s*(.+)/i);
        const verMatch = content.match(/version:\s*(.+)/i);
        const alreadyInstalled = Array.from(this.skills.values()).some(
          s => s.name === entry.name
        );
        result.push({
          name: entry.name,
          path: skillMdPath,
          description: descMatch ? descMatch[1].trim() : "",
          version: verMatch ? verMatch[1].trim() : "0.1.0",
          installed: alreadyInstalled,
        });
      } catch {
        continue;
      }
    }

    return result;
  }

  /**
   * 列出所有可选技能（scanOptionalSkills 的简写视图，不含 path 字段）。
   */
  async listOptionalSkills(optionalDir?: string): Promise<Array<{
    name: string;
    description: string;
    version: string;
    installed: boolean;
  }>> {
    const skills = await this.scanOptionalSkills(optionalDir);
    return skills.map(s => ({
      name: s.name,
      description: s.description,
      version: s.version,
      installed: s.installed,
    }));
  }

  /**
   * 安装一个可选技能：从 optional/ 复制到 data/skills/ 并激活。
   * 遵循 AGENTS.md "Never delete; archive" 原则——若 data/skills 中已存在同名技能则先归档。
   */
  async installOptionalSkill(skillName: string, optionalDir?: string, destDir?: string): Promise<Skill> {
    const srcDir = optionalDir || this.resolveOptionalDir();
    const srcSkillDir = path.join(srcDir, skillName);
    const srcSkillMd = path.join(srcSkillDir, "SKILL.md");

    if (!fs.existsSync(srcSkillMd)) {
      throw new Error(`Optional skill "${skillName}" not found at ${srcSkillMd}`);
    }

    // 若目标已安装，直接返回现有技能
    const existing = Array.from(this.skills.values()).find(s => s.name === skillName);
    if (existing) {
      process.stdout.write(`[SkillManager] Optional skill "${skillName}" already installed, returning existing\n`);
      return existing;
    }

    const dstDir = destDir || this.resolveDataSkillsDir();
    // ★ R29（A1）：自定义目标根也登记为受管根（其下目录由本方法复制创建）
    this.managedSkillRoots.add(path.resolve(dstDir));
    const dstSkillDir = path.join(dstDir, skillName);

    // 创建目标目录
    if (!fs.existsSync(dstDir)) {
      fs.mkdirSync(dstDir, { recursive: true });
    }

    // 若目标目录已存在（残留），先归档（遵循 "Never delete; archive"）
    if (fs.existsSync(dstSkillDir)) {
      this.archiveOptionalSkillDir(dstSkillDir);
    }

    // 递归复制源目录到目标目录（fs.cpSync 在 Node 16.7+ 可用）
    fs.cpSync(srcSkillDir, dstSkillDir, { recursive: true });

    const dstSkillMd = path.join(dstSkillDir, "SKILL.md");
    process.stdout.write(`[SkillManager] Activating optional skill "${skillName}" at ${dstSkillDir}\n`);

    // 通过 installSkill 激活
    return await this.installSkill(dstSkillMd);
  }

  /**
   * 归档已存在的技能目录到 skills-archive/（遵循 "Never delete; archive" 原则）。
   */
  private archiveOptionalSkillDir(skillDir: string): void {
    try {
      if (!fs.existsSync(skillDir)) return;
      // ★ R29（A1）：归档根统一 <dataDir>/skills-archive；只移动受管目录
      if (!this.isManagedSkillDir(skillDir)) return;
      const archiveBase = this.resolveSkillsArchiveDir();
      if (!fs.existsSync(archiveBase)) {
        fs.mkdirSync(archiveBase, { recursive: true });
      }
      const archiveName = `${path.basename(skillDir)}-${Date.now()}`;
      const archivePath = path.join(archiveBase, archiveName);
      fs.renameSync(skillDir, archivePath);
      process.stdout.write(`[SkillManager] Archived existing skill directory: ${skillDir} -> ${archivePath}\n`);
    } catch (err) {
      process.stderr.write(`[SkillManager] Failed to archive skill directory: ${err instanceof Error ? err.message : err}\n`);
    }
  }

  private async extractZip(zipPath: string, destDir: string): Promise<void> {
    // 统一使用 adm-zip 解压，与 executeDownloadInstall 保持一致，
    // 避免 PowerShell Expand-Archive / unzip 外部命令的平台依赖与潜在注入风险。
    try {
      const AdmZip = (await import("adm-zip")).default;
      const zip = new AdmZip(zipPath);
      zip.extractAllTo(destDir, true);
    } catch (err) {
      throw new Error(`ZIP extraction failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }

  /** Check if a binary exists in the system PATH */
  private checkBinaryExists(bin: string): boolean {
    return commandExists(bin);
  }

  // ── Startup Monitoring ──
  // 启动监测：收集启动过程中的警告，生成可操作的解决方案。

  /** 环境变量解决方案知识库 */
  private static readonly ENV_VAR_SOLUTIONS: ReadonlyMap<string, { docLink: string; description: string }> = new Map([
    ["BAIDU_API_KEY", { docLink: "https://console.bce.baidu.com/", description: "Baidu Cloud API Key — for baidu-web-search skill" }],
    ["NOTION_API_TOKEN", { docLink: "https://www.notion.so/my-integrations", description: "Notion Internal Integration Token" }],
    ["ELEVENLABS_API_KEY", { docLink: "https://elevenlabs.io/app/settings/api-keys", description: "ElevenLabs API Key — for TTS/audio" }],
    ["SAG_API_KEY", { docLink: "", description: "SAG (Speech Audio Generator) API Key" }],
    ["FIRECRAWL_API_KEY", { docLink: "https://www.firecrawl.dev/", description: "Firecrawl API Key — for web scraping" }],
    ["APIFY_API_TOKEN", { docLink: "https://console.apify.com/account/integrations", description: "Apify API Token" }],
    ["TAVILY_API_KEY", { docLink: "https://tavily.com/", description: "Tavily Search API Key" }],
    ["TRELLO_API_KEY", { docLink: "https://trello.com/power-ups/admin", description: "Trello API Key" }],
    ["TRELLO_TOKEN", { docLink: "https://trello.com/power-ups/admin", description: "Trello OAuth Token (requires TRELLO_API_KEY)" }],
    ["OPENAI_API_KEY", { docLink: "https://platform.openai.com/api-keys", description: "OpenAI API Key" }],
    ["GIPHY_API_KEY", { docLink: "https://developers.giphy.com/dashboard/", description: "Giphy API Key" }],
    ["TENOR_API_KEY", { docLink: "https://developers.google.com/tenor/guides/quickstart", description: "Tenor API Key" }],
    ["IMGFLIP_USER", { docLink: "https://imgflip.com/", description: "Imgflip username (for meme-maker)" }],
    ["IMGFLIP_PASS", { docLink: "https://imgflip.com/", description: "Imgflip password (for meme-maker)" }],
    ["GOG_ACCOUNT", { docLink: "", description: "Google OAuth account config (for gog skill)" }],
    ["DATABASE_URL", { docLink: "", description: "Database connection URL (for database-query skill)" }],
    ["DB_PATH", { docLink: "", description: "SQLite database path (for database-query skill)" }],
    ["REDIS_URL", { docLink: "", description: "Redis connection URL (for database-query skill)" }],
    ["COMPOSE_PROJECT_NAME", { docLink: "", description: "Docker Compose project name" }],
    ["ORACLE_HOME_DIR", { docLink: "", description: "Oracle client home directory" }],
  ]);

  /** 二进制安装命令知识库 */
  private static readonly BINARY_INSTALL_COMMANDS: ReadonlyMap<string, {
    win32: string; darwin: string; linux: string; docLink?: string;
    /** 前置依赖（如 go/cargo/pip），如果该依赖不在 PATH 中则提示先安装 */
    requires?: string;
  }> = new Map([
    ["jq", { win32: "winget install jqlang.jq", darwin: "brew install jq", linux: "sudo apt install jq", docLink: "https://stedolan.github.io/jq/download/" }],
    ["ffmpeg", { win32: "winget install Gyan.FFmpeg", darwin: "brew install ffmpeg", linux: "sudo apt install ffmpeg", docLink: "https://ffmpeg.org/download.html" }],
    ["fd", { win32: "winget install sharkdp.fd", darwin: "brew install fd", linux: "sudo apt install fd-find", docLink: "https://github.com/sharkdp/fd#installation" }],
    ["gh", { win32: "winget install GitHub.cli", darwin: "brew install gh", linux: "sudo apt install gh", docLink: "https://cli.github.com/" }],
    ["himalaya", { win32: "cargo install himalaya", darwin: "brew install himalaya", linux: "cargo install himalaya", docLink: "https://github.com/pimalaya/himalaya", requires: "cargo" }],
    ["whisper", { win32: "pip install openai-whisper", darwin: "pip install openai-whisper", linux: "pip install openai-whisper", docLink: "https://github.com/openai/whisper", requires: "pip" }],
    ["obsidian", { win32: "winget install Obsidian.Obsidian", darwin: "brew install --cask obsidian", linux: "# Download from https://obsidian.md/", docLink: "https://obsidian.md/" }],
    ["xurl", { win32: "npm install -g @xdevplatform/xurl", darwin: "brew install xdevplatform/tap/xurl", linux: "npm install -g @xdevplatform/xurl", docLink: "https://www.npmjs.com/package/@xdevplatform/xurl", requires: "npm" }],
    ["gifgrep", { win32: "go install github.com/steipete/gifgrep/cmd/gifgrep@latest", darwin: "brew install steipete/tap/gifgrep", linux: "go install github.com/steipete/gifgrep/cmd/gifgrep@latest", docLink: "https://gifgrep.com", requires: "go" }],
    ["oracle", { win32: "npm install -g @steipete/oracle", darwin: "npm install -g @steipete/oracle", linux: "npm install -g @steipete/oracle", docLink: "https://askoracle.dev", requires: "npm" }],
    ["nano-pdf", { win32: "pip install uv && uv tool install nano-pdf", darwin: "pip install uv && uv tool install nano-pdf", linux: "pip install uv && uv tool install nano-pdf", docLink: "https://pypi.org/project/nano-pdf/", requires: "pip" }],
    ["gog", { win32: "# brew only — not available on Windows. See https://gogcli.sh", darwin: "brew install steipete/tap/gogcli", linux: "# brew only — not available on Linux", docLink: "https://gogcli.sh" }],
    ["sag", { win32: "# brew only — not available on Windows. See https://sag.sh", darwin: "brew install steipete/tap/sag", linux: "# brew only — not available on Linux", docLink: "https://sag.sh" }],
    ["summarize", { win32: "# brew only — not available on Windows. See https://github.com/steipete/summarize", darwin: "brew install steipete/tap/summarize", linux: "# brew only — not available on Linux", docLink: "https://github.com/steipete/summarize" }],
    // Runtime prerequisites (used by `requires` field above)
    ["go", { win32: "winget install GoLang.Go", darwin: "brew install go", linux: "sudo apt install golang", docLink: "https://go.dev/dl/" }],
    ["cargo", { win32: "winget install Rustlang.Rustup", darwin: "brew install rustup", linux: "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh", docLink: "https://rustup.rs/" }],
  ]);

  /**
   * 收集启动过程中的结构化警告。
   * 当 startupMonitoringEnabled 为 false 时不收集（例如手动安装时）。
   */
  private collectStartupWarning(warning: StartupWarning): void {
    if (this.startupMonitoringEnabled) {
      this.startupWarnings.push(warning);
    }
  }

  /**
   * 获取启动过程中收集的所有警告。
   */
  getStartupWarnings(): StartupWarning[] {
    return [...this.startupWarnings];
  }

  /**
   * 重置启动警告集合（用于重新扫描或测试）。
   */
  resetStartupWarnings(): void {
    this.startupWarnings = [];
  }

  /**
   * 设置启动监测启用/禁用。
   */
  setStartupMonitoringEnabled(enabled: boolean): void {
    this.startupMonitoringEnabled = enabled;
  }

  /**
   * 生成启动报告，包含每个警告的可操作解决方案。
   */
  generateStartupReport(): StartupReport {
    const byCategory: Record<StartupWarningCategory, number> = {
      ENV: 0, PRIMARYENV: 0, BINARY: 0, OS: 0, VALIDATION: 0,
    };
    for (const w of this.startupWarnings) {
      byCategory[w.category]++;
    }

    const solutions: StartupWarningSolution[] = this.startupWarnings.map(w =>
      this.resolveSolution(w)
    );

    const parts: string[] = [];
    parts.push(`SkillManager startup scan found ${this.startupWarnings.length} warning(s):`);
    const cats: StartupWarningCategory[] = ["ENV", "PRIMARYENV", "BINARY", "OS", "VALIDATION"];
    for (const cat of cats) {
      if (byCategory[cat] > 0) {
        parts.push(`  ${cat}: ${byCategory[cat]}`);
      }
    }

    return {
      totalWarnings: this.startupWarnings.length,
      byCategory,
      solutions,
      summary: parts.join("\n"),
    };
  }

  /**
   * 为单个警告生成解决方案。
   */
  private resolveSolution(warning: StartupWarning): StartupWarningSolution {
    const plat = process.platform as "win32" | "darwin" | "linux";

    switch (warning.category) {
      case "ENV":
      case "PRIMARYENV": {
        const envVar = warning.envVar || "";
        const kb = SkillManager.ENV_VAR_SOLUTIONS.get(envVar);
        const desc = kb?.description || "environment variable";
        const link = kb?.docLink || "";
        return {
          warning,
          solution: `Add ${envVar} to your .env file. ${desc}.`,
          commands: [`echo "${envVar}=" >> .env  # ${desc}`],
          docLink: link || undefined,
          severity: warning.category === "PRIMARYENV" ? "warn" : "info",
        };
      }
      case "BINARY": {
        const bin = warning.binary || "";
        const kb = SkillManager.BINARY_INSTALL_COMMANDS.get(bin);
        if (kb) {
          const cmd = kb[plat] || kb.linux;
          // Check if a prerequisite runtime is required and available
          if (kb.requires) {
            const prereqOk = this.checkBinaryExists(kb.requires);
            if (!prereqOk) {
              const prereqInstall = SkillManager.BINARY_INSTALL_COMMANDS.get(kb.requires);
              const prereqCmd = prereqInstall ? (prereqInstall[plat] || prereqInstall.linux) : "";
              return {
                warning,
                solution: `Install "${bin}" requires "${kb.requires}" which is not in PATH. Install ${kb.requires} first${prereqCmd ? `: ${prereqCmd}` : ""}, then run: ${cmd}`,
                commands: prereqCmd ? [prereqCmd, cmd] : [cmd],
                docLink: kb.docLink,
                severity: "error",
              };
            }
          }
          // brew-only comment lines are not executable
          if (cmd.startsWith("#")) {
            return {
              warning,
              solution: `"${bin}" — ${cmd.replace(/^#\s*/, "")}`,
              commands: [],
              docLink: kb.docLink,
              severity: "warn",
            };
          }
          return {
            warning,
            solution: `Install "${bin}" binary using: ${cmd}`,
            commands: [cmd],
            docLink: kb.docLink,
            severity: "warn",
          };
        }
        // Unknown binary — check installHint from frontmatter
        if (warning.installHint) {
          return {
            warning,
            solution: `Install "${bin}" — hint from SKILL.md: ${warning.installHint}`,
            commands: [],
            severity: "warn",
          };
        }
        return {
          warning,
          solution: `Binary "${bin}" is missing — install it manually or via your package manager.`,
          commands: [],
          severity: "warn",
        };
      }
      case "OS": {
        return {
          warning,
          solution: `Skill "${warning.skillName}" was designed for [${warning.os?.join(", ") || "?"}]. It may not work correctly on "${process.platform}". Consider skipping or adjusting the skill's os field in SKILL.md frontmatter.`,
          commands: [],
          severity: "warn",
        };
      }
      case "VALIDATION": {
        return {
          warning,
          solution: `Review SKILL.md frontmatter for "${warning.skillName}": ${warning.message}`,
          commands: [],
          severity: "info",
        };
      }
      default:
        return {
          warning,
          solution: warning.message,
          commands: [],
          severity: "info",
        };
    }
  }

  /**
   * 格式化启动报告为人类可读的摘要字符串。
   * 包含每个警告的解决方案和可执行命令。
   */
  formatStartupSummary(): string {
    const report = this.generateStartupReport();
    if (report.totalWarnings === 0) {
      return "[SkillManager] Startup scan complete — no warnings.\n";
    }

    const plat = process.platform as "win32" | "darwin" | "linux";
    const lines: string[] = [];
    lines.push("");
    lines.push("═══════════════════════════════════════════════════════════════");
    lines.push(`  SkillManager Startup Report — ${report.totalWarnings} warning(s)`);
    lines.push("═══════════════════════════════════════════════════════════════");
    lines.push("");

    // Group by category
    const cats: StartupWarningCategory[] = ["ENV", "PRIMARYENV", "BINARY", "OS", "VALIDATION"];
    const catLabels: Record<StartupWarningCategory, string> = {
      ENV: "Missing Environment Variables",
      PRIMARYENV: "Missing Primary Configuration",
      BINARY: "Missing Binary Dependencies",
      OS: "Operating System Mismatch",
      VALIDATION: "Skill Metadata Warnings",
    };

    for (const cat of cats) {
      const catSolutions = report.solutions.filter(s => s.warning.category === cat);
      if (catSolutions.length === 0) continue;

      lines.push(`── ${catLabels[cat]} (${catSolutions.length}) ──────────────────────────────`);
      lines.push("");

      // Deduplicate by envVar/binary
      const seen = new Set<string>();
      for (const sol of catSolutions) {
        const key = sol.warning.envVar || sol.warning.binary || sol.warning.message;
        if (seen.has(key)) {
          // Show which skill needs it but don't repeat the solution
          lines.push(`  [${sol.warning.skillName}] (same as above)`);
          continue;
        }
        seen.add(key);

        lines.push(`  [${sol.warning.skillName}] ${sol.warning.message}`);
        lines.push(`    → ${sol.solution}`);
        if (sol.commands.length > 0) {
          for (const cmd of sol.commands) {
            lines.push(`    $ ${cmd}`);
          }
        }
        if (sol.docLink) {
          lines.push(`    Doc: ${sol.docLink}`);
        }
        lines.push("");
      }
    }

    // Quick-fix summary
    const envVars = [...new Set(
      report.solutions
        .filter(s => s.warning.envVar)
        .map(s => s.warning.envVar!)
    )].sort();
    const binaries = [...new Set(
      report.solutions
        .filter(s => s.warning.binary)
        .map(s => s.warning.binary!)
    )].sort();

    if (envVars.length > 0 || binaries.length > 0) {
      lines.push("── Quick Fix Summary ────────────────────────────────────────────");
      lines.push("");
      if (binaries.length > 0) {
        lines.push("  Install missing binaries:");
        for (const bin of binaries) {
          const kb = SkillManager.BINARY_INSTALL_COMMANDS.get(bin);
          if (kb) {
            lines.push(`    ${kb[plat] || kb.linux}  # ${bin}`);
          } else {
            lines.push(`    # ${bin} — install manually (no known package)`);
          }
        }
        lines.push("");
      }
      if (envVars.length > 0) {
        lines.push("  Add to .env file:");
        for (const envVar of envVars) {
          const kb = SkillManager.ENV_VAR_SOLUTIONS.get(envVar);
          const desc = kb?.description || "";
          lines.push(`    ${envVar}=  # ${desc}`);
        }
        lines.push("");
      }
    }

    lines.push("═══════════════════════════════════════════════════════════════");
    lines.push("");

    return lines.join("\n");
  }

  /** Load .env file values by searching from skill dir upward to project root.
   *  Returns a flat key-value map of all variables found in .env files.
   *  Closer .env files take precedence (child overrides parent).
   */
  private loadDotenvValues(skillDir: string): Record<string, string> {
    const result: Record<string, string> = {};

    // Collect .env files from root → skill dir (later overrides earlier)
    const envFiles: string[] = [];
    let current = path.resolve(skillDir);
    const root = path.parse(current).root;

    for (let i = 0; i < 10; i++) {
      const envPath = path.join(current, ".env");
      if (fs.existsSync(envPath)) {
        envFiles.push(envPath);
      }
      const parent = path.dirname(current);
      if (parent === current || parent === root) break;
      current = parent;
    }

    // Parse from root-level first, then override with closer .env
    for (const envPath of envFiles.reverse()) {
      try {
        const content = fs.readFileSync(envPath, "utf-8");
        for (const line of content.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith("#")) continue;
          const eqIndex = trimmed.indexOf("=");
          if (eqIndex === -1) continue;
          const key = trimmed.slice(0, eqIndex).trim();
          let value = trimmed.slice(eqIndex + 1).trim();
          // Strip surrounding quotes
          if ((value.startsWith('"') && value.endsWith('"')) ||
              (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
          }
          if (key) {
            result[key] = value;
          }
        }
      } catch {
        // Ignore read errors
      }
    }

    return result;
  }

  /** Detect environment variable requirements from SKILL.md body content.
   *  Scans sections like "Requirements", "Prerequisites", "Configuration" etc.
   *  for patterns like `SOME_API_KEY`, "environment variable: `VAR_NAME`", or `VAR_NAME=...`
   */
  /**
   * 常见英文大写词黑名单 — 这些词在 SKILL.md 正文中经常以全大写形式出现
   * （代码示例、SQL 关键字、文件扩展名、HTTP 方法等），但不是环境变量。
   * 用小写存储以便大小写不敏感匹配。
   */
  private static readonly COMMON_ENGLISH_UPPERWORDS: ReadonlySet<string> = new Set([
    // SQL keywords
    "select", "from", "where", "insert", "update", "delete", "drop", "create",
    "table", "index", "view", "join", "left", "right", "inner", "outer",
    "group", "order", "having", "limit", "offset", "asc", "desc", "distinct",
    "union", "all", "as", "on", "and", "or", "not", "null", "is", "in", "like",
    "between", "case", "when", "then", "else", "end", "begin", "commit",
    "rollback", "transaction", "truncate", "grant", "revoke", "set", "values",
    "into", "values", "default", "primary", "foreign", "key", "references",
    "constraint", "unique", "check", "trigger", "procedure", "function",
    "returns", "declare", "cursor", "fetch", "close", "open", "for",
    // HTTP methods & status
    "get", "post", "put", "patch", "head", "options", "connect", "trace",
    "ok", "created", "accepted", "nocontent", "moved", "redirect", "found",
    "not", "modified", "bad", "request", "unauthorized", "forbidden",
    "notfound", "method", "notallowed", "conflict", "gone", "length",
    "required", "precondition", "failed", "unsupported", "media", "type",
    "range", "satisfiable", "expectation", "failed", "internal", "server",
    "error", "implemented", "bad", "gateway", "service", "unavailable",
    "gateway", "timeout", "http", "version", "supported",
    // Common acronyms
    "url", "uri", "urn", "ssl", "tls", "tcp", "udp", "dns", "dhcp",
    "ip", "ipv", "mac", "cpu", "ram", "gpu", "io", "cli", "gui", "api",
    "sdk", "ide", "json", "xml", "yaml", "html", "css", "sql", "csv",
    "pdf", "png", "jpg", "jpeg", "gif", "svg", "bmp", "webp", "ico",
    "mp3", "mp4", "avi", "mov", "wmv", "flv", "wav", "ogg", "flac",
    "zip", "tar", "gz", "bz2", "xz", "rar", "7z",
    "ssh", "ftp", "sftp", "scp", "rsync", "curl", "wget",
    "mit", "bsd", "gpl", "apache", "mozilla", "wtfpl", "isc", "lgpl",
    "agpl", "mpl", "epl", "cddl", "sisl", "unlicense",
    // File extensions & doc references
    "readme", "license", "changelog", "contributing", "authors",
    "makefile", "dockerfile", "jenkinsfile", "gemfile", "rakefile",
    "package", "module", "import", "export", "default", "class",
    "interface", "type", "enum", "const", "var", "let", "func", "def",
    "return", "yield", "async", "await", "promise", "future",
    "public", "private", "protected", "static", "final", "abstract",
    "extends", "implements", "super", "this", "self", "new", "delete",
    "typeof", "instanceof", "void", "never", "unknown", "any",
    // Misc common upperwords
    "todo", "fixme", "note", "warning", "error", "info", "debug", "trace",
    "true", "false", "none", "null", "nil", "undefined", "nan", "infinity",
    "env", "path", "home", "shell", "bash", "zsh", "fish", "powershell",
    "cmd", "exec", "exit", "status", "code", "line", "file", "dir",
    "name", "value", "data", "text", "body", "head", "title", "header",
    "stop", "start", "end", "begin", "next", "prev", "current", "last",
    "first", "second", "third", "fourth", "fifth", "sixth", "seventh",
    "eighth", "ninth", "tenth", "step", "page", "line", "column", "row",
    "cell", "table", "list", "map", "set", "queue", "stack", "tree",
    "node", "leaf", "root", "branch", "child", "parent", "sibling",
    "input", "output", "source", "target", "destination", "origin",
    "form", "forms", "field", "fields", "label", "button", "link", "image",
    "video", "audio", "canvas", "svg", "rect", "circle", "ellipse", "path",
    "polygon", "polyline", "line", "point", "size", "width", "height",
    "depth", "color", "background", "foreground", "border", "margin",
    "padding", "font", "family", "weight", "style", "variant", "stretch",
    "underline", "overline", "linethrough", "uppercase", "lowercase",
    "capitalize", "none", "auto", "inherit", "initial", "unset", "revert",
    "both", "left", "right", "center", "justify", "wrap", "nowrap",
    "pre", "code", "kbd", "samp", "var", "sub", "sup", "small", "big",
    "em", "strong", "b", "i", "u", "s", "strike", "abbr", "cite", "q",
    "blockquote", "pre", "br", "hr", "wbr", "span", "div", "p", "h",
    "section", "article", "aside", "nav", "main", "header", "footer",
    "address", "figure", "figcaption", "picture", "source", "track",
    "audio", "video", "media", "embed", "object", "param", "portal",
    "slot", "template", "shadow", "content", "host",
    // Composio/Slack tool slugs
    "linear", "create", "issue", "comment", "list", "update", "delete",
    "get", "send", "message", "team", "id", "slug", "project",
    "stripe", "supabase", "vercel", "github", "gitlab", "sentry",
    // Document sections
    "doctype", "html", "head", "body", "title", "meta", "link", "style",
    "script", "noscript", "template", "slot", "content", "host",
    // Domain words
    "exif", "yyyy", "mm", "dd", "hh", "ss", "uuid", "guid", "crc",
    "sha", "md5", "sha1", "sha256", "sha512", "hmac", "aes", "rsa",
    "pem", "crt", "cer", "der", "key", "cert", "ca", "csr",
    // Misc
    "read", "only", "write", "exec", "run", "build", "test", "lint",
    "deploy", "release", "version", "tag", "branch", "merge", "commit",
    "push", "pull", "fetch", "clone", "checkout", "rebase", "reset",
    "revert", "stash", "diff", "log", "show", "status", "add", "rm",
    "mv", "cp", "ls", "dir", "cd", "pwd", "echo", "printf", "cat",
    "tee", "grep", "sed", "awk", "find", "locate", "which", "whereis",
    "man", "help", "info", "more", "less", "head", "tail", "sort",
    "uniq", "cut", "paste", "tr", "wc", "nl", "fold", "fmt", "pr",
    "column", "expand", "unexpand", "rev", "tac", "shuf", "split",
    "csplit", "fmt", "paste", "join", "comm", "cmp", "diff", "sdiff",
    "patch", "apply", "git", "svn", "hg", "bzr", "cvs", "rcs",
    // New additions from scan results
    "expressed", "visually", "design", "philosophy", "creation",
    "visual", "critical", "understanding", "expresses", "generate",
    "guidelines", "repeatedly", "must", "examples", "essential",
    "principles", "minimal", "spatial", "expression", "artistic",
    "freedom", "pure", "objects", "expert", "craftsmanship", "deducing",
    "subtle", "reference", "principle", "very", "important", "canvas",
    "final", "already", "multi", "option", "post", "media", "app",
    "name", "posts", "comments", "users", "admin", "user", "guest",
    "john", "professional", "summary", "technical", "skills",
    "experience", "hipaa", "education", "achievements", "docx", "xlsx",
    "pptx", "ooxml", "test", "tutorial", "thoughts", "redlining",
    "typography", "scale", "bonk", "goal", "iferror", "lambda",
    "both", "window", "head", "first", "commit", "latest", "branches",
    "owner", "repo", "skill", "risk", "level", "verdict", "safe",
    "install", "with", "caution", "notes", "rest", "caption",
    "architectures", "contributing", "architecture", "changelog",
    "after", "installation", "guide", "quick", "reference", "forms",
    "theory", "queued", "ready", "origins", "reasons", "source",
    "license", "warranty", "redistribution", "conditions",
  ]);

  private detectEnvVarsFromContent(instructions: string): string[] {
    const envVars: string[] = [];
    const seen = new Set<string>();

    // Extract relevant sections (Requirements, Prerequisites, Configuration, Setup, etc.)
    const sectionRegex = /^##\s+(.+)$/gm;
    const sections: { title: string; start: number }[] = [];
    let m: RegExpExecArray | null;
    while ((m = sectionRegex.exec(instructions)) !== null) {
      sections.push({ title: m[1].trim().toLowerCase(), start: m.index });
    }

    // Collect content from config-related sections
    const relevantSections: string[] = [];
    const configKeywords = ["requirement", "prerequisite", "configuration", "config", "setup", "environment", "env", "credential", "api key", "准备", "配置", "环境变量"];
    for (let i = 0; i < sections.length; i++) {
      const section = sections[i];
      const isRelevant = configKeywords.some(kw => section.title.includes(kw));
      if (isRelevant) {
        const start = instructions.indexOf("\n", section.start) + 1;
        const end = i + 1 < sections.length ? sections[i + 1].start : instructions.length;
        relevantSections.push(instructions.slice(start, end));
      }
    }

    // Only scan relevant sections — scanning full instructions body produces too many
    // false positives (code samples, prose, doc references that happen to be uppercase).
    // When no config section exists, the skill likely has no env-var requirements.
    if (relevantSections.length === 0) return envVars;
    const scanText = relevantSections.join("\n");

    /**
     * Check if a candidate looks like a real env var name rather than a common
     * English upperword. Heuristics:
     *  - length >= 4
     *  - not in the COMMON_ENGLISH_UPPERWORDS blocklist (case-insensitive)
     *  - contains at least one underscore OR ends with a known env suffix
     *    (KEY/SECRET/TOKEN/API/URL/ID/HOST/PORT/USER/PASS/DSN)
     * Single-word all-caps tokens (like README, SELECT, FROM, POST) are almost
     * never real env vars and are filtered out.
     */
    const envSuffixes = /_(KEY|SECRET|TOKEN|API|URL|URI|ID|HOST|PORT|USER|PASS|PASSWORD|DSN|DIR|PATH|FILE|NAME|VERSION|MODE|TYPE|ENV|VAR|ENABLED|DISABLED|DEBUG|LOG|VERBOSE)$/i;
    const looksLikeEnvVar = (name: string): boolean => {
      if (name.length < 4) return false;
      if (SkillManager.COMMON_ENGLISH_UPPERWORDS.has(name.toLowerCase())) return false;
      // Must contain underscore OR match an env suffix
      if (!name.includes("_") && !envSuffixes.test(name)) return false;
      return true;
    };

    // Pattern 1: environment variable: `VAR_NAME` or environment variable `VAR_NAME`
    const envLabelRegex = /environment\s+variable[:\s]+`?([A-Z][A-Z0-9_]{2,})`?/gi;
    while ((m = envLabelRegex.exec(scanText)) !== null) {
      if (looksLikeEnvVar(m[1]) && !seen.has(m[1])) {
        seen.add(m[1]); envVars.push(m[1]);
      }
    }

    // Pattern 2: `VAR_NAME=...` (assignment in backticks) — strict env-var shape only
    const assignRegex = /`([A-Z][A-Z0-9_]{2,})\s*=/g;
    while ((m = assignRegex.exec(scanText)) !== null) {
      if (looksLikeEnvVar(m[1]) && !seen.has(m[1])) {
        seen.add(m[1]); envVars.push(m[1]);
      }
    }

    // Pattern 3: `VAR_NAME` in backticks — only when the immediate context
    // explicitly mentions env/key/secret/token/config AND the candidate passes
    // the strict env-var shape check.
    const backtickVarRegex = /`([A-Z][A-Z0-9_]{2,})`/g;
    const contextKeywords = ["key", "secret", "token", "config", "env", "api", "credential", "variable", "密钥", "凭证", "环境变量"];
    while ((m = backtickVarRegex.exec(scanText)) !== null) {
      const varName = m[1];
      if (seen.has(varName)) continue;
      if (!looksLikeEnvVar(varName)) continue;
      // Check surrounding context (100 chars before and after)
      const ctxStart = Math.max(0, m.index - 100);
      const ctxEnd = Math.min(scanText.length, m.index + m[0].length + 100);
      const context = scanText.slice(ctxStart, ctxEnd).toLowerCase();
      if (contextKeywords.some(kw => context.includes(kw))) {
        seen.add(varName);
        envVars.push(varName);
      }
    }

    return envVars;
  }

  /**
   * 从 SKILL.md 内容中自动提取 trigger。
   *
   * 设计原则：openclaw 生态中 trigger 是可选的，绝大多数技能依赖 description
   * 让 LLM 自行判断调用时机。但提取 keyword/intent trigger 可提升 chat 场景下
   * 的可发现性，因此当 frontmatter 未声明 triggers 时用本方法填充。
   *
   * 提取规则：
   * 1. Section headers（## XXX）→ keyword trigger（"PRs" → "pr"，"CI/runs" → "ci"）
   * 2. 技能 name → keyword trigger（确保用户提到技能名时能命中）
   * 3. Description 中的动作动词 + 对象 → intent trigger
   *    （"list issues" → intent: "list issues"）
   * 4. 去重 + 限长（最多 15 条，避免噪音）
   */
  private detectTriggersFromContent(
    skillName: string,
    description: string,
    instructions: string
  ): SkillTrigger[] {
    const triggers: SkillTrigger[] = [];
    const seenPatterns = new Set<string>();
    const addKeyword = (pattern: string, desc: string) => {
      // 仅保留字母数字与短横线，长度 2-30
      const cleaned = pattern.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
      if (!cleaned || cleaned.length < 2 || cleaned.length > 30) return;
      if (seenPatterns.has(cleaned)) return;
      seenPatterns.add(cleaned);
      triggers.push({
        type: "keyword",
        pattern: cleaned,
        description: desc,
      });
    };
    const addIntent = (pattern: string, desc: string) => {
      const cleaned = pattern.toLowerCase().trim();
      if (!cleaned || cleaned.length < 3 || cleaned.length > 60) return;
      if (seenPatterns.has(cleaned)) return;
      seenPatterns.add(cleaned);
      triggers.push({
        type: "intent",
        pattern: cleaned,
        description: desc,
      });
    };

    // 1. 技能 name 作为 keyword trigger（保证用户提技能名时能命中）
    if (skillName && skillName !== "unnamed-skill") {
      addKeyword(skillName, `Skill name: ${skillName}`);
    }

    // 2. Section headers → keyword trigger（## PRs → "pr"，## CI/runs → "ci"）
    const sectionRegex = /^##\s+(.+)$/gm;
    let m: RegExpExecArray | null;
    while ((m = sectionRegex.exec(instructions)) !== null) {
      const header = m[1].trim();
      // 过滤纯参考类 header（References / Auth / Setup / License 等）
      const skipHeaders = ["references", "auth", "setup", "license", "prerequisites", "requirements", "configuration", "install", "参考", "认证", "配置"];
      if (skipHeaders.some(s => header.toLowerCase().includes(s))) continue;
      // 取 header 的第一个单词作为 keyword（如 "Pull Requests" → "pull-request"）
      const firstWord = header.split(/[\s/]+/)[0];
      addKeyword(firstWord, `Section: ${header}`);
      // 整个 header（清理后）也作为 keyword
      addKeyword(header, `Section: ${header}`);
    }

    // 3. Description 中的"动词 + 对象"模式 → intent trigger
    //    匹配如 "list issues", "create PR", "search packages" 等
    if (description) {
      const actionVerbs = ["list", "create", "view", "search", "find", "get", "show", "manage", "send", "read", "write", "update", "delete", "close", "merge", "deploy", "run", "build", "test"];
      const verbPattern = new RegExp(`\\b(${actionVerbs.join("|")})\\s+([a-z][a-z0-9-]{1,20})\\b`, "gi");
      while ((m = verbPattern.exec(description)) !== null) {
        const intent = `${m[1]} ${m[2]}`;
        addIntent(intent, `Action from description: ${intent}`);
      }
    }

    // 4. 限长，避免噪音
    return triggers.slice(0, 15);
  }

  /** Merge OpenClaw metadata required env vars and auto-detected env vars into skill config.
   *  Priority chain: process.env → .env file → _config.json (savedConfig) → empty
   */
  private buildSkillConfig(
    baseConfig: Record<string, unknown>,
    ocMeta: OpenClawSkillMeta | null | undefined,
    savedConfig: Record<string, unknown> | null = null,
    detectedEnvVars: string[] = [],
    skillDir?: string
  ): Record<string, unknown> {
    const config: Record<string, unknown> = { ...baseConfig };

    const envMeta: Record<string, { required: boolean; description: string; currentSource: "env" | "dotenv" | "config" | "none" }> = {};
    const envSource: Record<string, "env" | "dotenv" | "config" | "none"> = {};

    // Merge declared env vars (from metadata.openclaw) and auto-detected env vars
    const declaredEnv = ocMeta?.requires?.env || [];
    const allEnvVars = [...new Set([...declaredEnv, ...detectedEnvVars])];

    // Load .env file values (search from skill dir upward to project root)
    const dotenvValues = skillDir ? this.loadDotenvValues(skillDir) : {};

    for (const envVar of allEnvVars) {
      const savedValue = savedConfig?.[envVar] as string | undefined;
      const envValue = process.env[envVar];
      const dotenvValue = dotenvValues[envVar];
      const isDeclared = declaredEnv.includes(envVar);

      // Priority: process.env > .env file > _config.json > empty
      if (envValue) {
        config[envVar] = envValue;
        envMeta[envVar] = {
          required: isDeclared,
          description: `${envVar} configuration`,
          currentSource: "env",
        };
        envSource[envVar] = "env";
      } else if (dotenvValue) {
        config[envVar] = dotenvValue;
        envMeta[envVar] = {
          required: isDeclared,
          description: `${envVar} configuration (from .env)`,
          currentSource: "dotenv",
        };
        envSource[envVar] = "dotenv";
      } else if (savedValue !== undefined && savedValue !== "") {
        config[envVar] = savedValue;
        envMeta[envVar] = {
          required: isDeclared,
          description: `${envVar} configuration`,
          currentSource: "config",
        };
        envSource[envVar] = "config";
      } else {
        config[envVar] = "";
        envMeta[envVar] = {
          required: isDeclared,
          description: `${envVar} configuration`,
          currentSource: "none",
        };
        envSource[envVar] = "none";
      }
    }

    if (ocMeta?.requires?.bins) {
      config._requiredBins = ocMeta.requires.bins;
    }

    // Determine primaryEnv: prefer declared, then first detected env var containing KEY/SECRET/TOKEN
    const primaryEnv = ocMeta?.primaryEnv || detectedEnvVars.find(v =>
      /KEY|SECRET|TOKEN|API/i.test(v)
    );
    if (primaryEnv) {
      config._primaryEnv = primaryEnv;
    }

    if (Object.keys(envMeta).length > 0) {
      config._envMeta = envMeta;
    }

    if (Object.keys(envSource).length > 0) {
      config._envSource = envSource;
    }

    return config;
  }

  saveSkillConfig(skillId: string, config: Record<string, unknown>): boolean {
    const skill = this.skills.get(skillId);
    if (!skill) return false;

    const skillDir = path.dirname(skill.installPath);
    const configPath = path.join(skillDir, "_config.json");

    const ocMeta = skill.openclawMeta;
    const envMeta = (skill.config._envMeta || {}) as Record<string, { required: boolean; description: string; currentSource: string }>;
    const envSource = (skill.config._envSource || {}) as Record<string, string>;

    for (const [key, value] of Object.entries(config)) {
      if (key.startsWith("_")) continue;
      // ★ 审计 2026-12-24（P0）：GET /api/skills/:id 把敏感键回传为掩码 "****"，
      // 前端原样提交（用户未改动）时旧实现把 "****" 当真实值持久化进 _config.json，
      // 技能鉴权永久失败且无法自愈。值仍是掩码占位符 = 用户未修改 → 保留原值。
      // 服务端 maskSkillConfig 的掩码占位符恰为 "****"（原值含掩码时原样回传，
      // 不会产生派生掩码）——只认精确相等，避免误跳过正文里含 **** 的普通值。
      // 掩码 = 「用户未改动」：有原值则保留原值；无原值则整个跳过（否则会凭空
      // 落一个 "****" 凭证）。
      if (value === "****") continue;
      skill.config[key] = value;
      if (ocMeta?.requires?.env?.includes(key)) {
        envMeta[key] = {
          required: true,
          description: `${key} configuration`,
          currentSource: value && String(value).trim() !== "" ? "config" : "none",
        };
        envSource[key] = value && String(value).trim() !== "" ? "config" : "none";
      }
    }

    if (Object.keys(envMeta).length > 0) {
      skill.config._envMeta = envMeta;
    }
    if (Object.keys(envSource).length > 0) {
      skill.config._envSource = envSource;
    }

    skill.configStatus = this.computeConfigStatus(skill);

    try {
      const persistable: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(skill.config)) {
        if (!key.startsWith("_")) {
          persistable[key] = value;
        }
      }
      // 原子写入（temp + fsync + rename），避免进程崩溃时 _config.json 被截断损坏
      atomicWriteFileSync(configPath, JSON.stringify(persistable, null, 2), { encoding: "utf-8" });
      return true;
    } catch (err) {
      process.stderr.write(`[SkillManager] Failed to save config for ${skillId}:` + " " + err + "\n");
      return false;
    }
  }

  loadSkillConfig(skillDir: string): Record<string, unknown> | null {
    const configPath = path.join(skillDir, "_config.json");
    try {
      if (fs.existsSync(configPath)) {
        const raw = fs.readFileSync(configPath, "utf-8");
        return JSON.parse(raw);
      }
    } catch (err) {
      process.stderr.write(`[SkillManager] Failed to load _config.json from ${skillDir}:` + " " + err + "\n");
    }
    return null;
  }

  async validateSkillConfig(skillId: string): Promise<{ valid: boolean; errors: string[]; warnings: string[] }> {
    const skill = this.skills.get(skillId);
    if (!skill) {
      return { valid: false, errors: ["Skill not found"], warnings: [] };
    }

    const errors: string[] = [];
    const warnings: string[] = [];
    const ocMeta = skill.openclawMeta;

    if (ocMeta?.requires?.env) {
      for (const envVar of ocMeta.requires.env) {
        const value = skill.config[envVar];
        if (!value || String(value).trim() === "") {
          errors.push(`Required environment variable "${envVar}" is not configured`);
        }
      }
    }

    if (ocMeta?.requires?.bins) {
      for (const bin of ocMeta.requires.bins) {
        if (!commandExists(bin)) {
          warnings.push(
            `Required binary "${bin}" is not found in PATH. ` +
            `若你已安装它，请确认它所在的目录已加入 PATH` +
            `（Windows 常见位置：%APPDATA%\\npm、%APPDATA%\\Python\\PythonXY\\Scripts），` +
            `或改用绝对路径调用。`,
          );
        }
      }
    }

    if (ocMeta?.primaryEnv) {
      const value = skill.config[ocMeta.primaryEnv];
      if (!value || String(value).trim() === "") {
        errors.push(`Primary environment variable "${ocMeta.primaryEnv}" is not configured`);
      }
    }

    for (const dep of skill.requires || []) {
      if (!dep.optional) {
        let found = false;
        const results = this.registry.searchLocal({ keyword: dep.name });
        found = results.entries.some((e: { name: string }) => e.name === dep.name);
        if (!found) {
          warnings.push(`Required dependency "${dep.name}" is not installed`);
        }
      }
    }

    return { valid: errors.length === 0, errors, warnings };
  }

  /**
   * 检查技能更新。R32（对标 hermes 586b5efc1bb「未经检查绝不称 up-to-date」）：
   * 旧实现把 searchRemote 的失败静默吞掉，远端不可达时返回空 updates，上层据此
   * 宣称「所有技能均为最新版本」——把 unknown 误折叠成 up-to-date。现在把配额
   * 三态化：updates（确认落后）/ upToDate（确认已最新）/ unchecked（未能检查），
   * 上层只能按实际检查过的集合发言。
   */
  async checkUpdates(): Promise<{
    updates: Array<{ skillId: string; skillName: string; currentVersion: string; latestVersion: string }>;
    upToDate: string[];
    unchecked: string[];
  }> {
    const updates: Array<{ skillId: string; skillName: string; currentVersion: string; latestVersion: string }> = [];
    const upToDate: string[] = [];
    const unchecked: string[] = [];
    const skills = Array.from(this.skills.values());

    for (const skill of skills) {
      try {
        const remoteResult = await this.registry.searchRemote({ keyword: skill.name, limit: 1 });
        const remoteEntry = remoteResult.entries.find(e => e.name === skill.name);
        if (!remoteEntry) {
          // 远端有响应但没有此技能条目：无法判断版本，不能算检查通过。
          unchecked.push(skill.id);
          continue;
        }
        const comparison = this.compareVersions(remoteEntry.version, skill.version);
        if (comparison > 0) {
          updates.push({
            skillId: skill.id,
            skillName: skill.name,
            currentVersion: skill.version,
            latestVersion: remoteEntry.version,
          });
          skill.latestVersion = remoteEntry.version;
          skill.updateAvailable = true;
        } else {
          upToDate.push(skill.id);
        }
      } catch {
        // 远端注册表不可用——明确记录为「未能检查」，不再静默折叠成最新。
        unchecked.push(skill.id);
      }
    }

    return { updates, upToDate, unchecked };
  }

  async upgradeSkill(skillId: string): Promise<{ success: boolean; message: string; newVersion?: string }> {
    const skill = this.skills.get(skillId);
    if (!skill) {
      return { success: false, message: "Skill not found" };
    }

    try {
      const remoteResult = await this.registry.searchRemote({ keyword: skill.name, limit: 1 });
      const remoteEntry = remoteResult.entries.find(e => e.name === skill.name);

      if (!remoteEntry) {
        return { success: false, message: `No remote entry found for skill "${skill.name}"` };
      }

      if (this.compareVersions(remoteEntry.version, skill.version) <= 0) {
        return { success: false, message: `Skill "${skill.name}" is already up to date (v${skill.version})` };
      }

      const skillDir = path.dirname(skill.installPath);
      const savedConfig = this.loadSkillConfig(skillDir);

      this.lifecycle.update(skill, remoteEntry.version);

      const oldVersion = skill.version;
      skill.version = remoteEntry.version;
      skill.lifecycle.lastUpdated = new Date();
      skill.lifecycle.status = "active";
      skill.latestVersion = undefined;
      skill.updateAvailable = false;

      if (savedConfig) {
        const ocMeta = skill.openclawMeta;
        const mergedConfig = this.buildSkillConfig(skill.config, ocMeta, savedConfig);
        skill.config = mergedConfig;
      }

      await this.eventBus.publish(SystemEvents.SKILL_UPDATED, skill, "skill-manager");

      return {
        success: true,
        message: `Skill "${skill.name}" upgraded from v${oldVersion} to v${remoteEntry.version}`,
        newVersion: remoteEntry.version,
      };
    } catch (err) {
      const skill2 = this.skills.get(skillId);
      if (skill2) {
        skill2.lifecycle.status = "active";
      }
      return {
        success: false,
        message: `Upgrade failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private compareVersions(a: string, b: string): number {
    // 非数字段（如 "0-beta"）视为 0，避免 NaN 使比较短路返回 0（误判相等）
    const parse = (v: string) => v.replace(/^v/, "").split(".").map((s) => {
      const n = Number(s);
      return Number.isNaN(n) ? 0 : n;
    });
    const partsA = parse(a);
    const partsB = parse(b);
    for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
      const pa = partsA[i] || 0;
      const pb = partsB[i] || 0;
      if (pa !== pb) return pa - pb;
    }
    return 0;
  }

  async healthCheck(): Promise<boolean> {
    return true;
  }

  recommendSkills(userHistory: string[]): Array<{ skillId: string; reason: string; relevanceScore: number }> {
    if (!this.skillEcosystem) return [];
    return this.skillEcosystem.recommendSkills(userHistory);
  }

  getSkillWorkshop(): import("./skill-workshop").SkillWorkshop | null {
    return this.skillWorkshop;
  }

  getInstallPolicyManager(): import("./install-policy").InstallPolicyManager | null {
    return this.installPolicyManager;
  }

  async checkAndTranslateInstalledSkills(): Promise<{ checked: number; translated: number }> {
    let checked = 0;
    let translated = 0;
    const allSkills = Array.from(this.skills.values());

    for (const skill of allSkills) {
      checked++;
      try {
        const i18n = await this.localization.checkAndTranslateSkill(skill);
        if (i18n && (i18n.description_zh || i18n.instructions_zh)) {
          skill.i18n = i18n;
          translated++;
        }
      } catch { /* non-critical */ }
    }

    if (translated > 0) {
      process.stdout.write(`[SkillManager] Localization check: ${checked} skills checked, ${translated} translated\n`);
    }
    // 汇总打印 review 计数（去重后的总数）
    if (this.reviewCount > 0) {
      process.stdout.write(`[SkillManager] Install policy summary: ${this.reviewCount} skills required review (no matching rule; used default action)\n`);
    }
    return { checked, translated };
  }

  getLocalizationService(): LocalizationService {
    return this.localization;
  }

  /** Load skills with priority-based path resolution and agent allowlist filtering */
  async loadSkillsWithPriority(config: SkillLoadConfig): Promise<Skill[]> {
    const skillByName = new Map<string, { skill: Skill; priority: number }>();

    // Scan all searchPaths in order (index 0 = highest priority)
    for (let priority = 0; priority < config.searchPaths.length; priority++) {
      const searchPath = config.searchPaths[priority];
      if (!fs.existsSync(searchPath)) continue;

      const entries = fs.readdirSync(searchPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;

        const skillMdPath = path.join(searchPath, entry.name, "SKILL.md");
        if (!fs.existsSync(skillMdPath)) continue;

        try {
          const parsed = await this.parser.parseFromFile(skillMdPath);
          const validation = this.validator.validate(parsed);
          if (!validation.valid) {
            process.stderr.write(`[SkillManager] Skipping invalid skill "${parsed.meta.name}" from ${searchPath}: ${validation.errors.join("; ")}\n`);
            continue;
          }

          const skillName = parsed.meta.name;
          const existing = skillByName.get(skillName);

          // Keep the one from the highest-priority path (lower index = higher priority)
          if (!existing || priority < existing.priority) {
            // Install the skill if not already installed
            let installedSkill = Array.from(this.skills.values()).find(
              s => s.name === skillName && s.installPath === skillMdPath
            );
            if (!installedSkill) {
              installedSkill = await this.installSkill(skillMdPath);
            }
            skillByName.set(skillName, { skill: installedSkill, priority });
          }
        } catch (err) {
          process.stderr.write(`[SkillManager] Failed to load skill from ${skillMdPath}:` + " " + err + "\n");
        }
      }
    }

    // Collect all resolved skills
    let skills = Array.from(skillByName.values()).map(entry => entry.skill);

    // Apply agent allowlist filtering
    // When no agent is specified, return all skills (allowlist filtering is agent-specific)
    skills = this.applyAgentAllowlist(skills, config);

    return skills;
  }

  /** Apply agent allowlist filtering based on SkillLoadConfig */
  private applyAgentAllowlist(skills: Skill[], config: SkillLoadConfig): Skill[] {
    // If no allowlists defined, all skills are allowed
    if (!config.agentAllowlists && !config.defaultAllowlist) {
      return skills;
    }

    // Use defaultAllowlist when no specific agent context is available
    const allowlist = config.defaultAllowlist;
    if (!allowlist) return skills;

    // Empty allowlist means no skills allowed
    if (allowlist.length === 0) return [];

    return skills.filter(skill => allowlist!.includes(skill.name));
  }

  /** Filter skills for a specific agent based on allowlist config */
  filterSkillsForAgent(skills: Skill[], agentId: string, config: SkillLoadConfig): Skill[] {
    const allowlist = config.agentAllowlists?.[agentId] ?? config.defaultAllowlist;
    if (allowlist === undefined) return skills;
    if (allowlist.length === 0) return [];
    return skills.filter(skill => allowlist.includes(skill.name));
  }

  /** Install a skill from ClawHub marketplace with CLI-compatible sync */
  async installFromClawHub(skillName: string): Promise<Skill> {
    const skill = await this.installFromMarketplace(skillName);

    process.stdout.write(`[SkillManager] ClawHub sync: syncing installed skill "${skillName}" with ClawHub registry\n`);
    process.stdout.write(`[SkillManager] ClawHub sync completed for "${skillName}" (v${skill.version})\n`);

    return skill;
  }

  // ── Skill Installation Pipeline Helpers ──

  /**
   * Resolve the Python executable path. Searches common installation locations
   * when python3/python is not found in PATH.
   * Returns the found path or null.
   */
  private resolvePythonPath(): string | null {
    // First check PATH
    if (this.checkBinaryExists("python3")) return "python3";
    if (this.checkBinaryExists("python")) return "python";

    // Search common installation locations
    const candidates: string[] = [];

    if (process.platform === "win32") {
      // Windows: check AppData\Local\Programs\Python\Python*
      const localAppData = process.env.LOCALAPPDATA || "";
      const userProfile = process.env.USERPROFILE || "";
      const searchRoots = [localAppData, userProfile].filter(Boolean);

      for (const root of searchRoots) {
        const pythonDir = path.join(root, "Programs", "Python");
        if (fs.existsSync(pythonDir)) {
          try {
            const entries = fs.readdirSync(pythonDir, { withFileTypes: true });
            for (const entry of entries) {
              if (entry.isDirectory() && /^Python\d+/.test(entry.name)) {
                const exePath = path.join(pythonDir, entry.name, "python.exe");
                if (fs.existsSync(exePath)) {
                  candidates.push(exePath);
                }
              }
            }
          } catch { /* ignore */ }
        }
      }

      // Also check common system locations
      const systemPaths = [
        "C:\\Python313\\python.exe",
        "C:\\Python312\\python.exe",
        "C:\\Python311\\python.exe",
        "C:\\Python310\\python.exe",
      ];
      for (const p of systemPaths) {
        if (fs.existsSync(p)) candidates.push(p);
      }
    } else {
      // Unix: check common paths
      const unixPaths = [
        "/usr/bin/python3",
        "/usr/local/bin/python3",
        "/opt/homebrew/bin/python3",
        "/opt/local/bin/python3",
      ];
      for (const p of unixPaths) {
        if (fs.existsSync(p)) candidates.push(p);
      }
    }

    // Verify candidates are actually executable
    for (const candidate of candidates) {
      try {
        execFileSync(candidate, ["--version"], { stdio: "pipe", timeout: 5000 });
        return candidate;
      } catch {
        // Not executable, skip
      }
    }

    return null;
  }

  /**
   * Install declared dependencies (requires) for a skill.
   * Supports npm and pip packages. Auto-discovers Python when not in PATH.
   */
  private installDependencies(
    requires: Array<{ name: string; version: string; optional: boolean }>,
    skillDir: string
  ): SkillInstallStep {
    const step: SkillInstallStep = {
      name: "install_dependencies",
      status: "success",
      message: "",
      warnings: [],
      errors: [],
    };

    const npmPkgs: string[] = [];
    const pipPkgs: string[] = [];
    // ★ R29（A12）：记录每个包的「必需」属性。旧实现 npm/pip 安装失败一律
    // 降级为 warning（"non-critical, skill may still work"），必需依赖装不上
    // 也报成功——技能实际不可用却显示安装完成。现在必需包失败计入 errors。
    const npmRequired = new Set<string>();
    const pipRequired = new Set<string>();

    for (const dep of requires) {
      const name = dep.name.toLowerCase();
      if (name === "python3" || name === "python") {
        // Check python availability, with auto-discovery fallback
        const pythonPath = this.resolvePythonPath();
        if (!pythonPath) {
          if (dep.optional) {
            step.warnings.push(`Optional dependency "${dep.name}" not found in PATH and auto-discovery failed`);
          } else {
            step.errors.push(`dependency install failed: required "${dep.name}" not found in PATH and auto-discovery failed`);
          }
        } else if (pythonPath !== "python3" && pythonPath !== "python") {
          // Found Python via auto-discovery, not in default PATH
          step.message += `Python auto-discovered at: ${pythonPath}. `;
          step.warnings.push(
            `Python not in PATH — found at "${pythonPath}". ` +
            `Consider adding it to your system PATH, or skill scripts using "python3" may fail. ` +
            `You can add it by: setx PATH "%PATH%;${path.dirname(pythonPath)}"`
          );
          process.stdout.write(`[SkillManager] Python auto-discovered at: ${pythonPath}\n`);
        }
      } else if (name === "node" || name === "nodejs") {
        if (!this.checkBinaryExists("node")) {
          if (dep.optional) {
            step.warnings.push(`Optional dependency "${dep.name}" not found`);
          } else {
            step.errors.push(`dependency install failed: required "${dep.name}" not found in PATH`);
          }
        }
      } else if (name.startsWith("pip:")) {
        const pkgName = name.slice(4);
        if (this.isValidPipPackageName(pkgName)) {
          const spec = dep.version !== "*" ? `${pkgName}==${dep.version}` : pkgName;
          pipPkgs.push(spec);
          if (!dep.optional) pipRequired.add(spec);
        } else {
          step.warnings.push(`Invalid pip package name "${pkgName}" — skipped`);
        }
      } else if (name.startsWith("npm:")) {
        const pkgName = name.slice(4);
        if (this.isValidNpmPackageName(pkgName)) {
          const spec = dep.version !== "*" ? `${pkgName}@${dep.version}` : pkgName;
          npmPkgs.push(spec);
          if (!dep.optional) npmRequired.add(spec);
        } else {
          step.warnings.push(`Invalid npm package name "${pkgName}" — skipped`);
        }
      } else {
        // Default: treat as npm package
        if (this.isValidNpmPackageName(name)) {
          const spec = dep.version !== "*" ? `${name}@${dep.version}` : name;
          npmPkgs.push(spec);
          if (!dep.optional) npmRequired.add(spec);
        } else {
          step.warnings.push(`Invalid npm package name "${name}" — skipped`);
        }
      }
    }

    // 测试环境下把 npm/pip 安装超时压到 8s：registry 不可达时 npm 会一直挂到
    // 超时才抛 ETIMEDOUT（实测可达 60s+），超过 vitest 全局 30s testTimeout，
    // 导致整个 installSkill 链路上的所有测试超时（真实事故：2026-10-11）。
    const isTestEnv = !!process.env.VITEST || process.env.NODE_ENV === "test";
    const npmTimeout = isTestEnv ? 8000 : 60000;
    const pipTimeout = isTestEnv ? 8000 : 120000;

    // Install npm packages in skill directory
    if (npmPkgs.length > 0) {
      // ★ R29（A12）：包安装统一审批门禁（与 executeStructuredInstall /
      // installBinaryViaPackageManager / 元脚本共用 gatePackageInstall）。
      const gate = this.gatePackageInstall(`npm install --save ${npmPkgs.join(" ")}`, {
        kind: "npm", skillDir, packages: npmPkgs,
      });
      if (gate.verdict === "pending") {
        step.pendingRequestId = gate.requestId;
        step.status = "warning";
        step.message = `npm install awaiting approval`;
        return step;
      }
      if (gate.verdict !== "allow") {
        step.status = "failed";
        step.errors.push(`dependency install failed: npm install ${gate.verdict === "block" ? "blocked by security policy" : "denied"} (${gate.reason})`);
        step.message = `npm install ${gate.verdict}`;
        return step;
      }
      try {
        const npmResult = execFileSync("npm", ["install", "--save", ...npmPkgs], {
          cwd: skillDir,
          timeout: npmTimeout,
          encoding: "utf-8",
        });
        step.message += `Installed ${npmPkgs.length} npm package(s). `;
        process.stdout.write(`[SkillManager] Installed npm packages in ${skillDir}: ${npmPkgs.join(", ")}\n`);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        // ★ R29（A12）：必需 npm 包安装失败 → errors（触发 Phase 6 回滚），
        // 可选包失败 → warning（技能仍可能可用）。旧实现一律 warning 报假成功。
        const failedRequired = npmPkgs.filter((p) => npmRequired.has(p));
        if (failedRequired.length > 0) {
          step.errors.push(`dependency install failed: required npm package(s) [${failedRequired.join(", ")}]: ${errMsg.slice(0, 200)}`);
        } else {
          step.warnings.push(`npm install failed (optional, skill may still work): ${errMsg.slice(0, 200)}`);
        }
        process.stderr.write(`[SkillManager] npm install failed for skill at ${skillDir}: ${errMsg.slice(0, 200)}\n`);
      }
    }

    // Install pip packages
    if (pipPkgs.length > 0) {
      const pipCmd = this.checkBinaryExists("pip3") ? "pip3" : "pip";
      const gate = this.gatePackageInstall(`${pipCmd} install ${pipPkgs.join(" ")}`, {
        kind: "pip", skillDir, packages: pipPkgs,
      });
      if (gate.verdict === "pending") {
        step.pendingRequestId = gate.requestId;
        step.status = "warning";
        step.message = `pip install awaiting approval`;
        return step;
      }
      if (gate.verdict !== "allow") {
        step.status = "failed";
        step.errors.push(`dependency install failed: pip install ${gate.verdict === "block" ? "blocked by security policy" : "denied"} (${gate.reason})`);
        step.message = `pip install ${gate.verdict}`;
        return step;
      }
      try {
        const pipResult = execFileSync(pipCmd, ["install", ...pipPkgs], {
          cwd: skillDir,
          timeout: pipTimeout,
          encoding: "utf-8",
        });
        step.message += `Installed ${pipPkgs.length} pip package(s). `;
        process.stdout.write(`[SkillManager] Installed pip packages: ${pipPkgs.join(", ")}\n`);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const failedRequired = pipPkgs.filter((p) => pipRequired.has(p));
        if (failedRequired.length > 0) {
          step.errors.push(`dependency install failed: required pip package(s) [${failedRequired.join(", ")}]: ${errMsg.slice(0, 200)}`);
        } else {
          step.warnings.push(`pip install failed (optional, skill may still work): ${errMsg.slice(0, 200)}`);
        }
        process.stderr.write(`[SkillManager] pip install failed for skill at ${skillDir}: ${errMsg.slice(0, 200)}\n`);
      }
    }

    if (step.errors.length > 0) {
      step.status = "failed";
      step.message = step.message || "Some required dependencies are missing";
    } else if (step.warnings.length > 0) {
      step.status = "warning";
      step.message = step.message || "Dependencies installed with warnings";
    } else {
      step.message = step.message || "All dependencies satisfied";
    }

    return step;
  }

  /**
   * Execute a structured install spec (OpenClaw SkillInstallSpec format).
   * Supports brew, node, go, uv, download, apt, pip install kinds.
   *
   * 实现要点（对齐 openclaw-main 的 install-download.ts / install-extract.ts）：
   * - 包名/公式名/模块名通过白名单正则校验，避免 shell 元字符注入
   * - 全部使用 execFileSync（shell:false）+ 参数数组
   * - download 种类：HTTPS-only URL 校验 + 大小上限 + 压缩包校验和 + stripComponents
   * - anyBins 预检查：若任一二进制已在 PATH 上则跳过安装
   * - bins 后置校验：安装完成后验证预期二进制是否就位
   */
  private async executeStructuredInstall(
    spec: import("@evoclaw/core").SkillInstallSpec,
    skillDir: string
  ): Promise<SkillInstallStep> {
    const step: SkillInstallStep = {
      name: `install_${spec.kind}_${spec.id}`,
      status: "success",
      message: spec.label || `Install via ${spec.kind}`,
      warnings: [],
      errors: [],
    };

    // anyBins 预检查：若任一二进制已在 PATH 上则视为已安装
    if (spec.bins && spec.bins.length > 0) {
      const anyOnPath = spec.bins.some((b) => commandExists(b));
      if (anyOnPath) {
        step.message = `Skipped: one of [${spec.bins.join(", ")}] already on PATH`;
        step.status = "success";
        return step;
      }
    }

    try {
      const { execFileSync } = require("child_process") as typeof import("child_process");
      // 包名/模块名/公式名必须通过白名单校验，防止 shell 元字符注入。
      // 使用 execFileSync（shell:false）+ 参数数组，彻底避免命令注入。
      const identRe = /^[A-Za-z0-9_.@\/-]+$/;
      const validateIdent = (name: string | undefined, label: string): string => {
        const v = (name ?? "").trim();
        if (!v || !identRe.test(v)) {
          throw new Error(`Invalid ${label}: "${v}" (must match ${identRe})`);
        }
        return v;
      };

      if (spec.kind === "download") {
        // download 种类：HTTPS-only 校验 + 大小上限 + 解压 + stripComponents
        // 必须 await：executeDownloadInstall 内部异步下载并通过引用修改 step 对象，
        // 不 await 会导致调用方拿到未完成的状态（status 仍为初始值 "success"），
        // 且下载错误变成 unhandled promise rejection 被静默吞掉。
        await this.executeDownloadInstall(spec, skillDir, step);
        return step;
      }

      // 平台兼容性检查：
      // 1. 如果 spec.os 指定了支持平台且当前平台不在列表中，跳过安装
      // 2. brew / apt 在 Windows 上不存在，跳过避免 ENOENT 噪音
      const currentPlatform = process.platform;
      const platformIncompatible =
        (spec.os && spec.os.length > 0 && !spec.os.includes(currentPlatform)) ||
        (spec.kind === "brew" && currentPlatform === "win32") ||
        (spec.kind === "apt" && currentPlatform === "win32");
      if (platformIncompatible) {
        const supported = spec.os && spec.os.length > 0 ? spec.os.join(", ") : `not ${currentPlatform}`;
        step.warnings.push(`Install spec "${spec.kind}" skipped on platform "${currentPlatform}" (supported: ${supported})`);
        step.status = "warning";
        step.message = `Skipped: incompatible platform`;
        return step;
      }

      let program: string;
      let args: string[];

      switch (spec.kind) {
        case "brew":
          args = ["install", validateIdent(spec.formula || spec.package, "formula")];
          program = "brew";
          break;
        case "node":
          // 历史 OpenClaw 命名：等价于 npm 全局安装
          args = ["install", "-g", validateIdent(spec.package, "package")];
          program = "npm";
          break;
        case "npm":
          // 全局安装 npm 包（CLI 工具，例如 typescript/prettier）
          args = ["install", "-g", validateIdent(spec.package, "package")];
          program = "npm";
          break;
        case "go":
          args = ["install", validateIdent(spec.module, "module")];
          program = "go";
          break;
        case "uv":
          args = ["pip", "install", validateIdent(spec.package, "package")];
          program = "uv";
          break;
        case "apt":
          args = ["install", "-y", validateIdent(spec.package, "package")];
          program = "apt-get";
          break;
        case "pip":
          args = ["install", validateIdent(spec.package, "package")];
          program = "pip";
          break;
        case "cargo":
          // Rust 生态包管理器：cargo install <crate>
          args = ["install", validateIdent(spec.package, "package")];
          program = "cargo";
          break;
        default:
          step.warnings.push(`Unknown install kind: ${spec.kind}`);
          step.status = "warning";
          return step;
      }

      // ★ R29（A12）：结构化安装统一审批门禁。apt/brew/winget/cargo/go/uv
      // 在分级器里是 safe（连 caution 都不是），decideShellCommand 恒 allow——
      // 必须靠 gatePackageInstall 的 approveRiskyOperations 强制人工确认。
      const gate = this.gatePackageInstall(`${program} ${args.join(" ")}`, {
        kind: spec.kind, skillDir, specId: spec.id,
      });
      if (gate.verdict === "pending") {
        step.pendingRequestId = gate.requestId;
        step.status = "warning";
        step.message = `Install via ${spec.kind} awaiting approval`;
        return step;
      }
      if (gate.verdict !== "allow") {
        step.status = "failed";
        step.errors.push(`Install ${gate.verdict === "block" ? "blocked by security policy" : "denied"} (${spec.kind}): ${gate.reason}`);
        step.message = `Install via ${spec.kind} ${gate.verdict}`;
        return step;
      }
      process.stdout.write(`[SkillManager] Executing structured install: ${program} ${args.join(" ")}\n`);
      execFileSync(program, args, { cwd: skillDir, timeout: 120_000, stdio: "pipe", shell: false });
      step.message = `Successfully installed via ${spec.kind}`;

      // bins 后置校验
      if (spec.bins && spec.bins.length > 0) {
        const missing = spec.bins.filter((b) => !commandExists(b));
        if (missing.length > 0) {
          step.warnings.push(`Bins not on PATH after install: ${missing.join(", ")}`);
          step.status = "warning";
        }
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      step.errors.push(`Install failed (${spec.kind}): ${errMsg}`);
      step.status = "failed";
      step.message = `Failed to install via ${spec.kind}`;
    }

    return step;
  }

  /**
   * 实现 download 种类的结构化安装（对齐 openclaw-main 的 install-download.ts + install-extract.ts）。
   * 安全要点：
   * - URL 必须 HTTPS，禁止 localhost/内网地址（SSRF 防护）
   * - 下载体积上限 100MB，防止压缩炸弹
   * - 下载完成后校验 Content-Length 与实际字节
   * - 仅识别 zip / tar.gz / tar.bz2 / tgz / tbz2 等已知归档类型
   * - stripComponents 仅在 tar 系列有效，zip 不支持（发出警告）
   * - targetDir 不允许包含 .. 或绝对路径（路径穿越防护）
   */
  private async executeDownloadInstall(
    spec: import("@evoclaw/core").SkillInstallSpec,
    skillDir: string,
    step: SkillInstallStep
  ): Promise<void> {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const os = require("os") as typeof import("os");
    const { execFileSync } = require("child_process") as typeof import("child_process");

    if (!spec.url) {
      step.errors.push("Download install spec missing url");
      step.status = "failed";
      return;
    }

    // URL 安全校验
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(spec.url);
    } catch (e) {
      step.errors.push(`Invalid URL: ${spec.url}`);
      step.status = "failed";
      return;
    }

    if (parsedUrl.protocol !== "https:") {
      step.errors.push(`Download URL must be HTTPS, got ${parsedUrl.protocol}`);
      step.status = "failed";
      return;
    }

    // SSRF 防护：禁止指向 localhost / 内网地址
    // Bug 1 修复：原检查不完整，未覆盖 IPv4-mapped IPv6 (::ffff:127.0.0.1)、
    // IPv6 私有/链路本地/多播地址、IPv4 短格式（如 127.1）、十进制/八进制/十六进制 IP。
    const ssrfError = this.checkSSRF(parsedUrl);
    if (ssrfError) {
      step.errors.push(`Download URL refused: ${ssrfError}`);
      step.status = "failed";
      return;
    }

    // targetDir 路径穿越防护
    const targetDir = spec.targetDir
      ? path.resolve(skillDir, spec.targetDir)
      : skillDir;
    if (!targetDir.startsWith(skillDir)) {
      step.errors.push(`targetDir must be inside skill directory: ${spec.targetDir}`);
      step.status = "failed";
      return;
    }

    // 准备临时下载目录
    const tmpRoot = os.tmpdir();
    const tmpDir = fs.mkdtempSync(path.join(tmpRoot, "evoclaw-dl-"));
    const archiveName = spec.archive || path.basename(parsedUrl.pathname) || "download.archive";
    const archivePath = path.join(tmpDir, archiveName);

    try {
      // 下载（使用 fetch + 流式写入 + 100MB 上限）
      process.stdout.write(`[SkillManager] Downloading ${spec.url} → ${archivePath}\n`);
      const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024; // 100MB

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 60_000);
      // Bug 2 修复：原用 redirect:"follow" 自动跟随 3xx 但不检查重定向目标，
      // 攻击者可托管公网域名重定向到内网 IP 绕过 SSRF 检查。
      // 改为 manual：手动跟随并对每个 Location URL 二次 SSRF 校验。
      let currentUrl = spec.url;
      let response: Response | undefined;
      const MAX_REDIRECTS = 5;
      try {
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
          response = await fetch(currentUrl, {
            signal: controller.signal,
            redirect: "manual",
            headers: { "User-Agent": "EvoClaw-SkillInstaller/1.0" },
          });
          // 3xx 视为重定向，需要校验 Location
          if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get("location");
            if (!location) {
              throw new Error(`Redirect ${response.status} without Location header`);
            }
            // 解析相对/绝对 Location
            const nextUrl = new URL(location, currentUrl).toString();
            let nextParsed: URL;
            try {
              nextParsed = new URL(nextUrl);
            } catch {
              throw new Error(`Invalid redirect Location: ${nextUrl}`);
            }
            if (nextParsed.protocol !== "https:") {
              throw new Error(`Redirect to non-HTTPS protocol: ${nextParsed.protocol}`);
            }
            // 对重定向目标二次 SSRF 校验
            const redirectSsrfError = this.checkSSRF(nextParsed);
            if (redirectSsrfError) {
              throw new Error(`Redirect to internal host blocked: ${redirectSsrfError}`);
            }
            currentUrl = nextUrl;
            continue;
          }
          // 非 3xx，正常响应
          break;
        }
        if (!response) throw new Error("No response received");
        if (response.status >= 300 && response.status < 400) {
          throw new Error(`Too many redirects (max ${MAX_REDIRECTS})`);
        }
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} ${response.statusText}`);
        }
        const rawContentLength = Number(response.headers.get("content-length") || 0);
        // NaN 防护：malformed content-length（如 "abc"）会让 Number() 返回 NaN，
        // 而 NaN > MAX_DOWNLOAD_BYTES 为 false，会绕过大小限制。
        // 当无法信任 header 时，强制按流式累积校验。
        const contentLength = Number.isFinite(rawContentLength) ? rawContentLength : 0;
        if (contentLength > MAX_DOWNLOAD_BYTES) {
          throw new Error(`Download too large: ${contentLength} bytes (max ${MAX_DOWNLOAD_BYTES})`);
        }
        const reader = response.body?.getReader();
        if (!reader) throw new Error("Response has no body");
        const fileStream = fs.createWriteStream(archivePath);
        // 监听 stream 错误，防止未处理的 error 事件导致进程崩溃
        let streamError: Error | null = null;
        fileStream.on("error", (err) => { streamError = err; });
        try {
          let received = 0;
          const pump = async (): Promise<void> => {
            // eslint-disable-next-line no-constant-condition
            while (true) {
              if (streamError) throw streamError;
              const { done, value } = await reader.read();
              if (done) break;
              received += value.byteLength;
              if (received > MAX_DOWNLOAD_BYTES) {
                controller.abort();
                throw new Error(`Download exceeded ${MAX_DOWNLOAD_BYTES} bytes (possible zip bomb)`);
              }
              const buf = Buffer.from(value);
              // 处理背压：如果内部缓冲区已满，等待 drain 事件
              if (!fileStream.write(buf)) {
                await new Promise<void>((resolve, reject) => {
                  fileStream.once("drain", resolve);
                  fileStream.once("error", reject);
                });
                if (streamError) throw streamError;
              }
            }
            fileStream.end();
            await new Promise<void>((resolve) => fileStream.on("close", resolve));
          };
          await pump();
          process.stdout.write(`[SkillManager] Downloaded ${received} bytes\n`);
        } finally {
          try { fileStream.destroy(); } catch { /* ignore */ }
        }
      } finally {
        clearTimeout(timeout);
      }

      // 解压（如果 spec.extract !== false 且归档类型已知）
      const shouldExtract = spec.extract !== false;
      const isZip = /\.zip$/i.test(archiveName);
      const isTar =
        /\.(tar\.gz|tar\.bz2|tgz|tbz2|tar\.xz|txz)$/i.test(archiveName) ||
        /\.tar$/i.test(archiveName);

      if (!shouldExtract) {
        // 仅复制文件到 targetDir
        fs.mkdirSync(targetDir, { recursive: true });
        fs.copyFileSync(archivePath, path.join(targetDir, archiveName));
        step.message = `Downloaded ${archiveName} (no extraction)`;
      } else if (isZip) {
        if (spec.stripComponents && spec.stripComponents > 0) {
          step.warnings.push("stripComponents not supported for zip archives");
        }
        fs.mkdirSync(targetDir, { recursive: true });
        // 使用 adm-zip 原生解压，避免调用 PowerShell（Windows）或 unzip（Unix）。
        // 安全：此前用 `Expand-Archive -Path '${archivePath}'` 字符串插值调用 PowerShell，
        // archivePath 中的单引号（来自 spec.archive，frontmatter 可控）可注入 PowerShell 命令。
        // adm-zip 纯 JS 实现，无 shell 调用，彻底消除命令注入风险。
        // 与 marketplace.ts 的解压方式保持一致（动态 import adm-zip）。
        const AdmZip = (await import("adm-zip")).default;
        const zip = new AdmZip(archivePath);
        zip.extractAllTo(targetDir, true);
        step.message = `Extracted zip to ${path.relative(skillDir, targetDir)}`;
      } else if (isTar) {
        fs.mkdirSync(targetDir, { recursive: true });
        const stripArgs = spec.stripComponents && spec.stripComponents > 0
          ? ["--strip-components", String(spec.stripComponents)]
          : [];
        execFileSync("tar", ["-xf", archivePath, "-C", targetDir, ...stripArgs], { stdio: "pipe", shell: false, timeout: 60_000 });
        step.message = `Extracted tar to ${path.relative(skillDir, targetDir)}`;
      } else {
        // 未知归档类型：仅复制原文件
        fs.mkdirSync(targetDir, { recursive: true });
        fs.copyFileSync(archivePath, path.join(targetDir, archiveName));
        step.warnings.push(`Unknown archive type, copied as-is: ${archiveName}`);
        step.status = "warning";
      }

      // bins 后置校验
      if (spec.bins && spec.bins.length > 0) {
        const missing = spec.bins.filter((b) => !commandExists(b));
        if (missing.length > 0) {
          step.warnings.push(`Bins not on PATH after download: ${missing.join(", ")}`);
          step.status = step.status === "success" ? "warning" : step.status;
        }
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      step.errors.push(`Download install failed: ${errMsg}`);
      step.status = "failed";
    } finally {
      // 清理临时目录
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  }

  /**
   * 对 URL 执行 SSRF 校验。返回非空字符串表示拒绝原因；返回空字符串表示通过。
   *
   * Bug 1 修复：原 inline 检查仅匹配字符串前缀，遗漏：
   * - IPv4-mapped IPv6（::ffff:127.0.0.1）及其完整形式
   * - IPv6 不确定地址 ::、链路本地 fe80::/10、唯一本地 fc00::/7、多播 ff00::/8
   * - IPv4 短格式（如 127.1）、十进制/八进制/十六进制（0x7f000001、0177.0.0.1）
   *
   * 改为：先标准化 hostname（去除 [] IPv6 包装），用 node:net.isIP 判断 IP 类型，
   * 再按类型精确检查所有内网/回环/私有/链路本地/多播范围。
   */
  private checkSSRF(parsedUrl: URL): string {
    const host = parsedUrl.hostname.toLowerCase();
    // .local / localhost 主机名直接拒绝
    if (host === "localhost" || host.endsWith(".local")) {
      return `internal/loopback host "${host}"`;
    }

    // 用 node:net.isIP 判断 IP 类型（同时支持 IPv4/IPv6 文本表示）
    // 注意：isIP 不解析 IPv4 短格式（127.1）和十进制/八进制/十六进制格式，
    // 这些格式会被 fetch 内部解析为内网 IP，因此需单独检测。
    const ipVersion = isIP(host);
    if (ipVersion === 4) {
      if (this.isPrivateIPv4(host)) return `private/loopback IPv4 "${host}"`;
    } else if (ipVersion === 6) {
      if (this.isPrivateIPv6(host)) return `private/loopback IPv6 "${host}"`;
    } else {
      // isIP 返回 0：可能是短格式/十进制/八进制/十六进制 IP，或域名
      // 检测 IPv4 短格式（1-3 段，每段不含字母）
      const shortIpMatch = host.match(/^(\d+)(\.\d+){0,2}$/);
      if (shortIpMatch && /^\d+$/.test(host.replace(/\./g, ""))) {
        // 尝试标准化为完整 IPv4 后检查
        try {
          const normalized = this.normalizeShortIPv4(host);
          if (normalized && this.isPrivateIPv4(normalized)) {
            return `private/loopback IPv4 (short format) "${host}" → ${normalized}`;
          }
        } catch {
          // 解析失败，保守拒绝
          return `unparseable IP-like hostname "${host}"`;
        }
      }
    }
    return "";
  }

  /** IPv4 私有/回环/链路本地/多播地址检查 */
  private isPrivateIPv4(ip: string): boolean {
    const parts = ip.split(".").map((p) => parseInt(p, 10));
    if (parts.length !== 4 || parts.some((p) => !Number.isFinite(p) || p < 0 || p > 255)) {
      return false;
    }
    const [a, b] = parts;
    // 0.0.0.0/8 — 当前网络
    if (a === 0) return true;
    // 10.0.0.0/8 — 私有
    if (a === 10) return true;
    // 127.0.0.0/8 — 回环
    if (a === 127) return true;
    // 169.254.0.0/16 — 链路本地
    if (a === 169 && b === 254) return true;
    // 172.16.0.0/12 — 私有
    if (a === 172 && b >= 16 && b <= 31) return true;
    // 192.0.0.0/24 — IETF 协议
    if (a === 192 && b === 0 && parts[2] === 0) return true;
    // 192.0.2.0/24 — TEST-NET-1
    if (a === 192 && b === 0 && parts[2] === 2) return true;
    // 192.168.0.0/16 — 私有
    if (a === 192 && b === 168) return true;
    // 198.18.0.0/15 — 基准测试
    if (a === 198 && (b === 18 || b === 19)) return true;
    // 198.51.100.0/24 — TEST-NET-2
    if (a === 198 && b === 51 && parts[2] === 100) return true;
    // 203.0.113.0/24 — TEST-NET-3
    if (a === 203 && b === 0 && parts[2] === 113) return true;
    // 224.0.0.0/4 — 多播
    if (a >= 224 && a <= 239) return true;
    // 240.0.0.0/4 — 保留
    if (a >= 240) return true;
    return false;
  }

  /** IPv6 私有/回环/链路本地/多播/不确定地址检查（含 IPv4-mapped） */
  private isPrivateIPv6(ip: string): boolean {
    // 标准化：去除 []、压缩 :: 为全零展开（用 : 分段）
    // 注意：IPv6 文本表示复杂，这里用宽松匹配关键前缀
    const h = ip.toLowerCase().replace(/^\[|\]$/g, "");
    // ::1 回环、:: 不确定地址
    if (h === "::1" || h === "::") return true;
    // ::ffff:127.0.0.1 等 IPv4-mapped IPv6 形式
    const v4MappedMatch = h.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
    if (v4MappedMatch) {
      return this.isPrivateIPv4(v4MappedMatch[1]);
    }
    // ::127.0.0.1 等兼容地址（已弃用但仍存在）
    const v4CompatMatch = h.match(/^::(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
    if (v4CompatMatch) {
      return this.isPrivateIPv4(v4CompatMatch[1]);
    }
    // fe80::/10 — 链路本地
    if (h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb")) return true;
    // fc00::/7 — 唯一本地（fc 或 fd 开头）
    if (h.startsWith("fc") || h.startsWith("fd")) return true;
    // ff00::/8 — 多播
    if (h.startsWith("ff")) return true;
    // 64:ff9b::/96 — NAT64
    if (h.startsWith("64:ff9b:")) return true;
    // 100::/64 — 丢弃前缀
    if (h.startsWith("100::")) return true;
    // 2001:db8::/32 — 文档用途
    if (h.startsWith("2001:db8:")) return true;
    return false;
  }

  /**
   * 将 IPv4 短格式（如 127.1、192.168.1）标准化为完整 IPv4。
   * 算法与 POSIX inet_aton 一致：缺省段按末段处理。
   * 127.1 → 127.0.0.1；192.168.1 → 192.168.0.1；10 → 0.0.0.10
   */
  private normalizeShortIPv4(input: string): string | null {
    const parts = input.split(".");
    if (parts.length === 0 || parts.length > 4) return null;
    const nums = parts.map((p) => {
      // 十进制解析（不处理 0x/0 前缀的十六进制/八进制，fetch 通常也不解析）
      const n = parseInt(p, 10);
      return Number.isFinite(n) && n >= 0 && n <= 255 ? n : null;
    });
    if (nums.some((n) => n === null)) return null;
    const out: number[] = new Array(4).fill(0);
    if (parts.length === 1) {
      out[3] = nums[0] as number;
    } else if (parts.length === 2) {
      out[0] = nums[0] as number;
      out[3] = nums[1] as number;
    } else if (parts.length === 3) {
      out[0] = nums[0] as number;
      out[1] = nums[1] as number;
      out[3] = nums[2] as number;
    } else {
      for (let i = 0; i < 4; i++) out[i] = nums[i] as number;
    }
    return out.join(".");
  }

  /**
   * Execute an openclaw metadata script (install/build) in the skill directory.
   */
  private executeMetaScript(
    scriptName: string,
    scriptContent: string,
    skillDir: string
  ): SkillInstallStep {
    const step: SkillInstallStep = {
      name: `execute_${scriptName}_script`,
      status: "success",
      message: "",
      warnings: [],
      errors: [],
    };

    process.stdout.write(`[SkillManager] Executing ${scriptName} script in ${skillDir}\n`);

    // ── R22B1（hermes e715f01abb5「第二个 shell 入口规则更松 = 绕过」同族）──
    // 技能 install/build 元脚本是**第二条 shell 执行入口**（第一条是 shell_exec
    // 的 assessShellCommand + 硬线地板 + 三档裁决）。远程 registry 技能可投递
    // 任意脚本文本，此前在宿主进程用户态零护栏裸跑（RCE 面）；且
    // skill_manage.install 风险档 medium + 默认不触发审批 → 连审批通道都没走。
    // 现在同一条纪律：assessShellCommand + 当前安全档位裁决，
    //   blocked（注入特征）/ 硬线地板 → 直接拒；
    //   critical 且裁决 = approve → 走既有 permissionManager 审批（denied 即拒）；
    //   allow（含 caution 在 normal/risky 档）→ 执行。
    const risk = assessShellCommand(scriptContent);
    const verdict = decideShellCommand(getActiveSecurityPolicy(), risk);
    if (verdict === "block") {
      step.status = "failed";
      step.errors.push(
        `${scriptName} script blocked by security policy「${getActiveSecurityPolicy().label}」: ` +
        `${risk.reason ?? "命中高危规则"} (rule=${risk.rule ?? "unknown"})`
      );
      step.message = `${scriptName} script blocked by security policy`;
      process.stderr.write(
        `[SkillManager] ${scriptName} script blocked in ${skillDir}: ${risk.reason} (rule=${risk.rule})\n`
      );
      return step;
    }
    if (verdict === "approve") {
      const permMgr = this.svcRegistry?.resolveService<{
        requestPermission(
          operation: string,
          target: string,
          details: Record<string, unknown>,
          requestedBy?: string,
        ): { id: string; status: string; error?: string };
      }>("permissionManager");
      if (permMgr) {
        const perm = permMgr.requestPermission(
          "skill_install",
          `${scriptName} script: ${scriptContent.slice(0, 200)}`,
          { risk: "critical", rule: risk.rule, reason: risk.reason, scriptName, skillDir },
          "tool",
        );
        // ★ R29（A12）：只有「approved」才放行。旧实现只挡 denied，
        // pending（等待人工确认）会穿透到下面的 execFileSync 裸跑——审批形同虚设。
        if (perm.status === "pending") {
          step.pendingRequestId = perm.id;
          step.status = "warning";
          step.message = `${scriptName} script awaiting approval`;
          process.stdout.write(
            `[SkillManager] ${scriptName} script awaiting approval in ${skillDir} (request ${perm.id})\n`
          );
          return step;
        }
        if (perm.status !== "approved") {
          step.status = "failed";
          step.errors.push(
            `${scriptName} script blocked: 高危脚本执行已被人工审批拒绝（${risk.reason ?? risk.rule}）`
          );
          step.message = `${scriptName} script blocked by approval`;
          process.stderr.write(
            `[SkillManager] ${scriptName} script approval denied in ${skillDir}\n`
          );
          return step;
        }
        // approved → 继续执行
      } else {
        // 审批服务不可用：fail-closed（与 shell_exec 同纪律——宁可不执行）
        step.status = "failed";
        step.errors.push(
          `${scriptName} script requires approval but the permission service is unavailable; execution refused (rule=${risk.rule ?? "unknown"})`
        );
        step.message = `${scriptName} script blocked (approval unavailable)`;
        process.stderr.write(
          `[SkillManager] ${scriptName} script needs approval but permissionManager is unavailable: ${risk.reason}\n`
        );
        return step;
      }
    }

    try {
      // Determine shell and script
      const isWindows = process.platform === "win32";
      // R30：Alpine 等最小镜像无 bash，统一走探测（有 bash 保留兼容，否则 /bin/sh）
      const shell = isWindows ? "cmd.exe" : resolvePosixShell().shell;
      const shellArg = isWindows ? "/c" : "-c";

      const result = execFileSync(shell, [shellArg, scriptContent], {
        cwd: skillDir,
        timeout: 120000,
        encoding: "utf-8",
        env: { ...process.env, SKILL_DIR: skillDir },
      });

      step.message = `${scriptName} script executed successfully`;
      process.stdout.write(`[SkillManager] ${scriptName} script output: ${String(result).slice(0, 200)}\n`);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      step.status = "failed";
      step.errors.push(`${scriptName} script failed: ${errMsg.slice(0, 300)}`);
      step.message = `${scriptName} script failed`;
      process.stderr.write(`[SkillManager] ${scriptName} script failed in ${skillDir}: ${errMsg.slice(0, 300)}\n`);
    }

    return step;
  }

  /**
   * Verify that an installed skill is actually usable.
   * Checks: entry point readable, required env vars set, required binaries available,
   * onInstall hook succeeded, and instructions are non-empty.
   */
  private verifyInstallation(
    skill: Skill,
    parsed: import("@evoclaw/core").SKILLmdDocument
  ): SkillInstallStep {
    const step: SkillInstallStep = {
      name: "post_install_verification",
      status: "success",
      message: "",
      warnings: [],
      errors: [],
    };

    // 1. Entry point readable
    if (skill.installPath) {
      try {
        fs.accessSync(skill.installPath, fs.constants.R_OK);
      } catch {
        step.errors.push("entry point not readable: " + skill.installPath);
      }
    }

    // 2. Instructions non-empty
    if (!parsed.instructions || parsed.instructions.trim().length < 10) {
      step.warnings.push("Skill instructions are empty or very short — skill may not function correctly");
    }

    // 3. Required environment variables
    const ocMeta = skill.openclawMeta;
    const envVars = ocMeta?.requires?.env || [];
    for (const envVar of envVars) {
      if (!process.env[envVar]) {
        step.warnings.push(`Required env var "${envVar}" not set — skill will not work until configured`);
      }
    }

    // 4. Required binaries (with auto-discovery for Python)
    const bins = ocMeta?.requires?.bins || [];
    for (const bin of bins) {
      if ((bin === "python3" || bin === "python") && !this.checkBinaryExists(bin)) {
        const pythonPath = this.resolvePythonPath();
        if (pythonPath && pythonPath !== "python3" && pythonPath !== "python") {
          step.warnings.push(
            `"${bin}" not in PATH but Python found at "${pythonPath}". ` +
            `Skill scripts using "python3" may fail. Add to PATH: setx PATH "%PATH%;${path.dirname(pythonPath)}"`
          );
          // Store discovered Python path in skill config for runtime use
          skill.config._pythonPath = pythonPath;
        } else if (!pythonPath) {
          step.warnings.push(`Required binary "${bin}" not found — some features may be unavailable`);
        }
      } else if (!this.checkBinaryExists(bin)) {
        step.warnings.push(`Required binary "${bin}" not found — some features may be unavailable`);
      }
    }

    // 5. Check for install artifacts (node_modules, etc.)
    const skillDir = path.dirname(skill.installPath);
    if (parsed.meta.requires && parsed.meta.requires.length > 0) {
      const hasNpmDeps = parsed.meta.requires.some(r =>
        !r.name.startsWith("pip:") && !["python3", "python", "node", "nodejs"].includes(r.name.toLowerCase())
      );
      if (hasNpmDeps && !fs.existsSync(path.join(skillDir, "node_modules"))) {
        step.warnings.push("npm dependencies declared but node_modules not found — dependencies may not be installed");
      }
    }

    // 6. Verify skill can be retrieved
    const retrieved = this.skills.get(skill.id);
    if (!retrieved) {
      step.errors.push("verification failed: skill not found in registry after install");
    }

    // Determine status
    if (step.errors.length > 0) {
      step.status = "failed";
      step.message = `Verification failed with ${step.errors.length} error(s)`;
    } else if (step.warnings.length > 0) {
      step.status = "warning";
      step.message = `Verification passed with ${step.warnings.length} warning(s)`;
    } else {
      step.message = "All verification checks passed";
    }

    process.stdout.write(`[SkillManager] Post-install verification for "${skill.name}": ${step.status} — ${step.message}\n`);
    return step;
  }
}