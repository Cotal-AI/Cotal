/** The credential of a service that stores files and gives each to one agent (SPEC 13.23 "Service callers"), and
 *  the rights row that lets it. The file service answers a caller only while that row is live, so closing
 *  the row ends the service's access at once, also for a credential that has not expired. */
import { jetstream } from "@nats-io/jetstream";
import { Kvm, type KV, type KvEntry } from "@nats-io/kv";
import { headers, type NatsConnection } from "@nats-io/transport-node";
import { drainAndClose } from "./connection-cleanup.js";
import { isCasLoss } from "./endpoint-records.js";
import { newIdentity, type Identity } from "./identity.js";
import { mintCreds, type SpaceAuth } from "./provision.js";
import { connectOperation } from "./standalone-connect.js";
import { aclBucket, aclKey, DEV_OWNER, principalKey } from "./subjects.js";
import type { AclRecord } from "./types.js";

/** One file sharer. It runs under the owner {@link DEV_OWNER}, which no sign-in gives, so no person, agent or chat of
 *  a signed-in space can have its name. The caller chooses `actor` and `lifecycleUid` and records both before it opens. */
export interface FileSharer {
  auth: SpaceAuth;
  servers: string;
  tls: boolean;
  /** Best a name of its own for each lifecycle: the file service refuses every caller whose name has two open ones, and
   *  a restored backup can bring back one that was closed. */
  actor: string;
  /** From `mintLifecycleUid`. Closing is final: after it, take a new one. */
  lifecycleUid: string;
}

export type FileSharerState = "open" | "closed" | "never-opened";

/** The lifecycle was closed for good (only opening it says so), or its row is not a file sharer's, as an agent's is not.
 *  The row was not changed, and no credential was returned. */
export class FileSharerRefused extends Error {
  constructor(readonly code: "closed" | "not-a-file-sharer", message: string) { super(message); }
}

/** Open a file sharer, or renew the credential of one that is open, and return a credential for `identity`
 *  that is valid for one hour. It can store a file, share it with one agent and end that share. A closed
 *  lifecycle is refused for good. Pass this call as an endpoint's `creds` source to renew in time. */
export async function openFileSharer(sharer: FileSharer, identity: Identity): Promise<string> {
  // Signed first, which needs no broker, so that a refused identity leaves the lifecycle as it was.
  const creds = await mintCreds(sharer.auth, identity, "file-sharer", { principal: { owner: DEV_OWNER, actor: sharer.actor }, lifecycleUid: sharer.lifecycleUid });
  await changeRow(sharer, async (kv, key, row) => {
    if (row && removed(row)) throw new FileSharerRefused("closed", `the file sharer ${key} is closed; open a new lifecycle`);
    await putRow(kv, key, row);
  });
  return creds;
}

/** Close a file sharer for good and return once the broker confirmed it. The file service then refuses its next
 *  command. One that began before may still finish, and files it shared stay with their recipients. Closing again does
 *  the same, and closing one that was never opened keeps it from being opened later. An agent's lifecycle is refused. */
export function closeFileSharer(sharer: FileSharer): Promise<void> {
  return changeRow(sharer, async (kv, key, row, nc) => {
    if (row && removed(row)) return;
    // What `kv.purge` writes. That one drops the condition when no row was there, and would then remove one written since.
    const mark = headers();
    mark.set("KV-Operation", "PURGE");
    mark.set("Nats-Rollup", "sub");
    mark.set("Nats-Expected-Last-Subject-Sequence", String(row?.revision ?? 0));
    await jetstream(nc).publish(`$KV.${aclBucket(sharer.auth.space)}.${key}`, "", { headers: mark });
  });
}

/** What the broker holds for this lifecycle. On a clustered broker the answer can be a moment old. Opening and closing
 *  do not rely on it: each writes only over the row it read. */
export function fileSharerState(sharer: FileSharer): Promise<FileSharerState> {
  return withRow(sharer, async (kv, key) => {
    const row = await readRow(kv, key);
    return !row ? "never-opened" : removed(row) ? "closed" : "open";
  });
}

/** As every reader of these rows judges it: one under an operation that nobody knows is live. */
const removed = (row: KvEntry): boolean => row.operation === "DEL" || row.operation === "PURGE";

/** This lifecycle's row, or its mark after a close. An agent that reads no channel has the same empty lists, so only
 *  {@link AclRecord.fileSharer} says that the row is a file sharer's. */
async function readRow(kv: KV, key: string): Promise<KvEntry | null> {
  const row = await kv.get(key);
  if (!row || removed(row)) return row;
  let own = false;
  try { own = row.json<AclRecord>().fileSharer === true; } catch { /* unreadable: not this service's */ }
  if (!own) throw new FileSharerRefused("not-a-file-sharer", `the rights row of ${key} is not a file sharer's; a file sharer needs a name that no agent has`);
  return row;
}

/** Write the row of an open file sharer over exactly `row`. Not `kv.create`, which writes over the mark of a close. */
function putRow(kv: KV, key: string, row: KvEntry | null): Promise<number> {
  const next: AclRecord = { allowSubscribe: [], issuedAllowSubscribe: [], fileSharer: true, revision: (row?.json<AclRecord>().revision ?? 0) + 1, updatedAt: Date.now() };
  return kv.put(key, new TextEncoder().encode(JSON.stringify(next)), { previousSeq: row?.revision ?? 0 });
}

/** Run `act` on the row just read, and again when the row changed in between. */
function changeRow(sharer: FileSharer, act: (kv: KV, key: string, row: KvEntry | null, nc: NatsConnection) => Promise<unknown>): Promise<void> {
  return withRow(sharer, async (kv, key, nc) => {
    let lost: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      try { return void await act(kv, key, await readRow(kv, key), nc); }
      catch (e) { if (!isCasLoss(e)) throw e; lost = e; }
    }
    throw new Error(`the file sharer ${key} kept changing; try again`, { cause: lost });
  });
}

/** Run `act` on this lifecycle's row, over a credential that reaches no other lifecycle's. */
async function withRow<T>({ auth, servers, tls, actor, lifecycleUid }: FileSharer, act: (kv: KV, key: string, nc: NatsConnection) => Promise<T>): Promise<T> {
  const { key } = principalKey(DEV_OWNER, actor);
  const creds = await mintCreds(auth, newIdentity(), "deprovisioner", { deprovisionTarget: { principal: key, lifecycleUid } });
  const nc = await connectOperation(servers, { creds, tls, space: auth.space }, { maxReconnectAttempts: 0, timeout: 5_000 });
  try { return await act(await new Kvm(nc).open(aclBucket(auth.space), { allow_direct: true }), aclKey(key, lifecycleUid), nc); }
  finally { await drainAndClose(nc); }
}
