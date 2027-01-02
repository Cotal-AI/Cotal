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

/** The pause before another new credential, and the longest one before another sign-in with the same credential. */
const KEEPER_RETRY_MS = 30_000;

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
  /** The newest credential. It is used for every sign-in until it is about to expire. */
  private held?: MintedKeeper;
  /** Sign-ins with the held credential that failed since the last one that worked. */
  private failedSignIns = 0;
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
    await this.issue();
    await this.signIn();
    this.armRenewal();
  }

  /** Mint and persist a new credential, before anything signs in with it. */
  private async issue(): Promise<void> {
    const minted = await issuePresenceKeeperCredential(this.deps, {
      owner: this.target.owner,
      actor: this.target.actor,
      lifecycleUid: this.target.lifecycleUid,
    });
    const nowSec = Math.floor(Date.now() / 1_000);
    const next = [...this.keepers.filter((k) => k.exp > nowSec), minted.entry];
    this.keepers.splice(0, this.keepers.length, ...next);
    this.deps.persistKeepers(next);
    this.held = minted;
  }

  /** Sign in with the held credential, in place of the present connection. */
  private async signIn(): Promise<void> {
    const previous = this.nc;
    this.nc = await this.deps.dial({ ...standaloneConnectOpts({ creds: this.held!.creds, tls: false }), maxReconnectAttempts: -1 });
    if (!previous) return;
    try { await drainAndClose(previous); } catch { try { await previous.close(); } catch { /* ignore */ } }
  }

  /** Go on showing the seat as asleep after a fence that did not complete, with the credential the keeper holds. */
  async resume(): Promise<void> {
    this.closed = false;
    this.renewal = this.signIn().then(() => this.armRenewal(), (error: unknown) => this.tryAgain(error));
    await this.renewal;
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

  /** How long the held credential is still good. */
  private heldForMs(): number { return (this.held?.entry.exp ?? 0) * 1_000 - Date.now(); }

  private armRenewal(): void {
    this.failedSignIns = 0;
    this.renewIn(Math.max(5_000, this.heldForMs() - KEEPER_RENEW_LEAD_MS), true);
  }

  /** After a failed sign-in or renewal. A credential that is not about to expire is used again, so an outage adds no
   *  ledger row for each try. */
  private tryAgain(error: unknown): void {
    if (this.closed) return;
    console.error(`! presence keeper renewal ${this.target.card.name}: ${rejectionText(error)}`);
    const fresh = this.heldForMs() <= KEEPER_RENEW_LEAD_MS;
    this.renewIn(fresh ? KEEPER_RETRY_MS : Math.min(KEEPER_RETRY_MS, 1_000 * 2 ** this.failedSignIns++), fresh);
  }

  private renewIn(delayMs: number, fresh: boolean): void {
    if (this.closed) return;
    if (this.renewTimer) clearTimeout(this.renewTimer);
    this.renewTimer = setTimeout(() => {
      this.renewal = this.renewCredential(fresh).catch((error: unknown) => this.tryAgain(error));
    }, delayMs);
    this.renewTimer.unref?.();
  }

  private async renewCredential(fresh = true): Promise<void> {
    if (this.closed) return;
    if (fresh) await this.issue();
    if (this.closed) return;
    await this.signIn();
    // Fence superseded keeper entries once the replacement connection is up.
    const { entry } = this.held!;
    const prior = this.keepers.filter((k) => k.credentialId !== entry.credentialId);
    if (prior.length > 0) {
      const fenced = await fencePresenceKeepers(this.deps, prior);
      const kept = fenced.ok ? [entry] : [...fenced.remaining, entry];
      this.deps.persistKeepers(kept);
      this.keepers.splice(0, this.keepers.length, ...kept);
    }
    this.armRenewal();
  }
}

const MIN_SLEEP_DURATION_MS = 5 * 60_000;
/** Margin before `rootExpiresAt` at which `wakeBy` lands on a user-auth mesh (1 hour). */
export const USER_SLEEP_WAKE_BY_MARGIN_MS = 3_600_000;
const QUIESCE_CALL_TIMEOUT_MS = 5_000;
const MAX_CONTROL_REPLY_BYTES = 16 * 1024;

/** The conversation a connector names for a sleep. `unused`: it has had no turn, so nothing of it is saved. */
export type QuiescedConversation = { sessionId: string; sessionFile?: string; unused?: true };
type QuiesceAnswer = ({ ok: true } & QuiescedConversation) | { ok: false; reason: string };

function quiesceAnswer(parsed: { ok?: unknown; sessionId?: unknown; sessionFile?: unknown; unused?: unknown; reason?: unknown }): QuiesceAnswer {
  if (parsed.ok === true && typeof parsed.sessionId === "string" && parsed.sessionId.trim()) {
    return {
      ok: true,
      sessionId: parsed.sessionId.trim(),
      ...(typeof parsed.sessionFile === "string" && parsed.sessionFile.trim() ? { sessionFile: parsed.sessionFile.trim() } : parsed.unused === true ? { unused: true } : {}),
    };
  }
  return { ok: false, reason: typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason : "quiesce refused" };
}

/** Ask again for a moment while the connector asks whether a workflow turn is waiting. */
async function pastTurnPull<T extends { ok: true } | { ok: false; reason: string }>(ask: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    const answer = await ask();
    if (answer.ok || !/turn pull in flight/i.test(answer.reason) || Date.now() + 100 >= deadline) return answer;
    await new Promise((r) => setTimeout(r, 75));
  }
}

async function askConnector(endpoint: ControlEndpoint, op: "quiesce" | "session"): Promise<Record<string, unknown>> {
  // Without `sleep`, a connector that has to ask its harness says nothing about sleep.
  return JSON.parse(await controlCall(endpoint, op === "session" ? { op, sleep: true } : { op }, { timeoutMs: QUIESCE_CALL_TIMEOUT_MS, maxReplyBytes: MAX_CONTROL_REPLY_BYTES })) as Record<string, unknown>;
}

export function callControlQuiesce(endpoint: ControlEndpoint): Promise<QuiesceAnswer> {
  return pastTurnPull(async () => quiesceAnswer(await askConnector(endpoint, "quiesce")));
}

/** What the connector would answer to a quiesce now. The agent is not paused. A connector that doesn't say it
 *  leaves `background` unknown and names no conversation. */
export function callControlSleepCheck(endpoint: ControlEndpoint): Promise<
  | { ok: true; background: "none" | "unknown"; conversation?: QuiescedConversation }
  | { ok: false; reason: string }
> {
  return pastTurnPull(async () => {
    const { sleep } = await askConnector(endpoint, "session");
    if (typeof sleep !== "object" || sleep === null) return { ok: true as const, background: "unknown" as const };
    const answer = quiesceAnswer(sleep);
    if (!answer.ok) return answer;
    const { ok, ...conversation } = answer;
    return { ok, conversation, background: (sleep as { background?: unknown }).background === "none" ? "none" as const : "unknown" as const };
  });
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
  preserveEnding = false,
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
      writeAsleepSeatRecord(config.workspaceRoot, next, preserveEnding ? cur : undefined);
      onPersist(next);
    },
  };
}
