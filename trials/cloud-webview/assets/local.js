const input = document.querySelector('#local-input');
const menuButton = document.querySelector('#menu-button');
const menu = document.querySelector('#menu');
const menuItem = document.querySelector('#menu-item');
const terminalPane = document.querySelector('#terminal');
let terminal;

let selected = 0;
let terminalInput = '';
let sequence = 0;
let pointer;
let key;
function report() {
  const bounds = Object.fromEntries([input, menuButton, menuItem, terminalPane].map(control => {
    const { x, y, width, height } = control.getBoundingClientRect();
    return [control.id, [x, y, width, height]];
  }));
  document.title = `trial:${JSON.stringify({
    sequence: ++sequence,
    width: innerWidth,
    height: innerHeight,
    active: document.hasFocus() ? document.activeElement.id || document.activeElement.className : '',
    text: input.value,
    menu: !menu.hidden,
    selected,
    terminalInput,
    terminalOutput: terminal?.buffer.active.getLine(1)?.translateToString(true),
    pointer,
    key,
    bounds,
  })}`;
}

menuButton.onclick = () => {
  menu.hidden = !menu.hidden;
  menuButton.setAttribute('aria-expanded', String(!menu.hidden));
  report();
};
menuItem.onclick = () => {
  selected++;
  menu.hidden = true;
  menuButton.setAttribute('aria-expanded', 'false');
  report();
};
terminalPane.onclick = () => {
  if (!terminal) {
    terminal = new Terminal({ theme: { background: '#18252e' }, cursorBlink: false });
    const fit = new FitAddon.FitAddon();
    terminal.loadAddon(fit);
    terminal.open(terminalPane);
    fit.fit();
    terminal.write('\x1b[32mTerminal loopback\x1b[0m\r\n> ', report);
    terminal.onData(data => {
      terminalInput += data;
      terminal.write(data, report);
    });
  }
  terminal.focus();
  report();
};
window.addEventListener('pointerdown', event => {
  pointer = { x: event.clientX, y: event.clientY, target: event.target.id, trusted: event.isTrusted };
  report();
});
window.addEventListener('keydown', event => {
  key = { value: event.key, target: event.target.id, trusted: event.isTrusted };
  report();
});
for (const event of ['resize', 'focus', 'blur', 'focusin', 'input']) {
  window.addEventListener(event, () => setTimeout(report));
}
requestAnimationFrame(report);
