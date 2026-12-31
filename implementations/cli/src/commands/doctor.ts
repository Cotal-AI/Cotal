import { cliVersion } from "../lib/version.js";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  accountRevocations,
  credentialLifetime,
  credsClaims,
  credsProblem,
  CotalEndpoint,
  inspectCredHealth,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  probeConnect,
  type CredHealth,
  type CredentialKind,
  type FlagValues,
  type ParsedArgs,
  type SpaceAuth,
} from "@cotal-ai/core";
import {
  boundedValue, cachedUpdateSummary,
  CommandFailure, accountInventory, canonicalRoot, codeSpan, credentialFileExposure, isCommandFailure, jsonFlag, plainFlag, preparedNeverStarted, presentationOf, readLocalRecordSource, renewalRecordPath, upCommand, writeResult,
  agentCredsDir,
  authDir,
  cotalDirLink,
  CONNECTION_EVICTOR_CREDS_KIND,
  DELIVERY_CREDS_KIND,
  findCotalRoot,
  findMesh,
  findPreparedSpace,
  folderSpaceHeld,
  getSoleSpaceAuth,
  getSpaceAuth,
  hasUserAuthState,
  isGenuineSpace,
  legacyRenewalRecord,
  legacyStackOtherHome,
  MEMBERSHIP_OBSERVER_CREDS_KIND,
  MEMBERSHIP_RW_CREDS_KIND,
  meshesForRoot,
  WEB_CREDS_KIND,
  MeshTargetError,
  migrateLegacyCotalMaterial,
  preparedSpaceAt,
  preflightTarget,
  preparedRootRemedy,
  projectRootProblemText,
  readPreparedSpaces,
  remintDaemonCreds,
  REMINTABLE_DAEMON_CREDS,
  type Report,
  resolveMeshTarget,
  retainedLegacyBroker,
  retainedOpenSpace,
  rootHoldsAccount,
  SHOWN_VALUE_MAX,
  spaceKey,
  spaceNameTooLong,
  stackJournalPath,
  staleSystemCreds,
  STORE_CONTENTS,
  storeContentsText,
  type StaleSystemCred, type MaterialMigrationReceipt,
  unparsableDaemonCreds,
  workspaceSecretStore,
  writeRenewalRecord,
  recordOperationSpace,
  recordOperationWarning,
  homeCotalDir,
  windowsHomeWriteProblem,
  isMeshRegistryError,
  agentGrants,
  grantMintFlags,
  pluginGrantRefusal,
  type AgentGrants,
} from "@cotal-ai/workspace";
import { readLocalManagerStatuses, seatsOutsideCustodyLines } from "@cotal-ai/workspace/control";
import { heldSeatLines, readHeldSeats } from "../lib/held-seats.js";
import { displayCmd, displayRemedy } from "../lib/self-exec.js";
import { shellWord } from "../lib/endpoint-errors.js";
import { targetWords } from "../lib/confirmation-required.js";
import { showSpaceCommand } from "../lib/space-show-command.js";
import { channelSeedRestartBlock } from "../lib/channel-seed.js";
import { controlFileProblem, preparedRootWriteProblem } from "../lib/paths.js";
import { rootStoreProblem } from "../lib/store-dir.js";
import { RESPONDER_UNBOUND_CONSEQUENCE } from "../lib/delivery-responder.js";
import { noExpiryRecordPath, noExpiryRequestedAt } from "../lib/no-expiry-record.js";
import { credentialExportStore } from "../lib/credential-exports.js";
import { readStackJournal } from "../lib/stack-journal.js";
import { recordTelemetryError } from "../telemetry.js";
import { doctorBroker } from "./doctor-broker.js";
import { checkSpaceName } from "./meshes-add.js";

export const doctorFlags = [jsonFlag, plainFlag,
  { name: "fix", type: "boolean", description: "execute the safe repairs (re-sign the manager-remintable daemon creds, or mint one again that holds no key while its broker does not answer; needs the local signer)" },
  { name: "space", type: "string", description: "target space on a multi-space root (default: the sole space)" },
] as const;

/** One inspected credential file: where it lives, what the matrix says it is, and how it looks. */
interface CredReport {
  label: string;
  kind: CredentialKind;
  path: string;
  health?: CredHealth; // undefined = file missing
  /** Bytes this account read that the NATS client cannot parse, so they hold no key to re-sign. */
  unparsable?: boolean;
  /** A finding that must block `healthy`, with its exact repair. */
  problem?: string;
  repair?: string;
  /** An expired incarnation file whose alias HAS a live successor on disk (#1576). Rendered, and
   *  given a cleanup, but deliberately NOT a `problem`: it is a leftover file, not a broken agent,
   *  and counting it as one is what reported a healthy fleet as 15 failures. */
  superseded?: boolean;
  /** When the space's account revoked this agent file's key, at or after the file was issued. */
  revokedAt?: number;
  /** An unbounded agent credential `auth mint --no-expiry` asked for: reported with its ways out,
   *  but not a `problem`, because someone chose it. */
  warning?: string;
}

/** `cotal doctor auth` — the ONE stale-credential repair surface (D5 slice 6). Read-only diagnosis
 *  of every managed credential file in this folder against the credential-lifetime matrix, rendered
 *  as healthy / near-expiry (yellow) / expired / unbounded / unreadable (red) with the LAST-RENEWAL
 *  timestamp for manager-reminted creds. Each finding carries its native guidance, and a run with
 *  findings exits non-zero.
 *  `--fix` executes the one safe local repair (re-sign the class-2 daemon files for their existing
 *  nkeys); $SYS and agent creds are never auto-fixed — their repairs are printed, not guessed. */
interface RepairObservation {
  requested: boolean;
  attempted: boolean;
  authority: "lease" | "offline" | null;
  /** `reminted` marks a file minted again under a new identity; `reason` says why a row is not a
   *  plain re-sign, in fixed text that never quotes a parser or renewal error. */
  results: { file: string; ok: boolean; skipped: boolean; reminted: boolean; reason: string | null }[];
  migrationAttempted: boolean;
  migrations: MaterialMigrationReceipt[];
  coordinationCleanup: "not-opened" | "confirmed" | "unconfirmed";
}

/** Bare `doctor` runs the check of `doctor auth`, and `doctor broker` takes no `--fix`. A repair is asked for by name, with `doctor auth --fix`. A direct
 *  caller can pass any value for `--fix`, and only `true` asks for a repair, so another one is refused. */
export function validateDoctorArguments(args: ParsedArgs): void {
  presentationOf(args.values);
  const { fix } = args.values;
  const broker = args.positionals[0] === "broker";
  if (broker && (args.positionals.length !== 1 || fix !== undefined)) throw new CommandFailure("refused", "USAGE_INVALID", "use doctor broker [--space <space>] [--json|--plain]");
  const bare = args.positionals.length === 0 && !fix;
  if ((fix !== undefined && typeof fix !== "boolean") || (!bare && !broker && (args.positionals.length !== 1 || args.positionals[0] !== "auth"))) throw new CommandFailure("refused", "USAGE_INVALID", "use doctor auth [--fix] [--space <space>] [--json|--plain]");
  const space = args.values.space;
  if (typeof space === "string") {
    try { spaceKey(space); } catch {
      throw new CommandFailure("refused", "USAGE_INVALID", `${JSON.stringify(boundedValue(space, SHOWN_VALUE_MAX))} is not a valid space name for --space`, {
        remedy: "run `cotal space` to see the registered names, then pass the name of this space with --space",
        selfContained: true,
      });
    }
  }
}

/** Several spaces at one root are a target the caller picks with `--space`. */
function refuseSeveralSpaces(root: string, spaces: string[], values: FlagValues<typeof doctorFlags>): void {
  const candidates = [...new Set(spaces)];
  if (candidates.length < 2) return;
  const format = values.json ? " --json" : values.plain ? " --plain" : "";
  const retry = `cotal doctor auth${values.fix ? " --fix" : ""}${targetWords({ space: candidates[0] })}${format}`;
  throw new CommandFailure("refused", "TARGET_AMBIGUOUS", `this root holds ${candidates.length} spaces (${candidates.join(", ")}); doctor auth diagnoses one space`, {
    target: { root, space: null, candidates }, remedy: `run ${codeSpan(retry)} here, or name another listed space with --space`,
  });
}

const openSpaces = (meshes: ReturnType<typeof meshesForRoot>): string[] => meshes.filter((entry) => entry.mode === "open").map((entry) => entry.space);

/** The space recorded as open at this root, in its stack journal or registration. A registration
 *  with no origin was written before origins were recorded and counts like any other. Missing
 *  signing trust alone is never read as an open space. */
function recordedOpenSpace(root: string, trusted: string | undefined, values: FlagValues<typeof doctorFlags>, cwd?: string): { root: string; space: string; checked: boolean } | undefined {
  const stack = readStackJournal(root)?.journal, space = values.space ?? trusted;
  // Bare, the scope is the one space registered at this root, not a selection made for other
  // commands: resolving the selection names another folder's space, and the open branch is missed.
  const here = values.space === undefined ? meshesForRoot(root) : [];
  if (values.space === undefined) refuseSeveralSpaces(root, [...(trusted === undefined ? [] : [trusted]), ...openSpaces(here)], values);
  if (stack?.mode === "open" && (space === undefined || space === stack.space)) return { root, space: stack.space, checked: true };
  const named = space ?? (here.length === 1 ? here[0]!.space : undefined);
  try {
    const target = resolveMeshTarget(root, { ...(named === undefined ? {} : { space: named }), readOnly: true });
    const entry = here.find((m) => m.space === target.space) ?? findMesh(target.space);
    const registered = canonicalRoot(target.root), local = canonicalRoot(root);
    // With nothing recorded for this root the resolver assumes a local open `main`. Only a registration says so.
    if (target.mode !== "open" || entry?.mode !== "open" || canonicalRoot(entry.root) !== registered) return undefined;
    const child = relative(registered, local);
    if (child) {
      if (cwd === undefined) return undefined;
      const fromRoot = relative(registered, canonicalRoot(cwd));
      if (isAbsolute(fromRoot) || fromRoot === ".." || fromRoot.startsWith(`..${sep}`)) return undefined;
      // Do not cross a nearer project boundary on the way to the named registration.
      if (existsSync(join(root, ".cotal")) && !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`)) return undefined;
    }
    return { root: child ? target.root : root, space: target.space, checked: entry.unchecked !== true };
  } catch (error) {
    if (isMeshRegistryError(error)) throw error;
    return undefined;
  }
}

/** A stopped unprepared open root can retain its mode and name in the rendered broker file. */
function legacyOpenRecord(root: string): { path: string; space?: string } | undefined {
  if (!isGenuineSpace(root) || cotalDirLink(root) !== undefined || existsSync(stackJournalPath(root)) ||
      meshesForRoot(root).length || preparedSpaceAt(root) || rootHoldsAccount(root) || legacyStackOtherHome(root) !== undefined) return undefined;
  if (!retainedLegacyBroker(root)?.open) return undefined;
  const path = join(root, ".cotal", "server-open.conf");
  const space = retainedOpenSpace(root);
  if (space !== undefined && (findMesh(space) || findPreparedSpace(space))) return undefined;
  return { path, space };
}

/** The next step for a diagnostic scope this root holds no signing trust for. Known spaces can
 *  name their root, while an explicitly unknown space needs a corrected name or preparation. */
function trustRootStep(root: string, space: string | undefined, fix: boolean, missingModeStep?: string): string {
  const command = `cotal doctor auth${space === undefined ? "" : ` --space ${space}`}${fix ? " --fix" : ""}`;
  let named = space;
  if (named === undefined) try { const held = folderSpaceHeld(root); if (held?.state === "prepared") named = held.space; } catch { /* the general step */ }
  let registered: string | undefined, prepared: string | undefined;
  if (named !== undefined) {
    try { const target = resolveMeshTarget(root, { space: named, readOnly: true }); if (space !== undefined && canonicalRoot(target.root) !== canonicalRoot(root)) registered = target.root; }
    catch (error) {
      if (space !== undefined && error instanceof MeshTargetError && error.code === "unknown-space") {
        if (missingModeStep) return missingModeStep;
        const correct = `Unknown space ${JSON.stringify(boundedValue(space, SHOWN_VALUE_MAX))}. Run \`cotal space\` to check the name`;
        return checkSpaceName(space).ok && !spaceNameTooLong(space)
          ? `${correct}. For a new local space, run \`cotal space create ${space}\` in its project folder, then run \`cotal up\` there.`
          : `${correct}.`;
      }
      if (error instanceof MeshTargetError && error.code === "not-started") {
        const { root: recorded, rootProblem } = error.details;
        if (recorded !== undefined && rootProblem !== undefined && rootProblem !== "missing")
          return `"${named}" is prepared in ${recorded}, which ${projectRootProblemText(rootProblem)}. ${displayRemedy(preparedRootRemedy(named, rootProblem))}`;
        if (error.details.rootMissing) registered = error.details.root;
        else if (preparedNeverStarted(error.details)) prepared = error.details.root;
      }
      // Otherwise no registered root was established, so keep the general step.
    }
  }
  if (prepared !== undefined) {
    const here = canonicalRoot(prepared) === canonicalRoot(root);
    const block = controlFileProblem(prepared) ?? preparedRootWriteProblem(prepared) ?? rootStoreProblem(prepared) ?? channelSeedRestartBlock(prepared);
    return `"${named}" is prepared but not started; ${block ? `${block.message}. First ${block.remedy}, then ` : ""}start it with ${codeSpan(upCommand(prepared, named!, ...(here ? [] : ["--root", shellWord(prepared)])))}, then run \`${command}\` ${here ? "again" : "in that folder"}`;
  }
  if (registered && !existsSync(registered)) return `the folder space ${named} is recorded at, ${registered}, no longer exists; if it was moved or renamed, move it back and run \`${command}\` there; otherwise forget the space with \`cotal space forget ${named}\``;
  if (!registered && missingModeStep) return missingModeStep;
  if (named === undefined && isGenuineSpace(root)) {
    const { unusable } = readPreparedSpaces();
    if (unusable.length) return `Check the unreadable prepared records before retrying: ${unusable.map(({ summary, remedy }) => remedy ? `${summary}. To resolve it, ${remedy}.` : summary).join("\n")}`;
  }
  return registered ? `run \`${command}\` in the folder space ${space} is registered at: ${registered}` : `run \`${command}\` in ${space === undefined ? "a" : "that"} space's root folder; \`cotal space\` lists each space's root`;
}

function credentialDirectoryAccessRemedy(dir: string): string {
  try {
    const stat = lstatSync(dir);
    if (process.getuid && stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o500) !== 0o500)
      return `restore owner access with ${codeSpan(`chmod u+rx ${shellWord(dir)}`)}, then retry`;
  } catch { /* A parent may prevent even inspecting the directory. */ }
  return `check this account's access to ${dir} and its parent folders, then retry`;
}

function doctorUserAuthMode(root: string, space: string): boolean {
  try { return hasUserAuthState(root, space, { readOnly: true }); }
  catch (error) {
    const { code, path } = error as NodeJS.ErrnoException;
    if ((code !== "EACCES" && code !== "EPERM") || typeof path !== "string" || dirname(dirname(path)) !== authDir(root)) throw error;
    // The selected space's pin could not be inspected. Keep the mode unknown and do not repair.
    const dir = dirname(path);
    throw new CommandFailure("refused", "PERMISSION_DENIED", "this account cannot inspect the selected space's user-auth state directory; no repair was attempted", {
      target: { root, space, path: dir }, remedy: credentialDirectoryAccessRemedy(dir),
    });
  }
}

/** Local credential observations only; native repair remains an explicit, separately labeled phase. */
export async function doctor(args: ParsedArgs): Promise<void> {
  validateDoctorArguments(args);
  if (args.positionals[0] === "broker") return doctorBroker(args.values as FlagValues<typeof doctorFlags>);
  const homeProblem = windowsHomeWriteProblem(homeCotalDir());
  if (homeProblem) recordOperationWarning(homeProblem, { echo: !args.values.json });
  if (!args.values.json && !args.values.plain) console.log(`Cotal ${cliVersion()}: ${cachedUpdateSummary(cliVersion())}`);
  const values = args.values as FlagValues<typeof doctorFlags>;
  const cwd = process.cwd(), root = findCotalRoot(cwd);
  const repair: RepairObservation = { requested: values.fix === true, attempted: false, authority: null, results: [], migrationAttempted: false, migrations: [], coordinationCleanup: "not-opened" };
  if (!values.space) {
    // Several valid accounts are a target the caller picks with --space, not an inventory that failed
    // validation. An unreadable or corrupt inventory still refuses as SCHEMA_INVALID below.
    let spaces: string[] = [];
    try { const inventory = accountInventory(authDir(root)); if (!inventory.corrupt.length) spaces = inventory.spaces; } catch { /* refused by the read below */ }
    if (spaces.length > 1) refuseSeveralSpaces(root, [...spaces, ...openSpaces(meshesForRoot(root))], values);
  }
  let auth: Awaited<ReturnType<typeof getSpaceAuth>>;
  try { auth = values.space ? await getSpaceAuth(workspaceSecretStore(root), values.space) : await getSoleSpaceAuth(workspaceSecretStore(root), authDir(root)); }
  catch (error) {
    if (isCommandFailure(error)) throw error;
    // The older single-file trust record is refused for every space but the one it names. Valid for that one, it is no
    // damage: this root holds no trust for the space asked for.
    const sole = values.space ? await getSoleSpaceAuth(workspaceSecretStore(root), authDir(root)).catch(() => undefined) : undefined;
    let files: string[] = [];
    try { files = accountInventory(authDir(root)).corrupt.map((file) => join(authDir(root), file)); } catch { /* the trust folder itself could not be read */ }
    if (!sole || sole.space === values.space) throw new CommandFailure("refused", "SCHEMA_INVALID", `the local authority inventory under ${authDir(root)} could not be validated${files.length ? ` (${files.join(", ")})` : ""}; no repair was attempted`, { target: { root, space: values.space ?? null }, remedy: `restore ${files.length ? files.join(", ") : "the trust records in that folder"} from backup; do not remove other account records, then re-run \`cotal up\`` });
  }
  const registeredOpen = recordedOpenSpace(root, auth?.space, values, values.space && !auth ? cwd : undefined);
  const legacy = !registeredOpen && !auth ? legacyOpenRecord(root) : undefined;
  const retained = legacy?.space !== undefined && (values.space === undefined || values.space === legacy.space)
    ? { root, space: legacy.space, checked: true } : undefined;
  const open = registeredOpen ?? retained;
  if (open !== undefined && (!auth || auth.space === open.space)) {
    const target = { root: open.root, space: open.space };
    const warnings = open.checked ? [] : [{ code: "MODE_NOT_CHECKED", target, message: `The registration records open mode without checking the broker. Run ${showSpaceCommand(open.space, presentationOf(values))} to see how to verify its mode.` }];
    writeResult(presentationOf(values), {
      command: "doctor auth", target, warnings, noOp: true,
      result: { kind: "credential-health", update: cachedUpdateSummary(cliVersion()), ...target, localFindings: null, credentialScope: "open-space", brokerAuthorization: "not-checked", repair },
    }, () => ({ sections: [{ title: open.checked ? "No credentials to check" : "Credential check skipped", blocks: [
      { kind: "fields", rows: [["Root", target.root], ["Space", open.space], ["Mode", retained ? "open, as recorded" : open.checked ? "open, as registered" : "open, not checked"]] },
      { kind: "lines", lines: [{ text: open.checked ? "This space is open: it authenticates no one and issues no credentials, so there are none to check." : "No credentials were inspected or repaired.", tone: "hint" }] },
    ] }] }));
    return;
  }
  if (!auth) {
    const missingModeStep = legacy && legacy.space === undefined ? `restore ${codeSpan(legacy.path)} with its recorded space name to diagnose a stopped open stack here` : undefined;
    const remedy = trustRootStep(root, values.space, values.fix === true, missingModeStep);
    if (values.fix || values.space) throw new CommandFailure("refused", "AUTH_REQUIRED", "no validated signing trust for the named local diagnostic scope is present; no open mode or broader authority was inferred", { target: { root, space: values.space ?? null }, remedy });
    recordTelemetryError("no local credential scope was established");
    writeResult(presentationOf(values), { command: "doctor auth", target: { root }, result: { kind: "credential-health", update: cachedUpdateSummary(cliVersion()), root, space: null, localFindings: null, credentialScope: "not-established", brokerAuthorization: "not-checked", repair }, completeness: "not-checked", partial: { message: "No local static authority was established. This is not proof of an open or healthy mesh.", remedy } }, () => ({ sections: [{ title: "Local credential scope not established", blocks: [{ kind: "fields", rows: [["Root", root], ["Space", "not established"], ["Live authorization", "not checked"], ["Repair", "not requested"]] }] }] }));
    return;
  }
  const target = { root, space: auth.space };
  let reports: CredReport[];
  let userMode: boolean;
  try {
    userMode = doctorUserAuthMode(root, auth.space);
    if (values.fix && userMode) throw new CommandFailure("refused", "UNSUPPORTED", "this static daemon repair cannot replace a user-auth space's supported issuer authority", { target });
    repair.migrationAttempted = values.fix === true;
    const revocations = accountRevocations(auth.account.jwt);
    reports = inventory(root, auth.space, auth.sys.pub, !values.fix, (receipt) => repair.migrations.push(receipt), revocations);
    if (values.fix && reports.some((row) => row.problem && isRemintable(row.kind))) await repairDoctorCredentials(root, auth, repair, new Set(reports.filter((row) => row.unparsable && isRemintable(row.kind)).map((row) => row.label)));
    if (repair.attempted) reports = inventory(root, auth.space, auth.sys.pub, true, undefined, revocations);
  } catch (error) {
    const changed = [...repair.migrations.map((receipt) => ({ kind: "credential-material-migrated", materialKind: receipt.kind, from: receipt.from, to: receipt.to, space: receipt.space })), ...repair.results.filter((row) => row.ok).map((row) => ({ kind: "daemon-credential-resigned", file: row.file, space: auth!.space }))];
    if (isCommandFailure(error) && !repair.attempted && !repair.migrations.length) throw error;
    if (changed.length) throw new CommandFailure("partial", "OPERATION_PARTIAL", "native local credential material changed, but the final diagnostic/audit or coordination cleanup was not confirmed", { target, changed, remedy: "inspect the original local files and renewal owner; do not respawn agents or rotate the system account as an automatic substitute" });
    throw new CommandFailure(repair.attempted || repair.migrationAttempted ? "unknown" : "failed", repair.attempted || repair.migrationAttempted ? "OPERATION_UNKNOWN" : "OPERATION_FAILED", repair.attempted || repair.migrationAttempted ? "the native daemon repair outcome is unconfirmed; no re-sign was retried" : "local credential observations could not be completed; raw credential and parser diagnostics were not printed", { target });
  }
  const { readRemedy, ...renewal } = { readRemedy: undefined, ...renewalObservation(root, auth.space) };
  const items = reports.map((row) => ({
    label: row.label, kind: row.kind, path: row.path, state: row.revokedAt !== undefined ? "revoked" : row.superseded ? "superseded-local-file" : row.health?.state ?? (row.problem ? "missing" : "not-provisioned-here"),
    issuedAt: Number.isFinite(row.health?.iat) ? row.health!.iat! : null,
    expiresAt: Number.isFinite(row.health?.exp) ? row.health!.exp! : null,
    renewAt: Number.isFinite(row.health?.renewAt) ? row.health!.renewAt! : null,
    problem: row.problem ?? null, warning: row.warning ?? null,
    repair: row.repair ?? null, superseded: row.superseded === true, revokedAt: row.revokedAt ?? null,
  }));
  let exported: ExportedRow[] | null;
  try { exported = exportedCredentials(root, auth); } catch { exported = null; }
  const warnings = [
    ...items.filter((row) => row.warning !== null).map((row) => ({ code: "CREDENTIAL_UNBOUNDED_BY_REQUEST", target: { path: row.path }, message: `${row.label}: ${row.warning}` })),
    ...(exported ?? []).filter((row) => row.state === "expired").map((row) => ({ code: "EXPORTED_CREDENTIAL_EXPIRED", target: { path: row.path }, message: `${row.label}: ${row.path} expired at ${at(row.expiresAt ?? undefined)}; ${row.repair}` })),
    ...(exported === null ? [{ code: "EXPORTED_CREDENTIALS_UNREAD", target: { space: auth.space }, message: "the records of the files auth mint --out wrote could not be read, so those files are not listed" }] : []),
  ];
  const findings = items.filter((row) => row.problem !== null).length;
  const refused = renewal.state === "present" && renewal.brokerAcceptance === "recorded-refusal";
  const incomplete = renewal.state === "unreadable";
  if (incomplete) recordTelemetryError("the credential renewal record could not be read");
  // Each seat a local Manager's next stop ends, and each seat a custodian holds for its Manager's next start. Read only.
  const [outsideCustody, heldRead] = await Promise.all([readLocalManagerStatuses().then(seatsOutsideCustodyLines), readHeldSeats()]);
  const heldSeats = heldRead.seats, heldLines = heldSeatLines(heldRead);
  const result = { kind: "credential-health", outsideCustody, heldSeats, heldLines, update: cachedUpdateSummary(cliVersion()), root, space: auth.space, mode: userMode ? "user" : "static", scope: "local credential claims and recorded renewal only", items, exported, findings, renewal, repair, brokerAuthorization: "not-checked", liveAgentHealth: "not-checked", systemAccountRotated: false, agentCredentialsReminted: false };
  // A recorded refusal names the renewal owner to repair, so the finding keeps its next step.
  const failure = incomplete ? new CommandFailure("partial", "OPERATION_PARTIAL", "credential observations were collected but the renewal record is unreadable; a complete healthy verdict was not inferred", { target, remedy: readRemedy ?? `restore ${renewalRecordPath(root, auth.space)} from backup, then start or repair this space's manager to record its next renewal; do not replace it with an inferred acceptance` }) : findings || refused ? new CommandFailure(repair.results.some((row) => row.ok) || repair.migrations.length ? "partial" : "failed", repair.results.some((row) => row.ok) || repair.migrations.length ? "OPERATION_PARTIAL" : "OPERATION_FAILED", refused ? "the recorded renewal was not broker-accepted; local re-signing alone cannot clear that finding" : "local credential findings remain; per-file native repair guidance is retained", { target, ...(refused ? { remedy: "start or repair this space's manager, the renewal owner, so it re-signs the daemon credentials and the broker accepts them; do not respawn agents for this finding" } : {}) }) : undefined;
  writeResult(presentationOf(values), { command: "doctor auth", target, result, completeness: incomplete ? "partial" : "complete", warnings, failure, noOp: failure === undefined && values.fix === true && !repair.attempted && !repair.migrations.length }, (data): Report => ({ sections: [
    { title: data.findings || refused || incomplete ? "Credential findings" : noFindingsTitle(data.items, data.exported), blocks: [
      { kind: "fields", rows: [["Root", data.root], ["Space", data.space], ["Mode", data.mode], ["Scope", data.scope], ["Current broker authorization", { text: "not checked", tone: "waiting" }], ["Live agent health", { text: "not checked", tone: "waiting" }], ["Repair requested", data.repair.requested ? "yes" : "no"], ["Acknowledged local migrations", String(data.repair.migrations.length)], ["Repair coordination", data.repair.authority ?? "not used"]] },
      { kind: "lines", lines: [{ text: "Credential expiry/claim inspection is not live broker acceptance, daemon adoption, process health or task progress. Locally ordered superseded files are not proof that their successor is connected. No agent was respawned and no system account was rotated.", tone: "hint" }] },
      ...(data.repair.results.some((row) => row.reminted || (!row.ok && !row.skipped)) ? [{ kind: "lines" as const, lines: data.repair.results.filter((row) => row.reminted || (!row.ok && !row.skipped)).map((row) => row.reminted ? `${row.file}: minted again under a new identity, because ${row.reason}` : `${row.file}: not repaired, because ${row.reason}`) }] : []),
    ] },
    { title: "Local credential files", blocks: [
      { kind: "table", columns: [{ key: "name", label: "Credential" }, { key: "state", label: "Local state" }, { key: "issued", label: "Issued" }, { key: "expiry", label: "Expiry" }], rows: data.items.slice(0, 200).map((row) => ({ name: row.label, state: row.state, issued: at(row.issuedAt ?? undefined), expiry: at(row.expiresAt ?? undefined) })) },
      ...(data.items.length > 200 ? [{ kind: "lines" as const, lines: [`${data.items.length - 200} credential rows are not shown; JSON retains every public diagnostic row.`] }] : []),
    ] },
    ...(data.exported?.length ? [{ title: "Exported credential files", blocks: [
      { kind: "table" as const, columns: [{ key: "name", label: "Credential" }, { key: "file", label: "File" }, { key: "state", label: "Local state" }, { key: "expiry", label: "Expiry" }], rows: data.exported.slice(0, 200).map((row) => ({ name: row.label, file: row.path, state: row.state, expiry: at(row.expiresAt ?? undefined) })) },
      ...(data.exported.length > 200 ? [{ kind: "lines" as const, lines: [`${data.exported.length - 200} exported rows are not shown; JSON retains every row.`] }] : []),
      ...(data.exported.some((row) => row.repair !== null) ? [{ kind: "lines" as const, lines: data.exported.filter((row) => row.repair !== null).slice(0, 200).map((row) => `${row.label}: ${row.repair}`) }] : []),
    ] }] : []),
    { title: "Recorded renewal", blocks: [{ kind: "fields", rows: [["Record", data.renewal.state], ["Recorded time", data.renewal.recordedAt ?? "not established"], ["Recorded owner", data.renewal.recordedOwner ?? "not established"], ["Broker acceptance at that pass", data.renewal.brokerAcceptance], ["Recorded coordination", data.renewal.authority ?? "not recorded"], ["Delivery responder at that pass", data.renewal.deliveryResponderUnbound ? "reported unbound" : "not established by this view"]] }, ...(data.renewal.deliveryResponderUnbound ? [{ kind: "lines" as const, lines: [RESPONDER_UNBOUND_CONSEQUENCE, "Repair the original delivery responder and inspect status; do not respawn agents merely because a responder was absent at that recorded pass."] }] : []),
      // The leftover root-scoped record is named, never read as this space's verdict.
      ...("legacyRecordPresent" in data.renewal && data.renewal.legacyRecordPresent ? [{ kind: "lines" as const, lines: [`This root also holds .cotal/renewal.json, a pre-per-space renewal record. It names no space, so it is not read as this space's verdict. \`${displayCmd()} clean all --force\` removes it when this root is reset.`] }] : [])] },
    ...(data.items.some((row) => row.problem !== null || row.warning !== null || row.superseded) ? [{ title: "Inspect before changing identities", blocks: [{ kind: "table" as const, columns: [{ key: "name", label: "Credential" }, { key: "finding", label: "Finding" }, { key: "next", label: "Native guidance" }], rows: data.items.filter((row) => row.problem !== null || row.warning !== null || row.superseded).slice(0, 200).map((row) => ({ name: row.label, finding: row.problem ?? (row.warning !== null ? `warning: ${row.warning}` : "superseded in local credential family; not a broken-agent verdict"), next: row.repair ?? "inspect the original file and authority" })) }] }] : []),
    ...(data.outsideCustody.length || data.heldLines.length ? [{ title: "Seats", blocks: [{ kind: "lines" as const, lines: [...data.outsideCustody, ...data.heldLines] }] }] : []),
  ] }));
}

/** `unparsable` names the daemon files the inventory read but the NATS client cannot parse. */
async function repairDoctorCredentials(root: string, auth: NonNullable<Awaited<ReturnType<typeof getSpaceAuth>>>, observed: RepairObservation, unparsable: ReadonlySet<string>): Promise<void> {
  let target: ReturnType<typeof resolveMeshTarget> | undefined;
  try {
    target = resolveMeshTarget(root, { space: auth.space, readOnly: true });
    recordOperationSpace(target.space);
    if (target.mode !== "auth" || canonicalRoot(target.root) !== canonicalRoot(root) || target.auth?.account.pub !== auth.account.pub) {
      const remedy = canonicalRoot(target.root) !== canonicalRoot(root)
        ? `run \`${displayCmd()} doctor auth --space ${auth.space} --fix\` in ${target.root}, where "${auth.space}" is registered`
        : `inspect the registration and local authority for "${auth.space}" with \`${displayCmd()} status\` before repairing credentials`;
      throw new CommandFailure("refused", "CONFLICT", "the resolved repair target differs from this local static authority; no broader root or auth mode was substituted", { target: { root, space: auth.space }, remedy });
    }
    const preflight = await preflightTarget(target);
    if (!preflight.ok) {
      if (preflight.kind.includes("creds") || preflight.kind === "stale-auth") throw new CommandFailure("refused", "AUTH_REQUIRED", "the selected broker's authenticated preflight failed; it was not called an offline repair target");
      target = undefined;
    }
  } catch (error) {
    if (error instanceof MeshTargetError && ["unknown-space", "no-meshes", "not-started"].includes(error.code)) target = undefined;
    else throw error;
  }
  const prior = renewalObservation(root, auth.space);
  if (prior.state === "unreadable") throw new CommandFailure("refused", "SCHEMA_INVALID", "the prior renewal record is unreadable; a possible broker refusal was not overwritten");
  let results: Awaited<ReturnType<typeof remintDaemonCreds>>;
  const reminted = new Set<string>();
  const retain = (rows: Awaited<ReturnType<typeof remintDaemonCreds>>) => { observed.results = rows.map((row) => ({ file: row.file, ok: row.ok === true, skipped: row.skipped !== undefined, reminted: reminted.has(row.file), reason: repairReason(row, reminted, unparsable) })); };
  if (target) {
    const uid = mintLifecycleUid(), identity = newIdentity();
    const ep = new CotalEndpoint({ space: target.space, servers: target.server, tls: target.tlsRequired, creds: await mintCreds(auth, identity, "supervisor", { lifecycleUid: uid }), lifecycleUid: uid, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false, card: { id: identity.id, name: "doctor-auth-fix", kind: "endpoint" } });
    ep.on("error", () => {});
    let held = false;
    try {
      await ep.start();
      held = await ep.holdDaemonRenewalLease(`doctor:${hostname()}:${process.pid}`);
      if (!held) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "another native renewal owner holds the lease; no daemon credential was re-signed", { target: { root, space: auth.space }, remedy: `the renewal owner re-signs these credentials itself while it runs; for one that holds no key to re-sign, stop the stack with \`${displayCmd()} down\`, then run \`${displayCmd()} doctor auth --fix\`` });
      observed.authority = "lease";
      observed.attempted = true;
      results = await remintDaemonCreds(root, auth.space, undefined, { servers: target.server, tls: target.tlsRequired }, { preflight: async (creds) => (await probeConnect(target!.server, { creds, tls: target!.tlsRequired })).ok === true });
      retain(results);
    } finally {
      let cleanupError: unknown;
      if (held) try { await ep.releaseDaemonRenewalLease(); } catch (error) { cleanupError = error; }
      try { await ep.stop(); } catch (error) { cleanupError ??= error; }
      observed.coordinationCleanup = cleanupError === undefined ? "confirmed" : "unconfirmed";
      if (cleanupError) throw cleanupError;
    }
  } else {
    observed.authority = "offline";
    observed.attempted = true;
    results = await remintDaemonCreds(root, auth.space, undefined, { recordUnread: true });
    // No broker answers, so no daemon runs on these files. One that holds no key to re-sign is minted
    // again under a new identity, as `up` mints a missing one, once the store still reads it unparsable.
    const store = workspaceSecretStore(root);
    const still = new Set(await unparsableDaemonCreds(root, auth.space, store));
    for (const [i, row] of results.entries()) {
      const entry = REMINTABLE_DAEMON_CREDS.find((daemon) => daemon.kind === row.file);
      if (row.ok || row.skipped !== undefined || !entry || !unparsable.has(row.file) || !still.has(row.file)) continue;
      await store.put(entry.key(auth.space), await mintCreds(auth, newIdentity(), entry.profile));
      results[i] = { file: row.file, ok: true };
      reminted.add(row.file);
    }
    retain(results);
  }
  const adoption = prior.brokerAcceptance === "recorded-refusal" ? { ok: false, error: "re-signed locally by doctor auth --fix; the previous broker refusal remains unproven until the native renewal owner proves and adopts the generation" } : undefined;
  writeRenewalRecord(root, auth.space, { ts: new Date().toISOString(), owner: "doctor --fix", results, adoption, authority: observed.authority! });
}

function renewalObservation(root: string, space: string) {
  const absent = { state: "absent" as "absent" | "unreadable" | "present", recordedAt: null as string | null, recordedOwner: null as string | null, authority: null as string | null, brokerAcceptance: "not-recorded", deliveryResponderUnbound: false };
  try {
    const bytes = readLocalRecordSource(renewalRecordPath(root, space), 1024 * 1024, true);
    if (!bytes) return { ...absent, legacyRecordPresent: legacyRenewalRecord(root) !== undefined };
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown>;
    if (!value || typeof value !== "object" || typeof value.ts !== "string" || !Number.isFinite(Date.parse(value.ts)) || typeof value.owner !== "string" || !Array.isArray(value.results)) throw new Error();
    const adoption = value.adoption as { ok?: unknown; error?: unknown } | undefined;
    if (adoption !== undefined && (!adoption || typeof adoption !== "object" || typeof adoption.ok !== "boolean")) throw new Error();
    return { state: "present" as const, recordedAt: value.ts, recordedOwner: value.owner, authority: value.authority === "lease" || value.authority === "offline" ? value.authority : null, brokerAcceptance: adoption === undefined ? "not-requested-by-that-pass" : adoption.ok ? "recorded-acceptance" : "recorded-refusal", deliveryResponderUnbound: responderUnboundAtLastRenewal(typeof adoption?.error === "string" ? adoption.error : undefined), legacyRecordPresent: legacyRenewalRecord(root) !== undefined };
  } catch (error) {
    const readRemedy = isCommandFailure(error) && error.code === "PERMISSION_DENIED" ? error.remedy : undefined;
    return { ...absent, state: "unreadable" as const, brokerAcceptance: "not-established", legacyRecordPresent: false, readRemedy };
  }
}

/** One file `auth mint --out` wrote for this space, as it reads now. */
interface ExportedRow { label: string; profile: string; path: string; state: string; issuedAt: number | null; expiresAt: number | null; revokedAt: number | null; repair: string | null }

/** The files `auth mint --out` wrote for this space from this root that are still there, with their
 *  expiry and, for one the broker refuses or soon will, the mint that replaces it. */
function exportedCredentials(root: string, auth: SpaceAuth): ExportedRow[] {
  const cmd = displayCmd(), here = canonicalRoot(root), revocations = accountRevocations(auth.account.jwt);
  const rows: ExportedRow[] = [];
  for (const { record: { value: entry } } of credentialExportStore(auth.space).list()) {
    if (canonicalRoot(entry.root) !== here) continue;
    const row: ExportedRow = { label: entry.label, profile: entry.profile, path: entry.path, state: "unreadable", issuedAt: null, expiresAt: null, revokedAt: null, repair: null };
    let bytes: Buffer | undefined;
    try { bytes = readLocalRecordSource(entry.path, 1024 * 1024, true); }
    catch (error) {
      try {
        const stat = lstatSync(entry.path);
        if (stat.isSymbolicLink()) row.repair = "The recorded export is a symbolic link. Restore the original private regular file at the recorded path in place of the link.";
        else if (stat.isFile() && isCommandFailure(error) && error.code === "PERMISSION_DENIED" &&
          stat.uid === process.getuid?.() && (stat.mode & 0o400) === 0) {
          row.repair = `The export's owner lacks read permission. Run ${codeSpan(`chmod 600 ${shellWord(entry.path)}`)}.`;
        }
        else if (stat.isFile()) row.repair = credentialFileExposure(entry.path, stat)?.remedy ?? null;
      } catch { /* reported unreadable */ }
      rows.push(row);
      continue;
    }
    // A file removed since is not listed.
    if (!bytes) continue;
    const creds = bytes.toString("utf8");
    let claims: ReturnType<typeof credsClaims>;
    try { claims = credsClaims(creds); } catch {
      row.repair = `The original grants cannot be determined from this file. Restore the complete credential file, or confirm the intended grants before using \`${cmd} auth mint\` to mint a replacement to a new private path.`;
      rows.push(row);
      continue;
    }
    const profile = entry.profile === "agent" ? "" : ` --profile ${entry.profile}`;
    const provision = entry.profile === "agent" && entry.provisioned === true ? " --provision" : "";
    const quotedPath = shellWord(entry.path);
    // A new key holds only the grants its mint names, so the mint names the ones this file holds.
    const grants = entry.profile === "agent" && claims.name === "agent" ? agentGrants(claims.nats ?? {}, auth.space) : undefined;
    const health = inspectCredHealth(creds);
    const revokedAt = claims.sub === undefined ? undefined : revocations[claims.sub];
    const grantRefusal = grants && pluginGrantRefusal(grants);
    const unusable = credsProblem(creds);
    const refusalRepair = grantRefusal ? `${grantRefusal}. Restore the original credential or confirm narrower explicit channel grants before minting a replacement.` : undefined;
    const fresh = refusalRepair ?? `mint a new key${grants ? " with the grants this file holds" : ""}: \`${cmd} auth mint ${entry.label}${profile}${provision}${grants ? grantMintFlags(grants) : ""} --out <new file>\``;
    if (unusable) {
      row.repair = refusalRepair ?? `the NATS client cannot parse it: ${unusable.message}. Restore the complete credential file, or ${fresh}`;
      rows.push(row);
      continue;
    }
    Object.assign(row, { state: health.state, issuedAt: claims.iat ?? null, expiresAt: claims.exp ?? null });
    if ((claims.nats?.issuer_account ?? claims.iss) !== auth.account.pub)
      Object.assign(row, { state: "other-account", repair: `the space's identity changed after it was written, so its broker refuses it; ${fresh}` });
    else if (revokedAt !== undefined && (claims.iat === undefined || claims.iat <= revokedAt))
      Object.assign(row, { state: "revoked", revokedAt, repair: `its key was revoked at ${at(revokedAt)}, and auth mint --identity refuses that key; ${fresh}` });
    else if (health.state === "expired" || health.state === "near-expiry") {
      if (refusalRepair) row.repair = refusalRepair;
      else {
        const renewal = `\`${cmd} auth mint ${entry.label}${profile}${provision} --identity ${quotedPath} --out ${quotedPath}\``;
        row.repair = provision && health.state === "near-expiry"
          ? `after expiry, run ${renewal} to keep the same key and grants. To switch before expiry, ${fresh}`
          : `${renewal} signs the same key again${entry.profile === "agent" ? ` with the same grants${provision ? " and provisions its new lifecycle" : ""}` : ""}`;
      }
    }
    rows.push(row);
  }
  return rows.sort((x, y) => x.label.localeCompare(y.label) || x.path.localeCompare(y.path));
}

/** The heading of a run with no findings. It names what the run still asks of the operator, so it
 *  never reads as nothing to do while a warning or an exported file's repair is printed. */
function noFindingsTitle(items: readonly { warning: string | null }[], exported: readonly ExportedRow[] | null): string {
  const attention = exported?.filter((row) => row.state !== "healthy" && row.state !== "unbounded").length ?? 0;
  const unbounded = items.filter((row) => row.warning !== null).length;
  const parts = [
    ...(attention ? [`${attention} exported credential ${attention === 1 ? "file needs" : "files need"} attention`] : []),
    ...(unbounded ? [`${unbounded} ${unbounded === 1 ? "credential has" : "credentials have"} no expiry by request`] : []),
    ...(exported === null ? ["the records of exported credential files could not be read"] : []),
  ];
  return parts.length ? `No findings; ${parts.join("; ")}` : "No local credential findings";
}

function isRemintable(kind: CredentialKind): boolean {
  return kind === "delivery" || kind === "membership-rw";
}

/** Why a `--fix` row is not a plain re-sign, or null for one that is. */
function repairReason(row: Awaited<ReturnType<typeof remintDaemonCreds>>[number], reminted: ReadonlySet<string>, unparsable: ReadonlySet<string>): string | null {
  if (reminted.has(row.file)) return "it held no key to re-sign";
  if (row.skipped === "missing-file") return `it is absent here, and \`${displayCmd()} up\` mints it`;
  if (row.skipped === "no-auth") return "no static trust here signs it";
  if (row.ok) return null;
  if (unparsable.has(row.file)) return `it holds no key to re-sign, and its broker answers; stop the stack with \`${displayCmd()} down\`, then run \`${displayCmd()} doctor auth --fix\` again`;
  return "it could not be re-signed, so the current file was kept";
}

/** The repair for a daemon file that holds no key: only a new identity replaces it. */
function daemonRemintRepair(): string {
  const cmd = displayCmd();
  return `it holds no key to re-sign, so the manager cannot renew it. While its broker does not answer, \`${cmd} doctor auth --fix\` mints it again under a new identity, as \`${cmd} up\` does for a missing one; stop a running stack with \`${cmd} down\` first`;
}

/** The repair for the $SYS pair, which nothing re-signs in place. A plain `down` + `up` does NOT
 *  touch these: `up` mints them only on the branch that CREATES the trust record, so re-upping an
 *  existing space reuses the same files and reports success. The rotation must be asked for. A
 *  missing connection evictor is the exception: the delivery daemon mints that one on its next start
 *  when this root hosts one space and retained its system-account signing seed. */
function systemRotationRepair(kind?: CredentialKind): string {
  const rotation = `system-account rotation: \`${displayCmd()} down\` then \`${displayCmd()} up --rotate-sys\` re-mints the $SYS material (the space, its agents, its creds and its data are untouched)`;
  if (kind !== "connection-evictor") return rotation;
  return `the delivery daemon mints a missing connection evictor on its next start when this root hosts one space and retained its system-account signing seed. Otherwise ${rotation}`;
}

/** A credential file that is absent. Only the $SYS pair is a finding then, once the space has its
 *  trust: `up` mints the other two when they are missing. Nothing but a rotation mints the observer.
 *  The delivery daemon mints a missing evictor on its next start when the root can sign one. */
function missingReport(label: string, kind: CredentialKind, path: string, sysPub?: string): CredReport {
  if (sysPub === undefined || (kind !== "membership-observer" && kind !== "connection-evictor")) return { label, kind, path };
  return { label, kind, path, problem: `missing - ${kind === "membership-observer" ? "the membership feed" : "live connection eviction"} cannot run without it`, repair: systemRotationRepair(kind) };
}

/** Local filename/issued-at ordering only. No role here proves a connected or running successor. */
type AgentFileRole = "current" | "superseded" | "sole";
interface LocalCredentialFamily { role: AgentFileRole }

function agentRepair(path: string, family?: LocalCredentialFamily, space?: string, grants?: AgentGrants, profile?: string): string {
  if (family?.role === "superseded") return `an older local incarnation file exists at ${path}; inspect its exact lifecycle and owner before removing it. File ordering alone proves no live successor. Do not respawn an agent from this finding`;
  const replace = standingReplace(path, space, grants, profile);
  if (replace?.kind === "refusal") return replace.text;
  // An observer or admin credential is no agent a manager runs.
  if (replace && mintedProfile(profile)) return `if \`${displayCmd()} auth mint\` wrote it, replace it with ${replace.text}`;
  if (replace) return `if a manager runs this agent, inspect this original lifecycle under it; supported managed renewal can re-sign the same nkey without a replacement. If \`${displayCmd()} auth mint\` wrote it, replace it with ${replace.text}. Do not spawn another agent only because a local file expired`;
  return `inspect this original lifecycle under its manager; supported managed renewal can re-sign the same nkey without a replacement. Do not spawn another agent only because a local file expired`;
}

/** The `--profile` an `auth mint` needs to mint a credential of this profile again, where it is not
 *  the default agent one. */
function mintedProfile(profile?: string): string | undefined {
  return profile === "observer" || profile === "admin" ? profile : undefined;
}

/** The refusal or `auth mint --replace` text for a standing `<label>.creds`. This guards every
 *  inventory repair path that renders decoded grants as flags; exported-file advice guards itself. */
function standingReplace(path: string, space?: string, grants?: AgentGrants, profile?: string): { kind: "command" | "refusal"; text: string } | undefined {
  const label = basename(path);
  if (space === undefined || !label.endsWith(".creds") || incarnationUidOf(label) !== undefined) return undefined;
  const grantRefusal = grants && pluginGrantRefusal(grants);
  if (grantRefusal) return { kind: "refusal", text: `${grantRefusal}. Restore the original credential or confirm narrower explicit channel grants before minting a replacement` };
  const flag = mintedProfile(profile);
  const replace = `\`${displayCmd()} auth mint ${aliasOf(label)} --replace --space ${space}${flag ? ` --profile ${flag}` : ""}${grants ? grantMintFlags(grants) : ""}\`, which lasts 24 hours unless --expires-in <seconds> or --expires-at <unix-seconds> sets another time`;
  return { kind: "command", text: profile !== "agent" ? replace : `${replace}. This is a file-only replacement. For a join-ready replacement, add \`--provision\` before running that mint while the broker is up, then join with the lifecycle UID it reports` };
}

/** The repair for an agent file whose key was revoked. A revoked key is never signed again, so a
 *  label's standing file is replaced under a new key that holds the grants this one did, and any
 *  other agent file belongs to an agent to stop. */
function revokedAgentRepair(path: string, space?: string, grants?: AgentGrants, profile?: string): string {
  const replace = standingReplace(path, space, grants, profile);
  if (replace?.kind === "refusal") return replace.text;
  if (!replace) return "a revoked key is not signed again; stop or despawn the agent that uses this file";
  return `a revoked key is not signed again, so replace it with a new key${grants ? " that holds the grants this file holds" : ""}: ${replace.text}`;
}

function agentUnrenewableRepair(): string {
  return "native renewal skips unbounded or unreadable material; inspect the exact lifecycle and authority before choosing an explicit replacement. This diagnosis does not prove the agent is stopped or authorize a blind respawn";
}

/** The two ways out for an agent credential with no expiry: rotating the space identity retires it
 *  with everything the space issued, and a bounded replacement ends it. A label's standing file is
 *  replaced with `auth mint --replace`, which also drops its no-expiry record; any other file, and
 *  the record beside it, are removed first. */
function agentUnboundedRepair(path: string, space: string, record?: string, grants?: AgentGrants, profile?: string): string {
  const cmd = displayCmd();
  const replace = standingReplace(path, space, grants, profile);
  const bound = replace?.kind === "refusal" ? `stop what uses it; ${replace.text}` : replace
    ? `stop what uses it, then replace it with ${replace.text}`
    : `stop what uses it, remove ${path}${record ? ` and ${record}` : ""} and mint a replacement without --no-expiry, which lasts 24 hours unless --expires-in <seconds> or --expires-at <unix-seconds> sets another time`;
  return `native renewal skips unbounded material. Revoke it and keep the store: \`${cmd} down\`, \`${cmd} auth revoke-credential ${path} --yes\`, then \`${cmd} up\`. Or bound it: ${bound}; a copy made before stays valid until it is revoked. To retire every credential the space issued, rotate the space identity: \`${cmd} down\`, \`${cmd} reset space ${space}\`, then \`${cmd} up\`; the reset also removes the space's store, with its ${storeContentsText(STORE_CONTENTS)}. This diagnosis does not prove the agent is stopped or authorize a blind respawn`;
}

/** Classify every `agent` file by alias family, so a superseded incarnation is never reported as a
 *  broken fleet (#1576 ask 3).
 *
 *  PURELY ON-DISK, AND DELIBERATELY SO. `doctor auth` is the OFFLINE credential surface: it resolves
 *  no mesh, opens no connection and, on a user-auth mesh, is forbidden to mint at all. The filename
 *  grammar already carries the answer — `agentIncarnationBase` writes `<alias>.<lifecycleUid>` and
 *  refuses `.` inside a standing alias, so the two families are structurally disjoint and an alias's
 *  incarnations are enumerable without asking anyone. Ordering is by issued-at (`iat`), which is the
 *  credential's own claim rather than a filesystem timestamp a copy would destroy. */
function classifyAgentFamilies(reports: CredReport[]): Map<string, AgentFileRole> {
  const byAlias = new Map<string, CredReport[]>();
  for (const r of reports) {
    if (r.kind !== "agent" || !r.health) continue;
    const alias = aliasOf(r.label);
    const family = byAlias.get(alias);
    if (family) family.push(r);
    else byAlias.set(alias, [r]);
  }
  const roles = new Map<string, AgentFileRole>();
  for (const [, family] of byAlias) {
    const incarnations = family.filter((r) => incarnationUidOf(r.label) !== undefined);
    // A single file (standing or lone incarnation) is nobody's predecessor: leave it a real finding.
    if (incarnations.length < 2) {
      for (const r of family) roles.set(r.label, "sole");
      continue;
    }
    // Newest `iat` wins. A file with no readable `iat` cannot be ordered, so it is never promoted to
    // `current` and never demoted to `superseded` — an unorderable file keeps its own verdict rather
    // than being explained away by a neighbour.
    let newest: CredReport | undefined;
    for (const r of incarnations) {
      if (r.health?.iat === undefined) continue;
      if (newest?.health?.iat === undefined || r.health.iat > newest.health.iat) newest = r;
    }
    for (const r of family) {
      if (r === newest) roles.set(r.label, "current");
      else if (newest && incarnationUidOf(r.label) !== undefined && r.health?.iat !== undefined) roles.set(r.label, "superseded");
      else roles.set(r.label, "sole");
    }
  }
  return roles;
}

/** The lifecycle uid of an incarnation filename, or undefined for a standing `<alias>.creds`. The
 *  grammar is the one `agentIncarnationBase` writes: a 26-32 char lowercase-alphanumeric token. */
function incarnationUidOf(label: string): string | undefined {
  const base = label.replace(/\.sentinel\.creds$|\.actor-token$|\.creds$/, "");
  const m = /^(.+)\.([a-z0-9]{26,32})$/.exec(base);
  return m ? m[2] : undefined;
}

/** The agent ALIAS a credential filename belongs to — the part before the lifecycle uid, or the
 *  whole base for a standing file. Two incarnations of one agent share this; two agents never do. */
function aliasOf(label: string): string {
  const base = label.replace(/\.sentinel\.creds$|\.actor-token$|\.creds$/, "");
  const m = /^(.+)\.([a-z0-9]{26,32})$/.exec(base);
  return m ? m[1] : base;
}

/** Inspect every managed credential file for this folder. Missing files are noted (with how they
 *  get provisioned) but only EXISTING-but-bad material is a problem — process presence is `cotal
 *  status`'s job; this surface owns credential health. */
function inventory(root: string, space: string, sysPub?: string, readOnly = false, onMigrated?: (receipt: MaterialMigrationReceipt) => void, revocations: Readonly<Record<string, number>> = {}): CredReport[] {
  // Through the choke point, not a hand-composed `.cotal/<file>` (P7 §2 rule 1). The four kinds are
  // per-space now, and a diagnosis that read the canonical location past an unmigrated copy would
  // report every one of them "missing" on a root `up` has not re-provisioned — the worst possible
  // answer from the surface an operator reaches for when something is already wrong. The LABEL stays
  // the kind, which is what the operator reads and what `staleSystemCreds` keys its answer by.
  const at = (kind: string) => migrateLegacyCotalMaterial(root, space, kind, { readOnly, onMigrated });
  const fixed: Array<{ label: string; kind: CredentialKind; path: string }> = [
    { label: DELIVERY_CREDS_KIND, kind: "delivery", path: at(DELIVERY_CREDS_KIND) },
    { label: MEMBERSHIP_RW_CREDS_KIND, kind: "membership-rw", path: at(MEMBERSHIP_RW_CREDS_KIND) },
    { label: MEMBERSHIP_OBSERVER_CREDS_KIND, kind: "membership-observer", path: at(MEMBERSHIP_OBSERVER_CREDS_KIND) },
    { label: CONNECTION_EVICTOR_CREDS_KIND, kind: "connection-evictor", path: at(CONNECTION_EVICTOR_CREDS_KIND) },
    { label: WEB_CREDS_KIND, kind: "observer", path: at(WEB_CREDS_KIND) },
  ];
  // Ask the staleness question ONCE, through the same helper the boot path uses, so `doctor auth`
  // and `cotal up` can never disagree about which $SYS creds the trust record authorizes.
  const stale = new Map(sysPub ? staleSystemCreds(root, sysPub, space, { readOnly, onMigrated }).map((x) => [x.file, x] as const) : []);
  const reports = fixed.map((f) => report(f.label, f.kind, f.path, sysPub, stale.get(f.label)));
  // Same posture for the per-agent secrets (P1), and for the same reason: this space's segment
  // through the choke point, never `join(authDir(root), "creds")`, so an operator running `doctor`
  // on a root that has not migrated yet sees their agents' creds rather than an empty inventory. It
  // is also what keeps the report SPACE-scoped now that the dir holds every tenant's segment — a
  // diagnosis must not name a co-resident tenant's material.
  const agentDir = agentCredsDir(root, space, { readOnly, onMigrated });
  let files: string[] = [];
  try { files = readdirSync(agentDir); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
      const entry = lstatSync(agentDir, { throwIfNoEntry: false });
      if (entry?.isSymbolicLink())
        throw new CommandFailure("refused", "CONFLICT", "the selected space's agent credential directory link does not resolve to a directory", { target: { root, space, path: agentDir }, remedy: `restore the directory that ${codeSpan(agentDir)} links to, or correct the link, then retry` });
      if (code === "ENOTDIR" && entry?.isFile())
        throw new CommandFailure("refused", "CONFLICT", "a regular file occupies the selected space's agent credential directory", { target: { root, space, path: agentDir }, remedy: `move the file at ${codeSpan(agentDir)} aside without discarding it, restore the credential directory if one was present, then retry` });
    }
    if (code === "EACCES" || code === "EPERM")
      throw new CommandFailure("refused", "PERMISSION_DENIED", "this account cannot list the selected space's agent credential directory", {
        target: { root, space, path: agentDir }, remedy: credentialDirectoryAccessRemedy(agentDir),
      });
    if (code !== "ENOENT") throw error;
  }
  for (const f of files.filter((f) => f.endsWith(".creds") && !f.endsWith(".sentinel.creds")).sort()) {
    reports.push(report(basename(f), "agent", join(agentDir, f), undefined, undefined, undefined, space, revocations));
  }
  // SECOND PASS over the agent files (#1576). Supersession is a property of an alias's FAMILY, not of
  // a file, so it cannot be decided while the files are still being read one at a time — which is
  // exactly why the old single pass reported 15 leftovers as a broken fleet. Now each family is
  // classified once every member is known, and the affected rows are re-derived with that role.
  const roles = classifyAgentFamilies(reports);
  return reports.map((r) =>
    r.kind === "agent" && r.health ? report(r.label, r.kind, r.path, undefined, undefined, { role: roles.get(r.label) ?? "sole" }, space, revocations) : r,
  );
}

function report(label: string, kind: CredentialKind, path: string, sysPub?: string, stale?: StaleSystemCred, live?: LocalCredentialFamily, space?: string, revocations: Readonly<Record<string, number>> = {}): CredReport {
  let health: CredHealth;
  // A cause the operator can act on, reported in place of the generic parse finding. Its text is
  // fixed and never quotes the file.
  let named: { problem: string; repair?: string } | undefined;
  let bytes: Buffer | undefined;
  let unparsable = false;
  try {
    bytes = readLocalRecordSource(path, 1024 * 1024, true);
    if (!bytes) return missingReport(label, kind, path, sysPub);
    const creds = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    // The NATS client's own parse, the check `--creds` makes, so a file whose claims are legible but
    // that the client cannot present is not called healthy.
    const unusable = credsProblem(creds);
    unparsable = unusable !== undefined;
    if (unusable) named = { problem: `the NATS client cannot parse it: ${unusable.message}`, ...(unusable.code === "crlf" ? { repair: `save it with LF line endings, for example with \`dos2unix ${path}\`` } : {}) };
    health = unusable ? { state: "unreadable", error: unusable.message } : inspectCredHealth(creds);
  } catch (error) {
    if (isCommandFailure(error) && error.code === "UNSUPPORTED") throw error;
    // The private read refuses a file other accounts can open, so name that rather than a parse.
    let exposure: ReturnType<typeof credentialFileExposure>;
    try { const stat = lstatSync(path); exposure = stat.isFile() ? credentialFileExposure(path, stat) : undefined; } catch { exposure = undefined; }
    if (exposure) named = { problem: `the credential file ${exposure.reason}`, repair: exposure.remedy };
    // Bytes that were read and then failed to decode are unparsable; a refused read is not.
    unparsable = bytes !== undefined && exposure === undefined;
    health = { state: "unreadable", error: "protected credential could not be read or parsed" };
  }
  const r: CredReport = { label, kind, path, health, unparsable };
  // An agent file's own claims: its grants, which a replacement under a new key holds only if its
  // mint names them, and its key, which a revocation names.
  const claims = kind === "agent" && health.state !== "unreadable" && bytes ? credsClaims(bytes.toString("utf8")) : undefined;
  const grants = claims?.name === "agent" && space !== undefined ? agentGrants(claims.nats ?? {}, space) : undefined;
  const policy = credentialLifetime(kind);
  const standing = policy.class === "standing-renewable" || policy.class === "rotation-renewed";
  const repair = isRemintable(kind)
    ? `${displayCmd()} doctor auth --fix   (or start the mesh's manager - it is the renewal owner and re-signs + reloads these every half-TTL)`
    : kind === "agent"
      ? agentRepair(path, live, space, grants, claims?.name)
      : systemRotationRepair();
  // A $SYS cred is only usable if the system account that SIGNED it is the one the broker loads,
  // i.e. the one in this root's trust record. Expiry alone cannot see a RETIRED issuer: a rotation
  // that committed the record and then died leaves a file that is structurally valid and years from
  // expiry, yet broker-dead. Without this the doctor reported `auth: healthy` over exactly that
  // split, which is the false green this whole surface exists to prevent. Answered by the SAME
  // helper the boot path uses, so the two surfaces cannot drift on what "stale" means. Checked
  // before the health switch, so it wins over a merely-healthy verdict.
  if (stale && sysPub) {
    r.problem = stale.iss ? `the claimed system-account issuer ${stale.iss} differs from this root's ${sysPub}; current broker acceptance is not checked` : "the system-account issuer could not be established; current broker acceptance is not checked";
    r.repair = repair;
    return r;
  }
  // The broker refuses a key the space's account revoked, so a file signed for it before then is dead
  // however far off its expiry is, and nothing signs that key again.
  if (claims && live?.role !== "superseded") {
    const revokedAt = claims.sub === undefined ? undefined : revocations[claims.sub];
    if (revokedAt !== undefined && (claims.iat === undefined || claims.iat <= revokedAt)) {
      r.revokedAt = revokedAt;
      r.problem = `REVOKED - its key ${claims.sub} was revoked at ${at(revokedAt)} with auth revoke-credential, so the broker refuses this credential`;
      r.repair = revokedAgentRepair(path, space, grants, claims.name);
      return r;
    }
  }
  switch (health.state) {
    case "unreadable":
      r.problem = named?.problem ?? "credential parsing failed; raw diagnostic omitted";
      // Unreadable material cannot be re-signed, so the honest agent remedy here is the respawn
      // the old code gave to every case — this is the ONE case it fitted.
      r.repair = named?.repair ?? (kind === "agent" && live?.role !== "superseded" ? agentUnrenewableRepair() : unparsable && isRemintable(kind) ? daemonRemintRepair() : repair);
      break;
    case "expired":
      // #1576 ASK 3. A SUPERSEDED incarnation is expected to be expired — that is what supersession
      // MEANS: the daemon re-minted the alias, the successor is live and listed, and this file is the
      // husk of the incarnation it replaced. Reporting it as "EXPIRED - the broker denies this
      // credential" is true of the FILE and false about the FLEET, and it is what made a healthy
      // 30-agent deployment read as 15 broken agents. It stays visible as a superseded leftover with
      // a cleanup, but it is no longer a problem, so it no longer poisons the exit code.
      if (live?.role === "superseded") {
        r.superseded = true;
        r.repair = agentRepair(path, live);
        break;
      }
      r.problem = "EXPIRED - the broker denies this credential";
      r.repair = repair;
      break;
    case "near-expiry":
      if (standing) {
        r.problem = `past its renewal point (renewal owner: ${policy.renewalOwner}) - expires ${at(health.exp)}`;
        r.repair = repair;
      }
      break;
    case "unbounded": {
      // An agent credential `auth mint --no-expiry` asked for, whose record beside it names these
      // bytes, is reported with the same ways out, but someone chose it, so it is no finding.
      const requestedAt = kind === "agent" && live?.role !== "superseded" && space !== undefined && bytes ? noExpiryRequestedAt(path, bytes) : undefined;
      if (requestedAt !== undefined) {
        r.warning = `unbounded by request (auth mint --no-expiry, recorded ${requestedAt}) - a copy stays valid until it is revoked or the space identity rotates`;
        r.repair = agentUnboundedRepair(path, space!, noExpiryRecordPath(path), grants, claims?.name);
        break;
      }
      // The dashboard cred is minted without an expiry by design (the dashboard reads it once at
      // start and nothing reloads it), so its state is shown and is no finding.
      if (label === WEB_CREDS_KIND) break;
      // A credential with no expiry claim stays valid until its signer rotates, whatever its kind,
      // so it is a finding even where no renewal owner bounds it.
      r.problem = standing
        ? "unbounded standing credential (minted before the renewal slice) - a copied cred never dies"
        : "unbounded credential (no expiry claim) - a copy stays valid until it is revoked or the space identity rotates";
      r.repair = kind === "agent" && live?.role !== "superseded" && space !== undefined ? agentUnboundedRepair(path, space, undefined, grants, claims?.name) : repair;
      break;
    }
  }
  return r;
}

/** Did the last renewal pass fail because the delivery-admin rail had NO RESPONDER (#1576)?
 *
 *  Matched on the manager's own recorded sentence for that case. A TIMEOUT is deliberately excluded:
 *  a hung rail is a bound responder that did not answer in time, which is a different fault with a
 *  different repair, and the daemon-side helper that classifies this rail draws the same line. */
function responderUnboundAtLastRenewal(error?: string): boolean {
  if (!error || /timeout/i.test(error)) return false;
  return /no delivery-admin responder|no responders/i.test(error);
}

function at(sec?: number): string {
  if (sec === undefined) return "not reported";
  const date = new Date(sec * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : "not representable as a date";
}
