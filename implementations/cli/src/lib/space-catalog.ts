import { join, resolve } from "node:path";
import { isCredentialTransportUrl, resolveAuthProvider, type AuthSpaceCatalogAccount, type AuthSpaceCatalogResult } from "@cotal-ai/core";
import {
  clearCurrent, cloudAliasOwnerKeys, cloudAliasRegistration, cloudSuccessorOwnerKey, getCurrent, homeCotalDir,
  keepMeshAside, keepPrivateDir, keepSecretFile, meshFile, meshRecordDigest, readMesh, readMeshRegistry, recordMeshes, removeMeshes, userAuthStateDir, withProjectTrustMigration, type MeshEntry,
} from "@cotal-ai/workspace";
import { checkBundleDocument, type UserBundle } from "../commands/meshes-add.js";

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

/** What a person agreed to: this space of this account gets its name from exactly the entry added by hand that they were shown. */
export interface NamePermit {
  readonly space: string;
  /** The account's owner key, and the space's stable id there. */
  readonly owner: string;
  readonly id: string;
  /** The sha256 of the entry. */
  readonly entry: string;
}

/** The one use of a {@link NamePermit}. */
export interface NameTake extends NamePermit {
  /** What on this computer still belongs to the entry and where that is saved, asked right before the entry would be replaced. */
  readonly inTheWay: (entry: MeshEntry) => { readonly said: string; readonly where?: string } | undefined;
  /** Absent while the list never came to this entry, or the space can't be served now. */
  outcome?: { readonly kind: "aside"; readonly copy: string } | { readonly kind: "changed" } | { readonly kind: "in-the-way"; readonly said: string; readonly where?: string };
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

/** Import one desired account space without treating the desired set as the full catalog. The background service does this for every space each
 *  time it asks the account. Where the row says nothing new, the entry stays as it was recorded, with its time. */
export function importAccountComputerSpace(account: AuthSpaceCatalogAccount, row: CatalogSpace): void {
  validateCatalogSnapshot({ v: 1, account, spaces: [row] }, account);
  const prior = readMesh(row.slug);
  const sameOwner = prior && sameCloudOwner(prior, account, row, cloudAliasOwnerKeys(account));
  if (prior && !sameOwner && (prior.origin !== "catalog" || prior.catalogOwner !== account.ownerKey))
    throw new Error("a different local registration owns this space name");
  const next = entryFor(account, row, prior, new Date().toISOString());
  const entry = prior && !prior.catalogError && sameEntry(prior, next) ? prior : next;
  writeCatalogCredential(entry, row);
  withProjectTrustMigration(true, false, () => recordMeshes([entry]));
}

function writeCatalogCredential(entry: MeshEntry, row: CatalogSpace): void {
  const path = entry.userAuth?.sentinelCredsPath;
  if (!path) throw new Error(`catalog registration for "${entry.space}" has no sentinel credential path`);
  keepPrivateDir(userAuthStateDir(entry.catalogRoot ?? entry.root, entry.space));
  keepSecretFile(path, row.registration.sentinelCreds);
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
export function consumeCatalogResult(result: AuthSpaceCatalogResult, force: boolean, take?: NameTake): CatalogDiff {
  return result.state === "updated" || result.state === "failed" || force ? applyResult(result, take) : emptyDiff();
}

/** The same person's registration from an earlier Cotal Cloud address: its owner key is one of this
 *  account's Cloud alias keys, with the same issuer and stable space id. */
function sameCloudOwner(existing: MeshEntry, account: AuthSpaceCatalogAccount, row: { id: string }, aliases: ReadonlySet<string>): boolean {
  return cloudAliasRegistration(existing, account, row, aliases);
}

/** Whether this row gets its name from an entry added by hand. The entry is copied aside before the write that replaces it, so nothing that
 *  fails on the way loses it. */
function makesRoom(take: NameTake | undefined, existing: MeshEntry, row: SpaceCatalogSnapshot["spaces"][number], account: AuthSpaceCatalogAccount, diff: CatalogDiff): boolean {
  if (!take || take.outcome || take.space !== row.slug || take.id !== row.id || take.owner !== account.ownerKey || "unavailable" in row) return false;
  if (existing.origin !== "manual" || meshRecordDigest(row.slug) !== take.entry) { take.outcome = { kind: "changed" }; return false; }
  const blocked = take.inTheWay(existing);
  if (blocked) { take.outcome = { kind: "in-the-way", ...blocked }; return false; }
  const copy = keepMeshAside(row.slug, take.entry);
  if (copy === undefined) { take.outcome = { kind: "changed" }; return false; }
  take.outcome = { kind: "aside", copy };
  // A command that names no space would start its agents in the account's space from here on, where other people may be.
  if (getCurrent() === row.slug) {
    clearCurrent();
    diff.selectionInvalidated = row.slug;
  }
  return true;
}

function applyResult(result: AuthSpaceCatalogResult, take?: NameTake): CatalogDiff {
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
      if (existing && !folded && (existing.origin !== "catalog" || existing.catalogOwner !== result.account.ownerKey)
        && !makesRoom(take, existing, row, result.account, diff)) {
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

export async function prepareCatalogTargets(opts: { idpUrl?: string; force?: boolean; sessionDir?: string; take?: NameTake } = {}): Promise<{ results: AuthSpaceCatalogResult[]; diffs: CatalogDiff[] }> {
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
        applied.set(result.account.ownerKey, mergeDiff(applied.get(result.account.ownerKey), consumeCatalogResult(result, Boolean(opts.force), opts.take)));
    },
  });
  return { results, diffs: results.map((result) => applied.get(result.account.ownerKey) ?? emptyDiff()) };
}
