import claude from "../../../assets/agents/claude-code.svg";
import codex from "../../../assets/agents/codex.svg";
import hermes from "../../../assets/agents/hermes.png";
import jcode from "../../../assets/agents/jcode.png";
import opencode from "../../../assets/agents/opencode.svg";
import pi from "../../../assets/agents/pi.svg";
import { CommandLineIcon } from "@hugeicons/core-free-icons";
import { cn } from "cn";
import { appStatus, suggestedApp, usesUv, type AgentApp } from "../agent-apps-model";
import { Ask } from "../components/Ask";
import { FixCard } from "../components/FixCard";
import { Icon } from "../components/Icon";
import { Mark, type Tone } from "../components/Mark";
import { Group, Row } from "../components/Row";
import { useStore } from "../lib/react";
import { useApp, useOperation } from "../lib/use-app";
import { DaemonRefusal } from "../model";
import { appKey } from "../state/apps";
import { failureOf } from "../failures";
import { Button } from "../ui/button";

const LOGOS: Record<string, string> = { claude, codex, opencode, pi, jcode, hermes };
/** Marks that fill their own box, and so are drawn a little smaller than the others. */
const FULL = new Set(["opencode", "jcode", "hermes"]);
const TONES: Record<string, Tone> = { ready: "ok", installed: "ok", warn: "problem", missing: "off", off: "off" };

export function AgentApps() {
  const app = useApp(), { apps, error, management } = useStore(app.apps), notice = app.apps.notice(), check = useOperation("apps"), fixing = useOperation("fix");
  const fix = useStore(app.fixes).all[""];
  // The one to begin with, while there is none.
  const first = apps?.every(item => item.state === "missing") ? suggestedApp(apps) : undefined;
  const { title, text } = failureOf(error, "Your agent apps couldn't be read");
  return (
    <>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <h1 id="apps-title" tabIndex={-1} className="font-display text-title font-bold">Agent apps</h1>
        {check?.state === "failed" || !check ? <Button id="check-apps" size="sm" variant="outline" onClick={() => void app.apps.check()}>Check again</Button> : null}
      </header>
      <p className="mt-2 max-w-[60ch] text-muted-foreground">Your spaces run agents in these command-line apps. Cotal doesn't use the Claude and ChatGPT desktop apps yet.</p>
      {check && <Group label="Checking"><Row name="Agent apps" title="Looking at this computer" operation={check} /></Group>}
      {notice && (
        <div className="mt-5 rounded-xl border bg-card px-4 py-3">
          <p role="status" className="max-w-[64ch]">{notice}</p>
          {management === "other-copy" && !fix && !fixing && <Button size="sm" className="mt-3" onClick={() => app.takeOver()}>Use this app</Button>}
          {(management === "version-conflict" || management === "older-service") && <Button size="sm" className="mt-3" onClick={() => app.ask("restart")}>Restart background service</Button>}
        </div>
      )}
      {fixing && <Group label="Background service"><Row name="Background service" title="Background service" operation={fixing} /></Group>}
      <FixCard />
      {apps ? <Group label="Agent apps">{apps.map(item => <AppRow key={item.name} item={item} first={item === first} />)}</Group>
        : <Group label="Agent apps"><Row name="Agent apps" title={error ? title : "Reading your agent apps…"} media={error ? <Mark tone="problem" /> : undefined} actions={error && !check ? <Button size="sm" onClick={() => void app.apps.check()}>Try again</Button> : undefined}>{error ? text : undefined}</Row></Group>}
      <p className="mt-3 max-w-[64ch] text-muted-foreground">Each app comes from its maker's own installer and is installed for your user only.</p>
    </>
  );
}

function Logo({ item }: { item: AgentApp }) {
  const source = !item.package ? LOGOS[item.name] : undefined;
  return (
    <span className="grid size-9 shrink-0 place-items-center rounded-lg border bg-background">
      {source ? <img src={source} alt="" className={cn("object-contain", FULL.has(item.name) ? "size-5" : "size-6")} /> : <Icon icon={CommandLineIcon} size={20} />}
    </span>
  );
}

function AppRow({ item, first }: { item: AgentApp; first: boolean }) {
  const app = useApp(), { platform } = useStore(app.facts), { done, replace, pages, choose } = useStore(app.apps), operation = useOperation(appKey(item.name));
  const { tone, text, copy, note, action } = appStatus(item, platform, replace[item.name]), { name, title } = item, finished = done[name]?.text, spaces = choose[name], older = replace[name] || item.pendingCodexUpdate;
  const run = operation !== undefined && operation.state !== "failed", failed = operation?.state === "failed", recovery = operation?.error instanceof DaemonRefusal && operation.error.detail?.recovery === "folder";
  const act = () => {
    switch (action?.kind) {
      case "install": return void app.apps.install(item);
      case "replace": return void app.apps.install(item, true);
      case "download": return app.apps.openPage(name);
      case "sign-in": return void app.apps.signIn(item);
      case "check": return void app.apps.check();
      case "chats": return void app.setUpChats(item);
    }
  };
  const asks = !operation && action?.kind === "replace" && !item.pendingCodexUpdate && replace[name] !== undefined;
  return (
    <Row name={title} id={`app-${name}`} title={title} media={<Logo item={item} />} operation={operation}
      rescue={recovery && <Button size="sm" onClick={() => void app.apps.openCodexFolder()}>Open folder</Button>}
      actions={action && !asks && !spaces && <Button size="sm" variant={first || action.kind === "sign-in" || action.kind === "replace" ? "default" : "outline"} aria-label={`${action.label}: ${title}`} onClick={act}>{action.label}</Button>}
      below={asks ? <Ask confirm="Update Codex" harmless onConfirm={act} onCancel={() => app.apps.clear(name)}>{note ? `The older Codex is in ${note}.` : "Then this computer has one Codex again."}</Ask>
        : spaces && !operation ? <Ask lead={`Which space should your chats in ${title} use?`} choices={spaces.map(({ space, label }) => ({ value: space, label }))} confirm="Set up chats" harmless onConfirm={chosen => { const space = spaces.find(item => item.space === chosen); if (space) void app.apps.setUpChats(item, space); }} onCancel={() => app.apps.clear(name)} />
        : failed && older ? <p className="text-muted-foreground break-words">The older Codex is in {older}.</p>
        : run && pages[name] ? <div className="flex flex-wrap items-center gap-3 rounded-lg bg-muted px-3 py-2.5"><p className="min-w-0 flex-1 basis-56">Your browser opened its sign-in page.</p><Button size="sm" variant="outline" onClick={() => app.apps.openPage(name)}>Open it again</Button></div> : undefined}>
      <span className="flex items-start gap-1.5"><Mark tone={TONES[tone]!} className="mt-0.5" /><span className="min-w-0">{finished ?? text}{copy && <span className="block">{copy}</span>}{!finished && note && !asks && <span className="block">{note}</span>}{usesUv(item) && item.state !== "missing" && <span className="block">Cotal uses uv to set up Hermes when you start an agent.</span>}</span></span>
    </Row>
  );
}
