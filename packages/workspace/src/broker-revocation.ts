/**
 * Revoke user keys at the broker for a self-hosted space (SPEC 13.1): the composition's `revokeAtBroker` for
 * the registration barrier.
 *
 * One writer per space account, under a per-space claim lock (`<root>/.cotal/auth/<space>.claims.lock`, or
 * an in-process lock for an injected store). Under it:
 *  1. read the newest saved account claim; add each `{ key, at }` not already revoked; re-sign; persist it
 *     with `replaceSpaceAccountAuth` (it writes only this space's account record), so every later broker
 *     render loads it;
 *  2. publish it by `pushAccountClaim` to the one proven server, on both resolvers, and require "jwt updated".
 *
 * Publication is one update in flight at a time, always answered. Before a push is sent, the lock record
 * notes it `unconfirmed` with the broker run's `server_id`. An answered push clears the note. An unanswered
 * push leaves it, and every later publication on that same broker run refuses: a request already read by the
 * server can still apply after its sender is gone, so nothing may follow it. Only a new run of the same
 * broker (a new `server_id` on the broker this space is configured for) clears it; the recovery push follows
 * the same note-before-send rule. No automatic broker restart.
 *
 * A MEMORY-resolver broker applies a pushed claim only to an account it has loaded (the caller's registration
 * executor holds a connection to the account, which loads it) and answers "jwt update skipped" otherwise,
 * which refuses here.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  acquireLockAsync, addAccountRevocations, nativeCredsAuthenticator, dialerFor, drainAndClose, mintClaimsUpdaterCreds, newIdentity,
  observeAccountLivenessWithCreds, pushAccountClaim, standaloneConnectOpts, type SecretStore, type SpaceAuth,
} from "@cotal-ai/core";
import { authDir, getSpaceAuth, replaceSpaceAccountAuth, spaceSegment, stackJournalPath } from "./auth-paths.js";
import { readLocalRecordSource } from "./local-record-source.js";
import { decodeLocalJson } from "./protected-records.js";
import { brokerUrlKey, canonicalRoot, findMesh } from "./mesh-registry.js";
import { segmentedKey } from "./space-segmentation.js";
import { readSystemSigningSeed } from "./system-signing-seed.js";

/** What the step needs from the composition. */
export interface BrokerRevocationTarget {
  space: string;
  servers: string;
  tls?: boolean;
  store: SecretStore;
  /** The caller's trust, for an injected store (its `sys.signingSeed` mints the push credential). A root on
   *  disk reads the saved trust and the retained system seed from `store` instead. */
  auth?: SpaceAuth;
  /** The membership observer credential, for the single-server proof (a CONNZ sweep). */
  observerCreds: string;
  log: (line: string) => void;
}

/** The claim locks this async context already holds, so a holder that reaches another writer (`up`'s render
 *  reaching the system rotation) re-enters rather than waits on itself. */
const heldClaimLocks = new AsyncLocalStorage<ReadonlySet<string>>();

/** Run `fn` holding `space`'s claim lock: the lock every writer of the space's account claim takes, with its
 *  read and its render, so no two re-sign it from different reads (SPEC 13.1). Re-entrant within one async
 *  context. It touches no unconfirmed-publication note: an offline writer leaves that note as it is. */
export async function withAccountClaimLock<T>(store: SecretStore, space: string, fn: () => Promise<T>): Promise<T> {
  const slot = claimSlot(store, space);
  const held = heldClaimLocks.getStore() ?? new Set<string>();
  if (held.has(slot)) return fn();
  const release = await claimLock({ space, servers: "", store, observerCreds: "", log: () => {} }).acquire();
  try { return await heldClaimLocks.run(new Set([...held, slot]), fn); } finally { release(); }
}

/** The lock's identity: the root and space for a root on disk, the coordinate and space for an injected store. */
function claimSlot(store: SecretStore, space: string): string {
  const id = store.identity;
  if (!id) throw new Error("the secret store reports no identity, so no claim lock can be placed; nothing was revoked");
  return id.kind === "fs" ? `fs\0${id.root}\0${space}` : `injected\0${id.coordinate}\0${space}`;
}

/** The note a push leaves while its outcome is unknown. */
interface Unconfirmed { v: 1; serverId: string; servers: string; pushKey: string; at: string }

const PUSH_BUDGET_MS = 30_000;
const inProcessLocks = new Map<string, Promise<void>>();

/** The injected store's key for the unconfirmed-publication note: beside the space's other material, so it
 *  outlives the process that pushed. */
const NOTE_KIND = "claims-unconfirmed.json";

/** The lock and its note, for a root on disk or an injected store. The note is durable in both. */
function claimLock(t: BrokerRevocationTarget): { acquire: () => Promise<() => void>; readNote: () => Promise<Unconfirmed | undefined>; writeNote: (n: Unconfirmed | undefined) => Promise<void> } {
  const id = t.store.identity;
  if (!id) throw new Error("the secret store reports no identity, so no claim lock can be placed; nothing was revoked");
  if (id.kind === "fs") {
    const lockPath = join(authDir(id.root), `${spaceSegment(t.space)}.claims.lock`);
    const notePath = join(authDir(id.root), `${spaceSegment(t.space)}.claims-unconfirmed.json`);
    return {
      acquire: async () => {
        mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
        const held = await acquireLockAsync(lockPath, { label: `the ${t.space} account claim`, waitMs: 60_000 });
        return () => held.release();
      },
      readNote: async () => (existsSync(notePath) ? (JSON.parse(readFileSync(notePath, "utf8")) as Unconfirmed | null) ?? undefined : undefined),
      writeNote: async (n) => {
        const tmp = `${notePath}.${randomUUID()}`;
        writeFileSync(tmp, JSON.stringify(n ?? null), { mode: 0o600 });
        renameSync(tmp, notePath);
      },
    };
  }
  const slot = `${id.coordinate}\0${t.space}`;
  return {
    acquire: async () => {
      const prior = inProcessLocks.get(slot) ?? Promise.resolve();
      let release!: () => void;
      const mine = new Promise<void>((r) => { release = r; });
      inProcessLocks.set(slot, prior.then(() => mine));
      await prior;
      return release;
    },
    readNote: async () => {
      const raw = await t.store.get(segmentedKey(NOTE_KIND, t.space));
      return raw === undefined ? undefined : (JSON.parse(raw) as Unconfirmed | null) ?? undefined;
    },
    writeNote: async (n) => {
      const key = segmentedKey(NOTE_KIND, t.space), body = JSON.stringify(n ?? null);
      await t.store.put(key, body);
      if ((await t.store.get(key)) !== body) throw new Error("the unconfirmed-publication note does not read back as written; nothing was published");
    },
  };
}

/** The proven single server's id, or a refusal: every responder declares standalone topology and exactly one
 *  replies (SPEC 13.13). A cluster is not supported by this step. */
async function provenServerId(t: BrokerRevocationTarget, accountPub: string): Promise<string> {
  const sweep = await observeAccountLivenessWithCreds({ servers: t.servers, observerCreds: t.observerCreds, accountId: accountPub, tls: t.tls === true });
  if (!sweep.singleServerProven || !sweep.provenServerId) throw new Error("the broker is not proven to be one standalone server, so a revocation cannot be confirmed on every server; nothing was revoked");
  return sweep.provenServerId;
}

/** Recovery from an unanswered publication is a new run of the SAME controlled broker, never merely a different
 *  server: the same broker address (normalised), a new `server_id`, and, on a root `cotal up` owns, that root's
 *  stack journal naming this space and that address (the broker its controller started and restarts). An
 *  injected composition's broker is its backend's own at that address. Throws naming why otherwise. */
function assertControlledReplacement(t: BrokerRevocationTarget, pending: Unconfirmed, serverId: string): void {
  const here = brokerUrlKey(t.servers);
  if (brokerUrlKey(pending.servers) !== here)
    throw new Error(`an earlier claim publication to the broker at ${pending.servers} was never answered, and this step now reaches ${t.servers}; only a new run of that same broker clears it; nothing was revoked`);
  if (pending.serverId === serverId)
    throw new Error(`an earlier claim publication to this broker run (server ${serverId}) was never answered, so it may still apply; nothing more is published until the broker is restarted (\`cotal down\` then \`cotal up\`)`);
  const id = t.store.identity;
  if (id?.kind === "fs" && !controllerOwnsBroker(id.root, t.space, here))
    throw new Error(`an earlier claim publication was never answered, and the broker at ${t.servers} is not the one this root's stack controller started for "${t.space}", so its new run cannot be shown to be that broker's restart; restart this root's own stack with \`cotal down\` then \`cotal up\`; nothing was revoked`);
}

/** Whether `root` started the broker at `serverKey` for `space`: its stack controller journal names that space
 *  and address, or (a root the earlier launcher started) this machine's registry records `space` as started by
 *  `cotal up` at this very root on that address. */
function controllerOwnsBroker(root: string, space: string, serverKey: string): boolean {
  try {
    const entry = findMesh(space);
    if (entry && entry.origin === "up" && canonicalRoot(entry.root) === canonicalRoot(root) && brokerUrlKey(entry.server) === serverKey) return true;
  } catch { /* an unreadable registry proves nothing */ }
  try {
    const bytes = readLocalRecordSource(stackJournalPath(root), 64 * 1024, true);
    if (bytes === undefined) return false;
    const j = decodeLocalJson(bytes) as { schemaVersion?: unknown; kind?: unknown; space?: unknown; server?: unknown } | null;
    return j?.schemaVersion === 1 && j.kind === "cotal-stack-controller" && j.space === space && typeof j.server === "string" && brokerUrlKey(j.server) === serverKey;
  } catch { return false; }
}

/** Whether the store is a root on disk (its saved trust is read and written there). */
const onDisk = (t: BrokerRevocationTarget): boolean => t.store.identity?.kind === "fs";

/** The trust and the system signing seed the step signs and pushes with. */
async function signingMaterial(t: BrokerRevocationTarget): Promise<{ auth: SpaceAuth; sys: { pub: string; signingSeed: string } }> {
  const auth = onDisk(t) ? await getSpaceAuth(t.store, t.space) : t.auth;
  if (!auth) throw new Error(`no trust record for space "${t.space}"; nothing was revoked`);
  if (!auth.operator.seed) throw new Error("this root holds a stripped signer (no operator seed), so it cannot re-sign the space account; nothing was revoked");
  const seed = auth.sys.signingSeed ?? (await readSystemSigningSeed(t.store, t.space))?.signingSeed;
  if (!seed) throw new Error("no system-account signing seed is retained for this space, so no push credential can be minted; nothing was revoked");
  return { auth, sys: { pub: auth.sys.pub, signingSeed: seed } };
}

/** One push of `accountJwt`, noted `unconfirmed` before it is sent and cleared only on "jwt updated". */
async function publish(t: BrokerRevocationTarget, lock: ReturnType<typeof claimLock>, sys: { pub: string; signingSeed: string }, accountPub: string, accountJwt: string, serverId: string): Promise<void> {
  const pusher = newIdentity();
  await lock.writeNote({ v: 1, serverId, servers: brokerUrlKey(t.servers), pushKey: pusher.id, at: new Date().toISOString() });
  const creds = await mintClaimsUpdaterCreds(sys, accountPub, pusher);
  const nc = await dialerFor(t.servers)({
    servers: t.servers, ...standaloneConnectOpts({ tls: t.tls === true }),
    authenticator: nativeCredsAuthenticator(creds), inboxPrefix: `_INBOX_${pusher.id}`, reconnect: false, maxReconnectAttempts: 0,
  });
  try {
    if (nc.info?.server_id !== serverId) throw new Error(`the push connection reached server ${nc.info?.server_id ?? "unknown"}, not the proven server ${serverId}`);
    await pushAccountClaim(nc, { accountJwt, expectedServerIds: [serverId], maxWaitMs: PUSH_BUDGET_MS });
  } finally {
    await drainAndClose(nc);
  }
  await lock.writeNote(undefined);
}

/** Revoke `keys` in `space`'s account at the broker. Returns only once the proven server answered "jwt updated"
 *  for a saved claim that carries every key; refuses otherwise, and an unanswered push freezes further
 *  publication on that broker run (see the module comment). */
export async function revokeUserKeysAtBroker(t: BrokerRevocationTarget, keys: readonly { key: string; at: number; raise?: true }[]): Promise<void> {
  const lock = claimLock(t);
  await withAccountClaimLock(t.store, t.space, async () => {
    const { auth, sys } = await signingMaterial(t);
    const accountPub = auth.account.pub;
    const serverId = await provenServerId(t, accountPub);
    const pending = await lock.readNote();
    if (pending) assertControlledReplacement(t, pending, serverId);
    // The newest saved claim, never older than what any earlier publication carried; at most one claim a second.
    const current = (onDisk(t) ? await getSpaceAuth(t.store, t.space) : auth)!;
    const iat = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8")).iat as number;
    while (iat(current.account.jwt) >= Math.floor(Date.now() / 1000)) await new Promise((r) => setTimeout(r, 200));
    const jwt = await addAccountRevocations(current.operator.seed, current.account.jwt, keys);
    const next: SpaceAuth = { ...current, account: { ...current.account, jwt } };
    if (onDisk(t)) await replaceSpaceAccountAuth(t.store, { space: t.space, account: next.account });
    else if (t.auth) t.auth.account.jwt = jwt;
    if (pending) t.log(`broker-revocation: the broker restarted since an unanswered publication (server ${pending.serverId} -> ${serverId}); publishing the newest saved claim`);
    await publish(t, lock, sys, accountPub, jwt, serverId);
    t.log(`broker-revocation: ${keys.length} key(s) revoked in ${t.space}'s account; server ${serverId} applied it`);
  });
}
