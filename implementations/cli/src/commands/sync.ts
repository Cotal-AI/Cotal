import { LockReclaimError, LockTimeoutError, processStartToken, registry, resolveAuthProvider, type AuthProvider, type AuthSpaceCatalogResult, type FlagSpec, type FlagValues, type ParsedArgs, type SpaceCatalogConsumer } from "@cotal-ai/core";
import {
  CommandFailure,
  checkIdpUrl,
  codeSpan,
  getCurrent,
  homeCotalDir,
  jsonFlag,
  plainFlag,
  presentationOf,
  writeResult,
  type Cell,
  type OutputWarning,
  type Report,
  loadMeshes,
  readMesh,
  resolveMeshTarget,
  type MeshEntry,
  type RefusalCode,
} from "@cotal-ai/workspace";
import { shellWord } from "../lib/endpoint-errors.js";
import { displayCmd } from "../lib/self-exec.js";
import { consumeCatalogResult, prepareCatalogMigration, prepareCatalogTargets, validateCatalogSnapshot, type CatalogDiff, type SpaceCatalogSnapshot } from "../lib/space-catalog.js";
import { c } from "../ui.js";

export { importAccountComputerSpace, prepareCatalogMigration, prepareCatalogTargets, validateCatalogSnapshot, type CatalogDiff, type CatalogSpace, type SpaceCatalogSnapshot, type UnavailableCatalogSpace } from "../lib/space-catalog.js";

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

/** A catalog sync that another process still held when the lock's wait ran out, or a lock whose
 *  interrupted reclaim left a `.reclaim` file no running process holds; the command did nothing. The
 *  lock does not fence the files it guards, so its file may be removed only once the process in the
 *  way has stopped. That process is named as one to stop only when its start token, read now, matches
 *  the one in the lock record; otherwise, as always on Windows, the pid may belong to another process.
 *  A live reclaimer holds the `.reclaim` sentinel, and the stale lock under it is reclaimed once that
 *  file is gone. The core error stays the cause, so a caller can show the original text. */
export class CatalogLockRefusal extends CatalogPreparationError {
  constructor(error: LockTimeoutError | LockReclaimError) {
    const nothing = "this command did not refresh or apply any catalog";
    if (error instanceof LockReclaimError) {
      super(`the space catalog sync lock has a .reclaim file that no running process holds, left by an interrupted reclaim; ${nothing}`,
        "DEPENDENCY_UNAVAILABLE", `remove ${error.path}.reclaim only if the file remains, then retry the original command`);
    } else {
      const { path, owner: { pid, start }, reclaiming, waitMs } = error;
      const file = reclaiming ? `${path}.reclaim` : path;
      const confirmed = start !== undefined && processStartToken(pid) === start;
      super(confirmed
        ? `process ${pid} ${reclaiming ? "is clearing a stale space catalog sync lock and did not finish" : "holds the space catalog sync and did not release it"} within ${Math.round(waitMs / 1000)}s; ${nothing}`
        : `the space catalog sync lock was still in use after ${Math.round(waitMs / 1000)}s; its record names process ${pid}, which cannot be confirmed as the process that took it; ${nothing}`,
      "DEPENDENCY_UNAVAILABLE", confirmed
        ? `retry once process ${pid} finishes; if it is wedged, stop it first, then remove ${file} only if the file remains`
        : `retry once the other sync finishes; if process ${pid} is not a cotal process, the lock was left behind: remove ${file} only if the file remains`);
    }
    this.name = "CatalogLockRefusal";
    this.cause = error;
  }
}

/** Rethrow a catalog lock that stopped a refresh as the command's refusal; anything else unchanged. */
function catalogLockFailure(e: unknown): never {
  throw e instanceof LockTimeoutError || e instanceof LockReclaimError ? new CatalogLockRefusal(e) : e;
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

/** Targets read from a registry record by name, by selection or by this folder. */
const RECORDED_SOURCES: ReadonlySet<string> = new Set(["flag-space", "flag-space-override", "current", "local-recorded"]);

/** Whether the registry alone resolves the command's target to a mesh no catalog registered. A
 * catalog refresh cannot change that target: a listed name that collides keeps the local entry, and
 * a refresh removes or deselects only entries its own catalog registered. A broker-only `--server`
 * and the running-mesh count are not decided here, because a catalog entry takes part in both. */
function targetIsLocalRecord(values: { space?: string; server?: string; creds?: string }): boolean {
  if (values.space === undefined && (values.server !== undefined || values.creds !== undefined)) return false;
  try {
    const target = resolveMeshTarget(process.cwd(), { ...(values.space !== undefined ? { space: values.space } : {}), ...(values.server !== undefined ? { server: values.server } : {}), readOnly: true });
    return RECORDED_SOURCES.has(target.source) && target.origin !== "catalog";
  } catch {
    // The command reports why this target cannot be resolved; the refresh runs as before.
    return false;
  }
}

/** Shared once-per-command preparation. A command whose target is a registered mesh no catalog
 * registered does not refresh: nothing in a catalog decides that target. Every other
 * target-resolving call gives each signed-in account a chance to refresh inside the provider's
 * freshness window. An operational catalog target scopes that work to its own account and treats
 * its failure as fatal. Other targets warn once per account outage; diagnostics retain every result
 * for `status` and never refuse the command. Unknown names force a refresh even inside the freshness
 * window. */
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
  if (!diagnostics && command === undefined && !force && targetIsLocalRecord(values)) return;
  if (registry.all<AuthProvider>("auth-provider").length === 0) return;
  const provider = resolveAuthProvider();
  if (!provider.prepareSpaceCatalogs) return;
  const diffs: CatalogDiff[] = [];
  const results = await provider.prepareSpaceCatalogs({
    dir: homeCotalDir(),
    ...(targetCatalog?.userAuth?.idp.url ? { idpUrl: targetCatalog.userAuth.idp.url } : {}),
    ...(force ? { force: true } : {}),
    validate: validateCatalogSnapshot,
    apply: (result) => void diffs.push(consumeCatalogResult(result, force)),
  }).catch(catalogLockFailure);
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
  for (const failure of failures.filter((r) => !r.ongoing)) {
    const notes = [
      ...(failure.snapshot !== undefined ? ["its last snapshot stays in use"] : []),
      // Only a sign-in with a proved account has a record that remembers the outage.
      ...(failure.account.sub ? ["this warning is not repeated while it keeps failing"] : []),
    ];
    console.error(c.yellow(`space catalog for ${failure.account.idpUrl} failed: ${failure.error}${notes.length ? `; ${notes.join(", and ")}` : ""}`));
  }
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
  const { results, diffs } = await prepareCatalogTargets({ idpUrl: values.idp, force: true }).catch(catalogLockFailure);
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
  // An account that never had a list has no snapshot to keep, so its warning names none.
  const warnings: OutputWarning[] = accounts.flatMap((a, i) => a.error === null ? [] : [{ code: "CATALOG_UNAVAILABLE", target: { idp: a.idp },
    message: `space catalog for ${a.idp} failed: ${a.error}${results[i]!.snapshot !== undefined ? "; its last snapshot stays applied" : ""}` }]);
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
  apply: (result) => void consumeCatalogResult(result, true),
};

registry.register(spaceCatalogConsumer);
