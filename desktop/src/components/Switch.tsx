/** A labelled on/off choice that takes effect at once. A `busy` one shows where it is going and takes no other answer until it is there. It
 *  keeps the keyboard focus meanwhile. */
export function Switch({ id, label, on, busy, onChange }: { id?: string; label: string; on: boolean; busy?: boolean; onChange: (on: boolean) => void }) {
  return (
    <span className="relative inline-grid h-7 w-10 shrink-0 place-items-center">
      <input id={id} type="checkbox" role="switch" aria-label={label} aria-disabled={busy || undefined} checked={on} onChange={event => { if (!busy) onChange(event.target.checked); }}
        className="peer absolute inset-0 m-0 size-full appearance-none rounded-full" />
      <span aria-hidden="true" className="pointer-events-none flex h-5 w-9 items-center rounded-full border border-foreground bg-card p-0.5 transition-colors before:size-3.5 before:rounded-full before:bg-muted-foreground before:transition-transform peer-checked:bg-foreground peer-checked:before:translate-x-4 peer-checked:before:bg-card peer-aria-disabled:opacity-50" />
    </span>
  );
}
