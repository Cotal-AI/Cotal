import { useState, type ReactNode } from "react";
import { Approval } from "../components/Approval";
import { Ask } from "../components/Ask";
import { FixCard } from "../components/FixCard";
import { HostForm } from "../components/HostForm";
import { Details, Group, Row } from "../components/Row";
import { Switch } from "../components/Switch";
import { computerName } from "../computer-name";
import { useStore } from "../lib/react";
import { useApp, useOperation } from "../lib/use-app";
import { canonicalProvider, COTAL_CLOUD_IDP, shownAccountLabel, type ComputerAccount } from "../model";
import { AGENTS_UNREAD, REMOVE_SERVICE_ASK, restartAsk, servicePortraitLine, stopPreviewCopy, type ServicePortrait } from "../service-manage";
import { accountsOf } from "../space-rows";
import { accountKey, hostOf } from "../state/accounts";
import { releaseUrl } from "../updates";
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
        {details}{details && <br />}The dashboard uses this name.
      </Row>
      {presence.loaded && (
        <Row name="Open at login" title="Open at login" operation={login}
          actions={<Switch id="autostart" label="Open Cotal at login" on={presence.loginEnabled} disabled={presence.loginError !== undefined} onChange={on => void app.presence.setLogin(on)} />}>
          {presence.loginError ?? `Shows Cotal in your ${platform === "darwin" ? "menu bar" : "system tray"} after you sign in.`}
        </Row>
      )}
      {presence.pinOffer && (
        <Row name="Taskbar" title="Pin Cotal to the taskbar" operation={pin}
          actions={<><Button size="sm" variant="outline" onClick={() => void app.presence.pin()}>Pin to taskbar</Button><Button size="sm" variant="ghost" onClick={() => void app.presence.dismiss("pin")}>Not now</Button></>}>
          {presence.pinMessage || "Cotal stays within reach after you close its window. Windows asks you to approve."}
        </Row>
      )}
      {move && <Row name="Cotal" title="Where Cotal is installed" operation={move} />}
    </Group>
  );
}

function Rename({ name, onClose }: { name: string; onClose: () => void }) {
  const app = useApp(), [error, setError] = useState("");
  return (
    <form noValidate className="flex flex-wrap items-start gap-2" onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}
      onSubmit={event => {
        event.preventDefault();
        try { const next = computerName(String(new FormData(event.currentTarget).get("name"))); onClose(); if (next !== name) void app.rename(next); }
        catch (reason) { setError((reason as Error).message); }
      }}>
      <div className="min-w-0 flex-1 basis-56">
        <Input id="computer-name-input" name="name" defaultValue={name} autoFocus aria-label="Computer name" aria-invalid={error ? true : undefined} aria-describedby="computer-name-error" className="h-7 border-input bg-card" onFocus={event => event.currentTarget.select()} />
        <p id="computer-name-error" role="alert" className="mt-1 text-destructive empty:hidden">{error}</p>
      </div>
      <Button size="sm" type="submit">Save</Button>
      <Button size="sm" variant="outline" onClick={onClose}>Cancel</Button>
    </form>
  );
}

// Accounts ------------------------------------------------------------------------------------------------------------------------

function Accounts() {
  const app = useApp(), { status } = useStore(app.service), { all } = useStore(app.operations), [adding, setAdding] = useState(false);
  const accounts = accountsOf(status), known = new Set(accounts.map(account => canonicalProvider(account.idpUrl!)));
  const others = Object.keys(all).filter(key => key.startsWith("account:")).map(key => key.slice("account:".length)).filter(provider => !known.has(provider));
  return (
    <Group title="Accounts" action={!adding && <Button size="sm" variant="ghost" onClick={() => setAdding(true)}>Add account</Button>}>
      {accounts.map(account => <Account key={account.idpUrl} account={account} />)}
      {others.map(provider => <Account key={provider} account={{ idpUrl: provider, mode: "none", hostSupport: "", spaces: [] }} />)}
      {!accounts.length && !others.length && !adding && <Row name="Accounts" title="No account" actions={<Button size="sm" onClick={() => app.signIn(COTAL_CLOUD_IDP)}>Sign in</Button>}>Sign in, and your spaces can run agents on this computer.</Row>}
      {adding && <Row name="Add account" title="Another Cotal host" below={<HostForm onClose={() => setAdding(false)} />} />}
    </Group>
  );
}

function Account({ account }: { account: ComputerAccount }) {
  const app = useApp(), provider = account.idpUrl!, key = canonicalProvider(provider), operation = useOperation(accountKey(provider));
  const state = useStore(app.accounts), approval = useStore(app.approvals).all[key], question = state.questions[provider] ?? state.questions[key], outcome = state.outcomes[provider] ?? state.outcomes[key];
  const mine = state.questions[key] || state.outcomes[key] ? key : provider, host = hostOf(provider);
  const signedIn = account.mode === "account", label = shownAccountLabel(account.label, account.sub);
  const actions = question ? null : signedIn ? <Button size="sm" variant="outline" aria-label={`Sign out of ${host}`} onClick={() => void app.accounts.askSignOut(provider)}>Sign out</Button>
    : <><Button size="sm" aria-label={`Sign in to ${host}`} onClick={() => app.signIn(provider)}>Sign in</Button>{account.mode === "sign-in-required" && <Button size="sm" variant="ghost" aria-label={`Sign out of ${host}`} onClick={() => void app.accounts.askSignOut(provider)}>Sign out</Button>}</>;
  const next = outcome && "label" in outcome.action ? outcome.action.label : undefined;
  const below = question ? <Ask lead={question.kind === "sign-out" ? question.lead : undefined} items={question.kind === "access" ? question.items : undefined} confirm={question.kind === "access" ? "Change access" : "Sign out"} harmless={question.kind === "access"} onConfirm={() => void app.accounts.confirm(mine)} onCancel={() => app.accounts.clear(mine)}>{question.text}</Ask>
    : approval ? <Approval key={approval.url} provider={key} />
    : outcome ? (
      <div className="rounded-lg bg-muted px-3 py-2.5">
        <p role={outcome.problem ? "alert" : "status"} className={outcome.problem ? "text-destructive" : undefined}>{outcome.text}</p>
        {outcome.detail && <Details>{outcome.detail}</Details>}
        <div className="mt-2 flex flex-wrap gap-2">
          {next && <Button size="sm" variant="outline" onClick={() => app.accounts.next(mine)}>{next}</Button>}
          <Button size="sm" variant="ghost" onClick={() => app.accounts.clear(mine)}>Dismiss</Button>
        </div>
      </div>
    ) : undefined;
  return <Row name={host} title={label ?? host} operation={operation} provider={provider} actions={actions} below={below}>{signedIn ? label ? host : "Signed in" : account.mode === "none" ? "Not signed in" : account.message ?? "Sign in again to use its spaces."}</Row>;
}

// Updates -------------------------------------------------------------------------------------------------------------------------

function AppUpdates() {
  const app = useApp(), operation = useOperation("update"), saving = useOperation("update-policy"), { asking } = useStore(app.updates);
  useStore(app.facts);
  useStore(app.service);
  useStore(app.operations);
  const { summary, state, action, check, lastCheck, detail, policy } = app.update(), quiet = !operation || operation.state === "failed";
  return (
    <Group title="Updates">
      <Row name="Updates" title={<span id="settings-update-summary" role="status" data-update-state={state}>{summary}</span>} operation={operation} said={state === "downloading"}
        actions={!asking && <>
          {action && <Button id="restart-update" size="sm" onClick={() => app.updateStep(action.step)}>{action.label}</Button>}
          {check && state !== "checking" && <Button id="check-updates" size="sm" variant="outline" onClick={() => void app.updates.check()}>{check}</Button>}
        </>}
        below={asking ? <RestartQuestion /> : detail && quiet ? <Details id="update-result-text">{detail}</Details> : undefined}>
        <span id="settings-last-check">{lastCheck || "Not checked yet"}</span>
      </Row>
      <Row name="Automatic updates" title={policy.label} operation={saving}
        actions={policy.lost ? <Button id="update-preference-on" size="sm" variant="outline" onClick={() => void app.updates.setPolicy(true)}>Turn on automatic updates</Button>
          : <Switch id="update-preference" label={policy.label} on={policy.on} disabled={!policy.known} onChange={on => void app.updates.setPolicy(on)} />}>
        <span id="update-policy">{policy.description}</span>
      </Row>
    </Group>
  );
}

// The background service ----------------------------------------------------------------------------------------------------------

function BackgroundService() {
  const app = useApp(), { phase, portrait, notice, status } = useStore(app.service), { ask } = useStore(app.window), operation = useOperation("service"), fixing = useOperation("fix");
  const absent = phase === "not-set-up" || portrait?.availability === "absent", stopped = phase === "stopped" || portrait?.availability === "stopped" && phase !== "ready";
  const line = portrait ? servicePortraitLine(portrait) : phase === "ready" ? `Running · version ${String(status?.version ?? "unknown")}` : absent ? "No background service is set up." : stopped ? "Stopped" : phase === "checking" ? "Reading the background service…" : "It isn't answering.";
  const button = (what: "stop" | "restart" | "remove", label: string, variant: "outline" | "ghost" = "outline") => <Button id={`service-${what}`} size="sm" variant={variant} aria-label={`${label} the background service`} onClick={() => app.ask(what)}>{label}</Button>;
  return (
    <>
      <Group title="Background service" note="It connects your spaces to this computer and runs their agents, also while this window is closed.">
        <Row name="Background service" title={<span id="service-portrait">{line}</span>} operation={operation}
          actions={!ask && (absent ? <Button size="sm" onClick={() => void app.service.start()}>Set up</Button> : <>
            {stopped ? <Button id="service-start" size="sm" aria-label="Start the background service" onClick={() => void app.service.start()}>Start</Button> : <>{button("restart", "Restart")}{button("stop", "Stop")}</>}
            {button("remove", "Remove", "ghost")}
          </>)}
          below={ask && <ServiceQuestion what={ask} portrait={portrait} />}>
          {notice ?? portrait?.location}
        </Row>
        {fixing && <Row name="Background service" title="What Cotal found" operation={fixing} />}
      </Group>
      <FixCard />
    </>
  );
}

const QUESTIONS = { stop: "Stop the background service?", restart: "Restart the background service?", remove: "Remove the background service?" };
const CONFIRM = { stop: "Stop", restart: "Restart", remove: "Remove" };

/** Says which agents stop. When that can't be read it says so, and the person can still go ahead. */
function ServiceQuestion({ what, portrait }: { what: "stop" | "restart" | "remove"; portrait?: ServicePortrait }) {
  const app = useApp(), lines = portrait?.lines ?? [], held = portrait?.heldAgents, unread = !portrait || portrait.lines === null;
  const text = what === "remove" ? REMOVE_SERVICE_ASK : unread ? AGENTS_UNREAD : what === "stop" ? stopPreviewCopy(held ? { heldAgents: held } : {}, lines) : restartAsk(lines, held) || AGENTS_UNREAD;
  return <Ask lead={QUESTIONS[what]} items={lines.map(item => item.label)} confirm={CONFIRM[what]} onConfirm={() => app.answer()} onCancel={() => app.ask(undefined)}>{text}</Ask>;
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
          {text !== undefined && <CopyLog text={text} />}
          {text !== undefined && <Button size="sm" variant="ghost" onClick={() => app.logs.close()}>Close log</Button>}
        </>} below={body}>Read it through before you share it.</Row>
    </Group>
  );
}

function CopyLog({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return <Button size="sm" variant="outline" onClick={() => void navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2_000); }, () => undefined)}>{copied ? "Copied" : "Copy log"}</Button>;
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
