import { generationKey, recordGenerationRoot, recordParentAdmission } from "./managed-parent-admission.js";
/**
 * The decisions the auth callout runs for every connect: the connect authority, the native-key
 * issuance recorder and the permission hooks. The full auth service and a callout-only replica
 * compose the same hooks over their own connections, so a connect gets the same answer from
 * whichever process the broker's queue group picks.
 */
import type { JetStreamManager } from "@nats-io/jetstream";
import type { KV } from "@nats-io/kv";
import {
  acceptedReadGrant, actorLedgerSource, assertDerivedOwnerToken, assertLifecycleToken, canonicalJson, connectionAcceptedToken, credRowKey, epAuthBucket, EpEnvelopeError, DISPLAY_LABEL_PURGE_SCOPE, TAGS_CAPABILITY,
  importNativeSubjectPermissions, mintGeneration, parseServiceSpec, prepareListing, parseServiceStatus, readPluginChannelSpaceState, readSvcRecordLeader, recordSpecKey, recordStatusKey,
  RECORD_KINDS, remoteManagerServePrincipal, serveIssuanceGateKv, SERVICE_ACCESS_TTL_SECONDS, SERVICE_SESSION_ANCHORS_FIELD, writeAcceptedRow,
  type EpGateState, type HeldIssuerSession, type IssuedAuthorityRef, type IssuerSession, type PluginChannelSpaceSnapshot, type SignerAnchor,
} from "@cotal-ai/core";
import type { ManagerInstanceIdentity } from "@cotal-ai/workspace";
import { startAuthCallout, type AuthCalloutLimits, type CalloutAuth, type CalloutConnection } from "./callout.js";
import { assertChatListsContained, readChatParentRow } from "./chat-parent-pin.js";
import { chatAwareAclResolver, type ChatSessionAuthority } from "./chat-session-authority.js";
import { authorizeConnectCredential, authorizeNativeCredential, type ConnectReader } from "./connect-reader.js";
import type { ConnectLimiter } from "./connect-limit.js";
import type { UserTokenIssuer } from "./issuer.js";
import { findActorUnified, ledgerAclResolver, ledgerAuthorizeConnect } from "./ledger.js";
import { IssuanceFenced, type ReleasePolicy, type ReleaseSubject } from "./release-policy.js";
import { registryLinkReader, type LinkReader } from "./agent-link-reader.js";
import { observeGate, registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";
import { recordConnection } from "./connection-records.js";
import { recordCheckedEndpointConnection } from "./checked-endpoint-connection.js";
import { recordSessionConnection } from "./session-connections.js";
import { makeNativeIssuanceRecorder, type NativeIssuance, type NativeIssuanceRecorder } from "./native-issuance.js";
import { liveChannelProfileIsMediated, requireServiceCheckedEnrollment, type LiveChannelAdmissionPolicy } from "./live-channel-admission.js";
import type { NativeServiceCalloutAuthority } from "./native-service-callout.js";
import { calloutPermissions, NATIVE_GRANTED_GENERATION, type DeferredPermissions, type EndpointCallerResolver, type ListingIssuer, type UserCallerIssuer } from "./permissions.js";
import { effectiveEndpointCaller } from "./service-caller-effective.js";
import { verifySessionRedemption } from "./session-redemption.js";
import type { ServiceKeys } from "./store.js";
import type { UserTokenSession, ValidatedUserToken } from "./token.js";

export type ManagerGateVerdict = "candidate" | "unknown" | "not open" | "not this owner's" | "not registered";

/** Leader reads of one manager instance's issuance gate and its registered service records. */
interface ManagerGateReads {
  observeManagerGate(instanceId: string): Promise<EpGateState | null>;
  /** The gate of a legacy manager. An environment-manager gate refuses. */
  observeLegacyManagerGate(instanceId: string): Promise<EpGateState | null>;
  /** Whether `owner` may call this manager instance now: an open gate this owner's manager serves,
   *  at the registered spec revision, with a status at the gate's process epoch. */
  managerGate(owner: string, instanceId: string): Promise<ManagerGateVerdict>;
  /** The same decision with what it read: the gate's process epoch, and for a candidate the session
   *  signing anchors its status declares. That status is the one at the gate's process epoch. */
  managerGateState(owner: string, instanceId: string): Promise<ManagerGateState>;
}

/** One reading of a manager instance's gate and registration. */
export interface ManagerGateState {
  verdict: ManagerGateVerdict;
  /** The gate's process epoch, when the instance has a gate. */
  processEpoch?: number;
  /** Present only on a candidate whose status declares session anchors (SPEC 13.6). */
  sessionAnchors?: readonly SignerAnchor[];
}

export function managerGateReads(deps: {
  space: string;
  /** The auth store, read by a connection that may leader-read it. */
  authKv: KV;
  /** Leader reads of the records store. */
  recordsJsm: JetStreamManager;
  localManager: () => ManagerInstanceIdentity | undefined;
}): ManagerGateReads {
  const { space, authKv, recordsJsm } = deps;
  const observeManagerGate = async (instanceId: string) => serveIssuanceGateKv(authKv, space, { endpoint: "manager", instanceId }).observe();
  const observeLegacyManagerGate = async (instanceId: string) => {
    const gate = await observeManagerGate(instanceId);
    if (gate?.authorityFamily === "environment-manager")
      throw new EpEnvelopeError("permission-denied", `manager instance ${instanceId} belongs to the environment-manager authority family`);
    return gate;
  };
  const managerGateState = async (owner: string, instanceId: string): Promise<ManagerGateState> => {
    const localManager = deps.localManager();
    const gate = await observeLegacyManagerGate(instanceId);
    if (!gate) return { verdict: "unknown" };
    const at = (verdict: ManagerGateVerdict): ManagerGateState => ({ verdict, processEpoch: gate.processEpoch });
    if (gate.state !== "open") return at("not open");
    const remotePrincipal = remoteManagerServePrincipal(owner, instanceId);
    const local = localManager?.instanceId === instanceId && gate.principal === `local.${localManager.serveIdentity.id}`;
    const remote = gate.principal === remotePrincipal;
    if (!local && !remote) return at("not this owner's");
    const rec = await readSvcRecordLeader(recordsJsm, space, recordSpecKey(RECORD_KINDS.svc, ["manager", instanceId]));
    if (!rec || "deleted" in rec) return at("not registered");
    const spec = parseServiceSpec(rec.value, { endpoint: "manager" });
    if (spec.owner !== (local ? "local" : owner) || rec.revision !== gate.registrationRevision) return at("not registered");
    const statusRec = await readSvcRecordLeader(recordsJsm, space, recordStatusKey(RECORD_KINDS.svc, ["manager", instanceId]));
    if (!statusRec || "deleted" in statusRec) return at("not registered");
    const status = parseServiceStatus(statusRec.value);
    if (status.observedSpecRevision < rec.revision || status.epoch !== gate.processEpoch) return at("not registered");
    // Read from the status just matched to the gate's process epoch, so anchors of an earlier
    // epoch never count.
    const anchors = status[SERVICE_SESSION_ANCHORS_FIELD] as readonly SignerAnchor[] | undefined;
    return { ...at("candidate"), ...(anchors !== undefined ? { sessionAnchors: anchors } : {}) };
  };
  const managerGate = async (owner: string, instanceId: string): Promise<ManagerGateVerdict> => (await managerGateState(owner, instanceId)).verdict;
  return { observeManagerGate, observeLegacyManagerGate, managerGate, managerGateState };
}

/** The callout's hooks, as `startAuthCallout` and `calloutPermissions` take them. */
export interface CalloutAuthority {
  authorizeConnect: (t: ValidatedUserToken) => Promise<void>;
  /** The permanent agent link reader the callout, the connect arm and the mint read on every
   *  linked bearer and linked grant. */
  links: LinkReader;
  resolvePluginChannelState: (space: string) => Promise<PluginChannelSpaceSnapshot["state"]>;
  /** The callout's required native-key issuance recorder (SPEC 13.1 `natkey.`): create-only, then
   *  the same connect authority re-read before the minted JWT may leave. */
  recordIssuance: NativeIssuanceRecorder;
  authorizeManagerCaller: (owner: string, instanceId: string) => Promise<void>;
  /** The callout's issuance of an interactive user's `manager-caller` view (SPEC 13.15): on the
   *  process's held issuer session, it stages and releases evidence bound to the actor-ledger row
   *  and writes the connection's accepted row, or renews the generation that row already names. */
  issueUserCaller: UserCallerIssuer;
  /** The callout's listing issuance (SPEC 13.15, "Listing issuance") for an agent connection or an
   *  unissued manager-caller view, on the same held issuer session: a fresh listing generation
   *  bound to the actor-ledger row, or the one the connection's listing token already names when
   *  the ceiling is identical. Any other row leaves the connection without the listing rows. */
  issueListing: ListingIssuer;
  /** Fresh generic endpoint caller rights for the authenticated exact actor lifecycle. */
  resolveEndpointCaller: EndpointCallerResolver;
  /** #2312: may this principal hold this one session? Leader-reads the redeemed `session.<id>` row
   *  and the serving manager gate; returns the session claim (expiry from the row) or throws. */
  verifySession: (
    principal: { owner: string; actor: string; lifecycleUid?: string },
    claim: { endpoint: string; sessionId: string; epoch: number; grantSig?: string; grant?: unknown },
  ) => Promise<UserTokenSession>;
}

interface CalloutAuthorityDeps {
  space: string;
  releasePolicy?: ReleasePolicy;
  /** The issuer session this process holds for user-caller issuance. Its owner closes it. */
  issuer: HeldIssuerSession;
  /** The provider state dir holding the actor ledger. */
  dir: string;
  dataAccount: ServiceKeys["dataAccount"];
  /** The registry the issuance rows are written on and endpoint caller rights are read from. */
  registry: LifecycleRegistry;
  /** The proved connect-credential reader. Throws while it is not bound. */
  reader: () => ConnectReader | Promise<ConnectReader>;
  chat: Pick<ChatSessionAuthority, "isChatPrincipal" | "authorizeConnect">;
  gate: ManagerGateReads;
  /** Leader reads of the sessions store, for session redemption. */
  recordsJsm: JetStreamManager;
  /** Present only when the service host bootstrapped its caller payload. */
  checkCallerPayload?: () => Promise<void>;
  admitRequests?: true;
  /** Throws once this process must authorize nothing more: a fenced plane, a stopping replica. */
  refuse: () => void;
}

export function pluginChannelStateResolver(recordsJsm: JetStreamManager, space: string, refuse: () => void = () => {}): CalloutAuthority["resolvePluginChannelState"] {
  return async (requestedSpace) => {
    refuse();
    if (requestedSpace !== space) throw new EpEnvelopeError("permission-denied", "channel routing state belongs to a different space");
    const { state } = await readPluginChannelSpaceState(recordsJsm, space);
    refuse();
    return state;
  };
}

async function deferredIssue(issuer: HeldIssuerSession,
  prepare: (session: IssuerSession, beforeCommit: () => Promise<void>) => Promise<{ permissions: Record<string, unknown>; commit(): Promise<void> }>,
): Promise<DeferredPermissions> {
  let answer!: (prepared: DeferredPermissions) => void, reject!: (error: unknown) => void;
  const ready = new Promise<DeferredPermissions>((resolve, refused) => { answer = resolve; reject = refused; });
  let decide!: (release: boolean) => void, decided = false;
  const decision = new Promise<boolean>((resolve) => { decide = resolve; });
  let finalCheck = async () => {};
  const finished = issuer.run(async (session) => {
    const prepared = await prepare(session, () => finalCheck());
    answer({ permissions: prepared.permissions, finalize: async (release, beforeCommit) => {
      finalCheck = beforeCommit ?? finalCheck;
      if (!decided) { decided = true; decide(release); }
      await finished;
    } });
    if (await decision) await prepared.commit();
  });
  void finished.catch(reject);
  return ready;
}

/** The connection record of one admission. It is written before the issuance fence, as the natkey row is: a revoke that lands after the fence finds the record. */
async function recordAdmission(registry: LifecycleRegistry, space: string, i: NativeIssuance): Promise<void> {
  if (!i.connection) throw new Error("connection record requires the broker's coordinates for this connection");
  await recordConnection(registryStores(registry).authKv, { space, token: i.token, connection: i.connection, exp: i.exp,
    ...(i.mediatedChannels === true ? { mediatedChannels: true } : {}), ...(i.mediatedManagerIngress === true ? { mediatedManagerIngress: true } : {}),
    ...(i.mediatedArtifactIngress === true ? { mediatedArtifactIngress: true } : {}),
    ...(i.generation !== undefined ? { generation: i.generation } : {}) });
}

function authorizeCalloutConnect(deps: CalloutAuthorityDeps, links: LinkReader): (t: ValidatedUserToken) => Promise<void> {
  const { space, dir, chat, refuse } = deps;
  const fileArm = ledgerAuthorizeConnect(dir, links, () => pluginChannelStateResolver(deps.recordsJsm, space, refuse)(space));
  return async (t) => {
    if (chat.isChatPrincipal(t.owner, t.act.actor)) await chat.authorizeConnect(t);
    else await fileArm(t);
  };
}

function calloutReleaseSubject(deps: CalloutAuthorityDeps, t: ValidatedUserToken): ReleaseSubject | undefined {
  const { owner, act } = t;
  if (deps.chat.isChatPrincipal(owner, act.actor)) return { kind: "chat-session", owner };
  try {
    const row = findActorUnified(deps.dir, owner, act.actor);
    if (row && row.lifecycleUid === act.lifecycleUid && act.lifecycleUid !== undefined && act.agentUid === undefined && row.agentUid === undefined) {
      if (row.kind === "interactive") return { kind: "person", owner };
      return { kind: "agent", owner, actor: act.actor, lifecycleUid: act.lifecycleUid };
    }
  } catch (error) {
    console.error(`auth-service: issuance policy could not read the callout grant for ${owner}.${act.actor}: ${error instanceof Error ? error.message : String(error)}`);
    throw new IssuanceFenced();
  }
  return undefined;
}

/** The late check of a connect, after its records are written. */
async function releaseConnect(deps: CalloutAuthorityDeps, t: ValidatedUserToken): Promise<void> {
  if (!deps.releasePolicy) return;
  const subject = calloutReleaseSubject(deps, t);
  if (!subject) throw new IssuanceFenced();
  await deps.releasePolicy.release(subject);
}

function endpointCallerResolver(deps: CalloutAuthorityDeps, registry: LifecycleRegistry,
  dataAccount: ServiceKeys["dataAccount"], dir: string, chat: CalloutAuthorityDeps["chat"], refuse: () => void): EndpointCallerResolver {
  return async (t) => {
    refuse();
    if (chat.isChatPrincipal(t.owner, t.act.actor)) return { capabilities: [] };
    const grantee = { owner: t.owner, actor: t.act.actor, lifecycleUid: assertLifecycleToken(t.act.lifecycleUid ?? "", "caller lifecycleUid") };
    const effective = await effectiveEndpointCaller(registry, dataAccount.pub, dir, grantee), checkCallerPayload = deps.checkCallerPayload;
    if (effective.capabilities.length && !checkCallerPayload)
      throw new EpEnvelopeError("failed-precondition", "endpoint caller rights require actual host payload bootstrap");
    if (effective.capabilities.length) await checkCallerPayload!();
    const image = canonicalJson(effective);
    return { ...effective, ...(effective.expiresAt === undefined ? {} : { expiresAt: Math.min(effective.expiresAt, Math.floor(Date.now() / 1000) + SERVICE_ACCESS_TTL_SECONDS) }), recheck: async () => {
      refuse();
      if (effective.capabilities.length) await checkCallerPayload!();
      refuse();
      const current = await effectiveEndpointCaller(registry, dataAccount.pub, dir, grantee);
      if (canonicalJson(current) !== image) throw new EpEnvelopeError("permission-denied", "endpoint caller authority changed before release");
    } };
  };
}

function sessionVerifier(deps: CalloutAuthorityDeps): CalloutAuthority["verifySession"] {
  const { refuse, space, gate } = deps;
  return async (principal, claim) => {
    refuse();
    return verifySessionRedemption({
      jsm: deps.recordsJsm,
      space,
      managerGate: (owner, instanceId) => gate.managerGateState(owner, assertLifecycleToken(instanceId, "serving.instanceId")),
    }, principal, claim);
  };
}

export function calloutAuthority(deps: CalloutAuthorityDeps): CalloutAuthority {
  const { space, issuer, dir, dataAccount, registry, chat, gate, refuse, releasePolicy } = deps, links = registryLinkReader(registry),
    connectArm = authorizeCalloutConnect(deps, links), fileArm = ledgerAuthorizeConnect(dir, links, () => pluginChannelStateResolver(deps.recordsJsm, space, refuse)(space));
  // The callout's issuance evidence: create-only natkey row, then the connect authority re-read
  // in the same stream before the minted JWT may leave. For a chat session this re-read is the
  // post-sign fence: its own head and root credential, its parent pin and its holder index.
  const recordIssuance = makeNativeIssuanceRecorder(registry, async (t) => {
    refuse();
    await connectArm(t);
    await authorizeConnectCredential(await deps.reader(), t, Date.now);
    if (t.act.view === "session-caller") {
      await verifySessionRedemption({
        jsm: deps.recordsJsm, space,
        managerGate: (owner, instanceId) => gate.managerGateState(owner, instanceId),
      }, { owner: t.owner, actor: t.act.actor, lifecycleUid: t.act.lifecycleUid }, t.act.session!);
    }
  });
  // Before a sign-in may carry display label rows, its root credential is proved live. Every label request proves it again.
  const assertLabelRoot = async (t: ValidatedUserToken, uid: string, credid: string) => {
    refuse();
    if ((await observeGate(registry, uid))?.row.state !== "open")
      throw new EpEnvelopeError("permission-denied", "display labels require an open caller lifecycle");
    await authorizeNativeCredential(await deps.reader(), { owner: t.owner, actor: t.act.actor, uid, credid }, Date.now, true);
    await fileArm(t);
  };
  return {
    links, resolvePluginChannelState: pluginChannelStateResolver(deps.recordsJsm, space, refuse),
    resolveEndpointCaller: endpointCallerResolver(deps, registry, dataAccount, dir, chat, refuse),
    authorizeConnect: async (t) => {
      refuse();
      const subject = releasePolicy && calloutReleaseSubject(deps, t);
      if (releasePolicy && subject) await releasePolicy.admit(subject);
      await connectArm(t);
      await authorizeConnectCredential(await deps.reader(), t, Date.now);
      if (releasePolicy && !subject) throw new IssuanceFenced();
    },
    recordIssuance: async (i) => {
      refuse();
      await recordSessionConnection(registryStores(registry).authKv, i, { jsm: deps.recordsJsm, space, secret: dataAccount.signingSeed });
      await recordAdmission(registry, space, i);
      if (i.checkedEndpointIngress === true) {
        if (!i.connection || !i.generation) throw new Error("Checked ingress requires broker coordinates and an issued generation.");
        await recordCheckedEndpointConnection(registryStores(registry).authKv, space, dataAccount.pub, i.token, i.connection, i.generation, i.exp);
      }
      await recordIssuance(i);
      await releaseConnect(deps, i.token);
    },
    authorizeManagerCaller: async (owner, instanceId) => {
      refuse();
      const verdict = await gate.managerGate(owner, assertLifecycleToken(instanceId, "managerInstanceId"));
      if (verdict !== "candidate") throw new Error(`manager instance ${instanceId} is ${verdict} at the permission mint`);
    },
    issueUserCaller: async ({ t, connId, mint, grantOccurrence, checkedEndpointDirectGrants, defer }) => {
      refuse();
      const owner = assertDerivedOwnerToken(t.owner), actor = t.act.actor,
        uid = assertLifecycleToken(t.act.lifecycleUid ?? "", "lifecycleUid"), acceptedToken = connectionAcceptedToken(connId);
      const source = actorLedgerSource(space, owner, actor, uid);
      const directRoot = checkedEndpointDirectGrants && deps.admitRequests === true ? t.act.credentialId : undefined;
      const sources = directRoot ? [source, { space, bucket: epAuthBucket(space), key: credRowKey(uid, directRoot) }] : [source];
      const labelRoot = t.act.view === undefined && t.act.scope?.includes(TAGS_CAPABILITY) && !chat.isChatPrincipal(owner, actor) ? t.act.credentialId : undefined;
      const labels = labelRoot === undefined ? undefined : true;
      const prepare = async (session: IssuerSession, beforeCommit: () => Promise<void>) => {
        // The row this connection's nonce names, read the way the client reads it.
        const existing = await session.nc.request(acceptedReadGrant(space, acceptedToken), new Uint8Array(0), { timeout: 3000 });
        const code = existing.headers?.code ?? 0;
        const status = existing.headers?.get("Status") ?? "";
        const missing = code === 404 || status.startsWith("404");
        if (!missing && (code >= 400 || status !== ""))
          throw new Error(`callout permissions: the accepted-row read for this connection failed (${code || status})`);
        if (missing) {
          // The generation ends with this bearer, which is already its resolution bound.
          const generation = mintGeneration(t.exp);
          const perms = mint({ generation, acceptedToken, listing: true }, labels);
          const ref = { space, owner, actor, uid, generation };
          return { permissions: { ...perms, [NATIVE_GRANTED_GENERATION]: generation }, commit: async () => {
            const prepared = await session.store.stage({
              version: 1, ref, sources, permissions: importNativeSubjectPermissions(perms), expiresAt: t.exp,
            });
            await session.store.release(prepared, async () => {});
            try {
              if (labelRoot !== undefined) await assertLabelRoot(t, uid, labelRoot);
              // Path B's release seam: the authority check sits directly before the accepted-row write.
              await beforeCommit();
              if (labelRoot !== undefined) recordGenerationRoot(dir, space, ref, labelRoot);
              if (grantOccurrence) recordParentAdmission(dir, space, "generation", generationKey(ref), grantOccurrence);
              await writeAcceptedRow(session.accepted, acceptedToken, ref);
            } catch (error) {
              await session.store.retire(ref);
              throw error;
            }
          } };
        }
        const row = JSON.parse(new TextDecoder().decode(existing.data)) as { version?: unknown; ref?: IssuedAuthorityRef };
        const ref = row.ref;
        if (row.version !== 1 || ref === undefined || ref.space !== space || ref.owner !== owner || ref.actor !== actor || ref.uid !== uid)
          throw new Error("callout permissions: this connection's accepted row names another issued reference; reconnect under a new nonce");
        // A generation issued before the label rows or the listing row existed renews its recorded ceiling, without them.
        const binding = { generation: ref.generation, acceptedToken };
        const renew = async ([ceiling, ...older]: (() => Record<string, unknown>)[]): Promise<Record<string, unknown>> => {
          const perms = ceiling!();
          try {
            await session.store.confirm(ref, importNativeSubjectPermissions(perms), checkedEndpointDirectGrants ? sources : undefined);
            return perms;
          } catch (e) {
            if (older.length && e instanceof EpEnvelopeError && e.code === "failed-precondition") return renew(older);
            throw e;
          }
        };
        const perms = await renew([...(labels ? [() => mint({ ...binding, listing: true }, labels)] : []),
          () => mint({ ...binding, listing: true }), () => mint(binding)]);
        return { permissions: { ...perms, [NATIVE_GRANTED_GENERATION]: ref.generation }, commit: async () => {} };
      };
      if (defer) return deferredIssue(issuer, prepare);
      return issuer.run(async (session) => {
        const prepared = await prepare(session, async () => {});
        await prepared.commit();
        return prepared.permissions;
      });
    },
    issueListing: async ({ t, connId, mint, mintEndpointCalls, seeActivation, defer }) => {
      refuse();
      const owner = assertDerivedOwnerToken(t.owner), actor = t.act.actor, uid = assertLifecycleToken(t.act.lifecycleUid ?? "", "lifecycleUid"),
        source = actorLedgerSource(space, owner, actor, uid);
      const labelCaller = (t.act.view === undefined && t.act.scope?.some(scope => scope === TAGS_CAPABILITY || scope === DISPLAY_LABEL_PURGE_SCOPE)) ||
        t.act.view === "channel-purger";
      const credid = labelCaller && !chat.isChatPrincipal(owner, actor) ? t.act.credentialId : undefined;
      const root = credid === undefined ? undefined : { space, bucket: epAuthBucket(space), key: credRowKey(uid, credid) };
      const endpointCred = deps.admitRequests === true && mintEndpointCalls ? t.act.credentialId : undefined;
      const extension = endpointCred && mintEndpointCalls ? { mint: mintEndpointCalls,
        sources: [source, { space, bucket: epAuthBucket(space), key: credRowKey(uid, endpointCred) }] } : undefined;
      const beforeRelease = credid === undefined ? undefined : () => assertLabelRoot(t, uid, credid);
      const prepare = async (session: IssuerSession, beforeCommit: () => Promise<void>) => {
        // The horizon is the bearer's expiry, which bounds every connection minted on it.
        const prepared = await prepareListing(session, {
          space, owner, actor, uid, connId, horizon: t.exp, sources: root ? [source, root] : [source], expiresAt: t.exp, seeActivation,
          // Path A uses core's release seam: check, activation CAS, then the accepted-row write.
          beforeRelease: async () => { await beforeRelease?.(); await beforeCommit(); },
        }, mint, extension);
        return prepared;
      };
      if (defer) return deferredIssue(issuer, prepare);
      return issuer.run(async (session) => {
        const prepared = await prepare(session, async () => {});
        await prepared.commit();
        return prepared.permissions;
      });
    },
    verifySession: sessionVerifier(deps),
  };
}

/** Subscribe the auth callout on `nc` with these hooks. The full service and a replica both start
 *  their callout here, so they answer with the same options and the same limits. */
export function serveCallout(nc: CalloutConnection, args: {
  space: string;
  eventPayloadsWithheld?: boolean;
  liveChannelAdmission?: LiveChannelAdmissionPolicy;
  /** The provider state dir holding the actor ledger. */
  dir: string;
  callout: Pick<CalloutAuth, "xkey" | "account">;
  dataAccount: ServiceKeys["dataAccount"];
  issuer: UserTokenIssuer;
  hooks: CalloutAuthority;
  beforeRelease?: () => void;
  serviceAuthority?: NativeServiceCalloutAuthority;
  limits?: AuthCalloutLimits;
  /** The connect limits, shared with the exchange in the full service. Absent: the callout keeps
   *  its own at the defaults, as a replica does. */
  connectLimiter?: ConnectLimiter;
  /** Where the line of each answered connect goes: the host's own log. */
  log: (line: string) => void;
}): { done: Promise<void>; drain(): Promise<void> } {
  const { space, dir, callout, issuer, hooks } = args;
  const resolveLedgerAcl = ledgerAclResolver(dir, hooks.links);
  const resolveAcl = chatAwareAclResolver(dir, resolveLedgerAcl);
  const resolveRoutedAcl = chatAwareAclResolver(dir, (token) => resolveLedgerAcl(token, true));
  return startAuthCallout(nc, {
    ...(args.serviceAuthority !== undefined ? { serviceAuthority: args.serviceAuthority } : {}),
    xkeySeed: callout.xkey.seed,
    authAccount: { pub: callout.account.pub, signingSeed: callout.account.signingSeed },
    dataAccount: args.dataAccount,
    space,
    token: { key: issuer.localKeySet(), issuer: issuer.issuer },
    authorizeActor: hooks.authorizeConnect,
    links: hooks.links,
    recordIssuance: hooks.recordIssuance,
    ...(args.beforeRelease ? { beforeRelease: args.beforeRelease } : {}),
    // A chat principal resolves from its closed row (the agent leaf, no role); every other
    // principal from the grant ledger.
    permissionsFor: calloutPermissions(
      async (token, enabled) => {
        const acl = await (enabled ? resolveRoutedAcl : resolveAcl)(token);
        if (enabled && acl.kind === undefined)
          assertChatListsContained(readChatParentRow(dir, token.owner), {
            read: [...(acl.allowSubscribe ?? []), ...(acl.literalSubscribe ?? [])], post: acl.allowPublish ?? [],
          }, true);
        const target = { space, owner: token.owner, actor: token.act.actor, lifecycleUid: assertLifecycleToken(token.act.lifecycleUid ?? "") };
        // These views mint only their scoped Manager, session, or DM-reader rows, never native channels.
        const scopedView = token.act.view === "manager-caller" || token.act.view === "session-caller" || token.act.view === "dm-reader";
        if (acl.channelProfile === "service-checked") requireServiceCheckedEnrollment(dir, target);
        const mediated = !scopedView && acl.kind !== "interactive" &&
          await liveChannelProfileIsMediated(dir, target, args.liveChannelAdmission, acl.channelProfile);
        const checkedEndpointIngress = mediated && acl.kind === "managed-agent" && acl.channelProfile === "service-checked" &&
          await args.liveChannelAdmission?.checkedEndpointReady?.(target) === true;
        return { ...acl, ...(args.eventPayloadsWithheld === true ? { eventPayloads: false } : {}),
          ...(mediated ? { mediatedChannels: true, ...(args.liveChannelAdmission?.post === true ? { mediatedChannelPost: true } : {}),
             ...(acl.channelProfile === "service-checked" && acl.kind === "managed-agent" && args.liveChannelAdmission?.follow === true ? { mediatedChannelFollow: true } : {}),
             ...(acl.kind === "managed-agent" && args.liveChannelAdmission?.managerIngress === true ? { mediatedManagerIngress: true } : {}),
             ...(acl.kind === "managed-agent" && args.liveChannelAdmission?.artifactIngress === true ? { mediatedArtifactIngress: true } : {}),
             ...(checkedEndpointIngress ? { checkedEndpointIngress: true as const } : {}),
             recheckMediatedChannels: async () => {
               const row = findActorUnified(dir, target.owner, target.actor);
               if (acl.kind === "managed-agent" && row?.lifecycleUid !== target.lifecycleUid)
                 throw new Error("The mediated channel lifecycle changed before release.");
               const marker = row?.channelProfile;
               if (!await liveChannelProfileIsMediated(dir, target, args.liveChannelAdmission, marker)) throw new Error("The mediated channel profile changed before release.");
               if (checkedEndpointIngress && (marker !== "service-checked" || await args.liveChannelAdmission?.checkedEndpointReady?.(target) !== true))
                 throw new Error("The checked endpoint ingress changed before release.");
            } } : {}) };
      },
      hooks.authorizeManagerCaller, hooks.verifySession, hooks.issueUserCaller, hooks.resolveEndpointCaller, hooks.issueListing, hooks.resolvePluginChannelState,
    ),
    log: args.log,
    ...(args.limits !== undefined ? { limits: args.limits } : {}),
    ...(args.connectLimiter !== undefined ? { connectLimiter: args.connectLimiter } : {}),
  });
}
