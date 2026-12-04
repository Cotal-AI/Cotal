import type { KV, KvEntry } from "@nats-io/kv";
import { assertLifecycleToken, contractDigest, credRowKey, decodeRecordJson, DEV_OWNER, endpointNameOf,
  environmentBootstrapActor, epgateKey, isUserNkey, issuanceGateKey, lifecycleHeadKey,
  parseEndpointGate, parseIssuanceGate, parseLedgerRow, parseLifecycleHead, parseNativeUidCustody,
  parsePrincipalKey, parseRecordKey, principalKey, uidReservationKey, walkKvLatest,
  type CredentialLedgerRow, type EpGateRow, type LifecycleMapping } from "@cotal-ai/core";
import { readTakeoverIntent, stageIntentKey } from "./credential-ledger.js";
import { readRetirementIntent } from "./retirement-barrier.js";
import { parseAuthSessionLedgerRow, parseSessionLedgerRow } from "./session-ledger.js";
import { parseServiceHead, parseServiceNativeGate, parseServiceNativeRoot, serviceCustodyIdentity,
  type ServiceCustodyIdentity, type ServiceHead, type ServiceNativeGate } from "./service-custody-shapes.js";

export interface AuthorityQuiescenceObservation {
  unknown: boolean;
  authRecords: number;
  lifecycleRecords: number;
  sessionsEnumerated: number;
  liveAuthorityRows: number;
  liveRootCredentialRows: number;
  unsettledAuthorityRows: number;
}

/** Read-only authority census. The KVs must be leader-bound and bracketed by the caller's
 * stream-incarnation/sequence stability proof. */
export async function observeAuthorityQuiescence(auth: KV, records: KV, sessions: KV, pin: {
  space: string; accountPublicKey: string; nowMs: number;
}): Promise<AuthorityQuiescenceObservation> {
  const result: AuthorityQuiescenceObservation = { unknown: false, authRecords: 0, lifecycleRecords: 0, sessionsEnumerated: 0, liveAuthorityRows: 0, liveRootCredentialRows: 0, unsettledAuthorityRows: 0 };
  if (!Number.isSafeInteger(pin.nowMs) || pin.nowMs < 0) return { ...result, unknown: true };
  let authEntries: KvEntry[], recordEntries: KvEntry[], sessionEntries: KvEntry[];
  let bootstrapRows: ReturnType<typeof environmentBootstrapRows>;
  try {
    authEntries = await walkKvLatest(auth, ">");
    recordEntries = await walkKvLatest(records, ">");
    sessionEntries = await walkKvLatest(sessions, ">");
    bootstrapRows = environmentBootstrapRows(authEntries);
  } catch { return { ...result, unknown: true }; }
  result.authRecords = authEntries.length;
  result.lifecycleRecords = recordEntries.length;
  const service = new Map<string, ServiceCustodyIdentity>();
  const heads = new Map<string, LifecycleMapping | ServiceHead>();
  const gates = new Map<string, EpGateRow | ServiceNativeGate>();
  const family = (key: string, prefix: string) => key === prefix || key.startsWith(`${prefix}.`);
  const put = (entry: KvEntry) => { if (entry.operation !== "PUT") throw new Error("authority deletion marker"); };

  for (const entry of recordEntries) {
    if (!family(entry.key, "uid")) continue;
    try {
      put(entry);
      const uid = entry.key.slice(4);
      if (uidReservationKey(uid) !== entry.key) throw new Error("invalid UID key");
      const custody = parseNativeUidCustody(entry.value, uid);
      if (custody.kind === "service") {
        if (custody.uid.native.space !== pin.space || custody.uid.native.accountPublicKey !== pin.accountPublicKey)
          throw new Error("foreign service custody");
        service.set(uid, serviceCustodyIdentity(custody.uid));
      }
    } catch { result.unknown = true; }
  }
  for (const entry of recordEntries) {
    if (!family(entry.key, "lifecycle")) continue;
    try {
      put(entry);
      const parsed = parseRecordKey(entry.key);
      if (!parsed || parsed.qualifiers.length !== 2 || parsed.part !== "atomic") throw new Error("invalid lifecycle key");
      const [owner, actor] = parsed.qualifiers as [string, string];
      if (lifecycleHeadKey(owner, actor) !== entry.key) throw new Error("lifecycle key mismatch");
      const raw = decodeRecordJson(entry.value, entry.key, true) as { lifecycleUid?: unknown };
      const id = typeof raw?.lifecycleUid === "string" ? service.get(raw.lifecycleUid) : undefined;
      const head = id ? parseServiceHead(raw, id) : parseLifecycleHead(entry.value, entry.key, owner, actor);
      heads.set(entry.key, head);
      if (head.state !== "active" && head.state !== "retired") result.unsettledAuthorityRows++;
    } catch { result.unknown = true; }
  }

  result.sessionsEnumerated = sessionEntries.length;
  for (const entry of sessionEntries) {
    try { countSession(result, entry, pin.nowMs, "manager"); }
    catch { result.unknown = true; }
  }

  for (const entry of authEntries) {
    try {
      if (family(entry.key, "gate")) {
        put(entry);
        const uid = entry.key.slice(5);
        if (issuanceGateKey(uid) !== entry.key) throw new Error("invalid issuance gate key");
        const id = service.get(uid);
        const gate = id ? parseServiceNativeGate(decodeRecordJson(entry.value, entry.key, true), id) : parseIssuanceGate(entry.value, entry.key, uid);
        gates.set(uid, gate);
        if (gate.state === "frozen") result.unsettledAuthorityRows++;
      } else if (family(entry.key, "epgate")) {
        put(entry);
        const parts = entry.key.split(".");
        if (parts.length !== 3 || epgateKey(endpointNameOf(parts[1]!), parts[2]!) !== entry.key) throw new Error("invalid endpoint gate key");
        if (parseEndpointGate(entry.value, entry.key).state === "frozen") result.unsettledAuthorityRows++;
      } else if (family(entry.key, "cred") || family(entry.key, "epcred")) {
        put(entry);
        const parts = entry.key.split(".");
        const id = parts[0] === "cred" ? service.get(parts[1]!) : undefined;
        let row;
        if (id) {
          const credentialId = parts.slice(2).join(".");
          if (credRowKey(id.lifecycleUid, credentialId) !== entry.key) throw new Error("service credential key mismatch");
          row = parseServiceNativeRoot(decodeRecordJson(entry.value, entry.key, true), id, credentialId);
        } else row = parseLedgerRow(entry.value, entry.key);
        const now = !id && credentialUsesJwtSeconds(row, bootstrapRows.get(entry.key)) ? Math.floor(pin.nowMs / 1000) : pin.nowMs;
        if (row.state === "active" && row.exp > now) {
          result.liveAuthorityRows++;
          if (row.sourceChain.length === 1 && row.sourceChain[0] === "root") result.liveRootCredentialRows++;
        }
      } else if (family(entry.key, "session")) {
        countSession(result, entry, pin.nowMs, "auth");
      }
    } catch { result.unknown = true; }
  }

  for (const entry of authEntries) {
    if (!family(entry.key, "stage") || entry.key.startsWith("stage.session.")) continue;
    try {
      put(entry);
      const opId = entry.key.slice(6);
      if (opId.includes(".")) continue; // Per-operation artifacts are not root intents.
      assertLifecycleToken(opId);
      if (stageIntentKey(opId) !== entry.key) throw new Error("invalid operation key");
      const raw = decodeRecordJson(entry.value, entry.key, true) as { kind?: unknown };
      const intent = raw?.kind === "takeover" ? (await readTakeoverIntent(auth, opId))?.intent
        : raw?.kind === "retirement" ? await readRetirementIntent(auth, opId, pin.space) : undefined;
      if (!intent) throw new Error("unknown or missing operation intent");
      const gate = gates.get(intent.lifecycleUid);
      const head = heads.get(lifecycleHeadKey(intent.owner, intent.actor));
      if (!gate || !head || "serviceCustody" in gate || "serviceCustody" in head) throw new Error("operation has no ordinary authority pair");
      if (gate.state === "retired" && (head.lifecycleUid !== intent.lifecycleUid || head.state === "retired")) continue;
      if (intent.kind === "takeover" && gate.state === "open" && head.lifecycleUid === intent.lifecycleUid &&
          head.processEpoch > intent.fromEpoch && gate.generation > intent.fromGeneration) continue;
      result.unsettledAuthorityRows++;
    } catch { result.unknown = true; }
  }
  return result;
}

const jwtCredentialId = /^sha256-[a-f0-9]{64}$/;

type BootstrapExpiry = { holder: string; expiresAt: number };

function credentialUsesJwtSeconds(row: CredentialLedgerRow, bootstrap: BootstrapExpiry | undefined): boolean {
  if (row.endpoint !== undefined) {
    // The auth-ledger redemption pair uses the grant's milliseconds. Endpoint JWTs use seconds.
    const [source] = row.sourceChain;
    const authSession = row.sourceChain.length === 1 && source?.startsWith("session.") && row.credentialId === `${source.slice(8)}.s`;
    return !authSession;
  }
  // Bootstrap roots use the native mint reservation; static agent roots name the JWT's digest.
  if (bootstrap) {
    if (bootstrap.holder !== row.holderPrincipal || bootstrap.expiresAt !== row.exp ||
        row.sourceChain.length !== 1 || row.sourceChain[0] !== "root")
      throw new Error("environment bootstrap credential does not match its mint reservation");
    return true;
  }
  const holder = parsePrincipalKey(row.holderPrincipal);
  return holder?.owner === DEV_OWNER && isUserNkey(holder.actor) && jwtCredentialId.test(row.credentialId) &&
    row.sourceChain.length === 1 && row.sourceChain[0] === "root";
}

function environmentBootstrapRows(entries: KvEntry[]): Map<string, BootstrapExpiry> {
  const stage = new Map(entries.filter(entry => entry.key.startsWith("stage.")).map(entry => [entry.key, entry]));
  const rows = new Map<string, BootstrapExpiry>();
  for (const entry of stage.values()) {
    const [, opId, kind, extra] = entry.key.split(".");
    if (kind !== "environment-bootstrap-mint" || extra !== undefined) continue;
    assertLifecycleToken(opId!);
    if (entry.operation !== "PUT") throw new Error("invalid environment bootstrap mint reservation");
    const admission = stage.get(`stage.${opId}.environment-manager`);
    if (admission?.operation !== "PUT") throw new Error("missing environment admission");
    const pin = admission.json<{ lifecycleUid: string; instanceId: string; owner: string }>();
    const { v, admissionDigest, credentialId, expiresAt } = entry.json<{ v: number; admissionDigest: string; credentialId: string; expiresAt: number }>();
    if (v !== 1 || admissionDigest !== contractDigest(pin) || !Number.isSafeInteger(expiresAt) || expiresAt <= 0)
      throw new Error("invalid environment bootstrap expiry evidence");
    const key = credRowKey(pin.lifecycleUid, assertLifecycleToken(credentialId, "credentialId"));
    if (rows.has(key)) throw new Error("duplicate environment bootstrap credential reservation");
    rows.set(key, { holder: principalKey(pin.owner, environmentBootstrapActor(pin.instanceId)).key, expiresAt });
  }
  return rows;
}

function countSession(result: AuthorityQuiescenceObservation, entry: KvEntry, nowMs: number, ledger: "auth" | "manager"): void {
  if (entry.operation !== "PUT") throw new Error("session deletion marker");
  const row = ledger === "auth" ? parseAuthSessionLedgerRow(entry.value, entry.key) : parseSessionLedgerRow(entry.value, entry.key);
  if (ledger === "manager") {
    assertLifecycleToken(row.serving.instanceId, "serving instanceId");
    assertLifecycleToken(row.holder.lifecycleUid, "holder lifecycleUid");
    if (row.endpoint !== "manager" || !parsePrincipalKey(row.holder.principal) || row.credCaller !== `${row.sessionId}.c` ||
        (row.credServing !== `${row.sessionId}.s` && !jwtCredentialId.test(row.credServing)))
      throw new Error("invalid Manager session coordinates");
  }
  const live = row.state === "issuing" || row.state === "active";
  if (live && row.exp > nowMs) result.liveAuthorityRows++;
  // The Manager ledger owns only the serving credential; its caller id is a marker.
  if (row.state === "issuing" || (row.state === "active" && row.exp <= nowMs) ||
      (!live && (!row.revoked.serving || (ledger === "auth" && !row.revoked.caller))))
    result.unsettledAuthorityRows++;
}
