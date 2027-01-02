/** The agent app changes, sign-ins, API keys and sign-outs from Cotal Cloud on this computer: the desktop app's own operations behind the
 *  service's steps. The Manager that asks names an app and an action. Every program, folder and address comes from the app's checked declaration here. */
import { parsePrincipalKey } from "@cotal-ai/core";
import { agentAppsFromCloud, APP_START_HOLD_MS, holdAppStarts, isCommandFailure } from "@cotal-ai/workspace";
import { withAppChange } from "./agent-app-admission.js";
import { sealForOneKey } from "./agent-app-key.js";
import { APP_OPEN, runningAgentCount } from "./agent-app-maintenance.js";
import { ElsewhereSignInFailure, type ElsewhereSignInProblem } from "./agent-app-sign-in-elsewhere.js";
import { appSignOutGaps, ownSignInLives, readSignOutInventory, runningAppAgents, type AppSignOutAgents, type AppSignOutTarget } from "./agent-app-sign-out.js";
import { agentAppRequest, appAccount, giveKeyToApp, lookAtAccountForCloud, lookAtAppForCloud } from "./desktop-agent-apps.js";
import type { DaemonPaths } from "./endpoint.js";
import type { AppSignOutManager } from "./manager-admission.js";
import type { AppAccountAnswer, AppAccountRefusal, AppAccountStart, AppUse, HostedAccountRequest, SignOutGap } from "./remote-agent-app-account-contract.js";
import { appResult, type AppManagementAnswer, type AppManagementStart, type HostedAppRequest } from "./remote-agent-app-contract.js";
import { isAccountStart, type AppOperationBinding, type AppOperationEnd, type AppRefusal, type SignOutCopy } from "./remote-agent-app-journal.js";
import { manageAgentApp, type AppLook, type AppManagementService, type AppSignInWait } from "./remote-agent-app-service.js";
import type { ChangeWork } from "./remote-agent-app-work.js";

export interface HostedAppChanges extends Pick<AppManagementService, "current" | "background"> {
  readonly paths: DaemonPaths;
  /** The agents of every space on this computer, and the ordinary Stop of one. */
  readonly agents: AppSignOutAgents;
  /** Run this while no Manager of the service starts an agent. Nothing comes back where another operation holds them. */
  withStartsHeld<T>(run: () => Promise<T>): Promise<T | undefined>;
  /** Every running Manager here: whether it keeps new agents of an app out while that is being signed out, and who it runs for. */
  managers(): Promise<readonly AppSignOutManager[]>;
}

const refused = (reason: AppRefusal): AppOperationEnd => ({ phase: "refused", reason });

function serviceFor(host: HostedAppChanges, caller: AppOperationBinding): AppManagementService {
  const { paths, current, background, withStartsHeld } = host;
  return {
    state: paths.state, current, background,
    allowed: () => agentAppsFromCloud.blockedBy() === undefined,
    look: (start, confirmed) => isAccountStart(start) ? lookAtAccount(host, caller, start, confirmed) : lookAtAppForCloud(start, paths),
    withAppChange: (app, run) => withAppChange(paths, app, run),
    async change(start, work, wait, confirmed) {
      if (isAccountStart(start)) return start.action === "sign-out" ? signOut(host, caller, start, work, confirmed!) : start.action === "sign-in" ? signIn(paths, start, work, wait) : setKey(caller.instance, start, work, wait);
      return start.action !== "remove" ? change(host, start, work) : await withStartsHeld(() => change(host, start, work)) ?? refused("busy");
    },
  };
}

export const manageHostedAgentApp = (host: HostedAppChanges, binding: AppOperationBinding, request: HostedAppRequest): Promise<AppManagementAnswer> =>
  manageAgentApp(serviceFor(host, binding), "manage", binding, request);
export const serveHostedAppAccount = (host: HostedAppChanges, binding: AppOperationBinding, request: HostedAccountRequest): Promise<AppAccountAnswer> =>
  manageAgentApp(serviceFor(host, binding), "account", binding, request);

async function change({ paths, agents }: HostedAppChanges, { name, action }: AppManagementStart, work: ChangeWork): Promise<AppOperationEnd> {
  let ran = false, unread = false;
  try {
    const result = await agentAppRequest({ op: `agent-app-${action}`, name }, "service", () => {}, {
      paths, work: { starting: () => { work.starting(); ran = true; }, started: work.started },
      runningAgents: async app => { const { rows } = await readSignOutInventory(agents); unread = !rows; return rows ? runningAgentCount(rows, app) : undefined; },
    });
    const shown = "app" in result ? result.app : undefined;
    const app = shown && (shown.state === "missing" ? { state: "missing" as const } : appResult({ state: "installed", version: shown.version }) ?? { state: "installed" as const });
    return app && (action === "remove" || app.state === "installed") ? { phase: "succeeded", app } : { phase: "unknown", reason: "unconfirmed" };
  } catch (error) { return endOf(error, ran, unread); }
}

/** A refusal before any program ran changed nothing. After that only a fresh look could tell, and it already failed. */
function endOf(error: unknown, ran: boolean, agentsUnread: boolean): AppOperationEnd {
  if (!isCommandFailure(error)) return { phase: "unknown", reason: "unconfirmed" };
  const native = error.native?.code;
  if (native === APP_OPEN || native === "SEATS_ACTIVE") return refused("in-use");
  if (error.outcome === "refused" && !ran) return refused(agentsUnread ? "agents-unconfirmed" : native === "INSTALLER_NEEDS" ? "requirements-missing"
    : error.code === "CONFLICT" ? "precondition-changed" : error.code === "UNSUPPORTED" ? "not-available" : "state-unreadable");
  return { phase: "unknown", reason: error.outcome === "unknown" ? "unconfirmed" : "change-failed" };
}

const SIGN_IN_REFUSALS: Record<ElsewhereSignInProblem, AppAccountRefusal> = {
  "old-app": "app-update-needed", disabled: "device-approval-disabled", "bad-approval": "approval-invalid", "timed-out": "approval-expired", failed: "sign-in-failed",
};

/** The app's own sign-in, approved at its provider. Its address and code go to `approve` and nowhere else. */
async function signIn(paths: DaemonPaths, { name }: AppAccountStart, work: ChangeWork, { signal, approve }: AppSignInWait): Promise<AppOperationEnd> {
  try {
    await agentAppRequest({ op: "agent-app-sign-in", name, elsewhere: true }, "service", () => {}, { paths, work },
      { attempt: "", signal, stoppedByCancel: () => {}, settled: () => {} }, approve);
    return { phase: "succeeded", account: "signed-in" };
  } catch (error) {
    // The provider can say yes at the moment in which the sign-in ends, so the app itself is asked.
    const { reading } = await appAccount(name);
    if (reading === "unknown") return { phase: "unknown", reason: "unconfirmed" };
    if (reading === "in") return { phase: "succeeded", account: "signed-in" };
    return refused(signal.aborted ? "cancelled" : error instanceof ElsewhereSignInFailure ? SIGN_IN_REFUSALS[error.problem] : "sign-in-failed");
  }
}

/** The person's API key, given to the app's own sign-in. Cotal keeps no copy, and no text of an error here can hold a part of it. */
async function setKey(instance: string, { name, operationId }: AppAccountStart, work: ChangeWork, wait: AppSignInWait): Promise<AppOperationEnd> {
  const seal = await sealForOneKey(operationId, instance), sealed = await wait.sealedKey(seal.key);
  if (sealed === undefined) return refused("key-not-received");
  const key = await seal.open(sealed);
  if (key === undefined) return refused("key-invalid");
  const given = await giveKeyToApp(name, key, work, wait.signal);
  if ("refused" in given) return refused(given.refused);
  const { reading, use } = await appAccount(name);
  if (reading === "out") return refused("sign-in-failed");
  return given.took && reading === "in" && use !== "account" ? { phase: "succeeded", account: "key-set" } : { phase: "unknown", reason: "unconfirmed" };
}

async function lookAtAccount(host: HostedAppChanges, caller: AppOperationBinding, start: AppAccountStart, confirmed: string | undefined): Promise<AppLook> {
  const { refused: reason, use } = await lookAtAccountForCloud(start);
  if (reason) return { refused: reason };
  if (start.action !== "sign-out") return {};
  if (confirmed !== undefined && (JSON.parse(confirmed) as SignOutCopy).use !== use) return { refused: "sign-in-changed" };
  return lookAtAgents(host, caller, start.name, confirmed, use);
}

const runKey = ({ space, lifecycleUid }: AppSignOutTarget) => `${space}\0${lifecycleUid}`;

/** Whether an agent is the caller's own, or nothing where that can't be told. A person has another name in every space. In a space that is not
 *  the caller's, the agent is theirs if the Manager there runs for the same account of this computer and the agent has that account's name. */
function ownAgent(managers: readonly AppSignOutManager[], caller: AppOperationBinding) {
  const runsFor = (space: string) => managers.find(manager => manager.space === space)?.person, here = runsFor(caller.space);
  return ({ space, id }: { readonly space: string; readonly id?: string }): boolean | undefined => {
    const owner = id && parsePrincipalKey(id)?.owner;
    if (!owner) return undefined;
    // An agent of a space that exists on this computer alone belongs to its user.
    if (owner === "local") return true;
    if (space === caller.space) return owner === caller.owner;
    const there = runsFor(space);
    return there && here?.owner === caller.owner ? there.account === here.account && there.owner === owner : undefined;
  };
}

/** The agents that a sign-out would stop, in every space of this computer. After the owner's yes only an agent they said yes to may still run. */
async function lookAtAgents({ agents, managers }: HostedAppChanges, caller: AppOperationBinding, app: string, confirmed: string | undefined, use?: AppUse): Promise<AppLook> {
  const running = await managers().catch(() => undefined);
  if (running?.some(({ holdsStarts }) => !holdsStarts)) return { refused: "manager-update-needed" };
  const own = await ownSignInLives(agents.home, app);
  const found = running && own && runningAppAgents((await readSignOutInventory(agents)).rows, app, own), whose = found?.map(ownAgent(running!, caller));
  if (!found || whose!.includes(undefined)) return { refused: "agents-unconfirmed" };
  if (whose!.includes(false)) return { refused: "other-owner" };
  if (confirmed === undefined) return { copy: JSON.stringify({ runs: found.map(({ space, lifecycleUid }) => ({ space, lifecycleUid })), use } satisfies SignOutCopy) };
  const reviewed = new Set((JSON.parse(confirmed) as SignOutCopy).runs.map(runKey));
  return found.every(run => reviewed.has(runKey(run))) ? { copy: confirmed } : { refused: "agents-changed" };
}

/** Stop the agents that the owner said yes to, then run the app's own sign-out. No new agent of the app starts here until this returns. */
async function signOut(host: HostedAppChanges, caller: AppOperationBinding, { name }: AppAccountStart, work: ChangeWork, confirmed: string): Promise<AppOperationEnd> {
  const { paths, agents, withStartsHeld } = host;
  let release: () => void;
  try { release = holdAppStarts(name); } catch { return refused("busy"); }
  let stopping = false;
  try {
    // A start that was under way before the hold has ended once every Manager has paused its starts, so the agents are read after that.
    if (!await withStartsHeld(async () => true)) return refused("busy");
    const again = await lookAtAgents(host, caller, name, confirmed);
    if ("refused" in again) return refused(again.refused);
    const result = await agentAppRequest({ op: "agent-app-sign-out", name: name as "claude" | "codex", stop: (JSON.parse(confirmed) as SignOutCopy).runs }, "service", () => {}, {
      // The app is never signed out after the hold has run out.
      paths, work, signal: AbortSignal.timeout(APP_START_HOLD_MS - 60_000),
      signOutAgents: { ...agents, stop: (space, lifecycleUid) => { stopping = true; return agents.stop(space, lifecycleUid); } },
    });
    if (!("app" in result) || !result.signOut) return { phase: "unknown", reason: "unconfirmed" };
    const { app, signOut: { remaining, running, inventoryUnknown } } = result, gaps = new Set<SignOutGap>(appSignOutGaps(remaining));
    if (app.state === "signed-in" && !gaps.has("environment-sign-in")) return { phase: "unknown", reason: "change-failed" };
    if (app.state !== "signed-in" && app.state !== "signed-out" || running.length || inventoryUnknown) gaps.add("state-unreadable");
    return { phase: "succeeded", ...(gaps.size ? { gaps: [...gaps] } : { account: "signed-out" as const }) };
  } catch (error) {
    const native = isCommandFailure(error) ? error.native?.code : undefined;
    // Nothing is signed out before every agent was seen to end.
    if (native === "SIGN_OUT_INCOMPLETE" || native === "CANCELLED") return stopping ? { phase: "succeeded", gaps: ["agent-end-unconfirmed"] } : refused("agents-unconfirmed");
    if (isCommandFailure(error) && error.outcome === "refused" && !stopping) return refused(error.code === "UNSUPPORTED" ? "not-available" : "state-unreadable");
    return { phase: "unknown", reason: "unconfirmed" };
  } finally { release(); }
}
