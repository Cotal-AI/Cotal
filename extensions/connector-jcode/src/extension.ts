import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isAbsolute, join, resolve } from "node:path";
import { userJcodeHome } from "@1jehuang/jcode-sdk";
import { registry, writeLaunchArtifact, type Connector, type LaunchOpts, type LaunchSpec, type OnceSeat } from "@cotal-ai/core";
import { aclEnv, nameEnv, connectorLaunchOptions, controlEndpoint, eventChannel, launchArmsEvents, launchEnv, materialEnv, linkSkills, skillsEnv } from "@cotal-ai/connector-core";
import { JCODE_READINESS_TIMEOUT_MS } from "./readiness-bound.js";
import { assertJcodeNode } from "./node-floor.js";
import { discardOnceReceipt, retireOnceTree } from "./private-lifecycle.js";
import { listJcodeModels } from "./model-catalog.js";
import { jcodeSessionEnv, jcodeSessionTarget, prepareJcodeSessionState } from "./managed-session.js";
import { jcodeForkRecordPath, jcodeSeatHome, ownedJcodeFork, readJcodeForkSource, readJcodeLiveSnapshot } from "./session-fork.js";
import { captureJcodeSavedSession, listJcodeSavedSessions } from "./saved-sessions.js";

/** The Manager's store name for a source read from a running seat. */
const LIVE_STORE = /^live:[\x21-\x7e]{1,200}$/;
/** The store a saved listing names (saved-sessions.ts). */
const SAVED_STORE = /^[a-f0-9]{64}$/;
/** The opaque reference a live fork's seat records instead of the source session's id. */
const FORK_REF = /^jfr1_[A-Za-z0-9_-]{24}$/;

/** An approved export, checked before any launch work against the approved revision and the launch's
 *  session and directory: a live seat's capture, or a saved session's, read when its handle was
 *  redeemed (saved-sessions.ts). */
function approvedLiveSnapshot(opts: LaunchOpts): Buffer | undefined {
  const source = opts.resumeSource;
  if (source === undefined && opts.resumeFromHandle !== true) return undefined;
  if (process.platform !== "linux" || !source?.snapshot || opts.resumeFromHandle !== true || !opts.resume || !opts.cwd ||
      source.cwd !== opts.cwd || !isAbsolute(source.cwd) || !(LIVE_STORE.test(source.store) || SAVED_STORE.test(source.store)) ||
      !/^[a-f0-9]{64}$/.test(source.revision))
    throw new Error("jcode connector: a fork from a handle needs the approved local directory, store, revision and session");
  const bytes = Buffer.from(source.snapshot);
  if (createHash("sha256").update(bytes).digest("hex") !== source.revision)
    throw new Error("jcode connector: the approved live session does not match this launch: its digest differs");
  readJcodeLiveSnapshot(bytes, opts.resume, opts.cwd);
  return bytes;
}

const FROM_BUILD = import.meta.url.includes("/dist/");
const HOST_ENTRY = fileURLToPath(new URL(`./${FROM_BUILD ? "host.js" : "host-main.ts"}`, import.meta.url));
// Keep the seat in the process that receives signals. The tsx CLI can SIGKILL its child
// after a 30 ms signal-acknowledgement window, interrupting the host's own shutdown.
const HOST_ARGS = FROM_BUILD ? [HOST_ENTRY] : ["--import", import.meta.resolve("tsx"), HOST_ENTRY];

export { listJcodeModels } from "./model-catalog.js";

const ON_WINDOWS = "jcode connector is not supported on Windows — Jcode's released Harness API bridge is a Unix-socket surface";

/**
 * Jcode's stable Harness API is the supported integration seam: the host creates one private
 * `JcodeClient.launch()` instance and drives its one session. The managed JCODE_HOME also contains
 * a per-seat `.jcode/mcp.json`, so the harness spawns this package's stdio MCP bridge and calls the
 * shared cotal_* tool surface without inheriting Cotal's launch material.
 */
export const jcodeConnector: Connector = {
  kind: "connector",
  name: "jcode",
  staticManagerInstanceRoutes: true,
  requires: ["jcode"],
  install: {
    title: "Jcode",
    maker: "Jeremy Huang",
    installers: {
      darwin: { script: "https://jcode.sh/install", shell: "bash", binDir: "~/.local/bin" },
      linux: { script: "https://jcode.sh/install", shell: "bash", binDir: "~/.local/bin" },
    },
    update: { darwin: { kind: "installer" }, linux: { kind: "installer" } },
    // The folder around `builds` holds the person's settings and sessions. On macOS the installer also adds a helper
    // outside these two, so no removal is declared there.
    remove: { linux: { kind: "paths", paths: ["~/.local/bin/jcode", "~/.jcode/builds"] } },
  },
  unmanagedOn: { win32: "never" },
  launchUnavailable: () => process.platform === "win32" ? ON_WINDOWS : undefined,
  // Jcode may download model material, bring up its MCP bridge, then run a provider-backed
  // cotal_orientation turn before it joins. A generic 30s presence window is therefore not a
  // verdict for this connector; keep the manager's wait bounded but long enough for that required
  // bootstrap sequence (#827).
  readinessTimeoutMs: JCODE_READINESS_TIMEOUT_MS,
  // variant = Jcode's per-session reasoning effort (`set_reasoning_effort`). The accepted surface is
  // per provider/profile/model. RuntimeInfo verifies the active route before the tier is carried
  // verbatim to Jcode, which owns the capability and ladder decisions.
  supportsModelVariant: true,
  supportsToolListAnnounce: true, // MCP McpServer.registerTool; SDK fires tools/list_changed
  supportsPrompt: true, // Jcode serves a first turn from an initial message — see buildLaunch
  // `--resume` forks the named session from the operator's Jcode home into the seat's private home
  // before its instance starts (session-fork.ts). The seat owns the copy; the source is only read.
  supportsResume: true,
  ...(process.platform !== "win32" && {
    supportsSessionContinuation: true as const,
    supportsSessionReopen: true as const,
    supportsSleep: true as const,
  }),
  // A running seat exports its session to the Manager's live fork (src/fork-source.ts).
  ...(process.platform === "linux" && { supportsSnapshotFork: true as const }),
  // The operator's saved sessions, which a launch forks through the same approved path as a live
  // source (saved-sessions.ts).
  sessions: { list: listJcodeSavedSessions, capture: captureJcodeSavedSession },
  // The host wakes the session for a run turn and hands a once task over at most once. A once
  // seat's Jcode server outlives its host when the host dies without teardown, so its exit is not
  // the end of the task until retireAfterExit proves that tree gone.
  supportsTurnRelay: true,
  async retireAfterExit(seat: OnceSeat) {
    const home = jcodeSeatHome(seat.workspaceRoot, seat.space, seat.name);
    await retireOnceTree(home, seat.lifecycleUid);
    return { discard: async () => discardOnceReceipt(home, seat.lifecycleUid) };
  },
  eventChannel,
  listModels: listJcodeModels,
  launchHint: "starting Jcode and joining the mesh (first boot can take several minutes)",

  supportsLaunchValidation: true,
  buildLaunch(opts: LaunchOpts): LaunchSpec {
    if (process.platform === "win32") throw new Error(ON_WINDOWS);
    const target = jcodeSessionTarget(opts);
    // The host runs under process.execPath and imports node:sqlite.
    assertJcodeNode();
    // Read the source here so a missing or unreadable transcript refuses before the seat launches. A
    // seat that already owns its fork continues it without the source, which may since have gone.
    const live = approvedLiveSnapshot(opts);
    const resumeHome = opts.resume && !live ? userJcodeHome() : undefined;
    const workspaceRoot = resolve(opts.workspaceRoot?.trim() ?? process.cwd());
    const seatHome = jcodeSeatHome(workspaceRoot, opts.space.trim(), opts.name.trim());
    if (opts.resume && !live && FORK_REF.test(opts.resume) && !ownedJcodeFork(seatHome, opts.resume))
      throw new Error("jcode connector: the seat's live fork is missing from its home; launch a fresh fork");
    if (opts.resume && !live && !ownedJcodeFork(seatHome, opts.resume))
      readJcodeForkSource(resumeHome!, opts.resume);
    // The seat records this reference, so the source session's id stays out of the Manager's record.
    const reference = live ? `jfr1_${randomBytes(18).toString("base64url")}` : undefined;
    if (opts.mcpServers && Object.keys(opts.mcpServers).length > 0)
      throw new Error("jcode connector: tool-sharing (connectors.jcode.mcpServers) is not implemented — the connector owns the private MCP configuration that carries cotal_*");
    if (opts.askPermissions)
      throw new Error("jcode connector: askPermissions is not supported — Jcode interactive sessions have no tool approval gate");
    if (opts.modes && Object.keys(opts.modes).length > 0)
      throw new Error("jcode connector: modes are not supported — Jcode interactive sessions have no permission or agent mode");
    if (opts.fixedOptions && Object.keys(opts.fixedOptions).length > 0)
      throw new Error("jcode connector: fixedOptions are not supported — Jcode interactive sessions expose no session options");

    // The launch's artifact list (core launch-artifacts): the launcher removes every entry once the
    // child has exited.
    const artifacts: string[] = [];
    const env: Record<string, string> = {
      ...launchEnv({ envAllow: opts.envAllow }),
      ...aclEnv(opts),
      ...jcodeSessionEnv(target),
      COTAL_SPACE: opts.space,
      ...nameEnv(opts), ...skillsEnv(opts.skills),
      COTAL_JCODE_HOME: workspaceRoot,
    };
    if (opts.resolvedBinaries?.jcode) env.COTAL_JCODE_BIN = opts.resolvedBinaries.jcode;
    // The host forks from the same home this launch validated, not from whatever its own env resolves.
    if (reference) {
      env.COTAL_JCODE_RESUME = reference;
      env.COTAL_JCODE_RESUME_SESSION = opts.resume!;
    } else if (opts.resume) {
      env.COTAL_JCODE_RESUME = opts.resume;
      env.COTAL_JCODE_RESUME_HOME = resumeHome!;
    }
    if (opts.role !== undefined) env.COTAL_ROLE = opts.role;
    if (opts.id) env.COTAL_ID = opts.id;
    if (opts.lifecycleUid) env.COTAL_LIFECYCLE_UID = opts.lifecycleUid;
    if (opts.managerInstanceId) env.COTAL_MANAGER_INSTANCE = opts.managerInstanceId;
    // A once seat records every native launch under its uid, so its tree can be proved gone after
    // its host exits.
    if (opts.once) {
      if (!opts.lifecycleUid) throw new Error("jcode connector: a once seat needs its lifecycle uid to record what it launches");
      env.COTAL_JCODE_ONCE = "1";
    }
    if (opts.backfillFloor !== undefined) env.COTAL_BACKFILL_FLOOR = String(opts.backfillFloor);
    if (opts.acceptedToken) env.COTAL_ACCEPTED_TOKEN = opts.acceptedToken;
    // Like Codex, the TUI decision belongs to the process that builds this launch. A foreground
    // spawn reads the operator shell; a detached spawn is built in the manager and reads its env.
    // Copied by name because launchEnv does not inherit ambient COTAL_* (this name is per-launch).
    const tui = process.env.COTAL_JCODE_TUI?.trim();
    if (tui) env.COTAL_JCODE_TUI = tui;

    // The AG-UI event plane. Supporting connectors arm by default; `events: false` is the explicit
    // opt-out. `COTAL_EVENTS` arms the emitter, while the eventChannel declaration
    // above is what lets the CLI or manager grant the matching subject. A grant alone is not a
    // request to publish. The workspace root rides with the arm because the durable cursor and WAL
    // must live somewhere a restarted host can find again.
    if (launchArmsEvents(opts)) {
      if (!opts.workspaceRoot)
        throw new Error("jcode connector: events require a workspace root for durable AG-UI state");
      env.COTAL_EVENTS = "1";
    }
    // The workspace root rides with or without events (attachments are saved there); only COTAL_EVENTS arms.
    if (opts.workspaceRoot) env.COTAL_WORKSPACE_ROOT = opts.workspaceRoot;
    // The folder this seat was started in: the send tool also takes files from there.
    if (opts.cwd) env.COTAL_SEAT_CWD = opts.cwd;

    if (opts.prompt !== undefined && !target) {
      const prompt = opts.prompt.trim();
      if (!prompt)
        throw new Error("jcode connector: an initial prompt was given but it is empty — there is no first turn to submit");
      env.COTAL_JCODE_PROMPT = prompt;
    }

    if (opts.configPath) env.COTAL_AGENT_FILE = resolve(opts.configPath);
    if (opts.model) env.COTAL_MODEL = opts.model;
    if (opts.variant) env.COTAL_VARIANT = opts.variant;

    // The Harness API exposes model selection, but no stable generic equivalent to arbitrary
    // CLI/config overrides. Do not accept `--opt` merely because Jcode's TUI has flags: an option
    // this host cannot render would otherwise look honored while being dropped.
    const launchOptions = connectorLaunchOptions("jcode", opts.launchOptions);
    if (launchOptions.length)
      throw new Error(
        `jcode connector: launch options are not supported by the Harness API host (first option: ${launchOptions[0][0]})`,
      );

    // Jcode reads its skills from `<JCODE_HOME>/skills` and takes no flag or config key for another
    // folder. This seat's JCODE_HOME is the private home this connector derives (`jcodeSeatHome`,
    // under the workspace's own `.cotal/jcode`), never the person's own, so the chosen
    // skills are links there to Cotal's stored copies. The home is keyed by space and seat name
    // and outlives one launch, so every launch with a skill list goes through the call: it takes away the links an
    // earlier launch left for skills this agent does not have, and anything else already at one
    // of those names refuses the launch instead of being followed or replaced.
    if (opts.validateOnly) return { command: "", args: [] };
    if (opts.skills) linkSkills("jcode", join(seatHome, "skills"), opts.skills.view);
    const sessionStatePath = prepareJcodeSessionState(env, seatHome, opts.lifecycleUid?.trim(), opts.once);
    // Creds, broker URL and the control token ride a 0600 file written after every refusal above.
    // Its directory is a launch artifact the launcher removes once the child has exited. The control
    // endpoint is minted here too, after every refusal, because minting makes its socket directory.
    const control = controlEndpoint(opts.space, opts.name, artifacts);
    env.COTAL_CONTROL_SOCKET = control.path;
    Object.assign(env, materialEnv({ creds: opts.creds, servers: opts.servers, control, eventsRequired: opts.eventsRequired, eventPayloads: opts.eventPayloads, userAuth: opts.userAuth }, artifacts));
    // A live export is too large for the environment, so it rides a private file removed with the
    // launch's other artifacts.
    if (live) env.COTAL_JCODE_RESUME_SNAPSHOT = writeLaunchArtifact(artifacts, "cotal-jcode-fork-", "source.json", live.toString("utf8"));

    // The fork's provenance is the seat's own record of it, written when the host forks.
    return {
      command: process.execPath,
      args: HOST_ARGS,
      env,
      control,
      ...(sessionStatePath ? { sessionStatePath } : {}),
      ...(opts.resume ? { resumeRecordPath: jcodeForkRecordPath(seatHome) } : {}),
      ...(reference ? { resumeRecordSource: reference } : {}),
      ...(artifacts.length > 0 ? { artifacts } : {}),
    };
  },
};

registry.register(jcodeConnector);
