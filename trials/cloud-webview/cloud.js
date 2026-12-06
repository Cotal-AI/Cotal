(() => {
  let sequence = 0;
  let ready = {};
  const workers = navigator.serviceWorker;
  const observedWorkers = new WeakSet();
  const observedRegistrations = new WeakSet();
  const transitions = [];
  function watchRegistration(registration) {
    if (!observedRegistrations.has(registration)) {
      observedRegistrations.add(registration);
      registration.addEventListener('updatefound', () => {
        watchRegistration(registration);
        reportWorker();
      });
    }
    for (const worker of [registration.installing, registration.waiting, registration.active]) {
      if (!worker || observedWorkers.has(worker)) continue;
      observedWorkers.add(worker);
      const record = () => transitions.push({ state: worker.state, ms: Math.round(performance.now()) });
      record();
      worker.addEventListener('statechange', () => { record(); reportWorker(); });
    }
  }
  const workerState = async () => {
    const state = {
      supported: Boolean(workers),
      secureContext: isSecureContext,
      registration: false,
      installing: null,
      waiting: null,
      active: null,
      controller: null,
      cacheCount: null,
      errors: [],
    };
    try {
      const registration = await workers?.getRegistration();
      if (registration) watchRegistration(registration);
      state.registration = Boolean(registration);
      state.installing = registration?.installing?.state ?? null;
      state.waiting = registration?.waiting?.state ?? null;
      state.active = registration?.active?.state ?? null;
      state.controller = workers?.controller?.state ?? null;
      state.transitions = transitions.slice(-12);
    } catch (error) {
      state.errors.push(`registration: ${error.name}`);
    }
    try {
      if ('caches' in window) state.cacheCount = (await caches.keys()).length;
    } catch (error) {
      state.errors.push(`caches: ${error.name}`);
    }
    return state;
  };
  const emit = (kind, state) => {
    document.title = `trial:${JSON.stringify({ sequence: ++sequence, kind, ...state })}`;
  };
  const reportWorker = async () => emit('worker', await workerState());
  function begin() {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const paints = performance.getEntriesByType('paint');
      const content = document.querySelector('main, [role=main]') || document.body;
      ready = {
        readinessMs: Math.round(performance.now()),
        firstPaintMs: paints.find(entry => entry.name === 'first-paint')?.startTime ?? null,
        firstContentfulPaintMs: paints.find(entry => entry.name === 'first-contentful-paint')?.startTime ?? null,
        workerStartMs: nav?.workerStart ?? null,
        controllerAtReady: workers?.controller?.state ?? null,
        responseStatus: nav?.responseStatus || null,
        hasVisibleContent: Boolean(content?.innerText.trim()),
        contentLength: content?.innerText.trim().length ?? 0,
        userAgent: navigator.userAgent,
        finalPage: { url: location.origin + location.pathname, hadQuery: Boolean(location.search),
          hadFragment: Boolean(location.hash) },
        capabilities: {
          Notification: typeof globalThis.Notification === 'function',
          PushManager: typeof globalThis.PushManager === 'function',
          PublicKeyCredential: typeof globalThis.PublicKeyCredential === 'function',
        },
      };
      // Some pages fill their root asynchronously after their document is ready.
      if (!ready.hasVisibleContent && ready.readinessMs < 12000) {
        setTimeout(begin, 100);
        return;
      }
      emit('ready', ready);
      reportWorker();
      setInterval(reportWorker, 1000);
      workers?.addEventListener('controllerchange', reportWorker);
    }));
  }
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', begin, { once: true });
  else begin();
  window.__trialOffline = () => location.reload();
  window.__trialOfflineFetch = async () => {
    try {
      const response = await fetch(location.pathname, { cache: 'no-store', redirect: 'error' });
      const body = await response.text();
      emit('offline-fetch', { ok: response.ok, status: response.status, bodyLength: body.length });
    } catch (error) {
      emit('offline-fetch', { ok: false, error: error.name });
    }
  };
})();
