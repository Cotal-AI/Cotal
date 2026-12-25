import { ArrowUpRight01Icon } from "@hugeicons/core-free-icons";
import { useState } from "react";
import { splitPath, runningFor, shownAgentName, type LocalAgent } from "../agents";
import { Approval } from "../components/Approval";
import { Ask } from "../components/Ask";
import { FixCard, FixQuestion } from "../components/FixCard";
import { HostForm } from "../components/HostForm";
import { Icon, Spinner } from "../components/Icon";
import { Mark, toneOf } from "../components/Mark";
import { Group, Row } from "../components/Row";
import type { HomeAction, HomeStep, HomeSurface } from "../home-surface";
import type { Operation } from "../lib/operations";
import { useStore } from "../lib/react";
import { useApp, useOperation, useSeconds } from "../lib/use-app";
import { takeStep } from "../next-step";
import { COTAL_CLOUD_IDP, canonicalProvider, sameProvider } from "../model";
import { accountsOf, type SpaceRow } from "../space-rows";
import { accountKey, hostOf } from "../state/accounts";
import { agentKey } from "../state/agents";
import type { App } from "../state/app";
import { spaceKey } from "../state/spaces";
import { SURFACE_COPY, REMOVAL_QUESTION, type SurfaceCause } from "../surface-copy";
import { Button } from "../ui/button";

export function Home() {
  const app = useApp(), { surface, rows } = useStore(app.home), { link } = useStore(app.window), { status } = useStore(app.service);
  const accounts = accountsOf(status), linked = link && !accounts.some(account => account.mode === "account" && sameProvider(account.idpUrl, link.provider)) ? link : undefined;
  return (
    <>
      <Headline surface={surface} linked={linked !== undefined} first={accounts.length === 0} />
      <FixCard />
      <Activity />
      {linked && <LinkRow provider={linked.provider} />}
      <UpdateRows />
      <MoveOffer />
      <SpaceList rows={rows} led={surface.action?.step} marked={link?.space} signedIn={accounts.some(account => account.mode === "account")} several={new Set(rows.map(row => row.provider)).size > 1} />
      <AgentList />
    </>
  );
}

/** What the big button does, and the work it gives way to while that runs. */
function stepOf(app: App, { step, provider }: HomeAction): { key: string; act: (() => void) | undefined } {
  switch (step) {
    case "dashboard": return { key: "", act: () => app.openDashboard() };
    case "set-up": return { key: "service", act: () => void app.service.start() };
    case "reinstall": return { key: "update", act: () => void app.updates.reinstall() };
    case "sign-in": { const host = provider ?? COTAL_CLOUD_IDP; return { key: accountKey(host), act: () => app.signIn(host) }; }
    default: {
      const again = () => void app.service.read().then(() => app.home.refresh(true));
      return { key: step === "installer" ? "update" : step === "move" || step === "open" ? "move" : step === "apps" ? "" : "service", act: takeStep(app, step, { again }) };
    }
  }
}

function Headline({ surface, linked, first }: { surface: HomeSurface; linked: boolean; first: boolean }) {
  const app = useApp(), { all } = useStore(app.operations), { notice } = useStore(app.service), { all: fixes } = useStore(app.fixes), [host, setHost] = useState(false);
  const { title, description, cause, action } = surface, mark = SURFACE_COPY[cause as SurfaceCause]?.mark;
  const at = mark ? title.indexOf(mark) : -1, { key, act } = action ? stepOf(app, action) : { key: "", act: undefined };
  // The row of what runs or failed has its own way on, and so has the card of what Cotal found.
  const taken = all[key] !== undefined && (all[key].state !== "failed" || key !== "update") || key === "service" && fixes[""]?.button?.act === "apply";
  const signIn = action?.step === "sign-in";
  return (
    <header>
      <h1 id="connection-title" tabIndex={-1} className="max-w-[24ch] font-display text-title font-bold text-balance">
        {mark && at >= 0 ? <>{title.slice(0, at)}<span className="ink-line">{mark}</span>{title.slice(at + mark.length)}</> : title}
      </h1>
      <p id="connection-description" role="status" className="mt-2 max-w-[60ch] text-muted-foreground">{description}</p>
      {notice && <p className="mt-2 max-w-[60ch]">{notice}</p>}
      {action && act && !taken && !(linked && signIn) && !(host && signIn) && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button id="recover" onClick={act}>{action.label}{action.step === "dashboard" && <Icon icon={ArrowUpRight01Icon} />}</Button>
          {signIn && first && <Button variant="ghost" onClick={() => setHost(true)}>Use another Cotal host</Button>}
        </div>
      )}
      {host && signIn && !taken && <div className="mt-4 rounded-xl border bg-card px-4 py-3"><HostForm onClose={() => setHost(false)} /></div>}
    </header>
  );
}

const ACTIVITY: Record<string, string> = { service: "Background service", fix: "Background service", move: "Cotal", update: "Cotal" };

/** What runs for the whole computer. A space's or an agent's own work is on its own row. */
function Activity() {
  const app = useApp(), { all } = useStore(app.operations), { all: approvals } = useStore(app.approvals);
  const shown = Object.values(all).filter(({ key, state }) => {
    if (key === "update") return app.update().finish !== undefined;
    if (key === "move") return state !== "failed" || !app.presence.get().relocationOffer;
    return Object.hasOwn(ACTIVITY, key) || key.startsWith("account:");
  }).sort((a, b) => a.startedAt - b.startedAt);
  if (!shown.length) return null;
  return (
    <Group label="What Cotal is doing">
      {shown.map(operation => {
        const provider = operation.key.startsWith("account:") ? operation.key.slice("account:".length) : undefined;
        const name = provider ? hostOf(provider) : ACTIVITY[operation.key]!;
        return <Row key={operation.key} name={name} title={name} operation={operation} provider={provider} below={provider && approvals[provider] ? <Approval key={approvals[provider].url} provider={provider} /> : undefined} />;
      })}
    </Group>
  );
}

/** A connection link was opened. It fills in where to sign in, and the person decides. */
function LinkRow({ provider }: { provider: string }) {
  const app = useApp(), operation = useOperation(accountKey(provider));
  if (operation && operation.state !== "failed") return null;
  return (
    <Group label="Connection link">
      <Row name={hostOf(provider)} title={`Sign in to ${hostOf(provider)}`} actions={<>
        <Button size="sm" onClick={() => app.signIn(provider)}>Sign in</Button>
        <Button size="sm" variant="ghost" onClick={() => app.window.set({ link: undefined })}>Not now</Button>
      </>}>The link you opened connects this computer to it.</Row>
    </Group>
  );
}

function UpdateRows() {
  const app = useApp(), operation = useOperation("update"), { asking } = useStore(app.updates);
  useStore(app.facts);
  useStore(app.service);
  const { offer, ended, state } = app.update();
  if (!offer && !ended) return null;
  return (
    <Group label="Updates">
      {ended && <Row name="The last update" title={<span id="applied-update" role="status">{ended.text}</span>} media={<Mark tone={ended.problem ? "problem" : "ok"} />}
        actions={ended.action && <Button id="applied-update-retry" size="sm" variant="outline" onClick={() => app.updateStep(ended.action!.step)}>{ended.action.label}</Button>} />}
      {offer && <Row name="The update" title={offer.text} operation={operation} said={state === "downloading"}
        actions={<>
          {offer.action && !asking && <Button size="sm" onClick={() => app.updateStep(offer.action!.step)}>{offer.action.label}</Button>}
          <Button size="sm" variant="ghost" onClick={() => app.updates.dismiss()}>Not now</Button>
        </>} below={<RestartQuestion />} />}
    </Group>
  );
}

/** What an update that restarts Cotal would end. */
export function RestartQuestion() {
  const app = useApp(), { asking } = useStore(app.updates);
  if (!asking) return null;
  return <Ask items={asking} confirm="Restart to update" onConfirm={() => void app.updates.restart()} onCancel={() => app.updates.keep()}>Restarting Cotal cancels what is still running here:</Ask>;
}

function MoveOffer() {
  const app = useApp(), { relocationOffer } = useStore(app.presence), operation = useOperation("move");
  if (!relocationOffer || operation && operation.state !== "failed") return null;
  return (
    <Group label="Where Cotal is installed">
      <Row name="Move Cotal to Applications" title="Move Cotal to Applications" operation={operation} actions={<>
        <Button size="sm" onClick={() => void app.presence.move()}>Move to Applications</Button>
        <Button size="sm" variant="ghost" onClick={() => void app.presence.dismiss("relocation")}>Not now</Button>
      </>}>Its Dock icon and Open at login then keep working. Cotal reopens from there, and a copy that is already there isn't replaced.</Row>
    </Group>
  );
}

// Spaces --------------------------------------------------------------------------------------------------------------------------

function SpaceList({ rows, led, marked, signedIn, several }: { rows: readonly SpaceRow[]; /** What the one button at the top of the page does. */ led: HomeStep | undefined; marked?: string; signedIn: boolean; several: boolean }) {
  const app = useApp(), { notice, loaded, unread, catalog } = useStore(app.spaces), operation = useOperation("spaces");
  if (!rows.length && !signedIn) return null;
  const at = marked && (catalog.find(item => item.catalogId === marked)?.space ?? marked);
  return (
    <Group title="Spaces" id="spaces" note={notice || undefined} action={<Refresh operation={operation} />}>
      {rows.length ? rows.map(row => <Space key={row.space} row={row} led={led} marked={row.space === at} several={several} />)
        : <Row name="Spaces" title={loaded ? "You have no spaces yet" : unread ? "Your spaces couldn't be read" : "Reading your spaces…"} actions={loaded && <Button size="sm" onClick={() => app.openDashboard()}>Open dashboard<Icon icon={ArrowUpRight01Icon} /></Button>}>{loaded ? "Make one in the dashboard, then choose Refresh." : unread && "Choose Refresh to try again."}</Row>}
    </Group>
  );
}

function Refresh({ operation }: { operation: Operation | undefined }) {
  const app = useApp();
  if (!operation || operation.state === "failed") return <Button size="sm" variant="ghost" aria-label="Refresh spaces" onClick={() => void app.spaces.refresh()}>Refresh</Button>;
  return (
    <span className="flex items-center gap-2 text-muted-foreground">
      <Spinner size={14} /><span role="status">Refreshing…</span>
      <Button size="sm" variant="ghost" aria-label="Cancel: Refresh spaces" onClick={() => app.operations.end("spaces")}>Cancel</Button>
    </span>
  );
}

function Space({ row, led, marked, several }: { row: SpaceRow; led: HomeStep | undefined; marked: boolean; several: boolean }) {
  const app = useApp(), { space, label, kind, text, fix, group, word } = row;
  const operation = useOperation(spaceKey(space)), question = useStore(app.spaces).questions[space], settle = useStore(app.fixes).all[space], approvals = useStore(app.approvals).all;
  const provider = canonicalProvider(row.provider ?? COTAL_CLOUD_IDP), asks = question || settle?.asking;
  const act = () => {
    if (fix?.action === "sign-in") app.signIn(provider);
    else if (fix?.action === "apps") app.open("apps");
    else void app.spaces.fix(row);
  };
  const actions = asks ? null : group === "other" ? <Button size="sm" variant="outline" aria-label={`Add ${label}`} onClick={() => void app.spaces.add(row)}>Add</Button> : (
    <>
      {fix && !(led === "apps" && fix.action === "apps") && <Button size="sm" variant={led || fix.action === "check" ? "outline" : "default"} aria-label={`${fix.label}: ${label}`} onClick={act}>{fix.label}</Button>}
      {fix?.action !== "remove" && <Button size="sm" variant="ghost" aria-label={`Remove ${label}`} onClick={() => void app.spaces.askRemove(row)}>Remove</Button>}
    </>
  );
  const below = question ? <Ask lead={question.lead ?? REMOVAL_QUESTION.title(label)} confirm="Remove" onConfirm={() => void app.spaces.remove(row)} onCancel={() => app.spaces.keep(space)}>{question.text}</Ask>
    : settle?.asking ? <FixQuestion fix={settle} space={space} />
    : operation && operation.state !== "failed" && approvals[provider] ? <Approval key={approvals[provider].url} provider={provider} /> : undefined;
  return (
    <Row name={label} title={kind === "Space" ? label : <>{label} <span className="font-normal text-muted-foreground">{kind}</span></>} media={<Mark tone={group === "other" ? "off" : toneOf(word)} />} operation={operation} provider={provider} marked={marked} actions={actions} below={below}>
      {text}{several && row.provider && <span className="block text-xs">{hostOf(row.provider)}</span>}
    </Row>
  );
}

// Agents --------------------------------------------------------------------------------------------------------------------------

function AgentList() {
  const app = useApp(), { status } = useStore(app.service);
  useSeconds(0, 30_000);
  const inventory = app.agents.inventory();
  if (!inventory) return null;
  const { agents, unreadable, starting, tooLong = [], available } = inventory, label = app.spaces.label;
  const running = agents.filter(agent => agent.state === "running"), silent = unreadable.filter(space => !starting.includes(space) && !tooLong.includes(space));
  const notes = [...silent.map(space => `Cotal couldn't read the agents in ${label(space)}.`), ...tooLong.map(space => `${label(space)} runs more agents than this list can show.`)];
  if (!available || !running.length && !notes.length) return null;
  return (
    <Group title="Agents running here" id="agents" note={notes.length ? notes.map(note => <p key={note}>{note}</p>) : undefined}>
      {running.length > 0 && running.map(agent => <Agent key={agentKey(agent)} agent={agent} space={label(agent.space)} terminal={status?.agentTerminal === true && agent.terminal !== false} />)}
    </Group>
  );
}

function Agent({ agent, space, terminal }: { agent: LocalAgent; space: string; terminal: boolean }) {
  const app = useApp(), [asking, setAsking] = useState(false), operation = useOperation(agentKey(agent)), name = shownAgentName(agent.name), [folder, last] = splitPath(agent.cwd), time = runningFor(agent.startedAt);
  return (
    <Row name={name} title={name} operation={operation}
      actions={!asking && agent.lifecycleUid && <>
        {terminal && <Button size="sm" variant="ghost" aria-label={`Open in terminal: ${name}`} onClick={() => void app.agents.terminal(agent)}>Open in terminal</Button>}
        <Button size="sm" variant="outline" aria-label={`Stop ${name}`} onClick={() => setAsking(true)}>Stop</Button>
      </>}
      below={asking && <Ask lead={`Stop ${name}?`} confirm="Stop" onConfirm={() => { setAsking(false); void app.agents.stop(agent); }} onCancel={() => setAsking(false)}>It ends what it is working on now.</Ask>}>
      <span className="block">{agent.application}{agent.model ? ` (${agent.model})` : ""} in {space}, {time === "Just started" ? "just started" : `running for ${time}`}</span>
      <span title={agent.cwd} className="flex max-w-full font-mono text-xs"><span className="truncate">{folder}</span><span className="max-w-full shrink-0 truncate">{last}</span></span>
    </Row>
  );
}
