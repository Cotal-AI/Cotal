import { useId, useState } from "react";
import { typedProvider } from "../model";
import { useApp, useFirstField } from "../lib/use-app";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

/** Signing in to a Cotal server that isn't Cotal Cloud. */
export function HostForm({ onClose }: { onClose: () => void }) {
  const app = useApp(), id = useId(), field = useFirstField(), [error, setError] = useState("");
  const submit = (address: string) => {
    try { app.signIn(typedProvider(address)); onClose(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  return (
    <form noValidate onSubmit={event => { event.preventDefault(); submit(String(new FormData(event.currentTarget).get("host"))); }}
      onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
      <label htmlFor={id} className="block font-medium">Web address</label>
      <Input ref={field} id={id} name="host" type="url" autoComplete="url" placeholder="cotal.example.com" className="mt-1 max-w-96 border-input bg-card" aria-invalid={error ? true : undefined} aria-describedby={`${id}-help`} />
      <p id={`${id}-help`} className={error ? "mt-1 text-destructive" : "mt-1 text-muted-foreground"} role={error ? "alert" : undefined}>{error || "The address where you open Cotal in your browser."}</p>
      <div className="mt-2.5 flex gap-2"><Button size="sm" type="submit">Sign in</Button><Button size="sm" variant="outline" onClick={onClose}>Cancel</Button></div>
    </form>
  );
}
