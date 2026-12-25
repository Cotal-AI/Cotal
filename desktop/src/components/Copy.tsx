import { Copy01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { useState } from "react";
import { Button } from "../ui/button";
import { Icon } from "./Icon";

/** Puts text on the clipboard, and says so when the computer doesn't allow it. The text itself stands beside the button. */
export function Copy({ value, label = "Copy", name = label }: { value: string; label?: string; /** Its whole name, where `label` leaves open what is copied. */ name?: string }) {
  const [result, setResult] = useState<"copied" | "refused">(), copied = result === "copied";
  const copy = () => void navigator.clipboard.writeText(value).then(() => { setResult("copied"); setTimeout(() => setResult(now => now === "copied" ? undefined : now), 2_000); }, () => setResult("refused"));
  return (
    <>
      <Button size="sm" variant="outline" aria-label={copied ? "Copied" : name} onClick={copy}><Icon icon={copied ? Tick02Icon : Copy01Icon} />{copied ? "Copied" : label}</Button>
      <span role="status" className="text-xs text-destructive empty:hidden">{result === "refused" ? "It wasn't copied. Select the text and copy it yourself." : ""}</span>
    </>
  );
}
