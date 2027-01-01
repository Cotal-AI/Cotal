import { createContext, useContext, useEffect, useRef, useState, type RefObject } from "react";
import type { App } from "../state/app";
import type { Operation } from "./operations";
import { useStore } from "./react";

const AppContext = createContext<App | null>(null);
export const AppProvider = AppContext.Provider;
export function useApp(): App {
  const app = useContext(AppContext);
  if (!app) throw new Error("The window has no app.");
  return app;
}

/** What runs for this thing, or how it failed. */
export function useOperation(key: string): Operation | undefined { return useStore(useApp().operations).all[key]; }

/** The seconds since `since`, counted once a second or once every `every` milliseconds. */
export function useSeconds(since: number, every = 1_000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), every); return () => clearInterval(timer); }, [every]);
  return Math.max(0, Math.floor((now - since) / 1_000));
}

/** The field of a form that opens with the focus in it. The form is drawn first: macOS takes over 100 ms to draw the first field of a window
 *  that has the focus, and until then the press that opened the form would show nothing. */
export function useFirstField(): RefObject<HTMLInputElement | null> {
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let drawn: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => { drawn = setTimeout(() => field.current?.focus()); });
    return () => { cancelAnimationFrame(frame); clearTimeout(drawn); };
  }, []);
  return field;
}

/** What can take the focus from a control that goes: the page's title and the groups' own. */
const TITLES = "h1[tabindex], h2[tabindex], section[tabindex]";

/** When what had the keyboard focus goes and nothing takes its place, the title it stood under gets the focus: its row's, or else its
 *  group's. Another key press can't activate a different control there. Where that title went too, it is the next one on the page. */
export function useKeptFocus(page: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const view = page.current!;
    let held: Element | undefined, row: Element | null = null, titles: HTMLElement[] = [];
    const enter = ({ target }: FocusEvent) => {
      held = view.contains(target as Node) ? target as Element : undefined;
      if (!held) return;
      row = held.closest("[data-row]");
      const all = [...view.querySelectorAll<HTMLElement>(TITLES)];
      const above = all.filter(title => title === held || title.compareDocumentPosition(held!) & Node.DOCUMENT_POSITION_FOLLOWING).length, own = Math.max(above - 1, 0);
      titles = [...all.slice(own), ...all.slice(0, own).reverse()];
    };
    // A press beside it ends that. Where the press gives the focus to something on the page, it begins again there.
    const press = ({ target }: PointerEvent) => { if (!held?.contains(target as Node)) held = undefined; };
    const changed = new MutationObserver(() => {
      if (!held || document.activeElement !== document.body) return;
      (row?.isConnected && row.querySelector<HTMLElement>('[tabindex="-1"]') || titles.find(title => title.isConnected))?.focus();
    });
    document.addEventListener("focusin", enter);
    document.addEventListener("pointerdown", press);
    changed.observe(view, { childList: true, subtree: true });
    return () => { document.removeEventListener("focusin", enter); document.removeEventListener("pointerdown", press); changed.disconnect(); };
  }, [page]);
}
