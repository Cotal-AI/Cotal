/** The credential of a service that stores files and gives each to one agent (SPEC 13.23 "Service callers"), and
 *  the rights row that lets it. The file service answers a caller only while that row is live, so closing
 *  the row ends the service's access at once, also for a credential that has not expired. */
import { Kvm, type KV, type KvEntry } from "@nats-io/kv";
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

/** `openFileSharer` was refused. Nothing was written and no credential was made. */
export class FileSharerRefused extends Error {
  constructor(readonly code: "closed" | "not-a-file-sharer", message: string) { super(message); }
}

/** Open a file sharer, or renew the credential of one that is open, and return a credential for `identity`
 *  that is valid for one hour. It can store a file, share it with one agent and end that share. A closed
 *  lifecycle is refused for good. Pass this call as an endpoint's `creds` source to renew in time. */
export async function openFileSharer(sharer: FileSharer, identity: Identity): Promise<string> {
  await withRow(sharer, async (kv, key) => {
    let lost: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      const row = await kv.get(key);
      const state = stateOf(row);
      if (state === "closed") throw new FileSharerRefused("closed", `the file sharer ${key} is closed; open a new lifecycle`);
      if (state === "other") throw new FileSharerRefused("not-a-file-sharer", `${key} holds the read rights of an agent; a file sharer needs a name of its own`);
      const next: AclRecord = { allowSubscribe: [], issuedAllowSubscribe: [], revision: (row?.json<AclRecord>().revision ?? 0) + 1, updatedAt: Date.now() };
      // Not `kv.create`, which writes over the mark that a close leaves. At this revision only the state just read is replaced.
      try { return void await kv.put(key, new TextEncoder().encode(JSON.stringify(next)), { previousSeq: row?.revision ?? 0 }); }
      catch (e) { if (!isCasLoss(e)) throw e; lost = e; }
    }
    throw new Error(`the file sharer ${key} kept changing while it was opened; try again`, { cause: lost });
  });
  return mintCreds(sharer.auth, identity, "file-sharer", { principal: { owner: DEV_OWNER, actor: sharer.actor }, lifecycleUid: sharer.lifecycleUid });
}

/** Close a file sharer for good and return once the broker confirmed it. The file service then refuses its next
 *  command. One that began before may still finish, and files it shared stay with their recipients. Closing again does
 *  the same, and closing one that was never opened keeps it from being opened later. */
export function closeFileSharer(sharer: FileSharer): Promise<void> {
  return withRow(sharer, (kv, key) => kv.purge(key));
}

/** What the broker holds for this lifecycle. */
export function fileSharerState(sharer: FileSharer): Promise<FileSharerState> {
  return withRow(sharer, async (kv, key) => {
    const state = stateOf(await kv.get(key));
    if (state === "other") throw new FileSharerRefused("not-a-file-sharer", `${key} holds the read rights of an agent`);
    return state;
  });
}

function stateOf(row: KvEntry | null): FileSharerState | "other" {
  if (!row) return "never-opened";
  if (row.operation !== "PUT") return "closed";
  try {
    const { allowSubscribe, issuedAllowSubscribe } = row.json<AclRecord>();
    return allowSubscribe.length === 0 && issuedAllowSubscribe?.length === 0 ? "open" : "other";
  } catch { return "other"; }
}

/** Run `act` on this lifecycle's row, over a credential that reaches no other lifecycle's. */
async function withRow<T>({ auth, servers, tls, actor, lifecycleUid }: FileSharer, act: (kv: KV, key: string) => Promise<T>): Promise<T> {
  const { key } = principalKey(DEV_OWNER, actor);
  const creds = await mintCreds(auth, newIdentity(), "deprovisioner", { deprovisionTarget: { principal: key, lifecycleUid } });
  const nc = await connectOperation(servers, { creds, tls, space: auth.space }, { maxReconnectAttempts: 0, timeout: 5_000 });
  try { return await act(await new Kvm(nc).open(aclBucket(auth.space), { allow_direct: true }), aclKey(key, lifecycleUid)); }
  finally { await drainAndClose(nc); }
}
