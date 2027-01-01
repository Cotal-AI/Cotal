import "./fonts.css";
import "./styles.css";
import { isTauri } from "@tauri-apps/api/core";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Window } from "./App";
import { reportFirstPaint } from "./first-paint";
import { answerClicks } from "./lib/click-feedback";
import { tauri } from "./lib/tauri";
import { AppProvider } from "./lib/use-app";
import { sayLiveRegions } from "./linux-announcements";
import { sayAfterFocus } from "./mac-announcements";
import { App } from "./state/app";

function open(root: HTMLElement): void {
  const app = new App(tauri, { getItem: key => localStorage.getItem(key), setItem: (key, value) => localStorage.setItem(key, value) });
  flushSync(() => createRoot(root).render(<StrictMode><AppProvider value={app}><Window /></AppProvider></StrictMode>));
  answerClicks(document);

  document.addEventListener("keydown", event => {
    if (event.key !== "," || event.altKey || event.shiftKey || !(app.facts.get().platform === "darwin" ? event.metaKey : event.ctrlKey)) return;
    event.preventDefault();
    app.open("settings");
  });

  window.addEventListener("focus", () => app.focused());

  void app.start().catch(error => app.tell(error instanceof Error ? error.message : String(error), true));
  void reportFirstPaint(document.querySelector<HTMLImageElement>("#brand-mark")!, root, () => tauri.invoke<boolean>("first_paint")).then(visible => app.painted(visible)).catch(() => undefined);
  void tauri.invoke<string>("app_platform").then(platform => {
    // WebKitGTK tells a screen reader nothing about a live region, so on Linux the window says it.
    if (platform === "linux") sayLiveRegions(document.body, text => void tauri.invoke("say_to_screen_reader", { text }).catch(() => undefined));
    // On a Mac it does, but what comes together with a move of the focus isn't heard.
    if (platform === "darwin") sayAfterFocus(document.body, text => app.operations.say(text));
  });
}

/** The page in an ordinary browser, where there is no app behind it. */
function preview(root: HTMLElement): void {
  createRoot(root).render(<p role="status" className="max-w-[60ch] p-8">Browser preview only. Native controls are unavailable here. No connection is simulated.</p>);
}

const root = document.getElementById("root")!;
if (isTauri()) open(root); else preview(root);
