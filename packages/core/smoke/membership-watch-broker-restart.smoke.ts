/**
 * A BROKER RESTART UNDER A MEMBERSHIP WATCH: THE WATCH MUST DELIVER AGAIN WITHOUT WAITING FOR THE
 * JETSTREAM CLIENT'S IDLE-HEARTBEAT MONITOR.
 *
 * The membership bucket is memory-backed, so a broker that restarts comes back without it and the
 * space boot creates it again. The endpoint's own connection is back within a second. The watch
 * must then deliver again within a bound the transport reconnect can meet, not after the ordered
 * consumer has missed two 30 s idle heartbeats.
 *
 * Run: pnpm smoke:membership-watch-broker-restart   (needs `nats-server` on PATH; auth/JetStream, local-only)
 */
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CotalEndpoint, createSpaceAuth, isReachable, mintCreds, mintMembershipObserverCreds, newIdentity, serverConfig,
  setupSpaceStreams, startMembershipFeed, type MembershipChange, type MembershipFeedHandle,
} from "../src/index.js";
import { pickFreePort } from "./_free-port.js";
import { SMOKE_BROKER_TOKEN, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); }
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (pred: () => boolean, budgetMs: number): Promise<boolean> => {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) { if (pred()) return true; await wait(50); }
  return pred();
};

/** What the transport reconnect can meet with a wide margin. The idle-heartbeat path takes about 60 s. */
const BOUND_S = 15;
const GIVE_UP_MS = 90_000;

const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const space = `watchrestart-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));
let releaseBroker = (): void => {};
const startBroker = (): ChildProcess => {
  releaseBroker();
  const p = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
  releaseBroker = teardownOnSignal(p, dir);
  return p;
};
const reachable = async () => { for (let i = 0; i < 100; i++) { if (await isReachable(SERVERS)) return true; await wait(100); } return false; };

let broker = startBroker();
let endpoint: CotalEndpoint | undefined;
let feed: MembershipFeedHandle | undefined;
try {
  if (!(await reachable())) throw new Error(`fixture broker never came up on ${SERVERS}`);
  const provisioner = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: SERVERS, space, creds: provisioner });
  feed = await startMembershipFeed({
    servers: SERVERS, tls: false, space, accountId: auth.account.pub,
    observerCreds: await mintMembershipObserverCreds(auth, newIdentity()),
    rwCreds: await mintCreds(auth, newIdentity(), "membership-rw"), log: () => undefined,
  });
  const watcher = newIdentity();
  endpoint = new CotalEndpoint({
    space, servers: SERVERS, creds: await mintCreds(auth, watcher, "observer"),
    card: { id: watcher.id, name: "restart-watcher", kind: "endpoint" },
    channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
  });
  endpoint.on("error", () => { /* the outage's errors are expected; the cells grade the recovery */ });
  await endpoint.start();
  const deliveries: { at: number; change: MembershipChange }[] = [];
  await endpoint.watchMembership((change) => { deliveries.push({ at: Date.now(), change }); });
  check("before the restart the watch delivers its replay", await until(() => deliveries.length > 0, 5_000), deliveries.length);

  await killAndAwaitExit(broker, "SIGTERM");
  await wait(1_500);
  const restartedAt = Date.now();
  broker = startBroker();
  if (!(await reachable())) throw new Error("the restarted broker never came up");
  await setupSpaceStreams({ servers: SERVERS, space, creds: provisioner });

  const delivered = await until(() => deliveries.some((d) => d.at >= restartedAt), GIVE_UP_MS);
  const first = deliveries.find((d) => d.at >= restartedAt);
  const seconds = first ? Number(((first.at - restartedAt) / 1000).toFixed(1)) : undefined;
  console.log(`  first watch delivery after the restart: ${seconds === undefined ? `none in ${GIVE_UP_MS / 1000} s` : `${seconds} s`} (bound ${BOUND_S} s)`);
  check(`the first watch delivery after the restart arrives within ${BOUND_S} s`, delivered && seconds !== undefined && seconds <= BOUND_S, { seconds });

  console.log(`\nMEMBERSHIP-WATCH-BROKER-RESTART SMOKE ${fail === 0 ? "OK ✅" : "FAILED ❌"}  (${pass} passed, ${fail} failed)`);
} catch (e) {
  fail++;
  console.log(`  ✗ FAIL: ${(e as Error).message}`);
} finally {
  await endpoint?.stop().catch(() => {});
  await feed?.stop().catch(() => {});
  await killAndAwaitExit(broker, "SIGKILL");
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
}
process.exit(fail === 0 ? 0 : 1);
