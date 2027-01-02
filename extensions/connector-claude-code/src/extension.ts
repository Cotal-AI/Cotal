import { resolve } from "node:path";
import { skillPluginArgs } from "./skill-plugins.js";
import { ownRecordArgs } from "./own-records.js";
import { seatMcpLaunch } from "./seat-mcp-launch.js";
import { fileURLToPath } from "node:url";
import { discardLaunchArtifacts, loadAgentFile, registry, writeLaunchArtifact, type AgentDef, type Connector, type CommandListOpts, type LaunchOpts, type LaunchSpec, type McpServerSpec } from "@cotal-ai/core";
import { aclEnv, claudeLaunchInstructions, nameEnv, connectorLaunchOptions, controlEndpoint, eventChannel, firstCommandEnv, launchArmsEvents, launchEnv, materialEnv, mcpServerEnvKeys, seatGuidance, skillsEnv } from "@cotal-ai/connector-core";
import { carriedForkRecord, claudeResumeTranscript, placeCarried, refuseCarriedLaunch } from "./carried.js";
import { CLAUDE_READY_TEXTS, CLAUDE_STARTUP_BLOCKERS, CLAUDE_WORKSPACE_TRUST_REPLIES } from "./trust.js";
import { assertChannelServerDeclared, claudeUserMcpEnvKeys } from "./user-mcp.js";
import { HOST_EXE_ENV, resolveHostExe } from "./once-exit.js";
import { HOOK_CONTEXT_CHARS } from "./hooks.js";
import { launchFieldArgs } from "./launch-fields.js";
import { CLAUDE_EFFORT_LEVELS, listClaudeModels, resolveClaudeModel } from "./models.js";
import { imageFolder } from "./turn-images.js";
import { COTAL_TOOL, UNASKED_TOOLS } from "./unasked-tools.js";
import { CLAUDE_PROVIDER_KEYS } from "./provider-keys.js";
import { claudeNamingLaunchEnv } from "./naming.js";
import { claudeCommandCatalog } from "./command-catalog.js";
import { assertClaudeSavedSessionFork, captureClaudeSavedSessionFork, isReceivedClaudeSession } from "./saved-session-fork.js";
import { reopenClaudePickerFork, retainClaudeLocalForkInChild, retainClaudePickerFork } from "./retained-picker-fork.js";
import { exportClaudeSession, readReceivedClaudeSession } from "./session-transfer.js";
import { assertForkPackage } from "./session-package.js";
import { readClaudeSavedSessionProfile, stoppedClaudeRevision } from "./saved-session-profile.js";
import { hasClaudeProjectOverride } from "./saved-session-record.js";
import { buildStructuredLaunch, claudeNeedsFullAccess, claudeSeatMode, claudeSeatModes, firstRunStructured, PERMISSION_MODE_ID } from "./structured-launch.js";
import { applyPin } from "./session-state.js";
import { launchedMode, withKeptPermission } from "./kept-permission.js";
import { managedReopenArgs, reopenArgs } from "./session-reopen.js";

export { CLAUDE_PROVIDER_KEYS };

/** Name the cotal MCP server is registered under via --mcp-config (see buildLaunch). */
const MCP_SERVER_NAME = "cotal";

/** Channel ref for `--dangerously-load-development-channels`, which turns on the cotal MCP server's
 *  `claude/channel` capability so an idle session wakes the instant a peer message arrives. The ref
 *  is the server tagged `server:<name>` (the CLI rejects a plugin ref or a bare name here), and
 *  Claude Code accepts it only when a server of that name is declared in its own configuration,
 *  the user config or the project's `.mcp.json`; the `--mcp-config` entry alone does not count
 *  (measured on 2.1.295). `cotal setup` registers that entry at user scope, a carried home gets
 *  its own, and a managed launch without one is refused (see assertChannelServerDeclared) rather
 *  than started as a seat that never wakes. The plugin stays installed for its hooks, which do
 *  message delivery independent of this wake nudge. */
const CHANNEL_REF = `server:${MCP_SERVER_NAME}`;

/** Package root (parent of dist/), which doubles as the installable plugin dir: it carries
 *  .claude-plugin/, .mcp.json, hooks/ and the dist/*.cjs bundles. */
const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
/** The explicit mesh server remains available when a launch restricts native MCP discovery. It
 *  names the seat entry, which enables Node's compile cache and then loads `dist/mcp.cjs`. */
const SEAT_ENTRY = resolve(PLUGIN_ROOT, "dist", "seat.cjs");
const STRUCTURED_ENTRY = resolve(PLUGIN_ROOT, "dist", "structured-host.cjs");
const SAVED_SESSION_READER = resolve(PLUGIN_ROOT, "dist", "saved-session-reader.mjs");
const ISOLATED_SESSION_HELPER = resolve(PLUGIN_ROOT, "dist", "structured-session-reader.mjs");
/** Preserve the operator's documented native MCP switches without choosing new values. */
const CLAUDE_MCP_KEYS = ["ENABLE_CLAUDEAI_MCP_SERVERS", "ENABLE_TOOL_SEARCH", "MCP_TIMEOUT", "MCP_CONNECTION_NONBLOCKING"] as const;

/**
 * Refuse a model this connector cannot serve, at LAUNCH, the way an unsupported `variant` is
 * refused below.
 *
 * THE INCIDENT, because the cost was not the crash it did not cause. `model:` on an agent file is
 * honoured by the opencode connector and was a dead letter here: this connector pushed whatever it
 * was given straight through to `claude`. Two review seats were spawned as
 * `claude --model xai/grok-4.6`, which `claude` cannot serve. They did not fail closed - they came
 * up on a Claude model, reported for hours under a grok label, and their operator's written claim
 * of two-vendor corroboration was false in a way nothing observable to them could reveal. The
 * seats were in fact the same family as the agent grading their output.
 *
 * SO THE FAILURE MODE THIS CLOSES IS NOT "wrong model", IT IS "wrong model, silently, with a
 * confident label attached". A launch that refuses costs one spawn. A launch that mislabels costs
 * every conclusion drawn from that seat, retroactively, and there is no artifact in the session to
 * catch it with - the environment variable says grok, and only the process's own argv disagrees.
 *
 * The discriminator is the provider-prefixed `provider/model` form that other runtimes use, since
 * an allow-list of Claude model names would need editing every time one ships and would fail
 * closed on a model that works. `arn:` is exempt: a Bedrock inference-profile ARN legitimately
 * carries a slash and `claude` does serve it.
 */
function assertServableModel(model: string): void {
  if (!model.includes("/") || model.startsWith("arn:")) return;
  throw new Error(
    `claude connector: cannot serve model ${JSON.stringify(model)} - a "provider/model" specifier ` +
      `belongs to another runtime (use the opencode connector for it). Refusing at launch: passing ` +
      `it through starts a session on a DIFFERENT model than the one named, and everything that ` +
      `session produces would carry the wrong attribution.`,
  );
}

/** The `--model` and `--effort` flags of the launch, and the env that labels the seat with its model
 *  and variant. A native `--opt model=` is the one model argument and the seat's model label. An
 *  explicit `--opt effort=` wins, as a permission option does, and the seat is then not labelled with
 *  a variant it does not run. */
function modelFlags(opts: LaunchOpts, passthrough: readonly (readonly [string, string])[]): { args: string[]; env: Record<string, string> } {
  const args: string[] = [];
  const env: Record<string, string> = {};
  const native = passthrough.find(([k]) => k === "model")?.[1];
  if (native) assertServableModel(native);
  if (opts.model && !native) args.push("--model", opts.model);
  const model = native || opts.model;
  if (model) env.COTAL_MODEL = model;
  if (opts.variant !== undefined && !passthrough.some(([k]) => k === "effort")) {
    args.push("--effort", opts.variant);
    env.COTAL_VARIANT = opts.variant;
  }
  return { args, env };
}

// Default (no shared servers): pass the config inline, unchanged. With shared servers, write it
// to a file instead and pass the path. Either way the secret stays a `${VAR}` reference (Claude
// expands it from the child env at launch — see the mcpKeys forwarding above), never the resolved
// value, so nothing secret reaches disk or argv. We prefer the file when sharing because env
// expansion is only *documented* for --mcp-config files (inline expansion does work today, but
// isn't contracted), and a file keeps a potentially multi-server config off the process argv.
// Verified end-to-end on claude 2.1.183: ${VAR} expands in the --mcp-config file and the value
// is handed to the shared server. This is host-version behavior — if a future claude stops
// expanding here, a shared server would receive a literal `${VAR}`; re-check on host upgrades.
function pushMcpConfigArgs(
  args: string[],
  artifacts: string[],
  shared: Record<string, McpServerSpec>,
  mcpServers: Record<string, McpServerSpec>,
  exclusive: boolean,
): void {
  let mcpConfig: string;
  if (Object.keys(shared).length === 0) {
    mcpConfig = JSON.stringify({ mcpServers });
  } else {
    // A private 0700 temp dir (unique per spawn) holds the 0600 config. It must outlive this call
    // (Claude reads it at startup and on /mcp reconnect), so it is a launch artifact the launcher
    // removes after the child exits.
    mcpConfig = writeLaunchArtifact(artifacts, "cotal-mcp-", "mcp.json", JSON.stringify({ mcpServers }, null, 2));
  }
  // `--strict-mcp-config` leaves Claude's built-in browser server on for a person who enabled it by default.
  if (exclusive) args.push("--strict-mcp-config", "--no-chrome");
  args.push("--mcp-config", mcpConfig);
}

/** What a launch adds to Claude's system prompt: the persona, then what the tool server's instructions
 *  have no room for, with the rules of the agent's Operating Model last. */
function launchSystemText(opts: LaunchOpts, def: AgentDef | undefined, env: NodeJS.ProcessEnv): string {
  const rest = claudeLaunchInstructions({ name: opts.name, space: opts.space, creds: opts.creds, userAuth: opts.userAuth, feedbackKey: env.COTAL_FEEDBACK_KEY?.trim() || undefined,
    capabilities: opts.capabilities?.length ? opts.capabilities : def?.capabilities, guidance: seatGuidance(env) });
  return def?.persona ? `${def.persona}\n\n${rest}` : rest;
}

/**
 * The Claude Code connector: launches the real `claude` with the Cotal identity in
 * the environment and the mesh channel enabled, so the session joins the mesh and
 * wakes on incoming peer messages. Self-registers on import; the manager resolves it
 * by agent type "claude".
 */
export const claudeConnector: Connector & { seatModes: typeof claudeSeatModes } = {
  kind: "connector",
  serviceCheckedChannels: true,
  name: "claude",
  staticManagerInstanceRoutes: true,
  setup: { kind: "connector-setup", name: "claude" },
  // The event channel is core's own derivation, exposed through the contract so the grant the
  // manager mints and the subject this session publishes to come from ONE function. Re-deriving it
  // here would be a second place the subject is decided, and the two would drift the first time
  // either changed.
  eventChannel,
  // A launched session serves Claude's tool permissions on the agent endpoint: a structured seat, which
  // is what Windows starts unless a launch asks for the terminal, in structured-prompts.ts, and a
  // terminal seat in prompts.ts. A terminal seat on Windows does not (hook.ts), so it refuses askPermissions.
  prompts: true as const,
  supportsAskPermissions: true,
  supportsReasoningEvents: true, // thinking summaries on, and the mapper's reasoning option
  // The seat's command mod runs every listed entry as a `command` (commands.ts). Windows seats run
  // none yet (command-feed.ts).
  ...(process.platform === "win32" ? {} : {
    commands: { targets: ["command"] as const, list: (o: CommandListOpts) => claudeCommandCatalog(o, launchEnv({ providerKeys: CLAUDE_PROVIDER_KEYS, envAllow: o.envAllow, path: o.resolvedPath })) },
  }),
  pluginRoot: PLUGIN_ROOT,
  requires: ["claude"],
  install: {
    title: "Claude Code",
    maker: "Anthropic",
    installers: {
      darwin: { script: "https://claude.ai/install.sh", shell: "bash", binDir: "~/.local/bin" },
      linux: { script: "https://claude.ai/install.sh", shell: "bash", binDir: "~/.local/bin" },
      win32: { script: "https://claude.ai/install.ps1", binDir: "%USERPROFILE%\\.local\\bin" },
    },
    signIn: { status: ["claude", "auth", "status"], login: ["claude", "auth", "login"] },
    update: {
      darwin: { kind: "command", argv: ["claude", "update"] },
      linux: { kind: "command", argv: ["claude", "update"] },
      win32: { kind: "command", argv: ["claude", "update"] },
    },
    remove: {
      // Only what the installer itself keeps there. The folder around it can be somebody's CLAUDE_CONFIG_DIR.
      darwin: { kind: "paths", paths: ["~/.local/bin/claude", "~/.local/share/claude/versions"] },
      linux: { kind: "paths", paths: ["~/.local/bin/claude", "~/.local/share/claude/versions"] },
      win32: { kind: "paths", paths: ["%USERPROFILE%\\.local\\bin\\claude.exe", "%USERPROFILE%\\.local\\share\\claude\\versions"] },
    },
  },
  listModels: listClaudeModels,
  resolveModel: resolveClaudeModel,
  supportsModelVariant: true, // variant = claude's `--effort` level
  supportsModes: true, // fast and ultracode, rendered as claude's `--settings`
  supportsResume: true, // renders `--resume <id> --fork-session` (fork-from, never hijack) — see buildLaunch
  // A seat's launch pins its session id and records it; sleep and a crash relaunch reopen that same
  // conversation by its transcript (session-reopen.ts), and refuse when it is missing. On Windows a
  // transcript cannot be proven the seat's own yet, so a seat there does not sleep.
  supportsSessionContinuation: true,
  supportsSessionReopen: true,
  supportsSleep: process.platform !== "win32",
  confirmsSession: true,
  sessions: {
    list: (opts) => readClaudeSavedSessionProfile(opts, SAVED_SESSION_READER),
    stoppedRevision: opts => stoppedClaudeRevision(opts, ISOLATED_SESSION_HELPER),
    ...(process.platform === "linux" && { exportFile: (opts) => exportClaudeSession(opts), readReceived: readReceivedClaudeSession }),
  },
  // A live seat can be forked into a new one through the Manager (fork-source.ts).
  ...(process.platform === "linux" && { supportsSnapshotFork: true as const, supportsFileSnapshotFork: true as const }),
  resumeTranscript: claudeResumeTranscript,
  supportsToolListAnnounce: true, // MCP McpServer.registerTool; SDK fires tools/list_changed
  supportsPrompt: true, // a leading positional is auto-submitted as the first turn — see buildLaunch
  interruptKey: "\x1b", // Escape ends the live turn ("Interrupted · What should Claude do instead?")
  // Without channels, a seat wakes through the command mod when its reader attaches, for a once task
  // too; the one wake policy chooses that route over the channel.
  supportsTurnRelay: true,
  onceNeedsConfirmed: "its startup did not show channels on (Claude's development-channels prompt and its notice that server:cotal messages reach the session)",
  idleWakeProofRequired: "channels are off for this session, so startup needs an attached command reader to wake it while idle",
  turnFrameLimit: HOOK_CONTEXT_CHARS,
  launchHint: "press Enter at the dev-channels prompt", // Claude Code opens on that one-time gate
  // `--opt resume=` renders a bare `--resume`, which opens Claude's session picker; the session joins
  // the mesh only after the operator picks one. `--opt resume=<id>` resumes that session directly.
  waitsForOperator: (launchOptions) => (launchOptions?.resume === "" ? "Claude's session picker" : undefined),

  supportsLaunchValidation: true,
  seatModes: claudeSeatModes,
  fixedOptions: [PERMISSION_MODE_ID],
  needsFullAccess: claudeNeedsFullAccess,
  chooseClaudeSeatMode: opts => firstRunStructured(opts) ? "first-run-structured" : undefined,
  buildLaunch: (opts) => buildClaudeLaunch(withKeptPermission(opts), false),
  buildManagedLaunch(opts) {
    const saved = opts.resumeFromHandle === true && !opts.validateOnly && opts.resumeSource !== undefined &&
      (/^[a-f0-9]{64}$/.test(opts.resumeSource.store) || isReceivedClaudeSession(opts.resumeSource));
    const reopen = opts.reopenSession !== undefined || opts.continueSession !== undefined;
    return saved || reopen ? buildClaudeLaunch(withKeptPermission(opts), true) : this.buildLaunch(opts);
  },
};

function buildClaudeLaunch(opts: LaunchOpts, managed: false): LaunchSpec;
function buildClaudeLaunch(opts: LaunchOpts, managed: true): LaunchSpec | Promise<LaunchSpec>;
function buildClaudeLaunch(opts: LaunchOpts, managed: boolean): LaunchSpec | Promise<LaunchSpec> {
    assertClaudeSavedSessionFork(opts);
    if (claudeSeatMode(opts) === "structured") {
      if (opts.model) assertServableModel(opts.model);
      const withMode = (spec: LaunchSpec): LaunchSpec => ({ ...spec,
        claudeSeatMode: opts.claudeSeatMode === "first-run-structured" ? "first-run-structured" : "structured" });
      return managed ? buildStructuredLaunch(opts, STRUCTURED_ENTRY, managedReopenArgs).then(withMode)
        : withMode(buildStructuredLaunch(opts, STRUCTURED_ENTRY));
    }
    if (opts.fixedOptions && Object.keys(opts.fixedOptions).length) throw new Error("Claude Code permission-mode policy requires a structured seat.");
    if (opts.askPermissions && process.platform === "win32") throw new Error("Claude Code's terminal on Windows cannot send its permission requests to Cotal. Launch without seat-mode=interactive to be asked.");
    if (opts.variant !== undefined && !CLAUDE_EFFORT_LEVELS.includes(opts.variant))
      throw new Error(`claude connector: effort level ${JSON.stringify(opts.variant)} is not one claude accepts (${CLAUDE_EFFORT_LEVELS.join(", ")})`);
    // Operator MCP servers shared with this agent: the cotal config's list (see the --mcp-config block).
    const shared = opts.mcpServers ?? {};
    const exclusive = opts.mcpServersExclusive === true || opts.carried !== undefined;
    const nativeEnvKeys = exclusive ? [] : claudeUserMcpEnvKeys();
    // Auth is CLAUDE_PROVIDER_KEYS: CLAUDE_CODE_OAUTH_TOKEN (the deploy-doc promise, required in
    // a container with no Keychain), ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN, and the cloud-provider
    // flags plus their credential vars. Host-session markers stay off that list. mcpKeys still
    // forward `${VAR}` names a shared MCP server declared. Unrelated operator secrets stay out.
    // The session's local control endpoint: the MCP server LISTENS on it (auth), and the lifecycle
    // hooks (child processes of `claude`, which inherit this env) CONNECT to it. Both read the
    // SOCKET PATH from the env and the TOKEN from the launch-material file the env points at, never
    // recomputed from public identity, and the manager keeps the pair (returned as `control` below)
    // to drive a cooperative shutdown on Windows.
    //
    // This connector is the one that CANNOT drop the material reference after startup, and that is a
    // property of the host rather than an oversight: its readers are short-lived children (the MCP
    // server, one process per hook event) that start after the session is running, so the reference
    // has to stay reachable in `claude`'s environment for them to find it. A shell `claude` runs
    // therefore still inherits a path to the material file. Narrowing that further means handing the
    // MCP server its material through the --mcp-config `env` block and giving the hooks a separate
    // control-only file, which depends on host behaviour that has to be verified against a live
    // `claude` first. Tracked separately rather than guessed at here.
    // The launch's artifact list (core launch-artifacts): the launcher removes every entry once the
    // child has exited.
    const artifacts: string[] = [];
    const env: Record<string, string> = {
      ...launchEnv({ providerKeys: CLAUDE_PROVIDER_KEYS, mcpKeys: [...mcpServerEnvKeys(shared), ...nativeEnvKeys, ...CLAUDE_MCP_KEYS], envAllow: opts.envAllow }),
      ...aclEnv(opts),
      COTAL_SPACE: opts.space,
      ...nameEnv(opts), ...skillsEnv(opts.skills),
      // Force the connector to emit channel wake-nudges: Claude doesn't advertise the
      // `claude/channel` capability back over MCP, so auto-detection would see it "off".
      COTAL_CHANNEL: "1",
    };
    if (opts.resumeFromHandle && hasClaudeProjectOverride(env))
      throw new Error("A Claude saved-session handle requires the default local project store.");
    // The AG-UI event plane. Supporting connectors arm by default; `events: false` is the explicit
    // opt-out. `COTAL_EVENTS` is what makes the matching grant meaningful:
    // holding publish rights on a channel is not a request to publish to it. `COTAL_WORKSPACE_ROOT`
    // rides with it because the emitter's write-ahead log has to live somewhere a LATER start will
    // look, and there is no safe default: a WAL written under the launch cwd is invisible to the
    // next start, which then reads an already-published thread as virgin and republishes sequences
    // the stream has seen.
    if (launchArmsEvents(opts)) {
      env.COTAL_EVENTS = "1";
      if (!opts.workspaceRoot)
        throw new Error(
          "claude connector: events were requested but the launch carries no workspaceRoot, so the " +
            "event write-ahead log has nowhere to live that a later start would look. Refusing rather " +
            "than defaulting to the working directory.",
        );
    }
    // The workspace root rides with or without events (attachments are saved there); only COTAL_EVENTS arms.
    if (opts.workspaceRoot) env.COTAL_WORKSPACE_ROOT = opts.workspaceRoot;
    // The folder this seat was started in: the send tool also takes files from there.
    if (opts.cwd) env.COTAL_SEAT_CWD = opts.cwd;
    // A carried resume needs credentials its private home can use. Managed workspace trust is
    // accepted through the native startup dialog below, without rewriting the manager's config.
    // A once launch starts the absolute real path of `claude` and passes it on, so the seat can tell
    // its parent is that file before its once exit signals it (once-exit.ts).
    const named = opts.resolvedBinaries?.claude ?? "claude";
    const hostExe = opts.once ? resolveHostExe(named, env) : undefined;
    if (hostExe !== undefined) env[HOST_EXE_ENV] = hostExe;
    const binary = hostExe ?? named;
    if (opts.carried) refuseCarriedLaunch(binary, env);
    if (opts.role !== undefined) env.COTAL_ROLE = opts.role;
    if (opts.id) env.COTAL_ID = opts.id;
    if (opts.lifecycleUid) env.COTAL_LIFECYCLE_UID = opts.lifecycleUid;
    if (opts.managerInstanceId) env.COTAL_MANAGER_INSTANCE = opts.managerInstanceId;
    if (opts.backfillFloor !== undefined) env.COTAL_BACKFILL_FLOOR = String(opts.backfillFloor);
    if (opts.acceptedToken) env.COTAL_ACCEPTED_TOKEN = opts.acceptedToken;

    // A leading positional is claude's first message, auto-submitted on start —
    // so a driving session can greet the operator the moment it joins.
    // A prompt with no text in it cannot be submitted as a turn: refuse the launch rather than start
    // a seat that quietly ignores what the operator passed (same rule as the other connectors).
    const prompt = opts.prompt === undefined ? undefined : opts.prompt.trim();
    if (prompt === "")
      throw new Error("claude connector: an initial prompt was given but it is empty, there is no first turn to submit");
    Object.assign(env, claudeNamingLaunchEnv(opts, prompt));
    // `--resume` takes an optional value, so `claude` reads an id that starts with `-` as the next
    // option and resumes nothing. A Claude session id never starts with one.
    if (opts.resume?.startsWith("-"))
      throw new Error(`claude connector: cannot resume ${JSON.stringify(opts.resume)}: a session id cannot start with '-' (claude reads it as an option)`);
    // A managed seat (the manager marks one with its `cwd`) has nobody at its terminal to notice a
    // channel that did not bind. A carried home declares the server itself (placeCarried); a
    // foreground launch keeps Claude's own notice.
    if (opts.cwd !== undefined && !opts.carried) assertChannelServerDeclared(MCP_SERVER_NAME, opts.cwd);
    // BOTH loaders, deliberately. The dev-channels ref binds the wake CHANNEL, but on current
    // claude (measured on 2.1.246) it no longer loads the plugin's HOOKS — the MCP server came up
    // and every lifecycle hook was simply never invoked. That silence took out everything the
    // hooks carry: presence never left "idle" during a running turn, queued peer messages were
    // never surfaced into the model's context, and the AG-UI emitter — which lazy-starts on the
    // first hook that hands over a transcript path — never started, so `--events` published
    // nothing at all. `--plugin-dir` is the host's supported way to load a plugin (hooks
    // included) for one session; verified live that it fires SessionStart/UserPromptSubmit/
    // Stop/SessionEnd with this exact hooks.json. The plugin's own .mcp.json riding along is
    // deduplicated by Claude against the explicit server with the same command and arguments.
    // `claude` reads its first operand as a subcommand when the text names one, and any argument that
    // starts with `-` as an option; `--` does not stop the subcommand match. The prompt therefore
    // goes out with one leading space: no command name and no option starts with a space, so the
    // text is always the first turn. Claude submits it as written, space included (measured on
    // 2.1.327 for prompts equal to a command name, starting with `-`, and a Markdown list).
    const args = prompt
      ? [` ${prompt}`, "--dangerously-load-development-channels", CHANNEL_REF, "--plugin-dir", PLUGIN_ROOT]
      : ["--dangerously-load-development-channels", CHANNEL_REF, "--plugin-dir", PLUGIN_ROOT];

    // Keep the parent on the command line so a reload can discover packages added after launch.
    args.push(...skillPluginArgs(opts.skills), ...ownRecordArgs(opts.workspaceRoot));

    // Pre-allow fetching the public Cotal docs so a doc-grounded persona (e.g. david)
    // can look something up under `npx` (no repo on disk) without prompting the operator
    // mid-demo. Additive under the default permission mode — leaves other tools as-is.
    args.push("--allowedTools", "WebFetch(domain:github.com),WebFetch(domain:raw.githubusercontent.com)");
    // Whoever wrote to a managed agent waits for its answer, and in a mode that asks nobody may sit at its terminal.
    if (opts.cwd !== undefined) args.push("--allowedTools", [...UNASKED_TOOLS].map((tool) => COTAL_TOOL + tool).join(","));

    // Keep Claude's native MCP sources and policy by default. Explicit sharing selections and
    // carried private homes remain isolated. The plugin stays enabled for hooks and channel wakes.
    // cotal is spread LAST so a shared server can never shadow the mesh server by reusing its name.
    const mcpServers = { ...shared, [MCP_SERVER_NAME]: { command: "node", args: ["--optimize-for-size", "--max-semi-space-size=1", SEAT_ENTRY] } };
    // Every refusal below runs before the first private file is written, so a refused launch leaves
    // none behind. An agent file carries identity (read in-session via COTAL_AGENT_FILE) plus a
    // persona, which can only be applied to a `claude` session at launch.
    const agentFile = opts.configPath ? resolve(opts.configPath) : undefined;
    const def = agentFile ? loadAgentFile(agentFile) : undefined;
    if (opts.model) assertServableModel(opts.model);
    // Rendered to strings here, so a value that cannot become a flag argument refuses before any file
    // exists. After the first write, only writeLaunchArtifact can throw, and it removes every file
    // this launch wrote before it does.
    const passthrough = connectorLaunchOptions("claude", opts.launchOptions).filter(([k]) => k !== "seat-mode").map(([k, v]) => [k, String(v)] as const);
    const chosen = modelFlags(opts, passthrough);
    const fieldArgs = launchFieldArgs(opts, passthrough);
    const approvedSnapshot = captureClaudeSavedSessionFork(opts);
    if (opts.resumeSource?.snapshot !== undefined) assertForkPackage(ISOLATED_SESSION_HELPER);
    const retainedPath = reopenClaudePickerFork(opts, env);
    // Checked here, before the validate-only return, so a session that cannot be continued refuses
    // its whole batch before the Manager starts any seat of it.
    const reopen = managed && (opts.reopenSession !== undefined || opts.continueSession !== undefined)
      ? managedReopenArgs(opts, env) : reopenArgs(opts, env);
    const build = (reopen: string[]) => finishClaudeLaunch({ opts, managed, env, args, artifacts, chosen,
      fieldArgs, passthrough, shared, mcpServers, exclusive, agentFile, def, binary, approvedSnapshot, retainedPath, reopen });
    return reopen instanceof Promise ? reopen.then(build) : build(reopen);
}

function finishClaudeLaunch(state: {
  opts: LaunchOpts;
  managed: boolean;
  env: Record<string, string>;
  args: string[];
  artifacts: string[];
  chosen: ReturnType<typeof modelFlags>;
  fieldArgs: string[];
  passthrough: readonly (readonly [string, string])[];
  shared: Record<string, McpServerSpec>;
  mcpServers: Record<string, McpServerSpec>;
  exclusive: boolean;
  agentFile?: string;
  def?: AgentDef;
  binary: string;
  approvedSnapshot: ReturnType<typeof captureClaudeSavedSessionFork>;
  retainedPath?: string;
  reopen: string[];
}): LaunchSpec | Promise<LaunchSpec> {
    const { opts, managed, env, args, artifacts, chosen, fieldArgs, passthrough, shared, mcpServers, exclusive,
      agentFile, def, binary, approvedSnapshot, retainedPath, reopen } = state;
    // The private files this launch writes. The launcher that spawns the spec removes them once the
    // child has exited (core launch-artifacts).
    // Creds, broker URL and the control token ride a 0600 file; only its path is exported, so the
    // shells, builds and third-party CLIs this session runs no longer inherit live authority. Its
    // directory is an artifact, so a later writeLaunchArtifact failure removes it too. The control
    // endpoint is minted here, after every refusal, because minting makes its socket directory.
    if (opts.validateOnly) return { command: "", args: [] };
    const control = controlEndpoint(opts.space, opts.name, artifacts);
    // Everything after the mint runs under this guard: minting made the control socket's directory,
    // so a step that throws below (placing a carried transcript, say) removes what the launch has
    // recorded so far instead of leaving it with no owner.
    try {
      env.COTAL_CONTROL_SOCKET = control.path;
      const images = imageFolder(artifacts);
      Object.assign(env, images.env);
      args.push(...images.args);
      Object.assign(env, materialEnv({ creds: opts.creds, servers: opts.servers, control, eventsRequired: opts.eventsRequired, eventPayloads: opts.eventPayloads, askPermissions: opts.askPermissions, reasoningEvents: opts.reasoningEvents, userAuth: opts.userAuth }, artifacts));
      Object.assign(env, firstCommandEnv(opts.firstCommand, artifacts));
      // The checked copy of the seat's saved servers goes first, so on any overlap the launch cannot
      // see, a later operator config wins. An exclusive seat, a strict passthrough included, gets none.
      const saved = seatMcpLaunch({ workspaceRoot: opts.workspaceRoot, lifecycleUid: opts.lifecycleUid, envAllow: opts.envAllow, childEnv: env,
        exclusive: exclusive || passthrough.some(([k]) => k === "strict-mcp-config"), consent: opts.mcpFromCloud === true,
        operator: Object.keys(mcpServers) }, artifacts);
      if (saved) { args.push(...saved.args); Object.assign(env, saved.env); }
      pushMcpConfigArgs(args, artifacts, shared, mcpServers, exclusive);

      if (agentFile) env.COTAL_AGENT_FILE = agentFile;
      // The command mod compares what the owner saves later with the Operating Model and limits of this start.
      // Read before the persona file is written: a change in between is then told twice, never lost.
      if (opts.skills?.dir !== undefined) env.COTAL_STANDING_AT_START = writeLaunchArtifact(artifacts, "cotal-claude-standing-", "standing.md", seatGuidance(env) ?? "");
      // A persona can carry private project vocabulary or instructions. Passing its body through
      // `--append-system-prompt` publishes it in the process argv to every same-host observer.
      // Claude Code has a native file-shaped input, so write the text owner-only and expose only
      // its path. No text-argv fallback: failing to create a private carrier refuses the launch.
      // The file must outlive buildLaunch for startup and resume, so it is a launch artifact too.
      args.push("--append-system-prompt-file", writeLaunchArtifact(artifacts, "cotal-claude-persona-", "persona.md", launchSystemText(opts, def, env)));
      args.push(...chosen.args);
      Object.assign(env, chosen.env);

      if (opts.resume && opts.resumeFromHandle !== true && retainedPath === undefined) args.push("--resume", opts.resume, "--fork-session");
      args.push(...reopen);
      if (opts.carried) Object.assign(env, placeCarried(opts.carried.home, opts.carried.transcript, opts.resume, opts.carried.cwd, mcpServers[MCP_SERVER_NAME]!));

      // Opaque connector options → native `claude` flags, RAW passthrough: `key=value` renders
      // `--key value`, and an empty value (`--opt foo=`) renders a bare boolean `--foo`. The model
      // value is checked above because it also labels the seat. The spawn capability is the trust
      // boundary for the flag set (see connectorLaunchOptions).
      args.push(...fieldArgs);
      for (const [k, val] of passthrough) {
        if (val === "") args.push(`--${k}`);
        else args.push(`--${k}`, val);
      }
      // Publish only after launch setup has succeeded. Reopen the already-created native copy.
      const finish = (fork?: { path: string; ref: string }): LaunchSpec => {
        const nativePath = fork?.path ?? retainedPath;
        const pin = applyPin(opts, launchedMode(opts), nativePath, env);
        args.push(...pin.args);

        return {
          command: binary,
          args,
          env,
          // The dev-channels flag shows this one-time gate. Use its unique title rather than the generic
          // "Enter to confirm" footer, which the workspace-trust dialog also renders with a different
          // default action. The runtime presses Enter once when this connector-owned text appears.
          // Claude skips the gate when channels are off for the session, and opens its input screen.
          confirm: "WARNING: Loading development channels",
          // Answering the gate is not registration: Claude then prints this line for an admitted
          // channel server, and a policy warning in its place for a blocked one. Only a once seat waits
          // for it, because only a once seat's spawn depends on it; a missed notice stops the seat.
          ...(opts.once ? { confirmNotice: `messages from ${CHANNEL_REF} inject directly in this session` } : {}),
          confirmReady: CLAUDE_READY_TEXTS,
          confirmBlockers: CLAUDE_STARTUP_BLOCKERS,
          ...(opts.cwd ? { confirmBefore: CLAUDE_WORKSPACE_TRUST_REPLIES } : {}),
          control,
          ...(pin.sessionStatePath ? { sessionStatePath: pin.sessionStatePath } : {}),
          ...(opts.carried ? { resumeRecordPath: carriedForkRecord(opts.carried.home) } : {}),
          ...(fork ? { resumeRecordSource: fork.ref } : {}),
          ...(artifacts.length > 0 ? { artifacts } : {}),
        };
      };
      if (opts.resumeFromHandle !== true) return finish();
      const received = typeof approvedSnapshot === "object" && approvedSnapshot.recordedCwd !== undefined ? approvedSnapshot : undefined;
      if (managed && (approvedSnapshot === undefined || received))
        return retainClaudeLocalForkInChild(opts, env, received).then(finish).catch(cleanFailedLaunch);
      return finish(retainClaudePickerFork(opts, env, ISOLATED_SESSION_HELPER, approvedSnapshot));
    } catch (e) {
      return cleanFailedLaunch(e);
    }
    function cleanFailedLaunch(error: unknown): never {
      discardLaunchArtifacts(artifacts);
      throw error;
    }
}

registry.register(claudeConnector);
