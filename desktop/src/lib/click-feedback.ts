const CONTROL = 'button, a[href], summary, select, input:not([type="hidden"])';
const SHOWN_MS = 180;

/** Every press answers in the frame it happens in, before anything it starts can. */
export function answerClicks(root: Document): void {
  const timers = new WeakMap<Element, ReturnType<typeof setTimeout>>();
  root.addEventListener("click", ({ target }) => {
    const control = target instanceof Element ? target.closest(CONTROL) : null;
    if (!control || control.matches(":disabled")) return;
    clearTimeout(timers.get(control));
    control.setAttribute("data-click-feedback", "");
    timers.set(control, setTimeout(() => control.removeAttribute("data-click-feedback"), SHOWN_MS));
  }, { capture: true });
}
