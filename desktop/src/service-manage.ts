/** Settings copy for what the background service is running, and for Restart and Remove.
 *  A failure is one sentence and one button. Nothing here is a command or a path. */
import { DaemonRefusal, forTerminal, type Request } from "./model";

export interface ServiceLine {
  readonly id: string;
  readonly label: string;
  readonly kind: "agent" | "host";
}

export interface ServicePortrait {
  readonly availability: "running" | "stopped" | "absent" | "unknown";
  readonly version: string | null;
  readonly kind: "app" | "cli" | null;
  readonly own: boolean;
  /** False when the installation could not be read. `own` is then not a claim. */
  readonly identityKnown?: boolean;
  /** True when another process holds the repair lock. That is busy, not an unread installation. */
  readonly busy?: boolean;
  readonly agents: readonly string[] | null;
  readonly lines?: readonly ServiceLine[] | null;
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

/** What Restart says. An agent host starts again with the service. An agent does not. */
export function restartAsk(lines: readonly Pick<ServiceLine, "kind">[]): string {
  if (!lines.length) return "No agents are running now, so none stop. The background service stops and starts again.";
  const hosts = lines.some(line => line.kind === "host");
  const agents = lines.some(line => line.kind !== "host");
  if (hosts && agents) return "These agents stop, and you'll need to start them again. These agent hosts stop, and they start again with the background service:";
  if (hosts) return "These agent hosts stop, and they start again with the background service:";
  return "These agents stop, and you'll need to start them again:";
}

/** A service that could not name a space writes its id into the label. The id (`agent:<space>:…`, `host:<space>`)
 *  says which space, so the app names it from its own labels, or says another space. The id itself never changes. */
export function relabelLine(line: ServiceLine, spaceName: (space: string) => string | undefined): ServiceLine {
  const [kind, raw] = line.id.split(":");
  const space = raw?.replace(/#\d+$/, "");
  if (!space || !/^[A-Za-z0-9_-]{1,64}$/.test(space)) return line;
  const name = spaceName(space);
  if (kind === "host" && line.label === `${space}'s agent host`) return { ...line, label: name ? `${name}'s agent host` : "An agent host in another space" };
  const suffix = ` in ${space}`;
  if (kind === "agent" && line.label.endsWith(suffix)) return { ...line, label: `${line.label.slice(0, -suffix.length)} in ${name ?? "another space"}` };
  return line;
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
  if (limited) return { line, agents: portrait.agents.length ? "Agents running now:" : "No agents are running.", names: portrait.agents, fix: "repair" };
  return { line, agents: portrait.agents.length ? "Agents running now:" : "No agents are running.", names: portrait.agents, fix: null };
}

export function serviceFix(native: string | undefined): { label: string; fix: ServiceFix } {
  if (native === "AGENTS_UNREADABLE" || native === "LIFECYCLE_BLOCKED") return { label: "Check again", fix: "check" };
  if (native === "RESTART_STOPPED") return { label: "Start service", fix: "start" };
  if (native === "SERVICE_ABSENT") return { label: "Set up again", fix: "setup" };
  return { label: "Repair", fix: "repair" };
}

export function serviceSentence(error: unknown, fallback: string): string {
  return error instanceof DaemonRefusal && !forTerminal(error.message) ? error.message : fallback;
}

const ASK = {
  restart: { title: "Restart the background service?", copy: "These agents stop, and you'll need to start them again:", confirm: "Restart" },
  "remove-service": { title: "Remove the background service?", copy: "This stops the background service and every agent it runs, and disconnects this computer from your spaces. Your sign-in and your spaces stay in Cotal. After Set up again, you connect this computer to them again.", confirm: "Remove" },
} as const;

function readPortrait(result: Record<string, unknown>): ServicePortrait {
  const availability = result.availability;
  if (availability !== "running" && availability !== "stopped" && availability !== "absent" && availability !== "unknown") throw new Error("The background service reply is unsupported.");
  if (result.identityKnown === false) return { availability: "unknown", version: null, kind: null, own: false, identityKnown: false, agents: null, lines: null, ...(result.busy === true ? { busy: true } : {}) };
  if (availability === "absent") return { availability, version: null, kind: null, own: false, identityKnown: true, agents: [], lines: [] };
  const version = typeof result.version === "string" && /^\d+\.\d+\.\d+$/.test(result.version) ? result.version : null;
  const kind = result.kind === "app" || result.kind === "cli" ? result.kind : null;
  const agents = result.agents === null ? null : Array.isArray(result.agents) && result.agents.every((name) => shownLabel(name)) ? result.agents as string[] : null;
  if (result.agents !== null && agents === null) throw new Error("The background service reply is unsupported.");
  const lines = result.lines === undefined ? agents?.map((label) => ({ id: label, label, kind: label.endsWith("'s agent host") ? "host" as const : "agent" as const })) ?? null : result.lines === null ? null : readServiceLines(result.lines);
  if (result.lines !== undefined && result.lines !== null && lines === undefined) throw new Error("The background service reply is unsupported.");
  return { availability, version, kind, own: result.own === true, identityKnown: true, agents, lines: lines ?? null };
}

function shownLines(current: ServicePortrait): ServiceLine[] {
  if (current.lines?.length) return [...current.lines];
  return servicePortraitCopy(current).names.map((label) => ({ id: label, label, kind: label.endsWith("'s agent host") ? "host" as const : "agent" as const }));
}

type Deps = {
  request: (body: Request) => Promise<Record<string, unknown>>;
  action: (fn: () => Promise<void>) => Promise<void>;
  busy: () => boolean;
  start: () => Promise<void>;
  setup: () => Promise<void>;
  repair: () => Promise<void>;
  clearStop: () => void;
  /** Drop the spaces this computer was using. Remove does not reconnect them. */
  disconnected: () => void;
  /** The app's own name for a space, or undefined when it has none. */
  spaceName: (space: string) => string | undefined;
};

let deps: Deps | undefined;
let portrait: ServicePortrait | undefined;
let review: { op: "restart" | "remove-service"; lines: ServiceLine[] } | undefined;
let outcome: { sentence: string; label: string; fix: ServiceFix | null } | undefined;
let loading = false;
let shown = false;
let agentRechecked = false;

const node = <T extends HTMLElement>(id: string): T => {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing element ${id}`);
  return found as T;
};

/** The button this row shows is the button its click runs. Busy and still restarting stay Check again. */
function offeredFix(): ServiceFix | null {
  if (outcome) return outcome.fix;
  if (review || !portrait) return null;
  return portraitFix(servicePortraitCopy(portrait), agentRechecked);
}

function paint(): void {
  const copy = portrait ? servicePortraitCopy(portrait) : { line: loading ? "Checking the background service\u2026" : "", agents: null, names: [] as readonly string[], fix: null as ServiceFix | null };
  const fix = offeredFix();
  const label = outcome ? outcome.label : fix === "setup" ? "Set up again" : fix === "check" ? "Check again" : fix === "repair" ? "Repair" : "";
  node("service-portrait").textContent = outcome?.sentence || copy.line;
  node("service-agents").textContent = outcome || review ? "" : copy.agents ?? "";
  node("service-agents").hidden = !node("service-agents").textContent;
  const shownLabel = (line: ServiceLine) => deps ? relabelLine(line, deps.spaceName).label : line.label;
  const names = node("service-agent-names");
  const listedNames = portrait?.lines && copy.names.length ? portrait.lines.map(shownLabel) : copy.names;
  names.replaceChildren(...(outcome || review ? [] : listedNames).map((name) => Object.assign(document.createElement("li"), { textContent: name })));
  const asking = review !== undefined && !outcome;
  node("service-manage-confirmation").hidden = !asking;
  if (review) {
    const ask = ASK[review.op];
    node("service-manage-title").textContent = ask.title;
    node("service-manage-copy").textContent = review.op === "restart" ? restartAsk(review.lines) : ask.copy;
    node("service-manage-confirm").textContent = ask.confirm;
    const listed = node("service-manage-agents");
    listed.replaceChildren(...review.lines.map((line) => Object.assign(document.createElement("li"), { textContent: shownLabel(line) })));
  }
  const busy = deps?.busy() === true;
  node<HTMLButtonElement>("restart-service").hidden = asking || fix !== null;
  node<HTMLButtonElement>("remove-service").hidden = asking || fix !== null;
  node<HTMLButtonElement>("restart-service").disabled = busy;
  node<HTMLButtonElement>("remove-service").disabled = busy;
  const action = node<HTMLButtonElement>("service-manage-action");
  action.hidden = asking || !label;
  action.textContent = label;
  action.disabled = busy;
  node<HTMLButtonElement>("service-manage-confirm").disabled = busy;
  node<HTMLButtonElement>("service-manage-cancel").disabled = busy;
  names.hidden = names.childElementCount === 0;
  syncPowerButtons();
}

/** Stop and Start for this panel. Undefined until the portrait has been read. */
export function servicePowerShown(): { stop: boolean; start: boolean } | undefined {
  if (!portrait || review || offeredFix()) return portrait ? { stop: false, start: false } : undefined;
  const manageable = portrait.own && portrait.kind !== null && portrait.identityKnown !== false && (portrait.availability === "running" || portrait.availability === "stopped");
  return { stop: manageable && portrait.availability === "running", start: manageable && portrait.availability === "stopped" };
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

async function load(): Promise<void> {
  if (!deps || loading) return;
  loading = true;
  paint();
  try {
    portrait = readPortrait(await deps.request({ op: "service" }));
    if (portrait.agents !== null || portrait.busy === true) agentRechecked = false;
    shown = true;
  } catch (error) {
    portrait = undefined;
    outcome = { sentence: serviceSentence(error, "The background service could not be read."), label: "Repair", fix: "repair" };
  } finally { loading = false; paint(); }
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

async function submit(op: "restart" | "remove-service", lines: readonly ServiceLine[]): Promise<void> {
  if (!deps) return;
  deps.clearStop();
  await deps.action(async () => {
    // The protocol confirms an empty restart census with the bare request.
    const body: Request = lines.length || op === "remove-service" ? { op, confirm: true, agents: lines.map((line) => line.id) } : { op };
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
    // A changed census, empty included, is asked again. Nothing is sent until that is confirmed.
    const next = acceptedLines(result);
    if (next) {
      review = { op, lines: next };
      outcome = undefined;
      paint();
      node("service-manage-title").focus();
      return;
    }
    review = undefined;
    if (op === "remove-service" && (result?.state === "removed" || result?.state === "absent")) {
      outcome = { sentence: result.state === "absent" ? "No background service is set up." : "The background service is removed. Agents won't run on this computer until you set it up again.", label: "Set up again", fix: "setup" };
      deps!.disconnected();
    } else if (result?.state === "kept") outcome = { sentence: "Another copy of Cotal runs the background service, so it was not removed.", label: "Repair", fix: "repair" };
    else if (op === "restart" && result?.state === "restarted") outcome = { sentence: "The background service restarted.", label: "", fix: null };
    else outcome = undefined;
    shown = false;
    await load();
  });
}

export function clearServiceReview(): void {
  review = undefined;
  if (document.getElementById("service-portrait")) paint();
}

export function renderServiceManagement(settingsOpen: boolean): void {
  if (!document.getElementById("service-portrait")) return;
  if (!settingsOpen) { shown = false; review = undefined; return; }
  paint();
  if (!shown && !loading) void load();
}

/** Restart from outside Settings (a space row, a held release). Only the read-only portrait is requested here:
 *  the confirmation always opens, even for no agents, and nothing that can restart is sent before Confirm. */
export function restartServiceFromSpace(): void {
  if (!deps || deps.busy()) return;
  const current = deps;
  current.clearStop();
  void current.action(async () => {
    try { portrait = readPortrait(await current.request({ op: "service" })); shown = true; outcome = undefined; }
    catch (error) {
      portrait = undefined;
      outcome = { sentence: serviceSentence(error, "The background service could not be read."), label: "Repair", fix: "repair" };
      paint();
      return;
    }
    review = portraitFix(servicePortraitCopy(portrait), agentRechecked) === null ? { op: "restart", lines: shownLines(portrait) } : undefined;
    paint();
    if (review) node("service-manage-title").focus();
  });
}

export function bindServiceManagement(next: Deps): void {
  deps = next;
  node("restart-service").addEventListener("click", () => {
    const lines = portrait ? shownLines(portrait) : [];
    if (lines.length) { next.clearStop(); review = { op: "restart", lines }; outcome = undefined; paint(); node("service-manage-title").focus(); return; }
    void submit("restart", []);
  });
  node("remove-service").addEventListener("click", () => {
    const lines = portrait ? shownLines(portrait) : [];
    next.clearStop();
    review = { op: "remove-service", lines };
    outcome = undefined;
    paint();
    node("service-manage-title").focus();
  });
  node("service-manage-confirm").addEventListener("click", () => { if (review) void submit(review.op, review.lines); });
  node("service-manage-cancel").addEventListener("click", () => { review = undefined; paint(); node("restart-service").focus(); });
  node("service-manage-action").addEventListener("click", () => {
    const fix = offeredFix();
    if (fix) void next.action(() => perform(fix));
  });
  document.getElementById("start-service")?.addEventListener("click", () => {
    if (next.busy()) return;
    void next.action(() => perform("start"));
  });
}
