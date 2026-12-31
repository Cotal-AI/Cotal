/** What the background service is running, and what Stop, Restart and Remove say before they go ahead. */
import { MAX_MANAGER_MAX_AGENTS as MAX_HELD_AGENTS } from "../../packages/workspace/src/manager-seat-limit.js";
import type { Part } from "./question.js";

export interface ServiceLine {
  readonly id: string;
  readonly label: string;
  readonly kind: "agent" | "host";
  /** The service knows that this agent goes on while it restarts. */
  readonly keepsRunning?: true;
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
    const row = item as { id?: unknown; label?: unknown; kind?: unknown; keepsRunning?: unknown };
    if (typeof row.id !== "string" || row.id.length === 0 || row.id.length > 512 || !shownLabel(row.label)) return undefined;
    if (row.kind !== "agent" && row.kind !== "host") return undefined;
    lines.push({ id: row.id, label: row.label as string, kind: row.kind, ...(row.keepsRunning === true ? { keepsRunning: true as const } : {}) });
  }
  return lines;
}

function shownLabel(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !value.includes("\n");
}

export type ServiceAction = "stop" | "restart" | "remove";
/** What a question says before it names the agents. Before a restart, those that the service knows to go on are named by themselves. */
const AGENTS = {
  stop: "Stopping the background service can interrupt work in progress. Some agents may lose their conversation history. Affected agents:",
  restart: "Restarting can interrupt work in progress. Some agents may lose their conversation history. Affected agents:",
  remove: "Running now:",
};
const KEPT = "These agents keep running:";
/** The service names a space's agent host only while the space still connects. */
const CONNECTING = {
  stop: "These spaces are still connecting, and that stops:",
  restart: "These spaces are still connecting. They start over with the background service:",
  remove: "Still connecting:",
};

/** The agents by name, then the spaces that still connect. */
function named(lines: readonly ServiceLine[], agents: string, connecting: string): Part[] {
  const of = (kind: ServiceLine["kind"]) => lines.filter(line => line.kind === kind).map(line => kind === "host" ? line.label.replace(/'s agent host$/, "") || line.label : line.label);
  return [{ text: agents, items: of("agent") }, { text: connecting, items: of("host") }].filter(part => part.items.length);
}

const REMOVE = "The background service and the agents it runs on this computer stop. The app and Cotal in the terminal stay available. Agents on other computers keep running, and your sign-in and spaces stay in Cotal.";
const COMPUTERS = "To remove it there, go to Computers in Cotal Cloud.";

export interface RemainingComputerSpaces {
  readonly names?: readonly string[];
  readonly cloud?: "only" | "some";
}

/** Nothing when Cotal knows that no space lists this computer. */
export function remainingComputers({ names, cloud }: RemainingComputerSpaces = {}, removed = false): string | undefined {
  if (names?.length === 0) return undefined;
  const listing = !names ? "Your spaces may still list this computer."
    : removed ? `When you removed it, ${names.length === 1 ? "1 space" : `${names.length} spaces`} still listed this computer: ${new Intl.ListFormat("en").format(names)}.`
    : names.length === 1 ? `${names[0]} still lists this computer.` : `These spaces still list this computer: ${new Intl.ListFormat("en").format(names)}.`;
  return cloud === "only" ? `${listing} ${COMPUTERS}` : cloud === "some" ? `${listing} For the spaces on Cotal Cloud, go to Computers there.` : listing;
}

/** What the person reads before Stop, Restart or Remove, wherever they chose it: the agents by name, or that they could not be read. It
 *  never holds the answer back. While the agents are being read it says so, and shows no list that may be out of date. */
export function serviceQuestion(what: ServiceAction, portrait: ServicePortrait | undefined, looking: boolean, remaining?: RemainingComputerSpaces): Part[] {
  const listed = remainingComputers(remaining);
  const say = (...parts: Part[]) => what === "remove" ? [{ text: REMOVE }, ...(listed ? [{ text: listed }] : []), ...parts] : parts;
  if (looking) return say({ text: "Checking which agents are running. Any that are will stop." });
  if (!portrait?.lines) return say({ text: "Cotal couldn\u2019t check which agents are running. Any that are will stop." }, ...heldCount(portrait));
  const { lines, heldAgents: held } = portrait, more: Part[] = heldCount(portrait);
  if (held?.state === "unknown") more.push({ text: `Cotal couldn\u2019t check whether ${lines.length ? "other " : ""}agents are running. Any that are will stop.` });
  if (!lines.length) return say(...more.length ? more : [{ text: "No agents are running." }]);
  const kept = what === "restart" ? lines.filter(line => line.keepsRunning) : [], rest = lines.filter(line => !kept.includes(line));
  return say(...named(rest, AGENTS[what], CONNECTING[what]), ...named(kept, KEPT, KEPT), ...more);
}

/** Agents that go on without the service being able to say more about them than how many they are. */
function heldCount(portrait: ServicePortrait | undefined): Part[] {
  const held = portrait?.heldAgents;
  if (held?.state !== "known" || !held.count) return [];
  return [{ text: held.count === 1 ? "1 agent is running, but Cotal isn\u2019t managing it right now." : `${held.count} agents are running, but Cotal isn\u2019t managing them right now.` }];
}

/** What runs in the service now, for Settings: the agents by name, and what couldn't be read. */
export function serviceRuns(portrait: ServicePortrait): Part[] {
  const { availability, lines, heldAgents: held } = portrait;
  if (availability !== "running" && availability !== "stopped") return [];
  const more = heldCount(portrait), unread = { text: `Cotal couldn\u2019t check ${lines?.length || more.length ? "whether other" : "which"} agents are running.` };
  if (!lines) return [...more, ...availability === "running" || held?.state === "unknown" ? [unread] : []];
  const parts: Part[] = [
    ...named(lines, "Running now:", "Still connecting:"), ...more, ...held?.state === "unknown" ? [unread] : [],
  ];
  return parts.length || availability === "stopped" ? parts : [{ text: "No agents are running." }];
}

/** Another copy of Cotal set the service up, and that is certain. This app may stop it for the person, and changes nothing else about it. */
export const setUpElsewhere = (portrait: ServicePortrait | undefined): boolean =>
  portrait !== undefined && portrait.identityKnown !== false && portrait.availability !== "absent" && portrait.availability !== "unknown" && !portrait.own;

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

export function readPortrait(result: Record<string, unknown>): ServicePortrait {
  const availability = result.availability;
  if (availability !== "running" && availability !== "stopped" && availability !== "absent" && availability !== "unknown") throw new Error("The background service reply is unsupported.");
  if (result.identityKnown === false) return { availability: "unknown", version: null, kind: null, own: false, identityKnown: false, agents: null, lines: null, ...(result.busy === true ? { busy: true } : {}) };
  // Nothing is recorded, so nobody was asked which agents run. A service that lost its record may still run some.
  if (availability === "absent") return { availability, version: null, kind: null, own: false, identityKnown: true, agents: null, lines: null };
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
