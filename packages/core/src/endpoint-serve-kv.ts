/**
 * The §13.1 endpoint-serve CREDENTIAL LIFECYCLE over a plain KV — the shared core home for the
 * endpoint credential family (`epgate.<endpoint>.<instanceId>` + `epcred.<endpoint>.<instanceId>.
 * <credentialId>`) so BOTH the auth session ledger and the manager's endpoint-serve wiring drive
 * ONE implementation (the manager cannot import implementations/auth, AGENTS.md one-way deps, so
 * the KV binding lives in core — the same guarded-core lift as `lifecycle-saga.ts`).
 *
 * This module is the raw-KV credential-ledger primitives + the endpoint-serve mint fence + the
 * production issuance barrier. It carries NO auth-store branding: a caller supplies the bound KV +
 * space (the auth session ledger unwraps its `SessionAuthStore`; the manager binds its own auth
 * bucket). The KEY GRAMMAR + row parsers stay in `lifecycle-state.ts`; this module is the CAS
 * operations over them.
 */
import { liveKvEntries, walkKvLatest } from "./kv-scan.js";
import { contractDigest } from "./canonical.js";
import { parseServiceRegistrationIdentity, serviceGateApprovalLive } from "./service-gate.js";
import type { KV } from "@nats-io/kv";
import { EpEnvelopeError } from "./endpoint-envelope.js";
import { isCasLoss as isRawCasLoss } from "./endpoint-records.js";
import { assertLifecycleToken } from "./endpoint-subjects.js";
import { epgateKey, epcredFamilyPrefix, epcredRowKey, eprepairKey, parseEndpointGate, parseLedgerRow, parseEndpointRepairCursor, type CredentialLedgerRow, type EndpointGateRow, type GateOpExecutor, type EndpointRepairCursor } from "./lifecycle-state.js";
import type { EpGateState, EpIssuanceGate, EpServeLedgerRow } from "./endpoint-service.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Create a credential-ledger row CREATE-ONLY, idempotent iff BYTE-IDENTICAL: staging a key that
 *  already exists succeeds only when the stored bytes match (a retry of the SAME issuance), and
 *  CONFLICTs when they differ (a staged name never silently re-binds the row revocation/audit
 *  relies on). A create loss whose cause is not a CAS conflict fails the mint CLOSED. */
export async function createRowByteIdempotent(kv: KV, key: string, value: unknown): Promise<void> {
  const bytes = JSON.stringify(value);
  try {
    // KV.create can recreate a tombstone. A staged identity must have no prior history.
    await kv.put(key, enc.encode(bytes), { previousSeq: 0 });
  } catch (e) {
    if (!isRawCasLoss(e))
      throw new EpEnvelopeError("unavailable", `creating the row ${key} is ambiguous; the mint fails closed (SPEC 13.1): ${(e as Error)?.message ?? String(e)}`);
    const existing = await kv.get(key);
    if (!existing || existing.operation !== "PUT" || dec.decode(existing.value) !== bytes)
      throw new EpEnvelopeError("conflict", `the row ${key} exists with FOREIGN content; a staged name never silently re-binds (SPEC 13.1)`);
  }
}

/** CAS a credential-ledger row `active` -> `revoked` at its observed revision (retrying on a CAS
 *  loss). Idempotent on an already-revoked row; FAILS LOUD on an absent/DEL row — a vanished
 *  never-delete ledger row is corruption, never a "never staged" idempotence case. */
export async function markLedgerRowRevoked(kv: KV, key: string): Promise<"revoked" | "already-revoked"> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const entry = await kv.get(key);
    if (!entry)
      throw new EpEnvelopeError("failed-precondition", `no credential-ledger row exists at ${key}; a revocation mark needs its row (SPEC 13.1)`);
    if (entry.operation !== "PUT")
      throw new EpEnvelopeError("failed-precondition", `the credential-ledger row ${key} carries a ${entry.operation} marker; ledger rows are never deleted (corruption, not absence, SPEC 13.12)`);
    const row: CredentialLedgerRow = parseLedgerRow(entry.value, key);
    if (row.state === "revoked") return "already-revoked";
    try {
      await kv.update(key, enc.encode(JSON.stringify({ ...row, state: "revoked" })), entry.revision);
      return "revoked";
    } catch (e) {
      if (isRawCasLoss(e)) continue;
      throw new EpEnvelopeError("unavailable", `revoking the row ${key} is ambiguous; the barrier retries (SPEC 13.1): ${(e as Error)?.message ?? String(e)}`);
    }
  }
  throw new EpEnvelopeError("unavailable", `revoking the row ${key} kept losing its pin; retry the barrier (SPEC 13.1)`);
}

/** Record, on a ledger row written before keys were recorded, the user key and issue time of its credential, once the
 *  broker has confirmed that key revoked (SPEC 13.1). Later takeovers then see a keyed row whose key is already
 *  revoked, rather than an unkeyed row nothing binds any more. Revision-pinned and idempotent: a row already carrying
 *  this key is left as it is; a row carrying another key refuses (corruption); the row's state is never changed. */
export async function recordLedgerRowKey(kv: KV, key: string, credentialKey: string, iat: number): Promise<"recorded" | "already-recorded"> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const entry = await kv.get(key);
    if (!entry)
      throw new EpEnvelopeError("failed-precondition", `no credential-ledger row exists at ${key}; a key record needs its row (SPEC 13.1)`);
    if (entry.operation !== "PUT")
      throw new EpEnvelopeError("failed-precondition", `the credential-ledger row ${key} carries a ${entry.operation} marker; ledger rows are never deleted (corruption, not absence, SPEC 13.12)`);
    const row: CredentialLedgerRow = parseLedgerRow(entry.value, key);
    if (row.credentialKey === credentialKey) return "already-recorded";
    if (row.credentialKey !== undefined)
      throw new EpEnvelopeError("internal", `the credential-ledger row ${key} already records another key; refusing to overwrite it (SPEC 13.1)`);
    const next = { ...row, credentialKey, iat };
    parseLedgerRow(enc.encode(JSON.stringify(next)), key);
    try {
      await kv.update(key, enc.encode(JSON.stringify(next)), entry.revision);
      return "recorded";
    } catch (e) {
      if (isRawCasLoss(e)) continue;
      throw new EpEnvelopeError("unavailable", `recording the key on the row ${key} is ambiguous; the barrier retries (SPEC 13.1): ${(e as Error)?.message ?? String(e)}`);
    }
  }
  throw new EpEnvelopeError("unavailable", `recording the key on the row ${key} kept losing its pin; retry the barrier (SPEC 13.1)`);
}

/** Read and parse the endpoint gate at `key`: `null` when absent, and a DEL marker THROWS. The one
 *  read of an `epgate` row in this module, so the mint fence, the registration barrier and the
 *  generation reader cannot refuse or parse the key two ways. */
async function readEndpointGate(kv: KV, key: string): Promise<{ row: EndpointGateRow; revision: number } | null> {
  const entry = await kv.get(key);
  if (!entry) return null;
  if (entry.operation !== "PUT")
    throw new EpEnvelopeError("failed-precondition", `the endpoint gate ${key} carries a ${entry.operation} marker; a gate is never deleted (corruption, not absence, SPEC 13.12)`);
  return { row: parseEndpointGate(entry.value, key), revision: entry.revision };
}

/** The endpoint gate as the `EpGateState` both {@link EpIssuanceGate.observe} and
 *  {@link import("./endpoint-service.js").EpIssuanceBarrier.observe} return. It carries every row
 *  field, so a field added to the gate row reaches both. `space` is carried for the core's
 *  space-bond defense (the KV IS the space bucket). */
async function endpointGateState(kv: KV, space: string, endpoint: string, instanceId: string): Promise<EpGateState | null> {
  const cur = await readEndpointGate(kv, epgateKey(endpoint, instanceId));
  return cur === null ? null : { space, endpoint, lifecycleUid: instanceId, ...cur.row, revision: cur.revision };
}

/** Read ONE instance's issuance-gate generation over a bound auth KV. A READ, never a freeze.
 *
 *  This is the observation seam {@link registerServiceInstance}'s `observeHolderGeneration` and
 *  {@link deregisterServiceInstance}'s `observeGeneration` both want, shipped once so a caller does
 *  not hand-roll a parse of an authority row. It is a plain reader and grants nothing: the caller's
 *  own credential decides whether the row is readable, and an unreadable one THROWS, which both
 *  seams classify as a refusal.
 *
 *  Its argument is an instanceId rather than a bound pair because the caller reading a FOREIGN
 *  holder's gate knows that id only from the governance slot it just read. Absence throws for the
 *  same reason a DEL marker does: a registration behind a gate that does not exist is not a state
 *  this may reason about, so it fails closed rather than answering a number. */
export async function readEndpointGateGeneration(
  kv: KV,
  args: { endpoint: string; instanceId: string },
): Promise<number> {
  const { endpoint } = args;
  const instanceId = assertLifecycleToken(args.instanceId, "instanceId");
  const key = epgateKey(endpoint, instanceId);
  const cur = await readEndpointGate(kv, key);
  if (cur === null)
    throw new EpEnvelopeError("failed-precondition", `no endpoint gate at ${key}; an instance's generation is read from its gate, and an absent gate is not a generation (SPEC 13.1)`);
  return cur.row.generation;
}

/** The §13.1 endpoint-serve MINT FENCE over a bound KV — the `EpIssuanceGate` core's serve mint
 *  (`mintCreds`, profile `endpoint-serve`) fences its release on: it stages the per-JWT `epcred.
 *  <endpoint>.<instanceId>.<credentialId>` row, then a revision-pinned identical-bytes TOUCH of the
 *  `epgate.<endpoint>.<instanceId>` key (a barrier that moved the gate since observation makes the
 *  mint LOSE). Lifted from the auth session ledger so both the auth session redemption
 *  and the manager's endpoint-serve wiring drive ONE fence; the auth `kvServeIssuanceGate` wraps
 *  this by unwrapping its branded `SessionAuthStore` to `(kv, space)`. `space` is carried on the
 *  observed gate for the core mint's space-bond defense (the KV IS the space bucket). */
export function serveIssuanceGateKv(kv: KV, space: string, args: { endpoint: string; instanceId: string }): EpIssuanceGate {
  const { endpoint } = args;
  const instanceId = assertLifecycleToken(args.instanceId, "instanceId");
  const key = epgateKey(endpoint, instanceId);
  return {
    // No gate => null, and the core mint refuses a null observe (fails closed). The state carries
    // the registered serving principal, so the core mint fence binds the minted owner.actor to it
    // (§13.1: a sibling actor cannot win the gate).
    observe: () => endpointGateState(kv, space, endpoint, instanceId),
    stage: async (row: EpServeLedgerRow) => {
      // The staged row must BE this gate's instance — a foreign endpoint/instance row through this
      // adapter is a caller bug, never silently redirected into another family.
      if (row.endpoint !== endpoint || row.lifecycleUid !== instanceId)
        throw new EpEnvelopeError("failed-precondition", `the staged serve row names ${row.endpoint}/${row.lifecycleUid} but this gate serves ${endpoint}/${instanceId}; a row never crosses families (SPEC 13.1)`);
      if (typeof row.exp !== "number")
        throw new EpEnvelopeError("failed-precondition", `the staged serve row for ${endpoint}/${instanceId} carries no expiry; the normative ledger row requires one (SPEC 13.1)`);
      const current = await readEndpointGate(kv, key);
      if (current?.row.serviceAuthority && (current.row.state !== "open"
        || !current.row.serviceAuthority.activationIssued
        || !serviceGateApprovalLive(current.row.serviceAuthority, Math.floor(Date.now() / 1000))))
        throw new EpEnvelopeError("expired", "service approval does not permit staging issuance evidence");
      if ((current?.row.authorityFamily === "service") !== (row.serviceConnection !== undefined))
        throw new EpEnvelopeError("failed-precondition", "service connection evidence must match its native authority family");
      const ledgerRow: CredentialLedgerRow = {
        credentialId: row.credentialId, holderPrincipal: row.holderPrincipal,
        lifecycleUid: instanceId, endpoint, sourceChain: [...row.sourceChain], state: "active", exp: row.exp,
        ...(row.serviceConnection ? { serviceConnection: row.serviceConnection } : {}),
        ...(row.iat !== undefined ? { credentialKey: row.credentialKey, iat: row.iat } : {}),
      };
      const rowKey = epcredRowKey(endpoint, instanceId, row.credentialId);
      // Round-trip the writer's own bytes through the consuming parser BEFORE the create: a row
      // this trusted path would itself refuse to read never lands durably.
      parseLedgerRow(enc.encode(JSON.stringify(ledgerRow)), rowKey);
      await createRowByteIdempotent(kv, rowKey, ledgerRow);
    },
    verifyServiceIssuance: async (row, observed) => {
      const rowKey = epcredRowKey(endpoint, instanceId, row.credentialId), entry = await kv.get(rowKey);
      if (!entry || entry.operation !== "PUT") throw new EpEnvelopeError("unavailable", "native service issuance evidence is missing");
      const stored = parseLedgerRow(entry.value, rowKey);
      if (!row.serviceConnection || stored.state !== "active" || stored.holderPrincipal !== row.holderPrincipal
        || stored.exp !== row.exp || row.credentialKey !== row.serviceConnection.userNkey
        || contractDigest(stored.sourceChain) !== contractDigest(row.sourceChain)
        || !stored.serviceConnection || contractDigest(stored.serviceConnection) !== contractDigest(row.serviceConnection))
        throw new EpEnvelopeError("permission-denied", "native service issuance evidence does not match this connection");
      const current = await endpointGateState(kv, space, endpoint, instanceId);
      if (!current || current.authorityFamily !== "service" || current.state !== "open")
        throw new EpEnvelopeError("permission-denied", "native service issuance gate is no longer open");
      const { revision: beforeRevision, ...before } = observed, { revision: afterRevision, ...after } = current;
      if (contractDigest(before) !== contractDigest(after))
        throw new EpEnvelopeError("permission-denied", "native service issuance authority changed after its gate CAS");
    },
    commit: async (expectedRevision: number) => {
      const entry = await kv.get(key);
      if (!entry || entry.operation !== "PUT" || entry.revision !== expectedRevision) return false;
      const current = parseEndpointGate(entry.value, key);
      if (current.state !== "open") return false;
      if (current.serviceAuthority && (!current.serviceAuthority.activationIssued
        || !serviceGateApprovalLive(current.serviceAuthority, Math.floor(Date.now() / 1000)))) return false;
      try {
        await kv.update(key, entry.value, expectedRevision);
        return true;
      } catch (e) {
        if (isRawCasLoss(e)) return false; // a barrier froze/reopened since observation; the mint loses
        throw new EpEnvelopeError("unavailable", `the serve-issuance gate touch for ${key} is ambiguous; the mint fails closed (SPEC 13.1): ${(e as Error)?.message ?? String(e)}`);
      }
    },
    revoke: async (row: EpServeLedgerRow) => {
      // `revoke` runs ONLY after a successful `stage` (finalizeServeIssuance's non-win cleanup), so
      // the row MUST exist. markLedgerRowRevoked is idempotent on an already-revoked row and FAILS
      // LOUD on an absent/DEL row (corruption, never a "never staged" idempotence case).
      await markLedgerRowRevoked(kv, epcredRowKey(endpoint, instanceId, row.credentialId));
    },
  };
}

/** Stage a SIBLING credential into an instance's §13.1 family under the SAME open-and-commit fence
 *  {@link import("./endpoint-service.js").finalizeServeIssuance} runs for the serve credential
 *  itself. A "sibling" is any credential minted beside the serve cred against the same
 *  `epgate.<endpoint>.<instanceId>` and staged into the same `epcred.<endpoint>.<instanceId>`
 *  family (the manager's goal-writer and its §13.6 session credentials): the family IS the
 *  takeover/retirement barrier's revocation unit, so a sibling that joins it without the fence is a
 *  credential the barrier can never revoke.
 *
 *  THE PASSED-IN OBSERVATION IS THE AUTHORITY AND IS NEVER REPLACED BY A RE-READ. A sibling's grant
 *  is built FROM the observed coordinates (the serving epoch above all), so what this commit must
 *  fence is the gate the credential was MINTED against. Fencing whatever the gate says NOW would be
 *  the hole: the dangerous case is not a frozen gate but a COMPLETED takeover — freeze →
 *  revoke/evict → reopen leaves the gate `open` again at a NEW generation, so a mint that re-pinned
 *  to the successor would win its CAS and release a JWT minted against the PREDECESSOR's coordinates
 *  into the family the barrier has just finished reconciling. This function re-reads the gate ONLY
 *  to CLASSIFY a lost CAS, and every field of that re-read is compared against the ORIGINAL
 *  observation: a successor coordinate can therefore never be adopted, it can only be refused.
 *
 *  Order, identical to the serve mint: require `open` -> stage the row -> revision-pinned commit ->
 *  release ONLY on the win. A frozen gate refuses before anything is written; a gate that MOVED
 *  between the caller's observe and this commit loses the CAS, and the staged row is revoked so no
 *  active row is left in a family the barrier already enumerated. A revoke failure is surfaced, not
 *  swallowed — the reconciliation debt must be visible. The caller releases the credential only if
 *  this resolves. */
export async function commitSiblingIssuance(
  gate: import("./endpoint-service.js").EpIssuanceGate,
  observed: import("./endpoint-service.js").EpGateState,
  row: EpServeLedgerRow,
): Promise<void> {
  const at = `${observed.endpoint}/${observed.lifecycleUid}`;
  if (observed.authorityFamily === "service")
    throw new EpEnvelopeError("failed-precondition", "standalone service authority does not support sibling credential duties");
  if (observed.state !== "open")
    throw new EpEnvelopeError("expired", `the issuance gate for "${at}" is ${observed.state}; a sibling credential never mints against a closed gate (SPEC 13.1)`);
  await gate.stage(row);
  const revokeStaged = async (): Promise<string | undefined> => {
    try { await gate.revoke(row); return undefined; }
    catch (err) { return (err as Error)?.message ?? String(err); }
  };
  // A LOST CAS HAS EXACTLY TWO CAUSES, and conflating them breaks one thing or the other. Four
  // PRODUCTION writers touch `epgate.<endpoint>.<instanceId>`: the create-only provision, a
  // barrier's FREEZE (state leaves `open`), a barrier's REOPEN (token-pinned, and it writes the
  // successor coordinate — every caller of it advances `generation`, the abort path included), and
  // this very commit, which writes the gate's own bytes back UNCHANGED. So a revision that moved
  // while the gate is still `open` and every other field is identical can ONLY be another sibling
  // mint's touch.
  //
  // The enumeration is REPO-WIDE, not this file: there is a fifth writer, `writeEndpointGate`
  // (implementations/auth/src/session-ledger.ts), an UNPINNED `put` that is the D14 registration
  // stand-in for provisioning and smokes and is deliberately not re-exported from that package's
  // index. It is outside the production set today, and this classification depends on it staying
  // there — promoting it to a production path without joining this enumeration would let an
  // arbitrary gate rewrite look like benign contention.
  //
  // That case is benign contention and must NOT refuse: every per-session credential serializes on
  // this one key, so a concurrent establish burst would otherwise fail live sessions for no security
  // reason. A barrier, by contrast, always shows up as a DIFFERENCE — a non-`open` state, or an
  // advanced coordinate — and must always refuse.
  //
  // The re-read classifies the loss; it never becomes the new authority. `withoutRevision` renders
  // EVERY field of a gate but its revision, so the comparison is against the whole ORIGINAL
  // observation rather than a hand-picked subset — a field added to the gate row later is covered by
  // construction. Retries are BOUNDED: contention is bounded by the number of mints racing on one
  // instance, and the attempt count dominates the manager's default live-session ceiling (64), which
  // is what bounds a real establish burst. Exhausting them is `unavailable` — loud, never a silent
  // release, and never an unbounded spin.
  const withoutRevision = (g: import("./endpoint-service.js").EpGateState): string =>
    JSON.stringify(Object.entries(g).filter(([k]) => k !== "revision").sort(([a], [b]) => (a < b ? -1 : 1)));
  const pinnedTo = withoutRevision(observed);
  const refuse = async (message: string, code: "expired" | "unavailable"): Promise<never> => {
    const revokeFailed = await revokeStaged();
    throw new EpEnvelopeError(code, `${message}${revokeFailed ? `; ALSO the staged-row revoke failed and the row needs barrier reconciliation: ${revokeFailed}` : ""}`);
  };
  let pin = observed.revision;
  for (let attempt = 0; attempt < 64; attempt++) {
    let won: boolean;
    try {
      won = await gate.commit(pin);
    } catch (err) {
      return refuse(`the issuance-gate CAS failed; refusing to release a sibling credential for "${at}" (SPEC 13.1): ${(err as Error)?.message ?? String(err)}`, "unavailable");
    }
    if (won) return;
    const now = await gate.observe();
    if (now === null)
      return refuse(`the issuance gate for "${at}" vanished during a sibling mint; this mint released nothing (SPEC 13.1)`, "expired");
    if (withoutRevision(now) !== pinnedTo)
      return refuse(`the issuance gate advanced during a sibling mint (a takeover, re-registration, or name transfer won the serialization on "${at}"); this mint released nothing (SPEC 13.1)`, "expired");
    pin = now.revision; // a concurrent sibling mint's identical-bytes touch; re-pin and retry
  }
  return refuse(`the issuance gate for "${at}" stayed contended across every retry; this mint released nothing (SPEC 13.1)`, "unavailable");
}

export async function loadEndpointRepairCursor(
  kv: KV,
  endpoint: string,
  instanceId: string,
): Promise<{ cursor: EndpointRepairCursor; revision: number } | null> {
  const key = eprepairKey(endpoint, instanceId);
  const entry = await kv.get(key);
  if (!entry || entry.operation !== "PUT") return null;
  return { cursor: parseEndpointRepairCursor(entry.value, key), revision: entry.revision };
}

/** The repair cursor's CAS was lost: another writer created or moved the cursor since this repair read it. */
export class RepairCursorConflict extends EpEnvelopeError {
  constructor(message: string) {
    super("conflict", message);
  }
}

/** Create-or-CAS the repair cursor. `expectedRevision` null means create-only (or identical retry).
 *  A CAS loss is loud: the caller leaves the gate frozen rather than skipping on uncommitted progress. */
export async function saveEndpointRepairCursor(
  kv: KV,
  endpoint: string,
  instanceId: string,
  cursor: EndpointRepairCursor,
  expectedRevision: number | null,
): Promise<number> {
  const key = eprepairKey(endpoint, instanceId);
  parseEndpointRepairCursor(enc.encode(JSON.stringify(cursor)), key);
  const bytes = enc.encode(JSON.stringify(cursor));
  if (expectedRevision === null) {
    try {
      return await kv.create(key, bytes);
    } catch (e) {
      if (!isRawCasLoss(e))
        throw new EpEnvelopeError("unavailable", `creating the repair cursor ${key} is ambiguous; the repair stays frozen (SPEC 13.1): ${(e as Error)?.message ?? String(e)}`);
      const existing = await kv.get(key);
      if (!existing || existing.operation !== "PUT" || dec.decode(existing.value) !== JSON.stringify(cursor))
        throw new RepairCursorConflict(`the repair cursor ${key} exists with FOREIGN content; refusing to reuse another repair's progress`);
      return existing.revision;
    }
  }
  try {
    return await kv.update(key, bytes, expectedRevision);
  } catch (e) {
    if (isRawCasLoss(e))
      throw new RepairCursorConflict(`the repair cursor ${key} lost its CAS; re-observe before skipping any holder`);
    throw new EpEnvelopeError("unavailable", `writing the repair cursor ${key} is ambiguous; the repair stays frozen (SPEC 13.1): ${(e as Error)?.message ?? String(e)}`);
  }
}

/** Revision-pinned cleanup after the gate has reopened. A cleanup failure is safe to retain: every
 *  future repair rebinds the cursor to its own gate revision before it may skip a holder. */
export async function deleteEndpointRepairCursor(
  kv: KV,
  endpoint: string,
  instanceId: string,
  expectedRevision: number,
): Promise<void> {
  const key = eprepairKey(endpoint, instanceId);
  try {
    await kv.delete(key, { previousSeq: expectedRevision });
  } catch (e) {
    if (isRawCasLoss(e))
      throw new EpEnvelopeError("conflict", `the repair cursor ${key} changed before cleanup; its freeze binding remains required before any later skip`);
    throw new EpEnvelopeError("unavailable", `cleaning up the repair cursor ${key} is ambiguous; its freeze binding remains required before any later skip: ${(e as Error)?.message ?? String(e)}`);
  }
}

/** True only when the stored cursor is the SAME freeze op, freeze token, and holder set. */
export function repairCursorMatches(
  cursor: EndpointRepairCursor,
  binding: { opId: string; freezeToken: number; holders: readonly string[]; userKeys?: readonly string[] },
): boolean {
  const holders = [...new Set(binding.holders)].sort();
  const keys = binding.userKeys === undefined ? undefined : [...new Set(binding.userKeys)].sort();
  return cursor.opId === binding.opId
    && cursor.freezeToken === binding.freezeToken
    && cursor.holders.length === holders.length
    && cursor.holders.every((h, i) => h === holders[i])
    && (keys === undefined ? cursor.userKeys === undefined
      : cursor.userKeys !== undefined && cursor.userKeys.length === keys.length && cursor.userKeys.every((k, i) => k === keys[i]));
}

/** Provision the endpoint's issuance gate OPEN (create-only), the §13.1 pre-registration a
 *  `registerServiceInstance` writes behind — "a registration writes only behind the
 *  provisioner-created gate". Born `open` at generation 0 / epoch 0 / registrationRevision 0 /
 *  nameAuthorityRevision 0, bound to the serving connection principal (the eviction target every
 *  `epcred` row copies). Create-only + idempotent-if-identical: a second provision of the SAME
 *  (endpoint, instanceId, principal) is a retry, a DIFFERENT principal is a conflict (an instance
 *  token is never re-bound). */
export async function provisionEndpointGateOpen(
  kv: KV,
  args: { endpoint: string; instanceId: string; principal: string; authorityFamily?: EndpointGateRow["authorityFamily"] },
): Promise<void> {
  const { endpoint } = args;
  const instanceId = assertLifecycleToken(args.instanceId, "instanceId");
  const key = epgateKey(endpoint, instanceId);
  const row = { state: "open" as const, generation: 0, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0, principal: args.principal,
    ...(args.authorityFamily === undefined ? {} : { authorityFamily: args.authorityFamily }) };
  // Round-trip through the boundary parser BEFORE the create (a gate this path would refuse to read
  // never lands durably — e.g. a non-owner-grammar principal).
  parseEndpointGate(enc.encode(JSON.stringify(row)), key);
  await createRowByteIdempotent(kv, key, row);
}

/** Reconstruct the EpServeLedgerRow the barrier consumers need: revoke keys by credentialId,
 *  evict by holderPrincipal, the revoke loop reads state. The gate-coordinate fields and the
 *  ordinary holder nkey are not persisted. Service rows retain their authenticated user
 *  nkey in serviceConnection. Gate coordinates below are placeholders, not fresh authority;
 *  the barrier revokes by credentialId and evicts by holderPrincipal. */
function barrierRowOf(led: CredentialLedgerRow, endpoint: string, instanceId: string): EpServeLedgerRow {
  return {
    credentialId: led.credentialId, credentialKey: led.credentialKey ?? led.serviceConnection?.userNkey ?? "", holderPrincipal: led.holderPrincipal,
    ...(led.iat !== undefined ? { iat: led.iat } : {}),
    ...(led.serviceConnection ? { serviceConnection: led.serviceConnection } : {}),
    endpoint, lifecycleUid: instanceId, sourceChain: led.sourceChain, state: led.state, exp: led.exp,
    generation: 0, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0,
  };
}

/** The barrier's optional broker step, repair-cursor mode, log and attribution, each present only when given. */
function barrierSteps(args: Parameters<typeof endpointRegistrationBarrier>[2]) {
  return {
    ...(args.revokeAtBroker ? { revokeAtBroker: args.revokeAtBroker } : {}),
    ...(args.recoverLegacyKey ? { recoverLegacyKey: args.recoverLegacyKey } : {}),
    ...(args.brokerPlan ? { brokerPlan: args.brokerPlan } : {}),
    ...(args.cursorMode ? { cursorMode: args.cursorMode } : {}),
    ...(args.log ? { log: args.log } : {}),
    ...(args.attribution ? { attribution: args.attribution } : {}),
  };
}

/** The §13.1 endpoint-registration ISSUANCE BARRIER over a bound KV — the production barrier a
 *  `registerServiceInstance` drives (observe -> freeze -> enumerate -> revoke -> [evict] -> reopen),
 *  freezing this instance's `epgate.<endpoint>.<instanceId>` so no serve mint can win against the
 *  surface the registration is about to supersede.
 *
 *  For a FRESH first registration the enumerated `epcred` family is EMPTY, so revoke/evict are not
 *  exercised — but they are REAL code (a later takeover/re-registration of a LIVE instance MUST
 *  revoke the prior serve family and verify-evict its holders; a stub would silently skip that).
 *  `evict` is INJECTED: cluster-verified eviction is the $SYS CONNZ+KICK machinery,
 *  not this module's job. The DEFAULT is FAIL-CLOSED, `false` for every holder — "no evictor ⇒
 *  eviction cannot be VERIFIED ⇒ report not-verified" — so the saga's own guard leaves the
 *  gate FROZEN for reconciliation on a takeover with no real evictor, never silently reopening into
 *  split-brain. It is ONLY consulted on a NON-EMPTY family (a takeover); a fresh registration's
 *  empty family never invokes it, so this default never touches a first registration — it enforces the
 *  guard the moment a live predecessor exists. A caller with the real $SYS evictor injects it. The
 *  freeze/reopen CAS is the real fence: a barrier that moved the gate makes a racing mint LOSE. */
export function endpointRegistrationBarrier(
  kv: KV,
  space: string,
  args: { endpoint: string; instanceId: string; opId: string;
    serviceRegistration?: { requestId: string; requestDigest: string };
    evict?: (holderPrincipals: readonly string[], userKeys?: readonly string[]) => Promise<boolean[]> | boolean[];
    revokeAtBroker?: (keys: readonly { key: string; at: number; raise?: true }[]) => Promise<import("./endpoint-repair-holders.js").BrokerStepAnswer>;
    recoverLegacyKey?: (row: import("./endpoint-service-grant.js").EpServeLedgerRow) => Promise<import("./endpoint-service-grant.js").RecoveredLegacyKey | undefined> | import("./endpoint-service-grant.js").RecoveredLegacyKey | undefined;
    brokerPlan?: (family: readonly import("./endpoint-service-grant.js").EpServeLedgerRow[]) => Promise<import("./endpoint-repair-holders.js").HolderRepairPlan>;
    cursorMode?: "holders";
    log?: (line: string) => void;
    /** The registration's executor and intended spec, recorded on the freeze (§13.1). */
    attribution?: { executor: GateOpExecutor; intent: { specDigest: string }; stream?: import("./frozen-spec-outcome.js").SpecStream } },
): import("./endpoint-service.js").EpIssuanceBarrier {
  const { endpoint } = args;
  const instanceId = assertLifecycleToken(args.instanceId, "instanceId");
  const opId = assertLifecycleToken(args.opId, "opId");
  const key = epgateKey(endpoint, instanceId);
  const evict = args.evict ?? ((holderPrincipals: readonly string[], _userKeys?: readonly string[]) => holderPrincipals.map(() => false)); // FAIL-CLOSED: no evictor ⇒ eviction not verified (a takeover fails closed)
  const observed = () => readEndpointGate(kv, key);
  const assertEmptyServiceFamily = async () => {
    const current = await observed();
    if (!current?.row.serviceAuthority || current.row.state !== "frozen" || current.row.op.kind !== "registration" || current.row.op.opId !== opId)
      throw new EpEnvelopeError("failed-precondition", "service issuance evidence cannot be checked outside its owned registration freeze");
    const pending = current.row.serviceAuthority.pendingRegistration;
    if (!pending || pending.operationId !== opId || (args.serviceRegistration &&
      (pending.requestId !== args.serviceRegistration.requestId || pending.requestDigest !== args.serviceRegistration.requestDigest)))
      throw new EpEnvelopeError("conflict", "pending registration request identity does not match the held operation");
    if (current.row.serviceAuthority.activationIssued)
      throw new EpEnvelopeError("failed-precondition", "activated service issuance evidence cannot be reconciled as pre-activation registration");
    // The existing leader walk carries tombstones and propagates incomplete reads. A live-key
    // iterator would erase deletion evidence and could mistake an interrupted scan for empty.
    const evidence = await walkKvLatest(kv, `${epcredFamilyPrefix(endpoint, instanceId)}.>`);
    if (evidence.length !== 0)
      throw new EpEnvelopeError("failed-precondition", "unexpected service issuance evidence before activation; registration remains frozen");
  };
  return {
    operationId: opId,
    observe: () => endpointGateState(kv, space, endpoint, instanceId),
    freeze: async (expectedRevision: number) => {
      const cur = await observed();
      if (cur === null || cur.revision !== expectedRevision || cur.row.state !== "open") return null;
      if (cur.row.serviceAuthority && (cur.row.serviceAuthority.activationIssued
        || !serviceGateApprovalLive(cur.row.serviceAuthority, Math.floor(Date.now() / 1000)))) return null;
      const frozen: import("./lifecycle-state.js").EndpointGateRow = { ...cur.row, state: "frozen", op: { opId, kind: "registration",
        ...(args.attribution ? { executor: args.attribution.executor, intent: args.attribution.intent } : {}) } };
      if (frozen.serviceAuthority) {
        if (!args.serviceRegistration)
          throw new EpEnvelopeError("failed-precondition", "service registration requires its request identity before freezing");
        if (frozen.serviceAuthority.registration?.requestId === args.serviceRegistration.requestId)
          throw new EpEnvelopeError("conflict", "completed registration request must be recovered without another barrier");
        const pendingRegistration = parseServiceRegistrationIdentity({ operationId: opId,
          requestId: args.serviceRegistration.requestId, requestDigest: args.serviceRegistration.requestDigest });
        frozen.serviceAuthority = { ...frozen.serviceAuthority, pendingRegistration };
      } else if (args.serviceRegistration) {
        throw new EpEnvelopeError("failed-precondition", "service request identity cannot bind a nonservice gate");
      }
      parseEndpointGate(enc.encode(JSON.stringify(frozen)), key);
      try {
        const token = await kv.update(key, enc.encode(JSON.stringify(frozen)), expectedRevision);
        if (frozen.serviceAuthority) await assertEmptyServiceFamily();
        return token;
      } catch (e) {
        if (isRawCasLoss(e)) return null; // a concurrent barrier froze first
        throw new EpEnvelopeError("unavailable", `the endpoint gate freeze CAS for ${key} is ambiguous; the registration fails closed (SPEC 13.1): ${(e as Error)?.message ?? String(e)}`);
      }
    },
    enumerate: async () => {
      if ((await observed())?.row.serviceAuthority) {
        await assertEmptyServiceFamily();
        return [];
      }
      const rows: import("./endpoint-service.js").EpServeLedgerRow[] = [];
      const prefix = `${epcredFamilyPrefix(endpoint, instanceId)}.`;
      // Read the retained family in one complete value pass, not one round trip per historical
      // credential. The shared scanner collapses revisions/tombstones and refuses partial reads.
      for (const entry of await liveKvEntries(kv, `${prefix}>`)) {
        if (!entry.key.startsWith(prefix)) continue;
        rows.push(barrierRowOf(parseLedgerRow(entry.value, entry.key), endpoint, instanceId));
      }
      return rows;
    },
    revoke: async (row) => {
      await markLedgerRowRevoked(kv, epcredRowKey(endpoint, instanceId, row.credentialId));
    },
    recordRecoveredKey: async (credentialId: string, credentialKey: string, iat: number) => {
      await recordLedgerRowKey(kv, epcredRowKey(endpoint, instanceId, credentialId), credentialKey, iat);
    },
    evict: async (holderPrincipals: readonly string[], userKeys?: readonly string[]) => evict(holderPrincipals, userKeys),
    ...barrierSteps(args),
    reopen: async (token: number, successor) => {
      const cur = await observed();
      // Token-pinned: only THIS barrier (still holding its freeze at `token`) reopens; a reconciler
      // or newer barrier that advanced the revision wins and this stale reopen loses.
      if (cur === null || cur.revision !== token || cur.row.state !== "frozen" || cur.row.op.opId !== opId) return false;
      if (cur.row.serviceAuthority) await assertEmptyServiceFamily();
      const { op: _op, ...rest } = cur.row;
      void _op;
      const reopened: import("./lifecycle-state.js").EndpointGateRow = {
        ...rest, state: "open",
        generation: successor.generation, processEpoch: successor.processEpoch,
        registrationRevision: successor.registrationRevision, nameAuthorityRevision: successor.nameAuthorityRevision,
      };
      if (reopened.serviceAuthority) {
        const { pendingRegistration, ...authority } = reopened.serviceAuthority;
        if (!pendingRegistration || pendingRegistration.operationId !== opId)
          throw new EpEnvelopeError("conflict", "pending registration identity is absent at completion");
        const completed = successor.processEpoch !== cur.row.processEpoch || successor.registrationRevision !== cur.row.registrationRevision
          || successor.nameAuthorityRevision !== cur.row.nameAuthorityRevision;
        if (completed) {
          const registration = { ...pendingRegistration, processEpoch: successor.processEpoch,
            registrationRevision: successor.registrationRevision, nameAuthorityRevision: successor.nameAuthorityRevision };
          authority.registration = { ...registration, registrationProof: contractDigest({ v: 1, kind: "service-registration",
            space, endpoint, instanceId, assignmentDigest: authority.assignmentDigest, principal: cur.row.principal,
            lifecycleUid: authority.lifecycleUid, rootCredentialId: authority.rootCredentialId, approvalDigest: authority.approvalDigest,
            ...registration }) };
        }
        reopened.serviceAuthority = authority;
      }
      parseEndpointGate(enc.encode(JSON.stringify(reopened)), key);
      try {
        await kv.update(key, enc.encode(JSON.stringify(reopened)), token);
        return true;
      } catch (e) {
        if (isRawCasLoss(e)) return false;
        throw new EpEnvelopeError("unavailable", `the endpoint gate reopen CAS for ${key} is ambiguous; leave frozen for reconciliation (SPEC 13.1): ${(e as Error)?.message ?? String(e)}`);
      }
    },
    progress: {
      load: () => loadEndpointRepairCursor(kv, endpoint, instanceId),
      save: (cursor, expectedRevision) => saveEndpointRepairCursor(kv, endpoint, instanceId, cursor, expectedRevision),
      clear: (expectedRevision) => deleteEndpointRepairCursor(kv, endpoint, instanceId, expectedRevision),
    },
  };
}

/** Claim a frozen, attributed registration gate for one repair (§13.1): a CAS at `expectedRevision`
 *  that writes the same frozen row with `op.repairClaim` set, replacing any earlier claim. The
 *  freeze stays under the same op and keeps the freeze's own revision as `freezeToken`, so the
 *  original's reopen, pinned to that revision, loses its CAS. Returns the claimed revision, or
 *  null when the CAS lost (the gate moved). */
export async function claimFrozenRegistration(
  kv: KV,
  args: { endpoint: string; instanceId: string; expectedRevision: number; claim: { repairId: string; freezeToken: number; executor: GateOpExecutor } },
): Promise<number | null> {
  const key = epgateKey(args.endpoint, args.instanceId);
  const cur = await readEndpointGate(kv, key);
  if (cur === null || cur.revision !== args.expectedRevision || cur.row.state !== "frozen" || cur.row.op.kind !== "registration" || !cur.row.op.executor)
    return null;
  if ((cur.row.op.repairClaim?.freezeToken ?? cur.revision) !== args.claim.freezeToken)
    throw new EpEnvelopeError("conflict", `the repair claim's freezeToken ${args.claim.freezeToken} does not name the freeze at ${key}`);
  const claimed: EndpointGateRow = { ...cur.row, op: { ...cur.row.op, repairClaim: args.claim } };
  parseEndpointGate(enc.encode(JSON.stringify(claimed)), key);
  try {
    return await kv.update(key, enc.encode(JSON.stringify(claimed)), args.expectedRevision);
  } catch (e) {
    if (isRawCasLoss(e)) return null;
    throw new EpEnvelopeError("unavailable", `the repair claim CAS for ${key} is ambiguous; the gate stays frozen (SPEC 13.1): ${(e as Error)?.message ?? String(e)}`);
  }
}
