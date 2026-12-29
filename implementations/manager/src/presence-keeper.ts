import { hostname } from "node:os";
import { resolve } from "node:path";
import { headers as natsHeaders, type NatsConnection } from "@nats-io/transport-node";
import type { KV } from "@nats-io/kv";
import {
  DEFAULT_SERVER,
  DEV_OWNER,
  EpEnvelopeError,
  assertPresenceRow,
  commitSiblingIssuance,
  controlCall,
  credentialIdOf,
  credsClaims,
  drainAndClose,
  epcredRowKey,
  epgateKey,
  inspectCredHealth,
  markLedgerRowRevoked,
  mintCreds,
  newIdentity,
  presenceAsleepKeySubject,
  principalKey,
  rejectionText,
  resolveAuthProvider,
  serveIssuanceGateKv,
  standaloneConnectOpts,
  type AgentCard,
  type ControlEndpoint,
  type ControlReply,
  type EpServeGrant,
  type Identity,
  type Presence,
  type SpaceAuth,
  type dialerFor,
} from "@cotal-ai/core";
import { agentSecretKeyForFile, userAuthStateDir } from "@cotal-ai/workspace";
import { isUnansweredDeliveryAdmin, makeHolderEvictor } from "./endpoint-evict.js";
import type { ManagerConfig } from "./manager-config.js";
import { MANAGER_ENDPOINT } from "./manager-service-contract.js";
import type { ManagerStartState } from "./manager-start-state.js";
import type { ManagedAgent, Manager, ManagerOptions } from "./manager.js";
import { writeAsleepSeatRecord, type AsleepSeatRecord, type PersistedKeeperEntry } from "./resume.js";

/** Heartbeat period for sleeping presence records, matching `CotalEndpoint` (2 s). */
export const PRESENCE_KEEPER_HEARTBEAT_MS = 2_000;

/** Renew a keeper credential 5 minutes before its 1-hour JWT expires. */
const KEEPER_RENEW_LEAD_MS = 5 * 60 * 1_000;

const enc = new TextEncoder();

export interface KeeperTarget {
  owner: string;
  actor: string;
  lifecycleUid: string;
  card: AgentCard;
  asleepAt: number;
}

export interface KeeperAuthorityDeps {
  space: string;
  managerInstanceId: () => string;
  auth: () => SpaceAuth | undefined;
  remoteAuthority: () => NonNullable<ManagerOptions["remoteAuthority"]> | undefined;
  serveGrant: () => EpServeGrant | undefined;
  dial: (opts: Parameters<ReturnType<typeof dialerFor>>[0]) => Promise<NatsConnection>;
  withEndpointServeExecutor: <T>(fn: (kvs: { recordsKv: KV; authKv: KV; nc: NatsConnection }) => Promise<T>) => Promise<T>;
  evictStaticHolders: (principals: readonly string[]) => Promise<boolean[]>;
  persistKeepers: (keepers: PersistedKeeperEntry[]) => void;
}

interface MintedKeeper {
  creds: string;
  entry: PersistedKeeperEntry;
}

/** Mint and ledger a `presence-keeper` credential for one sleeping seat, returning its record BEFORE dialing. */
export async function issuePresenceKeeperCredential(
  deps: KeeperAuthorityDeps,
  target: { owner: string; actor: string; lifecycleUid: string },
): Promise<MintedKeeper> {
  const remote = deps.remoteAuthority();
  if (remote) {
    if (!remote.keepPresence) {
      throw new Error("this remote Manager authority does not implement keepPresence");
    }
    const grant = deps.serveGrant();
    if (!grant) throw new Error("manager serve endpoint is not bound");
    const identity: Identity = newIdentity();
    const issued = await remote.keepPresence({ identity, target, serveEpoch: grant.epoch });
    return {
      creds: issued.creds,
      entry: {
        credentialId: issued.credentialId,
        holderPrincipal: issued.holderPrincipal,
        exp: issued.exp,
      },
    };
  }
  const auth = deps.auth();
  if (!auth) throw new Error("cannot mint a presence-keeper credential on an open mesh");
  const iid = deps.managerInstanceId();
  const identity = newIdentity();
  const creds = await mintCreds(auth, identity, "presence-keeper", {
    presenceKeeper: target,
  });
  const health = inspectCredHealth(creds);
  const exp = health.exp ?? credsClaims(creds).exp;
  if (typeof exp !== "number" || !Number.isSafeInteger(exp) || exp <= 0) {
    throw new Error("minted presence-keeper credential carries no bounded exp");
  }
  const credentialId = credentialIdOf(creds);
  const holderPrincipal = principalKey(DEV_OWNER, identity.id).key;
  await deps.withEndpointServeExecutor(async ({ authKv }) => {
    const fence = serveIssuanceGateKv(authKv, deps.space, { endpoint: MANAGER_ENDPOINT, instanceId: iid });
    const observed = await fence.observe();
    if (observed === null) {
      throw new Error(`the issuance gate for ${MANAGER_ENDPOINT}/${iid} vanished; cannot stage presence-keeper (${epgateKey(MANAGER_ENDPOINT, iid)})`);
    }
    await commitSiblingIssuance(fence, observed, {
      credentialId,
      credentialKey: identity.id,
      holderPrincipal,
      endpoint: MANAGER_ENDPOINT,
      lifecycleUid: iid,
      sourceChain: ["root"],
      state: "active",
      exp,
      generation: observed.generation,
      processEpoch: observed.processEpoch,
      registrationRevision: observed.registrationRevision,
      nameAuthorityRevision: observed.nameAuthorityRevision,
    });
  });
  return {
    creds,
    entry: { credentialId, holderPrincipal, exp },
  };
}

/**
 * Fence every keeper credential minted for a sleeping seat before `wake`, `despawn`, or alias reuse:
 * - Expired credentials (`exp * 1000 <= now`) are already rejected by the broker and skipped.
 * - Non-expired credentials have their `epcred.manager.<iid>.<credentialId>` row marked `"revoked"`
 *   and their `holderPrincipal` verified-evicted (`verifiedGone === true`).
 * Returns the remaining unfenced keepers (empty iff every keeper is expired or verified-evicted).
 */
export async function fencePresenceKeepers(
  deps: KeeperAuthorityDeps,
  keepers: readonly PersistedKeeperEntry[],
): Promise<{ ok: true } | { ok: false; remaining: PersistedKeeperEntry[]; error: string }> {
  const nowSec = Math.floor(Date.now() / 1_000);
  const active = keepers.filter((k) => k.exp > nowSec);
  if (active.length === 0) return { ok: true };
  const iid = deps.managerInstanceId();
  try {
    await deps.withEndpointServeExecutor(async ({ authKv }) => {
      for (const k of active) {
        await markLedgerRowRevoked(authKv, epcredRowKey(MANAGER_ENDPOINT, iid, k.credentialId));
      }
    });
  } catch (error) {
    return {
      ok: false,
      remaining: [...active],
      error: `could not revoke presence-keeper ledger row(s): ${rejectionText(error)}`,
    };
  }
  const remote = deps.remoteAuthority();
  const uniqueHolders = [...new Set(active.map((k) => k.holderPrincipal))];
  const verifiedHolders = new Set<string>();
  let lastError: string | undefined;
  if (remote) {
    if (!remote.evictPresenceKeeper) {
      return {
        ok: false,
        remaining: [...active],
        error: "remote Manager authority does not implement evictPresenceKeeper",
      };
    }
    for (const holder of uniqueHolders) {
      try {
        if (await remote.evictPresenceKeeper(holder)) verifiedHolders.add(holder);
        else lastError = `keeper holder ${holder} was not verified gone`;
      } catch (error) {
        lastError = rejectionText(error);
      }
    }
  } else {
    try {
      const results = await deps.evictStaticHolders(uniqueHolders);
      uniqueHolders.forEach((holder, idx) => {
        if (results[idx] === true) verifiedHolders.add(holder);
        else lastError = `keeper holder ${holder} was not verified gone`;
      });
    } catch (error) {
      lastError = isUnansweredDeliveryAdmin(error)
        ? `the delivery daemon did not answer the eviction (${rejectionText(error)}); start it (\`cotal up\` runs it) and retry`
        : rejectionText(error);
    }
  }
  const remaining = active.filter((k) => !verifiedHolders.has(k.holderPrincipal));
  if (remaining.length > 0) {
    return {
      ok: false,
      remaining,
      error: lastError ?? `keeper holder(s) ${remaining.map((k) => k.holderPrincipal).join(", ")} were not verified evicted`,
    };
  }
  return { ok: true };
}

/** Active standalone presence keeper for one sleeping seat. */
export class PresenceKeeper {
  private nc?: NatsConnection;
  /** The credential that the present connection signed in with. */
  private held?: MintedKeeper;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private renewTimer?: ReturnType<typeof setTimeout>;
  private renewal?: Promise<void>;
  private closed = false;
  private readonly keepers: PersistedKeeperEntry[];

  constructor(
    private readonly deps: KeeperAuthorityDeps,
    private readonly target: KeeperTarget,
    priorKeepers: readonly PersistedKeeperEntry[] = [],
  ) {
    this.keepers = [...priorKeepers];
  }

  /** Mint + persist the keeper credential and dial the standalone connection WITHOUT publishing `asleep` yet. */
  async prepare(): Promise<void> {
    if (this.closed) throw new Error("keeper is already closed");
    const minted = await issuePresenceKeeperCredential(this.deps, {
      owner: this.target.owner,
      actor: this.target.actor,
      lifecycleUid: this.target.lifecycleUid,
    });
    const nowSec = Math.floor(Date.now() / 1_000);
    const next = [...this.keepers.filter((k) => k.exp > nowSec), minted.entry];
    this.keepers.splice(0, this.keepers.length, ...next);
    this.deps.persistKeepers(next);
    this.nc = await this.signIn(minted);
    this.armRenewal(minted.entry.exp);
  }

  private async signIn(minted: MintedKeeper): Promise<NatsConnection> {
    const nc = await this.deps.dial({ ...standaloneConnectOpts({ creds: minted.creds, tls: false }), maxReconnectAttempts: -1 });
    this.held = minted;
    return nc;
  }

  /** Go on showing the seat as asleep after a fence that did not complete. The keeper signs in again with the credential
   *  it holds, so a refused wake or stop issues none. Without a connection the next renewal is due at once. */
  async resume(): Promise<void> {
    const { held } = this;
    this.closed = false;
    this.renewal = (async () => {
      if (held && held.entry.exp * 1_000 > Date.now()) this.nc = await this.signIn(held).catch(() => undefined);
    })();
    await this.renewal;
    this.armRenewal(held && this.nc ? held.entry.exp : 0);
    await this.startHeartbeat();
  }

  /** Write the initial `asleep` presence record and start the 2 s heartbeat timer. */
  async startHeartbeat(): Promise<void> {
    if (this.closed) return;
    this.heartbeatTimer = setInterval(() => {
      void this.writeAsleep().catch((err) => {
        if (!this.closed) console.error(`! presence keeper ${this.target.card.name}: ${rejectionText(err)}`);
      });
    }, PRESENCE_KEEPER_HEARTBEAT_MS);
    this.heartbeatTimer.unref?.();
    await this.writeAsleep();
  }

  /** Publish one `status: "asleep"` KV entry via JetStream acked request. */
  async writeAsleep(): Promise<void> {
    if (this.closed || !this.nc || this.nc.isClosed()) return;
    const key = principalKey(this.target.owner, this.target.actor).key;
    const row: Presence = {
      card: { ...this.target.card, id: key },
      lifecycleUid: this.target.lifecycleUid,
      status: "asleep",
      sleep: { at: this.target.asleepAt },
      ts: Date.now(),
    };
    assertPresenceRow(row, key);
    const subj = presenceAsleepKeySubject(this.deps.space, this.target.owner, this.target.actor);
    await this.nc.request(subj, enc.encode(JSON.stringify(row)), { timeout: 2_000 });
  }

  /** Stop timers and drain/close the standalone NATS connection locally (Manager shutdown or before fencing). */
  async closeConnection(opts?: { deleteKey?: boolean }): Promise<void> {
    this.closed = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.renewTimer) {
      clearTimeout(this.renewTimer);
      this.renewTimer = undefined;
    }
    await this.renewal;
    const nc = this.nc;
    this.nc = undefined;
    if (!nc) return;
    if (opts?.deleteKey) {
      try {
        const subj = presenceAsleepKeySubject(this.deps.space, this.target.owner, this.target.actor);
        const h = natsHeaders();
        h.set("KV-Operation", "DEL");
        await nc.request(subj, new Uint8Array(0), { headers: h, timeout: 2_000 });
      } catch { /* best-effort delete before drain */ }
    }
    try {
      await drainAndClose(nc);
    } catch {
      try { await nc.close(); } catch { /* ignore */ }
    }
  }

  /** Close the keeper connection and verify-fence every non-expired keeper credential minted for this seat. */
  async closeAndFence(opts?: { deleteKey?: boolean }): Promise<{ ok: true } | { ok: false; remaining: PersistedKeeperEntry[]; error: string }> {
    await this.closeConnection(opts);
    return fencePresenceKeepers(this.deps, this.keepers);
  }

  private armRenewal(expSec: number): void {
    if (this.closed) return;
    if (this.renewTimer) clearTimeout(this.renewTimer);
    const delayMs = Math.max(5_000, expSec * 1_000 - Date.now() - KEEPER_RENEW_LEAD_MS);
    this.renewTimer = setTimeout(() => {
      this.renewal = this.renewCredential().catch((err) => {
        if (this.closed) return;
        console.error(`! presence keeper renewal ${this.target.card.name}: ${rejectionText(err)}`);
        this.armRenewal(Math.min(expSec, Math.floor(Date.now() / 1000) + KEEPER_RENEW_LEAD_MS / 1000 + 30));
      });
    }, delayMs);
    this.renewTimer.unref?.();
  }

  private async renewCredential(): Promise<void> {
    if (this.closed) return;
    const minted = await issuePresenceKeeperCredential(this.deps, {
      owner: this.target.owner,
      actor: this.target.actor,
      lifecycleUid: this.target.lifecycleUid,
    });
    const nowSec = Math.floor(Date.now() / 1_000);
    const next = [...this.keepers.filter((k) => k.exp > nowSec), minted.entry];
    this.keepers.splice(0, this.keepers.length, ...next);
    this.deps.persistKeepers(next);
    if (this.closed) return;
    const oldNc = this.nc;
    this.nc = await this.signIn(minted);
    if (oldNc) {
      try { await drainAndClose(oldNc); } catch { try { await oldNc.close(); } catch { /* ignore */ } }
    }
    // Fence superseded keeper entries once the replacement connection is up.
    const prior = this.keepers.filter((k) => k.credentialId !== minted.entry.credentialId);
    if (prior.length > 0) {
      const fenced = await fencePresenceKeepers(this.deps, prior);
      const kept = fenced.ok ? [minted.entry] : [...fenced.remaining, minted.entry];
      this.deps.persistKeepers(kept);
      this.keepers.splice(0, this.keepers.length, ...kept);
    }
    this.armRenewal(minted.entry.exp);
  }
}

const MIN_SLEEP_DURATION_MS = 5 * 60_000;
/** Margin before `rootExpiresAt` at which `wakeBy` lands on a user-auth mesh (1 hour). */
export const USER_SLEEP_WAKE_BY_MARGIN_MS = 3_600_000;
const QUIESCE_CALL_TIMEOUT_MS = 5_000;
const MAX_CONTROL_REPLY_BYTES = 16 * 1024;

export async function callControlQuiesce(endpoint: ControlEndpoint): Promise<
  | { ok: true; sessionId: string; sessionFile?: string }
  | { ok: false; reason: string }
> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    const raw = await controlCall(endpoint, { op: "quiesce" }, { timeoutMs: QUIESCE_CALL_TIMEOUT_MS, maxReplyBytes: MAX_CONTROL_REPLY_BYTES });
    const parsed = JSON.parse(raw) as { ok?: unknown; sessionId?: unknown; sessionFile?: unknown; reason?: unknown };
    if (parsed.ok === true && typeof parsed.sessionId === "string" && parsed.sessionId.trim()) {
      return {
        ok: true,
        sessionId: parsed.sessionId.trim(),
        ...(typeof parsed.sessionFile === "string" && parsed.sessionFile.trim() ? { sessionFile: parsed.sessionFile.trim() } : {}),
      };
    }
    const reason = typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason : "quiesce refused";
    if (/turn pull in flight/i.test(reason) && Date.now() + 100 < deadline) {
      await new Promise((r) => setTimeout(r, 75));
      continue;
    }
    return { ok: false, reason };
  }
}

/** Lift the sleep gate that a `quiesce` raised. True once the connector confirmed it. */
export async function callControlUnquiesce(endpoint: ControlEndpoint): Promise<boolean> {
  try {
    const raw = await controlCall(endpoint, { op: "unquiesce" }, { timeoutMs: QUIESCE_CALL_TIMEOUT_MS, maxReplyBytes: MAX_CONTROL_REPLY_BYTES });
    return (JSON.parse(raw) as { ok?: unknown }).ok === true;
  } catch { return false; }
}

/** Read the exact seat's retained root expiry before quiescing or stopping it. */
export async function checkUserSleepExpiry(
  m: Manager,
  config: Readonly<ManagerConfig>,
  a: ManagedAgent,
): Promise<{ ok: true; wakeBy: number } | { ok: false; reply: ControlReply }> {
  try {
    const entry = m["resumeEntryOf"](a, undefined, a.launch.sessionId);
    if (entry.identity.mode !== "user") return sleepExpiryUnavailable(a.name);
    const actorToken = await config.secrets.get(agentSecretKeyForFile(resolve(entry.identity.actorToken.path), config.space));
    const sentinelCreds = await config.secrets.get(agentSecretKeyForFile(resolve(entry.identity.sentinelCredential.path), config.space));
    if (!actorToken || !sentinelCreds) {
      return sleepExpiryUnavailable(a.name);
    }
    const adopted = config.remoteAuthority
      ? await config.remoteAuthority.validateRetainedAgent({
          owner: entry.identity.owner,
          actor: entry.identity.actor,
          lifecycleUid: entry.identity.lifecycleUid,
          actorToken,
          sentinelCreds,
          includeRootExpiresAt: true,
        })
      : await resolveAuthProvider().validateRetainedAgent({
          store: config.secrets,
          dir: userAuthStateDir(config.workspaceRoot, config.space),
          space: config.space,
          owner: entry.identity.owner,
          actor: entry.identity.actor,
          lifecycleUid: entry.identity.lifecycleUid,
          actorToken,
          sentinelCreds,
          includeRootExpiry: true,
          managerInstanceId: m["managerInstanceId"],
        });
    if (adopted.owner !== entry.identity.owner || adopted.actor !== entry.identity.actor ||
        adopted.lifecycleUid !== entry.identity.lifecycleUid) {
      return { ok: false, reply: { ok: false, code: "PERMISSION_DENIED", error: `${a.name}'s retained authority changed`, outcome: "not-executed" } };
    }
    if (typeof adopted.rootExpiresAt !== "number" || !Number.isSafeInteger(adopted.rootExpiresAt) || adopted.rootExpiresAt <= 0) {
      return sleepExpiryUnavailable(a.name);
    }
    const now = Date.now();
    const wakeBy = Math.min(now + config.sleepMaxDurationMs, adopted.rootExpiresAt - USER_SLEEP_WAKE_BY_MARGIN_MS);
    if (wakeBy - now < MIN_SLEEP_DURATION_MS) {
      return {
        ok: false,
        reply: {
          ok: false,
          code: "LIFECYCLE_BLOCKED",
          error: `${a.name} cannot sleep: its credential expires at ${new Date(adopted.rootExpiresAt).toISOString()}, and nothing renews it while it sleeps; try again or remove the agent`,
          outcome: "not-executed",
        },
      };
    }
    return { ok: true, wakeBy };
  } catch (error) {
    if (!config.remoteAuthority && error instanceof EpEnvelopeError && error.code === "permission-denied" && error.outcome === "not-executed")
      return sleepExpiryUnavailable(a.name, "this Manager cannot verify that it holds the agent; try again or remove the agent");
    const reason = rejectionText(error);
    if (config.remoteAuthority && /unknown field ["']?includeRootExpiresAt\b/.test(reason))
      return sleepExpiryUnavailable(a.name);
    console.error(`! ${a.name}: could not verify its credential expiry (${reason})`);
    return sleepExpiryUnavailable(a.name);
  }
}

function sleepExpiryUnavailable(name: string, reason?: string): { ok: false; reply: ControlReply } {
  return {
    ok: false,
    reply: {
      ok: false,
      code: "DEPENDENCY_UNAVAILABLE",
      error: `this Manager cannot tell when ${name}'s credential expires, so it cannot sleep it safely; ${reason ?? "update the auth service and try again, or remove the agent"}`,
      outcome: "not-executed",
    },
  };
}

export function buildKeeperTarget(instanceId: string, record: AsleepSeatRecord): KeeperTarget {
  const owner = record.agent.identity.mode === "user" ? record.agent.identity.owner : DEV_OWNER;
  const actor = record.agent.identity.mode === "user" ? record.agent.identity.actor : record.agent.identity.id;
  return {
    owner,
    actor,
    lifecycleUid: record.agent.identity.lifecycleUid,
    asleepAt: record.sleep.at,
    card: {
      id: principalKey(owner, actor).key,
      name: record.agent.displayName ?? record.agent.name,
      ...(record.agent.role ? { role: record.agent.role } : {}),
      kind: "agent",
      meta: { host: hostname(), "ai.cotal.manager.instance": instanceId },
    },
  };
}

export function buildKeeperAuthorityDeps(
  m: Manager,
  config: Readonly<ManagerConfig>,
  state: ManagerStartState,
  getRecord: () => AsleepSeatRecord,
  onPersist: (updated: AsleepSeatRecord) => void,
): KeeperAuthorityDeps {
  return {
    space: config.space,
    managerInstanceId: () => state.managerInstanceId!,
    auth: () => state.auth,
    remoteAuthority: () => config.remoteAuthority,
    serveGrant: () => m["servePlane"].serviceServe?.grant,
    dial: (opts) => m["dial"](opts),
    withEndpointServeExecutor: (fn) => m["withEndpointServeExecutor"](fn),
    evictStaticHolders: async (principals) => {
      if (m["staticLifecycleEvict"]) {
        const out: boolean[] = [];
        for (const p of principals) out.push((await m["staticLifecycleEvict"](p)).verifiedGone === true);
        return out;
      }
      if (!state.auth) return principals.map(() => false);
      return makeHolderEvictor({ space: config.space, servers: config.servers ?? DEFAULT_SERVER, auth: state.auth, log: (line) => console.error(`  ${line}`) })(principals);
    },
    persistKeepers: (keepers) => {
      const cur = getRecord();
      const next: AsleepSeatRecord = { ...cur, sleep: { ...cur.sleep, keepers } };
      writeAsleepSeatRecord(config.workspaceRoot, next);
      onPersist(next);
    },
  };
}
