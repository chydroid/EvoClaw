/**
 * CLI → Gateway SSE 客户端（Node http.request，零新增依赖）。
 *
 * 帧解析按 \n\n 边界缓冲，不逐行切：Gateway 的 `event: x\ndata: {...}\n\n`
 * 可能被 TCP 分片切断，逐行解析会在分片边界丢失 event 名（web-ui 曾踩此坑）。
 */
import * as http from "http";
import { getWebUiToken, getPort, LLM_REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS } from "./api";

export interface SseFrame { event: string; data: string }

/** 从缓冲区取出所有完整帧（空行分隔），返回剩余未解析部分。 */
export function parseSseBuffer(buffer: string): { frames: SseFrame[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const frames: SseFrame[] = [];
  let rest = normalized;
  let sep: number;
  while ((sep = rest.indexOf("\n\n")) >= 0) {
    const raw = rest.slice(0, sep);
    rest = rest.slice(sep + 2);
    let event = "message";
    const dataLines: string[] = [];
    for (const line of raw.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length > 0) frames.push({ event, data: dataLines.join("\n") });
  }
  return { frames, rest };
}

export type SseEndReason = "end" | "error" | "aborted";

export interface SseStreamOptions {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  token?: string;
  port?: number;
}

export interface SseStream {
  readonly status: Promise<number>;
  readonly completed: Promise<SseEndReason>;
  abort(): void;
}

/** 打开 SSE 流；status 在响应头到达时 resolve，completed 在结束时 resolve。 */
export function openSseStream(opts: SseStreamOptions, onFrame: (frame: SseFrame) => void): SseStream {
  const url = new URL(opts.url, `http://localhost:${opts.port ?? getPort()}`);
  const token = (opts.token?.trim() || getWebUiToken() || "").trim();
  const headers: Record<string, string> = {
    Accept: "text/event-stream",
    ...opts.headers,
  };
  if (token) headers.Cookie = `web_ui_token=${encodeURIComponent(token)}`;

  let resolveStatus!: (status: number) => void;
  let resolveCompleted!: (reason: SseEndReason) => void;
  const status = new Promise<number>((r) => { resolveStatus = r; });
  const completed = new Promise<SseEndReason>((r) => { resolveCompleted = r; });

  let req: http.ClientRequest | undefined;
  let done = false;
  // ★ 2026-12-24 审计修复（P1-6）：连接建立前就失败（拒绝连接/DNS 错误/超时）
  //   时，响应回调从不触发，status Promise 永不 settle，streamChat 里
  //   `await stream.status` 永久挂起、调用方 Promise 也不返回。此处统一收口：
  //   任何失败路径都把 status resolve 为 0（恰好一次），配合 completed=error。
  let statusDone = false;
  const settleStatus = (code: number): void => {
    if (statusDone) return;
    statusDone = true;
    resolveStatus(code);
  };
  const finish = (reason: SseEndReason): void => {
    settleStatus(0);
    if (done) return;
    done = true;
    resolveCompleted(reason);
  };

  req = http.request(url.toString(), {
    method: opts.method ?? "POST",
    headers,
    timeout: opts.timeoutMs ?? LLM_REQUEST_TIMEOUT_MS,
  }, (res) => {
    settleStatus(res.statusCode || 0);
    if ((res.statusCode || 0) >= 400) {
      // 错误响应是 JSON 而非 SSE：读出内容后由调用方按 status 处理
      let errBody = "";
      res.setEncoding("utf-8");
      res.on("data", (chunk: string) => { errBody += chunk; });
      res.on("end", () => { onFrame({ event: "http_error", data: errBody }); finish("end"); });
      return;
    }
    res.setEncoding("utf-8");
    let buffer = "";
    res.on("data", (chunk: string) => {
      buffer += chunk;
      const { frames, rest } = parseSseBuffer(buffer);
      buffer = rest;
      for (const frame of frames) onFrame(frame);
    });
    res.on("end", () => {
      const { frames } = parseSseBuffer(buffer);
      for (const frame of frames) onFrame(frame);
      finish("end");
    });
    res.on("error", () => finish("error"));
  });
  req.on("timeout", () => { req?.destroy(); finish("error"); });
  req.on("error", () => finish("error"));
  if (opts.body) req.write(opts.body);
  req.end();

  return {
    status,
    completed,
    abort: () => { req?.destroy(); finish("aborted"); },
  };
}

/** 默认请求超时（供非推理类 SSE 调用方参考）。 */
export { DEFAULT_REQUEST_TIMEOUT_MS };
