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
 * - `approval-policy` and `sandbox` widen what Codex may do without asking. Each is writable only to
 *   the values its launch allows (`fixedOptions`, see fixed-options.ts); with none allowed it is
 *   `locked`. Codex answers such a write and takes it from the next turn (measured on 0.170.0).
 */
import { OptionRefused, type OptionDispatcher, type OptionRead, type OptionWriteLifecycle, type SessionOption } from "@cotal-ai/connector-core";
import { AppServerNotRunningError, AppServerRpcError, CODEX_COLLABORATION_MODES, type CodexCollaborationMode, type CodexThreadSettings } from "./app-server.js";
import { currentValue, settingsWrite, writeRefusal, type CodexWideningId, type FixedPolicy } from "./fixed-options.js";

/** The driver as the settings need it. */
export interface SettingsHost {
  readonly thread: string | undefined;
  readonly threadSettings: CodexThreadSettings | undefined;
  /** Present only when `writeSettings` reports unknown and definitive settlement through its
   *  lifecycle argument. An explicit capability survives optional/default/rest parameter changes;
   *  function arity does not. */
  readonly trackedPermissionLifecycle?: true;
  setCollaborationMode(mode: CodexCollaborationMode): Promise<void>;
  writeSettings(fields: Record<string, unknown>, remember?: { id: string; fields: Record<string, unknown> } | readonly { id: string; fields: Record<string, unknown> }[], lifecycle?: OptionWriteLifecycle): Promise<void>;
  on(event: "settingsChanged", listener: () => void): unknown;
}

export interface CodexOptionDispatcher extends OptionDispatcher {
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
  trackedWrite<T>(id: string, value: string, fn: (lifecycle: OptionWriteLifecycle) => Promise<T>): Promise<T>;
}

const LOCKED = "Changing this can widen what Codex may do without asking. Its launch did not allow another value.";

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
  "read-only": "Read only",
  "workspace-write": "Write in the workspace",
  "danger-full-access": "Full access",
  "external-sandbox": "External sandbox",
};
/** Codex's names as option values: tokens, lower case with hyphens. */
const token = (s: string): string => s.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();

const WIDENING: Record<CodexWideningId, { name: string; description: string; names: Record<string, string> }> = {
  "approval-policy": { name: "Approvals", description: "When Codex asks before it runs a command or edits a file.", names: APPROVAL_NAMES },
  sandbox: { name: "Sandbox", description: "What Codex's commands may touch.", names: SANDBOX_NAMES },
};

/** A widening setting as the thread runs it, with the choices its launch allows besides the current
 *  value, and `locked` when it allows no other. */
function wideningOption(id: CodexWideningId, value: string, policy: FixedPolicy): SessionOption {
  const { name, description, names } = WIDENING[id];
  const writable = Object.keys(names).filter((v) => writeRefusal(policy, id, v) === undefined);
  const choices = Object.entries(names).filter(([v]) => v === value || writable.includes(v)).map(([v, n]) => ({ value: v, name: n }));
  if (!choices.some((c) => c.value === value)) choices.push({ value, name: value });
  const open = writable.some((v) => v !== value);
  return { id, name, description, category: "mode", type: "select", applies: "next-turn", value, choices, ...(open ? {} : { locked: LOCKED }) };
}

/** The widening settings Codex reported, with the launch policy applied to their known choices. */
export function codexWideningOptions(s: CodexThreadSettings, policy: FixedPolicy): SessionOption[] {
  const options: SessionOption[] = [];
  for (const id of ["approval-policy", "sandbox"] as const) {
    const current = currentValue(s, id);
    if (current !== undefined) options.push(wideningOption(id, current, policy));
  }
  return options;
}

/** The options a thread's reported settings make. The mode a turn runs is `value`; one Codex took for
 *  the next turn is `pending` until a turn starts with it. */
export function codexOptions(s: CodexThreadSettings, policy: FixedPolicy = { fixed: undefined }): SessionOption[] {
  const choices: { value: string; name: string; description?: string }[] = MODE_CHOICES.map((c) => ({ ...c }));
  // A TUI on the same thread can choose a mode the seat does not offer; show it as it is.
  for (const m of [s.turnMode, s.mode]) if (!choices.some((c) => c.value === token(m))) choices.push({ value: token(m), name: m });
  const value = token(s.turnMode), next = token(s.mode);
  const options: SessionOption[] = [{
    id: "collaboration-mode", name: "Collaboration mode", description: "How Codex works with you, from the next turn.",
    category: "mode", type: "select", applies: "next-turn", value, ...(next !== value ? { pending: next } : {}), choices,
  }];
  options.push(...codexWideningOptions(s, policy));
  return options;
}

/** `host` is read at each call, because the driver is built after the agent that owns the dispatcher.
 *  `policy` is what the seat's launch allows, read once from its launch material. */
export function codexOptionDispatcher(host: () => SettingsHost, policy: FixedPolicy = { fixed: undefined }, unavailable: () => string | undefined = () => undefined): CodexOptionDispatcher {
  let exclusive = <T>(fn: () => Promise<T>): Promise<T> => fn();
  let trackedWrite: (<T>(id: string, value: string, fn: (lifecycle: OptionWriteLifecycle) => Promise<T>) => Promise<T>) | undefined;
  return {
    unsupported: unavailable,
    bindExclusive(run) { exclusive = run; },
    bindTrackedWrite(run) { trackedWrite = run; },
    exclusive: (fn) => exclusive(fn),
    trackedWrite: (id, value, fn) => {
      if (!trackedWrite) return Promise.reject(new OptionRefused("the settings lane is not bound", "unavailable"));
      return trackedWrite(id, value, fn);
    },
    async options(): Promise<OptionRead> {
      const s = host().threadSettings;
      // Before the thread starts there is nothing to read; reads fail as `unavailable` rather than
      // say Codex has no settings.
      if (!s) throw new Error("the Codex thread has not started");
      return { supported: true, options: codexOptions(s, policy) };
    },
    async setOption(id, value, lifecycle) {
      const s = host().threadSettings;
      if (!s) throw new OptionRefused("the Codex thread has not started", "unavailable");
      if (id === "approval-policy" || id === "sandbox") return writeWidening(host(), policy, id, value, lifecycle);
      if (id !== "collaboration-mode") throw new OptionRefused(`Codex has no setting "${id}"`, "not-found");
      if (typeof value !== "string" || !(CODEX_COLLABORATION_MODES as readonly string[]).includes(value))
        throw new OptionRefused(`"${String(value)}" is not one of Codex's collaboration modes (${CODEX_COLLABORATION_MODES.join(", ")})`, "bad-request");
      // An error answer is Codex refusing the write, so nothing changed. A request it never answered
      // leaves the outcome unknown, which the lane reports.
      await host().setCollaborationMode(value as CodexCollaborationMode).catch(refused("the mode"));
    },
    watchOptions(changed) {
      host().on("settingsChanged", changed);
    },
  };
}

const refused = (what: string) => (e: unknown): never => {
  if (e instanceof AppServerNotRunningError) throw new OptionRefused("the Codex app-server is not running", "unimplemented");
  if (e instanceof AppServerRpcError) throw new OptionRefused(`Codex refused ${what}: ${e.message}`);
  throw e;
};

/** Old hosts have no lifecycle callback. Preserve their proven no-send/refusal classes without
 *  settling generic failures, whose native outcome is unknown. */
const oldPermissionFailure = (host: SettingsHost, id: CodexWideningId, error: unknown, lifecycle?: OptionWriteLifecycle): never => {
  if (host.trackedPermissionLifecycle === true) throw error;
  if (!host.thread && (error as Error)?.message === "thread not started") {
    lifecycle?.settled();
    throw new OptionRefused("the Codex thread is not ready", "unimplemented");
  }
  if (error instanceof AppServerRpcError) {
    lifecycle?.settled();
    throw new OptionRefused(`Codex refused the ${id}: ${error.message}`);
  }
  throw error;
};

/** Write an approval policy or sandbox the launch allows, and keep it for a restarted thread. */
async function writeWidening(host: SettingsHost, policy: FixedPolicy, id: CodexWideningId, value: unknown, lifecycle?: OptionWriteLifecycle): Promise<void> {
  const names = WIDENING[id].names;
  if (typeof value !== "string" || !(value in names)) throw new OptionRefused(`"${String(value)}" is not one of Codex's values for ${id} (${Object.keys(names).join(", ")})`, "bad-request");
  const why = writeRefusal(policy, id, value);
  if (why) throw new OptionRefused(`Codex's ${id} cannot be set to ${value}: ${why}`);
  const fields = settingsWrite(id, value);
  try { await host.writeSettings(fields, { id, fields }, lifecycle); }
  catch (error) {
    if (host.trackedPermissionLifecycle !== true) oldPermissionFailure(host, id, error, lifecycle);
    if (error instanceof AppServerNotRunningError) throw new OptionRefused(`the Codex ${host.thread ? "app-server is not running" : "thread is not ready"}`, "unimplemented");
    throw error;
  }
}
