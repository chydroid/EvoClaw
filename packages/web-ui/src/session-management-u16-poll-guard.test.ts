/**
 * U16（2026-12-21 审计）：SessionManagementPage 30s 轮询覆盖未保存表单。
 *
 * 根因：fetchData（30s 轮询）无条件用服务端策略数据覆盖 5 个表单字段，
 * 用户正在编辑的内容被下一次轮询冲掉。
 * 修复：policyDirtyRef 记录未保存修改——输入/开关修改置脏，保存成功清零；
 * fetchData 仅在无本地修改时同步表单字段（stats/sessions 仍照常更新）。
 * 本测试以源码级断言钉住，防回归。
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const srcDir = path.resolve(__dirname);

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(srcDir, rel), "utf-8");
}

/** 从 marker 开始按花括号配对截取完整块（字段内可能含 `{ }`） */
function extractBlock(src: string, marker: string): string {
  const start = src.indexOf(marker);
  expect(start, `未找到 ${marker}`).toBeGreaterThan(-1);
  const open = src.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return src.slice(start);
}

describe("SessionManagementPage 轮询守卫（U16 回归）", () => {
  it("未保存守卫存在且包住全部 5 个策略表单字段同步", () => {
    const src = readSrc("SessionManagementPage.tsx");
    const guard = extractBlock(src, "if (!policyDirtyRef.current)");
    expect(guard).toContain("setMaxAgeDays(policy.maxAgeDays)");
    expect(guard).toContain("setMaxInactiveDays(policy.maxInactiveDays)");
    expect(guard).toContain("setMaxSessions(policy.maxSessions)");
    expect(guard).toContain("setMaxMessagesPerSession(policy.maxMessagesPerSession)");
    expect(guard).toContain("setEnabled(policy.enabled)");
    // 非表单数据（stats/sessions）仍在守卫之外照常同步
    const fetchStart = src.indexOf("const fetchData = useCallback");
    const fetchRegion = src.slice(fetchStart, src.indexOf("useEffect(() => {", fetchStart));
    expect(fetchRegion).toContain("setStats(statsRes)");
    expect(fetchRegion).toContain("setSessions(sessionsRes.sessions || [])");
  });

  it("表单未保存标记在输入与开关修改时置位", () => {
    const src = readSrc("SessionManagementPage.tsx");
    expect(src).toContain("const policyDirtyRef = useRef(false);");
    expect(src).toContain("setMaxAgeDays(Number(e.target.value)); policyDirtyRef.current = true;");
    expect(src).toContain("setMaxInactiveDays(Number(e.target.value)); policyDirtyRef.current = true;");
    expect(src).toContain("setMaxSessions(Number(e.target.value)); policyDirtyRef.current = true;");
    expect(src).toContain("setMaxMessagesPerSession(Number(e.target.value)); policyDirtyRef.current = true;");
    expect(src).toContain("setEnabled(v); policyDirtyRef.current = true;");
  });

  it("保存成功后清除未保存标记，轮询恢复同步", () => {
    const src = readSrc("SessionManagementPage.tsx");
    expect(src).toContain("policyDirtyRef.current = false;");
  });
});
