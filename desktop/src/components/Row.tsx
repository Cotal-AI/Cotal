import { AlertCircleIcon } from "@hugeicons/core-free-icons";
import { cn } from "cn";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { refusalDetail } from "../agent-apps-model";
import { failureOf, type NextStep } from "../failures";
import type { Operation } from "../lib/operations";
import { useApp, useKeptFocus, useSeconds } from "../lib/use-app";
import type { App } from "../state/app";
import { Button } from "../ui/button";
import { Icon, Spinner } from "./Icon";

/** A titled list of rows. */
export function Group({ title, label, id, action, note, children }: { title?: string; /** Its name where no title is drawn. */ label?: string; id?: string; action?: ReactNode; note?: ReactNode; children?: ReactNode }) {
  const heading = useId();
  return (
    <section aria-labelledby={title ? heading : undefined} aria-label={label} id={id} className="mt-7">
      {(title || action) && (
        <div className="mb-2 flex min-h-7 items-center justify-between gap-3">
          {title && <h2 id={heading} className="font-semibold">{title}</h2>}
          {action}
        </div>
      )}
      {note && <div className="mb-3 max-w-[64ch] text-muted-foreground">{note}</div>}
      {children && <ul className="divide-y rounded-xl border bg-card">{children}</ul>}
    </section>
  );
}

export interface RowProps {
  /** What the row is about, for the names of its buttons. */
  name: string;
  title: ReactNode;
  id?: string;
  media?: ReactNode;
  children?: ReactNode;
  /** The row's buttons while nothing runs. How something failed has its own. */
  actions?: ReactNode;
  operation?: Operation;
  /** Whose sign-in a failure may ask for. */
  provider?: string;
  /** A button of its own for how this failed. */
  rescue?: ReactNode;
  /** A question or a page that waits for the person. */
  below?: ReactNode;
  marked?: boolean;
  /** The title already says what runs. */
  said?: boolean;
}

/** One thing, and what runs for it. The row shows its own progress and its own way out, and never holds up another one. */
export function Row({ name, title, id, media, children, actions, operation, provider, rescue, below, marked, said }: RowProps) {
  const ref = useRef<HTMLLIElement>(null);
  useKeptFocus(ref);
  useEffect(() => { if (marked) ref.current?.scrollIntoView({ block: "nearest" }); }, [marked]);
  const running = operation !== undefined && operation.state !== "failed";
  return (
    <li ref={ref} id={id} data-row={name} className={cn("flex flex-wrap items-center gap-x-3 gap-y-2.5 px-4 py-3", marked && "shadow-[inset_0_0_0_2px_var(--color-gold)] first:rounded-t-xl last:rounded-b-xl")}>
      {media}
      <div className="min-w-0 flex-1 basis-56">
        <div className="font-medium break-words">{title}</div>
        {running ? <Progress operation={operation} said={said} /> : children && <div className="text-muted-foreground break-words">{children}</div>}
      </div>
      <div className="flex flex-wrap items-center gap-2 empty:hidden">{running ? <WayOut name={name} operation={operation} /> : operation ? null : actions}</div>
      {operation?.state === "failed" && <Failed operation={operation} provider={provider} rescue={rescue} />}
      {below && <div className="basis-full">{below}</div>}
    </li>
  );
}

const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

function Progress({ operation: { label, line, percent, startedAt, state }, said }: { operation: Operation; said?: boolean }) {
  const seconds = useSeconds(startedAt);
  return (
    <div className="mt-0.5 text-muted-foreground">
      <div className="flex items-baseline gap-2">
        <Spinner size={14} className="translate-y-0.5" />
        <p role="status" className="min-w-0 break-words">{state === "stopping" ? "Stopping…" : said ? "" : label}{percent === undefined || said ? "" : ` ${percent}%`}</p>
        {seconds >= 3 && <span aria-hidden="true" className="text-xs tabular-nums">{clock(seconds)}</span>}
      </div>
      {percent !== undefined && <progress className="mt-1.5 max-w-72" max={100} value={percent} aria-label={label} />}
      {line && state !== "stopping" && <p title={line} className="mt-0.5 line-clamp-2 text-xs break-words">{line}</p>}
    </div>
  );
}

/** Cancel stops it at once. What can't be stopped can be left to finish by itself, once it takes longer than a moment. */
function WayOut({ name, operation }: { name: string; operation: Operation }) {
  const app = useApp(), seconds = useSeconds(operation.startedAt);
  if (operation.state === "stopping" || operation.way === "leave" && seconds < 3) return null;
  const label = operation.way === "leave" ? "Stop waiting" : "Cancel";
  return <Button size="sm" variant="outline" aria-label={`${label}: ${name}`} title={operation.way === "leave" ? "It goes on by itself." : undefined} onClick={() => app.operations.end(operation.key)}>{label}</Button>;
}

export function takeStep(app: App, step: NextStep, { again, provider }: { again: () => void; provider?: string }): (() => void) | undefined {
  switch (step) {
    case "retry": case "check": return again;
    case "sign-in": return provider === undefined ? () => app.open("home") : () => app.signIn(provider);
    case "apps": return () => app.open("apps");
    case "start": return () => void app.service.start();
    case "restart": return () => void app.service.restart();
    case "installer": return () => void app.updates.openInstaller();
    case "move": return () => void app.presence.move();
    case "open": return () => void app.presence.openInstalled();
    case "clear-service": return () => void app.service.remove();
    case "take-over": return () => app.takeOver();
    case "none": return undefined;
  }
}

function Failed({ operation, provider, rescue }: { operation: Operation } & Pick<RowProps, "provider" | "rescue">) {
  const app = useApp(), { title, text, next, label } = failureOf(operation.error, operation.failure), detail = refusalDetail(operation.error);
  const step = takeStep(app, next, { again: () => app.operations.again(operation.key), provider });
  const leave = () => app.operations.dismiss(operation.key);
  return (
    <div className="basis-full rounded-lg bg-muted px-3 py-2.5">
      <div role="alert" className="flex gap-2">
        <Icon icon={AlertCircleIcon} className="mt-0.5 text-destructive" />
        <div className="min-w-0"><p className="font-medium text-destructive">{title}</p><p className="break-words">{text}</p></div>
      </div>
      {detail && <Details>{detail}</Details>}
      <div className="mt-2 flex flex-wrap gap-2 pl-6">
        {rescue}
        {step && <Button size="sm" variant="outline" onClick={() => { if (next !== "retry" && next !== "check") leave(); step(); }}>{label}</Button>}
        <Button size="sm" variant="ghost" onClick={leave}>Dismiss</Button>
      </div>
    </div>
  );
}

export function Details({ children, id }: { children: string; id?: string }) {
  return (
    <details className="mt-1.5 pl-6">
      <summary className="w-fit rounded-md text-xs font-medium text-muted-foreground hover:text-foreground">Details</summary>
      <pre id={id} tabIndex={0} aria-label="Details" className="mt-1 max-h-48 overflow-auto rounded-lg border bg-card p-2 font-mono text-xs whitespace-pre-wrap">{children}</pre>
    </details>
  );
}
