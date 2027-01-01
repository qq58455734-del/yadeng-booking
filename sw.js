// 雅登店家管理 Service Worker：收推播、顯示通知、主畫面圖示紅圈數字（徽章）
// update43：HTML network-first（no-store），主畫面 App 不卡舊版；推播/徽章邏輯不變。
const SW_VERSION = 'update43';
const BADGE_CACHE = 'yadeng-badge-count';

async function getBadgeCount() {
  try {
    const cache = await caches.open(BADGE_CACHE);
    const res = await cache.match('/badge-count');
    if (!res) return 0;
    return Number(await res.text()) || 0;
  } catch (e) { return 0; }
}
async function setBadgeCount(n) {
  try {
    const cache = await caches.open(BADGE_CACHE);
    await cache.put('/badge-count', new Response(String(n)));
  } catch (e) { /* 存不起來就只靠系統徽章 */ }
  try {
    if (n > 0 && navigator.setAppBadge) await navigator.setAppBadge(n);
    else if (navigator.clearAppBadge) await navigator.clearAppBadge();
  } catch (e) { /* 不支援徽章的裝置安靜跳過 */ }
}

self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()); });


// 頁面（HTML）永遠先抓網路最新版，繞過 iPhone 主畫面 App 的舊頁面快取；
// API 與其他請求不攔截。抓不到網路時退回一般 fetch（瀏覽器快取）。
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const isPage = req.mode === 'navigate' || url.pathname === '/' ||
    url.pathname.endsWith('.html') || url.pathname === '/admin';
  if (!isPage) return;
  event.respondWith((async () => {
    try {
      return await fetch(req, { cache: 'no-store' });
    } catch (e) {
      return fetch(req);
    }
  })());
});

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = {}; }
  const title = data.title || '雅登：新預約';
  const isReminder = String(data.tag || '').startsWith('remind-');
  event.waitUntil((async () => {
    // 客人預約提醒不加店家管理紅圈；只有新預約/取消才加
    if (!isReminder) {
      const count = (await getBadgeCount()) + 1;
      await setBadgeCount(count);
    }
    await self.registration.showNotification(title, {
      body: data.body || '有新的預約，請打開店家管理查看',
      icon: '/icon.png',
      badge: '/icon.png',
      tag: data.tag || 'yadeng-booking',
      data: { url: data.url || '/admin.html' },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/admin.html';
  event.waitUntil((async () => {
    await setBadgeCount(0);
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      const wantAdmin = url.includes('/admin');
      if ((wantAdmin ? client.url.includes('/admin') : !client.url.includes('/admin')) && 'focus' in client) {
        await client.focus();
        client.postMessage({ type: 'yadeng-clear-badge' });
        return;
      }
    }
    await self.clients.openWindow(url);
  })());
});

// 點開鈴鐺看通知（或關閉推播）時通知這裡：紅圈歸零；單純打開App不清
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'yadeng-clear-badge') {
    event.waitUntil(setBadgeCount(0));
  }
});
