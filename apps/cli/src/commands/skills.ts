/** skills — Manage skills via server API */
import * as fs from "fs";
import * as path from "path";
import { Command } from "commander";
import { c, ICONS, section } from "../utils/colors";
import { apiRequest, checkServer, serverRequired } from "../utils/api";

interface Skill {
  id: string;
  name: string;
  version: string;
  description: string;
  category: string;
  lifecycle?: { status: string };
  stats?: { invocationCount: number; successCount: number; failureCount: number };
}

interface MarketplaceResult {
  slug?: string;
  name?: string;
  description?: string;
  category?: string;
  version?: string;
  downloads?: number;
  rating?: number;
}

export function register(program: Command, _shared: (cmd: Command) => Command, _apply: (o: Record<string, unknown>) => void): void {
  const skills = program
    .command("skills")
    .description("Search, install, and manage skills");

  // skills list — list installed skills from server
  skills
    .command("list")
    .description("List installed skills")
    .option("--category <cat>", "Filter by category")
    .option("--json", "Output as JSON")
    .action(async (opts: Record<string, unknown>) => {
      const alive = await checkServer();
      if (!alive) { serverRequired(); return; }
      try {
        const r = await apiRequest<Skill[]>("GET", "/api/skills");
        let list = r.data || [];
        if (opts.category) {
          list = list.filter(s => s.category === opts.category);
        }
        if (opts.json) { console.log(JSON.stringify(list, null, 2)); return; }
        console.log(section("Installed Skills"));
        if (list.length === 0) {
          console.log(c("gray", "  No skills installed. Try: EvoClaw skills search <query>"));
          return;
        }
        for (const s of list) {
          const status = s.lifecycle?.status || "unknown";
          const statusIcon = status === "active" ? ICONS.ok() : status === "failed" ? ICONS.error() : ICONS.bullet();
          const invocations = s.stats?.invocationCount || 0;
          console.log(`  ${statusIcon} ${c("cyan", s.name)} ${c("gray", `v${s.version}`)}  [${status}]  invocations: ${invocations}`);
          if (s.description) console.log(c("gray", `       ${s.description.slice(0, 80)}`));
        }
        console.log(c("gray", `\n  Total: ${list.length} skill(s)`));
        console.log();
      } catch (err) {
        console.log(c("red", `${ICONS.error()} Failed to list skills: ${err instanceof Error ? err.message : String(err)}`));
      }
    });

  // skills search — search marketplace via server API
  skills
    .command("search [query]")
    .description("Search the skill marketplace")
    .option("--limit <n>", "Maximum results", "20")
    .option("--json", "Output as JSON")
    .action(async (query: string | undefined, opts: Record<string, unknown>) => {
      const alive = await checkServer();
      if (!alive) { serverRequired(); return; }
      try {
        const q = query || "";
        const limit = parseInt(String(opts.limit ?? 20), 10);
        const r = await apiRequest<any>("GET", `/api/marketplace/search?q=${encodeURIComponent(q)}&limit=${limit}`);
        const results = r.data?.results || [];
        if (opts.json) { console.log(JSON.stringify(results, null, 2)); return; }
        console.log(section(`Search: "${q}"`));
        if (results.length === 0) {
          console.log(c("gray", "  No results found."));
          return;
        }
        for (const s of results) {
          console.log(`  ${ICONS.bullet()} ${c("cyan", s.slug || s.name || "unknown")} ${s.version ? c("gray", `v${s.version}`) : ""}`);
          if (s.description) console.log(c("gray", `       ${s.description.slice(0, 80)}`));
          if (s.category) console.log(c("gray", `       category: ${s.category}`));
        }
        console.log(c("gray", `\n  ${results.length} result(s). Install with: EvoClaw skills install <slug>`));
        console.log();
      } catch (err) {
        console.log(c("red", `${ICONS.error()} Search failed: ${err instanceof Error ? err.message : String(err)}`));
        console.log(c("gray", "  Make sure the server is running and marketplace is configured."));
      }
    });

  // skills install — install from marketplace via server API
  skills
    .command("install <slug>")
    .description("Install a skill from the marketplace")
    .option("--force", "Reinstall if already exists")
    .option("--json", "Output as JSON")
    .action(async (slug: string, opts: Record<string, unknown>) => {
      const alive = await checkServer();
      if (!alive) { serverRequired(); return; }
      try {
        const body: Record<string, unknown> = { path: slug };
        if (opts.force) body.force = true;
        const r = await apiRequest<any>("POST", "/api/skills/install", body);
        const skill = r.data?.skill;
        if (opts.json) { console.log(JSON.stringify(skill, null, 2)); return; }
        console.log(c("green", `${ICONS.ok()} Skill "${c("cyan", slug)}" installed successfully`));
        if (skill?.version) console.log(c("gray", `  Version: ${skill.version}`));
        if (skill?.description) console.log(c("gray", `  ${skill.description.slice(0, 80)}`));
      } catch (err) {
        console.log(c("red", `${ICONS.error()} Install failed: ${err instanceof Error ? err.message : String(err)}`));
        console.log(c("gray", `  Try: EvoClaw skills search ${slug}`));
      }
    });

  // skills uninstall — delete a skill via server API
  skills
    .command("uninstall <id>")
    .description("Uninstall a skill")
    .action(async (id: string) => {
      const alive = await checkServer();
      if (!alive) { serverRequired(); return; }
      try {
        await apiRequest("DELETE", `/api/skills/${encodeURIComponent(id)}`);
        console.log(c("green", `${ICONS.ok()} Skill "${c("cyan", id)}" uninstalled`));
      } catch (err) {
        console.log(c("red", `${ICONS.error()} Uninstall failed: ${err instanceof Error ? err.message : String(err)}`));
      }
    });

  // skills info — show skill details from server
  skills
    .command("info <id>")
    .description("Show skill details")
    .option("--json", "Output as JSON")
    .action(async (id: string, opts: Record<string, unknown>) => {
      const alive = await checkServer();
      if (!alive) { serverRequired(); return; }
      try {
        const r = await apiRequest<Skill>("GET", `/api/skills/${encodeURIComponent(id)}`);
        if (opts.json) { console.log(JSON.stringify(r.data, null, 2)); return; }
        const s = r.data;
        console.log(section(`Skill: ${s.name || id}`));
        console.log(`  ${ICONS.arrow()} ID:          ${s.id || id}`);
        console.log(`  ${ICONS.arrow()} Version:     ${s.version || "—"}`);
        console.log(`  ${ICONS.arrow()} Category:    ${s.category || "—"}`);
        console.log(`  ${ICONS.arrow()} Status:      ${s.lifecycle?.status || "—"}`);
        if (s.description) console.log(`  ${ICONS.arrow()} Description: ${s.description}`);
        if (s.stats) {
          console.log(`  ${ICONS.arrow()} Invocations: ${s.stats.invocationCount || 0}`);
          console.log(`  ${ICONS.arrow()} Success:     ${s.stats.successCount || 0}`);
          console.log(`  ${ICONS.arrow()} Failures:    ${s.stats.failureCount || 0}`);
        }
        console.log();
      } catch (err) {
        console.log(c("red", `${ICONS.error()} Skill not found: ${err instanceof Error ? err.message : String(err)}`));
      }
    });

  // skills upgrade — upgrade a skill
  skills
    .command("upgrade <id>")
    .description("Upgrade a skill to the latest version")
    .action(async (id: string) => {
      const alive = await checkServer();
      if (!alive) { serverRequired(); return; }
      try {
        await apiRequest("POST", `/api/skills/${encodeURIComponent(id)}/upgrade`);
        console.log(c("green", `${ICONS.ok()} Skill "${c("cyan", id)}" upgraded`));
      } catch (err) {
        console.log(c("red", `${ICONS.error()} Upgrade failed: ${err instanceof Error ? err.message : String(err)}`));
      }
    });

  // skills upgrade-all — upgrade all skills
  skills
    .command("upgrade-all")
    .description("Upgrade all skills to their latest versions")
    .action(async () => {
      const alive = await checkServer();
      if (!alive) { serverRequired(); return; }
      try {
        const listRes = await apiRequest<Skill[] | { skills?: Skill[] }>("GET", "/api/skills");
        const skillIds = (Array.isArray(listRes.data) ? listRes.data : (listRes.data?.skills || [])).map((s: any) => s.id);
        if (skillIds.length === 0) {
          console.log(c("gray", "  No skills installed."));
          return;
        }
        const r = await apiRequest<any>("POST", "/api/skills/batch-upgrade", { skillIds });
        const results = r.data?.results || [];
        const upgraded = results.filter((x: any) => x.success).length;
        const failed = results.filter((x: any) => !x.success).length;
        console.log(c("green", `${ICONS.ok()} Upgraded: ${upgraded}  Failed: ${failed}`));
      } catch (err) {
        console.log(c("red", `${ICONS.error()} Batch upgrade failed: ${err instanceof Error ? err.message : String(err)}`));
      }
    });

  // skills check-updates — check for available updates
  skills
    .command("check-updates")
    .description("Check for available skill updates")
    .option("--json", "Output as JSON")
    .action(async (opts: Record<string, unknown>) => {
      const alive = await checkServer();
      if (!alive) { serverRequired(); return; }
      try {
        const r = await apiRequest<any>("GET", "/api/skills/check-updates");
        if (opts.json) { console.log(JSON.stringify(r.data, null, 2)); return; }
        const updates = r.data?.updatesAvailable || [];
        const unchecked: unknown[] = Array.isArray(r.data?.unchecked) ? r.data.unchecked : [];
        console.log(section("Available Updates"));
        if (Array.isArray(updates) && updates.length > 0) {
          for (const u of updates) {
            const s = u as Record<string, unknown>;
            console.log(`  ${ICONS.warn()} ${c("cyan", String(s.id || s.name || "unknown"))}  ${c("gray", `v${s.currentVersion || "?"} → v${s.latestVersion || "?"}`)}`);
          }
          console.log(c("gray", `\n  ${updates.length} update(s) available. Run: EvoClaw skills upgrade-all`));
        } else if (unchecked.length === 0) {
          console.log(c("green", `  ${ICONS.ok()} All skills are up to date`));
        }
        // R32：无法检查的技能必须单列——远端不可达 ≠ 已是最新。
        if (unchecked.length > 0) {
          console.log(c("yellow", `  ${ICONS.warn()} ${unchecked.length} skill(s) could not be checked (registry unreachable); status unknown`));
        }
        console.log();
      } catch (err) {
        console.log(c("red", `${ICONS.error()} Check failed: ${err instanceof Error ? err.message : String(err)}`));
      }
    });

  // skills health — health check a skill
  skills
    .command("health <id>")
    .description("Run a health check on a skill")
    .action(async (id: string) => {
      const alive = await checkServer();
      if (!alive) { serverRequired(); return; }
      try {
        const r = await apiRequest<Record<string, unknown>>("POST", `/api/skills/${encodeURIComponent(id)}/health-check`);
        const health: any = r.data?.health || {};
        const healthy = health.healthy;
        if (healthy) {
          console.log(c("green", `${ICONS.ok()} Skill "${c("cyan", id)}" is healthy`));
        } else {
          console.log(c("yellow", `${ICONS.warn()} Skill "${c("cyan", id)}" has issues: ${health.error || "unknown"}`));
        }
      } catch (err) {
        console.log(c("red", `${ICONS.error()} Health check failed: ${err instanceof Error ? err.message : String(err)}`));
      }
    });

  // skills trending — show trending skills from marketplace
  skills
    .command("trending")
    .description("Show trending skills from the marketplace")
    .option("--json", "Output as JSON")
    .action(async (opts: Record<string, unknown>) => {
      const alive = await checkServer();
      if (!alive) { serverRequired(); return; }
      try {
        const r = await apiRequest<any>("GET", "/api/marketplace/trending");
        if (opts.json) { console.log(JSON.stringify(r.data, null, 2)); return; }
        const results = r.data?.trending || [];
        console.log(section("Trending Skills"));
        if (results.length === 0) {
          console.log(c("gray", "  No trending skills available."));
          return;
        }
        for (const s of results) {
          console.log(`  ${ICONS.star()} ${c("cyan", s.slug || s.name || "unknown")} ${s.version ? c("gray", `v${s.version}`) : ""}`);
          if (s.description) console.log(c("gray", `       ${s.description.slice(0, 80)}`));
        }
        console.log();
      } catch (err) {
        console.log(c("red", `${ICONS.error()} Failed to fetch trending: ${err instanceof Error ? err.message : String(err)}`));
      }
    });

  // skills validate-spec — 校验本地技能目录是否符合 agentskills.io 公开标准
  // 离线本地校验（不需要 server）：复用 @evoclaw/skills 的 AgentSkillsStdValidator
  // 规范：https://agentskills.io/specification.md
  skills
    .command("validate-spec <path>")
    .description("Validate a local skill directory against the agentskills.io spec")
    .option("--json", "Output as JSON")
    .action(async (targetPath: string, opts: Record<string, unknown>) => {
      const skillDir = path.resolve(targetPath);
      // 允许传目录或 SKILL.md 文件
      let skillMdPath: string;
      if (fs.existsSync(skillDir) && fs.statSync(skillDir).isFile()) {
        skillMdPath = skillDir;
      } else {
        const candidate = path.join(skillDir, "SKILL.md");
        if (!fs.existsSync(candidate)) {
          const isDir = fs.existsSync(skillDir);
          process.exitCode = 1;
          console.log(c("red", `${ICONS.error()} ${isDir ? "No SKILL.md found in directory" : "Path does not exist"}: ${skillDir}`));
          return;
        }
        skillMdPath = candidate;
      }

      // 动态导入，避免 CLI 冷启动路径常驻依赖
      const { AgentSkillsStdValidator, extractAgentSkillsMeta } = await import("@evoclaw/skills");
      const validator = new AgentSkillsStdValidator();
      const content = fs.readFileSync(skillMdPath, "utf-8");

      // 轻量 frontmatter 提取：行级扫描（与 SKILLmdParser 的 lenient 扫描同构，
      // 避免 CLI 引入 gray-matter 依赖）
      let fm: Record<string, unknown> = {};
      let body = content;
      const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
      if (fmMatch) {
        body = content.slice(fmMatch[0].length);
        const topKeyRe = /^([a-zA-Z_][\w-]*)\s*:\s*(.*)$/;
        const lines = fmMatch[1].split("\n");
        for (let i = 0; i < lines.length; i++) {
          const kv = lines[i].match(topKeyRe);
          if (!kv) continue;
          const key = kv[1];
          const val = kv[2].trim();
          if (val === "|" || val === ">") {
            // block scalar：收集后续行直到下一个顶格 key
            const block: string[] = [];
            i++;
            while (i < lines.length && !topKeyRe.test(lines[i])) {
              block.push(lines[i].replace(/^  /, ""));
              i++;
            }
            fm[key] = block.join("\n").trim();
          } else {
            // 单行值：去除引号；带嵌套映射的 key（如 metadata:）保留首行值
            fm[key] = val.replace(/^["']|["']$/g, "");
          }
        }
      }

      const result = validator.validate(fm, body, {
        dirName: path.basename(path.dirname(skillMdPath)),
      });
      const specMeta = extractAgentSkillsMeta(fm);

      if (opts.json) {
        console.log(JSON.stringify({
          path: skillMdPath,
          specValid: result.specValid,
          errors: result.errors,
          warnings: result.warnings,
          metadata: specMeta.metadata,
          compatibility: specMeta.compatibility,
        }, null, 2));
      } else {
        if (result.specValid) {
          console.log(c("green", `${ICONS.ok()} ${path.basename(path.dirname(skillMdPath))} conforms to the agentskills.io spec`));
        } else {
          console.log(c("red", `${ICONS.error()} ${path.basename(path.dirname(skillMdPath))} does not conform to the agentskills.io spec:`));
          for (const e of result.errors) console.log(c("red", `  ${e}`));
        }
        if (result.warnings.length > 0) {
          console.log(c("yellow", `  Warnings:`));
          for (const w of result.warnings) console.log(c("yellow", `  ${w}`));
        }
        console.log();
      }

      if (!result.specValid) process.exitCode = 1;
    });

  // skills list-optional — list optional (not default-enabled) skills
  skills
    .command("list-optional")
    .description("List optional skills (not enabled by default, heavier/niche)")
    .option("--json", "Output as JSON")
    .action(async (opts: Record<string, unknown>) => {
      const alive = await checkServer();
      if (!alive) { serverRequired(); return; }
      try {
        const r = await apiRequest<{ optionalSkills: Array<{ name: string; description: string; version: string; installed: boolean }> }>("GET", "/api/skills/optional");
        const list = r.data?.optionalSkills || [];
        if (opts.json) { console.log(JSON.stringify(list, null, 2)); return; }
        console.log(section("Optional Skills"));
        if (list.length === 0) {
          console.log(c("gray", "  No optional skills available."));
          return;
        }
        for (const s of list) {
          const statusIcon = s.installed ? ICONS.ok() : ICONS.bullet();
          const statusLabel = s.installed ? c("green", "installed") : c("gray", "not installed");
          console.log(`  ${statusIcon} ${c("cyan", s.name)} ${c("gray", `v${s.version}`)}  [${statusLabel}]`);
          if (s.description) console.log(c("gray", `       ${s.description.slice(0, 80)}`));
        }
        console.log(c("gray", `\n  Total: ${list.length} optional skill(s). Install with: EvoClaw skills install-optional <name>`));
        console.log();
      } catch (err) {
        console.log(c("red", `${ICONS.error()} Failed to list optional skills: ${err instanceof Error ? err.message : String(err)}`));
      }
    });

  // skills install-optional — install an optional skill by name
  skills
    .command("install-optional <name>")
    .description("Install an optional skill (copies from optional/ to data/skills/ and activates it)")
    .option("--json", "Output as JSON")
    .action(async (name: string, opts: Record<string, unknown>) => {
      const alive = await checkServer();
      if (!alive) { serverRequired(); return; }
      try {
        const r = await apiRequest<any>("POST", "/api/skills/install-optional", { name });
        const skill = r.data?.skill;
        if (opts.json) { console.log(JSON.stringify(skill, null, 2)); return; }
        console.log(c("green", `${ICONS.ok()} Optional skill "${c("cyan", name)}" installed successfully`));
        if (skill?.version) console.log(c("gray", `  Version: ${skill.version}`));
        if (skill?.description) console.log(c("gray", `  ${skill.description.slice(0, 80)}`));
      } catch (err) {
        console.log(c("red", `${ICONS.error()} Install failed: ${err instanceof Error ? err.message : String(err)}`));
        console.log(c("gray", `  Try: EvoClaw skills list-optional`));
      }
    });
}
