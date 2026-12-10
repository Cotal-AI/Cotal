/**
 * The browser control entry (`@cotal-ai/core/browser-control`): describe and invoke ANY endpoint from
 * a strict-CSP page, with no Node built-in and no runtime code generation.
 *
 * The HOST supplies the fixed schema validators it supports, generated at its
 * own build time by `@cotal-ai/core/browser-validators-build` for the endpoint contracts it calls.
 * A closure digest is the closure's identity, so the generated validator for a digest IS that
 * closure's validator. A described cluster the host did not generate is read through the host's highest
 * earlier revision of the same URN, and each command whose pins the endpoint does not honor is refused
 * before it runs (SPEC 13.7 "Tolerated output"). A cluster with no such revision, or a closure the host
 * did not generate, refuses as `unsupported-version` before any command is sent: never compiled, guessed
 * or skipped. The read-only `describe` that names those digests has already run; no command, and so no
 * mutation, follows it.
 *
 * Authority stays the host's: it passes its own connection (`wsconnect`, its current credentials)
 * and the caller it was issued. This entry mints, persists and selects nothing, and never retries.
 *
 * `openBrowserManagerCaller` builds that connection for one selected Manager instance from the
 * signed-in person's `manager-caller` bearer, and adds the stock goal follow and the `goal-result`
 * read back, so an accepted goal is followed and reconciled and never submitted again.
 */
import { credsAuthenticator, tokenAuthenticator, wsconnect, type NatsConnection } from "@nats-io/nats-core";
import { DISPLAY_LABEL_SERVICE_UPDATE } from "./display-label-commands.js";
import type { DisplayLabelBatchData, DisplayLabelListData } from "./display-label-contract.js";
import { describeEndpoint, goalFollowRefusal, invokeCommand, type ResolvedCommand, type ResolvedService } from "./endpoint-caller.js";
import { assertDeadline, type EpAttributedReply, type EpVerbTarget } from "./endpoint-call.js";
import { EpEnvelopeError, replyRefusedBeforeEffect } from "./endpoint-error.js";
import { proveGoalResult } from "./browser-goal-proof.js";
import { AUTH_ENDPOINT, type EpCaller } from "./endpoint-subjects.js";
import type { CompiledContract } from "./schema-profile.js";
import type { GoalRef, GoalResultFact } from "./endpoint-action.js";
import { submitAndFollowGoalWith } from "./endpoint-goal-follow.js";
import { assertGoalResultFactShape, goalOutcomeDigestMismatch } from "./goal-result-fact.js";
import { DIGEST_PREFIX, canonicalJson, isContractDigest } from "./canonical-json.js";
import { issuedCallerOfToken, listingAcceptedMaterial } from "./issued-accepted.js";
import { managerCallerBinding } from "./manager-caller.js";
import { userInboxConnId } from "./subjects.js";

// The stock classifiers, from THIS entry's own module instance: a host that imported them from the
// package root would hold a second EpEnvelopeError class, and `instanceof` would miss every error.
export { EpEnvelopeError, unansweredRequest, replyRefusedBeforeEffect } from "./endpoint-error.js";
export type { DisplayLabelBatchData, DisplayLabelListData, DisplayLabelRestore } from "./display-label-contract.js";

/** One validator prepared from a build-time checked schema closure. */
export type BrowserValidator = import("./contract-validator.js").ContractValidator;

/** One cluster document the generator verified against its recorded digest. */
export interface BrowserCluster {
  readonly urn: string;
  readonly revision: number;
  readonly commands: ReadonlyArray<{ name: string; class: string; targeted: boolean; modes?: readonly string[]; capability: string; inputDigest: string; outputDigest: string; action?: true }>;
}

/** The generated module's export: validators by closure digest, cluster documents by cluster digest. */
export interface BrowserContractSet {
  readonly validators: Readonly<Record<string, BrowserValidator>>;
  readonly clusters: Readonly<Record<string, BrowserCluster>>;
}

interface BrowserCallerOptions {
  /** The host's own connection, opened with its current credentials. */
  nc: NatsConnection;
  space: string;
  endpoint: string;
  /** The caller on the describe rail. For listing issuance, pass the caller's ordinary triple. */
  caller: EpCaller;
  contracts: BrowserContractSet;
  deadlineMs?: number;
  signal?: AbortSignal;
}

/** Route the describe and calls to the selected instance. */
export interface BrowserEndpointCallerOptions extends BrowserCallerOptions {
  route?: "instance";
  instanceId: string;
  listing?: never;
}

/** Describe over the class rail; send only to the class queue, bound to the describing responder. */
export interface BrowserClassCallerOptions extends BrowserCallerOptions {
  route: "class";
  instanceId?: never;
  /** The current connection's name and the bearer expiry in Unix seconds. */
  listing: { connId: string; exp: number };
}

export interface BrowserInvokeOptions {
  target?: EpVerbTarget;
  deadlineMs?: number;
  signal?: AbortSignal;
  /** Caller-pinned envelope id; persist it before sending so a reload can reconcile, not resend. */
  id?: string;
}

/**
 * What one invoke established. `replied` means the pinned responder answered ok; it is not a
 * completed domain goal. `refused-before-effect` is a verified instance/epoch bind refusal.
 * `error-reply` is any other error reply; its nested `reply.error.outcome` records the effect.
 * A request that got no answer throws the stock unanswered
 * error (`unansweredRequest`): its effect is unknown and this entry never repeats it.
 */
export type BrowserInvokeOutcome = "replied" | "refused-before-effect" | "error-reply";

export interface BrowserEndpointCaller {
  /** The selected instance, or the responder to class describe. */
  readonly instanceId: string;
  /** The caller attached to commands, including the accepted generation where required. */
  readonly caller: EpCaller;
  /** The described surface with host contracts, pinned to `instanceId` and its describe epoch. */
  readonly service: ResolvedService;
  invoke(command: string, args?: Record<string, unknown>, opts?: BrowserInvokeOptions): Promise<EpAttributedReply & { outcome: BrowserInvokeOutcome }>;
}

export interface BrowserAuthCaller extends BrowserEndpointCaller {
  invoke(command: "label-list", args: Record<string, unknown>, opts?: BrowserInvokeOptions):
    Promise<EpAttributedReply & { outcome: BrowserInvokeOutcome; reply: { data?: DisplayLabelListData } }>;
  invoke(command: "label-list-many", args: Record<string, unknown>, opts?: BrowserInvokeOptions):
    Promise<EpAttributedReply & { outcome: BrowserInvokeOutcome; reply: { data?: DisplayLabelBatchData } }>;
  invoke(command: string, args?: Record<string, unknown>, opts?: BrowserInvokeOptions):
    Promise<EpAttributedReply & { outcome: BrowserInvokeOutcome }>;
}

/** The host validator for one closure digest, or `unsupported-version` when the host has none. */
function contractOf(set: BrowserContractSet, closureDigest: string): CompiledContract {
  const validate = Object.hasOwn(set.validators, closureDigest) ? set.validators[closureDigest] : undefined;
  if (typeof validate !== "function")
    throw new EpEnvelopeError("unsupported-version", `schema closure ${closureDigest} has no host-generated validator; regenerate the host's contracts for this endpoint (SPEC 13.7)`, undefined, "not-executed");
  return { validate, closureDigest } as unknown as CompiledContract;
}

/** A described cluster as this entry reads it off the wire, where nothing has validated it. */
type DescribedCluster = { digest: string; urn?: unknown; revision?: unknown; commands: readonly string[] };

/**
 * The invocable surface of a described service from host contracts only, assembled as the root's
 * `resolveService` assembles it from the store: clusters in descriptor order, commands narrowed to
 * those the describe view lists, a later cluster's command replacing an earlier one of the same
 * name. A cluster the host did not generate is read through the host's highest earlier revision of
 * the same URN (SPEC 13.7 "Tolerated output", rule 4): its commands are marked `fallback`, and a
 * listed command that revision lacks is left out. Without such a revision, or with any closure the
 * host did not generate, the WHOLE surface refuses.
 */
export function browserServiceSurface(descriptor: { protocol?: { v?: unknown }; clusters: ReadonlyArray<DescribedCluster> }, set: BrowserContractSet): Map<string, ResolvedCommand> {
  const surface = new Map<string, ResolvedCommand>();
  for (const cl of descriptor.clusters) {
    const exact = Object.hasOwn(set.clusters, cl.digest) ? set.clusters[cl.digest] : undefined;
    const doc = exact ?? heldEarlierRevision(descriptor.protocol?.v, cl, set);
    const visible = new Set(cl.commands);
    const absent = exact && cl.commands.find(name => !exact.commands.some(cmd => cmd.name === name));
    if (absent !== undefined)
      throw new EpEnvelopeError("failed-precondition", `describe lists command "${absent}" but its registered cluster ${cl.digest} does not declare it (SPEC 13.7)`, undefined, "not-executed");
    for (const cmd of doc.commands) {
      if (!visible.has(cmd.name)) continue;
      surface.set(cmd.name, {
        command: cmd.name,
        contract: { input: contractOf(set, cmd.inputDigest), output: contractOf(set, cmd.outputDigest) },
        class: cmd.class, targeted: cmd.targeted, modes: [...(cmd.modes ?? [])], capability: cmd.capability,
        ...(cmd.action ? { action: true as const } : {}),
        ...(exact ? {} : { fallback: true as const }),
      });
    }
  }
  return surface;
}

/** The host's document of the described cluster's URN with the highest revision below the described
 *  one. Only a `protocol.v` 1 descriptor with a well-formed `urn` and `revision` is read this way. A
 *  held document at the described revision under another digest means a revision number was reused,
 *  and two held documents at the chosen revision make the choice ambiguous: both refuse. */
function heldEarlierRevision(protocolV: unknown, cl: DescribedCluster, set: BrowserContractSet): BrowserCluster {
  const refuse = (why: string): never => {
    throw new EpEnvelopeError("unsupported-version", `cluster document ${cl.digest} has no host-generated contracts${why}; regenerate the host's contracts for this endpoint (SPEC 13.7)`, undefined, "not-executed");
  };
  const { urn, revision } = cl;
  if (protocolV !== 1 || !isContractDigest(cl.digest) || !Array.isArray(cl.commands) || !cl.commands.every((c) => typeof c === "string")
    || typeof urn !== "string" || urn.length === 0 || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0)
    return refuse("");
  const held = Object.entries(set.clusters).filter(([, doc]) => doc.urn === urn && doc.revision <= revision);
  const reused = held.find(([, doc]) => doc.revision === revision);
  if (reused) return refuse(`, and the host holds ${urn} revision ${revision} under ${reused[0]}: a revision number was reused`);
  const top = Math.max(...held.map(([, doc]) => doc.revision));
  const best = held.filter(([, doc]) => doc.revision === top);
  if (best.length > 1) return refuse(`, and the host holds ${best.length} documents of ${urn} revision ${top}`);
  return best[0]?.[1] ?? refuse(`, nor an earlier revision of ${urn}`);
}

/** Describe the endpoint on the requested route and return a caller bound to the answering instance and epoch. */
export function openBrowserEndpointCaller(opts: (BrowserEndpointCallerOptions | BrowserClassCallerOptions) & { endpoint: typeof AUTH_ENDPOINT }): Promise<BrowserAuthCaller>;
export function openBrowserEndpointCaller(opts: BrowserEndpointCallerOptions | BrowserClassCallerOptions): Promise<BrowserEndpointCaller>;
export async function openBrowserEndpointCaller(opts: BrowserEndpointCallerOptions | BrowserClassCallerOptions): Promise<BrowserEndpointCaller> {
  const started = performance.now();
  opts.signal?.throwIfAborted();
  const { nc, space, caller, endpoint, instanceId, listing, route, signal } = opts;
  const classRoute = route === "class";
  const validRoute = classRoute ? instanceId === undefined && !!listing
    : (route === undefined || route === "instance") && typeof instanceId === "string" && !!instanceId && listing === undefined;
  if (!validRoute)
    throw new EpEnvelopeError("bad-request", "use an instance id for instance routing or connection coordinates for class routing", undefined, "not-executed");
  const material = classRoute ? listingAcceptedMaterial(listing.connId, listing.exp) : undefined;
  const deadlineMs = classRoute ? assertDeadline(opts.deadlineMs ?? 10_000) : opts.deadlineMs ?? 10_000;
  const { answer, responder } = await describeEndpoint(nc, space, endpoint, caller, {
    ...(instanceId !== undefined ? { instanceId } : {}), deadlineMs, ...(signal ? { signal } : {}),
  });
  if (instanceId !== undefined && responder.instanceId !== instanceId)
    throw new EpEnvelopeError("failed-precondition", `instance ${responder.instanceId} answered a describe pinned to ${instanceId}; refused`);
  if (endpoint === AUTH_ENDPOINT && answer.public && answer.descriptor.clusters.some(({ document }) =>
    document?.urn === "ai.cotal.auth" && document.revision === 1))
    throw new EpEnvelopeError("unimplemented", DISPLAY_LABEL_SERVICE_UPDATE, undefined, "not-executed");
  const service: ResolvedService = {
    endpoint: answer.descriptor.endpoint, owner: answer.descriptor.owner, caller, responder,
    commands: browserServiceSurface(answer.descriptor, opts.contracts), ...(instanceId !== undefined ? { pinnedInstanceId: instanceId } : {}),
  };
  const issued = material === undefined ? undefined
    : await openListingCaller(nc, space, caller, material, started + deadlineMs, signal);
  signal?.throwIfAborted();
  return {
    instanceId: responder.instanceId,
    caller: issued ?? caller,
    service,
    async invoke(command, args, o = {}) {
      const result = await invokeCommand(nc, space, service, command, args, {
        ...(issued ? { caller: issued, noInstanceRepair: true } : {}),
        ...(o.target ? { target: o.target } : {}), deadlineMs: o.deadlineMs ?? deadlineMs,
        ...(o.signal ? { signal: o.signal } : {}), ...(o.id !== undefined ? { id: o.id } : {}),
      });
      const outcome: BrowserInvokeOutcome = result.reply.ok !== false ? "replied"
        : replyRefusedBeforeEffect(result.reply.error) ? "refused-before-effect" : "error-reply";
      return { ...result, outcome };
    },
  };
}

async function openListingCaller(nc: NatsConnection, space: string, caller: EpCaller, material: string, deadline: number, signal?: AbortSignal) {
  const expired = () => new EpEnvelopeError("deadline-exceeded", "no open budget left to read the accepted listing row", undefined, "not-executed");
  const remaining = () => {
    signal?.throwIfAborted();
    const ms = Math.floor(deadline - performance.now());
    if (ms <= 0) throw expired();
    return ms;
  };
  const budget = remaining();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(expired()), budget);
    cancel = () => reject(signal?.reason);
    signal?.addEventListener("abort", cancel, { once: true });
  });
  const lookup = async () => {
    const token = (await sha256Hex(material)).slice(0, 32);
    // Crypto cannot be cancelled. A late digest may not start I/O; an outstanding NATS read is
    // independently bounded by its own timeout even when this open stops awaiting it.
    const issued = await issuedCallerOfToken(nc, space, token, caller, Math.min(3000, remaining()));
    remaining();
    return issued;
  };
  try {
    return await Promise.race([stopped, lookup()]);
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    if (cancel) signal?.removeEventListener("abort", cancel);
  }
}

/** The stock Manager endpoint (`BASELINE_LIFECYCLE_ENDPOINT`). */
const MANAGER_ENDPOINT = "manager";

/** The signed-in person's authority for one connection. */
export interface BrowserManagerAuthority {
  /** Their `manager-caller` bearer, issued for the selected instance (SPEC 10). */
  bearer: string;
  /** The space's sentinel credential, which lands the connection in the callout account. */
  sentinelCreds: string;
}

export interface BrowserManagerCallerOptions {
  /** WebSocket URL(s) of the space's broker. */
  servers: string | string[];
  space: string;
  /** The principal and interactive lifecycle the issuer bound the bearer to. */
  owner: string;
  actor: string;
  lifecycleUid: string;
  /** The Manager instance the person selected. Required: there is no implicit selection. */
  instanceId: string;
  /** Returns fresh authority. Called on open and on every `reopen`. */
  acquire: (signal?: AbortSignal) => Promise<BrowserManagerAuthority>;
  /** The Manager's contracts, generated at the host's build from `managerBrowserContractSource()`. */
  contracts: BrowserContractSet;
  deadlineMs?: number;
  signal?: AbortSignal;
}

export interface BrowserManagerCaller extends BrowserEndpointCaller {
  /** Submit once under the caller's persisted envelope id and follow the goal to its terminal (the
   *  stock goal follow). A goal still open at the deadline answers `deadline-exceeded` with outcome
   *  `unknown`, and is read back with `reconcileGoal`, never submitted again. Refuses before sending when the
   *  Manager serves no `goal-result`, because an accepted goal could never be read back. */
  followGoal(command: string, args: Record<string, unknown> | undefined, opts: BrowserInvokeOptions & { id: string }): Promise<EpAttributedReply>;
  /** Read an accepted goal's recorded terminal through the stock `goal-result` command. */
  reconcileGoal(goalId: string, opts?: { deadlineMs?: number; signal?: AbortSignal }): Promise<EpAttributedReply & { outcome: BrowserInvokeOutcome }>;
  /** Close this connection and open a new one through `acquire`, re-checking every pin. */
  reopen(signal?: AbortSignal): Promise<BrowserManagerCaller>;
  close(): Promise<void>;
}

const hex = (bytes: ArrayBuffer): string => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
const sha256Hex = async (text: string): Promise<string> => hex(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

/** `parseGoalResultFact` with Web Crypto: the same shape checks and the same outcome digest. */
export async function verifyGoalResultFact(raw: unknown, subject: string, ref: GoalRef): Promise<GoalResultFact> {
  const o = assertGoalResultFactShape(raw, subject, ref);
  if (DIGEST_PREFIX + await sha256Hex(canonicalJson(o.data === undefined ? null : o.data)) !== o.outcomeDigest) throw goalOutcomeDigestMismatch(subject);
  return o as unknown as GoalResultFact;
}

/** Open a caller for one explicitly selected Manager instance. */
export async function openBrowserManagerCaller(opts: BrowserManagerCallerOptions): Promise<BrowserManagerCaller> {
  opts.signal?.throwIfAborted();
  const deadlineMs = opts.deadlineMs ?? 10_000;
  const authority = await opts.acquire(opts.signal);
  // The bearer must name this space, principal, lifecycle and instance before anything is dialled.
  const bound = managerCallerBinding(authority.bearer, {
    space: opts.space, owner: opts.owner, actor: opts.actor, lifecycleUid: opts.lifecycleUid, instanceId: opts.instanceId,
  });
  const connId = userInboxConnId(opts.owner, opts.actor);
  const nc = await wsconnect({
    servers: opts.servers,
    name: connId,
    inboxPrefix: `_INBOX_${connId}`,
    authenticator: [credsAuthenticator(new TextEncoder().encode(authority.sentinelCreds)), tokenAuthenticator(authority.bearer)],
    maxReconnectAttempts: 0,
    timeout: Math.min(deadlineMs, 5_000),
  });
  try {
    opts.signal?.throwIfAborted();
    // The person's manager view is issued at the callout (SPEC 13.15): read its generation back from
    // this connection's accepted row. A missing row refuses; there is no legacy-rail retry.
    const caller = await issuedCallerOfToken(nc, opts.space, (await sha256Hex(`cotal.accepted.v1\0${connId}`)).slice(0, 32), bound.caller);
    const endpointCaller = await openBrowserEndpointCaller({
      nc, space: opts.space, endpoint: MANAGER_ENDPOINT, caller, instanceId: bound.instanceId, contracts: opts.contracts, deadlineMs,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const reconcileGoal: BrowserManagerCaller["reconcileGoal"] = (goalId, o = {}) =>
      endpointCaller.invoke("goal-result", { goalId }, { deadlineMs: o.deadlineMs ?? deadlineMs, ...(o.signal ? { signal: o.signal } : {}) });
    const handle: BrowserManagerCaller = {
      ...endpointCaller,
      async followGoal(command, args, o) {
        if (typeof o?.id !== "string" || o.id.length === 0)
          throw new EpEnvelopeError("bad-request", "followGoal needs the caller's persisted envelope id; a goal is never submitted under an id the caller cannot reconcile", undefined, "not-executed");
        const unfollowable = goalFollowRefusal(endpointCaller.service);
        if (unfollowable) return unfollowable;
        const followMs = o.deadlineMs ?? deadlineMs;
        return submitAndFollowGoalWith(verifyGoalResultFact, nc, opts.space, MANAGER_ENDPOINT, caller, followMs,
          (signal) => endpointCaller.invoke(command, args, { ...o, ...(signal ? { signal } : {}) }), {
            reconcile: async (goalId, _attributed, context) => {
              const q = await reconcileGoal(goalId, { deadlineMs: Math.min(followMs, context.deadlineMs), signal: context.signal });
              if (q.reply.ok !== true) throw new Error(q.reply.error?.message ?? "goal-result query refused");
              return q.reply.data as { goalId: string; result?: GoalResultFact } | undefined;
            },
            ...(endpointCaller.service.commands.get("goal-result")?.fallback ? {
              prepare: (signal: AbortSignal, deadline: number) => proveGoalResult(MANAGER_ENDPOINT, signal,
                (goalId) => reconcileGoal(goalId, { deadlineMs: Math.max(1, deadline - Date.now()), signal })),
            } : {}),
            ...(o.signal ? { signal: o.signal } : {}),
          });
      },
      reconcileGoal,
      async reopen(signal) {
        await handle.close();
        return openBrowserManagerCaller({ ...opts, ...(signal ? { signal } : {}) });
      },
      async close() {
        if (!nc.isClosed()) await nc.close();
      },
    };
    return handle;
  } catch (e) {
    await nc.close();
    throw e;
  }
}
