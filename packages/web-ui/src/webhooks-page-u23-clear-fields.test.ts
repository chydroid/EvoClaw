/**
 * U23（2026-12-21 审计）：WebhooksPage 清空 authToken/description 不生效。
 *
 * 根因：handleSave 用 `form.authToken.trim() || undefined` 发送更新载荷，清空字段后
 * 键值为 undefined，JSON 序列化时整键被丢弃；服务端 PUT /api/webhooks/:id 以
 * `authToken !== undefined` / `description !== undefined` 判定是否更新
 * （protocol-adapter.ts:7595-7597），收不到键即保留旧值 → 清空不生效。
 * 修复：更新/创建分支均显式发送 trim 后的空串（空串即清空语义，服务端照收）。
 * 本测试以源码级断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

/** 截取 handleSave 函数体（到下一个 handler 注释为止） */
function handleSaveRegion(src: string): string {
  const start = src.indexOf("const handleSave = async () => {");
  expect(start).toBeGreaterThan(-1);
  const end = src.indexOf("// ─── Delete handler", start);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

describe("WebhooksPage 清空字段（U23 回归）", () => {
  it("更新分支显式发送空串（authToken/description 不再 || undefined 丢弃键）", () => {
    const src = readSrc("WebhooksPage.tsx");
    const region = handleSaveRegion(src);

    // 更新与创建两处都必须发送 trim 后的原始值（空串保留）
    expect(region.match(/authToken: form\.authToken\.trim\(\),/g)?.length).toBe(2);
    expect(region.match(/description: form\.description\.trim\(\),/g)?.length).toBe(2);

    // 旧的「清空即丢键」写法必须清除
    expect(region).not.toContain("authToken: form.authToken.trim() || undefined");
    expect(region).not.toContain("description: form.description.trim() || undefined");
  });

  it("修复处带 U23 审计标记注释（说明空串即清空语义）", () => {
    const src = readSrc("WebhooksPage.tsx");
    expect(src).toContain("★ U23（2026-12-21 审计）");
    // 标记注释需说明服务端以 undefined 判定是否更新
    expect(src).toContain("authToken !== undefined");
  });
});
