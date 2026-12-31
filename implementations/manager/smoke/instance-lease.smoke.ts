/**
 * The per-instance liveness lease: acquire, release and the stop fence, driven through the
 * manager's own lease methods against a stub endpoint, and the acquire against a real broker for a
 * predecessor row that is there when the create is refused and gone when it is read back.
 * Run: pnpm smoke:instance-lease   (needs nats-server on PATH; the stub cells use no broker)
 *
 * WHAT THIS SUITE GRADES. The acquire decision for each row a failed create can find: a free key, a
 * dead predecessor on this root (waited out, then created), this process's own earlier row, a row
 * rewritten during that wait, a live holder on this root, a holder on another root, an unreadable row,
 * and a stop that lands during the wait. The release reads the broker's revision and deletes only this
 * process's row, retrying a read that got no answer. A stopping manager never renews and never puts a
 * gone key back. The instance id, space and endpoint are read when a call runs, not when the manager
 * was built, because `start()` assigns the first two and smokes replace the third.
 *
 * THE REAL-BROKER CELLS make the order on purpose. A real endpoint's read-back is held until the
 * predecessor's row has been deleted, and separately until it has lapsed on the bucket's limit, so
 * the row is live when the create is refused and gone when the keeper reads it. A row a live Manager
 * holds, on this root or another, is the control that must keep refusing.
 *
 * NOT GRADED: the rest of the wire. `smoke:lease-renew`, `smoke:lease-release-reconnect` and
 * `smoke:manager-fresh-root-identity` run the other paths against a real broker. The renew verdicts
 * (`unknown`, `gone`, `taken`) are `smoke:lease-loss-keeps-serving`.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CotalEndpoint, MANAGER_LEASE_TTL_MS, isReachable, type ManagerLeaseInfo } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { Manager, ManagerInstanceLeaseHeld } from "../src/manager.js";
import { pickFreePort } from "./_free-port.js";

const { check, finish } = createSuite();

const SPACE = "instance-lease-smoke";

/** A pid that has exited and been reaped, so `kill(pid, 0)` reports it gone. */
const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
/** A pid that is certainly running and is not this process. */
const livePid = process.ppid;

// The first root is made immediately before the `try` below, and everything after it, the second
// root included, runs inside that `try`, so its `finally` removes whichever roots exist on every
// path, a throw included.
const root = mkdtempSync(join(tmpdir(), "cotal-instance-lease-"));
let otherRoot = "";

type Row = { info: ManagerLeaseInfo; revision: number; created: number };
type Info = Omit<ManagerLeaseInfo, "since">;

interface Wire {
  acquire: Array<(info: Info) => Promise<number>>;
  read: Array<(iid: string) => Promise<Row | undefined>>;
  renew?: (info: Info, revision: number) => Promise<number>;
}

interface Calls {
  acquire: Info[];
  read: string[];
  renew: number[];
  release: Array<{ iid: string; revision: number }>;
}

interface Priv {
  ep: unknown;
  managerInstanceId: string;
  leaseStopping: boolean;
  lease: {
    leaseInfo?: Info;
    leaseRevision?: number;
    acquireInstanceLease(info: Info): Promise<number>;
    releaseOwnManagerLease(): Promise<void>;
    renewLease(): Promise<void>;
  };
}

function row(pid: number, at: string, revision: number): Row {
  return { info: { holder: "local.manager", instanceId: "inst-1", runtime: "pty", root: resolve(at), pid, since: Date.now() }, revision, created: Date.now() };
}

/** A manager whose endpoint is a stub that answers each call from the next entry of its queue. The
 *  instance id is assigned after construction, as `start()` does. */
function managerWith(wire: Wire): { m: Priv; calls: Calls } {
  const manager = new Manager({ space: SPACE, runtime: "pty", workspaceRoot: root });
  const m = manager as unknown as Priv;
  const calls: Calls = { acquire: [], read: [], renew: [], release: [] };
  m.managerInstanceId = "inst-1";
  m.ep = {
    acquireManagerLease: async (info: Info) => {
      calls.acquire.push(info);
      const next = wire.acquire.shift();
      if (!next) throw new Error("unexpected acquire");
      return next(info);
    },
    readOwnManagerLease: async (iid: string) => {
      calls.read.push(iid);
      const next = wire.read.shift();
      if (!next) throw new Error("unexpected read");
      return next(iid);
    },
    renewManagerLease: async (info: Info, revision: number) => {
      calls.renew.push(revision);
      if (!wire.renew) throw new Error("unexpected renew");
      return wire.renew(info, revision);
    },
    releaseManagerLease: async (iid: string, revision: number) => { calls.release.push({ iid, revision }); },
  };
  return { m, calls };
}

function info(): Info {
  return { holder: "local.manager", instanceId: "inst-1", runtime: "pty", root: resolve(root), pid: process.pid };
}

const conflict = (): Promise<number> => Promise.reject(new Error("wrong last sequence: 3"));

/** Run `fn` with console.error captured, returning what it printed and how it settled. */
async function captured<T>(fn: () => Promise<T>): Promise<{ value?: T; error?: unknown; lines: string[] }> {
  const lines: string[] = [];
  const real = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    return { value: await fn(), lines };
  } catch (error) {
    return { error, lines };
  } finally {
    console.error = real;
  }
}

try {
  otherRoot = mkdtempSync(join(tmpdir(), "cotal-instance-lease-other-"));
  mkdirSync(join(root, ".cotal", "agents"), { recursive: true });

  console.log("\n-- acquire --");
  {
    const { m, calls } = managerWith({ acquire: [async () => 4], read: [] });
    const r = await captured(() => m.lease.acquireInstanceLease(info()));
    check("acquire: a free key is created on the first try and its revision returned", r.value === 4 && calls.acquire.length === 1 && calls.read.length === 0, { r, calls });
  }
  {
    const { m, calls } = managerWith({
      acquire: [conflict, async () => 7],
      read: [async () => row(deadPid, root, 5), async () => undefined],
    });
    const r = await captured(() => m.lease.acquireInstanceLease(info()));
    check("acquire: a dead predecessor on this root is waited out, then the key is created", r.value === 7 && calls.acquire.length === 2, { r, calls });
    check("acquire: the wait names the dead pid once", r.lines.length === 1 && r.lines[0]!.includes(`pid ${deadPid}`) && /not running on this host/.test(r.lines[0]!), r.lines);
  }
  {
    const { m, calls } = managerWith({
      acquire: [conflict, async () => 8],
      read: [async () => row(process.pid, root, 5), async () => undefined],
    });
    const r = await captured(() => m.lease.acquireInstanceLease(info()));
    check("acquire: this process's own earlier row on this root is waited out like a dead one", r.value === 8 && calls.acquire.length === 2, { r, calls });
  }
  {
    const { m, calls } = managerWith({
      acquire: [conflict],
      read: [async () => row(deadPid, root, 5), async () => row(deadPid, root, 6)],
    });
    const r = await captured(() => m.lease.acquireInstanceLease(info()));
    check("acquire: a row rewritten during the wait refuses, naming a live writer, and creates nothing", r.error instanceof Error && !(r.error instanceof ManagerInstanceLeaseHeld) && /written again while waiting/.test(r.error.message) && calls.acquire.length === 1, { r, calls });
  }
  {
    const { m, calls } = managerWith({ acquire: [conflict], read: [async () => row(livePid, root, 5)] });
    const r = await captured(() => m.lease.acquireInstanceLease(info()));
    const e = r.error as ManagerInstanceLeaseHeld;
    check("acquire: a live holder on this root refuses at once with ManagerInstanceLeaseHeld (sameRoot)", e instanceof ManagerInstanceLeaseHeld && e.sameRoot && e.held.pid === livePid && e.instanceId === "inst-1" && e.space === SPACE && calls.read.length === 1, { r, calls });
  }
  {
    const { m, calls } = managerWith({ acquire: [conflict], read: [async () => row(deadPid, otherRoot, 5)] });
    const r = await captured(() => m.lease.acquireInstanceLease(info()));
    const e = r.error as ManagerInstanceLeaseHeld;
    check("acquire: a holder on another root refuses even when its pid is gone here, and is not waited on", e instanceof ManagerInstanceLeaseHeld && !e.sameRoot && /another workspace root/.test(e.message) && calls.read.length === 1, { r, calls });
  }
  {
    const { m } = managerWith({ acquire: [conflict], read: [async () => { throw new Error("kv read timed out"); }] });
    const r = await captured(() => m.lease.acquireInstanceLease(info()));
    check("acquire: an unreadable row is a plain error carrying the create's cause, not a held lease", r.error instanceof Error && !(r.error instanceof ManagerInstanceLeaseHeld) && /could not acquire the manager lease/.test(r.error.message) && /wrong last sequence/.test(r.error.message), r);
  }
  {
    const { m, calls } = managerWith({ acquire: [conflict, conflict, conflict], read: [async () => undefined, async () => undefined, async () => undefined] });
    const r = await captured(() => m.lease.acquireInstanceLease(info()));
    check("acquire: a key read free every time is created three times in all, then refused with the first create's cause", r.error instanceof Error && !(r.error instanceof ManagerInstanceLeaseHeld) && /could not acquire the manager lease/.test(r.error.message) && /wrong last sequence/.test(r.error.message) && calls.acquire.length === 3 && calls.read.length === 3, { r, calls });
  }
  {
    const { m, calls } = managerWith({ acquire: [conflict, conflict, async () => 9], read: [async () => undefined, async () => row(deadPid, root, 5), async () => undefined] });
    const r = await captured(() => m.lease.acquireInstanceLease(info()));
    check("acquire: a second refusal that finds a dead predecessor's row goes down the wait path, then creates", r.value === 9 && calls.acquire.length === 3 && calls.read.length === 3 && r.lines.length === 1 && r.lines[0]!.includes(`pid ${deadPid}`), { r, calls });
  }
  {
    const { m, calls } = managerWith({ acquire: [conflict, conflict], read: [async () => undefined, async () => row(livePid, root, 5)] });
    const r = await captured(() => m.lease.acquireInstanceLease(info()));
    check("acquire: a second refusal that finds a live Manager's row refuses with ManagerInstanceLeaseHeld and creates nothing more", r.error instanceof ManagerInstanceLeaseHeld && calls.acquire.length === 2, { r, calls });
  }
  {
    const wire: Wire = { acquire: [conflict], read: [] };
    const { m, calls } = managerWith(wire);
    wire.read.push(async () => { m.leaseStopping = true; return undefined; });
    const r = await captured(() => m.lease.acquireInstanceLease(info()));
    check("acquire: a stop that begins before the key is read free ends it with the plain refusal and no second create", r.error instanceof Error && !(r.error instanceof ManagerInstanceLeaseHeld) && /could not acquire the manager lease/.test(r.error.message) && calls.acquire.length === 1, { r, calls });
  }
  {
    const wire: Wire = { acquire: [conflict], read: [] };
    const { m, calls } = managerWith(wire);
    wire.read.push(
      async () => row(deadPid, root, 5),
      async () => { m.leaseStopping = true; return row(deadPid, root, 5); },
    );
    const r = await captured(() => m.lease.acquireInstanceLease(info()));
    check("acquire: a stop during the wait ends it with the held refusal and no second create", r.error instanceof ManagerInstanceLeaseHeld && calls.acquire.length === 1, { r, calls });
  }

  console.log("\n-- release --");
  {
    const { m, calls } = managerWith({ acquire: [], read: [async () => row(process.pid, root, 11)] });
    m.lease.leaseRevision = 3;
    await captured(() => m.lease.releaseOwnManagerLease());
    check("release: this process's row is deleted at the broker's revision, not the cached one", calls.release.length === 1 && calls.release[0]!.revision === 11 && calls.release[0]!.iid === "inst-1", calls);
  }
  {
    const { m, calls } = managerWith({ acquire: [], read: [async () => row(livePid, root, 11)] });
    await captured(() => m.lease.releaseOwnManagerLease());
    check("release: a row another pid holds is left alone", calls.release.length === 0, calls);
  }
  {
    const { m, calls } = managerWith({ acquire: [], read: [async () => undefined] });
    await captured(() => m.lease.releaseOwnManagerLease());
    check("release: an absent row deletes nothing", calls.release.length === 0, calls);
  }
  {
    const { m, calls } = managerWith({ acquire: [], read: [async () => { throw new Error("no answer"); }, async () => row(process.pid, root, 12)] });
    const r = await captured(() => m.lease.releaseOwnManagerLease());
    check("release: a read that got no answer is tried again and the row is then deleted", calls.read.length === 2 && calls.release.length === 1 && calls.release[0]!.revision === 12 && r.error === undefined, { calls, r });
  }

  console.log("\n-- the stop fence and late binding --");
  {
    const { m, calls } = managerWith({ acquire: [], read: [], renew: async () => 2 });
    m.lease.leaseInfo = info();
    m.lease.leaseRevision = 1;
    m.leaseStopping = true;
    await captured(() => m.lease.renewLease());
    check("renew: a stopping manager does not renew", calls.renew.length === 0 && m.lease.leaseRevision === 1, { calls, revision: m.lease.leaseRevision });
  }
  {
    let finish = (_: number) => {};
    const { m, calls } = managerWith({ acquire: [], read: [], renew: () => new Promise<number>((r) => { finish = r; }) });
    m.lease.leaseInfo = info();
    m.lease.leaseRevision = 1;
    const first = m.lease.renewLease();
    await captured(() => m.lease.renewLease());
    finish(2);
    await captured(() => first);
    check("renew: a tick while a renew is in flight starts no second renew", calls.renew.length === 1 && m.lease.leaseRevision === 2, { calls, revision: m.lease.leaseRevision });
  }
  {
    const wire: Wire = { acquire: [async () => 9], read: [], renew: () => Promise.reject(new Error("timeout")) };
    const { m, calls } = managerWith(wire);
    m.lease.leaseInfo = info();
    m.lease.leaseRevision = 1;
    wire.read.push(async () => { m.leaseStopping = true; return undefined; });
    await captured(() => m.lease.renewLease());
    check("renew: a key found gone after a stop began is not put back", calls.acquire.length === 0 && m.lease.leaseRevision === 1, { calls, revision: m.lease.leaseRevision });
  }
  {
    const { m, calls } = managerWith({ acquire: [], read: [async () => undefined] });
    m.managerInstanceId = "inst-late";
    const replaced: string[] = [];
    m.ep = { ...(m.ep as object), readOwnManagerLease: async (iid: string) => { replaced.push(iid); return undefined; } };
    await captured(() => m.lease.releaseOwnManagerLease());
    check("binding: the instance id and endpoint are the ones current at the call, not at construction", replaced.length === 1 && replaced[0] === "inst-late" && calls.read.length === 0, { replaced, calls });
  }
  {
    const { m } = managerWith({ acquire: [conflict], read: [async () => row(livePid, root, 5)] });
    const r = await captured(() => m.lease.acquireInstanceLease(info()));
    check("binding: the refusal names this manager's space", r.error instanceof ManagerInstanceLeaseHeld && r.error.message.includes(`space "${SPACE}"`), r);
  }

  console.log("\n-- acquire against a real broker: the predecessor's row is gone when it is read back --");
  const brokerPort = await pickFreePort();
  const servers = `nats://127.0.0.1:${brokerPort}`;
  const brokerDir = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}instance-lease-js-`));
  let brokerOutput = "";
  const broker = spawn("nats-server", ["-a", "127.0.0.1", "-p", String(brokerPort), "-js", "-sd", brokerDir], { stdio: ["ignore", "pipe", "pipe"] });
  broker.stdout?.on("data", (chunk: Buffer) => { brokerOutput += chunk.toString(); });
  broker.stderr?.on("data", (chunk: Buffer) => { brokerOutput += chunk.toString(); });
  // A broker that cannot start (no binary on PATH, a taken port) is reported with its own words rather than
  // as an unhandled error event.
  broker.on("error", (error: Error) => { brokerOutput += `${error.message}\n`; });
  const releaseBroker = teardownOnSignal(broker, brokerDir);
  const endpoints: CotalEndpoint[] = [];
  try {
    await awaitBrokerReady(async () => broker.exitCode === null && await isReachable(servers), { servers, attempts: 60, delayMs: 120, output: () => brokerOutput });

    const within = <T>(work: Promise<T>, ms: number, what: string): Promise<T> =>
      Promise.race([work, new Promise<never>((_, reject) => { setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms).unref(); })]);
    const endpoint = async (name: string): Promise<CotalEndpoint> => {
      const ep = new CotalEndpoint({ space: SPACE, servers, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false, card: { name, kind: "endpoint" } });
      ep.on("error", () => {});
      await ep.start();
      endpoints.push(ep);
      return ep;
    };
    const infoFor = (instanceId: string): Info => ({ holder: "local.manager", instanceId, runtime: "pty", root: resolve(root), pid: process.pid });

    // The predecessor: a second endpoint that writes the rows a restart finds and, where a cell asks,
    // deletes one. It never renews, so a row it plants lapses on the bucket's limit.
    const predecessor = await endpoint("predecessor");
    const plant = (instanceId: string, at: string, pid: number): Promise<number> =>
      predecessor.acquireManagerLease({ holder: predecessor.ref().id, instanceId, runtime: "pty", root: resolve(at), pid });

    // A manager whose endpoint is real. The creates it makes are counted. With `held`, its first
    // read-back waits until the cell lets it go, so the row can change between the refused create and
    // the read. The hold is on this test's endpoint only; nothing in the keeper is replaced.
    const keeper = async (instanceId: string, held: boolean) => {
      const ep = await endpoint(`keeper-${instanceId}`);
      // The lease bucket opens on an endpoint's first lease call, not when it starts. Reading its own key,
      // which is not there yet, opens it now, so no round trip is left between a planted row and the create.
      await ep.readOwnManagerLease(instanceId);
      const manager = new Manager({ space: SPACE, runtime: "pty", workspaceRoot: root });
      const m = manager as unknown as Priv;
      m.managerInstanceId = instanceId;
      m.ep = ep;
      const counts = { creates: 0 };
      const create = ep.acquireManagerLease.bind(ep);
      ep.acquireManagerLease = async (i) => { counts.creates++; return create(i); };
      let reached: () => void = () => {}, release: () => void = () => {};
      const hold = { reached: new Promise<void>((r) => { reached = () => r(); }), release: () => release() };
      if (held) {
        const gate = new Promise<void>((r) => { release = () => r(); });
        const read = ep.readOwnManagerLease.bind(ep);
        let first = true;
        ep.readOwnManagerLease = async (id) => {
          if (first) { first = false; reached(); await gate; }
          return read(id);
        };
      }
      return { m, ep, counts, hold };
    };

    // The row is live when the create is refused and gone when the keeper reads it back: deleted by the
    // predecessor's clean stop, or lapsed on the bucket's limit after a stop that kept it.
    const goneAtRead = async (how: string, instanceId: string, makeGone: () => Promise<void>) => {
      // The keeper dials and opens its bucket first: the row's 10 s limit starts when it is planted.
      const { m, ep, counts, hold } = await keeper(instanceId, true);
      await plant(instanceId, root, deadPid);
      const acquiring = captured(() => m.lease.acquireInstanceLease(infoFor(instanceId)));
      await within(hold.reached, 15_000, "the keeper's read-back after its refused create");
      await makeGone();
      hold.release();
      const r = await acquiring;
      const row = await ep.readOwnManagerLease(instanceId);
      const why = r.error instanceof Error ? r.error.message : r.error;
      check(`acquire: a predecessor row ${how} between the refused create and its read-back is free, so the lease is taken`,
        r.error === undefined && typeof r.value === "number", { error: why, creates: counts.creates });
      check(`acquire: and after a row ${how} the broker holds the lease for this process at the revision returned`,
        row !== undefined && row.info.pid === process.pid && row.revision === r.value, { row, returned: r.value });
      check(`acquire: and after a row ${how} the create was repeated once, and only once`, counts.creates === 2, { creates: counts.creates });
    };
    await goneAtRead("deleted", "inst-deleted", () => predecessor.releaseManagerLease("inst-deleted"));
    await goneAtRead("lapsed", "inst-lapsed", async () => {
      const deadline = Date.now() + MANAGER_LEASE_TTL_MS + 10_000;
      while ((await predecessor.readOwnManagerLease("inst-lapsed")) !== undefined) {
        if (Date.now() > deadline) throw new Error("the planted lease row did not lapse on the bucket's limit");
        await new Promise((r) => setTimeout(r, 250));
      }
    });

    // The controls: a row a live Manager holds is never taken, on this root or another, and is not
    // retried. The read is the real one here, so the row is still live when it is read.
    for (const [what, at, sameRoot] of [["a live Manager's row on this root", root, true], ["a row of another root", otherRoot, false]] as const) {
      const instanceId = sameRoot ? "inst-held-here" : "inst-held-elsewhere";
      const { m, ep, counts } = await keeper(instanceId, false);
      await plant(instanceId, at, livePid);
      const r = await captured(() => m.lease.acquireInstanceLease(infoFor(instanceId)));
      const held = r.error as ManagerInstanceLeaseHeld;
      const row = await ep.readOwnManagerLease(instanceId);
      check(`acquire: ${what} refuses with ManagerInstanceLeaseHeld after one create and leaves the row`,
        held instanceof ManagerInstanceLeaseHeld && held.sameRoot === sameRoot && held.held.pid === livePid && counts.creates === 1 && row?.info.pid === livePid,
        { error: r.error instanceof Error ? r.error.message : r.error, creates: counts.creates, row });
    }
  } finally {
    for (const ep of endpoints) await ep.stop().catch(() => {});
    await killAndAwaitExit(broker);
    releaseBroker();
    rmSync(brokerDir, { recursive: true, force: true });
  }
} finally {
  // The two roots are only paths the lease rows name; nothing outside this process holds them.
  rmSync(root, { recursive: true, force: true });
  if (otherRoot !== "") rmSync(otherRoot, { recursive: true, force: true });
}

finish();
