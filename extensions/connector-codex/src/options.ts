/**
 * The Codex agent's session settings on its `agent` endpoint (SPEC 13.22, `options` and `set-option`).
 *
 * Codex reports a thread's settings in `thread/settings/updated`, after every change from any client:
 * this seat, an attached TUI, or a `set-model`. So the seat reads them from the driver, which keeps the
 * last report, and every report moves `options.seq`.
 *
 * - `collaboration-mode` (Codex's Plan or Default) is written with `thread/settings/update`. Codex
 *   answers the write and then reports it, and the thread takes it from its next turn, so it applies
 *   `next-turn`. It widens nothing: Plan mode adds instructions that keep the model in planning, and
 *   Default removes them (measured against codex-cli 0.170.0).
 * - `approval-policy` and `sandbox` are shown as Codex reports them and are `locked`. Changing either
 *   can widen what Codex may do without asking, and the seat cannot yet learn which values its
 *   launcher fixed (the `fixedOptions` launch field is not specified). A seat under a role's
 *   `modelPolicy` would refuse them in any case.
 */
import { OptionRefused, type OptionDispatcher, type OptionRead, type SessionOption } from "@cotal-ai/connector-core";
import { AppServerRpcError, CODEX_COLLABORATION_MODES, type CodexCollaborationMode, type CodexThreadSettings } from "./app-server.js";

/** The driver as the settings need it. */
export interface SettingsHost {
  readonly threadSettings: CodexThreadSettings | undefined;
  setCollaborationMode(mode: CodexCollaborationMode): Promise<void>;
  on(event: "settingsChanged", listener: () => void): unknown;
}

const LOCKED = "Changing this can widen what Codex may do without asking. It is fixed at launch until the launcher can name the values it allows.";

const MODE_CHOICES = [
  { value: "default", name: "Default", description: "Codex works on the task." },
  { value: "plan", name: "Plan", description: "Codex plans with you before it changes anything." },
] as const;

const APPROVAL_NAMES: Record<string, string> = {
  untrusted: "Ask for anything not known safe",
  "on-request": "Ask when the model requests it",
  never: "Never ask",
  granular: "Per kind of request",
};
const SANDBOX_NAMES: Record<string, string> = {
  readOnly: "Read only",
  workspaceWrite: "Write in the workspace",
  dangerFullAccess: "Full access",
  externalSandbox: "External sandbox",
};
/** Codex's names as option values: tokens, lower case with hyphens. */
const token = (s: string): string => s.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();

function lockedSelect(id: string, name: string, description: string, value: string, names: Record<string, string>): SessionOption {
  const choices = Object.entries(names).map(([v, n]) => ({ value: token(v), name: n }));
  const current = token(value);
  if (!choices.some((c) => c.value === current)) choices.push({ value: current, name: value });
  return { id, name, description, category: "mode", type: "select", applies: "next-turn", value: current, choices, locked: LOCKED };
}

/** The options a thread's reported settings make. The mode a turn runs is `value`; one Codex took for
 *  the next turn is `pending` until a turn starts with it. */
export function codexOptions(s: CodexThreadSettings): SessionOption[] {
  const choices: { value: string; name: string; description?: string }[] = MODE_CHOICES.map((c) => ({ ...c }));
  // A TUI on the same thread can choose a mode the seat does not offer; show it as it is.
  for (const m of [s.turnMode, s.mode]) if (!choices.some((c) => c.value === token(m))) choices.push({ value: token(m), name: m });
  const value = token(s.turnMode), next = token(s.mode);
  const options: SessionOption[] = [{
    id: "collaboration-mode", name: "Collaboration mode", description: "How Codex works with you, from the next turn.",
    category: "mode", type: "select", applies: "next-turn", value, ...(next !== value ? { pending: next } : {}), choices,
  }];
  if (s.approvalPolicy !== undefined) options.push(lockedSelect("approval-policy", "Approvals", "When Codex asks before it runs a command or edits a file.", s.approvalPolicy, APPROVAL_NAMES));
  if (s.sandbox !== undefined) options.push(lockedSelect("sandbox", "Sandbox", "What Codex's commands may touch.", s.sandbox, SANDBOX_NAMES));
  return options;
}

/** `host` is read at each call, because the driver is built after the agent that owns the dispatcher. */
export function codexOptionDispatcher(host: () => SettingsHost): OptionDispatcher {
  return {
    async options(): Promise<OptionRead> {
      const s = host().threadSettings;
      // Before the thread starts there is nothing to read; reads fail as `unavailable` rather than
      // say Codex has no settings.
      if (!s) throw new Error("the Codex thread has not started");
      return { supported: true, options: codexOptions(s) };
    },
    async setOption(id, value) {
      const s = host().threadSettings;
      if (!s) throw new OptionRefused("the Codex thread has not started", "unavailable");
      if (id === "approval-policy" || id === "sandbox") throw new OptionRefused(LOCKED);
      if (id !== "collaboration-mode") throw new OptionRefused(`Codex has no setting "${id}"`, "not-found");
      if (typeof value !== "string" || !(CODEX_COLLABORATION_MODES as readonly string[]).includes(value))
        throw new OptionRefused(`"${String(value)}" is not one of Codex's collaboration modes (${CODEX_COLLABORATION_MODES.join(", ")})`, "bad-request");
      // An error answer is Codex refusing the write, so nothing changed. A request it never answered
      // leaves the outcome unknown, which the lane reports.
      await host().setCollaborationMode(value as CodexCollaborationMode).catch((e: unknown) => {
        if (e instanceof AppServerRpcError) throw new OptionRefused(`Codex refused the mode: ${e.message}`);
        throw e;
      });
    },
    watchOptions(changed) {
      host().on("settingsChanged", changed);
    },
  };
}
