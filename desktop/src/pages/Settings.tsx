import { useEffect, useRef, useState, type ReactNode } from "react";
import { Approval } from "../components/Approval";
import { Ask } from "../components/Ask";
import { Copy } from "../components/Copy";
import { FixCard } from "../components/FixCard";
import { HostForm } from "../components/HostForm";
import { Mark } from "../components/Mark";
import { Details, Group, Row } from "../components/Row";
import { SignInFile } from "../components/SignInFile";
import { Switch } from "../components/Switch";
import { computerName } from "../computer-name";
import { uncertain } from "../lib/bridge";
import { useStore } from "../lib/react";
import { useApp, useFirstField, useOperation } from "../lib/use-app";
import { canonicalProvider, COTAL_CLOUD_IDP, holdsSignIn, hostOf, isCotalCloudIdp, shownAccountLabel, type ComputerAccount } from "../model";
import { serviceQuestion, serviceRuns, setUpElsewhere, type ServiceAction } from "../service-manage";
import { accountsHere, accountsUnread } from "../space-rows";
import { signInFile } from "../sign-in-file";
import { accountKey } from "../state/accounts";
import { FAILED, serviceTitle, unsureOf } from "../state/service";
import { surfaceOf } from "../surface-copy";
import { releaseUrl, serviceUpdates, windowsPauseSummary } from "../updates";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { RestartQuestion } from "./Home";

export function Settings() {
  return (
    <>
      <h1 id="settings-title" tabIndex={-1} className="font-display text-title font-bold">Settings</h1>
      <ThisComputer />
      <Accounts />
      <AppUpdates />
      <FullAccess />
      <BackgroundService />
      <Logs />
      <About />
    </>
  );
}

function ThisComputer() {
  const app = useApp(), { computer, details, platform } = useStore(app.facts), presence = useStore(app.presence), [editing, setEditing] = useState(false);
  const name = useOperation("name"), login = useOperation("autostart"), pin = useOperation("pin"), move = useOperation("move");
  return (
    <Group title="This computer">
      <Row name="Computer name" title={<span id="settings-computer">{computer ?? "This computer"}</span>} operation={name}
        actions={computer && !editing && <Button id="settings-name" size="sm" variant="outline" onClick={() => setEditing(true)}>Rename</Button>}
        below={editing && computer && <Rename name={computer} onClose={() => setEditing(false)} />}>
        {details}{details && <br />}In your spaces, this computer is listed under this name.
      </Row>
      {presence.loaded && (
        <Row name="Open at login" title="Open at login" operation={login}
          actions={<Switch id="autostart" label="Open Cotal at login" on={presence.loginEnabled} onChange={on => void app.presence.setLogin(on)} />}>
          {`Shows Cotal in your ${platform === "darwin" ? "menu bar" : "system tray"} after you sign in to this computer.`}
          {presence.loginError && <span role="alert" className="block">{presence.loginError}</span>}
        </Row>
      )}
      {(presence.pinOffer || presence.pinMessage) && (
        <Row name="Taskbar" title={presence.pinOffer ? "Pin Cotal to the taskbar" : "Taskbar"} operation={pin}
          actions={presence.pinOffer && <><Button size="sm" variant="outline" onClick={() => void app.presence.pin()}>Pin to taskbar</Button><Button size="sm" variant="ghost" onClick={() => void app.presence.dismiss("pin")}>Not now</Button></>}>
          {presence.pinMessage || "Cotal stays within reach after you close its window. Windows asks you to approve."}
        </Row>
      )}
      {move && !presence.forUpdate && <Row name="Cotal" title="Where Cotal is installed" operation={move} />}
    </Group>
  );
}

function Rename({ name, onClose }: { name: string; onClose: () => void }) {
  const app = useApp(), field = useFirstField(), [error, setError] = useState("");
  return (
    <form noValidate className="flex flex-wrap items-start gap-2" onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}
      onSubmit={event => {
        event.preventDefault();
        try { const next = computerName(String(new FormData(event.currentTarget).get("name"))); onClose(); if (next !== name) void app.rename(next); }
        catch (reason) { setError((reason as Error).message); }
      }}>
      <div className="min-w-0 flex-1 basis-56">
        <Input ref={field} id="computer-name-input" name="name" defaultValue={name} aria-label="Computer name" aria-invalid={error ? true : undefined} aria-describedby="computer-name-error" className="h-7 border-input bg-card" onFocus={event => event.currentTarget.select()} />
        <p id="computer-name-error" role="alert" className="mt-1 text-destructive empty:hidden">{error}</p>
      </div>
      <Button size="sm" type="submit">Save</Button>
      <Button size="sm" variant="outline" onClick={onClose}>Cancel</Button>
    </form>
  );
}

// Accounts ------------------------------------------------------------------------------------------------------------------------

function Accounts() {
  const app = useApp(), { all } = useStore(app.operations), [adding, setAdding] = useState<"cloud" | "server">();
  const service = useStore(app.service), unread = accountsUnread(service.status), accounts = accountsHere(service), known = new Set(accounts.map(account => canonicalProvider(account.idpUrl!))), { questions, outcomes } = useStore(app.accounts);
  const issue = signInFile(service.status?.signInFile);
  // How something ended is said also where the account is gone by then.
  const others = [...new Set([...Object.keys(all).filter(key => key.startsWith("account:")).map(key => key.slice("account:".length)), ...Object.keys(questions), ...Object.keys(outcomes)])].filter(provider => !known.has(provider));
  // The form went away with the list, so it doesn't come back by itself.
  useEffect(() => { if (unread) setAdding(undefined); }, [unread]);
  const close = () => setAdding(undefined), cloudListed = [...known, ...others].some(isCotalCloudIdp);
  return (
    <Group title="Accounts" action={!adding && !unread && <Button size="sm" variant="ghost" onClick={() => setAdding(cloudListed ? "server" : "cloud")}>Add account</Button>}>
      <SignInFile />
      {!issue && unread && !accounts.some(({ message }) => message === unread) && <Row name="Saved accounts" title={surfaceOf("accounts-unread").title} media={<Mark tone="problem" />}>{unread}</Row>}
      {accounts.map(account => <Account key={account.idpUrl} account={account} />)}
      {others.map(provider => <Account key={provider} account={{ idpUrl: provider, mode: "none", hostSupport: "", spaces: [] }} />)}
      {!unread && !accounts.length && !others.length && !adding && <Row name="Accounts" title="No account" actions={<Button size="sm" onClick={() => app.signIn(COTAL_CLOUD_IDP)}>Sign in</Button>}>Sign in to Cotal Cloud, and agents such as Claude Code and Codex can work on this computer. Your browser opens for that.</Row>}
      {adding === "cloud" && !unread && <AddCloud onServer={() => setAdding("server")} onClose={close} />}
      {adding === "server" && !unread && <Row name="Add account" title="Another Cotal server" below={<HostForm onClose={close} />} />}
    </Group>
  );
}

/** Cotal Cloud comes first where it isn't in the list yet. Another server is one press further. */
function AddCloud({ onServer, onClose }: { onServer: () => void; onClose: () => void }) {
  const app = useApp(), title = useRef<HTMLSpanElement>(null);
  // The button that opened this is gone. Another press of the same key must not sign in.
  useEffect(() => { title.current?.focus(); }, []);
  return (
    <Row name="Add account" title={<span ref={title} tabIndex={-1}>Cotal Cloud</span>} actions={<>
      <Button size="sm" onClick={() => { onClose(); app.signIn(COTAL_CLOUD_IDP); }}>Sign in</Button>
      <Button size="sm" variant="ghost" onClick={onServer}>Use another server</Button>
      <Button size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
    </>}>Sign in, and agents can work on this computer for your spaces there. If your company or project runs its own Cotal server, choose Use another server.</Row>
  );
}

/** Where nothing is saved there is nothing to sign out of, and a sign-in that works needs no other one. */
const SIGN_IN = new Set(["signed-out", "none", "sign-in-required", "account-selection-required"]), NO_SIGN_OUT = new Set(["signed-out", "none"]);

function Account({ account }: { account: ComputerAccount }) {
  const app = useApp(), provider = account.idpUrl!, key = canonicalProvider(provider), operation = useOperation(accountKey(provider));
  const state = useStore(app.accounts), approval = useStore(app.approvals).all[key], question = state.questions[key], outcome = state.outcomes[key], host = hostOf(provider);
  useStore(app.spaces);
  // A sign-in would be saved in the file that can't be read.
  const unread = accountsUnread(useStore(app.service).status);
  const signedIn = holdsSignIn(account), label = shownAccountLabel(account.label), signIn = !unread && SIGN_IN.has(account.mode), here = signedIn && app.spaces.of(provider).length > 0;
  const actions = question ? null : <>
    {signIn && <Button size="sm" aria-label={`Sign in to ${host}`} onClick={() => app.signIn(provider)}>Sign in</Button>}
    {signIn && account.mode === "signed-out" && <Button size="sm" variant="ghost" aria-label={`Remove ${host} from this list`} onClick={() => void app.accounts.remove(provider)}>Remove</Button>}
    {here && <Button size="sm" variant="ghost" aria-label={`Turn off spaces: ${host}`} onClick={() => void app.accounts.askSpaces(provider)}>Turn off spaces</Button>}
    {!NO_SIGN_OUT.has(account.mode) && <Button size="sm" variant={signIn ? "ghost" : "outline"} aria-label={`Sign out of ${host}`} onClick={() => void app.accounts.askSignOut(provider)}>Sign out</Button>}
  </>;
  const next = outcome && "label" in outcome.action ? outcome.action.label : undefined, closed = outcome?.action.kind === "check-access" ? outcome.action.localFile : undefined;
  const confirm = !question ? "" : question.kind === "access" ? "Change access" : question.kind === "spaces" ? "Turn off" : question.file ? "Sign out on this computer only" : "Sign out";
  const below = question ? <Ask lead={question.lead} items={question.kind === "sign-out" ? undefined : question.items} confirm={confirm} harmless={question.kind === "access"} onConfirm={() => void app.accounts.confirm(provider)} onCancel={() => app.accounts.clear(provider)}>{question.text}</Ask>
    : approval ? <Approval key={approval.url} provider={key} />
    : outcome ? (
      <div className="rounded-lg bg-muted px-3 py-2.5">
        <p role={outcome.problem ? "alert" : "status"} className={outcome.problem ? "text-destructive" : undefined}>{outcome.text}</p>
        {outcome.detail && <Details>{outcome.detail}</Details>}
        <div className="mt-2 flex flex-wrap gap-2">
          {next && <Button size="sm" variant="outline" onClick={() => app.accounts.next(provider)}>{next}</Button>}
          {closed && <Button size="sm" variant="outline" onClick={() => void app.accounts.askSignOut(provider, closed)}>Sign out on this computer only</Button>}
          <Button size="sm" variant="ghost" onClick={() => app.accounts.clear(provider)}>Dismiss</Button>
        </div>
      </div>
    ) : undefined;
  return (
    <Row name={host} title={label ?? host} operation={operation} provider={provider} actions={actions} below={below}>
      {signedIn ? label ? host : "Signed in" : unread ? account.message === unread ? unread : "Cotal can't check this account right now." : account.mode === "none" ? "Not signed in" : account.message ?? "Sign in again to use its spaces."}
      {signedIn && account.message && <span className="block">{account.message}</span>}
    </Row>
  );
}

// Updates -------------------------------------------------------------------------------------------------------------------------

function AppUpdates() {
  const app = useApp(), { all } = useStore(app.operations), { forUpdate } = useStore(app.presence), { asking } = useStore(app.updates), moves = forUpdate && all.move?.state !== "failed" ? all.move : undefined;
  const operation = moves ?? all.update, saving = all["update-policy"], changing = all.service && all.service.state !== "failed";
  useStore(app.facts);
  const service = useStore(app.service), pause = service.phase === "ready" ? windowsPauseSummary(serviceUpdates(service.status)) : undefined;
  const { summary, state, action, fallback, check, lastCheck, before, detail, policy, older, progress } = app.update(), quiet = !operation || operation.state === "failed";
  return (
    <Group title="Updates">
      <Row name="Updates" title={<span id="settings-update-summary" role="status" data-update-state={state}>{summary}</span>} operation={operation} said={state === "downloading"}
        actions={!asking && <>
          {action && <Button key={action.intent ?? action.step} id="restart-update" size="sm" onClick={() => app.updateStep(action.step)}>{action.label}</Button>}
          {fallback && <Button key={fallback.step} size="sm" variant="outline" onClick={() => app.updateStep(fallback.step)}>{fallback.label}</Button>}
          {check && <Button id="check-updates" size="sm" variant="outline" onClick={() => void app.updates.check()}>{check}</Button>}
        </>}
        below={asking ? <RestartQuestion /> : detail && quiet ? <Details id="update-result-text">{detail}</Details> : undefined}>
        {before && <span className="block">{before}</span>}{pause && <span className="block">{pause}</span>}{state !== "reopen-app" && <span id="settings-last-check">{lastCheck || "Not checked yet"}</span>}
      </Row>
      {older && !progress && <Row name="Background service" title={older.text} actions={older.action && !changing && <Button key={older.action.step} size="sm" variant="outline" onClick={() => app.updateStep(older.action!.step)}>{older.action.label}</Button>} />}
      <Row name="Automatic updates" title={policy.label} operation={saving}
        actions={policy.lost ? <Button id="update-preference-on" size="sm" variant="outline" onClick={() => void app.updates.setPolicy(true)}>Turn on automatic updates</Button>
          : policy.known && <Switch id="update-preference" label={policy.label} on={policy.on} onChange={on => void app.updates.setPolicy(on)} />}>
        <span id="update-policy">{policy.description}</span>
      </Row>
    </Group>
  );
}

// Full access ---------------------------------------------------------------------------------------------------------------------

/** What each choice means here. A file that can't be opened has no record, so nobody can be asked about it. */
const FULL_ACCESS = {
  undecided: ["Not decided", "Agents and workflows that Cotal started on this computer can already start Claude Code with Full access. Any other start with Full access, yours included, needs your yes here first."],
  allowed: ["Allowed", "Everyone who may start agents on this computer can start Claude Code with Full access. After a reset, agents and workflows that Cotal started on this computer still can."],
  never: ["Never", "Nobody can start Claude Code with Full access."],
  unreadable: ["The saved choice can't be read", "Nobody can start Claude Code with Full access until you choose again."],
  closed: ["The file with this choice can't be opened", "Nobody can start Claude Code with Full access. You can allow it again once the file can be opened."],
} as const;
const FULL_ACCESS_ASK = { allowed: ["Allow Full access for Claude Code on this computer?", "Allow Full access"], undecided: ["Let agents start Claude Code with Full access again?", "Reset to Not decided"] } as const;

function FullAccess() {
  const app = useApp(), { choice, record, lost, late, question, note } = useStore(app.fullAccess), operation = useOperation("full-access");
  const [title, text] = choice ? FULL_ACCESS[choice === "unreadable" && !record ? "closed" : choice] : lost ? ["Cotal couldn't confirm this choice", operation ? "" : "Check again to see what applies now."] : ["Reading your choice…", ""];
  const button = (label: string, press: () => void, variant: "outline" | "ghost" = "outline") => <Button size="sm" variant={variant} aria-label={`${label}: Full access`} onClick={press}>{label}</Button>;
  return (
    <Group title="Full access" note="With Full access, Claude Code runs commands without asking you. This choice is for agents without a terminal window, and for your account on this computer. Claude Code in a terminal asks by itself.">
      <Row name="Full access" long title={<span id="full-access" role="status" className="relative"><span className="sr-only">Full access: </span>{title}</span>} operation={operation}
        actions={!question && <>
          {record && choice !== "allowed" && button("Review and allow", () => void app.fullAccess.ask("allowed"))}
          {record && choice === "allowed" && button("Reset to Not decided", () => void app.fullAccess.reset())}
          {record && (choice === "never" || choice === "unreadable") && button("Reset to Not decided", () => void app.fullAccess.ask("undecided"), "ghost")}
          {(lost || choice && !record) && button("Check again", () => void app.fullAccess.check())}
        </>}
        control={button(choice === "never" ? "Keep Never" : "Never allow", () => void app.fullAccess.never(), "ghost")}
        below={question && <Ask key={question.choice} lead={FULL_ACCESS_ASK[question.choice][0]} parts={question.text.map(part => ({ text: part }))} confirm={FULL_ACCESS_ASK[question.choice][1]} onConfirm={() => void app.fullAccess.answer()} onCancel={() => app.fullAccess.close()} />}>
        {note && <span className="block text-foreground">{note}</span>}
        {late && <span className="block text-foreground">An earlier save may still finish and change this.</span>}
        {text}
        <span className="block">{choice !== "never" && "With Never allow, no agent starts with Full access. One that is starting right now may be stopped too. "}Agents that run already keep going until you stop them.</span>
      </Row>
    </Group>
  );
}

// The background service ----------------------------------------------------------------------------------------------------------

const QUESTIONS = { stop: "Stop the background service?", restart: "Restart the background service?", remove: "Remove the background service?" };
const CONFIRM = { stop: "Stop", restart: "Restart", remove: "Remove" };
const CHANGED = [{ text: "Nothing was done. Cotal has to ask you about the one that runs now." }];

function BackgroundService() {
  const app = useApp(), service = useStore(app.service), { phase, portrait, looking = false, notice } = service, { ask, expired } = useStore(app.window), operation = useOperation("service"), fixing = useOperation("fix");
  const unsure = unsureOf(service), absent = phase === "not-set-up" && !unsure || portrait?.availability === "absent", stopped = phase === "stopped" || unsure || portrait?.availability === "stopped" && phase !== "ready";
  const line = serviceTitle(service, operation !== undefined && operation.state !== "failed");
  const elsewhere = setUpElsewhere(portrait), runs = portrait && !ask ? serviceRuns(portrait) : [];
  const failure = operation?.state === "failed" ? operation.failure : undefined;
  // What failed has its button in the failure. A stop whose end nobody saw can also be asked for once more.
  const button = (what: ServiceAction, label: string, variant: "outline" | "ghost" = "outline") => failure === FAILED[what] && !(what === "stop" && uncertain(operation!.error)) ? null : <Button key={what} id={`service-${what}`} size="sm" variant={variant} aria-label={`${label} the background service`} onClick={() => app.ask(what)}>{label}</Button>;
  return (
    <>
      <Group title="Background service" note="It connects your spaces to this computer and runs their agents, also while this window is closed.">
        <Row name="Background service" title={<span id="service-portrait">{line}</span>} operation={operation} keeps
          actions={!ask && (absent ? failure !== FAILED.start && <Button size="sm" onClick={() => void app.service.start()}>Set up</Button> : <>
            {stopped ? !elsewhere && failure !== FAILED.start && <Button id="service-start" size="sm" aria-label="Start the background service" onClick={() => void app.service.start()}>Start</Button> : <>{!elsewhere && button("restart", "Restart")}{button("stop", "Stop")}</>}
            {elsewhere ? !fixing && <Button key="take-over" size="sm" onClick={() => app.takeOver()}>Use this app</Button> : button("remove", "Remove", "ghost")}
          </>)}
          below={ask && (expired ? <Ask key={ask} lead="The background service changed in the meantime" parts={CHANGED} confirm="Check again" harmless onConfirm={() => app.askAgain()} onCancel={() => app.ask()} />
            : <Ask key={ask} lead={QUESTIONS[ask]} parts={serviceQuestion(ask, portrait, looking, ask === "remove" ? app.spacesStillListingComputer() : undefined)} confirm={CONFIRM[ask]} onConfirm={() => app.answer()} onCancel={() => app.ask()} />)}>
          {notice ?? portrait?.location}
          {elsewhere && <span className="block">{stopped ? "Another copy of Cotal set it up. Choose Use this app to run it from here." : "Another copy of Cotal set it up. This app can stop it, but can't restart or remove it."}</span>}
          {runs.map(({ text, items }) => <div key={text}>{text}{items && <ul className="max-h-40 list-disc overflow-auto pl-5">{items.map((item, at) => <li key={at} className="break-words">{item}</li>)}</ul>}</div>)}
        </Row>
        {fixing && <Row name="Background service" title="What Cotal found" operation={fixing} />}
      </Group>
      <FixCard />
    </>
  );
}

// Logs ----------------------------------------------------------------------------------------------------------------------------

function Logs() {
  const app = useApp(), { of, text, truncated } = useStore(app.logs), { rows } = useStore(app.home), operation = useOperation("log"), [which, setWhich] = useState("");
  const spaces = rows.filter(row => row.group !== "other"), chosen = spaces.some(row => row.space === which) ? which : "";
  const shown = of === undefined ? undefined : of === "" ? "Background service" : app.spaces.label(of);
  const body: ReactNode = text === undefined ? undefined : (
    <div>
      <p className="mb-1.5">{shown}{truncated && ", the newest part"}</p>
      <pre id="service-log-text" role="region" tabIndex={0} aria-label={`Log: ${shown}`} className="max-h-72 overflow-auto rounded-lg border bg-background p-3 font-mono text-xs whitespace-pre-wrap">{text || "The log is empty."}</pre>
    </div>
  );
  return (
    <Group title="Logs">
      <Row name="Logs" title="Recent log" operation={operation}
        actions={<>
          {spaces.length > 0 && <select id="log-of" aria-label="Which log" value={chosen} onChange={event => setWhich(event.target.value)} className="h-7 max-w-56 rounded-2xl border border-input bg-card px-2">
            <option value="">Background service</option>
            {spaces.map(row => <option key={row.space} value={row.space}>{`${row.label}: its agents`}</option>)}
          </select>}
          <Button id="read-log" size="sm" variant="outline" onClick={() => void app.logs.read(chosen)}>{text === undefined ? "Show log" : "Read again"}</Button>
          {text !== undefined && <Copy value={text} label="Copy log" />}
          {text !== undefined && <Button size="sm" variant="ghost" onClick={() => app.logs.close()}>Close log</Button>}
        </>} below={body}>Read it through before you share it.</Row>
    </Group>
  );
}


function About() {
  const app = useApp(), { version } = useStore(app.facts), { status } = useStore(app.service);
  return (
    <Group title="About">
      <Row name="Cotal" title={version ? `Cotal ${version}` : "Cotal"} actions={version && <Button id="release-notes" size="sm" variant="outline" onClick={() => app.browse(releaseUrl(version))}>Release notes</Button>}>
        {status?.version ? `Background service ${String(status.version)}` : "The background service isn't running."}
      </Row>
    </Group>
  );
}
