// 话里有事 · 轻量 PWA Service Worker（零依赖 · 严格跳过 /api/ 与 SSE 流）
const CACHE_NAME = 'hualiyoushi-shell-v2';
const SHELL_ASSETS = ['/', '/index.html', '/styles.css', '/bg-shader.js', '/manifest.json', '/icons/icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // 严格放行跨域请求与所有 /api/ 路由，绝不拦截 SSE 流式响应与工作空间同步
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  // 网络优先：有网永远拿最新代码，断网时回退静态壳缓存
  event.respondWith(
    fetch(req)
      .then((resp) => {
        if (resp && resp.status === 200 && resp.type === 'basic') {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return resp;
      })
      .catch(() => caches.match(req))
  );
});
