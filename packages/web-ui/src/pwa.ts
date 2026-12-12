/** PWA 生命周期：注册 Service Worker + 离线状态跟踪。零依赖，失败静默降级。 */

type Listener = (online: boolean) => void;

const listeners = new Set<Listener>();
let started = false;

export function isOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

export function onConnectivityChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function broadcast(): void {
  const online = !isOffline();
  for (const listener of listeners) {
    try { listener(online); } catch { /* 单个订阅者异常不影响其他 */ }
  }
}

/** 在应用入口调用；非安全上下文或不支持 SW 时静默跳过。 */
export function registerServiceWorker(): void {
  if (typeof window === "undefined" || started) return;
  started = true;

  window.addEventListener("online", broadcast);
  window.addEventListener("offline", broadcast);

  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  // 本地回环（localhost / 127.0.0.1）与 HTTPS 都属于安全上下文；
  // 局域网 HTTP 访问时浏览器会拒绝注册，此时应用仍是普通网页，功能不受影响。
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => { /* 注册失败不影响主应用 */ });
  });
}
