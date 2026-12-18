/**
 * Group N: cells for an authority-owned narrowing of an attested managed child, against a private
 * in-process function that does not exist yet (`narrowAttestedManagedChild` in
 * ../src/managed-attested-narrow.ts). Every cell that needs it reports "function absent" until it
 * does. The cells marked green use stock code only and pass on the base.
 *
 * Shape under test (private design, not an interface): the closed versioned row. The admission edge
 * and its ceiling are never rewritten; a restriction narrows only the EFFECTIVE grant, and every
 * reader sees the effective grant. No writer, record format or rollout is approved by these cells.
 *
 * What this rig can and cannot show. There is no auth callout and no broker connection here. Every
 * cell checks STORAGE semantics only: what the ledger has PERSISTED and what each ledger reader
 * returns. A line that says "persisted" is not a claim that a right an already-issued broker
 * credential carries has stopped working. NOT_COVERED lists what no cell here shows.
 *
 * Assumptions about the private function, all of them the reviewer's to change:
 *  - `expect` pins the space, the exact child lifecycle, its custody, its original grant occurrence and
 *    an optimistic revision. A fresh attested row is at revision 0. The revision is a concurrency check,
 *    not identity, permission or rollback evidence.
 *  - `deps.authenticateWriter(writer, target)` is asked about the exact target the function is about to
 *    change, so a writer that is valid for another space, owner or child is refused.
 *  - a stale or reused-with-a-different-intent operation is refused as `conflict`.
 *
 * Numbers reserved for later steps: N11b and N20 and up. Nothing here uses them.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  capabilityWithin, contractDigest, mintGeneration, mintLifecycleUid, patternInAllow, TAGS_CAPABILITY, type ManagedGrantCustody,
} from "@cotal-ai/core";
import {
  assertWithinRunDelegation, findActorUnified, findManagedActor, grantActor, grantManagedActor, ledgerAclResolver,
  ledgerAuthorizeAgentExchange, ledgerAuthorizeConnect, ledgerRowFilename, loadActorLedger, managedActorLedgerDir,
  newActorToken, revokeActor, revokeManagedActor, revokeManagedActorIf, withManagedGrantTransaction, type ActorRow,
} from "../src/ledger.js";
import { assertManagedParentContinuity, captureManagedParent, isIndependentDelegationRoot } from "../src/managed-parent-edge.js";
import { captureGrantOccurrence } from "../src/managed-parent-admission.js";
import { NO_AGENT_LINKS } from "../src/agent-link-reader.js";
import type { ValidatedUserToken } from "../src/token.js";
import { FunctionAbsent, INSTANCE, PARENT_ACL, PARENT_SCOPE, must, refuses, same, type Cell, type Rig } from "./managed-attested-write.cells.js";

/** What the rig does not show. The runner prints these after the cell results. */
export const NOT_COVERED: readonly string[] = [
  "N11b NOT COVERED: safe reopening of a restored placement. N11 shows only that a restored older row is refused with the intentional sentence or serves nothing wider. The danger of a restored row is through the ordinary readers (the name walk, the exchange check and the ACL resolver), and N11 reads through those; no runtime path consults the attested edge. Reopening needs independent continuity evidence for the exact latest restriction; a revision restored together with the row cannot supply it. Until that evidence exists the restored placement stays closed.",
  "N16c NOT COVERED: enforcement at a descendant's connect with plugin channels OFF is not established. The resolver skips the chain walk there (ledger.ts:831), so a descendant's own row can keep a removed channel until its next exchange, and a bearer that already passed an exchange keeps minting at connect until it expires; how long established connections last is not measured here. N16g pins that stock behaviour, N16c is the gate a function must pass, and until it passes the feature stays off there. Whether stock changes is not decided here.",
  "N20 and up NOT COVERED: live enforcement. This rig has no auth callout and no broker connection, so no cell shows that an already-connected child or descendant lost a right. Every N cell speaks of PERSISTED state, never EFFECTIVE state.",
  "Cross-process exclusion NOT COVERED: N9 starts two narrowings in one process, back to back. It does not show that two processes cannot both persist.",
  "N8h NOT COVERED: a dependent operation refused BECAUSE the original parent occurrence broke. Evidence of lost delegation needs the same eligible child to succeed first at a use boundary while that occurrence is intact, and then be refused after it broke. On main such a boundary exists for one route and this rig does not run it. The row predicate (isIndependentDelegationRoot, managed-parent-edge.ts:37-38; used at display-label-authority.ts:106 and display-label-list.ts:72) still admits only an interactive row with no parent. Beside it, readDisplayLabelAuthority takes admitsStartedAgent (display-label-authority.ts:73-75), which only the edit handler sets (display-label-service.ts:37): then a managed child that holds tags on the channel is admitted by startedAgentGrant (display-label-authority.ts:114-135) while its own grant occurrence equals its edge's and every link of its chain verifies (assertManagedParentContinuity), and principalKind is then agent (display-label-authority.ts:94). The list route does not pass the flag and keeps refusing a managed child. extensions/connector-core/smoke/display-label-started-agents.smoke.ts is where that behaviour is pinned. N8h stays uncovered here because this rig builds none of what readDisplayLabelAuthority needs (its issuer session, registry and stream reader) and because the narrowing function does not exist. What is missing: a cell that lets the same child succeed through startedAgentGrant while its occurrence is intact and then be refused after it broke. N8e records the baseline at the row predicate and N8g checks that a narrowing does not change it; neither asks startedAgentGrant, and neither counts a refusal at the row predicate as evidence of lost delegation. Whether the legacy exchange may confer rights that depend on a broken occurrence is the reviewer's decision; no cell requires the exchange to refuse.",
  "Running label service NOT COVERED: N8e and N8g ask the boundary's own row predicate of the ledger rows. They do not run the label service, which needs an issuer session and a root credential row this rig has not got.",
];

/** Findings a cell observed in today's code, printed by the runner. They are reported, never asserted away. */
export const OBSERVED: string[] = [];

type WriterKind = "owner-edit" | "reconciliation" | "replay";
type Writer = { kind: WriterKind; credential: string; subject: { space: string; owner: string; actor: string } };
type Restrict = { scope?: string[]; allowSubscribe?: string[]; allowPublish?: string[]; role?: null; eventPayloads?: false };
type Grant = Pick<ActorRow, "scope" | "allowSubscribe" | "allowPublish"> & { role?: string; eventPayloads?: false };
interface NarrowArgs {
  owner: string; actor: string; operationId: string;
  expect: { space: string; lifecycleUid: string; custody: ManagedGrantCustody; grantOccurrence: string; revision: number };
  restrict: Restrict; writer: Writer;
}
interface NarrowResult { state: "persisted" | "unchanged"; revision: number; persistedGrant: Grant }
interface NarrowDeps {
  dir: string; space: string; pluginChannelsEnabled: boolean;
  authenticateWriter(writer: Writer, target: { space: string; owner: string; actor: string; lifecycleUid: string }): boolean;
  /** Local rig only: runs after the row replacement and before the pin write; it can only refuse. */
  rigBetweenRowAndPin?: () => void;
}
type NarrowFn = (deps: NarrowDeps, args: NarrowArgs) => NarrowResult;

const specifier = "../src/managed-attested-narrow.js";
const loaded = await import(specifier).then((m: { narrowAttestedManagedChild?: NarrowFn }) => m, (e: unknown) => {
  const text = String((e as Error).message);
  const missing = (e as { code?: unknown }).code === "ERR_MODULE_NOT_FOUND" || /cannot find module/i.test(text);
  if (missing && /managed-attested-narrow/.test(text)) return {} as { narrowAttestedManagedChild?: NarrowFn };
  throw e;
});

const WIDE: Grant = {
  scope: ["spawn", "run", "tags", "role:worker"], allowSubscribe: ["general", "chan.a", "chan.b"], allowPublish: ["general", "chan.a", "chan.b"], role: "worker",
};
const NARROWED: Grant = { scope: ["spawn", "run", "role:worker"], allowSubscribe: ["general", "chan.a"], allowPublish: ["general"], role: "worker", eventPayloads: false };
const NARROW: Restrict = { scope: NARROWED.scope, allowSubscribe: NARROWED.allowSubscribe, allowPublish: NARROWED.allowPublish, eventPayloads: false };

/** The intentional refusals these cells recognise. Any other throw is a different failure and is reported as such. */
const ROLLBACK_REFUSAL = { code: "failed-precondition", sentence: /restored|rolled.?back/i };
const NOT_EXACT_RETRY = /not an exact retry/i;
const codeOf = (e: Error): unknown => (e as { code?: unknown }).code;
const isRollbackRefusal = (e: Error): boolean => codeOf(e) === ROLLBACK_REFUSAL.code && ROLLBACK_REFUSAL.sentence.test(e.message);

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

function attested(dir: string, space: string, parent: ActorRow, actor: string, grant: Grant): { row: ActorRow; actorToken: string } {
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
const pinBytes = (t: Tree, row: ActorRow = t.child): string | undefined => read(pinFile(t.dir, t.owner, row.actor));
const current = (t: Tree, row: ActorRow = t.child): ActorRow => {
  const found = findManagedActor(t.dir, t.owner, row.actor);
  if (!found) throw new Error(`${row.actor} has no row`);
  return found;
};
const occurrenceOf = (t: Tree, row: ActorRow = t.child) => captureGrantOccurrence(t.dir, { owner: t.owner, actor: row.actor, uid: row.lifecycleUid! });
export const continuity = (t: Tree, row: ActorRow): void => withManagedGrantTransaction(t.dir, tx => { assertManagedParentContinuity(tx.read, t.space, row.originalDelegation!, false, assertWithinRunDelegation, t.dir); });
const NOT_A_ROOT = "not an independent delegation root";
/** What the display-label boundary's row predicate asks of a caller's ledger row (display-label-authority.ts:100-106 on main), asked with the same exported predicate.
 *  It returns "allowed" or the first reason it refuses. It does not run the boundary, and it does not ask the started-agent branch (startedAgentGrant, display-label-authority.ts:114-135). */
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

/** The pin a writer presents: the space, the exact lifecycle, its custody, its original grant occurrence and a revision. */
const pinOf = (t: Tree, row: ActorRow = t.child, revision = 0): NarrowArgs["expect"] => ({
  space: t.space, lifecycleUid: row.lifecycleUid!, custody: row.custody!,
  grantOccurrence: row.originalDelegation?.grantOccurrence ?? occurrenceOf(t, row)?.grantOccurrence ?? "", revision,
});
const writerOf = (t: Tree, kind: WriterKind = "owner-edit", subject: Writer["subject"] = { space: t.space, owner: t.owner, actor: t.child.actor }): Writer =>
  ({ kind, credential: `rig:${kind}`, subject });
const request = (t: Tree, restrict: Restrict, over: Partial<NarrowArgs> & { revision?: number } = {}): NarrowArgs => {
  const { revision, ...rest } = over;
  return { owner: t.owner, actor: t.child.actor, operationId: mintLifecycleUid(), writer: writerOf(t), restrict, expect: pinOf(t, t.child, revision ?? 0), ...rest };
};
async function narrow(t: Tree, args: NarrowArgs, over: Partial<NarrowDeps> = {}): Promise<NarrowResult> {
  if (loaded.narrowAttestedManagedChild === undefined) throw new FunctionAbsent("narrowAttestedManagedChild", "managed-attested-narrow.ts");
  const authenticateWriter = (w: Writer | undefined, target: { space: string; owner: string; actor: string; lifecycleUid: string }): boolean =>
    w !== undefined && w.credential === `rig:${w.kind}` && w.subject?.space === target.space && w.subject.owner === target.owner && w.subject.actor === target.actor;
  return loaded.narrowAttestedManagedChild({ dir: t.dir, space: t.space, pluginChannelsEnabled: false, authenticateWriter, ...over }, args);
}

function admissionOf(t: Tree): ActorRow["originalDelegation"] { return t.child.originalDelegation; }

function ownerEditCells(r: Rig): Cell[] {
  return [
    { id: "N1", label: "owner edit: a narrower effective grant is PERSISTED; the admission edge and its ceiling, both occurrences, uid, custody, parent and token binding are unchanged, and the edge still passes continuity", run: async () => {
      const t = tree(r), res = await narrow(t, request(t, NARROW));
      must(res.state === "persisted" && res.revision > 0, "the narrowing was not reported as persisted with a revision");
      const now = current(t);
      must(sameGrant(now, NARROWED), "the persisted effective grant is not the requested narrower one");
      must(same(now.originalDelegation, admissionOf(t)), "the admission edge or its ceiling changed");
      must(now.lifecycleUid === t.child.lifecycleUid && same(now.custody, t.child.custody) && now.tokenHash === t.child.tokenHash && now.parent === t.child.parent, "uid, custody, token binding or parent changed");
      must(occurrenceOf(t)?.grantOccurrence === admissionOf(t)!.grantOccurrence, "the child's own grant occurrence was replaced or lost");
      continuity(t, now);
    } },
    { id: "N2", label: "owner edit: every ledger reader returns only the PERSISTED effective grant (row lookups, the full listing, the agent exchange check and the callout's ACL resolver)", run: async () => {
      const t = tree(r);
      await narrow(t, request(t, NARROW));
      const found = [current(t), findActorUnified(t.dir, t.owner, t.child.actor)!, loadActorLedger(t.dir).find(x => x.actor === t.child.actor)!,
        ledgerAuthorizeAgentExchange(t.dir, t.owner, t.child.actor, t.childToken, false) as unknown as ActorRow,
        await ledgerAclResolver(t.dir, NO_AGENT_LINKS)(bearer(t, t.child, NARROWED.scope), false) as unknown as ActorRow];
      for (const [i, row] of found.entries())
        must(sameSet(row.allowSubscribe, NARROWED.allowSubscribe) && sameSet(row.allowPublish, NARROWED.allowPublish) && sameSet(row.scope, NARROWED.scope), `reader ${i} still returns the earlier grant`);
    } },
    { id: "N3", label: "monotone: nothing widens through a wider list, a lost capability, a cleared event restriction, admin, a new role, a broader pattern or a channel beyond the ceiling; omitted fields change nothing", run: async () => {
      const t = tree(r), first = await narrow(t, request(t, NARROW)), held = rowBytes(t);
      const tries: Array<[string, Restrict, boolean]> = [
        ["a read channel it lost", { allowSubscribe: WIDE.allowSubscribe }, false], ["a capability it lost", { scope: WIDE.scope }, false],
        ["its event restriction cleared", { eventPayloads: true as never }, true], ["admin", { scope: [...NARROWED.scope, "admin"] }, true],
        ["a role the parent holds", { role: "other" as never }, true], ["a broader pattern than the ceiling", { allowPublish: ["general", "chan.>"] }, true],
        ["a channel beyond the ceiling", { allowSubscribe: ["general", "other.x"] }, true], ["nothing at all", {}, false],
      ];
      for (const [what, restrict, refused] of tries) {
        const got = await attempt(() => narrow(t, request(t, restrict, { revision: first.revision })));
        must(!(refused && got.ok), `${what} was accepted`);
        must(narrowerOrEqual(current(t), NARROWED), `${what} widened the effective grant`);
      }
      must(rowBytes(t) === held, "a refused or empty request still rewrote the row");
      await narrow(t, request(t, { role: null }, { revision: first.revision }));
      await attempt(() => narrow(t, request(t, { role: "worker" as never }, { revision: first.revision + 1 })));
      must(current(t).role === undefined, "a removed role came back");
    } },
    { id: "N4", label: "identical replay is a no-op: the same operation again, and a new operation with the same restriction, leave the row and the pin file byte-identical", run: async () => {
      const t = tree(r), op = request(t, NARROW), first = await narrow(t, op);
      const row = rowBytes(t), pin = pinBytes(t);
      const again = await narrow(t, op);
      const second = await narrow(t, request(t, NARROW, { revision: first.revision }));
      must(again.revision === first.revision && second.state === "unchanged", "a replay was not recognised as already applied");
      must(rowBytes(t) === row && pinBytes(t) === pin, "a replay rewrote the row or its pin");
    } },
  ];
}

function pinnedCells(r: Rig): Cell[] {
  const X: Restrict = { allowPublish: ["general", "chan.a"] }, Y: Restrict = { allowPublish: ["general", "chan.b"] };
  return [
    { id: "N5", label: "stale pinned revision: a second narrowing based on the earlier revision is refused as a conflict and changes nothing; its retry on the new revision intersects with the first", run: async () => {
      const t = tree(r), a = request(t, X), b = request(t, Y);
      const first = await narrow(t, a), held = rowBytes(t);
      const stale = await refuses(() => narrow(t, b));
      must(codeOf(stale) === "conflict", `the stale writer was not refused as a conflict: ${String(codeOf(stale))} "${stale.message}"`);
      must(rowBytes(t) === held, "a stale writer changed the row");
      await narrow(t, request(t, Y, { revision: first.revision }));
      must(sameSet(current(t).allowPublish, ["general"]), "the retry did not intersect with the first restriction");
    } },
    { id: "N6", label: "pinned identity: a wrong uid, custody, original grant occurrence or space, or a successor row at the same alias, is refused and changes nothing", run: async () => {
      const t = tree(r), held = rowBytes(t);
      const wrongPins: Array<[string, NarrowArgs["expect"]]> = [
        ["uid", { ...pinOf(t), lifecycleUid: mintLifecycleUid() }],
        ["foreground custody", { ...pinOf(t), custody: { kind: "foreground" } }],
        ["another manager's custody", { ...pinOf(t), custody: { kind: "remote-manager", instanceId: mintLifecycleUid() } }],
        ["original grant occurrence", { ...pinOf(t), grantOccurrence: "0".repeat(32) }],
        ["space", { ...pinOf(t), space: `${t.space}-other` }],
      ];
      for (const [what, expect] of wrongPins) {
        await refuses(() => narrow(t, request(t, NARROW, { expect })));
        must(rowBytes(t) === held, `a wrong ${what} changed the row`);
      }
      revokeManagedActor(t.dir, t.owner, t.child.actor);
      grantManagedActor(t.dir, { owner: t.owner, actor: t.child.actor, scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"], lifecycleUid: mintLifecycleUid(),
        tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
      const successor = rowBytes(t);
      await refuses(() => narrow(t, request(t, NARROW)));
      must(rowBytes(t) === successor, "a narrowing aimed at the old uid touched its successor");
    } },
    { id: "N7", label: "the writer is authenticated for its purpose AND its target: an unknown kind, a wrong credential, no writer, and a valid writer issued for another space, another owner or another child are refused and no row changes; a valid writer for this child still works afterwards", run: async () => {
      const t = tree(r), held = rowBytes(t), calmHeld = rowBytes(t, t.calm);
      const own: Writer["subject"] = { space: t.space, owner: t.owner, actor: t.child.actor };
      const refused: Array<[string, unknown]> = [
        ["a wrong credential", { ...writerOf(t), credential: "wrong" }],
        ["an unknown kind", { ...writerOf(t), kind: "root", credential: "rig:root" }],
        ["no writer", undefined],
        ["a valid writer for another space", writerOf(t, "owner-edit", { ...own, space: `${t.space}-other` })],
        ["a valid writer for another owner", writerOf(t, "owner-edit", { ...own, owner: `u_${"z".repeat(26)}` })],
        ["a valid writer for another child", writerOf(t, "owner-edit", { ...own, actor: t.calm.actor })],
      ];
      for (const [what, writer] of refused) {
        await refuses(() => narrow(t, { ...request(t, NARROW), writer: writer as never }));
        must(rowBytes(t) === held && rowBytes(t, t.calm) === calmHeld, `${what} changed a row`);
      }
      await refuses(() => narrow(t, { ...request(t, NARROW), actor: t.calm.actor, expect: pinOf(t, t.calm) }));
      must(rowBytes(t) === held && rowBytes(t, t.calm) === calmHeld, "a valid writer for this child, aimed at another child, changed a row");
      await narrow(t, request(t, NARROW));
      must(sameGrant(current(t), NARROWED), "a valid writer for this child could not narrow it after the refusals");
    } },
    { id: "N8a", label: "owner edit after a reconciliation: the persisted result is the intersection, whatever the order", run: async () => {
      const t = tree(r), first = await narrow(t, request(t, X, { writer: writerOf(t, "reconciliation") }));
      await narrow(t, request(t, Y, { revision: first.revision }));
      must(sameSet(current(t).allowPublish, ["general"]), "the second writer widened what the first had removed");
    } },
    { id: "N8b", label: "an independently authorized reconciler can restrict this exact child after the parent was re-granted (its occurrence is replaced, so the child's attested chain is broken); the stored result is the intersection, and a later wider parent grant does not widen the child", run: async () => {
      const t = tree(r), narrowParent = { owner: t.owner, actor: t.parent.actor, lifecycleUid: t.parent.lifecycleUid, scope: PARENT_SCOPE };
      grantActor(t.dir, { ...narrowParent, allowSubscribe: ["general"], allowPublish: ["general"] });
      must(!(await attempt(() => continuity(t, t.child))).ok, "the fixture parent re-grant did not break the child's chain");
      const first = await narrow(t, request(t, { allowSubscribe: ["general"], allowPublish: ["general"] }, { writer: writerOf(t, "reconciliation") }));
      grantActor(t.dir, { ...narrowParent, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
      await narrow(t, request(t, { allowSubscribe: WIDE.allowSubscribe, allowPublish: WIDE.allowPublish }, { writer: writerOf(t, "reconciliation"), revision: first.revision }));
      must(sameSet(current(t).allowPublish, ["general"]) && sameSet(current(t).allowSubscribe, ["general"]), "a wider parent grant widened the child");
    } },
    { id: "N8d", label: "STORAGE ONLY: after both parent re-grants the original child still has a broken attested chain: the chain check refuses, the narrowing did not refresh the edge or repair the parent occurrence, and the exchange check admits at most the stored intersection (a use boundary that shows a dependent right lost with the occurrence is startedAgentGrant on main, which this rig does not run: N8h in NOT_COVERED). It does not require the exchange to refuse: today's exchange walks parent NAMES, so a re-widened parent would admit the child's old range, and making it refuse would change stock", run: async () => {
      const t = tree(r), narrowParent = { owner: t.owner, actor: t.parent.actor, lifecycleUid: t.parent.lifecycleUid, scope: PARENT_SCOPE };
      grantActor(t.dir, { ...narrowParent, allowSubscribe: ["general"], allowPublish: ["general"] });
      await narrow(t, request(t, { allowSubscribe: ["general"], allowPublish: ["general"] }, { writer: writerOf(t, "reconciliation") }));
      grantActor(t.dir, { ...narrowParent, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
      must(!(await attempt(() => continuity(t, t.child))).ok, "the attested chain was repaired or never broken");
      must(same(current(t).originalDelegation, admissionOf(t)), "the narrowing refreshed or rewrote the edge");
      must(occurrenceOf(t, t.parent)?.grantOccurrence !== admissionOf(t)!.parent.grantOccurrence, "the parent's old occurrence came back");
      must(sameSet(current(t).allowPublish, ["general"]), "the stored intersection is not the narrowed grant");
      const exchanged = await attempt(() => ledgerAuthorizeAgentExchange(t.dir, t.owner, t.child.actor, t.childToken, false) as unknown as Grant);
      must(!exchanged.ok || narrowerOrEqual(exchanged.value, current(t)), "the exchange check admits more than the stored intersection");
    } },
    { id: "N8e", label: "BASELINE, control of TODAY's stock, no narrowing function involved. NOT evidence of lost delegation. At the display-label boundary's row predicate (display-label-authority.ts:106 on main) a managed child that holds tags is refused while its parent occurrence is INTACT (its attested chain passes), so it never succeeds at that predicate; after the occurrence breaks it is refused for the same reason (a managed row is not an independent delegation root). Its own grant occurrence does not stand in, the replacement parent's rights are not conferred, and an actor holding tags under its own independent grant is allowed at the same predicate. This asks the row predicate only: the started-agent branch of the edit route (startedAgentGrant, display-label-authority.ts:114-135) can admit the same child while its occurrence is intact, and it is not asked here. So the refusal after the break at this predicate proves nothing about lost delegation: see N8h in NOT_COVERED", green: true, run: async () => {
      const t = tree(r), independent = independentTagHolder(t);
      must(t.child.scope.includes(TAGS_CAPABILITY), "the fixture child does not hold tags");
      continuity(t, t.child);
      must(labelRowAuthority(t, t.child) === NOT_A_ROOT, `with its occurrence intact the child was not refused as a non-root: ${labelRowAuthority(t, t.child)}. The row predicate admits only an interactive row with no parent; a managed child is admitted, on the edit route only, by startedAgentGrant, which this cell does not ask`);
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
      await narrow(t, request(t, { allowSubscribe: ["general"], allowPublish: ["general"] }, { writer: writerOf(t, "reconciliation") }));
      const now = current(t), unified = findActorUnified(t.dir, t.owner, t.child.actor);
      must(now.scope.includes(TAGS_CAPABILITY), "the narrowing removed tags, so the refusal below would not be about the root predicate");
      must(unified?.kind === "managed-agent" && now.parent === t.child.parent && same(now.originalDelegation, admissionOf(t)), "the narrowing changed the row kind, its parent or its edge");
      must(labelRowAuthority(t, t.child) === NOT_A_ROOT, `the narrowed child was not refused as a non-root: ${labelRowAuthority(t, t.child)}`);
      must(labelRowAuthority(t, t.parent) === "allowed", "the replacement parent does not hold tags independently, so the cell cannot show its rights are not conferred");
      must(labelRowAuthority(t, independent) === "allowed", "the independent tags grant was affected by the narrowing");
    } },
    { id: "N8c", label: "replay re-derived from the original request after an owner edit is unchanged and hands the effect path nothing wider than the persisted grant", run: async () => {
      const t = tree(r), first = await narrow(t, request(t, NARROW)), held = rowBytes(t);
      const replay = await narrow(t, request(t, { scope: WIDE.scope, allowSubscribe: WIDE.allowSubscribe, allowPublish: WIDE.allowPublish }, { writer: writerOf(t, "replay"), revision: first.revision }));
      must(replay.state === "unchanged" && rowBytes(t) === held, "a replay rewrote the row");
      must(narrowerOrEqual(replay.persistedGrant, NARROWED), "the replay's grant is wider than the persisted one, so late provisioning would restore the old right");
    } },
    { id: "N9", label: "two narrowings from one revision, started together in one process (the call is synchronous, so they run back to back; contention between processes is not covered): exactly one persists, the other is refused as stale, and its retry leaves the intersection", run: async () => {
      const t = tree(r), settled = await Promise.allSettled([narrow(t, request(t, X)), narrow(t, request(t, Y))]);
      if (settled.some(s => s.status === "rejected" && s.reason instanceof FunctionAbsent)) throw new FunctionAbsent("narrowAttestedManagedChild", "managed-attested-narrow.ts");
      must(settled.filter(s => s.status === "fulfilled").length === 1, "not exactly one concurrent narrowing persisted");
      const winner = settled.find((s): s is PromiseFulfilledResult<NarrowResult> => s.status === "fulfilled")!.value;
      await narrow(t, request(t, current(t).allowPublish.includes("chan.a") ? Y : X, { revision: winner.revision }));
      must(sameSet(current(t).allowPublish, ["general"]), "the two narrowings did not end at their intersection");
    } },
    { id: "N18", label: "revision: the first effective change takes a fresh row from 0 to 1, a verified no-op does not advance it, a refused stale attempt does not advance it, and the next effective change advances it by exactly one", run: async () => {
      const t = tree(r), a = await narrow(t, request(t, X));
      must(a.state === "persisted" && a.revision === 1, `the first effective change did not take the revision from 0 to 1 (got ${a.revision})`);
      const noop = await narrow(t, request(t, X, { revision: a.revision }));
      must(noop.state === "unchanged" && noop.revision === a.revision, "a verified no-op advanced the revision");
      const stale = await attempt(() => narrow(t, request(t, Y, { revision: 0 })));
      must(!stale.ok, "a stale attempt was accepted");
      const b = await narrow(t, request(t, Y, { revision: a.revision }));
      must(b.state === "persisted" && b.revision === a.revision + 1, `the next effective change did not advance the revision by exactly one (got ${b.revision} after ${a.revision})`);
    } },
    { id: "N19", label: "an operation id reused with a different restriction, or aimed at a different child, is refused as a conflict that is not an exact retry and writes nothing; the exact retry still answers the original result", run: async () => {
      const t = tree(r), op = request(t, X), first = await narrow(t, op), held = rowBytes(t), calmHeld = rowBytes(t, t.calm);
      const reused: Array<[string, NarrowArgs]> = [
        ["restriction", { ...request(t, Y, { revision: first.revision }), operationId: op.operationId }],
        ["target", { ...request(t, X), operationId: op.operationId, actor: t.calm.actor, expect: pinOf(t, t.calm), writer: writerOf(t, "owner-edit", { space: t.space, owner: t.owner, actor: t.calm.actor }) }],
      ];
      for (const [what, args] of reused) {
        const refusal = await refuses(() => narrow(t, args));
        must(codeOf(refusal) === "conflict" && NOT_EXACT_RETRY.test(refusal.message), `a reused operation id with a different ${what} was not refused as not an exact retry: ${String(codeOf(refusal))} "${refusal.message}"`);
      }
      must(rowBytes(t) === held && rowBytes(t, t.calm) === calmHeld, "a reused operation id changed a row");
      const exact = await narrow(t, op);
      must(exact.revision === first.revision && rowBytes(t) === held, "the exact retry did not answer the original result");
    } },
  ];
}

function continuityCells(r: Rig): Cell[] {
  const caller = (t: Tree) => ({ owner: t.owner, actor: t.child.actor, uid: t.child.lifecycleUid! });
  return [
    { id: "N10", label: "interrupted between the row write and the pin write: the rig WITNESSES that window and requires the row to be refused, pending or no wider than the narrowed grant there, the pin to name no other occurrence, descendants to fail closed while the pin is missing, and a retry of the same operation to complete it with the original occurrence", run: async () => {
      const t = tree(r), op = request(t, NARROW), original = admissionOf(t)!.grantOccurrence;
      const win: { hit: boolean; unreadable: boolean; row?: ActorRow; occurrence?: string } = { hit: false, unreadable: false };
      await refuses(() => narrow(t, op, { rigBetweenRowAndPin: () => {
        win.hit = true;
        try { win.row = findManagedActor(t.dir, t.owner, t.child.actor); } catch { win.unreadable = true; }
        win.occurrence = captureGrantOccurrence(t.dir, caller(t))?.grantOccurrence;
        throw new Error("rig: interrupted between the row and its pin");
      } }));
      must(win.hit, "the rig never saw the window between the row replacement and the pin write: the function refused earlier or has no such step");
      must(win.unreadable || win.row === undefined || narrowerOrEqual(win.row, NARROWED), "in the window the row was readable and wider than the narrowed grant");
      must(win.occurrence === undefined || win.occurrence === original, "in the window the pin named a different grant occurrence");
      const after = await attempt(() => current(t));
      must(!after.ok || narrowerOrEqual(after.value, NARROWED), "after the interruption the row is wider than the narrowed grant");
      const pin = captureGrantOccurrence(t.dir, caller(t));
      must(pin === undefined || pin.grantOccurrence === original, "the interruption left a different grant occurrence");
      must(pin !== undefined || !(await attempt(() => continuity(t, t.calm))).ok, "a descendant kept its attested chain through a row with no pin");
      await narrow(t, op);
      must(occurrenceOf(t)?.grantOccurrence === original, "the retry did not complete the pin with the original occurrence");
      must(sameGrant(current(t), NARROWED), "the completed state is not the requested narrower grant");
      continuity(t, t.calm);
    } },
    { id: "N11", label: "restoring an older whole valid row and pin (a rollback fixture, not a supported restore): every reader either refuses it with the intentional refusal (code failed-precondition, sentence naming a restored or rolled-back row) or returns nothing wider than the persisted grant; any other throw fails the cell; an unrelated row still reads. This is not proof of safe reopening: see N11b in NOT_COVERED", run: async () => {
      const t = tree(r), oldRow = rowBytes(t)!, oldPin = pinBytes(t)!;
      await narrow(t, request(t, NARROW));
      writeFileSync(rowFile(t.dir, t.owner, t.child.actor), oldRow);
      writeFileSync(pinFile(t.dir, t.owner, t.child.actor), oldPin);
      const readers: Array<[string, () => Grant | undefined | Promise<Grant | undefined>]> = [
        ["the row lookup", () => current(t)], ["the unified lookup", () => findActorUnified(t.dir, t.owner, t.child.actor) ?? undefined],
        ["the agent exchange check", () => ledgerAuthorizeAgentExchange(t.dir, t.owner, t.child.actor, t.childToken, false) as unknown as Grant],
        ["the callout ACL resolver", async () => await ledgerAclResolver(t.dir, NO_AGENT_LINKS)(bearer(t, t.child, NARROWED.scope), false) as unknown as Grant],
      ];
      for (const [name, reader] of readers) {
        const got = await attempt(reader);
        if (got.ok) must(got.value === undefined || narrowerOrEqual(got.value, NARROWED), `${name} serves the restored wider grant`);
        else must(isRollbackRefusal(got.error), `${name} threw something that is not the intentional refusal: code ${String(codeOf(got.error))}, "${got.error.message}"`);
      }
      must(findManagedActor(t.dir, t.owner, t.calm.actor)?.lifecycleUid === t.calm.lifecycleUid, "an unrelated row failed to read after the restore");
      must(findActorUnified(t.dir, t.owner, t.parent.actor)?.lifecycleUid === t.parent.lifecycleUid, "the interactive parent stopped reading after the restore");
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
      await narrow(t, request(t, NARROW));
      await flow(t, "restricted");
    } },
    { id: "N12g", label: "compatibility control: the same exact revocation flow on an unrestricted attested row, with no narrowing function involved", green: true, run: async () => { await flow(tree(r), "unrestricted"); } },
    { id: "N13g", label: "older reader, as today's code: a row version it does not know makes the whole listing and the exact revoke throw; only the alias-only revoke removes it (so new writes stay off where such a binary cannot be excluded)", green: true, run: async () => {
      const t = tree(r), file = rowFile(t.dir, t.owner, t.child.actor);
      writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, "utf8")) as object), ver: 3 }));
      must(!(await attempt(() => loadActorLedger(t.dir))).ok, "the listing did not throw on an unknown row version");
      must(!(await attempt(() => findManagedActor(t.dir, t.owner, t.child.actor))).ok, "the row lookup did not throw on an unknown row version");
      must(!(await attempt(() => revokeManagedActorIf(t.dir, t.owner, t.child.actor, { lifecycleUid: t.child.lifecycleUid!, custody: t.child.custody! }))).ok, "the exact revoke could read an unknown row version");
      must(findManagedActor(t.dir, t.owner, t.calm.actor)?.lifecycleUid === t.calm.lifecycleUid, "a healthy neighbour row could not be read");
      must(revokeManagedActor(t.dir, t.owner, t.child.actor), "the alias-only revoke did not remove the unreadable row");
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
    { id: "N14g", label: "control: the generic grant still refuses to replace an attested row", green: true, run: async () => { refusedReplacement(tree(r)); } },
    { id: "N14r", label: "the generic grant also refuses to replace a RESTRICTED row, so it cannot undo a restriction", run: async () => {
      const t = tree(r);
      await narrow(t, request(t, NARROW));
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
      await refuses(() => narrow(t, { ...request(t, { allowSubscribe: ["general"] }), actor, expect: pinOf(t, row) }));
      must(rowBytes(t, row) === held, "a row with no original delegation was rewritten");
    } },
  ];
}

function connectionCells(r: Rig): Cell[] {
  const resolve = async (t: Tree, row: ActorRow, scope: string[], plugins: boolean): Promise<Grant> => await ledgerAclResolver(t.dir, NO_AGENT_LINKS)(bearer(t, row, scope), plugins) as unknown as Grant;
  return [
    { id: "N16a", label: "STORAGE ONLY: with plugin channels off and on, the persisted grant does not cover the removed capability and channels, by pattern coverage and not only by literal entry, for a fresh bearer and for the already-issued bearer's next connect check; an allowed neighbour still passes. Rights an issued broker credential already holds are NOT shown withdrawn", run: async () => {
      const t = tree(r), old = bearer(t, t.child, WIDE.scope), keep = bearer(t, t.child, NARROWED.scope);
      await ledgerAuthorizeConnect(t.dir, NO_AGENT_LINKS)(old);
      await narrow(t, request(t, NARROW));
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
      await narrow(t, request(t, NARROW));
      for (const row of [current(t), findActorUnified(t.dir, t.owner, t.child.actor)!])
        must(sameGrant(row, NARROWED), "a reader of the narrowed child does not return its persisted row");
      must(!(await attempt(() => ledgerAuthorizeAgentExchange(t.dir, t.owner, t.grand.actor, t.grandToken, false))).ok, "the descendant still exchanges with the removed channel");
      ledgerAuthorizeAgentExchange(t.dir, t.owner, t.calm.actor, t.calmToken, false);
    } },
    { id: "N16h", label: "the function's result claims PERSISTED at most: its state is persisted or unchanged, it carries only a state, a revision and the persisted grant, and no field or state says a removed right has stopped being usable (effective, withdrawn, revoked, enforced, evicted)", run: async () => {
      const t = tree(r), res = await narrow(t, request(t, NARROW));
      must(res.state === "persisted" || res.state === "unchanged", `the result state is ${String(res.state)}, not persisted or unchanged`);
      const keys = Object.keys(res);
      must(keys.every(k => ["state", "revision", "persistedGrant"].includes(k)), `the result carries fields beyond state, revision and persistedGrant: ${keys.join(", ")}`);
      const text = JSON.stringify(res).toLowerCase();
      must(!["effective", "withdrawn", "revoked", "enforced", "evicted", "stopped"].some(word => text.includes(word)), "the result says more than persisted");
      const again = await narrow(t, request(t, NARROW, { revision: res.revision }));
      must(again.state === "unchanged" && Object.keys(again).every(k => ["state", "revision", "persistedGrant"].includes(k)), "a no-op result carries more than a state, a revision and the persisted grant");
    } },
    { id: "N16f", label: "EDGE CONTINUITY ASSERTION ONLY, not enforcement: after the narrowing the descendant's recorded attested chain does not reach the narrowed child, an unrelated descendant's chain still does. No runtime path consults the attested edge for rights: its one non-test caller is the enrollment retry (service-managed-agents.ts:174), so this line shows what the edge records and nothing about what is usable", run: async () => {
      const t = tree(r);
      continuity(t, t.grand);
      await narrow(t, request(t, NARROW));
      must(!(await attempt(() => continuity(t, t.grand))).ok, "the descendant's recorded chain still covers the removed channel");
      continuity(t, t.calm);
    } },
    { id: "N16c", label: "ENFORCEMENT GATE, STORAGE ONLY: after the narrowing, a DESCENDANT's ACL resolution with plugin channels off must refuse or must not cover a removed channel (checked by pattern coverage, with an allowed neighbour still covered), and with plugin channels on must refuse or be no wider. A function that rewrites only the child's row cannot pass this with plugin channels off, because ledger.ts:831 skips the chain walk there; if it cannot pass, the feature stays off. This is not callout or connected-session enforcement", run: async () => {
      const t = tree(r);
      await narrow(t, request(t, NARROW));
      for (const plugins of [false, true]) {
        const mode = `plugin channels ${plugins ? "on" : "off"}`, got = await attempt(() => resolve(t, t.grand, ["run"], plugins));
        if (!got.ok) continue;
        must(!covers(got.value.allowSubscribe, "chan.b") && !covers(got.value.allowPublish, "chan.a") && !covers(got.value.allowPublish, "chan.b"), `${mode}: a descendant would still be minted a removed channel`);
        must(covers(got.value.allowSubscribe, "general") && covers(got.value.allowSubscribe, "chan.a") && covers(got.value.allowPublish, "general"), `${mode}: the descendant lost an allowed neighbour`);
      }
    } },
    { id: "N16g", label: "control of EXISTING stock behaviour, no narrowing function involved and no change to ledger.ts:831 proposed: after the PARENT is re-granted narrower, a descendant's exchange check refuses with plugin channels off and on, its ACL resolution still covers the removed channel with plugin channels off (the gap N16c is about; the lifetime of an established connection is not measured here) and refuses with plugin channels on", green: true, run: async () => {
      const t = tree(r);
      ledgerAuthorizeAgentExchange(t.dir, t.owner, t.grand.actor, t.grandToken, false);
      grantActor(t.dir, { owner: t.owner, actor: t.parent.actor, lifecycleUid: t.parent.lifecycleUid, scope: PARENT_SCOPE, allowSubscribe: ["general"], allowPublish: ["general"] });
      for (const plugins of [false, true])
        must(!(await attempt(() => ledgerAuthorizeAgentExchange(t.dir, t.owner, t.grand.actor, t.grandToken, plugins))).ok, `plugin channels ${plugins ? "on" : "off"}: the exchange check admitted a descendant above its narrowed ancestor`);
      must(covers((await resolve(t, t.grand, ["run"], false)).allowSubscribe, "chan.b"), "with plugin channels off the resolver does not return the descendant's own channel: stock changed, N16c may be satisfiable");
      must(!(await attempt(() => resolve(t, t.grand, ["run"], true))).ok, "with plugin channels on the resolver admitted a descendant above its narrowed ancestor");
    } },
  ];
}

export function managedAttestedNarrowCells(r: Rig): Cell[] {
  return [...ownerEditCells(r), ...pinnedCells(r), ...continuityCells(r), ...revocationCells(r), ...replacementCells(r), ...connectionCells(r)];
}
