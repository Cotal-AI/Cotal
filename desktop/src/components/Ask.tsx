import { useEffect, useId, useRef, type ReactNode } from "react";
import type { Part } from "../question";
import { Button } from "../ui/button";

/** A question in its place on the page, before something that can't be undone. Nothing else waits for the answer. */
export function Ask({ lead, items, parts, confirm, cancel = "Cancel", harmless, onConfirm, onCancel, children }: {
  lead?: string; children?: ReactNode; items?: readonly string[]; /** More than one thing to say, instead of `children` and `items`. */ parts?: readonly Part[]; confirm: string; cancel?: string; harmless?: boolean; onConfirm: () => void; onCancel: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null), text = useId(), said: readonly { text: ReactNode; items?: readonly string[] }[] = parts ?? [{ text: children, items }];
  useEffect(() => { ref.current?.focus(); ref.current?.scrollIntoView({ block: "nearest" }); }, []);
  return (
    <div ref={ref} role="group" tabIndex={-1} aria-labelledby={text} onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); onCancel(); } }}
      className="rounded-lg border border-foreground bg-background px-3 py-2.5">
      <div id={text} aria-live="polite">
        {lead && <p className="font-medium">{lead}</p>}
        {said.map((part, i) => (
          <div key={i} className={i > 0 ? "mt-2" : undefined}>
            <p className="max-w-[64ch] break-words">{part.text}</p>
            {part.items && part.items.length > 0 && <ul className="mt-1.5 max-h-40 list-disc overflow-auto pl-5">{part.items.map((item, at) => <li key={at} className="break-words">{item}</li>)}</ul>}
          </div>
        ))}
      </div>
      <div className="mt-2.5 flex flex-wrap gap-2">
        <Button size="sm" variant={harmless ? "default" : "destructive"} onClick={onConfirm}>{confirm}</Button>
        <Button size="sm" variant="outline" onClick={onCancel}>{cancel}</Button>
      </div>
    </div>
  );
}
