/**
 * R46：会话搜索派生文本脱敏缓存回归（对标 hermes 2e349e556ac）。
 */
import { describe, it, expect, afterEach } from "vitest";
import { registerDerivedExactSecrets } from "@evoclaw/agent";
import { DerivedTextCache } from "../src/tools/derived-text-cache";

describe("DerivedTextCache（R46）", () => {
  afterEach(() => registerDerivedExactSecrets([]));

  it("登记精确密钥后旧缓存命中也实时脱敏", () => {
    const cache = new DerivedTextCache();
    registerDerivedExactSecrets([]);
    expect(cache.call("value=my-secret-value-1234")).toContain("my-secret-value-1234");
    registerDerivedExactSecrets(["my-secret-value-1234"]);
    expect(cache.call("value=my-secret-value-1234")).not.toContain("my-secret-value-1234");
    expect(cache.call("value=my-secret-value-1234")).toContain("[REDACTED]");
  });
});
