self.addEventListener('install', event => event.waitUntil((async () => {
  await (await caches.open('fixture-v1')).addAll(['/paint', '/probe.js', '/site.js', '/worker.js']);
  await self.skipWaiting();
})()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if (new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith(fetch(event.request).catch(async () => (await caches.match(event.request)) || Response.error()));
});
