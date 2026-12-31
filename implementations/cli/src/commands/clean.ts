import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { clearSpaceHistory, isReachable, registry, resolveAuthProvider, type AuthProvider, type CompletionResult, type ParsedArgs, type SecretStore } from "@cotal-ai/core";
import {
  CommandFailure,
  DELIVERY_CREDS_KIND,
  MEMBERSHIP_CONFIG_KIND,
  MEMBERSHIP_RW_CREDS_KIND,
  WEB_CREDS_KIND,
  segmentedKey,
  spaceMaterialDir,
  spaceSegment,
  acquireMaintenanceLock,
  agentSecretKeysUnder,
  assertSingleSpaceBroker,
  authDir,
  cleanupRestoreFallback,
  DISPLAY_LABEL_SEAL_OWED_REFUSAL,
  codeSpan,
  deleteSpaceAuth,
  localProcessPath,
  foreignStoreEntries,
  isConnectRefusal,
  localMeshesForRoot,
  oneLine,
  presentationOf,
  readMaintenanceJournal,
  recordsElsewhereError,
  releaseMaintenanceLock,
  renewalRecordPath,
  removeMeshesByRoot,
  resolveRuntimeSpace,
  resolveSpace,
  soleSpaceOf,
  STORE_ENTRY_NAMES,
  SYSTEM_CREDS_FILES,
  spaceRootTarget,
  targetErrorSpace,
  targetFlags,
  workspaceErrorParts,
  workspaceSecretStore,
  type LocalProcess,
  type LocalProcessContext,
  restoreLeftOut,
  restoreLeftOutParts,
  restoreLeftOutReason,
  restoreOnlyCopyClause,
  userAuthSpacesOnDisk,
} from "@cotal-ai/workspace";
import { connectOrExit, userViewAuthOrThrow, type UserViewAuth } from "../lib/connect.js";
import { reportOnInterrupt } from "../lib/interrupt-report.js";
import { c, stderrLine } from "../ui.js";
import { cotalRoot, linkedCotalRefusal } from "../lib/paths.js";
import { pidfileState, pidfileTargets } from "./down.js";
import { hasLocalPluginHistory } from "./history-clear.js";
import { localProcessSurface } from "../ext-loader.js";
import { readStackJournal, recordResetStore, STACK_DEFINITION, stackJournalPath } from "../lib/stack-journal.js";
import { rollbackRestoreWithBroker } from "../lib/controller-restore.js";
import { maintenanceNextStep, restoreNextStep } from "../lib/restore.js";
import { displayCmd, displayRemedy } from "../lib/self-exec.js";
import { FlagValueRefusal } from "../lib/flag-value-refusal.js";
import { MissingFlags } from "../lib/missing-flags.js";
import { attemptProcessesGone } from "../lib/isolated-broker.js";
import { observeServiceProcess, serviceInstances } from "../lib/service-instances.js";
import { foreignEntriesRefusal, lastServedStore, listEntries, oldStoreForeignEntries, refuseSharedStoreRemoval } from "../lib/store-dir.js";
import { retainedOpenSpace } from "../lib/legacy-start.js";
import { shellWord } from "../lib/endpoint-errors.js";
import { readStoreIdentity } from "../lib/store-identity.js";

const TARGETS = ["history", "store", "all", "restore-fallback", "restore-attempt"] as const;
/** How a removed trust record is labeled. A full backup is bound to the trust it was taken under,
 *  so once that trust is removed it no longer restores into this root. */
const SPACE_TRUST = "(space trust)";
/** How a removed user-auth state directory is labeled. It holds the space's pinned IdP and its
 *  actor ledger, so the next start names the IdP again and every actor is granted again. */
const USER_AUTH_TRUST = "(IdP trust and actor ledger)";

/** What removing a user-auth space's IdP trust and actor ledger leaves the next start to do. */
export function userAuthTrustNote(done: boolean): string {
  return displayRemedy(`${done ? "Removed" : "Removes"} the IdP trust and the actor ledger of this user-auth space, so every actor grant is lost. A later \`up\` from the stack's project folder needs \`cotal up --user-auth --idp <auth base URL>\`, and each actor needs \`cotal actor grant\` again.`);
}
type Target = (typeof TARGETS)[number];
type CleanValues = {
  server?: string; space?: string; creds?: string; dms?: boolean; force?: boolean; "store-dir"?: string; attempt?: string; "discard-history"?: boolean; "dry-run"?: boolean;
};

function linkedCleanRetry(target: Target, values: CleanValues): string {
  // The retry runs in a different folder, so pin any relative store path to this invocation's cwd.
  const store = values["store-dir"] === undefined ? "" : ` --store-dir ${shellWord(resolve(values["store-dir"]))}`;
  const attempt = values.attempt === undefined ? "" : ` --attempt${values.attempt.startsWith("-") ? "=" : " "}${shellWord(values.attempt)}`;
  return `${displayCmd({ fromAnyFolder: true })} clean ${target}${store}${attempt}${values["dry-run"] === true ? " --dry-run" : ""}${values.force ? " --force" : ""}${values["discard-history"] ? " --discard-history" : ""}${values.dms ? " --dms" : ""}`;
}

/** The Next a restore verb's refusal gives: the attempt this root's maintenance record names and its
 *  step, or `none` when the root records no maintenance state. */
function recordedAttemptStep(root: string, journal: ReturnType<typeof readMaintenanceJournal>, none: string): string {
  if (!journal) return none;
  const recorded = maintenanceNextStep(root, journal);
  return `this root's maintenance record names attempt ${recorded.attemptId} (state ${journal.state})${recorded.next ? `; ${recorded.next}` : ""}`;
}

export function validateCleanArguments(args: ParsedArgs): void {
  const target = args.positionals[0];
  if ((target === "history" || target === "store" || target === "all") && args.values.attempt !== undefined)
    throw new CommandFailure("refused", "USAGE_INVALID", `clean ${target} cannot be scoped by --attempt. That option selects a restore for clean restore-attempt or clean restore-fallback. Nothing was ${target === "history" ? "purged" : "removed"}.`, { selfContained: true });
  if (args.values.dms !== undefined && target !== "history" && TARGETS.some((name) => name === target))
    throw new CommandFailure("refused", "USAGE_INVALID", `clean ${target} does not take --dms. Nothing was removed.`, {
      remedy: `use \`cotal clean history --dms\` to include DMs alongside channel history. To ${target === "store" || target === "all" ? "remove local state, drop --dms and review the preview with --dry-run" : "clean the selected restore, drop --dms"}.`, selfContained: true,
    });
  if (args.values["store-dir"] === undefined) return;
  if (target === "history")
    throw new CommandFailure("refused", "USAGE_INVALID", "clean history targets a running mesh. Nothing was purged. Only clean store and clean all take --store-dir.", { selfContained: true });
  if (target === "restore-fallback" || target === "restore-attempt")
    throw new CommandFailure("refused", "USAGE_INVALID", `clean ${target} selects a restore by --attempt and does not take --store-dir. Nothing was changed.`, {
      remedy: "Remove --store-dir and its value only if you intend to act on the restore selected by --attempt.", selfContained: true,
    });
}

/** `cotal clean <history|store|all>` - one configurable cleanup verb.
 *   - `history`: purge the retained message backlog on the RUNNING broker (CHAT, plus DMs with
 *     `--dms`) via the least-privilege purger cred. `cotal history clear` is the structured history command.
 *   - `store`: delete the STOPPED mesh's JetStream store (`.cotal/nats` or `--store-dir`) - streams,
 *     durables, and messages. The reset for stale on-disk state (e.g. durables minted by an older,
 *     incompatible protocol generation). A store directory that holds anything else is refused.
 *   - `all`: `store` plus the space identity (`.cotal/auth`) and every local cred derived from it;
 *     the next `cotal up` mints a fresh identity.
 *  `history` needs the mesh UP (it is a live purge); `store`/`all` need it DOWN (files can't be
 *  deleted under a live server) and refuse loudly while any recorded process is still alive.
 *  `--dry-run` lists what `store`/`all` would remove and removes nothing.
 *  Personas (`.cotal/agents`) are source and are never touched. */
export async function clean(args: ParsedArgs): Promise<void> {
  const target = args.positionals[0] as Target | undefined;
  const values = args.values as CleanValues;
  if (!target || !TARGETS.includes(target))
    throw new CommandFailure("refused", "USAGE_INVALID", target ? `clean has no target "${target}"; it takes ${TARGETS.join(", ")}` : `clean needs a target: ${TARGETS.join(", ")}`);
  if (args.positionals.length > 1)
    throw new CommandFailure("refused", "USAGE_INVALID", target === "history" ? "clean history takes no channel name; it clears all retained channel history, so nothing was purged" : `clean ${target} takes no extra positional arguments; nothing was removed`);
  validateCleanArguments(args);
  const dryRun = values["dry-run"] === true;
  if (dryRun && target !== "store" && target !== "all")
    throw new CommandFailure("refused", "USAGE_INVALID", `--dry-run previews clean store and clean all only, not clean ${target}`);
  // --space, --server and --creds pick the running mesh that `history` purges. Every other target acts
  // on the root of the folder it runs in, which no flag selects, so they are refused there before any read.
  const meshFlags = targetFlags.filter(({ name }) => values[name] !== undefined)
    .map((flag) => `--${flag.name}${"short" in flag ? ` (-${flag.short})` : ""}`);
  if (meshFlags.length && target !== "history") {
    const flags = meshFlags.join(", ");
    throw new CommandFailure("refused", "USAGE_INVALID", `${flags} ${meshFlags.length === 1 ? "picks" : "pick"} the mesh for clean history only; clean ${target} acts on the root of the folder it runs in, so nothing was removed`, {
      remedy: `if you ran this from the project you intend to clean, rerun from the same directory, removing only ${flags} and ${meshFlags.length === 1 ? "its value" : "their values"}`,
    });
  }
  const explicitStore = values["store-dir"];
  const storeFlag = explicitStore === undefined ? "" : ` --store-dir${explicitStore.startsWith("-") ? "=" : " "}${shellWord(explicitStore)}`;
  if (!values.force && !dryRun) {
    // The command to run keeps every flag that picks what is deleted; without one it deletes another
    // target than the one asked for. The restore verbs act on one attempt, named as given or as a placeholder.
    const attempt = target === "restore-attempt" || target === "restore-fallback" ? ` --attempt ${values.attempt || "<id>"}` : "";
    const discard = target === "restore-fallback" && values["discard-history"] ? " --discard-history" : "";
    const flag = (name: "space" | "server" | "creds"): string => {
      const value = values[name];
      return value === undefined ? "" : ` --${name} ${shellWord(value)}`;
    };
    const picks = target === "store" || target === "all" ? storeFlag
      : target === "history" ? `${flag("space")}${flag("server")}${flag("creds")}${values.dms ? " --dms" : ""}` : "";
    throw new CommandFailure("refused", "USAGE_INVALID", `clean ${target} deletes without prompting, so it requires --force`, { remedy: `cotal clean ${target}${attempt}${picks} --force${discard}`, remedyIsCommand: true });
  }
  if (target === "history") return purgeHistory(values);

  // Everything below acts on the SHARED broker, never one space: `store`/`all` delete the single
  // JetStream store and (for `all`) the broker trust record every account is signed under, and the
  // restore-recovery verbs roll the broker-wide preserved source back or delete it. None can be
  // scoped by a space name, so refuse on a multi-space root HERE - before any branch takes a
  // maintenance lock or touches the preserved source. Guarding only the `store`/`all` path (below)
  // left `restore-attempt`/`restore-fallback` a broker-wide bypass.
  // Nothing is read or removed through a `.cotal` link, and one that leads nowhere is not passed
  // over to the records of a folder above it.
  const linked = linkedCotalRefusal("clean", undefined, () => linkedCleanRetry(target, values));
  if (linked) throw linked;
  const root = cotalRoot();
  assertSingleSpaceBroker(authDir(root), `cotal clean ${target}`);

  if (target === "restore-attempt") {
    // The explicit pre-commit recovery action: roll back one exact stale attempt. A live claim
    // (any recorded owner alive, or the deadline not elapsed while a broker it started is not
    // proven gone) is always refused.
    if (!values.attempt)
      throw new MissingFlags("clean restore-attempt requires --attempt <id>, the pre-commit restore attempt to roll back", recordedAttemptStep(root, readMaintenanceJournal(root), "this root holds no restore attempt; `cotal status` shows the root's maintenance state"));
    const lock = acquireMaintenanceLock(root);
    try {
      const journal = readMaintenanceJournal(root);
      if (!journal || !("restore" in journal) || journal.restore.attemptId !== values.attempt)
        throw new CommandFailure("refused", "TARGET_NOT_FOUND", `no maintenance record at this root names restore attempt ${values.attempt}; nothing was rolled back`, {
          target: { root, attemptId: values.attempt },
          remedy: recordedAttemptStep(root, journal, "this root holds no restore attempt; `cotal status` shows the root's maintenance state"),
        });
      if (journal.state !== "restore-ready")
        throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `restore attempt ${values.attempt} is ${journal.state}, past the pre-commit point, so it recovers forward instead of rolling back; nothing was rolled back`, {
          target: { root, attemptId: values.attempt, state: journal.state },
          remedy: maintenanceNextStep(root, journal).next ?? "`cotal status` shows the root's maintenance state",
        });
      rollbackRestoreWithBroker(lock, { unrecordedOwnersDead: attemptProcessesGone(root) });
      console.log(c.green(`✓ rolled back stale restore attempt ${values.attempt}`));
      console.log(c.dim("  the preserved source is back at ready; resume with `cotal up` or retry with `cotal up --restore <dir>` (replace <dir> with the backup directory and repeat any restore options you used)"));
    } finally {
      releaseMaintenanceLock(lock);
    }
    return;
  }
  if (target === "restore-fallback") {
    if (!values.attempt)
      throw new MissingFlags("clean restore-fallback requires --attempt <id>, the completed restore whose old store it removes", recordedAttemptStep(root, readMaintenanceJournal(root), "this root holds no restore attempt; `cotal status` shows the root's maintenance state"));
    const lock = acquireMaintenanceLock(root);
    try {
      // A restore that left something out set its old store aside as the only copy of it.
      const journal = readMaintenanceJournal(root);
      if (!journal || !("restore" in journal) || journal.restore.attemptId !== values.attempt)
        throw new CommandFailure("refused", "TARGET_NOT_FOUND", `no maintenance record at this root names restore attempt ${values.attempt}; nothing was deleted`, {
          target: { root, attemptId: values.attempt },
          remedy: recordedAttemptStep(root, journal, "this root holds no restore attempt. Check that you are in the original project folder and verify the attempt ID before retrying"),
        });
      if (journal.state === "restore-ready")
        throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `restore attempt ${values.attempt} is still pre-commit; nothing was deleted`, {
          target: { root, attemptId: values.attempt, state: journal.state },
          remedy: restoreNextStep(journal.state, values.attempt),
        });
      if (journal.state === "active" && journal.launch.displayLabelSealOwed === true)
        throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", DISPLAY_LABEL_SEAL_OWED_REFUSAL, { target: { root, attemptId: values.attempt, state: journal.state }, remedy: restoreNextStep(journal.state, values.attempt, journal) });
      const active = journal.state === "active" && journal.restore.attemptId === values.attempt && !journal.restore.cleanup ? journal : undefined;
      const leftOut = active ? restoreLeftOut(active) : undefined;
      const onlyCopy = leftOut ? active?.restore.previousSource?.identity.path : undefined;
      const oldStore = active?.restore.previousSource?.identity.path;
      const foreign = oldStoreForeignEntries(oldStore);
      if (foreign.length) throw foreignEntriesRefusal(oldStore!, foreign, "the previous store", "nothing was deleted", `\`cotal clean restore-fallback --attempt ${values.attempt} --force${values["discard-history"] ? " --discard-history" : ""}\``, { root, attemptId: values.attempt });
      if (onlyCopy && !values["discard-history"])
        throw new MissingFlags(`${values.attempt}: ${restoreLeftOutReason(active!)}, so the previous store at ${onlyCopy} ${restoreOnlyCopyClause(restoreLeftOutParts(active!), "hold", { tail: " it left out" })}; nothing was deleted`, `keep that store, or delete it and the ${leftOut} it holds with \`cotal clean restore-fallback --attempt ${values.attempt} --force --discard-history\``);
      const record = cleanupRestoreFallback(lock, values.attempt, { discardHistory: values["discard-history"] === true });
      console.log(c.green(record.restore.method === "disaster" ? `✓ retired restore ${record.restore.attemptId}; it replaced a missing source, so no old store was removed` : `✓ removed retained source for restore ${record.restore.attemptId}`));
    } finally {
      releaseMaintenanceLock(lock);
    }
    return;
  }

  // A copy, a moved folder and one whose name a later `up` took over hold the records of a stack that
  // runs from another folder, and their store may be its only history. They refuse as every command
  // that resolves its target there does, naming that folder, before the liveness checks below, whose
  // `cotal down` refuses there too.
  const elsewhere = recordsElsewhereError(root);
  if (elsewhere) {
    const { message, remedy } = workspaceErrorParts({ kind: "target", error: elsewhere });
    throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `${message}; nothing was removed`, { target: { ...spaceRootTarget({ root, space: targetErrorSpace(elsewhere.details) }), recordedRoot: elsewhere.details.recordedRoot }, ...(remedy ? { remedy: displayRemedy(remedy) } : {}) });
  }

  // store | all: the JetStream store delete, plus (for `all`) the space identity. The broker-wide
  // refusal already ran above, before this branch could take the lock. A dry run writes nothing,
  // the lock included, so it reads the same state without one.
  // From here an interrupt says what the clean left, and releases the lock so the next run does not find it held.
  // The handler is in place before the lock is taken: without one, an interrupt ends the process with the lock held.
  const cleanCommand = (preview: boolean) => codeSpan(`${displayCmd()} clean ${target}${storeFlag} ${preview ? "--dry-run" : "--force"}`);
  let lock: ReturnType<typeof acquireMaintenanceLock> | undefined;
  const progress: string[] = [];
  const stopReporting = dryRun ? undefined : reportOnInterrupt(presentationOf(args.values), "clean", () => progress.length
    ? new CommandFailure("unknown", "OPERATION_UNKNOWN", `clean ${target} was interrupted after it removed ${progress.join(", ")}; the rest may remain`, { target: { root }, changed: progress, remedy: `see what remains with ${cleanCommand(true)}, then run ${cleanCommand(false)} again` })
    : new CommandFailure("failed", "OPERATION_FAILED", `clean ${target} was interrupted before it removed anything`, { target: { root }, remedy: `run ${cleanCommand(false)} again` }),
  () => { if (lock) releaseMaintenanceLock(lock); });
  let removed: string[];
  let controllerOwned = false;
  try {
    lock = dryRun ? undefined : acquireMaintenanceLock(root);
    const maintenance = readMaintenanceJournal(root);
    if (maintenance) {
      // The store holds the attempt's preserved or restored data, so the step that moves the attempt
      // on is the one `cotal status` shows for it.
      const { attemptId, next } = maintenanceNextStep(root, maintenance);
      throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `clean ${target} is refused while this root holds maintenance attempt ${attemptId} (state ${maintenance.state}); nothing was removed`, { target: { root, attemptId, state: maintenance.state }, remedy: `${next ?? "cotal status shows this root's maintenance state"}; once the root holds no maintenance state and its mesh is stopped, run ${cleanCommand(dryRun)} again` });
    }
    const running = liveMeshProcess(root, undefined, true);
    if (running) {
      stderrLine("✗ ", `the mesh is still running (${running}) - stop it with ${codeSpan(`${displayCmd()} down --yes`)}, then run ${cleanCommand(dryRun)}`, c.red);
      process.exitCode = 1;
      return;
    }
    // Only this root's OWN meshes gate the wipe. A hand-registered record co-rooted here describes a
    // mesh running on another machine: it is reachable by design and is not the operator's to stop,
    // so counting it would refuse `clean` forever with an instruction nobody here can carry out.
    for (const mesh of localMeshesForRoot(root)) {
      if (await isReachable(mesh.server))
        throw new Error(`clean ${target} is refused while the recorded mesh endpoint ${mesh.server} is reachable; stop the broker and verify it is offline first`);
    }
    // With no --store-dir, read the record a start reads: while the default store holds no data, the
    // store the last broker served is this root's store, and a bare `up` refuses and names it.
    const defaultStore = join(root, ".cotal", "nats");
    const storeDir = values["store-dir"] ?? (existsSync(join(defaultStore, "jetstream")) ? undefined : lastServedStore(root, defaultStore));
    const requested = resolve(storeDir ?? defaultStore);
    checkCleanStorePath(root, requested);
    // An absent store was not removed by this clean. Leave unexpected loss visible in status.
    const stack = readStackJournal(root)?.journal;
    controllerOwned = stack !== undefined;
    const recordedStore = stack?.broker?.storeDir;
    const recordedIdentity = recordedStore === undefined ? undefined : lstatSync(recordedStore, { bigint: true, throwIfNoEntry: false });
    const requestedPath = recordedIdentity?.isDirectory() && existsSync(requested) ? realpathSync.native(requested) : undefined;
    const expectedStore = recordedStore !== undefined && requestedPath !== undefined && realpathSync.native(recordedStore) === requestedPath
      ? { path: requestedPath, identity: recordedIdentity } : undefined;
    if (expectedStore) {
      const dir = dirname(stackJournalPath(root));
      try { accessSync(dir, constants.W_OK | constants.X_OK); }
      catch {
        throw new CommandFailure("refused", "PERMISSION_DENIED", `this account cannot write ${dir}, where clean records the empty replacement store; nothing was removed`, { target: { root, path: dir }, remedy: `make it writable with chmod u+w ${shellWord(dir)}, then run ${cleanCommand(dryRun)} again` });
      }
    }
    removed = await removeLocalState(root, { includeAuth: target === "all", storeDir, expectedStore, dryRun, onRemoved: (label) => progress.push(label) });
    if (!dryRun && stack && recordedStore && expectedStore) recordResetStore(root, stack.space, recordedStore, removed);
    // Keep registry/current-pointer cleanup in the same lock transaction as local identity removal.
    if (target === "all" && dryRun) removed.push(...localMeshesForRoot(root).map((mesh) => `the registration of space ${mesh.space}`));
    else if (target === "all") removeMeshesByRoot(root);
  } finally {
    if (lock) releaseMaintenanceLock(lock);
    stopReporting?.();
  }
  if (dryRun && values.force)
    stderrLine("! ", "Preview only: --force is ignored when --dry-run is set. Use --force without --dry-run to apply.", c.yellow);
  if (removed.length === 0) {
    console.log(c.dim("nothing to clean - no local state found"));
    return;
  }
  const trustRemoved = removed.some((path) => path.endsWith(SPACE_TRUST));
  const userAuthRemoved = removed.some((path) => path.endsWith(USER_AUTH_TRUST));
  const controllerBackupWarning = "! Backup creation and restore, including registry-only restore, are unavailable on this controller-owned stack.";
  if (dryRun) {
    for (const path of removed) console.log(`would remove ${path}`);
    console.log(c.dim(`dry run - nothing was removed; ${codeSpan(`cotal clean ${target}${storeFlag} --force`)} removes these`));
    if (userAuthRemoved) console.error(c.yellow("! this clean would remove the IdP trust and the actor ledger of this user-auth space, so every actor grant would be lost. A later up would need `cotal up --user-auth --idp <auth base URL>`, and each actor `cotal actor grant` again"));
    if (trustRemoved) console.error(c.yellow(controllerOwned ? controllerBackupWarning : "! full backups taken before this clean would no longer restore into this root: each is bound to the space trust it removes. Only their registry would restore, with backup restore <dir> --only registry, and chat and DM history would start empty"));
    return;
  }
  for (const path of removed) console.log(c.green(`✓ removed ${path}`));
  if (target === "all") console.log(c.dim(`a fresh space identity is minted on the next \`cotal up${userAuthRemoved ? " --user-auth --idp <auth base URL>" : ""}\``));
  if (userAuthRemoved) console.error(c.yellow("! this clean removed the IdP trust and the actor ledger of this user-auth space, so every actor grant is lost. A later up needs `cotal up --user-auth --idp <auth base URL>`, and each actor needs `cotal actor grant` again"));
  if (trustRemoved) console.error(c.yellow(controllerOwned ? controllerBackupWarning : "! full backups taken before this clean no longer restore into this root: each is bound to the space trust it removed. Only their registry restores, with backup restore <dir> --only registry, and chat and DM history start empty. Take a new full backup after the next `cotal up`"));
}

/** Check the requested path without following its final component, even if it is a dangling link. */
function checkCleanStorePath(root: string, requested: string): void {
  let stat: Stats | undefined;
  try { stat = lstatSync(requested, { throwIfNoEntry: false }); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw new FlagValueRefusal(`the --store-dir path ${requested} cannot be used: a parent has a symbolic-link loop or too many links. Nothing was removed.`,
        "correct the links or retry with the intended real store path as --store-dir");
    }
    if (code === "ENOTDIR") {
      let blocked: string | undefined;
      for (let dir = dirname(requested); dir !== dirname(dir); dir = dirname(dir)) {
        try {
          if (!statSync(dir).isDirectory()) blocked = dir;
          break;
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== "ENOTDIR") break;
        }
      }
      const problem = blocked ? `${blocked} is not a directory` : "a parent is not a directory";
      throw new FlagValueRefusal(`the store path ${requested} cannot be used: ${problem}; nothing was removed`,
        "correct --store-dir, or omit it if you intend to use the recorded store");
    }
    if (code !== "EACCES" && code !== "EPERM") throw error;
    let blocked: string | undefined, chmod: string | undefined;
    for (let dir = dirname(requested); dir !== dirname(dir); dir = dirname(dir)) {
      try { accessSync(dir, constants.X_OK); break; }
      catch (cause) {
        const denied = (cause as NodeJS.ErrnoException).code;
        if (denied !== "EACCES" && denied !== "EPERM") { blocked = undefined; break; }
        blocked = dir;
      }
    }
    if (blocked && process.getuid && oneLine(blocked) === blocked) {
      try {
        const parent = statSync(blocked);
        if (parent.isDirectory() && parent.uid === process.getuid() && !(parent.mode & constants.S_IXUSR))
          chmod = ` with ${codeSpan(`chmod u+x ${shellWord(blocked)}`)}`;
      } catch { /* The denied directory cannot be inspected. */ }
    }
    throw new CommandFailure("refused", "PERMISSION_DENIED", `this account cannot search ${blocked ?? `the path to ${requested}`} (${code}); nothing was moved or removed`, {
      target: { root, storeDir: requested, ...(blocked ? { path: blocked } : {}) }, remedy: `restore search access${chmod ?? " for this account to the directories in the store path"}, then run this command again`,
    });
  }
  if (!stat?.isSymbolicLink()) return;
  let linked: string, resolved: boolean;
  try { linked = realpathSync.native(requested); resolved = true; }
  catch { linked = readlinkSync(requested); resolved = false; }
  throw new CommandFailure("refused", "CONFLICT", `the store cleanup path ${requested} is ${resolved ? "a link" : "an unresolved link"} to ${linked}, and cleanup removes only a real directory; nothing was removed`, {
    target: { root, storeDir: requested, linkTarget: linked }, remedy: resolved ? "replace the link with the directory it points to, then run this command again"
      : "put the intended real store directory back at this path, or pass its real location with --store-dir, then run this command again",
  });
}

/** The live-purge half of `cotal clean history`. Resolves the running mesh (from
 *  any dir) + a least-privilege PURGER cred - `--creds` is a raw off-registry connect. Purge-only and
 *  destructive, so it mints exactly the purge grant (STREAM.PURGE on CHAT + DM), not the broad
 *  operator cred. In USER MODE the purge rides a one-shot "purger" VIEW bearer, exchange-gated on
 *  ledger scope "admin" (the refusal names the exact re-grant). */
export async function purgeHistory(values: { server?: string; space?: string; creds?: string; dms?: boolean }): Promise<void> {
  const conn = await connectOrExit(values, "purger");
  const pluginChannels = await hasLocalPluginHistory(conn);
  // A command without structured output: the kernel reports a bare ConnectRefusal as one line with
  // exit 1, so the refusal becomes its classified failure, and the report keeps the refusal's own
  // words. clean is hidden, and hidden commands arm no telemetry, so nothing is recorded.
  let user: UserViewAuth | undefined;
  try { user = conn.bearer ? await userViewAuthOrThrow(conn, "purger") : undefined; }
  catch (e) {
    if (!isConnectRefusal(e)) throw e;
    throw e.failure();
  }
  const { server, space, creds } = conn;
  const result = await clearSpaceHistory({
    servers: server,
    space,
    tls: conn.tls,
    ...(user ? { bearer: user.bearer, sentinelCreds: user.sentinelCreds } : { creds }),
    includeDms: values.dms,
  });
  const dm = result.dm === undefined ? "" : `, ${result.dm} DM message${result.dm === 1 ? "" : "s"}`;
  console.log(c.green(`✓ cleared ${result.chat} channel message${result.chat === 1 ? "" : "s"}${dm} from "${space}"`));
  if (pluginChannels) console.log("Plugin channel history was not purged.");
}

/** The recorded mesh process that may still be running under this root, as a "label, pid N" string -
 *  or undefined when everything is stopped. A stale pidfile (recorded pid proven dead) does not
 *  block: a crashed broker must not wedge its own cleanup. Liveness rides the shared hardened
 *  probe (`pidfileState`): pid > 0 only, EPERM counts as alive. */
export function liveMeshProcess(root: string, space?: string, settledByDown = false): string | undefined {
  return liveMeshProcesses(root, space, settledByDown)[0];
}

/**
 * The possibly running process that makes this root the mesh's HOME, or undefined.
 *
 * Not "any Cotal process here": a manager, a delivery daemon or a web dashboard under this root can
 * perfectly well be pointed at a mesh running on another machine, and their liveness says nothing
 * about who owns the record. The BROKER is the mesh — and `clearsMesh` already marks it, because it
 * is the component whose teardown drops the registry entry (`down`). Asking the same question here
 * keeps "this mesh is running here, use `cotal down`" a true statement: found live against a real
 * registry, where a dashboard watching the remote optiplex mesh made `meshes rm` refuse and point
 * at a `cotal down` that would not have stopped that mesh at all.
 *
 * The controller stack this root recorded for the same space makes it the home too. `cotal up`
 * starts that stack's members as service instances with no pidfile, and `cotal down` stops them
 * together and drops the record. A member counts here while its process may still run. One proven
 * gone without its stop receipt does not, and {@link unsettledStackMembers} names it.
 */
export function liveMeshOwner(root: string, space?: string): string | undefined {
  const context: LocalProcessContext = { root, space: space ?? resolveRuntimeSpace(root) };
  for (const component of localProcessSurface()) {
    if (!component.clearsMesh) continue;
    const running = possiblyRunning(component, context);
    if (running) return running;
  }
  return liveStackMembers(root, context.space, false)[0];
}

/** `space` names the tenant whose pidfiles to look at. Pass it whenever the caller already knows
 *  which mesh it means (a registry entry does): re-deriving it from the root can resolve a
 *  DIFFERENT tenant on a multi-space root, and the derivation throws outright on an unreadable or
 *  ambiguous one — a caller asking a yes/no liveness question should not inherit that failure.
 *  `settledByDown` is for the commands that remove the store, as {@link liveStackMembers} says. */
export function liveMeshProcesses(root: string, space?: string, settledByDown = false): string[] {
  const context: LocalProcessContext = { root, space: space ?? resolveRuntimeSpace(root) };
  // A stack member's process can also hold its component's record, such as the manager's pidfile.
  // That process is named once, as the member with the record's pid.
  const members = stackMembers(root, undefined, settledByDown).filter((row) => !row.gone || !row.receipted);
  const memberPids = new Set(members.flatMap((row) => row.gone || row.pid === undefined ? [] : [row.pid]));
  const held = new Set<number>(), running: string[] = [];
  for (const component of localProcessSurface()) {
    const record = possiblyRunning(component, context, memberPids, held);
    if (record) running.push(record);
  }
  return [...running, ...members.map((row) => row.pid !== undefined && held.has(row.pid) ? `${row.definition}, pid ${row.pid}, instance ${row.instance}` : `${row.label}${row.gone ? ", no stop receipt" : ""}`)];
}

/** The members of the controller stack recorded at this root that may still run. A member counts as
 *  live unless its process is gone and its record carries the stop receipt its role requires.
 *  Backup, reset store and reset space share this rule. With `unreceipted` false, a member whose
 *  process is proven gone does not count even without its receipt, as `space forget` asks. With
 *  `settledByDown`, which reset and clean pass because they remove the store rather than keep it, a
 *  gone member also counts as stopped when the stack's last whole-stack operation is a completed
 *  `down` that recorded it already stopped: after a crash that `down` has nothing left to stop, and
 *  only a full restart could add a receipt. */
function liveStackMembers(root: string, space?: string, unreceipted = true, settledByDown = false): string[] {
  return stackMembers(root, space, settledByDown).filter((row) => !row.gone || unreceipted && !row.receipted).map((row) => `${row.label}${row.gone ? ", no stop receipt" : ""}`);
}

/** The members of the controller stack recorded at this root for `space` whose process is proven
 *  gone with no stop receipt: they can no longer run, but nothing stopped them cleanly. */
export function unsettledStackMembers(root: string, space: string): string[] {
  return stackMembers(root, space).filter((row) => row.gone && !row.receipted).map((row) => row.label);
}

/** Each instance record of the controller stack recorded at this root. The members live under the
 *  stack's own recorded space. A space derived from the root's pidfiles or accounts can name another
 *  tenant, or the default, once the stack is stopped. `space` limits the answer to that space's
 *  stack. */
function stackMembers(root: string, space?: string, settledByDown = false): { definition: string; instance: string; label: string; gone: boolean; receipted: boolean; pid?: number }[] {
  const stack = readStackJournal(root);
  if (!stack || space !== undefined && stack.journal.space !== space) return [];
  const { operation, members } = stack.journal;
  const down = settledByDown && operation.kind === "down" && operation.phase === "completed";
  return Object.values(STACK_DEFINITION).flatMap((definition) => serviceInstances(stack.journal.space, definition).map((row) => {
    const value = row.record.value;
    return {
      definition, instance: row.name, label: `${definition}, instance ${row.name}`,
      pid: value.process?.pid,
      gone: ["gone", "previous-boot"].includes(observeServiceProcess(value)),
      receipted: value.state === "stopped" && Boolean(value.nativeStop ?? value.kernelStop ?? value.processStop)
        || down && members.some((member) => member.instanceId === row.name && member.state === "already-stopped"),
    };
  }));
}

/** "label, pid N" for a record that may still front a process, with the probe's note when it is not
 *  proven alive; undefined only for no record, an empty husk or a pid proven dead. Every caller
 *  guards a delete or a snapshot, so a record `cotal down` refuses as unattributable or of unknown
 *  liveness must not read as stopped here. A record whose pid is in `members` is a stack member's
 *  own, so it is added to `held` instead, and the caller names it with that member. */
function possiblyRunning(component: LocalProcess, context: LocalProcessContext, members?: ReadonlySet<number>, held?: Set<number>): string | undefined {
  const state = pidfileState(localProcessPath(component.pidFile, context));
  if (state.liveness === "dead") return undefined;
  if (held && state.pid !== undefined && members?.has(state.pid)) { held.add(state.pid); return undefined; }
  return `${component.label}, ${[state.pid && `pid ${state.pid}`, state.note].filter(Boolean).join(", ")}`;
}

/** Fixed filesystem targets shared by native identity cleanup and its read-only impact plan. */
export function localIdentityCleanupTargets(root: string, space: string) {
  const control = join(root, ".cotal");
  return {
    material: spaceMaterialDir(root, space), renewal: renewalRecordPath(root, space),
    legacy: [...SYSTEM_CREDS_FILES, MEMBERSHIP_CONFIG_KIND, "renewal.json"].map((name) => join(control, name)),
    runtime: pidfileTargets(space, root).flatMap(([path]) => [path, `${path}.identity`]),
    run: join(control, "run"), auth: authDir(root),
  };
}

export interface ReviewedIdentityCleanup {
  store: SecretStore;
  provider: AuthProvider | null;
  agentKeys: readonly string[];
  beforeRemove(path: string): void;
  afterRemove(path: string): void;
}

/** Delete the stopped mesh's local state and return what was removed (paths relative to the root).
 *  With `dryRun`, remove nothing and return what would be removed.
 *  `store`: the JetStream store directory, refused when it holds anything else. `all` adds the
 *  space identity (`.cotal/auth`), the locally persisted creds/markers tied to it - all invalid
 *  once the identity regenerates, and re-minted by the next fresh `cotal up` - plus crash residue a
 *  normal `down` would have swept (stale pidfiles, `run/`). Callers guard liveness first (`liveMeshProcess`).
 *
 *  MIGRATED SECRET KINDS are removed through the SecretStore seam FIRST — `delivery.creds` via
 *  its workspace key, the auth kinds via the registered provider's `deprovisionSecrets` — and a
 *  failure there THROWS BEFORE any raw removal of the local identity: wiping trust/IdP/ledger
 *  after a failed store delete would leave the store's old secrets authoritative over a freshly
 *  minted identity (split authority). The store deletes are idempotent, so a failed reset re-runs
 *  as-is, with `auth.json` still present to name the space. This surface stays the LOCAL
 *  filesystem composition (hosted resets ride the closed composition's own store + the same
 *  provider hook, never a KMS mode on this CLI). */
export async function removeLocalState(root: string, opts: { includeAuth: boolean; storeDir?: string; space?: string; expectedStore?: { path: string; identity?: { dev: bigint; ino: bigint } }; onRemoved?: (label: string) => void; identity?: ReviewedIdentityCleanup; dryRun?: boolean }): Promise<string[]> {
  const removed: string[] = [];
  const recordRemoved = (label: string) => { removed.push(label); opts.onRemoved?.(label); };
  const dryRun = opts.dryRun === true;
  const rm = (path: string, label: string) => {
    if (dryRun) { if (existsSync(path)) recordRemoved(label); return; }
    opts.identity?.beforeRemove(path);
    if (!existsSync(path)) return;
    rmSync(path, { recursive: true, force: true });
    opts.identity?.afterRemove(path);
    recordRemoved(label);
  };
  // Trust removal always derives its space from the root's local authority. A named
  // store-only reset may supply the recorded open space, which has no auth record.
  if (opts.includeAuth && opts.space !== undefined) throw new Error("identity cleanup cannot take a caller-selected space");
  const space = opts.space ?? soleSpaceOf(authDir(root)) ?? retainedOpenSpace(root) ?? resolveSpace(root);
  const store = safeStoreCleanupPath(root, opts.storeDir);
  if (store.identity) refuseSharedStoreRemoval(store.path, space);
  if (opts.expectedStore && (store.path !== opts.expectedStore.path || Boolean(store.identity) !== Boolean(opts.expectedStore.identity) || store.identity && (store.identity.dev !== opts.expectedStore.identity?.dev || store.identity.ino !== opts.expectedStore.identity?.ino)))
    throw new Error("store path or pinned filesystem identity changed before cleanup; no directory was removed");
  if (store.identity) {
    const entries = readdirSync(store.path).sort();
    const label = `${opts.storeDir ? store.path : ".cotal/nats"} (${entries.length ? `JetStream store: ${entries.join(", ")}` : "empty store directory"})`;
    if (!dryRun) removePinnedStoreDirectory(store.path, store.identity);
    recordRemoved(label);
  }
  if (opts.includeAuth) {
    const targets = localIdentityCleanupTargets(root, space);
    // Read before the provider's deprovision below removes any of their pins.
    const userAuthDirs = new Set(userAuthSpacesOnDisk(targets.auth).map(spaceSegment));
    // ---- the seam deletes, before ANY raw identity removal (see the doc above) ----
    const secrets = opts.identity?.store ?? workspaceSecretStore(root);
    const failures: string[] = [];
    // Both kinds are PER-SPACE as of P7 (§3.1's `(space) => key` shape), and both are swept at BOTH
    // spellings: the segmented key this space writes today, and the flat pre-P7 key, which a root
    // `up` has not re-provisioned still holds and which a hosted store re-keyed by P7 may still hold
    // too. The builders are `segmentedKey`, never the migrating resolvers — a sweep must not move
    // material into the path it is about to delete, and a §2 rule 3/4 refusal must not fail a reset
    // over material the reset does not care about.
    // The dashboard cred postdates the per-space layout, so only its segmented key is swept.
    const p7StoreKeys = [...[DELIVERY_CREDS_KIND, MEMBERSHIP_RW_CREDS_KIND].flatMap((kind) => [segmentedKey(kind, space), kind]), segmentedKey(WEB_CREDS_KIND, space)];
    for (const key of p7StoreKeys) {
      // Migrated kinds: the store delete is authoritative (idempotent on an absent key). Both went
      // through `store.put` at write time and are read back through the seam, so they must be removed
      // through it too — never a raw rm below (which would leave a non-FS store's copy authoritative).
      try {
        if ((await secrets.get(key)) !== undefined) {
          if (!dryRun) await secrets.delete(key);
          recordRemoved(`.cotal/${key}`);
        }
      } catch (e) {
        failures.push(`${key}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // Per-agent standing secrets (static creds / actor tokens / sentinel creds) are migrated
    // kinds too, per-agent-FILE as of P1. Despawn owns the primary delete; this is the
    // crash-residue backstop, enumerated from the LOCAL creds dir (this surface IS the FS
    // composition, per the doc above). Health files and unrecognizable strays are runtime state
    // and fall to the raw removal below.
    //
    // The enumeration is ROOT-WIDE and deliberately not narrowed to `space`, the one sweep here
    // that is not: `clean all` resets THE ROOT, and P1 made a co-resident tenant's secrets a
    // sibling segment rather than a separate root — narrowing would silently start stranding
    // material this command has always removed. It is migration-free for the same reason the P7
    // sweep above is (never move material into the path you are about to delete), which is why it
    // reports both the segmented keys and the flat pre-P1 level rather than resolving through
    // `agentCredsDir`.
    for (const key of opts.identity?.agentKeys ?? agentSecretKeysUnder(root)) {
      try {
        if (!dryRun) await secrets.delete(key);
        recordRemoved(`.cotal/${key}`);
      } catch (e) {
        failures.push(`${key}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // Gate on registration: an open-mode composition may not register an auth provider, and a
    // reset there must not start failing. With one registered, its deprovision must SUCCEED
    // (absent keys are idempotent no-ops) before the identity goes.
    const provider = opts.identity ? opts.identity.provider : registry.all<AuthProvider>("auth-provider").length ? resolveAuthProvider() : null;
    if (provider && dryRun) {
      if (!provider.deprovisionSecretKeys) recordRemoved(`the secrets the auth provider holds for space ${space}`);
      for (const key of provider.deprovisionSecretKeys?.(space) ?? [])
        if ((await secrets.get(key)) !== undefined) recordRemoved(`.cotal/${key}`);
    } else if (provider) {
      try {
        await provider.deprovisionSecrets({ store: secrets, space });
      } catch (e) {
        failures.push(e instanceof Error ? e.message : String(e));
      }
    }
    if (failures.length)
      throw new Error(
        `clean all: secret-store deprovision failed (${failures.join("; ")}) - the local identity was NOT removed; the deletes are idempotent, fix the cause and re-run \`cotal clean all --force\``,
      );
    // Creds/records signed by (or tied to) the space identity: stale the moment it is gone. The
    // fresh-`up` path re-mints every one of these; sweeping them keeps `doctor auth` honest in
    // between and guarantees no old-operator material survives the reset. These, the pidfiles, and
    // `run/` are removed BEFORE the space namer, so that if ANY of them fails to remove — an
    // immutable/locked file EPERMs — auth.json is still present and a re-run resolves THIS space,
    // not the default.
    //
    // THE PER-SPACE SEGMENT, ENTIRE (P7 §5). This space's five kinds live under
    // `.cotal/space.<hex>/`, so the reset removes the directory rather than naming its contents —
    // which is what ends this list's standing coupling to `provisionMembershipCreds` for those
    // kinds: a sixth kind added to that provisioner is swept here by construction, not by someone
    // remembering to add a literal. `delivery.creds` and `membership-rw.creds` are inside it and
    // went through the store above; the seam deletes are authoritative and their failure already
    // threw, so by here the dir holds only what a raw rm owns. On a multi-space root this removes
    // ONLY this space's segment — the other tenants' material is not this reset's to touch.
    rm(targets.material, `.cotal/${spaceSegment(space)} (this space's material)`);
    // This space's renewal record is per-space (#1850), removed with the rest of its material. The
    // LEGACY root-scoped `renewal.json` below stays in the list too: a pre-per-space build's copy
    // must not survive a full local reset either.
    rm(targets.renewal, `${relative(root, targets.renewal)} (renewal record)`);
    for (const path of targets.legacy) {
      // The LEGACY FLAT copies of the raw P7 kinds: still present on a root no post-P7 `up` has
      // touched, and this surface must not leave old-operator $SYS material behind because the
      // migration had not run yet. The $SYS pair comes from its ONE named source, shared with the
      // rotation writer, so a file added to that class can never be minted-but-not-swept.
      rm(path, relative(root, path));
    }
    // Crash residue: after a clean `down` none of this exists; after a crash the dead pidfiles and
    // transient launch artifacts are exactly the leftovers a "full local reset" must not keep.
    // Absolute paths, every spelling: the runtime records are `{space}` templates now, and the
    // delivery-aware marker rides along with them (it was a literal in the list above).
    for (const path of targets.runtime) {
      rm(path, `${relative(root, path)} (${path.endsWith(".identity") ? "stale identity pin" : "stale runtime record"})`);
    }
    rm(targets.run, ".cotal/run (launch artifacts)");
    // The auth dir's NON-namer contents (callout, creds, server.conf, the user-auth state dir, any
    // stray) are removed BEFORE the trust records — a locked/immutable stray UNDER `.cotal/auth`
    // throws HERE, while the namer is still present, so a re-run still resolves THIS space. Removing
    // the whole dir (trust records included) in one raw `rm` would strand a wrong-space retry if such
    // a stray survived after the namer had already gone. The protected set is exactly what
    // `deleteSpaceAuth` owns: the account record (the space NAMER `resolveSpace` reads), the broker
    // record, and the legacy monolith.
    const authDirPath = targets.auth;
    const trustRecord = (entry: string) => entry === "auth.json" || entry === "broker.json" || (entry.startsWith("account.") && entry.endsWith(".json"));
    if (existsSync(authDirPath))
      for (const entry of readdirSync(authDirPath))
        if (!trustRecord(entry)) rm(join(authDirPath, entry), `.cotal/auth/${entry}${userAuthDirs.has(entry) ? ` ${USER_AUTH_TRUST}` : ""}`);
    // The trust records — the space-NAMER last among them — die ABSOLUTELY LAST, as a single
    // authoritative op: the store delete is real for a non-FS store, and on the FS composition it
    // removes the same files.
    const trustPaths = existsSync(authDirPath) ? readdirSync(authDirPath).filter(trustRecord) : [];
    if (dryRun) {
      for (const entry of trustPaths) recordRemoved(`.cotal/auth/${entry} ${SPACE_TRUST}`);
      return removed;
    }
    await deleteSpaceAuth(secrets, space);
    for (const entry of trustPaths) recordRemoved(`.cotal/auth/${entry} ${SPACE_TRUST}`);
    opts.identity?.beforeRemove(authDirPath);
    rmSync(authDirPath, { recursive: true, force: true }); // drop the now-empty auth dir (nothing lockable left)
    opts.identity?.afterRemove(authDirPath);
  }
  return removed;
}

function pathContains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  const separator = process.platform === "win32" ? "\\" : "/";
  return path === "" || (path !== ".." && !path.startsWith(`..${separator}`) && !isAbsolute(path));
}

/** Inspect the same pinned local store path that the existing guarded cleanup deletes. */
export function safeStoreCleanupPath(root: string, override: string | undefined): { path: string; identity?: { dev: bigint; ino: bigint } } {
  const requested = resolve(override ?? join(root, ".cotal", "nats"));
  const stat = lstatSync(requested, { bigint: true, throwIfNoEntry: false });
  if (!stat) return { path: requested };
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`store cleanup target is not a real directory: ${requested}`);
  const target = realpathSync.native(requested);
  const canonicalRoot = realpathSync.native(root);
  const cotal = join(canonicalRoot, ".cotal");
  const defaultStore = join(cotal, "nats");
  // The default store is the only `.cotal` child cleanup may remove; any other `--store-dir` inside
  // `.cotal` names project state. Without an override the target is that store, or lies outside this
  // spelling of `.cotal` when `.cotal` is a symlink.
  if (target === parse(target).root || target === cotal || (override && pathContains(cotal, target) && target !== defaultStore))
    throw new Error(`refusing unsafe store cleanup target: ${target}`);
  // A store in the project folder, as `up --store-dir .` makes, lies beside the project's own files,
  // so no cleanup removes the folder; its store entries are named for removal by hand.
  if (pathContains(target, canonicalRoot)) {
    const entries = STORE_ENTRY_NAMES.filter((entry) => existsSync(join(target, entry)));
    throw new CommandFailure("refused", "CONFLICT", `refusing unsafe store cleanup target: ${target} holds this project${target === canonicalRoot ? "'s .cotal" : ` folder ${canonicalRoot}`}; nothing was removed`, { target: { storeDir: target, root: canonicalRoot }, ...(entries.length ? { remedy: `stop the space with \`cotal down\`, then remove the store's own entries by hand: rm -r ${entries.map((entry) => shellWord(join(target, entry))).join(" ")}` } : {}) });
  }
  if (override) {
    const generation = join(target, ".cotal-store-id");
    const jetstream = join(target, "jetstream");
    const hasGeneration = existsSync(generation) && lstatSync(generation).isFile() && !lstatSync(generation).isSymbolicLink();
    const hasJetStream = existsSync(jetstream) && lstatSync(jetstream).isDirectory() && !lstatSync(jetstream).isSymbolicLink();
    if (!hasGeneration && !hasJetStream) {
      // Cleanup and reset leave an empty replacement. Its journal pin is the only marker until up.
      const recorded = readStackJournal(root)?.journal.broker?.storeIdentity;
      const current = recorded?.path === target && readdirSync(target).length === 0 ? readStoreIdentity(target) : undefined;
      if (!current || current.dev !== recorded?.dev || current.ino !== recorded?.ino || current.birthtimeNs !== recorded?.birthtimeNs)
        throw new Error(`refusing custom cleanup target without a Cotal or JetStream store marker: ${target}`);
    }
  }
  // Check every physical directory before the rename: unlinking a child needs write and search
  // access on its parent. Symlinks are removed as entries, never followed by this preflight.
  const checkRemoval = (path: string): void => {
    try { accessSync(path, constants.R_OK | constants.W_OK | constants.X_OK); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!["EACCES", "EPERM", "EROFS"].includes(code ?? "")) throw error;
      throw new CommandFailure("refused", "PERMISSION_DENIED", `the store directory ${path} is not readable, writable and searchable by this account (${code}), so its contents cannot be removed; nothing was moved or removed`, { target: { storeDir: target, path }, remedy: `make the store removable by you with chmod -R u+rwX ${shellWord(target)}, then run this command again` });
    }
    for (const entry of readdirSync(path, { withFileTypes: true }))
      if (entry.isDirectory()) checkRemoval(join(path, entry.name));
  };
  checkRemoval(target);
  refuseForeignStoreEntries(target, foreignStoreEntries(target));
  const parent = dirname(target);
  try { accessSync(parent, constants.W_OK | constants.X_OK); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!["EACCES", "EPERM", "EROFS"].includes(code ?? "")) throw error;
    throw new CommandFailure("refused", "PERMISSION_DENIED", `the store parent ${parent} is not writable and searchable by this account (${code}), so the store cannot be moved aside; nothing was moved or removed`, { target: { storeDir: target, path: parent }, remedy: `make the parent writable with chmod u+w ${shellWord(parent)}, then run this command again` });
  }
  return { path: target, identity: { dev: stat.dev, ino: stat.ino } };
}

/** A store directory holds only the broker's `jetstream` tree, the generation marker and the
 *  broker's `ocsp` folder, so a directory that holds anything else may be someone's folder; nothing
 *  in it is removed. */
function refuseForeignStoreEntries(path: string, foreign: readonly string[]): void {
  if (foreign.length)
    throw new CommandFailure("refused", "CONFLICT", `the store directory ${path} also holds ${listEntries(foreign)}, which no Cotal store writes; nothing was removed`, { target: { storeDir: path, entries: [...foreign] }, remedy: `move ${foreign.length === 1 ? "it" : "them"} out of ${path}, then run this command again` });
}

/** Move the pinned store directory aside, then remove its store entries by name and the directory
 *  only once it is empty, so an entry that appeared after the check is never removed. */
function removePinnedStoreDirectory(path: string, identity: { dev: bigint; ino: bigint }): void {
  const tomb = join(dirname(path), `.cotal-clean-${randomUUID()}`);
  renameSync(path, tomb);
  const putBack = () => { if (!existsSync(path)) renameSync(tomb, path); };
  const moved = lstatSync(tomb, { bigint: true });
  if (!moved.isDirectory() || moved.isSymbolicLink() || moved.dev !== identity.dev || moved.ino !== identity.ino) {
    putBack();
    throw new Error(`store cleanup target changed before deletion: ${path}`);
  }
  const foreign = foreignStoreEntries(tomb);
  if (foreign.length) {
    putBack();
    refuseForeignStoreEntries(path, foreign);
  }
  try { for (const entry of STORE_ENTRY_NAMES) rmSync(join(tomb, entry), { recursive: true, force: true }); }
  catch (error) { throw movedStoreLeft(path, tomb, error); }
  try { rmdirSync(tomb); }
  catch (error) { putBack(); throw error; }
}

/** A removal that stopped inside the moved-aside store leaves what it did not remove there, partly
 *  deleted, so it is not moved back. Nothing else records that folder, and a later clean or reset
 *  finds no store at the old path, so the failure names the folder and the step that removes it. */
function movedStoreLeft(path: string, tomb: string, error: unknown): CommandFailure {
  const code = (error as NodeJS.ErrnoException).code ?? "an error";
  let left: string[] | undefined;
  try { left = readdirSync(tomb).sort(); } catch { left = undefined; }
  const remove = `rm -r ${shellWord(tomb)}`;
  return new CommandFailure("partial", "OPERATION_PARTIAL", `the store ${path} was moved to ${tomb} for removal, and removing it stopped (${code}) with ${left === undefined ? "contents that could not be listed" : left.length ? listEntries(left) : "nothing"} left there; ${path} no longer exists, so a later clean or reset finds no store`, {
    target: { storeDir: path, movedTo: tomb, ...(left ? { remaining: left } : {}) },
    changed: [`moved ${path} to ${tomb}`],
    remedy: code === "EACCES" || code === "EPERM" ? `make it removable by you with chmod -R u+w ${shellWord(tomb)} and then remove it with ${remove}` : `once the cause is fixed, remove it with ${remove}`,
  });
}

export function cleanComplete(argv: string[]): CompletionResult {
  if (argv.length <= 1) return { items: TARGETS.map((value) => ({ value })), directive: "nofiles" };
  return { items: [], directive: "nofiles" };
}
