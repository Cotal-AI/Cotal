/**
 * The applied-claim record (SPEC 13.1): what the last confirmed claim push of a space applied. The broker step
 * writes it under the space's claim lock, after the proven server answered "jwt updated" and before the
 * unconfirmed-publication note is cleared. It holds the public account claim JWT, the proven server's id and
 * the push's own one-shot key, and no seed or credential.
 *
 * A missing, older or unreadable record reads as "not confirmed": nothing refuses on it.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountRevocations, isUserNkey, type SecretStore } from "@cotal-ai/core";
import { authDir, spaceSegment } from "./auth-paths.js";
import { segmentedKey } from "./space-segmentation.js";

/** One confirmed push: the claim it carried, the server that applied it, and the push connection's key. */
export interface AppliedClaim {
  v: 1;
  accountJwt: string;
  serverId: string;
  pushKey: string;
}

const KIND = "claims-applied.json";

const fileOf = (root: string, space: string) => join(authDir(root), `${spaceSegment(space)}.${KIND}`);

/** Record a confirmed push. Call only under the space's claim lock and only after "jwt updated". */
export async function writeAppliedClaim(store: SecretStore, space: string, applied: Omit<AppliedClaim, "v">): Promise<void> {
  const body = JSON.stringify({ v: 1, accountJwt: applied.accountJwt, serverId: applied.serverId, pushKey: applied.pushKey } satisfies AppliedClaim);
  const id = store.identity;
  if (id?.kind === "fs") {
    const path = fileOf(id.root, space);
    mkdirSync(authDir(id.root), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${randomUUID()}`;
    writeFileSync(tmp, body, { mode: 0o600 });
    renameSync(tmp, path);
    return;
  }
  const key = segmentedKey(KIND, space);
  await store.put(key, body);
  if ((await store.get(key)) !== body) throw new Error("the applied-claim record does not read back as written");
}

/** Whether an unconfirmed-publication note naming the broker run `serverId` was in fact answered: the record
 *  carries the note's own push key and that run's server id. A push key names one attempt, so a record of an
 *  earlier push, even of the same claim bytes, never matches. */
export async function noteAnswered(store: SecretStore, space: string, note: { serverId: string; pushKey: string }, serverId: string): Promise<boolean> {
  if (note.serverId !== serverId) return false;
  const applied = await readAppliedClaim(store, space);
  return applied !== undefined && applied.serverId === serverId && applied.pushKey === note.pushKey;
}

/** The last confirmed push of `space`, or `undefined` when there is none or it does not read. A reader that
 *  needs it to be the last push by any writer of this root holds the space's claim lock while it reads. */
export async function readAppliedClaim(store: SecretStore, space: string): Promise<AppliedClaim | undefined> {
  try {
    const id = store.identity;
    let raw: string | undefined;
    if (id?.kind === "fs") {
      const path = fileOf(id.root, space);
      raw = existsSync(path) ? readFileSync(path, "utf8") : undefined;
    } else raw = await store.get(segmentedKey(KIND, space));
    if (raw === undefined) return undefined;
    const o = JSON.parse(raw) as Partial<AppliedClaim> | null;
    if (!o || o.v !== 1 || typeof o.accountJwt !== "string" || !o.accountJwt || typeof o.serverId !== "string" || !o.serverId
      || typeof o.pushKey !== "string" || !isUserNkey(o.pushKey)) return undefined;
    // A claim every reader decodes: one that does not decode is a record that does not read.
    accountRevocations(o.accountJwt);
    return { v: 1, accountJwt: o.accountJwt, serverId: o.serverId, pushKey: o.pushKey };
  } catch {
    return undefined;
  }
}
