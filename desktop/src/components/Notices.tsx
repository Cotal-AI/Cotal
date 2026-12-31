import { Alert02Icon, Cancel01Icon, InformationCircleIcon } from "@hugeicons/core-free-icons";
import { cn } from "cn";
import { useEffect, useRef } from "react";
import { useStore } from "../lib/react";
import { useApp } from "../lib/use-app";
import { Button } from "../ui/button";
import { Copy } from "./Copy";
import { Icon } from "./Icon";

/** The command stands nowhere else, so the page moves up to it when it comes. */
function Command({ command }: { command: string }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, []);
  return (
    <div ref={end} className="mt-1.5 grid justify-items-start gap-2">
      <span className="font-mono text-xs break-all select-all">{command}</span>
      <Copy value={command} name="Copy the command" />
    </div>
  );
}

/** What has no row of its own. It stands above the page until the person has read it. */
export function Notices() {
  const app = useApp(), { notices } = useStore(app.window);
  if (!notices.length) return null;
  return (
    <ul className="mb-5 grid grid-cols-1 gap-2">
      {notices.map(({ id, text, problem, command }) => (
        <li key={id} className="flex items-start gap-2 rounded-xl border bg-card px-3 py-2">
          <Icon icon={problem ? Alert02Icon : InformationCircleIcon} className={cn("mt-1.5", problem && "text-destructive")} />
          <div className="min-w-0 flex-1 py-1">
            <p role={problem ? "alert" : "status"} className="break-words whitespace-pre-line">{text}</p>
            {command && <Command command={command} />}
          </div>
          <Button size="icon-sm" variant="ghost" aria-label="Dismiss this message" onClick={() => app.untell(id)}><Icon icon={Cancel01Icon} /></Button>
        </li>
      ))}
    </ul>
  );
}
