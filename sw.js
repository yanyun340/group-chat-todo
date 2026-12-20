// 话里有事 · 轻量 PWA Service Worker（零依赖 · 严格跳过 /api/ 与 SSE 流）
const CACHE_NAME = 'hualiyoushi-shell-v28';
const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/styles.css',
  '/bg-shader.js',
  '/manifest.json',
  '/sample-chat.txt',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/src/ai/client.js',
  '/src/main.js',
  '/src/rules/changes.js',
  '/src/rules/constants.js',
  '/src/rules/dates.js',
  '/src/rules/demo-pack.js',
  '/src/rules/evidence.js',
  '/src/rules/extractor.js',
  '/src/rules/lifecycle.js',
  '/src/rules/normalizer.js',
  '/src/rules/prompts.js',
  '/src/store/state.js',
  '/src/ui/assistant.js',
  '/src/ui/calendar.js',
  '/src/ui/changes.js',
  '/src/ui/detail.js',
  '/src/ui/eval.js',
  '/src/ui/floating.js',
  '/src/ui/groups.js',
  '/src/ui/ingest.js',
  '/src/ui/list.js',
  '/src/ui/pipeline.js',
  '/src/ui/theme.js',
  '/src/ui/voice.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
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

  // 网络优先：有网永远拿最新代码，断网时回退静态壳缓存（支持 /?source=pwa 等带参导航）
  event.respondWith(
    fetch(req)
      .then((resp) => {
        if (resp && resp.status === 200 && resp.type === 'basic') {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return resp;
      })
      .catch(async () => {
        const exact = await caches.match(req);
        if (exact) return exact;
        if (req.mode === 'navigate') {
          return (await caches.match(req, { ignoreSearch: true }))
            || (await caches.match('/index.html'))
            || new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
        }
        return (await caches.match(req, { ignoreSearch: true }))
          || new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      })
  );
});
