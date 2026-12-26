import type { HostedManager } from "./protocol.js";
import { hostingCheck } from "./connect.js";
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

export const OTHER_SPACE_MESSAGE = "This space isn't the one that this computer knew before. If its owner set it up again, turn it off on this computer, then on again.";

/** What keeps an agent host from starting in a space that this computer knew before: it is another space now, or what this computer knew
 *  can't be read. Where it knew nothing there is nothing to compare, so nothing is asked. A space that doesn't answer shows in the start. */
export async function otherSpace(space: string, home: string): Promise<{ readonly outcome: "account-mismatch" | "local-state-error"; readonly message: string } | undefined> {
  try { if (registeredAccount(space, home) === undefined) return undefined; }
  catch { /* The check below says so. */ }
  const { outcome, message } = await hostingCheck(space, home);
  if (outcome === "account-mismatch") return { outcome, message: OTHER_SPACE_MESSAGE };
  return outcome === "local-state-error" ? { outcome, message } : undefined;
}

/** Refuse to start an agent host that the space can't have here. A space may run agents without taking service registrations. */
export async function checkHostingPrerequisite(space: string, home: string): Promise<void> {
  let refusal: ManagerStartFailureCode | undefined;
  const { outcome } = await hostingCheck(space, home, undefined, code => { refusal = code; });
  if (outcome !== "ready-to-host" && outcome !== "unsupported-by-space") throw new ManagerStartupError(refusal ?? startupPrerequisiteCode(outcome), outcome);
}
