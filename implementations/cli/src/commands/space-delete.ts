import * as prompts from "../lib/prompts.js";
import { Kvm } from "@nats-io/kv";
import { JetStreamApiCodes, JetStreamApiError, jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { PermissionViolationError, type NatsConnection } from "@nats-io/transport-node";
import { canPrompt } from "./meshes-wizard.js";
import {
  dialerFor, displayLabelStream, endpointNameOf, isJetStreamMissing, isOptionalSpaceDeletionStream, isPublishPermissionDenied, isTransferStream, liveKvEntries, mintCreds,
  mintLifecycleUid, newIdentity, observeBrokerConnectionIdentity, presenceBucket, readPluginMaintenanceState, recordsBucket,
  purgeTransferStreams, spaceDeletionStreams, spacePluginStreams, standaloneConnectOpts, token, validateSpaceAuth,
  type ParsedArgs, type Presence, type SpaceAuth,
} from "@cotal-ai/core";
import {
  ConfirmationRequired,
  brokerAddressForDisplay, brokerAddressKey, canonicalRoot, codeSpan, CommandFailure, cotalDirLink, findCotalRoot, findMesh, findPreparedSpace, getSpaceAuth, isMeshRegistryError, loadMeshes, oneLine, presentationOf, projectRootProblem, projectRootProblemText, renderReport, resolveNativeServiceTarget, shellPath, stackElsewhereRemedy, workspaceSecretStore, writeResult, type MeshEntry, type Report, type Block,
} from "@cotal-ai/workspace";
import { runningStackMembers } from "../lib/stack-members.js";
import { journalRecordedElsewhere, readStackJournal } from "../lib/stack-journal.js";
import { reportOnInterrupt } from "../lib/interrupt-report.js";
import { registryFailure } from "../lib/registry-errors.js";
import { displayRemedy } from "../lib/self-exec.js";
import { verdictSection } from "../lib/verdict.js";
import { shellWord } from "../lib/endpoint-errors.js";

function pluginDeletionFailure(error: unknown, space: string, streams: readonly string[], action: string): CommandFailure | undefined {
  const denied = (cause: unknown) => cause instanceof PermissionViolationError
    || (cause instanceof JetStreamApiError && cause.status === 403)
    || (cause instanceof CommandFailure && (cause.code === "AUTH_REQUIRED" || cause.code === "PERMISSION_DENIED"));
  if (!denied(error) && !(error instanceof Error && denied(error.cause))) return undefined;
  const plugin = spacePluginStreams(space).find((name) => streams.includes(name));
  if (!plugin) return undefined;
  return new CommandFailure("refused", "AUTH_REQUIRED", `could not ${action} plugin channel history stream ${codeSpan(plugin)}; no delete request was submitted`, { target: { space } });
}

async function assertPluginDeletionState(entry: MeshEntry, space: string, auth: SpaceAuth, serverId: string): Promise<void> {
  const target = { space };
  const identity = newIdentity();
  const creds = await mintCreds(auth, identity, "provisioner");
  const reader = await dialerFor(entry.server)({ servers: entry.server, ...standaloneConnectOpts({ creds, tls: entry.tlsRequired === true }), reconnect: false, maxReconnectAttempts: 0 });
  try {
    if (reader.info?.server_id !== serverId || (await observeBrokerConnectionIdentity(reader, { user: identity.id, account: auth.account.pub })).state !== "matched")
      throw new CommandFailure("refused", "CONFLICT", "the state reader did not reach the same authenticated broker; no delete request was submitted", { target });
    // Deletion removes the plugin channel stream like any other, so a switched-on space is accepted.
    try { await readPluginMaintenanceState(reader, space, { acceptEnabled: true }); }
    catch (error) {
      throw new CommandFailure("refused", "CONFLICT", `${(error as Error).message}; no delete request was submitted`, { target, remedy: `repair the plugin channel record or the broker's access to it, then inspect the deletion again with ${codeSpan(spaceDeleteCommand(space, " --dry-run"))}` });
    }
  } finally { await reader.close(); }
}

/** The refusal for a display label stream that appeared or disappeared after the impact was read. */
function labelStreamChanged(label: string, appeared: boolean, target: { space: string }, remedy?: string): CommandFailure {
  return new CommandFailure("refused", "CONFLICT", `the display label stream ${codeSpan(label)} ${appeared ? "appeared" : "disappeared"} since the impact read; no delete request was submitted`, { target, ...(remedy ? { remedy } : {}) });
}

/** Positional names beginning with a dash go after the command's options. */
function spaceDeleteCommand(name: string, options = ""): string {
  return name.startsWith("-") ? `cotal space delete${options} -- ${shellWord(name)}` : `cotal space delete ${shellWord(name)}${options}`;
}

function spaceForgetCommand(name: string): string {
  return `cotal space forget ${name.startsWith("-") ? "-- " : ""}${shellWord(name)}`;
}

interface DeletionStream { name: string; kind: "stream" | "bucket" | "object-store"; state: "present" | "absent"; messages: number | null }
interface PresenceImpact { id: string; name: string | null; status: string | null; lastHeartbeat: number | null }

/** The name a presence row shows. A missing or whitespace-only name is the principal. */
export function spacePresenceLabel(name: string | null, id: string): string {
  return typeof name === "string" && name.trim() ? name : id;
}
/** A workflow run the delete removes. `state` is its recorded status, `no status recorded` when it
 *  has none, or `unreadable`. */
interface DeletionRun { runId: string; endpoint: string; state: string }
interface DeletionRuns { unfinished: DeletionRun[]; finished: number }

/** The workflow runs in the space's records bucket that have not finished, each named by its spec
 *  record and read from its status record. A run with no status record has not finished either.
 *  The status read is a non-fencing direct get, the only records read the teardown grant holds. */
async function recordedRuns(jsm: JetStreamManager, space: string): Promise<DeletionRuns> {
  const bucket = recordsBucket(space), prefix = `$KV.${bucket}.`;
  const specs = Object.keys((await jsm.streams.info(`KV_${bucket}`, { subjects_filter: `${prefix}run.*.*.spec` })).state.subjects ?? {}).sort();
  const unfinished: DeletionRun[] = [];
  let finished = 0;
  for (const subject of specs) {
    const parts = subject.slice(prefix.length).split(".");
    if (parts.length !== 4) throw new CommandFailure("refused", "SCHEMA_INVALID", "a workflow run record has an unexpected key; no complete impact snapshot was returned", { target: { space } });
    const [, endpoint, runId] = parts as [string, string, string, string];
    const status = await jsm.direct.getMessage(`KV_${bucket}`, { last_by_subj: `${prefix}run.${endpoint}.${runId}.status` });
    let state = "no status recorded";
    if (status) {
      let recorded: unknown;
      try { recorded = status.header?.get("KV-Operation") ? undefined : status.json<{ state?: unknown }>().state; } catch { recorded = undefined; }
      state = typeof recorded === "string" ? recorded : "unreadable";
    }
    if (state === "completed" || state === "failed") finished++;
    else unfinished.push({ runId, endpoint: endpointNameOf(endpoint), state });
  }
  return { unfinished, finished };
}

/** The unfinished runs as report blocks, for the preview and the receipt. */
function runBlocks(runs: readonly DeletionRun[], removed: boolean): Block[] {
  return [
    { kind: "table", columns: [{ key: "run", label: "Run" }, { key: "state", label: "State" }], rows: runs.slice(0, 100).map((row) => ({ run: row.runId, state: row.state })) },
    { kind: "lines", lines: [...(runs.length > 100 ? [`Showing 100 of ${runs.length} runs; --json retains every row.`] : []), removed
      ? "These runs had not finished and were removed with the streams. A run that was waiting for an answer cannot be answered or resumed."
      : "Deleting the streams removes these runs. A run still waiting for an answer goes with it and cannot be answered or resumed afterwards. To read a run's open request first, run `cotal up`, then `cotal run show <run>`."] },
  ];
}

/** A space this machine started whose own services still read and write its streams. Deleting the
 *  streams under them leaves a stack that can neither start nor stop. On a controller root every
 *  service instance of the space other than its broker counts, and on a legacy root every recorded
 *  daemon other than the broker, unless its process is proven gone. The delete needs the broker
 *  itself, so it is not counted. A space registered for another machine's broker is not checked. */
function liveStackRefusal(entry: MeshEntry, space: string, preview = false): CommandFailure | undefined {
  if (entry.origin !== "up") return undefined;
  let controller: boolean, users: string[], services: { definition: string; instanceId: string }[];
  try {
    ({ controller, members: users, services } = runningStackMembers(entry.root, space));
  } catch { return new CommandFailure("refused", "TARGET_UNAVAILABLE", "this space's local service and process records could not be read, so a running stack was not ruled out; no broker was contacted", { target: { space, root: entry.root } }); }
  if (!users.length) return undefined;
  // A preview reads the broker before it reports this, so only the apply says no broker was contacted.
  const deleted = preview ? "" : "; no broker was contacted and nothing was deleted";
  if (services.length) {
    // `down` refuses while another service of the space runs, so each one is stopped first. With
    // only the broker left after that, the delete itself applies.
    const stack = users.filter((name) => !services.some((service) => service.definition === name));
    const stops = services.map((service) => codeSpan(`cotal service stop ${service.definition} --instance ${service.instanceId} --space ${shellWord(space)} --yes`)).join("; ");
    return new CommandFailure("refused", "LIFECYCLE_BLOCKED", `services of this space still run here (${users.join(", ")}) and use these streams${deleted}`, { target: { space, root: entry.root, running: users }, remedy: stack.length
      ? `stop each service with ${stops}, then stop the stack with \`cotal down --yes\` from ${entry.root}, then remove its stored streams with ${codeSpan(`cotal reset store ${shellWord(space)} --yes`)}`
      : `stop each service with ${stops}, then run ${codeSpan(spaceDeleteCommand(space))} again` });
  }
  return new CommandFailure("refused", "LIFECYCLE_BLOCKED", `this space's stack still runs here (${users.join(", ")}) and uses these streams${deleted}`, { target: { space, root: entry.root, running: users }, remedy: controller
    ? `stop it with \`cotal down --yes\` from ${entry.root}, then remove its stored streams with ${codeSpan(`cotal reset store ${shellWord(space)} --yes`)}`
    : `stop it with \`cotal down\` from ${entry.root}, then remove its stored streams with \`cotal clean store --force\` there` });
}

function resolveSpaceDeletionEntry(name: string, dryRun = false): MeshEntry {
  let entry: ReturnType<typeof findMesh>;
  try { entry = findMesh(name); }
  catch (error) {
    if (!isMeshRegistryError(error)) throw error;
    const { message, remedy } = registryFailure(error);
    throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `${message}; no broker was contacted for this read`, { target: { space: name }, remedy });
  }
  if (!entry) {
    // A prepared space has a name and a root but no running broker whose streams could be deleted.
    let prepared: ReturnType<typeof findPreparedSpace>;
    try { prepared = findPreparedSpace(name); }
    catch (error) {
      if (!isMeshRegistryError(error)) throw error;
      const { code, message, remedy } = registryFailure(error);
      throw new CommandFailure("refused", code, `${message}; no broker was contacted`, { target: { space: name, file: error.file }, remedy });
    }
    if (prepared) {
      const target = { space: name, root: prepared.root };
      const resetFlag = dryRun ? "--dry-run" : "--yes";
      const reset = codeSpan(name.startsWith("-") ? `cotal reset store ${resetFlag} -- ${shellPath(name)}` : `cotal reset store ${shellPath(name)} ${resetFlag}`);
      const preview = `preview the impact of resetting its store with ${reset}. A stream inventory requires a running broker.`;
      const forget = codeSpan(spaceForgetCommand(name));
      const problem = projectRootProblem(prepared.root);
      if (problem === "not-directory" || problem === "inaccessible") {
        const restore = problem === "inaccessible" ? `restore access to the project folder at ${oneLine(prepared.root)}` : `restore the original project folder to ${oneLine(prepared.root)}`;
        const localOnly = problem === "not-directory" ? `. To remove only the local preparation, run ${forget}` : "";
        throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `the recorded project path for "${oneLine(name)}" at ${oneLine(prepared.root)} ${projectRootProblemText(problem)}, so its stored streams could not be checked; no broker was contacted`, {
          target, remedy: `${restore}, then run ${codeSpan(spaceDeleteCommand(name, " --dry-run"))} again${localOnly}`,
        });
      }
      if (problem === "missing") {
        const project = canonicalRoot(findCotalRoot());
        let moved: ReturnType<typeof journalRecordedElsewhere>;
        if (cotalDirLink(project) === undefined) {
          try { moved = journalRecordedElsewhere(project); } catch { /* An unusable journal does not locate the store. */ }
        }
        if (moved?.recordedRoot === prepared.root && moved.journal.space === name) {
          const recovery = stackElsewhereRemedy(project, moved.recordedRoot, name, moved.journal.members, moved.journal.operation);
          const afterAdoption = recovery.includes("--adopt --root") ? " If you adopt it instead, run `cotal up` and then `cotal down --yes` in the adopted root before resetting its store." : "";
          throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `this folder holds the stack journal of "${oneLine(name)}" moved from ${oneLine(prepared.root)}; there is no live broker to delete from and no broker was contacted`, {
            target, remedy: dryRun
              ? `move this folder back to ${oneLine(prepared.root)}, then ${preview}`
              : displayRemedy(`${recovery}. Once the original root is restored, remove its stored streams with ${reset}.${afterAdoption}`),
          });
        }
        throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `the recorded project folder for "${oneLine(name)}" at ${oneLine(prepared.root)} is missing or inaccessible, so its stored streams could not be checked; no broker was contacted`, {
          target, remedy: `locate the project folder and restore it to ${oneLine(prepared.root)}, then run ${codeSpan(spaceDeleteCommand(name, " --dry-run"))} again`,
        });
      }
      // A stopped stack's store can be previewed or reset without starting its broker.
      let stopped: boolean;
      try { stopped = readStackJournal(prepared.root)?.journal.space === name; } catch { stopped = true; }
      throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `"${oneLine(name)}" is prepared and not running, so it has no live broker to delete from; no broker was contacted`, { target, remedy: stopped
        ? dryRun ? preview : `remove its stored streams with ${reset}, or remove only the local record with ${forget}`
        : `no stack has run for it in ${oneLine(prepared.root)}, so it has no stored streams; remove its local record with ${forget}` });
    }
    throw new CommandFailure("refused", "TARGET_NOT_FOUND", "no registered space has this exact name; no broker was contacted", { target: { space: name }, remedy: "see the registered spaces with `cotal space`" });
  }
  return entry;
}

/** A finite native observation. It does not authorize deletion or form an atomic impact plan. */
async function readSpaceDeletion(name: string, entry = resolveSpaceDeletionEntry(name)) {
  if (entry.mode === "user") throw new CommandFailure("refused", "UNSUPPORTED", "this native deletion inventory has no supported user-auth view; no open or static identity was substituted", { target: { space: name } });
  try {
    const selected = resolveNativeServiceTarget(entry.root, name, entry.server);
    if (selected.mode !== entry.mode || selected.tlsRequired !== (entry.tlsRequired === true)) throw new Error("registered target changed");
  } catch { throw new CommandFailure("refused", "CONFLICT", "the registered root, space, broker URL or TLS requirement did not resolve as one supported native deletion target; no credential was prepared", { target: { space: name } }); }

  // Open spaces share a broker account, and old non-token names can map to the same streams.
  const brokerKey = brokerAddressKey(entry.server);
  if (entry.mode === "open" && loadMeshes().some((other) => other.space !== name && token(other.space) === token(name) &&
      (other.server === entry.server || brokerKey !== undefined && brokerAddressKey(other.server) === brokerKey)))
    throw new CommandFailure("refused", "CONFLICT", "another registered name maps to the same streams on this open broker; no deletion target was inferred", { target: { space: name } });

  let credential: { creds: string; id: string; account: string } | undefined;
  let auth: SpaceAuth | undefined;
  if (entry.mode === "auth") {
    try {
      auth = validateSpaceAuth(await getSpaceAuth(workspaceSecretStore(entry.root), name), name);
      const identity = newIdentity();
      credential = { creds: await mintCreds(auth, identity, "teardown", { lifecycleUid: mintLifecycleUid(), transferStreams: [] }), id: identity.id, account: auth.account.pub };
    } catch { throw new CommandFailure("refused", "AUTH_REQUIRED", "the registered root did not supply current validated space trust; no credential or alternate root was substituted", { target: { space: name } }); }
  }
  const target = { space: name };
  let nc: NatsConnection;
  try {
    nc = await dialerFor(entry.server)({ servers: entry.server, ...standaloneConnectOpts({ ...(credential ? { creds: credential.creds } : {}), tls: entry.tlsRequired === true }), ...(credential ? { inboxPrefix: `_INBOX_${credential.id}` } : {}), timeout: 2_000, reconnect: false, maxReconnectAttempts: 0 });
  } catch {
    const broker = brokerAddressForDisplay(entry.server) ?? "an invalid broker address";
    const show = codeSpan(`cotal space show ${name.startsWith("-") ? "-- " : ""}${shellWord(name)}`);
    throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `could not connect to the registered broker at ${broker}; no alternate address or identity was tried`, { target, remedy: `inspect the registration with ${show}` });
  }

  let snapshot: { streams: DeletionStream[]; presences: PresenceImpact[]; runs: DeletionRuns; serverId: string; identity: "matched" | "explicit-open"; observedAt: string } | undefined;
  let failure: CommandFailure | undefined;
  let transferConnection: NatsConnection | undefined;
  let closed = false, transferClosed = true;
  try {
    const info = nc.info;
    if (!info || (info.auth_required !== undefined && typeof info.auth_required !== "boolean") || (info.auth_required === true) !== (entry.mode === "auth") || typeof info.server_id !== "string" || !info.server_id || /[\u0000-\u001f\u007f]/u.test(info.server_id))
      throw new CommandFailure("refused", "CONFLICT", "the connected broker did not confirm the registered mode and a usable server identity; no impact was inferred", { target });
    if (credential) {
      const identity = await observeBrokerConnectionIdentity(nc, { user: credential.id, account: credential.account });
      if (identity.state !== "matched") throw new CommandFailure("refused", identity.state === "permission-denied" ? "PERMISSION_DENIED" : identity.state === "target-mismatch" ? "CONFLICT" : "TARGET_UNAVAILABLE", "the native current-connection account and user were not confirmed; no deletion impact was accepted", { target });
    }
    const jsm = await jetstreamManager(nc);
    const transfers: string[] = [];
    for await (const stream of jsm.streams.names()) if (isOptionalSpaceDeletionStream(name, stream)) transfers.push(stream);
    if (auth) await assertPluginDeletionState(entry, name, auth, info.server_id);
    let transferManager: Awaited<ReturnType<typeof jetstreamManager>> | undefined;
    if (transfers.length && auth) {
      // The first credential can enumerate names but cannot inspect an optional store it did
      // not name at mint. Mint a second, exact-name grant; do not widen the first connection.
      const identity = newIdentity();
      const creds = await mintCreds(auth, identity, "teardown", { lifecycleUid: mintLifecycleUid(), transferStreams: transfers }).catch((error: unknown) => {
        throw pluginDeletionFailure(error, name, transfers, "mint the exact credential for") ?? error;
      });
      transferConnection = await dialerFor(entry.server)({ servers: entry.server, ...standaloneConnectOpts({ creds, tls: entry.tlsRequired === true }), inboxPrefix: `_INBOX_${identity.id}`, timeout: 2_000, reconnect: false, maxReconnectAttempts: 0 });
      if (transferConnection.info?.server_id !== info.server_id || transferConnection.info?.auth_required !== true)
        throw new CommandFailure("refused", "CONFLICT", "the exact-transfer reader did not reach the same authenticated broker; no combined impact was inferred", { target });
      const transferIdentity = await observeBrokerConnectionIdentity(transferConnection, { user: identity.id, account: auth.account.pub });
      if (transferIdentity.state !== "matched")
        throw new CommandFailure("refused", "CONFLICT", "the exact-transfer reader's native account and user were not confirmed; no combined impact was inferred", { target });
      transferManager = await jetstreamManager(transferConnection);
    }
    const streams: DeletionStream[] = [];
    for (const stream of spaceDeletionStreams(name, transfers)) {
      const kind = stream.startsWith("KV_") ? "bucket" : stream.startsWith("OBJ_") ? "object-store" : "stream";
      try {
        const observed = await (isOptionalSpaceDeletionStream(name, stream) && transferManager ? transferManager : jsm).streams.info(stream);
        streams.push({ name: stream, kind, state: "present", messages: observed.state.messages });
      } catch (error) {
        if (!isJetStreamMissing(error, JetStreamApiCodes.StreamNotFound)) {
          if (stream === displayLabelStream(name)) throw new CommandFailure("failed", "OPERATION_FAILED", `could not read display label stream ${codeSpan(stream)}; absence and impact were not inferred`, { target, cause: error });
          throw pluginDeletionFailure(error, name, [stream], "inspect") ?? error;
        }
        streams.push({ name: stream, kind, state: "absent", messages: null });
      }
    }
    const presences: PresenceImpact[] = [];
    if (streams.some((stream) => stream.name === `KV_${presenceBucket(name)}` && stream.state === "present")) {
      const kv = await new Kvm(nc).open(presenceBucket(name));
      for (const row of await liveKvEntries(kv)) {
        let peer: Presence;
        try { peer = row.json<Presence>(); }
        catch { throw new CommandFailure("refused", "SCHEMA_INVALID", "a native presence entry could not be decoded; no complete impact snapshot was returned", { target }); }
        if (peer.card?.id !== row.key || typeof peer.card.name !== "string" || typeof peer.status !== "string" || !Number.isFinite(peer.ts))
          throw new CommandFailure("refused", "SCHEMA_INVALID", "a native presence entry failed its identity or timestamp check; no complete impact snapshot was returned", { target });
        presences.push({ id: row.key, name: peer.card.name, status: peer.status, lastHeartbeat: peer.ts });
      }
    }
    const records = streams.find((stream) => stream.name === `KV_${recordsBucket(name)}`);
    const runs = records?.state === "present" ? await recordedRuns(jsm, name) : { unfinished: [], finished: 0 };
    snapshot = { streams, presences, runs, serverId: info.server_id, identity: credential ? "matched" : "explicit-open", observedAt: new Date().toISOString() };
  } catch (error) {
    failure = error instanceof CommandFailure ? error : new CommandFailure("failed", "OPERATION_FAILED", "the native stream or presence inventory did not finish; absence and impact were not inferred", { target });
  } finally {
    if (transferConnection) {
      try { await transferConnection.close(); transferClosed = transferConnection.isClosed(); } catch { transferClosed = false; }
    }
    try { await nc.close(); closed = nc.isClosed(); } catch { closed = false; }
  }
  if (failure) throw failure;
  if (!snapshot) throw new CommandFailure("failed", "OPERATION_FAILED", "the native deletion inventory produced no usable snapshot", { target });
  if (!closed || !transferClosed) throw new CommandFailure("failed", "OPERATION_FAILED", "an inspection connection did not confirm closure; no deletion was attempted", { target });
  const result = { kind: "live-space-delete-impact", dryRun: true, space: name, recordedBroker: brokerAddressForDisplay(entry.server) ?? null, recordedMode: entry.mode,
    recordedTlsRequired: entry.tlsRequired === true, ...snapshot, atomic: false, applyPermitted: false, effectAttempted: false, registrationRemoved: false, localFilesRemoved: false };
  return { result, entry, auth };
}

function previewView(data: Awaited<ReturnType<typeof readSpaceDeletion>>["result"]): Report {
  return { sections: [
    { title: "Live space impact", blocks: [{ kind: "fields", rows: [["Space", data.space], ["Recorded broker", data.recordedBroker ?? "not displayable"], ["Mode", data.recordedMode], ["TLS", data.recordedTlsRequired ? "required" : "not required"], ["Broker server ID", data.serverId], ["Identity", data.identity], ["Observed at", data.observedAt], ["Presence entries", String(data.presences.length)]] }, { kind: "lines", lines: ["Native reads were not atomic. Presence records are observations, not liveness or membership authority."] }] },
    { title: "First-party streams and buckets", blocks: [{ kind: "table", columns: [{ key: "name", label: "Name" }, { key: "kind", label: "Kind" }, { key: "state", label: "State" }, { key: "messages", label: "Messages" }], rows: data.streams.slice(0, 100).map((stream) => ({ name: stream.name, kind: stream.kind, state: stream.state, messages: stream.messages === null ? "-" : String(stream.messages) })) }, ...(data.streams.length > 100 ? [{ kind: "lines" as const, lines: [`Showing 100 of ${data.streams.length} targets; --json retains every row.`] }] : [])] },
    ...(data.runs.unfinished.length ? [{ title: "Workflow runs that have not finished", blocks: runBlocks(data.runs.unfinished, false) }] : []),
    { title: "Presence entries", blocks: [{ kind: "table", columns: [{ key: "id", label: "Principal" }, { key: "name", label: "Name" }, { key: "status", label: "Reported status" }, { key: "ts", label: "Heartbeat (epoch ms)" }], rows: data.presences.slice(0, 100).map((peer) => ({ id: peer.id, name: spacePresenceLabel(peer.name, peer.id), status: peer.status ?? "-", ts: peer.lastHeartbeat === null ? "-" : String(peer.lastHeartbeat) })) }, ...(data.presences.length > 100 ? [{ kind: "lines" as const, lines: [`Showing 100 of ${data.presences.length} entries; --json retains every row.`] }] : []), { kind: "lines", lines: ["This preview deleted nothing. A separate apply rechecks the native target and requires confirmation."] }] },
  ] };
}

type DeletionObservation = Awaited<ReturnType<typeof readSpaceDeletion>>;

export function isStreamDeletePermissionDenied(error: unknown): boolean {
  return isPublishPermissionDenied(error) || error instanceof JetStreamApiError && error.status === 403;
}

/** How far one apply got: the deletes acknowledged, the stream whose delete is in flight, and
 *  whether the post-delete check began. An interrupt reports what it shows. */
interface DeletionProgress { acknowledged: string[]; purged: string[]; alreadyAbsent: string[]; submitted: string | null; purging: boolean; postReadStarted: boolean }

/** What a `space delete` interrupted by SIGINT or SIGTERM left, from its progress so far. */
export function interruptedDeletion(space: string, progress: DeletionProgress): CommandFailure {
  const target = { space };
  const { acknowledged, purged, submitted, purging, postReadStarted } = progress;
  const changed = [...new Set([...acknowledged, ...purged])];
  if (postReadStarted && changed.length)
    return new CommandFailure("unknown", "OPERATION_UNKNOWN", `space delete was interrupted after all ${acknowledged.length} deletes were acknowledged, before its check that nothing remains`, { target, changed, remedy: `confirm that nothing remains with ${codeSpan(spaceDeleteCommand(space, " --dry-run"))}` });
  const remedy = `see what remains with ${codeSpan(spaceDeleteCommand(space, " --dry-run"))}, then run ${codeSpan(spaceDeleteCommand(space, " --yes"))} to delete the rest`;
  const count = `${acknowledged.length} ${acknowledged.length === 1 ? "delete was" : "deletes were"} acknowledged`;
  if (submitted !== null)
    return new CommandFailure("unknown", "OPERATION_UNKNOWN", `space delete was interrupted after ${count}, with the ${purging ? "purge" : "delete"} of ${submitted} unconfirmed`, { target, changed, remedy, native: { outcome: "unknown", detail: { unconfirmed: submitted, purged } } });
  if (changed.length)
    return new CommandFailure("partial", "OPERATION_PARTIAL", `space delete was interrupted after ${count} and ${purged.length} transfer-store purges were acknowledged`, { target, changed, remedy });
  return new CommandFailure("failed", "OPERATION_FAILED", "space delete was interrupted before it deleted anything; the space's streams are as they were", { target, remedy: `run ${codeSpan(spaceDeleteCommand(space, " --yes"))} again` });
}

/** Every effect is on an exact stream name admitted by the fresh native observation. */
async function applySpaceDeletion(observed: DeletionObservation, progress: DeletionProgress): Promise<{ acknowledged: string[]; alreadyAbsent: string[]; postReadRemaining: []; registrationRemoved: false; localFilesRemoved: false }> {
  const { entry, auth, result } = observed;
  const target = { space: result.space };
  let latest: ReturnType<typeof findMesh>;
  try { latest = findMesh(result.space); }
  catch { throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "the selected registration could not be reread before deletion; no request was submitted", { target }); }
  if (!latest || latest.ts !== entry.ts || latest.server !== entry.server || latest.root !== entry.root || latest.mode !== entry.mode || latest.tlsRequired !== entry.tlsRequired)
    throw new CommandFailure("refused", "CONFLICT", "the selected registration changed since the impact read; no delete request was submitted", { target });
  if (auth) {
    try {
      const current = validateSpaceAuth(await getSpaceAuth(workspaceSecretStore(entry.root), result.space), result.space);
      if (current.operator.jwt !== auth.operator.jwt || current.operator.seed !== auth.operator.seed || current.sys.pub !== auth.sys.pub || current.sys.jwt !== auth.sys.jwt || current.account.pub !== auth.account.pub || current.account.jwt !== auth.account.jwt || current.account.signingPub !== auth.account.signingPub || current.account.signingSeed !== auth.account.signingSeed) throw new Error("trust changed");
    } catch { throw new CommandFailure("refused", "CONFLICT", "the local static trust changed since the impact read; no delete request was submitted", { target }); }
  }
  const transfers = result.streams.filter((stream) => isOptionalSpaceDeletionStream(result.space, stream.name)).map((stream) => stream.name);
  let credential: { creds: string; id: string; account: string } | undefined;
  if (auth) {
    try {
      const identity = newIdentity();
      credential = { creds: await mintCreds(auth, identity, "teardown", { lifecycleUid: mintLifecycleUid(), transferStreams: transfers }), id: identity.id, account: auth.account.pub };
    } catch (error) { throw pluginDeletionFailure(error, result.space, transfers, "mint the exact credential for") ?? new CommandFailure("refused", "AUTH_REQUIRED", "the exact-scope teardown credential could not be minted; no delete request was submitted", { target }); }
  }
  let nc: NatsConnection;
  try {
    nc = await dialerFor(entry.server)({ servers: entry.server, ...standaloneConnectOpts({ ...(credential ? { creds: credential.creds } : {}), tls: entry.tlsRequired === true }), ...(credential ? { inboxPrefix: `_INBOX_${credential.id}` } : {}), timeout: 2_000, reconnect: false, maxReconnectAttempts: 0 });
  } catch { throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "the exact-scope deletion connection could not be established; no delete request was submitted", { target }); }
  const { acknowledged, purged, alreadyAbsent } = progress;
  let closed = false;
  try {
    const info = nc.info;
    if (!info || info.server_id !== result.serverId || (info.auth_required === true) !== (entry.mode === "auth"))
      throw new CommandFailure("refused", "CONFLICT", "the deletion connection reached a different broker or access mode; no delete request was submitted", { target });
    if (credential) {
      const identity = await observeBrokerConnectionIdentity(nc, { user: credential.id, account: credential.account });
      if (identity.state !== "matched") throw new CommandFailure("refused", "CONFLICT", "the deletion connection's account or user was not confirmed; no delete request was submitted", { target });
    }
    const jsm = await jetstreamManager(nc);
    const nowTransfers: string[] = [];
    for await (const stream of jsm.streams.names()) if (isOptionalSpaceDeletionStream(result.space, stream)) nowTransfers.push(stream);
    if (nowTransfers.length !== transfers.length || nowTransfers.some((stream) => !transfers.includes(stream))) {
      const label = displayLabelStream(result.space);
      const changed = [...nowTransfers.filter((stream) => !transfers.includes(stream)), ...transfers.filter((stream) => !nowTransfers.includes(stream))];
      const pluginTargets = [...nowTransfers, ...transfers].some((stream) => spacePluginStreams(result.space).includes(stream));
      if (changed.includes(label)) throw labelStreamChanged(label, nowTransfers.includes(label), target);
      throw new CommandFailure("refused", "CONFLICT", pluginTargets ? "the optional native stream target set changed; no delete request was submitted" : "the native transfer-stream target set changed; no delete request was submitted", { target });
    }
    if (auth) await assertPluginDeletionState(entry, result.space, auth, result.serverId);
    const names = spaceDeletionStreams(result.space, transfers);
    if (names.length !== result.streams.length || names.some((name, index) => name !== result.streams[index]?.name))
      throw new CommandFailure("refused", "CONFLICT", "the deletion credential and impact read name different resources; no delete request was submitted", { target });
    for (const stream of result.streams) {
      let state: "present" | "absent";
      try { await jsm.streams.info(stream.name); state = "present"; }
      catch (error) { if (!isJetStreamMissing(error, JetStreamApiCodes.StreamNotFound)) throw error; state = "absent"; }
      if (state !== stream.state && stream.name === displayLabelStream(result.space)) throw labelStreamChanged(stream.name, state === "present", target);
      if (state !== stream.state) throw new CommandFailure("refused", "CONFLICT", "a stream changed since the fresh impact read; no delete request was submitted", { target });
    }
    alreadyAbsent.push(...result.streams.filter((stream) => stream.state === "absent").map((stream) => stream.name));
    const transferTargets = result.streams.filter(stream => stream.state === "present" && isTransferStream(result.space, stream.name)).map(stream => stream.name);
    for (const stream of result.streams) {
      if (stream.state === "absent") continue;
      if (stream.name === transferTargets[0]) {
        progress.purging = true;
        await purgeTransferStreams(jsm, transferTargets, { submitted: name => { progress.submitted = name; }, acknowledged: name => { purged.push(name); } });
        progress.purging = false;
      }
      progress.submitted = stream.name;
      const reply = await jsm.streams.delete(stream.name);
      if (reply !== true) throw new Error("stream deletion was not acknowledged");
      acknowledged.push(stream.name);
      progress.submitted = null;
    }
    progress.postReadStarted = true;
    const remaining: string[] = [];
    for (const stream of result.streams) {
      try { await jsm.streams.info(stream.name); remaining.push(stream.name); }
      catch (error) { if (!isJetStreamMissing(error, JetStreamApiCodes.StreamNotFound)) throw error; }
    }
    for await (const stream of jsm.streams.names())
      if (isOptionalSpaceDeletionStream(result.space, stream) && !remaining.includes(stream) && !transfers.includes(stream)) remaining.push(stream);
    if (remaining.length) {
      const changed = [...new Set([...acknowledged, ...purged])];
      throw new CommandFailure(changed.length ? "partial" : "refused", changed.length ? "OPERATION_PARTIAL" : "CONFLICT", "native post-delete inspection still sees space resources; no additional deletion was submitted", { target, changed, native: { outcome: "unknown", detail: { acknowledged, purged, alreadyAbsent, remaining } }, remedy: "inspect these exact resources on the original broker before another deletion attempt" });
    }
  } catch (error) {
    const changed = [...new Set([...acknowledged, ...purged])];
    if (error instanceof CommandFailure && progress.submitted === null && (!changed.length || error.outcome === "partial")) throw error;
    const remaining = result.streams.map((stream) => stream.name).filter((name) => !acknowledged.includes(name) && !alreadyAbsent.includes(name));
    if (progress.purging)
      throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `The purge of transfer store ${progress.submitted} was not confirmed; no further deletion was submitted`, { target, changed, native: { outcome: "unknown", detail: { acknowledged, purged, remaining, unconfirmed: progress.submitted } } });
    if (!progress.submitted && !changed.length)
      throw new CommandFailure("refused", "TARGET_UNAVAILABLE", progress.postReadStarted ? "post-delete inspection did not finish, but no native delete was submitted" : "native deletion preflight did not finish; no delete request was submitted", { target, native: { outcome: "not-executed", detail: { remaining, postRead: progress.postReadStarted ? "unconfirmed" : "not-started" } } });
    const denied = isStreamDeletePermissionDenied(error);
    const absent = isJetStreamMissing(error, JetStreamApiCodes.StreamNotFound);
    const knownRefusal = progress.submitted !== null && (denied || absent);
    if (knownRefusal && !changed.length)
      throw new CommandFailure("refused", denied ? "PERMISSION_DENIED" : "TARGET_NOT_FOUND", "the broker refused the first exact stream delete; nothing was acknowledged or retried", { target, native: { outcome: "not-executed", detail: { acknowledged, alreadyAbsent, refused: progress.submitted, remaining } } });
    throw new CommandFailure(knownRefusal ? "partial" : "unknown", knownRefusal ? "OPERATION_PARTIAL" : "OPERATION_UNKNOWN", "space deletion stopped after a native refusal or unconfirmed reply; no delete was retried", { target, changed, native: { outcome: knownRefusal ? (purged.length ? "executed" : "not-executed") : "unknown", detail: { acknowledged, purged, alreadyAbsent, unconfirmed: knownRefusal ? null : progress.submitted, refused: knownRefusal ? progress.submitted : null, remaining, postRead: progress.postReadStarted ? "unconfirmed" : "not-started" } }, remedy: "inspect the original broker and each remaining stream before deciding whether to retry" });
  } finally {
    try { await nc.close(); closed = nc.isClosed(); } catch { closed = false; }
  }
  if (!closed) throw new CommandFailure(acknowledged.length ? "partial" : "failed", acknowledged.length ? "OPERATION_PARTIAL" : "OPERATION_FAILED", acknowledged.length ? "native stream deletes were acknowledged, but the deletion connection did not confirm closure" : "the no-delete inspection connection did not confirm closure", { target, changed: acknowledged, native: { outcome: "unknown", detail: { acknowledged, alreadyAbsent } } });
  return { acknowledged, alreadyAbsent, postReadRemaining: [], registrationRemoved: false, localFilesRemoved: false };
}

export async function spaceDelete(args: ParsedArgs): Promise<void> {
  const presentation = presentationOf(args.values);
  const [mode, name, ...extra] = args.positionals;
  if (mode !== "delete" || !name || extra.length)
    throw new CommandFailure("refused", "USAGE_INVALID", "use space delete <exact-space-name> [--dry-run] [-y|--yes]");
  if (args.values["dry-run"] === true && args.values.yes === true)
    throw new CommandFailure("refused", "USAGE_INVALID", "--yes belongs to a guarded live deletion, not to a dry-run");
  if (args.values["dry-run"] === true) {
    // The preview reads its whole scope, so it is complete; its limits are a note, not a partial read.
    const { result, entry } = await readSpaceDeletion(name, resolveSpaceDeletionEntry(name, true));
    const blocked = liveStackRefusal(entry, name, true);
    // The verdict leads the report, so a text run does not repeat it as a warning after it.
    writeResult(presentation, { command: "space delete", target: { space: name }, result: { ...result, applyBlockedBy: blocked?.detail() ?? null },
      ...(blocked && presentation === "json" ? { warnings: [{ code: blocked.code, target: blocked.target, message: `the apply would refuse: ${blocked.message}; ${blocked.remedy}` }] } : {}) },
      (data) => ({ sections: [
        verdictSection(`space delete ${oneLine(name)}`, blocked, { command: spaceDeleteCommand(name, " --yes"), description: "Delete the space's streams on its broker", recheck: "The apply reads the broker again and refuses if what this preview read has changed." }),
        ...previewView(data).sections,
        { blocks: [{ kind: "lines", lines: ["This is a non-atomic native read of first-party stream targets and presence entries, not a guarded deletion plan. A fresh exact-scope check and confirmation are still required before any apply."] }] },
      ] }));
    return;
  }
  const yes = args.values.yes === true;
  // Refuse a missing target or running local stack before any broker connection or prompt.
  const registered = resolveSpaceDeletionEntry(name);
  const blocked = liveStackRefusal(registered, name);
  if (blocked) throw blocked;
  if (!yes && (!canPrompt() || presentation === "json")) {
    const output = presentation === "rich" ? "" : ` --${presentation}`;
    throw new ConfirmationRequired("live space deletion requires a terminal to type the exact space name, or --yes with an exact positional name in a script", { target: { space: name }, remedy: `inspect ${codeSpan(spaceDeleteCommand(name, ` --dry-run${output}`))} first, then run ${codeSpan(spaceDeleteCommand(name, ` --yes${output}`))}` });
  }
  // From here an interrupt says what the deletion left, as `progress` records it.
  const progress: DeletionProgress = { acknowledged: [], purged: [], alreadyAbsent: [], submitted: null, purging: false, postReadStarted: false };
  const stopReporting = reportOnInterrupt(presentation, "space delete", () => interruptedDeletion(name, progress));
  const initial = await readSpaceDeletion(name, registered);
  if (!yes) {
    process.stderr.write(`${renderReport({ ...previewView(initial.result), space: name }, presentation === "plain" ? "plain" : "rich", process.stderr)}\n`);
    const pending = initial.result.runs.unfinished.length;
    const runs = pending ? ` Its ${pending} workflow run${pending === 1 ? " that has" : "s that have"} not finished go${pending === 1 ? "es" : ""} with it.` : "";
    const answer = await prompts.text({ message: `Permanently delete ${oneLine(name)} on ${oneLine(initial.result.recordedBroker ?? "the registered broker")}?${runs} Type the exact space name`, validate: (value) => value === name ? undefined : `Type ${oneLine(name)} to confirm, or cancel.` });
    if (prompts.isCancel(answer)) {
      stopReporting();
      writeResult(presentation, { command: "space delete", target: { space: name }, result: { kind: "live-space-delete", confirmed: false, deleted: false }, noOp: true }, () => ({ sections: [{ title: "Space kept", blocks: [{ kind: "lines", lines: ["No native delete was submitted. The registration and local files were kept."] }] }] }));
      return;
    }
  }
  const refreshed = await readSpaceDeletion(name);
  const fingerprint = (observation: DeletionObservation) => JSON.stringify({
    serverId: observation.result.serverId, broker: observation.entry.server, root: observation.entry.root,
    mode: observation.entry.mode, tlsRequired: observation.entry.tlsRequired, recordedAt: observation.entry.ts,
    operatorJwt: observation.auth?.operator.jwt, accountJwt: observation.auth?.account.jwt,
    account: observation.auth?.account.pub, signingKey: observation.auth?.account.signingPub,
    streams: observation.result.streams.map((stream) => `${stream.name}:${stream.state}`).sort(),
    presences: observation.result.presences.map((peer) => peer.id).sort(),
  });
  const label = displayLabelStream(name);
  const labelPresent = (observation: DeletionObservation) => observation.result.streams.some((stream) => stream.name === label && stream.state === "present");
  if (fingerprint(initial) !== fingerprint(refreshed) && labelPresent(initial) !== labelPresent(refreshed)) throw labelStreamChanged(label, labelPresent(refreshed), { space: name }, "inspect the new impact with space delete <name> --dry-run before confirming again");
  if (fingerprint(initial) !== fingerprint(refreshed))
    throw new CommandFailure("refused", "CONFLICT", "the native streams or presence identities changed since the reviewed impact; no delete request was submitted", { target: { space: name }, remedy: "inspect the new impact with space delete <name> --dry-run before confirming again" });
  // A typed confirmation was given for the message counts it showed, so a message stored or removed
  // while it waited refuses too.
  if (!yes) {
    const reviewed = new Map(initial.result.streams.map((stream) => [stream.name, stream.messages]));
    const changed = refreshed.result.streams.filter((stream) => reviewed.get(stream.name) !== stream.messages);
    const count = (messages: number | null | undefined) => messages === null || messages === undefined ? "an unknown number of messages" : `${messages} message${messages === 1 ? "" : "s"}`;
    if (changed.length)
      throw new CommandFailure("refused", "CONFLICT", `the message counts changed while the confirmation waited (${changed.map((stream) => `${stream.name} holds ${count(stream.messages)}, ${count(reviewed.get(stream.name))} when reviewed`).join("; ")}); no delete request was submitted`, {
        target: { space: name, changed: changed.map((stream) => ({ name: stream.name, reviewed: reviewed.get(stream.name) ?? null, messages: stream.messages })) },
        remedy: `review the new impact and confirm it with ${codeSpan(spaceDeleteCommand(name))}`,
      });
  }
  // A stack started while the impact was reviewed refuses here too.
  const started = liveStackRefusal(refreshed.entry, name);
  if (started) throw started;
  const receipt = await applySpaceDeletion(refreshed, progress);
  stopReporting();
  // The broker keeps running without the space's streams. A controller stack's next up creates them
  // again, empty, on that broker. A legacy stack gets them back only from a broker start, so its
  // route back is a whole stop and a fresh up.
  const { root, origin } = refreshed.entry;
  let controller = false;
  try { controller = origin === "up" && readStackJournal(root)?.journal.space === name; } catch { /* an unreadable journal names the legacy stop */ }
  const next = controller
    ? [{ command: "cotal up", description: `Run in ${root}: create the space's streams again, empty, on the running broker` },
      { command: "cotal down --yes", description: `Run in ${root} to stop the stack instead; ${codeSpan(spaceForgetCommand(name))} then drops the space from this machine` }]
    : origin === "up"
      ? [{ command: "cotal down", description: `Stop the stack in ${root}; the next \`cotal up\` there creates the space's streams again, empty` },
        { command: spaceForgetCommand(name), description: "After that stop, drop the space from this machine instead" }]
      : [{ command: spaceForgetCommand(name), description: "Drop this machine's registration of the deleted space" }];
  // The runs go with the records bucket that holds them.
  const removedRuns = receipt.acknowledged.includes(`KV_${recordsBucket(name)}`) ? refreshed.result.runs.unfinished : [];
  writeResult(presentation, { command: "space delete", target: { space: name, broker: refreshed.result.recordedBroker },
    result: { kind: "live-space-delete", space: name, brokerServerId: refreshed.result.serverId, open: refreshed.entry.mode === "open", ...receipt, removedRuns },
    ...(receipt.acknowledged.length === 0 ? { noOp: true } : {}) }, (data): Report => ({ sections: [{ title: data.acknowledged.length ? "Space streams deleted" : "Space streams already absent", blocks: [
      { kind: "fields", rows: [["Space", data.space], ["Broker server ID", data.brokerServerId], ["Mode", data.open ? "open: any broker client can delete" : "static auth"], ["Deletion acknowledgements", String(data.acknowledged.length)], ["Already absent", String(data.alreadyAbsent.length)], ["Post-read remaining", String(data.postReadRemaining.length)]] },
      ...(data.acknowledged.length ? [{ kind: "table" as const, columns: [{ key: "name", label: "Deleted stream or bucket" }], rows: data.acknowledged.slice(0, 100).map((name) => ({ name })) }] : []),
      ...(data.alreadyAbsent.length ? [{ kind: "table" as const, columns: [{ key: "name", label: "Already absent" }], rows: data.alreadyAbsent.slice(0, 100).map((name) => ({ name })) }] : []),
      { kind: "lines", lines: ["Native delete acknowledgements are not a guarantee that another writer has not recreated a stream. No registration, trust or local file was removed.", ...(data.acknowledged.length > 100 || data.alreadyAbsent.length > 100 ? ["Each table shows at most 100 rows; --json retains every row."] : [])] },
    ] }, ...(data.removedRuns.length ? [{ title: "Workflow runs removed", blocks: runBlocks(data.removedRuns, true) }] : []), { title: "Next", blocks: [{ kind: "commands", items: next }] }] }));
}
