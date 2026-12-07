let sequence = 0;
window.report = (event, fields = {}) => {
  document.title = 'trial:' + JSON.stringify({ event, sequence: ++sequence, pageMs: performance.now(), ...fields });
};
window.state = () => ({ width: innerWidth, height: innerHeight, scale: devicePixelRatio,
  active: document.activeElement?.id, text: document.querySelector('input')?.value, scrollY,
  hasFocus: document.hasFocus() });
for (const event of ['resize', 'focusin', 'focusout', 'input', 'scroll', 'keydown', 'click']) {
  addEventListener(event, e => report(event, { ...state(), target: e.target.id, key: e.key,
    x: e.clientX, y: e.clientY, trusted: e.isTrusted }));
}
report('ready', state());
