/**
 * `cotal artifacts store adopt`: accept index rows a release before row tags wrote. It writes one request
 * into the space's secret store; the delivery daemon acts on it at its next start and records the outcome.
 */
import { artifactIndexAdoptRequest, presentationOf, releaseMaintenanceLock, writeResult, type Report } from "@cotal-ai/workspace";
import { acquireStackOperationLock } from "../lib/stack-journal.js";
import { assertCanConfirm, confirmed, writeUnchanged, type ArtifactsValues } from "./artifacts-store.js";
import { assertLocalAuthority, neverStarted, storeTarget } from "./artifacts-store-target.js";
import { applyCommand } from "./artifacts-store-unbind.js";

export async function adopt(values: ArtifactsValues): Promise<void> {
  assertCanConfirm(values, "artifacts store adopt");
  const t = await storeTarget(values);
  const never = neverStarted(t);
  assertLocalAuthority(t, never);
  const target = { space: t.space, root: t.root };
  if (never) {
    writeUnchanged(values, target, { kind: "artifact-store-adopt", requested: false }, "Nothing to adopt", [`Space ${t.space} never started, so it has no older files. Nothing was written.`]);
    return;
  }
  if (!(await confirmed(values, `Accept the untagged rows in space ${t.space}'s artifact index as this space's own? Do this once, after an upgrade. The delivery daemon cannot tell who wrote them.`))) {
    writeUnchanged(values, target, { kind: "artifact-store-adopt", confirmed: false }, "Nothing changed", ["Nothing was written."]);
    return;
  }
  const lock = acquireStackOperationLock(t.root, "artifacts store");
  try { await artifactIndexAdoptRequest(t.store, t.space); } finally { releaseMaintenanceLock(lock); }
  writeResult(presentationOf(values), { command: "artifacts", target, result: { kind: "artifact-store-adopt", requested: true } },
    (): Report => ({ sections: [{ title: "Adoption requested", blocks: [{ kind: "lines", lines: [`The delivery daemon accepts the older rows of space ${t.space} at its next start. \`cotal artifacts store\` shows the outcome.`, applyCommand(t, never)] }] }] }));
}
