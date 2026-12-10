/**
 * 技能安装的用户输入提取（对齐 hermes `skills install <identifier>`）：
 * - URL 既接受压缩包，也接受直接 SKILL.md；
 * - identifier 支持 `owner/repo/path`（按名字走 marketplace / 多源安装）；
 * - 技术交付任务中的「添加 profile」等弱信号不得被劫持。
 */
import { describe, it, expect } from "vitest";
import { extractSkillNames } from "./skill-installer";
import { classifySkillInstallIntent } from "./agent-model-executor";

describe("extractSkillNames — hermes 风格 identifier", () => {
  it("提取直接 SKILL.md URL", () => {
    const msg = "安装技能: https://example.com/skills/pdf/SKILL.md";
    const names = extractSkillNames(msg, /(?:安装|下载|添加)\s*(?:一下\s*)?(.+)/i.exec(msg));
    expect(names).toEqual(["https://example.com/skills/pdf/SKILL.md"]);
  });

  it("SKILL.md URL 大小写不敏感，且去掉括号标注", () => {
    const names = extractSkillNames("安装 https://example.com/skill.SKILL.md(PDF 处理)", null);
    expect(names).toEqual(["https://example.com/skill.SKILL.md"]);
  });

  it("提取 owner/repo/path 限定名（取末段作为 marketplace slug）", () => {
    const names = extractSkillNames("安装 openai/skills/skill-creator", null);
    expect(names).toEqual(["skill-creator"]);
  });

  it("限定名安装动词后允许冒号", () => {
    const names = extractSkillNames("下载技能：anthropics/skills/pdf", null);
    expect(names).toEqual(["pdf"]);
  });

  it("压缩包 URL 仍走原路径", () => {
    const names = extractSkillNames("安装 https://example.com/skill.zip", null);
    expect(names).toEqual(["https://example.com/skill.zip"]);
  });
});

describe("classifySkillInstallIntent — identifier 不误伤技术交付", () => {
  it("技术交付里提到 owner/repo 文件不被当成安装意图", () => {
    const msg = "修复 src/tools/verify.ts 中的路径穿越校验，并补齐测试。";
    expect(classifySkillInstallIntent(msg).any).toBe(false);
  });
});
