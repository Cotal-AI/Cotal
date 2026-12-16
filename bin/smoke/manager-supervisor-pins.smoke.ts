/**
 * Where a hosted Manager unit's launch pins come from: the launching process reads them from the
 * service manager at launch. It first proves where it runs. The serve process of a single-process
 * daemon must be the daemon service's main process, in that service's cgroup. A daemon worker must
 * be the main process of its own worker unit, in that unit's cgroup, and that unit must bind to the
 * daemon service. Then it reads the daemon service's invocation. The owner's variable is only a
 * cross-check: when present and different, the launch has no pins. A launch with no pins still
 * starts (the unit then refuses every state-changing frame).
 *
 * Drives `supervisorLaunchPins` over synthetic service reads, and `launchPinned`, the daemon's launch
 * order: the pin read is awaited before the launch admission is taken. No systemd, no process is started.
 *
 * Run: pnpm smoke:manager-supervisor-pins
 */
import { createSuite } from "@cotal-ai/smoke-kit";

const { check: cell, finish } = createSuite();

type ServiceRead = { unit: string; mainPid: number; controlGroup: string; invocation: string; activeState: string; bindsTo: string[] };
type PinDeps = {
  daemonUnit: string;
  env: NodeJS.ProcessEnv;
  pid: number;
  ownGroup: () => string | undefined;
  service: (unit: string) => Promise<ServiceRead>;
  pause: (ms: number) => Promise<void>;
};
type PinResult = { pins: { unit: string; invocation: string } } | { pins: undefined; reason: string };
type Module = {
  supervisorLaunchPins?: (deps: PinDeps) => Promise<PinResult>;
  launchPinned?: <T>(pins: Promise<string[]>, acquire: () => (() => void) | undefined, launch: (args: string[]) => Promise<T>) => Promise<T | undefined>;
};

const mod = await import("../daemon/manager-supervisor.js").catch(() => ({})) as Module;
const DAEMON = "cotal-daemon-0123456789abcdef.service";
const WORKER = "cotal-daemon-worker-aa-bb.service";
const INVOCATION = "1".repeat(32);
const OTHER = "2".repeat(32);
const SELF = 4242;

function services(over: Partial<Record<string, Partial<ServiceRead>>> = {}, failures = 0) {
  const base: Record<string, ServiceRead> = {
    [DAEMON]: { unit: DAEMON, mainPid: 1000, controlGroup: `/user.slice/user-1000.slice/user@1000.service/app.slice/${DAEMON}`, invocation: INVOCATION, activeState: "active", bindsTo: [] },
    [WORKER]: { unit: WORKER, mainPid: SELF, controlGroup: `/user.slice/user-1000.slice/user@1000.service/app.slice/${WORKER}`, invocation: "3".repeat(32), activeState: "active", bindsTo: [DAEMON] },
  };
  let left = failures;
  const reads: string[] = [];
  const service = async (unit: string): Promise<ServiceRead> => {
    reads.push(unit);
    if (left > 0) { left--; throw new Error("systemd did not answer"); }
    const row = base[unit];
    if (!row) throw new Error(`no unit ${unit}`);
    return { ...row, ...over[unit] };
  };
  return { service, reads, group: (unit: string) => ({ ...base[unit], ...over[unit] }).controlGroup };
}

async function pins(deps: Partial<PinDeps> & Pick<PinDeps, "service" | "ownGroup">, env: NodeJS.ProcessEnv): Promise<PinResult | undefined> {
  if (typeof mod.supervisorLaunchPins !== "function") return undefined;
  return mod.supervisorLaunchPins({ daemonUnit: DAEMON, env, pid: SELF, pause: async () => {}, ...deps });
}
const pinned = (r: PinResult | undefined) => r?.pins?.unit === DAEMON && r.pins.invocation === INVOCATION;
const unpinned = (r: PinResult | undefined, pattern: RegExp) => r !== undefined && r.pins === undefined && pattern.test((r as { reason: string }).reason);

{
  const s = services();
  const r = await pins({ service: s.service, ownGroup: () => s.group(WORKER) }, { COTAL_DAEMON_WORKER_UNIT: WORKER });
  cell("W1 a daemon worker with no owner variable reads its pins from the service manager: the daemon service and its invocation", pinned(r), r);
}
{
  const s = services();
  const r = await pins({ service: s.service, ownGroup: () => s.group(WORKER) }, { COTAL_DAEMON_WORKER_UNIT: WORKER, COTAL_DAEMON_SUPERVISOR_INVOCATION: INVOCATION });
  cell("W2 an owner variable equal to the read is accepted as a cross-check", pinned(r), r);
}
{
  const s = services();
  const r = await pins({ service: s.service, ownGroup: () => s.group(WORKER) }, { COTAL_DAEMON_WORKER_UNIT: WORKER, COTAL_DAEMON_SUPERVISOR_INVOCATION: OTHER });
  cell("W3 an owner variable that differs from the read leaves the launch without pins, naming the mismatch", unpinned(r, /invocation/), r);
}
{
  const s = services({ [WORKER]: { bindsTo: ["cotal-daemon.service"] } });
  const r = await pins({ service: s.service, ownGroup: () => s.group(WORKER) }, { COTAL_DAEMON_WORKER_UNIT: WORKER });
  cell("W4 a worker whose own unit does not bind to the daemon service has no pins", unpinned(r, /bind/), r);
}
{
  const s = services({ [WORKER]: { mainPid: 7 } });
  const r = await pins({ service: s.service, ownGroup: () => s.group(WORKER) }, { COTAL_DAEMON_WORKER_UNIT: WORKER });
  const t = services();
  const g = await pins({ service: t.service, ownGroup: () => "/user.slice/elsewhere.scope" }, { COTAL_DAEMON_WORKER_UNIT: WORKER });
  cell("W5 a worker that is not its own unit's main process, or not in that unit's cgroup, has no pins", unpinned(r, /worker/) && unpinned(g, /worker/), { r, g });
}
{
  const s = services({ [DAEMON]: { mainPid: SELF } });
  const r = await pins({ service: s.service, ownGroup: () => s.group(DAEMON) }, { INVOCATION_ID: INVOCATION });
  const t = services();
  const outside = await pins({ service: t.service, ownGroup: () => t.group(DAEMON) }, {});
  cell("W6 the serve process of a single-process daemon is pinned when it is the service's main process in its cgroup, and not otherwise",
    pinned(r) && unpinned(outside, /main process/), { r, outside });
}
{
  const once = services({}, 1);
  const recovered = await pins({ service: once.service, ownGroup: () => once.group(WORKER) }, { COTAL_DAEMON_WORKER_UNIT: WORKER });
  const always = services({}, 99);
  const lost = await pins({ service: always.service, ownGroup: () => always.group(WORKER) }, { COTAL_DAEMON_WORKER_UNIT: WORKER });
  cell("W7 a failed read is retried; after the bounded retries the launch has no pins and says why", pinned(recovered) && unpinned(lost, /service manager/) && always.reads.length <= 6, { recovered, lost, reads: always.reads.length });
}
{
  const s = services({ [DAEMON]: { unit: "cotal-daemon-other.service" } });
  const r = await pins({ service: s.service, ownGroup: () => s.group(WORKER) }, { COTAL_DAEMON_WORKER_UNIT: WORKER });
  cell("W8 a daemon service that answers under another name has no pins", unpinned(r, /service/), r);
}

// The daemon's launch order: the pin read runs before the admission, so a slow read holds no other space.
{
  const launchPinned = mod.launchPinned;
  if (typeof launchPinned !== "function") cell("L1 a slow pin read for one space does not hold the launch admission another space needs", false, "launchPinned is not exported");
  else {
    let held = false;
    const events: string[] = [];
    const acquire = (name: string) => () => { if (held) { events.push(`${name}:busy`); return undefined; } held = true; events.push(`${name}:acquired`); return () => { held = false; events.push(`${name}:released`); }; };
    let finishA!: (args: string[]) => void;
    const slowPins = new Promise<string[]>((resolve) => { finishA = resolve; });
    const a = launchPinned(slowPins, acquire("a"), async (args) => { events.push(`a:launch ${args.length}`); return "a"; });
    const b = await launchPinned(Promise.resolve(["--supervisor-unit", DAEMON]), acquire("b"), async (args) => { events.push(`b:launch ${args.length}`); return "b"; });
    finishA([]);
    const ra = await a;
    cell("L1 a slow pin read for one space does not hold the launch admission another space needs, and each launch gets its own pins",
      b === "b" && ra === "a" && events.join(",") === "b:acquired,b:launch 2,b:released,a:acquired,a:launch 0,a:released", events);
  }
}

finish();
