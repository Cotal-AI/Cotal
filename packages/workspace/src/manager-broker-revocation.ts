/**
 * The broker revocation a Manager takeover composes (SPEC 13.1): the restart barrier, the boot self-heal and
 * `cotal manager reconcile-gate` for the `manager` endpoint all take it from {@link brokerRevocationForManager}.
 *
 * A Manager re-signs three persisted keys (serve, goal-writer, session-ledger), so its own instance's keys are
 * revoked at a cutoff at the takeover instant, never at a row's expiry, and its successor mints past that cutoff
 * (`manager-mint-admissible.ts`). Keys proven single-use are revoked at their expiry. Every other row is evicted
 * by holder and logged, never refused. Every composition keeps the holder-only repair cursor.
 */
import { accountRevocations, isUserNkey, parsePrincipalKey, principalKey, remoteManagerActors, DEV_OWNER, type EpServeLedgerRow, type HolderRepairPlan, type SecretStore, type SpaceAuth } from "@cotal-ai/core";
import { loadManagerInstanceIdentity, loadManagerSiblingIdentities } from "./auth-identity.js";
import { getSpaceAuth } from "./auth-paths.js";
import { assertNoUnansweredPublication, brokerRevocationUnavailable, revokeUserKeysAtBroker, singleUseKeyExpiry, unconfirmedPublication, withAccountClaimLock } from "./broker-revocation.js";
import { readAppliedClaim } from "./claims-applied.js";
import { confirmedAppliedClaim, SKEW_CAP_SEC } from "./manager-mint-admissible.js";
import { membershipObserverCredsKey } from "./space-segmentation.js";
import { assertSeedForSystemAccount, readSystemSigningSeed, retainedSeedForSystemAccount } from "./system-signing-seed.js";

/** How long past its expiry an unkeyed or unproven row is still evicted, as the daemon plan skips them. */
const EXPIRED_ROW_MARGIN_SEC = 60;

/** The public keys a remote-authority Manager's identity file on this root holds, with its instance. */
export interface RemoteManagerPublicKeys {
  instanceId: string;
  serve: string; goalWriter: string; sessionLedger: string; supervisor: string; executor: string;
}

/** The Manager whose family a takeover supersedes, and where the step reads and publishes. */
export interface ManagerRevocationTarget {
  space: string;
  servers: string;
  tls?: boolean;
  /** This root, for the identity files that name its own instance and its persisted keys. */
  root: string;
  /** The instance whose family is superseded. */
  instanceId: string;
  /** The caller's trust, for an injected store. A root on disk reads its saved trust. */
  auth?: SpaceAuth;
  /** This root's remote-authority Manager identity for the space, when it holds one. */
  remote?: RemoteManagerPublicKeys;
  log: (line: string) => void;
}

/** The hooks a Manager composition gives the barrier or the reconciler. */
export interface ManagerBrokerRevocation {
  cursorMode: "holders";
  log: (line: string) => void;
  brokerPlan?: (family: readonly EpServeLedgerRow[]) => Promise<HolderRepairPlan>;
  revokeAtBroker?: (keys: readonly { key: string; at: number; raise?: true }[]) => Promise<{ applied: true } | { skipped: string }>;
}

const logged = new Set<string>();
const once = (t: ManagerRevocationTarget, kind: string, line: string) => {
  const slot = `${kind}\0${t.root}\0${t.space}\0${t.instanceId}`;
  if (logged.has(slot)) return;
  logged.add(slot);
  t.log(line);
};

/** The persisted keys of `t.instanceId` when this root holds its identity, else `undefined`. */
function ownPersistedKeys(t: ManagerRevocationTarget): string[] | undefined {
  const local = loadManagerInstanceIdentity(t.root, t.space);
  if (local?.instanceId === t.instanceId) {
    const siblings = loadManagerSiblingIdentities(t.root, t.space);
    return [local.serveIdentity.id, ...(siblings ? [siblings.goalWriter.id, siblings.sessionLedger.id] : [])];
  }
  if (t.remote?.instanceId === t.instanceId) return [t.remote.serve, t.remote.goalWriter, t.remote.sessionLedger];
  return undefined;
}

/**
 * The broker revocation for a Manager takeover of `t.instanceId`. With no step it still returns the holder-only
 * cursor, so every attempt evicts every holder. No step, logged once: this root's own remote-authority Manager;
 * a root no space of which retained the broker's system seed; this root's own instance on a stripped signer.
 * Refuses: a missing trust record, an unanswered publication on a seedless or stripped-signer root, an untrusted
 * or mismatched seed record, and a repair of another instance from a stripped-signer root.
 */
export async function brokerRevocationForManager(t: ManagerRevocationTarget, store: SecretStore): Promise<ManagerBrokerRevocation> {
  const holderOnly: ManagerBrokerRevocation = { cursorMode: "holders", log: t.log };
  const own = ownPersistedKeys(t);
  const trust = store.identity?.kind === "fs" ? await getSpaceAuth(store, t.space) : t.auth;
  if (!trust) {
    if (t.remote?.instanceId === t.instanceId) {
      once(t, "remote", "this Manager's credentials are issued by the auth service; its superseded serve, goal-writer and session-ledger credentials are evicted but not revoked at the broker, and its superseded supervisor and executor credentials are neither evicted nor revoked (they have no ledger row); all stay valid until they expire");
      return holderOnly;
    }
    throw new Error(`no trust record for space "${t.space}" is on this root, so whether a Manager takeover revokes at the broker cannot be decided; nothing was revoked`);
  }
  if (!trust.operator.seed) {
    if (!own) throw new Error("this root holds a stripped signer (no operator seed), so it cannot revoke another Manager instance's credentials at the broker; nothing was revoked");
    if (await unconfirmedPublication(store, t.space))
      throw new Error(`an earlier claim publication for space "${t.space}" was never answered, and this root holds a stripped signer, so a takeover cannot finish what that publication started; nothing was revoked`);
    await assertStrippedSeedRecords(t, store, trust);
    once(t, "stripped", "this root holds a stripped signer, so this Manager's superseded credentials are not revoked at the broker and stay valid until they expire");
    return holderOnly;
  }
  const unavailable = await brokerRevocationUnavailable(store, t.space);
  if (unavailable) {
    once(t, "seedless", `⚠ manager: takeovers in space "${t.space}" do not revoke superseded credentials at the broker: ${unavailable}. They are evicted as before and stay valid until they expire.`);
    return holderOnly;
  }
  if (t.remote?.instanceId === t.instanceId)
    once(t, "remote", "this Manager's supervisor and executor credentials are issued by the auth service and have no ledger row, so they are neither evicted nor revoked at the broker and stay valid until they expire");
  let last: ManagerPlan | undefined;
  return {
    ...holderOnly,
    // The plan is read on every attempt before any write, so an unanswered publication refuses here even when the plan
    // has no key to publish and the step is never called (SPEC 13.1).
    brokerPlan: async (family) => {
      await assertNoUnansweredPublication({ ...publicationTarget(t, store, trust, ""), observerCreds: () => observerCredsOf(t, store) });
      return (last = await managerBrokerPlan(t, store, family, own ?? []));
    },
    revokeAtBroker: (keys) => publishOrSkip(t, store, trust, keys, own ?? [], last),
  };
}

/** A stripped signer's retained seed records pass the same checks a seeded root's do: an unreadable account record of
 *  the root refuses, and each retained record must name the trust record's system account and derive it. A stripped
 *  trust record usually names no system account, so then any retained record is one it cannot check, and refuses. */
async function assertStrippedSeedRecords(t: ManagerRevocationTarget, store: SecretStore, trust: SpaceAuth): Promise<void> {
  const record = await readSystemSigningSeed(store, t.space);
  if (record && !trust.sys.pub)
    throw new Error(`this root holds a stripped signer and a system-account seed record for space "${t.space}" that it cannot check against its trust record; nothing was revoked`);
  if (store.identity?.kind === "fs") { await retainedSeedForSystemAccount(store, t.root, trust.sys.pub); return; }
  if (record) assertSeedForSystemAccount(record, trust.sys.pub, t.space);
}

type ManagerPlan = HolderRepairPlan & { uncovered: { holder: string; credentialId: string; iat: number; key: string; exp?: number }[] };

/** The plan of a Manager family, read-only and before any write: the persisted keys at the takeover cutoff, the
 *  proven single-use keys at their expiry, and every other unexpired row evicted by holder. */
export async function managerBrokerPlan(t: ManagerRevocationTarget, store: SecretStore, family: readonly EpServeLedgerRow[], persisted: readonly string[]): Promise<ManagerPlan> {
  const now = Math.floor(Date.now() / 1000);
  const persistedByPrincipal = new Map(persisted.map((k) => [principalKey(DEV_OWNER, k).key, k]));
  const remoteKeyOf = remotePersistedKeys(t);
  const persistedKeyOf = (holder: string) => persistedByPrincipal.get(holder) ?? remoteKeyOf(holder);
  const latest = new Map<string, number>();
  const single = new Map<string, number>();
  const holderOf = new Map<string, string>();
  const evictByHolder = new Set<string>();
  const expired = (row: EpServeLedgerRow) => row.exp !== undefined && row.exp + EXPIRED_ROW_MARGIN_SEC < now;
  for (const row of family) {
    const key = isUserNkey(row.credentialKey) && row.iat !== undefined ? row.credentialKey : undefined;
    if (key && persisted.includes(key)) { latest.set(key, Math.max(latest.get(key) ?? 0, row.iat!)); holderOf.set(key, row.holderPrincipal); continue; }
    if (key && (await singleUseKeyExpiry(store, t.space, key)) !== undefined) {
      single.set(key, Math.max(single.get(key) ?? now, now, row.iat!, row.exp ?? now)); holderOf.set(key, row.holderPrincipal); continue;
    }
    if (expired(row)) continue;
    evictByHolder.add(row.holderPrincipal);
    const persistedKey = persistedKeyOf(row.holderPrincipal);
    const until = row.exp !== undefined ? new Date(row.exp * 1000).toISOString() : "it expires";
    if (persistedKey && !key) {
      latest.set(persistedKey, latest.get(persistedKey) ?? 0); holderOf.set(persistedKey, row.holderPrincipal);
      t.log(`manager takeover: ${row.credentialId} of ${row.holderPrincipal} records no issue time; its key is revoked at the broker if it was issued at or before the cutoff, and it is also evicted by holder (valid until ${until})`);
      continue;
    }
    t.log(`manager takeover: ${row.credentialId} of ${row.holderPrincipal} has no key this takeover can revoke at the broker; it is evicted by holder and stays valid until ${until}`);
    foreignResidual(t, persisted);
  }
  const keys: { key: string; at: number; raise?: true }[] = [];
  const uncovered: ManagerPlan["uncovered"] = [];
  for (const [key, l] of latest) {
    const at = l > now + SKEW_CAP_SEC ? now : Math.max(now, l);
    keys.push({ key, at, raise: true });
    for (const row of family)
      if (row.credentialKey === key && row.iat !== undefined && row.iat > at) uncovered.push({ holder: row.holderPrincipal, credentialId: row.credentialId, iat: row.iat, key, ...(row.exp !== undefined ? { exp: row.exp } : {}) });
  }
  for (const [key, at] of single) keys.push({ key, at });
  return { keys, holderOf, evictByHolder: [...evictByHolder].sort(), uncovered };
}

/** For this root's own remote-authority identity, the persisted key behind each of its standing principals: the
 *  auth service stages those rows under the owner's actors for the instance (`remoteManagerActors`), unkeyed. */
function remotePersistedKeys(t: ManagerRevocationTarget): (holder: string) => string | undefined {
  if (!t.remote || t.remote.instanceId !== t.instanceId) return () => undefined;
  const actors = remoteManagerActors(t.instanceId);
  const byActor = new Map([[actors.serve, t.remote.serve], [actors.goalWriter, t.remote.goalWriter], [actors.sessionLedger, t.remote.sessionLedger]]);
  return (holder) => {
    const actor = parsePrincipalKey(holder)?.actor;
    return actor === undefined ? undefined : byActor.get(actor);
  };
}

function foreignResidual(t: ManagerRevocationTarget, persisted: readonly string[]): void {
  if (persisted.length > 0) return;
  once(t, "foreign", `instance ${t.instanceId} holds standing credentials whose keys are not recorded; they were evicted but are not revoked at the broker and stay valid until they expire. If it is a remote-authority Manager, its supervisor and executor credentials have no ledger row and were neither evicted nor revoked`);
}

/** The step: the stock publication, with the push skipped when it would newly enforce a saved entry beyond the
 *  skew cap on a persisted key that the broker serving now does not enforce. Decided under the claim lock. */
async function publishOrSkip(
  t: ManagerRevocationTarget, store: SecretStore, trust: SpaceAuth, keys: readonly { key: string; at: number; raise?: true }[],
  persisted: readonly string[], plan: ManagerPlan | undefined,
): Promise<{ applied: true } | { skipped: string }> {
  await brokerRevocationUnavailable(store, t.space);
  const outcome = await revokeUserKeysAtBroker({
    ...publicationTarget(t, store, trust, await observerCredsOf(t, store)),
    skipReason: (ctx) => skipReason(t, store, persisted, ctx),
  }, keys);
  if ("skipped" in outcome) return outcome;
  const applied = accountRevocations(outcome.accountJwt);
  for (const u of plan?.uncovered ?? []) {
    const e = applied[u.key];
    if (e === undefined || u.iat <= e) continue;
    t.log(`manager takeover: key ${u.key} (row iat ${u.iat}) is ${u.iat - Math.floor(Date.now() / 1000)}s ahead of this host's clock, beyond the ${SKEW_CAP_SEC} s skew cap; its connections were evicted, but the broker does not refuse it until it expires at ${u.exp !== undefined ? new Date(u.exp * 1000).toISOString() : "its expiry"}. Check the clocks of the hosts that run this space's Manager.`);
  }
  return { applied: true };
}

/** The space's membership observer credential, which proves the broker is one server; refuses without it. */
async function observerCredsOf(t: ManagerRevocationTarget, store: SecretStore): Promise<string> {
  const composition = store.identity?.kind === "fs" ? { injected: false as const, root: store.identity.root } : { injected: true as const };
  const observerCreds = await store.get(membershipObserverCredsKey(t.space, composition));
  if (!observerCreds) throw new Error("no membership observer credential is stored for this space, so the broker's topology cannot be proven; nothing was revoked");
  return observerCreds;
}

function publicationTarget(t: ManagerRevocationTarget, store: SecretStore, trust: SpaceAuth, observerCreds: string) {
  return { space: t.space, servers: t.servers, tls: t.tls, store, ...(store.identity?.kind === "fs" ? {} : { auth: trust }), observerCreds, log: t.log };
}

async function skipReason(t: ManagerRevocationTarget, store: SecretStore, persisted: readonly string[], ctx: { savedClaimJwt: string; serverId: string }): Promise<string | undefined> {
  const now = Math.floor(Date.now() / 1000);
  const saved = accountRevocations(ctx.savedClaimJwt);
  const record = await readAppliedClaim(store, t.space);
  const current = record?.serverId === ctx.serverId ? accountRevocations(record.accountJwt) : undefined;
  for (const key of persisted) {
    const at = saved[key];
    if (at === undefined || at <= now + SKEW_CAP_SEC) continue;
    if (current && current[key] !== undefined && current[key]! >= at) continue;
    const reason = current ? "not in the last applied claim" : "broker restarted since the last applied claim";
    t.log(`manager takeover: key ${key} has a saved broker revocation until ${new Date(at * 1000).toISOString()} that the broker may not have applied (${reason}); this start did not publish it, so the previous Manager's credentials were disconnected but may not be refused by the broker until they expire.`);
    return reason;
  }
  return undefined;
}

/** Refuse a Manager start, before anything is frozen, when the broker serving now enforces a cutoff on one of
 *  this root's persisted keys more than the skew cap ahead: a credential minted now would be refused at dial. */
export async function assertManagerStartAdmissible(t: Omit<ManagerRevocationTarget, "instanceId" | "remote">, store: SecretStore): Promise<void> {
  const local = loadManagerInstanceIdentity(t.root, t.space);
  if (!local) return;
  const trust = store.identity?.kind === "fs" ? await getSpaceAuth(store, t.space) : t.auth;
  if (!trust?.operator.seed || !trust.account.jwt) return;
  const siblings = loadManagerSiblingIdentities(t.root, t.space);
  const keys = [local.serveIdentity.id, ...(siblings ? [siblings.goalWriter.id, siblings.sessionLedger.id] : [])];
  const blocked = await withAccountClaimLock(store, t.space, async () => {
    const confirmed = await confirmedAppliedClaim({ space: t.space, servers: t.servers, ...(t.tls !== undefined ? { tls: t.tls } : {}), store, auth: trust }, trust.account.pub);
    if (!confirmed) return undefined;
    const now = Math.floor(Date.now() / 1000), entries = accountRevocations(confirmed);
    return keys.map((key) => ({ key, at: entries[key] })).find((e) => e.at !== undefined && e.at > now + SKEW_CAP_SEC);
  });
  if (!blocked) return;
  t.log(`manager startup: key ${blocked.key} is revoked at the broker until ${new Date(blocked.at! * 1000).toISOString()}`);
  const minutes = Math.max(1, Math.ceil((blocked.at! * 1000 - Date.now()) / 60_000));
  throw new Error(`The Manager for space ${t.space} cannot start until ${new Date(blocked.at! * 1000).toLocaleString()} (in about ${minutes} minutes): the broker has revoked this Manager's credential key until then. Nothing was changed. Run the same command again after that time.`);
}
