/** When a kept Manager on an older version moves to the installed one: only after it has hosted nothing for a quiet minute. */
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadIdpSession } from "@cotal-ai/auth";
import { findMesh, isDiskFull, seatRecordPath } from "@cotal-ai/workspace";
import type { ConnectorWriter } from "./connector-writer.js";
import type { GenerationRetries } from "./generation-retry.js";
import { heldStart } from "./hosting.js";
import type { HostedGenerationWork, HostedManagerChildren } from "./manager-children.js";
import type { Live } from "./manager.js";
import type { HostedManager } from "./protocol.js";
import { ManagerUnit, ManagerUnitIdentityTimeout, type ManagerChild } from "./manager-unit.js";
import { managerStartupCode } from "./manager-start-failure.js";
import { createCustodiedMover, readBlockingCustodiedSleepers, runCustodiedPreflight } from "./manager-move-custodied.js";
import { clearMoveNote, pruneMoveNote } from "./manager-move-note.js";
import { createAgentRest, type RestPorts } from "./manager-rest.js";

export const MOVE_QUIET_MS = 60_000;
const MOVE_RETRY_MS = 300_000;
export const MOVE_WAIT_MS = 60_000;
export const MOVE_REASON = "The Manager is moving to the installed version.";
export const MOVE_NEXT = "It starts again by itself. Run the command again if it is not answering in a minute.";
const QUIET_GAP_MS = 20_000;

type Sleepers = "none" | "some" | "unreadable";
export type Occupancy = {
  status: () => Promise<{ ok: boolean; data?: unknown }>;
  inspect: () => Promise<{ seats: number; workflowsActive: boolean; runId?: string } | undefined>;
  sleepers: () => Sleepers;
};
export type MoveSteps = {
  preflight: () => Promise<string | undefined>;
  prepare: () => Promise<boolean>;
  recheck: () => Promise<boolean>;
  stop: () => Promise<void>;
  launch: () => Promise<void>;
  abort: () => Promise<void>;
};
type MoveResult = { state: "moved" } | { state: "kept"; reason: string; blocked?: true };
export type QuietPeriod = ReturnType<typeof quietPeriod>;

/** The status read counts itself as one operation in flight while it answers, in every build that can be kept. A start in flight holds one more until it ends. */
const STATUS_READ = 1;
const pendingWork = ["reservedLaunches", "retirementsPending", "deprovisioningInFlight", "staticReconciliationInFlight"] as const;
const text = (error: unknown) => error instanceof Error ? error.message : String(error);

/** True only when every read proves the Manager hosts nothing. Any failed, missing or non-zero read is occupied. */
export async function hostsNothing(occupancy: Occupancy): Promise<boolean> {
  try {
    if (occupancy.sleepers() !== "none") return false;
    const reply = await occupancy.status();
    if (!reply.ok) return false;
    const { agentCount, stopImpact: impact } = (reply.data ?? {}) as { agentCount?: unknown; stopImpact?: Record<string, unknown> };
    if (agentCount !== 0 || !impact || impact.agentScope !== "manager" || impact.maintenance !== "active") return false;
    if (impact.resumeRequired !== false || impact.stopping !== false || !Array.isArray(impact.agents) || impact.agents.length > 0) return false;
    if (impact.lifecycleInFlight !== STATUS_READ || pendingWork.some(field => impact[field] !== 0)) return false;
    const work = await occupancy.inspect();
    return work !== undefined && work.seats === 0 && !work.workflowsActive;
  } catch { return false; }
}

export function quietPeriod() {
  let since: number | undefined;
  return {
    observe(empty: boolean, now: number): boolean {
      if (!empty) { since = undefined; return false; }
      since ??= now;
      return now - since >= MOVE_QUIET_MS;
    },
  };
}

/** Whether the Manager's seat records show a seat. Unreadable unless the Manager's own folder is there to read. */
export function readSleepers(root: string, space: string): Sleepers {
  try {
    if (!lstatSync(join(root, ".cotal"), { throwIfNoEntry: false })?.isDirectory()) return "unreadable";
    const dir = dirname(seatRecordPath(root, space, "-"));
    let names: string[];
    try { names = readdirSync(dir); } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : "unreadable"; }
    let found: Sleepers = "none";
    for (const name of names.filter(file => file.endsWith(".json"))) {
      const record = JSON.parse(readFileSync(seatRecordPath(root, space, name.slice(0, -".json".length)), "utf8")) as { version?: unknown; state?: unknown };
      if (record?.version === "cotal-seat-record/v1") found = "some";
      else if (record?.version !== "cotal-seat-record/v2" || !["live", "asleep", "waking", "ended"].includes(String(record.state))) return "unreadable";
      else if (record.state !== "ended") found = "some";
    }
    return found;
  } catch { return "unreadable"; }
}

/** What the launch would refuse for, checked while the old Manager still answers. */
export async function movePrerequisites(home: string, writer: ConnectorWriter, space: string): Promise<void> {
  const entry = findMesh(space);
  if (!entry) throw new Error("this space is no longer registered on this machine");
  if (entry.mode !== "user" || entry.userAuth?.remote !== true) throw new Error("hosted Managers require a registered user-auth participant space");
  if (!loadIdpSession(home, entry.userAuth.idp.url)) throw new Error("the daemon has no sign-in for this space's provider");
  const held = await heldStart(space, home);
  if (held) throw new Error(held.reason);
  await writer.reconcile(space);
}

/** What would make the replacement fail is checked before the old Manager is touched. A string is the reason to keep it. */
export async function movePreflight(checks: { repairMismatch: () => Promise<string | undefined> | string | undefined; reconcile: () => Promise<void> }): Promise<string | undefined> {
  try {
    const mismatch = await checks.repairMismatch();
    if (mismatch) return mismatch;
    await checks.reconcile();
  } catch (error) { return text(error); }
}

/** Check, fence, re-check under the fence, then stop and launch. Work seen at any point before the stop keeps the old Manager. */
export async function moveIdleManager(steps: MoveSteps): Promise<MoveResult> {
  const blocked = await steps.preflight().catch(text);
  if (blocked) return { state: "kept", reason: blocked, blocked: true };
  let idle = false;
  try { idle = await steps.prepare() && await steps.recheck(); } catch { idle = false; }
  if (!idle) { await steps.abort(); return { state: "kept", reason: "the Manager took on work before it could be moved" }; }
  await steps.stop();
  await steps.launch();
  return { state: "moved" };
}

/** One status request at a time to one Manager from this daemon: a caller that arrives while one is in flight, for the same child and instance, joins it.
 *  The entry ends when the request settles, so the next one starts only after the Manager has finished with this one. */
export function singleFlight<T>(l: Pick<Live, "statusFlight">, child: unknown, instanceId: string, send: () => Promise<T>): Promise<T> {
  const current = l.statusFlight;
  if (current && current.child === child && current.instanceId === instanceId) return current.request as Promise<T>;
  const request: Promise<T> = send();
  const entry = { child, instanceId, request };
  l.statusFlight = entry;
  const settled = () => { if (l.statusFlight === entry) l.statusFlight = undefined; };
  request.then(settled, settled);
  return request;
}

/** Lets a start request for this Manager wait for a move in flight. False when the move outlasts the bound. */
export async function awaitMove(l: Live, ms = MOVE_WAIT_MS): Promise<boolean> {
  const moving = l.moving;
  if (!moving) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([moving.then(() => true), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms); })]); }
  finally { clearTimeout(timer); }
}

export type MoverDeps = {
  now?: () => number;
  version: string;
  enabled: boolean;
  closed: () => boolean;
  held: () => boolean;
  probe: (l: Live, instanceId: string) => Promise<{ ok: boolean; data?: unknown }>;
  generationCall: HostedManagerChildren["generationCall"];
  attempts: Map<ManagerChild, string>;
  retries: Pick<GenerationRetries, "local" | "keep" | "settle">;
  /** Recomputes whether a generation operation is pending, after the mover has let go of its attempt. */
  resume: () => void;
  stop: (l: Live) => Promise<unknown>;
  stopCooperative?: (l: Live) => Promise<boolean | void>;
  launch: (l: Live) => Promise<HostedManager>;
  launchRetainedOld?: (l: Live) => Promise<HostedManager>;
  /** The daemon's own handling of a failed launch: refusal, or a held unit to adopt again. */
  failed: (l: Live, error: unknown) => HostedManager;
  schedule: (l: Live) => void;
  refresh: (space: string) => Promise<unknown>;
  notify: () => void;
  root: (space: string) => string;
  intent: (space: string) => string;
  mismatch: () => Promise<string | undefined> | undefined;
  reason: (error: unknown) => string;
  prerequisites: (space: string) => Promise<void>;
  probeReplacementBoot?: (space: string) => Promise<void>;
  /** Puts agents to sleep and wakes them. Without it a Manager whose agents would end with it stays. */
  rest?: RestPorts;
};

/** A replacement that fails to start is retried once by the daemon's own backoff. That retry's failure is the daemon's refusal. */
function replacementLauncher(d: MoverDeps) {
  return (l: Live): Promise<HostedManager> => d.launch(l).catch((error: unknown) => {
    if (error instanceof ManagerUnitIdentityTimeout || isDiskFull(error)) return d.failed(l, error);
    l.startupFailure = managerStartupCode(error);
    l.view = { ...l.view, state: "restarting", reason: d.reason(error) };
    d.schedule(l);
    return l.view;
  }).finally(() => { l.starting = undefined; });
}

/** One call per health tick of a Manager. Moves an idle Manager after a quiet minute, a custodied Manager once its release is confirmed,
 *  and a Manager whose agents would end with it while they sleep. */
export function createIdleMover(d: MoverDeps) {
  const replacement = replacementLauncher(d);
  const clock = d.now ?? Date.now;
  const rest = createAgentRest(d, clock, quietPeriod, space => runCustodiedPreflight(d, space));
  const custodied = createCustodiedMover(d, clock, quietPeriod, rest);
  return async (l: Live, child: ManagerChild, current: () => boolean): Promise<void> => {
    if (l.child !== child) return;
    const space = l.view.space, instance = l.view.instanceId;
    const rows = l.agents?.state === "read" ? l.agents.agents : undefined;
    if (d.enabled && child instanceof ManagerUnit && l.view.state === "answering" && !l.starting && rest.step(l, child, child.version === d.version)) {
      l.quiet = undefined;
      return;
    }
    if (!current()) return;
    const candidate = d.enabled && child instanceof ManagerUnit && child.version !== d.version && !!instance;
    pruneMoveNote(l, d.notify, clock(), candidate ? undefined : "none");
    if (!candidate || l.view.state !== "answering" || l.starting || !rows) {
      l.quiet = undefined;
      return;
    }
    if (rows.length > 0 || (readSleepers(d.root(space), space) === "some" && readBlockingCustodiedSleepers(d.root(space), space) === "none")) {
      await custodied(l, child, current);
      return;
    }
    const sleepers = () => readSleepers(d.root(space), space);
    const seen: { work?: HostedGenerationWork } = {};
    const inspect = async () => (seen.work = await d.generationCall(child, randomUUID(), "inspect"));
    const idle = await hostsNothing({ status: () => d.probe(l, instance), inspect, sleepers });
    if (l.child !== child) return;
    if (!idle && seen.work?.workflowsActive === true && seen.work.seats === 0) {
      await custodied(l, child, current);
      return;
    }
    const now = clock();
    // A non-idle result does not tell us whether a custodied move is still possible.
    pruneMoveNote(l, d.notify, now, !idle && l.moveBlock?.kind !== "custodied" ? "none" : undefined);
    if (l.quietAt !== undefined && now - l.quietAt > QUIET_GAP_MS) l.quiet = undefined;
    l.quietAt = now;
    if (!current() || !(l.quiet ??= quietPeriod()).observe(idle, now) || now < (l.moveRetryAt ?? 0)) return;
    clearMoveNote(l, d.notify);
    l.quiet = undefined;
    const attempt = randomUUID();
    // Only a mover that closed the fence releases it. Until then the Manager's flags belong to whoever set them.
    let fenced = false;
    const abort = async () => {
      if (!fenced) return;
      fenced = false;
      try { await d.generationCall(child, attempt, "abort"); d.retries.settle(child, attempt); }
      catch (error) { d.retries.keep(child, attempt, error); }
      // A space that was turned off meanwhile stays off: its removal set `stopping` and stops the Manager.
      const hosted = existsSync(d.intent(space));
      if (hosted) l.stopping = false;
      d.resume();
      if (hosted && !l.child && !l.starting && !l.timer && !d.closed() && !d.held()) d.schedule(l);
    };
    let finished!: () => void;
    const prepareMark = () => { l.moving ??= new Promise<void>(resolve => { finished = resolve; }); };
    const releaseMark = () => { const done = finished; l.moving = undefined; done?.(); };
    try {
      const result = await moveIdleManager({
        preflight: () => movePreflight({ repairMismatch: () => d.mismatch(), reconcile: () => d.prerequisites(space) }),
        prepare: async () => {
          if (!current() || l.starting || l.child !== child || d.closed() || d.held()) return false;
          d.retries.local(attempt);
          d.attempts.set(child, attempt);
          prepareMark();
          fenced = true;
          l.stopping = true;
          const prepared = await d.generationCall(child, attempt, "prepare");
          return child.connected && !prepared?.workflowsActive && !d.closed() && !d.held() && l.child === child;
        },
        recheck: async () => { const work = await inspect(); return work !== undefined && work.seats === 0 && !work.workflowsActive && sleepers() === "none"; },
        stop: async () => { await d.stop(l); d.attempts.delete(child); d.resume(); },
        launch: async () => {
          l.stopping = false;
          if (d.closed() || !existsSync(d.intent(space))) return;
          if (d.held()) { l.view = { ...l.view, state: "restarting" }; return; }
          l.view = { ...l.view, state: "starting", reason: undefined, restarts: l.view.restarts + 1 };
          l.starting = replacement(l);
          await l.starting;
        },
        abort,
      });
      l.moveRetryAt = result.state === "kept" ? clock() + MOVE_RETRY_MS : undefined;
      if (result.state === "kept" && result.blocked && l.child === child && l.moveRetryAt !== undefined) {
        l.moveBlock = { child, kind: "idle", until: l.moveRetryAt,
          next: `The Manager was not moved to the installed version. ${d.reason(result.reason)} The background service checks again in ${MOVE_RETRY_MS / 60_000} minutes.` };
      }
    } catch (error) {
      l.moveRetryAt = clock() + MOVE_RETRY_MS;
      if (l.child === child) { await abort(); void d.refresh(space).catch(() => {}); }
    } finally { releaseMark(); }
    d.notify();
  };
}
