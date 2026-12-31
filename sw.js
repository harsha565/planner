/* Service worker for offline PWA support.
 * Caches the app shell and versioned Firebase CDN scripts so the planner opens
 * immediately even without internet. Live Firestore/Auth traffic bypasses cache. */
const CACHE = 'ambitious-planner-2027-v6';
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
const FIREBASE_SDK = [
  'https://www.gstatic.com/firebasejs/11.1.0/firebase-app.js',
  'https://www.gstatic.com/firebasejs/11.1.0/firebase-auth.js',
  'https://www.gstatic.com/firebasejs/11.1.0/firebase-firestore.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => Promise.all([
        cache.addAll(SHELL),
        Promise.allSettled(FIREBASE_SDK.map((u) => cache.add(u)))
      ]))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function fetchWithTimeout(req, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('network-timeout')), ms);
    fetch(req).then(
      (res) => { clearTimeout(timer); resolve(res); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}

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

  // App shell: network-first with a 2.5s timeout so flaky/offline mobile opens
  // immediately from cache, while still updating cache whenever online.
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const net = (cached ? fetchWithTimeout(req, 2500) : fetch(req))
          .then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(CACHE).then((cache) => cache.put(req, copy));
            }
            return res;
          });
        return net.catch(() => cached || (req.mode === 'navigate' ? caches.match('./index.html') : undefined));
      })
    );
  }
});

// Background Sync: notify open/backgrounded app clients to flush offline outbox when connectivity returns
self.addEventListener('sync', (event) => {
  if (event.tag === 'planner-sync') {
    event.waitUntil(
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
        clients.forEach((c) => c.postMessage({ type: 'BACKGROUND_SYNC' }));
      })
    );
  }
});
