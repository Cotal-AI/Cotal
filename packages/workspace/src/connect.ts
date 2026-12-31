import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, type Stats } from "node:fs";
import { hostname, userInfo } from "node:os";
import {
  DEFAULT_SPACE,
  DEV_OWNER,
  ROOT,
  accountRevocations,
  assertLifecycleToken,
  credentialLifetime,
  credsClaims,
  credsProblem,
  inspectCredHealth,
  instancePinnedInstrumentCapabilities,
  isReachable,
  jwtFromCreds,
  managerCallerBinding,
  mintCreds,
  mintLifecycleUid,
  mintGeneration,
  mintAcceptedToken,
  newIdentity,
  oneLine,
  patternInAllow,
  withIssuerSession,
  type IssuedCaller,
  probeConnect,
  registry,
  token,
  type AuthProvider,
  type ManagerInstanceListing,
  type EpCaller,
  type MintOpts,
  type ProbeResult,
  type Profile,
  type SpaceAuth,
} from "@cotal-ai/core";
import { brokerAddressForDisplay } from "./broker-display.js";
import { checkServer, tlsIntent } from "./broker-url.js";
import { c, paintFor } from "./colors.js";
import { authDir, findCotalRoot, getSpaceAuth, hasUserAuthState, userAuthStateDir } from "./auth-paths.js";
import { agentGrants, grantMintFlags, pluginGrantRefusal } from "./agent-grants.js";
import { workspaceSecretStore } from "./secret-store-fs.js";
import { brokerUrlKey, canonicalRoot, findMesh, loadMeshes, movedProject, pruneMesh, type MeshEntry, type UserAuthInfo } from "./mesh-registry.js";
import { isWorkspaceTargetError, MeshTargetError, preparedLifecycle, recordsElsewhereError, resolveMeshTarget, resolveReadsLiveness, retainedLegacyBroker, stoppedStack, targetErrorSpace, type MeshTarget, type ResolveFlags, credsSpace } from "./mesh-target.js";
import { findPreparedSpace, projectRootProblem, projectRootProblemText } from "./prepared-spaces.js";
import { shellPath } from "./local-record-source.js";
import { codeSpan } from "./text-wrap.js";
import { PREFLIGHT_CONFIRM_TIMEOUT_MS, preflightTarget, pruneStaleMeshes } from "./preflight.js";
import { preparedRootRemedy, renderWorkspaceError, workspaceErrorParts, type WorkspaceError, type WorkspaceErrorParts } from "./render.js";
import { CommandFailure, type NativeCause, type RefusalCode } from "./output.js";
import { credentialFileExposure, localRecordAccess, protectedLocalDirectory } from "./protected-records.js";
import { controlPreparationError } from "./control/preparation-error.js";
import { stoppedLoopbackListener } from "./pid.js";
import type { MeshTargetErrorCode } from "./mesh-target.js";
import type { PreflightFailure } from "./preflight.js";

/**
 * The one way every command that touches a running mesh figures out WHICH mesh + with what creds,
 * and confirms it's actually up — shared by every command surface (@cotal-ai/cli, @cotal-ai/web)
 * so `spawn`, `send`, `console`, `web`, … all behave identically from any
 * directory. The pure resolution/probe/classify/render steps live beside this file; these wrappers
 * own the OPERATOR I/O — they colour, print the command-copy line, and exit the process. That is
 * deliberate: this is the workstation layer, not the wire library (core never prints or exits).
 * Two escape hatches take a RAW off-registry connection (no registry lookup, no stale-prune):
 * explicit `--creds`, and `--server` + an unregistered `--space` (an open remote mesh that has no
 * creds to pass).
 */

export interface ConnectFlags extends ResolveFlags {
  /** Explicit creds file — triggers a raw off-registry connection (see {@link connectOrExit}). */
  creds?: string;
}

/** What a registry-resolved connect may add to its mint. `instanceId` pins an operator instrument
 *  to one manager instance; `mint` carries a profile's own required pins (a `run-driver`'s run
 *  and attempt, a `run-operator`'s endpoint and call) straight into `mintCreds`. */
export interface ConnectOpts {
  instanceId?: string | string[];
  mint?: Pick<MintOpts, "runDriver" | "runMediator" | "runOperator" | "runAdmitter">;
  /** Stable actor for a one-shot operator sender. Does not replace an explicit credential or user bearer. */
  operatorActor?: string;
  /** A hosted run command asks for the static-auth operator actor. It is derived only once this
   *  connect has selected that instrument mint, never for an open mesh, a signed-in user, or a raw credential. */
  staticOperator?: boolean;
  /** A read must not sweep or prune the local registry as a hidden prelude. */
  readOnly?: boolean;
}

/** Raw NATS auth for an off-registry connection — a join link / --token / --user+--pass / --creds.
 *  Structurally matches what `probeConnect` accepts. */
export interface RawAuth {
  token?: string;
  user?: string;
  pass?: string;
  creds?: string;
  tls?: boolean;
}

export interface Connection {
  server: string;
  space: string;
  /** Whether this connection must REQUIRE TLS, rather than merely tolerate it.
   *
   *  NON-OPTIONAL on purpose, and it is the same reasoning as the broker's transport union. An
   *  optional flag is omitted by default, and the default here is the dangerous one: a client with
   *  no TLS requirement connects happily to a plaintext broker and sends its credentials in the
   *  clear, including to an on-path attacker who forged the unauthenticated INFO. Every site that
   *  builds a `Connection` must therefore SAY which it is, and the compiler asks.
   *
   *  Derive it from the resolved mesh record (`MeshEntry.tlsRequired`) or an explicit `cotals://`
   *  link — never re-decide it per call site. Five places each deciding "is this mesh TLS" is four
   *  chances to get it right and one to be silently wrong. */
  tls: boolean;
  creds?: string;
  /** USER-MODE connect material (mode `"user"` only): the Cotal user bearer + the deny-all
   *  sentinel creds, exactly what `EndpointOptions.bearer`/`sentinelCreds` consume. Mutually
   *  exclusive with `creds` — spread {@link endpointAuth} instead of reading either directly. */
  bearer?: string;
  sentinelCreds?: string;
  /** The user-auth registry metadata, when this is a user-mode connection. */
  userAuth?: UserAuthInfo;
  /** The mesh's trust material when resolved from the registry on an auth mesh — undefined for an
   *  open mesh or a raw off-registry connection (`--creds` or `--server`+unregistered `--space`).
   *  (web keeps it for its per-delete manager mint.) */
  auth?: SpaceAuth;
  /** The resolved mesh's recorded checkout root, for a REGISTERED mesh — undefined for a raw
   *  off-registry connection (`--creds`, or `--server`+unregistered `--space`). `spawn -f`/`down -f`
   *  use it to enforce the same-checkout invariant: local launch artifacts + the ledger live under
   *  this checkout, so deploying onto a mesh recorded by another checkout would decouple them. */
  root?: string;
  /** How the target was resolved (registry / current / flag-space / …) — undefined for raw. */
  source?: MeshTarget["source"];
  /** The registered mesh contract (`auth` / `open` / `user`). Present on a registry-resolved
   *  connection and absent on a raw off-registry connect (`--creds`, or `--server` plus an
   *  unregistered `--space`). Callers that branch on open vs static MUST read this, not the
   *  absence of `auth`: an authenticated registry entry with a missing seed is still `auth`. */
  mode?: MeshTarget["mode"];
  policy?: MeshTarget["policy"];
  /** The connection's v0.4 caller triple (SPEC §13.2), present when this connection can ride the
   *  ep rails: a minted operator INSTRUMENT (`control-caller-*` / `deployer`, static trust
   *  material - the mint pins a fresh lifecycle uid) or a USER-mode bearer (the callout mints the
   *  cli actor's rows keyed on the bearer's ledger lifecycle claim). The caller needs the same
   *  triple to build its request subjects (`askManager`'s ep path). Absent exactly for open meshes
   *  and raw off-registry creds (still ctl until 1d). */
  epCaller?: EpCaller;
}

/** The one way a command turns a {@link Connection} into endpoint auth options — spread this into
 *  `new CotalEndpoint({...})` instead of passing `creds:` directly, so a user-mode connection
 *  (bearer + sentinel) and a static/raw one (creds) ride the same call sites without each command
 *  re-learning the mode split.
 *
 *  The connect material for one resolved connection, spread straight into `CotalEndpoint` options
 *  or a standalone helper.
 *
 *  `tls` rides along with the credentials DELIBERATELY. It used to be dropped here — this function
 *  returned creds/bearer only — which meant every caller that spread `endpointAuth(conn)` got the
 *  identity and silently lost the transport requirement. That is the failure with no symptom: the
 *  connection still works against an honest TLS broker (the client upgrades on the server's INFO),
 *  so nothing looks wrong until an on-path attacker forges an INFO without `tls_required` and
 *  collects the credentials in the clear. Keeping the two together means a caller cannot take the
 *  identity without also taking the requirement that protects it. */
export function endpointAuth(conn: Connection): { creds?: string; bearer?: string; sentinelCreds?: string; tls?: boolean } {
  const tls = conn.tls ? { tls: true as const } : {};
  if (conn.bearer && conn.sentinelCreds) return { bearer: conn.bearer, sentinelCreds: conn.sentinelCreds, ...tls };
  return conn.creds !== undefined ? { creds: conn.creds, ...tls } : { ...tls };
}

/** The ledger actor a HUMAN CLI connect runs as on a user-auth space (v1: one well-known name).
 *  Grant it once per user: `cotal actor grant cli --sub <your IdP subject> --full`. */
export const CLI_USER_ACTOR = "cli";

/** The auth material for one ELEVATED user-mode connection (a "view"): bearer + sentinel for the
 *  endpoint or a standalone helper, the bearer's own principal (a bearer-SOURCE endpoint needs it
 *  pinned up front), and a fresh-mint source for standing taps (each call is a full login→exchange
 *  round, so every refresh is a fresh ledger check). */
export interface UserViewAuth {
  bearer: string;
  sentinelCreds: string;
  owner: string;
  actor: string;
  /** The bearer's ledger lifecycle claim - with (owner, actor) the v0.4 caller triple the
   *  callout-minted instrument-view rows pin (1c.2c). */
  lifecycleUid: string;
  managerInstanceId?: string;
  source: () => Promise<string>;
}

/** The auth provider and this machine's sign-in state for a user-mode {@link Connection}. */
function userAuthState(conn: Connection, what: string): { provider: AuthProvider; dir: string; store: ReturnType<typeof workspaceSecretStore>; bearer: string } {
  if (!conn.bearer || !conn.userAuth || !conn.root)
    throw new Error(`userViewAuth: not a user-mode registry connection (${what})`);
  const ua = conn.userAuth;
  let provider: AuthProvider;
  try {
    provider = registry.resolve<AuthProvider>("auth-provider", ua.provider);
  } catch {
    throw new Error(
      `space "${conn.space}" uses the "${ua.provider}" auth provider, which this build does not register - user-auth spaces need it (the official cotal binary includes @cotal-ai/auth)`,
    );
  }
  return { provider, dir: userAuthStateDir(conn.root, conn.space), store: workspaceSecretStore(conn.root), bearer: conn.bearer };
}

/** {@link userSignInAuth}'s source refused a bearer for another sign-in: the person's row was
 *  granted again, or this machine signed in as another account, while a reader held the old one.
 *  The reader cannot recover in place. */
export class SignInChangedError extends Error {}

/** Why `bearer` is not the sign-in `started` names, or undefined when it is the same owner, actor and
 *  lifecycle. A caller that must act as one sign-in throughout checks each bearer it is handed. */
export function signInChange(started: { owner: string; actor: string; lifecycleUid: string }, bearer: string): SignInChangedError | undefined {
  const now = principalFromBearer(bearer);
  if (now.owner !== started.owner || now.actor !== started.actor)
    return new SignInChangedError(`this machine is now signed in as ${now.owner}.${now.actor}, not ${started.owner}.${started.actor}; restart to act as that account`);
  if (now.lifecycleUid !== started.lifecycleUid)
    return new SignInChangedError(`your sign-in ${started.owner}.${started.actor} was granted again (lifecycle ${now.lifecycleUid}; this reader started on ${started.lifecycleUid}); restart it to read under the new grant`);
  return undefined;
}

/** The person's own sign-in as a standing reader's auth material: the plain bearer a user-mode
 *  {@link Connection} carries, and a source that runs the exchange again for each new connection, so
 *  a long-running reader holds no elevated view. A person's sign-in reads the event channels of
 *  every agent under their owner (SPEC 13.21). Call ONLY with a user-mode connection. */
export function userSignInAuth(conn: Connection): UserViewAuth {
  const { provider, dir, store, bearer } = userAuthState(conn, "the sign-in");
  const { sentinelCreds } = conn;
  if (!sentinelCreds) throw new Error("userSignInAuth: the connection carries no sentinel credential");
  const { owner, actor, lifecycleUid } = principalFromBearer(bearer);
  // A reader's history consumer is named for this lifecycle, and a re-grant retires it. A bearer
  // for another sign-in is refused, so the reader fails loud instead of reading under a name its
  // new credential does not hold.
  const source = async () => {
    const next = (await provider.userCredentials({ store, dir, space: conn.space, actor: CLI_USER_ACTOR })).bearer;
    const changed = signInChange({ owner, actor, lifecycleUid }, next);
    if (changed) throw changed;
    return next;
  };
  return { bearer, sentinelCreds, owner, actor, lifecycleUid, source };
}

/** The signed-in person's own Manager instances, as the space's auth service lists them: each Manager
 *  their owner registered and the space host's own, with the verdict an unpinned selection reads.
 *  The list spends no selection. Call ONLY with a user-mode connection. */
export async function ownManagerInstances(conn: Connection): Promise<ManagerInstanceListing[]> {
  const { provider, dir, store } = userAuthState(conn, "the manager list");
  if (!provider.listManagerInstances) throw new Error(`the "${provider.name}" auth provider cannot list a person's managers`);
  return provider.listManagerInstances({ store, dir, space: conn.space });
}

/** Mint an elevated-view bearer over an existing user-mode {@link Connection} — the user-mode
 *  path for the operator surfaces (`web`, `console`, `history clear`, `channels`, `spawn -f`).
 *  The view is authorized server-side against the fresh ledger row; a refusal THROWS the exact
 *  re-grant sentence. Call ONLY with a user-mode connection (`conn.bearer` set) — anything else
 *  is a caller bug. Long-running servers (the web delete handler) call THIS and surface the
 *  thrown sentence; CLI startup paths use {@link userViewAuthOrExit}. */
export async function userViewAuth(conn: Connection, view: string, opts: { managerInstanceId?: string; transferWriter?: { instanceId: string; hex: string } } = {}): Promise<UserViewAuth> {
  const { provider, dir, store, bearer: signIn } = userAuthState(conn, `view "${view}"`);
  if (opts.managerInstanceId !== undefined) {
    if (view !== "manager-caller") throw new Error("a manager instance selector requires the manager-caller view");
    assertLifecycleToken(opts.managerInstanceId, "managerInstanceId");
  }
  if ((view === "transfer-writer") !== (opts.transferWriter !== undefined))
    throw new Error("the transfer-writer view and the one object it uploads come together or not at all");
  const request = { store, dir, space: conn.space, actor: CLI_USER_ACTOR, view, ...opts };
  const original = view === "manager-caller" ? principalFromBearer(signIn) : undefined;
  const mint = async () => {
    const result = await provider.userCredentials(request);
    if (!original) return { ...result, principal: principalFromBearer(result.bearer) };
    request.managerInstanceId = managerCallerBinding(result.bearer, { space: conn.space, ...original, instanceId: request.managerInstanceId }).instanceId;
    return { ...result, principal: original };
  };
  const { bearer, sentinelCreds, principal: { owner, actor, lifecycleUid } } = await mint();
  const managerInstanceId = request.managerInstanceId;
  return { bearer, sentinelCreds, owner, actor, lifecycleUid, ...(managerInstanceId ? { managerInstanceId } : {}), source: () => mint().then((r) => r.bearer) };
}

/** #2312: exchange this machine's login for a `session-caller` bearer bound to ONE redeemed
 *  session. The grant rides to the identity plane, which decides whether this principal holds that
 *  session; nothing here decides it, and no seed is read or written. THROWS the provider's sentence. */
export async function userSessionAuth(
  target: { space: string; root?: string },
  sessionGrant: unknown,
): Promise<{ bearer: string; sentinelCreds: string }> {
  if (target.root === undefined) throw new Error("userSessionAuth: a user-mode session needs the registered checkout root");
  const entry = findMesh(target.space);
  const ua = entry?.root === target.root ? entry.userAuth : undefined;
  if (!ua) throw new Error(`userSessionAuth: space "${target.space}" has no registered user-auth entry at ${target.root}`);
  const provider = registry.resolve<AuthProvider>("auth-provider", ua.provider);
  const { bearer, sentinelCreds } = await provider.userCredentials({
    store: workspaceSecretStore(target.root),
    dir: userAuthStateDir(target.root, target.space),
    space: target.space,
    actor: CLI_USER_ACTOR,
    view: "session-caller",
    sessionGrant,
  });
  return { bearer, sentinelCreds };
}

/** {@link userViewAuth} with the provider's own failure classified, as {@link userConnectOrThrow}
 *  classifies the bearer's. A refused, signed-out or unanswered exchange happens before any request,
 *  so it is a {@link ConnectRefusal} under its code, not an unclassified error that a structured
 *  command must report as unknown. A missing or rejected sign-in is `permanent`. `cotal attach` mints this
 *  view again on every reconnect, an exchange that did not answer may answer the next time, and the
 *  provider reports every answered failure as refused, including a manager that is not live yet and
 *  a registry read that failed. Any other error rethrows unchanged. */
export async function userViewAuthOrThrow(conn: Connection, view: string, opts: Parameters<typeof userViewAuth>[2] = {}): Promise<UserViewAuth> {
  try {
    return await userViewAuth(conn, view, opts);
  } catch (e) {
    const code = (e as { code?: unknown } | undefined)?.code;
    const needsSignIn = code === "signed-out" || code === "session-rejected";
    if (!needsSignIn && code !== "refused" && code !== "unavailable" && code !== "rate-limited") throw e;
    throw credentialRefusal(e, needsSignIn ? "permanent" : "transient", conn.space);
  }
}

/** {@link userViewAuth}, workstation-flavoured: colour the thrown sentence and exit. */
export async function userViewAuthOrExit(conn: Connection, view: string): Promise<UserViewAuth> {
  try {
    return await userViewAuth(conn, view);
  } catch (e) {
    console.error(paintFor(process.stderr, () => c.red(`✗ ${e instanceof Error ? e.message : String(e)}`)));
    process.exit(1);
  }
}

/** A minted bearer's payload as the client reads it, before any field is checked. */
type BearerClaims = { sub?: unknown; act?: { actor?: unknown; lifecycleUid?: unknown } };

/** The (owner, actor, lifecycleUid) principal a minted bearer is bound to — read from the JWT
 *  payload WITHOUT verification (client side; the broker verifies). A bearer-source endpoint
 *  requires the principal pinned at construction, and the caller triple (1c.2c: the v0.4 ep-rail
 *  subjects the callout-minted rows pin) needs the ledger lifecycle claim too — the bearer is the
 *  one authoritative place all three live. */
export function principalFromBearer(bearer: string): { owner: string; actor: string; lifecycleUid: string } {
  try {
    const mid = bearer.split(".")[1];
    if (!mid) throw new Error("not a compact JWS");
    const payload = JSON.parse(Buffer.from(mid, "base64url").toString("utf8")) as BearerClaims;
    if (typeof payload.sub !== "string" || !payload.sub || typeof payload.act?.actor !== "string" || !payload.act.actor)
      throw new Error("missing sub/act.actor");
    if (typeof payload.act.lifecycleUid !== "string" || !payload.act.lifecycleUid)
      throw new Error("missing act.lifecycleUid (lifecycle-bound bearers are the v0.4 hard cut)");
    return { owner: payload.sub, actor: payload.act.actor, lifecycleUid: payload.act.lifecycleUid };
  } catch (e) {
    throw new Error(`could not read the principal from the minted bearer (${e instanceof Error ? e.message : String(e)}) - the auth service's build may be stale; restart it with \`cotal up\``);
  }
}

/** Fail-closed guard for the flip: explicit raw creds are still useful for true off-registry/static
 *  meshes, but not for a user-auth mesh this machine KNOWS about. Otherwise an old static
 *  `local.<nkey>` creds file can bypass the user-mode branch and publish/join through raw `--creds`.
 *  Registry match covers cross-directory use; the on-disk marker covers a lost/stale registry. */
export function refuseStaticCredsForKnownUserAuth(space: string, server: string | undefined, what: string): void {
  const recorded = findMesh(space);
  const knownRecordedUser = recorded?.mode === "user" && (server === undefined || recorded.server === server);
  const root = findCotalRoot();
  try {
    if (!hasUserAuthState(root, space) && !knownRecordedUser) return;
  } catch (error) {
    const native = error as NodeJS.ErrnoException | undefined;
    const code = native?.code;
    if (native?.syscall !== "lstat" || (code !== "EACCES" && code !== "EPERM")) throw error;
    throw new ConnectRefusal(
      `✗ cannot check the local authentication mode for space "${space}" (${code})`,
      "  Check that this account can read the project's authentication settings and traverse their parent folders.",
      { code: "PERMISSION_DENIED", cause: error, native: { code }, target: { space, root } },
    );
  }
  throw new ConnectRefusal(
    `✗ ${what} tried to authenticate with a static creds file, but space "${space}" is a per-user-auth mesh - old --creds files are refused here so they can't bypass user accounts.`,
    `  Sign in with \`cotal login\` and use the user-mode path instead (for agents: \`cotal spawn\`).`,
    { code: "AUTH_REQUIRED" },
  );
}

/** {@link refuseStaticCredsForKnownUserAuth} with the exiting disposition, for the callers that are
 *  one command deep and want the refusal to end it. */
export function refuseStaticCredsForKnownUserAuthOrExit(space: string, server: string | undefined, what: string): void {
  try {
    refuseStaticCredsForKnownUserAuth(space, server, what);
  } catch (e) {
    exitOnRefusal(e);
  }
}

/**
 * A refusal from the connect path, carrying the exact sentence the operator would have been shown.
 *
 * Every step below has one answer for "this cannot be connected", and until now that answer was
 * always `print it and end the process`. That is right for a person who just typed a command and
 * wrong for anything that has to KEEP GOING: `cotal attach` re-establishing a session after the
 * link died has to treat an unreachable broker as the transient it is, and it cannot do that
 * through a function that exits. So the decision (what happened, and what to say about it) is
 * separated from the disposition (print and exit, or throw), and `connectOrExit` is now a thin
 * wrapper that supplies the exiting disposition. The two forms cannot drift in what they say
 * because there is only one place the sentence is written.
 *
 * `kind` says whether asking again can help. `transient` is a broker that did not answer in time or
 * could not be reached, a user-auth service that did not answer, or a view exchange that failed for
 * any reason but a sign-out (see {@link userViewAuthOrThrow}): a caller that keeps going retries it.
 * Every other refusal is `permanent` (missing seed, refused credentials, a user-auth mesh offered
 * static creds), and a caller that keeps going must stop and say the sentence rather than retry it.
 */
export type ConnectRefusalKind = "transient" | "permanent";

const REFUSAL_BRAND = Symbol.for("cotal.ConnectRefusal");

export class ConnectRefusal extends Error {
  /** A brand that survives two copies of this module, where `instanceof` would not. */
  readonly [REFUSAL_BRAND] = true;
  readonly kind: ConnectRefusalKind;
  /** The stable code a structured command reports this refusal under (`AUTH_REQUIRED`,
   *  `TARGET_UNAVAILABLE`, ...). Every refusal names one, so none reaches a script unclassified. */
  readonly code: RefusalCode;
  /** The sentence as its message and remedy, when it was written in two parts. */
  readonly parts: WorkspaceErrorParts | undefined;
  /** What the refusal is about, such as the file it names, for a structured command's `target`. */
  readonly target: Record<string, unknown> | undefined;
  /** The transport's own words and detail, for a structured command's `error.cause`. */
  readonly native: NativeCause | undefined;
  constructor(readonly rendered: string, readonly hint: string | undefined, options: { cause?: unknown; kind?: ConnectRefusalKind; code: RefusalCode; parts?: WorkspaceErrorParts; target?: Record<string, unknown>; native?: NativeCause }) {
    super(rendered, options);
    this.name = "ConnectRefusal";
    this.kind = options.kind ?? "permanent";
    this.code = options.code;
    this.parts = options.parts;
    this.target = options.target;
    this.native = options.native;
  }

  /** This refusal as a command's classified failure under its code: the message, and the remedy
   *  apart from it. */
  failure(renderRemedy?: (remedy: string) => string): CommandFailure {
    const remedy = this.parts?.remedy === undefined ? this.hint?.trim() : renderRemedy?.(this.parts.remedy) ?? this.parts.remedy;
    return new CommandFailure("refused", this.code, this.parts?.message ?? this.rendered.replace(/^✗ /, ""), { ...(remedy ? { remedy } : {}), ...(this.target ? { target: this.target } : {}), ...(this.native ? { native: this.native } : {}) });
  }
}

/** A refusal over a workspace failure: the one-line sentence for a terminal, its parts for a
 *  structured command. */
function workspaceRefusal(e: WorkspaceError, options: { cause?: unknown; kind?: ConnectRefusalKind; code: RefusalCode; native?: NativeCause }): ConnectRefusal {
  // A folder whose records name no space is probed under the default space, and its refusal names
  // the folder, so its target names only the folder too.
  const target = e.kind === "target" ? spaceRootTarget({ root: e.error.details.root, space: targetErrorSpace(e.error.details) })
    : e.kind === "preflight" ? spaceRootTarget(e.failure === "unreachable" && e.target.namesNoSpace ? { root: e.target.root } : e.target) : undefined;
  return new ConnectRefusal(renderWorkspaceError(e), undefined, { ...options, parts: workspaceErrorParts(e), ...(target ? { target } : {}) });
}

/** The space and root a failure names, as a structured refusal's `target`, or undefined when it
 *  names neither. A script reads which space refused from it rather than from the message. */
export function spaceRootTarget(at: { space?: string; root?: string }): { space?: string; root?: string } | undefined {
  const target = { ...(at.space === undefined ? {} : { space: at.space }), ...(at.root === undefined ? {} : { root: at.root }) };
  return Object.keys(target).length ? target : undefined;
}

export function isConnectRefusal(e: unknown): e is ConnectRefusal {
  return typeof e === "object" && e !== null && (e as { [REFUSAL_BRAND]?: unknown })[REFUSAL_BRAND] === true;
}

/** The stable code for a mesh target that cannot be resolved. */
export function targetErrorCode(code: MeshTargetErrorCode): RefusalCode {
  switch (code) {
    case "no-meshes":
    case "unknown-space":
    case "server-host-mismatch":
    case "user-auth-unrecorded":
      return "TARGET_NOT_FOUND";
    case "not-started":
      return "TARGET_UNAVAILABLE";
    case "ambiguous-target":
      return "TARGET_AMBIGUOUS";
    case "default-occupied":
      return "CONFLICT";
    case "stale-auth-root":
    case "unreadable-auth":
      return "DEPENDENCY_UNAVAILABLE";
  }
}

/** The stable code for a preflight that did not connect: an outage, a credential the broker needs
 *  or a fresh one, or a credential it refused. */
export function preflightCode(failure: PreflightFailure): RefusalCode {
  switch (failure) {
    case "unreachable":
    case "slow-link":
    case "broker-stopped":
    case "non-nats-listener":
    case "auth-unsupported":
    case "jetstream-unsupported":
      return "TARGET_UNAVAILABLE";
    case "registry-open-now-auth":
    case "open-wants-auth":
    case "stale-auth":
      return "AUTH_REQUIRED";
    case "registry-creds-rejected":
    case "creds-rejected":
      return "PERMISSION_DENIED";
    case "tls-trust":
    case "tls-unsupported":
      return "DEPENDENCY_UNAVAILABLE";
    case "address-held":
      return "CONFLICT";
  }
}

/** Why a user-auth provider could not issue credentials: no sign-in (`signed-out`), a cached
 *  sign-in rejected by the IdP (`session-rejected`), no service answer (`unavailable`), an actor
 *  denial (`refused`), or a rate limit (`rate-limited`). A provider sets this as the thrown
 *  error's `code`; anything else is unclassified. */
export type CredentialFailure = "signed-out" | "session-rejected" | "unavailable" | "refused" | "rate-limited";

/** The wait a `rate-limited` failure asks for, and which bucket ran out: the one actor's or its
 *  owner's, across all of that owner's actors. */
export interface RateLimit {
  readonly retryAfterSeconds: number;
  readonly limit: "actor" | "owner";
}

/** An error a user-auth provider throws, carrying its {@link CredentialFailure} and, when the
 *  provider can name the next step apart from the reason, its remedy. A `rate-limited` failure also
 *  carries its {@link RateLimit}, with `retryAfterSeconds` on the error itself, which a caller that
 *  exchanges again waits out first. */
export function credentialFailure(code: CredentialFailure, message: string, remedy?: string, rateLimit?: RateLimit): Error {
  return Object.assign(new Error(message), { code }, remedy === undefined ? {} : { remedy }, rateLimit === undefined ? {} : { retryAfterSeconds: rateLimit.retryAfterSeconds, rateLimit });
}

/** A provider failure as a refusal: its message, and its remedy apart when it named one. A rate
 *  limit keeps its seconds and bucket in the native detail, so a structured caller knows when to try
 *  again and whether its other actors can. */
function credentialRefusal(e: unknown, kind: ConnectRefusalKind, space: string): ConnectRefusal {
  const message = e instanceof Error ? e.message : String(e);
  const remedy = (e as { remedy?: unknown } | undefined)?.remedy;
  const rateLimit = (e as { rateLimit?: RateLimit } | undefined)?.rateLimit;
  const native = rateLimit !== undefined ? { native: { code: "RATE_LIMITED", detail: { ...rateLimit } } } : {};
  const options = { cause: e, kind, code: credentialCode(e), target: { space }, ...native };
  return typeof remedy === "string"
    ? new ConnectRefusal(`✗ ${message} - ${remedy}`, undefined, { ...options, parts: { message, remedy } })
    : new ConnectRefusal(`✗ ${message}`, undefined, options);
}

/** The provider's own sentence when it answered and refused this actor, such as the scope an elevated
 *  view needs and the whole-row re-grant that adds it, shown on one line. Undefined for any other
 *  error. */
export function credentialRefusalMessage(e: unknown): string | undefined {
  return e instanceof Error && (e as { code?: unknown }).code === "refused" ? oneLine(e.message) : undefined;
}

function credentialCode(e: unknown): RefusalCode {
  const code = (e as { code?: unknown } | undefined)?.code;
  if (code === "signed-out" || code === "session-rejected") return "AUTH_REQUIRED";
  if (code === "refused") return "PERMISSION_DENIED";
  // A rate limit, or a provider that cannot issue credentials for a reason it does not name, is a
  // dependency the command could not use; it is not reported as a sign-in the operator could fix.
  return "DEPENDENCY_UNAVAILABLE";
}

/** The exiting disposition, in ONE place: print what the refusal already decided to say, and end
 *  the command. Anything that is not a {@link ConnectRefusal} is a real fault and rethrows. */
function exitOnRefusal(e: unknown): never {
  if (!(e instanceof ConnectRefusal)) throw e;
  paintFor(process.stderr, () => {
    console.error(c.red(e.rendered));
    if (e.hint) console.error(c.dim(e.hint));
  });
  process.exit(1);
}

/**
 * Mint one control-caller instrument for a target the caller already resolved. It is an ISSUANCE
 * (SPEC 13.15): its rails carry a fresh generation, and its ceiling is recorded before the material
 * exists. It depends on no lifecycle gate, so its evidence carries the credential's own five-minute
 * expiry as its liveness, and that expiry is the generation's horizon. Nothing here reads the registry or the `use` selection, so a caller that
 * pinned its target keeps minting against that target after either one changes.
 *
 * `instanceId` pins THIS one-shot instrument to that manager instance, so it is issued the exact
 * `ep.inst.<endpoint>.<iid>.<command>` rows. Without it the instrument holds only class-rail rows,
 * every instance-addressed request is refused at the broker, and the client renders that refusal
 * as a describe timeout, so `--on` reads as an unresponsive manager rather than an unminted grant.
 * The capability SHAPE is core's to define; this site only decides that a pin was asked for.
 */
export async function mintControlInstrument(
  target: Pick<MeshTarget, "server" | "space" | "tlsRequired"> & { readonly auth: SpaceAuth },
  tier: "privileged" | "admin",
  instanceId?: string | string[],
  actor?: string,
): Promise<{ creds: string; epCaller: IssuedCaller }> {
  const identity = newIdentity();
  const uid = mintLifecycleUid();
  const principalActor = actor ?? identity.id;
  const profile = tier === "admin" ? "control-caller-admin" : "control-caller-privileged";
  // The instrument's expiry is its generation's horizon, so it is fixed before either exists.
  const expiresAt = Math.floor(Date.now() / 1000) + credentialLifetime(profile).defaultTtlSeconds!;
  const issued = { generation: mintGeneration(expiresAt), acceptedToken: mintAcceptedToken() };
  const pinned = instanceId !== undefined ? instancePinnedInstrumentCapabilities(tier, instanceId) : undefined;
  const creds = await withIssuerSession({ servers: target.server, space: target.space, auth: target.auth, tls: target.tlsRequired }, (s) =>
    mintCreds(target.auth, identity, profile, {
      ...(actor !== undefined ? { principal: { owner: DEV_OWNER, actor } } : {}),
      lifecycleUid: uid,
      expiresAt,
      ...(pinned ? { endpointCapabilities: pinned } : {}),
      issued,
      issuance: { mode: "issue", store: s.store, accepted: s.accepted, sources: [] },
    }),
  );
  return { creds, epCaller: { owner: DEV_OWNER, actor: principalActor, uid, generation: issued.generation } as IssuedCaller };
}

/** The actor a static-auth operator's hosted run commands share. It is derived from the OS login
 *  and host, and it fits the 64-character caller-token bound. The connection key and lifecycle stay
 *  fresh for each command. An empty OS login or host throws, because there is then no actor to record. */
export function staticOperatorActor(): string {
  const login = userInfo().username.trim();
  const host = hostname().trim();
  if (!login || !host)
    throw new Error("the operator actor cannot be derived: the OS login or host is empty");
  const actor = `cli_${createHash("sha256").update(`${login}@${host}`).digest("hex").slice(0, 60)}`;
  if (!/^[A-Za-z0-9_]{1,64}$/.test(actor))
    throw new Error("the operator actor is not a caller token");
  return actor;
}

function credsBrokerEntry(server: string): MeshEntry | undefined {
  const key = brokerUrlKey(server);
  const matches = loadMeshes().filter((entry) => brokerUrlKey(entry.server) === key);
  return matches.length === 1 ? matches[0] : undefined;
}

/** The space {@link connectOrThrow} connects `flags` to, read from local records only, with no probe
 *  and no dial. Undefined when those records name no single space, which connecting then reports. A
 *  command reads it before it connects, so a refusal of its own input still names the mesh. */
export function connectSpace(flags: ConnectFlags): string | undefined {
  if (flags.creds) {
    try {
      return flags.space ?? (flags.server === undefined ? credsSpace(process.cwd()) : credsBrokerEntry(flags.server))?.space ?? DEFAULT_SPACE;
    } catch { return undefined; }
  }
  if (flags.server && flags.space && !findMesh(flags.space)) return flags.space;
  try { return resolveMeshTarget(process.cwd(), { server: flags.server, space: flags.space, offline: flags.offline, openInventory: flags.openInventory, readOnly: true }).space; }
  catch { return undefined; }
}

/**
 * Resolve where a mesh-touching command connects + with what creds, THROWING {@link ConnectRefusal}
 * on every refusal instead of ending the process. {@link connectOrExit} is this plus the printing
 * and the exit; a caller that must survive a refusal (a reconnect loop) calls this one.
 *  • Explicit `--creds` → a RAW connection to `--server`, or to the address its space is registered
 *    at. Without `--space`, use the broker's unique registration when `--server` is given,
 *    or the selected space or this folder's ({@link credsSpace}) otherwise. The fallback is the default.
 *    Except when the target is a known per-user-auth mesh. Those refuse static creds fail-closed
 *    because old local creds remain broker-valid but are the wrong identity plane after the flip.
 *  • Otherwise → resolve the running mesh from the registry (works from any dir), mint `role` creds
 *    on an auth mesh, and preflight with the registry's stale-prune unless readOnly is requested.
 */
export async function connectOrThrow(flags: ConnectFlags, role: Profile, opts: ConnectOpts = {}): Promise<Connection> {
  if (flags.creds) {
    let resolved: { space: string; selected: boolean } | undefined;
    let brokerEntry: ReturnType<typeof credsBrokerEntry>;
    if (flags.space === undefined) {
      try {
        if (flags.server === undefined) resolved = credsSpace(process.cwd());
        else brokerEntry = credsBrokerEntry(flags.server);
      } catch (e) {
        if (isWorkspaceTargetError(e)) throw workspaceRefusal({ kind: "target", error: e }, { cause: e, code: targetErrorCode(e.code) });
        throw e;
      }
    }
    const space = flags.space ?? brokerEntry?.space ?? resolved?.space ?? DEFAULT_SPACE;
    // Offer to mint for a space the caller named, selected or is in, not one inferred from the broker.
    const named = flags.space !== undefined || resolved !== undefined;
    // Run the flip guard with the RAW `--server` (may be undefined). The guard treats "no --server"
    // as "any recorded server for this space", so a user mesh on a NON-default port is still
    // recognized when the caller omits --server. Defaulting the server BEFORE the guard would make
    // its `recorded.server === server` match miss every non-4222 user mesh, letting a static --creds
    // slip past the flip.
    refuseStaticCredsForKnownUserAuth(space, brokerEntry?.server ?? flags.server, "--creds");
    // The credential goes only to a broker the caller paired it with: `--server`, or the address the
    // space is registered at. The default address is never assumed for it.
    const recorded = flags.server === undefined ? findMesh(space) : brokerEntry;
    const server = flags.server ?? recorded?.server;
    if (server === undefined)
      throw new ConnectRefusal(
        `✗ --creds needs --server <url> or a registered --space: ${resolved ? (resolved.selected ? "the selected space" : "this folder's space") : flags.space === undefined ? "the default space" : "space"} "${space}" is not registered here, so nothing was dialed`,
        "  pass the broker this credential belongs to with --server <url>",
        { code: "TARGET_NOT_FOUND", ...(named ? { target: { space } } : {}) },
      );
    const creds = readCredsFile(flags.creds);
    // Keep recorded TLS policy, or require the transport the explicit URL names.
    const tls = tlsIntent(server, recorded?.tlsRequired === true);
    await reachableOrThrow(server, { creds, ...(tls ? { tls } : {}) }, {
      space, path: flags.creds, named, addressFlags: flags.server !== undefined ? "--server" : undefined,
    });
    return { server, space, tls, creds };
  }
  // A raw OPEN remote mesh: explicit `--server` + a `--space` that isn't locally registered. Naming
  // both is as deliberate as `--creds`, but an open broker has no creds to pass — connect bare,
  // off-registry (no registry lookup, no prune). A registered `--space` still goes through the
  // resolver below (which honors `--server` as an override); `--server` alone resolves there too.
  if (flags.server && flags.space && !findMesh(flags.space)) {
    // Fail-closed marker, same posture as the resolver's: this machine may hold USER-AUTH state
    // for that very space even when the registry lost (or never had) the entry — treating it as an
    // open broker would credless-connect into a callout denial whose copy sends the operator
    // port-hunting. Name the real state and the recovery instead.
    const root = findCotalRoot();
    if (hasUserAuthState(root, flags.space)) {
      const retained = retainedLegacyBroker(root);
      const restart = codeSpan(`cotal up --user-auth --space ${shellPath(flags.space)}${retained && !retained.open ? ` --server ${shellPath(retained.server)}` : ""}`);
      throw new ConnectRefusal(
        `✗ space "${flags.space}" has user auth enabled on disk but no usable registry entry - re-record it with ${restart} from its project folder, then sign in (\`cotal login\`)`,
        undefined,
        { code: "TARGET_NOT_FOUND" },
      );
    }
    const tls = tlsIntent(flags.server, false);
    const failed = await probeRefusal(flags.server, { tls });
    if (failed) {
      const { reason, refusal: error } = failed;
      if (reason !== "unreachable" && reason !== "timeout") throw error;
      const prepared = findPreparedSpace(flags.space);
      const target = { space: flags.space, ...(prepared ? { root: prepared.root } : {}) };
      if (reason === "timeout") throw new ConnectRefusal(error.rendered, error.hint, { cause: error, kind: error.kind, code: error.code, parts: error.parts, target });
      // Only a failed dial can justify advice to start the prepared space.
      const at = checkServer(flags.server, "--server").ok && !flags.server.includes(",") ? new URL(flags.server) : undefined;
      const rootProblem = prepared ? projectRootProblem(prepared.root) : undefined;
      if (prepared && at && rootProblem === undefined) {
        const stopped = stoppedStack(prepared.root, flags.space, flags.server);
        if (stopped) {
          const target = new MeshTargetError("not-started", `"${flags.space}" is stopped; its last operation, ${stopped.operation}, ${stopped.outcome}`, { space: flags.space, root: prepared.root, stopped }, { cause: error });
          throw workspaceRefusal({ kind: "target", error: target }, { cause: target, kind: error.kind, code: error.code });
        }
      }
      const local = prepared && at?.protocol === "nats:" && at.hostname === "127.0.0.1" && at.port && at.port !== "0";
      const addressRemedy = "check that address and that a broker runs there";
      const remedy = !local || rootProblem === "missing" ? addressRemedy
        : rootProblem !== undefined ? `${addressRemedy}. The recorded project path ${prepared.root} ${projectRootProblemText(rootProblem)}. ${preparedRootRemedy(flags.space, rootProblem)}`
        : preparedLifecycle(prepared.root, flags.space).state === "prepared"
          ? `if you meant to start the prepared space here, run ${codeSpan(`cotal up --root ${shellPath(prepared.root)} --space ${shellPath(flags.space)} --server ${shellPath(flags.server)}`)}. Otherwise, ${addressRemedy}`
          : addressRemedy;
      const message = error.failure().message;
      throw new ConnectRefusal(`✗ ${message} - ${remedy}`, undefined, {
        cause: error, kind: error.kind, code: error.code, parts: { message, remedy },
        target,
      });
    }
    return { server: flags.server, space: flags.space, tls };
  }
  const target = await resolveTargetOrThrow({ server: flags.server, space: flags.space, offline: flags.offline, openInventory: flags.openInventory, readOnly: opts.readOnly });
  return connectTargetOrThrow(target, role, opts);
}

/**
 * Connect to a mesh the caller already resolved, as {@link connectOrThrow} does once it has
 * resolved one: the logged-in user bearer on a user-auth mesh, a minted `role` credential on a
 * static-auth mesh and none on an open one, then a preflight with the registry's stale-prune unless
 * readOnly is requested. It never resolves a target, so a caller that pinned one connects to it.
 */
export async function connectTargetOrThrow(target: MeshTarget, role: Profile, opts: ConnectOpts = {}): Promise<Connection> {
  // USER MODE is a HARD branch: it never mints from on-disk trust material (static creds DO work
  // on a user-auth broker — minting here would silently connect the operator on the wrong identity
  // plane) and never connects credlessly. Everything it needs comes from the login cache + the
  // provider's space-scoped state; every failure is one sentence with the exact operator action.
  //
  // The logged-in user bearer is the control surface; ledger scope is the grant. Operator
  // INSTRUMENTS (`control-caller-*`) are static-mesh only — they carry rows the user bearer does
  // not (the freeze STREAM.INFO read). Requesting one here used to fall through to the user bearer
  // silently, so a caller believed it held instrument grants it did not. Refuse loud.
  // `deployer` is NOT in that set: user-mode deploy connects as the bearer then elevates via
  // `userViewAuth("deployer")`, which is a real exchange, not a silent substitute.
  //
  // Role is ignored for MINTING on this path (there is no instrument mint). The caller triple
  // still lands: `userConnectOrThrow` sets `epCaller` from the bearer's principal, so ep request
  // subjects can be built. "Never consults role" means never mints by role — not "no triple".
  if (target.mode === "user") {
    if (role === "control-caller-privileged" || role === "control-caller-admin")
      throw new ConnectRefusal(
        `✗ cannot mint the "${role}" instrument on a user-mode mesh - the logged-in user bearer is the control surface (ledger scope is the grant). Operator instruments are static-mesh only.`,
        undefined,
        { code: "UNSUPPORTED" },
      );
    // A workflow run's own profiles are minted by the space signer, which a client of a user-auth
    // mesh does not hold; the bearer carries none of their rows. The hosted path refuses too (the
    // manager names why), so the sentence does not steer at it.
    if (role === "run-driver" || role === "run-mediator" || role === "run-operator")
      throw new ConnectRefusal(
        `✗ cannot mint the "${role}" credential on a user-mode mesh - a run's driver rides a credential only the space signer mints (SPEC 14.6), and a user-auth mesh hosts no runs yet either. Run programs on a static-auth mesh.`,
        undefined,
        { code: "UNSUPPORTED" },
      );
    return userConnectOrThrow(target);
  }
  // An operator INSTRUMENT mint pins a fresh lifecycle uid: its ep-rail caller rows are
  // lifecycle-keyed (SPEC §13.1/§13.2 — the reply rail names one incarnation), and the caller
  // needs the triple back to build its request subjects. Every other profile mints as before.
  const instrument = role === "control-caller-privileged" || role === "control-caller-admin" || role === "deployer";
  let creds: string | undefined;
  let epCaller: EpCaller | undefined;
  if (target.auth) {
    if (role === "deployer") {
      // The deployer is NOT an issuance. It is the one instrument the profile table leaves
      // unbounded (a deploy spans planning, launches and their readiness waits), and an issuance
      // bound to no lifecycle gate must carry an expiry as its liveness (SPEC 13.15), so the mint
      // would refuse it. Nothing it does needs the versioned rail: only `run-start` requires the
      // binding, and a deploy starts no run. It rides the legacy rail under its own uid.
      const identity = newIdentity();
      const uid = mintLifecycleUid();
      creds = await mintCreds(target.auth, identity, role, { lifecycleUid: uid });
      epCaller = { owner: DEV_OWNER, actor: identity.id, uid };
    } else if (instrument) {
      // `--on <instanceId>` reaches the mint as `opts.instanceId`. Only the two control-caller
      // tiers take it: `deployer` mints through a different arm that does not consume endpoint
      // capabilities, so pinning it would silently do nothing.
      // The issuer dial waits out its own budget on a stopped broker, so the preflight names it first.
      if (stoppedLoopbackListener(target.server) !== undefined) await preflightOrThrow(target, undefined, opts.readOnly === true);
      try {
        // The OS login is read here, after this connect has selected the static instrument mint.
        const operatorActor = opts.staticOperator === true ? staticOperatorActor() : opts.operatorActor;
        ({ creds, epCaller } = await mintControlInstrument({ server: target.server, space: target.space, tlsRequired: target.tlsRequired, auth: target.auth },
          role === "control-caller-admin" ? "admin" : "privileged", opts.instanceId, operatorActor));
      } catch (e) {
        // The issuer dial is now the first thing on this path to touch the broker. A mesh that
        // is not there must still be reported in the preflight's classified words (and prune the
        // stale entry as before), not as the raw transport error the dial throws. Anything the
        // preflight does not explain is the issuer's own fault and surfaces as such.
        await preflightOrThrow(target, undefined, opts.readOnly === true);
        throw controlPreparationError(e, target);
      }
    } else {
      // Keep each connection's nkey and lifetime fresh. Only its signed sender principal is stable.
      const sender = role === "operator" && opts.operatorActor !== undefined
        ? { principal: { owner: DEV_OWNER, actor: opts.operatorActor } }
        : {};
      creds = await mintCreds(target.auth, newIdentity(), role, { ...opts.mint, ...sender });
    }
  }
  // A registered AUTH mesh with no seed is still authenticated. A credless probe would
  // classify it as "open now wants auth" and prune or attach as open. Refuse here,
  // naming the recorded mode.
  if (target.mode === "auth" && !target.auth) {
    // A project folder moved after its stack started there keeps its seed under the new path.
    const moved = movedProject(target.space, target.root);
    if (moved) throw new ConnectRefusal(`✗ ${moved.message} - ${moved.remedy}`, undefined, { code: "CONFLICT", parts: { message: moved.message, remedy: moved.remedy }, target: moved.target });
    // A folder renamed after a stack the retained launcher started ran there holds its records with
    // no stack journal. Run from it, the refusal is the one the command gives there with no --space (#7315).
    const elsewhere = recordsElsewhereError(findCotalRoot());
    if (elsewhere?.details.stackSpace === target.space && elsewhere.details.recordedRoot !== undefined && canonicalRoot(elsewhere.details.recordedRoot) === canonicalRoot(target.root))
      throw workspaceRefusal({ kind: "target", error: elsewhere }, { cause: elsewhere, code: targetErrorCode(elsewhere.code) });
    // The folder is gone, deleted or moved somewhere this command cannot see, so no seed is missing (#7318).
    if (!existsSync(target.root)) {
      const parts = { message: `mesh "${target.space}" is registered for ${target.root}, which no longer exists`, remedy: `if that folder was moved or renamed, move it back to ${target.root} and run the command again; otherwise forget the space with \`cotal space forget ${target.space}\`` };
      throw new ConnectRefusal(`✗ ${parts.message} - ${parts.remedy}`, undefined, { code: "TARGET_UNAVAILABLE", parts, target: { space: target.space, root: target.root } });
    }
    const parts = {
      message: `mesh "${target.space}" is a static-auth mesh but the seed under ${target.root} is missing. This mesh is not open.`,
      remedy: `restore the missing trust material for this space from its matching backup under ${shellPath(authDir(target.root))}, then retry`,
    };
    throw new ConnectRefusal(`✗ ${parts.message}`, `  ${parts.remedy}`, { code: "DEPENDENCY_UNAVAILABLE", parts, target: { space: target.space, root: target.root } });
  }
  await preflightOrThrow(target, creds, opts.readOnly === true);
  // THE REGISTRY-RESOLVED PATH, and the one that must inherit the recorded decision: if the mesh
  // record says this broker is TLS-required, the connection REQUIRES it. This is the site whose
  // omission had no symptom - it connects either way against an honest broker.
  return {
    server: target.server, space: target.space, tls: target.tlsRequired, creds, auth: target.auth, root: target.root, source: target.source,
    mode: target.mode,
    ...(target.policy ? { policy: target.policy } : {}),
    ...(epCaller ? { epCaller } : {}),
  };
}

/**
 * Connect as the logged-in user on a user-auth mesh. **No profile/role argument** — there is no
 * instrument mint on this path; ledger scope is the grant and `epCaller` comes from the bearer
 * principal. Prefer this over `connectOrExit(..., someRole)` whenever the caller already knows
 * (or has just learned) the mesh is user-mode: a dummy role is a value that is meaningless today
 * and wrong the day this path starts consulting it.
 *
 * If this function is ever changed to accept or consult a {@link Profile}, every caller is wrong.
 *
 * A caller that must record a refusal before it fails, such as `up`'s same-principal resume, which
 * degrades its maintenance journal with the reason, calls {@link connectUserControlOrThrow}. This
 * form only supplies the exiting disposition.
 */
export async function connectUserControlOrExit(flags: ConnectFlags): Promise<Connection> {
  try {
    return await connectUserControlOrThrow(flags);
  } catch (e) {
    exitOnRefusal(e);
  }
}

/** {@link connectUserControlOrExit} for a caller that must record a refusal before it fails.
 *  Both refusals are decided here, so the exiting form cannot say something else. */
export async function connectUserControlOrThrow(flags: ConnectFlags): Promise<Connection> {
  if (flags.creds)
    throw new ConnectRefusal(
      "✗ the user-mode control path does not take --creds (that is the static/raw instrument path via connectOrExit)",
      undefined,
      { code: "UNSUPPORTED" },
    );
  const target = await resolveTargetOrThrow(flags);
  if (target.mode !== "user")
    throw new ConnectRefusal(
      `✗ the user-mode control path requires a user-auth mesh (resolved mode is "${target.mode}") - use connectOrExit with an instrument profile on static/open meshes`,
      undefined,
      { code: "UNSUPPORTED" },
    );
  return userConnectOrThrow(target);
}

/** The user-mode connect: resolve the space's auth provider from the registry (composition-root
 *  supplied — never imported here), exchange this machine's login session for a bearer, and hand
 *  back bearer + sentinel. The provider owns the failure copy for its own steps (not logged in,
 *  service down, actor ungranted) — each is already an exact recovery sentence; this wrapper
 *  throws it as a {@link ConnectRefusal}, so each caller keeps its own disposition.
 *
 *  A service that did not answer is a `transient` refusal, as an unreachable broker is: `cotal
 *  attach` exchanges the base bearer again on every reconnect, and the service may answer the next
 *  time. Every other failure is `permanent`.
 *
 *  Takes a resolved target only — never a Profile. Callers that know the mesh is user-mode must
 *  enter via {@link connectUserControlOrExit} (no role) or the user branch of {@link connectOrExit}
 *  (which refuses control-caller-* instruments). If a Profile is ever threaded into this function,
 *  the call sites that invented dummy roles are the defect. */
async function userConnectOrThrow(target: MeshTarget): Promise<Connection> {
  try {
    return await userConnect(target);
  } catch (e) {
    const code = (e as { code?: unknown } | undefined)?.code;
    const kind = code === "unavailable" || code === "rate-limited" ? "transient" : "permanent";
    throw credentialRefusal(e, kind, target.space);
  }
}

async function userConnect(target: MeshTarget): Promise<Connection> {
  const ua = target.userAuth!; // mode "user" guarantees it (targetFromEntry throws otherwise)
  let provider: AuthProvider;
  try {
    provider = registry.resolve<AuthProvider>("auth-provider", ua.provider);
  } catch {
    throw new Error(
      `space "${target.space}" uses the "${ua.provider}" auth provider, which this build does not register - user-auth spaces need it (the official cotal binary includes @cotal-ai/auth)`,
    );
  }
  const { bearer, sentinelCreds } = await provider.userCredentials({
    store: workspaceSecretStore(target.root),
    dir: userAuthStateDir(target.root, target.space),
    space: target.space,
    actor: CLI_USER_ACTOR,
  });
  // The v0.4 caller triple (1c.2c): the callout mints the cli actor's ep-rail rows keyed on the
  // LEDGER lifecycle claim the bearer carries - the same three tokens, read client-side, let
  // askManager's ep path build its request subjects. A re-granted alias invalidates the triple
  // at the next exchange, exactly when the rows change.
  const p = principalFromBearer(bearer);
  return {
    server: target.server,
    space: target.space,
    tls: target.tlsRequired,
    bearer,
    sentinelCreds,
    userAuth: ua,
    root: target.root,
    source: target.source,
    mode: target.mode,
    ...(target.policy ? { policy: target.policy } : {}),
    epCaller: { owner: p.owner, actor: p.actor, uid: p.lifecycleUid },
  };
}

/** Read a `--creds` file and check it before anything is dialed, so a missing, unreadable or
 *  malformed file is refused naming the file and what is wrong with it, rather than reaching a
 *  serving broker as an unreachable one. A file other accounts can read is still used, with a
 *  warning on stderr: the private-file rule refuses only the credentials Cotal keeps itself. */
export function readCredsFile(path: string, options?: { malformedRemedy?: string }): string {
  const refuse = (problem: string, code: RefusalCode, remedy: string) =>
    new ConnectRefusal(`✗ creds file ${problem}`, `  ${remedy}`, { code, parts: { message: `creds file ${problem}`, remedy }, target: { path } });
  let stat: Stats;
  let text: string;
  try {
    stat = statSync(path);
    if (!stat.isFile()) throw refuse(`${path} is not a regular file`, "SCHEMA_INVALID", "pass the credential file itself");
    // Another local account that can write a folder on its path can swap the file, so it is refused
    // as auth mint refuses to write one there. POSIX only, as the file-mode warning below is.
    if (localRecordAccess() === "posix") {
      try { protectedLocalDirectory({ parentOf: path }, "its path"); }
      catch (error) {
        if (error instanceof CommandFailure && error.code === "PERMISSION_DENIED") throw refuse(`${path} cannot be used: ${error.message}`, "PERMISSION_DENIED", error.remedy ?? "move it to a folder only you can write");
        throw error;
      }
    }
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (isConnectRefusal(e)) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw refuse(`not found: ${path}`, "TARGET_NOT_FOUND", "check the path; `cotal auth mint <label> --out <file>` writes a credential file");
    throw refuse(`${path} could not be read (${code ?? "read failed"})`, code === "EACCES" || code === "EPERM" ? "PERMISSION_DENIED" : "SCHEMA_INVALID", "check the file's owner and permissions");
  }
  const problem = credsProblem(text);
  if (problem) throw refuse(`${path} cannot be used: ${problem.message}`, "SCHEMA_INVALID", problem.code === "crlf"
    ? `save it with LF line endings, for example with \`dos2unix ${shellPath(path)}\``
    : options?.malformedRemedy ?? "pass the complete credential file as it was issued; `cotal auth mint <label> --out <file>` writes a new one");
  const exposure = credentialFileExposure(path, stat);
  if (exposure) console.error(c.yellow(`! creds file ${path} ${exposure.reason}; ${exposure.remedy}`));
  return text;
}

/** The one space a credential's own permissions name: the `<space>` of every `cotal.<space>.…`
 *  subject its user JWT allows or denies. Undefined when they name none, more than one or a
 *  wildcard, or the JWT does not decode. This is what the file says, not which broker accepts it. */
export function spaceInCreds(creds: string): string | undefined {
  try {
    const claims = JSON.parse(Buffer.from(jwtFromCreds(creds)?.split(".")[1] ?? "", "base64url").toString("utf8")) as { nats?: Record<string, { allow?: unknown; deny?: unknown } | undefined> };
    const subjects = ["pub", "sub"].flatMap((kind) => [claims.nats?.[kind]?.allow, claims.nats?.[kind]?.deny].flatMap((list) => Array.isArray(list) ? list : []));
    const spaces = new Set(subjects.filter((subject): subject is string => typeof subject === "string" && subject.startsWith(`${ROOT}.`)).map((subject) => subject.split(".")[1] ?? ""));
    const [space] = spaces;
    return spaces.size === 1 && space !== undefined && token(space) === space ? space : undefined;
  } catch {
    return undefined;
  }
}

/** When this machine holds `space`'s account and that account revokes the key of `creds`, the time
 *  of the revocation, in seconds. The broker refuses a credential issued at or before it. Undefined
 *  when the account is not here, the credential is another account's, or its key is not revoked. */
export async function recordedRevocation(space: string, creds: string): Promise<number | undefined> {
  const rejection = await recordedCredentialRejection(space, creds);
  return rejection?.kind === "revoked" ? rejection.at : undefined;
}

/** The local account's reason for rejecting this credential, when its trust can be read. This is
 *  diagnostic metadata only; the connect path consults it after the broker has refused the file. */
async function recordedCredentialRejection(space: string, creds: string): Promise<{ kind: "other-account" } | { kind: "revoked"; at: number } | undefined> {
  let auth: SpaceAuth | undefined, claims: ReturnType<typeof credsClaims>;
  // An account record this cannot read leaves the caller's own answer standing, such as the
  // broker's refusal.
  try {
    auth = await getSpaceAuth(workspaceSecretStore(findMesh(space)?.root ?? findCotalRoot()), space);
    claims = credsClaims(creds);
  } catch { return undefined; }
  if (!auth || claims.sub === undefined) return undefined;
  if ((claims.nats?.issuer_account ?? claims.iss) !== auth.account.pub) return { kind: "other-account" };
  const at = accountRevocations(auth.account.jwt)[claims.sub];
  return at !== undefined && (claims.iat === undefined || claims.iat <= at) ? { kind: "revoked", at } : undefined;
}

/** {@link readCredsFile} with the exiting disposition. */
export function readCredsFileOrExit(path: string): string {
  try {
    return readCredsFile(path);
  } catch (e) {
    exitOnRefusal(e);
  }
}

interface CredentialContext {
  space: string;
  path: string;
  named: boolean;
  addressFlags?: "--server" | "--link" | "--server and --link";
  landingChannel?: string;
}

/** Classify a broker-rejected file from its declared space and recorded local trust. */
async function rejectCredential(e: ConnectRefusal, server: string, creds: string, context: CredentialContext): Promise<never> {
  const { space, path, named, addressFlags, landingChannel } = context;
  const provision = landingChannel !== undefined;
  const owner = spaceInCreds(creds);
  if (owner === undefined) throw e;
  const at = brokerAddressForDisplay(server) ?? "an invalid broker address";
  const ownerMesh = findMesh(owner);
  const elsewhere = addressFlags && ownerMesh !== undefined && ownerMesh.server !== server ? brokerAddressForDisplay(ownerMesh.server) ?? "its registered broker" : undefined;
  const provisionFlags = provision ? " --provision" : "";
  const pairing = provision ? ", then join with the lifecycle UID that mint reports" : "";
  if (owner === space) {
    if (elsewhere !== undefined) {
      const message = `credentials rejected at ${at}: ${path} is a credential for space "${owner}", which is registered here at ${elsewhere}, not ${at}`;
      const remedy = addressFlags === "--server"
        ? `drop --server to use ${owner}'s broker at ${elsewhere}, or point --server at it`
        : `use --space ${owner} without ${addressFlags} to reach its registered broker at ${elsewhere}`;
      throw new ConnectRefusal(`✗ ${message}`, `  ${remedy}`, { cause: e, code: "PERMISSION_DENIED", parts: { message, remedy }, target: { space, credentialSpace: owner, path, server: at } });
    }
    const rejection = await recordedCredentialRejection(space, creds);
    if (rejection === undefined) throw e;
    const claims = credsClaims(creds);
    const decoded = claims.name === "agent" ? agentGrants(claims.nats ?? {}, space) : undefined;
    const grantRefusal = decoded && pluginGrantRefusal(decoded);
    const mint = claims.name === "agent"
      ? grantRefusal ?? `mint a new key with the grants it held: ${codeSpan(`cotal auth mint <label>${provision ? ` --space ${shellPath(space)}` : ""}${provisionFlags}${grantMintFlags(decoded!)} --out <new file>`)}${pairing}`
      : `mint a new key: \`cotal auth mint <label>${typeof claims.name === "string" ? ` --profile ${claims.name}` : ""} --out <new file>\``;
    if (rejection.kind === "other-account") {
      // A local account says nothing about an unrelated broker with the same space name.
      if (ownerMesh?.mode !== "auth" || ownerMesh.server !== server) throw e;
      const message = `credentials rejected at ${at}: space "${space}" has a different local identity from the one that issued ${path}, as after reset space and a new up`;
      const remedy = `the old credential cannot authenticate to this identity; from ${ownerMesh.root}, ${mint}`;
      throw new ConnectRefusal(`✗ ${message}`, `  ${remedy}`, { cause: e, code: "PERMISSION_DENIED", parts: { message, remedy }, target: { space, path } });
    }
    const message = `credentials rejected at ${at}: the key ${claims.sub} in ${path} was revoked at ${new Date(rejection.at * 1000).toISOString()} with auth revoke-credential`;
    const remedy = `a revoked key is not signed again; ${mint}`;
    throw new ConnectRefusal(`✗ ${message}`, `  ${remedy}`, { cause: e, code: "PERMISSION_DENIED", parts: { message, remedy }, target: { space, path } });
  }
  const message = `credentials rejected at ${at}: ${path} is a credential for space "${owner}"${named ? `, not "${space}"` : ""}`;
  const use = elsewhere !== undefined ? `use it with --space ${owner} and without ${addressFlags}, which dials ${owner}'s broker at ${elsewhere}` : ownerMesh ? `use it with --space ${owner}` : `use it with --space ${owner} --server <url of its broker>`;
  let grants = "";
  if (named && landingChannel !== undefined) {
    const claims = credsClaims(creds);
    const held = agentGrants(claims.name === "agent" ? claims.nats ?? {} : {}, owner);
    const refusal = pluginGrantRefusal(held);
    if (refusal) {
      const remedy = `${use}; ${refusal}, so no replacement mint flags were inferred`;
      throw new ConnectRefusal(`✗ ${message}`, `  ${remedy}`, { cause: e, code: "PERMISSION_DENIED", parts: { message, remedy }, target: { space, credentialSpace: owner, path } });
    }
    if (!patternInAllow(held.read, landingChannel)) held.read.push(landingChannel);
    grants = grantMintFlags(held);
  }
  const mint = codeSpan(`cotal auth mint <label> --space ${provision ? shellPath(space) : space}${provisionFlags}${grants} --out <file>`);
  const replacement = provision ? `ask the owner of "${space}" to mint a replacement with read access to the landing channel using ${mint}${pairing}` : `mint one for "${space}" with ${mint}`;
  const remedy = named ? `${use}, or ${replacement}` : use;
  throw new ConnectRefusal(`✗ ${message}`, `  ${remedy}`, { cause: e, code: "PERMISSION_DENIED", parts: { message, remedy }, target: { ...(named ? { space } : {}), credentialSpace: owner, path } });
}

/** Check reachability without pruning. With credential context, diagnose a broker-rejected file. */
export async function reachableOrThrow(server: string, auth: RawAuth = {}, credential?: CredentialContext): Promise<void> {
  const failed = await probeRefusal(server, auth);
  if (!failed) return;
  if (failed.reason === "unreachable" && credential?.named && credential.addressFlags) {
    const e = failed.refusal;
    throw new ConnectRefusal(e.rendered, e.hint, { cause: e, kind: e.kind, code: e.code, parts: e.parts, target: { space: credential.space } });
  }
  if (credential && auth.creds !== undefined && failed.refusal.code === "PERMISSION_DENIED")
    return rejectCredential(failed.refusal, server, auth.creds, credential);
  throw failed.refusal;
}

async function probeRefusal(server: string, auth: RawAuth) {
  // A credential past its own expiry is dead, and no endpoint presents it, but the broker still
  // accepts it until its last second ends. So it is refused without a dial.
  let probe: ProbeResult = auth.creds !== undefined && inspectCredHealth(auth.creds).state === "expired" ? { ok: false, reason: "stale-auth" } : await probeConnect(server, auth);
  // CONFIRM BEFORE CONDEMNING, same reason as the registry path's re-probe (preflight.ts:100-110):
  // the default budget is 1s, a real link can need more, and the raw door never got the second try —
  // #709. `timeout`/`unreachable` are both inconclusive misses; `auth-required`/`stale-auth` are
  // answers (the broker responded, or a credential read locally) and get no second try. The
  // renderer's `timeout` sentence names this confirm budget, so it must actually be spent first.
  if (!probe.ok && (probe.reason === "timeout" || probe.reason === "unreachable"))
    probe = await probeConnect(server, { ...auth, timeoutMs: PREFLIGHT_CONFIRM_TIMEOUT_MS });
  if (probe.ok) return;
  // Whether the caller actually presented anything to be rejected. `tls` is deliberately not part
  // of this: it is transport, not identity, and a TLS-only connection presents no credential.
  const hasAuth = Boolean(auth.creds ?? auth.token ?? (auth.user && auth.pass));
  const kind = probe.reason === "timeout" || probe.reason === "unreachable" ? "transient" : "permanent";
  const code: RefusalCode =
    kind === "transient" ? "TARGET_UNAVAILABLE" : probe.reason === "tls-unsupported" ? "DEPENDENCY_UNAVAILABLE" : probe.reason === "auth-required" && hasAuth ? "PERMISSION_DENIED" : "AUTH_REQUIRED";
  const refusal = workspaceRefusal({ kind: "reachable", reason: probe.reason, server, hasAuth }, { kind, code, ...(probe.reason === "auth-required" && !hasAuth ? { native: { code: "CREDENTIALS_MISSING" } } : {}) });
  return { reason: probe.reason, refusal };
}

/** {@link reachableOrThrow} with the exiting disposition. */
export async function reachableOrExit(server: string, auth: RawAuth = {}): Promise<void> {
  try {
    await reachableOrThrow(server, auth);
  } catch (e) {
    exitOnRefusal(e);
  }
}

/** Resolve the mesh a command targets, exiting with one human sentence on an unresolved/ambiguous
 *  registry rather than a stack trace. Sweeps first only when the resolve reads liveness
 *  ({@link resolveReadsLiveness}), only the records at `--server` when one is given, and hands the
 *  sweep's `offline` set to the resolver so a crashed mesh's kept record does not count as running.
 *  The selection and this project's registration pick the target without it. A caller that already swept
 *  for these flags passes its `offline` set instead, so one resolve chain reads one liveness
 *  verdict. A named `--space` is resolved + preflighted directly, so the sweep cannot hide a
 *  dead-recorded mesh the operator is recovering with a live `--server` override. A `readOnly`
 *  resolve takes no sweep and keeps a stale entry. */
export async function resolveTargetOrThrow(flags: ResolveFlags): Promise<MeshTarget> {
  let target: MeshTarget;
  try {
    const sweep = flags.offline === undefined && !flags.readOnly && resolveReadsLiveness(process.cwd(), flags) ? await pruneStaleMeshes(flags.server, "targets") : {};
    target = resolveMeshTarget(process.cwd(), { ...flags, ...sweep });
  } catch (e) {
    // The target error rides as `cause`, so a caller that must tell "no mesh recorded at all" from
    // every other refusal can read its `code` instead of matching the rendered sentence. No mesh
    // found is transient: the sweep keeps a crashed `up` mesh as offline, so it resolves again once
    // its broker is back. A record that exists and is broken, or several that match, is not.
    if (isWorkspaceTargetError(e)) {
      const kind = e.code === "no-meshes" || e.code === "unknown-space" || e.code === "not-started" ? "transient" : "permanent";
      throw workspaceRefusal({ kind: "target", error: e }, { cause: e, kind, code: targetErrorCode(e.code) });
    }
    throw e;
  }
  return target;
}

/** Confirm the resolved mesh is up and accepts these creds — replaces the raw NATS "Authorization
 *  Violation" trace with one sentence. A readOnly caller never prunes the entry on a mismatch.
 *  The probe + classify + render live beside this file; this wrapper owns the operator I/O — it
 *  acts on the prune decision, colours, and exits. Probes with `probeCreds` when given (the
 *  caller's `--creds`/minted creds); otherwise a throwaway identity is minted from the target's
 *  own trust material. */
export async function preflightOrThrow(target: MeshTarget, probeCreds?: string, readOnly = false): Promise<void> {
  // USER-mode targets are never credless-probed here: the callout denies a bare connect, the
  // classifier reads that as a stale-entry mismatch, and a mismatch prune would drop a healthy
  // `up` record (found live: foreground `spawn` did exactly this and every later command fell
  // into raw-path copy). Liveness is the only mode-blind read; the real auth preflight for a
  // user target is the user connect / bearer chain itself.
  if (target.mode === "user") {
    if (await isReachable(target.server)) return;
    // Liveness only. The refusal is the shared unreachable one, which branches on origin.
    throw workspaceRefusal({ kind: "preflight", failure: "unreachable", target, pruned: false }, { kind: "transient", code: "TARGET_UNAVAILABLE" });
  }
  const r = await preflightTarget(target, probeCreds, (path, error, code) => {
    const parts = code === "EISDIR" ? {
      message: `the local broker PID file path is a directory: ${path}`,
      remedy: "inspect the directory at that path before retrying; no broker process state was inferred",
    } : code === "ELOOP" ? {
      message: `too many symbolic links while resolving the local broker PID file at ${path}`,
      remedy: "inspect the links along that path before retrying; no broker process state was inferred",
    } : {
      message: `cannot read the local broker PID file at ${path}`,
      remedy: "check that this account can read the PID file and enter its parent directories, then retry",
    };
    throw new ConnectRefusal(`✗ ${parts.message}`, `  ${parts.remedy}`, {
      code: code === "EISDIR" || code === "ELOOP" ? "CONFLICT" : "PERMISSION_DENIED", cause: error, native: { code }, parts, target: { space: target.space, root: target.root },
    });
  });
  if (r.ok) return;
  // The classifier says whether this failure is a stale-entry signal; `pruneMesh` says whether the
  // record is one an automatic sweep may delete. Liveness (`unreachable`) keeps an `up` record as
  // `offline`; mismatch (creds rejected / mode flipped) still drops it. Manual never deletes.
  // The message reports what ACTUALLY happened, so it never claims a removal that the registry refused.
  const pruned = !readOnly && r.prune && r.kind !== "unreachable" ? pruneMesh(target.space) : false;
  const kind = r.kind === "unreachable" || r.kind === "slow-link" || r.kind === "broker-stopped" ? "transient" : "permanent";
  throw workspaceRefusal({ kind: "preflight", failure: r.kind, target, pruned, ...(r.pid === undefined ? {} : { pid: r.pid }), ...(r.heldBy === undefined ? {} : { heldBy: r.heldBy }) }, { kind, code: preflightCode(r.kind) });
}

/** {@link preflightOrThrow} with the exiting disposition. */
export async function preflightOrExit(target: MeshTarget, probeCreds?: string): Promise<void> {
  try {
    await preflightOrThrow(target, probeCreds);
  } catch (e) {
    exitOnRefusal(e);
  }
}

/**
 * {@link connectOrThrow} with the exiting disposition: the form nearly every command wants, where a
 * refusal is the end of the command and the operator gets one sentence rather than a stack trace.
 */
export async function connectOrExit(flags: ConnectFlags, role: Profile, opts: ConnectOpts = {}): Promise<Connection> {
  try {
    return await connectOrThrow(flags, role, opts);
  } catch (e) {
    exitOnRefusal(e);
  }
}

/** {@link resolveTargetOrThrow} with the exiting disposition. */
export async function resolveTargetOrExit(flags: ResolveFlags): Promise<MeshTarget> {
  try {
    return await resolveTargetOrThrow(flags);
  } catch (e) {
    exitOnRefusal(e);
  }
}
