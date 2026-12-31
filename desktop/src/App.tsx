import { useEffect, useRef } from "react";
import { Notices } from "./components/Notices";
import { Sidebar } from "./components/Sidebar";
import { useStore } from "./lib/react";
import { useApp, useKeptFocus } from "./lib/use-app";
import { AgentApps } from "./pages/AgentApps";
import { Home } from "./pages/Home";
import { Settings } from "./pages/Settings";

const PAGES = { home: Home, apps: AgentApps, settings: Settings };

export function Window() {
  const app = useApp(), { page, moved } = useStore(app.window), { said } = useStore(app.operations), view = useRef<HTMLElement>(null), Page = PAGES[page];
  useKeptFocus(view);
  // A question that waits on the page takes the focus and the view by itself, and so does a row the person is led to.
  const taken = () => app.window.get().ask !== undefined || app.window.get().show !== undefined;
  useEffect(() => { if (!taken()) view.current?.scrollTo(0, 0); }, [app, page]);
  // A page that opened by itself takes the focus with it. One the person chose leaves it in the sidebar.
  useEffect(() => { if (moved && !taken()) view.current?.querySelector<HTMLElement>("h1")?.focus(); }, [app, moved]);
  return (
    <div className="grid h-full grid-cols-[208px_minmax(0,1fr)] max-[640px]:grid-cols-[56px_minmax(0,1fr)]">
      <div role="status" className="sr-only">{said && <p key={said.id}>{said.text}</p>}</div>
      <Sidebar />
      <main ref={view} className="min-h-0 overflow-y-auto">
        <div className="mx-auto max-w-[720px] px-8 pt-8 pb-10 max-[640px]:px-5">
          <Notices />
          <Page />
        </div>
      </main>
    </div>
  );
}
