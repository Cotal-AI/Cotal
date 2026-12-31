/** Group N exercises the trusted host's exact-row cuts and channel restoration.
 * These cells check persisted grants and authorization readers; they do not measure broker eviction.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  capabilityWithin, contractDigest, mintAgentUid, mintGeneration, mintLifecycleUid, patternInAllow, TAGS_CAPABILITY,
} from "@cotal-ai/core";
import {
  assertWithinRunDelegation, findActorUnified, findManagedActor, grantActor, grantManagedActor, ledgerAclResolver,
  ledgerAuthorizeAgentExchange, ledgerAuthorizeConnect, ledgerRowFilename, loadActorLedger, managedActorLedgerDir,
  narrowAttestedManagedChild, newActorToken, restoreAttestedManagedChannels, revokeActor, revokeManagedActor, revokeManagedActorIf, StoredGrantChanged, withManagedGrantTransaction, type ActorRow,
} from "../src/ledger.js";
import { assertManagedParentContinuity, captureManagedParent, isIndependentDelegationRoot } from "../src/managed-parent-edge.js";
import type { AttestedGrantRestriction as Restrict } from "../src/managed-attested-restriction.js";
import { captureGrantOccurrence, recordGrantOccurrence } from "../src/managed-parent-admission.js";
import { NO_AGENT_LINKS } from "../src/agent-link-reader.js";
import type { ValidatedUserToken } from "../src/token.js";
import { FunctionAbsent, INSTANCE, PARENT_ACL, PARENT_SCOPE, must, refuses, same, type Cell, type Rig } from "./managed-attested-write.cells.js";

/** What the rig does not show. The runner prints these after the cell results. */
export const NOT_COVERED: readonly string[] = [
  "Snapshot rollback NOT COVERED: reopening a restored placement requires external evidence of its latest authority. Restoring a coherent older snapshot also restores the local evidence with it.",
  "Descendant connections NOT COVERED: N16g shows that a descendant above its narrowed ancestor is refused at its next exchange and gets no channels for a new connection. No cell measures a connection that is already open. The host must cut each affected descendant and arrange broker enforcement.",
  "N20 and up NOT COVERED: live enforcement. This rig has no auth callout and no broker connection, so no cell shows that an already-connected child or descendant lost a right. Every N cell speaks of PERSISTED state, never EFFECTIVE state.",
  "N8h NOT COVERED: refusal after losing the original parent occurrence. This rig has no issuer session, registry or stream reader, so it cannot exercise startedAgentGrant through the label service. extensions/connector-core/smoke/display-label-started-agents.smoke.ts shows a started agent that could edit and list being refused after its starter's grant is replaced. N8e and N8g ask only isIndependentDelegationRoot, which a managed agent never passes, so neither is evidence of lost delegation. Whether the legacy exchange may confer rights that depend on a broken occurrence is the reviewer's decision; no cell requires the exchange to refuse.",
  "Running label service NOT COVERED: N8e and N8g ask the boundary's own row predicate of the ledger rows. They do not run the label service, which needs an issuer session and a root credential row this rig has not got.",
];

/** Findings a cell observed in today's code, printed by the runner. They are reported, never asserted away. */
export const OBSERVED: string[] = [];

export type Grant = Pick<ActorRow, "scope" | "allowSubscribe" | "allowPublish" | "role" | "eventPayloads">;

export const WIDE: Grant = {
  scope: ["spawn", "run", "tags", "role:worker"], allowSubscribe: ["general", "chan.a", "chan.b"], allowPublish: ["general", "chan.a", "chan.b"], role: "worker",
};
const NARROWED: Grant = { scope: ["spawn", "run", "role:worker"], allowSubscribe: ["general", "chan.a"], allowPublish: ["general"], role: "worker", eventPayloads: false };
const NARROW: Restrict = { scope: NARROWED.scope, allowSubscribe: NARROWED.allowSubscribe, allowPublish: NARROWED.allowPublish, eventPayloads: false };

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every(x => b.includes(x));
const sameGrant = (a: Grant, b: Grant): boolean => sameSet(a.scope, b.scope) && sameSet(a.allowSubscribe, b.allowSubscribe) && sameSet(a.allowPublish, b.allowPublish) &&
  a.role === b.role && (a.eventPayloads === false) === (b.eventPayloads === false);
/** `a` holds nothing that `b` does not: capabilities, read and post patterns, role, and the event restriction. */
const narrowerOrEqual = (a: Grant, b: Grant): boolean =>
  a.scope.every(s => capabilityWithin(b.scope, s)) && a.allowSubscribe.every(c => patternInAllow(b.allowSubscribe, c)) &&
  a.allowPublish.every(c => patternInAllow(b.allowPublish, c)) && (a.role === undefined || a.role === b.role) &&
  (b.eventPayloads !== false || a.eventPayloads === false);
/** True when an allow list still covers the channel by pattern, not only by literal entry. */
const covers = (allow: readonly string[], channel: string): boolean => patternInAllow([...allow], channel);

type Attempt<T> = { ok: true; value: T } | { ok: false; error: Error };
export async function attempt<T>(fn: () => T | Promise<T>): Promise<Attempt<T>> {
  try { return { ok: true, value: await fn() }; } catch (e) { if (e instanceof FunctionAbsent) throw e; return { ok: false, error: e as Error }; }
}

export interface Tree { dir: string; owner: string; space: string; parent: ActorRow; child: ActorRow; childToken: string; grand: ActorRow; grandToken: string; calm: ActorRow; calmToken: string }

export function attested(dir: string, space: string, parent: ActorRow, actor: string, grant: Grant): { row: ActorRow; actorToken: string } {
  const caller = { owner: parent.owner, actor: parent.actor, uid: parent.lifecycleUid!, generation: mintGeneration(Math.floor(Date.now() / 1000) + 600) };
  const occurrence = captureGrantOccurrence(dir, caller);
  if (!occurrence) throw new Error("fixture: the parent has no grant occurrence");
  const secret = newActorToken();
  const child = { owner: parent.owner, actor, ...grant, parent: `${parent.owner}.${parent.actor}`, lifecycleUid: mintLifecycleUid(), tokenHash: secret.tokenHash,
    custody: { kind: "remote-manager" as const, instanceId: INSTANCE } };
  const proof = { caller, occurrence: { kind: "issued-spawn" as const, subject: `fixture.${mintLifecycleUid()}` }, grantOccurrence: occurrence.grantOccurrence };
  const row = withManagedGrantTransaction(dir, tx => tx.grantManaged(child, false, captureManagedParent(tx.read, space, child, proof, false, assertWithinRunDelegation, dir)));
  if (!row.originalDelegation) throw new Error("fixture: the grant carries no edge");
  return { row, actorToken: secret.actorToken };
}

let treeCounter = 0;
export function tree(r: Rig): Tree {
  const dir = mkdtempSync(join(r.dir, "n-"));
  const n = ++treeCounter;
  const parent = grantActor(dir, { owner: r.owner, actor: `p${n}`, scope: PARENT_SCOPE, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
  const child = attested(dir, r.space, parent, `k${n}`, WIDE);
  const grand = attested(dir, r.space, child.row, `g${n}`, { scope: ["run"], allowSubscribe: WIDE.allowSubscribe, allowPublish: WIDE.allowPublish });
  const calm = attested(dir, r.space, child.row, `m${n}`, { scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"] });
  return { dir, owner: r.owner, space: r.space, parent, child: child.row, childToken: child.actorToken, grand: grand.row, grandToken: grand.actorToken, calm: calm.row, calmToken: calm.actorToken };
}

const rowFile = (dir: string, owner: string, actor: string): string => join(managedActorLedgerDir(dir), ledgerRowFilename(owner, actor));
const pinFile = (dir: string, owner: string, actor: string): string => join(dir, "parent-evidence", `grant.${contractDigest([owner, actor]).slice(7)}.json`);
const read = (file: string): string | undefined => { try { return readFileSync(file, "utf8"); } catch { return undefined; } };
const rowBytes = (t: Tree, row: ActorRow = t.child): string | undefined => read(rowFile(t.dir, t.owner, row.actor));
const current = (t: Tree, row: ActorRow = t.child): ActorRow => {
  const found = findManagedActor(t.dir, t.owner, row.actor);
  if (!found) throw new Error(`${row.actor} has no row`);
  return found;
};
const occurrenceOf = (t: Tree, row: ActorRow = t.child) => captureGrantOccurrence(t.dir, { owner: t.owner, actor: row.actor, uid: row.lifecycleUid! });
export const continuity = (t: Tree, row: ActorRow): void => withManagedGrantTransaction(t.dir, tx => { assertManagedParentContinuity(tx.read, t.space, row.originalDelegation!, false, assertWithinRunDelegation, t.dir); });
const NOT_A_ROOT = "not an independent delegation root";
/** Checks the caller's row with isIndependentDelegationRoot. It does not exercise startedAgentGrant. */
function labelRowAuthority(t: Tree, row: ActorRow): string {
  const found = findActorUnified(t.dir, t.owner, row.actor);
  if (found === undefined || found.lifecycleUid !== row.lifecycleUid) return "no current row at that lifecycle";
  if (!found.scope.includes(TAGS_CAPABILITY)) return "no tags capability";
  if (!captureGrantOccurrence(t.dir, { owner: t.owner, actor: row.actor, uid: row.lifecycleUid! })) return "no grant occurrence";
  return isIndependentDelegationRoot(found) ? "allowed" : NOT_A_ROOT;
}
/** Re-grant the interactive parent twice: the first replaces its grant occurrence (breaking every attested chain through it), the second restores its wide lists. */
export function breakParent(t: Tree): void {
  const parent = { owner: t.owner, actor: t.parent.actor, lifecycleUid: t.parent.lifecycleUid, scope: PARENT_SCOPE };
  grantActor(t.dir, { ...parent, allowSubscribe: ["general"], allowPublish: ["general"] });
  grantActor(t.dir, { ...parent, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
}
/** An interactive actor with tags under its own grant: independent of the parent, the child and the narrowing. */
const independentTagHolder = (t: Tree): ActorRow =>
  grantActor(t.dir, { owner: t.owner, actor: `i${t.child.actor}`, scope: [TAGS_CAPABILITY], allowSubscribe: ["general"], allowPublish: [] });
const bearer = (t: Tree, row: ActorRow, scope: string[]): ValidatedUserToken => ({ owner: t.owner, space: t.space, scope: [], ver: 1, exp: Math.floor(Date.now() / 1000) + 300,
  act: { owner: t.owner, actor: row.actor, scope, lifecycleUid: row.lifecycleUid! } }) as unknown as ValidatedUserToken;

function narrow(t: Tree, restriction: Restrict, expected = t.child): ActorRow {
  const { owner, actor, lifecycleUid } = expected;
  return narrowAttestedManagedChild(t.dir, { owner, actor, lifecycleUid: lifecycleUid! }, expected, restriction);
}

function admissionOf(t: Tree): ActorRow["originalDelegation"] { return t.child.originalDelegation; }

function ownerEditCells(r: Rig): Cell[] {
  return [
    { id: "N1", label: "owner edit: a narrower effective grant is PERSISTED; the admission edge and its ceiling, both occurrences, uid, custody, parent and token binding are unchanged, and the edge still passes continuity", run: async () => {
      const t = tree(r), res = narrow(t, NARROW);
      must((res.restrictionRevision ?? 0) > 0, "the narrowing was not reported as persisted with a revision");
      const now = current(t);
      must(sameGrant(now, NARROWED), "the persisted effective grant is not the requested narrower one");
      must(same(now.originalDelegation, admissionOf(t)), "the admission edge or its ceiling changed");
      must(now.lifecycleUid === t.child.lifecycleUid && same(now.custody, t.child.custody) && now.tokenHash === t.child.tokenHash && now.parent === t.child.parent, "uid, custody, token binding or parent changed");
      must(occurrenceOf(t)?.grantOccurrence === admissionOf(t)!.grantOccurrence, "the child's own grant occurrence was replaced or lost");
      continuity(t, now);
    } },
    { id: "N2", label: "owner edit: every ledger reader returns only the PERSISTED effective grant (row lookups, the full listing, the agent exchange check and the callout's ACL resolver)", run: async () => {
      const t = tree(r);
      narrow(t, NARROW);
      const found = [current(t), findActorUnified(t.dir, t.owner, t.child.actor)!, loadActorLedger(t.dir).find(x => x.actor === t.child.actor)!,
        ledgerAuthorizeAgentExchange(t.dir, t.owner, t.child.actor, t.childToken, false) as unknown as ActorRow,
        await ledgerAclResolver(t.dir, NO_AGENT_LINKS)(bearer(t, t.child, NARROWED.scope), false) as unknown as ActorRow];
      for (const [i, row] of found.entries())
        must(sameSet(row.allowSubscribe, NARROWED.allowSubscribe) && sameSet(row.allowPublish, NARROWED.allowPublish) && sameSet(row.scope, NARROWED.scope), `reader ${i} still returns the earlier grant`);
    } },
    { id: "N3", label: "monotone: nothing widens through a wider list, a lost capability, a cleared event restriction, admin, a new role, a broader pattern or a channel beyond the ceiling; omitted fields change nothing", run: async () => {
      const t = tree(r), first = narrow(t, NARROW), held = rowBytes(t);
      const tries: Array<[string, Restrict, boolean]> = [
        ["a read channel it lost", { allowSubscribe: WIDE.allowSubscribe }, false], ["a capability it lost", { scope: WIDE.scope }, false],
        ["its event restriction cleared", { eventPayloads: true as never }, true], ["admin", { scope: [...NARROWED.scope, "admin"] }, true],
        ["a role the parent holds", { role: "other" as never }, true], ["a broader pattern than the ceiling", { allowPublish: ["general", "chan.>"] }, true],
        ["a channel beyond the ceiling", { allowSubscribe: ["general", "other.x"] }, true], ["nothing at all", {}, false],
      ];
      for (const [what, restrict, refused] of tries) {
        const got = await attempt(() => narrow(t, restrict, first));
        must(!(refused && got.ok), `${what} was accepted`);
        must(narrowerOrEqual(current(t), NARROWED), `${what} widened the effective grant`);
      }
      must(rowBytes(t) === held, "a refused or empty request still rewrote the row");
      const noRole = narrow(t, { role: null }, first);
      await attempt(() => narrow(t, { role: "worker" as never }, noRole));
      must(current(t).role === undefined, "a removed role came back");
    } },
  ];
}

function pinnedCells(r: Rig): Cell[] {
  return [
    { id: "N6", label: "pinned identity: a wrong uid, custody, original grant occurrence or space, or a successor row at the same alias, is refused and changes nothing", run: async () => {
      const t = tree(r), held = rowBytes(t);
      const wrongRows: Array<[string, ActorRow]> = [
        ["uid", { ...t.child, lifecycleUid: mintLifecycleUid() }],
        ["foreground custody", { ...t.child, custody: { kind: "foreground" } }],
        ["another manager's custody", { ...t.child, custody: { kind: "remote-manager", instanceId: mintLifecycleUid() } }],
        ["original grant occurrence", { ...t.child, originalDelegation: { ...admissionOf(t)!, grantOccurrence: "0".repeat(32) } }],
        ["space", { ...t.child, originalDelegation: { ...admissionOf(t)!, space: `${t.space}-other` } }],
      ];
      for (const [what, expected] of wrongRows) {
        must(await refuses(async () => narrow(t, NARROW, expected)) instanceof StoredGrantChanged, `a wrong ${what} did not reach the expected-row check`);
        must(rowBytes(t) === held, `a wrong ${what} changed the row`);
      }
      revokeManagedActor(t.dir, t.owner, t.child.actor);
      grantManagedActor(t.dir, { owner: t.owner, actor: t.child.actor, scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"], lifecycleUid: mintLifecycleUid(),
        tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
      const successor = rowBytes(t);
      await refuses(async () => narrow(t, NARROW));
      must(rowBytes(t) === successor, "a narrowing aimed at the old uid touched its successor");
    } },
    { id: "N8d", label: "STORAGE ONLY: after both parent re-grants the original child still has a broken attested chain: the chain check refuses, the narrowing did not refresh the edge or repair the parent occurrence, and the exchange check admits at most the stored intersection (a use boundary that shows a dependent right lost with the occurrence is startedAgentGrant on main, which this rig does not run: N8h in NOT_COVERED). It does not require the exchange to refuse: today's exchange walks parent NAMES, so a re-widened parent would admit the child's old range, and making it refuse would change stock", run: async () => {
      const t = tree(r), narrowParent = { owner: t.owner, actor: t.parent.actor, lifecycleUid: t.parent.lifecycleUid, scope: PARENT_SCOPE };
      grantActor(t.dir, { ...narrowParent, allowSubscribe: ["general"], allowPublish: ["general"] });
      narrow(t, { allowSubscribe: ["general"], allowPublish: ["general"] });
      grantActor(t.dir, { ...narrowParent, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
      must(!(await attempt(() => continuity(t, t.child))).ok, "the attested chain was repaired or never broken");
      must(same(current(t).originalDelegation, admissionOf(t)), "the narrowing refreshed or rewrote the edge");
      must(occurrenceOf(t, t.parent)?.grantOccurrence !== admissionOf(t)!.parent.grantOccurrence, "the parent's old occurrence came back");
      must(sameSet(current(t).allowPublish, ["general"]), "the stored intersection is not the narrowed grant");
      const exchanged = await attempt(() => ledgerAuthorizeAgentExchange(t.dir, t.owner, t.child.actor, t.childToken, false) as unknown as Grant);
      must(!exchanged.ok || narrowerOrEqual(exchanged.value, current(t)), "the exchange check admits more than the stored intersection");
    } },
    { id: "N8e", label: "BASELINE: isIndependentDelegationRoot refuses a managed child before and after the parent occurrence breaks and admits an independent holder. This cell does not exercise startedAgentGrant or prove lost delegation; see N8h in NOT_COVERED", green: true, run: async () => {
      const t = tree(r), independent = independentTagHolder(t);
      must(t.child.scope.includes(TAGS_CAPABILITY), "the fixture child does not hold tags");
      continuity(t, t.child);
      must(labelRowAuthority(t, t.child) === NOT_A_ROOT, `with its occurrence intact the child was not refused as a non-root: ${labelRowAuthority(t, t.child)}. This cell asks isIndependentDelegationRoot only`);
      breakParent(t);
      must(!(await attempt(() => continuity(t, t.child))).ok, "the fixture did not break the parent occurrence");
      must(labelRowAuthority(t, t.child) === NOT_A_ROOT, `after the break the child was not refused as a non-root: ${labelRowAuthority(t, t.child)}`);
      must(occurrenceOf(t) !== undefined, "the child's own occurrence is gone, so the refusal would not show that it does not stand in");
      must(labelRowAuthority(t, t.parent) === "allowed", "the replacement parent does not hold tags independently, so the cell cannot show its rights are not conferred");
      must(labelRowAuthority(t, independent) === "allowed", "an actor with an independent tags grant was not allowed at the same predicate");
      const exchanged = await attempt(() => ledgerAuthorizeAgentExchange(t.dir, t.owner, t.child.actor, t.childToken, false) as unknown as Grant);
      OBSERVED.push(`N8e OBSERVED: the child was refused at the label boundary's row predicate (not at the started-agent branch, which was not asked) both with its parent occurrence intact and after it broke, for the same reason, so that refusal is NOT evidence of lost delegation. After the break and a wide re-grant of the parent, ledgerAuthorizeAgentExchange ${exchanged.ok ? `returns the child's own row scope [${exchanged.value.scope.join(", ")}]` : `refuses the child (${exchanged.error.message})`}. That call mints no bearer, shows no right wider than the child's own row, and is the existing parent-name check; the exchange requirement is group E.`);
    } },
    { id: "N8g", label: "a narrowing that keeps tags does not promote the child: after both parent re-grants and the narrowing it is still a managed row with the same parent and edge, so it is still not an independent delegation root at the display-label boundary's row predicate, and neither its own occurrence nor the replacement parent's rights stand in. A control in the same cell: an actor holding tags under its own independent grant is allowed at the same predicate before and after the narrowing. NOT evidence of lost delegation: the child is never admitted at that predicate, and the started-agent branch (startedAgentGrant) was not asked (N8h in NOT_COVERED)", run: async () => {
      const t = tree(r), independent = independentTagHolder(t);
      must(labelRowAuthority(t, independent) === "allowed", "an actor with an independent tags grant was not allowed before the narrowing");
      breakParent(t);
      narrow(t, { allowSubscribe: ["general"], allowPublish: ["general"] });
      const now = current(t), unified = findActorUnified(t.dir, t.owner, t.child.actor);
      must(now.scope.includes(TAGS_CAPABILITY), "the narrowing removed tags, so the refusal below would not be about the root predicate");
      must(unified?.kind === "managed-agent" && now.parent === t.child.parent && same(now.originalDelegation, admissionOf(t)), "the narrowing changed the row kind, its parent or its edge");
      must(labelRowAuthority(t, t.child) === NOT_A_ROOT, `the narrowed child was not refused as a non-root: ${labelRowAuthority(t, t.child)}`);
      must(labelRowAuthority(t, t.parent) === "allowed", "the replacement parent does not hold tags independently, so the cell cannot show its rights are not conferred");
      must(labelRowAuthority(t, independent) === "allowed", "the independent tags grant was affected by the narrowing");
    } },
  ];
}

function continuityCells(r: Rig): Cell[] {
  return [
    { id: "N10b", label: "a malformed restricted grant names its file and safe reason without leaking grant material", run: async () => {
      const t = tree(r), file = rowFile(t.dir, t.owner, t.child.actor);
      narrow(t, NARROW);
      const row = JSON.parse(readFileSync(file, "utf8"));
      const privateEntry = "private_fixture.>.bad";
      row.originalDelegation.ceiling.allowSubscribe = [privateEntry];
      writeFileSync(file, JSON.stringify(row));
      for (const read of [() => loadActorLedger(t.dir), () => current(t)]) {
        const { message } = await refuses(async () => read());
        must(message.startsWith(`${file}:`) && message.includes("invalid original delegation or ceiling"), "the refusal did not identify the row and its failure category");
        must(!message.includes(privateEntry) && !message.includes(t.child.tokenHash!), "the refusal leaked private grant material");
      }
    } },
    { id: "N10a", label: "a restricted row without its occurrence pin refuses authorization and can still be revoked by exact lifecycle and custody", run: async () => {
      const t = tree(r);
      narrow(t, NARROW);
      rmSync(pinFile(t.dir, t.owner, t.child.actor));
      must(!(await attempt(() => current(t))).ok, "the interrupted row was authorized");
      must(!(await attempt(() => ledgerAuthorizeAgentExchange(t.dir, t.owner, t.child.actor, t.childToken, false))).ok, "an interrupted row exchanged");
      must(!(await attempt(() => continuity(t, t.calm))).ok, "a descendant verified through the interrupted row");
      must(revokeManagedActorIf(t.dir, t.owner, t.child.actor, { lifecycleUid: t.child.lifecycleUid!, custody: t.child.custody! }) === "revoked", "the interrupted row could not be retired");
    } },
  ];
}

function revocationCells(r: Rig): Cell[] {
  const flow = async (t: Tree, label: string): Promise<void> => {
    const uid = t.child.lifecycleUid!, custody = t.child.custody!;
    must(revokeManagedActorIf(t.dir, t.owner, t.child.actor, { lifecycleUid: uid, custody: { kind: "remote-manager", instanceId: mintLifecycleUid() } }) === "custody-mismatch", `${label}: a wrong custody was not refused`);
    must(revokeManagedActorIf(t.dir, t.owner, t.child.actor, { lifecycleUid: mintLifecycleUid(), custody }) === "superseded", `${label}: a wrong uid was not refused`);
    must(findManagedActor(t.dir, t.owner, t.child.actor) !== undefined, `${label}: a refused revoke removed the row`);
    revokeActor(t.dir, t.owner, t.parent.actor);
    must(revokeManagedActorIf(t.dir, t.owner, t.child.actor, { lifecycleUid: uid, custody }) === "revoked", `${label}: the exact revoke failed with the parent gone`);
    must(findManagedActor(t.dir, t.owner, t.child.actor) === undefined && occurrenceOf(t) === undefined, `${label}: the row or its pin outlived the revoke`);
    grantManagedActor(t.dir, { owner: t.owner, actor: t.child.actor, scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"], lifecycleUid: mintLifecycleUid(),
      tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
    const successor = rowBytes(t);
    must(revokeManagedActorIf(t.dir, t.owner, t.child.actor, { lifecycleUid: uid, custody }) === "superseded" && rowBytes(t) === successor, `${label}: an exact revoke of the old uid touched its successor`);
  };
  return [
    { id: "N12", label: "exact uid-plus-custody revocation of a RESTRICTED row: wrong custody and wrong uid are refused, it works with the parent gone, removes the pin, and never touches a successor", run: async () => {
      const t = tree(r);
      narrow(t, NARROW);
      await flow(t, "restricted");
    } },
    { id: "N12g", label: "compatibility control: the same exact revocation flow on an unrestricted attested row, with no narrowing function involved", green: true, run: async () => { await flow(tree(r), "unrestricted"); } },
    { id: "N13g", label: "a version an older reader cannot read fails the listing and native revocation; a healthy neighbour remains readable by alias", green: true, run: async () => {
      const t = tree(r), file = rowFile(t.dir, t.owner, t.child.actor);
      writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, "utf8")) as object), ver: 99 }));
      must(!(await attempt(() => loadActorLedger(t.dir))).ok, "the listing did not throw on an unknown row version");
      must(!(await attempt(() => findManagedActor(t.dir, t.owner, t.child.actor))).ok, "the row lookup did not throw on an unknown row version");
      must(!(await attempt(() => revokeManagedActorIf(t.dir, t.owner, t.child.actor, { lifecycleUid: t.child.lifecycleUid!, custody: t.child.custody! }))).ok, "the exact revoke could read an unknown row version");
      must(findManagedActor(t.dir, t.owner, t.calm.actor)?.lifecycleUid === t.calm.lifecycleUid, "a healthy neighbour row could not be read");
      must(!(await attempt(() => revokeManagedActor(t.dir, t.owner, t.child.actor))).ok, "alias-only revoke bypassed the unreadable row");
    } },
  ];
}

function replacementCells(r: Rig): Cell[] {
  const refusedReplacement = (t: Tree): void => {
    const held = rowBytes(t);
    let message = "";
    try {
      grantManagedActor(t.dir, { owner: t.owner, actor: t.child.actor, scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"], parent: t.child.parent, lifecycleUid: t.child.lifecycleUid,
        tokenHash: t.child.tokenHash!, custody: t.child.custody! });
    } catch (e) { message = (e as Error).message; }
    must(/immutable delegation/.test(message), `the generic grant replaced an attested row: ${message || "no throw"}`);
    must(rowBytes(t) === held, "a refused generic replacement changed the row");
  };
  return [
    { id: "N14l", label: "the attested writer narrows a row with a permanent agent ID and keeps the ID", run: async () => {
      const t = tree(r), file = rowFile(t.dir, t.owner, t.child.actor), pin = occurrenceOf(t)!, agentUid = mintAgentUid();
      writeFileSync(file, JSON.stringify({ ...t.child, ver: 2, agentUid, linkOperationId: "1".repeat(32) }));
      recordGrantOccurrence(t.dir, pin, file);
      const linked = current(t);
      must(linked.agentUid === agentUid && linked.originalDelegation !== undefined, "the fixture is not a readable linked attested row");
      narrow(t, NARROW, linked);
      const after = current(t);
      must(after.agentUid === agentUid && after.linkOperationId === "1".repeat(32) && after.restrictionRevision === 1 &&
        same(after.allowSubscribe, NARROWED.allowSubscribe) && after.originalDelegation !== undefined, "the narrowed row lost its ID, its edge or the restriction");
      must(occurrenceOf(t)?.grantOccurrence === pin.grantOccurrence, "the narrowed row is another grant occurrence");
    } },
    { id: "N14g", label: "control: the generic grant still refuses to replace an attested row", green: true, run: async () => { refusedReplacement(tree(r)); } },
    { id: "N14r", label: "the generic grant also refuses to replace a RESTRICTED row, so it cannot undo a restriction", run: async () => {
      const t = tree(r);
      narrow(t, NARROW);
      refusedReplacement(t);
    } },
    { id: "N15g", label: "control: revoke and regrant at the same alias, uid and token never inherits the edge, gets a new grant occurrence, and the old descendants' chain is refused", green: true, run: async () => {
      const t = tree(r), old = admissionOf(t)!.grantOccurrence;
      must(revokeManagedActorIf(t.dir, t.owner, t.child.actor, { lifecycleUid: t.child.lifecycleUid!, custody: t.child.custody! }) === "revoked", "the fixture revoke failed");
      grantManagedActor(t.dir, { owner: t.owner, actor: t.child.actor, scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"], parent: t.child.parent, lifecycleUid: t.child.lifecycleUid,
        tokenHash: t.child.tokenHash!, custody: t.child.custody! });
      const fresh = current(t);
      must(fresh.originalDelegation === undefined && occurrenceOf(t, fresh) !== undefined && occurrenceOf(t, fresh)!.grantOccurrence !== old, "the regrant inherited the edge or the old occurrence");
      must(!(await attempt(() => continuity(t, t.calm))).ok, "a descendant of the old grant still has an attested chain");
    } },
    { id: "N17g", label: "control: a managed row with no original delegation (an unattested row; nothing to do with permanent-agent-ID linkage) is still replaced by the generic grant, wider or narrower, with no original delegation, no restriction and the same row version", green: true, run: async () => {
      const t = tree(r), actor = `u${t.child.actor}`, base = { owner: t.owner, actor, parent: `${t.owner}.${t.parent.actor}`, lifecycleUid: mintLifecycleUid(), tokenHash: newActorToken().tokenHash,
        custody: { kind: "remote-manager" as const, instanceId: INSTANCE } };
      for (const lists of [["general", "chan.a"], ["general"], ["general", "chan.a", "chan.b"]]) {
        const row = grantManagedActor(t.dir, { ...base, scope: ["run"], allowSubscribe: lists, allowPublish: lists });
        must(sameSet(row.allowSubscribe, lists) && row.originalDelegation === undefined, "the path for a row with no original delegation changed");
      }
      const file = JSON.parse(readFileSync(rowFile(t.dir, t.owner, actor), "utf8")) as Record<string, unknown>;
      must(file.ver === 1 && !Object.hasOwn(file, "originalDelegation") && !Object.hasOwn(file, "restriction"), "the shape of a row with no original delegation changed");
    } },
    { id: "N17r", label: "the narrowing function refuses a row with no original delegation (an unattested row): only a child that carries an attested original delegation can be narrowed this way", run: async () => {
      const t = tree(r), actor = `u${t.child.actor}`, row = grantManagedActor(t.dir, { owner: t.owner, actor, scope: ["run"], allowSubscribe: ["general", "chan.a"], allowPublish: ["general"],
        lifecycleUid: mintLifecycleUid(), tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
      const held = rowBytes(t, row);
      await refuses(async () => narrow(t, { allowSubscribe: ["general"] }, row));
      must(rowBytes(t, row) === held, "a row with no original delegation was rewritten");
    } },
  ];
}

function connectionCells(r: Rig): Cell[] {
  const resolve = async (t: Tree, row: ActorRow, scope: string[], plugins: boolean): Promise<Grant> => await ledgerAclResolver(t.dir, NO_AGENT_LINKS)(bearer(t, row, scope), plugins) as unknown as Grant;
  return [
    { id: "N21", label: "a restored channel reaches the tag authority only while each link retains tags", run: async () => {
      const t = tree(r);
      const channel = "chan.b";
      const tagsOn = (row: { scope: readonly string[]; allowSubscribe: readonly string[] }) =>
        row.scope.includes(TAGS_CAPABILITY) && patternInAllow(row.allowSubscribe, channel);
      const eligible = (row: ActorRow) => tagsOn(row) && withManagedGrantTransaction(t.dir, tx => {
        try {
          return assertManagedParentContinuity(tx.read, t.space, row.originalDelegation!, false, (id, starter, parent, child, enabled) => {
            assertWithinRunDelegation(id, starter, parent, child, enabled);
            if (!tagsOn(parent) || !tagsOn(child)) throw new Error("a link cannot tag this channel");
          }, t.dir);
        } catch { return false; }
      });
      const descendant = attested(t.dir, t.space, t.child, "tag_descendant", { scope: [TAGS_CAPABILITY], allowSubscribe: [channel], allowPublish: [] }).row;
      const target = { owner: t.owner, actor: t.child.actor, lifecycleUid: t.child.lifecycleUid! };
      const cut = () => narrowAttestedManagedChild(t.dir, target, current(t), { allowSubscribe: ["general", "chan.a"] });
      const restore = () => restoreAttestedManagedChannels(t.dir, target, current(t), { allowSubscribe: WIDE.allowSubscribe }, false);
      must(eligible(descendant), "the descendant cannot tag on the original chain");
      cut();
      must(!eligible(current(t)) && !eligible(descendant), "the removed channel still passes tag authority");
      restore();
      must(eligible(current(t)) && eligible(descendant), "restoring the channel did not preserve the eligible chain");
      cut();
      narrowAttestedManagedChild(t.dir, target, current(t), { scope: WIDE.scope.filter(value => value !== TAGS_CAPABILITY) });
      restore();
      must(!eligible(current(t)) && !eligible(descendant), "restoring a channel revived tags in the child or its descendant");
    } },
    { id: "N16a", label: "STORAGE ONLY: with plugin channels off and on, the persisted grant does not cover the removed capability and channels, by pattern coverage and not only by literal entry, for a fresh bearer and for the already-issued bearer's next connect check; an allowed neighbour still passes. Rights an issued broker credential already holds are NOT shown withdrawn", run: async () => {
      const t = tree(r), old = bearer(t, t.child, WIDE.scope), keep = bearer(t, t.child, NARROWED.scope);
      await ledgerAuthorizeConnect(t.dir, NO_AGENT_LINKS)(old);
      narrow(t, NARROW);
      must(!(await attempt(() => ledgerAuthorizeConnect(t.dir, NO_AGENT_LINKS)(old))).ok, "the next connect check still admits the removed capability");
      await ledgerAuthorizeConnect(t.dir, NO_AGENT_LINKS)(keep);
      for (const plugins of [false, true]) {
        const mode = `plugin channels ${plugins ? "on" : "off"}`, got = await resolve(t, t.child, NARROWED.scope, plugins);
        must(!covers(got.allowSubscribe, "chan.b") && !covers(got.allowPublish, "chan.a") && !covers(got.allowPublish, "chan.b"), `${mode}: a fresh bearer's lists still cover a removed channel`);
        must(covers(got.allowSubscribe, "general") && covers(got.allowSubscribe, "chan.a") && covers(got.allowPublish, "general"), `${mode}: an allowed neighbour was lost`);
      }
    } },
    { id: "N16b", label: "STORAGE ONLY: after the narrowing the narrowed child's persisted row is the one every reader returns, and the exchange check refuses a descendant that holds a removed channel while it admits a descendant limited to unrelated channels. A bearer the descendant was already issued is NOT shown withdrawn here; only its next exchange is refused", run: async () => {
      const t = tree(r);
      ledgerAuthorizeAgentExchange(t.dir, t.owner, t.grand.actor, t.grandToken, false);
      narrow(t, NARROW);
      for (const row of [current(t), findActorUnified(t.dir, t.owner, t.child.actor)!])
        must(sameGrant(row, NARROWED), "a reader of the narrowed child does not return its persisted row");
      must(!(await attempt(() => ledgerAuthorizeAgentExchange(t.dir, t.owner, t.grand.actor, t.grandToken, false))).ok, "the descendant still exchanges with the removed channel");
      ledgerAuthorizeAgentExchange(t.dir, t.owner, t.calm.actor, t.calmToken, false);
    } },
    { id: "N16h", label: "the writer returns the stored row and makes no broker enforcement claim", run: async () => {
      const t = tree(r), result = narrow(t, NARROW);
      must(same(result, current(t)), "the writer returned more than the stored grant");
    } },
    { id: "N16f", label: "EDGE CONTINUITY ASSERTION ONLY, not enforcement: after the narrowing the descendant's recorded attested chain does not reach the narrowed child, an unrelated descendant's chain still does. This checks continuity without exercising a running authorization service", run: async () => {
      const t = tree(r);
      continuity(t, t.grand);
      narrow(t, NARROW);
      must(!(await attempt(() => continuity(t, t.grand))).ok, "the descendant's recorded chain still covers the removed channel");
      continuity(t, t.calm);
    } },
    { id: "N16g", label: "control of stock behaviour with a generic parent grant: with plugin channels off and on, a descendant's ACL resolution covers its channel; after the PARENT is re-granted narrower, its exchange check and its ACL resolution refuse (existing broker connections are not measured here)", green: true, run: async () => {
      const t = tree(r), modes = [false, true].map(plugins => ({ plugins, mode: `plugin channels ${plugins ? "on" : "off"}` }));
      ledgerAuthorizeAgentExchange(t.dir, t.owner, t.grand.actor, t.grandToken, false);
      for (const { plugins, mode } of modes)
        must(covers((await resolve(t, t.grand, ["run"], plugins)).allowSubscribe, "chan.b"), `${mode}: control: the resolver does not return the descendant's own channel before the change`);
      grantActor(t.dir, { owner: t.owner, actor: t.parent.actor, lifecycleUid: t.parent.lifecycleUid, scope: PARENT_SCOPE, allowSubscribe: ["general"], allowPublish: ["general"] });
      const aboveStarter = (error: Error, what: string) => must(error.message.includes("exceeds its spawner's CURRENT grant"), `${what} was refused for another reason: ${error.message}`);
      for (const { plugins, mode } of modes) {
        aboveStarter(await refuses(async () => ledgerAuthorizeAgentExchange(t.dir, t.owner, t.grand.actor, t.grandToken, plugins)), `${mode}: the exchange check`);
        aboveStarter(await refuses(() => resolve(t, t.grand, ["run"], plugins)), `${mode}: the resolver`);
      }
    } },
  ];
}

export function managedAttestedNarrowCells(r: Rig): Cell[] {
  return [...ownerEditCells(r), ...pinnedCells(r), ...continuityCells(r), ...revocationCells(r), ...replacementCells(r), ...connectionCells(r), ...scopeCutCells(r)];
}

function scopeCutCells(r: Rig): Cell[] {
  const make = (scope: string[]) => {
    const dir = mkdtempSync(join(r.dir, "scope-cut-"));
    const parent = grantActor(dir, { owner: r.owner, actor: "starter", scope: ["run", "spawn", "artifacts"], allowSubscribe: [], allowPublish: [] });
    const { row } = attested(dir, r.space, parent, "child", { scope, allowSubscribe: [], allowPublish: [] });
    revokeActor(dir, r.owner, parent.actor);
    return { dir, row, file: rowFile(dir, row.owner, row.actor), target: { owner: row.owner, actor: row.actor, lifecycleUid: row.lifecycleUid! } };
  };
  return [
    ...[["run", "spawn"], ["spawn"]].map((scope, index): Cell => ({ id: `Nscope${index + 1}`,
      label: `attested cut refuses [run] -> [${scope.join(", ")}]`, run: async () => {
        const { dir, row, file, target } = make(["run"]);
        const before = readFileSync(file, "utf8");
        assert.throws(() => narrowAttestedManagedChild(dir, target, row, { scope }), { code: "permission-denied" });
        assert.equal(readFileSync(file, "utf8"), before);
      } })),
    { id: "Nscope3", label: "attested cut removes the stored spawn word and reduces artifacts without a starter", run: async () => {
      const { dir, row, target } = make(["run", "spawn", "artifacts"]);
      const scope = ["run", "artifacts-read"];
      const cut = narrowAttestedManagedChild(dir, target, row, { scope });
      assert.deepEqual(cut, { ...row, restrictionRevision: 1, scope });
      assert.deepEqual(findManagedActor(dir, row.owner, row.actor), cut);
    } },
    { id: "Nscope4", label: "an older restricted row with an implied spawn word remains readable", run: async () => {
      const { dir, row, file, target } = make(["run"]);
      const restricted = narrowAttestedManagedChild(dir, target, row, { eventPayloads: false });
      const pin = captureGrantOccurrence(dir, { ...target, uid: target.lifecycleUid })!;
      const stored = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...stored, scope: ["spawn"] }));
      recordGrantOccurrence(dir, pin, file);
      const expected = { ...restricted, scope: ["spawn"] };
      assert.deepEqual(findManagedActor(dir, row.owner, row.actor), expected);
      assert.deepEqual(narrowAttestedManagedChild(dir, target, expected, {}).scope, ["spawn"]);
    } },
  ];
}
