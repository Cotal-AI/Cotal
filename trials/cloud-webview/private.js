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
report('private-ready');
