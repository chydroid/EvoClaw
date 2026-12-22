import React, { useState, useEffect, useRef, useCallback } from "react";
import { useTranslation } from "./i18n";
import {
  CHAT_PROVIDER_CATALOG,
  buildDefaultProviders,
  formatPrice,
  DEFAULT_LLM_REQUEST_TIMEOUT_MS,
  type ProviderCatalog,
  type ModelInfo,
} from "./model-catalog";
import { groupProviders, markUpdated, reorderWithinGroup } from "./provider-grouping";

interface LLMProvider {
  id: string;
  name: string;
  apiKey: string;
  hasApiKey?: boolean;
  baseURL: string;
  models: string[];
  selectedModel: string;
  enabled: boolean;
  order: number;
  /**
   * 最近一次配置/修改的时间戳（2026-10-08）。
   * 用户要求「最新配置的或者修改的会自动排到最上方的位置」，
   * 靠这个字段实现；缺省表示从未配置过。
   */
  updatedAt?: number;
  /**
   * 每个模型的单价（USD / 1M tokens），用于 Token 用量页的成本计算。
   * 未填写的模型按 0 成本计。
   */
  modelPricing?: Record<string, { inputPerMillion?: number; outputPerMillion?: number }>;
  config: {
    temperature: number;
    maxTokens: number;
    timeout: number;
    topP: number;
  };
  catalog?: ProviderCatalog;
}

const BUILT_IN_IDS = new Set(CHAT_PROVIDER_CATALOG.map((p) => p.id));

const DEFAULT_PROVIDERS: LLMProvider[] = buildDefaultProviders();

function newCustomProvider(index: number): LLMProvider {
  const id = `custom-${Date.now()}-${index}`;
  return {
    id,
    name: `Custom LLM #${index}`,
    apiKey: "",
    baseURL: "",
    models: [],
    selectedModel: "",
    enabled: false,
    order: 100 + index,
    config: { temperature: 0.5, maxTokens: 40960, timeout: DEFAULT_LLM_REQUEST_TIMEOUT_MS, topP: 1 },
  };
}

interface ImageGenProvider {
  id: string;
  name: string;
  apiKey: string;
  hasApiKey?: boolean;
  baseURL: string;
  model: string;
  enabled: boolean;
  order: number;
}

interface VideoGenProvider {
  id: string;
  name: string;
  apiKey: string;
  hasApiKey?: boolean;
  baseURL: string;
  model: string;
  enabled: boolean;
  order: number;
}

const IMAGE_GEN_BUILT_IN_IDS = new Set([
  "pollinations",
  "fal",
  "openai",
  "stability",
  "local",
  "qwen-wanx",
  "zhipu-cogview",
  "baidu-ernie",
  "minimax-image",
  "doubao-image",
  "jimeng",
  "kling-image",
  "google",
  "ideogram",
  "recraft",
]);

const DEFAULT_IMAGE_GEN_PROVIDERS: ImageGenProvider[] = [
  {
    id: "pollinations",
    name: "Pollinations.ai (Free)",
    apiKey: "",
    baseURL: "https://image.pollinations.ai/prompt",
    model: "flux",
    enabled: true,
    order: 1,
  },
  {
    id: "fal",
    name: "Fal.ai",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/flux-2/klein/9b",
    enabled: false,
    order: 2,
  },
  {
    id: "openai",
    name: "OpenAI (DALL-E / GPT Image)",
    apiKey: "",
    baseURL: "https://api.openai.com/v1",
    model: "gpt-image-2",
    enabled: false,
    order: 3,
  },
  {
    id: "google",
    name: "Google (Nano Banana / Imagen)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/nano-banana-2",
    enabled: false,
    order: 4,
  },
  {
    id: "jimeng",
    name: "即梦 (Jimeng / 字节)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/jimeng",
    enabled: false,
    order: 5,
  },
  {
    id: "doubao-image",
    name: "豆包图像 (Doubao / Seedream)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/seedream-5",
    enabled: false,
    order: 6,
  },
  {
    id: "qwen-wanx",
    name: "通义万相 (Wanx)",
    apiKey: "",
    baseURL: "https://dashscope.aliyuncs.com/api/v1",
    model: "wanx-v1",
    enabled: false,
    order: 7,
  },
  {
    id: "kling-image",
    name: "可灵图像 (Kling Image)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/kling/image-to-image",
    enabled: false,
    order: 8,
  },
  {
    id: "zhipu-cogview",
    name: "智谱CogView",
    apiKey: "",
    baseURL: "https://open.bigmodel.cn/api/paas/v4",
    model: "cogview-4",
    enabled: false,
    order: 9,
  },
  {
    id: "baidu-ernie",
    name: "百度文心一格",
    apiKey: "",
    baseURL: "https://aip.baidubce.com/rpc/2.0/ai_custom/v1",
    model: "ernie-vilg-v2",
    enabled: false,
    order: 10,
  },
  {
    id: "minimax-image",
    name: "MiniMax 图片生成",
    apiKey: "",
    baseURL: "https://api.minimax.chat/v1",
    model: "image-01",
    enabled: false,
    order: 11,
  },
  {
    id: "ideogram",
    name: "Ideogram",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/ideogram/v3",
    enabled: false,
    order: 12,
  },
  {
    id: "recraft",
    name: "Recraft",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/recraft/v4/pro/text-to-image",
    enabled: false,
    order: 13,
  },
  {
    id: "custom",
    name: "Custom Provider",
    apiKey: "",
    baseURL: "",
    model: "",
    enabled: false,
    order: 14,
  },
];

const VIDEO_GEN_BUILT_IN_IDS = new Set([
  "fal",
  "replicate",
  "openai",
  "local",
  "kling",
  "qwen-wan-video",
  "minimax-video",
  "doubao-video",
  "luma",
  "vidu",
  "hailuo",
  "seedance",
  "google-veo",
]);

const DEFAULT_VIDEO_GEN_PROVIDERS: VideoGenProvider[] = [
  {
    id: "fal",
    name: "Fal.ai (Wan 2.2 Fast)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/wan/v2.2-5b/text-to-video/fast-wan",
    enabled: false,
    order: 1,
  },
  {
    id: "kling",
    name: "可灵视频 (Kling 3.0)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/kling-video/v3/standard/text-to-video",
    enabled: false,
    order: 2,
  },
  {
    id: "doubao-video",
    name: "豆包视频 (Seedance 2.0 / 字节)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "bytedance/seedance-2.0/text-to-video",
    enabled: false,
    order: 3,
  },
  {
    id: "qwen-wan-video",
    name: "通义万相视频 (Wan Video A14B)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/wan/v2.2-a14b/text-to-video",
    enabled: false,
    order: 4,
  },
  {
    id: "luma",
    name: "Luma Dream Machine",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/luma-dream-machine",
    enabled: false,
    order: 5,
  },
  {
    id: "vidu",
    name: "Vidu Q3",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/vidu/q3/text-to-video",
    enabled: false,
    order: 6,
  },
  {
    id: "hailuo",
    name: "海螺视频 (Hailuo 2.3)",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/hailuo-video-2.3/text-to-video",
    enabled: false,
    order: 7,
  },
  {
    id: "seedance",
    name: "Seedance 1.5 Pro",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/seedance-1.5-pro/text-to-video",
    enabled: false,
    order: 8,
  },
  {
    id: "google-veo",
    name: "Google Veo 3.1",
    apiKey: "",
    baseURL: "https://fal.run",
    model: "fal-ai/google/veo-3.1/fast/text-to-video",
    enabled: false,
    order: 9,
  },
  {
    id: "minimax-video",
    name: "MiniMax 视频生成",
    apiKey: "",
    baseURL: "https://api.minimax.chat/v1",
    model: "video-01",
    enabled: false,
    order: 10,
  },
  {
    id: "replicate",
    name: "Replicate",
    apiKey: "",
    baseURL: "https://api.replicate.com/v1",
    model: "lightricks/ltx-video",
    enabled: false,
    order: 11,
  },
  {
    id: "local",
    name: "Local FFmpeg",
    apiKey: "",
    baseURL: "",
    model: "ffmpeg-slideshow",
    enabled: true,
    order: 12,
  },
  {
    id: "custom",
    name: "Custom Provider",
    apiKey: "",
    baseURL: "",
    model: "",
    enabled: false,
    order: 13,
  },
];

function newCustomImageGenProvider(index: number): ImageGenProvider {
  const id = `custom-${Date.now()}-${index}`;
  return {
    id,
    name: `Custom Image Gen #${index}`,
    apiKey: "",
    baseURL: "",
    model: "",
    enabled: false,
    order: 100 + index,
  };
}

function newCustomVideoGenProvider(index: number): VideoGenProvider {
  const id = `custom-${Date.now()}-${index}`;
  return {
    id,
    name: `Custom Video Gen #${index}`,
    apiKey: "",
    baseURL: "",
    model: "",
    enabled: false,
    order: 100 + index,
  };
}

function LLMConfigPanel() {
  const [providers, setProviders] = useState<LLMProvider[]>(DEFAULT_PROVIDERS);
  const [activeProvider, setActiveProvider] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [statusIsSuccess, setStatusIsSuccess] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(260);
  const [customCount, setCustomCount] = useState(0);
  const [testing, setTesting] = useState(false);
  const [switching, setSwitching] = useState(false);
  const dragging = useRef(false);
  const dragHandlersRef = useRef<{ move: ((ev: MouseEvent) => void) | null; up: (() => void) | null }>({ move: null, up: null });
  // 组件卸载时清理可能残留的拖拽监听器
  useEffect(() => () => {
    if (dragHandlersRef.current.move) document.removeEventListener("mousemove", dragHandlersRef.current.move);
    if (dragHandlersRef.current.up) document.removeEventListener("mouseup", dragHandlersRef.current.up);
  }, []);
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { t } = useTranslation();

  useEffect(() => {
    loadConfig();
  }, []);

  // 卸载时清理 statusMsg 定时器，避免设置已卸载组件的状态
  useEffect(() => { return () => { if (statusTimerRef.current) clearTimeout(statusTimerRef.current); }; }, []);

  function showStatus(msg: string, success: boolean) {
    setStatusMsg(msg);
    setStatusIsSuccess(success);
    if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
    statusTimerRef.current = setTimeout(() => setStatusMsg(null), 3000);
  }

  async function testCurrentModel() {
    const provider = providers.find((p) => p.id === activeProvider);
    const model = provider?.selectedModel;
    if (!model) {
      showStatus(t("llm.no_model", "未选择模型"), false);
      return;
    }
    setTesting(true);
    try {
      const res = await fetch("/api/models/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId: model }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        // 标明测速方式：models=只验连通性（快），stream=真实推理首包（准）
        const via = data.probe === "models" ? " · 仅连通性" : data.probe === "stream" ? " · 推理首包" : "";
        showStatus(t("llm.test_ok", "连接成功") + ` (${data.latencyMs ?? 0}ms${via})`, true);
      } else {
        showStatus(t("llm.test_fail", "连接失败") + ": " + (data.error || res.statusText), false);
      }
    } catch {
      showStatus(t("llm.test_network_error", "测试请求失败"), false);
    } finally {
      setTesting(false);
    }
  }

  async function switchCurrentModel() {
    const provider = providers.find((p) => p.id === activeProvider);
    const model = provider?.selectedModel;
    if (!model) {
      showStatus(t("llm.no_model", "未选择模型"), false);
      return;
    }
    setSwitching(true);
    try {
      const res = await fetch("/api/models/switch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId: model }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        showStatus(t("llm.switch_ok", "已切换模型") + `: ${data.current || model}`, true);
      } else {
        showStatus(t("llm.switch_fail", "切换失败") + ": " + (data.error || res.statusText), false);
      }
    } catch {
      showStatus(t("llm.switch_network_error", "切换请求失败"), false);
    } finally {
      setSwitching(false);
    }
  }

  const onMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    dragging.current = true;
    const startX = e.clientX;
    const startW = sidebarWidth;
    const onMouseMove = (ev: MouseEvent) => {
      if (!dragging.current) return;
      const delta = ev.clientX - startX;
      const newW = Math.max(180, Math.min(500, startW + delta));
      setSidebarWidth(newW);
    };
    const onMouseUp = () => {
      dragging.current = false;
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      dragHandlersRef.current = { move: null, up: null };
    };
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    dragHandlersRef.current = { move: onMouseMove, up: onMouseUp };
  }, [sidebarWidth]);

  async function loadConfig() {
    try {
      const res = await fetch("/api/config/llm");
      if (res.ok) {
        const data = await res.json();
        if (data.providers && Array.isArray(data.providers) && data.providers.length > 0) {
          const loaded = (data.providers as LLMProvider[]).map((p) => {
            const catalog = CHAT_PROVIDER_CATALOG.find((c) => c.id === p.id);
            return catalog ? { ...p, catalog } : p;
          });
          setProviders(loaded);
          // Highlight the first (highest priority) provider from server data
          const sorted = [...loaded].sort((a, b) => a.order - b.order);
          setActiveProvider(sorted[0].id);
        }
      }
    } catch {
      console.debug("[LLMConfig] Server not reachable, using defaults");
      // Fallback: highlight first default provider
      const sorted = [...DEFAULT_PROVIDERS].sort((a, b) => a.order - b.order);
      setActiveProvider(sorted[0].id);
    }
  }

  async function saveConfig() {
    setSaving(true);
    setStatusMsg(null);
    try {
      // ★ 用户要求：「最新配置的或者修改的会自动排到最上方的位置」
      // 保存时给每个 provider 打 updatedAt 时间戳；已配置组按它降序，
      // 于是刚保存/刚改动的就会自动浮到已配置分组的最上面。
      const stamped = providers.map((p) => markUpdated(p));
      setProviders(stamped);
      const payload = stamped.map(p => {
        const { catalog, ...rest } = p;
        // ★ U6（2026-12-21 审计）：apiKey 为掩码 "****"（onFocus 占位）时必须
        // 原样发给服务端——服务端 /api/config/llm 对含 "****" 的 apiKey 有
        // 掩码保留分支（保留既有 ${VAR} 引用）。旧实现转成 undefined，
        // JSON.stringify 丢弃键，服务端看不到掩码 → 引用被整体抹除。
        return rest;
      });
      const res = await fetch("/api/config/llm", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providers: payload }),
      });
      if (res.ok) {
        setStatusMsg(t("llm.saved_ok"));
        setStatusIsSuccess(true);
      } else {
        setStatusMsg(t("llm.saved_fail"));
        setStatusIsSuccess(false);
      }
    } catch {
      setStatusMsg(t("llm.saved_local"));
      setStatusIsSuccess(false);
    }
    setSaving(false);
    if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
    statusTimerRef.current = setTimeout(() => setStatusMsg(null), 3000);
  }

  function updateProvider(id: string, updates: Partial<LLMProvider>) {
    setProviders((prev) =>
      prev.map((p) => (p.id === id ? { ...p, ...updates } : p))
    );
  }

  function updateConfig(id: string, updates: Partial<LLMProvider["config"]>) {
    setProviders((prev) =>
      prev.map((p) =>
        p.id === id ? { ...p, config: { ...p.config, ...updates } } : p
      )
    );
  }

  /** 更新某模型每 1M tokens 的输入/输出成本；留空 = 未配置（按 0 计）。 */
  function updateModelPricing(
    providerId: string,
    modelName: string,
    field: "inputPerMillion" | "outputPerMillion",
    raw: string,
  ) {
    setProviders((prev) =>
      prev.map((p) => {
        if (p.id !== providerId) return p;
        const modelPricing = { ...(p.modelPricing || {}) };
        const entry = { ...(modelPricing[modelName] || {}) };
        if (raw.trim() === "") {
          delete entry[field];
        } else {
          const n = Number(raw);
          if (!Number.isFinite(n)) return p;
          entry[field] = Math.max(0, n);
        }
        if (entry.inputPerMillion === undefined && entry.outputPerMillion === undefined) {
          delete modelPricing[modelName];
        } else {
          modelPricing[modelName] = entry;
        }
        return { ...p, modelPricing };
      })
    );
  }

  function addCustomModel(providerId: string) {
    const modelName = prompt(t("llm.enter_model_name"));
    if (modelName) {
      setProviders((prev) =>
        prev.map((p) =>
          p.id === providerId ? { ...p, models: [...p.models, modelName], selectedModel: p.selectedModel || modelName } : p
        )
      );
    }
  }

  function removeModel(providerId: string, modelName: string) {
    setProviders((prev) =>
      prev.map((p) => {
        if (p.id !== providerId) return p;
        const newModels = p.models.filter((m) => m !== modelName);
        const modelPricing = { ...(p.modelPricing || {}) };
        delete modelPricing[modelName];
        return {
          ...p,
          models: newModels,
          modelPricing,
          selectedModel: p.selectedModel === modelName ? (newModels[0] || "") : p.selectedModel,
        };
      })
    );
  }

  function moveModel(providerId: string, modelName: string, direction: "up" | "down") {
    setProviders((prev) =>
      prev.map((p) => {
        if (p.id !== providerId) return p;
        const idx = p.models.indexOf(modelName);
        if (idx < 0) return p;
        if (direction === "up" && idx === 0) return p;
        if (direction === "down" && idx === p.models.length - 1) return p;
        const newModels = [...p.models];
        const swapIdx = direction === "up" ? idx - 1 : idx + 1;
        [newModels[idx], newModels[swapIdx]] = [newModels[swapIdx], newModels[idx]];
        // Keep the first model as selectedModel
        return { ...p, models: newModels, selectedModel: newModels[0] };
      })
    );
  }

  function setModelPriority(providerId: string, modelName: string, newIndex: number) {
    setProviders((prev) =>
      prev.map((p) => {
        if (p.id !== providerId) return p;
        const models = [...p.models];
        const oldIdx = models.indexOf(modelName);
        if (oldIdx < 0) return p;
        models.splice(oldIdx, 1);
        models.splice(newIndex, 0, modelName);
        return { ...p, models, selectedModel: models[0] };
      })
    );
  }

  function addProvider() {
    const next = customCount + 1;
    setCustomCount(next);
    const newP = newCustomProvider(next);
    const newOrder = providers.length + 1;
    newP.order = newOrder;
    setProviders((prev) => [...prev, newP]);
    setActiveProvider(newP.id);
  }

  function deleteProvider(id: string) {
    if (BUILT_IN_IDS.has(id)) return;
    setProviders((prev) => {
      const remaining = prev.filter((p) => p.id !== id);
      const reordered = remaining.map((p, i) => ({ ...p, order: i + 1 }));
      return reordered;
    });
    // Switch to the first provider after deletion
    setActiveProvider("");
  }

  /**
   * 上移/下移 provider（2026-10-08 修复「箭头点了没反应」）。
   *
   * ★ 原实现只交换 `order`，但已配置组的显示顺序由 `updatedAt` 主导 →
   *   order 变了而显示不变，用户看到的就是「点不了」。
   * 现在：按**显示顺序**在**已配置组内**移动，并同步改写 `updatedAt`，
   * 让新顺序与排序规则一致（自动排序与手动排序因此统一，不再互相打架）。
   *
   * 未配置组不参与排序，故不提供移动（UI 上也不显示按钮）。
   */
  function moveProvider(id: string, direction: "up" | "down") {
    setProviders((prev) => {
      const { configured } = groupProviders(prev);
      const nextOrder = reorderWithinGroup(configured, id, direction);
      if (!nextOrder) return prev; // 不在已配置组，或已在边界

      // 把新顺序写回原列表（未配置项保持原位不动 —— 它们不参与排序）
      const byId = new Map(nextOrder.map((p) => [p.id, p]));
      return prev.map((p) => {
        const moved = byId.get(p.id);
        return moved ? { ...p, updatedAt: moved.updatedAt, order: moved.order } : p;
      });
    });
  }

  const currentProvider = providers.find((p) => p.id === activeProvider);
  // ★ 用户要求（2026-10-08）：分成两个分组，已配置的在上；
  // 组内「最近配置/修改的」自动排最上；未配置组不参与排序。
  const groups = groupProviders(providers);
  const sortedProviders = [...groups.configured, ...groups.unconfigured];

  // 单个 provider 行的渲染（两个分组共用）
  const renderProviderRow = (p: LLMProvider, opts: { sortable: boolean }) => (
    <div
      key={p.id}
      style={{
        ...s.sidebarItem,
        background: activeProvider === p.id ? "var(--accent-bg)" : "transparent",
        borderColor: activeProvider === p.id ? "var(--accent)" : "transparent",
      }}
      onClick={() => setActiveProvider(p.id)}
    >
      <div style={s.providerRow}>
        <span style={s.orderBadge}>{p.order}</span>
        <div style={{ flex: 1 as const }}>
          <div style={s.providerName}>
            <span style={{ ...s.enabledDot, background: p.enabled ? "var(--success)" : "var(--text-muted)" }} />
            {p.name}
          </div>
          <div style={s.modelPreview}>{p.selectedModel || t("llm.no_model")}</div>
        </div>
        <div style={s.orderBtns} onClick={(e) => e.stopPropagation()}>
          {/* 未配置组不参与排序 → 不显示上移/下移按钮（用户明确要求）。
              计数也只看已配置组：移动范围限于本组，跨组移动无意义。 */}
          {opts.sortable && groups.configured.length > 1 && (
            <>
              <button
                style={{ ...s.orderBtn, opacity: groups.configured[0]?.id === p.id ? 0.3 : 1 }}
                disabled={groups.configured[0]?.id === p.id}
                onClick={() => moveProvider(p.id, "up")}
                title={t("llm.move_up")}
              >▲</button>
              <button
                style={{ ...s.orderBtn, opacity: groups.configured[groups.configured.length - 1]?.id === p.id ? 0.3 : 1 }}
                disabled={groups.configured[groups.configured.length - 1]?.id === p.id}
                onClick={() => moveProvider(p.id, "down")}
                title={t("llm.move_down")}
              >▼</button>
            </>
          )}
          {!BUILT_IN_IDS.has(p.id) && (
            <button style={s.deleteBtn} onClick={() => deleteProvider(p.id)} title={t("llm.delete_provider")}>
              ✕
            </button>
          )}
        </div>
      </div>
    </div>
  );

  const groupHeader = (label: string, count: number, hint?: string) => (
    <div
      style={{
        display: "flex", alignItems: "center", gap: "6px",
        padding: "8px 10px 4px", marginTop: "4px",
        fontSize: "11px", fontWeight: 600,
        color: "var(--text-muted)",
        borderTop: "1px solid var(--border-light, rgba(255,255,255,0.06))",
        userSelect: "none",
      }}
    >
      <span>{label}</span>
      <span style={{
        padding: "0 6px", borderRadius: "8px",
        background: "var(--bg-hover, rgba(255,255,255,0.06))",
        fontSize: "10px", fontWeight: 500,
      }}>{count}</span>
      {hint && <span style={{ fontSize: "10px", fontWeight: 400, opacity: 0.7 }}>{hint}</span>}
    </div>
  );

  return (
    <div style={s.container}>
      <div style={s.header}>
        <h2 style={s.title}>{t("llm.title")}</h2>
        {statusMsg && (
          <div style={{
            ...s.statusBanner,
            background: statusIsSuccess ? "var(--success-bg)" : "var(--error-bg)",
            color: statusIsSuccess ? "var(--success)" : "var(--error)",
          }}>
            {statusMsg}
          </div>
        )}
        <button style={s.saveBtn} onClick={saveConfig} disabled={saving}>
          {saving ? t("llm.saving") : t("llm.save_all")}
        </button>
      </div>

      <div style={s.body}>
        <div style={{ ...s.sidebar, width: sidebarWidth }}>
          {/* ── 分组一：已配置（组内最近改动/配置的排最上） ── */}
          {groups.configured.length > 0 && (
            <>
              {groupHeader("✅ 已配置", groups.configured.length, "最近改动的在最上")}
              {groups.configured.map((p) => renderProviderRow(p, { sortable: true }))}
            </>
          )}

          {/* ── 分组二：未配置（不参与排序，保持目录顺序） ── */}
          {groups.unconfigured.length > 0 && (
            <>
              {groupHeader("⚪ 未配置", groups.unconfigured.length, "不参与排序")}
              {groups.unconfigured.map((p) => renderProviderRow(p, { sortable: false }))}
            </>
          )}

          {groups.configured.length === 0 && groups.unconfigured.length === 0 && (
            <div style={{ padding: "12px", fontSize: "12px", color: "var(--text-muted)" }}>
              {t("llm.no_provider")}
            </div>
          )}
          <div style={s.addBtnWrap}>
            <button style={s.addProviderBtn} onClick={addProvider}>
              {t("llm.add_provider")}
            </button>
          </div>
        </div>

        <div style={s.resizeHandle} onMouseDown={onMouseDown} />

        <div style={s.content}>
          {currentProvider && (
            <div style={s.form}>
              <div style={s.formGroup}>
                <label style={s.label}>{t("llm.provider_name")}</label>
                <input
                  style={s.input}
                  value={currentProvider.name}
                  onChange={(e) => updateProvider(activeProvider, { name: e.target.value })}
                />
              </div>

              <div style={s.formGroup}>
                <label style={s.label}>{t("llm.priority_order")}</label>
                <div style={s.orderDisplay}>
                  <span style={s.orderNum}>#{currentProvider.order}</span>
                  <span style={s.orderHint}>
                    {currentProvider.order === 1 ? t("llm.first_priority") :
                     t("llm.fallback_priority", `Fallback #${currentProvider.order}`).replace("{0}", String(currentProvider.order)).replace("{1}", String(currentProvider.order - 1))}
                  </span>
                </div>
              </div>

              <div style={s.formGroup}>
                <label style={s.label}>{t("llm.enable_provider")}</label>
                <label style={s.toggle}>
                  <input
                    type="checkbox"
                    checked={currentProvider.enabled}
                    onChange={(e) => updateProvider(activeProvider, { enabled: e.target.checked })}
                    style={s.checkbox}
                  />
                  <span style={{
                    ...s.toggleTrack,
                    background: currentProvider.enabled ? "var(--accent)" : "#444",
                  }}>
                    <span style={{
                      ...s.toggleThumb,
                      marginLeft: currentProvider.enabled ? "20px" : "2px",
                    }} />
                  </span>
                </label>
              </div>

              <div style={s.formGroup}>
                <label style={s.label}>{t("llm.api_key")}</label>
                <input
                  style={s.input}
                  type="password"
                  value={currentProvider.hasApiKey && currentProvider.apiKey.startsWith("${") ? "••••••••••" : currentProvider.apiKey}
                  placeholder="sk-..."
                  onChange={(e) => updateProvider(activeProvider, { apiKey: e.target.value, hasApiKey: !!e.target.value })}
                  onFocus={() => {
                    // Clear placeholder on focus so user can type a new key
                    if (currentProvider.hasApiKey && currentProvider.apiKey.startsWith("${")) {
                      updateProvider(activeProvider, { apiKey: "****" });
                    }
                  }}
                />
                {currentProvider.hasApiKey && (
                  <span style={{ fontSize: 11, color: "#4caf50", marginLeft: 4 }}>{t("llm.configured")}</span>
                )}
              </div>

              <div style={s.formGroup}>
                <label style={s.label}>{t("llm.base_url")}</label>
                <input
                  style={s.input}
                  value={currentProvider.baseURL}
                  onChange={(e) => updateProvider(activeProvider, { baseURL: e.target.value })}
                />
              </div>

              <div style={s.formGroup}>
                <label style={s.label}>
                  {t("llm.models_priority")}
                  <button style={s.addModelBtn} onClick={() => addCustomModel(activeProvider)}>
                    {t("llm.add_model")}
                  </button>
                </label>
                <div style={s.modelListContainer}>
                  {currentProvider.models.length === 0 && (
                    <div style={s.modelRow}>
                      <span style={s.modelPriorityBadge}>#1</span>
                      <input
                        style={{ ...s.input, flex: 1 as const, width: "auto" }}
                        value=""
                        placeholder={t("llm.model_name_placeholder")}
                        onChange={(e) => {
                          if (e.target.value.trim()) {
                            updateProvider(activeProvider, {
                              models: [e.target.value],
                              selectedModel: e.target.value,
                            });
                          }
                        }}
                      />
                    </div>
                  )}
                  {currentProvider.models.map((model, idx) => (
                    <div key={`${model}-${idx}`} style={s.modelRow}>
                      <span style={s.modelPriorityBadge}>#{idx + 1}</span>
                      <input
                        style={{ ...s.input, flex: 1 as const, width: "auto" }}
                        value={model}
                        onChange={(e) => {
                          const oldName = model;
                          const newName = e.target.value;
                          const newModels = [...currentProvider.models];
                          newModels[idx] = newName;
                          // 模型改名时同步迁移其单价配置，避免成本配置丢失
                          const modelPricing = { ...(currentProvider.modelPricing || {}) };
                          if (oldName !== newName && modelPricing[oldName]) {
                            modelPricing[newName] = modelPricing[oldName];
                            delete modelPricing[oldName];
                          }
                          updateProvider(activeProvider, {
                            models: newModels,
                            modelPricing,
                            selectedModel: idx === 0 ? newName : currentProvider.selectedModel,
                          });
                        }}
                      />
                      <input
                        style={s.modelPriceInput}
                        type="number"
                        min={0}
                        step="0.01"
                        value={currentProvider.modelPricing?.[model]?.inputPerMillion ?? ""}
                        placeholder={t("llm.input_cost")}
                        title={t("llm.input_cost")}
                        onChange={(e) => updateModelPricing(activeProvider, model, "inputPerMillion", e.target.value)}
                      />
                      <input
                        style={s.modelPriceInput}
                        type="number"
                        min={0}
                        step="0.01"
                        value={currentProvider.modelPricing?.[model]?.outputPerMillion ?? ""}
                        placeholder={t("llm.output_cost")}
                        title={t("llm.output_cost")}
                        onChange={(e) => updateModelPricing(activeProvider, model, "outputPerMillion", e.target.value)}
                      />
                      {currentProvider.catalog && (
                        <span style={s.modelMeta}>
                          {(() => {
                            const m = currentProvider.catalog.models.find((x) => x.id === model);
                            if (!m) return null;
                            return (
                              <>
                                {formatPrice(m)}
                                {m.contextTokens ? ` · ${(m.contextTokens / 1000).toFixed(0)}K ctx` : ""}
                              </>
                            );
                          })()}
                        </span>
                      )}
                      <div style={s.modelActionBtns}>
                        <button
                          style={{ ...s.modelActionBtn, opacity: idx === 0 ? 0.3 : 1 }}
                          disabled={idx === 0}
                          onClick={() => moveModel(activeProvider, model, "up")}
                          title={t("llm.move_up")}
                        >▲</button>
                        <button
                          style={{ ...s.modelActionBtn, opacity: idx === currentProvider.models.length - 1 ? 0.3 : 1 }}
                          disabled={idx === currentProvider.models.length - 1}
                          onClick={() => moveModel(activeProvider, model, "down")}
                          title={t("llm.move_down")}
                        >▼</button>
                        <button
                          style={s.modelDeleteBtn}
                          onClick={() => removeModel(activeProvider, model)}
                          title={t("llm.remove_model")}
                        >✕</button>
                      </div>
                    </div>
                  ))}
                </div>
                {currentProvider.models.length > 1 && (
                  <div style={s.modelPriorityHint}>
                    {t("llm.model_priority_hint")}
                  </div>
                )}
                <div style={s.modelPriceHint}>
                  {t("llm.model_price_hint")}
                </div>
              </div>

              <div style={s.divider} />

              <div style={s.formGroup}>
                <label style={s.label}>{t("llm.model_actions", "模型操作")}</label>
                <div style={{ display: "flex", gap: "8px" }}>
                  <button
                    style={{ ...s.saveBtn, opacity: testing ? 0.6 : 1 }}
                    onClick={testCurrentModel}
                    disabled={testing || !currentProvider?.selectedModel}
                  >
                    {testing ? t("llm.testing", "测试中...") : t("llm.test_connection", "测试连接")}
                  </button>
                  <button
                    style={{ ...s.saveBtn, background: "var(--success)", opacity: switching ? 0.6 : 1 }}
                    onClick={switchCurrentModel}
                    disabled={switching || !currentProvider?.selectedModel}
                  >
                    {switching ? t("llm.switching", "切换中...") : t("llm.switch_model", "切换模型")}
                  </button>
                </div>
              </div>

              <div style={s.formGroup}>
                <label style={s.label}>
                  {t("llm.temperature")}: {currentProvider.config.temperature.toFixed(1)}
                </label>
                <input
                  type="range"
                  min="0"
                  max="2"
                  step="0.1"
                  style={s.slider}
                  value={currentProvider.config.temperature}
                  onChange={(e) => updateConfig(activeProvider, { temperature: parseFloat(e.target.value) })}
                />
              </div>

              <div style={s.formGroup}>
                <label style={s.label}>
                  {t("llm.top_p")}: {currentProvider.config.topP.toFixed(1)}
                </label>
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  style={s.slider}
                  value={currentProvider.config.topP}
                  onChange={(e) => updateConfig(activeProvider, { topP: parseFloat(e.target.value) })}
                />
              </div>

              <div style={s.formGroup}>
                <label style={s.label}>{t("llm.max_tokens")}</label>
                <input
                  style={s.input}
                  type="number"
                  min={8192}
                  max={512000}
                  step={256}
                  value={currentProvider.config.maxTokens}
                  onChange={(e) => { const n = parseInt(e.target.value, 10); updateConfig(activeProvider, { maxTokens: Number.isFinite(n) ? n : 40960 }) }}
                />
              </div>

              <div style={s.formGroup}>
                <label style={s.label}>{t("llm.timeout_ms")}</label>
                <input
                  style={s.input}
                  type="number"
                  min={5000}
                  max={1260000}
                  step={1000}
                  value={currentProvider.config.timeout}
                  onChange={(e) => { const n = parseInt(e.target.value, 10); updateConfig(activeProvider, { timeout: Number.isFinite(n) ? n : DEFAULT_LLM_REQUEST_TIMEOUT_MS }) }}
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

interface MediaGenConfigProps {
  kind: "image" | "video";
}

function MediaGenConfig({ kind }: MediaGenConfigProps) {
  const isImage = kind === "image";
  const defaults = isImage ? DEFAULT_IMAGE_GEN_PROVIDERS : DEFAULT_VIDEO_GEN_PROVIDERS;
  const builtInIds = isImage ? IMAGE_GEN_BUILT_IN_IDS : VIDEO_GEN_BUILT_IN_IDS;
  const apiPath = isImage ? "/api/config/image-gen" : "/api/config/video-gen";
  const titleKey = isImage ? "llm.image_title" : "llm.video_title";
  const placeholderKey = isImage ? "llm.image_model_placeholder" : "llm.video_model_placeholder";
  const newCustomProviderFn = isImage ? newCustomImageGenProvider : newCustomVideoGenProvider;

  const [providers, setProviders] = useState<(ImageGenProvider | VideoGenProvider)[]>(defaults);
  const [activeProvider, setActiveProvider] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [statusIsSuccess, setStatusIsSuccess] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(260);
  const [customCount, setCustomCount] = useState(0);
  const dragging = useRef(false);
  const dragHandlersRef = useRef<{ move: ((ev: MouseEvent) => void) | null; up: (() => void) | null }>({ move: null, up: null });
  // 组件卸载时清理可能残留的拖拽监听器
  useEffect(() => () => {
    if (dragHandlersRef.current.move) document.removeEventListener("mousemove", dragHandlersRef.current.move);
    if (dragHandlersRef.current.up) document.removeEventListener("mouseup", dragHandlersRef.current.up);
  }, []);
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { t } = useTranslation();

  useEffect(() => {
    loadConfig();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 卸载时清理 statusMsg 定时器，避免设置已卸载组件的状态
  useEffect(() => { return () => { if (statusTimerRef.current) clearTimeout(statusTimerRef.current); }; }, []);

  const onMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    dragging.current = true;
    const startX = e.clientX;
    const startW = sidebarWidth;
    const onMouseMove = (ev: MouseEvent) => {
      if (!dragging.current) return;
      const delta = ev.clientX - startX;
      const newW = Math.max(180, Math.min(500, startW + delta));
      setSidebarWidth(newW);
    };
    const onMouseUp = () => {
      dragging.current = false;
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mouseup", onMouseUp);
      dragHandlersRef.current = { move: null, up: null };
    };
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mouseup", onMouseUp);
    dragHandlersRef.current = { move: onMouseMove, up: onMouseUp };
  }, [sidebarWidth]);

  async function loadConfig() {
    try {
      const res = await fetch(apiPath);
      if (res.ok) {
        const data = await res.json();
        if (data.providers && Array.isArray(data.providers) && data.providers.length > 0) {
          const loaded = data.providers as (ImageGenProvider | VideoGenProvider)[];
          setProviders(loaded);
          const sorted = [...loaded].sort((a, b) => a.order - b.order);
          setActiveProvider(sorted[0].id);
        }
      }
    } catch {
      console.debug(`[MediaGenConfig:${kind}] Server not reachable, using defaults`);
      const sorted = [...defaults].sort((a, b) => a.order - b.order);
      setActiveProvider(sorted[0].id);
    }
  }

  async function saveConfig() {
    setSaving(true);
    setStatusMsg(null);
    try {
      const res = await fetch(apiPath, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providers }),
      });
      if (res.ok) {
        setStatusMsg(t("llm.saved_ok"));
        setStatusIsSuccess(true);
      } else {
        setStatusMsg(t("llm.saved_fail"));
        setStatusIsSuccess(false);
      }
    } catch {
      setStatusMsg(t("llm.saved_local"));
      setStatusIsSuccess(false);
    }
    setSaving(false);
    if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
    statusTimerRef.current = setTimeout(() => setStatusMsg(null), 3000);
  }

  function updateProvider(id: string, updates: Partial<ImageGenProvider | VideoGenProvider>) {
    setProviders((prev) =>
      prev.map((p) => (p.id === id ? { ...p, ...updates } : p))
    );
  }

  function addProvider() {
    const next = customCount + 1;
    setCustomCount(next);
    const newP = newCustomProviderFn(next);
    const newOrder = providers.length + 1;
    newP.order = newOrder;
    setProviders((prev) => [...prev, newP]);
    setActiveProvider(newP.id);
  }

  function deleteProvider(id: string) {
    if (builtInIds.has(id)) return;
    setProviders((prev) => {
      const remaining = prev.filter((p) => p.id !== id);
      const reordered = remaining.map((p, i) => ({ ...p, order: i + 1 }));
      return reordered;
    });
    setActiveProvider("");
  }

  function moveProvider(id: string, direction: "up" | "down") {
    setProviders((prev) => {
      const sorted = [...prev].sort((a, b) => a.order - b.order);
      const idx = sorted.findIndex((p) => p.id === id);
      if (idx < 0) return prev;
      if (direction === "up" && idx === 0) return prev;
      if (direction === "down" && idx === sorted.length - 1) return prev;

      const swapIdx = direction === "up" ? idx - 1 : idx + 1;
      const tmp = sorted[idx].order;
      sorted[idx].order = sorted[swapIdx].order;
      sorted[swapIdx].order = tmp;

      return [...sorted];
    });
  }

  const currentProvider = providers.find((p) => p.id === activeProvider);
  const sortedProviders = [...providers].sort((a, b) => a.order - b.order);

  return (
    <div style={s.container}>
      <div style={s.header}>
        <h2 style={s.title}>{t(titleKey)}</h2>
        {statusMsg && (
          <div style={{
            ...s.statusBanner,
            background: statusIsSuccess ? "var(--success-bg)" : "var(--error-bg)",
            color: statusIsSuccess ? "var(--success)" : "var(--error)",
          }}>
            {statusMsg}
          </div>
        )}
        <button style={s.saveBtn} onClick={saveConfig} disabled={saving}>
          {saving ? t("llm.saving") : t("llm.save_all")}
        </button>
      </div>

      <div style={s.body}>
        <div style={{ ...s.sidebar, width: sidebarWidth }}>
          {sortedProviders.map((p) => (
            <div
              key={p.id}
              style={{
                ...s.sidebarItem,
                background: activeProvider === p.id ? "var(--accent-bg)" : "transparent",
                borderColor: activeProvider === p.id ? "var(--accent)" : "transparent",
              }}
              onClick={() => setActiveProvider(p.id)}
            >
              <div style={s.providerRow}>
                <span style={s.orderBadge}>{p.order}</span>
                <div style={{ flex: 1 as const }}>
                  <div style={s.providerName}>
                    <span style={{
                      ...s.enabledDot,
                      background: p.enabled ? "var(--success)" : "var(--text-muted)",
                    }} />
                    {p.name}
                  </div>
                  <div style={s.modelPreview}>{p.model || t("llm.no_model")}</div>
                </div>
                {sortedProviders.length > 1 && (
                  <div style={s.orderBtns} onClick={(e) => e.stopPropagation()}>
                    <button
                      style={{ ...s.orderBtn, opacity: sortedProviders[0]?.id === p.id ? 0.3 : 1 }}
                      disabled={sortedProviders[0]?.id === p.id}
                      onClick={() => moveProvider(p.id, "up")}
                      title={t("llm.move_up")}
                    >▲</button>
                    <button
                      style={{ ...s.orderBtn, opacity: sortedProviders[sortedProviders.length - 1]?.id === p.id ? 0.3 : 1 }}
                      disabled={sortedProviders[sortedProviders.length - 1]?.id === p.id}
                      onClick={() => moveProvider(p.id, "down")}
                      title={t("llm.move_down")}
                    >▼</button>
                    {!builtInIds.has(p.id) && (
                      <button
                        style={s.deleteBtn}
                        onClick={() => deleteProvider(p.id)}
                        title={t("llm.delete_provider")}
                      >✕</button>
                    )}
                  </div>
                )}
              </div>
            </div>
          ))}
          <div style={s.addBtnWrap}>
            <button style={s.addProviderBtn} onClick={addProvider}>
              {t("llm.add_provider")}
            </button>
          </div>
        </div>

        <div style={s.resizeHandle} onMouseDown={onMouseDown} />

        <div style={s.content}>
          {currentProvider && (
            <div style={s.form}>
              <div style={s.formGroup}>
                <label style={s.label}>{t("llm.provider_name")}</label>
                <input
                  style={s.input}
                  value={currentProvider.name}
                  onChange={(e) => updateProvider(activeProvider, { name: e.target.value })}
                />
              </div>

              <div style={s.formGroup}>
                <label style={s.label}>{t("llm.priority_order")}</label>
                <div style={s.orderDisplay}>
                  <span style={s.orderNum}>#{currentProvider.order}</span>
                  <span style={s.orderHint}>
                    {currentProvider.order === 1 ? t("llm.first_priority") :
                     t("llm.fallback_priority", `Fallback #${currentProvider.order}`).replace("{0}", String(currentProvider.order)).replace("{1}", String(currentProvider.order - 1))}
                  </span>
                </div>
              </div>

              <div style={s.formGroup}>
                <label style={s.label}>{t("llm.enable_provider")}</label>
                <label style={s.toggle}>
                  <input
                    type="checkbox"
                    checked={currentProvider.enabled}
                    onChange={(e) => updateProvider(activeProvider, { enabled: e.target.checked })}
                    style={s.checkbox}
                  />
                  <span style={{
                    ...s.toggleTrack,
                    background: currentProvider.enabled ? "var(--accent)" : "#444",
                  }}>
                    <span style={{
                      ...s.toggleThumb,
                      marginLeft: currentProvider.enabled ? "20px" : "2px",
                    }} />
                  </span>
                </label>
              </div>

              <div style={s.formGroup}>
                <label style={s.label}>{t("llm.api_key")}</label>
                <input
                  style={s.input}
                  type="password"
                  value={currentProvider.hasApiKey && currentProvider.apiKey.startsWith("${") ? "••••••••••" : currentProvider.apiKey}
                  placeholder="sk-..."
                  onChange={(e) => updateProvider(activeProvider, { apiKey: e.target.value, hasApiKey: !!e.target.value })}
                  onFocus={() => {
                    if (currentProvider.hasApiKey && currentProvider.apiKey.startsWith("${")) {
                      updateProvider(activeProvider, { apiKey: "****" });
                    }
                  }}
                />
                {currentProvider.hasApiKey && (
                  <span style={{ fontSize: 11, color: "#4caf50", marginLeft: 4 }}>{t("llm.configured")}</span>
                )}
              </div>

              <div style={s.formGroup}>
                <label style={s.label}>{t("llm.base_url")}</label>
                <input
                  style={s.input}
                  value={currentProvider.baseURL}
                  onChange={(e) => updateProvider(activeProvider, { baseURL: e.target.value })}
                />
              </div>

              <div style={s.formGroup}>
                <label style={s.label}>{t("llm.model_field")}</label>
                <input
                  style={s.input}
                  value={currentProvider.model}
                  placeholder={t(placeholderKey)}
                  onChange={(e) => updateProvider(activeProvider, { model: e.target.value })}
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function ImageGenConfig() {
  return <MediaGenConfig kind="image" />;
}

function VideoGenConfig() {
  return <MediaGenConfig kind="video" />;
}

export default function LLMConfig() {
  const [activeTab, setActiveTab] = useState<"llm" | "image" | "video">("llm");
  const { t } = useTranslation();

  const tabs: Array<{ id: "llm" | "image" | "video"; label: string }> = [
    { id: "llm", label: t("llm.tab_llm") },
    { id: "image", label: t("llm.tab_image") },
    { id: "video", label: t("llm.tab_video") },
  ];

  return (
    <div style={s.tabContainer}>
      <div style={s.tabBar}>
        {tabs.map((tab) => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            style={{
              ...s.tabBtn,
              background: activeTab === tab.id ? "var(--accent)" : "transparent",
              color: activeTab === tab.id ? "#fff" : "var(--text-secondary)",
              borderBottom: activeTab === tab.id ? "2px solid var(--accent)" : "2px solid transparent",
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <div style={s.tabContent}>
        {activeTab === "llm" && <LLMConfigPanel />}
        {activeTab === "image" && <ImageGenConfig />}
        {activeTab === "video" && <VideoGenConfig />}
      </div>
    </div>
  );
}

const s: Record<string, React.CSSProperties> = {
  container: { display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" },
  tabContainer: {
    display: "flex", flexDirection: "column", height: "100%", overflow: "hidden",
  },
  tabBar: {
    display: "flex", gap: "0",
    borderBottom: "1px solid var(--border)",
    background: "var(--bg-sidebar)",
    flexShrink: 0,
  },
  tabBtn: {
    padding: "10px 20px",
    border: "none",
    cursor: "pointer",
    fontSize: "14px",
    fontWeight: 500,
    transition: "all 0.2s",
  },
  tabContent: {
    flex: 1, overflow: "hidden", display: "flex", flexDirection: "column",
  },
  header: {
    display: "flex", alignItems: "center", gap: "12px",
    padding: "16px 20px 12px", borderBottom: "1px solid var(--border)",
  },
  title: { margin: 0, fontSize: "18px", color: "var(--section-title-color)", fontWeight: 600, flex: 1 as const },
  saveBtn: {
    padding: "8px 18px", borderRadius: "8px", border: "none",
    background: "var(--accent)", color: "#fff", cursor: "pointer", fontWeight: "bold", fontSize: "13px",
  },
  statusBanner: {
    padding: "6px 14px", borderRadius: "6px", fontSize: "12px", fontWeight: 500,
  },
  body: { display: "flex", flex: 1, overflow: "hidden" },
  sidebar: {
    width: "260px", borderRight: "1px solid var(--border)",
    overflow: "auto", padding: "8px", flexShrink: 0,
    display: "flex", flexDirection: "column",
  },
  resizeHandle: {
    width: "4px", cursor: "col-resize", background: "transparent",
    flexShrink: 0, transition: "background 0.2s",
    userSelect: "none" as const,
    borderLeft: "1px solid var(--border)",
  },
  sidebarItem: {
    padding: "10px 12px", borderRadius: "8px", cursor: "pointer",
    border: "1px solid transparent", marginBottom: "4px",
    transition: "all 0.2s",
  },
  providerRow: {
    display: "flex", alignItems: "center", gap: "8px",
  },
  orderBadge: {
    width: "22px", height: "22px", borderRadius: "50%",
    background: "var(--accent-bg)", color: "var(--section-title-color)",
    display: "flex", alignItems: "center", justifyContent: "center",
    fontSize: "10px", fontWeight: "bold", flexShrink: 0,
    border: "1px solid var(--accent)",
  },
  providerName: {
    fontSize: "14px", fontWeight: "bold", color: "var(--text-primary)",
    display: "flex", alignItems: "center", gap: "8px",
  },
  enabledDot: {
    width: "8px", height: "8px", borderRadius: "50%", display: "inline-block",
  },
  modelPreview: { fontSize: "11px", color: "var(--text-secondary)", marginTop: "4px" },
  orderBtns: {
    display: "flex", flexDirection: "column", gap: "2px",
  },
  orderBtn: {
    padding: "0px 4px", fontSize: "8px", cursor: "pointer",
    background: "transparent", border: "1px solid var(--input-border)",
    borderRadius: "3px", color: "var(--text-secondary)", lineHeight: "14px",
  },
  deleteBtn: {
    padding: "0px 4px", fontSize: "8px", cursor: "pointer",
    background: "transparent", border: "1px solid #5a1a1a",
    borderRadius: "3px", color: "var(--error)", lineHeight: "14px",
    marginTop: "2px",
  },
  addBtnWrap: {
    marginTop: "auto", paddingTop: "8px",
    borderTop: "1px solid var(--border)",
  },
  addProviderBtn: {
    width: "100%", padding: "8px", borderRadius: "6px",
    background: "transparent", border: "1px dashed var(--accent)",
    color: "var(--accent)", cursor: "pointer", fontSize: "13px", fontWeight: "bold",
  },
  content: { flex: 1, minWidth: 0, overflow: "auto", padding: "20px" },
  form: { width: "100%", minWidth: 0 },
  formGroup: { marginBottom: "18px" },
  label: {
    display: "flex", justifyContent: "space-between", alignItems: "center",
    fontSize: "13px", fontWeight: "bold", color: "var(--text-primary)", marginBottom: "6px",
  },
  input: {
    width: "400px", padding: "8px 12px", borderRadius: "6px",
    border: "1px solid var(--input-border)", background: "var(--bg-sidebar)",
    color: "var(--text-primary)", fontSize: "14px",
    boxSizing: "border-box" as const,
  },
  orderDisplay: {
    display: "flex", alignItems: "center", gap: "10px",
  },
  orderNum: {
    fontSize: "20px", fontWeight: "bold", color: "var(--accent)",
    background: "var(--accent-bg)", padding: "4px 12px", borderRadius: "6px",
    border: "1px solid var(--accent)",
  },
  orderHint: {
    fontSize: "12px", color: "var(--text-secondary)",
  },
  slider: { width: "100%", accentColor: "var(--accent)" },
  divider: { height: "1px", background: "var(--border)", margin: "20px 0" },
  toggle: { display: "inline-flex", cursor: "pointer" },
  checkbox: { display: "none" },
  toggleTrack: {
    width: "40px", height: "20px", borderRadius: "10px",
    display: "inline-flex", alignItems: "center", transition: "background 0.2s",
  },
  toggleThumb: {
    width: "16px", height: "16px", borderRadius: "50%", background: "#fff",
    transition: "margin-left 0.2s",
  },
  addModelBtn: {
    padding: "2px 8px", borderRadius: "4px", border: "1px solid var(--accent)",
    background: "transparent", color: "var(--accent)", cursor: "pointer", fontSize: "11px",
  },
  modelListContainer: {
    display: "flex", flexDirection: "column", gap: "6px",
    marginTop: "4px",
  },
  modelRow: {
    display: "flex", alignItems: "center", gap: "6px",
  },
  modelPriorityBadge: {
    width: "28px", height: "28px", borderRadius: "6px",
    background: "var(--accent-bg)", color: "var(--accent)",
    display: "flex", alignItems: "center", justifyContent: "center",
    fontSize: "11px", fontWeight: "bold", flexShrink: 0,
    border: "1px solid var(--accent)",
  },
  modelActionBtns: {
    display: "flex", flexDirection: "column", gap: "2px",
  },
  modelMeta: {
    fontSize: "10px",
    color: "var(--text-muted)",
    whiteSpace: "nowrap" as const,
    maxWidth: "140px",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  modelPriceInput: {
    width: "82px", flexShrink: 0, padding: "4px 6px", fontSize: "11px",
    background: "var(--input-bg)", border: "1px solid var(--input-border)",
    borderRadius: "4px", color: "var(--text-primary)", outline: "none",
  },
  modelPriceHint: {
    marginTop: "6px", fontSize: "11px", color: "var(--text-muted)",
  },
  modelActionBtn: {
    padding: "0px 6px", fontSize: "10px", cursor: "pointer",
    background: "transparent", border: "1px solid var(--input-border)",
    borderRadius: "3px", color: "var(--text-secondary)", lineHeight: "16px",
  },
  modelDeleteBtn: {
    padding: "0px 6px", fontSize: "10px", cursor: "pointer",
    background: "transparent", border: "1px solid #5a1a1a",
    borderRadius: "3px", color: "var(--error)", lineHeight: "16px",
  },
  modelEmptyHint: {
    padding: "10px 12px", color: "var(--text-muted)", fontSize: "12px",
    fontStyle: "italic", textAlign: "center" as const,
    border: "1px dashed var(--border)", borderRadius: "6px",
  },
  modelPriorityHint: {
    marginTop: "8px", padding: "8px 12px",
    background: "var(--accent-bg)", borderRadius: "6px",
    fontSize: "11px", color: "var(--text-secondary)",
    border: "1px solid var(--accent)",
    lineHeight: "1.5",
  },
};