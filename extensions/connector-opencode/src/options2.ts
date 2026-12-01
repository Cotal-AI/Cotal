/**
 * The OpenCode 2.x agent's session settings on its `agent` endpoint (SPEC 13.22, `options` and
 * `set-option`).
 *
 * OpenCode's mode is the session's agent. The launch installs two primary agents, `cotal` and
 * `cotal-plan`. `cotal-plan` is a copy of `cotal`, with the same model, variant and launch options,
 * plus a plan instruction and with edit and bash denied. Switching between them changes what the next
 * turn may do and nothing else (measured on OpenCode 2.4.3). The seat lists one setting:
 *
 * - `mode`: `default` (the `cotal` agent) or `plan` (`cotal-plan`), set with
 *   `POST /api/session/:id/agent` and applying from the next turn. OpenCode answers 204 to any name,
 *   unknown ones included, and a session on an unknown agent then runs no turn at all, so the seat
 *   writes only the two names it installed. Plan only takes tools away, so it widens nothing.
 *
 * OpenCode reports every switch, from this seat or its terminal, as `session.agent.selected` on the
 * event stream. Each one moves `options.seq`, and a switch to an agent the seat did not install shows
 * as that agent's name.
 */
import { OptionRefused, type OptionDispatcher, type OptionRead, type SessionOption } from "@cotal-ai/connector-core";
import { OpenCodeHttpError, type OpenCodeApi } from "./opencode2-http.js";

/** The agents the launch installs for each mode. */
export const MODE_AGENTS = { default: "cotal", plan: "cotal-plan" } as const;
export type OpenCodeMode = keyof typeof MODE_AGENTS;

/** The plan agent's own instruction, which the launch appends to the persona the seat already sends. */
export const PLAN_PROMPT =
  "You are in plan mode. Read, search and discuss, and write the plan for the change, but do not edit files or run shell commands. When the plan is agreed, the owner switches you back to default mode to carry it out.";

/** The launch's config for the plan agent: the cotal agent with the plan instruction and with edit
 *  and bash denied. A deny on the agent wins over the launch's own permission (measured). A cotal
 *  agent whose launch options set `permission` to one action for every tool keeps that action for the
 *  rest. */
export function planAgentConfig(cotalAgent: Record<string, unknown>): Record<string, unknown> {
  const existing = cotalAgent.permission;
  const base: Record<string, unknown> = typeof existing === "string" ? { "*": existing }
    : existing && typeof existing === "object" && !Array.isArray(existing) ? (existing as Record<string, unknown>) : {};
  return { ...cotalAgent, mode: "primary", prompt: PLAN_PROMPT, permission: { ...base, edit: "deny", bash: "deny" } };
}

export interface OpenCodeOptionDeps {
  api: OpenCodeApi;
  /** The owned session, created first when there is none yet. */
  ensureSession(): Promise<string | undefined>;
  /** The owned session, or undefined before there is one. */
  session(): string | undefined;
}

export interface OpenCodeOptions {
  readonly dispatcher: OptionDispatcher;
  /** Each event the plugin's event loop reads. */
  event(type: string, data: Record<string, unknown>): void;
}

const MODE_CHOICES = [
  { value: "default", name: "Default", description: "OpenCode works on the task." },
  { value: "plan", name: "Plan", description: "OpenCode plans with you and does not edit files or run shell commands." },
];

/** The mode a session's agent stands for: `default` and `plan` for the two installed agents, and the
 *  agent's own name, as a token, for any other. */
function modeOf(agent: string): string {
  if (agent === MODE_AGENTS.default) return "default";
  if (agent === MODE_AGENTS.plan) return "plan";
  return agent.replace(/[^\p{L}\p{N}._-]/gu, "-").slice(0, 64) || "other";
}

export function opencodeOptions(deps: OpenCodeOptionDeps): OpenCodeOptions {
  // The agent the next turn runs, as OpenCode last reported it. A new session runs the launch's default
  // agent, `cotal`, and reports none until one is selected.
  let agent: string = MODE_AGENTS.default;
  let changed: (() => void) | undefined;

  const dispatcher: OptionDispatcher = {
    async options(): Promise<OptionRead> {
      const mode = modeOf(agent);
      const choices: { value: string; name: string; description?: string }[] = [...MODE_CHOICES];
      if (!choices.some((c) => c.value === mode)) choices.push({ value: mode, name: agent });
      const option: SessionOption = {
        id: "mode", name: "Mode", description: "How OpenCode works with you, from the next turn.",
        category: "mode", type: "select", applies: "next-turn", value: mode, choices,
      };
      return { supported: true, options: [option] };
    },
    async setOption(id, value) {
      if (id !== "mode") throw new OptionRefused(`OpenCode has no setting "${id}"`, "not-found");
      if (value !== "default" && value !== "plan") throw new OptionRefused(`"${String(value)}" is not one of OpenCode's modes (default, plan)`, "bad-request");
      const session = await deps.ensureSession();
      if (!session) throw new OptionRefused("this agent has no OpenCode session yet", "unavailable");
      const name = MODE_AGENTS[value];
      try {
        await deps.api(`/api/session/${encodeURIComponent(session)}/agent`, { method: "POST", body: JSON.stringify({ agent: name }) });
      } catch (e) {
        // A 4xx is OpenCode refusing the switch, so nothing changed. Anything else leaves it unknown.
        if (e instanceof OpenCodeHttpError && e.status >= 400 && e.status < 500) throw new OptionRefused(`OpenCode refused the mode: ${e.message}`);
        throw e;
      }
      // The 204 means OpenCode stored the agent; its event follows.
      if (agent !== name) {
        agent = name;
        changed?.();
      }
    },
    watchOptions(onChange) {
      changed = onChange;
    },
  };
  return {
    dispatcher,
    event(type, data) {
      if (type !== "session.agent.selected") return;
      const sessionID = data.sessionID ?? (data.info as { sessionID?: unknown } | undefined)?.sessionID;
      if (sessionID !== undefined && sessionID !== deps.session()) return;
      const next = typeof data.agent === "string" ? data.agent : undefined;
      if (next === undefined || next === agent) return;
      agent = next;
      changed?.();
    },
  };
}
