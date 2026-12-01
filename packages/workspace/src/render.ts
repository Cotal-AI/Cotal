import { existsSync } from "node:fs";
import { join } from "node:path";
import { boundedValue, oneLine } from "@cotal-ai/core";
import { stackJournalPath } from "./auth-paths.js";
import { brokerAddressForDisplay } from "./broker-display.js";
import { readLocalRecordSource } from "./local-record-source.js";
import { brokerUrlKey, canonicalRoot, userCotalDir, homeCotalDir } from "./mesh-registry.js";
import { decodeLocalJson, shellPath } from "./protected-records.js";
import { codeSpan } from "./text-wrap.js";
import type { MeshTarget, MeshTargetError } from "./mesh-target.js";
import { SHOWN_VALUE_MAX } from "./output.js";
import type { PreflightFailure } from "./preflight.js";
import { PREFLIGHT_CONFIRM_TIMEOUT_MS } from "./preflight.js";
import { projectRootProblem, projectRootProblemText, type ProjectRootProblem } from "./prepared-spaces.js";

/**
 * The single home for the toolchain's `cotal …` wording — optional and presentation-only.
 *
 * This is NOT part of the typed contract. Workspace internals never call it to decide behavior, no
 * control flow parses its output, and the rendered string is never baked back into a thrown error or
 * a result. A consumer that wants its own affordance — a web UI with a button, an SDK embed with no
 * command at all — reads the structured `{code, details}` / `{kind, …}` and ignores this entirely,
 * losing nothing. It exists so the CLI, the manager, and the delivery daemon speak the canonical
 * command copy with ONE voice instead of each hand-rolling it (the drift that motivated the split).
 * No colour, no `process`, no exit — the caller owns those.
 */
export type WorkspaceError =
  | { kind: "target"; error: MeshTargetError }
  | { kind: "preflight"; failure: PreflightFailure; target: MeshTarget; pruned: boolean; pid?: number; heldBy?: string }
  | { kind: "reachable"; reason: "auth-required" | "stale-auth" | "unreachable" | "timeout" | "tls-unsupported"; server: string; hasAuth: boolean };

/** A workspace failure in two parts: what happened, and what to run next when there is something. */
export interface WorkspaceErrorParts {
  readonly message: string;
  readonly remedy?: string;
  /** The local root named by an up remedy for a prepared or stopped stack. */
  readonly restartRoot?: string;
}

const parts = (message: string, remedy?: string): WorkspaceErrorParts => (remedy === undefined ? { message } : { message, remedy });

const spaceOperand = (space: string): string => `${space.startsWith("-") ? "-- " : ""}${shellPath(space)}`;
const spaceOption = (space: string): string => `--space${space.startsWith("-") ? "=" : " "}${shellPath(space)}`;
const forgetCommand = (space: string): string => codeSpan(`cotal space forget ${spaceOperand(space)}`);

/** The choices when a prepared space's recorded path cannot be used. */
export function preparedRootRemedy(space: string, problem: ProjectRootProblem, retryAfterMissing?: string): string {
  if (problem === "inaccessible") return "restore access to the original project folder, then try again";
  const name = shellPath(space);
  const next = problem === "missing" && retryAfterMissing ? retryAfterMissing : `prepare it again with ${codeSpan(`cotal space create ${space.startsWith("-") ? "<name>" : name} --root <dir>`)}`;
  return `restore the original project folder at its recorded path, or forget it with ${forgetCommand(space)}, then ${next}`;
}

/** A workspace failure as its message and remedy, for a caller that reports them apart, such as a
 *  structured command's `error.message` and `error.remedy`. */
export function workspaceErrorParts(e: WorkspaceError): WorkspaceErrorParts {
  switch (e.kind) {
    case "target":
      return targetErrorParts(e.error);
    case "preflight":
      return preflightFailureParts(e.failure, e.target, e.pruned, e.pid, e.heldBy);
    case "reachable":
      return reachableParts(e.reason, e.server, e.hasAuth);
  }
}

/** Render a workspace failure as the canonical one-line `cotal …` sentence. */
export function renderWorkspaceError(e: WorkspaceError): string {
  const { message, remedy } = workspaceErrorParts(e);
  return `✗ ${message}${remedy === undefined ? "" : ` - ${remedy}`}`;
}

/** The step when the current home has no records of a root's running stack members. */
export function stackHomeRemedy(recordedHome?: string, recovery: "preview" | "restore" = "preview"): string {
  if (recordedHome !== undefined && recordedHome !== homeCotalDir())
    return `run the command from the stack's folder with COTAL_HOME=${shellPath(recordedHome)}, the Cotal home that started it`;
  if (recovery === "restore") return "use the original stack member records with COTAL_HOME set to the Cotal home the stack was started under; if they were removed, restore them there from backup";
  return `if the records are in another home, run it with COTAL_HOME set to the Cotal home the stack was started under${process.env.COTAL_HOME ? `, or with COTAL_HOME unset if that was the default ${userCotalDir()}` : ""}; if that home's records were removed, run \`cotal down --dry-run\` in the stack's folder, then \`cotal down --yes\` to stop its creation-pinned members`;
}

/** "Which mesh" resolution failures — maps a {@link MeshTargetError}'s `{code, details}` to copy. */
function targetErrorParts(err: MeshTargetError): WorkspaceErrorParts {
  const d = err.details;
  switch (err.code) {
    case "no-meshes":
      // A folder whose records name no space is not a mesh named the held default. Its next step
      // prepares a space there, and names the team file in the folder when one declares a space.
      if (d.root !== undefined && d.manifest !== undefined)
        return parts(`no space is registered or prepared here for ${d.root}`, `${shellPath(d.manifest.path)} declares space ${shellPath(d.manifest.space)}; check it with \`cotal team check ${shellPath(d.manifest.path)}\`, prepare that space with \`cotal space create ${shellPath(d.manifest.space)} --root ${shellPath(d.root)}\`, then \`cotal team boot ${shellPath(d.manifest.path)}\` or \`cotal up -f ${shellPath(d.manifest.path)}\``);
      if (d.root !== undefined)
        return parts(`no space is registered or prepared here for ${d.root}`, `prepare a space with \`cotal space create <name> --root ${shellPath(d.root)}\`, or select one with \`cotal use <name>\``);
      return parts("no mesh running", "sign in to Cotal Cloud with `cotal login`, run `cotal up` in a project, or pass `--server`");
    case "unknown-space":
      return d.selected
        ? parts(`the selected space "${boundedValue(String(d.requested), SHOWN_VALUE_MAX)}" is not registered here`, "select one with `cotal use <name>` (`cotal space` lists them), or name one with `--space`")
        : parts(`no space named "${boundedValue(String(d.requested), SHOWN_VALUE_MAX)}" is registered here`, "see `cotal space`");
    case "ambiguous-target":
      if (d.server !== undefined)
        return parts(`multiple spaces recorded at ${brokerAddressForDisplay(d.server) ?? "an invalid broker address"}: ${(d.available ?? []).join(", ")}`, "pick one with `--space <name>` alongside --server, or remove --server after selecting a default with `cotal use <name>`");
      if (d.spaces)
        return parts(err.message, `pick one with ${d.spaces.map((space) => codeSpan(spaceOption(space))).join(" or ")}, or set a default with ${d.spaces.map((space) => codeSpan(`cotal use ${spaceOperand(space)}`)).join(" or ")}`);
      return parts(`multiple meshes running: ${(d.available ?? []).join(", ")}`, "pick one with `--space <name>` or set a default with `cotal use <name>`");
    case "server-host-mismatch":
      return parts(
        `no space is registered at ${d.server ?? "the requested broker address"}. Possible local registrations: ${(d.available ?? []).join(", ")}`,
        "use a listed address with `--server <url>`, or verify the requested broker and name its space with `--space <name>`",
      );
    case "default-occupied":
      return parts(`another mesh ("${d.space}") is running at ${brokerAddressForDisplay(d.server ?? "") ?? "an invalid broker address"}`, `run \`cotal up\` here to start yours, or \`--space ${d.space}\` to join it`);
    case "stale-auth-root":
      // An operator-registered entry is KEPT (only `cotal meshes rm` drops it), so the recovery
      // there is to point it at the right root — never a claim that it was removed for you.
      return d.removed === false
        ? parts(`registry entry "${d.space}" points at ${d.root}, whose auth is now for "${d.found}"`, `re-register it with ${codeSpan(`cotal meshes add ${d.space === undefined ? "<space>" : shellPath(d.space)} --server <url> --root <dir>`)} (\`--force\` replaces), or ${codeSpan(`cotal meshes rm ${d.space === undefined ? "<space>" : shellPath(d.space)}`)}`)
        : parts(`registry entry "${d.space}" points at ${d.root}, whose auth is now for "${d.found}"; stale entry removed`, "re-run `cotal up` or check `cotal meshes`");
    case "unreadable-auth":
      if (d.rootProblem === "not-directory" && d.root !== undefined)
        return parts(err.message, `restore the original project directory at ${shellPath(d.root)}, then retry`);
      // With no space, the root's trust folder itself could not be read or entered, or holds an
      // account record that will not load, so it names no space. A folder above it this account
      // cannot enter is named with no chmod, as it may belong to another account.
      if (d.space === undefined && d.records !== undefined)
        return parts(`the trust material under ${d.root} holds ${d.records.length === 1 ? "an account record" : `${d.records.length} account records`} that will not load (${d.records.map(oneLine).join(", ")}), so which spaces it holds is unknown`, `restore ${d.records.map(oneLine).join(", ")} from backup; do not remove other account records, or name a space with \`--space <name>\``);
      if (d.space === undefined)
        return parts(`the trust material under ${d.root} cannot be read (${err.message}), so which spaces it holds is unknown`, d.folder === undefined
          ? `make ${join(d.root!, ".cotal", "auth")} a folder this account can read and enter, or name a space with \`--space <name>\``
          : `this account cannot enter ${d.folder}, which holds the trust material; get access to that folder from its owner, or name a space with \`--space <name>\``);
      return parts(`space "${d.space}"'s trust material under ${d.root} will not load (${err.message})`, d.trustRemedy ?? "restore the unreadable trust file named above from backup; do not remove other account records, then re-run `cotal up`");
    case "not-started": {
      // A prepared space names itself, and the stack operation its root records with no outcome,
      // which `up` may refuse to settle while `status` names the step that does. A root whose stack
      // journal recorded a broker names that broker, and `up` there refuses until `space create`
      // prepares the journal's space at that root again. A stack running under another Cotal home
      // names the home in use, because `up` there refuses. A root whose last start configured a
      // broker names that broker, and `up` there starts it again.
      // A folder moved from a prepared space's missing root, or holding a journal another folder
      // recorded, names the next step `up` and `down` name there.
      if (d.space !== undefined && d.rootMissing) {
        const problem = d.rootProblem ?? "missing";
        const message = `"${d.space}" is prepared in ${d.root}, which ${projectRootProblemText(problem)}`;
        return d.stackRemedy !== undefined
          ? parts(`${message}, and this folder's stack journal was recorded there, so this folder was moved from there`, d.stackRemedy)
          : parts(message, preparedRootRemedy(d.space, problem));
      }
      if (d.firstStartServer !== undefined && d.space !== undefined && d.root !== undefined) {
        const message = `"${d.space}" is prepared but not started`;
        if (d.firstStartServer === null) return parts(message, "check the requested broker and select its registered space; this prepared project has no recorded broker");
        const start = `cotal up --root ${shellPath(d.root)} ${spaceOption(d.space)} --server ${shellPath(d.firstStartServer)}`;
        return { message, remedy: `start it with ${codeSpan(start)}`, restartRoot: d.root };
      }
      if (d.space !== undefined) return d.unsettled !== undefined
        ? parts(`"${d.space}" is prepared, and the last ${d.unsettled} of its stack in ${d.root} has no recorded outcome`, `run \`cotal status\` in ${d.root}, which names the step that finishes or settles it`)
        : d.stopped !== undefined
          ? { message: `"${d.space}" is stopped; its last operation, ${d.stopped.operation}, ${d.stopped.outcome}`, remedy: `start it again with ${codeSpan(d.stopped.noManager ? "cotal up --no-manager" : "cotal up")} in ${d.root}`, restartRoot: d.root }
          : { message: `"${d.space}" is prepared but not started`, remedy: `start it with \`cotal up\` in ${d.root}`, restartRoot: d.root };
      const broker = d.server === undefined ? "a broker" : `the broker ${brokerAddressForDisplay(d.server) ?? "at an invalid address"}`;
      // A legacy root whose space is registered for another folder, as a copy, a folder the name was
      // taken over from, or one moved away from its recorded path. It names that folder, because
      // `cotal up` here refuses the name or takes it over rather than starting what was asked for.
      // Read before the journal sentence below: a legacy root holds no journal to name.
      if (d.lastRun && d.recordedRoot !== undefined && d.stackRemedy !== undefined)
        return parts(`the mesh "${d.stackSpace}" in ${d.root} last ran at ${brokerAddressForDisplay(d.server ?? "") ?? "an invalid address"}, and "${d.stackSpace}" is registered for ${d.recordedRoot}, not for this folder`, d.stackRemedy);
      if (d.home === undefined && d.recordedRoot !== undefined && d.stackRemedy !== undefined)
        return parts(`the stack journal in ${d.root} was recorded at ${d.recordedRoot}, so this folder is a copy or was moved from there`, d.stackRemedy);
      if (d.lastRun) {
        const restart = d.restartUserAuth && d.server && d.stackSpace ? `cotal up --user-auth --space ${shellPath(d.stackSpace)} --server ${shellPath(d.server)}` : "cotal up";
        return { message: `the mesh${d.stackSpace === undefined ? "" : ` "${d.stackSpace}"`} in ${d.root} last ran at ${brokerAddressForDisplay(d.server ?? "") ?? "an invalid address"}, and no space is registered for it here`, remedy: `start it again with ${codeSpan(restart)} in ${d.root}`, restartRoot: d.root };
      }
      return d.home === undefined
        ? parts(`the stack in ${d.root} recorded ${broker}, and no space is registered for it here`, `prepare it again with ${codeSpan(`cotal space create ${d.stackSpace === undefined ? "<space>" : shellPath(d.stackSpace)} --root ${shellPath(d.root!)}`)}, then start it with \`cotal up\` there`)
        : parts(`the stack in ${d.root} recorded ${broker}; its member records are missing from ${d.home}`, d.stackRemedy ?? stackHomeRemedy(undefined, "restore"));
    }
    case "user-auth-unrecorded":
      // U11: without a TRUSTED local record of the space's IdP there is no actionable
      // `cotal login --idp <?>` line to print — the honest recovery is re-registering the mesh
      // where its user-auth state lives, and remote discovery is explicitly not supported yet.
      return parts(
        `space "${d.space}" requires user auth, but no trusted IdP config for it is registered on this machine`,
        `re-run \`cotal up --user-auth\` in ${d.root ?? "its broker root"} to re-register it (user-auth spaces are configured where their broker runs; remote discovery is not supported yet)`,
      );
  }
}

/** The next step for a broker that took the connection and did not answer in time. */
const NOT_ANSWERING_REMEDY = "retry; if it keeps happening, check that the broker process is not stopped or overloaded and that the link to it is not too slow";

/** Whether this project has a controller journal for the exact broker being diagnosed. */
function isControllerBroker(t: MeshTarget): boolean {
  if (t.origin !== "up") return false;
  try {
    const root = canonicalRoot(t.root);
    const bytes = readLocalRecordSource(stackJournalPath(root), 64 * 1024, true);
    if (bytes === undefined) return false;
    const journal = decodeLocalJson(bytes) as { schemaVersion?: unknown; kind?: unknown; root?: unknown; space?: unknown; server?: unknown } | null;
    return journal?.schemaVersion === 1 && journal.kind === "cotal-stack-controller" && journal.root === root &&
      journal.space === t.space && typeof journal.server === "string" && brokerUrlKey(journal.server) === brokerUrlKey(t.server);
  } catch { return false; }
}

/** "Is it live" failures on a registry-resolved target — the classified preflight sentence. */
function preflightFailureParts(kind: PreflightFailure, t: MeshTarget, pruned: boolean, pid?: number, heldBy?: string): WorkspaceErrorParts {
  const server = brokerAddressForDisplay(t.server) ?? "an invalid broker address";
  const unrecordedAddress = (t.source === "flag-server" || t.source === "flag-space-override") &&
    (t.recordedServer === undefined || brokerUrlKey(t.recordedServer) !== brokerUrlKey(t.server));
  const recordedAddress = t.recordedServer === undefined ? undefined : brokerAddressForDisplay(t.recordedServer) ?? "an invalid broker address";
  const recordedRetry = recordedAddress === undefined ? undefined : `check that address, or drop --server and retry with ${codeSpan(spaceOption(t.space))} to reach its recorded broker at ${recordedAddress}`;
  switch (kind) {
    case "non-nats-listener": {
      const controller = isControllerBroker(t);
      const restart = `stop the listener at ${server} and run \`cotal up\` in ${t.root}`;
      if (pid !== undefined) return parts(`the broker address ${server} is held by stopped process ${pid}, which is not a NATS server`, controller ? restart : "check which program holds that address and free it before restarting the broker, or use another broker address");
      return parts(`another non-NATS listener holds ${server} while this folder's broker is stopped`, controller ? restart : `${restart}, or start on another port with \`cotal up --server nats://127.0.0.1:<port>\` there`);
    }
    case "auth-unsupported":
      return parts(`the NATS server at ${server} does not have Cotal authentication enabled for the recorded static-auth space "${t.space}"`, "stop that server and start this space's authenticated broker, or select the correct broker with --server");
    case "jetstream-unsupported":
      return parts(`the NATS server at ${server} does not have JetStream enabled`, "enable JetStream on this space's broker, or select the correct broker with --server");
    case "unreachable":
      // A broker address `--server` supplied that is not the one recorded for this space says nothing
      // about whether that space's mesh runs: name the address that did not answer, and the recorded
      // one when there is one. The recorded broker is never tried in its place.
      if (unrecordedAddress)
        return parts(`nothing answered at ${server}, the broker address --server named`, recordedRetry ?? "check that address and that a broker runs there");
      // Nothing records the default space that was assumed for a folder whose records name no
      // space, so the folder is what to name, with the step that prepares a space in it again.
      if (t.namesNoSpace)
        return parts(`no space is registered or prepared here for ${t.root}`, `prepare one there with \`cotal space create <name> --root ${shellPath(t.root)}\`, or select one with \`cotal use <name>\``);
      // Missing a registered broker from here says nothing about whether it still serves its host.
      if (t.origin === "manual" || t.origin === "catalog") {
        const unregister = t.origin === "catalog" ? "remove it from the provider's catalog and run `cotal sync`" : `run ${forgetCommand(t.space)}`;
        return parts(`no broker answered at ${server} from this machine; "${t.space}" is still registered here`,
          `check the address and connection to the host; start the broker there if it is stopped. To unregister this space, ${unregister}`);
      }
      if (projectRootProblem(t.root) === "not-directory")
        return parts(`no mesh running at ${server}; mesh "${t.space}" is recorded at ${t.root}, which is not a directory`, preparedRootRemedy(t.space, "not-directory"));
      // An `up` / pre-origin record is KEPT on a liveness miss. Keep `no mesh running at`
      // so existing attach/mint cells still recognise the classified refusal, and name
      // the recorded root so the operator restarts THAT mesh, not a new one from cwd.
      // A deleted root cannot be restarted from, so the step is moving it back or forgetting the space (#7318).
      if (!existsSync(t.root))
        return parts(`no mesh running at ${server}; mesh "${t.space}" is recorded at ${t.root}, which no longer exists`, `if that folder was moved or renamed, move it back and run \`cotal up\` there; otherwise forget the space with ${forgetCommand(t.space)}`);
      return { message: `no mesh running at ${server}; mesh "${t.space}" is recorded at ${t.root} but not running`, remedy: "run `cotal up` there to restart", restartRoot: t.root };
    // The registry-mismatch pair, like `unreachable`, must not prescribe `cotal up` for a mesh this
    // machine only registered: the repair there is the credentials under `--root`, or re-registering
    // the entry — `cotal up` would start a DIFFERENT, local mesh under that name.
    case "registry-creds-rejected":
      return t.origin === "manual" || t.origin === "catalog"
        ? parts(`mesh "${t.space}" at ${server} rejected the credentials under ${t.root}`, `re-mint them where that mesh runs, or re-register it with \`cotal meshes add ${t.space} --server <url> --root <dir> --force\``)
        : parts(`mesh "${t.space}" at ${server} no longer matches its registry entry (credentials rejected - port reused?)`, `re-run \`cotal up\` from ${t.root}, or \`cotal meshes\` to see what's live`);
    case "registry-open-now-auth":
      return t.origin === "manual" || t.origin === "catalog"
        ? parts(`"${t.space}" is registered as an open mesh, but the broker at ${server} requires auth`, `copy that mesh's account + creds under ${t.root} and re-register with \`cotal meshes add ${t.space} --server <url> --mode auth --force\``)
        : parts(`open mesh "${t.space}" at ${server} no longer matches its registry entry (broker now requires auth - port reused?)`, `re-run \`cotal up\` from ${t.root}, or \`cotal meshes\` to see what's live`);
    case "creds-rejected":
      // Another space's broker named by `--server` rejects this space's credentials while this space
      // still runs at its recorded address, so `cotal up` is not the step: name both addresses.
      if (unrecordedAddress && recordedRetry !== undefined)
        return parts(`credentials for "${t.space}" were rejected at ${server}, the broker address --server named; a different mesh may be running there`, recordedRetry);
      return parts(`credentials for "${t.space}" were rejected at ${server}; a different mesh may be running there`, "run `cotal meshes` to check, or `cotal up` here to start yours");
    case "open-wants-auth":
      if (unrecordedAddress && recordedRetry !== undefined)
        return parts(`broker at ${server}, the address --server named, requires auth, but "${t.space}" is recorded as an open mesh at ${recordedAddress}`, recordedRetry);
      return parts(`broker at ${server} requires auth, but this mesh is open (no trust material)`, "use `--space <name>` for an auth mesh, or run `cotal up` here without `--open`");
    case "stale-auth":
      return parts(`credentials for "${t.space}" have EXPIRED; this mesh enforces bounded credential lifetimes`, `run \`cotal doctor auth\` in ${t.root} for the diagnosis + exact repair (the mesh itself is up)`);
    case "tls-unsupported":
      return parts(`the listener at ${server} does not offer the required TLS`, "check the address and configure TLS on the broker");
    case "tls-trust":
      // INFO advertised tls_required (shape evidence only — unauthenticated). Never claims removal
      // or peer identity; conservatively keep the record and point at the trust-store repair.
      return parts(
        `mesh "${t.space}" at ${server} requires TLS but this client could not complete the handshake (untrusted or missing CA?)`,
        "set `NODE_EXTRA_CA_CERTS` to the issuing CA for a private CA, or fix the trust store; a TLS-required NATS listener still greets there (INFO is unauthenticated — not mesh identity) so the registry entry was conservatively kept",
      );
    case "slow-link":
      // No CA guidance here: the confirm probe never reached a conclusive answer, so there is no
      // trust evidence to diagnose. The broker took the connection, so it is not "not running": it
      // is stopped, overloaded or behind a slow link.
      return parts(
        `mesh "${t.space}" at ${server} accepted the connection but is not answering: the connect did not complete within ${PREFLIGHT_CONFIRM_TIMEOUT_MS / 1000}s; the registry entry was kept`,
        NOT_ANSWERING_REMEDY,
      );
    case "broker-stopped":
      return parts(
        `mesh "${t.space}" at ${server} is served by process ${pid}, which is stopped, so it accepts the connection and never answers; the registry entry was kept`,
        `resume it with kill -CONT ${pid}`,
      );
    case "address-held":
      // Two registrations name one listener, so the broker that answered is the other space's and
      // this record is sound. Say whose broker holds the address and keep the entry: deleting it
      // would leave this folder with no record of the space its commands mean.
      return parts(
        `a broker at ${server} refused the connection for "${t.space}", and ${heldBy === undefined ? "another registered space names that address" : `"${heldBy}" is registered at that address`}, so the broker there is not this one's; the registry entry was kept`,
        heldBy === undefined
          ? `run \`cotal space\` to see which space holds that address, stop it in its own folder and \`cotal space forget\` it, then run \`cotal up\` in ${t.root}`
          : `stop "${heldBy}" in its own folder and free the address with \`cotal space forget ${heldBy}\`, then run \`cotal up\` in ${t.root}; to keep both, start "${t.space}" at another address with \`cotal up --server nats://127.0.0.1:<port>\` there`,
      );
  }
}

/** Plain reachability for a RAW (off-registry) probe — the `--creds` / `--server`+unregistered-`--space`
 *  escape hatch, which never touches the registry (no prune, no stale-entry wording). */
function reachableParts(
  reason: "auth-required" | "stale-auth" | "unreachable" | "timeout" | "tls-unsupported",
  rawServer: string,
  hasAuth: boolean,
): WorkspaceErrorParts {
  const server = brokerAddressForDisplay(rawServer) ?? "an invalid broker address";
  if (reason === "stale-auth")
    return parts(`credential EXPIRED at ${server}; bounded lifetime reached (credential death)`, "run `cotal doctor auth` where the mesh runs, or re-mint the credential");
  if (reason === "unreachable") return parts(`can't reach a broker at ${server}`, "check that address and that a broker runs there");
  if (reason === "tls-unsupported") return parts(`the listener at ${server} does not offer the required TLS`, "check the address and configure TLS on the broker");
  if (reason === "timeout")
    return parts(`the broker at ${server} accepted the connection but is not answering: the connect did not complete within ${PREFLIGHT_CONFIRM_TIMEOUT_MS / 1000}s`, NOT_ANSWERING_REMEDY);
  // `auth-required` is two different user situations with two different repairs, and this path used
  // to collapse them. The registry path never did: `classifyPreflightFailure` branches on the same
  // bit into `creds-rejected` vs `open-wants-auth`. Told "credentials rejected" after sending NO
  // credentials, a caller goes looking for what is wrong with creds they never had, when the actual
  // next step is to obtain some.
  return hasAuth
    ? parts(`credentials rejected at ${server}`, "check your creds, or the broker wants different auth")
    : parts(`broker at ${server} requires auth, but no credentials were supplied`, "pass `--creds <file>`, or `cotal join` with a link/token");
}
