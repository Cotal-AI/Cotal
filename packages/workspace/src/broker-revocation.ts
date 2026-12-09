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
 * notes it `unconfirmed` with the broker run's `server_id`. An answered push writes the applied-claim record
 * (`claims-applied.ts`) and then clears the note; a note that record answers is cleared by the next step. An unanswered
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
  accountRevocations, acquireLockAsync, addAccountRevocations, isUserNkey, nativeCredsAuthenticator, dialerFor, drainAndClose, mintClaimsUpdaterCreds, newIdentity,
  observeAccountLivenessWithCreds, pushAccountClaim, standaloneConnectOpts, type SecretStore, type SpaceAuth,
} from "@cotal-ai/core";
import { assertSingleSpaceBroker, authDir, getSpaceAuth, replaceSpaceAccountAuth, spaceSegment, stackJournalPath } from "./auth-paths.js";
import { noteAnswered, writeAppliedClaim } from "./claims-applied.js";
import { readLocalRecordSource } from "./local-record-source.js";
import { decodeLocalJson } from "./protected-records.js";
import { brokerUrlKey, canonicalRoot, findMesh } from "./mesh-registry.js";
import { NATS_PIDFILE } from "./local-process.js";
import { assertRecordIdentity, loopbackListeners, verifyIdentityPin, type ProcessIdentityRecord } from "./pid.js";
import { segmentedKey } from "./space-segmentation.js";
import { assertSeedForSystemAccount, readSystemSigningSeed, retainedSeedForSystemAccount, systemSigningSeedKey } from "./system-signing-seed.js";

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
  /** An injected composition's proof that `serverId` is a new run of the broker it controls and that the run an
   *  unanswered publication went to is over (its backend replaced that broker). Without it, an injected
   *  composition never recovers from an unanswered publication by itself. A root on disk proves this from its
   *  own process records instead. */
  provesBrokerReplacement?: (pending: { serverId: string; servers: string }, serverId: string) => Promise<boolean>;
  /** The composition's own push-or-skip decision, made under the claim lock once any unanswered publication is
   *  settled and before the claim is re-signed: a reason skips the push and revokes nothing; `undefined` pushes. */
  skipReason?: (ctx: { savedClaimJwt: string; serverId: string }) => Promise<string | undefined>;
  /** Runs inside the claim lock, immediately before the unconfirmed note is written and the claim is sent.
   *  A throw writes no note and sends nothing; the re-signed claim is already saved, and the next push
   *  carries it. */
  beforePublish?: () => void;
}

/** What the step did: it published a claim the proven server applied, or a {@link BrokerRevocationTarget.skipReason}
 *  skipped it. */
export type BrokerRevocationOutcome = { applied: true; accountJwt: string } | { skipped: string };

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
interface Unconfirmed {
  v: 1; serverId: string; servers: string; pushKey: string; at: string;
  /** On a root on disk, the owned broker process (pid and start token) the push went to, from the root's records. */
  broker?: ProcessIdentityRecord;
}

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
    const notePath = noteLocation(id.root, t.space);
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

/** The proven single server's id and, where its replies carry it, its own clock; or a refusal: every responder
 *  declares standalone topology and exactly one replies (SPEC 13.13). A cluster is not supported by this step. */
async function provenServer(t: BrokerRevocationTarget, accountPub: string): Promise<{ serverId: string; serverNow?: number }> {
  const sweep = await observeAccountLivenessWithCreds({ servers: t.servers, observerCreds: t.observerCreds, accountId: accountPub, tls: t.tls === true });
  if (!sweep.singleServerProven || !sweep.provenServerId) throw new Error("the broker is not proven to be one standalone server, so a revocation cannot be confirmed on every server; nothing was revoked");
  return { serverId: sweep.provenServerId, ...(sweep.provenServerNow !== undefined ? { serverNow: sweep.provenServerNow } : {}) };
}

/** Recovery from an unanswered publication is a new run of the SAME controlled broker, never merely a different
 *  server. Every case needs the same broker address (normalised) and a new `server_id`. Then:
 *   - a root on disk: the push went to an owned broker process its records pinned (pid and start token, kept in
 *     the note), that process is gone (exited, or its pid reused), and the root's records now pin a different
 *     process that is alive: the broker this root started for this space at this address. Stale records refuse:
 *     a record whose process is not alive, or one still naming the old process;
 *   - an injected composition: its own `provesBrokerReplacement` answers true. Without one it never recovers.
 *  Throws naming why otherwise. */
async function assertControlledReplacement(t: BrokerRevocationTarget, pending: Unconfirmed, serverId: string): Promise<void> {
  const here = brokerUrlKey(t.servers);
  if (brokerUrlKey(pending.servers) !== here)
    throw new Error(`an earlier claim publication to the broker at ${pending.servers} was never answered, and this step now reaches ${t.servers}; only a new run of that same broker clears it; nothing was revoked`);
  if (pending.serverId === serverId)
    throw new Error(`an earlier claim publication to this broker run (server ${serverId}) was never answered, so it may still apply; nothing more is published until the broker is restarted (\`cotal down\` then \`cotal up\`)`);
  const id = t.store.identity;
  if (id?.kind !== "fs") {
    if (!t.provesBrokerReplacement || !(await t.provesBrokerReplacement({ serverId: pending.serverId, servers: pending.servers }, serverId)))
      throw new Error(`an earlier claim publication to server ${pending.serverId} was never answered, and this composition has not proven that server ${serverId} is a new run of the broker it controls with the old run over; nothing was revoked. Clear the note only once that broker run is known to be over`);
    return;
  }
  const refuse = (why: string) => new Error(`an earlier claim publication was never answered, and ${why}, so the new broker run cannot be shown to be this root's own broker restarted with the old run over; restart this root's own stack with \`cotal down\` then \`cotal up\`; nothing was revoked`);
  // Binding a broker run to its process reads the listening socket's holder, which only a loopback address on
  // Linux can show. Elsewhere recovery is never proven, and says so.
  if (!listenerProvable(t.servers))
    throw new Error(`an earlier claim publication was never answered, and on this host the process serving ${t.servers} cannot be identified (it needs a loopback address on Linux), so no new broker run can be shown to be this root's own broker restarted; nothing was revoked. Once that broker run is known to be over, remove ${noteLocation(id.root, t.space)} to allow publication again`);
  if (!pending.broker) throw refuse("the root's records named no owned broker process when that push was sent");
  const old = assertRecordIdentity(pending.broker).kind;
  if (old !== "gone" && old !== "mismatch") throw refuse(`the broker process the push went to (pid ${pending.broker.pid}) ${old === "match" ? "is still running" : "cannot be shown to have exited"}`);
  const now = ownedBrokerProcess(id.root, t.space, here);
  if (!now) throw refuse(`this root's records name no owned broker for "${t.space}" at ${t.servers}`);
  if (now.pid === pending.broker.pid && now.token === pending.broker.token) throw refuse("this root's records still name the broker process the push went to");
  if (assertRecordIdentity(now).kind !== "match") throw refuse(`the broker process this root's records name (pid ${now.pid}) is not running`);
  if (!servesAddress(now.pid, t.servers)) throw refuse(`the broker process this root's records name (pid ${now.pid}) is not the process listening at ${t.servers}, which answered as server ${serverId}`);
}

/** The owned broker process, only when its records' pin is live and it is the very process listening at the
 *  address the step dials (and so the one whose run answered); `undefined` otherwise, which leaves the note
 *  without a process and any later recovery refused. */
function servingOwnedBroker(root: string, space: string, servers: string): ProcessIdentityRecord | undefined {
  const p = ownedBrokerProcess(root, space, brokerUrlKey(servers));
  return p && assertRecordIdentity(p).kind === "match" && servesAddress(p.pid, servers) ? p : undefined;
}

/** Whether this host can name the process listening at `servers`: a loopback address on Linux. */
function listenerProvable(servers: string): boolean {
  if (process.platform !== "linux") return false;
  try {
    const host = new URL(servers.includes("://") ? servers : `nats://${servers}`).hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
  } catch { return false; }
}

/** The unconfirmed-publication note's path on a root on disk. */
const noteLocation = (root: string, space: string) => join(authDir(root), `${spaceSegment(space)}.claims-unconfirmed.json`);

/** Whether `pid` is the process holding the listening socket a loopback `servers` address dials, the only
 *  socket the step's connections reach (Linux; any other host or platform cannot show it, and answers false). */
function servesAddress(pid: number, servers: string): boolean {
  const holders = loopbackListeners(servers);
  return holders.length === 1 && holders[0] === pid;
}

/** The broker process `root` started for `space` at `serverKey`, as its records pin it (pid and start token):
 *  the stack controller journal (root, space and address all matching, and its broker member's process pin),
 *  or, for a root the earlier launcher started, this machine's registry entry for `space` started by `cotal up`
 *  at this very root on that address together with the root's broker pidfile and its identity pin. */
function ownedBrokerProcess(root: string, space: string, serverKey: string): ProcessIdentityRecord | undefined {
  const canonical = canonicalRoot(root);
  try {
    const bytes = readLocalRecordSource(stackJournalPath(root), 64 * 1024, true);
    if (bytes !== undefined) {
      const j = decodeLocalJson(bytes) as { schemaVersion?: unknown; kind?: unknown; root?: unknown; space?: unknown; server?: unknown; members?: unknown } | null;
      if (j?.schemaVersion !== 1 || j.kind !== "cotal-stack-controller" || typeof j.root !== "string" || canonicalRoot(j.root) !== canonical
        || j.space !== space || typeof j.server !== "string" || brokerUrlKey(j.server) !== serverKey || !Array.isArray(j.members)) return undefined;
      const member = (j.members as { role?: unknown; process?: { pid?: unknown; token?: unknown } }[]).find((m) => m?.role === "broker");
      const p = member?.process;
      return p && Number.isSafeInteger(p.pid) && typeof p.token === "string" ? { pid: p.pid as number, token: p.token } : undefined;
    }
  } catch { return undefined; }
  try {
    const entry = findMesh(space);
    if (!entry || entry.origin !== "up" || canonicalRoot(entry.root) !== canonical || brokerUrlKey(entry.server) !== serverKey) return undefined;
  } catch { return undefined; }
  const pin = verifyIdentityPin(join(root, ".cotal", NATS_PIDFILE));
  // A reused pid (`mismatch`) still names the recorded process, which is not running: every caller checks the
  // record against the live process, so it is refused as a current broker and accepted only as an exited one.
  return pin.kind === "match" || pin.kind === "mismatch" ? pin.record : undefined;
}

/** Whether the store is a root on disk (its saved trust is read and written there). */
const onDisk = (t: BrokerRevocationTarget): boolean => t.store.identity?.kind === "fs";

/** How a workstation root retains a system-account seed: a rotation, which `cotal up --rotate-sys` runs only on
 *  a root with one space. On any other root, that refusal itself. */
function rotationAdvice(root: string): string {
  try {
    assertSingleSpaceBroker(authDir(root), "`cotal up --rotate-sys`");
    return "retain one by rotating the system account: `cotal down`, then `cotal up --rotate-sys`";
  } catch (e) {
    return (e as Error).message;
  }
}

/** Why a workstation root's step has nothing to sign with, or `undefined` when it has: no space of the root
 *  retained the broker's system seed. It refuses, rather than answering, for a missing trust record, for a
 *  stripped signer (which never hosts the broker, so the step it cannot run belongs to a root that can), for a
 *  seed that is unreadable, names another account or does not derive it (see {@link rootSystemSeed}), and for a
 *  space with an unanswered publication note, which an earlier step left and only a step can settle. */
export async function brokerRevocationUnavailable(store: SecretStore, space: string): Promise<string | undefined> {
  const id = store.identity;
  if (id?.kind !== "fs") return undefined;
  const auth = await getSpaceAuth(store, space);
  if (!auth) throw new Error(`no trust record for space "${space}" is on this root, so whether a takeover revokes at the broker cannot be decided; nothing was revoked`);
  if (!auth.operator.seed) throw new Error("this root holds a stripped signer (no operator seed), so it cannot re-sign the space account, and the broker's own root revokes there; nothing was revoked");
  if ((await rootSystemSeed(store, id.root, auth)) !== undefined) return undefined;
  const reason = `no space of this root retained the broker's system-account signing seed, so no push credential can be minted; ${rotationAdvice(id.root)}`;
  if (await claimLock({ space, servers: "", store, observerCreds: "", log: () => {} }).readNote())
    throw new Error(`an earlier claim publication for space "${space}" was never answered, and ${reason}, so a takeover cannot finish what that publication started; nothing was revoked`);
  return reason;
}

/** A trust record's own system seed, checked like a retained record. */
function ownSystemSeed(auth: SpaceAuth): string | undefined {
  if (!auth.sys.signingSeed) return undefined;
  assertSeedForSystemAccount({ v: 1, kind: "system-signing-seed", sysPub: auth.sys.pub, signingSeed: auth.sys.signingSeed }, auth.sys.pub, auth.space);
  return auth.sys.signingSeed;
}

/** The seed a workstation root signs the step with: the space's own, else one another space retained. Every
 *  retained record of the root is checked either way (see {@link retainedSeedForSystemAccount}). */
async function rootSystemSeed(store: SecretStore, root: string, auth: SpaceAuth): Promise<string | undefined> {
  const retained = await retainedSeedForSystemAccount(store, root, auth.sys.pub);
  return ownSystemSeed(auth) ?? retained;
}

/** The trust and the system signing seed the step signs and pushes with. */
async function signingMaterial(t: BrokerRevocationTarget): Promise<{ auth: SpaceAuth; sys: { pub: string; signingSeed: string } }> {
  const id = t.store.identity;
  if (id?.kind === "fs") {
    const unavailable = await brokerRevocationUnavailable(t.store, t.space);
    if (unavailable) throw new Error(`${unavailable}; nothing was revoked`);
    const auth = (await getSpaceAuth(t.store, t.space))!;
    return { auth, sys: { pub: auth.sys.pub, signingSeed: (await rootSystemSeed(t.store, id.root, auth))! } };
  }
  const auth = t.auth;
  if (!auth) throw new Error(`no trust record for space "${t.space}"; nothing was revoked`);
  if (!auth.operator.seed) throw new Error("this composition holds a stripped signer (no operator seed), so it cannot re-sign the space account; nothing was revoked");
  let seed = ownSystemSeed(auth);
  if (!seed) {
    const record = await readSystemSigningSeed(t.store, t.space);
    if (record) { assertSeedForSystemAccount(record, auth.sys.pub, t.space); seed = record.signingSeed; }
  }
  if (!seed) throw new Error(`no system-account signing seed is retained for space "${t.space}", so no push credential can be minted; nothing was revoked. The seed exists in memory only at a system-account rotation, which must retain it under ${systemSigningSeedKey(t.space)}`);
  return { auth, sys: { pub: auth.sys.pub, signingSeed: seed } };
}

/** One push of `accountJwt`, noted `unconfirmed` before it is sent and cleared only on "jwt updated". */
async function publish(t: BrokerRevocationTarget, lock: ReturnType<typeof claimLock>, sys: { pub: string; signingSeed: string }, accountPub: string, accountJwt: string, serverId: string): Promise<void> {
  const pusher = newIdentity();
  const id = t.store.identity, owned = id?.kind === "fs" ? servingOwnedBroker(id.root, t.space, t.servers) : undefined;
  await lock.writeNote({ v: 1, serverId, servers: brokerUrlKey(t.servers), pushKey: pusher.id, at: new Date().toISOString(), ...(owned ? { broker: owned } : {}) });
  const creds = await mintClaimsUpdaterCreds(sys, accountPub, pusher);
  const nc = await dialerFor(t.servers)({
    servers: t.servers, ...standaloneConnectOpts({ tls: t.tls === true }),
    authenticator: nativeCredsAuthenticator(creds), inboxPrefix: `_INBOX_${pusher.id}`, reconnect: false, maxReconnectAttempts: 0,
  });
  try {
    if (nc.info?.server_id !== serverId) throw new Error(`the push connection reached server ${nc.info?.server_id ?? "unknown"}, not the proven server ${serverId}`);
    await pushAccountClaim(nc, { accountJwt, expectedServerIds: [serverId], maxWaitMs: PUSH_BUDGET_MS });
    // Recorded before the note is cleared: a crash between the two leaves the note, so the run stays uncertain.
    await writeAppliedClaim(t.store, t.space, { accountJwt, serverId, pushKey: pusher.id });
  } finally {
    await drainAndClose(nc);
  }
  await lock.writeNote(undefined);
}

/** The note, or `undefined` once it is cleared because the applied record shows that very push was answered on
 *  this broker run (a crash between the record and the note's clear). A note no record answers is returned. */
async function answeredNoteCleared(t: BrokerRevocationTarget, lock: ReturnType<typeof claimLock>, note: Unconfirmed | undefined, serverId: string): Promise<Unconfirmed | undefined> {
  if (!note || !(await noteAnswered(t.store, t.space, note, serverId))) return note;
  await lock.writeNote(undefined);
  t.log(`broker-revocation: the unconfirmed publication to server ${serverId} was answered (its applied record carries the same push key); note cleared`);
  return undefined;
}

/** How long past a single-use key's expiry, by the broker's own clock, before its entry is spent: the broker
 *  refuses an expired JWT by its clock, and this covers the reading's age. */
export const REVOCATION_PRUNE_MARGIN_SEC = 600;

/** The store key recording that `key` signs exactly one JWT, and when it expires. */
export const singleUseKeyKey = (space: string, key: string): string => `auth/${spaceSegment(space)}/single-use-keys/${key}.json`;

/** Record, where a key is minted, that it signs exactly one JWT, expiring at `exp` (Unix seconds). Only a key
 *  recorded here ever has its revocation skipped or pruned once spent (see {@link revokeUserKeysAtBroker}). */
export async function recordSingleUseKey(store: SecretStore, space: string, key: string, exp: number): Promise<void> {
  if (!isUserNkey(key) || !Number.isSafeInteger(exp) || exp <= 0) throw new Error("recordSingleUseKey: a user key and a positive whole expiry are required");
  await store.put(singleUseKeyKey(space, key), JSON.stringify({ v: 1, exp }));
}

/** A recorded single-use key's expiry, or `undefined` when none is recorded. A record that does not read refuses. */
export async function singleUseKeyExpiry(store: SecretStore, space: string, key: string): Promise<number | undefined> {
  const raw = await store.get(singleUseKeyKey(space, key));
  if (raw === undefined) return undefined;
  let exp: unknown;
  try { const o = JSON.parse(raw) as { v?: unknown; exp?: unknown }; exp = o.v === 1 ? o.exp : undefined; } catch { exp = undefined; }
  if (!Number.isSafeInteger(exp) || (exp as number) <= 0)
    throw new Error(`the single-use key record ${singleUseKeyKey(space, key)} is not well formed; nothing was revoked. Removing it only keeps that key's revocation for good`);
  return exp as number;
}

/** The keys a recorded single JWT of which the broker already holds expired: nothing on them can connect. */
async function spentKeys(t: Pick<BrokerRevocationTarget, "store" | "space">, keys: Iterable<string>, serverNow: number | undefined): Promise<Set<string>> {
  const spent = new Set<string>();
  if (serverNow === undefined) return spent;
  for (const key of keys) {
    if (!isUserNkey(key)) continue;
    const exp = await singleUseKeyExpiry(t.store, t.space, key);
    if (exp !== undefined && exp + REVOCATION_PRUNE_MARGIN_SEC < serverNow) spent.add(key);
  }
  return spent;
}

/** The keys of `keys` that a push at the broker's clock `serverNow` prunes as spent, by the rule every push
 *  applies: a recorded single JWT more than {@link REVOCATION_PRUNE_MARGIN_SEC} past its expiry. */
export async function spentUserKeys(store: SecretStore, space: string, keys: readonly string[], serverNow: number): Promise<Set<string>> {
  return spentKeys({ store, space }, keys, serverNow);
}

/** Revoke `keys` in `space`'s account at the broker. Returns only once the proven server answered "jwt updated"
 *  for a saved claim that carries every key not spent; refuses otherwise, and an unanswered push freezes further
 *  publication on that broker run (see the module comment).
 *
 *  A key {@link recordSingleUseKey} recorded is spent once its one JWT is more than
 *  {@link REVOCATION_PRUNE_MARGIN_SEC} past its expiry by the proven broker's own clock. The claim then neither
 *  gains its entry nor keeps it, in the same write (SPEC 13.1). Every other entry is kept, and nothing is spent
 *  when the broker's clock cannot be read. */
export async function revokeUserKeysAtBroker(t: BrokerRevocationTarget, keys: readonly { key: string; at: number; raise?: true }[]): Promise<BrokerRevocationOutcome> {
  const lock = claimLock(t);
  return withAccountClaimLock(t.store, t.space, async (): Promise<BrokerRevocationOutcome> => {
    const { auth, sys } = await signingMaterial(t);
    const accountPub = auth.account.pub;
    const { serverId, serverNow } = await provenServer(t, accountPub);
    const pending = await answeredNoteCleared(t, lock, await lock.readNote(), serverId);
    if (pending) await assertControlledReplacement(t, pending, serverId);
    // The newest saved claim, never older than what any earlier publication carried; at most one claim a second.
    // A skip re-signs nothing, so it is decided before the wait for the next second.
    const current = (onDisk(t) ? await getSpaceAuth(t.store, t.space) : auth)!;
    const skipped = await t.skipReason?.({ savedClaimJwt: current.account.jwt, serverId });
    if (skipped !== undefined) return { skipped };
    const iat = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8")).iat as number;
    while (iat(current.account.jwt) >= Math.floor(Date.now() / 1000)) await new Promise((r) => setTimeout(r, 200));
    // Every key is checked before any is set aside as spent, so a spent key cannot carry a malformed entry through.
    if (keys.some((k) => !isUserNkey(k.key) || !Number.isSafeInteger(k.at) || k.at <= 0) || new Set(keys.map((k) => k.key)).size !== keys.length)
      throw new Error("each key to revoke must be a distinct user key with a positive whole `at`; nothing was revoked");
    const revoked = accountRevocations(current.account.jwt);
    const spent = await spentKeys(t, new Set([...Object.keys(revoked), ...keys.map((k) => k.key)]), serverNow);
    const prune = Object.entries(revoked).filter(([key]) => spent.has(key)).map(([key, at]) => ({ key, at }));
    const jwt = await addAccountRevocations(current.operator.seed, current.account.jwt, keys.filter((k) => !spent.has(k.key)), prune);
    const next: SpaceAuth = { ...current, account: { ...current.account, jwt } };
    if (onDisk(t)) await replaceSpaceAccountAuth(t.store, { space: t.space, account: next.account });
    else if (t.auth) t.auth.account.jwt = jwt;
    if (prune.length > 0) t.log(`broker-revocation: ${prune.length} spent entr${prune.length === 1 ? "y" : "ies"} pruned from ${t.space}'s account claim`);
    if (pending) t.log(`broker-revocation: the broker restarted since an unanswered publication (server ${pending.serverId} -> ${serverId}); publishing the newest saved claim`);
    t.beforePublish?.();
    await publish(t, lock, sys, accountPub, jwt, serverId);
    t.log(`broker-revocation: ${keys.length} key(s) revoked in ${t.space}'s account; server ${serverId} applied it`);
    return { applied: true, accountJwt: jwt };
  });
}

/** The publication guard of {@link revokeUserKeysAtBroker} for a step with nothing to publish: under the claim lock, a
 *  note the applied-claim record answers is cleared, and any other note refuses unless the broker was proven
 *  replaced, exactly as a publishing step decides it. With no note it returns at once, reading no observer credential
 *  and asking nothing of the broker. It never re-signs or pushes. */
export async function assertNoUnansweredPublication(t: Omit<BrokerRevocationTarget, "observerCreds"> & { observerCreds: () => Promise<string> }): Promise<void> {
  const lock = claimLock({ ...t, observerCreds: "" });
  await withAccountClaimLock(t.store, t.space, async () => {
    const note = await lock.readNote();
    if (!note) return;
    const proving = { ...t, observerCreds: await t.observerCreds() };
    const { auth } = await signingMaterial(proving);
    const { serverId } = await provenServer(proving, auth.account.pub);
    const pending = await answeredNoteCleared(proving, lock, note, serverId);
    if (pending) await assertControlledReplacement(proving, pending, serverId);
  });
}

/** The unanswered publication `space` has noted, or `undefined`. Read under the claim lock to rely on it. */
export async function unconfirmedPublication(store: SecretStore, space: string): Promise<{ serverId: string; pushKey: string } | undefined> {
  const note = await claimLock({ space, servers: "", store, observerCreds: "", log: () => {} }).readNote();
  return note ? { serverId: note.serverId, pushKey: note.pushKey } : undefined;
}
