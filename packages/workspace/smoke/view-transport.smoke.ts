/**
 * MeshView startup cancellation and connection status across a real broker outage. Run:
 * pnpm smoke:view-transport (needs nats-server on PATH).
 *
 * When the broker stops, nats.js reconnects on its own and the endpoint's `connection` event can
 * stay true for the whole outage; only its `transport` edge goes false. Every surface reads
 * `status.connected` from this model, so the model has to follow both. The observer is built with
 * `openObserver`, the same constructor `cotal watch` and `cotal console` use, and the broker is
 * stopped and restarted on the same port and store.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jetstream } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { isReachable, presenceBucket, setupSpaceStreams, type PresenceStatus } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, freePort, killAndAwaitExit, teardownOnSignal, createSuite } from "@cotal-ai/smoke-kit";
import { MeshView, type MeshSnapshot } from "../src/view/mesh-view.js";
import { openObserver } from "../src/view/observer.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const { check, finish, passed, failed } = createSuite();
async function until(probe: () => boolean, ms: number): Promise<boolean> {
  const t0 = Date.now();
  while (!probe() && Date.now() - t0 < ms) await wait(100);
  return probe();
}

async function checkStoppedDuringStart(space: string, server: string): Promise<void> {
  const view = new MeshView(openObserver({ space, server, name: "cancelled-watch" }));
  let emitted = false;
  view.on("change", () => { emitted = true; });
  try {
    const starting = view.start();
    await Promise.all([starting, view.stop()]);
    check("a view stopped during startup never begins emitting snapshots", !(await until(() => emitted, 300)));
  } finally {
    await view.stop();
  }
}

async function checkStatusCounts(view: MeshView, space: string, servers: string): Promise<void> {
  const wire = await connect({ servers });
  try {
    const ts = Date.now();
    const put = (status: PresenceStatus, stamp: number) => {
      const id = `local.${status}`;
      return jetstream(wire).publish(`$KV.${presenceBucket(space)}.${id}`, JSON.stringify({
        card: { id, name: status, kind: "agent" }, status, ts: stamp,
      }));
    };
    await put("working", ts);
    await put("waiting", ts + 1);
    await put("idle", ts + 2);
    await put("offline", ts - 2000);
    check("MeshView counts a roster containing only the four original statuses",
      await until(() => view.snapshot().agents.length === 4, 2000) &&
      JSON.stringify(view.snapshot().signals.counts) === JSON.stringify({ working: 1, waiting: 1, idle: 1, asleep: 0, offline: 1 }),
      view.snapshot().signals.counts);
    await put("asleep", ts - 1000);
    const sawSleeper = await until(() => view.snapshot().agents.some((p) => p.status === "asleep"), 2000);
    const { counts, stalestLiveTs } = view.snapshot().signals;
    check("MeshView counts the sleeper separately and accounts for every agent",
      sawSleeper && counts.asleep === 1 && Object.values(counts).reduce((a, b) => a + b, 0) === 5, counts);
    check("MeshView excludes the older asleep and offline records from live heartbeat age", stalestLiveTs === ts, stalestLiveTs);
  } finally {
    await wire.close();
  }
}

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const boot = (): ChildProcess => spawn("nats-server", ["-js", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const ready = () => awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
let srv = boot();
let release = teardownOnSignal(srv, dir);
let view: MeshView | undefined;

try {
  await ready();
  const space = "view-transport";
  await setupSpaceStreams({ servers, space });
  await checkStoppedDuringStart(space, servers);
  const ep = openObserver({ space, server: servers, name: "watch" });
  view = new MeshView(ep, {});
  let rendered: MeshSnapshot | undefined;
  view.on("change", (s: MeshSnapshot) => (rendered = s));
  await view.start();

  check("the view reports connected once started", await until(() => rendered?.status.connected === true, 3000), rendered?.status);
  await checkStatusCounts(view, space, servers);

  await killAndAwaitExit(srv, "SIGTERM");
  release();
  check("the view reports disconnected while the broker is down", await until(() => rendered?.status.connected === false, 5000), rendered?.status);
  check("a snapshot pulled on demand agrees", view.snapshot().status.connected === false, view.snapshot().status);

  srv = boot();
  release = teardownOnSignal(srv, dir);
  await ready();
  check("the view reports connected again after the broker restarts", await until(() => rendered?.status.connected === true, 15000), rendered?.status);
} finally {
  await view?.stop().catch(() => undefined);
  await killAndAwaitExit(srv, "SIGKILL");
  release();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${passed()} passed, ${failed()} failed`);
finish();
process.exit(failed() === 0 && passed() > 0 ? 0 : 1);
