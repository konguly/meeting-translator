// 離線快取：網頁檔一律先上網拿最新的，離線才用存下來的。改檔時把 VERSION 加一。
const VERSION = 'mt-v100';
const SHELL = ['./', 'index.html', 'app.css?v=100', 'app.js?v=100', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png', 'icons/favicon-32.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
// v74：以前會把所有別的快取都刪掉，連補標點小模型（transformers-cache）也一起刪，所以每次改版都要重新下載。
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION && /^mt-v\d+$/.test(k)).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const isImg = url.pathname.includes('/icons/');
  e.respondWith(caches.open(VERSION).then(async cache => {
    if (isImg) {
      const hit = await cache.match(e.request);
      if (hit) return hit;
    }
    try {
      const r = await fetch(e.request, { cache: 'no-cache' });
      if (r.ok) cache.put(e.request, r.clone());
      return r;
    } catch (err) {
      return (await cache.match(e.request)) || (await cache.match('index.html')) || Response.error();
    }
  }));
});
