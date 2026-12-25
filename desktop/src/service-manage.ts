/** Settings copy for what the background service is running, and for Restart and Remove.
 *  A failure has one sentence and a button when there is a step to take. */
import { DaemonRefusal, forTerminal, type Request } from "./model";
import { progressCopy } from "./action-progress";
import { revealInScroller } from "./reveal";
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

function runningHeldNote(held: Held | undefined): string {
  if (held?.state !== "known" || held.count === 0) return "";
  return held.count === 1 ? "1 agent is running, but Cotal isn’t managing it right now."
    : `${held.count} agents are running, but Cotal isn’t managing them right now.`;
}

/** The one sentence about held agents. A known zero says nothing. An unchecked state says "other" only beside an ordinary agent, since a host is not a running agent, and says nothing beside an unreadable list. */
function heldNote(held: Held | undefined, listed: readonly Pick<ServiceLine, "kind">[] | null): string {
  if (held === undefined) return "";
  if (held.state === "known") return held.count === 0 ? "" : `${held.count} agent${held.count === 1 ? " is" : "s are"} still running while the service is stopped.`;
  if (listed === null) return "";
  return listed.some((line) => line.kind !== "host") ? "Cotal couldn\u2019t check whether any other agents are running." : "Cotal couldn\u2019t check whether any agents are running.";
}

export type ServiceFix = "check" | "start" | "setup" | "repair";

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
  return [copy, runningHeldNote(held)].filter(Boolean).join(" ");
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

/** A heading points at its confirmation's sentence while that sentence warns, so the warning is read with the heading. */
export function describeWarning(title: HTMLElement, copy: string, warns: boolean): void {
  const ids = (title.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(id => id && id !== copy);
  if (warns) ids.push(copy);
  if (ids.length) title.setAttribute("aria-describedby", ids.join(" "));
  else title.removeAttribute("aria-describedby");
}

/** The first unreadable-agent press checks again. The same result then offers Repair. */
export function nextAgentFix(fix: ServiceFix | null, rechecked: boolean): ServiceFix | null {
  return fix === "check" && rechecked ? "repair" : fix;
}

/** Check again stays for a busy service. Only an unreadable agent list turns into Repair. */
export function portraitFix(copy: { agents: string | null; fix: ServiceFix | null }, rechecked: boolean): ServiceFix | null {
  return copy.agents === "The agents could not be read." ? nextAgentFix(copy.fix, rechecked) : copy.fix;
}

export function servicePortraitCopy(portrait: ServicePortrait): { line: string; agents: string | null; names: readonly string[]; fix: ServiceFix | null } {
  if (portrait.busy === true) return { line: "The background service is busy.", agents: null, names: [], fix: "check" };
  if (portrait.identityKnown === false) return { line: "We couldn't tell what set it up.", agents: null, names: [], fix: "repair" };
  if (portrait.availability === "absent") return { line: "No background service is set up.", agents: null, names: [], fix: "setup" };
  if (portrait.availability === "unknown") return { line: "The background service could not be read.", agents: null, names: [], fix: "repair" };
  const state = portrait.availability === "running" ? "Running" : "Stopped";
  const version = portrait.version ? `version ${portrait.version}` : "version unknown";
  const kind = portrait.kind === "cli" ? "set up by the command-line install" : portrait.kind === "app" ? `set up by ${portrait.own ? "this app" : "another copy of Cotal"}` : "we couldn't tell what set it up";
  const limited = !portrait.own || portrait.kind === null;
  const line = limited ? `${state} \u00b7 ${version} \u00b7 ${kind}. This app can't restart or remove it.` : `${state} \u00b7 ${version} \u00b7 ${kind}.`;
  if (portrait.agents === null) return { line, agents: "The agents could not be read.", names: [], fix: limited ? "repair" : "check" };
  const agents = portrait.agents.length ? "Agents running now:" : !heldBlocksNone(portrait.heldAgents) ? "No agents are running."
    : portrait.availability === "running" && portrait.heldAgents?.state === "unknown" ? "No agents are listed." : null;
  if (limited) return { line, agents, names: portrait.agents, fix: "repair" };
  return { line, agents, names: portrait.agents, fix: null };
}

export function serviceFix(native: string | undefined): { label: string; fix: ServiceFix | null } {
  if (native === "RESTART_ADMISSION_UNSUPPORTED") return { label: "", fix: null };
  if (native === "AGENTS_UNREADABLE" || native === "LIFECYCLE_BLOCKED") return { label: "Check again", fix: "check" };
  if (native === "RESTART_STOPPED") return { label: "Start service", fix: "start" };
  if (native === "SERVICE_ABSENT") return { label: "Set up again", fix: "setup" };
  return { label: "Repair", fix: "repair" };
}

export function serviceSentence(error: unknown, fallback: string): string {
  return error instanceof DaemonRefusal && !forTerminal(error.message) ? error.message : fallback;
}

const ASK = {
  restart: { title: "Restart the background service?", copy: "Restarting can interrupt work in progress. Some agents may lose their conversation history. Affected agents:", confirm: "Restart" },
  "remove-service": { title: "Remove the background service?", copy: "The background service and the agents it runs on this computer stop. The app and Cotal in the terminal stay available. Agents on other computers keep running. Your sign-in and spaces stay in Cotal. After Set up again, you can reconnect this computer to your spaces.", confirm: "Remove" },
} as const;

function readPortrait(result: Record<string, unknown>): ServicePortrait {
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

function shownLines(current: ServicePortrait): ServiceLine[] {
  if (current.lines?.length) return [...current.lines];
  return servicePortraitCopy(current).names.map((label) => ({ id: label, label, kind: label.endsWith("'s agent host") ? "host" as const : "agent" as const }));
}

type Deps = {
  request: (body: Request, background?: boolean) => Promise<Record<string, unknown>>;
  action: (message: string, fn: () => Promise<void>) => Promise<void>;
  busy: () => boolean;
  start: () => Promise<void>;
  setup: () => Promise<void>;
  repair: () => Promise<void>;
  clearStop: () => void;
  /** Drop the spaces this computer was using. Remove does not reconnect them. */
  disconnected: () => void;
};

let deps: Deps | undefined;
let portrait: ServicePortrait | undefined;
let review: { op: "restart" | "remove-service"; lines: ServiceLine[]; generation: number; held?: Held; running?: boolean; unread?: boolean } | undefined;
let readError: string | undefined;
let outcome: { sentence: string; label: string; fix: ServiceFix | null } | undefined;
let stopSentence: string | undefined;
let loading = false;
let shown = false;
let agentRechecked = false;
let inventorySnapshot: string | undefined;
let reloadInventory = false;
/** The managed lines the last changed question put into the portrait, and how many times that has happened. A full read that started before the latest refresh keeps its own service fields and takes these lines. */
let refreshedLines: ServiceLine[] | undefined;
let refreshes = 0;
/** A successful Restart or a newly observed service retires pending reads and questions, even if the agents are unchanged. */
let serviceGeneration = 0;
let instance: string | undefined;
let checking = false;
let settingsShown = false;
const CHECKING_LINE = "Checking the background service\u2026";

/** A portrait whose managed lines can be replaced: the service is owned, known and readable, and running or stopped. */
function replaceable(current: ServicePortrait): boolean {
  return current.own && current.kind !== null && current.identityKnown !== false && current.busy !== true && current.agents !== null
    && (current.availability === "running" || current.availability === "stopped");
}

function withLines(current: ServicePortrait, lines: readonly ServiceLine[]): ServicePortrait {
  return { ...current, agents: lines.map((line) => line.label), lines: [...lines] };
}

const node = <T extends HTMLElement>(id: string): T => {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing element ${id}`);
  return found as T;
};

/** The status line takes the focus of a control that is gone. Enter does nothing there, and Tab goes on to the next control. */
function focusServiceLine(options?: FocusOptions): void {
  const line = node("service-portrait");
  line.tabIndex = -1;
  line.focus(options);
}

/** The button this row shows is the button its click runs. Busy and still restarting stay Check again. */
function offeredFix(): ServiceFix | null {
  if (stopSentence !== undefined) return null;
  if (outcome) return outcome.fix;
  if (readError !== undefined) return "repair";
  if (review || !portrait || checking) return null;
  return portraitFix(servicePortraitCopy(portrait), agentRechecked);
}

function paint(): void {
  const expired = review !== undefined && review.generation !== serviceGeneration;
  // New service details can wrap above the question. Respect an intentional scroll away.
  const focused = document.activeElement;
  const box = expired && node("service-manage-confirmation").contains(focused) ? focused?.getBoundingClientRect() : undefined;
  const inView = box && box.height > 0 && box.top >= 0 && box.bottom <= document.documentElement.clientHeight;
  const showingOutcome = stopSentence !== undefined || outcome !== undefined || (readError !== undefined && !expired);
  const copy = portrait ? servicePortraitCopy(portrait) : { line: readError ?? (checking || loading ? CHECKING_LINE : ""), agents: null, names: [] };
  const fix = offeredFix();
  const label = stopSentence !== undefined ? "" : outcome ? outcome.label : fix === "setup" ? "Set up again" : fix === "check" ? "Check again" : fix === "repair" ? "Repair" : "";
  const line = expired ? `${copy.line} The service changed. Cancel and review again.` : copy.line;
  node("service-portrait").textContent = stopSentence ?? (outcome?.sentence || line);
  const location = node("service-location");
  location.textContent = portrait?.location ? `Runs from ${portrait.location}` : "";
  location.hidden = !location.textContent;
  node("service-agents").textContent = showingOutcome || review ? "" : copy.agents ?? "";
  node("service-agents").hidden = !node("service-agents").textContent;
  const names = node("service-agent-names");
  names.replaceChildren(...(showingOutcome || review ? [] : copy.names).map((name) => Object.assign(document.createElement("li"), { textContent: name })));
  const asking = review !== undefined && !showingOutcome;
  node("service-manage-confirmation").hidden = !asking;
  const summaryNote = showingOutcome || review || !portrait ? "" : portrait.availability === "running" ? runningHeldNote(portrait.heldAgents)
    : heldNote(portrait.heldAgents, portrait.agents === null ? null : shownLines(portrait));
  node("service-held-note").textContent = summaryNote;
  node("service-held-note").hidden = !summaryNote;
  // Never rewrite an open question with the replacement's agents or warnings.
  if (review && !expired) {
    const held = review.running ? review.held : portrait?.availability === "stopped" ? portrait.heldAgents : undefined;
    const reviewNote = review.running ? runningHeldNote(held) : heldNote(held, review.lines);
    node("service-manage-held").textContent = reviewNote;
    node("service-manage-held").hidden = !reviewNote;
    const ask = ASK[review.op];
    node("service-manage-title").textContent = ask.title;
    const asked = review.unread ? AGENTS_UNREAD : review.op !== "restart" ? ask.copy
      : review.running && review.lines.length === 0 && held?.state === "unknown" ? "No agents are listed." : restartAsk(review.lines, held);
    node("service-manage-copy").textContent = asked;
    node("service-manage-copy").hidden = !asked;
    describeWarning(node("service-manage-title"), "service-manage-copy", review.op === "restart" && warnsOfHistory(review.lines));
    node("service-manage-confirm").textContent = ask.confirm;
    const listed = node("service-manage-agents");
    listed.replaceChildren(...review.lines.map((line) => Object.assign(document.createElement("li"), { textContent: line.label })));
  }
  const busy = deps?.busy() === true;
  const hideManagement = asking || showingOutcome || checking || fix !== null;
  const restart = node<HTMLButtonElement>("restart-service");
  const remove = node<HTMLButtonElement>("remove-service");
  // A hidden button loses keyboard focus to the document. A question that opens takes the focus itself.
  if (hideManagement && !asking && (focused === restart || focused === remove)) focusServiceLine({ preventScroll: true });
  restart.hidden = hideManagement;
  remove.hidden = hideManagement;
  restart.disabled = busy;
  remove.disabled = busy;
  const action = node<HTMLButtonElement>("service-manage-action");
  action.hidden = asking || !label;
  action.textContent = label;
  action.disabled = busy;
  const confirm = node<HTMLButtonElement>("service-manage-confirm");
  const cancel = node<HTMLButtonElement>("service-manage-cancel");
  cancel.disabled = busy;
  if (expired && document.activeElement === confirm) cancel.focus();
  confirm.disabled = busy || expired;
  names.hidden = names.childElementCount === 0;
  syncPowerButtons();
  if (inView && focused instanceof HTMLElement && document.activeElement === focused) revealInScroller(focused);
}

/** Stop and Start for this panel. Undefined until the portrait has been read. */
export function servicePowerShown(): { stop: boolean; start: boolean } | undefined {
  if (stopSentence !== undefined || checking || readError !== undefined) return { stop: false, start: false };
  if (!portrait || review || outcome) return portrait ? { stop: false, start: false } : undefined;
  // Stop needs neither the list of agents nor an answer from the service.
  const manageable = portrait.own && portrait.kind !== null && portrait.identityKnown !== false;
  return { stop: portrait.busy === true || manageable && (portrait.availability === "running" || portrait.availability === "unknown"), start: manageable && portrait.availability === "stopped" };
}

function syncPowerButtons(): void {
  const shown = servicePowerShown();
  const stop = document.getElementById("stop-service");
  const start = document.getElementById("start-service");
  if (!shown || !stop || !start) return;
  const confirming = node("service-confirmation").hidden === false;
  const retrying = document.getElementById("service-stop-refusal")?.hidden === false;
  const unknown = document.getElementById("service-stop-result")?.hidden === false || document.getElementById("service-start-result")?.hidden === false;
  stop.hidden = confirming || unknown || retrying || !shown.stop;
  start.hidden = unknown || retrying || !shown.start;
}

function serviceChanged(): void {
  serviceGeneration++;
  portrait = undefined;
  readError = undefined;
  agentRechecked = false;
  refreshedLines = undefined;
  shown = false;
  checking = true;
}

async function load(background = false): Promise<void> {
  if (!deps || loading) return;
  loading = true;
  paint();
  const started = refreshes;
  const generation = serviceGeneration;
  try {
    const read = readPortrait(await deps.request({ op: "service" }, background));
    if (generation !== serviceGeneration) return;
    readError = undefined;
    portrait = refreshes !== started && refreshedLines && replaceable(read) ? withLines(read, refreshedLines) : read;
    if (portrait.agents !== null || portrait.busy === true) agentRechecked = false;
  } catch (error) {
    if (generation !== serviceGeneration) return;
    portrait = undefined;
    readError = serviceSentence(error, "The background service could not be read.");
  } finally {
    loading = false;
    if (generation === serviceGeneration) { shown = settingsShown; checking = false; }
    if (settingsShown && (reloadInventory || generation !== serviceGeneration)) { reloadInventory = false; void load(true); }
    else paint();
  }
}

function acceptedLines(result: Record<string, unknown>): ServiceLine[] | undefined {
  if (result.state !== "needs-confirm") return undefined;
  return readServiceLines(result.lines ?? result.agents);
}

async function perform(fix: ServiceFix): Promise<void> {
  if (!deps) return;
  if (fix === "check") { outcome = undefined; agentRechecked = true; shown = false; await load(); return; }
  outcome = undefined;
  if (fix === "start") await deps.start();
  else if (fix === "setup") await deps.setup();
  else await deps.repair();
  shown = false;
  if (fix !== "repair") await load();
}

async function submit(op: "restart" | "remove-service", lines?: readonly ServiceLine[]): Promise<void> {
  if (!deps) return;
  deps.clearStop();
  const generation = serviceGeneration;
  let reload = false;
  await deps.action(op === "restart" ? progressCopy.restartService : progressCopy.removeService, async () => {
    const body: Request = lines ? { op, confirm: true, agents: lines.map((line) => line.id) } : { op };
    let result: Record<string, unknown>;
    try { result = await deps!.request(body); }
    catch (error) {
      const native = error instanceof DaemonRefusal ? error.native ?? error.code : undefined;
      const fix = serviceFix(native);
      outcome = { sentence: serviceSentence(error, op === "restart" ? "The background service could not be restarted." : "The background service could not be removed."), ...fix };
      review = undefined;
      paint();
      return;
    }
    const next = acceptedLines(result);
    if (next) {
      if (generation !== serviceGeneration) return;
      const unread = result.unread === true;
      review = { op, lines: next, generation, ...(unread ? { unread } : {}), ...(portrait?.availability === "running" ? { running: true, held: review?.held ?? portrait.heldAgents } : {}) };
      if (portrait && !unread && replaceable(portrait)) { portrait = withLines(portrait, next); refreshedLines = next; refreshes++; }
      outcome = undefined;
      paint();
      node("service-manage-title").focus();
      // A question asked again comes fully into view.
      revealInScroller(node("service-manage-confirmation"));
      return;
    }
    review = undefined;
    refreshedLines = undefined;
    if (op === "remove-service" && (result?.state === "removed" || result?.state === "absent")) {
      outcome = { sentence: result.state === "absent" ? "No background service is set up." : "The background service is removed.", label: "Set up again", fix: "setup" };
      deps!.disconnected();
    } else if (result?.state === "kept") outcome = { sentence: "Another copy of Cotal runs the background service, so it was not removed.", label: "Repair", fix: "repair" };
    else outcome = undefined;
    if (op === "restart" && result?.state === "restarted") { serviceChanged(); paint(); }
    shown = false;
    reload = true;
  });
  if (reload) void load();
}

export function clearServiceReview(): void {
  review = undefined;
  if (document.getElementById("service-portrait")) paint();
}

export function renderServiceManagement(settingsOpen: boolean, status?: Record<string, unknown>, skipLoad = false, stopRefusal?: string): void {
  if (!document.getElementById("service-portrait")) return;
  stopSentence = settingsOpen ? stopRefusal : undefined;
  settingsShown = settingsOpen;
  // Observe replacements even while closed: a read from the previous visit can still be in flight.
  if (status?.state === "ready" && typeof status.version === "string" && typeof status.pid === "number" && typeof status.startedAt === "string") {
    const next = JSON.stringify([status.version, status.pid, status.startedAt]);
    if (instance !== undefined && instance !== next) serviceChanged();
    instance = next;
  }
  if (!settingsOpen) {
    if (outcome?.fix === null) outcome = undefined;
    shown = false; review = undefined; inventorySnapshot = undefined; reloadInventory = false; refreshedLines = undefined;
    return;
  }
  const snapshot = serviceInventorySnapshot(status);
  if (inventorySnapshot !== undefined && inventorySnapshot !== snapshot) {
    shown = false;
    if (loading) reloadInventory = true;
  }
  inventorySnapshot = snapshot;
  paint();
  if (!shown && !loading && !skipLoad) void load(true);
}

/** Ignore timestamps and other observations that cannot change the service's running list. */
function serviceInventorySnapshot(status: Record<string, unknown> | undefined): string {
  const starting = Array.isArray(status?.managers) ? status.managers.filter(row => row?.state === "starting").map(row => row.space) : [];
  const agents = Array.isArray(status?.agents) ? status.agents.map(row => {
    const inventory: { state?: string; name?: string; lifecycleUid?: string }[] = Array.isArray(row?.agents) ? row.agents : [];
    const running = inventory.filter(agent => agent?.state === "running").map(agent => [agent.name, agent.lifecycleUid]);
    return [row?.space, row?.state, running];
  }) : [];
  return JSON.stringify([starting, agents]);
}

export function bindServiceManagement(next: Deps): void {
  deps = next;
  async function ask(op: "restart" | "remove-service"): Promise<void> {
    if (checking || next.busy()) return;
    if (op === "restart" && !portrait?.lines) { void submit(op); return; }
    const generation = serviceGeneration;
    const running = portrait?.availability === "running" && portrait.heldAgents !== undefined;
    let held = portrait?.heldAgents;
    if (running) {
      await next.action(progressCopy.readService, async () => {
        try {
          const fresh = readPortrait(await next.request({ op: "service" }));
          if (settingsShown && generation === serviceGeneration) portrait = fresh;
          held = fresh.heldAgents;
        } catch { held = { state: "unknown" }; }
      });
      if (!settingsShown || generation !== serviceGeneration) return;
      if (!portrait || !replaceable(portrait)) { paint(); return; }
    }
    next.clearStop();
    review = { op, lines: portrait ? shownLines(portrait) : [], generation, held, running: portrait?.availability === "running" };
    outcome = undefined;
    paint();
    node("service-manage-title").focus();
    revealInScroller(node("service-manage-confirmation"));
  }
  node("restart-service").addEventListener("click", () => void ask("restart"));
  node("remove-service").addEventListener("click", () => void ask("remove-service"));
  node("service-manage-confirm").addEventListener("click", () => {
    if (review?.generation === serviceGeneration) void submit(review.op, review.lines);
  });
  node("service-manage-cancel").addEventListener("click", () => {
    const asked = node(review?.op === "remove-service" ? "remove-service" : "restart-service");
    review = undefined; paint();
    const action = node("service-manage-action");
    if (!asked.hidden) asked.focus();
    else if (!action.hidden) action.focus();
    else focusServiceLine();
  });
  node("service-manage-action").addEventListener("click", () => {
    const fix = offeredFix();
    if (fix) void next.action(fix === "check" ? progressCopy.readService : fix === "start" ? progressCopy.startService : fix === "setup" ? progressCopy.installService : progressCopy.planRepair, () => perform(fix));
  });
  document.getElementById("start-service")?.addEventListener("click", () => {
    if (next.busy()) return;
    void next.action(progressCopy.startService, () => perform("start"));
  });
}
