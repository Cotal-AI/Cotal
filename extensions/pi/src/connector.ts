import { randomBytes, randomUUID } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  mkSecretDir,
  loadAgentFile,
  registry,
  writeLaunchArtifact,
  type Connector,
  type LaunchOpts,
  type LaunchSpec,
  type ModelCatalog,
  type ModelCatalogOpts,
  type ModelInfo,
} from "@cotal-ai/core";
import {
  aclEnv,
  nameEnv,
  connectorLaunchOptions,
  controlEndpoint,
  eventChannel,
  launchArmsEvents,
  firstCommandEnv,
  launchEnv,
  materialEnv,
  launchSkillLinks,
  skillsEnv,
} from "@cotal-ai/connector-core";
import { piCommandCatalog } from "./command-catalog.js";
import { PI_THINKING_LEVELS } from "./model-switch.js";
import { readLevels } from "./model-levels.js";
import { managedWindowsPi, selectPiInstall, UNCONFIRMED } from "./pi-install.js";
import { askLaunchRefusal, PI_FIXED_OPTIONS } from "./options.js";
import { askPi, type PiAsk, type PiRpcResponse } from "./rpc-once.js";
import { approvedPiSnapshot, approvedPiSource, checkPiResumeSource, listPiSavedSessions } from "./saved-sessions.js";

const DIST = new URL(import.meta.url.includes("/dist/") ? "./" : "../dist/", import.meta.url);
const SPAWN_ENTRY = fileURLToPath(new URL("spawn-entry.js", DIST));
const SPAWN_DISCOVERY = fileURLToPath(new URL("spawn-discovery.js", DIST));

function preloadDiscovery(env: Record<string, string>): void {
  const key = process.platform === "win32"
    ? Object.keys(env).find((name) => name.toUpperCase() === "NODE_OPTIONS") ?? "NODE_OPTIONS"
    : "NODE_OPTIONS";
  const preload = `--import=${pathToFileURL(realpathSync(SPAWN_DISCOVERY)).href}`;
  env[key] = env[key] ? `${preload} ${env[key]}` : preload;
}

export const PI_PROVIDER_KEYS = [
  "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY",
  "OPENCODE_API_KEY", "GEMINI_API_KEY", "GOOGLE_CLOUD_API_KEY", "GROQ_API_KEY",
  "CEREBRAS_API_KEY", "DEEPSEEK_API_KEY", "MISTRAL_API_KEY", "XAI_API_KEY", "ZAI_API_KEY",
  "ZAI_CODING_CN_API_KEY", "MINIMAX_API_KEY", "MINIMAX_CN_API_KEY", "MOONSHOT_API_KEY",
  "FIREWORKS_API_KEY", "TOGETHER_API_KEY", "NVIDIA_API_KEY", "KIMI_API_KEY", "HF_TOKEN",
  "COPILOT_GITHUB_TOKEN", "AI_GATEWAY_API_KEY", "CLOUDFLARE_API_KEY", "XIAOMI_API_KEY",
  "XIAOMI_TOKEN_PLAN_CN_API_KEY", "XIAOMI_TOKEN_PLAN_AMS_API_KEY", "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
] as const;

const refused = (command: string, reply: PiRpcResponse): string =>
  `pi refused ${command}: ${typeof reply.error === "string" ? reply.error : "no reason given"}`;

type ListedModel = { provider?: unknown; id?: unknown; name?: unknown; reasoning?: unknown; thinkingLevelMap?: unknown };

/** The model descriptors pi lists. This is the only command the read sends: selecting a model makes pi
 *  save it as the person's default, and nothing here reads a model by selecting it. */
async function listedModels(ask: PiAsk): Promise<ListedModel[]> {
  const reply = await ask({ type: "get_available_models" });
  if (reply.success !== true) throw new Error(refused("get_available_models", reply));
  const entries = reply.data?.models;
  if (!Array.isArray(entries)) throw new Error("pi answered get_available_models without a models list");
  return entries as ListedModel[];
}

/** How long an empty answer waits before pi is asked once more: a pi that has not finished reading its
 *  providers can answer with a list that is empty only so far. */
const EMPTY_RECHECK_MS = 750;

/** The models pi lists, once each by `provider/id`, the form pi's `--model` takes, so a model offered by
 *  two providers stays two choices and a pair pi lists twice is one. A list that is empty twice in a row
 *  is an empty list; any failure throws, and the manager reports a failed read. */
async function piModels(ask: PiAsk): Promise<(ListedModel & { provider: string; id: string })[]> {
  let entries = await listedModels(ask);
  if (entries.length === 0) {
    await new Promise((done) => setTimeout(done, EMPTY_RECHECK_MS));
    entries = await listedModels(ask);
  }
  const seen = new Set<string>();
  const models: (ListedModel & { provider: string; id: string })[] = [];
  for (const m of entries) {
    if (typeof m?.provider !== "string" || !m.provider || typeof m.id !== "string" || !m.id)
      throw new Error("pi answered get_available_models with a model that has no provider or id");
    if (seen.has(`${m.provider}/${m.id}`)) continue;
    seen.add(`${m.provider}/${m.id}`);
    models.push({ ...m, provider: m.provider, id: m.id });
  }
  return models;
}

export async function listPiModels(opts: ModelCatalogOpts = {}): Promise<ModelCatalog> {
  // `--offline` skips startup network work, such as an OAuth refresh that stopping pi mid-request would lose.
  // The spawn.env names a launch gets, such as PI_CODING_AGENT_DIR, so pi lists what a seat reaches.
  const env = launchEnv({ providerKeys: PI_PROVIDER_KEYS, envAllow: opts.envAllow, path: opts.resolvedPath });
  const bin = opts.resolvedBinaries?.pi ?? "pi";
  // The installation is read before pi is asked and again once the levels are read: a launcher can select another release in between, and
  // models from one release are never paired with the levels of another.
  const selected = selectPiInstall(bin);
  const answer = await askPi({ bin, args: ["--no-session", "--offline"], env, boundMs: 6_000 }, piModels);
  if ("failed" in answer) throw new Error(answer.failed);
  // A model's variants are the thinking levels pi lists for it, so the catalog offers what pi itself would run.
  const read = await readLevels(bin, answer.reply, selected, opts.resolvedPath);
  const after = selectPiInstall(bin);
  const held = "why" in selected || ("stamp" in after && after.stamp === selected.stamp);
  const levels = held ? read.levels : answer.reply.map(() => ({ why: UNCONFIRMED }));
  const reasons = new Set<string>();
  const models: ModelInfo[] = answer.reply.map((m, at) => {
    const listed = levels[at]!;
    if ("why" in listed) reasons.add(listed.why);
    return {
      id: `${m.provider}/${m.id}`,
      provider: m.provider,
      ...(typeof m.name === "string" && m.name ? { name: m.name } : {}),
      ...(!("why" in listed) && listed.length ? { variants: listed.map((name) => ({ name })) } : {}),
    };
  });
  const unlisted = reasons.size ? ` (thinking levels not listed: ${[...reasons].join("; ")})` : "";
  return { source: `pi --mode rpc get_available_models${unlisted}`, models };
}

export const piConnector: Connector = {
  kind: "connector",
  name: "pi",
  staticManagerInstanceRoutes: true,
  requires: ["pi"],
  setup: { kind: "connector-setup", name: "pi" },
  // pi runs on Node; its installer installs Node itself only after asking in a terminal.
  install: {
    title: "pi",
    maker: "Earendil",
    installers: {
      darwin: { script: "https://pi.dev/install.sh", shell: "sh", binDir: "~/.pi/agent/bin", needs: ["node", "npm"] },
      linux: { script: "https://pi.dev/install.sh", shell: "sh", binDir: "~/.pi/agent/bin", needs: ["node", "npm"] },
      win32: { script: "https://pi.dev/install.ps1", binDir: "%USERPROFILE%\\.pi\\agent\\bin", needs: ["node", "npm"] },
    },
    update: {
      darwin: { kind: "command", argv: ["pi", "update"] },
      linux: { kind: "command", argv: ["pi", "update"] },
      win32: { kind: "command", argv: ["pi", "update"] },
    },
    // What the installer's own uninstall deletes. The folder around it holds the person's sign-in, settings and sessions.
    remove: {
      darwin: { kind: "paths", paths: ["~/.pi/agent/bin/pi", "~/.pi/agent/install"] },
      linux: { kind: "paths", paths: ["~/.pi/agent/bin/pi", "~/.pi/agent/install"] },
      win32: { kind: "paths", paths: [...["pi", "pi.cmd", "pi.ps1", "pi-launcher.js"].map(file => `%USERPROFILE%\\.pi\\agent\\bin\\${file}`), "%USERPROFILE%\\.pi\\agent\\install"] },
    },
  },
  supportsResume: true,
  sessions: { list: listPiSavedSessions },
  // A live seat can be forked into a new one through the Manager (fork-source.ts).
  ...(process.platform === "linux" && { supportsSnapshotFork: true as const }),
  supportsSessionContinuation: true,
  supportsSleep: true,
  confirmsSession: true,
  supportsSessionReopen: true,
  supportsPrompt: true, // pi takes the prompt as its positional initial message — see buildLaunch
  interruptKey: "\x1b", // Escape aborts the live turn ("Operation aborted")
  // The driver wakes the session for a run turn and hands a once task over at most once.
  supportsTurnRelay: true,
  supportsModelVariant: true, // variant = pi's `--thinking` level
  listModels: listPiModels,
  supportsAskPermissions: true,
  // A launch may allow the owner to turn asking off (options.ts).
  fixedOptions: PI_FIXED_OPTIONS,
  supportsReasoningEvents: true,
  prompts: true,
  // pi's extension commands and prompt templates are commands, and its skills are skills (commands.ts).
  commands: { targets: ["command", "skill"], list: (o) => piCommandCatalog(o, launchEnv({ providerKeys: PI_PROVIDER_KEYS, envAllow: o.envAllow, path: o.resolvedPath })) },
  eventChannel,
  supportsLaunchValidation: true,
  buildLaunch(opts: LaunchOpts): LaunchSpec {
    if (opts.resume?.startsWith("-"))
      throw new Error(`pi connector: cannot resume ${JSON.stringify(opts.resume)}: a session id cannot start with '-' (pi reads it as an option)`);
    if ([opts.resume, opts.continueSession, opts.reopenSession].filter(Boolean).length > 1)
      throw new Error("pi connector: resume (fork source), continueSession and reopenSession (same session) are mutually exclusive");
    if (opts.variant !== undefined && !PI_THINKING_LEVELS.includes(opts.variant))
      throw new Error(`pi connector: thinking level ${JSON.stringify(opts.variant)} is not one pi takes (${PI_THINKING_LEVELS.join(", ")})`);
    if (opts.mcpServers && Object.keys(opts.mcpServers).length > 0)
      throw new Error("pi connector: MCP tool-sharing is not implemented");
    if (connectorLaunchOptions("pi", opts.launchOptions).length > 0)
      throw new Error("pi connector: launch options (--opt / launchOptions) are not implemented");
    checkPiResumeSource(opts);
    const askRefused = askLaunchRefusal(opts.fixedOptions, opts.askPermissions === true);
    if (askRefused) throw new Error(askRefused);
    const bin = opts.resolvedBinaries?.pi ?? "pi";
    const managed = managedWindowsPi(bin);

    const persona = opts.configPath ? loadAgentFile(opts.configPath).persona : undefined;

    // The launch's artifact list (core launch-artifacts): the launcher removes every entry once the
    // child has exited.
    const artifacts: string[] = [];
    const stateRoot = opts.workspaceRoot ? join(opts.workspaceRoot, ".cotal", "pi-sessions") : undefined;
    const sessionStatePath = stateRoot ? join(stateRoot, `${opts.name}-${opts.lifecycleUid ?? "unmanaged"}.json`) : undefined;
    const env: Record<string, string> = {
      ...launchEnv({ providerKeys: PI_PROVIDER_KEYS, envAllow: opts.envAllow }),
      ...aclEnv(opts),
      COTAL_SPACE: opts.space,
      ...nameEnv(opts), ...skillsEnv(opts.skills),
    };
    // Arming is separate from the broker's publish grant. The WAL needs a stable root on restart.
    if (launchArmsEvents(opts)) {
      if (!opts.workspaceRoot)
        throw new Error("pi connector: events were requested without workspaceRoot for the durable event log");
      env.COTAL_EVENTS = "1";
    }
    // The workspace root rides with or without events (attachments are saved there); only COTAL_EVENTS arms.
    if (opts.workspaceRoot) env.COTAL_WORKSPACE_ROOT = opts.workspaceRoot;
    // The folder this seat was started in: the send tool also takes files from there.
    if (opts.cwd) env.COTAL_SEAT_CWD = opts.cwd;
    if (opts.role !== undefined) env.COTAL_ROLE = opts.role;
    if (opts.id) env.COTAL_ID = opts.id;
    if (opts.lifecycleUid) env.COTAL_LIFECYCLE_UID = opts.lifecycleUid;
    if (opts.managerInstanceId) env.COTAL_MANAGER_INSTANCE = opts.managerInstanceId;
    // A managed seat has nobody at its terminal to answer Pi's project-trust prompt. The extension
    // uses this marker to preserve Pi's saved decision, or choose untrusted for this run only when
    // Pi has none. A foreground launch omits cwd and keeps Pi's native interactive choice.
    if (opts.cwd) env.COTAL_PI_SUPERVISED_CWD = opts.cwd;
    if (opts.backfillFloor !== undefined) env.COTAL_BACKFILL_FLOOR = String(opts.backfillFloor);
    if (opts.acceptedToken) env.COTAL_ACCEPTED_TOKEN = opts.acceptedToken;
    if (opts.configPath) env.COTAL_AGENT_FILE = opts.configPath;

    const args = ["--extension", SPAWN_ENTRY];
    // One `--skill` folder that holds a link per chosen skill. pi lists each skill's name and
    // description and reads its body only when the session uses it, so nothing of a package enters
    // the prompt and nothing is written into the person's own skill folders. The folder is given even
    // when it is empty, so a skill chosen later appears after a reload.
    const skills = launchSkillLinks("pi", opts.skills);
    if (skills !== undefined) args.push("--skill", skills);
    // Operator resume is a FORK, matching LaunchOpts.resume's contract: Pi creates a new session and
    // leaves the source transcript untouched. Crash recovery is the opposite operation: reopen the
    // exact already-meshed session rather than forking it again. A fresh managed seat gets an exact
    // UUID at launch, so even an idle/no-prompt Pi has a recoverable session identity before its
    // first turn (Pi otherwise creates no session until a turn starts).
    // A manifest `continuity: exact` reopen uses `--session`, which opens an existing session and
    // exits when there is none; `--session-id` would create an empty session under the same id.
    const freshSessionId = !opts.resume && !opts.continueSession && !opts.reopenSession ? randomUUID() : undefined;
    if (freshSessionId) env.COTAL_PI_FRESH_SESSION = "1";
    // A saved-session handle forks a private copy of the approved bytes, added once launch work starts.
    if (opts.resume) { if (!opts.resumeFromHandle) args.push("--fork", opts.resume); }
    else if (opts.reopenSession) args.push("--session", opts.reopenSession);
    else if (opts.continueSession) args.push("--session-id", opts.continueSession);
    else args.push("--session-id", freshSessionId!);
    const expectedSessionId = opts.reopenSession ?? opts.continueSession ?? freshSessionId;
    if (expectedSessionId) env.COTAL_PI_EXPECTED_SESSION = expectedSessionId;
    // The auto-submitted first turn (`cotal spawn --prompt`). Pi takes it as its positional initial
    // message, which its parser reads as any bare argument, so it goes LAST, after every flag that
    // consumes a value. A message Pi's parser would misread cannot be delivered as a turn, so refuse
    // the launch rather than start a seat whose first turn silently became a flag or a file ref. The
    // refusal runs before the persona file is written, so a refused launch leaves none behind.
    const prompt = opts.prompt?.trim();
    if (prompt !== undefined) {
      if (!prompt) throw new Error("pi connector: an initial prompt was given but it is empty, there is no first turn to submit");
      if (prompt.startsWith("-") || prompt.startsWith("@"))
        throw new Error("pi connector: an initial prompt cannot start with '-' or '@' (pi reads those as an option or a file reference); reword it");
    }
    // The persona rides a private file the launcher removes once the child has exited (core
    // launch-artifacts). Cotal doesn't remove it earlier, because Pi reads it again on every resource
    // reload. Its path stays in Pi's arguments, so what the agent runs can read it.
    // Creds, broker URL and the control token ride a 0600 file; only its path is exported, and the
    // extension drops that variable once it has read it, so a shell this seat runs doesn't inherit it. Its
    // directory is an artifact, so a failed persona write below removes it too. The control endpoint
    // is minted here, after every refusal, because minting makes its socket directory.
    if (opts.validateOnly) return { command: "", args: [] };
    const command = managed ? opts.seatNode?.() ?? process.execPath : bin;
    const source = opts.resumeFromHandle ? opts.resumeSource! : undefined;
    const approved = source === undefined ? undefined
      : source.snapshot ? approvedPiSnapshot(source.snapshot, source.revision, opts.cwd!) : approvedPiSource(opts.resume!, source.revision);
    preloadDiscovery(env);
    if (managed) env.PI_MANAGED_INSTALL_ROOT = managed.install;
    if (stateRoot) mkSecretDir(stateRoot);
    if (sessionStatePath) rmSync(sessionStatePath, { force: true });
    const control = controlEndpoint(opts.space, opts.name, artifacts);
    env.COTAL_CONTROL_SOCKET = control.path;
    Object.assign(env, materialEnv({ creds: opts.creds, servers: opts.servers, control, eventsRequired: opts.eventsRequired, eventPayloads: opts.eventPayloads, askPermissions: opts.askPermissions, reasoningEvents: opts.reasoningEvents, fixedOptions: opts.fixedOptions, userAuth: opts.userAuth }, artifacts));
    Object.assign(env, firstCommandEnv(opts.firstCommand, artifacts));
    // The copy is removed with the launch's other artifacts. The seat records an opaque reference,
    // so neither the source path nor its Pi id reaches the seat's record.
    const resumeRecordSource = approved !== undefined ? `pfr1_${randomBytes(18).toString("base64url")}` : undefined;
    if (approved !== undefined) args.push("--fork", writeLaunchArtifact(artifacts, "cotal-pi-fork-", "source.jsonl", approved));
    if (persona) args.push("--append-system-prompt", writeLaunchArtifact(artifacts, "cotal-persona-", "persona.md", persona));
    if (opts.model) {
      env.COTAL_MODEL = opts.model;
      args.push("--model", opts.model);
    }
    // Its own flag, never a `:<level>` model suffix: pi reads `qwen3:high` as the model of that id
    // when one exists. Every launch passes it, a reopened session too, as `--model` is passed:
    // pi then runs the recorded launch's level rather than one changed inside the session.
    if (opts.variant !== undefined) {
      env.COTAL_VARIANT = opts.variant;
      args.push("--thinking", opts.variant);
    }
    if (prompt !== undefined) args.push(prompt);

    if (sessionStatePath) env.COTAL_PI_SESSION_STATE = sessionStatePath;
    return {
      command,
      args: managed ? [managed.program, ...args] : args,
      env,
      control,
      sessionStatePath,
      ...(resumeRecordSource ? { resumeRecordSource } : {}),
      ...(artifacts.length > 0 ? { artifacts } : {}),
    };
  },
};

registry.register(piConnector);
