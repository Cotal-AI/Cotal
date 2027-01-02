import { ArrowUpRight01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useState, type MouseEvent } from "react";
import { splitPath, runningFor, shownAgentName, type LocalAgent } from "../agents";
import { Approval } from "../components/Approval";
import { Ask } from "../components/Ask";
import { FixCard, FixQuestion, standsOnHome } from "../components/FixCard";
import { HostForm } from "../components/HostForm";
import { Icon, Spinner } from "../components/Icon";
import { Mark, toneOf } from "../components/Mark";
import { Elapsed, Group, NextTry, Row } from "../components/Row";
import { SignInFile } from "../components/SignInFile";
import { Switch } from "../components/Switch";
import { failureOf } from "../failures";
import type { HomeAction, HomeStep, HomeSurface } from "../home-surface";
import { uncertain } from "../lib/bridge";
import { progressing, type Operation } from "../lib/operations";
import { useStore } from "../lib/react";
import { useApp, useOperation, useSeconds } from "../lib/use-app";
import { takeStep } from "../next-step";
import { COTAL_CLOUD_IDP, canonicalProvider, holdsSignIn, hostOf, sameProvider, type TakenSpace } from "../model";
import { accountsOf, accountsUnread, canSignIn, type SpaceRow } from "../space-rows";
import { signInFile } from "../sign-in-file";
import { accountKey } from "../state/accounts";
import { agentKey } from "../state/agents";
import { CLOUD_KEY } from "../state/cloud";
import type { App } from "../state/app";
import { spaceKey, takenKey } from "../state/spaces";
import { ROW_COPY, SURFACE_COPY, TAKEN_COPY, type SurfaceCause } from "../surface-copy";
import { Button } from "../ui/button";

export function Home() {
  const app = useApp(), { surface, rows } = useStore(app.home), { link, show } = useStore(app.window), { status } = useStore(app.service);
  const accounts = accountsOf(status), linked = link && !accounts.some(account => holdsSignIn(account) && sameProvider(account.idpUrl, link.provider)) ? link : undefined;
  return (
    <>
      <Headline surface={surface} linked={linked !== undefined} first={accounts.length === 0} />
      <FixCard trouble />
      <Activity />
      {linked && <LinkRow provider={linked.provider} />}
      <UpdateRows />
      <MoveOffer />
      <SpaceList rows={rows} led={surface.action?.step} show={show} signedIn={accounts.some(holdsSignIn)} several={new Set(rows.map(row => row.provider)).size > 1} />
      <AgentList />
    </>
  );
}

/** What the big button does, and the work it gives way to while that runs. */
function stepOf(app: App, { step, provider }: HomeAction): { key: string; act: (() => void) | undefined } {
  switch (step) {
    case "dashboard": return { key: CLOUD_KEY, act: () => app.openDashboard() };
    case "set-up": return { key: "service", act: () => void app.service.start() };
    case "reinstall": return { key: "update", act: () => void app.updates.reinstall() };
    case "connectors": return { key: "fix", act: () => app.updateStep(step) };
    case "result": return { key: "update", act: () => app.updateStep(step) };
    case "sign-in": { const host = provider ?? COTAL_CLOUD_IDP; return { key: accountKey(host), act: () => app.signIn(host) }; }
    // What signing out stops is asked on the account's own row.
    case "sign-out": { const host = provider ?? COTAL_CLOUD_IDP; return { key: accountKey(host), act: () => { app.open("settings"); void app.accounts.askSignOut(host); } }; }
    default: {
      const again = () => void app.service.read().then(() => app.home.refresh(true));
      return { key: step === "installer" ? "update" : step === "move" || step === "open" ? "move" : step === "apps" ? "" : "service", act: takeStep(app, step, { again }) };
    }
  }
}

function Headline({ surface, linked, first }: { surface: HomeSurface; linked: boolean; first: boolean }) {
  const app = useApp(), { all } = useStore(app.operations), { notice, status } = useStore(app.service), { all: fixes } = useStore(app.fixes), [host, setHost] = useState(false);
  const { repair, deleting } = useStore(app.accounts);
  const file = signInFile(status?.signInFile), replacesUnread = !!file && surface.cause === "accounts-unread";
  const { title, description, cause, action, openRow } = surface;
  const unread = file ? undefined : accountsUnread(status), mark = SURFACE_COPY[cause as SurfaceCause]?.mark;
  const at = mark ? title.indexOf(mark) : -1, { key, act } = action ? stepOf(app, action) : { key: "", act: undefined };
  // The row of what runs or failed has its own way on, and so has the card of what Cotal found. Where nobody saw the end of a start, a stop
  // or a restart, that row only looks, so what this computer needs now is offered as well.
  const run = all[key], taken = run !== undefined && (run.state !== "failed" || key !== "update" && !(key === "service" && uncertain(run.error))) || key === "service" && fixes[""]?.button?.act === "apply" && standsOnHome(fixes[""], surface);
  const signIn = action?.step === "sign-in";
  const recovering = !!(file || repair || deleting);
  const showAction = action && act && !taken && !(signIn && (linked || host || recovering));
  return (
    <header>
      <h1 id="connection-title" tabIndex={-1} className="max-w-[24ch] font-display text-title font-bold text-balance">
        {mark && at >= 0 ? <>{title.slice(0, at)}<span className="ink-line">{mark}</span>{title.slice(at + mark.length)}</> : title}
      </h1>
      {!replacesUnread && <p id="connection-description" role="status" className="mt-2 max-w-[60ch] text-muted-foreground">{description}</p>}
      {notice && <p className="mt-2 max-w-[60ch]">{notice}</p>}
      {unread && unread !== description && <p className="mt-2 max-w-[60ch]">{unread}</p>}
      <SignInFile home />
      {showAction && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button id="recover" onClick={act}>{action.label}{action.step === "dashboard" && !app.dashboardIsHere() && <Icon icon={ArrowUpRight01Icon} />}</Button>
          {signIn && first && <Button variant="ghost" onClick={() => setHost(true)}>Use another server</Button>}
          {signIn && first && <p className="w-full max-w-[60ch] text-muted-foreground">You need another server only if your company or project runs its own.</p>}
        </div>
      )}
      {!action && openRow && <div className="mt-4"><Button id="show-space" onClick={() => app.show(openRow)}>Show this space</Button></div>}
      {host && signIn && !taken && !recovering && <div className="mt-4 rounded-xl border bg-card px-4 py-3"><HostForm onClose={() => setHost(false)} /></div>}
    </header>
  );
}

const ACTIVITY: Record<string, string> = { service: "Background service", fix: "Background service", move: "Cotal", update: "Cotal", [CLOUD_KEY]: "Cotal Cloud" };

/** Whether Home offers to move the app by itself. The update's own row does that where the update needs it. */
const offersMove = (app: App): boolean => app.presence.get().relocationOffer && !["move", "open"].includes(app.update().offer?.action?.step ?? "");

/** What runs for the whole computer. A space's or an agent's own work is on its own row, and so is what an update asked for. */
function Activity() {
  const app = useApp(), { all } = useStore(app.operations), { all: approvals } = useStore(app.approvals), { forUpdate } = useStore(app.presence);
  const shown = Object.values(all).filter(({ key, state }) => {
    if (key === "update") return app.update().finish !== undefined;
    if (key === "move") return !forUpdate && (state !== "failed" || !offersMove(app));
    return Object.hasOwn(ACTIVITY, key) || key.startsWith("account:");
  }).sort((a, b) => a.startedAt - b.startedAt);
  if (!shown.length) return null;
  return (
    <Group label="What Cotal is doing">
      {shown.map(operation => {
        // An unfinished update is the page's headline, with the button that does it again.
        const provider = operation.key.startsWith("account:") ? operation.key.slice("account:".length) : undefined;
        const name = provider ? hostOf(provider) : ACTIVITY[operation.key]!, cloud = operation.key === CLOUD_KEY;
        return <Row key={operation.key} name={name} title={name} operation={operation} provider={cloud ? COTAL_CLOUD_IDP : provider} rescue={cloud && <Button size="sm" variant="outline" onClick={() => app.cloud.elsewhere()}>Open in your browser</Button>} instead={operation.key === "update" ? <></> : undefined} below={provider && approvals[provider] ? <Approval key={approvals[provider].url} provider={provider} /> : undefined} />;
      })}
    </Group>
  );
}

/** A connection link was opened. It fills in where to sign in, and the person decides. */
function LinkRow({ provider }: { provider: string }) {
  const app = useApp(), operation = useOperation(accountKey(provider)), possible = canSignIn(useStore(app.service).status);
  // What runs for that account, or how it failed, has its own row.
  if (operation) return null;
  return (
    <Group label="Connection link">
      <Row name={hostOf(provider)} title={`Sign in to ${hostOf(provider)}`} actions={<>
        {possible && <Button size="sm" onClick={() => app.signIn(provider)}>Sign in</Button>}
        <Button size="sm" variant="ghost" onClick={() => app.window.set({ link: undefined })}>Not now</Button>
      </>}>{possible ? "The link you opened connects this computer to it." : ROW_COPY.signInLater}</Row>
    </Group>
  );
}

/** The update's own rows: how the last one ended, what is offered, and what runs for it now, also when the offer was put away. The question
 *  before a restart and the progress stand once, on the row they belong to. */
function UpdateRows() {
  const app = useApp(), { all } = useStore(app.operations), { asking, app: updater, read } = useStore(app.updates), { forUpdate } = useStore(app.presence);
  useStore(app.facts);
  useStore(app.service);
  const { offer, ended: end, older, progress, finish, summary, state } = app.update(), ended = end?.text === read ? undefined : end, moves = forUpdate && progressing(all.move) ? all.move : undefined, operation = moves ?? all.update;
  if (finish) return null;
  // A check that the person started in Settings says how it goes there.
  const lives = moves !== undefined || progressing(all.update) && (all.update!.way === "cancel" || ["downloading", "installing"].includes(updater?.phase ?? ""));
  const own = !offer && !ended && (lives || asking !== undefined), late = older && !progress ? older : undefined, said = state === "downloading";
  if (!offer && !ended && !own && !late) return null;
  return (
    <Group label="Updates">
      {ended && <Row name="The last update" title={<span id="applied-update" role="status">{ended.text}</span>} media={<Mark tone={ended.problem ? "problem" : ended.waits ? "waiting" : "ok"} />} operation={offer ? undefined : operation}
        actions={!(asking && !offer) && <>
          {ended.action && <Button key={ended.action.intent ?? ended.action.step} id="applied-update-retry" size="sm" variant="outline" onClick={() => app.updateStep(ended.action!.step)}>{ended.action.label}</Button>}
          <Button size="sm" variant="ghost" onClick={() => app.updates.putAway(ended.text)}>Dismiss</Button>
        </>} below={!offer && asking && <RestartQuestion />} />}
      {offer && <Row name="The update" title={offer.text} operation={operation} said={said}
        actions={!asking && <>
          {offer.action && <Button key={offer.action.intent ?? offer.action.step} size="sm" onClick={() => app.updateStep(offer.action!.step)}>{offer.action.label}</Button>}
          {offer.fallback && <Button key={offer.fallback.step} size="sm" variant="outline" onClick={() => app.updateStep(offer.fallback!.step)}>{offer.fallback.label}</Button>}
          <Button size="sm" variant="ghost" onClick={() => app.updates.dismiss()}>Not now</Button>
        </>} below={asking && <RestartQuestion />} />}
      {own && <Row name="The update" title={summary} operation={operation} said={said} below={asking && <RestartQuestion />} />}
      {late && <Row name="Background service" title={late.text} operation={late.action?.step === "check" && !offer && !ended && !own ? operation : undefined} actions={late.action && !progressing(all.service) && <Button key={late.action.step} size="sm" variant="outline" onClick={() => app.updateStep(late.action!.step)}>{late.action.label}</Button>} />}
    </Group>
  );
}

/** What a restart into an update cancels. The yes is for what stands here and nothing else. */
export function RestartQuestion() {
  const app = useApp(), { asking } = useStore(app.updates);
  if (!asking) return null;
  return <Ask items={asking.map(({ label }) => label)} confirm="Restart to update" onConfirm={() => void app.updates.restart(asking)} onCancel={() => app.updates.keep()}>Restarting Cotal cancels what is still running here:</Ask>;
}

function MoveOffer() {
  const app = useApp(), { forUpdate } = useStore(app.presence), operation = useOperation("move");
  useStore(app.updates);
  if (!offersMove(app) || operation && (forUpdate || operation.state !== "failed")) return null;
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

function SpaceList({ rows, led, show, signedIn, several }: { rows: readonly SpaceRow[]; /** What the one button at the top of the page does. */ led: HomeStep | undefined; /** The space the person asked to be led to. */ show?: { readonly space: string; readonly n: number }; signedIn: boolean; several: boolean }) {
  const app = useApp(), { notice, unread, partial, questions, taken } = useStore(app.spaces), { open } = useStore(app.hidden), { all } = useStore(app.operations), operation = all.spaces;
  if (!rows.length && !signedIn && !partial) return null;
  const empty = app.spaces.empty(), none = empty === "none", known = "url" in app.dashboard(), page = none && known && led !== "dashboard", missing = empty === "unread", note = notice || (unread && rows.length ? "Your saved spaces couldn't be read, so there may be more than these. Choose Refresh to try again." : "");
  // A hidden one stands with the others while something runs for it, and where the person was led to it.
  const away = rows.filter(row => app.hidden.has(row) && !all[spaceKey(row.space)] && !questions[row.space] && !app.linked(row.space) && show?.space !== row.space);
  const list = (some: readonly SpaceRow[]) => some.map(row => <Space key={row.space} row={row} led={led} marked={app.linked(row.space)} shown={show?.space === row.space ? show.n : undefined} several={several} />);
  return (
    <Group title="Spaces" id="spaces" note={note || rows.some(row => row.group !== "review") && "A space that is on can run agents on this computer." || undefined} action={<Refresh operation={operation} />}>
      {rows.length || taken.length ? [
        ...list(rows.filter(row => !away.includes(row))),
        // What the row says is what the person answers to, so another entry or another space under the name starts a new row.
        ...taken.map(row => <Taken key={JSON.stringify(row)} row={row} />),
        ...away.length ? [<Row key="the hidden ones" name="Hidden spaces" title={away.length === 1 ? "1 hidden space" : `${away.length} hidden spaces`} actions={<Button size="sm" variant="ghost" aria-expanded={open} aria-label={`${open ? "Close" : "Show"} hidden spaces`} onClick={() => app.hidden.toggle()}>{open ? "Close" : "Show"}</Button>} />] : [],
        ...open ? list(away) : [],
      ]
        : <Row name="Spaces" title={none ? "You have no spaces yet" : missing ? "Your spaces couldn't be read" : "Reading your spaces…"} actions={page && <Button size="sm" onClick={() => app.openDashboard()}>Open dashboard{!app.dashboardIsHere() && <Icon icon={ArrowUpRight01Icon} />}</Button>}>{none ? known ? "Make one in the dashboard, then choose Refresh." : app.whoGives() : missing && "Choose Refresh to try again."}</Row>}
    </Group>
  );
}

/** A space of an account that isn't here because another space has its name. */
function Taken({ row }: { row: TakenSpace }) {
  const app = useApp(), operation = useOperation(takenKey(row)), [asking, setAsking] = useState(false), { space, label, provider, held, server, selected, permit } = row, host = hostOf(provider);
  return (
    <Row name={label} title={label} media={<Mark tone="off" />} operation={operation} provider={provider}
      actions={permit && !asking && <Button size="sm" variant="outline" aria-label={`${TAKEN_COPY.use}: ${label}`} onClick={() => setAsking(true)}>{TAKEN_COPY.use}</Button>}
      below={permit && asking && <Ask lead={TAKEN_COPY.title(label, host)} confirm={TAKEN_COPY.use} harmless onConfirm={() => { setAsking(false); void app.spaces.take(row); }} onCancel={() => setAsking(false)}>{TAKEN_COPY.text(space, server)}{selected && ` ${TAKEN_COPY.selected}`}</Ask>}>
      {held === "by-hand" ? TAKEN_COPY.byHand(space, server) : held === "here" ? TAKEN_COPY.here(space) : TAKEN_COPY.account(space)}
      {held === "by-hand" && !permit && <span className="block">{TAKEN_COPY.notNow}</span>}
      <span className="block text-xs">{host}</span>
    </Row>
  );
}

function Refresh({ operation }: { operation: Operation | undefined }) {
  const app = useApp();
  const stops = operation?.state === "stopping";
  if (!operation || operation.state === "failed") return <Button size="sm" variant="ghost" aria-label="Refresh spaces" onClick={() => void app.spaces.refresh()}>Refresh</Button>;
  return (
    <span data-operation={operation.key} data-started={operation.startedAt} className="flex items-center gap-2 text-muted-foreground">
      <Spinner size={14} /><span role="status">{stops ? "Stopping…" : "Refreshing…"}</span>
      {!stops && <Button size="sm" variant="ghost" aria-label="Cancel: Refresh spaces" onClick={() => app.operations.end("spaces")}>Cancel</Button>}
    </span>
  );
}

function Space({ row, led, marked, shown, several }: { row: SpaceRow; led: HomeStep | undefined; marked: boolean; shown?: number; several: boolean }) {
  const app = useApp(), { space, label, kind, text, fix, group, word } = row;
  // What puts the connections to the agent apps right is for the whole computer, and the row it was pressed on shows it as well.
  const own = useOperation(spaceKey(space)), computer = useOperation("fix"), operation = own ?? (fix?.action === "connectors" && progressing(computer) ? computer : undefined);
  useStore(app.hidden);
  const { questions: { [space]: question }, notes: { [space]: note } } = useStore(app.spaces), settle = useStore(app.fixes).all[space], approvals = useStore(app.approvals).all;
  const provider = canonicalProvider(row.provider ?? COTAL_CLOUD_IDP), asks = question || settle?.asking, running = progressing(operation);
  const act = () => {
    if (fix?.action === "sign-in") app.signIn(provider);
    else if (fix?.action === "apps") app.open("apps");
    else void app.spaces.fix(row);
  };
  // The switch goes where the person put it, and back when that is stopped. A row that nobody can say on or off of has none, and neither has
  // one with a question open: the question's own buttons answer that.
  const turning = running ? operation!.turns : undefined, on = turning ? turning === "on" === (operation!.state === "running") : group === "using", switched = !asks && (turning !== undefined || group === "using" || group === "other" && !fix && !row.unsaid);
  const busy = running && (operation!.state === "stopping" || turning === undefined || turning === "off" && operation!.way === "leave");
  // The row goes, so the next one gets the focus. It stands on a title there, where the same key pressed again does nothing.
  const hide = ({ currentTarget }: MouseEvent<HTMLElement>) => {
    const next = currentTarget === document.activeElement && (currentTarget.closest("li")?.nextElementSibling?.querySelector<HTMLElement>('[tabindex="-1"]') ?? document.querySelector<HTMLElement>("#spaces h2"));
    app.hidden.hide(row);
    if (next) next.focus();
  };
  const actions = !asks && group === "other" && !fix && !row.unsaid ? app.hidden.has(row)
      ? <Button key="show" size="sm" variant="ghost" aria-label={`Show again: ${label}`} onClick={() => app.hidden.show(row)}>Show again</Button>
      : <Button key="hide" size="sm" variant="ghost" aria-label={`Hide: ${label}`} onClick={hide}>Hide</Button>
    : !asks && fix && !(switched && fix.action === "remove") && !(led === "apps" && fix.action === "apps")
    && <Button key={fix.action === "fix" ? fix.label : fix.action} size="sm" variant={led || fix.action === "check" || row.retryAt !== undefined ? "outline" : "default"} aria-label={`${fix.label}: ${label}`} onClick={act}>{fix.label}</Button>;
  // While the space connects, the service says how far it is, and that says more than that something runs.
  const shownAs = running && turning === "on" && operation!.state === "running" && word === "Reconnecting" ? { ...operation!, label: text, line: undefined } : operation;
  const below = question?.kind === "move" ? <Ask lead={question.lead} confirm="Move to this account" harmless onConfirm={() => void app.spaces.move(row)} onCancel={() => app.spaces.keep(space)}>{question.text}</Ask>
    : question?.kind === "add" ? <Ask lead={question.lead} confirm="Turn on" harmless onConfirm={() => void app.spaces.addAgain(row)} onCancel={() => app.spaces.keep(space)}>{question.text}</Ask>
    : question ? <Ask lead={question.lead} confirm="Turn off" cancel={question.late ? "Keep it on" : undefined} onConfirm={() => void app.spaces.remove(row)} onCancel={() => app.spaces.keep(space)}>{question.text}</Ask>
    : settle?.asking ? <FixQuestion fix={settle} space={space} />
    : running && approvals[provider] ? <Approval key={approvals[provider].url} provider={provider} /> : undefined;
  return (
    <Row name={label} title={kind === "Space" ? label : <>{label} <span className="font-normal text-muted-foreground">{kind}</span></>} media={row.since !== undefined && !operation ? <Spinner className="text-waiting" /> : <Mark tone={turning ? "waiting" : group === "other" ? "off" : toneOf(word)} />} operation={shownAs} provider={provider} space={space} marked={marked} shown={shown} actions={actions} below={below}
      control={switched && <Switch label={`Use ${label} on this computer`} on={on} busy={busy} onChange={next => app.spaces.turn(row, next)} />}>
      {text}{row.since !== undefined && <> <Elapsed since={row.since} /></>}{row.retryAt !== undefined && <> <NextTry at={row.retryAt} /></>}
      {row.note && <span className="block">{row.note}</span>}{note && group !== "other" && <span className="block">{note}</span>}{several && row.provider && <span className="block text-xs">{hostOf(row.provider)}</span>}
    </Row>
  );
}

// Agents --------------------------------------------------------------------------------------------------------------------------

function AgentList() {
  const app = useApp(), { status, phase } = useStore(app.service), { rows, surface } = useStore(app.home);
  useStore(app.operations);
  useSeconds(0, 30_000);
  const inventory = app.agents.inventory();
  if (!inventory) return null;
  const { agents, unreadable, starting, tooLong = [], available, kept } = inventory, label = app.spaces.label;
  const here = [...agents.filter(agent => agent.state === "running"), ...kept, ...agents.filter(agent => agent.state !== "running")], silent = unreadable.filter(space => !starting.includes(space) && !tooLong.includes(space));
  const notes = [
    // A short gap says nothing here either, though nothing can be done with an agent meanwhile.
    ...phase !== "ready" && kept.length && surface.word !== "Working" ? ["These ran when the background service last answered."] : [],
    ...!available && rows.some(row => row.group !== "other") ? ["Cotal couldn't read which agents run here."] : [],
    ...silent.map(space => `Cotal couldn't read the agents in ${label(space)}.`), ...tooLong.map(space => `${label(space)} runs more agents than this list can show.`),
    ...starting.map(space => `Agents in ${label(space)} show here once it has started.`),
  ];
  if (!here.length && !notes.length) return null;
  return (
    <Group title="Agents on this computer" id="agents" note={notes.length ? notes.map(note => <p key={note}>{note}</p>) : undefined}>
      {here.length > 0 && here.map(agent => <Agent key={agentKey(agent)} agent={agent} space={label(agent.space)} runs={agent.state === "running" && !kept.includes(agent)} terminal={status?.agentTerminal === true && agent.terminal !== false} />)}
    </Group>
  );
}

function Agent({ agent, space, runs, terminal }: { agent: LocalAgent; space: string; /** It is on the list and runs, so there is something to do with it. */ runs: boolean; terminal: boolean }) {
  const app = useApp(), [asking, setAsking] = useState(false), operation = useOperation(agentKey(agent)), name = shownAgentName(agent.name), [folder, last] = splitPath(agent.cwd), time = runningFor(agent.startedAt);
  // A question about an agent that nobody can see any more is over.
  useEffect(() => { if (!runs) setAsking(false); }, [runs]);
  const looks = !runs && operation?.state === "failed" && failureOf(operation.error, operation.failure).next === "retry";
  return (
    <Row name={name} title={name} operation={operation}
      instead={looks && <Button size="sm" variant="outline" onClick={() => void app.agents.check(agent)}>Check again</Button> || undefined}
      actions={!asking && runs && agent.lifecycleUid && <>
        {terminal && <Button size="sm" variant="ghost" aria-label={`Open in terminal: ${name}`} onClick={() => void app.agents.terminal(agent)}>Open in terminal</Button>}
        <Button size="sm" variant="outline" aria-label={`Stop ${name}`} onClick={() => setAsking(true)}>Stop</Button>
      </>}
      below={asking && runs && <Ask lead={`Stop ${name}?`} confirm="Stop" onConfirm={() => { setAsking(false); void app.agents.stop(agent); }} onCancel={() => setAsking(false)}>It ends what it is working on now.</Ask>}>
      <span className="block">{agent.application}{agent.model ? ` (${agent.model})` : ""} in {space}{agent.state === "exited" ? ", ended" : !runs ? "" : time === "Just started" ? ", just started" : `, running for ${time}`}</span>
      {agent.terminalReason === "claude-first-run" && <span className="block">This agent runs without Claude Code's screen because Claude Code's first setup wasn't finished when it started. New agents get a terminal once you run claude in one and finish that setup.</span>}
      <span title={agent.cwd} className="flex max-w-full font-mono text-xs"><span className="truncate">{folder}</span><span className="max-w-full shrink-0 truncate">{last}</span></span>
    </Row>
  );
}
