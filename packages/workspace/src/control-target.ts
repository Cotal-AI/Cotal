import { drainAndClose } from "@cotal-ai/core";
/**
 * Which running mesh a CONTROL command addresses, and the auth material it carries to the manager's
 * endpoint rails. Shared by every command surface that talks to the manager (`cotal ps`, `cotal
 * run`, the web dashboard), so they all resolve the same target the same way: exactly
 * {@link connectOrExit}'s precedence (--creds raw > --server + unregistered --space open >
 * registry/`current` with mint + preflight + stale-prune) with one control-specific delta: on the
 * raw `--creds` path with `--server` and no `--space`, the space is THIS FOLDER's `.cotal/auth`
 * space rather than `DEFAULT_SPACE`, because a control op addresses the manager of the folder's mesh.
 */
import { existsSync, readFileSync } from "node:fs";
import {
  assertLifecycleToken,
  DEFAULT_SPACE,
  DEV_OWNER,
  dialerFor,
  epCallerGrantRows,
  isAuthRejection,
  jwtFromCreds,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  readAcceptedRow,
  spawnCallerCapabilities,
  standaloneConnectOpts,
  type EpCaller,
  type IssuedCaller,
  type Profile,
  type SpaceAuth,
} from "@cotal-ai/core";
import { agentLifecycleSecretFilePaths } from "./agent-secrets.js";
import { authDir, findCotalRoot, soleSpaceOf } from "./auth-paths.js";
import { connectOrExit, connectOrThrow, connectUserControlOrExit, connectUserControlOrThrow, endpointAuth, preflightOrThrow, userViewAuthOrThrow, type ConnectFlags } from "./connect.js";
import { isWorkspaceTargetError, resolveMeshTarget, resolveReadsLiveness, type MeshTarget, type MeshTargetErrorCode } from "./mesh-target.js";
import { findMesh } from "./mesh-registry.js";
import { pruneStaleMeshes } from "./preflight.js";

/** Endpoint auth material for one control call: a static/raw cred OR a user-mode bearer+sentinel
 *  (spread into the endpoint verbatim), plus the minted instrument's caller triple when the static
 *  mint produced one. */
export type ControlAuth = { creds?: string; bearer?: string; sentinelCreds?: string; epCaller?: EpCaller; managerInstanceId?: string; tls?: boolean };

export interface ControlTarget {
  space: string;
  server: string;
  auth: ControlAuth;
  /** The resolved mesh's trust material, carried forward for a caller that re-mints against it.
   *  Absent for an open mesh and for raw off-registry creds. */
  spaceAuth?: SpaceAuth;
  /** The root the mesh resolved to. Absent for a raw off-registry connection. */
  root?: string;
  /** The registered mesh contract, carried forward from {@link Connection.mode}. Absent on a
   *  raw off-registry connect. Open-vs-static decisions read this field, never the absence of
   *  {@link spaceAuth}. */
  mode?: MeshTarget["mode"];
  policy?: MeshTarget["policy"];
}

/** The only {@link MeshTargetErrorCode}s that mean "there is NO registry entry here", and so the
 *  only ones the mode peek in {@link resolveControlTarget} may absorb. Every other code is
 *  non-absence and fails loud: `stale-auth-root` / `unreadable-auth` / `user-auth-unrecorded` are an
 *  entry that exists and is broken, `ambiguous-target` can be several healthy entries, and
 *  `default-occupied` an intended local target with no entry at all. A closed allow-list, so a new
 *  code defaults to failing loud. */
const TARGET_ABSENT_CODES: ReadonlySet<string> = new Set<MeshTargetErrorCode>(["unknown-space", "no-meshes"]);

/**
 * Resolve the control target for `flags`, minting `profile` as the caller's instrument on a static
 * mesh (user-mode manager calls borrow an instance-bound view; an open mesh connects bare).
 *
 * `instanceId` (`--on <instanceId>`) is forwarded to the instrument mint so the one-shot credential
 * carries the exact `ep.inst.…` rows for that instance; a credential cannot gain a rail after it is
 * issued, so it has to arrive here rather than at the invoke. On a user-auth mesh
 * without an explicit selector, a managed seat uses the manager that launched it.
 *
 * `onRefusal: "throw"` makes an unresolvable or unreachable mesh a thrown {@link ConnectRefusal}
 * instead of a printed sentence and `process.exit(1)`, for a loop that has to survive the broker
 * being briefly gone. `readOnly` resolves and connects without the liveness sweep and without
 * pruning a stale registry entry, for a read that must leave the registry as it found it.
 */
export async function resolveControlTarget(
  flags: ConnectFlags,
  profile: Profile,
  instanceId?: string,
  opts: { onRefusal?: "exit" | "throw"; endpoint?: string; readOnly?: boolean; operatorActor?: string; staticOperator?: boolean } = {},
): Promise<ControlTarget> {
  const connect_ = opts.onRefusal === "throw" ? connectOrThrow : connectOrExit;
  // A credential-less resolve that reads liveness sweeps once, unless the caller already swept for
  // these flags, and the peek and the connect helper both resolve against that `offline` set,
  // so they see one world and a kept dead record is a live candidate for neither.
  // A raw `--creds` with `--server` and no `--space` takes this folder's space; with neither, the
  // connect helper takes the selected space or this folder's.
  const withSpace = flags.creds
    ? flags.space === undefined && flags.server !== undefined ? { ...flags, space: soleSpaceOf(authDir(findCotalRoot())) ?? DEFAULT_SPACE } : flags
    : { ...flags, ...(flags.offline === undefined && !opts.readOnly && resolveReadsLiveness(process.cwd(), flags) ? await pruneStaleMeshes(flags.server, "targets") : { offline: flags.offline ?? [] }) };
  // USER MODE: manager calls exchange the current ledger authority for a concrete instance view.
  // `connectOrExit` refuses control-caller-* on a user mesh (those profiles carry freeze rows the
  // bearer does not hold), so the mode is peeked here and the user path taken explicitly.
  //
  // The peek reads the MODE and nothing else. It resolves through the THROWING form and reads
  // ABSENCE as "not a registry mesh, therefore not user mode", leaving that path to the connect
  // helper below, which owns it. Absence only: `stale-auth-root` PRUNES the entry before throwing,
  // so absorbing it would let an explicit `--server` take the raw-open arm and connect a
  // misconfigured AUTH mesh with no credentials. Those codes rethrow and the command dies loud.
  if (!withSpace.creds) {
    let mode: MeshTarget["mode"] | undefined;
    try {
      mode = resolveMeshTarget(process.cwd(), {
        server: withSpace.server,
        space: withSpace.space,
        offline: withSpace.offline,
        openInventory: withSpace.openInventory,
        readOnly: opts.readOnly,
      }).mode;
    } catch (e) {
      if (!isWorkspaceTargetError(e) || !TARGET_ABSENT_CODES.has(e.code)) throw e;
    }
    if (mode === "user") {
      const conn = await (opts.onRefusal === "throw" ? connectUserControlOrThrow : connectUserControlOrExit)({ ...withSpace, readOnly: opts.readOnly });
      // A managed seat's own shell defaults to the manager that launched it, as its tools do, so a
      // second live manager for the owner does not make the seat's calls ambiguous. `--on` wins.
      const pin = instanceId ?? seatManagerInstance(conn.space);
      const manager = (opts.endpoint === undefined || opts.endpoint === "manager") &&
          (profile === "control-caller-privileged" || profile === "control-caller-admin")
        ? await userViewAuthOrThrow(conn, "manager-caller", pin === undefined ? {} : { managerInstanceId: pin })
        : undefined;
      return {
        space: conn.space,
        server: conn.server,
        auth: manager ? {
          bearer: manager.bearer,
          sentinelCreds: manager.sentinelCreds,
          tls: conn.tls,
          epCaller: { owner: manager.owner, actor: manager.actor, uid: manager.lifecycleUid },
          managerInstanceId: manager.managerInstanceId,
        } : { ...endpointAuth(conn), ...(conn.epCaller ? { epCaller: conn.epCaller } : {}) },
        ...(conn.root !== undefined ? { root: conn.root } : {}),
        ...(conn.mode !== undefined ? { mode: conn.mode } : {}),
        ...(conn.policy ? { policy: conn.policy } : {}),
      };
    }
  }
  const conn = await connect_(withSpace, profile, {
    ...(instanceId !== undefined ? { instanceId } : {}),
    ...(opts.operatorActor !== undefined ? { operatorActor: opts.operatorActor } : {}),
    ...(opts.staticOperator === true ? { staticOperator: true } : {}),
    readOnly: opts.readOnly,
  });
  return {
    space: conn.space,
    server: conn.server,
    auth: { ...endpointAuth(conn), ...(conn.epCaller ? { epCaller: conn.epCaller } : {}) },
    ...(conn.auth ? { spaceAuth: conn.auth } : {}),
    ...(conn.root !== undefined ? { root: conn.root } : {}),
    ...(conn.mode !== undefined ? { mode: conn.mode } : {}),
    ...(conn.policy ? { policy: conn.policy } : {}),
  };
}

/** The manager that launched the managed seat this process runs in (`COTAL_MANAGER_INSTANCE`, which
 *  the manager sets on every launch), when the seat belongs to `space`; `undefined` outside one. */
function seatManagerInstance(space: string): string | undefined {
  const instanceId = process.env.COTAL_MANAGER_INSTANCE?.trim();
  if (!instanceId || process.env.COTAL_SPACE?.trim() !== space) return undefined;
  return assertLifecycleToken(instanceId, "COTAL_MANAGER_INSTANCE");
}

/** The non-secret launch identity a managed seat's shell inherits, or `undefined` when it is not
 *  enough for {@link resolveSeatControlTarget} to act as the seat. */
function seatLaunchIdentity(): { name: string; actor: string; uid: string; seatSpace?: string; acceptedToken?: string } | undefined {
  const name = process.env.COTAL_NAME?.trim();
  const actor = process.env.COTAL_ID?.trim();
  const uid = process.env.COTAL_LIFECYCLE_UID?.trim();
  const seatSpace = process.env.COTAL_SPACE?.trim() || undefined;
  const acceptedToken = process.env.COTAL_ACCEPTED_TOKEN?.trim() || undefined;
  if (!name || !actor || !uid || (!seatSpace && !acceptedToken)) return undefined;
  return { name, actor, uid, seatSpace, acceptedToken };
}

/** The flags for a command that tries {@link resolveSeatControlTarget} and then, when it does not
 *  apply, {@link resolveControlTarget} (#4018). With no space named, the seat resolve sweeps the
 *  registry, so that sweep is taken here once and both resolves read its `offline` set: a record that
 *  does not answer is probed once, and both judge the same registry state. Outside a managed seat,
 *  or with a space named or a sweep already taken, the flags come back unchanged. */
export async function sweepForSeatResolve<F extends ConnectFlags>(flags: F): Promise<F> {
  if (flags.space || flags.offline !== undefined || !seatLaunchIdentity()) return flags;
  return { ...flags, ...await pruneStaleMeshes(flags.server, "targets") };
}

/**
 * The managed seat this process runs in, as THAT seat's own control target, or `undefined` outside
 * one. A seat that shells out to `cotal` must reach the manager as itself, not as a fresh operator
 * instrument: the manager records the requesting principal (a detached spawn's spawner, a run
 * answer's answerer), and a one-shot instrument is a principal nothing can present again, so the
 * seat could never stop the child it asked for (#718). Connection material is intentionally not
 * inherited by shell children; the non-secret launch identity (`COTAL_NAME`, `COTAL_ID`,
 * `COTAL_LIFECYCLE_UID`) names the seat, and when the launch also sets `COTAL_SPACE` only a command
 * aimed at that registered space acts as it. A raw open target (`--server` plus an unregistered
 * `--space`) keeps the operator resolution, as {@link connectOrThrow} orders it:
 *
 * - static mesh: the manager-owned lifecycle credential, whose accepted row (`COTAL_ACCEPTED_TOKEN`)
 *   resolves an issuer-bound generation that must name the same principal and lifecycle uid. That
 *   proof binds the space too, so a launch without `COTAL_SPACE` still acts as the seat, and a
 *   target whose space holds no such credential is refused rather than answered as someone else;
 * - open mesh: no credential system, so the seat's declared triple is the caller, over the
 *   transport the registry records, and only when `COTAL_SPACE` names that space;
 * - user-auth mesh: `undefined`, because the CLI's bearer and the seat share an owner and the
 *   manager's owner-domain rule already covers that pair.
 *
 * `instanceId` (`--on <instanceId>`) pins the call to one manager instance. The seat's standing
 * credential holds class routes only, so on a static mesh the seat's proven principal and lifecycle
 * uid get a one-shot `manager-caller` view instead, minted from the local signer like the operator
 * instrument `--on` already gets: every request, describe included, is pinned to that instance, it
 * carries the spawn set only when the seat's own credential holds it, and it expires in five minutes.
 */
export async function resolveSeatControlTarget(flags: ConnectFlags, instanceId?: string): Promise<ControlTarget | undefined> {
  const launch = seatLaunchIdentity();
  if (!launch) return undefined;
  const { name, actor, uid, seatSpace, acceptedToken } = launch;
  if (flags.server && flags.space && !findMesh(flags.space)) return undefined;
  // Managed-seat resolution retains its sweep when no space is named, so a kept dead record is
  // not a live candidate here. Operator resolution skips a sweep its selection does not read. A sweep
  // the caller already took ({@link sweepForSeatResolve}) is the one read.
  const sweep = flags.space || flags.offline !== undefined ? {} : await pruneStaleMeshes(flags.server, "targets");
  const mesh = resolveMeshTarget(process.cwd(), { space: flags.space, server: flags.server, offline: flags.space ? [] : flags.offline, openInventory: flags.openInventory, ...sweep });
  if (seatSpace && mesh.space !== seatSpace) return undefined;
  const at = { space: mesh.space, server: mesh.server, root: mesh.root, mode: mesh.mode, ...(mesh.policy ? { policy: mesh.policy } : {}) };
  if (mesh.mode === "open") return seatSpace ? { ...at, auth: { tls: mesh.tlsRequired, epCaller: { owner: DEV_OWNER, actor, uid } } } : undefined;
  if (mesh.mode !== "auth" || !acceptedToken) return undefined;
  const path = agentLifecycleSecretFilePaths(mesh.root, mesh.space, name, uid).creds;
  if (!existsSync(path))
    throw new Error(`managed seat credential is missing at ${path}; refusing to act as a different caller`);
  const creds = readFileSync(path, "utf8");
  const tls = mesh.tlsRequired;
  // As the operator mint does, a dial that did not reach a broker is reported in the preflight's
  // classified words rather than as the raw transport error; the probe uses the seat's own credential
  // and never prunes. A broker that refused the seat's credential answered, so that refusal is kept
  // as it is and never reported as a registry mismatch.
  const nc = await dialerFor(mesh.server)({
    servers: mesh.server,
    ...standaloneConnectOpts({ creds, tls }),
    maxReconnectAttempts: 0,
  }).catch(async (e: unknown) => {
    if (!isAuthRejection(e)) await preflightOrThrow(mesh, creds, true);
    throw e;
  });
  let epCaller: IssuedCaller;
  try {
    const ref = await readAcceptedRow(nc, mesh.space, acceptedToken);
    if (ref.owner !== DEV_OWNER || ref.actor !== actor || ref.uid !== uid)
      throw new Error(`managed seat issuance resolves to ${ref.owner}.${ref.actor}/${ref.uid}, not ${DEV_OWNER}.${actor}/${uid}`);
    epCaller = { owner: ref.owner, actor: ref.actor, uid: ref.uid, generation: ref.generation } as IssuedCaller;
  } finally {
    await drainAndClose(nc);
  }
  if (instanceId === undefined) return { ...at, auth: { creds, tls: mesh.tlsRequired, epCaller } };
  if (!mesh.auth)
    throw new Error(`mesh "${mesh.space}" is a static-auth mesh but the seed under ${mesh.root} is missing, so no instance-pinned view can be minted for this seat`);
  const jwt = jwtFromCreds(creds);
  if (!jwt) throw new Error(`managed seat credential at ${path} carries no NATS user JWT`);
  const held = new Set<string>((JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")) as { nats?: { pub?: { allow?: string[] } } }).nats?.pub?.allow ?? []);
  const spawnCaps = spawnCallerCapabilities(DEV_OWNER);
  const lifecycleCaps = spawnCaps.filter((cap) => cap.command === "sleep" || cap.command === "wake");
  const baseSpawn = spawnCaps.filter((cap) => !lifecycleCaps.includes(cap));
  const hasRows = (caps: typeof spawnCaps) => epCallerGrantRows(mesh.space, caps, epCaller).pub.every((row) => held.has(row));
  const view = await mintCreds(mesh.auth, newIdentity(), "manager-caller", {
    principal: { owner: DEV_OWNER, actor },
    lifecycleUid: uid,
    managerInstanceId: instanceId,
    capabilities: hasRows(baseSpawn) ? ["spawn"] : [],
    ...(hasRows(lifecycleCaps) ? {} : { omitManagerSleepWake: true }),
    expiresInSeconds: 5 * 60,
  });
  return { ...at, auth: { creds: view, tls: mesh.tlsRequired, epCaller: { owner: DEV_OWNER, actor, uid }, managerInstanceId: instanceId } };
}

/** The caller triple a control call rides, or a refusal naming why the credential cannot. A user
 *  bearer or a minted static instrument carries its own triple. An OPEN mesh has no credential
 *  system: the manager registered under DEV_OWNER and the broker enforces nothing, so the call rides
 *  the triple its target declares ({@link resolveSeatControlTarget}) or a freshly synthesized
 *  DEV_OWNER one. A raw `--creds` file supplies no triple and that route cannot mint one, so it is
 *  refused rather than silently downgraded. */
export function controlCaller(auth: ControlAuth): { caller: EpCaller } | { refusal: string } {
  if (auth.epCaller && (auth.creds || (auth.bearer && auth.sentinelCreds))) return { caller: auth.epCaller };
  if (auth.creds)
    return { refusal: "this control call has no endpoint-caller triple (owner, actor, lifecycle uid), and a raw --creds invocation cannot mint one; minting the file again changes nothing. Run the command from the mesh's project folder, or name the mesh with --space against its registry entry, so the CLI mints the one-shot instrument for you" };
  if (auth.epCaller && !auth.bearer && !auth.sentinelCreds) return { caller: auth.epCaller };
  return { caller: { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() } };
}
