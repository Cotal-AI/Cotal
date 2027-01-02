import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AuthSpaceCatalogAccount } from "@cotal-ai/core";
import { importAccountComputerSpace, type SpaceCatalogSnapshot } from "@cotal-ai/cli/space-catalog";
import type { ServiceConnections } from "./service.js";
import { isDaemonSpaceName, type HostedManager } from "./protocol.js";
import { checkIdpUrl, cloudAliasOwnerKeys, cloudAliasRegistration, cloudSuccessorOwnerKey, findMesh, homeCotalDir, isCommandFailure, isMeshRegistryError, keepPrivateDir, keepSecretFile, meshesDir, MeshRegistryError, readMeshRegistry, recordMeshes, userAuthStateDir, workspaceSecretStore, type MeshEntry } from "@cotal-ai/workspace";
import { observeWrite, writeDirectory, type ObserveWrite } from "./write-observation.js";
import { foldManagerAuthorityRoute, knownMachineAccounts, signedInMachineAccounts } from "@cotal-ai/auth";
import { checkHostingPrerequisite, ensureHostedManager } from "./hosting.js";
import { unlessStopped } from "./cancelled.js";
import { SpaceQueue } from "./space-queue.js";
import { SpaceSwitches } from "./space-switch.js";
import { isManagerStatusScopeRefused, managerStartFailure, ManagerStartupError, managerStartupCode, type ManagerStartFailureCode } from "./manager-start-failure.js";
import { daemonManagerRoot } from "./manager-root.js";
import { clearWithdrawal, managerLogin, readManagerWithdrawal } from "./manager-withdrawal.js";
import { loadIdpSession } from "@cotal-ai/auth";
import { readManagerCleanup, readStaleManagerCleanup, STALE_MANAGER_CLEANUP, StaleManagerAuthorityRefusal } from "./manager-cleanup.js";
import { afterRemovalUnfinished, type StaleCleanup, type StaleCleanupOutcome } from "./manager-stale-cleanup.js";
import { canFinishSpaceWithdrawal, otherSpace, SPACE_ACCESS_UNCONFIRMED, WITHDRAWAL_NEEDED, type AccountComputerStatus } from "./account-state.js";

interface RemovalAttempt { recorded: string; current: string; failure?: string }
interface ManagedSpace { owner: string; id: string; revision: number; removedAt?: number; removalAttempt?: RemovalAttempt }
interface Saved { v: 1; spaces: Record<string, ManagedSpace> }
interface Managers {
  status(space: string): HostedManager;
  startupFailure(space: string): ManagerStartFailureCode | undefined;
  hasLiveChild(space: string): boolean;
  refresh(space: string): Promise<HostedManager>;
  /** `begun` is called once the start is under way and `disconnect` can end it. */
  start(space: string, begun?: () => void): Promise<HostedManager>;
  disconnect(space: string, options?: { account?: boolean }): Promise<unknown>;
  repairCleanup(space: string, options?: { withdrawnOnly?: boolean; expected?: StaleCleanup }): Promise<HostedManager & { readonly repair: StaleCleanupOutcome }>;
}

const DISCONNECT_REFUSED = "disconnect refused; inspect daemon status before retrying";
const INTERRUPTED_REMOVAL = "Automatic removal did not report a result.";

export function accountProviderKey(value: string | undefined): string | null {
  const checked = value && checkIdpUrl(value);
  return checked && checked.ok ? checked.url.origin + (checked.url.pathname.replace(/\/+$/, "") || "/api/auth") : null;
}

function spaceProviders(home: string) {
  const signedIn = signedInMachineAccounts(home);
  const accounts = new Map([...knownMachineAccounts(home), ...signedIn].map(account => [account.ownerKey, account]));
  return (saved: ManagedSpace | undefined, entry: MeshEntry | undefined): string | null => {
    const catalogOwner = entry?.catalogOwner;
    const owner = saved?.owner ?? catalogOwner;
    const registered = accountProviderKey(entry?.userAuth?.idp.url);
    if (owner === undefined) return entry?.origin === "catalog" ? null : registered;
    if (saved && catalogOwner && entry?.catalogId !== saved.id) return null;
    const account = accounts.get(owner);
    const provider = accountProviderKey(account?.idpUrl);
    if (provider && signedIn.some(active => accountProviderKey(active.idpUrl) === provider && active.sub !== account?.sub)) return null;
    if (provider && (!entry || (registered === provider && (entry.origin === "catalog"
      ? catalogOwner === owner && entry.userAuth?.idp.issuer === account?.issuer : catalogOwner === undefined)))) return provider;
    // A verified, possibly interrupted Cloud re-key must match the stable binding and pinned issuer.
    const current = catalogOwner === undefined ? undefined : accounts.get(catalogOwner);
    if (saved && current && cloudAliasOwnerKeys(current).has(owner)
      && cloudAliasRegistration(entry, current, saved, new Set([current.ownerKey])) && registered === accountProviderKey(current.idpUrl)
      && !signedIn.some(active => accountProviderKey(active.idpUrl) === registered && active.sub !== current.sub)) return registered;
    return null;
  };
}

/** For the space list: while the accounts saved here can't be read, no space's account is known. */
function listProviders(home: string): ReturnType<typeof spaceProviders> {
  try { return spaceProviders(home); } catch { return () => null; }
}

/** The account each space belongs to, for the space list and for a removal scoped to one account. */
function spaceAccounts(home: string, saved: Saved, providers = spaceProviders) {
  const { entries, unusable } = readMeshRegistry(), registered = new Map(entries.map(entry => [entry.space, entry]));
  const providerFor = providers(home);
  return { registered, provider: (space: string): string | null => {
    const entry = registered.get(space);
    // A file that can't be read may be this space's own registration, and may name another account than the saved record.
    return !entry && unusable.length > 0 ? null : providerFor(saved.spaces[space], entry);
  } };
}

function reconciledSpaceRows(home: string, saved: Saved, desired: Set<string>, connectedHere: (space: string) => boolean,
  spaceView: (space: string, desired: boolean) => AccountComputerStatus["spaces"][number]): AccountComputerStatus["spaces"] {
  const { registered, provider } = spaceAccounts(home, saved, listProviders);
  const spaces = new Set([...desired, ...Object.keys(saved.spaces), ...[...registered.keys()].filter(connectedHere)]);
  return [...spaces].map(space => ({ ...spaceView(space, desired.has(space)), provider: provider(space) }));
}

function validRemovalAttempt(attempt: RemovalAttempt | undefined): boolean {
  return attempt === undefined || Boolean(attempt && typeof attempt.recorded === "string" && typeof attempt.current === "string"
    && (attempt.failure === undefined || typeof attempt.failure === "string"));
}

function retryStalePair(home: string, space: string, attempt: RemovalAttempt, freshSession: boolean): boolean {
  try {
    const pair = readStaleManagerCleanup(home, space);
    return !!pair && (freshSession || pair.recorded !== attempt.recorded || pair.current !== attempt.current);
  } catch { return false; }
}

function finishableRemoval(home: string, space: string, attempt: RemovalAttempt): boolean {
  const record = readManagerCleanup(home, space);
  if (!record) return true;
  return record.instanceId === attempt.current && record.phase !== "unknown" && !readStaleManagerCleanup(home, space);
}

/** The spaces this computer holds for an account, each with the catalog id recorded here: its own
 *  saved custody record, or a catalog registration naming it as owner. Never what an account's
 *  document lists. */
function accountCustody(saved: Saved, owner: string): Map<string, string> {
  const held = new Map<string, string>();
  for (const [space, state] of Object.entries(saved.spaces)) if (state.owner === owner && state.removedAt === undefined) held.set(space, state.id);
  for (const entry of readMeshRegistry().entries)
    if (entry.origin === "catalog" && entry.catalogOwner === owner && entry.catalogId && !held.has(entry.space) && !saved.spaces[entry.space]) held.set(entry.space, entry.catalogId);
  return held;
}

export class DamagedAccountSpaceState extends Error {}

export function readSavedSpaces(file: string): Saved {
  if (!existsSync(file)) return { v: 1, spaces: {} };
  const text = readFileSync(file, "utf8");
  let raw: Saved | null;
  try { raw = JSON.parse(text) as Saved | null; }
  catch { throw new DamagedAccountSpaceState("invalid account space state"); }
  if (raw?.v !== 1 || !raw.spaces || typeof raw.spaces !== "object" || Array.isArray(raw.spaces)
    || Object.values(raw.spaces).some(row => !row || typeof row.owner !== "string" || typeof row.id !== "string" || !Number.isSafeInteger(row.revision) || row.revision < 0 || !validRemovalAttempt(row.removalAttempt) || (row.removedAt !== undefined && (!Number.isSafeInteger(row.removedAt) || row.removedAt < 0))))
    throw new DamagedAccountSpaceState("invalid account space state");
  return raw;
}

function catalogWrite(observe: ObserveWrite | undefined, write: () => void): void {
  try { write(); }
  catch (error) { observe?.(error, writeDirectory(error, meshesDir())); throw error; }
}

/** Move a space's catalog registration from one owner to another, as custody moves with it. */
function moveCatalogOwner(slug: string, from: string, to: string, observe?: ObserveWrite, catalogId?: string): void {
  const registered = findMesh(slug);
  if (registered?.origin === "catalog" && registered.catalogOwner === from && (catalogId === undefined || registered.catalogId === catalogId))
    catalogWrite(observe, () => recordMeshes([{ ...registered, catalogOwner: to }]));
}

/** Re-key a space saved under the same person's other Cotal Cloud address, and its catalog
 *  registration, to this account, the way a transfer does: never held against them, nothing
 *  disconnected or duplicated. Custody (which holds no issuer) and the registration must both pass:
 *  the custody owner is this account's explicit Cloud alias key with the same stable id, and the
 *  registration is that same owner's, with the same id and this account's issuer. Either alone, or a
 *  registration that is missing or another provider's, folds nothing. */
function rekeyCloudAlias(prior: ManagedSpace, account: AuthSpaceCatalogAccount, row: { slug: string; id: string }, observe?: ObserveWrite): boolean {
  const aliases = cloudAliasOwnerKeys(account);
  if (prior.id !== row.id || !aliases.has(prior.owner)) return false;
  // The registration may already carry this account's key: a run that re-keyed it was stopped before
  // custody was saved. That registration passes the same checks, and this run finishes the move.
  if (!cloudAliasRegistration(findMesh(row.slug), account, row, new Set([prior.owner, account.ownerKey]))) return false;
  moveCatalogOwner(row.slug, prior.owner, account.ownerKey, observe, row.id);
  prior.owner = account.ownerKey;
  return true;
}

/** The space's custody root was created under the person's OLD Cloud address's owner key: the fold
 *  re-keys `catalogOwner` but keeps the custody root, so its path is the lasting record that this
 *  registration came from the old address. */
function custodyFromOldCloud(slug: string, account: AuthSpaceCatalogAccount): boolean {
  const custody = findMesh(slug)?.catalogRoot;
  if (!custody) return false;
  const catalog = join(homeCotalDir(), "catalog");
  return [...cloudAliasOwnerKeys(account)].some(old => resolve(custody) === join(catalog, old, encodeURIComponent(slug)));
}

/** Move a folded space's retained Manager authority route to the current Cloud address, in the same
 *  run as the registration and on every later one, before anything hosted is asked to answer, so a
 *  computer that folded before this existed recovers by itself. All four fold conditions must hold on
 *  the registration: the account is on the
 *  current Cloud address with an old-address alias, the registration has this account's issuer and
 *  the row's stable id, it is catalog-owned by this account, and its custody root still sits under the
 *  old address's owner key. The auth package then moves only an old-to-current Cloud route with the
 *  same path; anything else keeps refusing at the authority endpoint. */
function foldCloudAuthorityRoute(home: string, row: { slug: string; id: string }, account: AuthSpaceCatalogAccount): boolean {
  const entry = findMesh(row.slug);
  if (!entry || cloudAliasOwnerKeys(account).size === 0 || !custodyFromOldCloud(row.slug, account)) return false;
  if (!cloudAliasRegistration(entry, account, row, new Set([account.ownerKey]))) return false;
  if (entry.userAuth?.provider !== "cotal") return false;
  // Kept routes live under the registration's root (retained before every start), under the catalog
  // custody root when setup moved the registration to a project folder, and under the hosted
  // Manager's own daemon root, which every renewal reads. Each one present moves; an absent one is
  // pinned fresh from the registration on its next read, as on any first start.
  // A kept route file that can't be read (damaged, wrong store, not a regular file) is left exactly
  // as it is: the fold never fails the registration import or the custody save. The Manager's own
  // read of it keeps refusing as before, so nothing is hidden.
  let moved = false;
  for (const root of new Set([entry.root, entry.catalogRoot ?? entry.root, daemonManagerRoot(row.slug, home)])) {
    if (!existsSync(join(root, ".cotal"))) continue;
    try { moved = foldManagerAuthorityRoute(workspaceSecretStore(root), userAuthStateDir(root, row.slug, { readOnly: true }), row.slug) || moved; }
    catch { /* left as is; renewal reports it */ }
  }
  return moved;
}

/** The old Cloud address's own snapshot, while the same person is also signed in through the current
 *  one: a space already re-keyed to the current address is theirs and served there. It is never a
 *  space held by someone else, so no refusal, conflict or move back is recorded for it. */
function movedToCurrentCloud(prior: ManagedSpace | undefined, account: AuthSpaceCatalogAccount, row: { slug: string; id: string }): boolean {
  const successor = cloudSuccessorOwnerKey(account);
  return prior !== undefined && successor !== undefined && prior.id === row.id && prior.owner === successor
    && cloudAliasRegistration(findMesh(row.slug), account, row, new Set([successor]));
}

function saveAccountSpaces(file: string, saved: Saved, observe?: ObserveWrite): void {
  const directory = join(file, "..");
  observeWrite(observe, directory, () => { keepPrivateDir(directory); keepSecretFile(file, JSON.stringify(saved)); });
}

/** Record local removal while the caller excludes daemon startup. Polling already honors
 * removedAt for the same binding and permits explicit re-enable or a newer revision. */
export function holdOfflineAccountWithdrawal(home: string, space: string): void {
  const file = join(home, "daemon", "account-spaces.json");
  const saved = readSavedSpaces(file);
  const row = saved.spaces[space];
  if (!row || row.removedAt === row.revision) return;
  row.removedAt = row.revision;
  saveAccountSpaces(file, saved);
}

/** The list row an attempt failed with, and the account whose list it was. */
type FailedRow = { owner: string; signature: string };

/** A failed attempt holds a space for 30 s. The hold keeps the list row each account's attempt failed with, in the same record, so no
 *  path can set or clear the time without the row. A hold is keyed by the space's name. Two accounts that list one space send different
 *  rows for it, so each row is compared with the last one of its own account. */
interface Holds {
  set(space: string, failed?: FailedRow): void;
  clear(space: string): void;
  /** Drops what one account's attempt left. The hold stands for the others. */
  forget(space: string, owner: string): void;
  active(space: string): boolean;
  /** Whether a removal that failed holds the space. A start that failed holds up no removal. */
  removing(space: string): boolean;
  /** Whether this account's list now carries a held space as served in a row that differs from the one its last attempt failed with. The
   *  same row again, or a row that still marks it unavailable, keeps the hold. */
  endedBy(row: { slug: string }, seen: FailedRow): boolean;
}

type HeldRow = { id: string; slug: string; registration?: unknown };

function createHolds(): Holds {
  const held = new Map<string, { until: number; rows?: Map<string, string> }>();
  const active = (space: string) => {
    const hold = held.get(space);
    if (!hold) return false;
    if (Date.now() < hold.until) return true;
    held.delete(space);
    return false;
  };
  return {
    set: (space, failed) => {
      const now = Date.now();
      for (const [key, hold] of held) if (hold.until <= now) held.delete(key);
      held.set(space, { until: now + 30_000, ...(failed ? { rows: new Map(held.get(space)?.rows).set(failed.owner, failed.signature) } : {}) });
    },
    clear: space => { held.delete(space); },
    forget: (space, owner) => { held.get(space)?.rows?.delete(owner); },
    active,
    removing: space => active(space) && held.get(space)?.rows === undefined,
    endedBy: (row, { owner, signature }) => {
      const rows = held.get(row.slug)?.rows;
      return rows !== undefined && !("unavailable" in row) && rows.get(owner) !== signature;
    },
  };
}

/** What the wanted list says about one space's row: its binding revision, its id, a digest of its registration and whether it is
 *  served. The digest stays in memory. The role is left out because starting a Manager never reads it. */
const rowSignature = (row: HeldRow, bindingRevisions: Record<string, number>) =>
  `${bindingRevisions[row.id]}:${row.id}:${row.registration === undefined ? "" : createHash("sha256").update(JSON.stringify(row.registration)).digest("hex")}:${"unavailable" in row ? "unavailable" : "ready"}`;

/** Ends the holds on spaces an account leaves, except those another account still wants or has saved. */
function releaseHolds(holds: Holds, spaces: Iterable<string>, owner: string, desiredByOwner: Map<string, Set<string>>, saved: Saved): void {
  for (const space of spaces) {
    const savedByOther = saved.spaces[space] !== undefined && saved.spaces[space]!.owner !== owner;
    const wantedByOther = [...desiredByOwner].some(([key, wanted]) => key !== owner && wanted.has(space));
    if (!savedByOther && !wantedByOther) holds.clear(space); else holds.forget(space, owner);
  }
}

/** Replaces what an account wants. A space the new list drops, that nothing saved, loses its hold: no later list asks about it. */
function replaceDesired(owner: string, desired: Set<string>, desiredByOwner: Map<string, Set<string>>, saved: Saved, holds: Holds): void {
  releaseHolds(holds, [...(desiredByOwner.get(owner) ?? [])].filter(space => !desired.has(space) && saved.spaces[space] === undefined), owner, desiredByOwner, saved);
  desiredByOwner.set(owner, desired);
}

/** The name goes in only when it is a space name the daemon accepts anywhere else; the account host's text never reaches the log raw. The
 *  reason is the one the status shows: a fixed sentence, or a message of letters, spaces and hyphens only. */
const didNotStart = (space: string, reason: string) => `daemon: the Manager for ${isDaemonSpaceName(space) ? space : "a space"} did not start; trying again when the list changes or in 30 seconds. Reason: ${reason}`;

function clearOwnerState(
  owner: string,
  saved: Saved,
  refusals: Map<string, string>,
  holds: Holds,
  desiredByOwner: Map<string, Set<string>>,
  persist: () => void,
): void {
  let changed = false;
  releaseHolds(holds, desiredByOwner.get(owner) ?? [], owner, desiredByOwner, saved);
  for (const [space, state] of Object.entries(saved.spaces)) {
    if (state.owner !== owner) continue;
    delete saved.spaces[space]; refusals.delete(space); holds.clear(space); changed = true;
  }
  desiredByOwner.delete(owner);
  if (changed) persist();
}

function transferSpaceCustody(
  space: string,
  account: AuthSpaceCatalogAccount,
  expectedHolder: string,
  signal: AbortSignal,
  saved: Saved,
  conflicts: Map<string, { owner: string; candidate: string; holder: string }>,
  recoverable: (owner: string) => boolean,
  signedIn: Set<string>,
  desiredByOwner: Map<string, Set<string>>,
  refusals: Map<string, string>,
  holds: Holds,
  persist: () => void,
  observe?: ObserveWrite,
): void {
  signal.throwIfAborted();
  const conflict = conflicts.get(space);
  const prior = saved.spaces[space];
  if (!conflict || !prior || prior.owner !== conflict.owner || conflict.candidate !== account.ownerKey || conflict.holder !== expectedHolder)
    throw new Error("The holding account changed. Refresh the space and confirm again.");
  if (!recoverable(prior.owner)) throw new Error("The holding account is still answering. Its connection was not moved.");
  if (!signedIn.has(account.ownerKey) || !account.issuer || !account.sub || !desiredByOwner.get(account.ownerKey)?.has(space))
    throw new Error("Sign in again and refresh your spaces before moving this connection.");
  moveCatalogOwner(space, prior.owner, account.ownerKey, observe);
  prior.owner = account.ownerKey; persist(); conflicts.delete(space); refusals.delete(space); holds.clear(space);
}

type ReportSpace = { id: string; slug: string };

function answeringManagers(managers: Managers, rows: readonly ReportSpace[]) {
  return rows.flatMap(row => {
    const manager = managers.status(row.slug);
    return manager.state === "answering" && manager.instanceId ? [{ spaceId: row.id, instanceId: manager.instanceId }] : [];
  }).sort((a, b) => a.spaceId.localeCompare(b.spaceId));
}

function createHostingReport(saved: Saved, managers: Managers) {
  const failures = new Map<string, Map<string, ManagerStartFailureCode>>();
  return {
    desired(owner: string, rows: readonly ReportSpace[]) {
      const current = failures.get(owner) ?? new Map<string, ManagerStartFailureCode>();
      failures.set(owner, current);
      const ids = new Set(rows.map(row => row.id));
      for (const id of current.keys()) if (!ids.has(id)) current.delete(id);
      return current;
    },
    forget(owner: string) { failures.delete(owner); },
    managerStartFailures(owner: string, rows: readonly ReportSpace[], computer: string, moved?: (row: ReportSpace) => boolean) {
      const byId = new Map<string, ManagerStartFailureCode>();
      for (const row of rows) {
        const savedSpace = saved.spaces[row.slug];
        // Served under the same person's current Cloud address: nothing failed to start for this one.
        if (moved?.(row)) continue;
        if (savedSpace?.removedAt !== undefined || managers.status(row.slug).state === "answering") continue;
        const observed = savedSpace?.owner === owner && savedSpace.id === row.id ? managers.startupFailure(row.slug) : undefined;
        const code = managers.hasLiveChild(row.slug) ? observed : savedSpace && savedSpace.owner !== owner ? "space-unavailable" :
          failures.get(owner)?.get(row.id) ?? observed;
        if (code) byId.set(row.id, code);
      }
      return [...byId].sort(([a], [b]) => a.localeCompare(b)).map(([id, code]) => managerStartFailure(id, code, computer));
    },
  };
}

/** `session` is null where the sign-in can't be read, and the record then stands without it. */
function withdrawn(home: string, space: string, owner: string, id: string, bindingRevision: number, session?: string | null): boolean {
  const row = readManagerWithdrawal(home, space);
  return !!(row?.local && row.completed && row.binding.owner === owner && row.binding.id === id &&
    bindingRevision === row.binding.revision && (session === null || row.binding.session === session));
}

/** What a space reads while its connection is not reported lost. Its agent host decides. This computer's own service registration there,
 *  if it has one, is reported beside it, except where the space was left and that registration couldn't be removed. */
function hostedObserved(host: HostedManager["state"], service: string, desired: boolean): string {
  if (host === "answering") return "connected";
  if (host === "starting" || host === "restarting") return "starting";
  return !desired && service === "local-state-error" ? service : host;
}

function locallyRemovedSpace(home: string, space: string, prior: ManagedSpace | undefined): boolean {
  const owner = prior && knownMachineAccounts(home).find(account => account.ownerKey === prior.owner);
  const login = owner && loadIdpSession(home, owner.idpUrl);
  const session = owner && login?.sub ? managerLogin(owner.idpUrl, login.sub, login.token).session : undefined;
  return (prior && withdrawn(home, space, prior.owner, prior.id, prior.revision, session)) || prior?.removedAt !== undefined;
}

/** For the space list, which goes on while the accounts saved here can't be read. */
function listedAsRemoved(home: string, space: string, prior: ManagedSpace | undefined): boolean {
  try { return locallyRemovedSpace(home, space, prior); }
  catch { return prior !== undefined && (prior.removedAt !== undefined || withdrawn(home, space, prior.owner, prior.id, prior.revision, null)); }
}

const RECORDS_LEFT = "local service records were not fully removed";

/** Take this computer out of the space. False where only its own records of the space are left. */
async function disconnectAccountSpace(services: ServiceConnections, managers: Managers, space: string): Promise<boolean> {
  await managers.refresh(space);
  let gone: boolean;
  try { await managers.disconnect(space, { account: true }); }
  // Also where nothing was asked of the space: what this computer knew of it would refuse the space when it is turned on again.
  finally { gone = (await services.disconnect(space)).state !== "local-state-error"; }
  return gone;
}

/** The old registration of the space's agent host is gone, and the removal is finished once this computer's own records of the space are
 *  gone too. Where they aren't, it is a removal like any other that failed, and a later list tries it again. */
async function ownRecordsGone(services: ServiceConnections, space: string, state: ManagedSpace): Promise<boolean> {
  delete state.removalAttempt;
  return (await services.disconnect(space)).state !== "local-state-error";
}

/** What a repair answers then. */
function recordsLeft(space: string, state: ManagedSpace, persist: () => void): StaleCleanupOutcome {
  delete state.removalAttempt; persist();
  return afterRemovalUnfinished(space, "disconnect", RECORDS_LEFT);
}

/** Reconcile through the same checked service and Manager operations as local setup. */
async function askForApprovalAgain(services: ServiceConnections, space: string, refusals: Map<string, string>, holds: Holds) {
  const result = await services.register(space, undefined, true);
  if (result.outcome === "approval-required" || result.outcome === "pending") { refusals.delete(space); holds.clear(space); }
  return result;
}

function currentManagerRefusal(saved: string | undefined, hosted: HostedManager | undefined, deferred: boolean): string | undefined {
  if (isManagerStatusScopeRefused(hosted)) return hosted?.lastRefusal;
  // The same as where the account's own check found it, so the row offers the same way out.
  const other = hosted?.state === "refused" ? otherSpace(hosted.lastRefusal) : undefined;
  if (other) return other;
  if (saved === undefined && deferred) return hosted?.lastRefusal;
  if (saved !== SPACE_ACCESS_UNCONFIRMED) return saved;
  return hosted?.accessObservation ?? (hosted?.state === "starting" ? "Manager is not answering" : undefined);
}

/** The account a removal of this space must name, and a digest of the records that say so. Without a readable registry
 *  there is neither, so only a removal that names no account goes on. */
function disconnectCustody(home: string, saved: Saved, space: string): { provider: string | null; custody?: string } {
  let accounts: ReturnType<typeof spaceAccounts>;
  try { accounts = spaceAccounts(home, saved); }
  catch (error) {
    if (!isMeshRegistryError(error)) throw error;
    return { provider: null };
  }
  const entry = accounts.registered.get(space), state = saved.spaces[space];
  const custody = createHash("sha256").update(JSON.stringify([space, state?.owner, entry?.catalogOwner, entry?.catalogId,
    entry?.userAuth?.provider, entry?.userAuth?.idp.url, entry?.userAuth?.idp.issuer])).digest("hex");
  return { provider: accounts.provider(space), custody };
}

export function createAccountReconciler(home: string, services: ServiceConnections, managers: Managers, observe?: ObserveWrite, notify = () => {}, log: (line: string) => void = () => {}) {
  const file = join(home, "daemon", "account-spaces.json"), saved = readSavedSpaces(file), switches = new SpaceSwitches();
  const persist = () => saveAccountSpaces(file, saved, observe);
  const refusals = new Map<string, string>(), removing = new Set<string>();
  const attemptedSessions = new WeakMap<RemovalAttempt, AbortSignal | undefined>();
  const report = createHostingReport(saved, managers);
  const holds = createHolds();
  const conflicts = new Map<string, { owner: string; candidate: string; holder: string }>();
  const health = new Map<string, number>();
  let signedIn = new Set<string>();
  const connectedHere = (space: string) => services.status(space).state === "connected" || managers.status(space).state === "answering";
  const disconnect = async (space: string) => { if (!await disconnectAccountSpace(services, managers, space)) throw new Error(RECORDS_LEFT); };
  const queue = new SpaceQueue(notify), { serial } = queue;
  /** With `owner`, the space is off in that account too, which holds it here if any does. */
  const localRemoval = (space: string, owner?: string) => {
    if (owner) desiredByOwner.set(owner, new Set([...(desiredByOwner.get(owner) ?? [])].filter(item => item !== space)));
    const state = saved.spaces[space];
    if (state) { removedHere(state); queue.forget(); persist(); }
    // Why it didn't connect is over with it, and so is what turned it on.
    refusals.delete(space); switches.switched(space);
  };
  /** The start from before the removal is forgotten by then. Whatever else puts a space back has to see to that too: at the end of the turn that
   *  took it away, or right then where no turn did. */
  const localAddition = (space: string, owner?: string) => {
    if (owner) desiredByOwner.set(owner, new Set([...(desiredByOwner.get(owner) ?? []), space]));
    clearWithdrawal(home, space);
    const state = saved.spaces[space];
    if (state && (owner === undefined || state.owner === owner)) { delete state.removedAt; delete state.removalAttempt; persist(); holds.clear(space); }
  };
  const desiredByOwner = new Map<string, Set<string>>();
  const desiredAll = () => new Set([...desiredByOwner.values()].flatMap(set => [...set]));
  const wanted = (space: string) => [...desiredByOwner.values()].some(spaces => spaces.has(space));
  const finishRemoval = (space: string, state: ManagedSpace) => {
    delete saved.spaces[space];
    try { persist(); }
    catch (error) { saved.spaces[space] = state; throw error; }
    refusals.delete(space); holds.clear(space);
  };
  const mayAttempt = (attempt: RemovalAttempt, signal?: AbortSignal) => !attemptedSessions.has(attempt) || attemptedSessions.get(attempt) !== signal;
  const autoRemove = async (space: string, state: ManagedSpace, signal?: AbortSignal) => {
    if (signal?.aborted || wanted(space)) return;
    const manager = managers.status(space);
    if (manager.hostingIntent !== false || manager.lastRefusal !== STALE_MANAGER_CLEANUP) return;
    const stale = readStaleManagerCleanup(home, space);
    if (!stale || (state.removalAttempt?.recorded === stale.recorded && state.removalAttempt.current === stale.current && !mayAttempt(state.removalAttempt, signal))) return;
    const previous = state.removalAttempt;
    const attempt: RemovalAttempt = { recorded: stale.recorded, current: stale.current };
    // Keep progress/failure across restart, but allow one fresh guarded attempt per daemon and sign-in session.
    state.removalAttempt = attempt;
    try { persist(); }
    catch (error) { state.removalAttempt = previous; throw error; }
    attemptedSessions.set(attempt, signal);
    removing.add(space); notify();
    try {
      const { repair } = await managers.repairCleanup(space, { withdrawnOnly: true, expected: stale });
      if (repair.state === "removed") { if (await ownRecordsGone(services, space, state)) finishRemoval(space, state); else persist(); }
      else if (repair.state === "removed-unfinished") attempt.failure = "The old registration was removed, but disconnect did not finish.";
      else if (repair.state === "still-answers") attempt.failure = "The space could not verify that the old agent host is gone.";
      else attempt.failure = "The space did not confirm removal of the old registration.";
    } catch (error) {
      attempt.failure = error instanceof StaleManagerAuthorityRefusal ? error.message : "The background service could not verify or remove the old registration.";
    } finally { removing.delete(space); notify(); }
    if (attempt.failure) persist();
  };
  const removeUndesired = async (space: string, state: ManagedSpace, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (state.removalAttempt && !retryStalePair(home, space, state.removalAttempt, mayAttempt(state.removalAttempt, signal))) return;
    try { await disconnect(space); }
    catch {
      refusals.set(space, DISCONNECT_REFUSED); holds.set(space);
      await autoRemove(space, state, signal);
      return;
    }
    finishRemoval(space, state);
  };
  const apply = (account: AuthSpaceCatalogAccount, snapshot: SpaceCatalogSnapshot, revision: number, bindingRevisions: Record<string, number>, fresh = true, signal?: AbortSignal, current = () => true) => serial(async () => {
    signal?.throwIfAborted();
    if (!current()) return;
    if (snapshot.spaces.some(row => !Number.isSafeInteger(bindingRevisions[row.id]) || bindingRevisions[row.id]! <= 0 || bindingRevisions[row.id]! > revision)) throw new Error("invalid binding revisions");
    const desired = new Set(snapshot.spaces.map(row => row.slug));
    replaceDesired(account.ownerKey, desired, desiredByOwner, saved, holds);
    const failures = report.desired(account.ownerKey, snapshot.spaces);
    const login = loadIdpSession(home, account.idpUrl);
    const session = login?.sub ? managerLogin(account.idpUrl, login.sub, login.token).session : undefined;
    for (const [space, state] of Object.entries(saved.spaces)) {
      if (state.owner !== account.ownerKey || desired.has(space)) continue;
      if (withdrawn(home, space, state.owner, state.id, state.revision, session) || holds.removing(space)) continue;
      if (state.removedAt !== undefined) { if (fresh) { delete saved.spaces[space]; persist(); } continue; }
      await removeUndesired(space, state, signal);
    }
    assertSpacesFolder(saved);
    await reconcileDesiredSpaces({ account, snapshot, bindingRevisions, fresh, signal, session, failures, saved, persist, conflicts,
      refusals, holds, managers, switches, queue, desiredByOwner, home, observe, connectedHere, disconnect, log });
  });
  const repairRemoval = (space: string, withdrawnOnly: boolean) => serial(async () => {
    const state = saved.spaces[space];
    const hosting = managers.status(space).hostingIntent === true;
    const desired = wanted(space);
    const withdrawn = canFinishSpaceWithdrawal(hosting, desired, !hosting && desired && locallyRemovedSpace(home, space, state));
    if (withdrawnOnly && !withdrawn) throw new Error(hosting ? "This computer is set to host the space again."
      : WITHDRAWAL_NEEDED);
    if (state?.removalAttempt && withdrawn && finishableRemoval(home, space, state.removalAttempt)) {
      if (!await disconnectAccountSpace(services, managers, space)) return { ...managers.status(space), repair: recordsLeft(space, state, persist) };
      finishRemoval(space, state);
      return { ...managers.status(space), repair: { state: "removed" as const, message: `The old registration in ${space} was removed and the space stays disconnected from this computer.` } };
    }
    const result = await managers.repairCleanup(space, { withdrawnOnly });
    if (result.repair.state !== "removed" || !state || wanted(space) || result.hostingIntent !== false) return result;
    if (await ownRecordsGone(services, space, state)) { finishRemoval(space, state); return result; }
    return { ...result, repair: recordsLeft(space, state, persist) };
  });
  const recoverable = (owner: string) => !signedIn.has(owner) || (health.get(owner) ?? 0) >= 3;
  const recoveryFor = (space: string) => {
    const conflict = conflicts.get(space);
    return conflict && saved.spaces[space]?.owner === conflict.owner && recoverable(conflict.owner)
      && signedIn.has(conflict.candidate) && desiredByOwner.get(conflict.candidate)?.has(space)
      ? { holder: conflict.holder, candidate: conflict.candidate } : undefined;
  };
  const spaceView = (space: string, desired: boolean) => {
    const prior = saved.spaces[space];
    const removed = listedAsRemoved(home, space, prior);
    const hosted = removed ? undefined : managers.status(space), service = services.status(space).state;
    // An answering Manager lets the account launch here; one that lost its connection names why.
    const observed = !hosted ? "removed on this computer" : isManagerStatusScopeRefused(hosted) ? "refused" : hosted.connection?.state ?? hostedObserved(hosted.state, service, desired);
    const deferred = desired && !conflicts.has(space) && hosted?.windowsActivationDeferred === true;
    const removal = !desired && !removed && hosted?.hostingIntent === false && prior?.removalAttempt;
    const progress = removal ? removing.has(space) ? { state: "running" as const } : { state: "failed" as const, reason: removal.failure ?? INTERRUPTED_REMOVAL } : undefined;
    const lastRefusal = progress?.state === "running" ? undefined : progress?.state === "failed" ? DISCONNECT_REFUSED : currentManagerRefusal(refusals.get(space), hosted, deferred);
    return { space, desired, observed, ...(service !== "not-requested" ? { machineService: service } : {}),
      ...(progress ? { removal: progress } : {}), ...(lastRefusal ? { lastRefusal } : {}), ...(deferred ? { windowsActivationDeferred: true as const } : {}), custodyRecovery: recoveryFor(space) };
  };
  return { apply, localRemoval, localAddition, serial, switches, queue, repairRemoval,
    askAgain: (space: string) => serial(() => askForApprovalAgain(services, space, refusals, holds)),
    attemptedRemoval: (space: string) => saved.spaces[space]?.removalAttempt !== undefined,
    accountHealth(owner: string, answering: boolean) { health.set(owner, answering ? 0 : (health.get(owner) ?? 0) + 1); },
    transfer: (space: string, account: AuthSpaceCatalogAccount, expectedHolder: string, signal: AbortSignal) => serial(async () => {
      transferSpaceCustody(space, account, expectedHolder, signal, saved, conflicts, recoverable, signedIn, desiredByOwner, refusals, holds, persist, observe); switches.switched(space);
    }),
    hostedManagers: (rows: readonly ReportSpace[]) => answeringManagers(managers, rows), managerStartFailures: (account: AuthSpaceCatalogAccount, rows: readonly ReportSpace[], computer: string) => report.managerStartFailures(account.ownerKey, rows, computer, row => movedToCurrentCloud(saved.spaces[row.slug], account, row)),
    custody: (owner: string) => accountCustody(saved, owner),
    retainAccounts(owners: string[]) { signedIn = new Set(owners); for (const [key, spaces] of desiredByOwner) if (!signedIn.has(key)) { releaseHolds(holds, spaces, key, desiredByOwner, saved); desiredByOwner.delete(key); report.forget(key); } queue.forget(); },
    logoutOwner: (owner: string) => { clearOwnerState(owner, saved, refusals, holds, desiredByOwner, persist); report.forget(owner); },
    spacesForOwner: (owner: string): string[] => Object.entries(saved.spaces).filter(([, state]) => state.owner === owner && state.removedAt === undefined).map(([space]) => space),
    ownerForSpace: (space: string): string | undefined => saved.spaces[space]?.owner, held: (space: string) => heldSpace(saved.spaces[space]),
    disconnectCustody: (space: string) => disconnectCustody(home, saved, space),
    view: () => reconciledSpaceRows(home, saved, desiredAll(), connectedHere, spaceView),
    settled: () => queue.settled(),
  };
}

/** The list that turned a space on again after it was removed here. It counts for that removal only, and registering the space replaces its record. */
const turnedOnAgain = new WeakMap<ManagedSpace, SpaceCatalogSnapshot>();

const heldSpace = (state: ManagedSpace | undefined) => state && { owner: state.owner, id: state.id, revision: state.revision, removed: state.removedAt !== undefined };
function removedHere(state: ManagedSpace): void { state.removedAt = state.revision; turnedOnAgain.delete(state); }

/** Whether a list leaves a space removed here as it is. One from before the removal does. The very list that turned the space on
 *  again counts for later attempts too. */
function staysRemoved(prior: ManagedSpace, removedAt: number, revision: number, snapshot: SpaceCatalogSnapshot, fresh: boolean): boolean {
  if (revision <= removedAt || (!fresh && turnedOnAgain.get(prior) !== snapshot)) return true;
  turnedOnAgain.set(prior, snapshot);
  return false;
}

/** Turning a space off here ends its agents, and a space whose record is gone from this computer's folder of spaces counts as turned off. A
 *  folder that is missing or can't be read says that of none. The list is applied once it can be read again. */
function assertSpacesFolder(saved: Saved): void {
  if (Object.values(saved.spaces).every(state => state.removedAt !== undefined)) return;
  const folder = meshesDir();
  try { readdirSync(folder); }
  catch (cause) { throw new MeshRegistryError(folder, `the folder with this computer's spaces, ${folder}, can't be read, so Cotal can't tell whether one of them was removed here`, { cause }); }
}

async function reconcileDesiredSpaces({ account, snapshot, bindingRevisions, fresh, signal, session, failures, saved, persist, conflicts,
  refusals, holds, managers, switches, queue, desiredByOwner, home, observe, connectedHere, disconnect, log }: {
  account: AuthSpaceCatalogAccount; snapshot: SpaceCatalogSnapshot; bindingRevisions: Record<string, number>; fresh: boolean; signal?: AbortSignal;
  session?: string; failures: Map<string, ManagerStartFailureCode>; saved: Saved; persist: () => void;
  conflicts: Map<string, { owner: string; candidate: string; holder: string }>; refusals: Map<string, string>; holds: Holds;
  managers: Managers; switches: SpaceSwitches; queue: SpaceQueue; desiredByOwner: ReadonlyMap<string, ReadonlySet<string>>; home: string; observe?: ObserveWrite;
  connectedHere: (space: string) => boolean; disconnect: (space: string) => Promise<void>; log: (line: string) => void;
}) {
    const connect = async (row: SpaceCatalogSnapshot["spaces"][number]) => {
      signal?.throwIfAborted();
      // A Cancel of what turned the space on ends this at once. It says how the space goes on, and holds back a start that has begun.
      const cancelled = switches.signal(row.slug);
      if (cancelled?.aborted) return;
      if (withdrawn(home, row.slug, account.ownerKey, row.id, bindingRevisions[row.id]!, session)) { failures.delete(row.id); return; }
      const prior = saved.spaces[row.slug];
      if (prior && prior.owner !== account.ownerKey && rekeyCloudAlias(prior, account, row, observe)) { persist(); conflicts.delete(row.slug); refusals.delete(row.slug); }
      if (prior && movedToCurrentCloud(prior, account, row)) { failures.delete(row.id); return; }
      if (prior && prior.owner !== account.ownerKey) {
        const holder = knownMachineAccounts(home).find(item => item.ownerKey === prior.owner);
        if (holder && account.issuer && account.sub && !("unavailable" in row)) conflicts.set(row.slug, { owner: prior.owner, candidate: account.ownerKey, holder: holder.idpUrl });
        else if (conflicts.get(row.slug)?.candidate === account.ownerKey) conflicts.delete(row.slug);
        refusals.set(row.slug, `The local space connection is held by ${holder?.idpUrl ?? "an unknown account"}.`);
        return;
      }
      if (prior?.removedAt !== undefined && staysRemoved(prior, prior.removedAt, bindingRevisions[row.id]!, snapshot, fresh)) return;
      if (prior && prior.removedAt === undefined && !findMesh(row.slug)) {
        removedHere(prior); persist();
        try { await disconnect(row.slug); }
        catch { refusals.set(row.slug, "local removal could not stop the space; inspect daemon status"); }
        return;
      }
      // Taken before the import below, which replaces row.registration with its checked copy: a hold must compare the row as the list sent it.
      const signature = rowSignature(row, bindingRevisions), start = `${account.ownerKey}:${signature}`, failedRow = { owner: account.ownerKey, signature };
      // Its start from an earlier list is under way, and nothing about the space has changed. The next list looks at it again.
      if (queue.starting(row.slug, start)) return;
      if (holds.active(row.slug) && !holds.endedBy(row, failedRow)) return;
      // One for what an earlier list said counts for nothing from here on. This one starts once that one has ended.
      const earlier = queue.drop(row.slug);
      const failed = (error: unknown) => {
        const safe = isCommandFailure(error) && error.native?.code === "HOME_WRITE_PROTECTION"
          ? "Cotal couldn't save the space list. Run `cotal status` to see what to do."
          : error instanceof Error && /^[a-z -]{1,100}$/i.test(error.message) ? error.message : "space connection refused; inspect daemon status";
        const previous = refusals.get(row.slug);
        refusals.set(row.slug, safe); holds.set(row.slug, failedRow);
        if (!managers.hasLiveChild(row.slug)) log(didNotStart(row.slug, safe));
        else if (previous !== safe) log(`daemon: the Manager for ${isDaemonSpaceName(row.slug) ? row.slug : "a space"} is running, but its status could not be confirmed; trying again`);
        if (!managers.hasLiveChild(row.slug) && (error instanceof ManagerStartupError || !managers.startupFailure(row.slug)))
          failures.set(row.id, managerStartupCode(error));
      };
      try {
        if ("unavailable" in row) throw new ManagerStartupError("space-unavailable", "account space is currently unavailable");
        const legacy = !prior && connectedHere(row.slug);
        catalogWrite(observe, () => { importAccountComputerSpace(account, row); foldCloudAuthorityRoute(home, row, account); });
        if (legacy) { failures.delete(row.id); return; }
        // Persist custody before the first operation, so restart knows which spaces it may remove.
        saved.spaces[row.slug] = { owner: account.ownerKey, id: row.id, revision: bindingRevisions[row.id]! }; persist();
        if (managers.startupFailure(row.slug) === "connector-generation-mismatch") return;
      } catch (error) { return failed(error); }
      // What held it back after an earlier failure is over with this start.
      holds.clear(row.slug);
      // From here on it goes on beside the queue. What it finds counts as long as this record holds the space for the account here, the account
      // wants it, and no Cancel or sign-out came. The queue sees to it that a start which stopped counting never counts again.
      const record = saved.spaces[row.slug]!;
      queue.startListed(row.slug, start, () => saved.spaces[row.slug] === record && record.removedAt === undefined && record.owner === account.ownerKey
        && desiredByOwner.get(account.ownerKey)?.has(row.slug) === true && !signal?.aborted && !cancelled?.aborted, async (still, begun) => { try {
        if (earlier) await unlessStopped(earlier, cancelled);
        if (!still()) return;
        await unlessStopped(checkHostingPrerequisite(row.slug, home, managers.hasLiveChild(row.slug)), cancelled);
        if (!still()) return;
        failures.delete(row.id);
        const manager = await unlessStopped(ensureHostedManager(row.slug, { refresh: managers.refresh,
          start: space => queue.start(ready => still() ? managers.start(space, () => { ready(); begun(); }) : Promise.resolve(managers.status(space))) }), cancelled);
        if (!still()) return;
        if (isManagerStatusScopeRefused(manager)) { failures.set(row.id, "permission-denied"); holds.set(row.slug, failedRow); log(didNotStart(row.slug, "the broker refused the Manager status request")); return; }
        if (manager.accessObservation === SPACE_ACCESS_UNCONFIRMED) {
          refusals.set(row.slug, SPACE_ACCESS_UNCONFIRMED); holds.set(row.slug, failedRow); return;
        }
        if (manager.state !== "answering") throw new Error("Manager is not answering");
        // An agent host is all that the account's spaces need here. A service registration that this computer already has in the space
        // stays as it is: the service that holds it goes on by itself, and turning the space off closes it.
        refusals.delete(row.slug); conflicts.delete(row.slug); holds.clear(row.slug);
      } catch (error) { if (still()) failed(error); } });
    };
    for (const ended of await Promise.allSettled(snapshot.spaces.map(connect))) if (ended.status === "rejected") throw ended.reason;
}
