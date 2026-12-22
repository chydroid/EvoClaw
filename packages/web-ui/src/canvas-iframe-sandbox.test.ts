/**
 * U3（2026-12-21 审计，安全）：Canvas 预览 iframe 的 sandbox 不得同时授予
 * allow-scripts 与 allow-same-origin。
 *
 * 同时授予两者时，渲染的 HTML（用户自书项目文件，含任意脚本）与父页面同源，
 * 可读写父页面上下文（cookie、localStorage、DOM），沙箱形同虚设。
 * 修复为仅 allow-scripts；本测试以源码级断言钉住该安全属性，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

/** 提取某文件中所有 sandbox 属性值 */
function sandboxAttrs(fileContent: string): string[] {
  const out: string[] = [];
  for (const m of fileContent.matchAll(/sandbox\s*=\s*"([^"]*)"/g)) {
    out.push(m[1]);
  }
  return out;
}

describe("canvas 预览 iframe sandbox（U3 安全属性回归）", () => {
  it("CanvasPage 预览 iframe 保留 allow-scripts 但不含 allow-same-origin", () => {
    const canvasPage = readSrc("CanvasPage.tsx");
    const attrs = sandboxAttrs(canvasPage);
    expect(attrs).toHaveLength(1);
    expect(attrs[0]).toContain("allow-scripts");
    expect(attrs[0]).not.toContain("allow-same-origin");
  });

  it("web-ui 源码中任何 sandbox 都不得授予 allow-same-origin（同族守卫）", () => {
    const files = fs.readdirSync(srcDir).filter((f) => /\.(tsx|ts)$/.test(f) && !f.endsWith(".test.ts"));
    const offenders: string[] = [];
    for (const f of files) {
      for (const sb of sandboxAttrs(readSrc(f))) {
        if (sb.split(/\s+/).includes("allow-same-origin")) {
          offenders.push(`${f}: sandbox="${sb}"`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
