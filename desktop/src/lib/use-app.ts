import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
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

/** When what had the keyboard focus leaves a list, the list's heading takes the focus, or the page's own where the list went with it. */
export function useHeadingFocus(id: string, heading = `#${id} h2`): void {
  const inside = useRef(false);
  useEffect(() => {
    const within = (node: EventTarget | null) => document.getElementById(id)?.contains(node as Node | null) === true;
    const enter = (event: FocusEvent) => { inside.current = within(event.target); };
    const press = (event: PointerEvent) => { if (!within(event.target)) inside.current = false; };
    document.addEventListener("focusin", enter);
    document.addEventListener("pointerdown", press);
    return () => { document.removeEventListener("focusin", enter); document.removeEventListener("pointerdown", press); };
  }, [id]);
  useLayoutEffect(() => {
    const now = document.activeElement;
    if (inside.current && (!now || now === document.body)) (document.querySelector<HTMLElement>(heading) ?? document.querySelector<HTMLElement>("main h1"))?.focus();
  });
}

const FOCUSABLE = "button:not(:disabled), input:not(:disabled), a[href], summary";

/** A button that starts something gives way to its progress. The keyboard focus it had stays in the same row, on what is there now. */
export function useKeptFocus(ref: RefObject<HTMLElement | null>): void {
  const inside = useRef(false);
  useEffect(() => {
    const row = ref.current!;
    const enter = () => { inside.current = true; };
    const leave = (event: FocusEvent) => { if (event.relatedTarget && !row.contains(event.relatedTarget as Node)) inside.current = false; };
    const press = (event: PointerEvent) => { if (!row.contains(event.target as Node)) inside.current = false; };
    row.addEventListener("focusin", enter);
    row.addEventListener("focusout", leave);
    document.addEventListener("pointerdown", press);
    return () => { row.removeEventListener("focusin", enter); row.removeEventListener("focusout", leave); document.removeEventListener("pointerdown", press); };
  }, [ref]);
  useLayoutEffect(() => {
    const row = ref.current, now = document.activeElement;
    if (row && inside.current && (!now || now === document.body)) row.querySelector<HTMLElement>(FOCUSABLE)?.focus();
  });
}
