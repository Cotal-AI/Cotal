import claude from "../../../assets/agents/claude-code.svg";
import codex from "../../../assets/agents/codex.svg";
import hermes from "../../../assets/agents/hermes.png";
import jcode from "../../../assets/agents/jcode.png";
import opencode from "../../../assets/agents/opencode.svg";
import pi from "../../../assets/agents/pi.svg";
import { CommandLineIcon } from "@hugeicons/core-free-icons";
import { cn } from "cn";
import { useState } from "react";
import { applicationName, shownAgentName } from "../agents";
import { suggestedApp, usesUv, type AgentApp, type OwnSignIn } from "../agent-apps-model";
import { Ask } from "../components/Ask";
import { Copy } from "../components/Copy";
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
  const app = useApp(), { apps, error, management } = useStore(app.apps), notice = app.apps.notice(), check = useOperation("apps"), fixing = useOperation("fix"), { platform } = useStore(app.facts);
  const fix = useStore(app.fixes).all[""];
  // The one to begin with, while there is none that the spaces could use.
  const first = apps?.every(item => item.state === "missing" || item.unmanaged) ? suggestedApp(apps) : undefined;
  const { title, text } = failureOf(error, "Your agent apps couldn't be read");
  return (
    <div id="agent-apps">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <h1 id="apps-title" tabIndex={-1} className="font-display text-title font-bold">Agent apps</h1>
        {check?.state === "failed" || !check ? <Button id="check-apps" size="sm" variant="outline" onClick={() => void app.apps.check()}>Check again</Button> : null}
      </header>
      <p className="mt-2 max-w-[60ch] text-muted-foreground">{platform === "win32"
        ? "Your spaces run agents in these command-line apps. If Claude Code isn't installed, Cotal uses the one inside the Claude desktop app. If Codex isn't installed, install it below. Windows doesn't let other programs run the one inside the ChatGPT desktop app."
        : "Your spaces run agents in these command-line apps. If Claude Code or Codex isn't installed, Cotal uses the one inside the Claude or ChatGPT desktop app."}</p>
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
      <p className="mt-3 max-w-[64ch] text-muted-foreground">Each app comes from its maker's own installer and is installed only for you on this computer.</p>
    </div>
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

/** A command for the person's own terminal. Cotal doesn't run it. */
function Command({ title, value, name }: { title: string; value: string; name: string }) {
  return (
    <div className="grid justify-items-start gap-1.5">
      <p>{title}</p>
      <code className="font-mono text-xs break-all whitespace-pre-wrap select-all">{value}</code>
      <Copy value={value} name={name} />
    </div>
  );
}

/** What an agent needs to start where Windows keeps it from the person's own sign-in. */
const OWN_SIGN_IN_PAGE = "https://docs.cotal.ai/docs/connect-codex/#own-sign-in";

function AppRow({ item, first }: { item: AgentApp; first: boolean }) {
  const app = useApp(), { replace, pages, choose, signedOut } = useStore(app.apps), operation = useOperation(appKey(item.name));
  useStore(app.facts);
  const { phase } = useStore(app.service);
  // The spaces to choose from are the ones on Home at this moment.
  useStore(app.home);
  const { tone, text, copy, obstacle, note, action } = app.apps.status(item), { name, title } = item, finished = app.apps.finished(item), older = replace[name] || item.pendingCodexUpdate;
  const [review, setReview] = useState<ReturnType<typeof app.agents.review>>();
  const [more, setMore] = useState(false);
  const [reviewing, setReviewing] = useState<"sign-out" | "remove">();
  const [checkingReview, setCheckingReview] = useState(false);
  const [leaving, setLeaving] = useState<string>();
  const checked = signedOut[name];
  const result = item.state === "signed-in" && !checked?.remaining.length ? undefined : checked;
  const visible = app.agents.inventory();
  const reviewed = reviewing === "remove" ? app.agents.review(applicationName(name)) : review;
  const own = item.ownSignIns ?? [], ownAsked = own.find(({ id }) => id === leaving), serves = (one: OwnSignIn, agent: { space: string; lifecycleUid?: string }) => one.lifecycleUid !== undefined && agent.space === one.space && agent.lifecycleUid === one.lifecycleUid;
  // An agent with a sign-in of its own goes on when the person signs out.
  const targets = reviewed?.agents.filter(agent => agent.application === applicationName(name) && agent.state === "running" && !(reviewing === "sign-out" && own.some(one => serves(one, agent)))) ?? [];
  const reviewUnreadable = !reviewed || !reviewed.available || (reviewing === "remove" && phase !== "ready")
    || reviewed.unreadable.length > 0 || reviewed.starting.length > 0 || (reviewing === "sign-out" && targets.some(agent => !agent.lifecycleUid));
  const leftRunning = visible?.agents.filter(agent => result?.running.some(target => target.space === agent.space && target.lifecycleUid === agent.lifecycleUid)) ?? [];
  const installed = item.state !== "missing" && !item.desktopApp;
  const canSignOut = item.signOut === true && installed;
  const offerSignOut = canSignOut && item.state !== "signed-out";
  const canUpdate = installed && item.update === true && !item.unmanaged, canRemove = installed && item.remove === true;
  const hasMore = offerSignOut || canUpdate || canRemove;
  const activeReview = reviewing === "remove" ? canRemove : reviewing === "sign-out" && offerSignOut;
  const controls = `app-${name}-actions`;
  const closeMore = () => { setMore(false); setReviewing(undefined); setReview(undefined); setLeaving(undefined); };
  // Where nobody can say that the agent doesn't run, the question is the one about an agent that does.
  const ownRuns = ownAsked?.lifecycleUid !== undefined && (!visible?.available || visible.unreadable.includes(ownAsked.space) || visible.agents.some(agent => agent.state === "running" && serves(ownAsked, agent)));
  const askSignOut = () => {
    setReviewing("sign-out");
    setReview(app.agents.review(applicationName(name)));
  };
  const checkReview = async () => {
    setCheckingReview(true);
    try { if (await app.service.read() && reviewing === "sign-out") setReview(current => current && app.agents.review(applicationName(name))); }
    finally { setCheckingReview(false); }
  };
  const spaces = !operation && choose[name] && action?.kind === "chats" ? app.apps.spaces(item).list : [];
  const run = operation !== undefined && operation.state !== "failed", failed = operation?.state === "failed", folder = operation?.error instanceof DaemonRefusal && operation.error.detail?.recovery === "folder";
  const act = () => {
    closeMore();
    switch (action?.kind) {
      case "install": return void app.apps.install(item);
      case "replace": return void app.apps.install(item, true);
      case "download": return app.apps.openPage(name);
      case "sign-in": return void app.apps.signIn(item);
      case "check": return void app.apps.check(name);
      case "chats": return void app.apps.setUpChats(item);
    }
  };
  const asks = !operation && action?.kind === "replace" && !item.pendingCodexUpdate && replace[name] !== undefined;
  // The way out gives way to whatever else goes on in the row. The reason then stands with the other lines.
  const blocked = !operation && !asks && !spaces.length && (obstacle?.setting || obstacle?.command) ? obstacle : undefined;
  return (
    <Row name={title} id={`app-${name}`} title={<>{title}{item.maker && <span className="ml-2 font-normal text-muted-foreground">{item.maker}</span>}</>} media={<Logo item={item} />} operation={operation}
      instead={folder && <Button size="sm" onClick={() => void app.apps.openCodexFolder(item)}>Open folder</Button> || undefined}
      actions={!asks && !spaces.length && <>
        {action && <Button key={action.kind} size="sm" variant={first || action.kind === "sign-in" || action.kind === "replace" ? "default" : "outline"} aria-label={`${action.label}: ${title}`} onClick={act}>{action.label}</Button>}
        {hasMore && !activeReview && !operation && <Button size="sm" variant="ghost" aria-label={`More: ${title}`} aria-expanded={more} aria-controls={more ? controls : undefined} onClick={() => more ? closeMore() : setMore(true)}>More</Button>}
        {canSignOut && !activeReview && !operation && result && (result.remaining.length > 0 || result.inventoryUnknown || result.running.length > 0) && <Button size="sm" variant="outline" onClick={() => void app.apps.signOut(item)}>Check again</Button>}
      </>}
      below={!operation && ownAsked ? <Ask lead={`Sign out of ${title} for ${shownAgentName(ownAsked.agent)}?`} confirm={ownRuns ? "End the agent and sign out" : "Sign out"} onConfirm={() => {
          closeMore();
          void app.apps.signOutOwn(item, ownAsked);
        }} onCancel={closeMore}>
          {ownRuns ? `This ends ${shownAgentName(ownAsked.agent)} and its conversation for good.` : `${shownAgentName(ownAsked.agent)} isn't running now. Without this sign-in it can't go on with its conversation.`} Cotal deletes the sign-in from this computer. {item.maker ? `It doesn't end it at ${item.maker}. ` : ""}Your own {title} sign-in stays.
        </Ask>
        : !operation && activeReview ? reviewUnreadable ? <div role="status" className="flex flex-wrap items-center gap-3 rounded-lg bg-muted px-3 py-2.5">
          <p className="min-w-0 flex-1 basis-56">Cotal can't confirm which agents are running, so it can't {reviewing === "remove" ? `remove ${title}` : "sign out"} yet.</p>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={checkingReview} onClick={() => void checkReview()}>{checkingReview ? "Checking…" : "Check again"}</Button>
            <Button size="sm" variant="outline" onClick={closeMore}>Close</Button>
          </div>
        </div>
        : reviewing === "remove" ? targets.length ? <div role="status" className="flex flex-wrap items-center gap-3 rounded-lg bg-muted px-3 py-2.5">
          <p className="min-w-0 flex-1 basis-56">Stop {targets.map(agent => shownAgentName(agent.name)).join(", ")} first, then remove {title}.</p>
          <Button size="sm" variant="outline" onClick={closeMore}>Close</Button>
        </div> : <Ask lead={`Remove ${title} from this computer?`} confirm="Remove" onConfirm={() => {
          closeMore();
          void app.apps.maintain(item, "remove");
        }} onCancel={closeMore}>If {title} is open in a terminal, close it first. Your sign-in, settings and chats stay.</Ask>
        : <Ask lead={`Sign out of ${title} on this computer?`} confirm={targets.length > 1 ? "Stop the agents and sign out" : targets.length ? "Stop the agent and sign out" : "Sign out"} onConfirm={() => {
          closeMore();
          void app.apps.signOut(item, targets.map(({ space, lifecycleUid }) => ({ space, lifecycleUid: lifecycleUid! })));
        }} onCancel={closeMore}>
          This also signs you out in your own terminal. {targets.length ? `Cotal will stop ${targets.map(agent => shownAgentName(agent.name)).join(", ")} before signing out. ` : ""}{name === "codex" ? `OpenAI may also sign you out of Codex on your other computers. ${own.length ? "It may also end the sign-ins that agents have for themselves. " : ""}Sign-ins for tools you added to Codex stay. ` : ""}{name === "claude" ? "Signing out also deletes your sign-ins for tools you added to Claude Code, and the secrets of its plugins. Some of those tools may sign you out on your other computers too. " : ""}To use another account, sign in again afterwards.
        </Ask>
        : asks ? <Ask confirm="Update Codex" harmless onConfirm={act} onCancel={() => app.apps.clear(name)}>{note ? `The older Codex is in ${note}.` : "Then this computer has one Codex again."}</Ask>
        : spaces.length ? <Ask lead={`Which space should your chats in ${title} use?`} choices={spaces.map(({ space, label }) => ({ value: space, label }))} confirm="Set up chats" harmless onConfirm={chosen => void app.apps.setUpChats(item, chosen)} onCancel={() => app.apps.clear(name)} />
        : more && hasMore && !operation ? <div id={controls} role="group" aria-label={`${title} actions`} className="flex flex-wrap gap-2 rounded-lg bg-muted px-3 py-2.5" onKeyDown={event => { if (event.key === "Escape") closeMore(); }}>
          {canUpdate && <Button size="sm" variant="outline" aria-label={`Update: ${title}`} onClick={() => { closeMore(); void app.apps.maintain(item, "update"); }}>Update</Button>}
          {offerSignOut && <Button size="sm" variant="outline" aria-label={`Sign out: ${title}`} onClick={askSignOut}>Sign out</Button>}
          {canRemove && <Button size="sm" variant="outline" aria-label={`Remove: ${title}`} onClick={() => setReviewing("remove")}>Remove</Button>}
          <Button size="sm" variant="outline" onClick={closeMore}>Close</Button>
          {canUpdate && item.removeAfterUpdate && <p className="basis-full text-muted-foreground">{title} changed since Cotal installed it. After an update here, you can also remove it.</p>}
        </div>
        : failed && older ? <p className="text-muted-foreground break-words">The older Codex is in {older}.</p>
        : run && pages[name] ? <div className="flex flex-wrap items-center gap-3 rounded-lg bg-muted px-3 py-2.5"><p className="min-w-0 flex-1 basis-56">Your browser opened its sign-in page.</p><Button size="sm" variant="outline" onClick={() => app.apps.openPage(name)}>Open it again</Button></div>
        : blocked?.command ? (
          <div className="grid gap-3 rounded-lg bg-muted px-3 py-2.5">
            <p>{blocked.reason}</p>
            <Command title={`An administrator can allow it with this command in a terminal. ${blocked.command.effect}`} value={blocked.command.run} name={`Copy the command that allows it: ${title}`} />
            <Command title="Then choose Check again. To take it back later, run this:" value={blocked.command.undo} name={`Copy the command that takes it back: ${title}`} />
          </div>
        ) : blocked ? (
          <div className="flex flex-wrap items-center gap-3 rounded-lg bg-muted px-3 py-2.5">
            <div className="min-w-0 flex-1 basis-56 space-y-1">
              <p>{blocked.reason}</p>
              <p className="text-muted-foreground">Developer Mode allows more than Cotal needs, and your organization may block this setting. Opening Settings changes nothing.</p>
              {name === "codex" && <p>Or start an agent with a Codex sign-in of its own. <Button size="sm" variant="link" className="h-auto px-0" onClick={() => app.browse(OWN_SIGN_IN_PAGE)}>See how</Button></p>}
            </div>
            <Button size="sm" aria-label={`Open Windows Settings: ${title}`} onClick={() => app.apps.openDeveloperSettings()}>Open Windows Settings</Button>
          </div>
        ) : undefined}>
      <div className="flex items-start gap-1.5">
        <Mark tone={TONES[tone]!} className="mt-0.5" />
        <div className="min-w-0">
          {finished && <p className="text-foreground">{finished}</p>}
          {item.desktopApp && item.state === "signed-in" && <p>To sign out, use the {item.desktopApp} desktop app.</p>}
          {result && <div role="status">
            <p>{result.remaining.length || result.inventoryUnknown || result.running.length ? "Sign-out is incomplete." : `Signed out here.${name === "claude" ? " If Claude Code couldn't reach Anthropic, the old sign-in may still work until you end it at claude.ai/settings/claude-code." : ""}`}</p>
            {result.remaining.map(label => <p key={label}>Still signed in or unconfirmed: {label}.</p>)}
            {result.inventoryUnknown && <p>{result.inventoryNotice ?? "Cotal couldn't confirm which agents are still running."}</p>}
            {leftRunning.map(agent => (
              <div key={agent.lifecycleUid} className="flex flex-wrap items-center gap-3">
                <p className="min-w-0 flex-1 basis-56">{shownAgentName(agent.name)} is still running and may keep the sign-in it already read.</p>
                <Button size="sm" variant="outline" aria-label={`Stop ${shownAgentName(agent.name)}`} onClick={() => void app.agents.stop(agent)}>Stop</Button>
              </div>
            ))}
            {leftRunning.length < result.running.length && <p>An agent may still have the sign-in it already read. Check the agents on this computer.</p>}
          </div>}
          {own.map(one => (
            <div key={one.id} className="flex flex-wrap items-center gap-3">
              <p className="min-w-0 flex-1 basis-56">{shownAgentName(one.agent)} in {one.space} has a {title} sign-in of its own.</p>
              {!operation && one !== ownAsked && <Button size="sm" variant="outline" aria-label={`Sign out: ${title} for ${shownAgentName(one.agent)} in ${one.space}`} onClick={() => { closeMore(); setLeaving(one.id); }}>Sign out</Button>}
            </div>
          ))}
          {item.unreadSignIns?.map(folder => <p key={folder} className="break-words">Cotal can't tell which agent the {title} sign-in in {folder} belongs to, so no agent can use it. If you don't need it, delete that folder.</p>)}
          {[result && !result.remaining.length && !result.running.length && !result.inventoryUnknown ? undefined : text, copy, blocked ? undefined : obstacle?.reason, asks ? undefined : note, usesUv(item) && item.state !== "missing" && !item.unmanaged ? "Cotal uses uv to set up Hermes when you start an agent." : undefined].map(line => line && <p key={line} className="break-words">{line}</p>)}
        </div>
      </div>
    </Row>
  );
}
