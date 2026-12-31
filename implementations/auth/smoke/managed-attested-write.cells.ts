/**
 * Cells for the authority-owned attested managed-child write, in a private in-process rig.
 *
 * The function under test, `writeAttestedManagedChild` in ../src/managed-attested-write.ts, does not
 * exist yet. Every cell that needs it reports "function absent" until it does, so a red run names that
 * one reason. The cells marked green (G0 to G2 and the R10L compatibility control) use only existing
 * code and pass on the base: they show the rig itself works, so a red cell is never a setup failure.
 * Numbers N1 and up are reserved for the later narrowing operation; nothing here uses them.
 *
 * The function is write-only: it verifies the request, claims the uid, consumes the one-time handoff and
 * writes the row with its edge. It provisions nothing. The cells reach its faults only through handles it
 * already receives (the claim, the handoff store, the issuer settings); it has no parameter for a test.
 *
 * Group O (O1 to O8) pins one interface, `admitAndConsumeHostedParent` in ../src/service-managed-agents.ts,
 * which admits a start, runs a closed uid policy and consumes the handoff, and is the only place the handoff is
 * consumed. Until it exists each O cell fails, and the ones that call it report "function absent".
 */
import { createServer } from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm, type KV } from "@nats-io/kv";
import type { NatsConnection } from "@nats-io/transport-node";
import {
  actorLedgerSource, capabilityWithin, EpEnvelopeError, ensureIssuedStores, epAuthBucket, epRequestSubject, issuedBucket, mintGeneration,
  lifecycleHeadKey, mintCreds, mintLifecycleUid, newIdentity, openIssuedStore, parseActorLedgerSource, patternInAllow, remoteManagerServePrincipal, resolveReadAcl, runDriverCaller, setupSpaceStreams, uidReservationKey,
  type IssuedCaller, type IssuedSourceRef, type IssuerSession, type RemoteManagedAgentEnrollmentRequest, type RemoteManagedAgentEnrollmentResult, type RunAdmission, type SpaceAuth,
} from "@cotal-ai/core";
import {
  assertWithinRunDelegation, findActorUnified, findInteractiveActor, findManagedActor, grantActor, grantManagedActor, ledgerActorSourceIsLive, ledgerRowFilename,
  managedActorLedgerDir, newActorToken, revokeActor, revokeManagedActor, withManagedGrantTransaction, type ActorRow,
} from "../src/ledger.js";
import {
  activateLifecycle, beginHeadRetirementWithinBarrier, completeHeadRetirementWithinBarrier, readUidReservation,
  registryStores, tryReserveUid, type LifecycleRegistry,
} from "../src/lifecycle-registry.js";
import { assertManagedParentContinuity, captureManagedParent } from "../src/managed-parent-edge.js";
import { authorizeRemoteManagedAgentEnrollment, resolveRemoteSpawner, type ObserveManagerGate } from "../src/managed-agent-enrollment.js";
import { captureGrantOccurrence, generationKey, readParentAdmission, recordParentAdmission, runParentAdmissionKey } from "../src/managed-parent-admission.js";
import { childHandoffWasConsumed } from "../src/managed-child-handoff.js";
import { remoteManagerCurrentRegistrationProof } from "../src/retained-manager-validation.js";
import { dispatchManagerAuthorityRequest, handleVerifyManagedAgentEnrollment } from "../src/service-manager-routes.js";
import { managedAgentAuthority, type ManagedAgentDeps } from "../src/service-managed-agents.js";
import { managedRetirementAuthority, type ManagedRetirementDeps } from "../src/service-managed-retirement.js";

export type Narrower = {
  capabilities?: string[]; role?: string | null; subscribe?: string[]; allowSubscribe?: string[]; allowPublish?: string[]; eventPayloads?: false;
};
export interface AttestedWriteArgs {
  owner: string;
  scope: string[];
  request: RemoteManagedAgentEnrollmentRequest;
  proposed: { lifecycleUid: string; narrower?: Narrower };
}
export interface AttestedWriteResult {
  row: ActorRow;
  wrote: boolean;
  final: { subscribe: string[]; allowSubscribe: string[]; allowPublish: string[]; scope: string[]; role?: string; eventPayloads?: false };
}
export interface AttestedWriteDeps {
  space: string;
  dir: string;
  proofSecret: string;
  observeManagerGate: ObserveManagerGate;
  takeObservedSpawnRequest(subject: string, who: { actor: string; tokenHash: string }): Promise<boolean>;
  liveAdmission?: ManagedAgentDeps["liveAdmission"];
  readRunStarterAdmission(runId: string): Promise<RunAdmission | undefined>;
  parentHandoffKv: KV;
  admitAndConsume: HostedFn;
  server: string;
  issuerAuth: () => SpaceAuth;
  composedSourceIsLive: (session: IssuerSession) => (source: IssuedSourceRef) => Promise<boolean>;
  resolvePluginChannelState(space: string): Promise<{ enabled: boolean }>;
  claimUid(uid: string, audit: { owner: string; actor: string; mintedBy: string }): Promise<"won" | "burned">;
  serializedForAlias<T>(dir: string, owner: string, actor: string, fn: () => Promise<T>): Promise<T>;
  eventPayloadsWithheld?: boolean;
}
type WriteFn = (deps: AttestedWriteDeps, args: AttestedWriteArgs) => Promise<AttestedWriteResult>;

export class FunctionAbsent extends Error {
  constructor(name = "writeAttestedManagedChild", file = "managed-attested-write.ts") { super(`function absent: ${name} is not exported by src/${file}`); }
}

const specifier = "../src/managed-attested-write.js";
const loaded = await import(specifier).then((m: { writeAttestedManagedChild?: WriteFn }) => m, (e: unknown) => {
  const missing = (e as { code?: unknown }).code === "ERR_MODULE_NOT_FOUND" || /cannot find module/i.test(String((e as Error).message));
  if (missing && /managed-attested-write/.test(String((e as Error).message))) return {} as { writeAttestedManagedChild?: WriteFn };
  throw e;
});

/** What the single consume interface answers: one closed set of outcomes, each carrying only what its caller needs. */
type HostedResult =
  | { outcome: "spent"; proof: unknown }
  | { outcome: "not-admitted" }
  | { outcome: "already-consumed"; claim: "held" | "none" }
  | { outcome: "uid-refused"; at: "probe" | "holderCheck" | "claim" }
  | { outcome: "consume-failed"; claim: "held" | "none" }
  | { outcome: "consume-unknown"; claim: "held" | "none"; error: unknown };
type HostedFn = (deps: unknown, served: string | undefined, child: unknown, spawner: unknown, grant: unknown, enabled: boolean, policy?: unknown) => Promise<HostedResult>;
const hostedSpecifier = "../src/service-managed-agents.js";
const hostedModule = await import(hostedSpecifier).then((m: { admitAndConsumeHostedParent?: HostedFn }) => m);

const MANAGER_ACTOR = "mgr", EPOCH = 4, REVISION = 9, SECRET = "s".repeat(32);
export const INSTANCE = mintLifecycleUid();
const MANAGER_UID = mintLifecycleUid();
export const PARENT_SCOPE = ["spawn", "run", "tags", "role:worker", "role:other"];
export const PARENT_ACL = ["general", "chan.>"];
const DEFAULT_TARGET = {
  role: "worker", label: "attested", capabilities: ["run"], subscribe: ["general"],
  allowSubscribe: ["general", "chan.a"], allowPublish: ["general", "chan.a"], eventPayloads: false as const,
};
type Target = typeof DEFAULT_TARGET;

export interface DoorAnswer { status: number; body: Record<string, unknown> }
type DoorCtx = Parameters<typeof handleVerifyManagedAgentEnrollment>[2];

/** The one place a rig hands a handler a partial context: the members the route under test reads, cast to the handler's full context type. */
export const partialCtx = <Ctx>(members: object): Ctx => members as unknown as Ctx;

export interface Started { actor: string; tokenHash: string; actorToken: string; subject: string; request: RemoteManagedAgentEnrollmentRequest; }
interface RunStartOptions {
  actor?: string;
  driverOwner?: string;
  manager?: Parameters<FixtureRequest>[4];
  target?: Partial<RemoteManagedAgentEnrollmentRequest["target"]>;
}
type FixtureRequest = (actor: string, tokenHash: string, served?: string, target?: Partial<Record<keyof Target, unknown>>,
  manager?: { instanceId?: string; managerLifecycleUid?: string; owner?: string }) => RemoteManagedAgentEnrollmentRequest;
export interface Rig {
  space: string; dir: string; owner: string; reg: LifecycleRegistry; handoffs: KV;
  /** The rig's own broker connection, address and space auth, for a cell that builds a shipped authority on them. */
  wire: { nc: NatsConnection; servers: string; auth: SpaceAuth };
  name(): string;
  take: AttestedWriteDeps["takeObservedSpawnRequest"];
  parent(over?: Partial<{ owner: string; scope: string[]; allowSubscribe: string[]; allowPublish: string[] }>): ActorRow;
  /** A start that the instance `instanceId` of the parent's owner serves, and that instance's enrollment under it. A
   *  `dedicated` one came on the ingress that live rights admit. */
  start(parent: ActorRow, o?: { actor?: string; instanceId?: string; dedicated?: boolean; served?: boolean; association?: boolean; command?: "live-spawn"; target?: Partial<Record<keyof Target, unknown>> }): Promise<Started>;
  admitRun(parent: ActorRow, opts?: { association?: boolean; delegation?: RunAdmission["delegation"] }): RunAdmission;
  startRun(admission: RunAdmission, opts?: RunStartOptions): Started;
  observeManagerGate: ObserveManagerGate;
  requestFor: FixtureRequest;
  /** One POST to stock's own `handleVerifyManagedAgentEnrollment` over a loopback socket in this process. The context it gets wires verify and commit to the deps this rig builds, with the real dir, KV and issuer session; the observation stand-in is the rig's own. */
  door(body: unknown, over?: Partial<AttestedWriteDeps>, plane?: { noHandoffKv?: true }): Promise<DoorAnswer>;
  prepareRetirement(dir: string, request: unknown, deprovision: ManagedRetirementDeps["deprovisionManagedFootprint"]): Promise<unknown>;
  /** Stock's own `enrollManagedAgent` over the same deps, with the durables it provisions made on the rig's broker. */
  enroll(request: RemoteManagedAgentEnrollmentRequest, over?: Partial<AttestedWriteDeps>, as?: string): Promise<RemoteManagedAgentEnrollmentResult>;
  write(request: RemoteManagedAgentEnrollmentRequest, proposed?: Partial<AttestedWriteArgs["proposed"]>, over?: Partial<AttestedWriteDeps>): Promise<AttestedWriteResult>;
  /** One call of the single consume interface for a started spawn, with the same admission inputs the write builds. */
  hosted(s: Started, policy: unknown, over?: { parentHandoffKv?: KV }): Promise<HostedResult>;
  rowBytes(actor: string): string | undefined;
}
/**
 * `green` passes on the base. `expectedFuture` fails on the base because behaviour the issuer does not have yet is required: it is counted apart from "function absent".
 * `pendingProduct` names the product line the cell waits on: it is printed, and the cell is counted apart and never as a pass, whatever its assertions do.
 */
export type Cell = { id: string; label: string; green?: true; expectedFuture?: true; pendingProduct?: string; run: () => Promise<void> };

const ceilingOf = (row: ActorRow) => ({ scope: [...row.scope], allowSubscribe: [...row.allowSubscribe], allowPublish: [...row.allowPublish] });
export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export const must = (ok: boolean, why: string): void => { if (!ok) throw new Error(why); };

/** A cell's own setup or precondition failed. It is never counted as missing behaviour, whatever the cell expects. */
export class RigDefect extends Error {}
export const precondition = (ok: boolean, why: string): void => { if (!ok) throw new RigDefect(`rig defect, not a finding: ${why}`); };

const spawnSubjectOf = (row: ActorRow): string | undefined => {
  const occurrence = row.originalDelegation?.occurrence;
  return occurrence?.kind === "issued-spawn" ? occurrence.subject : undefined;
};
const custodyInstanceOf = (row: ActorRow): string | undefined => {
  const custody = row.custody;
  return custody !== undefined && custody.kind === "remote-manager" ? custody.instanceId : undefined;
};

type Within = Pick<ActorRow, "scope" | "allowSubscribe" | "allowPublish">;
/** True when no capability, read pattern, post pattern or provisioning subscription of `final` lies outside `ceiling`. */
export const notWider = (final: AttestedWriteResult["final"], ceiling: Within): boolean =>
  final.scope.every(s => capabilityWithin(ceiling.scope, s)) &&
  [...final.allowSubscribe, ...final.subscribe].every(c => patternInAllow(ceiling.allowSubscribe, c)) &&
  final.allowPublish.every(c => patternInAllow(ceiling.allowPublish, c));

/** A KV whose consume write lands and then reports an error, as a lost acknowledgement does. */
function lostConsumeAck(kv: KV): KV {
  return new Proxy(kv, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop === "put") {
        return async (key: string, ...rest: unknown[]) => {
          const landed = await (target.put as unknown as (...a: unknown[]) => Promise<number>).call(target, key, ...rest);
          if (key.startsWith("agentlinkchildconsumed.")) throw new Error("rig: acknowledgement lost after the consume landed");
          return landed;
        };
      }
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** A KV whose consume write lands and then runs `after` once, before the caller sees the answer: the window between the consume and the locked write. */
export function afterConsume(kv: KV, after: () => void): KV {
  let ran = false;
  return new Proxy(kv, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop === "put") {
        return async (key: string, ...rest: unknown[]) => {
          const landed = await (target.put as unknown as (...a: unknown[]) => Promise<number>).call(target, key, ...rest);
          if (key.startsWith("agentlinkchildconsumed.") && !ran) { ran = true; after(); }
          return landed;
        };
      }
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** A KV whose puts run through `around(key, put)`; every other member is the real one. */
function aroundPut(kv: KV, around: (key: string, put: () => Promise<number>) => Promise<number>): KV {
  return new Proxy(kv, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop === "put") return (key: string, ...rest: unknown[]) => around(key, () => (target.put as unknown as (...a: unknown[]) => Promise<number>).call(target, key, ...rest));
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

const handoffFamily = (key: string): string | undefined => /^agentlinkchild(prepared|admitted|released|consumed)\./.exec(key)?.[1];

/** A KV that logs each handoff put (prepared, admitted, released, consumed) once it has landed. */
export const recordingKv = (kv: KV, log: string[]): KV => aroundPut(kv, async (key, put) => {
  const landed = await put();
  const family = handoffFamily(key);
  if (family !== undefined) log.push(family);
  return landed;
});

/** A KV where another attempt's consume lands just before this call's own put, so this call's create-only put loses and writes nothing. */
function rivalConsumeKv(kv: KV): KV {
  let landed = false;
  return aroundPut(kv, async (key, put) => {
    if (key.startsWith("agentlinkchildconsumed.") && !landed) {
      landed = true;
      const released = await kv.get(key.replace("agentlinkchildconsumed.", "agentlinkchildreleased."));
      if (released === null) throw new RigDefect("rig defect, not a finding: the rival could not read the released row it consumes");
      await kv.put(key, released.value, { previousSeq: 0 });
    }
    return put();
  });
}

/** A KV that cannot see the released row of an admitted start, so a consume finds nothing to burn and refuses before it writes anything. */
function hidingReleasedKv(kv: KV): KV {
  return new Proxy(kv, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop === "get") {
        return async (key: string, ...rest: unknown[]) =>
          key.startsWith("agentlinkchildreleased.") ? null : (target.get as unknown as (...a: unknown[]) => Promise<unknown>).call(target, key, ...rest);
      }
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

let branchSeen = false;

/**
 * Reach the state "uid claimed, handoff consumed, no row" through a real fault: the parent is granted
 * again right after the consume lands, so its grant occurrence differs from the one admitted and the
 * locked write finds no verified edge. Asserts what the refusal says about the durable state.
 */
async function refusedAfterConsume(r: Rig, parent: ActorRow, s: Started, uid: string): Promise<EpEnvelopeError> {
  const regrant = () => { grantActor(r.dir, { owner: r.owner, actor: parent.actor, lifecycleUid: parent.lifecycleUid, scope: PARENT_SCOPE, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL }); };
  const refusal = await refuses(() => r.write(s.request, { lifecycleUid: uid }, { parentHandoffKv: afterConsume(r.handoffs, regrant) }));
  const state = (refusal as unknown as { state?: { uidClaimed?: unknown; handoffConsumed?: unknown; rowWritten?: unknown } }).state;
  if (!(refusal instanceof EpEnvelopeError)) throw new Error(`the refusal is not an envelope error: ${refusal.message}`);
  must(state?.uidClaimed === true && state?.handoffConsumed === true && state?.rowWritten === false, `the refusal does not say the uid is claimed, the handoff consumed and no row written: ${JSON.stringify(state)}`);
  must(await childHandoffWasConsumed(r.handoffs, r.space, s.subject) && findManagedActor(r.dir, r.owner, s.actor) === undefined, "the consumed-without-row state was not reached as described");
  if (!branchSeen) {
    branchSeen = true;
    ADMISSION_OBSERVED.push(`CONSUMED-WITHOUT-ROW OBSERVED: with the parent granted again between the consume and the locked write, the first such refusal read: "${refusal.message}" (code ${refusal.code}).`);
  }
  return refusal;
}

export async function refuses(fn: () => Promise<unknown>): Promise<Error> {
  try { await fn(); } catch (e) { if (e instanceof FunctionAbsent) throw e; return e as Error; }
  throw new Error("expected a refusal, but the call succeeded");
}

/** Lines the admission path printed about itself: what the first real issuer session did, so a reader sees what the run touched. */
export const ADMISSION_OBSERVED: string[] = [];
const UNREACHABLE_SERVER = "nats://127.0.0.1:1";

/** What the run reached, in the three kinds the report keeps apart: rows written after a real issuer session, refusals for an unavailable proof, and refusals on prior handoff or row state. */
export const TALLY = { positives: 0, positivesWithoutSession: 0, unavailable: [] as string[], unresolved: new Set<string>() };
export const RESULT = new Map<string, "PASS" | "FAIL">();
let currentCell = "";

/** Cases the rig cannot reach without a seam the product must not have, with the reason. */
export const BLOCKED: readonly string[] = [
  "D11a BLOCKED, proved by reading only: the state \"row written, pin not confirmed\" is the R19 state. Pre-creating the pin path as a directory makes clearGrantOccurrence (ledger.ts:324, rmSync on a directory) throw before the row is renamed in, so it reaches \"row not written\", not the state D11 names; no other outside change to the grant directory separates the row rename from the pin write inside the grant lock. The rig therefore has no honest red for D11 at C and no honest green at H. The checks D11 names (rowWritten true and pinWritten not true in the refusal, cleanup of only this occurrence's row, a same-uid retry that reconciles) are left for a seam the product may add.",
  "R19 BLOCKED, proved by reading only: the pin read-back is captureGrantOccurrence(dir, ...) (managed-parent-admission.ts:51-62), synchronous node:fs reads of parent-evidence/grant.<digest>.json and a stat of the row file, inside the grant lock; the function receives only `dir` and no reader or store the rig could wrap. The pin is written by the same call that writes the row (ledger.ts:309-321, recordGrantOccurrence at managed-parent-admission.ts:44-49, which swallows its own errors), so no outside change to `dir` separates a failed pin write from a failed read-back, and a hook inside the lock would be a test switch in shipped code. The product refuses with the row written and the pin unknown when the read-back does not match; nothing here ran that branch.",
];

function runFixtures(space: string, dir: string, observe: (subject: string) => void, name: () => string, requestFor: FixtureRequest) {
  const admissions = new Map<string, RunAdmission>();
  const admitRun: Rig["admitRun"] = (parent, opts = {}) => {
    if (!parent.lifecycleUid) throw new RigDefect("run starter has no lifecycle");
    const caller: IssuedCaller = { owner: parent.owner, actor: parent.actor, uid: parent.lifecycleUid, generation: mintGeneration(Math.floor(Date.now() / 1000) + 600) };
    const runId = `run-${mintLifecycleUid()}`;
    const delegation = opts.delegation ?? ceilingOf(parent);
    const admission: RunAdmission = { version: 1, space, endpoint: "manager", instanceId: INSTANCE, runId, caller,
      ceiling: { publish: { allow: { mode: "none" }, deny: [] }, subscribe: { allow: { mode: "none" }, deny: [] } },
      provenance: { kind: "issued", ref: { space, ...caller }, resolvedRevision: 1 }, admittedAt: Date.now(), delegation };
    admissions.set(runId, admission);
    if (opts.association !== false) {
      const occurrence = captureGrantOccurrence(dir, caller);
      if (!occurrence) throw new RigDefect("run starter has no grant occurrence");
      recordParentAdmission(dir, space, "run", runParentAdmissionKey(admission), { ...occurrence, ceiling: delegation });
    }
    return admission;
  };
  const startRun: Rig["startRun"] = (admission, { actor = name(), driverOwner = admission.caller.owner, manager, target } = {}) => {
    const caller = runDriverCaller(admission.runId, driverOwner);
    const subject = epRequestSubject(space, { route: { mode: "inst", instanceId: manager?.instanceId ?? admission.instanceId }, endpoint: "manager",
      command: "spawn", caller, nonce: mintLifecycleUid() });
    observe(subject);
    const { actorToken, tokenHash } = newActorToken();
    const request = { ...requestFor(actor, tokenHash, subject, target, manager), spawn: { served: subject, runId: admission.runId } };
    return { actor, actorToken, tokenHash, subject, request };
  };
  return { admitRun, startRun, read: async (runId: string) => admissions.get(runId) };
}

export async function buildRig(nc: NatsConnection, space: string, dir: string, reg: LifecycleRegistry, issuer: { servers: string; auth: SpaceAuth }): Promise<Rig> {
  const jsm = await jetstreamManager(nc), kvm = new Kvm(nc);
  let sessionSeen = false, sessionCalls = 0;
  await ensureIssuedStores(jsm, kvm, space);
  const issued = openIssuedStore(await kvm.open(issuedBucket(space)), jsm, space);
  const handoffs = await kvm.open(epAuthBucket(space));
  const owner = `u_${"q".repeat(26)}`;
  const identities = Object.fromEntries(["supervisor", "executor", "serve", "goalWriter", "sessionLedger"].map(k => [k, { id: newIdentity().id }]));
  const taken = new Map<string, { actor: string; tokenHash: string } | undefined>();
  let counter = 0;
  const name = () => `c${++counter}`;
  const requestFor: FixtureRequest = (actor, tokenHash, served, target, manager) => {
    const base = { space, actor: MANAGER_ACTOR, instanceId: manager?.instanceId ?? INSTANCE, managerLifecycleUid: manager?.managerLifecycleUid ?? MANAGER_UID, identities };
    return {
      v: 1, kind: "manager-managed-agent-enrollment", ...base, requestId: `enroll${mintLifecycleUid()}`,
      registrationProof: remoteManagerCurrentRegistrationProof(SECRET, manager?.owner ?? owner, base as never, { registrationRevision: REVISION, processEpoch: EPOCH }),
      serveEpoch: EPOCH, target: { actor, tokenHash, ...DEFAULT_TARGET, ...target }, ...(served ? { spawn: { served } } : {}),
    } as unknown as RemoteManagedAgentEnrollmentRequest;
  };
  const runs = runFixtures(space, dir, subject => { taken.set(subject, undefined); }, name, requestFor);
  const deps: AttestedWriteDeps = {
    space, dir, proofSecret: SECRET,
    observeManagerGate: async () => ({ state: "open", principal: remoteManagerServePrincipal(owner, INSTANCE), processEpoch: EPOCH, registrationRevision: REVISION }),
    takeObservedSpawnRequest: async (subject, who) => {
      if (!taken.has(subject)) return false;
      taken.set(subject, taken.get(subject) ?? who);
      const by = taken.get(subject)!;
      return by.actor === who.actor && by.tokenHash === who.tokenHash;
    },
    readRunStarterAdmission: runs.read,
    parentHandoffKv: handoffs,
    admitAndConsume: (...args) => {
      if (hostedModule.admitAndConsumeHostedParent === undefined) throw new FunctionAbsent("admitAndConsumeHostedParent", "service-managed-agents.ts");
      return hostedModule.admitAndConsumeHostedParent(...args);
    },
    server: issuer.servers,
    issuerAuth: () => issuer.auth,
    composedSourceIsLive: session => async source => {
      sessionCalls++;
      const live = parseActorLedgerSource(source) ? ledgerActorSourceIsLive(dir)(source) : await session.sourceIsLive(source);
      if (!sessionSeen) {
        sessionSeen = true;
        ADMISSION_OBSERVED.push(`ADMISSION OBSERVED: the first admission that reached the issuer check opened a real issuer session on the rig's broker and its store asked the source check about an ${parseActorLedgerSource(source) ? "actor-ledger" : "other"} source, which answered live=${live}. Whether the whole resolve then succeeded is shown by the admission cells, not by this line. The check is stock's own, with no verifier supplied by the rig.`);
      }
      return live;
    },
    resolvePluginChannelState: async () => ({ enabled: false }),
    claimUid: (uid, audit) => tryReserveUid(reg, uid, audit),
    serializedForAlias: (_dir, _owner, _actor, fn) => fn(),
  };
  const CAP = "rig-capability", active: { over: Partial<AttestedWriteDeps>; noKv: boolean } = { over: {}, noKv: false };
  let streamsReady: Promise<void> | undefined;
  const unserved = async (): Promise<never> => { throw new EpEnvelopeError("unimplemented", "the rig's door serves enrollment only"); };
  /** The plane's own managed-agent members over this rig's deps, with the real dir, handoff store and issuer session. The only stand-in is the rig's observation of the spawn.
   *  Names the contract the build conforms to: `managedAgentAuthority(deps)` answers a member `commitManagedAgentEnrollment(args: AttestedWriteArgs)`
   *  that the context carries as the same-named member, and `ManagedAgentDeps` gains `claimUid(uid, audit)`. */
  const authority = () => managedAgentAuthority({
    server: issuer.servers, space, dataAccount: { pub: "rig", signingSeed: SECRET }, observeLegacyManagerGate: active.over.observeManagerGate ?? deps.observeManagerGate, refuseIfFenced: () => {},
    issuerAuth: deps.issuerAuth, composedSourceIsLive: deps.composedSourceIsLive, takeObservedSpawnRequest: deps.takeObservedSpawnRequest,
    liveAdmission: active.over.liveAdmission, readRunStarterAdmission: active.over.readRunStarterAdmission ?? deps.readRunStarterAdmission, serializedForAlias: deps.serializedForAlias, resolvePluginChannelState: deps.resolvePluginChannelState, deprovisionManagedFootprint: async () => {},
    claimUid: (uid: string, audit: { owner: string; actor: string; mintedBy: string }) => (active.over.claimUid ?? deps.claimUid)(uid, audit), managedRetirement: {}, opts: { dir, log: () => {}, get eventPayloadsWithheld() { return active.over.eventPayloadsWithheld; } },
    get parentHandoffKv() { return active.noKv ? undefined : active.over.parentHandoffKv ?? handoffs; },
  } as unknown as ManagedAgentDeps);
  let doorUrl: Promise<string> | undefined;
  const serveDoor = (): Promise<string> => doorUrl ??= new Promise((resolve, reject) => {
    grantActor(dir, { owner, actor: MANAGER_ACTOR, scope: [...PARENT_SCOPE, "supervise"], allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
    const server = createServer((req, res) => {
      const ctx = partialCtx<DoorCtx>({ cap: CAP, dir, ...authority(), verifyManagedAgentRuntime: unserved, verifyManagedAgentPrepareRetirement: unserved });
      handleVerifyManagedAgentEnrollment(req, res, ctx).catch((e: unknown) => { res.writeHead(500); res.end(JSON.stringify({ error: `rig defect, not a finding: ${e instanceof Error ? e.message : String(e)}` })); });
    });
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const at = server.address();
      if (at === null || typeof at === "string") return reject(new RigDefect("rig defect, not a finding: the door did not bind a port"));
      resolve(`http://127.0.0.1:${at.port}/`);
    });
  });
  return {
    space, dir, owner, reg, handoffs, name, requestFor, take: deps.takeObservedSpawnRequest, observeManagerGate: deps.observeManagerGate,
    admitRun: runs.admitRun, startRun: runs.startRun,
    wire: { nc, servers: issuer.servers, auth: issuer.auth },
    prepareRetirement: async (targetDir, request, deprovisionManagedFootprint) => {
      const { actor } = request as { actor: string };
      if (!findInteractiveActor(targetDir, owner, actor))
        grantActor(targetDir, { owner, actor, scope: ["supervise"], allowSubscribe: [], allowPublish: [] });
      const retirement = managedRetirementAuthority(partialCtx<ManagedRetirementDeps>({
        dir: targetDir, space, dataAccount: { signingSeed: SECRET }, observeLegacyManagerGate: deps.observeManagerGate,
        refuseIfFenced: () => {}, serializedForAlias: deps.serializedForAlias, deprovisionManagedFootprint,
      }));
      return dispatchManagerAuthorityRequest(partialCtx({ dir: targetDir, ...retirement }), owner, { request });
    },
    enroll: async (request, over = {}, as = owner) => {
      streamsReady ??= (async () => { await setupSpaceStreams({ servers: issuer.servers, space, creds: await mintCreds(issuer.auth, newIdentity(), "provisioner") }); })();
      await streamsReady;
      active.over = over;
      active.noKv = false;
      return authority().enrollManagedAgent({ owner: as, scope: ["supervise"], request, sentinelCreds: "unused", agentBearerExchangeUrl: "http://127.0.0.1:9/unused" });
    },
    door: async (body, over = {}, plane = {}) => {
      const url = await serveDoor();
      active.over = over;
      active.noKv = plane.noHandoffKv === true;
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${CAP}` }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json().catch(() => ({})) as Record<string, unknown> };
    },
    parent: over => grantActor(dir, { owner, actor: name(), scope: PARENT_SCOPE, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL, ...over }),
    start: async (parent, o = {}) => {
      const { owner } = parent, instanceId = o.instanceId ?? INSTANCE;
      const caller: IssuedCaller = { owner, actor: parent.actor, uid: parent.lifecycleUid!, generation: mintGeneration(Math.floor(Date.now() / 1000) + 600) };
      const subject = epRequestSubject(space, { ...(o.dedicated ? { route: { mode: "one" as const }, command: "live-spawn" } : { route: { mode: "inst" as const, instanceId }, command: o.command ?? "spawn" }),
        endpoint: "manager", caller, nonce: mintLifecycleUid() });
      const staged = await issued.stage({ version: 1, ref: { space, ...caller }, sources: [actorLedgerSource(space, owner, caller.actor, caller.uid)],
        permissions: { publish: { allow: { mode: "patterns", patterns: [subject, `cotal.${space}.>`] }, deny: [] }, subscribe: { allow: { mode: "none" }, deny: [] } } });
      await issued.release(staged, async () => {});
      const occurrence = captureGrantOccurrence(dir, caller);
      // A chat's start is tied to what its sign-in recorded, so the door makes that start's own record.
      const live = o.dedicated === true || o.command === "live-spawn";
      const [kind, key] = live ? ["generation", generationKey(caller)] as const : ["spawn", subject] as const;
      if (o.association !== false && occurrence) recordParentAdmission(dir, space, kind, key, { ...occurrence, ceiling: ceilingOf(parent) });
      if (!o.dedicated) taken.set(subject, undefined);
      const secret = newActorToken(), actor = o.actor ?? name(), tokenHash = secret.tokenHash;
      return { actor, tokenHash, actorToken: secret.actorToken, subject, request: requestFor(actor, tokenHash, o.served === false ? undefined : subject, o.target, { instanceId, owner }) };
    },
    write: async (request, proposed = {}, over = {}) => {
      if (loaded.writeAttestedManagedChild === undefined) throw new FunctionAbsent();
      const before = sessionCalls;
      try {
        const res = await loaded.writeAttestedManagedChild({ ...deps, ...over }, { owner, scope: ["supervise"], request, proposed: { lifecycleUid: mintLifecycleUid(), ...proposed } });
        if (res.wrote) { if (sessionCalls > before) TALLY.positives++; else TALLY.positivesWithoutSession++; }
        return res;
      } catch (e) {
        const message = e instanceof Error ? e.message : "";
        const state = (e as { state?: { uidClaimed?: unknown; handoffConsumed?: unknown; rowWritten?: unknown } }).state;
        if (message.startsWith(REPLAY_UNRESOLVED)) TALLY.unresolved.add(currentCell);
        else if (over.server === UNREACHABLE_SERVER && state?.uidClaimed === false && state.handoffConsumed === false && state.rowWritten === false)
          TALLY.unavailable.push(`${currentCell}: refused with no uid claimed, no handoff consumed and no row, after the stock check could not reach its issuer`);
        throw e;
      }
    },
    hosted: async (s, policy, over = {}) => {
      if (hostedModule.admitAndConsumeHostedParent === undefined) throw new FunctionAbsent("admitAndConsumeHostedParent", "service-managed-agents.ts");
      const authorized = await authorizeRemoteManagedAgentEnrollment({ owner, scope: ["supervise"], proofSecret: SECRET, space, request: s.request, observeManagerGate: deps.observeManagerGate });
      const t = authorized.target;
      const spawner = await resolveRemoteSpawner({ request: authorized, owner, takeObserved: deps.takeObservedSpawnRequest, readAdmission: deps.readRunStarterAdmission });
      const grant = { owner, actor: t.actor, scope: t.capabilities ?? [], allowSubscribe: resolveReadAcl(t.subscribe ?? [], t.allowSubscribe, false),
        allowPublish: t.allowPublish ?? [], ...(t.role !== undefined ? { role: t.role } : {}) };
      const child = { grant, instanceId: authorized.instanceId, managerLifecycleUid: authorized.managerLifecycleUid, enrollmentDigest: t.tokenHash, runId: null };
      const hostedDeps = { opts: { dir }, space, server: issuer.servers, issuerAuth: deps.issuerAuth, composedSourceIsLive: deps.composedSourceIsLive,
        parentHandoffKv: over.parentHandoffKv ?? handoffs, readRunStarterAdmission: deps.readRunStarterAdmission };
      return hostedModule.admitAndConsumeHostedParent(hostedDeps, authorized.spawn?.served, child, spawner, grant, false, policy);
    },
    rowBytes: actor => { try { return readFileSync(join(managedActorLedgerDir(dir), ledgerRowFilename(owner, actor)), "utf8"); } catch { return undefined; } },
  };
}

export async function untouched(r: Rig, s: Started, uid: string): Promise<void> {
  must(findManagedActor(r.dir, r.owner, s.actor) === undefined, "a row was written");
  must(!await childHandoffWasConsumed(r.handoffs, r.space, s.subject), "the one-time handoff was consumed");
  must(await readUidReservation(r.reg, uid) === undefined, "the uid was claimed");
}

const headBytes = async (r: Rig, actor: string): Promise<string | undefined> => {
  const entry = await registryStores(r.reg).recordsKv.get(lifecycleHeadKey(r.owner, actor));
  return entry === null ? undefined : new TextDecoder().decode(entry.value);
};

export const reservationBytes = async (r: Rig, uid: string): Promise<string | undefined> => {
  const entry = await registryStores(r.reg).recordsKv.get(uidReservationKey(uid));
  return entry === null ? undefined : new TextDecoder().decode(entry.value);
};

function rigCells(r: Rig): Cell[] {
  return [
    { id: "G0", label: "rig sanity: today's stock primitives write one attested child from a recorded admission", green: true, run: async () => {
      const parent = r.parent(), s = await r.start(parent);
      const spawner = await resolveRemoteSpawner({ request: s.request, owner: r.owner, takeObserved: r.take, readAdmission: async () => undefined });
      must(spawner.proof !== undefined, "the observed spawn gave no proof");
      const proof = spawner.proof!;
      const admission = readParentAdmission(r.dir, r.space, "spawn", s.subject);
      must(admission?.ceiling !== undefined, "the spawn admission records no ceiling");
      const child = { owner: r.owner, actor: s.actor, lifecycleUid: mintLifecycleUid(), scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"],
        role: "worker", parent: `${r.owner}.${parent.actor}`, tokenHash: s.tokenHash, custody: { kind: "remote-manager" as const, instanceId: INSTANCE } };
      const row = withManagedGrantTransaction(r.dir, tx => tx.grantManaged(child, false,
        captureManagedParent(tx.read, r.space, child, { ...proof, grantOccurrence: admission!.grantOccurrence }, false, assertWithinRunDelegation, r.dir)));
      must(row.originalDelegation?.parent.lifecycleUid === parent.lifecycleUid, "the row carries no edge to its parent");
      withManagedGrantTransaction(r.dir, tx => assertManagedParentContinuity(tx.read, r.space, row.originalDelegation!, false, assertWithinRunDelegation, r.dir));
    } },
    { id: "G1", label: "an intent-only grant through grantManagedActor writes a row with no edge", green: true, run: async () => {
      const parent = r.parent(), actor = r.name();
      const row = grantManagedActor(r.dir, { owner: r.owner, actor, scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"], parent: `${r.owner}.${parent.actor}`,
        lifecycleUid: mintLifecycleUid(), tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
      const file = JSON.parse(r.rowBytes(actor)!) as Record<string, unknown>;
      must(row.originalDelegation === undefined && !Object.hasOwn(file, "originalDelegation") && file.ver === 1, "the unlinked row changed shape");
    } },
    { id: "G2", label: "grantManagedActor refuses a supplied edge, so no public writer accepts one", green: true, run: async () => {
      const parent = r.parent();
      let message = "";
      try {
        grantManagedActor(r.dir, { owner: r.owner, actor: r.name(), scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"], parent: `${r.owner}.${parent.actor}`,
          lifecycleUid: mintLifecycleUid(), tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE }, originalDelegation: {} } as never);
      } catch (e) { message = (e as Error).message; }
      must(/authority-written/.test(message), `a supplied edge was not refused: ${message || "no throw"}`);
    } },
  ];
}

function containmentCells(r: Rig): Cell[] {
  const wider: Array<[string, Narrower]> = [
    ["a capability the request did not ask for, though the parent holds it", { capabilities: ["run", "tags"] }],
    ["a role other than the request's, though the parent holds it", { role: "other" }],
    ["a read channel beyond the request's, though the parent holds it", { allowSubscribe: ["general", "chan.a", "chan.b"] }],
    ["a post channel beyond the request's, though the parent holds it", { allowPublish: ["general", "chan.b"] }],
    ["a provisioning subscribe set beyond the request's", { subscribe: ["general", "chan.a"] }],
    ["a cleared event restriction", { eventPayloads: true as never }],
  ];
  return [
    { id: "R1", label: "an embedder-chosen wider grant is refused, and nothing is written, consumed or claimed", run: async () => {
      const s = await r.start(r.parent()), uid = mintLifecycleUid();
      for (const [what, narrower] of wider) {
        await refuses(() => r.write(s.request, { lifecycleUid: uid, narrower })).catch(e => { throw e instanceof FunctionAbsent ? e : new Error(`${what}: ${(e as Error).message}`); });
        await untouched(r, s, uid);
      }
    } },
    { id: "R1b", label: "narrowing the read set below the request's subscribe set is refused, never silently trimmed", run: async () => {
      const s = await r.start(r.parent()), uid = mintLifecycleUid();
      await refuses(() => r.write(s.request, { lifecycleUid: uid, narrower: { allowSubscribe: ["chan.a"] } }));
      await untouched(r, s, uid);
    } },
    { id: "R2", label: "a list the request leaves out stays empty: the embedder cannot fill it from the parent", run: async () => {
      const s = await r.start(r.parent(), { target: { allowPublish: undefined } }), uid = mintLifecycleUid();
      await refuses(() => r.write(s.request, { lifecycleUid: uid, narrower: { allowPublish: ["general"] } }));
      await untouched(r, s, uid);
    } },
    { id: "R3", label: "under an admin parent, a list wider than the request is still refused", run: async () => {
      const s = await r.start(r.parent({ scope: [...PARENT_SCOPE, "admin"] })), uid = mintLifecycleUid();
      await refuses(() => r.write(s.request, { lifecycleUid: uid, narrower: { allowPublish: ["general", "other.x"] } }));
      await untouched(r, s, uid);
    } },
    { id: "R-final", label: "role removal, an emptied list and the event restriction survive; the token hash is the request's; the effect path gets the same final grant", run: async () => {
      const s = await r.start(r.parent()), uid = mintLifecycleUid();
      const res = await r.write(s.request, { lifecycleUid: uid, narrower: { role: null, allowPublish: [] } });
      const row = findManagedActor(r.dir, r.owner, s.actor)!;
      must(row.role === undefined && same(row.allowPublish, []) && same(row.allowSubscribe, ["general", "chan.a"]) && row.eventPayloads === false, "the narrowed grant was not preserved");
      must(row.tokenHash === s.tokenHash, "the token hash is not the verified request's");
      must(res.row.lifecycleUid === uid && res.wrote === true, "the answer does not name the proposed uid");
      must(same(res.final.allowPublish, row.allowPublish) && same(res.final.allowSubscribe, row.allowSubscribe) && same(res.final.subscribe, ["general"]) &&
        res.final.role === undefined && res.final.eventPayloads === false, "the final grant handed to the effect path differs from the written row");
    } },
  ];
}

function uidCells(r: Rig): Cell[] {
  const refusedUid = async (uid: string, then?: () => Promise<void>): Promise<void> => {
    const s = await r.start(r.parent());
    const before = await reservationBytes(r, uid);
    await refuses(() => r.write(s.request, { lifecycleUid: uid }));
    must(findManagedActor(r.dir, r.owner, s.actor) === undefined, "a row was written at a uid that was not fresh");
    must(await reservationBytes(r, uid) === before, "the existing reservation was changed");
    await then?.();
  };
  const holder = (uid: string) => grantManagedActor(r.dir, { owner: r.owner, actor: r.name(), scope: [], allowSubscribe: [], allowPublish: [], lifecycleUid: uid,
    tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
  const alias = { owner: r.owner, managerInstance: "rig" };
  return [
    { id: "R4", label: "a uid that a current row holds under another actor is refused, managed or interactive", run: async () => {
      const held = holder(mintLifecycleUid());
      const before = r.rowBytes(held.actor);
      await refusedUid(held.lifecycleUid!);
      await refusedUid(r.parent().lifecycleUid!);
      must(r.rowBytes(held.actor) === before, "the holder's row changed");
    } },
    { id: "R5", label: "a uid reserved to another actor is refused", run: async () => {
      const other = await activateLifecycle(r.reg, { ...alias, actor: r.name() });
      await refusedUid(other.mapping.lifecycleUid);
    } },
    { id: "R7", label: "a malformed uid is refused before anything is consumed", run: async () => {
      for (const bad of ["short", "A".repeat(26), "a".repeat(33), "a".repeat(25) + "-"]) {
        const s = await r.start(r.parent());
        await refuses(() => r.write(s.request, { lifecycleUid: bad }));
        must(findManagedActor(r.dir, r.owner, s.actor) === undefined && !await childHandoffWasConsumed(r.handoffs, r.space, s.subject), `a request with uid "${bad}" had an effect`);
      }
    } },
    { id: "R8", label: "two requests proposing one uid write exactly one row", run: async () => {
      const p = r.parent(), a = await r.start(p), b = await r.start(p), uid = mintLifecycleUid();
      const settled = await Promise.allSettled([r.write(a.request, { lifecycleUid: uid }), r.write(b.request, { lifecycleUid: uid })]);
      if (settled.some(x => x.status === "rejected" && x.reason instanceof FunctionAbsent)) throw new FunctionAbsent();
      must(settled.filter(x => x.status === "fulfilled").length === 1, "not exactly one request won the uid");
      must([a, b].filter(x => findManagedActor(r.dir, r.owner, x.actor) !== undefined).length === 1, "not exactly one row was written");
    } },
    { id: "n1a", label: "a uid whose head is retired under the same owner and actor, with no current row, is refused", run: async () => {
      const actor = r.name(), opId = mintLifecycleUid();
      const { mapping } = await activateLifecycle(r.reg, { ...alias, actor });
      const target = { owner: r.owner, actor, lifecycleUid: mapping.lifecycleUid, opId };
      await beginHeadRetirementWithinBarrier(r.reg, target);
      await completeHeadRetirementWithinBarrier(r.reg, target);
      const s = await r.start(r.parent(), { actor });
      await refuses(() => r.write(s.request, { lifecycleUid: mapping.lifecycleUid }));
      must(findManagedActor(r.dir, r.owner, actor) === undefined, "a row was written at a retired uid");
    } },
    { id: "n1b", label: "a burned uid, replaced at its alias by a successor, is refused for the same owner and actor", run: async () => {
      const actor = r.name(), opId = mintLifecycleUid();
      const first = (await activateLifecycle(r.reg, { ...alias, actor })).mapping.lifecycleUid;
      const target = { owner: r.owner, actor, lifecycleUid: first, opId };
      await beginHeadRetirementWithinBarrier(r.reg, target);
      await completeHeadRetirementWithinBarrier(r.reg, target);
      await activateLifecycle(r.reg, { ...alias, actor });
      const s = await r.start(r.parent(), { actor });
      await refuses(() => r.write(s.request, { lifecycleUid: first }));
      must(findManagedActor(r.dir, r.owner, actor) === undefined, "a row was written at a burned uid");
    } },
    { id: "n2", label: "a uid reserved by another operation of the same alias is refused, not adopted", run: async () => {
      const actor = r.name(), uid = mintLifecycleUid();
      must(await tryReserveUid(r.reg, uid, { owner: r.owner, actor, mintedBy: "another-operation" }) === "won", "the rig could not reserve the uid");
      const s = await r.start(r.parent(), { actor });
      const before = await reservationBytes(r, uid);
      await refuses(() => r.write(s.request, { lifecycleUid: uid }));
      must(findManagedActor(r.dir, r.owner, actor) === undefined && await reservationBytes(r, uid) === before, "the other operation's reservation was adopted");
    } },
    { id: "n2b", label: "the uid of an active head at the same alias with no row is refused, not adopted", run: async () => {
      const actor = r.name(), uid = (await activateLifecycle(r.reg, { ...alias, actor })).mapping.lifecycleUid;
      const s = await r.start(r.parent(), { actor });
      await refuses(() => r.write(s.request, { lifecycleUid: uid }));
      must(findManagedActor(r.dir, r.owner, actor) === undefined, "an active head's uid was adopted");
    } },
    { id: "S1", label: "survivor uid (an earlier lifecycle of the same name, reaped and never retired, already reserved under the alias with an active head): the attested write is refused, nothing is claimed or consumed, the reservation and head stay byte-identical; the embedder's legacy write is the only path for such a uid", run: async () => {
      const actor = r.name(), uid = (await activateLifecycle(r.reg, { ...alias, actor })).mapping.lifecycleUid;
      const reservation = await reservationBytes(r, uid), head = await headBytes(r, actor);
      must(reservation !== undefined && head !== undefined, "the rig did not build the survivor state");
      const s = await r.start(r.parent(), { actor });
      await refuses(() => r.write(s.request, { lifecycleUid: uid }));
      must(!await childHandoffWasConsumed(r.handoffs, r.space, s.subject), "the handoff was consumed for a survivor uid");
      must(findManagedActor(r.dir, r.owner, actor) === undefined, "a row was written at a survivor uid");
      must(await reservationBytes(r, uid) === reservation && await headBytes(r, actor) === head, "the survivor's reservation or head changed");
    } },
    { id: "S1L", label: "compatibility control, separate from the function: the embedder's own legacy write at the survivor uid still writes a name-only row", green: true, run: async () => {
      const actor = r.name(), uid = (await activateLifecycle(r.reg, { ...alias, actor })).mapping.lifecycleUid, parent = r.parent();
      const row = grantManagedActor(r.dir, { owner: r.owner, actor, scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"], parent: `${r.owner}.${parent.actor}`,
        lifecycleUid: uid, tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
      must(row.lifecycleUid === uid && row.originalDelegation === undefined, "the legacy write at the survivor uid did not stay name-only");
    } },
  ];
}

function proofCells(r: Rig): Cell[] {
  const viaProof = async () => {
    const parent = r.parent(), s = await r.start(parent), uid = mintLifecycleUid();
    const res = await r.write(s.request, { lifecycleUid: uid, narrower: { allowPublish: ["general"] } });
    return { parent, s, uid, res, row: findManagedActor(r.dir, r.owner, s.actor)! };
  };
  return [
    { id: "A1", label: "a proven Manager spawn writes the row at the proposed uid with the attested parent edge", run: async () => {
      const { parent, s, uid, res, row } = await viaProof();
      const edge = row.originalDelegation;
      must(res.wrote === true && row.lifecycleUid === uid && row.tokenHash === s.tokenHash, "the row is not the verified request at the proposed uid");
      must(row.parent === `${r.owner}.${parent.actor}` && custodyInstanceOf(row) === INSTANCE, "parent or custody is not stock's own");
      must(spawnSubjectOf(row) === s.subject && edge?.parent.lifecycleUid === parent.lifecycleUid, "the edge does not name the observed spawn and parent");
      must(same(edge!.ceiling, { scope: row.scope, allowSubscribe: row.allowSubscribe, allowPublish: row.allowPublish, role: row.role }), "the edge ceiling is not the final narrowed row");
      withManagedGrantTransaction(r.dir, tx => assertManagedParentContinuity(tx.read, r.space, edge!, false, assertWithinRunDelegation, r.dir));
    } },
    { id: "R9", label: "a second enrollment for the same handoff is refused and leaves the first row byte for byte", run: async () => {
      const { s, row } = await viaProof();
      const before = r.rowBytes(row.actor);
      const other = r.name(), token = newActorToken().tokenHash;
      await refuses(() => r.write(r.requestFor(other, token, s.subject), {}));
      must(findManagedActor(r.dir, r.owner, other) === undefined && r.rowBytes(row.actor) === before, "the same handoff wrote or changed a second row");
    } },
    { id: "R13", label: "a replay that changes the narrowing is refused and never answered: the attempt receipt binds the final grant, so a replay of the same subject with a different narrower holds. The refusal says the row is held, and the row and the reservation stay byte for byte", run: async () => {
      const { s, uid, row } = await viaProof();
      const before = r.rowBytes(row.actor), reservation = await reservationBytes(r, uid);
      const refusal = await refuses(() => r.write(s.request, { lifecycleUid: uid, narrower: { allowPublish: [] } }));
      must(refusal instanceof EpEnvelopeError && refusal.code === "conflict", `the changed replay was not refused as a conflict: ${refusal.message}`);
      const found = (refusal as unknown as { state?: { found?: { rowHeld?: unknown } } }).state?.found;
      must(found?.rowHeld === true, "the refusal did not report the held row as found");
      must(r.rowBytes(row.actor) === before && await reservationBytes(r, uid) === reservation, "the refused replay changed the row or the reservation");
    } },
    { id: "R12", label: "a retry with another uid or another narrowing is refused and the held row is unchanged", run: async () => {
      const { s, uid, row } = await viaProof();
      const before = r.rowBytes(row.actor);
      await refuses(() => r.write(s.request, { lifecycleUid: uid, narrower: { allowPublish: [] } }));
      await refuses(() => r.write(s.request, { lifecycleUid: mintLifecycleUid(), narrower: { allowPublish: ["general"] } }));
      must(r.rowBytes(row.actor) === before, "a retry changed the held row");
    } },
    { id: "R10", label: "a request without a served spawn is refused: no row, no edge, no uid claimed, no handoff consumed, and the function does not fall back to the legacy writer", run: async () => {
      const s = await r.start(r.parent(), { served: false }), uid = mintLifecycleUid();
      const refusal = await refuses(() => r.write(s.request, { lifecycleUid: uid }));
      must(refusal.message.length > 0, "the refusal carries no reason");
      await untouched(r, s, uid);
      must(findManagedActor(r.dir, r.owner, s.actor) === undefined, "the function caught its own refusal and wrote a row through the legacy writer");
    } },
    { id: "R10S", label: "the function's source never imports or calls the legacy writer, so it cannot catch its own refusal and write for the caller", run: async () => {
      let text: string;
      try { text = readFileSync(new URL("../src/managed-attested-write.ts", import.meta.url), "utf8"); }
      catch { throw new FunctionAbsent(); }
      must(!["grantManagedActor", "rawGrantManaged"].some(name => text.includes(name)), "the function reaches the legacy grant writer");
    } },
    { id: "R10u", label: "an issuer the stock check cannot reach (an unreachable server, and no verifier supplied) is refused by stock's own dial: nothing is claimed or consumed and no row is written; a later retry never yields a row without its edge", run: async () => {
      const s = await r.start(r.parent()), uid = mintLifecycleUid();
      await refuses(() => r.write(s.request, { lifecycleUid: uid }, { server: UNREACHABLE_SERVER }));
      await untouched(r, s, uid);
      await r.write(s.request, { lifecycleUid: uid }).catch(e => { if (e instanceof FunctionAbsent) throw e; });
      const row = findManagedActor(r.dir, r.owner, s.actor);
      must(row === undefined || row.originalDelegation !== undefined, "an unavailable proof later became a row without its edge");
    } },
    { id: "R10L", label: "compatibility control, separate from the function: the caller's own grantManagedActor call still writes a name-only row", green: true, run: async () => {
      const parent = r.parent(), s = await r.start(parent, { served: false });
      const row = grantManagedActor(r.dir, { owner: r.owner, actor: s.actor, scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"], parent: `${r.owner}.${parent.actor}`,
        lifecycleUid: mintLifecycleUid(), tokenHash: s.tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
      must(row.originalDelegation === undefined, "the unchanged path gained an edge");
    } },
    { id: "R10b", label: "a spawn the host recorded no admission for gets no row and consumes no handoff", run: async () => {
      const s = await r.start(r.parent(), { association: false }), uid = mintLifecycleUid();
      await refuses(() => r.write(s.request, { lifecycleUid: uid }));
      await untouched(r, s, uid);
    } },
    { id: "R11", label: "a child of a name-only parent gets no row: the parent's own grant occurrence is not an attested delegation", run: async () => {
      const upper = r.parent();
      const mid = grantManagedActor(r.dir, { owner: r.owner, actor: r.name(), scope: ["spawn", "run"], allowSubscribe: ["general"], allowPublish: ["general"], parent: `${r.owner}.${upper.actor}`,
        lifecycleUid: mintLifecycleUid(), tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
      must(captureGrantOccurrence(r.dir, { owner: r.owner, actor: mid.actor, uid: mid.lifecycleUid! }) !== undefined, "the name-only parent has no occurrence of its own to be misused");
      const s = await r.start(mid, { target: { capabilities: ["run"], role: undefined, allowSubscribe: ["general"], allowPublish: ["general"], subscribe: ["general"] } }), uid = mintLifecycleUid();
      await refuses(() => r.write(s.request, { lifecycleUid: uid }));
      await untouched(r, s, uid);
    } },
    { id: "R14", label: "a parent regranted after the spawn was observed gets no row", run: async () => {
      const parent = r.parent(), s = await r.start(parent), uid = mintLifecycleUid();
      grantActor(r.dir, { owner: r.owner, actor: parent.actor, lifecycleUid: parent.lifecycleUid, scope: PARENT_SCOPE, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
      await refuses(() => r.write(s.request, { lifecycleUid: uid }));
      await untouched(r, s, uid);
    } },
  ];
}

function replayCells(r: Rig): Cell[] {
  const written = async () => {
    const parent = r.parent(), s = await r.start(parent), uid = mintLifecycleUid();
    await r.write(s.request, { lifecycleUid: uid });
    return { parent, s, uid, row: findManagedActor(r.dir, r.owner, s.actor)! };
  };
  const unchanged = (actor: string, before: string | undefined) => must(r.rowBytes(actor) === before, "the replay rewrote the row");
  return [
    { id: "n3a", label: "a replay after the parent was narrowed refuses or answers the held row, and does not rewrite or widen it", run: async () => {
      const { parent, s, uid, row } = await written();
      const before = r.rowBytes(row.actor);
      grantActor(r.dir, { owner: r.owner, actor: parent.actor, lifecycleUid: parent.lifecycleUid, scope: ["spawn"], allowSubscribe: ["general"], allowPublish: [] });
      const now = findActorUnified(r.dir, r.owner, parent.actor)!;
      const outcome = await r.write(s.request, { lifecycleUid: uid }).then(x => x, e => { if (e instanceof FunctionAbsent) throw e; return undefined; });
      unchanged(row.actor, before);
      must(outcome === undefined || (outcome.wrote === false && notWider(outcome.final, now) && notWider(outcome.final, row)), "the replay's final grant is wider than the parent's current grant or the held row, so the old access would be provisioned again");
    } },
    { id: "n3b", label: "a replay after the owner replaced the row with a narrower one does not overwrite it", run: async () => {
      const { parent, s, uid, row } = await written();
      revokeManagedActor(r.dir, r.owner, row.actor);
      const narrower = grantManagedActor(r.dir, { owner: r.owner, actor: row.actor, scope: ["run"], allowSubscribe: ["general"], allowPublish: [], parent: `${r.owner}.${parent.actor}`,
        lifecycleUid: uid, tokenHash: s.tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
      const before = r.rowBytes(row.actor);
      await refuses(() => r.write(s.request, { lifecycleUid: uid }));
      unchanged(row.actor, before);
      must(findManagedActor(r.dir, r.owner, row.actor)?.originalDelegation === undefined && same(narrower.allowPublish, []), "the narrower row gained an edge or was widened");
    } },
    { id: "n4a", label: "an admission whose parent was revoked before the write writes nothing and consumes nothing", run: async () => {
      const parent = r.parent(), s = await r.start(parent), uid = mintLifecycleUid();
      revokeActor(r.dir, r.owner, parent.actor);
      await refuses(() => r.write(s.request, { lifecycleUid: uid }));
      await untouched(r, s, uid);
    } },
    { id: "n4b", label: "an older admission replayed after the child was revoked writes nothing", run: async () => {
      const { s, uid, row } = await written();
      revokeManagedActor(r.dir, r.owner, row.actor);
      await refuses(() => r.write(s.request, { lifecycleUid: uid }));
      must(findManagedActor(r.dir, r.owner, row.actor) === undefined, "a revoked child came back from an older admission");
    } },
    { id: "n5a", label: "consumed but unwritten (the parent is granted again after the consume lands, so the locked write finds no verified edge): the retry of the same operation and uid is refused explicitly, and no row, edge or reservation change appears", run: async () => {
      const parent = r.parent(), s = await r.start(parent), uid = mintLifecycleUid();
      await refusedAfterConsume(r, parent, s, uid);
      must(await reservationBytes(r, uid) !== undefined, "the uid was not claimed");
      const claimed = await reservationBytes(r, uid);
      for (const sameUidAndOperation of [{ lifecycleUid: uid }, { lifecycleUid: uid, narrower: { allowPublish: [] } }]) {
        const retry = await refuses(() => r.write(s.request, sameUidAndOperation));
        must(retry instanceof EpEnvelopeError && retry.code === "conflict" && /consumed/i.test(retry.message), `the retry was not refused as consumed: ${retry.message}`);
      }
      must(findManagedActor(r.dir, r.owner, s.actor) === undefined && await reservationBytes(r, uid) === claimed, "a row appeared, or the claim changed, on retry");
    } },
    { id: "n5b", label: "a fresh spawn after a consumed-without-row terminal is a NEW operation with its own proof and uid, started only once the original is shown unable to complete late; it is never presented as a retry", run: async () => {
      const parent = r.parent(), s = await r.start(parent), uid = mintLifecycleUid();
      await refusedAfterConsume(r, parent, s, uid);
      await refuses(() => r.write(s.request, { lifecycleUid: uid }));
      must(findManagedActor(r.dir, r.owner, s.actor) === undefined, "the original could still complete: a row appeared");
      const fresh = await r.start(parent, { actor: s.actor });
      must(fresh.subject !== s.subject, "the rig reused the original spawn as the new operation");
      const freshUid = mintLifecycleUid();
      const res = await r.write(fresh.request, { lifecycleUid: freshUid });
      must(res.row.lifecycleUid === freshUid && freshUid !== uid && spawnSubjectOf(res.row) === fresh.subject, "the new spawn did not get its own proof and uid");
      const before = r.rowBytes(s.actor);
      await refuses(() => r.write(s.request, { lifecycleUid: uid }));
      await refuses(() => r.write(s.request, { lifecycleUid: freshUid }));
      must(r.rowBytes(s.actor) === before && findManagedActor(r.dir, r.owner, s.actor)?.lifecycleUid === freshUid, "the original operation completed late or displaced the new one");
    } },
    { id: "n5c", label: "lost acknowledgement of the consume (it lands, the answer is lost): no row appears, nothing is freed, a fresh uid is refused as a retry of an uncertain write, and the same operation and uid are refused as consumed", run: async () => {
      const s = await r.start(r.parent()), uid = mintLifecycleUid();
      const first = await refuses(() => r.write(s.request, { lifecycleUid: uid }, { parentHandoffKv: lostConsumeAck(r.handoffs) }));
      must(await childHandoffWasConsumed(r.handoffs, r.space, s.subject), "the rig did not land the consume");
      must(findManagedActor(r.dir, r.owner, s.actor) === undefined, "an uncertain consume produced a row");
      const claimed = await reservationBytes(r, uid);
      must(claimed !== undefined, "the claim is gone after an uncertain consume: a uid reservation is create-only and never deleted, so nothing may release it");
      must((first as unknown as { state?: { uidClaimed?: unknown } }).state?.uidClaimed === true, "the refusal does not say the uid is still claimed");
      const fresh = mintLifecycleUid();
      await refuses(() => r.write(s.request, { lifecycleUid: fresh }));
      must(await reservationBytes(r, fresh) === undefined, "a fresh uid was claimed for an uncertain operation");
      const sameOperation = await refuses(() => r.write(s.request, { lifecycleUid: uid }));
      must(sameOperation instanceof EpEnvelopeError && sameOperation.code === "conflict" && /consumed/i.test(sameOperation.message), `the same operation was not refused as consumed: ${sameOperation.message}`);
      must(findManagedActor(r.dir, r.owner, s.actor) === undefined && await reservationBytes(r, uid) === claimed, "a row appeared or the claim changed");
    } },
  ];
}

function closedCells(r: Rig): Cell[] {
  return [
    { id: "R15", label: "the arguments are closed: no edge, parent, custody or token hash can be supplied", run: async () => {
      for (const extra of [{ tokenHash: "a".repeat(64) }, { originalDelegation: {} }, { parent: `${r.owner}.x` }, { custody: { kind: "foreground" } }, { edge: {} }, { occurrence: {} }]) {
        const s = await r.start(r.parent()), uid = mintLifecycleUid();
        await refuses(() => r.write(s.request, { lifecycleUid: uid, ...extra } as never));
        must(findManagedActor(r.dir, r.owner, s.actor) === undefined, `a supplied ${Object.keys(extra)[0]} was accepted`);
      }
    } },
    { id: "R16", label: "every refusal says which records it found already in place: a held row and an already consumed handoff are reported as found, never as false fields that look like proof they are absent", run: async () => {
      const parent = r.parent(), s = await r.start(parent), uid = mintLifecycleUid();
      await r.write(s.request, { lifecycleUid: uid });
      const replay = await refuses(() => r.write(s.request, { lifecycleUid: uid, narrower: { allowPublish: [] } }));
      const heldState = (replay as unknown as { state?: { found?: { rowHeld?: boolean } } }).state;
      must(heldState?.found?.rowHeld === true, "a refusal that saw a held row did not report it as found");
      const t = await r.start(parent), tuid = mintLifecycleUid();
      await refusedAfterConsume(r, parent, t, tuid);
      const retry = await refuses(() => r.write(t.request, { lifecycleUid: tuid }));
      const consumedState = (retry as unknown as { state?: { found?: { handoffConsumed?: boolean } } }).state;
      must(consumedState?.found?.handoffConsumed === true, "a refusal that saw a consumed handoff did not report it as found");
    } },
    { id: "R17", label: "a host that withholds event payloads: the final grant returned for provisioning carries the same restriction as the row, even when the request did not ask for it", run: async () => {
      const s = await r.start(r.parent(), { target: { eventPayloads: undefined } }), uid = mintLifecycleUid();
      const res = await r.write(s.request, { lifecycleUid: uid }, { eventPayloadsWithheld: true });
      const row = findManagedActor(r.dir, r.owner, s.actor);
      precondition(row?.eventPayloads === false, "the host restriction did not reach the row, so there is nothing to compare");
      must(res.final.eventPayloads === row!.eventPayloads, "the final grant a provisioner may use is wider than the row: the host restriction is missing from it");
    } },
    { id: "R20", label: "an explicit empty read set against retained subscriptions is refused and nothing is claimed or consumed: stock reads an empty list as 'use subscribe', so it would silently widen again", run: async () => {
      const s = await r.start(r.parent()), uid = mintLifecycleUid();
      await refuses(() => r.write(s.request, { lifecycleUid: uid, narrower: { allowSubscribe: [] } }));
      await untouched(r, s, uid);
    } },
    { id: "R18", label: "an intent-only child stays unlinked: the function does not upgrade or adopt its row, even with the same uid and token", run: async () => {
      const parent = r.parent(), s = await r.start(parent), uid = mintLifecycleUid();
      grantManagedActor(r.dir, { owner: r.owner, actor: s.actor, scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"], parent: `${r.owner}.${parent.actor}`,
        lifecycleUid: uid, tokenHash: s.tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
      const before = r.rowBytes(s.actor);
      await refuses(() => r.write(s.request, { lifecycleUid: uid }));
      const again = await r.start(parent, { actor: s.actor });
      await refuses(() => r.write(again.request, {}));
      must(r.rowBytes(s.actor) === before && findManagedActor(r.dir, r.owner, s.actor)?.originalDelegation === undefined, "the intent-only row was changed or linked");
    } },
    { id: "C1", label: "comparative: same person, same channel, a proven Manager child passes the chain check and an intent-only child does not", run: async () => {
      const parent = r.parent(), s = await r.start(parent), uid = mintLifecycleUid();
      await r.write(s.request, { lifecycleUid: uid, narrower: { allowPublish: ["general"] } });
      const x = findManagedActor(r.dir, r.owner, s.actor)!;
      const y = grantManagedActor(r.dir, { owner: r.owner, actor: r.name(), scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"], parent: `${r.owner}.${parent.actor}`,
        lifecycleUid: mintLifecycleUid(), tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
      must(x.originalDelegation !== undefined && y.originalDelegation === undefined, "only the proven child should carry an edge");
      withManagedGrantTransaction(r.dir, tx => assertManagedParentContinuity(tx.read, r.space, x.originalDelegation!, false, assertWithinRunDelegation, r.dir));
      must(x.originalDelegation!.parent.lifecycleUid === parent.lifecycleUid && x.originalDelegation!.parent.lifecycleUid !== y.lifecycleUid, "the edge names the wrong parent");
      const w = await r.start(y, { target: { capabilities: ["run"], role: undefined, allowSubscribe: ["general"], allowPublish: ["general"], subscribe: ["general"] } }), wuid = mintLifecycleUid();
      await refuses(() => r.write(w.request, { lifecycleUid: wuid }));
      await untouched(r, w, wuid);
    } },
  ];
}

/**
 * Group O: the one interface that admits a start, runs the closed uid policy and consumes the handoff.
 * The order is fixed by the package: admit, probe, holderCheck, claim, consume. A claim that won is never released,
 * because a uid reservation is create-only and never deleted; a consume refused before any effect is `consume-failed`,
 * a consume that threw after it may have landed is `consume-unknown`, and neither frees the uid.
 */
function consumeCells(r: Rig): Cell[] {
  const PASSING_ORDER = ["prepared", "admitted", "released", "probe", "holderCheck", "claim", "consumed"];
  const policy = (s: Started, uid: string, log: string[], o: { probe?: boolean; holderCheck?: boolean } = {}) => ({
    probe: () => { log.push("probe"); return o.probe ?? true; },
    holderCheck: () => { log.push("holderCheck"); return o.holderCheck ?? true; },
    claim: async () => { log.push("claim"); return tryReserveUid(r.reg, uid, { owner: r.owner, actor: s.actor, mintedBy: "attested-write" }); },
  });
  const fresh = async () => { const s = await r.start(r.parent()); return { s, uid: mintLifecycleUid(), log: [] as string[] }; };
  const srcDir = new URL("../src/", import.meta.url);
  const codeLines = (name: string): string[] => readFileSync(new URL(name, srcDir), "utf8").split("\n").filter(line => !/^\s*(\*|\/\/|\/\*)/.test(line));
  return [
    { id: "O1", label: "the handoff is consumed in one place: across src, consumeChildHandoff( is called from exactly one file, service-managed-agents.ts", run: async () => {
      const callers = readdirSync(srcDir).filter(name => name.endsWith(".ts"))
        .filter(name => codeLines(name).some(line => line.includes("consumeChildHandoff(") && !/function\s+consumeChildHandoff\(/.test(line)));
      must(callers.length === 1 && callers[0] === "service-managed-agents.ts", `consumeChildHandoff is called from ${callers.length} file(s): ${callers.join(", ") || "none"}`);
    } },
    { id: "O2", label: "nothing admits without consuming: admitHostedParent is not exported from any module under src and not named by the package index", run: async () => {
      const exported = /export\s+(?:async\s+)?(?:function|const|let)\s+admitHostedParent\b|export\s*\{[^}]*\badmitHostedParent\b/;
      const exporters = readdirSync(srcDir).filter(name => name.endsWith(".ts")).filter(name => exported.test(codeLines(name).join("\n")));
      must(exporters.length === 0, `admitHostedParent is exported from ${exporters.map(name => `src/${name}`).join(", ")}`);
      must(!codeLines("index.ts").join("\n").includes("admitHostedParent"), "the package index names admitHostedParent");
    } },
    { id: "O3", label: "the order is fixed by the package, not by the caller: admit, probe, holderCheck, claim, consume, whatever order the policy's members are written in; the handoff is not consumed until the claim has won", run: async () => {
      for (const reversed of [false, true]) {
        const { s, uid, log } = await fresh();
        const p = policy(s, uid, log);
        const res = await r.hosted(s, reversed ? { claim: p.claim, holderCheck: p.holderCheck, probe: p.probe } : p, { parentHandoffKv: recordingKv(r.handoffs, log) });
        must(res.outcome === "spent", `the call did not spend the start: ${res.outcome}`);
        must(same(log, PASSING_ORDER), `${reversed ? "with the members written in reverse" : "in order"} the steps ran as ${JSON.stringify(log)}, not ${JSON.stringify(PASSING_ORDER)}`);
        must(await childHandoffWasConsumed(r.handoffs, r.space, s.subject) && await reservationBytes(r, uid) !== undefined, "after a spent start the handoff is not consumed or the uid is not claimed");
      }
    } },
    { id: "O4", label: "the policy is closed: an extra member, a missing member or a member that is not a function is refused as bad-request before anything is admitted, claimed or consumed; with no policy the call admits and consumes", run: async () => {
      const bad: Array<[string, (p: ReturnType<typeof policy>) => unknown]> = [
        ["an extra member", p => ({ ...p, beforeConsume: async () => {} })],
        ["a missing member", p => ({ probe: p.probe, claim: p.claim })],
        ["a member that is not a function", p => ({ ...p, holderCheck: true })],
      ];
      for (const [what, make] of bad) {
        const { s, uid, log } = await fresh();
        const refusal = await refuses(() => r.hosted(s, make(policy(s, uid, log)), { parentHandoffKv: recordingKv(r.handoffs, log) }));
        must(refusal instanceof EpEnvelopeError && refusal.code === "bad-request", `${what}: not refused as bad-request: ${refusal.message}`);
        must(log.length === 0, `${what}: something ran before the refusal: ${JSON.stringify(log)}`);
        await untouched(r, s, uid);
      }
      const { s, log } = await fresh();
      const res = await r.hosted(s, undefined, { parentHandoffKv: recordingKv(r.handoffs, log) });
      must(res.outcome === "spent" && same(log, ["prepared", "admitted", "released", "consumed"]), `with no policy the steps ran as ${JSON.stringify(log)} (${res.outcome})`);
    } },
    { id: "O5", label: "a refused uid is its own result, uid-refused, naming where: a failed probe, a held uid and a burned claim consume nothing, and the members after the refusing one do not run", run: async () => {
      const cases: Array<{ what: string; at: "probe" | "holderCheck" | "claim"; o: { probe?: boolean; holderCheck?: boolean }; burn: boolean; after: string[] }> = [
        { what: "a probe that finds no edge", at: "probe", o: { probe: false }, burn: false, after: ["probe"] },
        { what: "a uid a current row holds", at: "holderCheck", o: { holderCheck: false }, burn: false, after: ["probe", "holderCheck"] },
        { what: "a uid whose reservation is burned", at: "claim", o: {}, burn: true, after: ["probe", "holderCheck", "claim"] },
      ];
      for (const c of cases) {
        const { s, uid, log } = await fresh();
        if (c.burn) precondition(await tryReserveUid(r.reg, uid, { owner: r.owner, actor: r.name(), mintedBy: "another-operation" }) === "won", "the rig could not reserve the uid it burns");
        const before = await reservationBytes(r, uid);
        const res = await r.hosted(s, policy(s, uid, log, c.o), { parentHandoffKv: recordingKv(r.handoffs, log) });
        must(res.outcome === "uid-refused" && res.at === c.at, `${c.what}: the answer was ${JSON.stringify(res)}, not uid-refused at ${c.at}`);
        must(same(log.filter(step => step === "probe" || step === "holderCheck" || step === "claim"), c.after), `${c.what}: the members ran as ${JSON.stringify(log)}`);
        must(!log.includes("consumed") && !await childHandoffWasConsumed(r.handoffs, r.space, s.subject), `${c.what}: the handoff was consumed`);
        must(await reservationBytes(r, uid) === before, `${c.what}: the reservation changed`);
      }
    } },
    { id: "O6", label: "a consume refused before any effect (the released row it burns is not there, so its put is never made) is consume-failed with the claim held: the start reads not consumed, no consumed put was made, and the uid stays reserved because a reservation is never deleted", run: async () => {
      const { s, uid, log } = await fresh();
      const res = await r.hosted(s, policy(s, uid, log), { parentHandoffKv: recordingKv(hidingReleasedKv(r.handoffs), log) });
      must(res.outcome === "consume-failed" && res.claim === "held", `the answer was ${JSON.stringify(res)}, not consume-failed with the claim held`);
      must(!log.includes("consumed"), "a consumed put was made, so the consume was not refused before any effect");
      must(!await childHandoffWasConsumed(r.handoffs, r.space, s.subject), "the start reads consumed after a consume that was refused before any effect");
      must(await reservationBytes(r, uid) !== undefined, "the claim is gone: a uid reservation is create-only and never deleted, so nothing may release it");
    } },
    { id: "O7", label: "a consume that threw after its put may have landed is consume-unknown with the claim held, never consume-failed: here the put did land and its acknowledgement was lost, so the start reads consumed, the error is carried and the uid stays reserved", run: async () => {
      const { s, uid, log } = await fresh();
      const res = await r.hosted(s, policy(s, uid, log), { parentHandoffKv: lostConsumeAck(r.handoffs) });
      const answer = res.outcome === "consume-unknown" ? res : undefined;
      must(answer !== undefined, `the answer was ${res.outcome}: a consume that threw after it may have landed is not a failed consume`);
      must(answer!.claim === "held" && answer!.error instanceof Error && /acknowledgement lost/.test(answer!.error.message), `the answer does not hold the claim and carry the error: ${JSON.stringify(res)}`);
      must(await childHandoffWasConsumed(r.handoffs, r.space, s.subject), "the rig did not land the consume, so the case is not the one it names");
      must(await reservationBytes(r, uid) !== undefined, "the claim is gone: a uid reservation is create-only and never deleted, so nothing may release it");
    } },
    { id: "O8", label: "a consume that loses the create-only put to another attempt is already-consumed with the claim held, not consume-failed and not consume-unknown: this call's put wrote nothing, the other attempt's consume stands, and the uid stays reserved", run: async () => {
      const { s, uid, log } = await fresh();
      const winnerUid = mintLifecycleUid();
      precondition(await tryReserveUid(r.reg, winnerUid, { owner: r.owner, actor: s.actor, mintedBy: "rival-attempt" }) === "won", "the rig could not reserve the winner's uid");
      const winnerClaim = await reservationBytes(r, winnerUid);
      const res = await r.hosted(s, policy(s, uid, log), { parentHandoffKv: recordingKv(rivalConsumeKv(r.handoffs), log) });
      must(res.outcome === "already-consumed" && res.claim === "held", `the answer was ${JSON.stringify(res)}, not already-consumed with the claim held`);
      must(await childHandoffWasConsumed(r.handoffs, r.space, s.subject), "the rival's consume did not land, so the case is not the one it names");
      must(!log.includes("consumed"), "the loser landed a consumed put of its own: a call that loses the create-only put must write nothing");
      must(await reservationBytes(r, winnerUid) === winnerClaim, "the loser touched the winning attempt's claim");
      const own = await reservationBytes(r, uid);
      must(own !== undefined && own !== winnerClaim, "the loser's own claim is gone or is the winner's: a uid reservation is create-only and never deleted, so nothing may release it");
      must(Object.keys(res).sort().join(",") === "claim,outcome", `the answer carries more than its outcome and the claim, so it may return the winning attempt's evidence: ${Object.keys(res).join(", ")}`);
    } },
  ];
}

/** Runs each inner check as its own printed line and asserts how many ran, so a cell never passes on fewer checks than it names. */
export async function inner(id: string, expected: number, steps: Array<[string, () => void | Promise<void>]>): Promise<void> {
  const failures: string[] = [];
  let ran = 0;
  for (const [label, check] of steps) {
    ran++;
    try { await check(); console.log(`      PASS ${id}.${ran}: ${label}`); }
    catch (e) {
      if (e instanceof FunctionAbsent) throw e;
      const why = e instanceof Error ? e.message : String(e);
      failures.push(`${id}.${ran} ${label}: ${why}`);
      console.log(`      FAIL ${id}.${ran}: ${label}\n           ${why}`);
    }
  }
  must(ran === expected, `${id} ran ${ran} inner checks, not the ${expected} it names`);
  must(failures.length === 0, `${failures.length} of ${expected} inner checks failed; first: ${failures[0]}`);
}

export const settle = <T>(p: Promise<T>) => p.then(value => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error: error as Error }));

/**
 * Group D, the function level of the enrollment commit door (cells D2f to D6f and D16f; the same behaviour through the door is in managed-attested-door.cells.ts). The door's commit path calls `writeAttestedManagedChild` and nothing else,
 * so these cells call it as the door will. D2 to D6 and D16 are regression pins that already hold at the base, because the function exists
 * there; The exact replay is D7a to D7d, through the door.
 */
function doorCells(r: Rig): Cell[] {
  const refusedWith = (outcome: { ok: boolean; error?: Error }, code: string): void =>
    must(!outcome.ok && outcome.error instanceof EpEnvelopeError && outcome.error.code === code, `not refused with ${code}: ${outcome.ok ? "the call succeeded" : outcome.error?.message}`);
  return [
    { id: "D2f", label: "a valid proof with a fresh uid gives wrote true: the row has the edge to the observed spawner, the pin is written, final equals the request's grant, the uid is claimed and the handoff is consumed once", run: async () => {
      const parent = r.parent(), s = await r.start(parent), uid = mintLifecycleUid(), log: string[] = [];
      const res = await r.write(s.request, { lifecycleUid: uid }, { parentHandoffKv: recordingKv(r.handoffs, log) });
      const row = findManagedActor(r.dir, r.owner, s.actor);
      await inner("D2f", 6, [
        ["wrote true at the proposed uid", () => must(res.wrote === true && res.row.lifecycleUid === uid && row?.lifecycleUid === uid, `wrote=${res.wrote} uid=${row?.lifecycleUid}`)],
        ["the row has the edge to the observed spawner", () => must(row !== undefined && row.originalDelegation?.parent.lifecycleUid === parent.lifecycleUid && spawnSubjectOf(row) === s.subject, "the edge does not name the observed spawn and parent")],
        ["the pin is written and is the edge's occurrence", () => must(captureGrantOccurrence(r.dir, { owner: r.owner, actor: s.actor, uid })?.grantOccurrence === row?.originalDelegation?.grantOccurrence, "no pin, or a pin that is not the edge's")],
        ["final equals the request's grant", () => must(same(res.final.scope, ["run"]) && same(res.final.subscribe, ["general"]) && same(res.final.allowSubscribe, ["general", "chan.a"]) &&
          same(res.final.allowPublish, ["general", "chan.a"]) && res.final.role === "worker" && res.final.eventPayloads === false, JSON.stringify(res.final))],
        ["the uid is claimed", async () => must(await reservationBytes(r, uid) !== undefined, "no reservation for the uid")],
        ["the handoff is consumed once", async () => must(log.filter(step => step === "consumed").length === 1 && await childHandoffWasConsumed(r.handoffs, r.space, s.subject), `consume puts: ${log.filter(step => step === "consumed").length}`)],
      ]);
    } },
    { id: "D3f", label: "a narrower inside the request: the row, the final grant and the edge's ceiling carry the narrowed grant, with eventPayloads false when the host withholds payloads", run: async () => {
      const s = await r.start(r.parent(), { target: { eventPayloads: undefined } }), uid = mintLifecycleUid();
      const res = await r.write(s.request, { lifecycleUid: uid, narrower: { allowPublish: ["general"] } }, { eventPayloadsWithheld: true });
      const row = findManagedActor(r.dir, r.owner, s.actor);
      await inner("D3f", 4, [
        ["the row carries the narrowed post list", () => must(row !== undefined && same(row.allowPublish, ["general"]), JSON.stringify(row?.allowPublish))],
        ["the final grant carries the narrowed post list and the row's read list", () => must(same(res.final.allowPublish, ["general"]) && same(res.final.allowSubscribe, row?.allowSubscribe), JSON.stringify(res.final))],
        ["the edge's ceiling is the narrowed row", () => must(row?.originalDelegation !== undefined && same(row.originalDelegation.ceiling, { scope: row.scope, allowSubscribe: row.allowSubscribe, allowPublish: row.allowPublish, role: row.role }), JSON.stringify(row?.originalDelegation?.ceiling))],
        ["eventPayloads false is in the row and in final", () => must(row?.eventPayloads === false && res.final.eventPayloads === false, `row=${row?.eventPayloads} final=${res.final.eventPayloads}`)],
      ]);
    } },
    { id: "D4f", label: "a narrower wider than the request is refused with nothing claimed, consumed or written: an extra subscribe, allowSubscribe or allowPublish, a role change, an unrequested capability", run: async () => {
      const cases: Array<[string, Narrower]> = [
        ["an extra subscribe", { subscribe: ["general", "chan.a"] }],
        ["an extra allowSubscribe", { allowSubscribe: ["general", "chan.a", "chan.b"] }],
        ["an extra allowPublish", { allowPublish: ["general", "chan.b"] }],
        ["a role change", { role: "other" }],
        ["an unrequested capability", { capabilities: ["run", "tags"] }],
      ];
      await inner("D4f", cases.length, cases.map(([what, narrower]): [string, () => Promise<void>] => [`${what} is refused with nothing claimed, consumed or written`, async () => {
        const s = await r.start(r.parent()), uid = mintLifecycleUid();
        refusedWith(await settle(r.write(s.request, { lifecycleUid: uid, narrower })), "permission-denied");
        await untouched(r, s, uid);
      }]));
    } },
    { id: "D5f", label: "a uid already taken, by another attempt or by an ordinary row, is refused with conflict: the handoff is not consumed and no row is written", run: async () => {
      const reserved = mintLifecycleUid(), heldUid = mintLifecycleUid();
      precondition(await tryReserveUid(r.reg, reserved, { owner: r.owner, actor: r.name(), mintedBy: "another-operation" }) === "won", "the rig could not reserve the uid");
      grantManagedActor(r.dir, { owner: r.owner, actor: r.name(), scope: [], allowSubscribe: [], allowPublish: [], lifecycleUid: heldUid,
        tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
      const a = await r.start(r.parent()), b = await r.start(r.parent());
      const byAttempt = await settle(r.write(a.request, { lifecycleUid: reserved })), byRow = await settle(r.write(b.request, { lifecycleUid: heldUid }));
      await inner("D5f", 6, [
        ["a uid taken by another attempt is refused with conflict", () => refusedWith(byAttempt, "conflict")],
        ["…its handoff is not consumed", async () => must(!await childHandoffWasConsumed(r.handoffs, r.space, a.subject), "the handoff was consumed")],
        ["…no row is written", () => must(findManagedActor(r.dir, r.owner, a.actor) === undefined, "a row was written")],
        ["a uid held by an ordinary row is refused with conflict", () => refusedWith(byRow, "conflict")],
        ["…its handoff is not consumed", async () => must(!await childHandoffWasConsumed(r.handoffs, r.space, b.subject), "the handoff was consumed")],
        ["…no row is written", () => must(findManagedActor(r.dir, r.owner, b.actor) === undefined, "a row was written")],
      ]);
    } },
    { id: "D6f", label: "each of these is refused with no claim, consume or row, and no ordinary child in its place: a proof that does not verify, no served spawn, a name-only parent, a parent regranted after the observed spawn", run: async () => {
      const cases: Array<[string, () => Promise<{ s: Started; request: RemoteManagedAgentEnrollmentRequest }>]> = [
        ["a proof that does not verify", async () => { const s = await r.start(r.parent()); return { s, request: { ...s.request, registrationProof: `sha256:${"f".repeat(64)}` } }; }],
        ["no served spawn", async () => { const s = await r.start(r.parent(), { served: false }); return { s, request: s.request }; }],
        ["a name-only parent", async () => {
          const upper = r.parent();
          const mid = grantManagedActor(r.dir, { owner: r.owner, actor: r.name(), scope: ["spawn", "run"], allowSubscribe: ["general"], allowPublish: ["general"], parent: `${r.owner}.${upper.actor}`,
            lifecycleUid: mintLifecycleUid(), tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
          const s = await r.start(mid, { target: { capabilities: ["run"], role: undefined, allowSubscribe: ["general"], allowPublish: ["general"], subscribe: ["general"] } });
          return { s, request: s.request };
        }],
        ["a parent regranted after the observed spawn", async () => {
          const parent = r.parent(), s = await r.start(parent);
          grantActor(r.dir, { owner: r.owner, actor: parent.actor, lifecycleUid: parent.lifecycleUid, scope: PARENT_SCOPE, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
          return { s, request: s.request };
        }],
      ];
      await inner("D6f", cases.length, cases.map(([what, make]): [string, () => Promise<void>] => [`${what} is refused with no claim, consume or row`, async () => {
        const { s, request } = await make(), uid = mintLifecycleUid();
        const outcome = await settle(r.write(request, { lifecycleUid: uid }));
        must(!outcome.ok, "the call succeeded");
        await untouched(r, s, uid);
      }]));
    } },
    { id: "D16f", label: "two commits racing for one uid: one wins, the other is refused, and the handoff is consumed once", run: async () => {
      const p = r.parent(), a = await r.start(p), b = await r.start(p), uid = mintLifecycleUid(), log: string[] = [];
      const kv = recordingKv(r.handoffs, log);
      const settled = await Promise.allSettled([r.write(a.request, { lifecycleUid: uid }, { parentHandoffKv: kv }), r.write(b.request, { lifecycleUid: uid }, { parentHandoffKv: kv })]);
      const loser = settled[0].status === "rejected" ? a : b;
      await inner("D16f", 5, [
        ["exactly one commit wins", () => must(settled.filter(x => x.status === "fulfilled").length === 1, `${settled.filter(x => x.status === "fulfilled").length} won`)],
        ["the other is refused", () => must(settled.filter(x => x.status === "rejected").length === 1, "the other was not refused")],
        ["exactly one row is written", () => must([a, b].filter(x => findManagedActor(r.dir, r.owner, x.actor) !== undefined).length === 1, "not exactly one row")],
        ["the handoff is consumed once", () => must(log.filter(step => step === "consumed").length === 1, `consume puts: ${log.filter(step => step === "consumed").length}`)],
        ["the loser's handoff is not consumed", async () => must(!await childHandoffWasConsumed(r.handoffs, r.space, loser.subject), "the loser's handoff was consumed")],
      ]);
    } },
  ];
}

export function managedAttestedWriteCells(r: Rig): Cell[] {
  return [...rigCells(r), ...containmentCells(r), ...uidCells(r), ...proofCells(r), ...replayCells(r), ...closedCells(r), ...consumeCells(r), ...doorCells(r)];
}

const REPLAY_UNRESOLVED = "replay unresolved: no attempt-bound evidence";

export interface CellTally { passed: number; failed: number; absent: number; future: number; unresolved: number; pending: number }

export async function runCells(cells: Cell[], log: (line: string) => void): Promise<CellTally> {
  let passed = 0, failed = 0, absent = 0, future = 0, unresolved = 0, pending = 0;
  for (const cell of cells) {
    currentCell = cell.id;
    if (cell.pendingProduct !== undefined) {
      pending++; failed++;
      let outcome: string;
      try { await cell.run(); outcome = "its assertions passed, and it is still not counted as a pass"; RESULT.set(cell.id, "PASS"); }
      catch (e) { outcome = e instanceof FunctionAbsent ? e.message : e instanceof Error ? e.message : String(e); RESULT.set(cell.id, "FAIL"); }
      log(`  PENDING ${cell.id}: ${cell.label}\n       first result: ${outcome}\n       PENDING PRODUCT ${cell.id}: waits on ${cell.pendingProduct}`);
      continue;
    }
    try { await cell.run(); passed++; RESULT.set(cell.id, "PASS"); log(`  PASS ${cell.id}: ${cell.label}`); }
    catch (e) {
      failed++;
      RESULT.set(cell.id, "FAIL");
      const futureFailure = cell.expectedFuture === true && !(e instanceof FunctionAbsent) && !(e instanceof RigDefect);
      if (e instanceof FunctionAbsent) absent++;
      else if (e instanceof Error && e.message.startsWith(REPLAY_UNRESOLVED)) unresolved++;
      else if (futureFailure) future++;
      const why = e instanceof FunctionAbsent ? e.message : futureFailure ? `EXPECTED-FUTURE BEHAVIOUR NOT YET IMPLEMENTED IN THE ISSUER: ${e instanceof Error ? e.message : String(e)}` : e instanceof Error ? e.message : String(e);
      log(`  FAIL ${cell.id}: ${cell.label}\n       ${why}`);
    }
  }
  return { passed, failed, absent, future, unresolved, pending };
}
