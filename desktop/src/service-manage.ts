/** What the background service is running, and what Stop, Restart and Remove say before they go ahead. */
import { MAX_MANAGER_MAX_AGENTS as MAX_HELD_AGENTS } from "../../packages/workspace/src/manager-seat-limit.js";

export interface ServiceLine {
  readonly id: string;
  readonly label: string;
  readonly kind: "agent" | "host";
}

export interface ServicePortrait {
  readonly availability: "running" | "stopped" | "absent" | "unknown";
  readonly version: string | null;
  readonly location?: string;
  readonly kind: "app" | "cli" | null;
  readonly own: boolean;
  /** False when the installation could not be read. `own` is then not a claim. */
  readonly identityKnown?: boolean;
  /** True when another process holds the repair lock. That is busy, not an unread installation. */
  readonly busy?: boolean;
  readonly agents: readonly string[] | null;
  readonly lines?: readonly ServiceLine[] | null;
  /** Display only: how many agents a custodian holds, or that the daemon could not tell. Absent for an older daemon. */
  readonly heldAgents?: { readonly state: "known"; readonly count: number } | { readonly state: "unknown" };
}

type Held = NonNullable<ServicePortrait["heldAgents"]>;

/** A held member that is present and is not a known count in range or an unknown with no other key reads as unknown, never as zero. */
function readHeld(value: unknown): Held {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const member = value as { state?: unknown; count?: unknown };
    const keys = Object.keys(member);
    if (member.state === "unknown" && keys.length === 1) return { state: "unknown" };
    if (member.state === "known" && keys.length === 2 && typeof member.count === "number" && Number.isInteger(member.count) && member.count >= 0 && member.count <= MAX_HELD_AGENTS)
      return { state: "known", count: member.count };
  }
  return { state: "unknown" };
}

/** Whether held agents, or a held state that could not be read, rule out saying that no agents are running. */
function heldBlocksNone(held: Held | undefined): boolean {
  return held !== undefined && (held.state === "unknown" || held.count > 0);
}

export function readServiceLines(value: unknown): ServiceLine[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const lines: ServiceLine[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      if (!shownLabel(item)) return undefined;
      lines.push({ id: item, label: item, kind: item.endsWith("'s agent host") ? "host" : "agent" });
      continue;
    }
    if (!item || typeof item !== "object") return undefined;
    const row = item as { id?: unknown; label?: unknown; kind?: unknown };
    if (typeof row.id !== "string" || row.id.length === 0 || row.id.length > 512 || !shownLabel(row.label)) return undefined;
    if (row.kind !== "agent" && row.kind !== "host") return undefined;
    lines.push({ id: row.id, label: row.label as string, kind: row.kind });
  }
  return lines;
}

function shownLabel(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !value.includes("\n");
}

/** Whether a Restart or Stop list warns that conversation history can be lost: any list with an agent, since nothing yet
 *  reports that an agent's recovery is verified. */
export function warnsOfHistory(lines: readonly Pick<ServiceLine, "kind">[]): boolean {
  return lines.some(line => line.kind !== "host");
}

/** What Restart says. An agent host starts again with the service; an agent may lose its conversation history. */
export function restartAsk(lines: readonly Pick<ServiceLine, "kind">[], held?: ServicePortrait["heldAgents"]): string {
  if (!lines.length) return heldBlocksNone(held) ? "" : "No agents are running.";
  const hosts = lines.some(line => line.kind === "host");
  if (!warnsOfHistory(lines)) return "These agent hosts stop, and they start again with the background service:";
  if (hosts) return "Restarting can interrupt work in progress. Some agents may lose their conversation history. Agent hosts restart with the service. Affected agents and hosts:";
  return "Restarting can interrupt work in progress. Some agents may lose their conversation history. Affected agents:";
}

/** What Stop says, for the same lists. */
export function stopAsk(lines: readonly Pick<ServiceLine, "kind">[]): string {
  if (!lines.length) return "No agents are running.";
  const hosts = lines.some(line => line.kind === "host");
  if (!warnsOfHistory(lines)) return "These agent hosts will stop:";
  if (hosts) return "Stopping the background service can interrupt work in progress. Some agents may lose their conversation history. Affected agents and hosts:";
  return "Stopping the background service can interrupt work in progress. Some agents may lose their conversation history. Affected agents:";
}

/** The question's sentence when the running agents could not be read. The person can still go ahead. */
export const AGENTS_UNREAD = "Cotal couldn\u2019t check which agents are running. Any that are will stop.";

export function stopPreviewCopy(result: Record<string, unknown>, lines: readonly ServiceLine[]): string {
  if (result.unread === true) return AGENTS_UNREAD;
  if (!("heldAgents" in result)) return stopAsk(lines);
  const held = readHeld(result.heldAgents);
  const copy = lines.length || !heldBlocksNone(held) ? stopAsk(lines) : held.state === "unknown" ? "No agents are listed." : "";
  const unmanaged = held.state !== "known" || held.count === 0 ? ""
    : held.count === 1 ? "1 agent is running, but Cotal isn’t managing it right now." : `${held.count} agents are running, but Cotal isn’t managing them right now.`;
  return [copy, unmanaged].filter(Boolean).join(" ");
}

/** What a finished stop still has to say. */
export function stoppedNotice(result: Record<string, unknown>): string {
  const spaces = Array.isArray(result.unconfirmed) ? result.unconfirmed : [];
  const left = [
    ..."autostart" in result ? [`Cotal couldn\u2019t ${result.autostart === "on" ? "turn off automatic start" : "check that automatic start is off"}, so it may start again by itself.`] : [],
    ...spaces.length ? [`Cotal couldn\u2019t confirm that the agents in ${spaces.every(shownLabel) ? `these spaces stopped, so they may still be running: ${spaces.join(", ")}` : "every space stopped, so some may still be running"}.`] : [],
  ];
  return left.length ? ["The background service is stopped.", ...left].join(" ") : "";
}

/** One line on what the service is, for Settings. */
export function servicePortraitLine(portrait: ServicePortrait): string {
  if (portrait.busy === true) return "The background service is busy.";
  if (portrait.identityKnown === false) return "Cotal can't tell what set this service up.";
  if (portrait.availability === "absent") return "No background service is set up.";
  if (portrait.availability === "unknown") return "The background service could not be read.";
  const state = portrait.availability === "running" ? "Running" : "Stopped";
  const kind = portrait.kind === "cli" ? "set up by the command-line install" : portrait.kind === "app" ? `set up by ${portrait.own ? "this app" : "another copy of Cotal"}` : "Cotal can't tell what set it up";
  return [state, portrait.version ? `version ${portrait.version}` : "version unknown", kind].join(" · ");
}

export const REMOVE_SERVICE_ASK = "The background service and the agents it runs on this computer stop. The app and Cotal in the terminal stay available. Agents on other computers keep running, and your sign-in and spaces stay in Cotal.";

export function readPortrait(result: Record<string, unknown>): ServicePortrait {
  const availability = result.availability;
  if (availability !== "running" && availability !== "stopped" && availability !== "absent" && availability !== "unknown") throw new Error("The background service reply is unsupported.");
  if (result.identityKnown === false) return { availability: "unknown", version: null, kind: null, own: false, identityKnown: false, agents: null, lines: null, ...(result.busy === true ? { busy: true } : {}) };
  if (availability === "absent") return { availability, version: null, kind: null, own: false, identityKnown: true, agents: [], lines: [] };
  const version = typeof result.version === "string" && /^\d+\.\d+\.\d+$/.test(result.version) ? result.version : null;
  const location = typeof result.location === "string" && result.location && !/[\r\n]/.test(result.location) ? result.location : undefined;
  const kind = result.kind === "app" || result.kind === "cli" ? result.kind : null;
  const agents = result.agents === null ? null : Array.isArray(result.agents) && result.agents.every((name) => shownLabel(name)) ? result.agents as string[] : null;
  if (result.agents !== null && agents === null) throw new Error("The background service reply is unsupported.");
  const lines = result.lines === undefined ? agents?.map((label) => ({ id: label, label, kind: label.endsWith("'s agent host") ? "host" as const : "agent" as const })) ?? null : result.lines === null ? null : readServiceLines(result.lines);
  if (result.lines !== undefined && result.lines !== null && lines === undefined) throw new Error("The background service reply is unsupported.");
  const held = (availability === "stopped" || availability === "running") && "heldAgents" in result ? { heldAgents: readHeld(result.heldAgents) } : {};
  return { availability, version, location, kind, own: result.own === true, identityKnown: true, agents, lines: lines ?? null, ...held };
}
