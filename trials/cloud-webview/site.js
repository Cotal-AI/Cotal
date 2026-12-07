const propertyNames = value => value == null ? null : {
  own: Object.getOwnPropertyNames(value),
  prototype: Object.getOwnPropertyNames(Object.getPrototypeOf(value) ?? {}),
};

window.trialLink = (url, kind) => {
  const link = document.createElement('a');
  link.href = url;
  if (kind === 'download') link.download = 'fixture.txt';
  document.body.append(link);
  link.click();
};
window.trialOpen = e => {
  const popup = window.open('/popup', '_blank');
  report('open-return', { returnedWindow: !!popup, trusted: e?.isTrusted ?? false,
    activation: navigator.userActivation?.isActive });
};
window.trialClose = () => {
  report('close-call');
  close();
  setTimeout(() => report('after-close'), 150);
};
window.trialAddress = mutate => {
  const pageEpochMs = performance.timeOrigin + performance.now();
  try {
    mutate();
    report('address-call', { pageEpochMs, url: location.href });
  } catch (error) {
    report('address-call', { pageEpochMs, error: error.name });
  }
};
document.getElementById('open').onclick = window.trialOpen;
document.getElementById('blank').onclick = e => report('blank-click', { trusted: e.isTrusted });
report('globals', {
  __TAURI_INTERNALS__: typeof window.__TAURI_INTERNALS__,
  isTauri: typeof window.isTauri,
  ipc: typeof window.ipc,
  chromeWebview: propertyNames(window.chrome?.webview),
  webkitMessageHandlers: propertyNames(window.webkit?.messageHandlers),
});

if (location.pathname === '/paint') {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    report('paint', {
      entries: performance.getEntriesByType('paint').map(({ name, startTime }) => ({ name, startTime })),
      secondAnimationFrameMs: performance.now(),
      workerStartMs: performance.getEntriesByType('navigation')[0]?.workerStart,
      controlled: !!navigator.serviceWorker?.controller,
    });
  }));
  navigator.serviceWorker?.register('/worker.js').then(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
    }
    report('worker', { controlled: !!navigator.serviceWorker.controller });
  }).catch(error => report('worker', { error: error.name }));
}
