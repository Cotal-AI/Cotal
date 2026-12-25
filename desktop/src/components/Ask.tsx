import { useEffect, useId, useRef, type ReactNode } from "react";
import { Button } from "../ui/button";

/** A question in its place on the page, before something that can't be undone. Nothing else waits for the answer. */
export function Ask({ lead, items, confirm, cancel = "Cancel", harmless, onConfirm, onCancel, children }: {
  lead?: string; children: ReactNode; items?: readonly string[]; confirm: string; cancel?: string; harmless?: boolean; onConfirm: () => void; onCancel: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null), text = useId();
  useEffect(() => { ref.current?.focus(); ref.current?.scrollIntoView({ block: "nearest" }); }, []);
  return (
    <div ref={ref} role="group" tabIndex={-1} aria-labelledby={text} onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); onCancel(); } }}
      className="rounded-lg border border-foreground bg-background px-3 py-2.5">
      <div id={text}>
        {lead && <p className="font-medium">{lead}</p>}
        <p className="max-w-[64ch] break-words">{children}</p>
        {items && items.length > 0 && <ul className="mt-1.5 max-h-40 list-disc overflow-auto pl-5">{items.map((item, i) => <li key={i} className="break-words">{item}</li>)}</ul>}
      </div>
      <div className="mt-2.5 flex flex-wrap gap-2">
        <Button size="sm" variant={harmless ? "default" : "destructive"} onClick={onConfirm}>{confirm}</Button>
        <Button size="sm" variant="outline" onClick={onCancel}>{cancel}</Button>
      </div>
    </div>
  );
}
