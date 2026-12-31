/* Service worker for offline PWA support.
 * Caches the app shell and versioned Firebase CDN scripts so the planner opens
 * immediately even without internet. Live Firestore/Auth traffic bypasses cache. */
const CACHE = 'ambitious-planner-2027-v4';
const SHELL = [
  './',
  './index.html',
  './manifest.json',
  './icon.svg',
  './cloud-sync.css',
  './photos.css',
  './hypothetical.css',
  './firebase-config.js',
  './cloud-sync.js',
  './photos.js',
  './hypothetical.js',
  './greeting.js',
  './questions.txt'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never cache live Firebase API, Auth, or Firestore traffic
  if (
    url.hostname.endsWith('googleapis.com') ||
    url.hostname.endsWith('firebaseio.com') ||
    url.hostname.endsWith('firebaseapp.com') ||
    url.hostname.endsWith('google.com')
  ) {
    return;
  }

  // Cache-first for versioned Firebase SDK modules on gstatic
  if (url.hostname === 'www.gstatic.com' && url.pathname.startsWith('/firebasejs/')) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(req, copy));
          }
          return res;
        });
      })
    );
    return;
  }

  // App shell: network-first for index.html / config / scripts so updates land cleanly,
  // falling back to cache instantly when offline.
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req).then((cached) => cached || (req.mode === 'navigate' ? caches.match('./index.html') : undefined)))
    );
  }
});
