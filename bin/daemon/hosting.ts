import type { HostedManager } from "./protocol.js";
import { hostingCheck } from "./connect.js";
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

/** Refuse to start an agent host that the space can't have here. A space may run agents without taking service registrations. */
export async function checkHostingPrerequisite(space: string, home: string): Promise<void> {
  let refusal: ManagerStartFailureCode | undefined;
  const { outcome } = await hostingCheck(space, home, undefined, code => { refusal = code; });
  if (outcome !== "ready-to-host" && outcome !== "unsupported-by-space") throw new ManagerStartupError(refusal ?? startupPrerequisiteCode(outcome), outcome);
}
