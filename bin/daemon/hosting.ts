import type { HostedManager } from "./protocol.js";
import { connectCheck } from "./connect.js";
import { ManagerStartupError, startupPrerequisiteCode, type ManagerStartFailureCode } from "./manager-start-failure.js";
import type { ObserveWrite } from "./write-observation.js";

/** Inspect or start the agent host before optional machine-service work. */
export async function ensureHostedManager(space: string, managers: {
  refresh(space: string): Promise<HostedManager>;
  start(space: string): Promise<HostedManager>;
}): Promise<HostedManager> {
  const current = await managers.refresh(space);
  return current.state === "answering" ? current : managers.start(space);
}

/** A host may run agents without exposing machine-service endpoints. */
export function hostingPrerequisite(outcome: string): boolean {
  return ["ready-to-register", "unsupported-by-space", "account-mismatch"].includes(outcome);
}

export async function checkHostingPrerequisite(space: string, home: string, observe?: ObserveWrite) {
  let refusal: ManagerStartFailureCode | undefined;
  const check = await connectCheck(space, home, undefined, code => { refusal = code; }, observe);
  if (!hostingPrerequisite(check.outcome) || check.outcome === "account-mismatch")
    throw new ManagerStartupError(refusal ?? startupPrerequisiteCode(check.outcome), check.outcome);
  return check;
}
