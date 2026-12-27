/**
 * MCP「已发出但没收到回执」判定（hermes 对齐 R43，`tools/mcp/lost_reply.py` 同族）。
 *
 * 背景缺陷：写工具（发消息 / 下单 / 删记录）的 `tools/call` 超时、连接中断或
 * 撞上 5xx 时，旧实现原样抛出裸错误 → 工具结果只剩「失败」→ 模型下一步重发
 * 同一个调用 → **副作用翻倍**。hermes 62cfec4e759 / 03d80a941db 的判据：
 * 「请求已发出、回执没回来」不是失败，而是**结果未知**，必须如实告诉模型
 * `outcome_uncertain`（可能已生效），让它先取证再决定，而不是盲目重试。
 *
 * 与 EvoClaw 既有分类器的分工：
 *   - `isMcpConnectionLostError` / `isMcpSessionExpiredError`：可重连恢复
 *     （只读工具会原地重放一次；写工具 at-most-once 原样抛出）。
 *   - 本模块：写工具走完重连门仍失败时，判断**这一次**是不是「已发出、
 *     未回执」。是 → 上层改写为 `outcome_uncertain`。
 *
 * 判定只看「有没有答案」，不看工具语义：
 *   - 4xx（Streamable HTTP 状态码 / 任何节点）：服务端明确拒绝（未执行），
 *     一律**不是** lost reply；
 *   - 超时（我方 AbortController）：请求已发出、等不到答案 → lost；
 *   - 5xx（Streamable HTTP 状态码 / SDK InternalError +「server returned an
 *     error response」）：网关/反代可能在上游执行后返回 → lost；
 *   - SDK 自己写的错误码：ConnectionClosed（连接关闭，回执可能随连接丢失）、
 *     RequestTimeout（SDK 侧超时）、ParseError（回执损坏，请求已送达）→ lost；
 *   - 其余（含 handler 自己写的 JSON-RPC error）都是服务端的**答案**，不算 lost。
 */

/** SDK 自己写的错误码（`@modelcontextprotocol/sdk` ErrorCode 子集）。 */
const CONNECTION_CLOSED = -32000;
const REQUEST_TIMEOUT = -32001;
const INTERNAL_ERROR = -32603;
const PARSE_ERROR = -32700;

/** 从 Error / McpError / 嵌套 cause 里取 code + message（有界遍历，防环）。 */
function collectErrorNodes(err: unknown): Array<{ code: number | undefined; message: string }> {
  const out: Array<{ code: number | undefined; message: string }> = [];
  const seen = new Set<unknown>();
  const stack: unknown[] = [err];
  while (stack.length > 0 && out.length < 8) {
    const cur = stack.pop();
    if (cur === null || cur === undefined || seen.has(cur)) continue;
    seen.add(cur);
    if (cur instanceof Error) {
      const rec = cur as Error & { code?: unknown; cause?: unknown; error?: unknown };
      out.push({
        code: typeof rec.code === "number" ? rec.code : undefined,
        message: `${rec.name}: ${rec.message}`,
      });
      // DOMException 的 AbortError 名字即判据
      if (rec.name === "AbortError") out.push({ code: undefined, message: "abort" });
      stack.push(rec.cause);
      // McpError 有时把 JSON-RPC error 塞在 .error
      if (rec.error && typeof rec.error === "object") {
        const inner = rec.error as { code?: unknown; message?: unknown };
        if (typeof inner.code === "number" || typeof inner.message === "string") {
          out.push({
            code: typeof inner.code === "number" ? inner.code : undefined,
            message: typeof inner.message === "string" ? inner.message : "",
          });
        }
      }
    } else if (typeof cur === "object") {
      const rec = cur as { code?: unknown; message?: unknown; error?: unknown; cause?: unknown };
      if (typeof rec.code === "number" || typeof rec.message === "string") {
        out.push({
          code: typeof rec.code === "number" ? rec.code : undefined,
          message: typeof rec.message === "string" ? rec.message : "",
        });
      }
      stack.push(rec.cause);
      if (rec.error && typeof rec.error === "object") stack.push(rec.error);
    } else {
      out.push({ code: undefined, message: String(cur) });
    }
  }
  return out;
}

/**
 * 判断一次写工具调用是否「已发出、回执丢失」（结果未知）。
 *
 * @param err 调用抛出的错误（AbortError / McpError / StreamableHTTPError / 普通 Error 均可）
 * @param signalAborted 本次调用是否由我方 AbortController 超时触发（30s 上限）：
 *   超时只说明「没等到答案」，请求本身已经发出。
 * @param sent 本次调用是否真的把 `tools/call` 发了出去。排队等待许可/重连时
 *   超时或连接中断，请求根本没离开进程 → 不是 lost reply（hermes 03d80a941db
 *   ``request["sent"]`` 同族）；默认 true 兼容既有调用方。
 */
export function isMcpLostReply(err: unknown, signalAborted: boolean, sent = true): boolean {
  if (!sent) return false;
  const nodes = collectErrorNodes(err);
  // Streamable HTTP transport 把 HTTP 状态码塞进 `.code`：
  //   4xx = 服务端明确拒绝（未执行）——这是**答案**，不算 lost（先于 abort 判定：
  //   收到了 4xx 就说明回执其实到了，不是「没等到答案」）；
  //   5xx = 可能在上游执行后由网关/反代返回——算 lost。
  if (nodes.some((n) => n.code !== undefined && n.code >= 400 && n.code < 500)) return false;
  if (signalAborted) return true;
  for (const node of nodes) {
    if (node.code === REQUEST_TIMEOUT) return true;
    if (node.code === CONNECTION_CLOSED) return true;
    if (node.code === PARSE_ERROR) return true;
    if (node.code === INTERNAL_ERROR) {
      // SDK 在 5xx 时抛 "server returned an error response"——上游可能已执行。
      if (node.message.toLowerCase().includes("server returned an error response")) return true;
      continue;
    }
    if (node.code !== undefined && node.code >= 500 && node.code < 600) return true;
    if (node.code !== undefined) continue; // handler 自写的 JSON-RPC error 是答案
    // 无 code 的普通 Error：仅当它明确表示连接被切断 / 没等到答案
    // （SDK / transport 自己的措辞：Connection closed / is not connected /
    //  socket hang up / ECONNRESET / EPIPE / timeout）。
    const msg = node.message.toLowerCase();
    if (msg.includes("connection closed") || msg.includes("sse stream ")) return true;
    if (msg.includes("is not connected")) return true;
    if (msg.includes("timed out") || msg.includes("timeout")) return true;
    if (msg.includes("socket hang up") || msg.includes("econnreset") || msg.includes("epipe")) return true;
  }
  return false;
}

/** 把一次 lost reply 渲染成给模型的工具结果（JSON 字符串，含 outcome_uncertain）。 */
export function formatLostReply(serverName: string, toolName: string, why: string): string {
  return JSON.stringify({
    outcome_uncertain: true,
    error:
      `This write-capable call to MCP server '${serverName}' tool '${toolName}' was sent, but its reply was lost (${why}). ` +
      `The outcome is UNKNOWN: the operation may already have taken effect. ` +
      `EvoClaw did NOT send it again, to avoid doing it twice. ` +
      `Check whether it took effect (e.g. with a read-only tool) before calling it again.`,
  });
}
