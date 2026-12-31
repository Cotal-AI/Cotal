import type { FlagSpec } from "@cotal-ai/core";
import { CommandFailure } from "./output.js";

/** Split a comma-list flag without treating an explicit empty list as an absent override. */
export function parseCommaList(value: string): string[];
export function parseCommaList(value: string | undefined): string[] | undefined;
export function parseCommaList(value: string | undefined): string[] | undefined {
  return value === undefined ? undefined : value.split(",").map(item => item.trim()).filter(Boolean);
}

/**
 * The shared flag vocabulary of the workstation layer. Commands spread these specs instead of
 * declaring their own copies, so the vocabulary cannot drift between commands; a command that
 * takes only a SUBSET (e.g. `spawn` foreground has no `--creds`) composes the individual specs.
 * Declared `as const` so `FlagValues<typeof …>` derives each command's values type — the cast
 * in `run` is compile-checked against exactly these specs.
 */
export const spaceFlag = { name: "space", short: "s", type: "string", value: "<s>", description: "target space (default: the resolved mesh)" } as const satisfies FlagSpec;
export const serverFlag = { name: "server", type: "string", value: "<url>", description: "broker URL (overrides the mesh registry entry)" } as const satisfies FlagSpec;
export const credsFlag = { name: "creds", type: "string", value: "<path>", description: "creds file for an off-registry connection", completion: "files" } as const satisfies FlagSpec;

/** The mesh-target bundle: which space, which broker, and (off-registry) which credential.
 *  Resolution order is `resolveMeshTarget`'s: explicit flags > the selected `current` mesh > the
 *  folder's project > the registry. */
export const targetFlags = [spaceFlag, serverFlag, credsFlag] as const satisfies readonly FlagSpec[];

/** Whether a command declares the shared mesh-target grammar. Compare names, not object identity:
 * self-registering packages may spell the same public flags without importing these singleton specs. */
export function hasMeshTargetFlags(flags: readonly FlagSpec[] | undefined): boolean {
  if (!flags) return false;
  const names = new Set(flags.map((flag) => flag.name));
  return names.has(spaceFlag.name) && names.has(serverFlag.name);
}

/**
 * The launch grammar: every knob for bringing an agent onto the mesh, shared verbatim by the
 * foreground and detached (`--detach`, manager-run) paths of `cotal spawn` — one bundle, so the
 * two launch modes can never again diverge in ability (the old `spawn` vs `start` drift).
 * The MCP `cotal_spawn` tool mirrors this grammar; a parity smoke (not an import — tier rule)
 * keeps it honest.
 */
export const launchFlags = [
  { name: "name", short: "n", type: "string", value: "<n>", description: "presence name override; does not choose the persona" },
  { name: "config", type: "string", value: "<persona-or-path>", description: "persona catalog name or file path; defaults from COTAL_DEFAULT_PERSONA" },
  { name: "agent", type: "string", value: "<a>", description: "connector type (claude, opencode, hermes …); defaults from COTAL_DEFAULT_AGENT" },
  { name: "role", type: "string", value: "<r>", description: "role override (wins over the agent file's role:)" },
  { name: "model", short: "m", type: "string", value: "<m>", description: "model override (wins over the agent file's model:)" },
  { name: "variant", type: "string", value: "<v>", description: "model variant override (connector-defined; wins over the agent file's variant:)" },
  { name: "mode", type: "string", multiple: true, value: "<id=value>", description: "model mode (repeatable): true or false for a toggle, an option id for a choice; `cotal models` lists them" },
  { name: "opt", type: "string", multiple: true, value: "<k=v>", description: "connector-specific launch option (repeatable); wins per-key over the agent file's launchOptions:" },
  { name: "cwd", short: "C", type: "string", value: "<dir>", description: "working directory to root the agent at" },
  { name: "prompt", short: "p", type: "string", value: "<text>", description: "initial prompt auto-submitted at start" },
  { name: "resume", type: "string", value: "<id>", description: "fork an existing session id into the mesh (only where the connector declares resume support; detached: pair with --cwd)" },
  { name: "events", type: "boolean", description: "force the session's AG-UI event plane on (already the default where supported)" },
  { name: "no-events", type: "boolean", description: "opt out of the session's AG-UI event plane" },
  { name: "no-event-payloads", type: "boolean", description: "withhold tool arguments and results, keeping event names and times" },
  { name: "no-files", type: "boolean", description: "start the agent without permission to send or open files" },
  { name: "share-tools", type: "string", value: "<sel>", description: "share named operator MCP servers with the agent" },
  { name: "subscribe", type: "string", value: "<a,b>", description: "channel read set override" },
  { name: "allow-subscribe", type: "string", value: "<a,b>", description: "read ACL override" },
  { name: "allow-publish", type: "string", value: "<a,b>", description: "post ACL override" },
] as const satisfies readonly FlagSpec[];

/** Parse repeated `--opt key=value` pairs into the opaque launch-options map. The key is the text
 *  before the first `=`; the value is the remainder (may itself contain `=`). Fails loud on a
 *  missing `=`, an empty key, or a duplicate key — never silent last-wins. Values are strings (the
 *  CLI has no types); the consuming connector coerces. Returns undefined when there are none. */
export function parseLaunchOptions(pairs: string[] | undefined): Record<string, string> | undefined {
  if (!pairs?.length) return undefined;
  const out: Record<string, string> = {};
  for (const raw of pairs) {
    const eq = raw.indexOf("=");
    if (eq === -1) throw new Error(`--opt must be key=value (got "${raw}")`);
    const key = raw.slice(0, eq).trim();
    if (!key) throw new Error(`--opt has an empty key (got "${raw}")`);
    if (key in out) throw new Error(`--opt "${key}" given more than once`);
    out[key] = raw.slice(eq + 1);
  }
  return out;
}

/** Parse repeated `--mode id=value` pairs into a launch's modes: `true` and `false` set a toggle, and
 *  any other value names a choice's option. Fails loud on a missing `=`, an empty id or value, or an
 *  id given twice. Returns undefined when there are none. */
export function parseLaunchModes(pairs: string[] | undefined): Record<string, boolean | string> | undefined {
  if (!pairs?.length) return undefined;
  const out: Record<string, boolean | string> = {};
  for (const raw of pairs) {
    const eq = raw.indexOf("=");
    const id = eq === -1 ? "" : raw.slice(0, eq).trim();
    const value = eq === -1 ? "" : raw.slice(eq + 1).trim();
    if (!id || !value) throw new Error(`--mode must be id=value, such as fast=true (got "${raw}")`);
    if (Object.hasOwn(out, id)) throw new Error(`--mode "${id}" given more than once`);
    out[id] = value === "true" ? true : value === "false" ? false : value;
  }
  return out;
}

/** Merge two opaque launch-option maps per key — `override` (e.g. a `--opt` flag) wins over `base`
 *  (e.g. the persona file's `launchOptions:`), mirroring how `--model`/`--variant` beat the file.
 *  Returns undefined when the result is empty, so an absent bag never becomes an empty object. */
export function mergeLaunchOptions(
  base: Record<string, unknown> | undefined,
  override: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!base && !override) return undefined;
  const merged = { ...base, ...override };
  return Object.keys(merged).length ? merged : undefined;
}

/**
 * Parse a positive integer CLI flag. Absent stays undefined (the callee's default); anything else
 * that is not a safe integer ≥ 1 fails loud naming the flag, never silently becoming NaN or the
 * default. Used by `--max-sessions` so a typo cannot drop the live-session ceiling to 64. The
 * failure is a usage refusal, so a command checks its flag values before any effect.
 */
export function parsePositiveIntegerFlag(flag: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1)
    throw new CommandFailure("refused", "USAGE_INVALID", `${flag} must be a positive integer (got ${JSON.stringify(raw)})`);
  return n;
}
