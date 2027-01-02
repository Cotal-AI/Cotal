import { cardOnHome, findings, folderAction, folderStep, stopsAgents, type PlanButton } from "../fixes-model";
import type { HomeSurface } from "../home-surface";
import { useStore } from "../lib/react";
import { useApp } from "../lib/use-app";
import { COTAL_CLOUD_IDP, sameProvider } from "../model";
import type { Fix } from "../state/fixes";
import { Button } from "../ui/button";
import { Ask } from "./Ask";

export function FixQuestion({ fix, space }: { fix: Fix; space?: string }) {
  const app = useApp();
  const folder = fix.askingFolder ? folderStep(fix.plan) : undefined;
  if (folder?.change) return <Ask lead={folder.change} confirm={folderAction(app.facts.get().platform).confirm} harmless onConfirm={() => void app.fixes.chooseFolder(fix)} onCancel={() => app.fixes.dismiss()} />;
  if (!fix.asking || !fix.question || !fix.button) return null;
  return <Ask parts={fix.question} confirm={fix.button.confirm ?? fix.button.label} harmless={!stopsAgents(fix.plan)} onConfirm={() => void app.fixes.choose(space, fix)} onCancel={() => app.fixes.dismiss(space)} />;
}

/** Whether that card stands on Home under this headline. An account host that can't be reached is no trouble with the service. */
export const standsOnHome = (fix: Fix | undefined, { word, cause, action }: HomeSurface): boolean => fix !== undefined && cardOnHome(fix, { working: word === "Working" || cause === "account-retrying", connectors: action?.step === "connectors", signIn: action?.step === "sign-in" });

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
  // The button at the top of Home already signs in to one of them.
  const above = trouble && surface.action?.step === "sign-in" ? surface.action.provider ?? COTAL_CLOUD_IDP : undefined;
  const buttons = [...fix.button ? [fix.button] : [], ...fix.others].filter(({ act, provider }) => act !== "sign-in" || !above || !sameProvider(provider ?? COTAL_CLOUD_IDP, above));
  const press = ({ act, provider }: PlanButton) => {
    if (act === "apply") void app.fixes.choose("", fix);
    else if (act === "folder") void app.fixes.chooseFolder(fix);
    else if (act === "sign-in") app.signIn(provider);
    else if (act === "update") { app.open("settings"); void app.updates.check(); }
    else if (act === "reinstall") void app.updates.openInstaller();
    else void app.presence.move();
  };
  return (
    <section aria-label="What Cotal found" className="mt-5 rounded-xl border bg-card px-4 py-3">
      <ul className="grid gap-1">{(fix.waits ? [...fix.found, "Cotal looks again by itself."] : findings(fix.plan.steps, app.fixes.label)).map(line => <li key={line} className="max-w-[64ch] whitespace-pre-wrap break-words">{line}</li>)}</ul>
      {fix.asking ? <div className="mt-3"><FixQuestion fix={fix} /></div> : (
        <div className="mt-3 flex flex-wrap gap-2 empty:hidden">
          {buttons.map((button, at) => <Button key={`${button.act} ${button.provider ?? ""}`} size="sm" variant={at ? "outline" : "default"} onClick={() => press(button)}>{button.label}</Button>)}
          {!fix.waits && <Button size="sm" variant="outline" onClick={() => void app.fixes.check()}>Check again</Button>}
        </div>
      )}
    </section>
  );
}
