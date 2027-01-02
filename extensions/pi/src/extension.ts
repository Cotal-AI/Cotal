import { basename, dirname, join } from "node:path";
import { mkSecretDir, processRuntime, writeSecretFileAtomic } from "@cotal-ai/core";
import {
  MeshAgent,
  configFromEnv,
  eventPlaneArmed,
  hasIdentity,
  startControlServer,
  type AgentConfig,
  type InboxItem,
  controlFromEnv,
  scrubLaunchMaterial,
  resolveEventsStateRoot,
  eventPlaneStopped,
  registerOnceExit,
} from "@cotal-ai/connector-core";
import type { ExtensionAPI, ExtensionContext, ProjectTrustEventResult } from "@earendil-works/pi-coding-agent";
import { PiDriver, type CotalBatchDetails, type PiContextLike } from "./driver.js";
import { registerCotalTools } from "./tools.js";
import { piBackgroundWork } from "./background-work.js";
import { readyToWrap, wrapped } from "./wrap.js";
import { PiEvents, type PiOpenRun } from "./events.js";
import { askBeforeTools } from "./approvals.js";
import { piOptionDispatcher, type AskGate } from "./options.js";
import { piCommandDispatcher, piRunsCommands, piSwitchesModels, type PiCommandHost } from "./commands.js";
import { listPiModelChoices, piModelCatalogVersion, type PiModelCustody } from "./model-choices.js";
import { piNativeControls } from "./native-controls.js";
import { createPiSteer, PI_STEER_CUSTOM_TYPE, type PiSteer, type PiSteerDetails } from "./steer.js";
import { savedProjectTrust } from "./trust.js";
import { piForkSource } from "./fork-source.js";
import { runsQualifiedPi } from "./saved-sessions.js";
import { registerPiPersonal } from "./personal.js";
import { piSeatSkills } from "./seat-skills.js";
import { piPackages } from "./pi-packages.js";

const CUSTOM_TYPE = "cotal-inbox";
const RUNTIMES = Symbol.for("cotal.pi.runtimes");

interface PiRuntime {
  config: AgentConfig;
  mesh: MeshAgent;
  driver: PiDriver;
  steer: PiSteer;
  /** Whether tool calls wait for the owner (options.ts). */
  askGate: AskGate;
  controlServer?: ReturnType<typeof startControlServer>;
  sessionId?: string;
  expectedSessionId?: string;
  events?: PiEvents;
  /** The API of the latest load, which a reload replaces. */
  commandHost?: ExtensionAPI;
  /** The context of the open session's start. It reads the live session until pi replaces it. */
  session?: ExtensionContext;
  native?: ReturnType<typeof piNativeControls>;
  skills?: ReturnType<typeof piSeatSkills>;
  supervisedCwd?: string;
}

type GlobalWithPi = typeof globalThis & { [RUNTIMES]?: Map<string, PiRuntime> };

function runtimeMap(): Map<string, PiRuntime> {
  const root = globalThis as GlobalWithPi;
  return (root[RUNTIMES] ??= new Map());
}

/** A signed-in seat has no id of its own, so its name stands in, for a config and for the launch env. */
const runtimeKey = (space: string, id: string | undefined, name: string): string => `${space}\0${id || name}`;

function asContext(context: ExtensionContext): PiContextLike {
  return context;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content ?? "");
  return content
    .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
}

function sessionStatePath(): string | undefined {
  const explicit = process.env.COTAL_PI_SESSION_STATE?.trim();
  if (explicit) return explicit;
  // Upgrade path for seats launched before COTAL_PI_SESSION_STATE existed. Managed Pi receives the
  // persona path and lifecycle UID; from <root>/.cotal/agents/<name>.md the same lifecycle-keyed
  // state path is derivable without selecting a newest session.
  const agentFile = process.env.COTAL_AGENT_FILE?.trim();
  const name = process.env.COTAL_NAME?.trim();
  const lifecycleUid = process.env.COTAL_LIFECYCLE_UID?.trim();
  const agentsDir = agentFile ? dirname(agentFile) : "";
  const cotalDir = agentsDir ? dirname(agentsDir) : "";
  if (!agentFile || !name || !lifecycleUid || basename(agentsDir) !== "agents" || basename(cotalDir) !== ".cotal")
    return undefined;
  return join(cotalDir, "pi-sessions", `${name}-${lifecycleUid}.json`);
}

export function persistSessionId(sessionId: string, status: "running" | "quit" = "running"): void {
  const path = sessionStatePath();
  if (!path) return;
  mkSecretDir(dirname(path));
  writeSecretFileAtomic(path, `${JSON.stringify({ version: 1, sessionId, status })}\n`);
}

export function persistProjectTrustPrompt(cwd: string): void {
  const path = sessionStatePath();
  if (!path) return;
  mkSecretDir(dirname(path));
  writeSecretFileAtomic(path, `${JSON.stringify({
    version: 2,
    connector: "pi",
    status: "prompt",
    prompt: "Trust project folder?",
    cwd,
  })}\n`);
}

/** Preserve Pi's own saved decision. With none, a supervised seat chooses untrusted for this run
 * only, because nobody is present to approve project code at its terminal. */
export async function supervisedProjectTrust(cwd: string): Promise<ProjectTrustEventResult> {
  const decision = await savedProjectTrust(cwd);
  if (decision === true) return { trusted: "undecided" };
  if (decision === false) {
    console.error(
      `[cotal-pi/trust] Project resources in ${cwd} were skipped because Pi's saved trust decision denies this directory. ` +
      `Run pi once there in a foreground terminal to review or change trust.`,
    );
    return { trusted: "undecided" };
  }
  persistProjectTrustPrompt(cwd);
  console.error(
    `[cotal-pi/trust] Project resources in ${cwd} were skipped because this supervised seat has no saved Pi trust decision. ` +
    `Run pi once in that directory in a foreground terminal to review and save trust.`,
  );
  return { trusted: "no" };
}

function createRuntime(
  config: AgentConfig, control: ReturnType<typeof controlFromEnv>, piVersion: string,
  custody?: PiModelCustody,
  /** The directory a supervised launch started this seat in, when launched by a Manager. */
  supervisedCwd?: string,
  eventsArmed = false,
): PiRuntime {
  let runtime: PiRuntime | undefined;
  // The seat's one session setting, asking before tools (options.ts), held across reloads.
  const askGate: AskGate = { asking: config.askPermissions === true };
  const options = piOptionDispatcher({
    gate: askGate, launchedAsking: config.askPermissions === true, fixed: config.fixedOptions, policed: config.modelPolicy,
    deskServed: () => runtime?.mesh.prompts !== undefined,
  });
  const steer: PiSteer = createPiSteer({
    armed: eventsArmed,
    openRun: (): PiOpenRun | undefined => runtime?.events?.openRun(),
    activeTurn: (): object | undefined => driver.activeTurn,
    send: (msg): void => {
      const host = runtime?.commandHost;
      if (!host) throw new Error("pi host is not bound");
      host.sendMessage(msg, { triggerTurn: true, deliverAs: "steer" });
    },
  });
  const native: ReturnType<typeof piNativeControls> | undefined = piSwitchesModels(piVersion) ? piNativeControls({
    host: () => runtime?.commandHost,
    context: () => runtime?.session,
    idle: (): boolean => driver.forkIdle && !steer.pending,
    custody,
  }) : undefined;
  const commands = piCommandDispatcher({
    host: () => runtime?.commandHost as unknown as PiCommandHost | undefined,
    turns: (): PiDriver => driver,
    session: () => runtime?.session,
    commands: piRunsCommands(piVersion),
    models: piSwitchesModels(piVersion),
    onNativeChanged: (): void => { native?.changed(); },
  });
  const listModelChoices = piModelCatalogVersion(piVersion)
    ? (signal: AbortSignal) => listPiModelChoices(() => runtime?.session, custody, signal) : undefined;
  const mesh: MeshAgent = new MeshAgent(config, undefined, {
    commands: { ...commands, steer: steer.dispatcher, options, native, ...(listModelChoices ? { listModelChoices } : {}) },
  });
  const driver: PiDriver = new PiDriver(mesh, undefined, (): boolean => steer.pending, () => runtime?.skills);
  runtime = {
    config,
    mesh,
    driver,
    steer,
    askGate,
    native,
    supervisedCwd,
    skills: piSeatSkills(piVersion, () => runtime?.commandHost, () => runtime?.session, () => driver.skillIdle),
  };

  mesh.on("incoming", () => driver.onIncoming());
  mesh.on("wake", () => driver.onWake());
  mesh.on("command", () => driver.onCommand());
  mesh.on("mention-wake", (item: InboxItem) => driver.onMentionWake(item));
  mesh.start();
  runtime.skills?.start();
  // A once seat that must end itself, because its task's handoff could not be reported, quits Pi the
  // way the manager's own stop does.
  registerOnceExit(() => driver.requestShutdown());

  if (control) {
    runtime.controlServer = startControlServer(
      mesh,
      control,
      async () => ({ ok: false, error: "pi uses in-process lifecycle events; only control operations are supported" }),
      {
        fatalBind: true,
        onShutdown: () => driver.requestShutdown(),
        onSession: () => runtime?.sessionId,
        sessionConfirmed: () => openSessionId(runtime) === runtime?.sessionId,
        onSleepCheck: (asked) => {
          if (!asked) return undefined;
          const sessionId = runtime?.session?.sessionManager.getSessionId().trim() || runtime?.sessionId?.trim();
          const reason = sessionId ? driver.sleepRefusal : "Pi session is not ready";
          if (!sessionId || reason) return { ok: false, reason: reason ?? "Pi session is not ready" };
          const sessionFile = runtime?.session?.sessionManager.getSessionFile()?.trim() || undefined;
          return { ok: true, sessionId, ...(sessionFile ? { sessionFile } : {}), background: piBackgroundWork(runtime?.commandHost, "cotal_inbox") };
        },
        onQuiesce: () => {
          const sessionId = runtime?.session?.sessionManager.getSessionId().trim() || runtime?.sessionId?.trim();
          if (!sessionId) return { ok: false, reason: "Pi session is not ready" };
          const sessionFile = runtime?.session?.sessionManager.getSessionFile()?.trim() || undefined;
          const gated = driver.quiesce(() => persistSessionId(sessionId));
          if (!gated.ok) return gated;
          runtime.sessionId = sessionId;
          return { ok: true, sessionId, ...(sessionFile ? { sessionFile } : {}) };
        },
        onUnquiesce: () => driver.unquiesce(),
        // A live seat can be forked into a new one through the Manager (fork-source.ts).
        ...(process.platform === "linux" && runsQualifiedPi() && { onForkSource: piForkSource({
          directory: () => supervisedCwd ?? runtime?.session?.sessionManager.getCwd() ?? runtime?.session?.cwd,
          sessionFile: () => runtime?.session?.sessionManager.getSessionFile()?.trim() || undefined,
          idle: () => driver.forkIdle,
          runtimeId: () => processRuntime(config.lifecycleUid).id,
        }) }),
      },
    );
  }
  return runtime;
}

/** The id Pi itself gives for the session it has open, or undefined between two sessions. */
function openSessionId(runtime: PiRuntime | undefined): string | undefined {
  try { return runtime?.session?.sessionManager.getSessionId(); } catch { return undefined; }
}

/** Load Cotal into the operator's Pi. `entry` is the file that Pi loaded, where that isn't this one. */
export default async function cotalMesh(pi: ExtensionAPI, opts?: { piVersion?: string; entry?: string }): Promise<void> {
  if (!hasIdentity()) return registerPiPersonal(pi, opts?.entry ?? import.meta.url);
  if (typeof pi.sendMessage !== "function" || typeof pi.registerMessageRenderer !== "function" || typeof pi.on !== "function") {
    throw new Error("pi connector: this Pi version lacks the required custom-message lifecycle API (requires Pi 0.79.10)");
  }

  const runtimes = runtimeMap();
  // Managed launches retain these non-secret identity fields after their one-shot material is
  // scrubbed. Reload must reuse that authenticated runtime before reading launch-only inputs.
  let runtime = runtimes.get(runtimeKey(process.env.COTAL_SPACE?.trim() ?? "", process.env.COTAL_ID?.trim(), process.env.COTAL_NAME?.trim() ?? ""));
  const config = runtime?.config ?? configFromEnv();
  const eventsEnabled = eventPlaneArmed(config);
  if (eventsEnabled) resolveEventsStateRoot(process.env);
  // CLI startup opens/creates/forks the session BEFORE extension factories run, so the first
  // session_start may already be past. Pi publishes the active id through PI_SESSION_ID for exactly
  // this host-integration case. Later in-process /resume/new/fork transitions are captured by the
  // session_start handler below.
  const startupSessionId = process.env.PI_SESSION_ID?.trim() || undefined;
  const expectedSessionId = process.env.COTAL_PI_EXPECTED_SESSION?.trim() || undefined;
  const freshManagedSession = process.env.COTAL_PI_FRESH_SESSION === "1";
  const supervisedCwd = runtime?.supervisedCwd ?? (process.env.COTAL_PI_SUPERVISED_CWD?.trim() || undefined);
  delete process.env.COTAL_PI_FRESH_SESSION;
  delete process.env.COTAL_PI_EXPECTED_SESSION;
  delete process.env.COTAL_PI_SUPERVISED_CWD;
  // Only a new runtime needs the one-shot control key and version. A reload retains its existing listener.
  const control = runtime ? undefined : controlFromEnv();
  // Both readers are done, so the pointer to the launch material has none left. Dropping it here is
  // what keeps it out of the environment of every shell command, build and tool this seat runs.
  scrubLaunchMaterial();
  config.connector = "pi";
  const key = runtimeKey(config.space, config.id, config.name);
  runtime ??= runtimes.get(key);
  if (!runtime) {
    // Pi has no API that reports its version, so it is read from Pi's own module, which Pi's loader
    // resolves to itself. A copy installed beside this extension, as in this repo's checkout, wins
    // over that, so there the version is the copy's.
    const { VERSION } = await piPackages().codingAgent();
    const pinnedId = expectedSessionId ?? (supervisedCwd ? startupSessionId : undefined);
    const custody: PiModelCustody | undefined = config.lifecycleUid && control && supervisedCwd
      ? { ...(pinnedId ? { id: pinnedId } : {}), cwd: supervisedCwd } : undefined;
    runtime = createRuntime(config, control, opts?.piVersion ?? VERSION, custody, supervisedCwd, eventsEnabled);
    runtimes.set(key, runtime);
  }
  if (eventsEnabled) {
    runtime.events ??= new PiEvents(runtime.mesh, config.space, eventPlaneStopped({ log: (line) => console.error(`Pi ${line}`) }), config.eventPayloadsWithheld, config.reasoningEvents);
  }
  runtime.expectedSessionId = expectedSessionId;
  if (startupSessionId) {
    if (expectedSessionId && startupSessionId !== expectedSessionId)
      throw new Error(`pi connector: expected startup session ${expectedSessionId}, host opened ${startupSessionId}`);
    runtime.sessionId = startupSessionId;
    runtime.expectedSessionId = undefined;
    persistSessionId(startupSessionId);
  }
  runtime.driver.bind(pi);
  runtime.commandHost = pi;
  if (runtime.native) watchPiNativeChanges(pi, runtime.native);
  await readyToWrap();
  registerCotalTools(pi, runtime.mesh, runtime.config);
  // Every load hooks the gate; it asks while the launch or the owner's set-option turned it on.
  askBeforeTools(pi, () => runtime.mesh.prompts, runtime.askGate);
  pi.registerMessageRenderer<CotalBatchDetails>(CUSTOM_TYPE, (message) => wrapped(messageText(message.content)));
  pi.registerMessageRenderer<PiSteerDetails>(PI_STEER_CUSTOM_TYPE, (message) => wrapped(messageText(message.content)));
  bindSessionHooks(pi, runtime, { freshManagedSession, startupSessionId, expectedSessionId, supervisedCwd, key, runtimes });
}

function bindSessionHooks(
  pi: ExtensionAPI,
  runtime: PiRuntime,
  startup: {
    freshManagedSession: boolean;
    startupSessionId?: string;
    expectedSessionId?: string;
    supervisedCwd?: string;
    key: string;
    runtimes: Map<string, PiRuntime>;
  },
): void {
  const { freshManagedSession, startupSessionId, expectedSessionId, supervisedCwd, key, runtimes } = startup;
  if (supervisedCwd) {
    pi.on("project_trust", (event) => supervisedProjectTrust(event.cwd));
  }

  pi.on("session_start", async (_event, context) => {
    runtime.session = context;
    runtime.native?.bind(context);
    const previous = runtime.sessionId;
    runtime.sessionId = context.sessionManager.getSessionId();
    if (runtime.expectedSessionId && runtime.sessionId !== runtime.expectedSessionId)
      throw new Error(`pi connector: expected session ${runtime.expectedSessionId}, host opened ${runtime.sessionId}`);
    runtime.expectedSessionId = undefined;
    persistSessionId(runtime.sessionId);
    await runtime.events?.start(runtime.sessionId, context.sessionManager.getSessionFile(),
      _event.reason === "new" || _event.reason === "fork" ||
      (_event.reason === "startup" && (freshManagedSession || !startupSessionId && !expectedSessionId)));
    runtime.skills?.started();
    // A person can resume the session that is open, and that one still holds what it was sent.
    runtime.driver.onSessionStart(asContext(context), _event.reason !== "startup" && _event.reason !== "reload" && runtime.sessionId !== previous);
  });
  pi.on("agent_start", async (_event, context) => {
    runtime.mesh.noteActivity();
    runtime.driver.onAgentStart(asContext(context));
    await runtime.events?.start(context.sessionManager.getSessionId(), context.sessionManager.getSessionFile(),
      freshManagedSession || !startupSessionId && !expectedSessionId);
  });
  pi.on("message_start", (event) => {
    runtime.steer.onMessageStart(event.message, runtime.driver.activeTurn);
    runtime.driver.onMessageStart(event.message);
  });
  pi.on("message_update", (event) => {
    const update = event.assistantMessageEvent;
    if ((update.type === "text_delta" || update.type === "thinking_delta" || update.type === "toolcall_delta") && update.delta.length > 0)
      runtime.mesh.noteActivity();
    runtime.events?.delta(update, runtime.driver.activeTurn);
  });
  // Pi saves the message after its extensions see message_end, so that hook cannot read it yet.
  pi.on("message_end", () => runtime.events?.settle());
  /** Read what Pi has saved so far onto the event plane. */
  const readSaved = (context: ExtensionContext, turn?: object): void => {
    runtime.events?.noteRunTurn(context.sessionManager.getLeafId() ?? undefined, turn);
    runtime.events?.start(context.sessionManager.getSessionId(), context.sessionManager.getSessionFile());
    runtime.events?.flush(context.sessionManager.getSessionId(), context.sessionManager.getSessionFile());
  };
  pi.on("context", (event) => runtime.driver.onContext(event.messages));
  pi.on("after_provider_response", (event) => runtime.driver.onProviderResponse(event.status));
  // Pi saves a reply before it runs the reply's tools, so its tool calls show while they run.
  pi.on("tool_execution_start", (event, context) => {
    runtime.mesh.noteActivity();
    runtime.driver.onToolStart(event.toolName);
    readSaved(context, runtime.driver.activeTurn);
  });
  pi.on("tool_execution_update", () => runtime.mesh.noteActivity());
  pi.on("tool_execution_end", () => {
    runtime.mesh.noteActivity();
    runtime.driver.onToolEnd();
  });
  pi.on("session_before_compact", (event) => runtime.driver.onBeforeCompact(event.reason, event.willRetry));
  pi.on("agent_end", (event, context) => {
    runtime.steer.onAgentEnd();
    runtime.driver.onAgentEnd(event.messages, asContext(context));
    runtime.events?.finishTurn(context.sessionManager.getSessionId(), context.sessionManager.getSessionFile());
  });
  pi.on("turn_end", (event, context) => {
    const turn = runtime.driver.activeTurn;
    const stopReason = (event.message as { stopReason?: string } | undefined)?.stopReason;
    const aborted = context.signal?.aborted === true;
    runtime.steer.onTurnBoundary(turn, stopReason, aborted);
    const continuing = !aborted && stopReason !== "error" && stopReason !== "aborted" &&
      (stopReason === "toolUse" || runtime.steer.pending || runtime.driver.hasUnstartedBatch || context.hasPendingMessages?.() === true);
    const leafId = continuing ? context.sessionManager.getLeafId() : undefined;
    if (leafId) runtime.events?.noteContinuedEntry(leafId);
    readSaved(context, turn);
    runtime.native?.changed();
  });
  pi.on("session_shutdown", async (event, context) => {
    if (event.reason === "quit") runtime.skills?.stop();
    runtime.steer.onAgentEnd();
    runtime.session = undefined;
    runtime.native?.changed();
    runtime.driver.onSessionShutdown();
    runtime.events?.flush(context.sessionManager.getSessionId(), context.sessionManager.getSessionFile());
    await runtime.events?.shutdown();
    if (event.reason !== "quit") return;
    if (runtime.sessionId) persistSessionId(runtime.sessionId, "quit");
    await runtime.driver.quit();
    try {
      runtime.controlServer?.close();
    } catch {
      // The server may already be closing after the manager's shutdown request.
    }
    await runtime.mesh.stop().catch(() => {});
    runtimes.delete(key);
  });
}

function watchPiNativeChanges(pi: ExtensionAPI, native: ReturnType<typeof piNativeControls>): void {
  // The pinned extension type predates this event. Native controls require pi 0.84.3 or later.
  const nativeEvents = pi as unknown as { on(event: "session_info_changed", listener: () => void): void };
  nativeEvents.on("session_info_changed", () => native.changed());
  pi.on("session_tree", () => native.changed());
  pi.on("session_compact", () => native.changed());
  pi.on("resources_discover", () => native.changed());
}
