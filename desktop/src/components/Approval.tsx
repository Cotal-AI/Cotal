import { Copy01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { useState } from "react";
import { useStore } from "../lib/react";
import { useApp, useSeconds } from "../lib/use-app";
import { Button } from "../ui/button";
import { Icon } from "./Icon";

function Copy({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => void navigator.clipboard.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2_000); }, () => undefined);
  return <Button size="sm" variant="outline" aria-label={copied ? "Copied" : label} onClick={copy}><Icon icon={copied ? Tick02Icon : Copy01Icon} />{copied ? "Copied" : "Copy"}</Button>;
}

/** The page a sign-in waits for. It opened by itself; this is what the person needs when it didn't, or when it asks for the code. */
export function Approval({ provider }: { provider: string }) {
  const app = useApp(), approval = useStore(app.approvals).all[provider];
  const [opened] = useState(Date.now), passed = useSeconds(opened);
  if (!approval) return null;
  const left = approval.expiresAt === undefined ? undefined : Math.max(0, Math.ceil((approval.expiresAt - opened) / 1_000) - passed);
  return (
    <div className="rounded-lg bg-muted px-3 py-3">
      {approval.code && (
        <>
          <p>Enter this code if your browser asks for it.</p>
          <p className="mt-1 flex flex-wrap items-center gap-3"><span id="approval-code" className="font-mono text-[20px] font-semibold tracking-wider select-all">{approval.code}</span><Copy value={approval.code} label="Copy the code" /></p>
        </>
      )}
      {approval.opened === false && (
        <div className="mt-2">
          <p>Your browser didn't open. Open this link on any device:</p>
          <p className="mt-1 flex flex-wrap items-center gap-3"><span className="min-w-0 font-mono text-xs break-all select-all">{approval.url}</span><Copy value={approval.url} label="Copy the link" /></p>
        </div>
      )}
      <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button size="sm" variant="outline" onClick={() => void app.approvals.open(provider)}>Open approval page</Button>
        <span className="text-xs text-muted-foreground">{left === undefined ? "" : left ? `Expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}. ` : "The code has expired. Cancel, then sign in again. "}Don't share the link or the code.</span>
      </div>
    </div>
  );
}
