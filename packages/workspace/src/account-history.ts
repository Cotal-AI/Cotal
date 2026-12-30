/**
 * The trust chains a space's account held on this root before a revocation re-signed it.
 *
 * Recording rule: a writer that re-signs the account claim only to revoke keys records, under the space's claim
 * lock and before it writes, the `cotal-space-auth-root/v1` hash of the record as it was (`sha256`) and of the
 * record it is about to write (`next`). Nothing else records: not a system or signing-key rotation, a first
 * setup, or any other trust write.
 *
 * A full backup whose hash is a recorded `sha256` restores when the entries from it lead, each `next` to the
 * following `sha256`, to the current hash. `next` is what makes a rotation refuse: a revocation followed by a
 * rotation leaves the backup's hash in the history, but the rotated chain is no entry's `next`.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mkSecretDir, writeSecretFileAtomic, type SpaceAuth } from "@cotal-ai/core";
import { authDir, spaceSegment } from "./auth-paths.js";

/** The most superseded chains kept per space; older ones are dropped. */
const ACCOUNT_HISTORY_LIMIT = 64;
/** The largest history file read. A full history of {@link ACCOUNT_HISTORY_LIMIT} entries is about 13 KB. */
const ACCOUNT_HISTORY_MAX_BYTES = 64 * 1024;

interface Superseded { sha256: string; next: string; at: string }
interface AccountHistory { v: 1; space: string; account: string; superseded: Superseded[] }

const HEX64 = /^[0-9a-f]{64}$/;
const historyPath = (root: string, space: string) => join(authDir(root), spaceSegment(space), "account-history.json");

/** `cotal-space-auth-root/v1`: the hash a full backup records for a static space's validated trust chain. */
export function spaceAuthRootChainSha256(auth: SpaceAuth): string {
  return createHash("sha256").update(JSON.stringify({
    version: "cotal-space-auth-root/v1",
    space: auth.space,
    operatorJwt: auth.operator.jwt,
    account: {
      pub: auth.account.pub,
      jwt: auth.account.jwt,
      signingPub: auth.account.signingPub,
    },
    system: { pub: auth.sys.pub, jwt: auth.sys.jwt },
  })).digest("hex");
}

/** The history file's text, read through one descriptor that follows no link: a regular file this user owns, mode
 *  0600 and at most {@link ACCOUNT_HISTORY_MAX_BYTES}. On win32, as `openPrivate` there, owner and mode are not
 *  checked. Throws otherwise. */
function readPrivateHistory(path: string): string {
  const win = process.platform === "win32";
  const fd = openSync(path, constants.O_RDONLY | (win ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error("not a regular file");
    if (!win && (info.uid !== process.getuid!() || (info.mode & 0o777) !== 0o600)) throw new Error("not private to this user");
    if (info.size > ACCOUNT_HISTORY_MAX_BYTES) throw new Error("too large");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** The history as written, or `undefined` when there is none or it does not read as a private record. */
function readHistory(path: string): AccountHistory | undefined {
  try {
    const o = JSON.parse(readPrivateHistory(path)) as Partial<AccountHistory> | null;
    if (!o || o.v !== 1 || typeof o.space !== "string" || typeof o.account !== "string" || !Array.isArray(o.superseded)) return undefined;
    if (!o.superseded.every((e) => e && HEX64.test(e.sha256) && HEX64.test(e.next) && typeof e.at === "string")) return undefined;
    return { v: 1, space: o.space, account: o.account, superseded: o.superseded };
  } catch {
    return undefined;
  }
}

/** Record the transition before the account write, under the space's claim lock. Keep the newest
 *  {@link ACCOUNT_HISTORY_LIMIT} entries for this account. A persistence failure returns false;
 *  the caller must still revoke. */
export function recordSupersededAccount(root: string, before: SpaceAuth, after: SpaceAuth): boolean {
  const path = historyPath(root, before.space);
  const prior = readHistory(path);
  const kept = prior && prior.space === before.space && prior.account === before.account.pub ? prior.superseded : [];
  const entry: Superseded = { sha256: spaceAuthRootChainSha256(before), next: spaceAuthRootChainSha256(after), at: new Date().toISOString() };
  const history: AccountHistory = { v: 1, space: before.space, account: before.account.pub, superseded: [...kept, entry].slice(-ACCOUNT_HISTORY_LIMIT) };
  const contents = JSON.stringify(history);
  try {
    mkSecretDir(join(authDir(root), spaceSegment(before.space)));
    writeSecretFileAtomic(path, contents);
    return true;
  } catch {
    return false;
  }
}

/** How many revocations of `account` this root recorded since the last chain `from` accepts, when each of them
 *  leads to the next and the last to `currentSha256`; `undefined` otherwise. */
export function laterRevocations(root: string, space: string, account: string, from: (sha256: string) => boolean, currentSha256: string): number | undefined {
  const history = readHistory(historyPath(root, space));
  if (!history || history.space !== space || history.account !== account) return undefined;
  // The last entry for that chain: one recorded before a write that then failed is followed by the retry's.
  const start = history.superseded.findLastIndex((e) => from(e.sha256));
  if (start < 0) return undefined;
  const path = history.superseded.slice(start);
  for (let i = 0; i < path.length; i++)
    if (path[i]!.next !== (i + 1 < path.length ? path[i + 1]!.sha256 : currentSha256)) return undefined;
  return path.length;
}
