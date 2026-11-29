/** Settings copy for what the background service is running, and for Restart and Remove.
 *  A failure is one sentence and one button. Nothing here is a command or a path. */
import { DaemonRefusal, forTerminal, type Request } from "./model";

export interface ServicePortrait {
  readonly availability: "running" | "stopped" | "absent" | "unknown";
  readonly version: string | null;
  readonly kind: "app" | "cli" | null;
  readonly own: boolean;
  readonly agents: readonly string[] | null;
}

export type ServiceFix = "check" | "start" | "setup" | "repair";

export function servicePortraitCopy(portrait: ServicePortrait): { line: string; agents: string | null; names: readonly string[]; fix: ServiceFix | null } {
  if (portrait.availability === "absent") return { line: "No background service is set up.", agents: null, names: [], fix: "setup" };
  if (portrait.availability === "unknown") return { line: "The background service could not be read.", agents: null, names: [], fix: "check" };
  const state = portrait.availability === "running" ? "Running" : "Stopped";
  const version = portrait.version ? `version ${portrait.version}` : "the version could not be read";
  const kind = portrait.kind === "cli" ? "set up by the command-line install" : portrait.kind === "app" ? `set up by ${portrait.own ? "this app" : "another copy of Cotal"}` : "We couldn't tell what set it up";
  const limited = !portrait.own || portrait.kind === null;
  const line = limited ? `${state} \u00b7 ${version} \u00b7 ${kind}. This app can't restart or remove it.` : `${state} \u00b7 ${version} \u00b7 ${kind}.`;
  if (portrait.agents === null) return { line, agents: "The agents could not be read.", names: [], fix: "check" };
  if (limited) return { line, agents: portrait.agents.length ? "Agents running now:" : "No agents are running.", names: portrait.agents, fix: "repair" };
  return { line, agents: portrait.agents.length ? "Agents running now:" : "No agents are running.", names: portrait.agents, fix: null };
}

export function serviceFix(native: string | undefined): { label: string; fix: ServiceFix } {
  if (native === "AGENTS_UNREADABLE" || native === "LIFECYCLE_BLOCKED") return { label: "Check again", fix: "check" };
  if (native === "RESTART_STOPPED") return { label: "Start service", fix: "start" };
  if (native === "SERVICE_ABSENT" || native === "TARGET_NOT_FOUND") return { label: "Set up again", fix: "setup" };
  return { label: "Repair", fix: "repair" };
}

export function serviceSentence(error: unknown, fallback: string): string {
  return error instanceof DaemonRefusal && !forTerminal(error.message) ? error.message : fallback;
}

const ASK = {
  restart: { title: "Restart the background service?", copy: "These agents stop, and you start them again:", confirm: "Restart" },
  "remove-service": { title: "Remove the background service?", copy: "This stops the background service and every agent it runs, and disconnects this computer from your spaces. Your sign-in and your spaces stay in Cotal. After Set up again, you connect this computer to them again.", confirm: "Remove" },
} as const;

function readPortrait(result: Record<string, unknown>): ServicePortrait {
  const availability = result.availability;
  if (availability !== "running" && availability !== "stopped" && availability !== "absent" && availability !== "unknown") throw new Error("The background service reply is unsupported.");
  if (availability === "absent") return { availability, version: null, kind: null, own: false, agents: [] };
  const version = typeof result.version === "string" && /^\d+\.\d+\.\d+$/.test(result.version) ? result.version : null;
  const kind = result.kind === "app" || result.kind === "cli" ? result.kind : null;
  const agents = result.agents === null ? null : Array.isArray(result.agents) && result.agents.every((name) => typeof name === "string" && name.length > 0 && name.length <= 256 && !name.includes("\n")) ? result.agents : null;
  if (result.agents !== null && agents === null) throw new Error("The background service reply is unsupported.");
  return { availability, version, kind, own: result.own === true, agents };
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
};

let deps: Deps | undefined;
let portrait: ServicePortrait | undefined;
let review: { op: "restart" | "remove-service"; names: string[] } | undefined;
let outcome: { sentence: string; label: string; fix: ServiceFix | null } | undefined;
let loading = false;
let shown = false;

const node = <T extends HTMLElement>(id: string): T => {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing element ${id}`);
  return found as T;
};

function paint(): void {
  const copy = portrait ? servicePortraitCopy(portrait) : { line: loading ? "Checking the background service\u2026" : "", agents: null, names: [] as readonly string[], fix: null as ServiceFix | null };
  const fix = outcome ? outcome.fix : review ? null : copy.fix;
  const label = outcome ? outcome.label : fix === "setup" ? "Set up again" : fix === "check" ? "Check again" : fix === "repair" ? "Repair" : "";
  node("service-portrait").textContent = outcome?.sentence || copy.line;
  node("service-agents").textContent = outcome || review ? "" : copy.agents ?? "";
  node("service-agents").hidden = !node("service-agents").textContent;
  const names = node("service-agent-names");
  names.replaceChildren(...(outcome || review ? [] : copy.names).map((name) => Object.assign(document.createElement("li"), { textContent: name })));
  const asking = review !== undefined && !outcome;
  node("service-manage-confirmation").hidden = !asking;
  if (review) {
    const ask = ASK[review.op];
    node("service-manage-title").textContent = ask.title;
    node("service-manage-copy").textContent = ask.copy;
    node("service-manage-confirm").textContent = ask.confirm;
    const listed = node("service-manage-agents");
    listed.replaceChildren(...review.names.map((name) => Object.assign(document.createElement("li"), { textContent: name })));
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
  if (!portrait || review || outcome?.fix) return portrait ? { stop: false, start: false } : undefined;
  const manageable = portrait.own && portrait.kind !== null && (portrait.availability === "running" || portrait.availability === "stopped");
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
    shown = true;
  } catch (error) {
    portrait = undefined;
    outcome = { sentence: serviceSentence(error, "The background service could not be read."), label: "Check again", fix: "check" };
  } finally { loading = false; paint(); }
}

function acceptedNames(result: Record<string, unknown>): string[] | undefined {
  return result.state === "needs-confirm" && Array.isArray(result.agents) && result.agents.every((name) => typeof name === "string" && name.length > 0 && name.length <= 256) ? result.agents : undefined;
}

async function perform(fix: ServiceFix): Promise<void> {
  if (!deps) return;
  if (fix === "check") { outcome = undefined; shown = false; await load(); return; }
  outcome = undefined;
  if (fix === "start") await deps.start();
  else if (fix === "setup") await deps.setup();
  else await deps.repair();
  shown = false;
  if (fix !== "repair") await load();
}

async function submit(op: "restart" | "remove-service", names?: readonly string[]): Promise<void> {
  if (!deps) return;
  deps.clearStop();
  await deps.action(async () => {
    let pending: Request | undefined = names ? { op, confirm: true, agents: names } : { op };
    let retriedEmpty = false;
    let result: Record<string, unknown> | undefined;
    while (pending) {
      const body = pending;
      pending = undefined;
      try { result = await deps!.request(body); }
      catch (error) {
        const native = error instanceof DaemonRefusal ? error.native ?? error.code : undefined;
        const fix = serviceFix(native);
        outcome = { sentence: serviceSentence(error, op === "restart" ? "The background service could not be restarted." : "The background service could not be removed."), ...fix };
        review = undefined;
        paint();
        return;
      }
      const next = acceptedNames(result);
      if (next && !next.length && op === "restart" && !retriedEmpty) {
        retriedEmpty = true;
        review = undefined;
        outcome = undefined;
        paint();
        pending = { op: "restart" };
        continue;
      }
      if (next?.length) {
        review = { op, names: next };
        outcome = undefined;
        paint();
        node("service-manage-title").focus();
        return;
      }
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

export function bindServiceManagement(next: Deps): void {
  deps = next;
  node("restart-service").addEventListener("click", () => {
    const names = portrait ? servicePortraitCopy(portrait).names : [];
    if (names.length) { next.clearStop(); review = { op: "restart", names: [...names] }; outcome = undefined; paint(); node("service-manage-title").focus(); return; }
    void submit("restart");
  });
  node("remove-service").addEventListener("click", () => {
    const names = portrait ? servicePortraitCopy(portrait).names : [];
    next.clearStop();
    review = { op: "remove-service", names: [...names] };
    outcome = undefined;
    paint();
    node("service-manage-title").focus();
  });
  node("service-manage-confirm").addEventListener("click", () => { if (review) void submit(review.op, review.names); });
  node("service-manage-cancel").addEventListener("click", () => { review = undefined; paint(); node("restart-service").focus(); });
  node("service-manage-action").addEventListener("click", () => {
    const fix = outcome?.fix ?? (portrait ? servicePortraitCopy(portrait).fix : null);
    if (fix) void next.action(() => perform(fix));
  });
  document.getElementById("start-service")?.addEventListener("click", () => {
    if (next.busy()) return;
    void next.action(() => perform("start"));
  });
}
