/**
 * Connection records (SPEC 10): one create-only row `conn.<lifecycleUid>.<credentialId>.<serverId>.<cid>`
 * in the auth store for every connection the callout admits in user mode. The pair `{serverId, cid}`
 * is the broker's own name for the connection (the callout request's `server_id.id` and
 * `client_info.id`), so the rows are the target list a credential's eviction reads back.
 */
import type { KV } from "@nats-io/kv";
import type { JetStreamManager } from "@nats-io/jetstream";
import { assertGeneration, epAuthBucket, connectionRecordKey, connectionRecordPrefix, type KickTarget } from "@cotal-ai/core";
import { assertScannerSpace, type AuthLedgerScanner, type RawScanEntry } from "./ledger-scanner.js";
import { CLOCK_TOLERANCE_SEC, type ValidatedUserToken } from "./token.js";

type AdmittedConnection = { mediatedChannels: boolean; mediatedManagerIngress: boolean; mediatedArtifactIngress: boolean; generation?: string };

/** One admission: the bearer, the broker's name for the connection, and the minted JWT's `exp` (seconds). */
interface ConnectionAdmission { space: string; token: ValidatedUserToken; connection: KickTarget; exp: number; mediatedChannels?: true; mediatedManagerIngress?: true; mediatedArtifactIngress?: true; generation?: string }

/**
 * Create the record. It lives at least as long as the JWT does, so a connection the broker still
 * honours is never without its row. A refused or failed write throws, which is the caller's signed deny.
 */
export async function recordConnection(kv: KV, admission: ConnectionAdmission): Promise<void> {
  if (admission.token.space !== admission.space) throw new Error(`connection record: the bearer's space ${JSON.stringify(admission.token.space)} is not this callout's space`);
  const { lifecycleUid, credentialId } = admission.token.act;
  if (lifecycleUid === undefined || credentialId === undefined)
    throw new Error("connection record: the bearer carries no lifecycle or credential claim; a connection is recorded only against both");
  const key = connectionRecordKey(lifecycleUid, credentialId, admission.connection.serverId, admission.connection.cid);
  const remaining = admission.exp - Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(remaining) || remaining <= 0) throw new Error("connection record: the minted JWT has no lifetime left to cover");
  try {
    const body = { v: 1, ...(admission.mediatedChannels === true ? { mediatedChannels: true } : {}),
       ...(admission.mediatedManagerIngress === true ? { mediatedManagerIngress: true } : {}),
       ...(admission.mediatedArtifactIngress === true ? { mediatedArtifactIngress: true } : {}),
      ...(admission.generation !== undefined ? { generation: assertGeneration(admission.generation) } : {}) };
    await kv.create(key, new TextEncoder().encode(JSON.stringify(body)), `${remaining + CLOCK_TOLERANCE_SEC}s`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`could not record the connection: ${reason}`, { cause: error });
  }
}

/** Read the exact admission from the leader using broker-attributed connection coordinates. */
export async function readConnectionAdmission(jsm: JetStreamManager, space: string, lifecycleUid: string, credentialId: string, connection: KickTarget): Promise<AdmittedConnection | undefined> {
  const key = connectionRecordKey(lifecycleUid, credentialId, connection.serverId, connection.cid);
  const bucket = epAuthBucket(space);
  const message = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${key}` }).catch((error: unknown) => {
    if ((error as { code?: unknown }).code === 10037) return undefined;
    throw error;
  });
  if (!message) return undefined;
  return classifyAdmission({ key, seq: message.seq, data: message.data, op: message.header?.get("KV-Operation") || undefined,
    markerReason: message.header?.get("Nats-Marker-Reason") || undefined });
}

/**
 * The `{serverId, cid}` pairs recorded under one credential, read through the sealed scanner. A row
 * of a longer credential id that shares this one's prefix is skipped when its last two segments are a
 * valid `serverId.cid`; any other row that is not a valid record throws. No code deletes a `conn.` row,
 * so a `DEL`, a `PURGE` and any marker reason but the per-key TTL's own `MaxAge` throw.
 */
export async function listConnectionRecords(scanner: AuthLedgerScanner, lifecycleUid: string, credentialId: string, space: string): Promise<KickTarget[]> {
  assertScannerSpace(scanner, space);
  const prefix = connectionRecordPrefix(lifecycleUid, credentialId);
  const targets: KickTarget[] = [];
  for (const entry of await scanner.scanConnectionRecords(lifecycleUid, credentialId)) {
    if (!entry.key.startsWith(prefix)) throw new Error(`connection record: ${JSON.stringify(entry.key)} is outside ${JSON.stringify(prefix)}`);
    const target = recordTarget(lifecycleUid, credentialId, prefix, entry.key);
    if (target === undefined || classifyAdmission(entry) === undefined) continue;
    targets.push(target);
  }
  return targets;
}

/** The pair a key under the credential's prefix names; undefined when the key is a longer credential's valid record. */
function recordTarget(lifecycleUid: string, credentialId: string, prefix: string, key: string): KickTarget | undefined {
  const tail = key.slice(prefix.length).split(".");
  if (tail.length < 2) throw new Error(`connection record: ${JSON.stringify(key)} is not a valid record key`);
  const serverId = tail[tail.length - 2]!, cid = Number(tail[tail.length - 1]);
  const owner = tail.length === 2 ? credentialId : `${credentialId}.${tail.slice(0, -2).join(".")}`;
  if (connectionRecordKey(lifecycleUid, owner, serverId, cid) !== key) throw new Error(`connection record: ${JSON.stringify(key)} is not a valid record key`);
  return tail.length === 2 ? { serverId, cid } : undefined;
}

/** An expired row confers no admission; unexpected markers or bodies are unreadable evidence. */
function classifyAdmission(entry: RawScanEntry): AdmittedConnection | undefined {
  const name = JSON.stringify(entry.key);
  if (entry.markerReason === "MaxAge") {
    if (entry.op !== undefined || entry.data.length > 0) throw new Error(`connection record: ${name} claims a MaxAge expiry but is not an empty marker`);
    return undefined;
  }
  if (entry.markerReason !== undefined) throw new Error(`connection record: ${name} carries the marker reason ${JSON.stringify(entry.markerReason)}`);
  if (entry.op !== undefined) throw new Error(`connection record: ${name} was removed by ${entry.op}; nothing deletes a connection record`);
  const body = JSON.parse(new TextDecoder().decode(entry.data)) as { v?: unknown; mediatedChannels?: unknown; mediatedManagerIngress?: unknown; mediatedArtifactIngress?: unknown; generation?: unknown } | null;
  if (!body || body.v !== 1 || Object.keys(body).some(key => !["v", "mediatedChannels", "mediatedManagerIngress", "mediatedArtifactIngress", "generation"].includes(key)) ||
      [body.mediatedManagerIngress, body.mediatedArtifactIngress].some(flag => flag !== undefined && (flag !== true || body.mediatedChannels !== true || body.generation === undefined)) ||
      (body.mediatedChannels !== undefined && body.mediatedChannels !== true) || (body.generation !== undefined && typeof body.generation !== "string"))
    throw new Error(`connection record: ${name} has an unreadable admission profile`);
  return { mediatedChannels: body.mediatedChannels === true, mediatedManagerIngress: body.mediatedManagerIngress === true,
    mediatedArtifactIngress: body.mediatedArtifactIngress === true,
    ...(body.generation !== undefined ? { generation: assertGeneration(body.generation) } : {}) };
}
