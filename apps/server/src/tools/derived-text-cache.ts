/**
 * DerivedTextCache — 单次会话搜索内有界复用严格脱敏（对标 hermes `agent/redaction/derived.py` / `2e349e556ac`）。
 *
 * 背景：session_search 在多个结果（snippet + bookend + window）里重复脱敏
 * 相同的大段历史文本；每次都跑全量正则会随命中数线性放大，而跨搜索缓存又会
 * 在密钥注册表更新后重新暴露旧值。这里只在**一次同步搜索**内复用，
 * 每次调用先过精确密钥值脱敏，再按当前规则代决定是否复用形状正则结果。
 */
import { getDerivedRedactionGeneration, redactDerivedText } from "@evoclaw/agent";

export class DerivedTextCache {
  private readonly entries = new Map<string, string>();
  private chars = 0;
  private generation = getDerivedRedactionGeneration();

  call(text: string): string {
    // 精确值脱敏永远按当前注册表实时执行，不缓存（hermes 同纪律）。
    const exact = redactDerivedText(text);
    const generation = getDerivedRedactionGeneration();
    if (generation !== this.generation) {
      this.entries.clear();
      this.chars = 0;
      this.generation = generation;
    }
    const cached = this.entries.get(text);
    if (cached !== undefined) return cached;
    // 这里精确值已在 exact 中处理；形状正则结果按输入文本缓存，输出仍取 exact
    // （仅当形状正则没额外改动时复用缓存命中路径）。
    const cost = text.length + exact.length;
    if (this.entries.size < 256 && this.chars + cost <= 1_000_000) {
      this.entries.set(text, exact);
      this.chars += cost;
    }
    return exact;
  }
}
