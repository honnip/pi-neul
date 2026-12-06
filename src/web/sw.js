self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || request.mode === 'navigate') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (
    url.pathname === '/manifest.webmanifest' ||
    url.pathname === '/icon.svg' ||
    /^\/vendor\/[\w-]+\.js$/.test(url.pathname) ||
    /^\/app\/(?:[\w-]+\/)*[\w-]+\.(?:ts|css)$/.test(url.pathname)
  ) {
    event.respondWith(fetch(request));
  }
});
