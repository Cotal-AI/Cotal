/** What a screen reader treats as a live region in this window. */
const LIVE = '[role="status"], [role="alert"], [aria-live="polite"], [aria-live="assertive"]';
const LONGEST = 1000;

const read = (region: Element) => (region.textContent ?? "").replace(/\s+/g, " ").trim();
const regionsIn = (nodes: Iterable<Node>) => [...nodes].flatMap(node => node instanceof Element
  ? [...(node.matches(LIVE) ? [node] : []), ...node.querySelectorAll(LIVE)] : []);

/**
 * Pass the text of every live region that changes to `say`. WebKitGTK tells a screen reader nothing when a live region changes,
 * so on Linux the window has to say it. A region speaks when its text changes, when it is put into the window with its text, and
 * when it, or the element right around it, is shown. It does not speak when the same text is only written again, when it is moved
 * or its list is drawn again, when a whole page is opened, or while it has no place on the page. The clipped line that holds the
 * app's own spoken sentences has one, so it speaks. A text that two regions get at once is said once. Returns a function that
 * stops it.
 */
export function sayLiveRegions(root: HTMLElement, say: (text: string) => void): () => void {
  const seen = new WeakMap<Element, string>();
  for (const region of regionsIn([root])) seen.set(region, read(region));
  const observer = new MutationObserver(changes => {
    const changed = new Set<Element>();
    const shown = new Set<Element>();
    const gone = new Set<string>();
    /** Whether an element whose `hidden` was written was hidden before the first of these changes. */
    const wasHidden = new Map<Element, boolean>();
    for (const { type, target, oldValue, addedNodes, removedNodes } of changes) {
      if (type === "attributes") {
        if (target instanceof Element && !wasHidden.has(target)) wasHidden.set(target, oldValue !== null);
        continue;
      }
      const around = (target instanceof Element ? target : target.parentElement)?.closest(LIVE);
      for (const region of [...(around ? [around] : []), ...regionsIn(addedNodes)]) changed.add(region);
      for (const region of regionsIn(removedNodes)) if (!root.contains(region)) { gone.add(read(region)); seen.delete(region); }
    }
    for (const [element, hidden] of wasHidden)
      if (hidden && !element.hasAttribute("hidden"))
        for (const region of [element, ...element.children]) if (region.matches(LIVE)) { changed.add(region); shown.add(region); }
    const said = new Set<string>();
    for (const region of changed) {
      if (!root.contains(region)) continue;
      const text = read(region);
      const known = seen.get(region);
      seen.set(region, text);
      if (known === text && !shown.has(region) || known === undefined && gone.has(text)) continue;
      if (!text || said.has(text) || !region.getClientRects().length) continue;
      said.add(text);
      say(text.slice(0, LONGEST));
    }
  });
  observer.observe(root, { childList: true, characterData: true, subtree: true, attributeFilter: ["hidden"], attributeOldValue: true });
  return () => observer.disconnect();
}
