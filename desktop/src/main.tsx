import "./fonts.css";
import "./styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { Window } from "./App";
import { reportFirstPaint } from "./first-paint";
import { answerClicks } from "./lib/click-feedback";
import { tauri } from "./lib/tauri";
import { AppProvider } from "./lib/use-app";
import { sayLiveRegions } from "./linux-announcements";
import { App } from "./state/app";

const app = new App(tauri), root = document.getElementById("root")!;
flushSync(() => createRoot(root).render(<StrictMode><AppProvider value={app}><Window /></AppProvider></StrictMode>));
answerClicks(document);

document.addEventListener("keydown", event => {
  if (event.key !== "," || event.altKey || event.shiftKey || !(app.facts.get().platform === "darwin" ? event.metaKey : event.ctrlKey)) return;
  event.preventDefault();
  app.open("settings");
});

void app.start().catch(error => app.tell(error instanceof Error ? error.message : String(error), true));
void reportFirstPaint(document.querySelector<HTMLImageElement>("#brand-mark")!, root, () => tauri.invoke("first_paint")).catch(() => undefined);
// WebKitGTK tells a screen reader nothing about a live region, so on Linux the window says it.
void tauri.invoke<string>("app_platform").then(platform => { if (platform === "linux") sayLiveRegions(document.body, text => void tauri.invoke("say_to_screen_reader", { text }).catch(() => undefined)); });
