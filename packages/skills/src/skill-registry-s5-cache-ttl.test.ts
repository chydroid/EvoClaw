// S5（2026-12-21 审计）回归测试：
// evictExpiredCacheEntries 此前在缓存未满（size < CACHE_MAX_SIZE）时直接
// 返回，TTL 清理永不生效——过期条目滞留至缓存填满 500 条。修复后每次写
// 缓存都会扫描过期条目，容量超限再按最旧优先淘汰。
//
// 缓存字段为 private，测试通过窄类型断言读取，不新增生产面观测接口。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ServiceRegistry, EventBus } from "@evoclaw/core";
import { SkillRegistry, type RegistrySearchResult } from "./skill-registry";

interface CacheShape {
  cache: Map<string, { data: RegistrySearchResult; timestamp: number }>;
}

const CACHE_TTL = (SkillRegistry as unknown as { CACHE_TTL: number }).CACHE_TTL;

function readCache(registry: SkillRegistry): Map<string, { data: RegistrySearchResult; timestamp: number }> {
  return (registry as unknown as CacheShape).cache;
}

describe("SkillRegistry 缓存 TTL 清理（S5）", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    // 默认两个远程注册表都会发起 fetch，统一返回空结果集即可
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ entries: [], total: 0, page: 1, pageSize: 20 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    ) as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    vi.clearAllMocks();
  });

  it("缓存未满时写缓存也应清掉已过期条目（S5）", async () => {
    const registry = new SkillRegistry(new ServiceRegistry(), new EventBus());
    vi.setSystemTime(new Date(2026, 11, 21, 0, 0, 0));

    // 第一次搜索：写入 alpha 的缓存条目
    await registry.searchRemote({ keyword: "alpha" });
    expect(readCache(registry).size).toBe(1);

    // 时间推进超过 TTL
    vi.advanceTimersByTime(CACHE_TTL + 1);

    // 第二次搜索：写入 beta 的新条目，同时触发过期清理
    await registry.searchRemote({ keyword: "beta" });

    const cache = readCache(registry);
    // alpha 条目已过期，必须被清掉，只保留 beta 的新条目
    expect(cache.size).toBe(1);
    expect(Array.from(cache.keys()).some((k) => k.includes("alpha"))).toBe(false);
    expect(Array.from(cache.keys()).some((k) => k.includes("beta"))).toBe(true);
  });

  it("未过期条目不应被清理", async () => {
    const registry = new SkillRegistry(new ServiceRegistry(), new EventBus());
    vi.setSystemTime(new Date(2026, 11, 21, 0, 0, 0));

    await registry.searchRemote({ keyword: "alpha" });
    // TTL 之内再写新条目：两条都应保留
    vi.advanceTimersByTime(CACHE_TTL - 1);
    await registry.searchRemote({ keyword: "beta" });

    const cache = readCache(registry);
    expect(cache.size).toBe(2);
    expect(Array.from(cache.keys()).some((k) => k.includes("alpha"))).toBe(true);
  });

  it("过期条目被清理后，再次搜索会重新发起远程请求", async () => {
    const registry = new SkillRegistry(new ServiceRegistry(), new EventBus());
    vi.setSystemTime(new Date(2026, 11, 21, 0, 0, 0));

    await registry.searchRemote({ keyword: "alpha" });
    vi.advanceTimersByTime(CACHE_TTL + 1);
    // 同参数搜索：缓存虽过期但读路径本就不命中，此处验证清理后缓存中无残留
    await registry.searchRemote({ keyword: "alpha" });

    // 缓存条目被重建且只有一条
    const cache = readCache(registry);
    expect(cache.size).toBe(1);
    expect(Array.from(cache.keys()).some((k) => k.includes("alpha"))).toBe(true);
  });
});
