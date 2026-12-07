import { join, resolve } from "node:path";
import { isCredentialTransportUrl, mkSecretDir, registry, resolveAuthProvider, writeSecretFileAtomic, type AuthProvider, type AuthSpaceCatalogAccount, type AuthSpaceCatalogResult, type FlagSpec, type FlagValues, type ParsedArgs, type SpaceCatalogConsumer } from "@cotal-ai/core";
import {
  CommandFailure,
  checkIdpUrl,
  clearCurrent,
  codeSpan,
  getCurrent,
  homeCotalDir,
  cloudAliasOwnerKeys,
  cloudAliasRegistration,
  cloudSuccessorOwnerKey,
  jsonFlag,
  plainFlag,
  presentationOf,
  writeResult,
  type Cell,
  type OutputWarning,
  type Report,
  loadMeshes,
  meshFile,
  readMesh,
  readMeshRegistry,
  recordMeshes,
  removeMeshes,
  resolveMeshTarget,
  userAuthStateDir,
  withProjectTrustMigration,
  type MeshEntry,
  type RefusalCode,
} from "@cotal-ai/workspace";
import { shellWord } from "../lib/endpoint-errors.js";
import { displayCmd } from "../lib/self-exec.js";
import { checkBundleDocument, type UserBundle } from "./meshes-add.js";
import { c } from "../ui.js";

export interface CatalogSpace {
  id: string;
  slug: string;
  name: string;
  kind: string;
  role: string;
  registration: UserBundle;
}

/** A space the account still belongs to that the catalog cannot serve now, with the catalog's reason. */
export interface UnavailableCatalogSpace {
  id: string;
  slug: string;
  name: string;
  kind: string;
  role: string;
  unavailable: string;
}

export interface SpaceCatalogSnapshot {
  v: 1;
  account: { idpUrl: string; issuer: string; sub: string };
  spaces: (CatalogSpace | UnavailableCatalogSpace)[];
}

export interface CatalogDiff {
  added: string[];
  changed: string[];
  removed: string[];
  unchanged: string[];
  collisions: string[];
  /** Listed spaces the latest snapshot marks unavailable. A held registration is also `unchanged`. */
  unavailable: string[];
  selectionInvalidated?: string;
}

const syncFlags = [
  jsonFlag,
  plainFlag,
  { name: "idp", type: "string", value: "<auth base URL>", description: "refresh only this signed-in IdP account" },
] as const satisfies readonly FlagSpec[];
export { syncFlags };

type SyncValues = FlagValues<typeof syncFlags>;

export function validateSyncArguments(args: ParsedArgs): void {
  const values = args.values as SyncValues;
  presentationOf(values);
  if (values.idp !== undefined && !checkIdpUrl(values.idp).ok)
    throw new CommandFailure("refused", "USAGE_INVALID", "--idp takes an HTTPS provider auth URL, or an HTTP loopback IP URL, without embedded credentials, a query or a fragment", { remedy: "provide a valid --idp <auth base URL>, or omit --idp to refresh every signed-in account" });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Canonicalize an IdP identity for account binding with the same URL shape the stock provider
 * accepts: HTTPS, or HTTP on a loopback IP literal; no credentials, query, fragment, or trailing
 * slash. This is not a bundle validator. It compares already-validated registration trust to the
 * proved account. */
function canonicalIdpUrl(raw: string, what: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${what} is not a valid URL`);
  }
  if (!isCredentialTransportUrl(url))
    throw new Error(`${what} must be https (or http on a loopback IP literal for local development)`);
  if (url.username || url.password || url.search || url.hash)
    throw new Error(`${what} must not contain credentials, a query, or a fragment`);
  return `${url.origin}${url.pathname.replace(/\/$/, "")}`;
}

function assertRegistrationAccountBinding(bundle: UserBundle, account: AuthSpaceCatalogAccount, label: string): void {
  const accountIdp = canonicalIdpUrl(account.idpUrl, "the proved account IdP URL");
  const registrationIdp = canonicalIdpUrl(bundle.userAuth.idp.url, `${label} IdP URL`);
  if (registrationIdp !== accountIdp || bundle.userAuth.idp.issuer !== account.issuer)
    throw new Error(`${label} names IdP trust that differs from the proved catalog account`);
  const accountOrigin = new URL(accountIdp).origin;
  for (const [name, raw] of [
    ["exchange endpoint", bundle.userAuth.endpoints.url],
    ["agent-provisioning endpoint", bundle.userAuth.endpoints.agentProvisioningUrl],
    ["manager-authority endpoint", bundle.userAuth.endpoints.managerAuthorityUrl],
  ] as const) {
    if (!raw) continue;
    let endpoint: URL;
    try {
      endpoint = new URL(raw);
    } catch {
      throw new Error(`${label} ${name} is not a valid URL`);
    }
    if (endpoint.username || endpoint.password || endpoint.origin !== accountOrigin)
      throw new Error(`${label} ${name} is not same-origin with the proved catalog account`);
  }
}

export function validateCatalogSnapshot(value: unknown, account: AuthSpaceCatalogAccount): asserts value is SpaceCatalogSnapshot {
  if (!isRecord(value) || value.v !== 1 || !isRecord(value.account) || !Array.isArray(value.spaces))
    throw new Error("the space catalog is not a v1 snapshot");
  if (value.account.idpUrl !== account.idpUrl || value.account.issuer !== account.issuer || value.account.sub !== account.sub)
    throw new Error("the space catalog account does not match the proved login");
  const slugs = new Set<string>();
  for (let i = 0; i < value.spaces.length; i++) {
    const row = value.spaces[i];
    if (!isRecord(row)) throw new Error(`space catalog entry ${i + 1} is not an object`);
    for (const key of ["id", "slug", "name", "kind", "role"] as const)
      if (typeof row[key] !== "string" || row[key].length === 0)
        throw new Error(`space catalog entry ${i + 1} has no ${key}`);
    if ("unavailable" in row) {
      if (typeof row.unavailable !== "string" || row.unavailable.length === 0)
        throw new Error(`space catalog entry "${row.name}" is unavailable without a reason`);
      if ("registration" in row) throw new Error(`space catalog entry "${row.name}" is both unavailable and registered`);
    } else {
      const checked = checkBundleDocument(row.registration);
      if (!checked.ok) throw new Error(`space catalog entry "${row.name}": ${checked.message.replace(/^✗ /, "")}`);
      assertRegistrationAccountBinding(checked.value, account, `space catalog entry "${row.name}"`);
      if (checked.value.space !== row.slug)
        throw new Error(`space catalog entry "${row.name}" (${row.slug}) registration names space "${checked.value.space}"`);
      row.registration = checked.value;
    }
    const slug = row.slug as string;
    if (slugs.has(slug)) throw new Error(`space catalog repeats the slug "${slug}"`);
    slugs.add(slug);
  }
}

function catalogRoot(ownerKey: string, space: string): string {
  return join(homeCotalDir(), "catalog", ownerKey, encodeURIComponent(space));
}

function entryFor(account: AuthSpaceCatalogAccount, row: CatalogSpace, prior?: MeshEntry, fetchedAt?: string, error?: string): MeshEntry {
  const custodyRoot = prior?.catalogRoot ?? catalogRoot(account.ownerKey, row.slug);
  const root = prior?.root ?? custodyRoot;
  const dir = userAuthStateDir(custodyRoot, row.slug);
  const sentinelCredsPath = join(dir, "sentinel.creds");
  return {
    space: row.slug,
    server: row.registration.server,
    root,
    catalogRoot: custodyRoot,
    mode: "user",
    origin: "catalog",
    catalogOwner: account.ownerKey,
    catalogId: row.id,
    catalogSlug: row.slug,
    catalogName: row.name,
    catalogKind: row.kind,
    catalogRole: row.role,
    ...(fetchedAt ? { catalogFetchedAt: fetchedAt } : {}),
    ...(error ? { catalogError: error } : {}),
    ...(row.registration.tlsRequired ? { tlsRequired: true } : {}),
    ...(row.registration.policy ? { policy: row.registration.policy } : {}),
    userAuth: { ...row.registration.userAuth, remote: true, sentinelCredsPath },
    ts: new Date().toISOString(),
  };
}

/** Import one desired account space without treating the desired set as the full catalog. */
export function importAccountComputerSpace(account: AuthSpaceCatalogAccount, row: CatalogSpace): void {
  validateCatalogSnapshot({ v: 1, account, spaces: [row] }, account);
  const prior = readMesh(row.slug);
  const sameOwner = prior && sameCloudOwner(prior, account, row, cloudAliasOwnerKeys(account));
  if (prior && !sameOwner && (prior.origin !== "catalog" || prior.catalogOwner !== account.ownerKey))
    throw new Error("a different local registration owns this space name");
  const next = entryFor(account, row, prior, new Date().toISOString());
  writeCatalogCredential(next, row);
  withProjectTrustMigration(true, false, () => recordMeshes([next]));
}

function writeCatalogCredential(entry: MeshEntry, row: CatalogSpace): void {
  const path = entry.userAuth?.sentinelCredsPath;
  if (!path) throw new Error(`catalog registration for "${entry.space}" has no sentinel credential path`);
  mkSecretDir(userAuthStateDir(entry.catalogRoot ?? entry.root, entry.space));
  writeSecretFileAtomic(path, row.registration.sentinelCreds);
}

/** Prepare an auth-base origin migration without writing local state. The caller must prove the
 * new session's audience against the old session's pins before calling. Slugs cannot change.
 * Commit refuses registry changes since preparation. Credential and individual registry writes
 * are atomic separately, not as a cross-file transaction. Old sessions and authority stay intact. */
export function prepareCatalogMigration(oldAccount: AuthSpaceCatalogAccount, newAccount: AuthSpaceCatalogAccount, newSnapshot: unknown): () => void {
  if (!oldAccount.issuer || !oldAccount.sub || oldAccount.issuer !== newAccount.issuer || oldAccount.sub !== newAccount.sub)
    throw new Error("catalog migration requires the same issuer and subject");
  const oldOrigin = new URL(canonicalIdpUrl(oldAccount.idpUrl, "old account IdP URL")).origin;
  const newOrigin = new URL(canonicalIdpUrl(newAccount.idpUrl, "new account IdP URL")).origin;
  if (oldOrigin === newOrigin || !oldAccount.ownerKey || !newAccount.ownerKey || oldAccount.ownerKey === newAccount.ownerKey)
    throw new Error("catalog migration requires a changed auth-base origin and owner");
  // Detach the plan from the caller's mutable objects, including the validator's normalization.
  const snapshot: unknown = structuredClone(newSnapshot);
  validateCatalogSnapshot(snapshot, newAccount);
  const account = { ...newAccount };
  const readState = (): MeshEntry[] => {
    const state = readMeshRegistry();
    if (state.unusable.length) throw new Error("catalog migration requires an undamaged registry");
    return state.entries.sort((a, b) => a.space.localeCompare(b.space));
  };
  const before = readState();
  const serialized = JSON.stringify(before);
  const owned = before.filter((entry) => entry.catalogOwner === oldAccount.ownerKey);
  const byId = new Map<string, MeshEntry>();
  for (const entry of owned) {
    if (entry.origin !== "catalog" || !entry.catalogId || byId.has(entry.catalogId))
      throw new Error("catalog migration requires unique catalog-owned stable space IDs");
    byId.set(entry.catalogId, entry);
  }
  if (owned.length !== snapshot.spaces.length)
    throw new Error("catalog migration must preserve the owned space ID set");
  const seen = new Set<string>();
  const planned = snapshot.spaces.map((row) => {
    if (seen.has(row.id)) throw new Error("catalog migration repeats a space ID");
    seen.add(row.id);
    const old = byId.get(row.id);
    if (!old || old.space !== row.slug || old.catalogSlug !== row.slug)
      throw new Error("catalog migration must preserve owned space IDs and slugs");
    if ("unavailable" in row) throw new Error("catalog migration cannot migrate an unavailable owned space");
    if (!old.userAuth || old.userAuth.idp.audience !== row.registration.userAuth.idp.audience)
      throw new Error("catalog migration must preserve the registration audience");
    if (!old.userAuth.endpoints?.url)
      throw new Error("catalog migration requires an old exchange endpoint");
    assertRegistrationAccountBinding({ ...row.registration, userAuth: { ...old.userAuth, endpoints: { ...old.userAuth.endpoints, url: old.userAuth.endpoints.url } } }, oldAccount, `old catalog entry "${old.space}"`);
    const next = entryFor(account, row, old);
    if (old.userAuth.sentinelCredsPath) next.userAuth!.sentinelCredsPath = old.userAuth.sentinelCredsPath;
    return { next, row };
  });
  return () => {
    if (JSON.stringify(readState()) !== serialized)
      throw new Error("catalog migration registry changed after preparation");
    for (const { next, row } of planned) writeCatalogCredential(next, row);
    recordMeshes(planned.map(({ next }) => next));
  };
}

function sameEntry(a: MeshEntry, b: MeshEntry): boolean {
  const clean = (m: MeshEntry) => ({ ...m, ts: undefined, catalogFetchedAt: undefined, catalogError: undefined });
  return JSON.stringify(clean(a)) === JSON.stringify(clean(b));
}

const emptyDiff = (): CatalogDiff => ({ added: [], changed: [], removed: [], unchanged: [], collisions: [], unavailable: [] });

/** One account can be applied twice in one preparation: a repair of an interrupted application,
 * then the refreshed snapshot. Report each slug against the registry the command started from, so
 * the first classification of a slug stands. Availability is the refreshed snapshot's. */
function mergeDiff(prior: CatalogDiff | undefined, next: CatalogDiff): CatalogDiff {
  if (!prior) return next;
  const lists = ["added", "changed", "removed", "unchanged"] as const;
  const seen = new Set(lists.flatMap((k) => prior[k]));
  const merged: CatalogDiff = { ...prior, collisions: [...new Set([...prior.collisions, ...next.collisions])].sort(), unavailable: next.unavailable };
  for (const k of lists) merged[k] = [...prior[k], ...next[k].filter((s) => !seen.has(s))].sort();
  if (!merged.selectionInvalidated && next.selectionInvalidated) merged.selectionInvalidated = next.selectionInvalidated;
  return merged;
}

/** Reconcile the registry with one account's result. The provider calls this under its catalog
 * lock, so no other preparation reads or writes discovered entries while it runs, and it is
 * idempotent: the provider applies a cached snapshot again when an earlier application never
 * finished. An unforced fresh or not-modified result is already applied and writes nothing. */
function consume(result: AuthSpaceCatalogResult, force: boolean): CatalogDiff {
  return result.state === "updated" || result.state === "failed" || force ? applyResult(result) : emptyDiff();
}

/** The same person's registration from an earlier Cotal Cloud address: its owner key is one of this
 *  account's Cloud alias keys, with the same issuer and stable space id. */
function sameCloudOwner(existing: MeshEntry, account: AuthSpaceCatalogAccount, row: { id: string }, aliases: ReadonlySet<string>): boolean {
  return cloudAliasRegistration(existing, account, row, aliases);
}

function applyResult(result: AuthSpaceCatalogResult): CatalogDiff {
  // A usable legacy entry can coexist with a damaged canonical record. Keep that pair out of
  // failure-metadata writes and removals. Catalog rows still refuse it at their keyed read below.
  const { entries: loaded, unusable } = readMeshRegistry();
  const damagedFiles = new Set(unusable.map((error) => error.file));
  const before = loaded.filter((m) => m.origin === "catalog" && m.catalogOwner === result.account.ownerKey && !damagedFiles.has(meshFile(m.space)));
  const priorByName = new Map(before.map((m) => [m.space, m]));
  const diff = emptyDiff();
  if (result.state === "failed") {
    recordMeshes(before.map((old) => ({ ...old, ...(result.fetchedAt ? { catalogFetchedAt: result.fetchedAt } : {}), catalogError: result.error ?? "refresh failed" })));
    return diff;
  }
  if (result.snapshot === undefined) return diff;
  validateCatalogSnapshot(result.snapshot, result.account);
  const snapshot = result.snapshot;
  const nextSlugs = new Set(snapshot.spaces.map((s) => s.slug));
  // Invalidate the selection BEFORE the first registry write. Once an entry is removed, a later
  // application (after a death here) can no longer tell that the selected name belonged to this
  // account, and the selection would outlive its entry.
  const current = getCurrent();
  if (current && priorByName.has(current) && !nextSlugs.has(current)) {
    clearCurrent();
    diff.selectionInvalidated = current;
  }
  for (const old of before) if (!nextSlugs.has(old.space)) diff.removed.push(old.space);
  removeMeshes(diff.removed);
  const loadedByName = new Map(loaded.map((m) => [m.space, m]));
  const aliases = cloudAliasOwnerKeys(result.account);
  const successor = cloudSuccessorOwnerKey(result.account);
  // Each row is checked just before its own write, because writers outside the catalog lock
  // (`meshes add`, `up`) can record a space while this runs and their record must still win. They
  // write the canonical file, which answers in one read; a pre-hex record only an older build writes,
  // so the opening load answers for it.
  function* entries(): Generator<MeshEntry> {
    for (const row of snapshot.spaces) {
      const existing = readMesh(row.slug) ?? loadedByName.get(row.slug);
      // The same person through an earlier Cloud address keeps the space: it is re-keyed to this
      // owner below with its custody root and credential, never counted as a collision.
      const folded = existing && sameCloudOwner(existing, result.account, row, aliases) ? existing : undefined;
      // The old Cloud address's own refresh: this space already moved to the same person's current
      // address. It is theirs and up to date there, so it is left alone, never a collision.
      if (existing && successor !== undefined && sameCloudOwner(existing, result.account, row, new Set([successor]))) {
        diff.unchanged.push(row.slug);
        continue;
      }
      if (existing && !folded && (existing.origin !== "catalog" || existing.catalogOwner !== result.account.ownerKey)) {
        diff.collisions.push(row.slug);
        continue;
      }
      const prior = priorByName.get(row.slug) ?? folded;
      // Still listed, so never removed or deselected, but not served now: the registration this
      // machine holds stays exactly as it is, and none is recorded for a space it does not hold.
      if ("unavailable" in row) {
        diff.unavailable.push(row.slug);
        if (!prior) continue;
        diff.unchanged.push(row.slug);
        yield { ...prior, ...(result.fetchedAt ? { catalogFetchedAt: result.fetchedAt } : {}), catalogError: row.unavailable };
        continue;
      }
      const next = entryFor(result.account, row, prior, result.fetchedAt);
      writeCatalogCredential(next, row);
      if (!prior) diff.added.push(row.slug);
      else if (sameEntry(prior, next)) diff.unchanged.push(row.slug);
      else diff.changed.push(row.slug);
      yield next;
    }
  }
  recordMeshes(entries());
  for (const list of [diff.added, diff.changed, diff.removed, diff.unchanged, diff.collisions, diff.unavailable]) list.sort();
  return diff;
}

/** The reason a refreshed account snapshot gives for not serving `slug`, when it lists it as
 *  unavailable. `owner` narrows the search to the account that owns a recorded entry. A failed
 *  refresh answers nothing here: its own failure decides. Every snapshot a result carries passed
 *  {@link validateCatalogSnapshot} before the provider kept it. */
function unavailableReason(results: readonly AuthSpaceCatalogResult[], slug: string, owner?: string): string | undefined {
  for (const result of results) {
    if (result.state === "failed" || (owner !== undefined && result.account.ownerKey !== owner)) continue;
    const row = (result.snapshot as SpaceCatalogSnapshot | undefined)?.spaces.find((s) => s.slug === slug);
    if (row && "unavailable" in row) return row.unavailable;
  }
  return undefined;
}

export async function prepareCatalogTargets(opts: { idpUrl?: string; force?: boolean; sessionDir?: string } = {}): Promise<{ results: AuthSpaceCatalogResult[]; diffs: CatalogDiff[] }> {
  const provider = resolveAuthProvider();
  if (!provider.prepareSpaceCatalogs)
    throw new Error(`auth provider "${provider.name}" does not support space catalogs`);
  const dir = opts.sessionDir ?? homeCotalDir();
  // A separate session home owns its catalog cache, not the shared registry or its credentials.
  const applyToRegistry = resolve(dir) === resolve(homeCotalDir());
  const applied = new Map<string, CatalogDiff>();
  const results = await provider.prepareSpaceCatalogs({
    dir,
    ...(opts.idpUrl ? { idpUrl: opts.idpUrl } : {}),
    ...(opts.force ? { force: true } : {}),
    validate: validateCatalogSnapshot,
    apply: (result) => {
      if (applyToRegistry)
        applied.set(result.account.ownerKey, mergeDiff(applied.get(result.account.ownerKey), consume(result, Boolean(opts.force))));
    },
  });
  return { results, diffs: results.map((result) => applied.get(result.account.ownerKey) ?? emptyDiff()) };
}

let catalogDiagnostics: AuthSpaceCatalogResult[] = [];

/** The current command's account results from dispatcher catalog preparation. */
export function preparedCatalogDiagnostics(): readonly AuthSpaceCatalogResult[] {
  return catalogDiagnostics;
}

/** A space catalog that stopped a command before it ran, with the stable code a structured command
 *  reports it under: the selected space left its catalog, or the catalog for the target's account
 *  could not be refreshed. */
export class CatalogPreparationError extends Error {
  constructor(message: string, readonly code: RefusalCode, readonly remedy?: string) {
    super(message);
    this.name = "CatalogPreparationError";
  }
}

function syncCommand(idp: string | undefined, launcher = "cotal"): string {
  return `${launcher} sync${idp === undefined ? "" : ` --idp ${shellWord(idp)}`}`;
}

function targetCatalogRefreshFailure(failures: readonly AuthSpaceCatalogResult[]): CatalogPreparationError {
  const message = failures.map((r) => `space catalog for ${r.account.idpUrl} failed: ${r.error}`).join("; ");
  if (failures.every((r) => r.sessionRejected))
    return new CatalogPreparationError(message, "AUTH_REQUIRED", "sign in again to the affected account, then retry the original command");
  const idp = failures.length === 1 ? failures[0]?.account.idpUrl : undefined;
  const refresh = idp !== undefined && checkIdpUrl(idp).ok ? syncCommand(idp) : "cotal sync --idp <url>";
  return new CatalogPreparationError(message, "DEPENDENCY_UNAVAILABLE",
    `refresh the affected account with ${codeSpan(refresh)}, then retry the original command once the catalog refresh succeeds`);
}

/** A broker-only target follows the same registration and ambiguity rules as the command itself. */
function catalogEntryAtBroker(server: string, meshes: readonly MeshEntry[]): MeshEntry | undefined {
  try {
    const target = resolveMeshTarget(process.cwd(), { server, readOnly: true });
    return target.origin === "catalog" ? meshes.find((entry) => entry.space === target.space) : undefined;
  } catch {
    // The command reports why this target cannot be resolved; do not substitute the saved default.
    return undefined;
  }
}

/** Shared once-per-command preparation. Every target-resolving call gives each signed-in account a
 * chance to refresh inside the provider's freshness window. An operational catalog target scopes
 * that work to its own account and treats its failure as fatal. Other targets warn once per account
 * outage; diagnostics retain every result for `status` and never refuse the command. Unknown names
 * force a refresh even inside the freshness window. */
export async function prepareCatalogCommand(args: ParsedArgs, diagnostics = false, command?: "meshes" | "use" | "app-identity"): Promise<void> {
  catalogDiagnostics = [];
  const values = args.values as { space?: string; server?: string; creds?: string };
  const requested = values.space ?? (command === "use" ? args.positionals[0] : undefined);
  const brokerOnly = !requested && values.creds === undefined ? values.server : undefined;
  const current = !requested && brokerOnly === undefined && command !== "meshes" ? getCurrent() : undefined;
  let meshes: MeshEntry[];
  try {
    meshes = loadMeshes();
  } catch {
    // Target resolution still needs a usable registry. Refusing here would pre-empt the
    // command's own checks, which name the damaged record.
    return;
  }
  const named = requested ? meshes.find((m) => m.space === requested) : undefined;
  const selected = current ? meshes.find((m) => m.space === current) : undefined;
  const brokerTarget = !diagnostics && brokerOnly !== undefined ? catalogEntryAtBroker(brokerOnly, meshes) : undefined;
  const target = named ?? brokerTarget ?? selected;
  const targetCatalog = !diagnostics && target?.origin === "catalog" ? target : undefined;
  const force = Boolean(requested && !named);
  if (registry.all<AuthProvider>("auth-provider").length === 0) return;
  const provider = resolveAuthProvider();
  if (!provider.prepareSpaceCatalogs) return;
  const diffs: CatalogDiff[] = [];
  const results = await provider.prepareSpaceCatalogs({
    dir: homeCotalDir(),
    ...(targetCatalog?.userAuth?.idp.url ? { idpUrl: targetCatalog.userAuth.idp.url } : {}),
    ...(force ? { force: true } : {}),
    validate: validateCatalogSnapshot,
    apply: (result) => void diffs.push(consume(result, force)),
  });
  catalogDiagnostics = results;
  if (results.every((r) => r.state === "no-catalog" && r.snapshot === undefined)) return;
  const vanished = diffs.map((d) => d.selectionInvalidated).filter((s): s is string => Boolean(s));
  if (vanished.length) {
    const message = `selected space "${vanished.join("\", \"")}" vanished from its account catalog; no default mesh is selected`;
    const independentSpace = named !== undefined && values.space !== undefined &&
      values.server === undefined && values.creds === undefined && !diffs.some((diff) => diff.removed.includes(named.space));
    if (diagnostics || independentSpace) console.error(c.yellow(message));
    else throw new CatalogPreparationError(message, "TARGET_NOT_FOUND");
  }
  const failures = results.filter((r) => r.state === "failed");
  if (diagnostics) return;
  if (targetCatalog && failures.length) throw targetCatalogRefreshFailure(failures);
  // A target its catalog lists as unavailable refuses alone, after its siblings were applied above.
  // That includes a name this machine never held a registration for.
  const slug = targetCatalog?.space ?? (requested && !named ? requested : undefined);
  const reason = slug === undefined ? undefined : unavailableReason(results, slug, targetCatalog?.catalogOwner);
  if (reason !== undefined)
    throw new CatalogPreparationError(`space "${slug}" is unavailable in its account catalog: ${reason}`, "DEPENDENCY_UNAVAILABLE");
  // An unsuccessful account read cannot establish that the space a conversation explicitly named does not exist.
  if (command === "app-identity" && requested && failures.length && !readMesh(requested)) throw targetCatalogRefreshFailure(failures);
  // One warning per outage: a failure that continues one an earlier command already warned about
  // stays quiet until the catalog answers again. A failing target still refuses above.
  for (const failure of failures.filter((r) => !r.ongoing))
    console.error(c.yellow(`space catalog for ${failure.account.idpUrl} failed: ${failure.error}; its last snapshot stays in use, and this warning is not repeated while it keeps failing`));
}

/** One signed-in account's refresh, as `cotal sync` reports it. */
interface SyncedAccount {
  readonly idp: string;
  readonly state: AuthSpaceCatalogResult["state"];
  /** The catalog the account advertises, or null when it advertises none. */
  readonly catalog: string | null;
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
  readonly unchanged: readonly string[];
  readonly collisions: readonly string[];
  /** Listed spaces the catalog cannot serve now; a held registration is kept and also `unchanged`. */
  readonly unavailable: readonly string[];
  /** The selected space this refresh removed, so no space is selected now; null otherwise. */
  readonly selectionCleared: string | null;
  readonly error: string | null;
}

interface SyncResult {
  readonly kind: "sync";
  readonly accounts: readonly SyncedAccount[];
}

/**
 * `cotal sync` refreshes every signed-in account's space catalog, or the one `--idp` names, and
 * applies it to the registry. An account whose catalog could not be refreshed keeps its last
 * snapshot and is named in a warning; when some failed the result is partial, and when every one
 * failed the command is refused.
 */
export async function sync(args: ParsedArgs): Promise<void> {
  validateSyncArguments(args);
  const values = args.values as SyncValues;
  const presentation = presentationOf(values);
  const { results, diffs } = await prepareCatalogTargets({ idpUrl: values.idp, force: true });
  const accounts: SyncedAccount[] = results.map((result, i) => {
    const d = diffs[i]!;
    return {
      idp: result.account.idpUrl,
      state: result.state,
      catalog: result.account.catalogUrl ?? null,
      added: d.added,
      changed: d.changed,
      removed: d.removed,
      unchanged: d.unchanged,
      collisions: d.collisions,
      unavailable: d.unavailable,
      selectionCleared: d.selectionInvalidated ?? null,
      error: result.state === "failed" ? (result.error ?? "refresh failed") : null,
    };
  });
  const failed = accounts.filter((a) => a.error !== null);
  const failure = failed.map((a) => `space catalog for ${a.idp} failed: ${a.error}`).join("; ");
  const rejected = results.filter(r => r.state === "failed" && r.sessionRejected).length;
  const signIn = "sign in again to each account whose session was rejected" + (rejected < failed.length ? " and resolve the other catalog errors" : "");
  if (failed.length > 0 && failed.length === accounts.length) {
    const launcher = displayCmd({ fromAnyFolder: true });
    const retry = syncCommand(values.idp, launcher) + (presentation === "rich" ? "" : ` --${presentation}`);
    const action = rejected ? signIn : `check the IdP is reachable and you are signed in (${codeSpan(`${launcher} whoami`)})`;
    throw new CommandFailure("refused", rejected === failed.length ? "AUTH_REQUIRED" : "DEPENDENCY_UNAVAILABLE", failure, { remedy: `${action}, then run ${codeSpan(retry)} again` });
  }
  const warnings: OutputWarning[] = failed.map((a) => ({ code: "CATALOG_UNAVAILABLE", target: { idp: a.idp }, message: `space catalog for ${a.idp} failed: ${a.error}; its last snapshot stays applied` }));
  const result: SyncResult = { kind: "sync", accounts };
  writeResult(
    presentation,
    {
      command: "sync",
      target: values.idp === undefined ? null : { idp: values.idp },
      result,
      warnings,
      ...(failed.length > 0 ? { partial: { message: `${failed.length} of ${accounts.length} space catalogs could not be refreshed; the warnings name them`, remedy: rejected ? `${signIn}, then run \`cotal sync --idp <url>\` for each failed account` : "run `cotal sync --idp <url>` again for each once its IdP answers" } } : {}),
    },
    syncView,
  );
}

function syncView(r: SyncResult): Report {
  if (r.accounts.length === 0) return { sections: [{ blocks: [{ kind: "lines", lines: [{ text: "no signed-in IdP accounts - sign in with `cotal login`", tone: "hint" }] }] }] };
  return {
    sections: r.accounts.map((a) => {
      const names = (list: readonly string[]): Cell => (list.length ? list.join(", ") : { text: "-", tone: "hint" });
      const fields: [string, Cell][] = [
        ["state", { text: a.state, tone: a.error === null ? "ok" : "failed" }],
        ["catalog", a.catalog ?? { text: "none advertised", tone: "hint" }],
        ["added", names(a.added)],
        ["changed", names(a.changed)],
        ["removed", names(a.removed)],
        ["unchanged", names(a.unchanged)],
        ["collisions", names(a.collisions)],
        ["unavailable", names(a.unavailable)],
      ];
      const notes: Cell[] = a.selectionCleared === null ? [] : [{ text: `selected space "${a.selectionCleared}" left its catalog; no space is selected now`, tone: "waiting" }];
      return { title: a.idp, blocks: [{ kind: "fields", rows: fields }, ...(notes.length ? [{ kind: "lines" as const, lines: notes }] : [])] };
    }),
  };
}

const spaceCatalogConsumer: SpaceCatalogConsumer = {
  kind: "space-catalog-consumer",
  name: "workspace",
  validate: validateCatalogSnapshot,
  prepareMigration: prepareCatalogMigration,
  apply: (result) => void consume(result, true),
};

registry.register(spaceCatalogConsumer);
