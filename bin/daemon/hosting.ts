import type { HostedManager } from "./protocol.js";
import { otherSpaceMessage } from "./account-state.js";
import { hostingCheck } from "./connect.js";
import type { Live } from "./manager.js";
import { registeredAccount } from "./service-records.js";
import { ManagerStartupError, startupPrerequisiteCode, type ManagerStartFailureCode } from "./manager-start-failure.js";

/** Inspect or start the agent host of a space. */
export async function ensureHostedManager(space: string, managers: {
  refresh(space: string): Promise<HostedManager>;
  start(space: string): Promise<HostedManager>;
}): Promise<HostedManager> {
  const current = await managers.refresh(space);
  return current.state === "answering" ? current : managers.start(space);
}

/** Whether this machine's sign-in was accepted for the space, whatever else stands in the way of a registration there. */
export function hostingPrerequisite(outcome: string): boolean {
  return ["ready-to-host", "ready-to-register", "unsupported-by-space", "account-mismatch"].includes(outcome);
}

const UNANSWERED_SPACE_MESSAGE = "The space didn't answer, so Cotal can't tell yet whether it is still the one that this computer knew before.";

/** Why an agent host doesn't start now. `waits`: the space gave no usable answer, and the next try may get one. */
export interface HeldStart { readonly reason: string; readonly next: string; readonly code: ManagerStartFailureCode; readonly waits: boolean }

/** What holds up a start in a space that this computer knew before. It starts only where the space has just answered as the same one.
 *  Where this computer knew nothing there is nothing to compare, so nothing is asked. */
export async function heldStart(space: string, home: string, signal?: AbortSignal): Promise<HeldStart | undefined> {
  try { if (registeredAccount(space, home) === undefined) return undefined; }
  catch { /* The check below says that it can't be read. */ }
  const refusals: ManagerStartFailureCode[] = [];
  const answer = await hostingCheck(space, home, signal, code => { refusals.push(code); });
  if (answer.outcome === "ready-to-host") return undefined;
  const again = `run \`cotal daemon service-disconnect --space ${space}\`, then \`cotal daemon setup --space ${space}\``;
  if (answer.outcome === "account-mismatch" || answer.outcome === "unsupported-by-space")
    return { reason: otherSpaceMessage(answer.outcome), next: again, code: "space-unavailable", waits: false };
  if (answer.outcome === "unreachable" || (answer.outcome === "refused" && refusals.length === 0))
    return { reason: UNANSWERED_SPACE_MESSAGE, next: `read \`cotal daemon status --space ${space}\`; the daemon will retry`, code: "space-unavailable", waits: true };
  return { reason: answer.message, next: answer.remedy ?? `correct the cause and run \`cotal daemon setup --space ${space}\``,
    code: refusals[0] ?? startupPrerequisiteCode(answer.outcome), waits: false };
}

/** Ask that right before a launch, whoever or whatever asked for the start. Turning the space off ends the question. */
export async function mayLaunch(l: Live, home: string, host: {
  ended(): boolean;
  refuse(l: Live, reason: string, next: string, code: ManagerStartFailureCode): unknown;
  schedule(l: Live): void;
}): Promise<boolean> {
  const asking = l.asking = new AbortController();
  const held = await heldStart(l.view.space, home, asking.signal).finally(() => { l.asking = undefined; });
  if (host.ended()) return false;
  if (!held) return true;
  if (!held.waits) { host.refuse(l, held.reason, held.next, held.code); return false; }
  // Why it didn't start before is over, and the account's host is told what holds it up now.
  l.startupFailure = held.code;
  l.view = { ...l.view, state: "restarting", connection: { state: "unreachable", reason: held.reason }, reason: held.reason, lastRefusal: undefined, next: held.next };
  host.schedule(l);
  return false;
}

/** Refuse to start an agent host that the space can't have here, before anything is saved for it. A space may run agents without taking
 *  service registrations. It doesn't say which account it has then, which matters only where this computer knew one: an agent host that
 *  `runs` there goes on, and none is started. */
export async function checkHostingPrerequisite(space: string, home: string, runs: boolean): Promise<void> {
  let refusal: ManagerStartFailureCode | undefined;
  const { outcome } = await hostingCheck(space, home, undefined, code => { refusal = code; });
  if (outcome === "ready-to-host" || (outcome === "unsupported-by-space" && (runs || registeredAccount(space, home) === undefined))) return;
  throw new ManagerStartupError(refusal ?? startupPrerequisiteCode(outcome), outcome);
}
