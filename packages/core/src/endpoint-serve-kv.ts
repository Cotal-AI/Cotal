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
import { nextKvEntry, scanKvEntries, walkKvLatest } from "./kv-scan.js";
import { ARTIFACTS_ENDPOINT } from "./artifacts-contract.js";
import { EP_AUTH_MARKER_TTL_MS } from "./endpoint-binding.js";
import { contractDigest } from "./canonical.js";
import { Bucket } from "@nats-io/kv/internal";
import { familyCopyServerId, familyWitness, readEndpointFamilyCopy, type EndpointFamilyCopy, type EndpointFamilyCopyStore, type EndpointFamilyRead, type FamilyEntry } from "./endpoint-family-copy.js";
export type { EndpointFamilyCopy, EndpointFamilyCopyStore, EndpointFamilyRead } from "./endpoint-family-copy.js";
import { parseServiceRegistrationIdentity, serviceGateApprovalLive } from "./service-gate.js";
import type { KV, KvEntry } from "@nats-io/kv";
import { EpEnvelopeError } from "./endpoint-envelope.js";
import { isCasLoss as isRawCasLoss, writeRefusal } from "./endpoint-records.js";
import { assertLifecycleToken } from "./endpoint-subjects.js";
import { ARTIFACTS_SERVE_DEADLINE_KEY, epgateKey, epcredFamilyPrefix, epcredRowKey, eprepairKey, parseEndpointGate, parseLedgerRow, parseEndpointRepairCursor, type CredentialLedgerRow, type EndpointGateRow, type EndpointRepairCursor } from "./lifecycle-state.js";
import type { EpGateState, EpGateSuccessor, EpIssuanceGate, EpServeLedgerRow } from "./endpoint-service.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

export type ArtifactsServeDeadline = number | "none";
export interface ArtifactsServeDeadlineState { revision: number; serveUntil: ArtifactsServeDeadline }
export const ARTIFACTS_SERVE_DEADLINE_MARGIN_SECONDS = 5;

function deadlineBytes(serveUntil: ArtifactsServeDeadline): Uint8Array {
  if (serveUntil !== "none" && (!Number.isSafeInteger(serveUntil) || serveUntil <= 0))
    throw new EpEnvelopeError("bad-request", "artifacts serveUntil must be a positive whole Unix second or none");
  return enc.encode(JSON.stringify({ serveUntil }));
}

export function parseArtifactsServeDeadline(bytes: Uint8Array): ArtifactsServeDeadline {
  let row: unknown;
  try { row = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { /* refused below, as every other shape */ }
  if (!row || typeof row !== "object" || Object.keys(row).length !== 1 || !("serveUntil" in row) ||
      (row.serveUntil !== "none" && (typeof row.serveUntil !== "number" || !Number.isSafeInteger(row.serveUntil) || row.serveUntil <= 0)))
    throw new EpEnvelopeError("failed-precondition", "artifacts serve deadline is malformed");
  return row.serveUntil;
}

export async function readArtifactsServeDeadline(kv: KV): Promise<ArtifactsServeDeadlineState> {
  const entry = await kv.get(ARTIFACTS_SERVE_DEADLINE_KEY);
  if (!entry) return { revision: 0, serveUntil: "none" };
  if (entry.operation !== "PUT") throw new EpEnvelopeError("failed-precondition", "artifacts serve deadline is deleted, not absent");
  return { revision: entry.revision, serveUntil: parseArtifactsServeDeadline(entry.value) };
}

/** First registration records what the host gave it, a deadline or "none", without replacing any existing policy. It is recorded
 *  before anything is registered, so a registration that was given a deadline and breaks off leaves that deadline. */
export async function initializeArtifactsServeDeadline(kv: KV, serveUntil: ArtifactsServeDeadline): Promise<ArtifactsServeDeadlineState> {
  try {
    await kv.put(ARTIFACTS_SERVE_DEADLINE_KEY, deadlineBytes(serveUntil), { previousSeq: 0 });
  } catch (error) {
    if (!isRawCasLoss(error)) throw error;
  }
  const policy = await readArtifactsServeDeadline(kv);
  if (!policy.revision) throw new EpEnvelopeError("failed-precondition", "artifacts deadline initialization did not read back");
  return policy;
}

/** Mark the gate before changing policy; any crash between the two leaves it fail-closed. */
export async function markArtifactsDeadlineGate(kv: KV, instanceId: string): Promise<void> {
  const key = epgateKey("artifacts", instanceId);
  const current = await readEndpointGate(kv, key);
  if (!current || current.row.state !== "open" || current.row.authorityFamily !== undefined)
    throw new EpEnvelopeError("failed-precondition", "artifacts deadline requires an open daemon registration gate");
  if (current.row.deadlinePolicy === true) return;
  await kv.update(key, enc.encode(JSON.stringify({ ...current.row, deadlinePolicy: true })), current.revision);
}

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
      throw writeRefusal(e, key, `creating the row ${key} is ambiguous; the mint fails closed (SPEC 13.1)`);
    const existing = await kv.get(key);
    if (!existing || existing.operation !== "PUT" || dec.decode(existing.value) !== bytes)
      throw new EpEnvelopeError("conflict", `the row ${key} exists with FOREIGN content; a staged name never silently re-binds (SPEC 13.1)`);
  }
}

/** CAS a credential-ledger row `active` -> `revoked` at its observed revision (retrying on a CAS
 *  loss). Idempotent on an already-revoked row; FAILS LOUD on an absent/DEL row — a vanished
 *  never-delete ledger row is corruption, never a "never staged" idempotence case. A caller that has
 *  just read the row passes that entry as `observed` and saves the first read. The write stays pinned
 *  to the entry's revision, so a row that has changed since loses the CAS and is read again. A failure
 *  says what happened to the row; only a `barrier` caller has a barrier to name as what retries. */
export async function markLedgerRowRevoked(kv: KV, key: string, observed?: Pick<KvEntry, "operation" | "revision" | "value">, caller?: "barrier"): Promise<"revoked" | "already-revoked"> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const entry = attempt === 0 && observed ? observed : await kv.get(key);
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
      throw writeRefusal(e, key, `revoking the row ${key} is ambiguous${caller ? "; the barrier retries" : ""} (SPEC 13.1)`);
    }
  }
  throw new EpEnvelopeError("unavailable", `revoking the row ${key} kept losing its pin${caller ? "; retry the barrier" : ""} (SPEC 13.1)`);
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
      throw writeRefusal(e, key, `recording the key on the row ${key} is ambiguous; the barrier retries (SPEC 13.1)`);
    }
  }
  throw new EpEnvelopeError("unavailable", `recording the key on the row ${key} kept losing its pin; retry the barrier (SPEC 13.1)`);
}

/** Read and parse the endpoint gate at `key`: `null` when absent, and a DEL marker THROWS. The one
 *  read of an `epgate` row in this module, so the mint fence, the registration barrier and the
 *  generation reader cannot refuse or parse the key two ways. `writtenAt` is the broker's clock at the
 *  row's last write, in seconds. */
async function readEndpointGate(kv: KV, key: string): Promise<{ row: EndpointGateRow; revision: number; writtenAt: number } | null> {
  const entry = await kv.get(key);
  if (!entry) return null;
  if (entry.operation !== "PUT")
    throw new EpEnvelopeError("failed-precondition", `the endpoint gate ${key} carries a ${entry.operation} marker; a gate is never deleted (corruption, not absence, SPEC 13.12)`);
  return { row: parseEndpointGate(entry.value, key), revision: entry.revision, writtenAt: Math.floor(entry.created.getTime() / 1000) };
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
export function serveIssuanceGateKv(kv: KV, space: string, args: { endpoint: string; instanceId: string;
  artifactsDeadline?: ArtifactsServeDeadlineState & { replacement?: ArtifactsServeDeadline } }): EpIssuanceGate {
  const { endpoint } = args;
  const instanceId = assertLifecycleToken(args.instanceId, "instanceId");
  const key = epgateKey(endpoint, instanceId);
  let stagedExpiry: number | undefined;
  const deadline = args.artifactsDeadline;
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
      stagedExpiry = row.exp;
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
      const policy = endpoint === "artifacts" ? await readArtifactsServeDeadline(kv) : undefined;
      if (deadline && (!policy || policy.revision !== deadline.revision))
        throw new EpEnvelopeError("conflict", "artifacts serve deadline revision changed; no credential released");
      if (current.deadlinePolicy && !policy?.revision && deadline?.replacement === undefined)
        throw new EpEnvelopeError("failed-precondition", "artifacts serve deadline is missing from its marked registration");
      const effective = deadline?.replacement ?? policy?.serveUntil;
      if (typeof effective === "number" && (stagedExpiry === undefined || stagedExpiry > effective - ARTIFACTS_SERVE_DEADLINE_MARGIN_SECONDS || stagedExpiry * 1000 <= Date.now()))
        throw new EpEnvelopeError("expired", "artifacts serving credential exceeds or has reached its deadline");
      if (current.serviceAuthority && (!current.serviceAuthority.activationIssued
        || !serviceGateApprovalLive(current.serviceAuthority, Math.floor(Date.now() / 1000)))) return false;
      try {
        await kv.update(key, entry.value, expectedRevision);
      } catch (e) {
        if (isRawCasLoss(e)) return false; // a barrier froze/reopened since observation; the mint loses
        throw writeRefusal(e, key, `the serve-issuance gate touch for ${key} is ambiguous; the mint fails closed (SPEC 13.1)`);
      }
      if (policy && deadline?.replacement !== undefined) {
        try {
          await kv.put(ARTIFACTS_SERVE_DEADLINE_KEY, deadlineBytes(effective!), { previousSeq: policy.revision });
        } catch (e) {
          if (isRawCasLoss(e)) throw new EpEnvelopeError("conflict", "artifacts serve deadline revision changed; no credential released");
          throw writeRefusal(e, ARTIFACTS_SERVE_DEADLINE_KEY, "artifacts deadline CAS did not settle; no credential released");
        }
      } else if (policy && (await readArtifactsServeDeadline(kv)).revision !== policy.revision) {
        throw new EpEnvelopeError("conflict", "artifacts deadline changed during issuance; no credential released");
      }
      return true;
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

/** How long a credential row of the `artifacts` endpoint stays after its credential expired (SPEC 13.1). That endpoint's
 *  credentials can live minutes, so its family would otherwise grow with every renewal for the life of the space. The age
 *  is measured by the broker's clock at the gate's last write, a mint or a freeze, never by the host's: a credential the
 *  broker still accepts must stay in the barrier. */
const ARTIFACTS_ROW_RETENTION_SECONDS = 24 * 60 * 60;
/** A barrier leaves such a row out one hour before a mint may remove it, so no barrier holds a row that goes under it. */
const ARTIFACTS_ROW_BARRIER_SECONDS = ARTIFACTS_ROW_RETENTION_SECONDS - 60 * 60;

/** Remove an instance's `artifacts` credential rows whose retention has passed, oldest written first and at most `limit`,
 *  and say how many went. It stops at the first row that is not due, so one behind it that expired earlier waits for a later
 *  mint. Every mint calls it, so a family that grew before is worked off over the next mints. The row is the only index to
 *  what a host keeps for the row's key, so `release` runs before the row goes; a key it holds back keeps its row and does
 *  not count, so held rows cannot keep the later ones. */
export async function removeExpiredArtifactsRows(kv: KV, instanceId: string, release: (credentialKey: string) => Promise<boolean>,
  limit = 32): Promise<number> {
  const gate = await readEndpointGate(kv, epgateKey(ARTIFACTS_ENDPOINT, instanceId));
  if (gate === null) return 0;
  const family = `${epcredFamilyPrefix(ARTIFACTS_ENDPOINT, instanceId)}.>`;
  let removed = 0;
  for (let from = 1; removed < limit;) {
    const entry = await nextKvEntry(kv, family, from);
    if (entry === null) break;
    from = entry.revision + 1;
    if (entry.operation !== "PUT") continue;
    const row = parseLedgerRow(entry.value, entry.key);
    if (row.exp + ARTIFACTS_ROW_RETENTION_SECONDS >= gate.writtenAt) break;
    if ((await kv.get(entry.key))?.revision !== entry.revision) continue; // a bucket may keep older revisions: the current one decides
    if (row.credentialKey !== undefined && !(await release(row.credentialKey))) continue;
    await kv.purge(entry.key, { previousSeq: entry.revision, ttl: `${EP_AUTH_MARKER_TTL_MS / 1000}s` });
    removed++;
  }
  return removed;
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
        throw writeRefusal(e, key, `creating the repair cursor ${key} is ambiguous; the repair stays frozen (SPEC 13.1)`);
      const existing = await kv.get(key);
      if (!existing || existing.operation !== "PUT" || dec.decode(existing.value) !== JSON.stringify(cursor))
        throw new EpEnvelopeError("conflict", `the repair cursor ${key} exists with FOREIGN content; refusing to reuse another repair's progress`);
      return existing.revision;
    }
  }
  try {
    return await kv.update(key, bytes, expectedRevision);
  } catch (e) {
    if (isRawCasLoss(e))
      throw new EpEnvelopeError("conflict", `the repair cursor ${key} lost its CAS; re-observe before skipping any holder`);
    throw writeRefusal(e, key, `writing the repair cursor ${key} is ambiguous; the repair stays frozen (SPEC 13.1)`);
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
    throw writeRefusal(e, key, `cleaning up the repair cursor ${key} is ambiguous; its freeze binding remains required before any later skip`);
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
 *  provisioner-created gate". Fresh registrations start at zero. A trusted provisioner with
 *  evidence of an ordinary instance's prior registration can supply its initial coordinates.
 *  The gate is bound to the serving principal and only a byte-identical create can be retried. */
export async function provisionEndpointGateOpen(
  kv: KV,
  args: {
    endpoint: string;
    instanceId: string;
    principal: string;
    authorityFamily?: EndpointGateRow["authorityFamily"];
    priorRegistration?: { processEpoch: number; registrationRevision: number };
  },
): Promise<void> {
  const { endpoint } = args;
  const instanceId = assertLifecycleToken(args.instanceId, "instanceId");
  const key = epgateKey(endpoint, instanceId);
  const prior = args.priorRegistration;
  if (prior && (args.authorityFamily !== undefined || !Number.isSafeInteger(prior.registrationRevision) || prior.registrationRevision < 1 ||
      !Number.isSafeInteger(prior.processEpoch) || !Number.isSafeInteger(prior.processEpoch + 1) || prior.processEpoch < 1))
    throw new EpEnvelopeError("failed-precondition", `the prior registration for ${endpoint}/${instanceId} has invalid coordinates`);
  const row = {
    state: "open" as const, generation: 0,
    processEpoch: prior?.processEpoch ?? 0, registrationRevision: prior?.registrationRevision ?? 0,
    nameAuthorityRevision: 0, principal: args.principal,
    ...(args.authorityFamily === undefined ? {} : { authorityFamily: args.authorityFamily }),
  };
  // Round-trip through the boundary parser BEFORE the create (a gate this path would refuse to read
  // never lands durably — e.g. a non-owner-grammar principal).
  parseEndpointGate(enc.encode(JSON.stringify(row)), key);
  await createRowByteIdempotent(kv, key, row);
}

function reopenedEndpointGate(cur: EndpointGateRow, successor: EpGateSuccessor, identity: {
  space: string; endpoint: string; instanceId: string; opId: string;
}): EndpointGateRow {
  const { op: _op, ...rest } = cur;
  void _op;
  const { generation, processEpoch, registrationRevision, nameAuthorityRevision } = successor;
  const reopened: EndpointGateRow = { ...rest, state: "open", generation, processEpoch, registrationRevision, nameAuthorityRevision };
  if (reopened.serviceAuthority) {
    const { pendingRegistration, ...authority } = reopened.serviceAuthority;
    if (!pendingRegistration || pendingRegistration.operationId !== identity.opId)
      throw new EpEnvelopeError("conflict", "pending registration identity is absent at completion");
    const completed = successor.processEpoch !== cur.processEpoch || successor.registrationRevision !== cur.registrationRevision
      || successor.nameAuthorityRevision !== cur.nameAuthorityRevision;
    if (completed) {
      const { space, endpoint, instanceId } = identity;
      const registration = { ...pendingRegistration, processEpoch: successor.processEpoch,
        registrationRevision: successor.registrationRevision, nameAuthorityRevision: successor.nameAuthorityRevision };
      authority.registration = { ...registration, registrationProof: contractDigest({ v: 1, kind: "service-registration",
        space, endpoint, instanceId, assignmentDigest: authority.assignmentDigest, principal: cur.principal,
        lifecycleUid: authority.lifecycleUid, rootCredentialId: authority.rootCredentialId, approvalDigest: authority.approvalDigest,
        ...registration }) };
    }
    reopened.serviceAuthority = authority;
  }
  return reopened;
}

function barrierLedgerRow(led: CredentialLedgerRow, endpoint: string, instanceId: string): EpServeLedgerRow {
  // The gate coordinates and the ordinary holder nkey are not persisted. The barrier uses the
  // credential ID for revocation and the holder principal or the recorded key for eviction.
  return {
    credentialId: led.credentialId, credentialKey: led.credentialKey ?? led.serviceConnection?.userNkey ?? "", holderPrincipal: led.holderPrincipal,
    ...(led.iat !== undefined ? { iat: led.iat } : {}),
    ...(led.serviceConnection ? { serviceConnection: led.serviceConnection } : {}),
    endpoint, lifecycleUid: instanceId, sourceChain: led.sourceChain, state: led.state, exp: led.exp,
    generation: 0, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0,
  };
}

async function enumerateEndpointFamily(kv: KV, coords: { endpoint: string; instanceId: string; gateWrittenAt: number }, active: Map<string, FamilyEntry>,
  onProgress: Parameters<import("./endpoint-service.js").EpIssuanceBarrier["enumerate"]>[0],
  cache?: { store: EndpointFamilyCopyStore; freezeToken: number },
  onRead?: (read: EndpointFamilyRead) => void,
): Promise<{ rows: EpServeLedgerRow[]; copy?: Omit<EndpointFamilyCopy, "witness"> }> {
  const { endpoint, instanceId, gateWrittenAt } = coords;
  const prefix = `${epcredFamilyPrefix(endpoint, instanceId)}.`;
  const serverId = cache && kv instanceof Bucket ? familyCopyServerId(kv) : undefined;
  const warm = cache && serverId && kv instanceof Bucket
    ? await readEndpointFamilyCopy(kv, prefix, { ...cache, serverId }, cache.store, { onProgress }) : undefined;
  let delivered = 0;
  const { entries } = warm ?? await scanKvEntries(kv, `${prefix}>`, { onProgress: (progress) => {
    delivered = progress.received;
    onProgress?.(progress);
  } });
  const rows: EpServeLedgerRow[] = [];
  let fromCopy = 0;
  for (const entry of entries) {
    if (!entry.key.startsWith(prefix) || entry.operation === "DEL" || entry.operation === "PURGE") continue;
    const led = parseLedgerRow(entry.value, entry.key);
    if (endpoint === ARTIFACTS_ENDPOINT && led.exp + ARTIFACTS_ROW_BARRIER_SECONDS < gateWrittenAt) continue;
    if (warm && entry.revision <= warm.through) fromCopy++;
    if (led.state === "active") active.set(entry.key, entry);
    rows.push(barrierLedgerRow(led, endpoint, instanceId));
  }
  onRead?.({ mode: warm ? "copy" : "full", fromCopy, fromBroker: rows.length - fromCopy });
  // Do not seed a copy from a pass that saw several stored versions of any one subject.
  if (!cache || !serverId || !(kv instanceof Bucket) || familyCopyServerId(kv) !== serverId || (!warm && delivered !== entries.length)) return { rows };
  const through = entries.at(-1)?.revision;
  return through === undefined ? { rows } : { rows, copy: { serverId, through, entries } };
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
    familyCopy?: EndpointFamilyCopyStore;
    /** Reports the source of the successfully parsed family, excluding deleted entries. */
    onFamilyReadComplete?: (read: EndpointFamilyRead) => void;
    evict?: (holderPrincipals: readonly string[], userKeys?: readonly string[]) => Promise<boolean[]> | boolean[];
    revokeAtBroker?: (keys: readonly { key: string; at: number; raise?: true }[]) => Promise<void>;
    recoverLegacyKey?: (row: import("./endpoint-service-grant.js").EpServeLedgerRow) => Promise<import("./endpoint-service-grant.js").RecoveredLegacyKey | undefined> | import("./endpoint-service-grant.js").RecoveredLegacyKey | undefined },
): import("./endpoint-service.js").EpIssuanceBarrier {
  const { endpoint } = args;
  const instanceId = assertLifecycleToken(args.instanceId, "instanceId");
  const opId = assertLifecycleToken(args.opId, "opId");
  const key = epgateKey(endpoint, instanceId);
  const evict = args.evict ?? ((holderPrincipals: readonly string[], _userKeys?: readonly string[]) => holderPrincipals.map(() => false)); // FAIL-CLOSED: no evictor ⇒ eviction not verified (a takeover fails closed)
  const observed = () => readEndpointGate(kv, key);
  // The active rows the last enumerate() read, so that revoking each costs one write and no second read.
  const enumerated = new Map<string, FamilyEntry>();
  // The last enumerate()'s family, and a row this barrier revoked after it.
  let pendingCopy: { freezeToken: number; copy: Omit<EndpointFamilyCopy, "witness">; revoked?: string } | undefined;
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
      const frozen: import("./lifecycle-state.js").EndpointGateRow = { ...cur.row, state: "frozen", op: { opId, kind: "registration" } };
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
        throw writeRefusal(e, key, `the endpoint gate freeze CAS for ${key} is ambiguous; the registration fails closed (SPEC 13.1)`);
      }
    },
    enumerate: async (onProgress) => {
      enumerated.clear();
      pendingCopy = undefined;
      const current = await observed();
      if (current?.row.serviceAuthority) {
        await assertEmptyServiceFamily();
        return [];
      }
      const cache = current?.row.state === "frozen" && current.row.op.kind === "registration" && current.row.op.opId === opId && args.familyCopy
        ? { store: args.familyCopy, freezeToken: current.revision } : undefined;
      const { rows, copy } = await enumerateEndpointFamily(kv, { endpoint, instanceId, gateWrittenAt: current?.writtenAt ?? 0 }, enumerated, onProgress, cache, args.onFamilyReadComplete);
      if (cache && copy) pendingCopy = { freezeToken: cache.freezeToken, copy };
      return rows;
    },
    revoke: async (row) => {
      const rowKey = epcredRowKey(endpoint, instanceId, row.credentialId);
      const entry = enumerated.get(rowKey);
      enumerated.delete(rowKey);
      const pending = pendingCopy;
      if (await markLedgerRowRevoked(kv, rowKey, entry, "barrier") === "revoked" && pending) pending.revoked = rowKey;
    },
    recordRecoveredKey: async (credentialId: string, credentialKey: string, iat: number) => {
      await recordLedgerRowKey(kv, epcredRowKey(endpoint, instanceId, credentialId), credentialKey, iat);
    },
    evict: async (holderPrincipals: readonly string[], userKeys?: readonly string[]) => evict(holderPrincipals, userKeys),
    ...(args.revokeAtBroker ? { revokeAtBroker: args.revokeAtBroker } : {}),
    ...(args.recoverLegacyKey ? { recoverLegacyKey: args.recoverLegacyKey } : {}),
    reopen: async (token: number, successor) => {
      const cur = await observed();
      // Token-pinned: only THIS barrier (still holding its freeze at `token`) reopens; a reconciler
      // or newer barrier that advanced the revision wins and this stale reopen loses.
      if (cur === null || cur.revision !== token || cur.row.state !== "frozen" || cur.row.op.opId !== opId) return false;
      if (cur.row.serviceAuthority) await assertEmptyServiceFamily();
      const reopened = reopenedEndpointGate(cur.row, successor, { space, endpoint, instanceId, opId });
      parseEndpointGate(enc.encode(JSON.stringify(reopened)), key);
      try {
        await kv.update(key, enc.encode(JSON.stringify(reopened)), token);
      } catch (e) {
        if (isRawCasLoss(e)) return false;
        throw writeRefusal(e, key, `the endpoint gate reopen CAS for ${key} is ambiguous; leave frozen for reconciliation (SPEC 13.1)`);
      }
      const pending = pendingCopy;
      pendingCopy = undefined;
      // Without a row revoked here, an earlier copy stays as it is: its own witness still vouches for it.
      if (pending?.freezeToken === token && pending.revoked && args.familyCopy && kv instanceof Bucket) {
        try {
          const witness = await familyWitness(kv, pending.revoked);
          if (witness && witness.revision > pending.copy.through && familyCopyServerId(kv) === pending.copy.serverId)
            await args.familyCopy.save({ ...pending.copy, witness });
        } catch { /* Local storage is optional after the gate is open. */ }
      }
      return true;
    },
    progress: {
      load: () => loadEndpointRepairCursor(kv, endpoint, instanceId),
      save: (cursor, expectedRevision) => saveEndpointRepairCursor(kv, endpoint, instanceId, cursor, expectedRevision),
      clear: (expectedRevision) => deleteEndpointRepairCursor(kv, endpoint, instanceId, expectedRevision),
    },
  };
}
