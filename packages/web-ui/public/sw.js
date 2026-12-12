/**
 * EvoClaw PWA Service Worker（手写，零依赖，原生 JS）。
 *
 * 设计取舍：
 * - 只预缓存 app shell 关键静态资源；不缓存任何 /api/ 响应（会话、密钥、
 *   token 用量都是活状态，缓存只会制造陈旧数据和安全问题）。
 * - 导航请求走 network-first：在线时永远拿最新 index.html；离线时回退到
 *   预缓存的 shell，让 UI 至少能加载，而不是浏览器错误页。
 * - 静态资源走 cache-first：文件名带 hash，内容永不原地变化。
 * - 版本化缓存名 + activate 阶段清理旧缓存，避免改版后卡在旧 shell。
 */

const CACHE_VERSION = "evoclaw-shell-v1";
const SHELL_ASSETS = ["/", "/index.html", "/manifest.webmanifest", "/favicon.ico"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key.startsWith("evoclaw-shell-") && key !== CACHE_VERSION)
          .map((key) => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // API 一律不缓存：活状态 + token 鉴权，交给应用层处理失败提示。
  if (url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            void caches.open(CACHE_VERSION).then((cache) => cache.put("/index.html", copy));
          }
          return response;
        })
        .catch(async () => (await caches.match("/index.html")) || Response.error()),
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => cached || fetch(request).then((response) => {
      if (response.ok && response.type === "basic") {
        const copy = response.clone();
        void caches.open(CACHE_VERSION).then((cache) => cache.put(request, copy));
      }
      return response;
    })),
  );
});
