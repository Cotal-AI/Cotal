import { processBirth } from "./lifetime.js";
import type { ManagerHost, ManagerPeer, SupervisorAttestation } from "./manager-host.js";

const ATTEMPT = /^[A-Za-z0-9-]{1,64}$/;
const GENERATION_OPS = ["inspect", "hold-workflows", "arm-workflow-gate", "hold-service", "release-custody", "prepare", "abort"];
/** The reasons a `hold-service` may name; the Manager's serviceHoldRefusal gives each its words. */
const HOLD_REASONS = ["update"];

/** The external frame a hosted Manager unit accepts, rebuilt from only the fields it supports, or
 *  undefined for anything else: an unknown kind or op, a malformed attempt id, or a notice the unit
 *  raises itself (`machine-supervisor-changed`), which is never accepted as input. A `hold-service` keeps a reason
 *  it knows; an unknown reason is dropped and the hold still taken. */
export function decodeExternalFrame(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const { kind, attemptId, op, reason, requested, instance, agent, lifecycle } = raw;
  if (kind === "hello") return { kind };
  if (kind === "stop") return { kind, ...(typeof requested === "boolean" ? { requested } : {}) };
  if (kind === "machine-terminal")
    return [instance, agent].every(value => typeof value === "string" && value.length > 0 && value.length <= 128) && (lifecycle === undefined || typeof lifecycle === "string" && lifecycle.length <= 128)
      ? { kind, instance, agent, lifecycle } : undefined;
  if (typeof attemptId !== "string" || !ATTEMPT.test(attemptId)) return undefined;
  if (kind === "machine-agents" || kind === "machine-connection" || kind === "machine-connectors") return { kind, attemptId };
  if (kind === "machine-agent-stop") {
    if (!raw.target || typeof raw.target !== "object" || Array.isArray(raw.target)) return undefined;
    const { instanceId, id, lifecycleUid, startedAt } = raw.target as Record<string, unknown>;
    if (![instanceId, id, lifecycleUid, startedAt].every(value => typeof value === "string" && value.length > 0 && value.length <= 256)) return undefined;
    return { kind, attemptId, target: { instanceId, id, lifecycleUid, startedAt } };
  }
  if (kind === "machine-generation" && typeof op === "string" && GENERATION_OPS.includes(op))
    return { kind, attemptId, op, ...(op === "hold-service" && typeof reason === "string" && HOLD_REASONS.includes(reason) ? { reason } : {}) };
  return undefined;
}

/** Frames that change a hosted Manager's state. Only the supervisor the service manager attests may send them. */
export function guardedFrame(frame: { kind?: unknown; op?: unknown }): boolean {
  if (frame.kind === "stop" || frame.kind === "machine-agent-stop") return true;
  return frame.kind === "machine-generation" && ["hold-workflows", "arm-workflow-gate", "hold-service", "release-custody", "prepare", "abort"].includes(String(frame.op));
}

/** The daemon service and invocation a hosted Manager unit is launched under. Carried on its argv; verified by the unit. */
export type SupervisorPins = { unit: string; invocation: string };

/** One read of a service from the service manager. */
export type ServiceRead = { unit: string; mainPid: number; controlGroup: string; invocation: string; activeState: string; bindsTo: string[] };
type PinDeps = {
  daemonUnit: string;
  env: NodeJS.ProcessEnv;
  pid: number;
  ownGroup: () => string | undefined;
  service: (unit: string) => Promise<ServiceRead>;
  pause: (ms: number) => Promise<void>;
};
type PinResult = { pins: SupervisorPins } | { pins: undefined; reason: string };

const PIN_READS = 3;
const running = (state: string) => ["active", "activating", "reloading"].includes(state);

/**
 * The pins for a hosted Manager unit this process launches, read from the service manager. The
 * launching process first proves where it runs: as the serve process of a single-process daemon it
 * must be the daemon service's main process, in that service's cgroup; as a daemon worker it must be
 * the main process of its own worker unit, in that unit's cgroup, and that unit must bind to the
 * daemon service. Then the daemon service's invocation is read. The owner's variable, when present,
 * is a cross-check only. With no pins the unit still launches, and refuses every state-changing frame.
 */
export async function supervisorLaunchPins(deps: PinDeps): Promise<PinResult> {
  let last = "the service manager did not answer";
  for (let read = 0; read < PIN_READS; read++) {
    if (read) await deps.pause(1000);
    try { return pinsFrom(deps, await placement(deps), await deps.service(deps.daemonUnit)); }
    catch (error) { last = `the service manager did not answer: ${error instanceof Error ? error.message : String(error)}`; }
  }
  return { pins: undefined, reason: last };
}

const WORKER_UNIT = /^cotal-daemon-worker-[a-f0-9]+-[a-f0-9]+\.service$/;

/** The worker unit this process claims to run as: the owner's variable, or, since a rolling worker's
 *  `serve` entry removes that variable so no child inherits it, the unit its own cgroup names. Either
 *  is only a claim; `pinsFrom` proves it against the service manager. */
async function placement(deps: PinDeps): Promise<{ worker: ServiceRead | undefined }> {
  const leaf = deps.ownGroup()?.split("/").at(-1);
  const worker = deps.env.COTAL_DAEMON_WORKER_UNIT ?? (leaf && WORKER_UNIT.test(leaf) ? leaf : undefined);
  return { worker: worker ? await deps.service(worker) : undefined };
}

function pinsFrom(deps: PinDeps, { worker }: { worker: ServiceRead | undefined }, daemon: ServiceRead): PinResult {
  const group = deps.ownGroup();
  if (daemon.unit !== deps.daemonUnit) return { pins: undefined, reason: `the daemon service answered as ${daemon.unit}, not ${deps.daemonUnit}` };
  if (!running(daemon.activeState) || !/^[a-f0-9]{32}$/.test(daemon.invocation) || /^0+$/.test(daemon.invocation)) return { pins: undefined, reason: "the daemon service has no running invocation" };
  if (worker) {
    if (worker.mainPid !== deps.pid || !group || worker.controlGroup !== group || !running(worker.activeState))
      return { pins: undefined, reason: "this process is not the main process of its daemon worker unit" };
    if (!worker.bindsTo.includes(deps.daemonUnit)) return { pins: undefined, reason: `the daemon worker unit does not bind to ${deps.daemonUnit}` };
  } else if (daemon.mainPid !== deps.pid || !group || daemon.controlGroup !== group) {
    return { pins: undefined, reason: "this process is not the daemon service's main process" };
  }
  const carried = worker ? deps.env.COTAL_DAEMON_SUPERVISOR_INVOCATION : deps.env.INVOCATION_ID;
  if (carried !== undefined && carried !== daemon.invocation) return { pins: undefined, reason: "the daemon service's invocation differs from the one this process was given" };
  return { pins: { unit: deps.daemonUnit, invocation: daemon.invocation } };
}

/** The daemon's launch order for a pinned unit: the pin read (started earlier, beside the rest of the
 *  start) is awaited before the launch admission is taken, so a slow read holds no other space's
 *  launch. Undefined when a change of the service has the admission; the caller schedules a retry. A
 *  launch that completes synchronously releases it before anything else runs; one that waits holds it
 *  while it waits. */
export async function launchPinned<T>(pins: Promise<string[]>, acquire: () => (() => void) | undefined, launch: (args: string[]) => T | Promise<T>): Promise<T | undefined> {
  const args = await pins;
  const release = acquire();
  if (!release) return undefined;
  let launched: T | Promise<T>;
  try { launched = launch(args); } catch (error) { release(); throw error; }
  if (!(launched instanceof Promise)) { release(); return launched; }
  try { return await launched; } finally { release(); }
}

/** The launch arguments for the pins, or none. */
export function supervisorLaunchArgs(result: PinResult): string[] {
  return result.pins ? ["--supervisor-unit", result.pins.unit, "--supervisor-invocation", result.pins.invocation] : [];
}

type Bound = { unit: string; pid: number; birth: string; invocation: string };
type SupervisorDecision = { accepted: false } | { accepted: true; changed: boolean };
type Proposal = { accepted: false } | { accepted: true; rebind?: Bound };
/** What the unit does with an accepted frame, run inside the same serialized decision. `admissible`
 *  re-checks the frame, its connection and its lifetime evidence after the attestation read; `run`
 *  retires stale connections, raises the notice and dispatches. If `admissible` fails, the binding is
 *  left as it was. If `run` throws, the binding has already changed: that is a failure after
 *  admission, reported as not accepted, and it is not undone. */
type Act = { admissible: () => boolean; run: (changed: boolean) => void };
/** What held when a connection was accepted. A connection may act only under that binding, and may
 *  start a rebind only if no bound supervisor was alive when it connected. */
type Opened = { generation: number; boundAlive: boolean };

/**
 * Decides whether a peer is the hosted Manager unit's supervisor: the process the service manager
 * attests as the daemon service's main process, under the service and invocation pinned at launch.
 * Without pins, with pins the service manager contradicts, or on a host that cannot attest, nothing
 * is bound and every decision refuses; the unit still serves reads. The first socket peer never
 * supplies a binding, and nothing fills it later. A later invocation is accepted only as a rebind: newly
 * attested, once the bound process is proved gone, on a connection opened after that.
 *
 * Decisions run one at a time, so a rebind and the frame that caused it are admitted in order. The
 * launch read runs beside the unit's start; a decision asked for before it ends waits for it.
 */
export function supervisorGate(host: ManagerHost, daemonHome: string | undefined, pins: SupervisorPins | undefined) {
  let bound: Bound | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let generation = 0;

  async function attest(): Promise<SupervisorAttestation | undefined> {
    if (typeof host.supervisor !== "function") return undefined;
    try { return await host.supervisor(daemonHome); } catch { return undefined; }
  }

  let unpinned: string | undefined = pins ? undefined : "the unit was launched without supervisor pins";
  if (pins && typeof host.supervisor !== "function") unpinned = "this host cannot attest a supervisor";
  // The launch read runs beside the unit's start. Every decision waits for it, since they share the queue.
  const settled = pins && !unpinned ? (async () => {
    let attested: SupervisorAttestation | undefined;
    for (let read = 0; read < PIN_READS && !attested; read++) {
      if (read) await new Promise(resolve => setTimeout(resolve, 1000));
      attested = await attest();
    }
    if (!attested) unpinned = "the service manager did not attest the daemon service at launch";
    else if (attested.unit !== pins.unit || attested.invocation !== pins.invocation) unpinned = "the attested daemon service is not the one this unit was launched under";
    else bound = { unit: pins.unit, pid: attested.pid, birth: attested.birth, invocation: attested.invocation };
    return unpinned;
  })() : Promise.resolve(unpinned);
  queue = settled.catch(() => undefined);

  async function decide(peer: ManagerPeer, opened: Opened): Promise<Proposal> {
    if (!bound || opened.generation !== generation) return { accepted: false };
    const before = processBirth(peer.pid);
    const attested = await attest();
    const after = processBirth(peer.pid);
    // `peer.birth` is the start token the listener read at acceptance; both reads around the attestation must still show it.
    if (!attested || attested.unit !== bound.unit || !peer.birth || before !== peer.birth || after !== peer.birth) return { accepted: false };
    if (attested.pid !== peer.pid || attested.birth !== before) return { accepted: false };
    if (attested.invocation === bound.invocation) return bound.pid === peer.pid && bound.birth === before ? { accepted: true } : { accepted: false };
    if (opened.boundAlive || !gone(bound)) return { accepted: false };
    return { accepted: true, rebind: { unit: bound.unit, pid: attested.pid, birth: attested.birth, invocation: attested.invocation } };
  }

  /** One local decision: validate the frame, then commit the binding change and run the unit's action,
   *  with nothing in between. A refusal before the commit changes nothing; a throw from the action
   *  after it is a failure after admission (see `Act`). */
  async function settle(peer: ManagerPeer, opened: Opened, act: Act): Promise<SupervisorDecision> {
    const proposal = await decide(peer, opened);
    if (!proposal.accepted || !act.admissible()) return { accepted: false };
    if (proposal.rebind) { bound = proposal.rebind; generation++; }
    act.run(proposal.rebind !== undefined);
    return { accepted: true, changed: proposal.rebind !== undefined };
  }

  return {
    /** Settles with why this unit has no supervisor binding, or undefined when it has one, once the launch read ends. */
    unpinned: settled,
    /** Taken when a connection is accepted, before it sends anything. */
    opened(): Opened { return { generation, boundAlive: bound === undefined ? !unpinned : !gone(bound) }; },
    /** True when a connection opened at `opened` predates the current binding; such a connection may not act. */
    stale(opened: Opened): boolean { return opened.generation !== generation; },
    /** The decision for one guarded frame from `peer` on a connection opened at `opened`, serialized with every other decision.
     *  `act` runs inside that decision when the frame is accepted. */
    admit(peer: ManagerPeer, opened: Opened, act: Act): Promise<SupervisorDecision> {
      const next = queue.then(() => settle(peer, opened, act));
      queue = next.catch(() => undefined);
      return next.catch((): SupervisorDecision => ({ accepted: false }));
    },
  };
}

/** Proved gone: no process at that pid, or one with another start token. Unreadable is not proof. */
function gone(bound: Bound): boolean {
  const birth = processBirth(bound.pid);
  if (birth !== undefined) return birth !== bound.birth;
  try { process.kill(bound.pid, 0); } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  return false;
}
