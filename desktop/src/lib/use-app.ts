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

/** When a row's focused control disappears, keep focus on its title so another key press cannot activate a different control. */
export function useKeptFocus(ref: RefObject<HTMLElement | null>, title: RefObject<HTMLElement | null>, removedRowOnly = false): void {
  const inside = useRef(false);
  const focusedRow = useRef<Element | null>(null);
  useEffect(() => {
    const row = ref.current!;
    const holds = (focused: Element) => {
      inside.current = true;
      if (removedRowOnly) focusedRow.current = focused.closest("[data-row]");
    };
    const enter = (event: FocusEvent) => holds(event.target as Element);
    const leave = (event: FocusEvent) => { if (event.relatedTarget && !row.contains(event.relatedTarget as Node)) inside.current = false; };
    // A press beside the row that had the focus ends that, also when it lands on another row of the same group.
    const press = (event: PointerEvent) => { if (!(removedRowOnly ? focusedRow.current : row)?.contains(event.target as Node)) inside.current = false; };
    // A question takes the focus as it appears, which is before a row or group that appears with it listens.
    if (row.contains(document.activeElement)) holds(document.activeElement!);
    row.addEventListener("focusin", enter);
    row.addEventListener("focusout", leave);
    document.addEventListener("pointerdown", press);
    return () => { row.removeEventListener("focusin", enter); row.removeEventListener("focusout", leave); document.removeEventListener("pointerdown", press); };
  }, [ref, removedRowOnly]);
  useLayoutEffect(() => {
    const now = document.activeElement;
    const removedRow = focusedRow.current && !ref.current?.contains(focusedRow.current);
    if (inside.current && (!now || now === document.body) && (!removedRowOnly || removedRow)) (title.current ?? ref.current)?.focus();
  });
}
