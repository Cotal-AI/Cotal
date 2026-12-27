/**
 * Repair for a hosted Manager whose cleanup record names an older instance than the one this
 * computer now runs. Disconnect refuses that pair ("cleanup identity differs"), so the old
 * registration stays in the space and nothing in the app could remove it.
 *
 * The record proves the old instance was this computer's own. Repair asks the space to remove only
 * that instance, through the same guarded deregistration as disconnect, with the record's verified
 * authority. The space refuses while the old instance still answers or cannot be shown gone, so a
 * live copy is never removed; that refusal is reported in its own sentence. On removal the record is
 * rebound to the current instance. A space this computer still hosts starts its Manager again. A space
 * the person disconnected stays disconnected: Repair finishes that disconnect, which removes the
 * current instance through disconnect's own guarded path. Anything else keeps the record unchanged.
 * Repair's own request never names the current instance.
 */
import type { RemoteEndpointDeregisterRequest, RemoteEndpointDeregisterResult } from "@cotal-ai/core";

export interface StaleCleanup {
  readonly space: string;
  /** The older instance the cleanup record names. */
  readonly recorded: string;
  /** The instance the Manager identity file names now. */
  readonly current: string | undefined;
}

export interface StaleCleanupDeps {
  /** This computer still means to host the space: its hosting intent exists. Disconnect removes it first. */
  readonly intended: () => boolean;
  /** Re-read both identities just before the request. */
  readonly read: () => StaleCleanup | undefined;
  /** Verify the record's root, provider and store identity before any request. */
  readonly verifyAuthority: () => void;
  readonly deregister: (request: RemoteEndpointDeregisterRequest) => Promise<RemoteEndpointDeregisterResult>;
  /** Rebind the record to `current`, phase hosted. */
  readonly rebind: (current: string | undefined) => void;
  readonly start: () => Promise<void>;
  /** Finish the disconnect the person asked for, now that the record names the current instance. */
  readonly finishDisconnect: () => Promise<void>;
}

export type StaleCleanupOutcome =
  | { readonly state: "removed"; readonly message: string }
  /** Starting the host or finishing the disconnect didn't work out. `left` names it where the removal before it was confirmed. */
  | { readonly state: "removed-unfinished"; readonly message: string; readonly detail: string; readonly left?: AfterRemoval }
  | { readonly state: "still-answers" | "kept"; readonly message: string; readonly reason?: StaleCleanupReason };

/** What still had to happen once the old registration was removed. */
export type AfterRemoval = "start" | "disconnect";
export type StaleCleanupReason = "authority" | "still-running" | "liveness-uncertain" | "registration-changing" | "unsupported" | "unconfirmed" | "unfinished";

export class StaleCleanupRefusal extends Error {
  constructor(readonly reason: StaleCleanupReason, message: string, readonly left?: AfterRemoval) { super(message); }
}

export function staleCleanupFailure(error: unknown): StaleCleanupOutcome {
  return { state: "kept", reason: error instanceof StaleCleanupRefusal ? error.reason : "unconfirmed",
    message: "Cotal couldn't remove the old registration." };
}

export async function removeStaleManagerRegistration(stale: StaleCleanup, deps: Pick<StaleCleanupDeps, "verifyAuthority" | "deregister" | "rebind">): Promise<StaleCleanupOutcome> {
  deps.verifyAuthority();
  const request = { v: 1, kind: "endpoint-deregister", space: stale.space, endpoint: "manager", instanceId: stale.recorded } as const;
  const result = await deps.deregister(request);
  if (result.instanceId !== stale.recorded) throw new Error("the space answered for another instance; nothing was changed");
  if (result.state === "removed" || (result.state === "refused" && result.condition === "not-registered")) {
    deps.rebind(stale.current);
    return { state: "removed", message: `The old registration in ${stale.space} was removed.` };
  }
  if (result.state === "refused" && result.condition === "instance-answered")
    return { state: "still-answers", reason: "still-running", message: `An older copy of this computer's agent host still answers in ${stale.space}, so Cotal left it alone.` };
  if (result.state === "refused" && result.condition === "instance-not-affirmed-gone")
    return { state: "still-answers", reason: "liveness-uncertain", message: `The space could not confirm the old agent host in ${stale.space} stopped, so Cotal left it alone.` };
  const reason: Partial<Record<typeof result.condition, StaleCleanupReason>> = { "permission-denied": "authority", "liveness-unestablishable": "liveness-uncertain", "registration-in-flight": "registration-changing", superseded: "registration-changing" };
  return { state: "kept", reason: reason[result.condition] ?? "unconfirmed", message: `The space did not confirm removing the old registration in ${stale.space}, so Cotal left it as it was.` };
}

/** The old registration is gone, and what comes after it didn't work out. */
export const afterRemovalUnfinished = (space: string, left: AfterRemoval, detail: string): StaleCleanupOutcome => ({ state: "removed-unfinished", left, detail,
  message: `The old registration in ${space} was removed, but ${left === "start" ? "the agent host didn't start again. Try again to start it." : "disconnecting the space from this computer didn't finish. Try again to finish it."}` });

export async function repairStaleCleanup(deps: StaleCleanupDeps): Promise<StaleCleanupOutcome> {
  // Read the intent before anything else: a disconnected space must not be started again.
  const intended = deps.intended();
  const stale = deps.read();
  if (!stale || stale.recorded === stale.current) return { state: "kept", message: "Nothing needed to change." };
  const removal = await removeStaleManagerRegistration(stale, deps);
  if (removal.state === "removed") {
    const unfinished = (left: AfterRemoval, error: unknown) => afterRemovalUnfinished(stale.space, left, error instanceof Error ? error.message : String(error));
    // A disconnect that ran during the request withdrew the intent too.
    if (!intended || !deps.intended()) {
      try { await deps.finishDisconnect(); }
      catch (error) { return unfinished("disconnect", error); }
      return { state: "removed", message: `The old registration in ${stale.space} was removed and the space stays disconnected from this computer.` };
    }
    try { await deps.start(); }
    catch (error) { return unfinished("start", error); }
    return { state: "removed", message: `The old registration in ${stale.space} was removed and the agent host started again.` };
  }
  return removal;
}
