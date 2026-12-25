import { findings, stopsAgents } from "../fixes-model";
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

/** What Cotal found wrong with its service on this computer, and the button that puts it right. */
export function FixCard() {
  const app = useApp(), fix = useStore(app.fixes).all[""], { all } = useStore(app.operations), { surface } = useStore(app.home);
  useStore(app.spaces); // What was found can be older than the spaces' own names.
  if (!fix || [all.fix, all.service].some(operation => operation && operation.state !== "failed")) return null;
  const { button } = fix;
  // The button at the top of Home already signs in.
  if (button?.act === "sign-in" && surface.action?.step === "sign-in") return null;
  const act = () => {
    if (button?.act === "apply") void app.fixes.choose("", fix);
    else if (button?.act === "sign-in") app.signIn(button.provider ?? app.home.get().surface.action?.provider ?? "");
    else if (button?.act === "update") app.open("settings");
    else if (button?.act === "reinstall") void app.updates.openInstaller();
    else if (button?.act === "move") void app.presence.move();
  };
  return (
    <section aria-label="What Cotal found" className="mt-5 rounded-xl border bg-card px-4 py-3">
      <ul className="grid gap-1">{findings(fix.plan.steps, app.fixes.label).map(line => <li key={line} className="max-w-[64ch] break-words">{line}</li>)}</ul>
      {fix.asking ? <div className="mt-3"><FixQuestion fix={fix} /></div> : (
        <div className="mt-3 flex flex-wrap gap-2">
          {button && <Button size="sm" onClick={act}>{button.label}</Button>}
          <Button size="sm" variant="outline" onClick={() => void app.fixes.look().catch(error => app.tell(String(error), true))}>Check again</Button>
        </div>
      )}
    </section>
  );
}
