async function trialPrivate(write) {
  const observation = {};
  const operations = {
    cookie: () => {
      return document.cookie.includes('fixture_private=one');
    },
    localStorage: () => {
      if (write) localStorage.setItem('fixture', 'one');
      return localStorage.getItem('fixture') === 'one';
    },
    cache: async () => {
      if (write) await (await caches.open('fixture-private')).put('/private', new Response('fixture'));
      return !!(await caches.match('/private'));
    },
    serviceWorker: async () => {
      const before = (await navigator.serviceWorker.getRegistrations()).length;
      const registration = write ? await navigator.serviceWorker.register('/ua-worker.js') : null;
      return { before, registered: !!registration, after: (await navigator.serviceWorker.getRegistrations()).length };
    },
  };
  await Promise.all(Object.entries(operations).map(async ([name, operation]) => {
    try { observation[name] = await operation(); }
    catch (error) { observation[name] = { error: error.name, message: error.message }; }
    report('private-field', { name, value: observation[name] });
  }));
  report('private-result', observation);
}
window.trialPrivate = trialPrivate;
window.trialPair = write => {
  if (write) document.cookie = 'fixture_script=1; Path=/; Max-Age=86400';
  const cookies = document.cookie.split('; ');
  report('pair-cookies', { response: cookies.includes('__Host-fixture-view=1'), script: cookies.includes('fixture_script=1') });
};
window.trialFixedFolder = (write, marker) => {
  const observation = {};
  try {
    if (write) document.cookie = 'fixture_round=' + marker + '; Path=/; Max-Age=86400';
    const cookie = document.cookie.split('; ').find(entry => entry.startsWith('fixture_round='));
    observation.cookie = { present: !!cookie, matchesWriter: cookie === 'fixture_round=' + marker };
  } catch (error) {
    observation.cookie = { error: error.name };
  }
  try {
    if (write) localStorage.setItem('fixture-round', marker);
    const value = localStorage.getItem('fixture-round');
    observation.localStorage = { present: value !== null, matchesWriter: value === marker };
  } catch (error) {
    observation.localStorage = { error: error.name };
  }
  report('fixed-folder-state', observation);
};
window.trialMarker = async marker => {
  const operations = {
    cookie: () => document.cookie.split('; ').includes('__Host-fixture-view=' + marker),
    localStorage: () => { localStorage.setItem('fixture', marker); return localStorage.getItem('fixture') === marker; },
    indexedDB: () => new Promise((resolve, reject) => {
      const request = indexedDB.open('fixture', 1);
      request.onerror = () => reject(request.error);
      request.onupgradeneeded = () => request.result.createObjectStore('records');
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('records', 'readwrite');
        tx.objectStore('records').put(marker, 'value');
        tx.oncomplete = () => { db.close(); resolve(true); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
    }),
    cache: async () => {
      const cache = await caches.open('fixture');
      await cache.put('/private-marker', new Response(marker));
      return (await (await cache.match('/private-marker')).text()) === marker;
    },
  };
  const outcomes = await Promise.all(Object.entries(operations).map(async ([name, operation]) => {
    try { return [name, await operation()]; }
    catch (error) { return [name, { error: error.name }]; }
  }));
  report('marker-written', Object.fromEntries(outcomes));
};
report('private-ready');
