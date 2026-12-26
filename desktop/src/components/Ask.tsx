import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Part } from "../question";
import { Button } from "../ui/button";

/** One of several answers, where the question leaves more open than yes or no. */
export interface Choice { readonly value: string; readonly label: string }

/** A question in its place on the page, before something that can't be undone. Nothing else waits for the answer. */
export function Ask({ lead, items, parts, choices, confirm, cancel = "Cancel", harmless, onConfirm, onCancel, children }: {
  lead?: string; children?: ReactNode; items?: readonly string[]; /** More than one thing to say, instead of `children` and `items`. */ parts?: readonly Part[]; /** The first one is chosen unless the person picks another. */ choices?: readonly Choice[];
  confirm: string; cancel?: string; harmless?: boolean; onConfirm: (chosen: string) => void; onCancel: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null), text = useId(), said: readonly { text: ReactNode; items?: readonly string[] }[] = parts ?? [{ text: children, items }];
  // An answer that is taken off the list while the question is open leaves none chosen, and never another one than the person saw.
  const [picked, setPicked] = useState(choices?.[0]?.value), chosen = choices?.find(({ value }) => value === picked)?.value ?? "";
  // Before the row looks for a button to give the focus to, so a key that is still held down reaches none.
  useLayoutEffect(() => { ref.current?.focus(); ref.current?.scrollIntoView({ block: "nearest" }); }, []);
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
      {choices && (
        <div role="radiogroup" aria-labelledby={text} className="mt-1.5 grid max-h-48 gap-0.5 overflow-auto">
          {choices.map(({ value, label }) => (
            <label key={value} className="flex min-h-7 items-center gap-2 rounded-md px-1 hover:bg-muted">
              <input type="radio" name={text} value={value} checked={value === chosen} onChange={() => setPicked(value)} className="size-4 shrink-0 accent-foreground" />
              <span className="min-w-0 break-words">{label}</span>
            </label>
          ))}
        </div>
      )}
      <div className="mt-2.5 flex flex-wrap gap-2">
        <Button size="sm" variant={harmless ? "default" : "destructive"} disabled={choices !== undefined && !chosen} onClick={() => onConfirm(chosen)}>{confirm}</Button>
        <Button size="sm" variant="outline" onClick={onCancel}>{cancel}</Button>
      </div>
    </div>
  );
}
