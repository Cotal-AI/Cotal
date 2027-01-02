import { withIdpSessionDir } from "@cotal-ai/auth";
import { findMesh, isDiskFull, isMeshRegistryError, meshFile, readMeshRegistry, spaceSegment } from "@cotal-ai/workspace";
import { join } from "node:path";
import { runningTimer } from "@cotal-ai/core";
import type { createAccountComputer } from "./account.js";
import { accountProviderKey, type createAccountReconciler } from "./account-reconcile.js";
import { diskFullRefusal } from "./disk-state.js";
import { writeDirectory, type ObserveWrite } from "./write-observation.js";
import { pause, unlessStopped } from "./cancelled.js";
import { missingSpaceRemedy, NON_USER_AUTH_MESSAGE, NON_USER_AUTH_REMEDY } from "./guidance.js";
import type { createHostedManagers } from "./manager.js";
import { clearWithdrawal } from "./manager-withdrawal.js";
import { endOwnSignInsOf } from "./own-sign-ins.js";
import { reviewAgentRows } from "./logout-computer.js";
import type { DaemonRequest, HostedManager, ReviewedServiceDisconnect, ServiceConnectionResult, ServiceDisconnectReview } from "./protocol.js";
import type { createServiceConnections } from "./service.js";

type Request = Extract<DaemonRequest, { op: "service-connect" | "service-disconnect" | "service-status" }>;
type Dependencies = {
  home: string;
  services: ReturnType<typeof createServiceConnections>;
  managers: ReturnType<typeof createHostedManagers>;
  account: ReturnType<typeof createAccountComputer>;
  reconciler: ReturnType<typeof createAccountReconciler>;
  observeDiskFull: ObserveWrite;
};

export async function serviceDisconnectReview(space: string, managers: Dependencies["managers"], reconciler: Dependencies["reconciler"]): Promise<ServiceDisconnectReview> {
  const { custody } = reconciler.disconnectCustody(space);
  let timer: ReturnType<typeof runningTimer> | undefined;
  const unavailable = new Promise<null>(resolve => { timer = runningTimer(1500, () => resolve(null)); });
  try {
    const agents = await Promise.race([reviewAgentRows([space], managers).then(rows => rows[0]?.agents ?? null, () => null), unavailable]);
    return { kind: "service-disconnect-review", space, agents, ...(custody === undefined ? {} : { custody }) };
  } finally { timer?.clear(); }
}

export class ServiceDisconnectReviewRequired extends Error {
  constructor(readonly review: ServiceDisconnectReview, hadReview: boolean) {
    super(hadReview ? "The running agents changed. Check the list again." : "Review which agents will stop before you remove this space. Nothing was stopped or removed.");
  }
}

export class ServiceDisconnectAccountChanged extends Error {
  constructor() { super("This space is no longer confirmed for the selected account. Nothing was stopped or removed. Check your spaces again."); }
}

/** Whether the person agreed to what this removal does now. Where the list was read and no agent runs, it stops none, whatever they were shown. */
function disconnectReviewMatches({ agents }: ServiceDisconnectReview, reviewed?: ReviewedServiceDisconnect): boolean {
  if (agents?.length === 0) return true;
  if (!reviewed) return false;
  if (agents === null || reviewed.agents === null) return agents === reviewed.agents;
  const ids = new Set(reviewed.agents);
  return ids.size === agents.length && agents.every(agent => ids.has(agent.id));
}

/** Said to somebody who agreed that agents stop, or may stop, when none was running any more. */
const NONE_TO_STOP = "No agent was running when Cotal checked, so there was none to stop.";

/** How long a Cancel waits at the end for the space's removal here. */
const REMOVED_HERE_MS = 2_000;

/** Cancel of the request that turned this space on. It goes off again if that request is what turned it on in the account or on this computer,
 *  nothing has changed it since and its agent host wasn't launched yet, so no agent runs there. Otherwise it stays on, and only the person
 *  turns it off. What turns a space on or starts it waits for the queue too, so nothing comes between the account and the removal here. */
export async function takeBackSpace(space: string, request: string, { home, managers, reconciler }: Pick<Dependencies, "home" | "managers" | "reconciler">): Promise<void> {
  let turnedOff = () => {};
  const off = new Promise<void>(resolve => { turnedOff = resolve; });
  const removed = reconciler.switches.cancel(space, request, reconciler.serial, async takeBack => {
    await managers.takeBack(space, takeBack);
    turnedOff();
    await withIdpSessionDir(home, () => managers.disconnect(space)).then(() => {}, () => {});
  });
  // What its removal here leaves behind, its own row says.
  await Promise.race([removed, off.then(() => pause(REMOVED_HERE_MS))]);
}

/** Start the space's agent host when its turn in the queue comes. The turn ends once the start is under way. One that only waits for its next
 *  try has its place already. Where what turned the space on was cancelled since, or the request that this start belongs
 *  to, it starts nothing and says how the space stands. Where the Cancel leaves the space on, the account's next list starts it. */
export function startInTurn<T>({ space, id, again }: { readonly space: string; readonly id: string; readonly again?: string }, admitted: (start: () => HostedManager | Promise<HostedManager>) => Promise<T>, { home, managers, reconciler }: Pick<Dependencies, "home" | "managers" | "reconciler">): Promise<T> {
  const asked = reconciler.switches.signal(space, id), at = performance.now();
  const unlessCancelled = (start: () => Promise<HostedManager>) => admitted(async () => {
    const cancelled = asked?.aborted ? asked : reconciler.switches.signal(space, id);
    if (cancelled?.aborted) return managers.status(space);
    // Cancel ends this reply; take-back decides separately whether the actual start ends.
    try { return await unlessStopped(reconciler.queue.track(start()), cancelled); }
    catch (error) { if (cancelled?.aborted) return managers.status(space); throw error; }
  });
  // The space can be turned off before this one is admitted. Then it starts nothing either.
  if (managers.status(space).nextTryAt !== undefined) return unlessCancelled(async () => await managers.startWaiting(space) ?? managers.status(space));
  return reconciler.queue.start(begun => unlessCancelled(() => { clearWithdrawal(home, space); return managers.start(space, begun, at, again); }));
}

/** The background service passes an answer on for 90 seconds. A start that takes longer goes on, and the space's own row says how. */
const REGISTERS_AGAIN_MS = 60_000;

/** Register this computer again in a space that refused the instance of its agent host without a reason. The space decides, as for any first
 *  registration, and unless it accepts, this computer keeps the registration it had. */
export async function registerHostAgain({ space, id }: { readonly space: string; readonly id: string }, again: string, open: () => boolean, deps: Pick<Dependencies, "home" | "managers" | "reconciler">): Promise<HostedManager> {
  const status = () => deps.managers.status(space), answered = new AbortController();
  try {
    return await Promise.race([startInTurn({ space, id, again }, async start => open() ? start() : status(), deps), pause(REGISTERS_AGAIN_MS, answered.signal).then(status)]);
  } finally { answered.abort(); }
}

export async function serviceRequest(request: Request, { home, services, managers, account, reconciler, observeDiskFull }: Dependencies): Promise<ServiceConnectionResult> {
  const { op, space } = request;
  const notRegistered = {
    space, state: "not-registered" as const, message: `Space ${space} is not registered on this machine.`,
    remedy: missingSpaceRemedy(home),
  };
  const run = async (): Promise<ServiceConnectionResult> => {
    if (op === "service-status") return services.status(space);
    if (op === "service-connect") {
      const entry = findMesh(space);
      if (!entry) return notRegistered;
      if (entry.mode !== "user") return { space, state: "unsupported", message: NON_USER_AUTH_MESSAGE, remedy: NON_USER_AUTH_REMEDY };
      // Where an account manages the space, it is turned on there first. The account connects the agent host only; the registration is connected below.
      await account.intent(space, true);
    }
    // Disconnect retires local authority even when sign-in or the account host is gone.
    // The local removal revision fences account reconciliation until a fresh enable.
    const removing = request.op === "service-disconnect" ? request : undefined;
    const review = removing && await serviceDisconnectReview(space, managers, reconciler);
    if (removing && removing.provider === undefined && review && !disconnectReviewMatches(review, removing.reviewed)) {
      throw new ServiceDisconnectReviewRequired(review, removing.reviewed !== undefined);
    }
    const noneToStop = removing?.reviewed !== undefined && removing.reviewed.agents?.length !== 0 && review?.agents?.length === 0;
    // Keep the existing early cancellation for unscoped removal. A scoped removal must first
    // reach the head of the account queue and read custody again, after the agent review's awaits.
    const disconnect = removing && removing.provider === undefined ? services.disconnect(space) : undefined;
    void disconnect?.catch(() => {});
    // The account queue may be waiting for this very space to start. The person doesn't want it any more, so that start ends now.
    if (disconnect) void managers.endStart(space).catch(() => {});
    return reconciler.serial(() => withIdpSessionDir(home, async () => {
      if (op === "service-connect") {
        reconciler.localAddition(space);
        return services.connect(space);
      }
      let removal = disconnect;
      if (removing?.provider !== undefined && review) {
        const wantedProvider = accountProviderKey(removing.provider);
        const current = reconciler.disconnectCustody(space);
        if (!wantedProvider || current.provider !== wantedProvider || removing.reviewed?.custody !== current.custody || review.custody !== current.custody) {
          throw new ServiceDisconnectAccountChanged();
        }
        if (!disconnectReviewMatches(review, removing.reviewed)) throw new ServiceDisconnectReviewRequired(review, removing.reviewed !== undefined);
        removal = services.disconnect(space);
        void removal.catch(() => {});
      }
      let disconnected: ServiceConnectionResult;
      reconciler.localRemoval(space);
      try {
        await managers.disconnect(space);
        await endOwnSignInsOf(home, space);
      } finally { disconnected = await removal!; }
      return noneToStop && disconnected.state === "disconnected" ? { ...disconnected, message: `${disconnected.message}. ${NONE_TO_STOP}` } : disconnected;
    }));
  };
  const result = await run().catch((error: unknown): ServiceConnectionResult => {
    if (error instanceof ServiceDisconnectReviewRequired || error instanceof ServiceDisconnectAccountChanged) throw error;
    if (op === "service-status") throw error;
    if (isDiskFull(error)) {
      observeDiskFull(error, writeDirectory(error, join(home, "daemon", spaceSegment(space))));
      return { space, state: "unavailable", message: diskFullRefusal(op).message };
    }
    return { space, state: "unavailable", message: error instanceof Error ? error.message : "The connection could not be changed. Check daemon status and try again." };
  });
  if (op === "service-connect" && result.state === "not-registered") return result;
  const manager = op === "service-status" ? await managers.serviceStatus(space) : managers.status(space);
  if (!manager.registrationCleanup && ((op === "service-status" && (result.state === "not-requested" || result.state === "unsupported")) ||
      (op === "service-disconnect" && result.state === "disconnected"))) {
    let damaged = false;
    try {
      const { entries, unusable } = readMeshRegistry();
      // Keep pre-hex registrations visible without mistaking a damaged canonical record for a legacy one.
      damaged = unusable.some(error => error.file === meshFile(space));
      if (!damaged) {
        const entry = entries.find(entry => entry.space === space);
        if (op === "service-status" && result.state === "not-requested" && !entry) return notRegistered;
        if (entry && entry.mode !== "user") {
          if (op === "service-status") return { space, state: "unsupported", message: NON_USER_AUTH_MESSAGE, remedy: NON_USER_AUTH_REMEDY };
          return { ...result, message: result.removedRecords?.length === 0 ? "This space does not use the machine service. There was nothing to disconnect." : result.message,
            manager: { ...manager, next: NON_USER_AUTH_REMEDY } };
        }
      }
    } catch (error) {
      if (!isMeshRegistryError(error)) throw error;
      damaged = true;
    }
    if (damaged) {
      const remedy = "run `cotal daemon spaces` to identify unreadable records, then restore the mesh registry";
      if (op === "service-status") return { space, state: "unavailable", message: "the mesh registry could not be read for this space", remedy };
      return { ...result, manager: { ...manager, next: remedy } };
    }
  }
  return { ...result, manager };
}
