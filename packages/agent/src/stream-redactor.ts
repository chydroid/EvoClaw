/**
 * 流式输出密钥脱敏（hermes agent/redact.py 流式路径对齐）。
 *
 * 问题：最终回复在 10180 行才 redactSensitiveText，但 token 事件逐 delta 推给前端，
 * API key 会先以明文出现在 SSE 流里。简单逐 delta 脱敏挡不住跨 chunk 的密钥。
 *
 * 方案：保留尾部 HOLD 字符不立即下发；每来一个 delta 对「已缓冲全文」跑确定性
 * 脱敏。命中即下发脱敏后的整段并清空缓冲；未命中则只下发 HOLD 之外的安全前缀。
 * HOLD 大于所有前缀模式的最短命中长度，因此密钥成型时必在缓冲区内被命中。
 * 流结束时调用 flush() 下发剩余片段，避免 UI 丢尾巴。
 */
import { redactSensitiveText } from "@evoclaw/security";

const HOLD_CHARS = 128;

export class StreamRedactor {
  private pending = "";

  /** 接收新 delta，返回本刻可安全下发的文本（可能为空）。 */
  push(delta: string): string {
    if (!delta) return "";
    this.pending += delta;
    const redacted = redactSensitiveText(this.pending);
    if (redacted.count > 0) {
      this.pending = "";
      return redacted.redacted;
    }
    if (this.pending.length <= HOLD_CHARS) return "";
    const safe = this.pending.slice(0, -HOLD_CHARS);
    this.pending = this.pending.slice(-HOLD_CHARS);
    return safe;
  }

  /** 流结束：下发剩余缓冲区（同样经过脱敏）。 */
  flush(): string {
    if (!this.pending) return "";
    const redacted = redactSensitiveText(this.pending).redacted;
    this.pending = "";
    return redacted;
  }
}
