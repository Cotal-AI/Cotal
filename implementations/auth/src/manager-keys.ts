/**
 * Which user keys the authority plane signed a person's Manager credentials for, and until when
 * (SPEC 13.1 "Remote manager-service authority"): one row per key in the auth store.
 *
 * The plane writes the row before the credential leaves it and then reads the instance's gate again.
 * The end of a person's Manager instances retires the gates first and reads the rows after that, so a
 * credential signed meanwhile is in the rows or was never released. A row authorizes nothing.
 */
import {
  EpEnvelopeError, assertInboxConnId, assertLifecycleToken, epAuthBucket, isCasLoss, isUserNkey, parsePrincipalKey, principalFromTags,
  serveIssuanceGateKv, STANDING_RENEWABLE_TTL_SEC,
} from "@cotal-ai/core";
import { jetstream } from "@nats-io/jetstream";
import { Kvm, type KV, type KvEntry } from "@nats-io/kv";
import type { NatsConnection } from "@nats-io/transport-node";
import { decodeJwt } from "jose";
import { openAuthorityClient, type AuthorityClientOpts } from "./authority-client.js";
import { assertManagerGateNotRetired } from "./retained-manager-validation.js";

/** No credential of a Manager is signed for longer than this. */
export const MANAGER_CREDENTIAL_MAX_SEC = STANDING_RENEWABLE_TTL_SEC;
/** What two clocks may differ by, and what a stopped plane may still have had in flight. */
export const MANAGER_KEY_MARGIN_SEC = 60;
/** How long a row stays after its key's last expiry. */
const KEEP_EXPIRED_SEC = 60 * 60;

/** The time from which every credential of a Manager has its row, and the plane that last said so. */
const SINCE = "epkey.since";

/** A key's row is `epkey.manager.<instanceId>.<user public key>`. */
export const MANAGER_KEY_PREFIX = "epkey.manager.";

/** Beside an instance's keys: the row that says whose the instance is. No user key is spelled like it. */
export const MANAGER_OWNER_ROW = "owner";

/** `exp` is the latest expiry signed on the key. */
export interface ManagerKeyRow {
  v: 1;
  principal: string;
  exp: number;
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const nowSec = (): number => Math.floor(Date.now() / 1000);
const isTime = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

function closedRow(entry: KvEntry, fields: string): Record<string, unknown> | undefined {
  let row: unknown;
  try { row = JSON.parse(dec.decode(entry.value)); } catch { return undefined; }
  if (row === null || typeof row !== "object" || Array.isArray(row)) return undefined;
  const o = row as Record<string, unknown>;
  return o.v === 1 && Object.keys(o).sort().join(",") === fields ? o : undefined;
}

/** The row an entry holds, or `undefined` when it does not validate. */
export function parseManagerKeyRow(entry: KvEntry): ManagerKeyRow | undefined {
  const o = closedRow(entry, "exp,principal,v");
  if (!o || !isTime(o.exp) || typeof o.principal !== "string" || parsePrincipalKey(o.principal) === null) return undefined;
  return { v: 1, principal: o.principal, exp: o.exp };
}

/** The owner that an instance's own row names, or `undefined` when it does not validate or is not there. */
export function parseManagerOwnerRow(entry: KvEntry | null): string | undefined {
  const o = entry?.operation === "PUT" ? closedRow(entry, "owner,v") : undefined;
  return typeof o?.owner === "string" ? o.owner : undefined;
}

/** `generation` is the plane claim (SPEC 13.13) of the last plane that wrote the rows. */
function sinceOf(entry: KvEntry | null): { at: number; generation: number } | undefined {
  const o = entry?.operation === "PUT" ? closedRow(entry, "at,generation,v") : undefined;
  return o && isTime(o.at) && isTime(o.generation) ? { at: o.at, generation: o.generation } : undefined;
}

/** The recorded start of the rows, or `undefined` when the store names none that validates. */
export async function managerKeysSince(kv: KV): Promise<number | undefined> {
  return sinceOf(await kv.get(SINCE))?.at;
}

/** Whose instance this is, as the authority plane authenticated it. A Manager may write its own gate, so
 *  what a gate says about its owner is no answer to this. A row from before the recorded start came back
 *  with an older copy of the store and counts as none. */
export async function recordedManagerOwner(kv: KV, instanceId: string): Promise<string | undefined> {
  const entry = await kv.get(`${MANAGER_KEY_PREFIX}${assertLifecycleToken(instanceId, "instanceId")}.${MANAGER_OWNER_ROW}`);
  const since = await managerKeysSince(kv);
  if (entry === null || since === undefined || entry.created.getTime() / 1000 + MANAGER_KEY_MARGIN_SEC < since) return undefined;
  return parseManagerOwnerRow(entry);
}

/** Every plane takes the claim one generation after the plane before it. So a generation that is
 *  missing here was a plane that wrote no rows, and the rows count from now on. */
async function continueManagerKeys(kv: KV, generation: number): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const entry = await kv.get(SINCE), held = sinceOf(entry);
    const at = held?.generation === generation - 1 ? held.at : nowSec();
    try { await kv.put(SINCE, enc.encode(JSON.stringify({ v: 1, at, generation })), { previousSeq: entry?.revision ?? 0 }); return; }
    catch (error) { if (!isCasLoss(error)) throw error; }
  }
  throw new EpEnvelopeError("conflict", "recording the start of the Manager key rows lost repeated CAS attempts; retry");
}

/** A host calls this after it put an older copy of the space's auth store back, before a plane opens
 *  on it. A credential signed after that copy has no row, so the rows count from the next plane on. */
export async function forgetManagerKeysSince(opts: Pick<AuthorityClientOpts, "space" | "server" | "dataAccount" | "log" | "onConnection">): Promise<void> {
  const { space, server, dataAccount, log, onConnection } = opts;
  const client = await openAuthorityClient({
    server, space, dataAccount, log, onConnection, label: `cotal:manager-keys-restored:${space}`, noReconnect: true, grants: (id) => managerKeysSinceGrants(space, id),
  });
  try { await (await new Kvm(client.nc).open(epAuthBucket(space), { allow_direct: false })).delete(SINCE); }
  finally { await client.close(); }
}

export function managerKeysSinceGrants(space: string, connId: string): { publish: string[]; subscribe: string[] } {
  return { publish: [`$KV.${epAuthBucket(space)}.${SINCE}`], subscribe: [`_INBOX_${assertInboxConnId(connId)}.>`] };
}

/** Records the key of every credential just signed for this instance and the instance's owner, then proves
 *  that its gate is not retired. The credentials leave the plane only after it returns. */
export type ManagerKeyRecorder = (owner: string, instanceId: string, credentials: readonly { jwt: string }[]) => Promise<void>;

/** Open the auth store for Manager issuance. The plane calls this right after it took the plane claim
 *  at `generation`, so no other plane issues any more. */
export async function openManagerIssuanceStore(nc: NatsConnection, space: string, generation: number, log: (line: string) => void): Promise<{ authKv: KV; recordManagerKeys: ManagerKeyRecorder }> {
  const authKv = await new Kvm(nc).open(epAuthBucket(space));
  await continueManagerKeys(authKv, generation);
  return { authKv, recordManagerKeys: managerKeyRecorder(nc, authKv, space, log) };
}

export function managerKeyRecorder(nc: NatsConnection, authKv: KV, space: string, log: (line: string) => void): ManagerKeyRecorder {
  const js = jetstream(nc), damaged = new Set<string>();
  /** Raise the key's row to `row.exp`. A lost write reads again; a later expiry already there stays. */
  const raise = async (key: string, row: ManagerKeyRow): Promise<void> => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const entry = await authKv.get(key);
      if (entry?.operation === "PUT") {
        const held = parseManagerKeyRow(entry);
        if (!held) throw new EpEnvelopeError("internal", `the Manager key row ${key} does not validate (SPEC 13.1)`);
        if (held.principal !== row.principal)
          throw new EpEnvelopeError("permission-denied", `the Manager key row ${key} belongs to ${held.principal}, not ${row.principal}; one nkey never serves two principals`);
        if (held.exp >= row.exp) return;
      }
      try {
        await js.publish(`$KV.${epAuthBucket(space)}.${key}`, enc.encode(JSON.stringify(row)), {
          expect: { lastSubjectSequence: entry?.revision ?? 0 },
          ttl: `${Math.max(1, row.exp - nowSec() + KEEP_EXPIRED_SEC)}s`,
        });
        return;
      } catch (error) {
        if (!isCasLoss(error)) throw error;
      }
    }
    throw new EpEnvelopeError("conflict", `recording the Manager key ${key} lost repeated CAS attempts; retry`);
  };
  /** The instance's owner row has no expiry: it still answers once the rows of all its keys are gone. It is
   *  written once. One that does not validate says nothing, which stops no signing. */
  const recordOwner = async (key: string, instanceId: string, owner: string): Promise<void> => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const entry = await authKv.get(key), held = parseManagerOwnerRow(entry);
      if (held === owner) return;
      if (held !== undefined) throw new EpEnvelopeError("permission-denied", `Manager instance ${instanceId} is recorded for ${held}, not ${owner}`);
      if (entry?.operation === "PUT") {
        if (!damaged.has(key)) log(`manager-keys: the owner row ${key} does not validate; it is left as it is, and nothing says whose the instance was once it ended`);
        damaged.add(key);
        return;
      }
      try { await authKv.put(key, enc.encode(JSON.stringify({ v: 1, owner })), { previousSeq: entry?.revision ?? 0 }); return; }
      catch (error) { if (!isCasLoss(error)) throw error; }
    }
    throw new EpEnvelopeError("conflict", `recording the owner of Manager instance ${instanceId} lost repeated CAS attempts; retry`);
  };
  return async (owner, instanceId, credentials) => {
    const prefix = `${MANAGER_KEY_PREFIX}${assertLifecycleToken(instanceId, "instanceId")}.`;
    const latest = nowSec() + MANAGER_CREDENTIAL_MAX_SEC + MANAGER_KEY_MARGIN_SEC;
    await recordOwner(`${prefix}${MANAGER_OWNER_ROW}`, instanceId, owner);
    // What a row says is read from the signed JWT, never from the request.
    await Promise.all(credentials.map(async ({ jwt }) => {
      const claims = decodeJwt(jwt) as { sub?: string; exp?: number; nats?: { tags?: string[] } };
      const principal = principalFromTags(claims.nats?.tags);
      if (!isUserNkey(claims.sub) || !isTime(claims.exp) || claims.exp > latest || principal === null || parsePrincipalKey(principal)?.owner !== owner)
        throw new EpEnvelopeError("internal", `a credential of Manager instance ${instanceId} names no key, bounded expiry and principal of its owner`);
      await raise(`${prefix}${claims.sub}`, { v: 1, principal, exp: claims.exp });
    }));
    const gate = await serveIssuanceGateKv(authKv, space, { endpoint: "manager", instanceId }).observe();
    if (!gate) throw new EpEnvelopeError("failed-precondition", `manager-service issuance found no gate for instance ${instanceId}`);
    assertManagerGateNotRetired(gate, instanceId, "manager-service issuance");
  };
}
