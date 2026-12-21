/** A service owner's grant-management decision. Like the interactive actor rows, this is local
 * to the space's auth ledger. The embedding separately checks its current membership on every call. */
import { join } from "node:path";
import { assertDerivedOwnerToken, assertLifecycleToken, canonicalJson } from "@cotal-ai/core";
import { mkSecretDir, writeSecretFileAtomic, writeSecretFileCreateOnly } from "@cotal-ai/core/secret-fs";
import { findInteractiveActor } from "./ledger.js";
import { currentGrantEvidence } from "./managed-parent-admission.js";
import { readStoreFile } from "./store-file.js";

export type ServiceAppointment = { owner: string; delegate: string; appointment: string };
type Ledger = { dir: string; space: string; accountPublicKey: string };
type Interactive = { actor: "cli" | "web"; uid: string; tenure: string };
type Decision = ServiceAppointment & { ver: 1; space: string; accountPublicKey: string; principal: Interactive; manager: Interactive; allowSelf: boolean };

function pathFor(ctx: Ledger, a: ServiceAppointment) {
  assertDerivedOwnerToken(a.owner);
  assertDerivedOwnerToken(a.delegate);
  if (a.owner === a.delegate || !/^[a-f0-9]{32}$/.test(a.appointment)) throw new Error("invalid appointment");
  const dir = join(ctx.dir, "service-appointments", a.owner, a.delegate);
  return { dir, path: join(dir, `${a.appointment}.json`) };
}

function decision(ctx: Ledger, a: ServiceAppointment, allowSelf: boolean, stored?: Decision): Decision {
  const interactive = (person: string, pin?: Interactive): Interactive => {
    // Select once. A second sign-in must neither replace a valid web appointment nor revive a retired one.
    if (pin && pin.actor !== "cli" && pin.actor !== "web") throw new Error("invalid interactive actor");
    const actor = pin?.actor ?? (findInteractiveActor(ctx.dir, person, "cli") ? "cli" : "web");
    const row = findInteractiveActor(ctx.dir, person, actor);
    if (!row?.lifecycleUid || row.parent) throw new Error("inactive principal");
    const uid = assertLifecycleToken(row.lifecycleUid);
    const evidence = currentGrantEvidence(ctx.dir, { owner: person, actor, uid });
    if (!evidence) throw new Error("unverified interactive grant");
    return { actor, uid, tenure: evidence.tenure };
  };
  return { ver: 1, space: ctx.space, accountPublicKey: ctx.accountPublicKey, owner: a.owner, delegate: a.delegate,
    appointment: a.appointment, principal: interactive(a.owner, stored?.principal), manager: interactive(a.delegate, stored?.manager), allowSelf };
}

/** Never overwrite a revocation with a delayed create. Reappointment needs a new id. */
export function recordServiceAppointment(ctx: Ledger, a: ServiceAppointment, action: { allowSelf: boolean } | "revoke"): void {
  const { dir, path } = pathFor(ctx, a);
  mkSecretDir(dir);
  if (action === "revoke") {
    writeSecretFileAtomic(path, JSON.stringify({ ver: 1, revoked: true }));
    return;
  }
  const stored = readStoreFile<Decision>(path, "service appointment");
  const expected = decision(ctx, a, action.allowSelf, stored);
  if (stored === undefined) writeSecretFileCreateOnly(path, JSON.stringify(expected));
  else if (canonicalJson(stored) !== canonicalJson(expected)) throw new Error("appointment changed");
}

export function currentServiceAppointment(ctx: Ledger, a: ServiceAppointment, recipient?: string): boolean {
  try {
    const stored = readStoreFile<Decision>(pathFor(ctx, a).path, "service appointment");
    if (!stored || typeof stored.allowSelf !== "boolean" || (recipient === a.delegate && !stored.allowSelf)) return false;
    return canonicalJson(stored) === canonicalJson(decision(ctx, a, stored.allowSelf, stored));
  } catch { return false; }
}
