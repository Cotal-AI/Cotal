import { AlertCircleIcon } from "@hugeicons/core-free-icons";
import { cn } from "cn";
import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { refusalDetail } from "../agent-apps-model";
import { failureOf } from "../failures";
import type { Operation } from "../lib/operations";
import { useApp, useKeptFocus, useSeconds } from "../lib/use-app";
import { takeStep } from "../next-step";
import { Button } from "../ui/button";
import { Icon, Spinner } from "./Icon";

/** A titled list of rows. */
export function Group({ title, label, id, action, note, children }: { title?: string; /** Its name where no title is drawn. */ label?: string; id?: string; action?: ReactNode; note?: ReactNode; children?: ReactNode }) {
  const heading = useId();
  const ref = useRef<HTMLElement>(null), titleRef = useRef<HTMLHeadingElement>(null);
  useKeptFocus(ref, titleRef, true);
  return (
    <section ref={ref} tabIndex={title ? undefined : -1} aria-labelledby={title ? heading : undefined} aria-label={label} id={id} className="mt-7">
      {(title || action) && (
        <div className="mb-2 flex min-h-7 items-center justify-between gap-3">
          {title && <h2 ref={titleRef} id={heading} tabIndex={-1} className="font-semibold">{title}</h2>}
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
  /** What stands in the row whatever runs, such as its switch. Where the buttons stand under a long text it comes first, so it keeps
   *  its place when the others go and the second click of a double click never meets it. Elsewhere it ends the row. */
  control?: ReactNode;
  operation?: Operation;
  /** Whose sign-in a failure may ask for. */
  provider?: string;
  /** The space the row is about, which a move to Applications goes on with. */
  space?: string;
  /** A button of its own for how this failed, beside the usual one. */
  rescue?: ReactNode;
  /** The one thing that helps with this failure, in place of the usual button. */
  instead?: ReactNode;
  /** A question or a page that waits for the person. */
  below?: ReactNode;
  /** Its text takes several lines, so it gets the whole width and the buttons stand under it. */
  long?: boolean;
  marked?: boolean;
  /** The how manieth time the person asked to be led to this row. */
  shown?: number;
  /** The title already says what runs. */
  said?: boolean;
}

const LIT_MS = 1_500;

/** One thing, and what runs for it. The row shows its own progress and its own way out, and never holds up another one. */
export function Row({ name, title, id, media, children, actions, control, operation, provider, space, rescue, instead, below, long, marked, shown, said }: RowProps) {
  const ref = useRef<HTMLLIElement>(null), [lit, setLit] = useState(false);
  const titleRef = useRef<HTMLDivElement>(null);
  useKeptFocus(ref, titleRef);
  useEffect(() => { if (marked) ref.current?.scrollIntoView({ block: "nearest" }); }, [marked]);
  useEffect(() => {
    if (!shown) return;
    ref.current?.focus({ preventScroll: true });
    ref.current?.scrollIntoView({ block: "center" });
    setLit(true);
    const timer = setTimeout(() => setLit(false), LIT_MS);
    return () => clearTimeout(timer);
  }, [shown]);
  const running = operation !== undefined && operation.state !== "failed";
  return (
    <li ref={ref} id={id} tabIndex={shown ? -1 : undefined} data-row={name} data-operation={running ? operation.key : undefined} data-started={running ? operation.startedAt : undefined} className={cn("flex flex-wrap items-center gap-x-3 gap-y-2.5 px-4 py-3", (marked || lit) && "shadow-[inset_0_0_0_2px_var(--color-gold)] first:rounded-t-xl last:rounded-b-xl")}>
      {media}
      <div className={cn("min-w-0 flex-1", long ? "basis-full" : "basis-56")}>
        <div ref={titleRef} tabIndex={-1} className="font-medium break-words">{title}</div>
        {running ? <Progress operation={operation} said={said} /> : children && <div className="text-muted-foreground break-words">{children}</div>}
      </div>
      <div className="flex flex-wrap items-center gap-2 empty:hidden">{long && control}{running ? <WayOut name={name} operation={operation} /> : operation ? null : actions}{!long && control}</div>
      {operation?.state === "failed" && <Failed operation={operation} provider={provider} space={space} rescue={rescue} instead={instead} />}
      {below && <div className="basis-full">{below}</div>}
    </li>
  );
}

/** How long something has gone on, once that is more than a moment. */
export function Elapsed({ since }: { since: number }) {
  const seconds = useSeconds(since);
  return seconds < 3 ? null : <span aria-hidden="true" className="text-xs tabular-nums">{clock(seconds)} so far</span>;
}

/** When something is tried again by itself. */
export function NextTry({ at }: { at: number }) {
  useSeconds(0);
  const left = Math.ceil((at - Date.now()) / 1_000);
  return left > 0 ? <>Trying again in <span className="tabular-nums">{clock(left)}</span>.</> : <>Trying again now…</>;
}

const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

function Progress({ operation: { label, line, percent, startedAt, state }, said }: { operation: Operation; said?: boolean }) {
  return (
    <div className="mt-0.5 text-muted-foreground">
      <div className="flex items-baseline gap-2">
        <Spinner size={14} className="translate-y-0.5" />
        <p role="status" className="min-w-0 break-words">{state === "stopping" ? "Stopping…" : said ? "" : label}{percent === undefined || said ? "" : ` ${percent}%`}</p>
        <Elapsed since={startedAt} />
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
  const label = operation.way === "leave" ? "Finish in background" : "Cancel";
  return <Button key={operation.way} size="sm" variant="outline" aria-label={`${label}: ${name}`} onClick={() => app.operations.end(operation.key)}>{label}</Button>;
}

function Failed({ operation, provider, space, rescue, instead }: { operation: Operation } & Pick<RowProps, "provider" | "space" | "rescue" | "instead">) {
  const app = useApp(), { title, text, next, label } = failureOf(operation.error, operation.failure), detail = refusalDetail(operation.error);
  // A move that is tried once more still knows what it was for.
  const leave = () => app.operations.dismiss(operation.key), way = next === "move" && operation.key === "move" ? "retry" : next, stays = ["retry", "check", "restart", "clear-service"].includes(way);
  const step = takeStep(app, way, { again: () => app.operations.again(operation.key), answered: leave, provider, space });
  return (
    <div className="basis-full rounded-lg bg-muted px-3 py-2.5">
      <div role="alert" className="flex gap-2">
        <Icon icon={AlertCircleIcon} className="mt-0.5 text-destructive" />
        <div className="min-w-0"><p className="font-medium text-destructive">{title}</p><p className="break-words">{text}</p></div>
      </div>
      {detail && <Details>{detail}</Details>}
      <div className="mt-2 flex flex-wrap gap-2 pl-6">
        {rescue}
        {instead !== undefined ? <Fragment key="instead">{instead}</Fragment> : (step && <Button key={way} size="sm" variant="outline" onClick={() => { if (!stays) leave(); step(); }}>{label}</Button>)}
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
