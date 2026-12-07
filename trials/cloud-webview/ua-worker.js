self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('message', event => {
  if (event.data !== 'fetch-fixture' || !event.ports[0]) return;
  event.waitUntil(fetch('/ua-worker-fetch', { cache: 'no-store' }).then(
    response => event.ports[0].postMessage({ status: response.status }),
    error => event.ports[0].postMessage({ error: error.name }),
  ));
});
