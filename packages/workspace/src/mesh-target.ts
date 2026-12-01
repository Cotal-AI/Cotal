import { accessSync, closeSync, constants, existsSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, type Stats } from "node:fs";
import { join, resolve } from "node:path";
import { boundedValue, DEFAULT_SERVER, DEFAULT_SPACE, MANAGER_START_PAYLOAD_FLOOR, personaDir, type SpaceAuth } from "@cotal-ai/core";
import { isLoopbackLiteral } from "@cotal-ai/core/loopback";
import { parse as parseYaml } from "yaml";
import { accountInventory, authDir, cotalDirLink, findCotalRoot, hasUserAuthState, listSpaceAccounts, loadSpaceAuth, movedRootRemedy, rootControlProblem, rootPathProblem, soleSpaceOf, stackJournalPath, stackJournalRoot, userAuthSpacesOnDisk } from "./auth-paths.js";
import { brokerAddressForDisplay } from "./broker-display.js";
import { readBrokerPolicy } from "./broker-policy.js";
import { DELIVERY_PIDFILE, localProcessPath, MANAGER_PIDFILE } from "./local-process.js";
import { CommandFailure, isCommandFailure, recordOperationSpaceNote, recordOperationWarning, SHOWN_VALUE_MAX } from "./output.js";
import { assertRecordIdentity, parsePid, probeLiveness, readPidfile, type ProcessIdentityRecord } from "./pid.js";
import { findPreparedSpace, preparedSpaceAt, projectRootDisplaced, projectRootProblem, projectRootProblemText, type ProjectRootProblem } from "./prepared-spaces.js";
import {
  canonicalRoot,
  brokerUrlKey,
  findMesh,
  readCurrentSelection,
  homeCotalDir,
  loadMeshes,
  pruneMesh,
  type CurrentSelection,
  type MeshEntry,
  type UserAuthInfo,
} from "./mesh-registry.js";
import { decodeLocalJson, ProtectedRecordStore, shellPath, unsearchableFolder } from "./protected-records.js";
import { rootNamesNoSpace } from "./space.js";
import { codeSpan } from "./text-wrap.js";
import { firstStartServer, tlsIntent } from "./broker-url.js";
import { spaceFromKey } from "./auth-paths.js";
import { readLocalRecordSource } from "./local-record-source.js";

/**
 * One coherent answer to "which mesh does this command act on, and where do its creds + personas
 * live" — resolved identically for both, so a spawn can never authenticate to mesh A while loading
 * mesh B's persona. Replaces the scattered `loadSpaceAuth(authDir(cotalRoot()))` + `resolveSpace` +
 * `DEFAULT_SERVER` guesswork that silently mistook `~/.cotal` for a space.
 *
 * Pure and offline (no network): `<TAB>` completion uses it as-is; `spawn` adds a reachability
 * preflight (`probeConnect`) on top.
 */
export interface MeshTarget {
  /** Absolute project root. For a discovered space this may differ from the catalog custody root
   *  that keeps its provider-owned sentinel credential. */
  root: string;
  server: string;
  space: string;
  /** The mesh's auth mode — `user` is its OWN connect path (login + bearer), a hard branch:
   *  it never static-mints from `auth` and never connects credlessly like `open`. */
  mode: MeshEntry["mode"];
  /** Whether connections to this mesh must REQUIRE TLS, carried through from the mesh record's
   *  `tlsRequired`. Non-optional so the resolver cannot forget it: an omitted TLS requirement is
   *  the dangerous default, because a client with none still connects to a TLS broker and looks
   *  fine, while remaining downgradeable by a forged plaintext INFO. */
  tlsRequired: boolean;
  /** Required session behavior from the selected registration. */
  policy?: MeshEntry["policy"];
  /** Trust material, for a STATIC-auth mesh only — undefined for open AND for user mode (a
   *  user-mode root may still hold `auth.json` on disk; deliberately not loaded here so no caller
   *  can drift into minting static creds for a user-auth space). */
  auth?: SpaceAuth;
  /** User-auth client metadata (from the registry entry), present iff `mode === "user"`. */
  userAuth?: UserAuthInfo;
  /** Who registered the mesh this target came from — see {@link MeshEntry.origin}. Absent for a
   *  target resolved off disk rather than a record. Surfaces read it to say the right thing when
   *  the broker is down: an `up` mesh is restarted with `cotal up`, a `manual` one runs somewhere
   *  this machine does not control (the local remedy is `cotal space forget`). A `catalog` entry
   *  follows its provider's catalog and is removed by `cotal sync` when no longer listed. */
  origin?: MeshEntry["origin"];
  /** For a broker address `--server` supplied: the address this machine records for the target's
   *  space, when it records one for this root. A probe of another address says nothing about that
   *  space's mesh, and surfaces read this to say which address did not answer. */
  recordedServer?: string;
  /** `<root>/.cotal/agents` — the persona catalog for this mesh. */
  personaRoot: string;
  /** For `local-space`: the root's `.cotal/` holds records but names no space, as after `space
   *  forget`, so the default space was assumed for it. Surfaces name the folder, not a mesh
   *  recorded there. */
  namesNoSpace?: true;
  /** Where the target came from — this also carries OWNERSHIP for pruning. `registry`/`current`/
   *  `flag-space`/`local-recorded` mean the server + mode came from a registry record, so a
   *  stale-broker failure prunes the entry. `local-space`/`flag-server`/`flag-space-override` are the
   *  non-registry escape hatches — NEVER pruned: the probed server is operator-supplied (a raw
   *  `--server`, or a `--space` whose `--server` overrides the recorded broker), so a failure against
   *  it must not delete the recorded entry. `local-recorded` is a local project matched to a registry
   *  entry by root: registry-owned for pruning, but quiet on the success line (self-evident from cwd). */
  source:
    | "flag-server"
    | "flag-space"
    | "flag-space-override"
    | "local-space"
    | "local-recorded"
    | "registry"
    | "current";
}

export interface ResolveFlags {
  /** Diagnostic/preview resolution must retain a stale registration rather than repair it. */
  readOnly?: boolean;
  /** File-only signing may use this project's retained broker configuration without connecting. */
  allowStoppedLocal?: boolean;
  /** `--server <url>` — raw broker escape hatch. */
  server?: string;
  /** `--space <name>` — pick a specific running mesh from the registry. */
  space?: string;
  /**
   * Spaces whose broker the last liveness sweep already found dead. Their records
   * stay (that is the registry's job); they are not live candidates for unflagged
   * resolution. Named `--space` and the selected `current` still resolve a dead record so
   * preflight can name its root. Callers that do not sweep omit this; TAB completion must.
   */
  offline?: readonly string[];
  /** Report that folder precedence is unverified when the command does not probe brokers. */
  reportUnverifiedFolderPrecedence?: boolean;
  /** Broker inventory evidence for automatic target selection. */
  openInventory?: { served: readonly string[]; unserved: readonly string[] };
}

/** The distinct, command-agnostic reasons {@link resolveMeshTarget} can't pick a single mesh. Each
 *  maps 1:1 to a former prose-throw; the recovery copy (`cotal up`/`meshes`/`use`) is the renderer's
 *  job ({@link renderWorkspaceError}), not the protocol's. */
export type MeshTargetErrorCode =
  | "no-meshes"
  | "unknown-space"
  | "server-host-mismatch"
  | "ambiguous-target"
  | "default-occupied"
  | "stale-auth-root"
  | "unreadable-auth"
  | "user-auth-unrecorded"
  | "not-started";

/** Structured context for a {@link MeshTargetError} — enough for any surface to render its own
 *  recovery affordance (a CLI sentence, a web button, an SDK embed that wants no command at all). */
export interface MeshTargetErrorDetails {
  /** The space/mesh the failure concerns. */
  space?: string;
  /** A broker URL involved (e.g. the occupant of the default port). */
  server?: string;
  /** A checkout root involved. */
  root?: string;
  /** Candidates formatted as `"<space> (<root>)"` for ambiguity or `"<space> (<server>)"` for a host mismatch. */
  available?: string[];
  /** The same meshes by SPACE NAME, in `available`'s order — set where the ambiguity is a set of
   *  RECORDED meshes a caller can select by name: the running meshes of the bare fallback, or the
   *  registrations at one folder or broker, so a caller that must act on each (rather than print
   *  them) reads each by name and decides for it. Absent for every other ambiguity: several tenants
   *  on one root's disk name no registration to act on, and there the refusal stands. */
  spaces?: string[];
  /** At least one fallback candidate is unchecked and its broker inventory did not confirm it. */
  uncheckedCandidates?: boolean;
  /** For `unreadable-auth` with no space: the first folder on the way to the root's trust folder that
   *  this account cannot enter, when a permission error kept that folder from being read. */
  folder?: string;
  /** For `unreadable-auth` with no space: the account records in the root's trust folder that will
   *  not load, by path. */
  records?: string[];
  /** The failed trust reader's file-specific recovery step. */
  trustRemedy?: string;
  /** What the caller asked for that didn't match (e.g. an unknown `--space`). */
  requested?: string;
  /** For `unknown-space`: the name came from the `cotal use` selection, not from `--space`. */
  selected?: boolean;
  /** For `stale-auth-root`: the space the on-disk auth now claims, diverging from the record. */
  found?: string;
  /** For `stale-auth-root`: whether the diverging record was actually removed. An operator-registered
   *  record is kept (see `pruneMesh`), and the copy must not claim a removal that did not happen. */
  removed?: boolean;
  /** For `not-started` on a stack root with no registration or prepared record: the space its stack
   *  journal recorded, or the space the account of a root whose last start configured a broker
   *  names. It is kept out of `space`, which callers read as a prepared space. */
  stackSpace?: string;
  /** For `not-started`: the Cotal home in use, when the root's stack runs under another one. */
  home?: string;
  /** For `not-started` on a stack root whose journal another folder recorded, as a copy or a moved
   *  folder keeps it: that folder. */
  recordedRoot?: string;
  /** For `not-started` in a folder whose stack journal another folder recorded: the next step that
   *  `up` and `down` name there too, from {@link stackElsewhereRemedy}. */
  stackRemedy?: string;
  /** Explicit broker on a never-started target: a local startup address, or null when no local start can be suggested. */
  firstStartServer?: string | null;
  /** For `not-started` on a prepared space: no project directory is available at its root. */
  rootMissing?: boolean;
  /** Why the recorded project directory is unavailable. */
  rootProblem?: ProjectRootProblem;
  /** For `not-started` on a root with no registration: `server` is the broker its last start
   *  configured, which a bare `cotal up` there starts again. */
  lastRun?: boolean;
  /** For `not-started` on a prepared space whose controller stack launched a member and was
   *  stopped: its last operation, whether to restart without a manager, and its store cap. */
  stopped?: { operation: string; outcome: string; noManager?: true; storeCap?: number };
  /** A retained local stack needs the user-auth launcher on restart. */
  restartUserAuth?: true;
  /** For `not-started` on a prepared space: the last whole-stack operation its root's stack journal
   *  records for it with no outcome, which `cotal status` there names the way out of. */
  unsettled?: "up" | "down";
  /** For `no-meshes` in a folder whose records name no space: a `cotal.yaml` in that folder that
   *  declares `kind: Mesh` and a `space`, and the space it declares. The file was read, not launched. */
  manifest?: { path: string; space: string };
}

const WORKSPACE_TARGET_ERROR = "cotal:workspace:mesh-target-error";

/**
 * A typed mesh-target resolution failure. `message` is **log/dev-safe and command-agnostic** — never
 * the canonical product copy (that's {@link renderWorkspaceError}'s job; don't let `message` become
 * an accidental string API). `code` + structured `details` are the surfaces consumers read.
 */
export class MeshTargetError extends Error {
  /** Brand for cross-package-safe detection — see {@link isWorkspaceTargetError}. */
  readonly brand = WORKSPACE_TARGET_ERROR;
  readonly code: MeshTargetErrorCode;
  readonly details: MeshTargetErrorDetails;
  constructor(
    code: MeshTargetErrorCode,
    message: string,
    details: MeshTargetErrorDetails = {},
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "MeshTargetError";
    this.code = code;
    this.details = details;
  }
}

/** Detect a {@link MeshTargetError} across the core/workspace/consumer package boundary without a
 *  brittle `instanceof` (which breaks if two copies of this package are installed) — a brand check. */
export function isWorkspaceTargetError(e: unknown): e is MeshTargetError {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { brand?: unknown }).brand === WORKSPACE_TARGET_ERROR
  );
}

// Core owns the catalog location; re-exported so workspace consumers keep it beside `personaRoot`.
export { personaDir };

/** Load a space's composed trust, converting a COMPOSITION failure into a typed target error. The
 *  record can pass the on-disk shape gate yet fail to compose - a malformed account JWT, or a
 *  well-formed one signed by a foreign operator - and `loadSpaceAuth` throws a raw error there.
 *  Every resolver caller is a surface (`status`, `spawn`, the web dashboard) that must present a
 *  legible failure, not crash on an uncaught throw, so the throw becomes `unreadable-auth`. An
 *  absent record is not a failure here - it returns undefined, same as `loadSpaceAuth`. */
function loadTrustOrThrow(root: string, space: string): SpaceAuth | undefined {
  try {
    return loadSpaceAuth(authDir(root), space);
  } catch (e) {
    if (projectRootProblem(root) === "not-directory")
      throw new MeshTargetError("unreadable-auth", `the registered project path ${root} is not a directory`, { space, root, rootProblem: "not-directory" }, { cause: e });
    throw new MeshTargetError("unreadable-auth", (e as Error).message, { space, root, ...(isCommandFailure(e) && e.remedy ? { trustRemedy: e.remedy } : {}) });
  }
}

/** ROOT's on-disk account inventory, or `unreadable-auth` naming the root when its trust folder
 *  cannot be read or holds an account record that will not load. Either way the spaces it holds are
 *  unknown, which is not several of them. */
function rootInventory(root: string): { spaces: string[]; corrupt: string[] } {
  // `accountInventory`'s readdir can THROW (EACCES/ELOOP on `.cotal/auth`): it lets that propagate
  // so the broker-wide guards fail CLOSED, but the resolver is a presentation surface and must
  // convert it to a typed error, or `status`/`spawn` crash on the raw throw. An unreadable auth dir
  // is unreadable trust. A permission error names the folder above it this account cannot enter.
  const dir = authDir(root);
  let inv: { spaces: string[]; corrupt: string[] };
  try {
    inv = accountInventory(dir);
    // A folder that lists but cannot be searched, such as mode 0600, opens none of its records
    // however they are written, so they are not corrupt.
    if (inv.corrupt.length > 0) accessSync(dir, constants.X_OK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    const folder = code === "EACCES" || code === "EPERM" ? unsearchableFolder(dir) : undefined;
    throw new MeshTargetError("unreadable-auth", (e as Error).message, { root, ...(folder === undefined ? {} : { folder }) }, { cause: e });
  }
  if (inv.corrupt.length > 0)
    throw new MeshTargetError(
      "unreadable-auth",
      `${root} holds ${inv.corrupt.length} unreadable account record(s) (${inv.corrupt.join(", ")}) - the tenant list is uncertain; repair or remove them`,
      { root, records: inv.corrupt.map((name) => join(dir, name)) },
    );
  return inv;
}

/** Refuse to resolve a single mesh when ROOT's on-disk account inventory says it hosts more than
 *  one tenant (or an unreadable one). The disk is the tenant authority ahead of the registry: a
 *  broker with several account records is several tenants even if only one is registered, so any
 *  path that would otherwise auto-pick (a bare local root, a `--server` that names this broker)
 *  must refuse here. `--space` is the way to name one. A root with 0 or 1 accounts (open or
 *  single-tenant) passes untouched. */
function assertRootIsSingleTenant(root: string): void {
  const inv = rootInventory(root);
  if (inv.spaces.length > 1)
    throw new MeshTargetError(
      "ambiguous-target",
      `${root}'s broker holds accounts for ${inv.spaces.length} spaces (${inv.spaces.join(", ")}) - name one with --space`,
      { root, available: inv.spaces },
    );
}

export function targetFromEntry(m: MeshEntry, server: string, source: MeshTarget["source"], readOnly = false): MeshTarget {
  // Honor the recorded mode: an OPEN mesh connects credlessly even if its root still has auth
  // material on disk (e.g. a root that once ran auth mode). Loading it would make `spawn` mint
  // creds against a broker that takes none. A USER mesh loads NO static auth either — its connect
  // material comes from the login/bearer path; the entry's `userAuth` metadata rides the target.
  let auth: SpaceAuth | undefined;
  let userAuth: UserAuthInfo | undefined;
  if (m.mode === "auth") {
    // Space-KEYED load: ask for this entry's own space rather than "the" auth of the root, so a
    // root serving several spaces can never hand back a neighbour's account. A record that will not
    // COMPOSE into usable trust (malformed account JWT, or one signed by a foreign operator) throws
    // inside `loadSpaceAuth`; convert it to a typed target error so a caller like `status` reports
    // it and exits 0 instead of crashing on the raw compose throw.
    auth = loadTrustOrThrow(m.root, m.space);
    // Defense in depth: the root's on-disk auth must still cover THIS space. A divergence (the root
    // was re-`up`ed as a different space without re-recording) would otherwise mint mesh-A creds
    // against the entry for space B. Now that the load is space-keyed the divergence surfaces as an
    // ABSENT account rather than a mismatched one, so detect it by what the root DOES hold; prune
    // the stale entry and fail loud rather than connect wrong.
    if (!auth) {
      const found = listSpaceAccounts(authDir(m.root));
      if (found.includes(m.space))
        throw new MeshTargetError("unreadable-auth", "the space account is present but its static trust is incomplete; the registration was kept", {
          space: m.space, root: m.root, trustRemedy: "check the broker trust in the registered project directory; if it is missing, restore the matching record from backup and retry",
        });
      if (found.length) {
        const removed = readOnly ? false : pruneMesh(m.space);
        throw new MeshTargetError(
          "stale-auth-root",
          `registry entry "${m.space}" points at ${m.root}, whose on-disk auth is now for "${found.join('", "')}"`,
          { space: m.space, root: m.root, found: found.join(", "), removed },
        );
      }
    }
  } else if (m.mode === "user") {
    // A user entry without its metadata cannot produce an actionable login line — treat it as the
    // unrecorded case (re-`up` rewrites the entry) rather than half-connecting.
    if (!m.userAuth)
      throw new MeshTargetError(
        "user-auth-unrecorded",
        `registry entry "${m.space}" is user-auth but carries no IdP metadata`,
        { space: m.space, root: m.root },
      );
    userAuth = m.userAuth;
  }
  return {
    root: m.root,
    server,
    space: m.space,
    mode: m.mode,
    tlsRequired: tlsIntent(server, m.tlsRequired === true),
    ...(m.policy ? { policy: m.policy } : {}),
    auth,
    ...(userAuth ? { userAuth } : {}),
    ...(m.origin ? { origin: m.origin } : {}),
    personaRoot: personaDir(m.root),
    source,
  };
}

/** A regular `cotal.yaml` in `dir` that declares a mesh and a space, or undefined when there is
 *  none, it is not a regular file, it is larger than a team file needs to be, it cannot be read,
 *  or it does not. Only `kind` and `space` are read, and only the bytes the file had when it was
 *  found; the file is not launched. A pipe, device, or other non-file is left unread so discovery
 *  cannot block on it. */
function meshManifestAt(dir: string): { path: string; space: string } | undefined {
  const path = join(dir, "cotal.yaml");
  let text: string;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 1024 * 1024) return undefined;
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(stat.size);
      const n = readSync(fd, buf, 0, stat.size, 0);
      text = buf.subarray(0, n).toString("utf8");
    } finally { closeSync(fd); }
  } catch { return undefined; }
  let doc: unknown;
  try { doc = parseYaml(text); } catch { return undefined; }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return undefined;
  const record = doc as { kind?: unknown; space?: unknown };
  const space = record.space;
  if (record.kind !== "Mesh" || typeof space !== "string" || !space.trim() || space !== space.trim()) return undefined;
  return { path, space };
}

/** True when this root names no space the team file should yield to: no `.cotal` at all, an empty
 *  one, or one whose records name nothing. A project that names a space, or whose records cannot be
 *  read, is not this. */
export function rootHidesNoManifest(root: string): boolean {
  if (!isGenuineSpace(root) || rootNamesNoSpace(root)) return true;
  let entries: string[];
  try { entries = readdirSync(join(root, ".cotal")); } catch { return false; }
  return entries.length === 0;
}

/** The team file beside the command, or in the project root the command resolved. A fresh clone has
 *  the file and no `.cotal/`, so the current directory is read before the root walk. */
export function nearbyMeshManifest(cwd: string, root = cwd): { path: string; space: string } | undefined {
  return meshManifestAt(cwd) ?? (root === cwd ? undefined : meshManifestAt(root));
}

function localTarget(root: string, server: string, source: MeshTarget["source"], readOnly = false): MeshTarget {
  // No registry entry and no explicit space, so the root itself must name exactly one space. A trust
  // folder that cannot be read, or holds a record that will not load, refuses as such first; then
  // `soleSpaceOf` fails loud rather than picking one when it holds several. Surface that as a
  // catchable target error so a caller like `status` reports it as an ambiguous target instead of
  // crashing on an uncaught throw. A root with no trust yet names the space `cotal space create`
  // prepared there, as `cotal up` there starts it.
  rootInventory(root);
  let space: string;
  try {
    space = soleSpaceOf(authDir(root)) ?? preparedSpaceAt(root)?.space ?? DEFAULT_SPACE;
  } catch (e) {
    // A trust folder this account cannot read names no space at all, which is not several of them.
    if ((e as NodeJS.ErrnoException).syscall !== undefined) throw new MeshTargetError("unreadable-auth", (e as Error).message, { root }, { cause: e });
    throw new MeshTargetError("ambiguous-target", (e as Error).message, { root });
  }
  const auth = loadTrustOrThrow(root, space);
  // U10 guard: a user-auth space resolved WITHOUT its registry entry (pruned/never recorded) must
  // not silently static-mint — static creds DO work on a user-auth broker, which would connect the
  // operator on the wrong identity plane. The on-disk marker is the space-scoped user-auth state
  // dir; the recovery (re-`cotal up` in that root) rewrites the registry entry with the IdP pins.
  // The marker binds even when `auth.json` itself is missing/corrupt — a surviving state dir alone
  // proves user auth was enabled here, and the alternative would classify the root "open" and
  // connect credlessly toward a user-auth broker. Fail closed on the marker, whichever half died.
  const userSpace = auth
    ? hasUserAuthState(root, space, { readOnly })
      ? space
      : undefined
    : userAuthSpacesOnDisk(authDir(root))[0];
  if (userSpace !== undefined)
    throw new MeshTargetError(
      "user-auth-unrecorded",
      `space "${userSpace}" has user auth enabled on disk but no usable registry entry`,
      { space: userSpace, root },
    );
  return { root, server, space, mode: auth ? "auth" : "open", tlsRequired: tlsIntent(server, false), auth, personaRoot: personaDir(root), source };
}

/** A `.cotal/` that a user actually created here — not the machine-home dir the cwd walk-up lands on
 *  from outside any project (which has no space, just the daemon's pid/onboard files). */
export function isGenuineSpace(root: string): boolean {
  // Canonicalize both sides: COTAL_HOME may be relative or reached through a symlink, while the
  // walked root comes from the canonical cwd, so a raw or lexical compare would let the real
  // `~/.cotal` masquerade as a project space (or vice-versa).
  return canonicalRoot(join(root, ".cotal")) !== canonicalRoot(homeCotalDir()) && existsSync(join(root, ".cotal"));
}

/** Refuses `space` when it is prepared and not started, before anything dials the address it would
 *  have: another broker may answer there. Run from `cwd` in the folder its missing root was moved to,
 *  whose stack journal names that root, it names the next step `up` and `down` name there. */
function notStarted(space: string, cwd?: string, server?: string): void {
  const prepared = findPreparedSpace(space);
  if (!prepared) return;
  const rootProblem = projectRootProblem(prepared.root);
  if (rootProblem !== undefined) {
    const stack = cwd !== undefined && projectRootDisplaced(rootProblem) ? stackRecord(findCotalRoot(cwd)) : undefined;
    const moved = stack?.stackSpace === space && stack.recordedRoot === prepared.root ? stack.stackRemedy : undefined;
    throw new MeshTargetError("not-started", `"${space}" is prepared in ${prepared.root}, which ${projectRootProblemText(rootProblem)}${moved ? ", and this folder's stack journal was recorded there, so this folder was moved from there" : ""}`, { space, root: prepared.root, rootMissing: true, rootProblem, ...(moved ? { stackRemedy: moved } : {}) });
  }
  const lifecycle = preparedLifecycle(prepared.root, space);
  if (lifecycle.state === "unsettled") throw new MeshTargetError("not-started", `"${space}" is prepared, and the last ${lifecycle.unsettled} of its stack in ${prepared.root} has no recorded outcome`, { space, root: prepared.root, unsettled: lifecycle.unsettled, ...(lifecycle.stopped ? { stopped: lifecycle.stopped } : {}) });
  if (lifecycle.state === "stopped") throw new MeshTargetError("not-started", `"${space}" is stopped; its last operation, ${lifecycle.lastOperation}`, { space, root: prepared.root, stopped: lifecycle.stopped });
  throw new MeshTargetError("not-started", `"${space}" is prepared but not started`, { space, root: prepared.root,
    ...(server === undefined ? {} : { firstStartServer: firstStartServer(server) ?? null }),
  });
}

/** What the root a space was prepared in records about its stack, as a command that targets it
 *  reports it: `unsettled` when the last whole-stack `up` or `down` recorded no outcome, `stopped`
 *  once a stack that launched a member recorded one, else `prepared`. `lastOperation` names that
 *  operation and how it ended, such as `` `cotal down`, completed ``. */
export type PreparedLifecycle =
  | { state: "prepared"; lastOperation: null }
  | { state: "stopped"; lastOperation: string; stopped: NonNullable<MeshTargetErrorDetails["stopped"]> }
  | { state: "unsettled"; lastOperation: string; unsettled: "up" | "down"; stopped?: NonNullable<MeshTargetErrorDetails["stopped"]> };

/** {@link PreparedLifecycle} for `space`, prepared at `root`. */
export function preparedLifecycle(root: string, space: string): PreparedLifecycle {
  const stopped = stoppedStack(root, space);
  const unsettled = unsettledStackOperation(root, space);
  if (unsettled) return { state: "unsettled", lastOperation: `${codeSpan(`cotal ${unsettled}`)}, with no recorded outcome`, unsettled, ...(stopped ? { stopped } : {}) };
  if (stopped) return { state: "stopped", lastOperation: `${stopped.operation}, ${stopped.outcome}`, stopped };
  return { state: "prepared", lastOperation: null };
}

/** Whether a `not-started` refusal names a prepared space whose root exists and whose stack never
 *  launched a member: not one that is stopped or unsettled (its journal names members a manager may
 *  still hold), not a root whose stack runs under another Cotal home, and not a root whose journal
 *  or account names a space this home never prepared. */
export function preparedNeverStarted(d: MeshTargetErrorDetails): d is MeshTargetErrorDetails & { space: string; root: string } {
  return typeof d.space === "string" && typeof d.root === "string" && d.rootMissing !== true &&
    d.stopped === undefined && d.unsettled === undefined && d.home === undefined && d.stackSpace === undefined;
}

const OPERATION: Record<string, string> = { up: codeSpan("cotal up"), down: codeSpan("cotal down"), preserve: `a preserving ${codeSpan("cotal down")}`, resume: "a resume" };
const OUTCOME: Record<string, string> = { completed: "completed", failed: "failed", refused: "was refused", partial: "applied in part", unknown: "has an unknown outcome", applying: "did not finish", planned: "did not finish" };

/** A retained manager row does not permit a manager to start below the broker's recorded limit. */
function brokerPayloadRequiresNoManager(root: string): boolean {
  try {
    const payload = readBrokerPolicy(root)?.maxPayload;
    return payload !== undefined && payload < MANAGER_START_PAYLOAD_FLOOR;
  } catch { return false; }
}

/** The last operation and recorded restart details of `space`'s controller stack at `root`, when its
 *  journal names a member it launched. Undefined for a stack that never launched one, or a journal
 *  this read cannot use; the commands that act on the journal check it fully. With `cleanStopAt`,
 *  require this root's completed `down` at that broker URL. */
export function stoppedStack(root: string, space: string, cleanStopAt?: string): MeshTargetErrorDetails["stopped"] {
  try {
    const path = stackJournalPath(root), file = lstatSync(path);
    if (!file.isFile() || file.size > 64 * 1024) return undefined;
    const journal = JSON.parse(readFileSync(path, "utf8")) as { space?: unknown; root?: unknown; server?: unknown; members?: ({ role?: unknown; state?: unknown; instanceId?: unknown } | null)[]; operation?: { kind?: unknown; phase?: unknown }; broker?: { maxFileStore?: unknown } } | null;
    const members = journal?.members;
    if (journal?.space !== space || !Array.isArray(members) || !members.some((row) => typeof row?.instanceId === "string")) return undefined;
    if (cleanStopAt !== undefined && (journal.root !== canonicalRoot(root) || journal.operation?.kind !== "down" || journal.operation.phase !== "completed" || typeof journal.server !== "string" || brokerUrlKey(journal.server) !== brokerUrlKey(cleanStopAt))) return undefined;
    const operation = OPERATION[String(journal.operation?.kind)], outcome = OUTCOME[String(journal.operation?.phase)];
    if (operation === undefined || outcome === undefined) return undefined;
    const cap = journal.broker?.maxFileStore;
    const noManager = journal.operation?.kind === "down" && journal.operation.phase === "completed" &&
      (members.some((row) => row?.role === "manager" && row.state === "not-attempted") || brokerPayloadRequiresNoManager(root));
    return { operation, outcome, ...(noManager ? { noManager: true } : {}), ...(Number.isSafeInteger(cap) && Number(cap) > 0 ? { storeCap: Number(cap) } : {}) };
  } catch { return undefined; }
}

/** The last whole-stack `up` or `down` that `root`'s own stack journal records for `space` with no
 *  outcome, as one cut off before it recorded one leaves it. Such a stack is not stopped, whatever
 *  members it launched. */
export function unsettledStackOperation(root: string, space: string): "up" | "down" | undefined {
  try {
    const path = stackJournalPath(root), file = lstatSync(path);
    if (!file.isFile() || file.size > 64 * 1024) return undefined;
    const journal = JSON.parse(readFileSync(path, "utf8")) as { space?: unknown; root?: unknown; operation?: { kind?: unknown; phase?: unknown } } | null;
    const kind = journal?.operation?.kind, phase = journal?.operation?.phase;
    return journal?.space === space && journal.root === canonicalRoot(root) && (kind === "up" || kind === "down") && (phase === "planned" || phase === "applying" || phase === "unknown") ? kind : undefined;
  } catch {
    return undefined;
  }
}

/** The space of `root`'s own stack when its journal records an `up` or `down` with no outcome
 *  ({@link unsettledStackOperation}) while a member that operation attempted still runs, as an `up`
 *  cut off before it registered the space leaves its broker. That stack runs in part, so the commands
 *  run in its folder target it as they target a running one, and `status` there names the step that
 *  finishes it. Undefined otherwise, and for a record this cannot read. */
function unfinishedStackSpace(root: string): string | undefined {
  try {
    const path = stackJournalPath(root), file = lstatSync(path, { throwIfNoEntry: false });
    if (file === undefined || !file.isFile() || file.size > 64 * 1024) return undefined;
    const journal = JSON.parse(readFileSync(path, "utf8")) as { space?: unknown; members?: unknown } | null;
    const space = journal?.space;
    if (typeof space !== "string" || !Array.isArray(journal!.members) || unsettledStackOperation(root, space) === undefined) return undefined;
    const attempted = new Set(journal!.members.flatMap((row) => {
      const member = row as { definition?: unknown; state?: unknown } | null;
      return typeof member?.definition === "string" && member.state !== "not-attempted" ? [member.definition] : [];
    }));
    const instances = new ProtectedRecordStore("services", space, (value) => value as { definition?: unknown; process?: ProcessIdentityRecord } | null, "instances");
    return instances.list().some(({ record: { value } }) => typeof value?.definition === "string" && attempted.has(value.definition) && value.process !== undefined && assertRecordIdentity(value.process).kind === "match") ? space : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `root`'s stack journal names member instances of which this Cotal home holds no record,
 *  while a manager or delivery record under the root fronts a live process. The records may have
 *  been removed, or the stack may use another home. A journal that
 *  names no instance, a stopped stack, or a record that cannot be read answers false. */
export function stackRunsUnderOtherHome(root: string, journal: { space?: unknown; members?: unknown }): boolean {
  const space = journal.space;
  if (typeof space !== "string" || !Array.isArray(journal.members)) return false;
  const ids = journal.members.map((row) => (row as { instanceId?: unknown } | null)?.instanceId).filter((id): id is string => typeof id === "string");
  if (!ids.length) return false;
  try {
    const instances = new ProtectedRecordStore("services", space, (value) => value, "instances");
    if (ids.some((id) => instances.read(id) !== undefined)) return false;
    return [MANAGER_PIDFILE, DELIVERY_PIDFILE].some((template) => {
      const pid = parsePid(readPidfile(localProcessPath(template, { root, space })) ?? "");
      return pid !== undefined && probeLiveness(pid) === "alive";
    });
  } catch {
    return false;
  }
}

/** Whether `root`'s `.cotal` is a link to the `.cotal` directory of `holder`, whose stack journal was
 *  recorded at `root`: `root`'s own records, moved to `holder` and linked back. Through the link both
 *  folders seem to hold the journal, so each would name the other as the place to run from. */
export function recordsMovedTo(root: string, holder: string): boolean {
  const link = cotalDirLink(root), dir = join(holder, ".cotal");
  if (link === undefined) return false;
  try {
    return !lstatSync(dir).isSymbolicLink() && realpathSync(dir) === link && stackJournalRoot(holder) === canonicalRoot(root);
  } catch {
    return false;
  }
}

/** The way back for records moved from `root` to `holder` and linked back ({@link recordsMovedTo}):
 *  the link replaced by the directory it leads to. Nothing here moves them. */
export function moveRecordsBack(root: string, holder: string): string {
  const link = shellPath(join(root, ".cotal"));
  return `move the records back to the folder the stack started in: rm ${link}, which removes only the link, then mv ${shellPath(join(holder, ".cotal"))} ${link}, which keeps the history`;
}

/** Why `space create --adopt` may not take over a stack journal another folder recorded. */
export interface StackAdoptionBlock { kind: "link" | "copy" | "known" | "recorded"; message: string; remedy: string }

/** The member instance IDs a stack journal names, replacements included. */
function journalInstanceIds(members: unknown): string[] {
  if (!Array.isArray(members)) return [];
  return members.flatMap((row) => {
    const member = row as { instanceId?: unknown; replacement?: { instanceId?: unknown } } | null;
    return [member?.instanceId, member?.replacement?.instanceId];
  }).filter((id): id is string => typeof id === "string");
}

function recordedProcessGone(pin: unknown): boolean {
  const process = pin as Partial<ProcessIdentityRecord> | null | undefined;
  if (typeof process?.pid !== "number" || !Number.isInteger(process.pid) || process.pid <= 0 || process.pid > 2_147_483_647 || typeof process.token !== "string" || !/^\d{1,20}$/.test(process.token)) return false;
  const { kind } = assertRecordIdentity({ pid: process.pid, token: process.token });
  return kind === "gone" || kind === "mismatch";
}

/** A completed down does not cover a different instance under the same definition or an
 *  unresolved replacement. The hint requires the matching terminal records and no live pins. */
function knownStackStopped(space: string, recordedRoot: string, members: unknown, operation: unknown): boolean {
  const down = operation as { kind?: unknown; phase?: unknown } | null | undefined;
  if (down?.kind !== "down" || down.phase !== "completed" || !Array.isArray(members) || lstatSync(recordedRoot, { throwIfNoEntry: false }) !== undefined) return false;
  if (findMesh(space) !== undefined || findPreparedSpace(space)?.root !== recordedRoot) return false;
  const definitions = new Map<string, string | null>();
  const remaining = new Set<string>();
  for (const row of members) {
    const member = row as { definition?: unknown; instanceId?: unknown; state?: unknown; replacement?: unknown } | null;
    if (typeof member?.definition !== "string" || definitions.has(member.definition) || member.replacement !== undefined) return false;
    const id = member.instanceId;
    if (id === null) {
      if (member.state !== "not-attempted") return false;
    } else {
      if (typeof id !== "string" || remaining.has(id) || (member.state !== "stopped" && member.state !== "already-stopped")) return false;
      remaining.add(id);
    }
    definitions.set(member.definition, id);
  }
  if (remaining.size === 0) return false;
  type Instance = { instanceId?: unknown; definition?: unknown; space?: unknown; state?: unknown; process?: unknown; custody?: { custodian?: unknown } };
  const instances = new ProtectedRecordStore("services", space, (value) => value as Instance | null, "instances");
  for (const { name, record: { value } } of instances.list()) {
    if (typeof value?.definition !== "string") return false;
    if (!remaining.has(name) && !definitions.has(value.definition)) continue;
    if (name !== definitions.get(value.definition) || value.instanceId !== name || value.space !== space
      || (value.state !== "stopped" && value.state !== "failed")
      || (value.process !== undefined && !recordedProcessGone(value.process))
      || (value.custody !== undefined && !recordedProcessGone(value.custody?.custodian))) return false;
    remaining.delete(name);
  }
  return remaining.size === 0;
}

/** Why `space create --adopt` may not take over, at `root`, the stack journal that `recordedRoot`
 *  recorded for `space` with these members: this folder's `.cotal` links to another's, the recorded
 *  root still holds the journal, this home records one of its member instances, or the space is
 *  prepared or registered on this machine. Undefined when it may. */
export function stackAdoptionBlock(root: string, recordedRoot: string, space: string, members: unknown): StackAdoptionBlock | undefined {
  const link = cotalDirLink(root);
  if (link !== undefined) return { kind: "link", message: `${join(root, ".cotal")} is a link to ${link}, so this folder has no records of its own to adopt`, remedy: `use the stack from ${recordedRoot}, which holds it` };
  if (recordsMovedTo(recordedRoot, root)) return { kind: "link", message: `${join(recordedRoot, ".cotal")} is a link to this folder's .cotal, so these are the records of the stack that started in ${recordedRoot}`, remedy: moveRecordsBack(recordedRoot, root) };
  if (existsSync(stackJournalPath(recordedRoot))) return { kind: "copy", message: `${recordedRoot} still holds the stack journal of "${space}", so this folder is a copy of a stack that runs from there`, remedy: `use the stack from ${recordedRoot}, which holds it` };
  const instances = new ProtectedRecordStore("services", space, (value) => value, "instances");
  const known = journalInstanceIds(members).find((id) => instances.read(id) !== undefined);
  if (known) return { kind: "known", message: `this machine records instance ${known} of the stack that ${recordedRoot} recorded, so that stack is this machine's own`, remedy: movedRootRemedy(recordedRoot, "use the stack there without adopting it") };
  const registered = findMesh(space), recorded = registered?.root ?? findPreparedSpace(space)?.root;
  if (recorded !== undefined) return { kind: "recorded", message: `"${space}" is ${registered ? "registered" : "prepared"} on this machine at ${recorded}`, remedy: `forget it with ${codeSpan(`cotal space forget ${shellPath(space)}`)}, then run ${codeSpan(`cotal space create ${shellPath(space)} --adopt --root ${shellPath(root)}`)}` };
  return undefined;
}

/** The next step in `root`, whose stack journal `recordedRoot` recorded for `space`, which every
 *  command run there names. A linked `.cotal`, and a copy whose recorded folder still holds the
 *  journal, use the stack from there. A moved folder moves back when this machine records its stack
 *  or its space. A confirmed stopped stack at a missing path can be forgotten and adopted.
 *  When the machine records neither, moving it back would not start it. */
export function stackElsewhereRemedy(root: string, recordedRoot: string, space: string, members: unknown, operation?: unknown): string {
  if (cotalDirLink(root) !== undefined) return `use the stack from ${recordedRoot}, which holds it; this folder only links to its records`;
  if (recordsMovedTo(recordedRoot, root)) return `${moveRecordsBack(recordedRoot, root)}; then use the stack from ${recordedRoot}`;
  if (existsSync(stackJournalPath(recordedRoot))) return `use the stack from ${recordedRoot}, which holds it; this copy does not`;
  let block: StackAdoptionBlock | undefined | null;
  let stoppedRemedy: string | undefined;
  try {
    block = stackAdoptionBlock(root, recordedRoot, space, members);
    if (block?.kind === "known" && !rootPathProblem(root) && !rootControlProblem(root) && knownStackStopped(space, recordedRoot, members, operation)) {
      const name = shellPath(space);
      stoppedRemedy = `forget it with ${codeSpan(`cotal space forget ${name}`)}, then run ${codeSpan(`cotal space create ${name} --adopt --root ${shellPath(root)}`)}`;
    }
  } catch { block = null; }
  const adopt = block === undefined ? `adopt it with ${codeSpan(`cotal space create ${space === "<space>" ? space : shellPath(space)} --adopt --root ${shellPath(root)}`)}` : block?.kind === "recorded" ? block.remedy : stoppedRemedy;
  if (adopt === undefined) return movedRootRemedy(recordedRoot);
  if (rootPathProblem(recordedRoot) !== undefined) return `to run it from this folder, ${adopt}; \`cotal up\` refuses the recorded folder, whose path holds a control character or a bidirectional formatting mark`;
  return block === undefined
    ? `${adopt}; this machine records neither "${space}" nor an instance of its stack, so moving the folder back would not start it`
    : `${movedRootRemedy(recordedRoot)}; or, to run it from this folder, ${adopt}`;
}

/** The broker and space a root's own stack journal recorded, when the root has one, and the Cotal
 *  home in use when the stack runs under another one. A journal that cannot be read still proves a
 *  broker was recorded here, so it returns neither rather than nothing. The server is only shown,
 *  never dialed. */
function stackRecord(root: string): { server?: string; stackSpace?: string; home?: string; recordedRoot?: string; stackRemedy?: string } | undefined {
  const path = stackJournalPath(root);
  let file: Stats;
  try { file = lstatSync(path); } catch { return undefined; }
  if (!file.isFile() || file.size > 64 * 1024) return {};
  try {
    const journal = JSON.parse(readFileSync(path, "utf8")) as { server?: unknown; space?: unknown; members?: unknown; root?: unknown; operation?: unknown; recovery?: { home?: unknown } } | null;
    if (!journal) return {};
    const elsewhere = typeof journal.root === "string" && journal.root !== canonicalRoot(root) ? journal.root : undefined;
    const missing = stackRunsUnderOtherHome(root, journal), home = homeCotalDir(), recordedHome = journal.recovery?.home;
    const missingRemedy = !missing || typeof recordedHome !== "string" ? undefined : recordedHome !== resolve(home)
      ? `run the command from this folder with COTAL_HOME=${shellPath(recordedHome)}`
      : elsewhere === undefined ? "run `cotal down --dry-run` in this project to inspect the pinned members, then `cotal down --yes` if the preview confirms they can be stopped" : undefined;
    return { ...(typeof journal.server === "string" ? { server: journal.server } : {}), ...(typeof journal.space === "string" ? { stackSpace: journal.space } : {}), ...(missing ? { home } : {}),
      ...(elsewhere !== undefined ? { recordedRoot: elsewhere, stackRemedy: stackElsewhereRemedy(canonicalRoot(root), elsewhere, typeof journal.space === "string" ? journal.space : "<space>", journal.members, journal.operation) } : {}),
      ...(missingRemedy === undefined ? {} : { stackRemedy: missingRemedy }) };
  } catch {
    return {};
  }
}

/** The space of this project's live open broker at the requested address. */
function runningOpenStackSpace(root: string, requestedServer: string): string | undefined {
  if (!isGenuineSpace(root) || cotalDirLink(root) !== undefined) return undefined;
  try {
    const bytes = readLocalRecordSource(stackJournalPath(root), 64 * 1024, true);
    if (bytes === undefined) return undefined;
    const journal = decodeLocalJson(bytes) as { schemaVersion?: unknown; kind?: unknown; root?: unknown; mode?: unknown; server?: unknown; space?: unknown; members?: unknown } | null;
    if (journal?.schemaVersion !== 1 || journal.kind !== "cotal-stack-controller" || journal.root !== canonicalRoot(root) || journal.mode !== "open" ||
        typeof journal.server !== "string" || brokerUrlKey(journal.server) !== requestedServer || typeof journal.space !== "string" || !journal.space || !Array.isArray(journal.members)) return undefined;
    const broker = (journal.members as ({ role?: unknown; state?: unknown; process?: Partial<ProcessIdentityRecord> } | null)[]).find((row) => row?.role === "broker");
    const pin = broker?.process;
    if ((broker?.state === "started" || broker?.state === "reused") && typeof pin?.pid === "number" && parsePid(String(pin.pid)) === pin.pid &&
        typeof pin.token === "string" && assertRecordIdentity({ pid: pin.pid, token: pin.token }).kind === "match") return journal.space;
  } catch { /* Unusable journal evidence cannot change a raw target. */ }
  return undefined;
}

/** The `host:` and `port:` a rendered broker configuration names, as a broker URL. */
function renderedServer(path: string): string | undefined {
  try {
    const file = lstatSync(path);
    if (!file.isFile() || file.size > 64 * 1024) return undefined;
    const text = readFileSync(path, "utf8");
    const host = /^host:\s*(\S+)\s*$/m.exec(text)?.[1], port = /^port:\s*(\d+)\s*$/m.exec(text)?.[1];
    return host && port ? `nats://${host.includes(":") ? `[${host}]` : host}:${port}` : undefined;
  } catch { return undefined; }
}

/** Whether the root holds a broker account, readable or not. */
export function rootHoldsAccount(root: string): boolean {
  try { const inventory = accountInventory(authDir(root)); return inventory.spaces.length > 0 || inventory.corrupt.length > 0; }
  catch { return true; }
}

/** The space identity recorded by an open broker's rendered configuration. */
export function retainedOpenSpace(root: string): string | undefined {
  try {
    const key = /^# space key: ([0-9a-f]+)$/m.exec(readFileSync(join(root, ".cotal", "server-open.conf"), "utf8"))?.[1];
    return key === undefined ? undefined : spaceFromKey(key);
  } catch { return undefined; }
}

/** The broker address and mode retained in this root's rendered configuration. */
export function retainedLegacyBroker(root: string): { server: string; open: boolean } | undefined {
  if (rootHoldsAccount(root)) {
    const server = renderedServer(join(authDir(root), "server.conf"));
    return server ? { server, open: false } : undefined;
  }
  const server = renderedServer(join(root, ".cotal", "server-open.conf"));
  return server ? { server, open: true } : undefined;
}

/** Where `space` runs when this machine registered it for a folder that is not `root`, which is how
 *  a legacy root that holds its records reads after the folder was copied, after another folder took
 *  the name over, or after this folder was moved and its recorded path went with it. The legacy
 *  launcher writes no stack journal, so {@link stackElsewhereRemedy}'s journal rules cannot answer
 *  here and the registration is the only record that names the folder the stack runs from. The step
 *  is that folder, or the way back when it no longer exists. Undefined when the space is registered
 *  here, nowhere, or by hand for a broker this machine does not start, leaving an ordinary stopped
 *  root its own `cotal up`. */
export function legacyStackElsewhere(root: string, space: string): { recordedRoot: string; remedy: string } | undefined {
  // A registry this cannot read cannot say the space runs elsewhere, so the root keeps the sentence
  // it had, as {@link stackRootElsewhere} does for the same reason.
  let entry: MeshEntry | undefined;
  try { entry = findMesh(space); } catch { return undefined; }
  if (!entry || entry.origin !== "up") return undefined;
  const recordedRoot = canonicalRoot(entry.root);
  if (recordedRoot === canonicalRoot(root)) return undefined;
  // The recorded folder still being there means the stack runs from it, so the step is to use it.
  // Gone means this folder was moved out of it, and only moving back makes that path exist again.
  return { recordedRoot, remedy: existsSync(recordedRoot) ? `use the stack from ${recordedRoot}, where "${space}" is registered` : movedRootRemedy(recordedRoot) };
}

/** The launching home of a retained native stack, while its recorded broker still runs. */
export function legacyStackOtherHome(root: string): string | undefined {
  const path = join(root, ".cotal", "stack-home.json");
  const bytes = readLocalRecordSource(path, 4096, true);
  if (!bytes) return undefined;
  const malformed = () => new CommandFailure("refused", "SCHEMA_INVALID", `the stack-home record at ${path} is malformed`, {
    target: { path }, remedy: "restore the intact stack-home record before retrying",
  });
  let record: { home?: unknown } | null;
  try { record = decodeLocalJson(bytes) as typeof record; }
  catch { throw malformed(); }
  if (typeof record?.home !== "string" || !record.home) throw malformed();
  if (canonicalRoot(record.home) === canonicalRoot(homeCotalDir())) return undefined;
  const pid = parsePid(readPidfile(join(root, ".cotal", "nats.pid")) ?? "");
  return pid !== undefined && probeLiveness(pid) !== "dead" ? record.home : undefined;
}

/** A refusal when this folder holds another folder's retained stack records. */
export function recordsElsewhereError(root: string): MeshTargetError | undefined {
  const stack = stackRecord(root);
  if (stack !== undefined)
    return stack.recordedRoot !== undefined && stack.stackRemedy !== undefined && stack.home === undefined
      ? new MeshTargetError("not-started", `the stack journal in ${root} was recorded at ${stack.recordedRoot}`, { root, ...stack })
      : undefined;
  const retained = retainedLegacyBroker(root);
  // A tenant count this cannot read cannot say the space runs elsewhere, as for legacyStackElsewhere.
  let named: string | undefined;
  try { named = retained === undefined ? undefined : retained.open ? retainedOpenSpace(root) : soleSpaceOf(authDir(root)); } catch { return undefined; }
  const elsewhere = named === undefined ? undefined : legacyStackElsewhere(root, named);
  return elsewhere && new MeshTargetError("not-started", `the mesh "${named}" in ${root} is registered for ${elsewhere.recordedRoot}`, { root, server: retained!.server, lastRun: true, stackSpace: named, recordedRoot: elsewhere.recordedRoot, stackRemedy: elsewhere.remedy });
}

/** The space a target failure concerns, which its report heads with `Mesh:` and its envelope carries
 *  as `target.space`. A retained last-run record or a journal from another folder can name the
 *  space without putting it in `details.space`, which callers read as a prepared space. */
export function targetErrorSpace(details: MeshTargetErrorDetails): string | undefined {
  return details.space ?? (details.home === undefined && (details.lastRun || (details.recordedRoot !== undefined && details.stackRemedy !== undefined)) ? details.stackSpace : undefined);
}

/** What a folder holding the records of a stack that runs from another folder holds, for the reports
 *  that name it rather than refuse there, `status` and bare `cotal`: a copy, whose recorded folder still
 *  holds that stack, or a folder moved from there, as `up` there tells them apart. A legacy root's copy
 *  and the folder a later `up` took its name over from hold the same records, so they are named as `up`
 *  and `down` there name them. Undefined for any other target failure, and for a `.cotal` that is a link. */
export function recordsElsewhereText(details: MeshTargetErrorDetails): string | undefined {
  const space = details.space === undefined ? targetErrorSpace(details) : undefined;
  const { root, recordedRoot } = details;
  if (space === undefined || recordedRoot === undefined || root === undefined || cotalDirLink(root) !== undefined) return undefined;
  const moved = details.lastRun ? !existsSync(recordedRoot) : recordsMovedTo(recordedRoot, root) || !existsSync(stackJournalPath(recordedRoot));
  if (moved) return `this folder holds the records of "${space}" and was moved from ${recordedRoot}`;
  return details.lastRun ? `this folder holds the records of "${space}", which is registered for ${recordedRoot}` : `this folder holds a copy of "${space}" from ${recordedRoot}`;
}

/** What the project root `cwd` is in holds, none outside a project: the spaces it has REGISTERED (a
 *  `cotal up` wrote the registration and no `cotal down` has removed it, so each may still be
 *  running), and the space it has prepared and never started. */
function folderSpaces(cwd: string, meshes: readonly MeshEntry[]): { root: string; registered: string[]; prepared?: string } | undefined {
  const root = findCotalRoot(cwd);
  if (!isGenuineSpace(root)) return undefined;
  const registered = [...new Set(meshes.filter((m) => canonicalRoot(m.root) === canonicalRoot(root)).map((m) => m.space))].sort();
  const prepared = preparedSpaceAt(root)?.space;
  return { root, registered, ...(prepared === undefined ? {} : { prepared }) };
}

/** Whether this root holds a stack of its own: a recorded one, or a legacy broker it rendered. */
function holdsOwnStack(root: string): boolean {
  return stackRecord(root) !== undefined || retainedLegacyBroker(root) !== undefined;
}

/** Whether a folder with no space registered or prepared for it holds the records of a stack that is
 *  not its own to restart: a journal recorded at another folder (a copy, a moved folder, a `.cotal`
 *  linked to another's), a stack that runs under another Cotal home, or a legacy root whose space this
 *  machine registered for another folder ({@link legacyStackElsewhere}). `cotal up` there refuses or
 *  takes the name over, so the commands run there refuse and name that folder or home rather than
 *  release to the selection. */
function recordsRunElsewhere(folder: { root: string; registered: readonly string[]; prepared?: string }): boolean {
  if (folder.registered.length || folder.prepared !== undefined) return false;
  const stack = stackRecord(folder.root);
  if (stack !== undefined) return stack.recordedRoot !== undefined || stack.home !== undefined;
  const retained = retainedLegacyBroker(folder.root);
  if (legacyStackOtherHome(folder.root) !== undefined) return true;
  // A tenant count this cannot read cannot say the space runs elsewhere, as for legacyStackElsewhere.
  try {
    const named = retained === undefined ? undefined : retained.open ? retainedOpenSpace(folder.root) : soleSpaceOf(authDir(folder.root));
    return named !== undefined && legacyStackElsewhere(folder.root, named) !== undefined;
  } catch { return false; }
}

/**
 * Whether the selection is the target here.
 *
 * A FOLDER'S SPACE CAPTURES THE COMMANDS RUN THERE ONLY WHILE IT RUNS. One running space registered
 * for this root is the target, and its heading says the selection applies outside the folder. A
 * space prepared here and never started, and one whose stack here is stopped (its registration gone
 * with only its journal or rendered broker configuration left, or its broker not answering the run's
 * liveness sweep), is the target of `up`, `down`, `space show` and `status`'s folder section only.
 * `auth revoke-credential` resolves the stopped space through {@link folderSpaceHeld} instead,
 * because the revocation belongs to that space's account. Everything else run there targets the selection,
 * and the run says under its heading what this folder holds ({@link noteFolderSpaceHeld}). A folder
 * whose records are those of a stack that runs elsewhere ({@link recordsRunElsewhere}) is not released
 * to the selection: the command refuses and names where that stack runs. Nor is one whose own stack
 * is half started or half stopped ({@link unfinishedStackSpace}): it runs in part, so it is the
 * target, as with nothing selected, and `status` there names the step that finishes it.
 *
 * It used to be enough to be registered OR prepared: a folder's prepared space captured every read
 * there, so `status` in a project whose space was never started reported that space rather than the
 * working selection, and `ps` in a checkout whose space is stopped asked about the stopped one.
 *
 * A root with several running spaces, none of them the selection, keeps the selection and says so
 * before the command acts, with the `--space` that targets one of them instead.
 */
function selectionTargetsHere(cwd: string, { space: current, source }: CurrentSelection, meshes: readonly MeshEntry[], offline: ReadonlySet<string>, flags: Pick<ResolveFlags, "openInventory" | "reportUnverifiedFolderPrecedence"> = {}): boolean {
  const folder = folderSpaces(cwd, meshes);
  if (source === "explicit") {
    if (folder && !folder.registered.includes(current) && folder.prepared !== current) {
      const names = [...folder.registered, ...(folder.prepared ? [folder.prepared] : [])];
      if (names.length) recordOperationSpaceNote(current, `the selected space applies here; this folder's space ${names.map(s => `"${s}"`).join(", ")} is reached with ${names.map(space => `--space ${shellPath(space)}`).join(" or ")} or \`cotal use --clear\``);
      else noteFolderSpaceHeld(folder, current);
    }
    return true;
  }
  if (!folder || folder.registered.includes(current) || folder.prepared === current) return true;
  const registered = folder.registered.filter((space) => !flags.openInventory?.unserved.includes(space));
  const running = registered.filter((space) => !offline.has(space));
  if (running.length === 0) {
    if (recordsRunElsewhere(folder)) return false;
    const unfinished = unfinishedStackSpace(folder.root);
    if (unfinished !== undefined) {
      noteFolderSpace(unfinished, current);
      return false;
    }
    noteFolderSpaceHeld({ ...folder, registered }, current);
    return true;
  }
  if (flags.reportUnverifiedFolderPrecedence) {
    const space = running.length === 1 ? running[0]! : current;
    const message = "This report uses local records. It cannot check whether this folder takes precedence over the automatically selected space. Name a space with `--space` to choose it explicitly.";
    recordOperationSpaceNote(space, message);
    recordOperationWarning(running.length === 1
      ? { code: "BROKER_NOT_PROBED", target: { space }, message }
      : { code: "SELECTION_NOT_FOLDER_SPACE", target: { space, folderSpaces: running, root: folder.root }, message }, { echo: false });
    return running.length !== 1;
  }
  if (running.length === 1) {
    noteFolderSpace(running[0]!, current);
    return false;
  }
  recordOperationWarning({
    code: "SELECTION_NOT_FOLDER_SPACE",
    target: { space: current, folderSpaces: running, root: folder.root },
    message: `this targets the selected space "${current}", not this folder's spaces ${running.map((s) => `"${s}"`).join(", ")}; pass --space <space> to target one of them`,
  });
  return true;
}

/** Say under the run's `Mesh:` heading that `space` is this folder's and the selection `current`
 *  applies outside the folder. */
export function noteFolderSpace(space: string, current: string): void {
  recordOperationSpaceNote(space, `this folder's space; the selected space "${current}" applies outside it`);
}

/** Say under a heading that NAMES the space this folder holds that it is not running, so commands
 *  here target the selection `current` until it is. `space show` is about the folder, so it heads its
 *  report with that space rather than with the target. */
export function noteFolderSpaceShown(space: string, state: "prepared" | "stopped", current: string): void {
  recordOperationSpaceNote(space, `this folder's ${state} space; commands here target the selected space "${current}" until it runs`);
}

/** Say under the run's `Mesh: <current>` heading that this folder holds a space that is not running,
 *  so the selection is the target here, and name the `cotal up` that starts it ({@link heldSpaceNote}),
 *  a refusal's heading included. An envelope carries the same note as a `FOLDER_SPACE_NOT_RUNNING`
 *  warning, which stderr does not repeat. A folder that holds none says nothing. */
function noteFolderSpaceHeld(folder: { root: string; registered: readonly string[]; prepared?: string }, current: string): void {
  const held = heldSpace(folder);
  if (!held) return;
  const message = heldSpaceNote({ ...held, root: folder.root });
  recordOperationSpaceNote(current, message);
  recordOperationWarning({ code: "FOLDER_SPACE_NOT_RUNNING", target: { space: held.space, state: held.state, root: folder.root, selected: current }, message }, { echo: false });
}

/** What a folder holds that is not running, and the step that starts it with {@link upCommand}. A
 *  stack whose last `up` or `down` has no recorded outcome ({@link unsettledStackOperation}) refuses
 *  that `up` while a member's unconfirmed stop blocks it, which only `cotal status` reads, so the
 *  note names status there. `status` leaves the note out where it shows that block itself. */
export function heldSpaceNote(held: { space: string; root: string; state: "prepared" | "stopped" }): string {
  const unsettled = unsettledStackOperation(held.root, held.space);
  if (unsettled) return `this folder holds the space "${held.space}", and the last ${unsettled} of its stack has no recorded outcome; run \`cotal status\` here, which names the step that finishes or settles it`;
  return `this folder holds the ${held.state} space "${held.space}"; ${held.state === "prepared" ? "start" : "restart"} it with \`${upCommand(held.root, held.space)}\``;
}

/** The `cotal up` that starts `space`'s stack at `root`, with `args`, such as a `--root`, after `up`. */
export function upCommand(_root: string, _space: string, ...args: string[]): string {
  return ["cotal up", ...args].join(" ");
}

/** The space a folder holds that is not running: the one it prepared, the one its stopped stack is
 *  registered for, or the one its own stack journal or rendered broker configuration names after a
 *  legacy `down` dropped its registration. Undefined when a folder names no single space, and when
 *  its records are those of a stack that runs elsewhere ({@link recordsRunElsewhere}), which
 *  `cotal up` there does not start. */
function heldSpace(folder: { root: string; registered: readonly string[]; prepared?: string }): { space: string; state: "prepared" | "stopped" } | undefined {
  if (folder.prepared !== undefined) return { space: folder.prepared, state: preparedLifecycle(folder.root, folder.prepared).state === "prepared" ? "prepared" : "stopped" };
  if (folder.registered.length === 1) return { space: folder.registered[0]!, state: "stopped" };
  if (recordsRunElsewhere(folder)) return undefined;
  let named = stackRecord(folder.root)?.stackSpace;
  if (named === undefined && retainedLegacyBroker(folder.root)) {
    const { spaces } = rootInventory(folder.root);
    if (spaces.length === 1) named = spaces[0];
  }
  return named === undefined ? undefined : { space: named, state: "stopped" };
}

/** The space this folder holds that is not running, which only the commands about the folder itself
 *  name: `up`, `down`, `space show` and `status`'s folder section. `auth revoke-credential` names the
 *  stopped one too, through this, because its account issued a credential minted here; a prepared one
 *  never started holds no such account. Every other command run here targets the selection. Undefined
 *  outside a project, where a space registered for this root may still be running, and where the folder
 *  holds none. */
export function folderSpaceHeld(cwd: string): { space: string; root: string; state: "prepared" | "stopped" } | undefined {
  const folder = folderSpaces(cwd, loadMeshes());
  if (!folder || folder.registered.length) return undefined;
  const held = heldSpace(folder);
  return held === undefined ? undefined : { ...held, root: folder.root };
}

/** The one space REGISTERED at the root of the project folder `cwd` is in, when it is not the selection
 *  `current` and the folder's own records show its stack stopped, read without dialing its broker:
 *  its stack journal's last whole-stack operation is a completed `down`, or, for a root the retained
 *  launcher started, no broker pidfile names a live process, as after its `down` or a crash. A
 *  controller stack writes no broker pidfile, so where its journal records anything else, as a running
 *  stack's does, the pidfile is not read. Commands
 *  here then target the selection, and bare `cotal`, which reads no broker, names it with what the
 *  folder holds. Undefined where the records do not show that, as for a controller stack whose members
 *  ended without a `down`, and for a space registered by hand or by a catalog, whose broker this
 *  machine does not start. */
export function folderSpaceStopped(cwd: string, current: string): { space: string; root: string; state: "stopped" } | undefined {
  const folder = folderSpaces(cwd, loadMeshes());
  const space = folder?.registered.length === 1 ? folder.registered[0]! : undefined;
  if (!folder || space === undefined || space === current) return undefined;
  const origin = findMesh(space)?.origin;
  if (origin === "manual" || origin === "catalog") return undefined;
  try {
    const path = stackJournalPath(folder.root), file = lstatSync(path, { throwIfNoEntry: false });
    let stopped: boolean;
    if (file !== undefined) {
      if (!file.isFile() || file.size > 64 * 1024) return undefined;
      const journal = JSON.parse(readFileSync(path, "utf8")) as { space?: unknown; root?: unknown; operation?: { kind?: unknown; phase?: unknown } } | null;
      stopped = journal?.space === space && journal.root === canonicalRoot(folder.root) && journal.operation?.kind === "down" && journal.operation.phase === "completed";
    } else {
      const pid = readPidfile(localProcessPath("nats.pid", { root: folder.root, space }));
      stopped = pid === undefined || parsePid(pid) !== undefined && probeLiveness(parsePid(pid)!) === "dead";
    }
    return stopped ? { space, root: folder.root, state: "stopped" } : undefined;
  } catch {
    return undefined;
  }
}

/** The one space REGISTERED at the root of the project folder `cwd` is in, which a command without
 *  `--space` targets there while it runs, or, with none registered, the space of the root's own half
 *  started or half stopped stack ({@link unfinishedStackSpace}). Undefined outside a project and where
 *  the root has none or several. A caller inspecting the folder itself can refuse an ambiguous
 *  registration instead. A space prepared here and never started is not one: see
 *  {@link folderSpaceHeld}. */
export function folderSpace(cwd: string, { refuseAmbiguous = false } = {}): string | undefined {
  const meshes = loadMeshes();
  const folder = folderSpaces(cwd, meshes);
  if (!folder) return undefined;
  if (refuseAmbiguous && folder.registered.length > 1) registrationAt(folder.root, meshes);
  return folder.registered.length === 1 ? folder.registered[0] : folder.registered.length === 0 ? unfinishedStackSpace(folder.root) : undefined;
}

/** The space a command without `--space` targets in the project folder `cwd` is in when that is not
 *  the selection `current`: the root's one registered space, while it runs. `offline` names the spaces
 *  whose broker the caller found not answering, which do not capture a command; a caller that reads
 *  no broker passes none. Undefined with nothing selected, outside a project, and where the selection
 *  is the target. */
export function folderSpaceOverSelection(cwd: string, current: string | null, offline: readonly string[] = []): string | undefined {
  if (current === null || readCurrentSelection()?.source === "explicit") return undefined;
  const folder = folderSpaces(cwd, loadMeshes());
  if (!folder || folder.registered.includes(current)) return undefined;
  const running = folder.registered.filter((space) => !offline.includes(space));
  const space = running.length === 1 ? running[0] : folder.registered.length === 0 ? unfinishedStackSpace(folder.root) : undefined;
  return space !== undefined && space !== current && !offline.includes(space) ? space : undefined;
}

/** The one registration recorded for `root`, if any. A broker that runs several spaces records one
 *  entry per space, all under the same root, and so do two remote spaces registered from the same
 *  folder. With no `--space` to pick one, `.find()` would silently resolve whichever sorted first;
 *  name the tenants and refuse instead (the same posture as `soleSpaceOf` for an unrecorded
 *  multi-space root). The names ride along as `spaces`: `update` replaces the one binary they all
 *  share, so it reads each of them in turn rather than refusing the machine-wide question. */
function registrationAt(root: string, meshes: readonly MeshEntry[], offline?: ReadonlySet<string>): MeshEntry | undefined {
  const rootMatches = meshes.filter((m) => canonicalRoot(m.root) === canonicalRoot(root));
  if (rootMatches.length > 1 && offline?.size) {
    const running = rootMatches.filter((m) => !offline.has(m.space));
    if (running.length === 1) return running[0];
  }
  if (rootMatches.length > 1)
    throw new MeshTargetError(
      "ambiguous-target",
      `this folder has ${rootMatches.length} registered spaces: ${rootMatches.map((m) => m.space).join(", ")}`,
      { available: rootMatches.map((m) => `${m.space} (${m.root})`), spaces: rootMatches.map((m) => m.space) },
    );
  return rootMatches[0];
}

/**
 * The space a `--creds` command that names neither `--space` nor `--server` addresses, in
 * {@link resolveMeshTarget}'s order: the selected space, unless this folder's project has one other
 * space, else the space this folder's project is registered, set up or prepared as. `undefined`
 * leaves the caller's default. It reads no trust, because the credential is the caller's own, and it
 * never takes the only running space, because a credential goes only to a broker the caller paired
 * it with.
 */
export function credsSpace(cwd: string): { space: string; selected: boolean } | undefined {
  const current = readCurrentSelection();
  const meshes = loadMeshes();
  // Offline by design: a credential goes to the broker its caller paired it with, and this reads no
  // liveness, so a space registered for this folder is taken as running here.
  if (current && selectionTargetsHere(cwd, current, meshes, new Set())) return { space: current.space, selected: true };
  const root = findCotalRoot(cwd);
  if (!isGenuineSpace(root)) return undefined;
  assertRootIsSingleTenant(root);
  const space = registrationAt(root, meshes)?.space ?? soleSpaceOf(authDir(root)) ?? preparedSpaceAt(root)?.space;
  return space === undefined ? undefined : { space, selected: false };
}

/** Whether {@link resolveMeshTarget} reads liveness (`flags.offline`) for `flags` at `cwd`. An explicit
 *  `--space` or `--server`, the selection where it is the target, and a registration of this project's root each
 *  pick the target without it, so a caller that sweeps the recorded brokers first has nothing to
 *  probe then. It follows the same precedence and records nothing. */
export function resolveReadsLiveness(cwd: string, flags: ResolveFlags = {}): boolean {
  if (flags.space || flags.server) return false;
  const current = readCurrentSelection();
  const meshes = loadMeshes();
  if (current) {
    if (current.source === "explicit") return false;
    // With a selection, liveness answers one question: does a space this folder has registered still
    // run, and so capture the command instead of the selection? A folder that registers the
    // selection itself resolves without it.
    const folder = folderSpaces(cwd, meshes);
    if (!folder || folder.registered.includes(current.space) || folder.prepared === current.space) return false;
    if (folder.registered.length) return true;
    // This folder registers nothing. A root holding its own stopped stack is still what a read
    // discovers here, so it falls through to the registration check below.
    if (!holdsOwnStack(folder.root)) return false;
  }
  const root = findCotalRoot(cwd);
  return !isGenuineSpace(root) || registrationAt(root, meshes) === undefined;
}

/**
 * Resolve the mesh target by precedence (first match wins):
 *  1. `--space` selects a registered space or identifies this project's matching stopped space.
 *  2. `--server` — registry entry on that server (for creds/personas), else the local project.
 *  3. The `current` selected by `cotal use`, except inside a project whose root has one RUNNING space
 *     other than it, where step 4 applies. A space this folder prepared and never started, and one
 *     whose stack here is stopped, does not take the selection's place; a folder holding the records
 *     of a stack that runs from another folder or under another Cotal home refuses at step 4 and
 *     names where it runs ({@link recordsRunElsewhere}), and one whose own stack is half started or
 *     half stopped is the target at step 4 ({@link unfinishedStackSpace}). The selection stays the
 *     target when its own broker is down, and a selection that names no registration refuses rather
 *     than reaching another mesh. Inside a project whose root has several running spaces, none of
 *     them the selection, the run warns first.
 *  4. A genuine local project (`cwd` walks up to a real `.cotal/`).
 *  5. The registry's *running* meshes: 0 ⇒ error; 1 ⇒ use it; N ⇒ error naming
 *     each + its root. `flags.offline` (from a sweep) is excluded here; a named `--space` and
 *     the selected `current` are not filtered.
 * A space `cotal space create` prepared and no `up` started, named by `--space`, selected, or
 * prepared at the local project, refuses as `not-started`. So does a local project with no
 * registration whose stack journal recorded a broker; only a project with neither gets the default.
 * No silent fallback — an unresolved target throws one human sentence.
 */
export function resolveMeshTarget(cwd: string, flags: ResolveFlags = {}): MeshTarget {
  const offline = new Set(flags.offline ?? []);
  if (flags.space) {
    const m = findMesh(flags.space);
    if (!m) {
      notStarted(flags.space, cwd, flags.server);
      const root = findCotalRoot(cwd);
      if (isGenuineSpace(root) && !stackRecord(root) && !preparedSpaceAt(root)) {
        const retained = retainedLegacyBroker(root);
        // A --server naming the retained broker is the same target, not another mesh: the
        // file-only mint for the stopped space may use it. Any other address stays refused.
        if (retained && !legacyStackOtherHome(root)
          && (flags.server === undefined || (!retained.open && brokerUrlKey(flags.server) === brokerUrlKey(retained.server)))) {
          const spaces = retained.open ? [retainedOpenSpace(root)] : rootInventory(root).spaces;
          if (spaces.length === 1 && spaces[0] === flags.space && !loadMeshes().some(m => m.space === flags.space || canonicalRoot(m.root) === canonicalRoot(root))) {
            if (flags.allowStoppedLocal && !retained.open) return localTarget(root, retained.server, "local-space", flags.readOnly);
            throw new MeshTargetError("not-started", `the mesh "${flags.space}" in ${root} last ran at ${retained.server}, and no space is registered for it here`, { root, server: retained.server, lastRun: true, stackSpace: flags.space, ...(!retained.open && userAuthSpacesOnDisk(authDir(root)).includes(flags.space) ? { restartUserAuth: true } : {}) });
          }
        }
      }
      throw new MeshTargetError("unknown-space", `no mesh named "${boundedValue(flags.space, SHOWN_VALUE_MAX)}" is running`, {
        requested: flags.space,
      });
    }
    // An explicit `--server` that overrides the recorded broker is an operator-supplied endpoint, not
    // the registry's — probing IT must never prune the recorded entry (a dead override would otherwise
    // delete a live registered mesh, and pre-pruning would block a live-override recovery). Mark it so
    // preflight classifies the failure as non-registry / no-prune.
    const overriding = flags.server !== undefined && brokerUrlKey(flags.server) !== brokerUrlKey(m.server);
    const target = targetFromEntry(m, flags.server ?? m.server, overriding ? "flag-space-override" : "flag-space", flags.readOnly);
    return overriding ? { ...target, recordedServer: m.server } : target;
  }

  if (flags.server) {
    // One broker can host several spaces, and each records its own registry entry under the SAME
    // server URL - so "the entry on that server" is not a single thing. `.find()` would silently
    // hand back whichever sorted first, connecting the caller to an arbitrary tenant; refuse and
    // name them instead (`--space` picks one explicitly, handled above).
    const requestedServer = brokerUrlKey(flags.server);
    const meshes = loadMeshes();
    const onServer = meshes.filter((e) => brokerUrlKey(e.server) === requestedServer);
    if (onServer.length > 1)
      throw new MeshTargetError(
        "ambiguous-target",
        `${onServer.length} spaces are recorded at ${flags.server} (${onServer.map((e) => e.space).join(", ")}) - name one with --space`,
        { server: flags.server, available: onServer.map((e) => `${e.space} (${e.root})`), spaces: onServer.map((e) => e.space) },
      );
    if (onServer[0]) {
      // `--server` names a BROKER, not a tenant. One registry row at that server does not prove the
      // broker hosts one tenant: the row's own root may hold several account records on disk with
      // only this one registered (a pruned/partial registration). The disk is the authority - if it
      // shows several tenants (or an unreadable one), `--server` alone cannot pick, same as the bare
      // local branch below.
      assertRootIsSingleTenant(onServer[0].root);
      return { ...targetFromEntry(onServer[0], flags.server, "flag-server", flags.readOnly), recordedServer: onServer[0].server };
    }
    // The folder's own space may be recorded here at another address; nothing records the default
    // space a folder with no records resolves to.
    const local = localTarget(findCotalRoot(cwd), flags.server, "flag-server", flags.readOnly);
    const recorded = findMesh(local.space);
    if (recorded && canonicalRoot(recorded.root) === canonicalRoot(local.root)) return { ...local, recordedServer: recorded.server };

    // A local-looking host does not prove listener identity. Use it only to explain a missing
    // target, never to choose credentials or replace a project that already names a space.
    const loopbackHintKey = (server: string): string | undefined => {
      try {
        const url = new URL(server);
        if (url.hostname.toLowerCase() !== "localhost" && !isLoopbackLiteral(url.hostname)) return undefined;
        url.hostname = "127.0.0.1";
        return brokerUrlKey(url.href);
      } catch {
        return undefined;
      }
    };
    const hint = loopbackHintKey(flags.server);
    // A named open stack can leave project records without an auth account, so the local
    // target above can still be the implicit open default even in that stack's own folder.
    if (hint !== undefined && ((local.mode === "open" && local.space === DEFAULT_SPACE) || rootHidesNoManifest(local.root))) {
      const nearby = meshes.filter((e) => loopbackHintKey(e.server) === hint);
      if (nearby.length) throw new MeshTargetError("server-host-mismatch", "the requested loopback host spelling matches no registration", {
        server: brokerAddressForDisplay(flags.server),
        available: nearby.map((e) => `${e.space} (${brokerAddressForDisplay(e.server) ?? "an invalid broker address"})`),
      });
    }
    const stackSpace = local.mode === "open" && local.space === DEFAULT_SPACE ? runningOpenStackSpace(local.root, requestedServer) : undefined;
    return stackSpace === undefined ? local : { ...local, space: stackSpace };
  }

  const selection = readCurrentSelection();
  const meshes = loadMeshes();
  if (selection && selectionTargetsHere(cwd, selection, meshes, offline, flags)) {
    const current = selection.space;
    const cur = meshes.find((m) => m.space === current);
    if (!cur) {
      notStarted(current, cwd);
      throw new MeshTargetError("unknown-space", `the selected space "${boundedValue(current, SHOWN_VALUE_MAX)}" is not registered here`, { requested: current, selected: true });
    }
    // A selected space whose broker is down is still the target: the preflight reports it not
    // running, the way it does for a named `--space`, rather than another mesh answering instead.
    return targetFromEntry(cur, cur.server, "current", flags.readOnly);
  }

  const root = findCotalRoot(cwd);
  // A team file in this directory is this folder's file unless a project that names a space
  // contains the directory. An empty `.cotal` names nothing, so it does not hide the file. The file
  // is read before that project is inherited.
  const beside = nearbyMeshManifest(cwd);
  if (beside && rootHidesNoManifest(root))
    throw new MeshTargetError("no-meshes", `no space is registered or prepared here for ${cwd}`, { root: cwd, manifest: beside });
  if (isGenuineSpace(root)) {
    // The DISK is the tenant authority for this root, before any registry record: a broker whose
    // auth dir holds several accounts stays several tenants even when only one of them happens to
    // be registered (a pruned entry, a partial registration). Trusting the single surviving record
    // here would silently resolve a multi-tenant root to whichever tenant kept its record - the
    // same auto-pick `soleSpaceOf` refuses on the unrecorded path. And an UNREADABLE record means
    // the tenant count itself is uncertain, which cannot resolve to a single mesh either.
    assertRootIsSingleTenant(root);
    // For a local project, if its mesh is in the registry, use the RECORDED server +
    // mode, not DEFAULT_SERVER: a project started with `--server …:4333` must spawn against :4333,
    // and a recorded OPEN mesh must not mint creds off stale `.cotal/auth` left on disk. Fall back
    // to the local default only when nothing is recorded for this root.
    //
    // Matched via `canonicalRoot`, not `resolve`: a recorded root is whatever spelling `cotal up`
    // or `cotal meshes add --root` was given, so the SAME directory reaches us under several names
    // (a symlinked path an operator typed, `/var` → `/private/var`, a Windows 8.3 short name).
    // `resolve` normalizes separators and `..`/`.` but does NOT collapse a symlink, so it reads a
    // recorded project as UNRECORDED — discarding the recorded server and mode and falling through
    // to `DEFAULT_SERVER` below, silently. `mesh-registry.ts` states the rule on `meshesForRoot`:
    // "a raw `===` silently misses". This is the same rule, one predicate, not a second spelling.
    // An adopted selection yields to the one registration here that the liveness sweep kept.
    const recorded = registrationAt(root, meshes, selection?.source === "adopted"
      ? new Set([...offline, ...(flags.openInventory?.unserved ?? [])]) : undefined);
    if (recorded) return targetFromEntry(recorded, recorded.server, "local-recorded", flags.readOnly);
    // A root whose own stack recorded a broker is not given the default address: with no
    // registration that stack is not running here, and the default port may hold another mesh. The
    // space is left out, so no caller reads this root offline as a prepared space. A stack running
    // under another Cotal home is named before any space this home prepared here, which cannot start.
    const stack = stackRecord(root);
    const legacyHome = legacyStackOtherHome(root);
    if (legacyHome !== undefined) throw new MeshTargetError("not-started", `the stack in ${root} runs under another Cotal home`, { root, home: legacyHome, stackRemedy: `run the command from this folder with COTAL_HOME=${shellPath(legacyHome)}` });
    if (stack?.home !== undefined) throw new MeshTargetError("not-started", `the stack in ${root} has no member records in this Cotal home`, { root, ...stack });
    // A space prepared here and not started has no broker: the default address may be another's.
    const prepared = preparedSpaceAt(root);
    if (prepared) notStarted(prepared.space);
    if (stack) throw new MeshTargetError("not-started", `the stack in ${root} recorded a broker, and no space is registered for it here`, { root, ...stack });
    // Nor is a root whose last start left its broker configuration: a legacy `down` dropped the
    // registration that named that broker, and the default port may hold another mesh, which would
    // be handed this root's credentials.
    const retained = retainedLegacyBroker(root);
    if (retained) {
      const named = retained.open ? retainedOpenSpace(root) : soleSpaceOf(authDir(root));
      // A root whose space this machine registered for ANOTHER folder is not a root whose own stack
      // is merely stopped: the stack runs from that folder, so `cotal up` here would refuse the name
      // or take it over rather than start what the caller asked for. Name that folder instead.
      const elsewhere = named === undefined ? undefined : legacyStackElsewhere(root, named);
      if (flags.allowStoppedLocal && named !== undefined && !elsewhere) return localTarget(root, retained.server, "local-space", flags.readOnly);
      const restartUserAuth = !retained.open && named !== undefined && !elsewhere && userAuthSpacesOnDisk(authDir(root)).includes(named);
      throw new MeshTargetError("not-started", `the mesh${named === undefined ? "" : ` "${named}"`} in ${root} last ran at ${retained.server}, and no space is registered for it here`, { root, server: retained.server, lastRun: true, ...(named === undefined ? {} : { stackSpace: named }), ...(elsewhere === undefined ? {} : { recordedRoot: elsewhere.recordedRoot, stackRemedy: elsewhere.remedy }), ...(restartUserAuth ? { restartUserAuth: true } : {}) });
    }
    // No record for this root (migration, or our broker went down and the entry was just pruned).
    // Before guessing DEFAULT_SERVER, refuse if a DIFFERENT mesh is recorded there — otherwise the
    // fallback would silently join someone else's mesh on the default port with our persona (the
    // exact silent-wrong-mesh outcome this feature exists to prevent).
    // This conjunct is INERT today, and saying so is the honest version. Reaching this line means
    // `rootMatches` was EMPTY — no recorded root canonicalizes to ours — and for every root a
    // supported writer can persist, `resolve`-equal implies `canonicalRoot`-equal, so an empty
    // `rootMatches` makes the conjunct true for every entry under EITHER spelling. Reverting this
    // site alone is therefore an EQUIVALENT mutation and survives; it was predicted to die, it did
    // not, and the prediction was wrong rather than the suite.
    // The implication is NOT unconditional, and the qualifier above is load-bearing. Measured
    // counterexample: for `a/link/../file` where `a/link` is a symlink to `b/c` — pointing OUTSIDE
    // its own parent — `resolve` collapses `..` lexically and yields `resolve(a/file)`, while
    // `canonicalRoot` follows the link first and yields `b/file`. `resolve`-equal, and
    // `canonicalRoot`-unequal. On that pair these two spellings actively DISAGREE: canonical reads
    // the entry as foreign, resolve reads it as ours.
    // It is unreachable only because every writer that persists a root stores `resolve()` output
    // (`meshes-add.ts:128`, `findCotalRoot` at `auth-paths.ts:400`), so a raw `symlink/../` string
    // is never what gets recorded. That is why this site is "inert on the reachable set" and NOT
    // "equivalent for all inputs" — and it is the second reason to keep the canonical spelling:
    // the site is load-bearing for exactly the pair the writers currently cannot produce.
    // It is NOT what stops a project being told its own mesh is foreign — the match predicate above
    // is. Kept as `canonicalRoot` anyway, for one reason that is not style: the equivalence is a
    // consequence of the early return above, not a property of this line. Change that return and the
    // `resolve` spelling silently becomes load-bearing and wrong.
    const onDefault = meshes.find(
      (m) =>
        m.server === DEFAULT_SERVER &&
        canonicalRoot(m.root) !== canonicalRoot(root) &&
        !offline.has(m.space),
    );
    if (onDefault)
      throw new MeshTargetError(
        "default-occupied",
        `another mesh ("${onDefault.space}") is running at ${DEFAULT_SERVER}`,
        { space: onDefault.space, server: DEFAULT_SERVER },
      );
    // Empty control directories and records left after `space forget` name no space. Reads and
    // previews agree with `status` instead of assuming the held default. A nearby team file is
    // named, not launched; explicit `up` has its own initialization path.
    if (rootHidesNoManifest(root)) {
      const manifest = nearbyMeshManifest(cwd, root);
      throw new MeshTargetError("no-meshes", `no space is registered or prepared here for ${root}`, { root, ...(manifest ? { manifest } : {}) });
    }
    return localTarget(root, DEFAULT_SERVER, "local-space", flags.readOnly);
  }

  // Broker liveness and inventory narrow the fallback without changing the registry. Named targets
  // stay available to preflight, which can diagnose the requested record on its own.
  const candidates = meshes.filter((m) => !offline.has(m.space) && !flags.openInventory?.unserved.includes(m.space));
  if (candidates.length === 0) throw new MeshTargetError("no-meshes", "no mesh running");
  if (candidates.length === 1) return targetFromEntry(candidates[0], candidates[0].server, "registry", flags.readOnly);

  const unchecked = (m: MeshEntry) => m.unchecked && !flags.openInventory?.served.includes(m.space);
  const names = candidates.map((m) => `${m.space} (${m.root})${unchecked(m) ? " (not verified running)" : ""}`);
  const uncheckedCandidates = candidates.some(unchecked);
  const message = uncheckedCandidates ? "multiple spaces recorded; some are not verified running" : "multiple meshes running";
  throw new MeshTargetError("ambiguous-target", `${message}: ${names.join(", ")}`, {
    available: names,
    spaces: candidates.map((m) => m.space),
    ...(uncheckedCandidates ? { uncheckedCandidates } : {}),
  });
}
