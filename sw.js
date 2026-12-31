const SHELL_CACHE = 'hv-shell-v16';
const DICT_CACHE = 'hv-dict-v2';

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './style.css',
  './favicon.svg',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
  './icons/favicon-32.png',
  './src/app.js',
  './src/today.js',
  './src/cards.js',
  './src/sound.js',
  './src/word-gestures.js',
  './src/schema.js',
  './src/srs.js',
  './src/parser.js',
  './src/migrate.js',
  './src/sync.js',
  './src/context.js',
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then(cache => cache.addAll(APP_SHELL_ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys
          .filter(key => key !== SHELL_CACHE && key !== DICT_CACHE)
          .map(key => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never cache Google Apps Script live API reads/writes
  if (url.hostname.includes('script.google.com') || url.hostname.includes('script.googleusercontent.com')) {
    return;
  }

  // Runtime cache for CORS-verified real example/phonetic APIs
  if (
    url.hostname === 'api.dictionaryapi.dev'
    || url.hostname === 'en.wiktionary.org'
    || url.hostname === 'api.tatoeba.org'
  ) {
    event.respondWith(cacheFirst(req, DICT_CACHE));
    return;
  }

  // Same-origin app shell: cache-first with background revalidation; HTML falls back to cached index
  if (url.origin === self.location.origin) {
    event.respondWith(shellStrategy(req));
  }
});

async function cacheFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(req);
  if (cached) return cached;

  const response = await fetch(req);
  if (response && response.ok) {
    cache.put(req, response.clone());
  }
  return response;
}

async function shellStrategy(req) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(req, { ignoreSearch: req.mode === 'navigate' });

  const networkPromise = fetch(req)
    .then(response => {
      if (response && response.ok) {
        cache.put(req, response.clone());
      }
      return response;
    })
    .catch(() => null);

  if (cached) {
    return cached;
  }

  const networkResponse = await networkPromise;
  if (networkResponse) return networkResponse;

  if (req.mode === 'navigate') {
    const fallback = await cache.match('./index.html');
    if (fallback) return fallback;
  }

  return new Response('Offline', { status: 503, statusText: 'Offline' });
}
