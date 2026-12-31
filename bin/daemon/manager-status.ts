import { existsSync, readdirSync } from "node:fs";
import { dirname } from "node:path";
import { seatRecordPath } from "@cotal-ai/workspace";
import { agentAppFailure, cannotRunHere, SPACE_ACCESS_UNCONFIRMED } from "./account-state.js";
import { hasDeferredWindowsManagerStart } from "./generation.js";
import type { Live } from "./manager.js";
import type { ManagerStartFailureCode } from "./manager-start-failure.js";
import { daemonManagerRoot } from "./manager-root.js";
import { ManagerUnit, type ManagerChild } from "./manager-unit.js";
import { daemonManagerIntentFile } from "./manager-withdrawal.js";
import type { HostedManager } from "./protocol.js";
import { SwitchKept } from "./space-switch.js";

export function childIsLive(child: ManagerChild | undefined): boolean {
  return !!child?.pid && (child instanceof ManagerUnit ? child.connected : child.exitCode === null && child.signalCode === null);
}

/** An agent host that runs and has its space, and says that no agent app is installed here for it. While it has lost the space, that is
 *  what it is missing, and its list of apps may be older than the loss. */
export function withoutAgentApp(manager: Pick<HostedManager, "state" | "connectors" | "connection"> | undefined): boolean {
  return manager?.state === "answering" && manager.connection === undefined && manager.connectors !== undefined && !manager.connectors.some(connector => connector.state === "available")
    && agentAppFailure(manager.connectors) === undefined;
}

const APPLICATIONS: Record<string, string> = { claude: "Claude Code", codex: "Codex", hermes: "Hermes", jcode: "Jcode", opencode: "OpenCode", pi: "pi" };
// An extension names its own agent, so a name such as "constructor" must not find what every object has.
const applicationName = (agent: string): string | undefined => Object.hasOwn(APPLICATIONS, agent) ? APPLICATIONS[agent] : undefined;

/** The agent apps that an agent host can run here once they are installed, by the names people know them by. Empty where every one that
 *  Cotal knows is said not to run here. */
export function installableApplications({ connectors = [] }: Pick<HostedManager, "connectors">): string[] {
  const named = [...new Set(connectors.flatMap(({ agent, reason }) => {
    if (cannotRunHere(reason)) return [];
    const known = applicationName(agent);
    if (known) return [known];
    const missing = / harness needs (.+) on PATH/.exec(reason ?? "");
    return missing ? missing[1]!.split(", ") : agent === "(inventory)" || !agent.trim() ? [] : [agent];
  }))];
  const notHere = connectors.filter(({ reason }) => cannotRunHere(reason)).map(({ agent }) => applicationName(agent));
  return named.length ? named : Object.values(APPLICATIONS).filter(name => !notHere.includes(name));
}

/** What setup says last on a computer where no agent app runs yet. */
export const noAgentAppYet = (apps: readonly string[]): string => `no agent app runs here yet; install ${apps.join(" or ") || "one"} and make sure it runs in this terminal, then run the same setup command again`;

/** A start that takes itself off its host when it ends, and only itself. */
export function ownStart(l: Live, start: Promise<HostedManager>): Promise<HostedManager> {
  const own: Promise<HostedManager> = start.finally(() => { if (l.starting === own) l.starting = undefined; });
  return own;
}

/** Start a Manager that waits for its next try now, as its timer would. Where its timer or another request was first, this is the start
 *  they began. Undefined where there is neither, as in a space that was turned off meanwhile. */
export function startWaitingHost(l: Live | undefined, launch: (l: Live) => Promise<HostedManager>): Promise<HostedManager> | undefined {
  if (!l || l.stopping) return undefined;
  if (l.starting || !l.timer || l.retryAt === undefined || l.view.state !== "restarting") return l.starting;
  clearTimeout(l.timer);
  l.timer = undefined;
  return l.starting = launch(l);
}

/** End a start that is under way, for a space that is being taken off this computer. That removal still finds everything else as it is. */
export async function endHostedStart(l: Live | undefined, stop: (l: Live) => Promise<unknown>): Promise<void> {
  if (!l?.starting) return;
  l.stopping = true;
  await stop(l);
}

/** Whether the space has no record of an agent. An agent outlives its Manager, and the next one takes it back by its record. */
function noAgentKept(home: string, space: string): boolean {
  try { return readdirSync(dirname(seatRecordPath(daemonManagerRoot(space, home), space, "agent"))).length === 0; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

/** Whether none of the space's agent hosts was launched since it was off, none from before is recorded and none left an agent, so none runs there. */
export function nothingLaunched(view: HostedManager, l: Live | undefined, home: string): boolean {
  return !l?.launched && !l?.child && !view.hostingIntent && view.registrationCleanup === undefined && noAgentKept(home, view.space);
}

/** Take a space back as long as `free`: no agent runs in it. A start that has begun goes on meanwhile and waits before its launch (`beforeLaunch`).
 *  It ends there where the space is off again. Where it isn't, the start launches as if nobody had asked. */
export async function takeBackUnlaunched(l: Live | undefined, free: () => boolean, takeBack: (still: () => boolean) => Promise<void>): Promise<void> {
  if (!free()) throw new SwitchKept("The space's agent host may have been launched already, so the space stays on.");
  let goOn = () => {};
  if (l) l.takingBack = new Promise<void>(resolve => { goOn = resolve; });
  try {
    await takeBack(free);
    if (l) l.stopping = true;
  } finally {
    if (l) l.takingBack = undefined;
    goOn();
  }
}

/** The last wait of a start: nothing is launched in a space that is being taken back. */
export async function beforeLaunch<T>(l: Live, ready: Promise<T>): Promise<T> {
  const value = await ready;
  while (l.takingBack) await l.takingBack;
  return value;
}

export function accessUnconfirmed(local: Live | undefined): boolean {
  return local?.view.state === "starting" && !local.stopping && childIsLive(local.child) && local.accessObservation?.child === local.child && local.accessObservation?.observedAt === local.view.observedAt;
}

/** `held`: an update or another change of the service lets nothing start now, so nobody can say when the next try is. A space that is
 *  being turned off has none. */
export function hostedManagerStatus(space: string, view: HostedManager, current: Live | undefined, home: string, startupFailure: (space: string) => ManagerStartFailureCode | undefined, command: (text: string) => string, held = false): HostedManager {
  const starting = view.state === "starting" || view.state === "restarting" ? current : undefined;
  const retried = starting?.exits;
  const wait = starting?.stopping ? undefined : starting?.unitUnconfirmedSince;
  const code = view.state === "refused" ? startupFailure(space) : retried?.code;
  const target = code === "update-pending" ? current?.deferredWindowsTarget : undefined;
  return { ...view, ...(wait !== undefined ? { unitUnconfirmedSince: wait } : {}), ...(view.state === "starting" && accessUnconfirmed(current) ? { accessObservation: SPACE_ACCESS_UNCONFIRMED } : {}), hostingIntent: existsSync(daemonManagerIntentFile(space, home)), ...(retried ? { exitsInARow: retried.count } : {}), ...(!held && !starting?.stopping && starting?.timer && starting.retryAt !== undefined ? { nextTryAt: new Date(starting.retryAt).toISOString() } : {}), ...(code ? { startupFailure: code } : {}), ...(target && hasDeferredWindowsManagerStart(target) ? { windowsActivationDeferred: true } : {}), ...(view.next ? { next: command(view.next) } : {}), ...(view.reason ? { reason: command(view.reason) } : {}), ...(view.lastRefusal ? { lastRefusal: command(view.lastRefusal) } : {}) };
}
