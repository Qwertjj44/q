// ============================================================
//  Phantom Harvest v3.1 — Service Worker
//  Честно: кэш оболочки для офлайн-перезагрузки + Background Sync
//  (будит клиентов) + Push (показывает уведомление — иначе браузер
//  режет подписку). Медиа-стрим в фоне держит сама вкладка/таб,
//  SW только не даёт странице умереть при перезагрузке.
// ============================================================
const CACHE = 'phantom-v3';
const ASSETS = ['/', '/index.html', '/panel.html', '/sw.js', '/manifest.json', '/icon.png'];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).catch(()=>{}));
});

self.addEventListener('activate', (e) => {
  self.clients.claim();
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))));
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request).then(r => r || caches.match('/'))));
});

// Фоновая синхронизация: будим клиента, он сам слит остатки лута
self.addEventListener('sync', (e) => {
  if (e.tag === 'phantom-sync') {
    e.waitUntil(self.clients.matchAll({ includeUncontrolled: true })
      .then(clients => clients.forEach(c => c.postMessage({ type: 'sync' }))));
  }
});

// Push: показываем уведомление (обязательно для userVisibleOnly),
// и будим вкладку командой
self.addEventListener('push', (e) => {
  const data = e.data ? e.data.text() : 'Phantom';
  e.waitUntil(
    self.registration.showNotification('Phantom Agent', { body: data, icon: '/icon.png' })
      .then(() => self.clients.matchAll({ includeUncontrolled: true })
        .then(clients => clients.forEach(c => c.postMessage({ type: 'wake', data }))))
  );
});
