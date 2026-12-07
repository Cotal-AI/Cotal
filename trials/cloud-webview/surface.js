const params = new URLSearchParams(location.search);
const action = params.get('action');
const control = document.getElementById('control');
const permissions = {
  camera: () => navigator.mediaDevices.getUserMedia({ video: true }),
  microphone: () => navigator.mediaDevices.getUserMedia({ audio: true }),
  display: () => navigator.mediaDevices.getDisplayMedia({ video: true }),
  location: () => new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(
    () => resolve('position returned'), err => reject({ name: 'GeolocationPositionError', code: err.code }), { timeout: 2500 })),
  notifications: () => Notification.requestPermission(),
  clipboard: () => navigator.clipboard.readText().then(() => 'text returned'),
  share: () => navigator.share({ text: 'Fixture text' }),
  directory: () => window.showDirectoryPicker(),
  usb: () => navigator.usb.requestDevice({ filters: [] }),
  hid: () => navigator.hid.requestDevice({ filters: [] }),
  serial: () => navigator.serial.requestPort(),
  bluetooth: () => navigator.bluetooth.requestDevice({ acceptAllDevices: true }),
  airplay: () => document.querySelector('video').webkitShowPlaybackTargetPicker(),
};

const actions = {
  ...permissions,
  fullscreen: () => document.getElementById('panel').requestFullscreen(),
  print: () => window.print(),
  alert: () => alert('Fixture alert'),
  confirm: () => confirm('Fixture confirmation'),
  prompt: () => prompt('Fixture prompt'),
  beforeunload: () => {
    addEventListener('beforeunload', e => { e.preventDefault(); e.returnValue = true; });
    location.href = '/landing';
  },
  attachment: () => location.assign('/attachment'),
  blob: () => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob(['fixture'], { type: 'text/plain' }));
    link.download = 'fixture.txt';
    link.click();
  },
  frameDownload: () => {
    const iframe = document.createElement('iframe');
    iframe.src = '/attachment';
    document.body.append(iframe);
  },
};

function send(event, fields = {}) {
  const observation = { action, scope: top === self ? 'page' : 'frame', ...fields };
  if (top === self) report(event, observation);
  else parent.report(event, observation);
  navigator.sendBeacon('/page-report', JSON.stringify({ event, ...observation, pageMs: performance.now() }));
}

async function trigger(e) {
  send('trigger', { trusted: e.isTrusted, activation: navigator.userActivation?.isActive });
  try {
    let result = await actions[action]();
    if (result?.getTracks) {
      result.getTracks().forEach(track => track.stop());
      result = 'stream returned';
    }
    if (action === 'prompt' && typeof result === 'string') result = 'text returned';
    if (['directory', 'usb', 'hid', 'serial', 'bluetooth'].includes(action) && result) result = 'selection returned';
    send('result', { value: result ?? null });
  } catch (error) {
    send('result', { rejected: error.name, code: error.code });
  }
}

if (params.has('frame')) {
  const iframe = document.createElement('iframe');
  iframe.allow = 'camera; microphone; display-capture; geolocation; clipboard-read';
  iframe.src = '/surface?action=' + encodeURIComponent(action);
  document.body.append(iframe);
} else if (action === 'file') {
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.id = 'action';
  picker.onclick = e => send('trigger', { trusted: e.isTrusted });
  picker.oncancel = () => send('result', { value: 'cancel' });
  control.append(picker);
} else if (action === 'preview') {
  const link = document.createElement('a');
  link.id = 'action';
  link.href = '/landing';
  link.textContent = 'Fixture link';
  control.append(link);
} else {
  const button = document.createElement('button');
  button.id = 'action';
  button.textContent = action ?? 'Probe';
  button.onclick = trigger;
  control.append(button);
  if (action === 'dragRegion') {
    button.style.setProperty('app-region', 'drag');
    button.style.setProperty('-webkit-app-region', 'drag');
    button.addEventListener('contextmenu', e => send('context-click', { trusted: e.isTrusted,
      appRegion: getComputedStyle(button).getPropertyValue('app-region') }));
  }
}
addEventListener('fullscreenchange', () => send('fullscreenchange', {
  element: document.fullscreenElement?.id, width: innerWidth, height: innerHeight,
}));
if (action === 'airplay') {
  const video = document.createElement('video');
  video.controls = true;
  document.body.append(video);
}
window.reportCapabilities = () => report('capabilities', {
  secureContext: isSecureContext,
  share: typeof navigator.share, credentials: typeof navigator.credentials,
  credentialsGet: typeof navigator.credentials?.get, credentialsCreate: typeof navigator.credentials?.create,
  directory: typeof window.showDirectoryPicker, usb: typeof navigator.usb?.requestDevice,
  hid: typeof navigator.hid?.requestDevice, serial: typeof navigator.serial?.requestPort,
  bluetooth: typeof navigator.bluetooth?.requestDevice,
  airplay: typeof HTMLVideoElement.prototype.webkitShowPlaybackTargetPicker,
});
send('surface-ready', { secureContext: isSecureContext, fullscreenEnabled: document.fullscreenEnabled });
