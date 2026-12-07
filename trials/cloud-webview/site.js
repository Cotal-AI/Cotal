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
  const fields = { returnedWindow: !!popup, trusted: e?.isTrusted ?? false,
    activation: navigator.userActivation?.isActive };
  report('open-return', fields);
  navigator.sendBeacon('/page-report', JSON.stringify({ event: 'open-return', ...fields }));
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
document.getElementById('blank').onclick = e => {
  report('blank-click', { trusted: e.isTrusted });
  navigator.sendBeacon('/page-report', JSON.stringify({ event: 'blank-click', trusted: e.isTrusted }));
};

addEventListener('dragenter', e => {
  e.preventDefault();
  report('file-drag-enter', { trusted: e.isTrusted, types: [...e.dataTransfer.types] });
});
addEventListener('dragover', e => {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});
addEventListener('drop', e => {
  e.preventDefault();
  report('file-drop', { trusted: e.isTrusted, files: [...e.dataTransfer.files].map(file => ({
    fixture: file.name === 'fixture-drop.txt', size: file.size,
  })) });
});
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
