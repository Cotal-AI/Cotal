import { ComputerIcon, Home01Icon, Plug01Icon, Settings01Icon } from "@hugeicons/core-free-icons";
import { cn } from "cn";
import type { KeyboardEvent } from "react";
import brand from "../brand.svg";
import { pagesOf, type Page } from "../lib/operations";
import { useStore } from "../lib/react";
import { useApp } from "../lib/use-app";
import { Icon, Spinner, type IconSvgElement } from "./Icon";
import { Mark, toneOf } from "./Mark";

const PAGES: readonly { page: Page; id: string; label: string; icon: IconSvgElement }[] = [
  { page: "home", id: "view-connection", label: "Home", icon: Home01Icon },
  { page: "apps", id: "view-apps", label: "Agent apps", icon: Plug01Icon },
  { page: "settings", id: "view-settings", label: "Settings", icon: Settings01Icon },
];

/** The pages, how this computer is, and what runs on the pages that are not open. */
export function Sidebar() {
  const app = useApp(), { page } = useStore(app.window), { surface } = useStore(app.home), { computer, version } = useStore(app.facts);
  const running = Object.values(useStore(app.operations).all);
  // Before the first answer, while a space connects and while the person stops the service, nothing has been lost, so nothing is reconnecting.
  const word = surface.cause === "checking" ? "Checking" : surface.cause === "starting" ? "Connecting" : surface.cause === "service-stopping" ? "Stopping" : surface.word;
  const step = (event: KeyboardEvent<HTMLButtonElement>, at: number) => {
    const to = event.key === "Home" ? 0 : event.key === "End" ? PAGES.length - 1 : event.key === "ArrowDown" || event.key === "ArrowRight" ? (at + 1) % PAGES.length : event.key === "ArrowUp" || event.key === "ArrowLeft" ? (at + PAGES.length - 1) % PAGES.length : undefined;
    if (to === undefined || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    app.open(PAGES[to]!.page, false);
    document.getElementById(PAGES[to]!.id)?.focus();
  };
  return (
    <aside className="flex min-h-0 flex-col gap-5 overflow-y-auto border-r bg-sidebar px-4 pt-5 pb-4 max-[640px]:items-center max-[640px]:px-0">
      <div className="flex items-center gap-2 px-1">
        <img id="brand-mark" src={brand} alt="" className="size-7" />
        <strong className="text-[20px] font-extrabold tracking-[-.04em] max-[640px]:sr-only">cotal</strong>
      </div>
      <nav aria-label="Cotal" className="grid gap-1 max-[640px]:w-10">
        {PAGES.map(({ page: to, id, label, icon }, at) => {
          const here = running.filter(operation => pagesOf(operation.key).includes(to));
          const failed = here.filter(operation => operation.state === "failed").length, count = here.length - failed, open = page === to;
          const more = [count ? `${count} running` : "", failed ? `${failed} didn't finish` : ""].filter(Boolean).join(", ");
          return (
            <button key={to} id={id} type="button" aria-current={open ? "page" : undefined} aria-label={more ? `${label}, ${more}` : label} title={label} onClick={() => app.open(to, false)} onKeyDown={event => step(event, at)}
              className={cn("relative flex min-h-8 items-center gap-2 rounded-2xl border border-transparent px-2 py-1 text-left max-[640px]:justify-center", open ? "border-foreground bg-card font-semibold" : "hover:bg-background")}>
              <Icon icon={icon} size={18} />
              <span className="flex-1 max-[640px]:hidden">{label}</span>
              {(count > 0 || failed > 0) && (
                <span className="flex items-center gap-1 text-xs tabular-nums max-[640px]:absolute max-[640px]:top-0 max-[640px]:right-0 max-[640px]:overflow-hidden max-[640px]:rounded-full max-[640px]:bg-card">
                  {count > 0 ? <Spinner size={14} /> : <Mark tone="problem" />}
                </span>
              )}
            </button>
          );
        })}
      </nav>
      <button id="connection-status" type="button" onClick={() => app.showStatus()} title={`${word}. ${computer ?? "This computer"}`}
        className="mt-auto flex w-full items-start gap-2 rounded-2xl px-2 py-1.5 text-left hover:bg-background max-[640px]:w-10 max-[640px]:justify-center">
        {surface.cause === "checking" ? <Spinner size={16} className="mt-0.5" /> : <Mark tone={toneOf(surface.word)} className="mt-0.5" />}
        <span className="min-w-0 max-[640px]:sr-only">
          <span id="status-word" role="status" className="block font-semibold">{word}</span>
          <span id="machine-name" title={computer} className="flex items-center gap-1 text-xs"><Icon icon={ComputerIcon} size={14} /><span className="truncate">{computer ?? "This computer"}</span></span>
        </span>
      </button>
      <p id="version" className="px-2 font-mono text-xs max-[640px]:px-0 max-[640px]:text-center max-[640px]:text-[10px]">{version ? `v${version}` : ""}</p>
    </aside>
  );
}
