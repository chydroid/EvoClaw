/** TUI 模型管理：对照 hermes /model 真正切换模型（而非只记录本地）。 */
import { apiRequest } from "./api";

export interface ModelInfo {
  id: string;
  name?: string;
  provider?: string;
  model?: string;
  status?: string;
}

export async function listModels(token?: string): Promise<ModelInfo[]> {
  const r = await apiRequest<{ models?: ModelInfo[] }>("GET", "/api/models", undefined, { token });
  return r.data?.models ?? [];
}

export async function currentModel(token?: string): Promise<ModelInfo | null> {
  try {
    const r = await apiRequest<{ model?: ModelInfo }>("GET", "/api/models/current", undefined, { token });
    return r.data?.model ?? null;
  } catch {
    return null;
  }
}

export async function switchModel(modelId: string, token?: string): Promise<{ previous?: string; current: string }> {
  const r = await apiRequest<{ previous?: string; current?: string }>(
    "POST", "/api/models/switch", { modelId }, { token },
  );
  return { previous: r.data?.previous, current: r.data?.current ?? modelId };
}
