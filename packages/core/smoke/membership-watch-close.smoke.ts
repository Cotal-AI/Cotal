/**
 * A MEMBERSHIP WATCH WHOSE RE-ARM CAN NEVER SUCCEED IS CLOSED THROUGH onClosed, ON A BROKER WITH REAL PERMISSIONS.
 *
 * A watch that cannot be re-armed after a reconnect must not leave its caller showing the membership from
 * before the disconnect as live. A refusal that waiting cannot heal (a revoked grant) closes the watch at the
 * first refusal. A missing membership store may be coming back after a broker restart, so it gets a bound.
 *
 * Run: pnpm smoke:membership-watch-close   (needs `nats-server` on PATH; auth/JetStream, local-only; about 90 s)
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import {
  CotalEndpoint, createSpaceAuth, isReachable, membershipBucket, mintCreds, newIdentity, serverConfig, setupSpaceStreams,
  standaloneConnectOpts, type MembershipChange,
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

/** The bound a missing store gets before the watch is closed, as the docs state it. */
const STORE_WAIT_MS = 60_000;

const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const space = `watchclose-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));
const broker = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
const stream = `KV_${membershipBucket(space)}`;

const endpoints: CotalEndpoint[] = [];
/** One endpoint on `creds`, with every connection it opens counted for requests on the membership store. */
const newEndpoint = async (name: string, creds: string | (() => Promise<string>), identity = newIdentity()) => {
  const storeRequests: string[] = [];
  const hook = (nc: NatsConnection) => {
    const request = nc.request.bind(nc);
    nc.request = ((subject: string, ...rest: unknown[]) => {
      if (subject.includes(stream)) storeRequests.push(subject);
      return (request as (...a: unknown[]) => Promise<unknown>)(subject, ...rest);
    }) as typeof nc.request;
  };
  let conn: NatsConnection | undefined;
  const ep = new CotalEndpoint({
    space, servers: SERVERS, creds, consume: false, watchPresence: false, registerPresence: false,
    card: { id: identity.id, name, kind: "endpoint" }, onConnection: (nc) => { conn = nc; hook(nc); },
  });
  ep.on("error", () => { /* the refusals are expected; the cells grade what the caller sees */ });
  ep.on("warning", () => {});
  endpoints.push(ep);
  await ep.start();
  return { ep, storeRequests, nc: () => conn as NatsConnection };
};

try {
  for (let i = 0; i < 100 && !(await isReachable(SERVERS)); i++) await wait(100);
  const provisioner = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: SERVERS, space, creds: provisioner });

  // (a) The grant is revoked while the watcher is disconnected: its credential source now returns a credential
  // that may not read the membership store, and the connection is rebuilt on it.
  {
    const id = newIdentity();
    const admin = await mintCreds(auth, id, "admin", { expiresInSeconds: 3600 });
    const probe = await mintCreds(auth, id, "probe", { expiresInSeconds: 3600 });
    let revoked = false;
    const { ep, storeRequests } = await newEndpoint("revoked-watcher", async () => (revoked ? probe : admin), id);
    const closed: Error[] = [];
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); }, (err) => { closed.push(err); });
    await until(() => rows.some((c) => c.type === "replayed"), 5_000);
    revoked = true;
    await ep.reloadCreds();
    await ep.reconnect();
    const fired = await until(() => closed.length > 0, 10_000);
    const requestsAtClose = storeRequests.length;
    await wait(4_000);
    check("revoked: onClosed fires with the refusal as its reason", fired && /Permissions Violation/.test(closed[0]?.message + String((closed[0]?.cause as Error | undefined)?.message ?? "")), closed.map((e) => e.message));
    check("revoked: onClosed fires once and no further attempt is made", closed.length === 1 && storeRequests.length === requestsAtClose, { closed: closed.length, after: storeRequests.length - requestsAtClose });
    const stopped = await Promise.race([handle.stop().then(() => true, () => false), wait(5_000).then(() => false)]);
    check("revoked: stopping a closed watch resolves", stopped);
  }

  // (a2) The same revocation on the in-place reconnect path: the library reconnects the socket and presents the
  // adopted credential, so the connection is the same object and the watch is re-armed under the narrower grant.
  {
    const id = newIdentity();
    const admin = await mintCreds(auth, id, "admin", { expiresInSeconds: 3600 });
    const probe = await mintCreds(auth, id, "probe", { expiresInSeconds: 3600 });
    let revoked = false;
    const { ep, storeRequests, nc } = await newEndpoint("revoked-in-place", async () => (revoked ? probe : admin), id);
    const closed: Error[] = [];
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); }, (err) => { closed.push(err); });
    await until(() => rows.some((c) => c.type === "replayed"), 5_000);
    const socket = nc();
    revoked = true;
    await ep.reloadCreds();
    await socket.reconnect();
    const fired = await until(() => closed.length > 0, 10_000);
    const requestsAtClose = storeRequests.length;
    await wait(4_000);
    check("revoked in place: onClosed fires once with the refusal as its reason, on the connection that was kept",
      fired && closed.length === 1 && nc() === socket && /Permissions Violation/.test(closed[0]?.message + String((closed[0]?.cause as Error | undefined)?.message ?? "")), { closed: closed.map((e) => e.message), sameSocket: nc() === socket });
    check("revoked in place: no further attempt is made", storeRequests.length === requestsAtClose, storeRequests.length - requestsAtClose);
    await handle.stop();
  }

  // (b) The membership store is removed for good: the watch is closed once the bound has passed.
  {
    const id = newIdentity();
    const { ep, storeRequests, nc } = await newEndpoint("gone-watcher", await mintCreds(auth, id, "admin", { expiresInSeconds: 3600 }), id);
    const closed: { at: number; err: Error }[] = [];
    const rows: MembershipChange[] = [];
    const handle = await ep.watchMembership((change) => { rows.push(change); }, (err) => { closed.push({ at: Date.now(), err }); });
    await until(() => rows.some((c) => c.type === "replayed"), 5_000);
    const admin = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "membership-store-recreate"), tls: false }) });
    try { await (await jetstreamManager(admin)).streams.delete(stream); } finally { await admin.drain(); }
    const removedAt = Date.now();
    await nc().reconnect();
    const fired = await until(() => closed.length > 0, STORE_WAIT_MS + 30_000);
    const elapsed = closed[0] ? closed[0].at - removedAt : undefined;
    const requestsAtClose = storeRequests.length;
    await wait(4_000);
    check("gone: onClosed fires once the bound has passed, with the missing store as its reason",
      fired && elapsed !== undefined && elapsed >= STORE_WAIT_MS - 5_000 && elapsed <= STORE_WAIT_MS + 20_000 && /stream not found/i.test(String((closed[0].err.cause as Error | undefined)?.message ?? closed[0].err.message)),
      { fired, elapsed, reason: closed[0]?.err.message });
    check("gone: onClosed fires once and no further attempt is made", closed.length === 1 && storeRequests.length === requestsAtClose, { closed: closed.length, after: storeRequests.length - requestsAtClose });
    await handle.stop();
  }

  console.log(`\nMEMBERSHIP-WATCH-CLOSE SMOKE ${fail === 0 ? "OK ✅" : "FAILED ❌"}  (${pass} passed, ${fail} failed)`);
} catch (e) {
  fail++;
  console.log(`  ✗ FAIL: ${(e as Error).message}`);
} finally {
  await Promise.allSettled(endpoints.map((ep) => ep.stop()));
  await killAndAwaitExit(broker, "SIGKILL");
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
}
process.exit(fail === 0 ? 0 : 1);
