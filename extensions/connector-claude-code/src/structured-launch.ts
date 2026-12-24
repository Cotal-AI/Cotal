import { spawnSync } from "node:child_process";
import { seatMcpLaunch } from "./seat-mcp-launch.js";
import { closeSync, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { discardLaunchArtifacts, loadAgentFile, writeLaunchArtifact, type LaunchOpts, type LaunchSpec, type SeatModeInfo, type SeatModeOpts } from "@cotal-ai/core";
import { aclEnv, controlEndpoint, launchArmsEvents, launchEnv, materialEnv, mcpServerEnvKeys, nameEnv, stackPluginDirs } from "@cotal-ai/connector-core";
import { CLAUDE_EFFORT_LEVELS } from "./models.js";
import { resolveHostExe } from "./once-exit.js";
import { CLAUDE_PROVIDER_KEYS } from "./provider-keys.js";
import { STRUCTURED_FLOOR, record, structuredArgs, structuredVersionRefusal } from "./structured-transport.js";
import { pinSession } from "./session-state.js";

export const PERMISSION_MODE_ID = "permission-mode";
export const STRUCTURED_PERMISSION_MODES = ["default", "plan"] as const;
export const STRUCTURED_PLAN_ENV = "COTAL_CLAUDE_STRUCTURED_PLAN";
export type ClaudePermissionMode = typeof STRUCTURED_PERMISSION_MODES[number];

export interface StructuredLaunchPlan {
  readonly bin: string;
  readonly args: string[];
  readonly permissionMode: ClaudePermissionMode;
  readonly sharedServers: NonNullable<LaunchOpts["mcpServers"]>;
  readonly childEnvAllow: readonly string[];
}

export function claudeSeatMode(value: unknown): "interactive" | "structured" {
  if (value === undefined || value === "interactive") return "interactive";
  if (value === "structured") return value;
  throw new Error("Claude Code seat-mode must be interactive or structured.");
}

/** The Claude binary when its `--version` is a 2.1.x release at or above the floor, else the reason it cannot run structured mode. */
function qualifiedBinary(opts: Pick<LaunchOpts, "resolvedBinaries">, env: Record<string, string>): { bin: string } | { refusal: string } {
  const bin = resolveHostExe(opts.resolvedBinaries?.claude ?? "claude", env);
  if (!bin) return { refusal: "Claude Code was not found on this host" };
  const version = spawnSync(bin, ["--version"], { env, encoding: "utf8", timeout: 2_000, maxBuffer: 8192, windowsHide: true });
  if (version.status !== 0) return { refusal: "Claude Code did not report its version" };
  const refusal = structuredVersionRefusal(version.stdout?.trim().split(/\s/, 1)[0]);
  return refusal ? { refusal } : { bin };
}

export function claudeSeatModes(opts: SeatModeOpts = {}): readonly SeatModeInfo[] {
  const rows: SeatModeInfo[] = [{ id: "interactive", label: "Interactive" }];
  if ("bin" in qualifiedBinary(opts, launchEnv({ path: opts.resolvedPath }))) rows.push({ id: "structured", label: "Structured" });
  return rows;
}

/** A headless launch can't ask or record trust. Require Claude's local operator decision for this cwd. */
function trusted(cwd: string, env: Record<string, string>): boolean {
  let fd: number | undefined;
  try {
    const path = join(env.CLAUDE_CONFIG_DIR ?? env.HOME ?? homedir(), ".claude.json");
    fd = openSync(path, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return false;
    const config = record(JSON.parse(readFileSync(fd, "utf8")));
    return record(record(config?.projects)?.[realpathSync(cwd)])?.hasTrustDialogAccepted === true;
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function permission(opts: LaunchOpts): ClaudePermissionMode {
  const value = opts.launchOptions?.[PERMISSION_MODE_ID] ?? "default";
  if (value !== "default" && value !== "plan") throw new Error("Structured Claude Code starts in default or plan permission mode.");
  if (opts.askPermissions && opts.launchOptions?.[PERMISSION_MODE_ID] !== undefined) {
    throw new Error("Use askPermissions or a structured Claude Code permission-mode, not both.");
  }
  const fixed = opts.fixedOptions?.[PERMISSION_MODE_ID];
  if (fixed && (!fixed.includes(value) || fixed.some((mode) => mode !== "default" && mode !== "plan"))) {
    throw new Error("The structured Claude Code permission-mode policy must include its starting mode and only name default or plan.");
  }
  return value;
}

function structuredPlan(opts: LaunchOpts, nativeEnv: Record<string, string>): StructuredLaunchPlan {
  if (!opts.cwd) throw new Error("A structured Claude Code seat requires a managed working directory.");
  if (opts.once || opts.firstCommand || opts.prompt !== undefined) throw new Error("Structured Claude Code does not start with a prompt, first command, or once task. Send a turn after it joins.");
  if (opts.resume !== undefined || opts.continueSession || opts.reopenSession || opts.carried) throw new Error("Structured Claude Code starts a fresh native session. Resume is not supported in this mode.");
  if (Object.keys(opts.launchOptions ?? {}).some((k) => k !== "seat-mode" && k !== PERMISSION_MODE_ID)) {
    throw new Error("Structured Claude Code accepts only seat-mode and permission-mode as native launch options.");
  }
  if (Object.values(opts.modes ?? {}).some((v) => v !== false)) throw new Error("Structured Claude Code does not enable paid or ultracode modes.");
  if (opts.variant !== undefined && !CLAUDE_EFFORT_LEVELS.includes(opts.variant)) throw new Error("Claude Code does not support that effort level.");
  if (opts.model?.startsWith("-")) throw new Error("Claude Code model ids cannot begin with a hyphen.");
  const qualified = qualifiedBinary(opts, nativeEnv);
  if (!("bin" in qualified)) throw new Error(`Structured Claude Code requires Claude Code ${STRUCTURED_FLOOR} or later on the direct Linux runtime: ${qualified.refusal}.`);
  const { bin } = qualified;
  if (!trusted(opts.cwd, nativeEnv)) throw new Error("Trust this working directory in Claude Code before launching a structured seat.");
  const permissionMode = permission(opts);
  const args = [...structuredArgs(), "--permission-mode", permissionMode, "--allowedTools", "mcp__cotal__*", "--disallowedTools", "EnterPlanMode,ExitPlanMode",
    "--settings", JSON.stringify({ fastMode: false, ultracode: false, ...(opts.reasoningEvents ? { showThinkingSummaries: true } : {}) })];
  if (opts.model) args.push("--model", opts.model);
  if (opts.variant) args.push("--effort", opts.variant);
  if (opts.mcpServersExclusive) args.push("--strict-mcp-config");
  for (const dir of stackPluginDirs(opts.stacks ?? [])) args.push("--plugin-dir", dir);
  return { bin, args, permissionMode, sharedServers: opts.mcpServers ?? {}, childEnvAllow: opts.envAllow ?? [] };
}

/** Add the checked copy of the seat's saved servers to the plan's arguments and answer the env that
 *  names the seat file. The seat appends its tools config after these, so the copy comes first. */
function seatFileEnv(plan: StructuredLaunchPlan, opts: LaunchOpts, childEnv: Record<string, string>, artifacts: string[]): Record<string, string> {
  // An exclusive seat runs only the servers its launch names, so it gets no seat file.
  const saved = seatMcpLaunch({ workspaceRoot: opts.workspaceRoot, lifecycleUid: opts.lifecycleUid, envAllow: opts.envAllow, childEnv,
    exclusive: opts.mcpServersExclusive === true, consent: opts.mcpFromCloud === true,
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

export function buildStructuredLaunch(opts: LaunchOpts, controller: string): LaunchSpec {
  const env = structuredChildEnv({ childEnvAllow: opts.envAllow ?? [], sharedServers: opts.mcpServers ?? {} });
  const plan = structuredPlan(opts, env);
  if (launchArmsEvents(opts) && !opts.workspaceRoot) throw new Error("Structured Claude Code needs a workspace root when session events are enabled.");
  if (opts.validateOnly) return { command: "", args: [], headless: true };
  const artifacts: string[] = [];
  try {
    const control = controlEndpoint(opts.space, opts.name, artifacts);
    const pin = pinSession(opts);
    plan.args.push(...pin.args);
    const agentFile = opts.configPath && resolve(opts.configPath);
    const persona = agentFile ? loadAgentFile(agentFile).persona : undefined;
    if (persona) plan.args.push("--append-system-prompt-file", writeLaunchArtifact(artifacts, "cotal-claude-persona-", "persona.md", persona));
    return { command: process.execPath, args: [controller], headless: true, control, artifacts, ...(pin.sessionStatePath ? { sessionStatePath: pin.sessionStatePath } : {}), env: {
      ...env, ...pin.env, ...aclEnv(opts), ...nameEnv(opts),
      ...materialEnv({ ...opts, control }, artifacts),
      ...seatFileEnv(plan, opts, env, artifacts),
      [STRUCTURED_PLAN_ENV]: writeLaunchArtifact(artifacts, "cotal-claude-structured-", "plan.json", JSON.stringify(plan)),
      COTAL_CONTROL_SOCKET: control.path,
      COTAL_SPACE: opts.space,
      ...(opts.role ? { COTAL_ROLE: opts.role } : {}),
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
