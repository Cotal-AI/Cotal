const cookie = name => document.cookie.split('; ').some(entry => entry === name + '=one');
report('store-ready', { secureContext: isSecureContext, persistentCookie: cookie('fixture_persist'),
  hostCookie: cookie('__Host-fixture'), userAgent: navigator.userAgent });

function database(remove) {
  return new Promise((resolve, reject) => {
    const request = remove ? indexedDB.deleteDatabase('fixture') : indexedDB.open('fixture', 1);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('database operation blocked'));
    request.onsuccess = () => {
      request.result?.close();
      resolve();
    };
  });
}

window.trialStorage = async () => {
  const observations = {};
  const operations = {
    localStorage: async () => {
      localStorage.setItem('fixture', 'one');
      const before = localStorage.getItem('fixture');
      localStorage.clear();
      return { before, after: localStorage.getItem('fixture') };
    },
    indexedDB: async () => { await database(false); await database(true); return 'created and deleted'; },
    cacheStorage: async () => {
      await caches.open('fixture');
      const before = await caches.keys();
      const deleted = await Promise.all(before.map(key => caches.delete(key)));
      return { before, deleted, after: await caches.keys() };
    },
    serviceWorkers: async () => {
      await navigator.serviceWorker.register('/ua-worker.js');
      const before = await navigator.serviceWorker.getRegistrations();
      const removed = await Promise.all(before.map(reg => reg.unregister()));
      return { before: before.length, removed, after: (await navigator.serviceWorker.getRegistrations()).length };
    },
  };
  for (const [name, operation] of Object.entries(operations)) {
    try { observations[name] = await operation(); }
    catch (error) { observations[name] = { error: error.name, message: error.message }; }
  }
  report('storage-cleared', { observations, hostCookie: cookie('__Host-fixture') });
};

window.trialUserAgent = async () => {
  try {
    const image = new Image();
    const resource = new Promise(resolve => { image.onload = image.onerror = resolve; });
    image.src = '/ua-subresource';
    await resource;
    const fetchStatus = (await fetch('/ua-fetch')).status;
    await navigator.serviceWorker.register('/ua-worker.js');
    const registration = await navigator.serviceWorker.ready;
    const channel = new MessageChannel();
    const reply = new Promise(resolve => { channel.port1.onmessage = event => resolve(event.data); });
    registration.active.postMessage('fetch-fixture', [channel.port2]);
    report('ua-result', { fetchStatus, worker: await reply, userAgent: navigator.userAgent });
  } catch (error) {
    report('ua-result', { error: error.name, userAgent: navigator.userAgent });
  }
};
