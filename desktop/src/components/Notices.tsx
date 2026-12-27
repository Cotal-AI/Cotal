import { Alert02Icon, Cancel01Icon, InformationCircleIcon } from "@hugeicons/core-free-icons";
import { cn } from "cn";
import { useStore } from "../lib/react";
import { useApp } from "../lib/use-app";
import { Button } from "../ui/button";
import { Icon } from "./Icon";

/** What has no row of its own. It stands above the page until the person has read it. */
export function Notices() {
  const app = useApp(), { notices } = useStore(app.window);
  if (!notices.length) return null;
  return (
    <ul className="mb-5 grid gap-2">
      {notices.map(({ id, text, problem }) => (
        <li key={id} role={problem ? "alert" : "status"} className="flex items-start gap-2 rounded-xl border bg-card px-3 py-2">
          <Icon icon={problem ? Alert02Icon : InformationCircleIcon} className={cn("mt-1.5", problem && "text-destructive")} />
          <p className="min-w-0 flex-1 py-1 break-words whitespace-pre-line">{text}</p>
          <Button size="icon-sm" variant="ghost" aria-label="Dismiss this message" onClick={() => app.untell(id)}><Icon icon={Cancel01Icon} /></Button>
        </li>
      ))}
    </ul>
  );
}
