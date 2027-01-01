/** What a screen reader treats as a live region in this window. */
const LIVE = '[role="status"], [role="alert"], [aria-live="polite"], [aria-live="assertive"]';
const URGENT = '[role="alert"], [aria-live="assertive"]';
const LONGEST = 1000;

/** The text in it, where a paragraph doesn't run into the one before. */
const words = (node: Node): string => node.nodeType === node.TEXT_NODE ? node.nodeValue ?? "" : [...node.childNodes].map(child => child instanceof Element && child.matches("p, div, ul, li") ? ` ${words(child)} ` : words(child)).join("");
const read = (region: Element) => words(region).replace(/\s+/g, " ").trim();
/** What such a region is heard to say. */
export const spoken = (region: Element) => read(region).slice(0, LONGEST);
export const regionsIn = (nodes: Iterable<Node>) => [...nodes].flatMap(node => node instanceof Element
  ? [...(node.matches(LIVE) ? [node] : []), ...node.querySelectorAll(LIVE)] : []);

/**
 * Pass the text of every live region that changes to `say`. WebKitGTK tells a screen reader nothing when a live region changes,
 * so on Linux the window has to say it. A region speaks when its text changes, when it is put into the window with its text, and
 * when it, or the element right around it, is shown. It does not speak when the same text is only written again, when it is moved
 * or its list is drawn again, when a whole page is opened with it under its title, or while it has no place on the page. An alert
 * on a page that opens speaks. The clipped line that holds the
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
    const titles = changes.flatMap(({ addedNodes }) => [...addedNodes].flatMap(node => node instanceof Element ? [...(node.matches("h1") ? [node] : []), ...node.querySelectorAll("h1")] : []));
    const opened = (region: Element) => !region.matches(URGENT) && titles.some(title => root.contains(title) && title.compareDocumentPosition(region) & title.DOCUMENT_POSITION_FOLLOWING);
    for (const { type, target, oldValue, addedNodes, removedNodes } of changes) {
      if (type === "attributes") {
        if (target instanceof Element && !wasHidden.has(target)) wasHidden.set(target, oldValue !== null);
        continue;
      }
      const around = (target instanceof Element ? target : target.parentElement)?.closest(LIVE);
      for (const region of regionsIn(addedNodes)) if (opened(region)) seen.set(region, read(region));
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
      say(spoken(region));
    }
  });
  observer.observe(root, { childList: true, characterData: true, subtree: true, attributeFilter: ["hidden"], attributeOldValue: true });
  return () => observer.disconnect();
}
