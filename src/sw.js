/* Mail Forge Service Worker — Offline App Shell, Instant Updates, Background Sync & Notifications */
const CACHE_NAME = 'mail-forge-shell-v1';

const SCOPE_URL = self.registration.scope;
const SHELL_ASSETS = [
  SCOPE_URL,
  new URL('index.html', SCOPE_URL).href,
  new URL('manifest.webmanifest', SCOPE_URL).href,
  new URL('favicon.svg', SCOPE_URL).href,
  new URL('favicon.ico', SCOPE_URL).href,
  new URL('assets/email-forge-icon.png', SCOPE_URL).href,
  new URL('assets/icons/icon-192.png', SCOPE_URL).href,
  new URL('assets/icons/icon-512.png', SCOPE_URL).href,
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(
        SHELL_ASSETS.map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => undefined)
        )
      )
    )
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('mail-forge-') && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never intercept Google APIs, OAuth endpoints, or cross-origin email images
  if (
    url.origin !== self.location.origin ||
    url.hostname.includes('googleapis.com') ||
    url.hostname.includes('accounts.google.com')
  ) {
    return;
  }

  // Never serve cached responses for OAuth authorization code callbacks
  if (url.searchParams.has('code')) {
    return;
  }

  // Navigation requests: network-first so fresh deployments load immediately,
  // with offline fallback to cached app shell (index.html).
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(new URL('index.html', SCOPE_URL).href, clone);
            });
          }
          return res;
        })
        .catch(() =>
          caches
            .match(new URL('index.html', SCOPE_URL).href)
            .then((cached) => cached || caches.match(SCOPE_URL))
        )
    );
    return;
  }

  // Static app bundles, icons, manifest: stale-while-revalidate for instant offline startup
  event.respondWith(
    caches.match(req).then((cached) => {
      const networkFetch = fetch(req)
        .then((res) => {
          if (res && res.ok && res.type === 'basic') {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
          }
          return res;
        })
        .catch(() => cached);

      return cached || networkFetch;
    })
  );
});

// Background Sync: notify open Mail Forge clients to flush queued offline mutations
self.addEventListener('sync', (event) => {
  if (event.tag === 'mail-forge-offline-queue') {
    event.waitUntil(notifyClients({ type: 'FLUSH_OFFLINE_QUEUE' }));
  }
});

// Periodic Background Sync: nudge open clients to refresh unread inbox emails
self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'mail-forge-sync') {
    event.waitUntil(notifyClients({ type: 'PERIODIC_SYNC' }));
  }
});

// Clicking a desktop notification focuses Mail Forge and jumps to the target category
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const categoryId = data.categoryId || 'all';
  const targetUrl = new URL(`?category=${encodeURIComponent(categoryId)}`, SCOPE_URL).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.startsWith(SCOPE_URL) && 'focus' in client) {
          client.postMessage({ type: 'NAVIGATE_CATEGORY', categoryId });
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});

async function notifyClients(payload) {
  const clients = await self.clients.matchAll({
    type: 'window',
    includeUncontrolled: true,
  });
  for (const client of clients) {
    client.postMessage(payload);
  }
}
