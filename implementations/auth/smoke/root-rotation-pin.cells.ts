/**
 * The chat parent pin across a root rotation (P1, P2, P3), with no broker. A head change that only moves
 * `currentCredentialId` leaves a pinned session valid. Any other head change, a row digest change or a
 * list that is no longer contained still denies, each with its own sentence.
 */
import { createHash } from "node:crypto";
import { EpEnvelopeError, mintLifecycleUid, type LifecycleMapping } from "@cotal-ai/core";
import * as pinModule from "../src/chat-parent-pin.js";
import { assertChatListsContained, assertChatParentPinCurrent, buildChatParentPin, chatParentPinDigest } from "../src/chat-parent-pin.js";
import { parseChatParentPin, type ChatParentPin } from "../src/chat-session-row.js";
import { deriveOwnerToken } from "../src/index.js";
import type { ActorRow } from "../src/ledger.js";

type Check = (name: string, cond: boolean, extra?: unknown) => void;
type Lists = { read: string[]; post: string[] };
type Head = { mapping: LifecycleMapping; revision: number };

const OWNER = deriveOwnerToken("s".repeat(32), "better-auth|human-pin");
const UID = mintLifecycleUid();
const ROOT_A = "a".repeat(26);
const ROOT_B = "b".repeat(26);
const ROOT_C = "c".repeat(26);
const LISTS: Lists = { read: ["general"], post: ["general"] };
const ACTIVE_ROOT = { state: "active" } as const;

const HEAD_MOVED = /the parent head/;
const DIGEST = /authority fields changed/;
const CONTAINED = /exceed the parent grant/;

const row = (over: Partial<ActorRow> = {}): ActorRow => ({
  owner: OWNER, actor: "cli", scope: [], allowSubscribe: ["general", "team.>"], allowPublish: ["general"],
  lifecycleUid: UID, grantedAt: "2026-12-16T00:00:00.000Z", ...over,
});

const active = (over: { stamp?: string; processEpoch?: number; lastTakeoverOpId?: string; lifecycleUid?: string } = {}): LifecycleMapping => ({
  state: "active", owner: OWNER, actor: "cli", lifecycleUid: over.lifecycleUid ?? UID,
  managerInstance: "mgr", processEpoch: over.processEpoch ?? 1, currentCredentialId: over.stamp ?? ROOT_A,
  ...(over.lastTakeoverOpId !== undefined ? { lastTakeoverOpId: over.lastTakeoverOpId } : {}),
});

/** True only for a permission denial whose sentence matches `reason`. */
const deniesFor = (reason: RegExp, fn: () => void): boolean => {
  try { fn(); return false; } catch (e) { return e instanceof EpEnvelopeError && e.code === "permission-denied" && reason.test(e.message); }
};
const accepts = (fn: () => void): boolean => {
  try { fn(); return true; } catch { return false; }
};

export function checkChatPinRotation(check: Check): void {
  const pinHead: Head = { mapping: active(), revision: 5 };
  const pin = buildChatParentPin(row(), pinHead);
  const current = (r: ActorRow | undefined, head: Head | undefined, lists: Lists = LISTS) => () => assertChatParentPinCurrent(pin, r, head, lists, false, ACTIVE_ROOT);

  check("P0 control: the head the pin was built from is accepted", accepts(current(row(), pinHead)));

  const rotated: Head = { mapping: active({ stamp: ROOT_B }), revision: 6 };
  check("P1 precondition: the moved head differs from the pinned one only in its stamp and revision",
    rotated.revision !== pinHead.revision && rotated.mapping.currentCredentialId !== pinHead.mapping.currentCredentialId &&
    rotated.mapping.processEpoch === pinHead.mapping.processEpoch && rotated.mapping.managerInstance === pinHead.mapping.managerInstance &&
    rotated.mapping.lifecycleUid === pinHead.mapping.lifecycleUid && rotated.mapping.state === pinHead.mapping.state);
  check("P1 a head change that only moves currentCredentialId leaves the pinned session valid", accepts(current(row(), rotated)));
  check("P1 a second rotation in a row leaves it valid", accepts(current(row(), { mapping: active({ stamp: ROOT_C }), revision: 8 })));

  const takenAfterTakeover: Head = { mapping: active({ processEpoch: 2, lastTakeoverOpId: mintLifecycleUid() }), revision: 7 };
  const latePin = buildChatParentPin(row(), takenAfterTakeover);
  check("P1 a pin taken after a takeover survives a later rotation alone",
    accepts(() => assertChatParentPinCurrent(latePin, row(), { mapping: { ...takenAfterTakeover.mapping, currentCredentialId: ROOT_B }, revision: 8 }, LISTS, false, ACTIVE_ROOT)));

  check("P2 a takeover epoch advance with a new stamp denies",
    deniesFor(HEAD_MOVED, current(row(), { mapping: active({ stamp: ROOT_B, processEpoch: 2, lastTakeoverOpId: mintLifecycleUid() }), revision: 7 })));
  check("P2 a rotation together with an epoch advance denies",
    deniesFor(HEAD_MOVED, current(row(), { mapping: active({ stamp: ROOT_B, processEpoch: 2 }), revision: 6 })));
  const unstamped: LifecycleMapping = { state: "active", owner: OWNER, actor: "cli", lifecycleUid: UID, managerInstance: "mgr", processEpoch: 1 };
  check("P2 a head whose root stamp was cleared denies", deniesFor(HEAD_MOVED, current(row(), { mapping: unstamped, revision: 6 })));
  check("P2 a retiring head denies", deniesFor(HEAD_MOVED, current(row(), {
    mapping: { state: "retiring", op: { opId: mintLifecycleUid(), kind: "retirement" }, owner: OWNER, actor: "cli", lifecycleUid: UID, managerInstance: "mgr", processEpoch: 1, currentCredentialId: ROOT_B },
    revision: 6,
  })));
  check("P2 a head at another incarnation denies",
    deniesFor(HEAD_MOVED, current(row(), { mapping: active({ stamp: ROOT_B, lifecycleUid: mintLifecycleUid() }), revision: 6 })));
  check("P2 a changed parent row digest denies after a rotation", deniesFor(DIGEST, current(row({ allowPublish: ["general", "ops"] }), rotated)));
  check("P2 a list no longer contained denies after a rotation",
    deniesFor(CONTAINED, current(row(), rotated, { read: ["ops"], post: ["general"] })));
  checkHeadDigestCoversEveryField(check);
  checkPinNamesItsRoot(check);
  checkPinDigestAcrossRestamp(check);
  checkStockSpaceControl(check);
  checkPluginRouteContainment(check);
}

/** P4: the plugin-channel flag reaches containment. A parent row that holds `>` carries a plugin route under the
 *  off rule and not under the enabled one, so the flag alone decides each pair. */
function checkPluginRouteContainment(check: Check): void {
  const wide = row({ allowSubscribe: [">"] });
  const lists: Lists = { read: ["ext.acme.ch"], post: ["general"] };
  const head: Head = { mapping: active(), revision: 5 };
  const pin = buildChatParentPin(wide, head);
  check("P4.1 containment under the enabled state denies a plugin route the parent's `>` does not carry", deniesFor(CONTAINED, () => assertChatListsContained(wide, lists, true)));
  check("P4.2 near miss, the same lists under the off state are contained", accepts(() => assertChatListsContained(wide, lists, false)));
  check("P4.3 the pin check with the enabled state ends a session whose route the parent does not carry, and keeps it under the off state",
    deniesFor(CONTAINED, () => assertChatParentPinCurrent(pin, wide, head, lists, true, ACTIVE_ROOT)) && accepts(() => assertChatParentPinCurrent(pin, wide, head, lists, false, ACTIVE_ROOT)));
}

const MAIN_UID = "a".repeat(26);
const MAIN_ROW_DIGEST = "f".repeat(64);
/** sha256 of {"actor":"cli","headRevision":5,"lifecycleUid":"aaaaaaaaaaaaaaaaaaaaaaaaaa","rowDigest":"ffff...ffff"}, the bytes main's
 *  chatParentPinDigest hashes for this pin (main: sha256 over the canonical JSON of the four-key pin), computed outside this repo. */
const MAIN_PIN_DIGEST = "da3894a82c9037063813a1070ec3a22334cfe80c3c698ff58a4896e38e827b7a";

/** L7 control: a stock space has no policy, so it never rotates, and a four-key pin written by main keeps verifying
 *  with the digest main computes. A four-key pin that meets a rotation is B1's cell (fails closed, the client re-exchanges). */
function checkStockSpaceControl(check: Check): void {
  // Keys in sorted order, so JSON.stringify is the canonical JSON main hashes.
  const mainPin: ChatParentPin = { actor: "cli", headRevision: 5, lifecycleUid: MAIN_UID, rowDigest: MAIN_ROW_DIGEST };
  const parsed = accepts(() => void parseChatParentPin(mainPin, "parentPin"));
  const mainDigest = createHash("sha256").update(JSON.stringify(mainPin), "utf8").digest("hex");
  check("L7 a main four-key pin parses", parsed);
  check("L7 its digest is byte-identical to main's", chatParentPinDigest(mainPin) === MAIN_PIN_DIGEST && mainDigest === MAIN_PIN_DIGEST, { digest: chatParentPinDigest(mainPin), main: mainDigest });
  const mapping = active({ lifecycleUid: MAIN_UID });
  const parentRow = row({ lifecycleUid: MAIN_UID });
  const stockPin = { ...mainPin, rowDigest: buildChatParentPin(parentRow, { mapping, revision: 5 }).rowDigest };
  check("L7 the pin verifies against the unmoved head of a stock space", accepts(() => assertChatParentPinCurrent(stockPin, parentRow, { mapping, revision: 5 }, LISTS)));
  check("L7 near miss, the same pin against a moved head fails closed", deniesFor(HEAD_MOVED, () => assertChatParentPinCurrent(stockPin, parentRow, { mapping: active({ lifecycleUid: MAIN_UID, stamp: ROOT_B }), revision: 6 }, LISTS, false, ACTIVE_ROOT)));
}

type HeadFields = { owner: string; actor: string; lifecycleUid: string; managerInstance: string; processEpoch: number; lastTakeoverOpId: string };

/** P3: `headDigest` covers every head field but `currentCredentialId`. Per field the same moved head
 *  (revision 6, restamped) is read twice: with that field changed it denies, with the field as pinned
 *  it is kept, so the field is the only condition that differs inside a pair. */
function checkHeadDigestCoversEveryField(check: Check): void {
  const fields: HeadFields = { owner: OWNER, actor: "cli", lifecycleUid: UID, managerInstance: "mgr", processEpoch: 2, lastTakeoverOpId: mintLifecycleUid() };
  const headOf = (f: HeadFields, stamp: string, state: "active" | "retired" = "active"): LifecycleMapping => ({ state, ...f, currentCredentialId: stamp });
  const pin = buildChatParentPin(row(), { mapping: headOf(fields, ROOT_A), revision: 5 });
  const verdict = (mapping: LifecycleMapping) => (): void => assertChatParentPinCurrent(pin, row(), { mapping, revision: 6 }, LISTS, false, ACTIVE_ROOT);
  const kept = verdict(headOf(fields, ROOT_B));
  const MOVED = /the parent head revision is 6, pinned 5/;

  check("P3 precondition: the pin carries a headDigest", pin.headDigest !== undefined);
  const changed: Array<[string, RegExp, LifecycleMapping]> = [
    ["owner", MOVED, headOf({ ...fields, owner: deriveOwnerToken("s".repeat(32), "better-auth|human-other") }, ROOT_B)],
    ["actor", MOVED, headOf({ ...fields, actor: "cli2" }, ROOT_B)],
    ["lifecycleUid", /names another incarnation/, headOf({ ...fields, lifecycleUid: mintLifecycleUid() }, ROOT_B)],
    ["managerInstance", MOVED, headOf({ ...fields, managerInstance: "mgr2" }, ROOT_B)],
    ["processEpoch", MOVED, headOf({ ...fields, processEpoch: 3 }, ROOT_B)],
    ["lastTakeoverOpId", MOVED, headOf({ ...fields, lastTakeoverOpId: mintLifecycleUid() }, ROOT_B)],
    ["state retired", /the parent head is retired/, headOf(fields, ROOT_B, "retired")],
    ["state retiring with its required op", /the parent head is retiring/, {
      state: "retiring", op: { opId: mintLifecycleUid(), kind: "retirement" }, ...fields, currentCredentialId: ROOT_B,
    }],
  ];
  for (const [field, reason, mapping] of changed) {
    check(`P3 ${field} changed alone, with a new stamp, ends the session`, deniesFor(reason, verdict(mapping)));
    check(`P3 near miss, ${field} as pinned and only the stamp changed, keeps the session`, accepts(kept));
  }
}

const rootOf = (p: object): unknown => ("rootCredentialId" in p ? p.rootCredentialId : undefined);

/** B1: a moved head is a restamp only while the root row the pin names is still active, and only for a pin
 *  that names one. The pinned row's ledger state is what a narrowing rotation (superseded row revoked) and
 *  a pure widening (row kept active) differ in. */
function checkPinNamesItsRoot(check: Check): void {
  const pinHead: Head = { mapping: active(), revision: 5 };
  const pin = buildChatParentPin(row(), pinHead);
  const rotated: Head = { mapping: active({ stamp: ROOT_B }), revision: 6 };
  const five = { actor: pin.actor, lifecycleUid: pin.lifecycleUid, headRevision: pin.headRevision, rowDigest: pin.rowDigest, ...(pin.headDigest !== undefined ? { headDigest: pin.headDigest } : {}) };
  const four = { actor: pin.actor, lifecycleUid: pin.lifecycleUid, headRevision: pin.headRevision, rowDigest: pin.rowDigest };
  // The check takes the pinned root row's state as its sixth argument; it is passed by name so a build without it
  // fails each cell on its own line.
  const verdict = (p: typeof pin, head: Head, root: { state: "active" | "revoked" } | undefined) => (): void => {
    const fn: unknown = pinModule.assertChatParentPinCurrent;
    if (typeof fn !== "function") throw new Error("chat-parent-pin.ts does not export assertChatParentPinCurrent");
    Reflect.apply(fn, undefined, [p, row(), head, LISTS, false, root]);
  };

  check("B1 precondition: the pin names the parent's root and the legacy pins carry fewer keys",
    rootOf(pin) === ROOT_A && Object.keys(five).length === 5 && Object.keys(four).length === 4);
  check("B1 a narrowing rotation (the pinned root row revoked) ends the session", deniesFor(HEAD_MOVED, verdict(pin, rotated, { state: "revoked" })));
  check("B1 near miss, a widening rotation (the pinned root row still active) keeps the session", accepts(verdict(pin, rotated, { state: "active" })));
  check("B1 a pinned root row that cannot be read ends the session", deniesFor(HEAD_MOVED, verdict(pin, rotated, undefined)));
  check("B1 near miss, a head that did not move needs no root row", accepts(verdict(pin, pinHead, { state: "revoked" })));
  check("B1 the current 5-key pin (headDigest, no root id) can never restamp-only", deniesFor(HEAD_MOVED, verdict(five, rotated, { state: "active" })));
  check("B1 the legacy 4-key pin can never restamp-only", deniesFor(HEAD_MOVED, verdict(four, rotated, { state: "active" })));
  check("B1 near miss, the 5-key pin on an unmoved head is kept", accepts(verdict(five, pinHead, { state: "active" })));
  check("B1 main's closed 4-key pin parser refuses the new pin: it has other than four keys", Object.keys(pin).length !== 4);
}

/** S1: a same-holder retry compares the pin digest, so the digest must not move with a restamp. */
function checkPinDigestAcrossRestamp(check: Check): void {
  const pin = buildChatParentPin(row(), { mapping: active(), revision: 5 });
  const restamped = buildChatParentPin(row(), { mapping: active({ stamp: ROOT_B }), revision: 6 });
  const four = { actor: pin.actor, lifecycleUid: pin.lifecycleUid, headRevision: 5, rowDigest: pin.rowDigest };
  check("S1 precondition: the two pins differ in revision and root id", pin.headRevision !== restamped.headRevision && rootOf(pin) !== rootOf(restamped));
  check("S1 a pin taken after a restamp has the same digest", chatParentPinDigest(pin) === chatParentPinDigest(restamped));
  check("S1 precondition: a pin that names its root has another digest than the legacy form without it", "rootCredentialId" in pin && chatParentPinDigest(four) !== chatParentPinDigest(pin));
  check("S1 near miss, a pin with another row digest has another digest", chatParentPinDigest(pin) !== chatParentPinDigest({ ...pin, rowDigest: "f".repeat(64) }));
  check("S1 near miss, a pin with another head digest has another digest", chatParentPinDigest(pin) !== chatParentPinDigest({ ...pin, headDigest: "f".repeat(64) }));
  check("S1 near miss, a pin of another incarnation has another digest", chatParentPinDigest(pin) !== chatParentPinDigest({ ...pin, lifecycleUid: mintLifecycleUid() }));
  check("S1 a legacy 4-key pin still digests with its revision", chatParentPinDigest(four) !== chatParentPinDigest({ ...four, headRevision: 6 }));
}
