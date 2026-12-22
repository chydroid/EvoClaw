import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { registerDocumentTools } from "../src/tools/document-tools";

describe("document tool (action=create_pptx)", () => {
  let tmpDir: string;
  let handler: (params: Record<string, unknown>) => Promise<unknown>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pptx-test-"));
    const executor = {
      registerTool: (_name: string, _definition: unknown, fn: (params: Record<string, unknown>) => Promise<unknown>) => {
        handler = fn;
      },
    };
    registerDocumentTools(executor as any, tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("创建包含标题、要点和表格的 PPTX 文件", async () => {
    const result = (await handler({
      action: "create_pptx",
      path: "slides.pptx",
      title: "EvoClaw 介绍",
      slides: [
        {
          title: "核心能力",
          bullets: ["多智能体协作", "内置技能生态", "自进化引擎"],
        },
        {
          title: "模块表格",
          table: {
            headers: ["模块", "说明"],
            rows: [
              ["core", "服务注册与配置"],
              ["agent", "任务编排与路由"],
            ],
          },
        },
      ],
      overwrite: true,
    })) as { success: boolean; path: string; size: number };

    expect(result.success).toBe(true);
    expect(result.path).toBe("slides.pptx");
    expect(result.size).toBeGreaterThan(0);

    const filePath = path.join(tmpDir, "slides.pptx");
    expect(fs.existsSync(filePath)).toBe(true);
    expect(fs.statSync(filePath).size).toBeGreaterThan(0);
  });

  it("拒绝路径穿越", async () => {
    const result = (await handler({
      action: "create_pptx",
      path: "../outside.pptx",
      title: "Bad",
    })) as { success: boolean; error?: string };

    expect(result.success).toBe(false);
    // ★ 2026-12-22 审计修复：词法边界检查与 create_docx 统一口径——
    // 沙箱外路径的拒绝由「总体安全等级」策略给出（「沙箱外」文案）。
    expect(result.error).toContain("沙箱外");
  });

  describe("workspaceBase 相对路径基准（2026-10-16 实例任务事故回归）", () => {
    let wsDir: string;
    let wsHandler: (params: Record<string, unknown>) => Promise<unknown>;

    beforeEach(() => {
      wsDir = path.join(tmpDir, "data", "workspace");
      fs.mkdirSync(wsDir, { recursive: true });
      const wsExecutor = {
        registerTool: (_name: string, _definition: unknown, fn: (params: Record<string, unknown>) => Promise<unknown>) => {
          wsHandler = fn;
        },
      };
      registerDocumentTools(wsExecutor as any, tmpDir, wsDir);
    });

    it("相对路径落在 workspace 而非 fsBase 根", async () => {
      const result = (await wsHandler({
        action: "create_pptx",
        path: "inst_eval2/out.pptx",
        title: "t",
      })) as { success: boolean; absolutePath?: string };

      expect(result.success).toBe(true);
      expect(result.absolutePath).toBe(path.join(wsDir, "inst_eval2", "out.pptx"));
      expect(fs.existsSync(path.join(wsDir, "inst_eval2", "out.pptx"))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, "inst_eval2"))).toBe(false);
    });
  });
});
