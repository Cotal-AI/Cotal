/**
 * The permission mode an agent comes back in. A launch that starts it again names the mode it was first launched with.
 * Where the agent was last in a mode that asks more, it starts in that one instead, so what the person lowered stays
 * lowered. Nothing here starts an agent in a mode that asks less than its launch.
 */
import type { LaunchOpts } from "@cotal-ai/core";
import { FULL_ACCESS_MODE, PERMISSION_MODE_ID, claudeSeatMode, structuredStartMode } from "./structured-launch.js";
import { lastPermissionMode } from "./session-state.js";

const SKIP_PERMISSIONS = "dangerously-skip-permissions";
/** From the modes that ask for everything to the one that asks for nothing. */
const MODES = ["plan", "default", "acceptEdits", "auto", FULL_ACCESS_MODE];
/** `plan` asks as much as `default` does, and so does any name this version doesn't know. */
const rank = (mode: string): number => Math.max(1, MODES.indexOf(mode));

/** The mode Claude starts in with these options, or undefined for a foreground launch that leaves it to Claude. */
export function launchedMode(opts: LaunchOpts): string | undefined {
  if (opts.askPermissions) return "default";
  if (claudeSeatMode(opts) === "structured") return structuredStartMode(opts).mode;
  const options = opts.launchOptions ?? {};
  if (Object.hasOwn(options, SKIP_PERMISSIONS)) return FULL_ACCESS_MODE;
  return Object.hasOwn(options, PERMISSION_MODE_ID) ? String(options[PERMISSION_MODE_ID]) : opts.cwd ? "auto" : undefined;
}

/** The launch with its permission mode lowered to the one this agent was last in. The record belongs to the agent's
 *  lifecycle, so a new agent, also one that takes a copy of a conversation, has none and starts in its launch's mode. */
export function withKeptPermission(opts: LaunchOpts): LaunchOpts {
  if (opts.askPermissions) return opts;
  const last = lastPermissionMode(opts), start = launchedMode(opts);
  if (last === undefined || start === undefined) return opts;
  const mode = last === "unreadable" ? "default" : last.mode;
  const policy = opts.fixedOptions?.[PERMISSION_MODE_ID];
  // A launcher's policy may leave the last mode out. Then it is the next one that asks more, or the policy's lowest.
  const allowed = MODES.filter((name) => policy === undefined || policy.includes(name));
  const lowered = allowed.filter((name) => rank(name) <= rank(mode)).at(-1) ?? allowed[0] ?? "default";
  if (rank(lowered) >= rank(start)) return opts;
  if (last === "unreadable" && rank(lowered) === rank("default") && !opts.validateOnly)
    console.error(`! ${opts.name}: its last permission mode couldn't be read, so it asks before it acts`);
  const { [SKIP_PERMISSIONS]: _, ...launchOptions } = opts.launchOptions ?? {};
  return { ...opts, launchOptions: { ...launchOptions, [PERMISSION_MODE_ID]: lowered },
    // A policy names Full access only for an agent that starts in it.
    ...(policy ? { fixedOptions: { ...opts.fixedOptions, [PERMISSION_MODE_ID]: policy.filter((name) => name !== FULL_ACCESS_MODE) } } : {}) };
}
