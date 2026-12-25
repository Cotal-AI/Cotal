import { cardOnHome, findings, stopsAgents } from "../fixes-model";
import type { HomeSurface } from "../home-surface";
import { useStore } from "../lib/react";
import { useApp } from "../lib/use-app";
import type { Fix } from "../state/fixes";
import { Button } from "../ui/button";
import { Ask } from "./Ask";

export function FixQuestion({ fix, space }: { fix: Fix; space?: string }) {
  const app = useApp();
  if (!fix.asking || !fix.question || !fix.button) return null;
  return <Ask parts={fix.question} confirm={fix.button.confirm ?? fix.button.label} harmless={!stopsAgents(fix.plan)} onConfirm={() => void app.fixes.choose(space, fix)} onCancel={() => app.fixes.dismiss(space)} />;
}

/** Whether that card stands on Home under this headline. */
export const standsOnHome = (fix: Fix | undefined, { word, action }: HomeSurface): boolean => fix !== undefined && cardOnHome(fix, { working: word === "Working", connectors: action?.step === "connectors" });

/** What Cotal found wrong with its service on this computer, and the button that puts it right. With `trouble`, on Home, it leaves out
 *  what the page says already. */
export function FixCard({ trouble }: { trouble?: boolean }) {
  const app = useApp(), { all: { "": fix }, unread } = useStore(app.fixes), { all } = useStore(app.operations), { surface } = useStore(app.home);
  useStore(app.spaces); // What was found can be older than the spaces' own names.
  if ([all.fix, all.service].some(operation => operation && operation.state !== "failed")) return null;
  if (!fix) return trouble || unread === undefined || all.fix ? null : (
    <section aria-label="What Cotal found" className="mt-5 rounded-xl border bg-card px-4 py-3">
      <p>Cotal couldn't check whether something is wrong with the background service.</p>
      <Button size="sm" variant="outline" className="mt-3" onClick={() => void app.fixes.check()}>Try again</Button>
    </section>
  );
  if (trouble && !standsOnHome(fix, surface)) return null;
  const { button } = fix;
  // The button at the top of Home already signs in.
  if (button?.act === "sign-in" && surface.action?.step === "sign-in") return null;
  const act = () => {
    if (button?.act === "apply") void app.fixes.choose("", fix);
    else if (button?.act === "sign-in") app.signIn(button.provider);
    else if (button?.act === "update") { app.open("settings"); void app.updates.check(); }
    else if (button?.act === "reinstall") void app.updates.openInstaller();
    else if (button?.act === "move") void app.presence.move();
  };
  return (
    <section aria-label="What Cotal found" className="mt-5 rounded-xl border bg-card px-4 py-3">
      <ul className="grid gap-1">{(fix.waits ? [...fix.found, "Cotal looks again by itself."] : findings(fix.plan.steps, app.fixes.label)).map(line => <li key={line} className="max-w-[64ch] break-words">{line}</li>)}</ul>
      {fix.asking ? <div className="mt-3"><FixQuestion fix={fix} /></div> : (
        <div className="mt-3 flex flex-wrap gap-2">
          {button && <Button size="sm" onClick={act}>{button.label}</Button>}
          <Button size="sm" variant="outline" onClick={() => void app.fixes.check()}>Check again</Button>
        </div>
      )}
    </section>
  );
}
