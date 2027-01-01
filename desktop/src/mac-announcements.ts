import { regionsIn, sayLiveRegions, spoken } from "./linux-announcements";

/** How long VoiceOver is busy with what has just got the focus. */
const FOCUS_MS = 2_000;

/**
 * Pass what a live region got close to a move of the focus to `say`, once that time is over. VoiceOver speaks the new focus and leaves
 * the region's text out. An action does both in one moment: its button goes, the title of the row gets the focus, and the row says
 * that it runs or that it failed. Only a text that still stands on the page is said. What the focused element itself holds isn't, as
 * in an open question, because VoiceOver reads that with the focus. Returns a function that stops it.
 */
export function sayAfterFocus(root: HTMLElement, say: (text: string) => void): () => void {
  let focused = -Infinity, timer: ReturnType<typeof setTimeout> | undefined, lately: { text: string; at: number }[] = [];
  const due = new Set<string>();
  const recent = () => lately.filter(({ at }) => Date.now() - at < FOCUS_MS);
  const wait = () => {
    for (const { text } of lately) due.add(text);
    lately = [];
    clearTimeout(timer);
    timer = setTimeout(() => {
      const held = root.ownerDocument.activeElement, outside = regionsIn([root]).filter(region => held === root || !held?.contains(region));
      const texts = [...new Set(outside.map(spoken))].filter(text => due.has(text));
      due.clear();
      focused = -Infinity;
      if (texts.length) say(texts.map((text, i) => i < texts.length - 1 && !/[.…!?]$/.test(text) ? `${text}.` : text).join(" "));
    }, FOCUS_MS);
  };
  const stop = sayLiveRegions(root, text => {
    lately = [...recent(), { text, at: Date.now() }];
    if (Date.now() - focused < FOCUS_MS) wait();
  });
  const moved = () => {
    focused = Date.now();
    lately = recent();
    if (lately.length || due.size) wait();
  };
  root.addEventListener("focusin", moved);
  return () => { stop(); clearTimeout(timer); root.removeEventListener("focusin", moved); };
}
