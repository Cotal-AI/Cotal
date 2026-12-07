const kind = new URLSearchParams(location.search).get('target');
const target = document.createElement({ link: 'a', image: 'img', selectedText: 'span', plain: 'div' }[kind]);
target.id = 'action';
if (kind === 'link') target.href = '/menu-link';
if (kind === 'image') target.src = '/menu-image';
else target.textContent = kind === 'selectedText' ? 'fixture blue square' : 'Fixture target';
document.getElementById('target').append(target);
window.addEventListener('contextmenu', event => {
  report('context-click', { target: event.target.id, trusted: event.isTrusted,
    selection: window.getSelection().toString() });
});
window.selectFixture = () => {
  const range = document.createRange();
  range.selectNodeContents(target);
  window.getSelection().removeAllRanges();
  window.getSelection().addRange(range);
};
window.addEventListener('load', () => setTimeout(() => report('menu-ready', { kind }), 0));
