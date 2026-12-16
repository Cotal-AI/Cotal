/** Bring a whole part, with the 2px focus ring around it, inside the nearest scrolling ancestor, moving it as little as
 *  possible; a part taller than that room keeps its top in view. */
export function revealInScroller(element: HTMLElement): void {
  let scroller = element.parentElement;
  while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
  if (!scroller) return;
  const ring = 4;
  const box = element.getBoundingClientRect(), view = scroller.getBoundingClientRect();
  if (box.top - ring < view.top) scroller.scrollTop -= view.top - (box.top - ring);
  else if (box.bottom + ring > view.bottom) scroller.scrollTop += Math.min(box.bottom + ring - view.bottom, box.top - ring - view.top);
}
