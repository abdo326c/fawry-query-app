const CACHE_NAME = 'fawry-app-cache-v92';
const urlsToCache = [
  './',
  './index.html',
  './styles.css?v=3.1.0',
  './vendor/lucide.min.js',
  './vendor/tom-select.complete.min.js',
  './vendor/tom-select.css',
  './vendor/flatpickr.min.js',
  './vendor/flatpickr.min.css',
  './vendor/flatpickr-dark.css',
  './vendor/flatpickr-light.css',
  './app.js?v=2.7.6',
  './app-utils.js',
  './motion-engine.js',
  './dashboard.js',
  './dashboard-pivot.js',
  './notifications-ui.js',
  './import-gaps-ui.js',
  './month-strip.js',
  './auto-matcher.js',
  './automatcher.worker.js',
  './erp-export.js',
  './admin-audit.js',
  './foreign-ui.js',
  './foreign-import-ui.js',
  './bm-import-plan.js',
  './bm-suggestions.js',
  './error-reports.js',
  './error-scrub.js',
  './payment-links-ui.js',
  './students-ui.js',
  './program-catalog.js',
  './program-catalog-data.js',
  './mappings-fixes-ui.js',
  './export-templates.js',
  './export-templates-ui.js',
  './ar-integration-ui.js',
  './tx-bulk-history-ui.js',
  './ui-chrome.js?v=1.0.0',
  './rules.js',
  './csv-processor.js',
  './settlement.js?v=2.5.6',
  './foreign-transactions.js',
  './fx-rates.js',
  './supabase.js',
  './brand-emblem.svg?v=3',
  './brand-logo.png?v=3',
  './nu-logo.png',
  './fawry-logo-dark.png',
  './fawry-logo-light.png',
  './banque-misr-logo-dark.png',
  './banque-misr-logo-light.png',
  './banque-misr-emblem.png',
  './favicon.svg?v=3',
  './favicon.png?v=3',
  './favicon.ico?v=3',
  './icon-192.png?v=3',
  './icon-512.png?v=3',
  './icon-maskable-512.png?v=3',
  './manifest.json?v=3'
];

self.addEventListener('install', event => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(urlsToCache))
  );
});

self.addEventListener('fetch', event => {
  // Only cache GET requests
  if (event.request.method !== 'GET') return;
  const reqUrl = event.request.url;
  // Never cache Turso/Vercel API or live FX API responses
  if (
    reqUrl.includes('/api/') ||
    reqUrl.includes('open.er-api.com') ||
    reqUrl.includes('currency-api.pages.dev')
  ) {
    return;
  }

  const isHtmlNav = event.request.mode === 'navigate' ||
    (event.request.headers.get('accept') || '').includes('text/html');
  const reqObjUrl = new URL(reqUrl);
  // Only cache same-origin assets in the Service Worker; let the browser's native HTTP cache handle third-party assets
  if (reqObjUrl.origin !== self.location.origin) {
    return;
  }
  const isSameOriginCode = reqObjUrl.origin === self.location.origin &&
    /\.(?:m?js|css)$/i.test(reqObjUrl.pathname);

  // Network-first for HTML documents and local JS/CSS so code updates apply immediately on reload
  if (isHtmlNav || isSameOriginCode) {
    event.respondWith(
      fetch(event.request)
        .then(fetchRes => {
          if (fetchRes && fetchRes.ok) {
            const clone = fetchRes.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
          }
          return fetchRes;
        })
        .catch(() => caches.match(event.request).then(res => res || caches.match(event.request, { ignoreSearch: true })))
    );
    return;
  }

  // Stale-while-revalidate for static assets (CSS, JS, images, fonts) for instant repeat loads
  event.respondWith(
    caches.match(event.request).then(cached => {
      const networkFetch = fetch(event.request)
        .then(fetchRes => {
          if (fetchRes && fetchRes.ok) {
            const clone = fetchRes.clone();
            caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
          }
          return fetchRes;
        })
        .catch(() => cached);

      return cached || networkFetch;
    })
  );
});

self.addEventListener('activate', event => {
  const cacheWhitelist = [CACHE_NAME];
  event.waitUntil(
    caches.keys().then(cacheNames => {
      return Promise.all(
        cacheNames.map(cacheName => {
          if (cacheWhitelist.indexOf(cacheName) === -1) {
            return caches.delete(cacheName);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});
