/**
 * `cotal artifacts store unbind`: back to the default store. The order is the safety argument:
 *
 *  1. refuse at once when it cannot confirm;
 *  2. ask the delivery daemon what the index holds and who owns it (unless nothing can be there);
 *  3. confirm; take the root's lock; ask the daemon again; keep the bind record's non-secret part, then
 *     clear the binding.
 */
import {
  CommandFailure, clearArtifactStoreBinding, codeSpan, presentationOf, readArtifactStoreBinding, releaseMaintenanceLock,
  writeResult, type MaintenanceLock, type Report,
} from "@cotal-ai/workspace";
import { acquireStackOperationLock, readStackJournal } from "../lib/stack-journal.js";
import { shellWord } from "../lib/endpoint-errors.js";
import { assertCanConfirm, confirmed, writeUnchanged, type ArtifactsValues } from "./artifacts-store.js";
import { askHolders, assertLocalAuthority, neverStarted, storeTarget, unansweredRefusal, type Holders, type StoreTarget } from "./artifacts-store-target.js";

/** What the index allows for leaving to the default store: undefined when allowed, else the refusal.
 *  Compares with the index's owner (the marker), never with the configured binding. */
export function indexRefusal(space: string, h: Holders): CommandFailure | undefined {
  const n = `${h.capped ? "at least " : ""}${h.live}`;
  if (!h.consistent && h.marker === null)
    return new CommandFailure("refused", "CONFLICT", `space ${space}'s artifact index has a direct store's rows and no generation marker; nothing was changed`, { target: { space }, remedy: "check the delivery daemon's repair log and retry after the marker is restored, at the next upload or sweep; if it is still missing, verify which store owns the index before changing it" });
  if (!h.consistent)
    return new CommandFailure("refused", "CONFLICT", `space ${space}'s artifact index holds rows of two stores; nothing was changed`, { target: { space }, remedy: "wait until nothing is live, then run `cotal clean store` with the mesh stopped" });
  if (h.live === 0 || h.marker === null) return undefined;
  return new CommandFailure("refused", "CONFLICT", `space ${space} holds ${n} live artifact rows in a direct store (configId ${h.marker.configId.slice(0, 12)}); leaving it would make them unreachable; nothing was changed`, { target: { space }, remedy: "wait until they lapse, then unbind" });
}

/** The command that applies a change the daemon reads at its start. Never run here. */
export function applyCommand(t: StoreTarget, never: boolean): string {
  if (never || t.held !== undefined) return "It takes effect at the next `cotal up`.";
  const journal = readStackJournal(t.root)?.journal;
  if (journal !== undefined && journal.members.some((m) => m.role === "delivery"))
    return `Apply it with ${codeSpan(`cotal service stop stack-delivery --space ${shellWord(t.space)} --yes`)}, then ${codeSpan(`cotal up --root ${shellWord(t.root)} --space ${shellWord(t.space)}`)}.`;
  return `Apply it from ${shellWord(t.root)} with ${codeSpan("cotal down --yes")}, then ${codeSpan("cotal up --serve artifacts")}.`;
}

/** Ask the daemon and refuse per the index, unless nothing can be there. An unanswered question is
 *  never taken as an empty index. */
async function judgeIndex(t: StoreTarget, never: boolean): Promise<void> {
  if (never) return;
  const h = await askHolders(t);
  if ("unanswered" in h) throw unansweredRefusal(t, h.unanswered);
  const refusal = indexRefusal(t.space, h);
  if (refusal) throw refusal;
}

/** Hold the root's lock for the writes only. Released on every exit. */
async function underLock<T>(t: StoreTarget, work: () => Promise<T>): Promise<T> {
  const lock: MaintenanceLock = acquireStackOperationLock(t.root, "artifacts store");
  try { return await work(); } finally { releaseMaintenanceLock(lock); }
}

export async function unbind(values: ArtifactsValues): Promise<void> {
  assertCanConfirm(values, "artifacts store unbind");
  const t = await storeTarget(values);
  const never = neverStarted(t);
  assertLocalAuthority(t, never);
  const target = { space: t.space, root: t.root };
  const bound = await readArtifactStoreBinding(t.store, t.space).catch(() => "does not parse");
  if (bound === undefined) {
    writeUnchanged(values, target, { kind: "artifact-store-unbind", store: "jetstream" }, "Already on the default store", [`Space ${t.space} has no binding, so it uses jetstream. Nothing was written.`]);
    return;
  }
  await judgeIndex(t, never);
  if (!(await confirmed(values, `Unbind space ${t.space} from ${bound}? The delivery daemon uses jetstream once it restarts. Nothing is live in ${bound} for this space.`))) {
    writeUnchanged(values, target, { kind: "artifact-store-unbind", confirmed: false }, "Nothing changed", ["Nothing was written."]);
    return;
  }
  await underLock(t, async () => {
    // Under the lock, read again: the binding may have changed while the operator read the prompt.
    if ((await readArtifactStoreBinding(t.store, t.space).catch(() => "does not parse")) === undefined) return;
    await judgeIndex(t, never && neverStarted(t));
    await clearArtifactStoreBinding(t.store, t.space);
  });
  writeResult(presentationOf(values), { command: "artifacts", target, result: { kind: "artifact-store-unbind", store: "jetstream", left: bound } },
    (): Report => ({ sections: [{ title: "Unbound", blocks: [{ kind: "lines", lines: [`Space ${t.space} is back on jetstream. The ${bound} settings and keys stay stored, unused.`, applyCommand(t, never)] }] }] }));
}
