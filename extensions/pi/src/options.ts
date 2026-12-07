/**
 * The Pi seat's one session setting on its `agent` endpoint (SPEC 13.22 `options` and `set-option`):
 * `ask-before-tools`, whether each tool call that is not read-only waits for the owner's answer on
 * the prompt desk (approvals.ts).
 *
 * Pi has no permission system of its own, so the gate is this connector's code and nothing else can
 * change it: no Pi command, terminal or other client reaches it. A seat starts asking when its launch
 * set `askPermissions`. Turning asking on narrows what Pi may do and is allowed whenever the seat
 * serves its prompt desk. Turning it off widens, so it is allowed only when the launch's
 * `fixedOptions` names `"false"` for `ask-before-tools` (SPEC 13.22 "Settings that widen", core
 * `widenRefusal`), or when the launch started the seat not asking and the owner turned it on since.
 * A change applies `now`: the next tool call reads it, and a call already waiting
 * for an answer keeps waiting.
 */
import { widenRefusal, type FixedOptions } from "@cotal-ai/core";
import { OptionRefused, type OptionDispatcher, type OptionRead, type SessionOption } from "@cotal-ai/connector-core";

export const ASK_OPTION = "ask-before-tools";
/** The settings a Pi seat enforces from a launch's `fixedOptions` (`Connector.fixedOptions`). */
export const PI_FIXED_OPTIONS = [ASK_OPTION] as const;

/** The gate's state, shared with the `tool_call` handler. */
export interface AskGate {
  asking: boolean;
}

export interface PiOptionDeps {
  gate: AskGate;
  /** Whether the launch started the seat asking (`askPermissions`). */
  launchedAsking: boolean;
  fixed: FixedOptions | undefined;
  /** The role whose model policy the seat launched under: widening stays locked. */
  policed?: string;
  /** Whether the seat serves its prompt desk now; asking needs it. */
  deskServed(): boolean;
}

/** Why `asking` may not be set to `value`, or undefined when it may. Turning asking off is allowed
 *  where the launch allows `"false"`, or where the launch itself started the seat not asking: that
 *  returns to what was launched and widens nothing past it. */
function refusal(deps: PiOptionDeps, value: boolean): string | undefined {
  if (value) return deps.deskServed() ? undefined : "the agent endpoint does not serve its prompt desk, so no tool call could be asked";
  if (!deps.launchedAsking && deps.policed === undefined) return undefined;
  return widenRefusal(deps.fixed, ASK_OPTION, "false", { policed: deps.policed });
}

export function askOption(deps: PiOptionDeps): SessionOption {
  const value = deps.gate.asking;
  const why = refusal(deps, !value);
  return {
    id: ASK_OPTION, name: "Ask before tools", category: "mode", type: "boolean", applies: "now", value,
    description: "Pi waits for your answer before each tool call that is not read-only.",
    ...(why ? { locked: why.slice(0, 200) } : {}),
  };
}

/** Why a launch that starts asking (`asking`) may not start under `fixed`, or undefined: the launch's
 *  own start value must be one it allows. */
export function askLaunchRefusal(fixed: FixedOptions | undefined, asking: boolean): string | undefined {
  const allowed = fixed?.[ASK_OPTION];
  if (!allowed) return undefined;
  for (const v of allowed)
    if (v !== "true" && v !== "false") return `pi connector: fixedOptions.${ASK_OPTION} lists ${JSON.stringify(v)}, which is not true or false`;
  return allowed.includes(String(asking)) ? undefined
    : `pi connector: this launch starts with ${ASK_OPTION} ${asking}, which its fixedOptions do not allow (${allowed.join(", ")}); launch it with askPermissions ${!asking ? "on" : "off"}`;
}

export function piOptionDispatcher(deps: PiOptionDeps): OptionDispatcher {
  let changed: (() => void) | undefined;
  return {
    async options(): Promise<OptionRead> {
      return { supported: true, options: [askOption(deps)] };
    },
    async setOption(id, value) {
      if (id !== ASK_OPTION) throw new OptionRefused(`pi has no setting "${id}"`, "not-found");
      if (typeof value !== "boolean") throw new OptionRefused(`${ASK_OPTION} takes true or false, not ${JSON.stringify(value)}`, "bad-request");
      if (value === deps.gate.asking) return;
      const why = refusal(deps, value);
      if (why) throw new OptionRefused(`${ASK_OPTION} cannot be set to ${value}: ${why}`);
      deps.gate.asking = value;
      changed?.();
    },
    watchOptions(onChange) {
      changed = onChange;
    },
  };
}
