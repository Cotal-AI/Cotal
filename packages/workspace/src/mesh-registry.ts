import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { writeSecretFile, writeSecretFileAtomic, writeSecretFileCreateOnly } from "@cotal-ai/core";
import { findCotalRoot, movedRootRemedy, spaceSegment, stackJournalRoot, userAuthStateDir } from "./auth-paths.js";
import { homeCotalDir } from "./cotal-home.js";
import { decodeLocalJson, prepareCotalHomeForWrite, protectedLocalDirectory } from "./protected-records.js";
import { holdsPrivately, keepPrivateDir } from "./private-dir.js";
import { migrateProjectTrust } from "./trusted-projects.js";
import { readLocalRecordSource, shellPath } from "./local-record-source.js";

export { homeCotalDir, userCotalDir } from "./cotal-home.js";

/**
 * The registry of meshes this machine can reach, so a `cotal spawn` from *any* directory can find
 * which mesh to join, with which creds and personas. One record per broker `cotal up` started here,
 * plus any an operator registered by hand with `cotal meshes add` — a mesh running on another
 * machine, which no local command could otherwise describe. {@link MeshEntry.origin} is which, and
 * decides what may delete the record without being told to.
 *
 * Stored as **one JSON file per mesh** (`~/.cotal/meshes/<space>.json`) rather than a single
 * `meshes.json`: concurrent `up`/`down` never read-modify-write the same file (no lost-update race),
 * a crash damages at most one entry, and it mirrors the existing per-process pid files under
 * `~/.cotal`. A separate `~/.cotal/current-mesh` holds the default space from any directory (the
 * kubectl `current-context` analogue).
 *
 * Each record stores the mesh's **root path**, not its secrets — trust material stays in that
 * project's `.cotal/auth`; the registry just makes it findable from elsewhere.
 */
export interface MeshEntry {
  /** The space name — also the registry filename stem. */
  space: string;
  /** The broker URL, e.g. `nats://127.0.0.1:4222`. */
  server: string;
  /** Absolute project root for this mesh's personas. Catalog credentials may remain at catalogRoot. */
  root: string;
  /** The machine-home catalog root that keeps a discovered space's provider-owned client material
   *  after its project root is bound elsewhere. Present only on catalog entries. An unbound catalog
   *  entry has `root === catalogRoot`; setup may move `root` to a project while this custody root and
   *  `userAuth.sentinelCredsPath` stay unchanged. */
  catalogRoot?: string;
  /** How the broker authenticates: static per-agent JWT creds (`auth`), none (`open`), or
   *  per-USER auth (`user`) — login + bearer through the space's auth service. `user` is its own
   *  connect path: it must never be treated as `auth` with missing creds, nor as `open`. */
  mode: "auth" | "open" | "user";
  /** The user-auth client metadata, present iff `mode === "user"` — how a connect from any
   *  directory on THIS machine finds the login target and exchange. Local operator config, not
   *  broker truth: it lives under the user's protected registry dir and is trusted the way the
   *  registry itself is; remote/cross-machine discovery is explicitly out of its scope. */
  userAuth?: UserAuthInfo;
  /** Closed space policy carried by a user-auth registration. Absent preserves the generic launch
   *  behavior; `events: "required"` forbids a connector session from joining without its event plane. */
  policy?: { events?: "required"; eventPayloads?: "withheld" };
  /** The host the operator bound this mesh to, when they bound it somewhere reachable (`up --host`).
   *  It is the manager's attach/console BIND address, and it is recorded because it is a DECISION,
   *  not a derivable fact: a broker dial address is deliberately not treated as a manager bind
   *  address (see the note in `Manager`'s constructor), so nothing downstream can reconstruct it.
   *  Every later manager launch for this mesh — same-root repair, adopting a preserved listener,
   *  a manifest deploy — reads it back, or the attach face silently reverts to loopback and remote
   *  `cotal attach` dies. Absent means the operator never asked for exposure: loopback, as before. */
  attachHost?: string;
  /**
   * The operator-set live-session ceiling for this mesh's manager (`cotal up --max-sessions` /
   * `cotal supervise --max-sessions`). Recorded because it is a DECISION, not a derivable fact:
   * the plane defaults to 64 when the option is omitted, and a
   * same-root repair, resume, or `spawn -f` that restarts the manager without this field silently
   * drops a raised ceiling back to 64. Absent means the operator never asked: the default stands.
   * The browser console opens one session per pane, so the right number is roughly agents × panes.
   */
  maxSessions?: number;
  /** The endpoints the operator asked the delivery daemon to serve (`cotal up --serve`). Recorded
   *  because it is a DECISION: a foreground restart of a dead daemon, a same-root repair, a resume
   *  and a refused `down --preserve` cut all relaunch the daemon without the operator's flags, and
   *  without this field each would silently stop serving what was asked for. Empty means that none was
   *  chosen. Absent means that nobody chose and no start served any. */
  serve?: string[];
  /** The JetStream file storage cap in bytes the running broker was started with (`cotal up
   *  --max-file-store`). `down --preserve-state` copies it into the preserved launch so the resume
   *  re-renders it, and a refresh compares a requested cap against it. Absent means the broker runs
   *  on nats-server's dynamic default. */
  maxFileStore?: number;
  /** The JetStream store directory the broker was started with (`cotal up --store-dir`, or the
   *  root's default), as a resolved absolute path. A same-root repair `up` reopens it; an explicit
   *  `--store-dir` that disagrees is refused. Absent means the record was written before this field
   *  existed, and a repair then opens the root's default store and says so. */
  storeDir?: string;
  /** Creation-pinned native members retained when the project folder is moved or deleted. */
  nativeHost?: string;
  nativeMembers?: { role: "manager" | "delivery" | "auth" | "broker"; process: { pid: number; token: string } }[];
  /** TLS-REQUIRED CLIENT INTENT: this broker serves TLS, so every first-party connection resolved
   *  through this record must REQUIRE it rather than merely tolerate it. Absent means no such
   *  decision was recorded (and is what any record written before this field means).
   *
   *  It is deliberately a bare flag and NOT the cert or key paths. Those live in the broker launch
   *  policy under the workspace root, because this record is machine-home state that feeds status
   *  output, join links and mesh messages — none of which should carry a path to a private key.
   *
   *  Why the flag has to exist at all, rather than clients inferring TLS from the broker: a NATS
   *  client that omits the requirement still CONNECTS to a TLS broker, by upgrading the same socket
   *  once it reads `tls_required` in the server's INFO. But that INFO is unauthenticated plaintext,
   *  so an on-path attacker can forge one without it — and a client with no requirement of its own
   *  will then send its credentials in the clear. The flag is what turns "encrypted if the server
   *  says so" into "encrypted or refuse". */
  tlsRequired?: boolean;
  /** Who put this record here — and therefore what may take it out. `up` (the default, and what any
   *  record written without the field is) means THIS machine started the mesh. A liveness verdict
   *  does not delete it: the record is the restart authority for this root, so a dead broker is
   *  reported `offline` until `cotal down` or `cotal meshes rm` names it. A mismatch (credentials
   *  rejected, mode flipped, or the root's on-disk auth now belonging to a different space) still
   *  drops an `up` record, because connecting through it would be wrong. `cotal down` / `cotal
   *  clean all` still drop it when they tear down this root, because `cotal up` writes it back.
   *  `manual` means an operator registered it by hand (`cotal meshes add`) — typically a mesh
   *  running on another machine, whose record nothing here can reconstruct.
   *
   *  A `manual` record is removed or downgraded only by an act that NAMES it, or by a launch that
   *  demonstrably BECOMES that mesh:
   *   - `cotal meshes rm` (drops it) and `cotal meshes add --force` (replaces it);
   *   - a `cotal up` that actually starts the broker for that same space, server and root — it now
   *     runs the mesh, so it claims the record and `cotal down` clears it again.
   *  Nothing else infers its way past: not the liveness sweep, not the classified preflight prune,
   *  not `cotal down` / `cotal clean all` sweeping a shared root, and not a `cotal up` REFRESH that
   *  merely found a broker already answering (it starts nothing, so it keeps the origin). A `cotal
   *  up` for that space anywhere else refuses outright rather than reclaim the name. */
  origin?: "up" | "manual" | "catalog";
  /** Opaque account key for a catalog-owned record. Present iff `origin === "catalog"`; it keeps
   *  two signed-in accounts at one IdP separate without persisting the subject in the registry. */
  catalogOwner?: string;
  /** Provider catalog metadata used only for display and snapshot reconciliation. */
  catalogId?: string;
  catalogSlug?: string;
  catalogName?: string;
  catalogKind?: string;
  catalogRole?: string;
  catalogFetchedAt?: string;
  catalogError?: string;
  /** Last successful or attempted trusted policy refresh for a pre-policy manual user registration. */
  policyCheckedAt?: string;
  /** Present and true when the operator EXPLICITLY accepted registering an overlay address that
   *  this build cannot encrypt (`--allow-unencrypted-overlay`). Recorded rather than inferred: the
   *  address class is re-derivable from `server`, but CONSENT is not, and a dial that happens long
   *  after the tunnel went down should be able to tell that a human agreed to the dependency
   *  rather than reading agreement out of an address. Absent means no such acceptance was given,
   *  which is every record written before the flag existed. */
  unencryptedOverlay?: boolean;
  /** Present and true when `space add --force` wrote the record without checking the broker, so its
   *  `mode` is what the operator gave, not what the broker was seen to enforce. Absent means it was
   *  checked, or the record predates this field. */
  unchecked?: boolean;
  /** ISO timestamp of when the record was written. */
  ts: string;
  /** This folder's completed legacy down kept the registration. The next up clears this receipt. */
  stoppedByDown?: true;
  /** The completed legacy down also confirmed the manager's shutdown with agent retirement. */
  stoppedWithAgents?: true;
}

/** Non-secret user-auth metadata on a {@link MeshEntry}. TRUST PINS and CONVENIENCE ENDPOINTS are
 *  deliberately separate fields: `idp` is what the operator pinned at `up --user-auth` time (the
 *  login/exchange trust config — error messages and login guidance use THIS); `endpoints` is where
 *  the local auth service happened to bind (runtime, may change across restarts, re-recorded by
 *  `up`). Nothing here is ever taken from a presented token or an unauthenticated response. */
export interface UserAuthInfo {
  /** The registered auth provider's name (registry key, e.g. `"cotal"`). */
  provider: string;
  /** The pinned IdP: the login target (`cotal login --idp <url>`) + exact issuer/audience pins. */
  idp: { url: string; issuer: string; audience: string };
  /** The auth service's exchange/JWKS base URL. For a LOCAL entry this is convenience, not trust
   *  (the service re-records it on every `up`). For a REMOTE entry ({@link UserAuthInfo.remote})
   *  it is a STATED TRUST POSITION: the operator pinned it at registration — there is no local
   *  `up` to re-derive it from — and registration verified it answers `/health` + `/jwks` with the
   *  pinned issuer. Required when `remote` is set; {@link assertUserAuthInfo} enforces that.
   *  `agentProvisioningUrl` is the deployment's remote agent-provisioning endpoint (U6) when it
   *  advertises one — where `cotal spawn` POSTs the login bearer to mint a managed agent in the
   *  owner's envelope. Optional: a mesh without one has no self-service remote spawn. */
  endpoints?: { url?: string; agentProvisioningUrl?: string; managerAuthorityUrl?: string };
  /** Present and `true` when this entry was registered for a mesh running elsewhere
   *  (`cotal meshes add --mode user`): its pins were SUPPLIED (bundle or discovery document), not
   *  established by a local `cotal up --user-auth`, so nothing on this machine can re-derive them
   *  and no local service re-records the endpoints. */
  remote?: true;
  /** Path to the 0600 file holding the sentinel creds for a remote entry — the PATH, never the
   *  blob: this registry file is echoed by `cotal meshes` and `status`, so inline secret material
   *  would land on the operator's screen and in every copy of the record. The file lives under
   *  the entry's own root (its space-scoped user-auth state dir). */
  sentinelCredsPath?: string;
}

/** Runtime-validate a provider's opaque `publicAuth` blob into a {@link UserAuthInfo} — the
 *  workstation layer owns this shape (core stays IdP-agnostic), so the boundary where an
 *  arbitrary provider's metadata enters the registry is checked here, fail-loud. */
export function assertUserAuthInfo(v: unknown): UserAuthInfo {
  const o = v as UserAuthInfo;
  if (o === null || typeof o !== "object" || typeof o.provider !== "string" || !o.provider)
    throw new Error("auth provider publicAuth: a provider name is required");
  if (o.idp === null || typeof o.idp !== "object" || typeof o.idp.url !== "string" || !o.idp.url ||
      typeof o.idp.issuer !== "string" || !o.idp.issuer || typeof o.idp.audience !== "string" || !o.idp.audience)
    throw new Error("auth provider publicAuth: idp { url, issuer, audience } trust pins are required");
  if (o.endpoints !== undefined && (o.endpoints === null || typeof o.endpoints !== "object" ||
      (o.endpoints.url !== undefined && typeof o.endpoints.url !== "string") ||
      (o.endpoints.agentProvisioningUrl !== undefined && typeof o.endpoints.agentProvisioningUrl !== "string") ||
      (o.endpoints.managerAuthorityUrl !== undefined && typeof o.endpoints.managerAuthorityUrl !== "string")))
    throw new Error("auth provider publicAuth: endpoints, when present, must be { url?: string, agentProvisioningUrl?: string, managerAuthorityUrl?: string }");
  if (o.remote !== undefined && o.remote !== true)
    throw new Error("auth provider publicAuth: remote, when present, must be exactly true");
  if (o.sentinelCredsPath !== undefined && (typeof o.sentinelCredsPath !== "string" || !o.sentinelCredsPath))
    throw new Error("auth provider publicAuth: sentinelCredsPath, when present, must be a non-empty path (the 0600 file, never the blob)");
  // A remote entry's endpoints are its trust position, not a convenience: nothing local can
  // re-derive them, so an entry claiming remote without a pinned exchange URL is unusable and
  // must fail here rather than at the first connect.
  if (o.remote === true && !o.endpoints?.url)
    throw new Error("auth provider publicAuth: a remote entry requires a pinned endpoints.url (the exchange base verified at registration)");
  return { provider: o.provider, idp: { url: o.idp.url, issuer: o.idp.issuer, audience: o.idp.audience },
    ...(o.endpoints ? { endpoints: {
      ...(o.endpoints.url ? { url: o.endpoints.url } : {}),
      ...(o.endpoints.agentProvisioningUrl ? { agentProvisioningUrl: o.endpoints.agentProvisioningUrl } : {}),
      ...(o.endpoints.managerAuthorityUrl ? { managerAuthorityUrl: o.endpoints.managerAuthorityUrl } : {}),
    } } : {}),
    ...(o.remote === true ? { remote: true } : {}),
    ...(o.sentinelCredsPath ? { sentinelCredsPath: o.sentinelCredsPath } : {}) };
}

/** Why `COTAL_HOME` can hold no record, or undefined when it is unset, a directory, or not created
 *  yet. A file, or a path under one, can never be read or written as the machine-home dir. */
export function cotalHomeProblem(): string | undefined {
  const home = process.env.COTAL_HOME;
  if (!home) return undefined;
  try {
    if (statSync(home).isDirectory()) return undefined;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOTDIR") return undefined;
  }
  return `COTAL_HOME ${home} is not a directory, so it can hold no Cotal records`;
}

/** The variables {@link homeCotalDir} falls back to on `platform` when `COTAL_HOME` is unset:
 *  `homedir()` reads `HOME` on POSIX, and Windows reads `LOCALAPPDATA`, then `USERPROFILE`. */
export function homeCotalDirFallbacks(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === "win32" ? ["LOCALAPPDATA", "USERPROFILE"] : ["HOME"];
}

/** Directory holding the per-mesh registry files (`~/.cotal/meshes`). */
export function meshesDir(): string {
  return join(homeCotalDir(), "meshes");
}

/** The canonical registry filename for a space: the workspace-wide injective `space.<hex>` segment
 *  (see {@link spaceSegment}). Raw `encodeURIComponent` stems preserved ASCII case, so on a
 *  case-insensitive filesystem two case-differing spaces addressed ONE registry file and the
 *  second `up` silently swallowed the first mesh's record. The space's real name is authoritative
 *  in the document; the filename only locates it. */
function meshFileName(space: string): string {
  return `${spaceSegment(space)}.json`;
}

/** The registry file that holds a space's registration. */
export function meshFile(space: string): string {
  return join(meshesDir(), meshFileName(space));
}

/** Read an exact canonical registration from a home already resolved by the caller. */
export function readProtectedMeshAt(home: string, space: string): MeshEntry | undefined {
  const dir = join(home, "meshes");
  protectedLocalDirectory(dir);
  const file = join(dir, meshFileName(space));
  const bytes = readLocalRecordSource(file, undefined, true);
  if (!bytes) return undefined;
  const entry = decodeLocalJson(bytes) as MeshEntry;
  assertMeshEntryShape(entry, file);
  if (entry.space === space) return entry;
}

/** Every PRE-HEX registry file (`<encodeURIComponent>.json` stems from older builds), by the space it
 *  records. Matched by each document's own `space` - never by decoding the filename, which would
 *  case-fold on this filesystem - so a legacy record can neither shadow nor resurrect a mesh the
 *  canonical file no longer records. A file that cannot be read or parsed is left for {@link loadMeshes}
 *  to refuse by name. The scan reads every record, so a batch shares one. Only an absent registry
 *  directory has nothing to sweep: one that cannot be listed throws, because a skipped sweep would
 *  let a pre-hex record outlive the write or removal its caller just made. */
function legacyMeshFiles(): Map<string, string[]> {
  const bySpace = new Map<string, string[]>();
  let files: string[];
  try {
    files = readdirSync(meshesDir());
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return bySpace; // no registry yet
    throw e;
  }
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    try {
      const { space } = JSON.parse(readFileSync(join(meshesDir(), f), "utf8")) as MeshEntry;
      if (f !== meshFileName(space)) bySpace.set(space, [...(bySpace.get(space) ?? []), f]);
    } catch {
      /* unreadable or unparseable stray - not provably a record of any space, leave it */
    }
  }
  return bySpace;
}

/** Remove the {@link legacyMeshFiles} that record one of `spaces`. Each one parsed as a record of its
 *  space, so one that cannot be unlinked throws: left in place, it would list a removed mesh again. */
function removeLegacyMeshFiles(spaces: Iterable<string>, legacy: ReadonlyMap<string, readonly string[]>): void {
  for (const space of spaces) {
    for (const f of legacy.get(space) ?? []) {
      const file = join(meshesDir(), f);
      try {
        rmSync(file, { force: true });
      } catch (e) {
        throw new Error(`the pre-hex registry record ${file} still records ${space} and could not be removed: ${(e as Error).message}`, { cause: e });
      }
    }
  }
}

function currentFile(): string {
  return join(homeCotalDir(), "current-mesh");
}

/** Record (or refresh) a running mesh — atomic write, 0600 (the file points at a secrets dir). */
export function recordMesh(m: MeshEntry): void {
  recordMeshes([m]);
}

/** {@link recordMesh} for several meshes, with one pre-hex sweep for the whole batch. Each entry is
 *  written as `entries` yields it, before the next is pulled, so a generator can check each space
 *  against the registry just before its write. An entry that is recorded just like this already is left
 *  as it is. An empty batch touches nothing. */
export function recordMeshes(entries: Iterable<MeshEntry>): void {
  const spaces = new Set<string>();
  for (const m of entries) {
    // The filenames in here ARE the space names, so a world-traversable dir would leak them to other
    // local users even though the file contents are private. Keep the dir readable only by us
    // (0700 POSIX / hardened ACL win32).
    prepareCotalHomeForWrite();
    migrateProjectTrust(true);
    keepPrivateDir(meshesDir());
    const file = meshFile(m.space), text = JSON.stringify(m, null, 2);
    spaces.add(m.space);
    if (holdsPrivately(file, text)) continue;
    // Per-process temp name so two concurrent `up`s for the same space can't stomp each other's
    // half-written file before the rename.
    const tmp = `${file}.${process.pid}.tmp`;
    writeSecretFile(tmp, text); // hardened before rename; rename preserves the ACL/mode
    renameSync(tmp, file); // atomic replace — a reader never sees a half-written record
  }
  if (spaces.size > 0) removeLegacyMeshFiles(spaces, legacyMeshFiles()); // a pre-hex record for these spaces must not survive as a duplicate
}

/** Drop a mesh from the registry (on `cotal down` / a stale-entry prune). Absent ⇒ no-op. */
export function removeMesh(space: string): void {
  removeMeshes([space]);
}

/** {@link removeMesh} for several meshes, with one pre-hex scan for the whole batch. Each mesh is
 *  removed with its pre-hex records as `spaces` yields it, before the next is pulled, so a generator
 *  can act on each removal before the next one. An empty batch touches nothing. */
export function removeMeshes(spaces: Iterable<string>): void {
  let legacy: Map<string, string[]> | undefined;
  for (const space of spaces) {
    rmSync(meshFile(space), { force: true });
    removeLegacyMeshFiles([space], (legacy ??= legacyMeshFiles())); // else a pre-hex record would resurrect the mesh in every listing
  }
}

/**
 * Drop a mismatched `up` record (including a pre-origin record). Returns whether it was removed.
 * Call only after a credentials, mode, or on-disk space mismatch. A liveness miss is reported as
 * `offline` without calling this helper. Manual and catalog records are never auto-pruned.
 * Explicit removal belongs to {@link removeMesh} (`cotal meshes rm` / `cotal down`).
 */
export function pruneMesh(space: string): boolean {
  const m = findMesh(space);
  if (!m || m.origin === "manual" || m.origin === "catalog") return false;
  removeMesh(space);
  return true;
}

/** The host and port a broker address names, as one comparable key, whatever its scheme and
 *  whether its port is written out. `NATS://127.0.0.1:4222/` and `nats://127.0.0.1:4222` reach the
 *  same listener, so both answer `127.0.0.1:4222`, and so does an address with no port, which takes
 *  the NATS default. `undefined` for an address this cannot take apart, such as a list or a record
 *  written by hand that is not a URL: a caller comparing addresses skips it rather than reading a
 *  throw as a conflict. */
export function brokerAddressKey(server: string): string | undefined {
  let address: URL;
  try { address = new URL(server); } catch { return undefined; }
  if (!address.hostname) return undefined;
  return `${address.hostname}:${address.port || "4222"}`;
}

/** Normalize harmless URL spelling without changing the broker's transport or TLS intent. */
export function brokerUrlKey(server: string): string {
  try {
    const url = new URL(server);
    if (url.pathname === "/") url.pathname = "";
    return url.href;
  } catch {
    return server;
  }
}

/** Canonicalize a project root for comparison. A recorded root is whatever spelling `cotal up` was
 *  run under, so the same directory reaches us by several names: a symlinked root (macOS `/var` →
 *  `/private/var`) or, on Windows, an 8.3 short name (`C:\Users\RUNNER~1\…`) — `process.cwd()` keeps
 *  the short form there rather than expanding it. realpath collapses both. Falls back to `resolve`
 *  for a root that no longer exists on disk. */
export function canonicalRoot(p: string): string {
  try { return realpathSync.native(p); } catch { return resolve(p); }
}

/** When this folder holds the records of `space`, started in `recordedRoot`, and was moved away from
 *  there: the sentence that says so and the way back. Only a folder whose stack journal names that
 *  root was moved from it. */
export function movedProject(space: string, recordedRoot: string): { message: string; remedy: string; target: { root: string; recordedRoot: string } } | undefined {
  const here = findCotalRoot();
  if (canonicalRoot(here) === canonicalRoot(recordedRoot) || stackJournalRoot(here) !== recordedRoot) return undefined;
  return { message: `mesh "${space}" was started in ${recordedRoot}, and this folder ${here} holds its records, so this folder was moved from there`, remedy: movedRootRemedy(recordedRoot), target: { root: here, recordedRoot } };
}

/** Every registry entry recorded for THIS project root, matched {@link canonicalRoot}-wise so a
 *  differently-spelled root still matches. The root is the only sound key for a local operation on
 *  an OPEN mesh, which has no auth material to resolve its space NAME from — that would fall back
 *  to the default space and hit an unrelated mesh's entry. Anything comparing a live root against
 *  the registry must go through here: a raw `===` silently misses, which for a safety check (e.g.
 *  `cotal clean`'s reachable-broker refusal) reads as "no mesh recorded" and lets it proceed. */
export function meshesForRoot(root: string): MeshEntry[] {
  const rootKey = canonicalRoot(root);
  return loadMeshes().filter((m) => canonicalRoot(m.root) === rootKey);
}

/** {@link removeMeshes}, clearing the `current` pointer once the entry it names is removed, unless
 *  it names `keep`. An empty batch touches nothing. */
function removeMeshesReleasingCurrent(spaces: readonly string[], keep?: string): void {
  // Cleared right after its own entry, so a pointer that cannot be cleared stops the batch before the next
  // removal. Read per entry: a concurrent `cotal use` can move the pointer while the batch runs.
  function* releasing(): Generator<string> {
    for (const space of spaces) {
      yield space;
      if (space !== keep && getCurrent() === space) clearCurrent();
    }
  }
  removeMeshes(releasing());
}

/**
 * Drop the entries recorded for THIS project root because the mesh they describe was just stopped
 * or wiped (`cotal down` / `cotal clean all`), releasing the `current` pointer if it names one.
 * `keep` names a space the caller records again as prepared, as a controller stack's `down` does:
 * a selection naming it stays, so the next bare command refuses that stopped space rather than
 * falling through to another one. `retain` names a space whose registration stays, with a selection
 * naming it, as a legacy `down` keeps one that {@link keepsRegistration}. Returns the removed space
 * names.
 *
 * OPERATOR-REGISTERED entries are skipped. The root is shared, not owned: `cotal meshes add`
 * defaults `--root` to the project you run it in, so registering a mesh that runs elsewhere from
 * inside your own project files both records under one root. Tearing down THIS project's mesh says
 * nothing about the remote one, and deleting its record here is the unrecoverable case (`down` can
 * rewrite what `up` wrote; nothing rewrites a hand-registered record). `cotal meshes rm` is how one
 * of those leaves.
 */
export function removeMeshesByRoot(root: string, keep?: string, retain?: string): string[] {
  const removed = localMeshesForRoot(root).map((m) => m.space).filter((space) => space !== retain);
  removeMeshesReleasingCurrent(removed, keep);
  return removed;
}

/** Whether a stack's `down` keeps this registration: a space named after its own folder stays
 *  registered while stopped, so the name stays that folder's and another folder's bare `up` cannot
 *  take it. `space forget` frees it. */
export function keepsRegistration(entry: Pick<MeshEntry, "space" | "root">): boolean {
  return entry.space === basename(canonicalRoot(entry.root));
}

/** The entries this root actually RUNS — what a local teardown or wipe may act on. The complement
 *  of the skip in {@link removeMeshesByRoot}, exported so a caller that guards on "is this root's
 *  mesh still live" asks about its OWN mesh: a hand-registered record co-rooted here points at a
 *  broker on another machine, which the operator cannot stop and must not be blocked by. */
export function localMeshesForRoot(root: string): MeshEntry[] {
  return meshesForRoot(root).filter((m) => m.origin !== "manual" && m.origin !== "catalog");
}

/** Remove only the discovered entries owned by one proved account. This registry-only API does
 *  not delete credentials. Sign-out and account switches use {@link removeCatalogAccount}. */
export function removeCatalogMeshes(ownerKey: string): string[] {
  const removed = loadMeshes().filter((m) => m.origin === "catalog" && m.catalogOwner === ownerKey).map((m) => m.space);
  removeMeshesReleasingCurrent(removed);
  return removed.sort();
}

/** A discovered space's sentinel credential file that {@link removeCatalogAccount} did not delete. */
export interface KeptCatalogCredential {
  readonly space: string;
  readonly path: string;
  /** Why the file stays: an errno code such as `EACCES`, or what was found at the path instead. */
  readonly reason: string;
}

function catalogCredentialPath(path: string): string {
  try { return realpathSync.native(path); }
  catch { return resolve(path); }
}

/** Remove one account's discovered registrations on sign-out or account switch. Delete unshared
 *  sentinel files before removing the registrations, so a crash between the two steps does not
 *  leave a credential without a registration that names it. A file that cannot be deleted is
 *  returned for the caller to report, and its registration is still removed. Manual and local entries stay. */
export function removeCatalogAccount(ownerKey: string, options?: { readonly readableOnly?: boolean; readonly spaces?: ReadonlySet<string> }): { removed: string[]; credentialsKept: KeptCatalogCredential[] } {
  const entries = options?.readableOnly ? readMeshRegistry().entries : loadMeshes();
  const owned = entries.filter((m) => m.origin === "catalog" && m.catalogOwner === ownerKey && (!options?.spaces || options.spaces.has(m.space)));
  const removing = new Set(owned);
  const retainedPaths = new Set(entries.flatMap((m) => {
    const path = m.userAuth?.sentinelCredsPath;
    return !removing.has(m) && typeof path === "string" ? [catalogCredentialPath(path)] : [];
  }));
  const credentialsKept = owned.flatMap((m) => {
    const path = m.userAuth?.sentinelCredsPath;
    if (typeof path === "string" && retainedPaths.has(catalogCredentialPath(path))) return [];
    const kept = removeCatalogCredential(m, ownerKey);
    return kept ? [kept] : [];
  });
  const removed = owned.map((m) => m.space);
  removeMeshesReleasingCurrent(removed);
  return { removed: removed.sort(), credentialsKept };
}

/** The partial outcome of a sign-in that replaced an account but could not delete some of that
 *  account's discovered-space credential files. The session and the registrations are already
 *  switched, so only the named files are left to remove. */
export function keptCatalogCredentials(kept: readonly KeptCatalogCredential[]): { message: string; remedy: string } {
  const files = kept.map((k) => `${k.path} (${k.space}: ${k.reason})`).join(", ");
  return {
    message: `signed in, but ${kept.length === 1 ? "a credential file" : `${kept.length} credential files`} of the previous account's discovered spaces could not be deleted: ${files}`,
    remedy: "delete each file named; the previous account's registrations are already removed",
  };
}

/** Delete only a regular sentinel inside this space's catalog custody, with no links below the account folder.
 *  A transferred registration may still point to the canonical sentinel under its first owner key. */
function removeCatalogCredential(entry: MeshEntry, ownerKey: string): KeptCatalogCredential | undefined {
  const path = entry.userAuth?.sentinelCredsPath;
  if (path === undefined) return undefined;
  const kept = (reason: string): KeptCatalogCredential => ({ space: entry.space, path, reason });
  try {
    const catalog = resolve(homeCotalDir(), "catalog");
    const custodyRoot = entry.catalogRoot ?? entry.root;
    const custody = userAuthStateDir(custodyRoot, entry.space, { readOnly: true });
    if (!resolve(path).startsWith(resolve(custody) + sep)) return kept("it is outside the space's catalog credential folder");
    const parent = resolve(dirname(path));
    let account = join(catalog, ownerKey);
    let below = relative(account, parent);
    if (below === ".." || below.startsWith(`..${sep}`) || isAbsolute(below)) {
      const [priorKey = "", slug, ...rest] = relative(catalog, resolve(custodyRoot)).split(sep);
      if (!entry.catalogRoot || !/^[a-f0-9]{64}$/.test(priorKey) || slug !== encodeURIComponent(entry.space) || rest.length || path !== join(resolve(custody), "sentinel.creds"))
        return kept("it is outside this account's catalog folder");
      account = join(catalog, priorKey);
      below = relative(account, parent);
    }
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isFile()) return kept(stat.isSymbolicLink() ? "it is a symbolic link" : "it is not a regular file");
    if (realpathSync(dirname(path)) !== join(realpathSync(account), below)) return kept("a folder above it is a symbolic link");
    rmSync(path);
    return undefined;
  } catch (e) {
    return kept((e as NodeJS.ErrnoException).code ?? (e as Error).message);
  }
}

/** Validate one parsed registry document as a {@link MeshEntry} a consumer can actually use, or
 *  throw naming the file. Required are the fields every consumer dereferences blindly — the
 *  renderer pads `server`/`mode` (a missing one was the `reading 'length'` TypeError), the target
 *  resolver dials `server`, the sweep probes `server` under `root`, and every keyed API addresses
 *  the record by `space`. Enum fields must hold a value this build understands, and `space` must be
 *  one the keyed namespaces can address at all ({@link spaceSegment} refuses `.`/`..` and
 *  ill-formed Unicode, so a record carrying those could be listed but never removed or re-recorded).
 *
 *  REFUSED, never repaired: inventing a server would send credentials at whatever address a guess
 *  produced. REFUSED, never skipped: a skipped record is invisible to `cotal meshes` AND to
 *  `cotal meshes rm`, so the operator could neither see it nor remove it by name — the only honest
 *  answer is the file's own name. */
const MESH_REGISTRY_ERROR = "cotal:workspace:mesh-registry-error";

/** A registry file that exists and could not be read or used. `file` names it, and `message` is the
 *  sentence the CLI prints. */
export class MeshRegistryError extends Error {
  /** Brand for cross-package-safe detection, as {@link isMeshRegistryError} reads it. */
  readonly brand = MESH_REGISTRY_ERROR;
  readonly file: string;
  /** A one-line account for a refusal, repeating no stored value, when calling the file an unreadable
 *  registry record would not fit. */
  readonly summary?: string;
  /** The step that clears it, when it is not the restore or remove a damaged record takes. */
  readonly remedy?: string;
  /** Set when this account may not read the file, which is then intact as far as anyone knows. */
  readonly refusal?: "PERMISSION_DENIED";
  /** The record path is occupied by a directory, not a removable record file. */
  readonly recordDirectory?: true;
  constructor(file: string, message: string, options?: { cause?: unknown; summary?: string; remedy?: string; refusal?: "PERMISSION_DENIED"; recordDirectory?: true }) {
    super(message, options);
    this.name = "MeshRegistryError";
    this.file = file;
    this.summary = options?.summary;
    this.remedy = options?.remedy;
    this.refusal = options?.refusal;
    this.recordDirectory = options?.recordDirectory;
  }
}

/** A directory at a record path must be moved aside intact before restoring a record. */
export function registryRecordDirectory(file: string, cause: unknown): MeshRegistryError {
  const summary = `${file} is a directory, not a space record file`;
  const remedy = `move the directory ${shellPath(file)} aside to an unused path, then restore the record from backup if available`;
  return new MeshRegistryError(file, `${summary} - ${remedy}`, { cause, summary, remedy, recordDirectory: true });
}

/** Detect a {@link MeshRegistryError} without `instanceof`, which two installed copies of this
 *  package would break. */
export function isMeshRegistryError(e: unknown): e is MeshRegistryError {
  return typeof e === "object" && e !== null && (e as { brand?: unknown }).brand === MESH_REGISTRY_ERROR;
}

function assertMeshEntryShape(entry: MeshEntry, file: string): void {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry))
    throw new MeshRegistryError(file, `${file} is not a usable mesh record: the document is not an object - restore the record or remove it`);
  const missing = (["space", "server", "root", "mode", "ts"] as const).filter(
    (k) => typeof (entry as unknown as Record<string, unknown>)[k] !== "string" || ((entry as unknown as Record<string, unknown>)[k] as string).length === 0,
  );
  if (missing.length > 0)
    throw new MeshRegistryError(file, `${file} is not a usable mesh record: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing - restore the record or remove it`);
  if (entry.mode !== "auth" && entry.mode !== "open" && entry.mode !== "user")
    throw new MeshRegistryError(file, `${file} is not a usable mesh record: mode "${entry.mode}" is not one of auth, open, user - restore the record or remove it`);
  if (entry.origin !== undefined && entry.origin !== "up" && entry.origin !== "manual" && entry.origin !== "catalog")
    throw new MeshRegistryError(file, `${file} is not a usable mesh record: origin "${entry.origin}" is not one of up, manual, catalog - restore the record or remove it`);
  if (entry.catalogRoot !== undefined && (entry.origin !== "catalog" || typeof entry.catalogRoot !== "string" || entry.catalogRoot.length === 0 || !isAbsolute(entry.catalogRoot)))
    throw new MeshRegistryError(file, `${file} is not a usable mesh record: catalogRoot is valid only as a non-empty absolute path on a catalog entry - restore the record or remove it`);
  if (entry.storeDir !== undefined && (typeof entry.storeDir !== "string" || entry.storeDir.length === 0 || !isAbsolute(entry.storeDir)))
    throw new MeshRegistryError(file, `${file} is not a usable mesh record: storeDir "${entry.storeDir}" is not a non-empty absolute path - restore the record or remove it`);
  if (entry.nativeMembers !== undefined && (!Array.isArray(entry.nativeMembers) || entry.nativeMembers.length > 4 || entry.nativeMembers.some((member) =>
    !member || !["manager", "delivery", "auth", "broker"].includes(member.role) || !member.process || !Number.isSafeInteger(member.process.pid) || member.process.pid <= 0 || typeof member.process.token !== "string" || member.process.token.length === 0)))
    throw new MeshRegistryError(file, `${file} has invalid native stack process identities - restore the record before stopping its stack`);
  try {
    spaceSegment(entry.space);
  } catch (e) {
    throw new MeshRegistryError(file, `${file} is not a usable mesh record: ${(e as Error).message}`);
  }
}

/** All currently-recorded meshes, refusing a record this build cannot use BY NAME rather than
 *  rendering or skipping it. One record per space: if a pre-hex legacy file and the canonical
 *  `space.<hex>` file both name the same space (a crash between {@link recordMesh}'s write and its
 *  legacy sweep), the canonical one wins — it is the newer scheme's write. A registry file that
 *  does not parse or does not carry the {@link MeshEntry} shape throws naming the file; the CLI
 *  renders that as one `✗` line, so the operator reads WHICH record is wrong instead of a
 *  TypeError from the renderer (or a silently `undefined` column in `status`). Only an absent
 *  registry directory is an empty registry: one that exists but cannot be read throws, because
 *  callers act on "no meshes recorded" and an unread registry has not shown that. A record
 *  removed between listing and reading is absent, not damaged. */
export function loadMeshes(): MeshEntry[] {
  const { entries, unusable } = readMeshRegistry();
  if (unusable[0]) throw unusable[0];
  return entries;
}

/** The registry as {@link loadMeshes} reads it, except that each record this build cannot use is
 *  returned beside the usable ones instead of thrown, so a report can name it and still list the
 *  rest. A registry directory that exists and cannot be read throws a {@link MeshRegistryError}. */
export function readMeshRegistry(): { entries: MeshEntry[]; unusable: MeshRegistryError[] } {
  const dir = meshesDir();
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { entries: [], unusable: [] }; // no registry yet
    if (code === "EACCES" || code === "EPERM") {
      const summary = `this account cannot list the mesh registry directory ${dir} (${code})`;
      const remedy = `restore this account's access to list and enter ${shellPath(dir)}, then retry. The registrations are kept.`;
      throw new MeshRegistryError(dir, `${summary}. ${remedy}`, { cause: e, summary, remedy, refusal: "PERMISSION_DENIED" });
    }
    throw new MeshRegistryError(dir, `the mesh registry ${dir} could not be read: ${(e as Error).message}`, { cause: e });
  }
  const bySpace = new Map<string, { entry: MeshEntry; canonical: boolean }>();
  const unusable: MeshRegistryError[] = [];
  for (const f of files.sort()) {
    let entry: MeshEntry | undefined;
    try {
      entry = readMeshFile(join(meshesDir(), f));
    } catch (e) {
      if (!isMeshRegistryError(e)) throw e;
      unusable.push(e);
      continue;
    }
    if (entry === undefined) continue;
    // Safe unguarded: readMeshFile's shape check ran `space` through `spaceSegment`, which is the
    // only throw site of `meshFileName`.
    const canonical = f === meshFileName(entry.space);
    const prev = bySpace.get(entry.space);
    if (!prev || (canonical && !prev.canonical)) bySpace.set(entry.space, { entry, canonical });
  }
  return { entries: [...bySpace.values()].map((v) => v.entry), unusable };
}

function readMeshFile(file: string): MeshEntry | undefined {
  let entry: MeshEntry;
  try {
    entry = JSON.parse(readFileSync(file, "utf8")) as MeshEntry;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "EISDIR") throw registryRecordDirectory(file, e);
    if (code === "EACCES" || code === "EPERM") {
      const summary = `mesh registry file ${file} cannot be read by this account`;
      const remedy = `restore read access to ${shellPath(file)}, then try again. The record is kept.`;
      throw new MeshRegistryError(file, `${summary}. ${remedy}`, { cause: e, summary, remedy, refusal: "PERMISSION_DENIED" });
    }
    // No fallback: the writer is tmp-file + atomic rename, so an unparseable .json here is a
    // damaged or foreign document, and skipping it would hide it from `meshes rm` too.
    throw new MeshRegistryError(file, `${file} does not parse as a mesh record (${e instanceof Error ? e.message : String(e)}) - restore it from backup or remove it`, { cause: e });
  }
  assertMeshEntryShape(entry, file);
  return entry;
}

export function findMesh(space: string): MeshEntry | undefined {
  return loadMeshes().find((m) => m.space === space);
}

/** The record `space`'s canonical file holds, in one read and without the rest of the registry. A
 *  pre-hex record is visible only to {@link findMesh}; a pre-hex file can also carry this name for
 *  another space, which is not this space's record. */
export function readMesh(space: string): MeshEntry | undefined {
  const file = meshFile(space);
  if (!existsSync(file)) return undefined;
  const entry = readMeshFile(file);
  return entry?.space === space ? entry : undefined;
}

/** Each file that records `space`, as it stands: the canonical one and every pre-hex one. */
function recordedSources(space: string): string[] {
  return [meshFile(space), ...(legacyMeshFiles().get(space) ?? []).map((f) => join(meshesDir(), f))].flatMap((file) => {
    try { return [readFileSync(file, "utf8")]; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  });
}

const sourceDigest = (source: string): string => createHash("sha256").update(source).digest("hex");

/** The sha256 of `space`'s record. Undefined where there is none, and where two files record it and differ. */
export function meshRecordDigest(space: string): string | undefined {
  const digests = new Set(recordedSources(space).map(sourceDigest));
  return digests.size === 1 ? [...digests][0] : undefined;
}

/** Copy the record that `digest` names beside itself, before another one takes its name. The copy doesn't end in `.json`, so no list
 *  shows it. Returns its path, or undefined where `space`'s record is any other. */
export function keepMeshAside(space: string, digest: string): string | undefined {
  const sources = recordedSources(space);
  if (sources.length === 0 || sources.some((source) => sourceDigest(source) !== digest)) return undefined;
  prepareCotalHomeForWrite();
  keepPrivateDir(meshesDir());
  const copy = `${meshFile(space)}.aside.${randomUUID()}`;
  writeSecretFileCreateOnly(copy, sources[0]!);
  return copy;
}

/** The default mesh's space name, set by `cotal use` (and by the first `cotal up`). Undefined when
 *  unset or empty. The pointer can dangle (its mesh went down); callers treat a `findMesh` miss as
 *  "no current". */
export function getCurrent(): string | undefined {
  try {
    return readCurrent();
  } catch {
    return undefined;
  }
}

/** {@link getCurrent}, except that only an absent pointer is "unset": one that exists and cannot be
 *  read, or is empty, throws a {@link MeshRegistryError} naming it, for a report that must not show it
 *  as unset. {@link setCurrent} writes a name and {@link clearCurrent} removes the file, so an empty
 *  pointer is damage, not a cleared selection. */
export function readCurrent(): string | undefined {
  return readCurrentSelection()?.space;
}

/** How the current space was selected. Legacy bare-name pointers record explicit intent. */
export interface CurrentSelection {
  readonly space: string;
  readonly source: "explicit" | "adopted";
}

const installCustodyRead = new AsyncLocalStorage<true>();

/** Read install-wide Manager custody without making a damaged space selection a prerequisite. */
export function withInstallCustodyRead<T>(read: () => T, installWide = true): T {
  return installWide ? installCustodyRead.run(true, read) : read();
}

/** Read the bare-name pointer and its optional matching adoption marker. */
export function readCurrentSelection(): CurrentSelection | undefined {
  try { return readSavedSelection(); }
  catch (error) {
    if (installCustodyRead.getStore() && isMeshRegistryError(error)) return undefined;
    throw error;
  }
}

const resetSelection = "clear the selection with `cotal use --clear`, or select a known space again";

function readSelectionFile(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8").trim();
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    const summary = `${file} could not be read: ${(cause as Error).message}`;
    if (code === "EACCES" || code === "EPERM") {
      const remedy = `restore this account's read access to ${shellPath(file)}, then retry. The selection is kept.`;
      throw new MeshRegistryError(file, `${summary}. ${remedy}`, { cause, summary, remedy, refusal: "PERMISSION_DENIED" });
    }
    throw new MeshRegistryError(file, summary, { cause, summary, remedy: resetSelection });
  }
}

function readSavedSelection(): CurrentSelection | undefined {
  const file = currentFile(), space = readSelectionFile(file);
  if (space === undefined) return undefined;
  if (!space) {
    const summary = `${file} is empty - select a mesh with \`cotal use <space>\` or remove the file`;
    throw new MeshRegistryError(file, summary, { summary, remedy: resetSelection });
  }
  return { space, source: readSelectionFile(`${file}.adopted`) === space ? "adopted" : "explicit" };
}

/** Record a selection made by the person, including promotion of an adopted selection. */
export function setCurrent(space: string): void {
  writeCurrentSelection(space, "explicit");
}

/** Record an automatic selection, which does not override another project's running space. */
export function setAdoptedCurrent(space: string): void {
  writeCurrentSelection(space, "adopted");
}

function writeCurrentSelection(space: string, source: CurrentSelection["source"]): void {
  if (!space.trim()) throw new Error("a selection needs a space name");
  prepareCotalHomeForWrite();
  const file = currentFile();
  removeSelectionRecord(`${file}.adopted`);
  const prior = lstatSync(file, { throwIfNoEntry: false });
  if (prior?.isDirectory()) removeSelectionRecord(file);
  try { writeSecretFile(file, space); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EACCES" || source !== "explicit" || !prior?.isFile() ||
        (process.getuid !== undefined && prior.uid !== process.getuid())) throw error;
    writeSecretFileAtomic(file, space);
  }
  if (source === "adopted") writeSecretFile(`${file}.adopted`, space);
}

export function clearCurrent(): void {
  removeSelectionRecord(`${currentFile()}.adopted`);
  removeSelectionRecord(currentFile());
}

/** A directory at a record path belongs aside, not in a recursive deletion. */
function removeSelectionRecord(file: string): void {
  try { rmSync(file, { force: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_FS_EISDIR" || !lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) throw error;
    prepareCotalHomeForWrite();
    renameSync(file, `${file}.corrupt.${randomUUID()}`);
  }
}
