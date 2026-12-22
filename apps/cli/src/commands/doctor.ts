/** doctor — System diagnostics and auto-repair */
import { Command } from "commander";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import * as crypto from "crypto";
import { atomicWriteFileSync, migrateLegacyConfig, persistMigratedConfig, LEGACY_CONFIG_MIGRATION_RULES, getPathValue } from "@evoclaw/core";
import { c, ICONS, divider, section } from "../utils/colors";
import { VERSION, DEFAULT_PORT, apiRequest, checkServer, getPort } from "../utils/api";

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
  severity?: "warning" | "error";
}

/** 解析 .env 文本为键值映射（引号包裹的值去引号；# 注释与空行跳过） */
function parseEnvMap(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (key) out[key] = val;
  }
  return out;
}

export function register(program: Command, _shared: (c: Command) => Command, _apply: (o: Record<string, unknown>) => void): void {
  program
    .command("doctor")
    .description("Run system diagnostics and auto-repair")
    .option("--fix", "Apply automatic fixes")
    .option("--yes", "Auto-confirm all fixes (requires --fix)")
    .option("--deep", "Run deep diagnostic scan (slower, more thorough)")
    .option("--force", "Force-override custom configurations")
    .option("--non-interactive", "Non-interactive mode")
    .option("--json", "Output results as JSON")
    .action(async (opts: Record<string, unknown>) => {
      const isDeep = !!opts.deep;
      const isFix = !!opts.fix;
      const isForce = !!opts.force;
      const isYes = !!opts.yes;
      const isNonInteractive = !!opts.nonInteractive;
      const isJson = !!opts.json;

      const checks: CheckResult[] = [];
      const fixesApplied: string[] = [];

      if (!isJson) console.log(section("EvoClaw System Diagnostics"));

      // 1. System environment
      if (!isJson) console.log(c("cyan", "1. System Environment"));

      const nodeVersion = process.version;
      const nodeMajor = parseInt(nodeVersion.slice(1).split(".")[0], 10);
      checks.push({
        name: "Node.js version",
        ok: nodeMajor >= 20,
        detail: nodeMajor >= 20 ? `${nodeVersion} ✓` : `${nodeVersion} (requires >= v20)`,
        fix: "Upgrade Node.js to v20 or later",
        severity: nodeMajor >= 20 ? undefined : "error",
      });

      checks.push({
        name: "Operating System",
        ok: true,
        detail: `${process.platform} ${process.arch}, ${os.cpus().length} cores, ${Math.round(os.totalmem() / 1024 / 1024)}MB RAM`,
      });

      const freeMemPct = ((os.freemem() / os.totalmem()) * 100).toFixed(1);
      checks.push({
        name: "Available Memory",
        ok: parseFloat(freeMemPct) > 10,
        detail: `${Math.round(os.freemem() / 1024 / 1024)}MB / ${Math.round(os.totalmem() / 1024 / 1024)}MB (${freeMemPct}%)`,
        fix: "Free up memory or increase system RAM",
        severity: parseFloat(freeMemPct) > 10 ? undefined : "warning",
      });

      // 2. Config files
      if (!isJson) console.log(c("cyan", "2. Configuration Files"));

      const dotEnvPath = path.join(process.cwd(), ".env");
      const dotEnvExists = fs.existsSync(dotEnvPath);
      checks.push({
        name: ".env config file",
        ok: dotEnvExists,
        detail: dotEnvExists ? "Present" : "Missing",
        fix: "Run: EvoClaw setup",
        severity: "error",
      });

      let envContent = "";
      if (dotEnvExists) {
        try { envContent = fs.readFileSync(dotEnvPath, "utf-8"); }
        catch { checks.push({ name: ".env readable", ok: false, detail: "Cannot read", fix: "Check file permissions", severity: "error" }); }
      }

      if (envContent) {
        // ★ C3：CLI 进程不载入 .env，必须从 envContent 解析键值（process.env 优先，
        //   已导出的环境变量覆盖 .env 值），否则 .env 已配置时仍报假阴性。
        const envVars = parseEnvMap(envContent);

        const jwtSecret = process.env.JWT_SECRET ?? envVars["JWT_SECRET"];
        checks.push({
          name: "JWT_SECRET",
          ok: !!(jwtSecret && jwtSecret.length >= 16),
          detail: jwtSecret ? `${jwtSecret.length} chars` : "Not set or too short (<16)",
          fix: "Run: EvoClaw setup",
          severity: "error",
        });

        const portRaw = process.env.EvoClaw_PORT ?? envVars["EvoClaw_PORT"];
        checks.push({
          name: "EvoClaw_PORT",
          ok: !!(portRaw && /^\d+$/.test(portRaw)),
          detail: portRaw || "Not set",
          fix: "Set EvoClaw_PORT in .env (e.g. EvoClaw_PORT=3000)",
          severity: "warning",
        });

        const envVarCount = Object.keys(envVars).length;
        checks.push({ name: "Config variables", ok: envVarCount >= 2, detail: `${envVarCount} entries` });
      }

      // 3. Directory structure
      if (!isJson) console.log(c("cyan", "3. Directory Structure"));
      for (const dir of ["skills", "data", "logs"]) {
        const dirPath = path.join(process.cwd(), dir);
        const exists = fs.existsSync(dirPath);
        checks.push({
          name: `${dir}/ directory`,
          ok: exists,
          detail: exists ? "Present" : "Missing",
          fix: `Create directory: mkdir ${dir}`,
          severity: exists ? undefined : "warning",
        });
      }

      const skillsDir = path.join(process.cwd(), "skills");
      const skillCount = fs.existsSync(skillsDir)
        ? fs.readdirSync(skillsDir).filter(f => { try { return fs.statSync(path.join(skillsDir, f)).isDirectory(); } catch { return false; } }).length
        : 0;
      checks.push({
        name: "Installed skills",
        ok: skillCount > 0,
        detail: `${skillCount} skills`,
        fix: "Install a skill: EvoClaw skills install <slug>",
      });

      // 4. Dependencies
      if (!isJson) console.log(c("cyan", "4. Dependencies & Modules"));
      const pkgJsonPath = path.join(process.cwd(), "package.json");
      checks.push({
        name: "package.json",
        ok: fs.existsSync(pkgJsonPath),
        detail: fs.existsSync(pkgJsonPath) ? "Present" : "Missing",
        fix: "Run: pnpm install from project root",
        severity: "error",
      });

      const nodeModulesExists = fs.existsSync(path.join(process.cwd(), "node_modules"));
      checks.push({
        name: "node_modules",
        ok: nodeModulesExists,
        detail: nodeModulesExists ? "Present" : "Missing",
        fix: "Run: pnpm install",
        severity: "error",
      });

      if (nodeModulesExists && fs.existsSync(pkgJsonPath)) {
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"));
          const deps = { ...pkg.dependencies, ...pkg.devDependencies };
          checks.push({ name: "Dependencies", ok: Object.keys(deps).length > 0, detail: `${Object.keys(deps).length} packages` });
        } catch {
          checks.push({ name: "Dependency parse", ok: false, detail: "package.json parse error", severity: "warning" });
        }
      }

      // 5. Service health
      if (!isJson) console.log(c("cyan", "5. Service Health"));
      const serverOk = await checkServer();
      checks.push({
        name: "Gateway service",
        ok: serverOk,
        // ★ C7（2026-12-21 审计）：checkServer 探测到真实端口后已 setPort，
        // 详情须用 getPort()，否则服务跑在其他端口时显示初始快照端口。
        detail: serverOk ? `Running on port ${getPort()}` : "Not running",
        fix: "Start service: EvoClaw gateway start",
        severity: "warning",
      });

      if (serverOk) {
        try {
          const r = await apiRequest<Record<string, unknown>>("GET", "/health");
          checks.push({ name: "Service version", ok: true, detail: String(r.data.version || VERSION) });
          checks.push({ name: "Service uptime", ok: true, detail: `${Math.round((r.data.uptime as number) || 0)}s` });
        } catch {
          checks.push({ name: "Service status", ok: false, detail: "Failed to fetch", severity: "warning" });
        }
      }

      // 6. Security
      if (!isJson) console.log(c("cyan", "6. Security Audit"));
      if (envContent) {
        const hasSecret = envContent.includes("SECRET") || envContent.includes("KEY") || envContent.includes("TOKEN");
        checks.push({ name: "Sensitive config", ok: hasSecret, detail: hasSecret ? "Configured" : "Not configured", severity: "warning" });
      }
      if (dotEnvExists && process.platform !== "win32") {
        const stat = fs.statSync(dotEnvPath);
        const mode = stat.mode & 0o777;
        const isSecure = (mode & 0o077) === 0;
        checks.push({
          name: ".env permissions",
          ok: isSecure,
          detail: isSecure ? "Secure (600)" : `Insecure (${mode.toString(8)})`,
          fix: "Run: chmod 600 .env",
          severity: "warning",
        });
      }

      // 7. Network (deep only)
      if (isDeep && serverOk) {
        if (!isJson) console.log(c("cyan", "7. Network Connectivity"));
        for (const ep of ["/health", "/api/system/services"]) {
          try {
            const r = await apiRequest("GET", ep);
            checks.push({ name: `${ep} endpoint`, ok: r.status === 200, detail: "Reachable" });
          } catch {
            checks.push({ name: `${ep} endpoint`, ok: false, detail: "Unreachable", severity: "warning" });
          }
        }
      }

      // ★ C2：有 error 级检查失败即置退出码 1（CI 健康门禁依赖），JSON 路径同样生效。
      const errors = checks.filter(c => c.severity === "error" && !c.ok).length;
      const warnings = checks.filter(c => c.severity === "warning" && !c.ok).length;
      process.exitCode = errors > 0 ? 1 : 0;

      // Output
      if (isJson) {
        console.log(JSON.stringify({
          timestamp: new Date().toISOString(),
          version: VERSION,
          summary: {
            total: checks.length,
            passed: checks.filter(c => c.ok).length,
            errors,
            warnings,
          },
          checks: checks.map(c => ({ name: c.name, ok: c.ok, detail: c.detail, severity: c.severity, fix: c.fix })),
        }, null, 2));
        return;
      }

      // Summary table
      console.log(section("Diagnostic Results"));
      console.log(divider());
      for (const check of checks) {
        const icon = check.ok ? ICONS.ok() : check.severity === "error" ? ICONS.error() : ICONS.warn();
        const color = check.severity === "error" ? "red" : check.severity === "warning" ? "yellow" : "gray";
        process.stdout.write(`  ${icon} ${check.name}: ${c(color, check.detail)}\n`);
        if (!check.ok && check.fix) {
          process.stdout.write(`    ${ICONS.tip()} ${c("gray", check.fix)}\n`);
        }
      }

      const allOk = errors === 0 && warnings === 0;

      console.log(divider());
      process.stdout.write(
        `  Errors: ${c("red", String(errors))}  ` +
        `Warnings: ${c("yellow", String(warnings))}  ` +
        `Passed: ${c("green", String(checks.filter(c => c.ok).length))}\n`
      );

      // Fix mode
      if (isFix && (errors > 0 || warnings > 0)) {
        if (!isYes && !isNonInteractive) {
          console.log(`\n${ICONS.warn()} Use --yes to apply fixes, or --force to override custom config`);
          console.log(c("gray", "  EvoClaw doctor --fix --yes"));
        } else {
          console.log(`\n${c("green", isForce ? "🔧 Applying fixes (--force mode)..." : "🔧 Applying safe fixes...")}\n`);
          if (!dotEnvExists) {
            const secret = crypto.randomBytes(32).toString("hex");
            atomicWriteFileSync(dotEnvPath, `EvoClaw_PORT=${DEFAULT_PORT}\nJWT_SECRET=${secret}\nEvoClaw_EVOLUTION_ENABLED=true\n`);
            fixesApplied.push("Created .env config file");
          }
          for (const dir of ["skills", "data", "logs"]) {
            const dirPath = path.join(process.cwd(), dir);
            if (!fs.existsSync(dirPath)) { fs.mkdirSync(dirPath, { recursive: true }); fixesApplied.push(`Created ${dir}/ directory`); }
          }
          if (!nodeModulesExists && fs.existsSync(pkgJsonPath)) {
            console.log(c("yellow", "⚠ Dependency installation requires manual action: pnpm install"));
          }

          // ─── Legacy config migration (对标 OpenClaw doctor --fix) ───
          // 扫描 evoclaw.json 配置文件中的遗留字段，迁移到当前规范格式。
          // 原文件归档为 <path>.migrated，永不删除（遵循 AGENTS.md "Never delete; archive"）。
          const configPath = path.join(process.cwd(), "evoclaw.json");
          if (fs.existsSync(configPath)) {
            try {
              const rawConfig = JSON.parse(fs.readFileSync(configPath, "utf-8"));
              // 先做 preview 检测：是否有遗留字段
              const legacyHits: string[] = [];
              for (const rule of LEGACY_CONFIG_MIGRATION_RULES) {
                const val = getPathValue(rawConfig, rule.path);
                if (val !== undefined) {
                  legacyHits.push(rule.path.join("."));
                }
              }
              if (legacyHits.length > 0) {
                console.log(c("cyan", `  📦 Detected ${legacyHits.length} legacy config field(s):`));
                for (const hit of legacyHits) {
                  console.log(c("gray", `    • ${hit}`));
                }
                const result = migrateLegacyConfig(rawConfig);
                if (result.config) {
                  const persistChanges: string[] = [];
                  const persistWarnings: string[] = [];
                  await persistMigratedConfig({
                    configPath,
                    config: result.config,
                    changes: persistChanges,
                    warnings: persistWarnings,
                  });
                  for (const change of result.changes) {
                    fixesApplied.push(`Legacy migration: ${change}`);
                  }
                  for (const change of persistChanges) {
                    fixesApplied.push(change);
                  }
                  if (persistWarnings.length > 0) {
                    for (const w of persistWarnings) {
                      console.log(c("yellow", `  ⚠ ${w}`));
                    }
                  }
                }
              }
            } catch (err) {
              console.log(c("yellow", `  ⚠ Legacy config migration skipped: ${err instanceof Error ? err.message : String(err)}`));
            }
          }

          if (fixesApplied.length > 0) {
            for (const fix of fixesApplied) console.log(`  ${ICONS.ok()} ${fix}`);
            console.log(`\n${c("green", "✅ All fixes applied!")}`);
            console.log(c("gray", "  Restart Gateway to apply changes: EvoClaw gateway restart"));
          } else {
            console.log(c("yellow", "⚠ No auto-fixable items found"));
          }
        }
      } else if (allOk) {
        console.log(`\n${c("green", "✅ All checks passed! System is healthy.")}`);
        console.log(c("gray", "  Tip: run EvoClaw doctor --deep for comprehensive diagnostics"));
      } else {
        console.log(`\n${ICONS.warn()} Some checks failed.`);
        console.log(c("gray", "  Fix automatically:  EvoClaw doctor --fix --yes"));
        console.log(c("gray", "  Full deep scan:     EvoClaw doctor --deep"));
      }
      console.log();
    });
}