/**
 * The Codex seat's widening settings, its approval policy and sandbox, held to what its launch allows
 * (SPEC 13.22 Settings, core `fixed-options.ts`).
 *
 * A setting is writable only to a value its launch named in `fixedOptions`, and every other value,
 * and every value of a setting the launch did not name, is refused before Codex is asked. The launch
 * itself must start inside the set: a thread that starts outside it fails the launch, so the seat never
 * comes online widened.
 *
 * Codex 0.170.0 offers no per-process limit a launcher can set. `-c allowed_approval_policies` and a
 * `requirements.toml` in the seat's CODEX_HOME are both ignored (measured); only `/etc/codex`, MDM and
 * cloud requirements apply, and those are the real boundary. Any client of the seat's app-server, its
 * attached terminal included, can still write a wider value with `thread/settings/update`. So the seat
 * watches: every `thread/settings/updated` outside the allowed set is written back to the value the
 * owner last chose, and a turn that starts while the thread is outside the set is interrupted. That is
 * detection after the fact, not prevention: a command the turn ran before the interrupt landed has run.
 */
import { widenRefusal, type FixedOptions } from "@cotal-ai/core";
import type { CodexThreadSettings } from "./app-server.js";

/** Codex's approval policies and sandbox types, as `options` value tokens. */
export const APPROVAL_VALUES = ["untrusted", "on-request", "never", "granular"] as const;
export const SANDBOX_VALUES = ["read-only", "workspace-write", "danger-full-access", "external-sandbox"] as const;
/** The settings this seat enforces from a launch's `fixedOptions` (`Connector.fixedOptions`). */
export const CODEX_FIXED_OPTIONS = ["approval-policy", "sandbox"] as const;
export type CodexWideningId = (typeof CODEX_FIXED_OPTIONS)[number];

/** Codex's sandbox type name for a value token, and back. */
const SANDBOX_TYPE: Record<string, string> = { "read-only": "readOnly", "workspace-write": "workspaceWrite", "danger-full-access": "dangerFullAccess", "external-sandbox": "externalSandbox" };
export const sandboxToken = (type: string): string => Object.entries(SANDBOX_TYPE).find(([, t]) => t === type)?.[0] ?? type.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();

/** The value a thread runs for setting `id`, as a token, or undefined when Codex reported none. */
export function currentValue(s: CodexThreadSettings, id: CodexWideningId): string | undefined {
  if (id === "approval-policy") return s.approvalPolicy;
  return s.sandbox === undefined ? undefined : sandboxToken(s.sandbox);
}

/** The `thread/settings/update` fields that set `id` to `value`. Codex keeps the sandbox's other
 *  fields at their defaults for a bare type (measured on 0.170.0). */
export function settingsWrite(id: CodexWideningId, value: string): Record<string, unknown> {
  if (id === "approval-policy") return { approvalPolicy: value };
  return { sandboxPolicy: { type: SANDBOX_TYPE[value] ?? value } };
}

export interface FixedPolicy {
  fixed: FixedOptions | undefined;
  /** The role whose model policy the seat launched under: every widening setting then stays locked. */
  policed?: string;
}

/** Why a write of `value` to `id` is refused, or undefined when the launch allows it. */
export function writeRefusal(p: FixedPolicy, id: CodexWideningId, value: string): string | undefined {
  return widenRefusal(p.fixed, id, value, { policed: p.policed });
}

/** The settings a thread runs that its launch does not allow, each with the value it runs. A setting
 *  the launch did not name is held to the value the thread started on, `launched`. */
export function outside(p: FixedPolicy, s: CodexThreadSettings, launched: Partial<Record<CodexWideningId, string>>): { id: CodexWideningId; value: string }[] {
  const out: { id: CodexWideningId; value: string }[] = [];
  for (const id of CODEX_FIXED_OPTIONS) {
    const value = currentValue(s, id);
    if (value === undefined) continue;
    const allowed = p.policed === undefined && p.fixed?.[id] !== undefined ? p.fixed[id]!.includes(value) : value === launched[id];
    if (!allowed) out.push({ id, value });
  }
  return out;
}

/** The approval policy and sandbox a Codex launch starts on, as tokens: an asking launch's, the
 *  launch options' `approval_policy` and `sandbox_mode`, or the connector's autonomy defaults
 *  (codex-config.ts). */
export function launchedWidening(launchOptions: Readonly<Record<string, unknown>> | undefined, askPermissions: boolean): Record<CodexWideningId, string> {
  if (askPermissions) return { "approval-policy": "untrusted", sandbox: "read-only" };
  const opt = (k: string): string | undefined => {
    const v = launchOptions?.[k];
    return typeof v === "string" ? v.trim().replace(/^"(.*)"$/, "$1") : undefined;
  };
  return { "approval-policy": opt("approval_policy") ?? "never", sandbox: opt("sandbox_mode") ?? "workspace-write" };
}

/** Why a launch that starts on `launched` may not start under `fixed`, or undefined. Refused at
 *  launch rather than narrowed by a guess: the launcher names a start value inside the set. */
export function launchRefusal(fixed: FixedOptions | undefined, launched: Record<CodexWideningId, string>): string | undefined {
  for (const id of CODEX_FIXED_OPTIONS) {
    const allowed = fixed?.[id];
    if (allowed && !allowed.includes(launched[id]))
      return `codex connector: this launch starts with ${id} ${launched[id]}, which its fixedOptions do not allow (${allowed.join(", ")}); launch it on one of those`;
  }
  return undefined;
}

/** Why a thread that started on `s` may not run, or undefined. A launch whose own approval policy or
 *  sandbox lies outside what it allows is refused rather than narrowed by a guess. */
export function startRefusal(p: FixedPolicy, s: CodexThreadSettings): string | undefined {
  if (p.policed !== undefined || !p.fixed) return undefined;
  for (const id of CODEX_FIXED_OPTIONS) {
    const allowed = p.fixed[id];
    const value = currentValue(s, id);
    if (allowed && value !== undefined && !allowed.includes(value))
      return `the thread started with ${id} ${value}, which its launch does not allow (${allowed.join(", ")}); launch it with one of those`;
  }
  return undefined;
}

/** The driver as the guard needs it. */
export interface GuardedThread {
  readonly threadSettings: CodexThreadSettings | undefined;
  readonly gen: number;
  writeSettings(fields: Record<string, unknown>): Promise<void>;
  interruptTurn(): Promise<"interrupted" | "idle">;
  on(event: "settingsChanged", listener: () => void): unknown;
  on(event: "turnStarted", listener: (turnId: string, owned: boolean) => void): unknown;
}

/** Hold a thread to what its launch allows, against writes this seat did not check: an attached
 *  terminal or any other client of the app-server. Each report outside the set is written back to the
 *  last allowed value Codex reported, and a turn that starts outside it is interrupted. Detection
 *  after the fact: Codex took the wider value before the seat saw it. */
export function guardWidening(thread: GuardedThread, p: FixedPolicy, log: (m: string) => void): void {
  // The values the current thread started on, and the last allowed value seen for each setting.
  let gen = -1;
  let launched: Partial<Record<CodexWideningId, string>> = {};
  const good: Partial<Record<CodexWideningId, string>> = {};
  const breach = (): { id: CodexWideningId; value: string }[] => {
    const s = thread.threadSettings;
    if (!s) return [];
    if (thread.gen !== gen) {
      // A new incarnation starts on the launch's values with the owner's choices applied again; an
      // unnamed setting keeps the value its first thread started on.
      gen = thread.gen;
      launched = {};
      for (const id of CODEX_FIXED_OPTIONS) {
        const v = currentValue(s, id);
        if (v !== undefined) launched[id] = good[id] ?? v;
      }
    }
    const out = outside(p, s, launched);
    for (const id of CODEX_FIXED_OPTIONS) {
      const v = currentValue(s, id);
      if (v !== undefined && !out.some((o) => o.id === id)) good[id] = v;
    }
    return out;
  };
  thread.on("settingsChanged", () => {
    for (const { id, value } of breach()) {
      const back = good[id] ?? launched[id];
      if (back === undefined || back === value) continue;
      log(`a client of the app-server set ${id} to ${value}, which this seat's launch does not allow; setting it back to ${back}`);
      thread.writeSettings(settingsWrite(id, back)).catch((e: Error) => log(`could not set ${id} back to ${back}: ${e.message}`));
    }
  });
  thread.on("turnStarted", (turnId) => {
    const out = breach();
    if (!out.length) return;
    log(`turn ${turnId} started with ${out.map((o) => `${o.id} ${o.value}`).join(" and ")}, which this seat's launch does not allow; interrupting it`);
    thread.interruptTurn().catch((e: Error) => log(`could not interrupt turn ${turnId}: ${e.message}`));
  });
}
