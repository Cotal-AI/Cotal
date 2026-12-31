import { spawnSync } from "node:child_process";
import { carriedForkRecord, placeCarriedTranscript, refuseUnsignedCarry } from "./carried.js";
import { skillPluginArgs } from "./skill-plugins.js";
import { ownRecordArgs } from "./own-records.js";
import { seatMcpLaunch } from "./seat-mcp-launch.js";
import { join, resolve } from "node:path";
import { discardLaunchArtifacts, loadAgentFile, writeLaunchArtifact, type FullAccessLaunch, type LaunchOpts, type LaunchSpec, type SeatModeInfo, type SeatModeOpts } from "@cotal-ai/core";
import { aclEnv, controlEndpoint, firstCommandEnv, launchArmsEvents, launchEnv, materialEnv, mcpServerEnvKeys, nameEnv, npmProgram, skillsEnv } from "@cotal-ai/connector-core";
import { modeSettings } from "./launch-fields.js";
import { CLAUDE_EFFORT_LEVELS } from "./models.js";
import { programPath } from "./once-exit.js";
import { CLAUDE_PROVIDER_KEYS } from "./provider-keys.js";
import { STRUCTURED_FLOOR, structuredArgs, structuredVersionRefusal } from "./structured-transport.js";
import { claudeOnboarding, claudeProfile, folderRestricts, folderTrust } from "./structured-trust.js";
import { claudeNamingLaunchEnv } from "./naming.js";
import { reopenArgs } from "./session-reopen.js";
import { pinSession } from "./session-state.js";

export const PERMISSION_MODE_ID = "permission-mode";
/** The modes a running seat can be switched between. */
export const STRUCTURED_PERMISSION_MODES = ["default", "acceptEdits", "auto", "plan"] as const;
/** Claude Code asks for nothing in it. In a terminal it shows its own warning first. A seat has none, so it only starts
 *  in this mode where the Manager decided that it may ({@link LaunchOpts.fullAccess}), and none is switched to it later. */
export const FULL_ACCESS_MODE = "bypassPermissions" as const;
export const STRUCTURED_PLAN_ENV = "COTAL_CLAUDE_STRUCTURED_PLAN";
export type ClaudePermissionMode = typeof STRUCTURED_PERMISSION_MODES[number] | typeof FULL_ACCESS_MODE;

export interface StructuredLaunchPlan {
  readonly bin: string;
  readonly args: string[];
  readonly permissionMode: ClaudePermissionMode;
  /** Where it may start instead when Claude does not offer that mode here, because nobody chose it. It asks more, never less. */
  readonly permissionFallback?: "default";
  readonly sharedServers: NonNullable<LaunchOpts["mcpServers"]>;
  readonly childEnvAllow: readonly string[];
  /** The conversation a reopen or continue keeps. A new one is named by `--session-id` in `args`. */
  readonly sessionId?: string;
  /** The first turn, sent once the seat has joined. */
  readonly prompt?: string;
  readonly model?: string;
  /** False where Claude runs without the folder's own settings, because nothing verifies that the person accepted this folder in Claude Code. */
  readonly folderSettings?: false;
  /** The instructions in the agent's own file. They go to Claude with its first request, see {@link structuredSystemText}. */
  readonly persona?: string;
}

/** What the agent is told where Claude runs without the folder's own settings. Nothing else shows it that rules are missing. */
const WITHOUT_FOLDER_SETTINGS = `Cotal couldn't verify that the person accepted this folder in Claude Code. Claude Code started without project and local settings, including their deny and ask rules, and without what else the folder brings: its CLAUDE.md and rules, skills, agents, commands, hooks and MCP servers. If your work depends on one of them, say so. The person can open Claude Code in this folder and accept it there. In a repository Cotal also asks Git which folders belong to it, so Git has to be installed. Both are checked again when you are started again.`;

/** Everything Cotal adds to Claude's system prompt, in one text. Claude keeps only one: the text its first request brings replaces the one
 *  that its arguments name, so the agent's own instructions can't travel there beside the briefing. */
export function structuredSystemText(plan: Pick<StructuredLaunchPlan, "persona" | "folderSettings">, briefing: string): string {
  return [...(plan.persona ? [plan.persona] : []), briefing, ...(plan.folderSettings === false ? [WITHOUT_FOLDER_SETTINGS] : [])].join("\n\n");
}

/** Whether a seat runs without Claude's terminal when its launch does not say. On Windows Claude draws
 *  its startup dialogs in a way a launch cannot answer, so a managed seat there does. A foreground
 *  launch names no managed folder and keeps the person's own terminal. */
function structuredByDefault(opts: Pick<FullAccessLaunch, "cwd">, platform: NodeJS.Platform): boolean {
  return platform === "win32" && opts.cwd !== undefined;
}

export function claudeSeatMode(opts: FullAccessLaunch, platform: NodeJS.Platform = process.platform): "interactive" | "structured" {
  if (opts.claudeSeatMode === "first-run-structured" || opts.claudeSeatMode === "structured") return "structured";
  const value = opts.launchOptions?.["seat-mode"];
  if (value === undefined) return structuredByDefault(opts, platform) ? "structured" : "interactive";
  if (value === "interactive" || value === "structured") return value;
  throw new Error("Claude Code seat-mode must be interactive or structured.");
}

export function firstRunStructured(opts: LaunchOpts, platform = process.platform): boolean {
  if (opts.claudeSeatMode === "first-run-structured") return true;
  if (platform === "win32" || opts.claudeSeatMode !== "choose-first-run" || !opts.cwd || opts.carried || opts.resume || opts.reopenSession || opts.continueSession || opts.prompt?.trimStart().startsWith("/")
    || Object.keys(opts.launchOptions ?? {}).some(key => key !== PERMISSION_MODE_ID)) return false;
  const env = structuredChildEnv({ childEnvAllow: opts.envAllow ?? [], sharedServers: opts.mcpServers ?? {} });
  return claudeOnboarding(env) === "open" && "bin" in qualifiedBinary(opts, env);
}

/** The Claude binary when its `--version` is a 2.1.x release at or above the floor, else the reason it cannot run structured mode.
 *  On Windows the first start of a new Claude can take longer than a launch may hold the Manager, so the seat checks the version
 *  Claude itself reports as the session opens. */
function qualifiedBinary(opts: Pick<LaunchOpts, "resolvedBinaries">, env: Record<string, string>): { bin: string } | { refusal: string } {
  if (process.platform === "win32") return { bin: npmProgram(opts.resolvedBinaries?.claude ?? "claude", env) };
  const bin = programPath(opts.resolvedBinaries?.claude ?? "claude", env);
  if (!bin) return { refusal: "Claude Code was not found on this host" };
  const version = spawnSync(bin, ["--version"], { env, encoding: "utf8", timeout: 2_000, maxBuffer: 8192, windowsHide: true });
  if (version.status !== 0) return { refusal: "Claude Code did not report its version" };
  const refusal = structuredVersionRefusal(version.stdout?.trim().split(/\s/, 1)[0]);
  return refusal ? { refusal } : { bin };
}

export function claudeSeatModes(opts: SeatModeOpts = {}): readonly SeatModeInfo[] {
  const interactive: SeatModeInfo = { id: "interactive", label: "Interactive" }, structured: SeatModeInfo = { id: "structured", label: "Structured" };
  if (process.platform === "win32") return [structured, interactive];
  return "bin" in qualifiedBinary(opts, launchEnv({ path: opts.resolvedPath })) ? [interactive, structured] : [interactive];
}

export function readMode(value: unknown): ClaudePermissionMode | undefined {
  return [...STRUCTURED_PERMISSION_MODES, FULL_ACCESS_MODE].find((mode) => mode === value);
}

/** Whether a launch starts without Claude's terminal in the mode where it asks for nothing. A conversation that was sent here can't:
 *  its own Claude home holds none of the person's settings, so their deny rules would be missing. */
export function claudeNeedsFullAccess(opts: FullAccessLaunch, platform: NodeJS.Platform = process.platform): boolean {
  const needs = opts.launchOptions?.[PERMISSION_MODE_ID] === FULL_ACCESS_MODE && claudeSeatMode(opts, platform) === "structured";
  if (needs && opts.carried) throw new Error("A conversation sent from another computer starts without your own Claude Code settings, so it can't start with Full access here. Choose Auto, Ask or Auto-approve edits.");
  return needs;
}

/** The permission mode a structured launch names, or the one it starts in when it names none, and whether nobody chose it. */
export function structuredStartMode(opts: LaunchOpts): { mode: string; unchosen: boolean } {
  const named = opts.launchOptions?.[PERMISSION_MODE_ID];
  // A managed terminal seat starts in Auto, so a seat that is structured only because of its system does too.
  const unchosen = named === undefined && !opts.askPermissions && (opts.launchOptions?.["seat-mode"] === undefined || opts.claudeSeatMode === "first-run-structured");
  return { mode: named === undefined ? unchosen ? "auto" : "default" : String(named), unchosen };
}

function permission(opts: LaunchOpts): Pick<StructuredLaunchPlan, "permissionMode" | "permissionFallback"> {
  const named = opts.launchOptions?.[PERMISSION_MODE_ID];
  if (opts.askPermissions && named !== undefined) throw new Error("Use askPermissions or a structured Claude Code permission-mode, not both.");
  if (named === FULL_ACCESS_MODE && opts.fullAccess !== true) {
    throw new Error("This computer hasn't allowed Full access for this launch, and the seat has no terminal where Claude Code could ask. Choose Auto, Ask or Auto-approve edits.");
  }
  const { mode, unchosen } = structuredStartMode(opts);
  const value = readMode(mode);
  const modes = STRUCTURED_PERMISSION_MODES.join(", ");
  if (!value) throw new Error(`Structured Claude Code starts in one of these permission modes: ${modes}.`);
  const fixed = opts.fixedOptions?.[PERMISSION_MODE_ID];
  // A policy names Full access only for a seat that starts in it: nothing switches a seat to it later.
  if (fixed && (!fixed.includes(value) || fixed.some((mode) => !readMode(mode) || (mode === FULL_ACCESS_MODE && value !== mode)))) {
    throw new Error(`The structured Claude Code permission-mode policy must include its starting mode and name only ${modes}.`);
  }
  return { permissionMode: value, ...(unchosen && (!fixed || fixed.includes("default")) ? { permissionFallback: "default" } : {}) };
}

/** Whether Claude may use what the folder itself brings. Its own question about that needs a terminal, so where Cotal can't verify that the
 *  person accepted it in Claude Code, Claude starts with their own settings alone. Nothing is recorded as an answer of theirs. */
function takesFolderSettings(cwd: string, env: Record<string, string>): boolean {
  const profile = claudeProfile(env);
  if (profile === undefined) {
    throw new Error("Set CLAUDE_CONFIG_DIR to a full path before launching a structured Claude Code seat. Claude Code looks for any other path in the seat's own folder, so Cotal cannot tell which of your settings it would use.");
  }
  const trust = folderTrust(cwd, env);
  if (trust === "unreadable") {
    throw new Error(`Cotal could not read which folders you trust in Claude Code. Check that ${join(profile, ".claude.json")} can be opened and holds valid JSON, then launch again.`);
  }
  return trust === "accepted";
}

/** The first turn, or undefined. Claude reads a leading slash as one of its commands. */
function firstPrompt(opts: LaunchOpts): string | undefined {
  if (opts.prompt === undefined) return undefined;
  const prompt = opts.prompt.trim();
  if (!prompt) throw new Error("claude connector: an initial prompt was given but it is empty, there is no first turn to submit");
  if (prompt.startsWith("/")) throw new Error("A structured Claude Code seat cannot start with a slash command as its message. Launch it with that command as its first command.");
  return prompt;
}

/** Whether the seat runs only the servers its launch names. One that carries a conversation does, as in a terminal. */
function namedServersOnly(opts: LaunchOpts): boolean {
  return opts.mcpServersExclusive === true || opts.carried !== undefined;
}

function structuredPlan(opts: LaunchOpts, nativeEnv: Record<string, string>): StructuredLaunchPlan {
  if (!opts.cwd) throw new Error("A structured Claude Code seat requires a managed working directory.");
  if (opts.resume?.startsWith("-")) throw new Error(`claude connector: cannot resume ${JSON.stringify(opts.resume)}: a session id cannot start with '-' (claude reads it as an option)`);
  if (Object.keys(opts.launchOptions ?? {}).some((k) => k !== "seat-mode" && k !== PERMISSION_MODE_ID)) {
    throw new Error("Structured Claude Code accepts only seat-mode and permission-mode as native launch options. Add seat-mode=interactive to pass others.");
  }
  const prompt = firstPrompt(opts);
  if (opts.variant !== undefined && !CLAUDE_EFFORT_LEVELS.includes(opts.variant)) throw new Error("Claude Code does not support that effort level.");
  if (opts.model?.startsWith("-")) throw new Error("Claude Code model ids cannot begin with a hyphen.");
  const qualified = qualifiedBinary(opts, nativeEnv);
  if (!("bin" in qualified)) throw new Error(`Structured Claude Code requires Claude Code ${STRUCTURED_FLOOR} or a later 2.1 release: ${qualified.refusal}.`);
  const { bin } = qualified;
  if (opts.carried) refuseUnsignedCarry(nativeEnv, true);
  // The person's own Claude home answers this, also for a conversation that gets a private one.
  const folderSettings = takesFolderSettings(opts.cwd, nativeEnv);
  const { permissionMode, permissionFallback } = permission(opts);
  if (opts.claudeSeatMode === "first-run-structured" && !folderSettings && folderRestricts(opts.cwd, nativeEnv, false)) {
    throw new Error("This folder has Claude Code settings that limit what an agent may do. Open this folder in Claude Code and accept it before starting this agent.");
  }
  if (permissionMode === FULL_ACCESS_MODE && !folderSettings && folderRestricts(opts.cwd, nativeEnv, true)) {
    throw new Error("This folder has Claude Code settings that limit what an agent may do. Cotal applies them only after you accept the folder in Claude Code, and Full access doesn't start without them. Open the folder once in Claude Code and accept it, or choose another permission mode.");
  }
  const args = [...structuredArgs(), "--permission-mode", permissionMode, "--allowedTools", "mcp__cotal__*", "--disallowedTools", "EnterPlanMode,ExitPlanMode",
    "--settings", JSON.stringify({ fastMode: false, ultracode: false, ...modeSettings(opts.modes), ...(opts.reasoningEvents ? { showThinkingSummaries: true } : {}) })];
  if (opts.model) args.push("--model", opts.model);
  if (opts.variant) args.push("--effort", opts.variant);
  if (namedServersOnly(opts) || opts.claudeSeatMode === "first-run-structured" && !folderSettings) args.push("--strict-mcp-config");
  // Named servers only, so Claude's built-in browser server stays out too, whatever Claude does by default here.
  if (namedServersOnly(opts)) args.push("--no-chrome");
  if (!folderSettings) args.push("--setting-sources", "user");
  args.push(...skillPluginArgs(opts.skills), ...ownRecordArgs(opts.workspaceRoot));
  if (opts.resume !== undefined) args.push("--resume", opts.resume, "--fork-session");
  const sessionId = opts.reopenSession ?? opts.continueSession;
  return { bin, args, permissionMode, ...(permissionFallback ? { permissionFallback } : {}), sharedServers: opts.mcpServers ?? {},
    childEnvAllow: [...(opts.envAllow ?? []), ...(opts.carried ? ["CLAUDE_CODE_PROJECT_DIR_NAME"] : [])],
    ...(sessionId ? { sessionId } : {}), ...(prompt ? { prompt } : {}), ...(opts.model ? { model: opts.model } : {}), ...(folderSettings ? {} : { folderSettings }) };
}

/** Add the checked copy of the seat's saved servers to the plan's arguments and answer the env that
 *  names the seat file. The seat appends its tools config after these, so the copy comes first. */
function seatFileEnv(plan: StructuredLaunchPlan, opts: LaunchOpts, childEnv: Record<string, string>, artifacts: string[]): Record<string, string> {
  // An exclusive seat runs only the servers its launch names, so it gets no seat file.
  const saved = seatMcpLaunch({ workspaceRoot: opts.workspaceRoot, lifecycleUid: opts.lifecycleUid, envAllow: opts.envAllow, childEnv,
    exclusive: namedServersOnly(opts), consent: opts.mcpFromCloud === true,
    operator: [...Object.keys(plan.sharedServers), "cotal"] }, artifacts);
  if (!saved) return {};
  plan.args.push(...saved.args);
  return saved.env;
}

export function structuredChildEnv(plan: Pick<StructuredLaunchPlan, "childEnvAllow" | "sharedServers">, source?: NodeJS.ProcessEnv): Record<string, string> {
  const env = launchEnv({ providerKeys: CLAUDE_PROVIDER_KEYS, mcpKeys: mcpServerEnvKeys(plan.sharedServers), envAllow: plan.childEnvAllow }, source);
  for (const key of Object.keys(env)) if (key.toUpperCase().startsWith("COTAL_")) delete env[key];
  return env;
}

export function buildStructuredLaunch(opts: LaunchOpts, controller: string): LaunchSpec;
export function buildStructuredLaunch(opts: LaunchOpts, controller: string, verifyReopen: (opts: LaunchOpts, env: NodeJS.ProcessEnv) => Promise<string[]>): Promise<LaunchSpec>;
export function buildStructuredLaunch(opts: LaunchOpts, controller: string,
  verifyReopen: (opts: LaunchOpts, env: NodeJS.ProcessEnv) => string[] | Promise<string[]> = reopenArgs): LaunchSpec | Promise<LaunchSpec> {
  const env = structuredChildEnv({ childEnvAllow: opts.envAllow ?? [], sharedServers: opts.mcpServers ?? {} });
  const plan = structuredPlan(opts, env);
  // Verification refuses both a second session and a first turn beside the session it reopens.
  const reopen = verifyReopen(opts, env);
  const finish = (args: string[]) => {
    plan.args.push(...args);
    return materializeStructuredLaunch(opts, controller, env, plan);
  };
  return reopen instanceof Promise ? reopen.then(finish) : finish(reopen);
}

function materializeStructuredLaunch(opts: LaunchOpts, controller: string, env: Record<string, string>, plan: StructuredLaunchPlan): LaunchSpec {
  if (launchArmsEvents(opts) && !opts.workspaceRoot) throw new Error("Structured Claude Code needs a workspace root when session events are enabled.");
  if (opts.validateOnly) return { command: "", args: [], headless: true };
  const artifacts: string[] = [];
  try {
    const control = controlEndpoint(opts.space, opts.name, artifacts);
    const pin = pinSession(opts, plan.permissionMode, plan.sessionId);
    plan.args.push(...pin.args);
    const agentFile = opts.configPath && resolve(opts.configPath);
    const persona = agentFile ? loadAgentFile(agentFile).persona : undefined;
    const home = opts.carried && placeCarriedTranscript(opts.carried.home, opts.carried.transcript, opts.resume);
    return { command: process.execPath, args: [controller], headless: true, control, artifacts, ...(pin.sessionStatePath ? { sessionStatePath: pin.sessionStatePath } : {}),
      ...(opts.carried ? { resumeRecordPath: carriedForkRecord(opts.carried.home) } : {}), env: {
      ...env, ...home, ...pin.env, ...aclEnv(opts), ...nameEnv(opts), ...skillsEnv(opts.skills),
      ...materialEnv({ ...opts, control }, artifacts),
      ...seatFileEnv(plan, opts, env, artifacts),
      ...firstCommandEnv(opts.firstCommand, artifacts),
      ...claudeNamingLaunchEnv(opts, plan.prompt),
      [STRUCTURED_PLAN_ENV]: writeLaunchArtifact(artifacts, "cotal-claude-structured-", "plan.json", JSON.stringify({ ...plan, ...(persona ? { persona } : {}) })),
      COTAL_CONTROL_SOCKET: control.path,
      COTAL_SPACE: opts.space,
      ...(opts.role === undefined ? {} : { COTAL_ROLE: opts.role }),
      ...(opts.id ? { COTAL_ID: opts.id } : {}),
      ...(opts.lifecycleUid ? { COTAL_LIFECYCLE_UID: opts.lifecycleUid } : {}),
      ...(opts.managerInstanceId ? { COTAL_MANAGER_INSTANCE: opts.managerInstanceId } : {}),
      ...(opts.acceptedToken ? { COTAL_ACCEPTED_TOKEN: opts.acceptedToken } : {}),
      ...(opts.backfillFloor !== undefined ? { COTAL_BACKFILL_FLOOR: String(opts.backfillFloor) } : {}),
      ...(agentFile ? { COTAL_AGENT_FILE: agentFile } : {}),
      ...(opts.model ? { COTAL_MODEL: opts.model } : {}),
      ...(opts.variant ? { COTAL_VARIANT: opts.variant } : {}),
      ...(launchArmsEvents(opts) ? { COTAL_EVENTS: "1" } : {}),
      // The workspace root rides with or without events (attachments are saved there); only COTAL_EVENTS arms.
      ...(opts.workspaceRoot ? { COTAL_WORKSPACE_ROOT: opts.workspaceRoot } : {}),
      // The folder this seat was started in: the send tool also takes files from there.
      ...(opts.cwd ? { COTAL_SEAT_CWD: opts.cwd } : {}),
    } };
  } catch (error) {
    discardLaunchArtifacts(artifacts);
    throw error;
  }
}
