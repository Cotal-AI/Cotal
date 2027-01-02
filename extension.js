import { resolve } from "node:path";
import { skillPluginArgs } from "./skill-plugins.js";
import { ownRecordArgs } from "./own-records.js";
import { seatMcpLaunch } from "./seat-mcp-launch.js";
import { fileURLToPath } from "node:url";
import { discardLaunchArtifacts, loadAgentFile, registry, writeLaunchArtifact } from "@cotal-ai/core";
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
const MCP_SERVER_NAME = "cotal";
const CHANNEL_REF = `server:${MCP_SERVER_NAME}`;
const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SEAT_ENTRY = resolve(PLUGIN_ROOT, "dist", "seat.cjs");
const STRUCTURED_ENTRY = resolve(PLUGIN_ROOT, "dist", "structured-host.cjs");
const SAVED_SESSION_READER = resolve(PLUGIN_ROOT, "dist", "saved-session-reader.mjs");
const ISOLATED_SESSION_HELPER = resolve(PLUGIN_ROOT, "dist", "structured-session-reader.mjs");
const CLAUDE_MCP_KEYS = ["ENABLE_CLAUDEAI_MCP_SERVERS", "ENABLE_TOOL_SEARCH", "MCP_TIMEOUT", "MCP_CONNECTION_NONBLOCKING"];
function assertServableModel(model) {
  if (!model.includes("/") || model.startsWith("arn:")) return;
  throw new Error(
    `claude connector: cannot serve model ${JSON.stringify(model)} - a "provider/model" specifier belongs to another runtime (use the opencode connector for it). Refusing at launch: passing it through starts a session on a DIFFERENT model than the one named, and everything that session produces would carry the wrong attribution.`
  );
}
function modelFlags(opts, passthrough) {
  const args = [];
  const env = {};
  const native = passthrough.find(([k]) => k === "model")?.[1];
  if (native) assertServableModel(native);
  if (opts.model && !native) args.push("--model", opts.model);
  const model = native || opts.model;
  if (model) env.COTAL_MODEL = model;
  if (opts.variant !== void 0 && !passthrough.some(([k]) => k === "effort")) {
    args.push("--effort", opts.variant);
    env.COTAL_VARIANT = opts.variant;
  }
  return { args, env };
}
function pushMcpConfigArgs(args, artifacts, shared, mcpServers, exclusive) {
  let mcpConfig;
  if (Object.keys(shared).length === 0) {
    mcpConfig = JSON.stringify({ mcpServers });
  } else {
    mcpConfig = writeLaunchArtifact(artifacts, "cotal-mcp-", "mcp.json", JSON.stringify({ mcpServers }, null, 2));
  }
  if (exclusive) args.push("--strict-mcp-config", "--no-chrome");
  args.push("--mcp-config", mcpConfig);
}
function launchSystemText(opts, def, env) {
  const rest = claudeLaunchInstructions({
    name: opts.name,
    space: opts.space,
    creds: opts.creds,
    userAuth: opts.userAuth,
    feedbackKey: env.COTAL_FEEDBACK_KEY?.trim() || void 0,
    capabilities: opts.capabilities?.length ? opts.capabilities : def?.capabilities,
    guidance: seatGuidance(env)
  });
  return def?.persona ? `${def.persona}

${rest}` : rest;
}
const claudeConnector = {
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
  prompts: true,
  supportsAskPermissions: true,
  supportsReasoningEvents: true,
  // thinking summaries on, and the mapper's reasoning option
  // The seat's command mod runs every listed entry as a `command` (commands.ts). Windows seats run
  // none yet (command-feed.ts).
  ...process.platform === "win32" ? {} : {
    commands: { targets: ["command"], list: (o) => claudeCommandCatalog(o, launchEnv({ providerKeys: CLAUDE_PROVIDER_KEYS, envAllow: o.envAllow, path: o.resolvedPath })) }
  },
  pluginRoot: PLUGIN_ROOT,
  requires: ["claude"],
  install: {
    title: "Claude Code",
    maker: "Anthropic",
    installers: {
      darwin: { script: "https://claude.ai/install.sh", shell: "bash", binDir: "~/.local/bin" },
      linux: { script: "https://claude.ai/install.sh", shell: "bash", binDir: "~/.local/bin" },
      win32: { script: "https://claude.ai/install.ps1", binDir: "%USERPROFILE%\\.local\\bin" }
    },
    signIn: { status: ["claude", "auth", "status"], login: ["claude", "auth", "login"] },
    update: {
      darwin: { kind: "command", argv: ["claude", "update"] },
      linux: { kind: "command", argv: ["claude", "update"] },
      win32: { kind: "command", argv: ["claude", "update"] }
    },
    remove: {
      // Only what the installer itself keeps there. The folder around it can be somebody's CLAUDE_CONFIG_DIR.
      darwin: { kind: "paths", paths: ["~/.local/bin/claude", "~/.local/share/claude/versions"] },
      linux: { kind: "paths", paths: ["~/.local/bin/claude", "~/.local/share/claude/versions"] },
      win32: { kind: "paths", paths: ["%USERPROFILE%\\.local\\bin\\claude.exe", "%USERPROFILE%\\.local\\share\\claude\\versions"] }
    }
  },
  listModels: listClaudeModels,
  resolveModel: resolveClaudeModel,
  supportsModelVariant: true,
  // variant = claude's `--effort` level
  supportsModes: true,
  // fast and ultracode, rendered as claude's `--settings`
  supportsResume: true,
  // renders `--resume <id> --fork-session` (fork-from, never hijack) — see buildLaunch
  // A seat's launch pins its session id and records it; sleep and a crash relaunch reopen that same
  // conversation by its transcript (session-reopen.ts), and refuse when it is missing. On Windows a
  // transcript cannot be proven the seat's own yet, so a seat there does not sleep.
  supportsSessionContinuation: true,
  supportsSessionReopen: true,
  supportsSleep: process.platform !== "win32",
  confirmsSession: true,
  sessions: {
    list: (opts) => readClaudeSavedSessionProfile(opts, SAVED_SESSION_READER),
    stoppedRevision: (opts) => stoppedClaudeRevision(opts, ISOLATED_SESSION_HELPER),
    ...process.platform === "linux" && { exportFile: (opts) => exportClaudeSession(opts), readReceived: readReceivedClaudeSession }
  },
  // A live seat can be forked into a new one through the Manager (fork-source.ts).
  ...process.platform === "linux" && { supportsSnapshotFork: true, supportsFileSnapshotFork: true },
  resumeTranscript: claudeResumeTranscript,
  supportsToolListAnnounce: true,
  // MCP McpServer.registerTool; SDK fires tools/list_changed
  supportsPrompt: true,
  // a leading positional is auto-submitted as the first turn — see buildLaunch
  interruptKey: "\x1B",
  // Escape ends the live turn ("Interrupted · What should Claude do instead?")
  // Without channels, a seat wakes through the command mod when its reader attaches, for a once task
  // too; the one wake policy chooses that route over the channel.
  supportsTurnRelay: true,
  onceNeedsConfirmed: "its startup did not show channels on (Claude's development-channels prompt and its notice that server:cotal messages reach the session)",
  idleWakeProofRequired: "channels are off for this session, so startup needs an attached command reader to wake it while idle",
  turnFrameLimit: HOOK_CONTEXT_CHARS,
  launchHint: "press Enter at the dev-channels prompt",
  // Claude Code opens on that one-time gate
  // `--opt resume=` renders a bare `--resume`, which opens Claude's session picker; the session joins
  // the mesh only after the operator picks one. `--opt resume=<id>` resumes that session directly.
  waitsForOperator: (launchOptions) => launchOptions?.resume === "" ? "Claude's session picker" : void 0,
  supportsLaunchValidation: true,
  seatModes: claudeSeatModes,
  fixedOptions: [PERMISSION_MODE_ID],
  needsFullAccess: claudeNeedsFullAccess,
  chooseClaudeSeatMode: (opts) => firstRunStructured(opts) ? "first-run-structured" : void 0,
  buildLaunch: (opts) => buildClaudeLaunch(withKeptPermission(opts), false),
  buildManagedLaunch(opts) {
    const saved = opts.resumeFromHandle === true && !opts.validateOnly && opts.resumeSource !== void 0 && (/^[a-f0-9]{64}$/.test(opts.resumeSource.store) || isReceivedClaudeSession(opts.resumeSource));
    const reopen = opts.reopenSession !== void 0 || opts.continueSession !== void 0;
    return saved || reopen ? buildClaudeLaunch(withKeptPermission(opts), true) : this.buildLaunch(opts);
  }
};
function buildClaudeLaunch(opts, managed) {
  assertClaudeSavedSessionFork(opts);
  if (claudeSeatMode(opts) === "structured") {
    if (opts.model) assertServableModel(opts.model);
    const withMode = (spec) => ({
      ...spec,
      claudeSeatMode: opts.claudeSeatMode === "first-run-structured" ? "first-run-structured" : "structured"
    });
    return managed ? buildStructuredLaunch(opts, STRUCTURED_ENTRY, managedReopenArgs).then(withMode) : withMode(buildStructuredLaunch(opts, STRUCTURED_ENTRY));
  }
  if (opts.fixedOptions && Object.keys(opts.fixedOptions).length) throw new Error("Claude Code permission-mode policy requires a structured seat.");
  if (opts.askPermissions && process.platform === "win32") throw new Error("Claude Code's terminal on Windows cannot send its permission requests to Cotal. Launch without seat-mode=interactive to be asked.");
  if (opts.variant !== void 0 && !CLAUDE_EFFORT_LEVELS.includes(opts.variant))
    throw new Error(`claude connector: effort level ${JSON.stringify(opts.variant)} is not one claude accepts (${CLAUDE_EFFORT_LEVELS.join(", ")})`);
  const shared = opts.mcpServers ?? {};
  const exclusive = opts.mcpServersExclusive === true || opts.carried !== void 0;
  const nativeEnvKeys = exclusive ? [] : claudeUserMcpEnvKeys();
  const artifacts = [];
  const env = {
    ...launchEnv({ providerKeys: CLAUDE_PROVIDER_KEYS, mcpKeys: [...mcpServerEnvKeys(shared), ...nativeEnvKeys, ...CLAUDE_MCP_KEYS], envAllow: opts.envAllow }),
    ...aclEnv(opts),
    COTAL_SPACE: opts.space,
    ...nameEnv(opts),
    ...skillsEnv(opts.skills),
    // Force the connector to emit channel wake-nudges: Claude doesn't advertise the
    // `claude/channel` capability back over MCP, so auto-detection would see it "off".
    COTAL_CHANNEL: "1"
  };
  if (opts.resumeFromHandle && hasClaudeProjectOverride(env))
    throw new Error("A Claude saved-session handle requires the default local project store.");
  if (launchArmsEvents(opts)) {
    env.COTAL_EVENTS = "1";
    if (!opts.workspaceRoot)
      throw new Error(
        "claude connector: events were requested but the launch carries no workspaceRoot, so the event write-ahead log has nowhere to live that a later start would look. Refusing rather than defaulting to the working directory."
      );
  }
  if (opts.workspaceRoot) env.COTAL_WORKSPACE_ROOT = opts.workspaceRoot;
  if (opts.cwd) env.COTAL_SEAT_CWD = opts.cwd;
  const named = opts.resolvedBinaries?.claude ?? "claude";
  const hostExe = opts.once ? resolveHostExe(named, env) : void 0;
  if (hostExe !== void 0) env[HOST_EXE_ENV] = hostExe;
  const binary = hostExe ?? named;
  if (opts.carried) refuseCarriedLaunch(binary, env);
  if (opts.role !== void 0) env.COTAL_ROLE = opts.role;
  if (opts.id) env.COTAL_ID = opts.id;
  if (opts.lifecycleUid) env.COTAL_LIFECYCLE_UID = opts.lifecycleUid;
  if (opts.managerInstanceId) env.COTAL_MANAGER_INSTANCE = opts.managerInstanceId;
  if (opts.backfillFloor !== void 0) env.COTAL_BACKFILL_FLOOR = String(opts.backfillFloor);
  if (opts.acceptedToken) env.COTAL_ACCEPTED_TOKEN = opts.acceptedToken;
  const prompt = opts.prompt === void 0 ? void 0 : opts.prompt.trim();
  if (prompt === "")
    throw new Error("claude connector: an initial prompt was given but it is empty, there is no first turn to submit");
  Object.assign(env, claudeNamingLaunchEnv(opts, prompt));
  if (opts.resume?.startsWith("-"))
    throw new Error(`claude connector: cannot resume ${JSON.stringify(opts.resume)}: a session id cannot start with '-' (claude reads it as an option)`);
  if (opts.cwd !== void 0 && !opts.carried) assertChannelServerDeclared(MCP_SERVER_NAME, opts.cwd);
  const args = prompt ? [` ${prompt}`, "--dangerously-load-development-channels", CHANNEL_REF, "--plugin-dir", PLUGIN_ROOT] : ["--dangerously-load-development-channels", CHANNEL_REF, "--plugin-dir", PLUGIN_ROOT];
  args.push(...skillPluginArgs(opts.skills), ...ownRecordArgs(opts.workspaceRoot));
  args.push("--allowedTools", "WebFetch(domain:github.com),WebFetch(domain:raw.githubusercontent.com)");
  if (opts.cwd !== void 0) args.push("--allowedTools", [...UNASKED_TOOLS].map((tool) => COTAL_TOOL + tool).join(","));
  const mcpServers = { ...shared, [MCP_SERVER_NAME]: { command: "node", args: ["--optimize-for-size", "--max-semi-space-size=1", SEAT_ENTRY] } };
  const agentFile = opts.configPath ? resolve(opts.configPath) : void 0;
  const def = agentFile ? loadAgentFile(agentFile) : void 0;
  if (opts.model) assertServableModel(opts.model);
  const passthrough = connectorLaunchOptions("claude", opts.launchOptions).filter(([k]) => k !== "seat-mode").map(([k, v]) => [k, String(v)]);
  const chosen = modelFlags(opts, passthrough);
  const fieldArgs = launchFieldArgs(opts, passthrough);
  const approvedSnapshot = captureClaudeSavedSessionFork(opts);
  if (opts.resumeSource?.snapshot !== void 0) assertForkPackage(ISOLATED_SESSION_HELPER);
  const retainedPath = reopenClaudePickerFork(opts, env);
  const reopen = managed && (opts.reopenSession !== void 0 || opts.continueSession !== void 0) ? managedReopenArgs(opts, env) : reopenArgs(opts, env);
  const build = (reopen2) => finishClaudeLaunch({
    opts,
    managed,
    env,
    args,
    artifacts,
    chosen,
    fieldArgs,
    passthrough,
    shared,
    mcpServers,
    exclusive,
    agentFile,
    def,
    binary,
    approvedSnapshot,
    retainedPath,
    reopen: reopen2
  });
  return reopen instanceof Promise ? reopen.then(build) : build(reopen);
}
function finishClaudeLaunch(state) {
  const {
    opts,
    managed,
    env,
    args,
    artifacts,
    chosen,
    fieldArgs,
    passthrough,
    shared,
    mcpServers,
    exclusive,
    agentFile,
    def,
    binary,
    approvedSnapshot,
    retainedPath,
    reopen
  } = state;
  if (opts.validateOnly) return { command: "", args: [] };
  const control = controlEndpoint(opts.space, opts.name, artifacts);
  try {
    env.COTAL_CONTROL_SOCKET = control.path;
    const images = imageFolder(artifacts);
    Object.assign(env, images.env);
    args.push(...images.args);
    Object.assign(env, materialEnv({ creds: opts.creds, servers: opts.servers, control, eventsRequired: opts.eventsRequired, eventPayloads: opts.eventPayloads, askPermissions: opts.askPermissions, reasoningEvents: opts.reasoningEvents, userAuth: opts.userAuth }, artifacts));
    Object.assign(env, firstCommandEnv(opts.firstCommand, artifacts));
    const saved = seatMcpLaunch({
      workspaceRoot: opts.workspaceRoot,
      lifecycleUid: opts.lifecycleUid,
      envAllow: opts.envAllow,
      childEnv: env,
      exclusive: exclusive || passthrough.some(([k]) => k === "strict-mcp-config"),
      consent: opts.mcpFromCloud === true,
      operator: Object.keys(mcpServers)
    }, artifacts);
    if (saved) {
      args.push(...saved.args);
      Object.assign(env, saved.env);
    }
    pushMcpConfigArgs(args, artifacts, shared, mcpServers, exclusive);
    if (agentFile) env.COTAL_AGENT_FILE = agentFile;
    if (opts.skills?.dir !== void 0) env.COTAL_STANDING_AT_START = writeLaunchArtifact(artifacts, "cotal-claude-standing-", "standing.md", seatGuidance(env) ?? "");
    args.push("--append-system-prompt-file", writeLaunchArtifact(artifacts, "cotal-claude-persona-", "persona.md", launchSystemText(opts, def, env)));
    args.push(...chosen.args);
    Object.assign(env, chosen.env);
    if (opts.resume && opts.resumeFromHandle !== true && retainedPath === void 0) args.push("--resume", opts.resume, "--fork-session");
    args.push(...reopen);
    if (opts.carried) Object.assign(env, placeCarried(opts.carried.home, opts.carried.transcript, opts.resume, opts.carried.cwd, mcpServers[MCP_SERVER_NAME]));
    args.push(...fieldArgs);
    for (const [k, val] of passthrough) {
      if (val === "") args.push(`--${k}`);
      else args.push(`--${k}`, val);
    }
    const finish = (fork) => {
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
        ...opts.once ? { confirmNotice: `messages from ${CHANNEL_REF} inject directly in this session` } : {},
        confirmReady: CLAUDE_READY_TEXTS,
        confirmBlockers: CLAUDE_STARTUP_BLOCKERS,
        ...opts.cwd ? { confirmBefore: CLAUDE_WORKSPACE_TRUST_REPLIES } : {},
        control,
        ...pin.sessionStatePath ? { sessionStatePath: pin.sessionStatePath } : {},
        ...opts.carried ? { resumeRecordPath: carriedForkRecord(opts.carried.home) } : {},
        ...fork ? { resumeRecordSource: fork.ref } : {},
        ...artifacts.length > 0 ? { artifacts } : {}
      };
    };
    if (opts.resumeFromHandle !== true) return finish();
    const received = typeof approvedSnapshot === "object" && approvedSnapshot.recordedCwd !== void 0 ? approvedSnapshot : void 0;
    if (managed && (approvedSnapshot === void 0 || received))
      return retainClaudeLocalForkInChild(opts, env, received).then(finish).catch(cleanFailedLaunch);
    return finish(retainClaudePickerFork(opts, env, ISOLATED_SESSION_HELPER, approvedSnapshot));
  } catch (e) {
    return cleanFailedLaunch(e);
  }
  function cleanFailedLaunch(error) {
    discardLaunchArtifacts(artifacts);
    throw error;
  }
}
registry.register(claudeConnector);
export {
  CLAUDE_PROVIDER_KEYS,
  claudeConnector
};
