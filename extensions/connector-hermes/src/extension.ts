import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  discardLaunchArtifacts,
  LOCAL_FORK_SNAPSHOT_MAX_BYTES,
  registry,
  writeLaunchArtifact,
  type Connector,
  type ControlEndpoint,
  type LaunchOpts,
  type LaunchSpec,
} from "@cotal-ai/core";
import { aclEnv, nameEnv, controlEndpoint, eventChannel, launchArmsEvents, launchEnv, materialEnv, refuseSkills, launchSkillLinks, seatGuidance, skillsEnv, SKILLS_DIR_ENV } from "@cotal-ai/connector-core";
import { findWindowsUv } from "./binary.js";
import { HERMES_PROVIDER_KEYS, listHermesModels } from "./models.js";
import { hermesSourceHome, listHermesSavedSessions } from "./saved-sessions.js";
import { HERMES_FORK_RECORD, hermesSeatHome, isHermesForkRef } from "./seat-home.js";
import { profileLaunch, supportsHermesProfile } from "./profile-session.js";

// Part of the package's public exports, through index.ts.
export { HERMES_PROVIDER_KEYS };

/** The launcher owns the mesh endpoint and supervises the Hermes gateway as a child — see launch.ts.
 *  From the BUILD, `launch.js` is a self-contained ESM bundle (core + connector-core inlined): run it with
 *  this same node, so an installed plugin needs no `tsx` on disk. Windows also uses the built
 *  launcher in a checkout so the CLI can preload host services in that same Node process. */
const FROM_BUILD = import.meta.url.includes("/dist/");
const LAUNCH_ENTRY = fileURLToPath(new URL(FROM_BUILD ? "./launch.js" : process.platform === "win32" ? "../dist/launch.js" : "./launch.ts", import.meta.url));
const LAUNCH_COMMAND = FROM_BUILD || process.platform === "win32"
  ? process.execPath
  : fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));

/** A Hermes session id as its own store mints them (`20261003_010101_ab12cd`), with room for older
 *  shapes. It reaches a SQL parameter only, but a path or a flag is never a session. */
const HERMES_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const SOURCE_DIGEST = /^[a-f0-9]{64}$/;
/** The Manager's store name for a source read from a running seat. */
const LIVE_STORE = /^live:[\x21-\x7e]{1,200}$/;
/** The format of a running seat's export (plugin/cotal/native.py fork_source). */
const LIVE_FORMAT = "cotal-hermes-live-session/1";

function checkResumeSource(opts: LaunchOpts): void {
  const source = opts.resumeSource;
  if (source === undefined && opts.resumeFromHandle !== true) return;
  if (process.platform !== "linux" || !source || !opts.resume || opts.resumeFromHandle !== true ||
      source.cwd !== opts.cwd || !isAbsolute(source.cwd) || !(source.snapshot ? LIVE_STORE : SOURCE_DIGEST).test(source.store) || !SOURCE_DIGEST.test(source.revision))
    throw new Error("a Hermes saved-session fork needs the approved local directory, store and revision");
}

/** A running seat's export, as the Manager captured it from that seat at the approved revision,
 *  checked against this launch: its digest, its format, its directory and its session. */
export function approvedHermesSnapshot(snapshot: Uint8Array, revision: string, cwd: string, session: string): string {
  const bytes = Buffer.from(snapshot);
  const text = bytes.toString("utf8");
  let exported: Record<string, unknown> | undefined;
  try { exported = JSON.parse(text) as Record<string, unknown>; } catch { exported = undefined; }
  if (!bytes.length || bytes.length > LOCAL_FORK_SNAPSHOT_MAX_BYTES || createHash("sha256").update(bytes).digest("hex") !== revision ||
      !Buffer.from(text, "utf8").equals(bytes) || exported?.format !== LIVE_FORMAT || exported.cwd !== cwd || exported.session !== session ||
      !Array.isArray(exported.messages) || exported.messages.length === 0)
    throw new Error("the approved live Hermes session does not match this launch");
  return text;
}

export function hermesLaunchUnavailable(opts: Pick<LaunchOpts, "cwd" | "resume"> = {}): string | undefined {
  if (process.platform !== "win32") return undefined;
  const mode = opts.cwd !== undefined ? "detached or manager-attached launches" : opts.resume !== undefined ? "session resume" : process.env.COTAL_HERMES_ADOPT_HOME?.trim() ? "adopted profiles" : undefined;
  if (mode) return `Hermes on Windows does not support ${mode}. Use a foreground launch with a managed profile. Leave COTAL_HERMES_ADOPT_HOME unset and run \`cotal spawn --foreground --harness hermes --model <model>\`.`;
  if (process.arch !== "x64" && process.arch !== "arm64") return "Hermes on Windows needs a 64-bit Node.js installation.";
  if (!findWindowsUv()) return "Hermes on Windows needs uv.exe on PATH. Install uv before launching Hermes.";
  return undefined;
}

/**
 * The Hermes (Nous Research) connector. Unlike Claude Code / Codex — where the harness *is* the
 * process and an MCP server rides inside it — Hermes runs as a long-lived **gateway daemon** that
 * spins up a fresh `AIAgent` per inbound message. So the mesh endpoint can't live inside a
 * per-turn MCP server; it must outlive every turn. The connector's command is therefore a small
 * **launcher/supervisor** (`launch.ts`) that owns the {@link MeshAgent} for the gateway's whole
 * life, bridges to an in-gateway Python plugin (platform adapter + hooks + tools) over two local
 * sockets, and spawns `hermes gateway run` as its child. Self-registers on import; the manager
 * resolves it by agent type "hermes".
 */
export const hermesConnector: Connector = {
  kind: "connector",
  name: "hermes",
  staticManagerInstanceRoutes: true,
  setup: { kind: "connector-setup", name: "hermes" },
  supportsFreshStart: true,
  supportsResume: true,
  get supportsSessionContinuation() { return supportsHermesProfile(); },
  get supportsSessionReopen() { return supportsHermesProfile(); },
  get supportsSleep() { return supportsHermesProfile(); },
  sessions: { list: listHermesSavedSessions },
  // A running seat exports its operator session to the Manager's live fork (src/fork-source.ts).
  ...(process.platform === "linux" && { supportsSnapshotFork: true as const }),
  supportsPrompt: true,
  // `uv` is the external harness. It provisions the project-pinned `hermes` command below, so a
  // separately installed `hermes` on PATH is neither required nor sufficient to launch this seat.
  requires: ["uv"],
  unmanagedOn: { win32: "terminal" },
  launchUnavailable: hermesLaunchUnavailable,
  // Installing Hermes for Cotal means installing uv, which provisions the pinned Hermes at launch.
  install: {
    title: "Hermes",
    maker: "Nous Research",
    installers: {
      darwin: { script: "https://astral.sh/uv/install.sh", shell: "sh", binDir: "~/.local/bin" },
      linux: { script: "https://astral.sh/uv/install.sh", shell: "sh", binDir: "~/.local/bin" },
      win32: { script: "https://astral.sh/uv/install.ps1", binDir: "%USERPROFILE%\\.local\\bin" },
    },
  },
  supportsLaunchValidation: true,
  // The AG-UI event plane, published from the plugin's turn journal (plugin/cotal/journal.py).
  eventChannel,
  // The journal records the reasoning text a provider returns; a launch asks for it on the plane.
  supportsReasoningEvents: true,
  // A launch with askPermissions keeps Hermes's command approvals on and serves each on the agent's
  // prompt desk (src/approvals.ts).
  supportsAskPermissions: true,
  prompts: true,
  // The models of the provider a launch's environment picks (src/models.ts).
  listModels: listHermesModels,
  // variant = the reasoning effort the managed profile sets (agent.reasoning_effort). The launcher
  // checks it against the efforts the installed Hermes takes (launchEffort in src/launch.ts).
  supportsModelVariant: true,
  buildLaunch(opts: LaunchOpts): LaunchSpec {
    const profile = profileLaunch(opts);
    const unavailable = hermesLaunchUnavailable(opts);
    if (unavailable) throw new Error(unavailable);
    checkResumeSource(opts);
    const liveSource = opts.resumeSource?.snapshot
      ? approvedHermesSnapshot(opts.resumeSource.snapshot, opts.resumeSource.revision, opts.cwd!, opts.resume!)
      : undefined;
    const retainedFork = isHermesForkRef(opts.resume);
    if (retainedFork && (process.platform !== "linux" || !opts.cwd || !isAbsolute(opts.cwd) || opts.resumeSource))
      throw new Error("a retained Hermes fork needs its original local launch directory");
    // Resume forks: the launcher copies the named session out of the operator's Hermes profile into
    // the seat's own before the seat joins the mesh, and refuses there, by name, a session it cannot
    // find (see plugin/cotal/resume.py). The adopted profile already holds the session, so it is
    // refused rather than forked into the operator's own state.db.
    if (opts.resume !== undefined) {
      if (!HERMES_SESSION_ID.test(opts.resume))
        throw new Error(`cannot resume Hermes session ${JSON.stringify(opts.resume)}: not a Hermes session id`);
      if (process.env.COTAL_HERMES_ADOPT_HOME?.trim())
        throw new Error("the Hermes connector cannot resume into COTAL_HERMES_ADOPT_HOME: that profile already holds the session, so continue it there with Hermes' own /resume");
    }
    if (opts.variant && process.env.COTAL_HERMES_ADOPT_HOME?.trim())
      throw new Error("the Hermes connector cannot apply a variant to COTAL_HERMES_ADOPT_HOME: that profile's own config.yaml sets the reasoning effort, and this mode does not edit it");
    // A managed profile is regenerated from scratch each launch, which is where the chosen skills'
    // folders are declared. An adopted profile is the person's own and this mode does not edit its
    // config.yaml, so a launch that chooses skills there is refused rather than started without them.
    if (opts.skills?.view.skills.length && process.env.COTAL_HERMES_ADOPT_HOME?.trim())
      refuseSkills("hermes", opts.skills.view, "COTAL_HERMES_ADOPT_HOME runs your own profile, whose config.yaml declares its skill folders and which this mode does not edit; drop COTAL_HERMES_ADOPT_HOME to run a managed profile, or take the skills off the persona");
    if (process.env.COTAL_HERMES_ADOPT_HOME?.trim() && (opts.skills?.guided || (opts.skills?.dir !== undefined && seatGuidance({ [SKILLS_DIR_ENV]: opts.skills.dir }))))
      throw new Error("the Hermes connector cannot give the agent its Operating Model or limits: COTAL_HERMES_ADOPT_HOME runs your own profile, whose SOUL.md this mode does not edit; drop COTAL_HERMES_ADOPT_HOME to run a managed profile, or take them off the agent");
    // The initial prompt becomes the gateway's first turn (see submitTurn in bridge.ts). An empty one
    // would start no turn while the operator waits on it.
    const prompt = opts.prompt?.trim();
    if (opts.prompt !== undefined && !prompt)
      throw new Error("the Hermes connector was given an empty initial prompt (prompt): there is no first turn to submit");
    // The Hermes launcher reads a FIXED set of env vars, so it has no generic launch-option surface —
    // rendering arbitrary options to env would silently drop them. Fail loud rather than pretend.
    if (opts.launchOptions && Object.keys(opts.launchOptions).length)
      throw new Error("the Hermes connector does not support launch options (--opt / launchOptions)");
    // Hermes supports the named provider keys below. Other ambient authority stays outside the child
    // unless the operator deliberately declares it in spawn.env.
    const env: Record<string, string> = {
      ...launchEnv({ providerKeys: HERMES_PROVIDER_KEYS, envAllow: opts.envAllow }),
      ...aclEnv(opts),
      COTAL_SPACE: opts.space,
      ...nameEnv(opts), ...skillsEnv(opts.skills),
      ...profile?.env,
    };
    if (prompt && opts.continueSession === undefined && opts.reopenSession === undefined) env.COTAL_HERMES_PROMPT = prompt;
    const uv = process.platform === "win32" ? findWindowsUv() : opts.resolvedBinaries?.uv;
    if (uv) env.COTAL_HERMES_UV_BIN = uv;
    // Adopt-home is a machine-wide operator decision ("put MY Hermes on the mesh"), not a
    // per-session value the manager assigns, so it crosses from this process like the other
    // operator knobs. launchEnv resets every other COTAL_* name precisely because those ARE
    // per-session; this one has no per-spawn meaning and would otherwise be unreachable, since a
    // seat cannot opt in to its own profile.
    const adoptHome = process.env.COTAL_HERMES_ADOPT_HOME?.trim();
    // The operator's profile keeps its own approval settings, which may be off, and a launch does
    // not edit them, so it could not promise to ask.
    if (adoptHome && opts.askPermissions)
      throw new Error("COTAL_HERMES_ADOPT_HOME runs the operator's own profile with its own approval settings, which this launch does not change, so askPermissions needs a managed profile");
    // Armed by default, `events: false` opts out. The event plane's write-ahead log lives under the
    // workspace root.
    if (launchArmsEvents(opts)) {
      if (!opts.workspaceRoot) throw new Error("the Hermes connector needs a workspace root for its event plane's state");
      env.COTAL_EVENTS = "1";
    }
    // The workspace root rides with or without events (attachments are saved there); only COTAL_EVENTS arms.
    if (opts.workspaceRoot) env.COTAL_WORKSPACE_ROOT = opts.workspaceRoot;
    // The folder this seat was started in: the send tool also takes files from there.
    if (opts.cwd) env.COTAL_SEAT_CWD = opts.cwd;
    // The folder of chosen skills the managed profile declares. Its config.yaml is regenerated by the
    // launcher, in the seat's process, which finds the folder through the env.
    if (!adoptHome) launchSkillLinks("hermes", opts.skills);
    if (opts.validateOnly) {
      if (!adoptHome && !opts.model)
        throw new Error("A managed Hermes profile needs a model. Set one with --model or the agent file's model: field" +
          (process.platform === "win32" ? "." : ", or use your own profile with COTAL_HERMES_ADOPT_HOME=$HOME/.hermes."));
      return { command: "", args: [] };
    }
    if (adoptHome) env.COTAL_HERMES_ADOPT_HOME = adoptHome;
    // The fork's provenance is the seat's own record of it, which the launcher writes into the seat's
    // profile when it forks. The launcher refuses a profile that is not where this names it.
    const resumeRecordPath = opts.resume !== undefined ? join((profile ?? hermesSeatHome(opts.space, opts.name)).home, HERMES_FORK_RECORD) : undefined;
    const resumeRecordSource = opts.resumeSource ? `hfr1_${randomBytes(18).toString("base64url")}` : undefined;
    if (opts.resume !== undefined) {
      env.COTAL_HERMES_RESUME = opts.resume;
      if (!retainedFork && liveSource === undefined) env.COTAL_HERMES_RESUME_HOME = hermesSourceHome();
      env.COTAL_HERMES_RESUME_RECORD = resumeRecordPath!;
    }
    if (opts.role !== undefined) env.COTAL_ROLE = opts.role;
    if (opts.id) env.COTAL_ID = opts.id;
    if (opts.lifecycleUid) env.COTAL_LIFECYCLE_UID = opts.lifecycleUid;
    if (opts.managerInstanceId) env.COTAL_MANAGER_INSTANCE = opts.managerInstanceId;
    if (opts.backfillFloor !== undefined) env.COTAL_BACKFILL_FLOOR = String(opts.backfillFloor);
    if (opts.acceptedToken) env.COTAL_ACCEPTED_TOKEN = opts.acceptedToken;
    // An agent file carries identity + persona; the launcher applies the persona as
    // Hermes' SOUL.md (system prompt) at gateway startup, the one place it can be set.
    if (opts.configPath) env.COTAL_AGENT_FILE = opts.configPath;
    // The launcher reads HERMES_MODEL as the gateway model, so it carries the resolved model only: a
    // value spawn.env forwarded would run the gateway on a model the session's COTAL_MODEL does not name.
    delete env.HERMES_MODEL;
    if (opts.model) {
      env.HERMES_MODEL = opts.model;
      env.COTAL_MODEL = opts.model;
    }
    // The launcher writes it as the managed profile's reasoning effort.
    if (opts.variant) env.COTAL_VARIANT = opts.variant;
    const artifacts: string[] = [];
    let control: ControlEndpoint;
    try {
      // The exit watcher owns the socket directory and the single carrier even on a forced stop.
      control = controlEndpoint(opts.space, opts.name, artifacts);
      env.COTAL_CONTROL_SOCKET = control.path;
      Object.assign(env, materialEnv({ creds: opts.creds, servers: opts.servers, control, eventsRequired: opts.eventsRequired, eventPayloads: opts.eventPayloads, askPermissions: opts.askPermissions, reasoningEvents: opts.reasoningEvents, userAuth: opts.userAuth }, artifacts));
      // The approval crosses as coordinates. A live export is too large for the environment, so it
      // rides a private file removed with the launch's other artifacts.
      if (opts.resumeSource) {
        const { cwd, store, revision } = opts.resumeSource;
        env.COTAL_HERMES_RESUME_SOURCE = JSON.stringify({
          cwd, store, revision, reference: resumeRecordSource,
          ...(liveSource !== undefined && { snapshot: writeLaunchArtifact(artifacts, "cotal-hermes-fork-", "source.json", liveSource) }),
        });
      }
      const seat = hermesSeatHome(opts.space, opts.name);
      if (!profile && !adoptHome && !opts.resume) {
        const root = mkdtempSync(join(tmpdir(), "cotal-hermes-"));
        artifacts.push(root);
        env.COTAL_HERMES_SEAT_HOME = join(root, "profiles", basename(seat.home));
      }
    } catch (error) {
      discardLaunchArtifacts(artifacts);
      throw error;
    }
    return {
      command: LAUNCH_COMMAND,
      args: [LAUNCH_ENTRY],
      env,
      // The Manager reads a live fork source through it (src/fork-source.ts).
      control,
      ...(profile && { sessionStatePath: profile.sessionStatePath }),
      ...(resumeRecordPath ? { resumeRecordPath } : {}),
      ...(resumeRecordSource ? { resumeRecordSource } : {}),
      ...(artifacts.length > 0 ? { artifacts } : {}),
    };
  },
};

registry.register(hermesConnector);
