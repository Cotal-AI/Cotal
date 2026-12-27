import { strict as nodeAssert } from "node:assert";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { writeFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import net from "node:net";
import { encodeUser, fmtCreds } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { awaitBrokerReady, SMOKE_BROKER_TOKEN, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "./_free-port.js";
import {
  createSpaceAuth, serverConfig, mintCreds, newIdentity,
  setupSpaceStreams, seedChannelRegistry, provisionAgent, CotalEndpoint,
  principalKey, DEV_OWNER, mintLifecycleUid, dmDurable, dmStream,
  type CotalMessage, type Delivery,
} from "../src/index.js";
const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const cells = counted.cells;

// Delivery of queued and new messages on a slow connection. Every message has to arrive once, on the first
// connection, and so do the ones sent afterwards. Each pull on the inbox asks for the same limited size.
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
// An OS-assigned port, not the 4227 this suite used to hardcode. Two concurrent runs collided by
// construction, and the collision did not report itself as one: the second broker died with
// `bind: address already in use` in its own log, the suite then reached the FIRST run's broker,
// whose trust chain rejected these creds, and the failure surfaced as `AuthorizationError:
// Authorization Violation` from deep inside the test. Reproduced before this line changed.
const port = await pickFreePort();
const space = "backlog", server = `nats://127.0.0.1:${port}`, storeDir = join(dir, "nats"), conf = join(dir, "backlog.conf"), log = join(dir, "backlog.log");
/** What every endpoint of this test reports. */
const reports: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const textOf = (m: CotalMessage) => m.parts.map((p) => (p.kind === "text" ? p.text : "")).join("");

mkdirSync(storeDir, { recursive: true });
const auth = await createSpaceAuth(space);
writeFileSync(conf, serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir }));
const fd = openSync(log, "w");
const child = spawn("nats-server", ["-c", conf], { stdio: ["ignore", fd, fd] });
// Owned, so a SIGNALLED run takes the broker and the store dir with it. The `process.on("exit")`
// hook this replaces killed the broker and left the directory, which is why four days of leaked
// dirs went unnoticed: the loud half of the defect was silenced and the quiet half accumulated.
const releaseBroker = teardownOnSignal(child, dir);

const mgrCreds = await mintCreds(auth, newIdentity(), "provisioner");
// Our own broker's word, not that something answers on the port: another run may have taken it.
await awaitBrokerReady(async () => readFileSync(log, "utf8").includes("Server is ready"), { servers: server, attempts: 100, delayMs: 100, output: () => readFileSync(log, "utf8") });

await setupSpaceStreams({ servers: server, space, creds: mgrCreds });
await seedChannelRegistry({ servers: server, space, creds: mgrCreds, file: { defaults: { replay: false }, channels: { log: { replay: true }, incident: { replay: true } } } });

const mgr = new CotalEndpoint({ space, servers: server, creds: mgrCreds, card: { name: "mgr", kind: "endpoint" }, consume: false, watchPresence: false, registerPresence: false });
mgr.on("error", (e) => reports.push(`mgr: ${e.message}`));
await mgr.start();
// Plane-3 host = the server-side delivery daemon (scoped `delivery` cred), NOT the
// manager — the manager cred no longer carries the Plane-3 inject grants (closure (i)).
// The manager stays provisioner + publisher (its multicast posts chat AS the operator;
// the daemon's fan-out reads CHAT and delivers). Only the HOST endpoint moves here.
const dlvId = newIdentity();
const dlv = new CotalEndpoint({
  space, servers: server, creds: await mintCreds(auth, dlvId, "delivery"),
  card: { id: dlvId.id, name: "delivery", role: "delivery", kind: "endpoint" },
  channels: [], consume: false, registerPresence: false, watchPresence: true,
});
dlv.on("error", (e) => reports.push(`dlv: ${e.message}`));
await dlv.start();

// The former allow-all manager is split into scoped creds (PR 1.5): the provisioner endpoint (`mgr`)
// keeps setupSpaceStreams/seedChannelRegistry/provisionAgent; a `supervisor` cred serves the control
// tiers; an `operator` cred posts chat AS itself. (The daemon's fan-out reads CHAT and delivers.)
const sup = new CotalEndpoint({ space, servers: server, creds: await mintCreds(auth, newIdentity(), "supervisor"), card: { name: "sup", kind: "endpoint" }, consume: false, watchPresence: false, registerPresence: false });
sup.on("error", (e) => reports.push(`sup: ${e.message}`));
await sup.start();
const poster = new CotalEndpoint({ space, servers: server, creds: await mintCreds(auth, newIdentity(), "operator"), card: { name: "poster", kind: "endpoint" }, consume: false, watchPresence: false, registerPresence: false });
poster.on("error", (e) => reports.push(`poster: ${e.message}`));
await poster.start();


const WAITING = 80, SIZE = 900_000, RATE = 8_000_000, BODY = "x".repeat(SIZE);

// The agent's link: RATE bytes a second from the broker, and 60 ms on the way to it.
const linkPort = await pickFreePort();
let connections = 0;
const link = net.createServer((near) => {
  connections++;
  const far = net.connect(port, "127.0.0.1");
  near.on("error", () => {}); far.on("error", () => {});
  near.on("data", (chunk: Buffer) => { setTimeout(() => far.write(chunk), 60); });
  let free = 0;
  far.on("data", (chunk: Buffer) => {
    near.write(chunk);
    free = Math.max(free, Date.now()) + (chunk.length / RATE) * 1000;
    const ahead = free - Date.now();
    if (ahead > 20) { far.pause(); setTimeout(() => far.resume(), ahead); }
  });
  far.on("close", () => near.destroy()); near.on("close", () => far.destroy());
});
await new Promise<void>((done) => link.listen(linkPort, "127.0.0.1", done));

const enroll = async () => {
  const id = newIdentity(), lifecycleUid = mintLifecycleUid();
  return { id: id.id, lifecycleUid, creds: await provisionAgent(mgr, auth, id, { subscribe: ["log"], allowSubscribe: ["log"], lifecycleUid }) };
};
type Enrolled = Awaited<ReturnType<typeof enroll>>;
const endpoint = (name: string, who: Enrolled, servers = server) => new CotalEndpoint({
  space, servers, creds: who.creds, card: { name, kind: "agent", id: who.id }, channels: ["log"], lifecycleUid: who.lifecycleUid });
const away = await enroll(), from = await enroll();
const sender = endpoint("sender", from);
sender.on("error", (e) => reports.push(`sender: ${e.message}`));
await sender.start();

const before = endpoint("away", away);
await before.start();
await before.stop();
const to = principalKey(DEV_OWNER, away.id).key;
for (let i = 0; i < WAITING; i++) await sender.unicast(to, `${i} ${BODY}`);

// What each pull on the agent's inbox asks for, as the broker passes it on.
const pulls = `$JS.API.CONSUMER.MSG.NEXT.${dmStream(space)}.${dmDurable(DEV_OWNER, away.id, away.lifecycleUid)}`, budgets: number[] = [];
const watcher = newIdentity(), seed = (text: string) => fromSeed(new TextEncoder().encode(text));
const watchJwt = await encodeUser("pull-watch", fromPublic(watcher.id), fromPublic(auth.account.pub), { sub: { allow: [pulls] } }, { signer: seed(auth.account.signingSeed) });
const watch = await connect({ servers: server, authenticator: credsAuthenticator(fmtCreds(watchJwt, seed(watcher.seed))) });
watch.subscribe(pulls, { callback: (error, m) => { budgets.push(error ? -1 : m.json<{ max_bytes?: number }>().max_bytes ?? 0); } });
await watch.flush();

const got: number[] = [], changed: number[] = [];
let again = 0;
/** What an endpoint reports, but for the one warning this fixture causes: it runs no delivery daemon. */
const listen = (e: CotalEndpoint, onMessage: (m: CotalMessage) => void) => {
  e.on("error", (error: Error) => reports.push(error.message));
  e.on("warning", (warning: Error) => { if (!/no ready delivery lease/.test(warning.message)) reports.push(warning.message); });
  e.on("message", (m: CotalMessage, d: Delivery) => { if ((d.redelivery?.deliveryCount ?? 1) > 1) again++; onMessage(m); d.ack(); });
};
const back = endpoint("away", away, `nats://127.0.0.1:${linkPort}`);
listen(back, (m) => {
  const text = textOf(m), n = Number(text.slice(0, text.indexOf(" ")));
  got.push(n); if (n < WAITING && text !== `${n} ${BODY}`) changed.push(n);
});
const until = async (n: number) => { for (let i = 0; i < 300 && got.length < n; i++) await sleep(100); assert.ok(got.length >= n, `${got.length} of ${n} messages arrived within 30 seconds`); };
await back.start();
await until(WAITING);
const order = (n: number) => Array.from({ length: n }, (_, i) => i);
assert.deepEqual(got, order(WAITING), "every message that waited arrives once and in order");
assert.deepEqual(changed, [], "with the text that was sent");
assert.equal(connections, 1, "all of them over the first connection");
await watch.flush();
assert.ok(budgets.length > 0 && budgets.every((bytes) => bytes === 4 * 1024 * 1024), `each pull on the inbox asked for 4 MB (${budgets.join(", ")})`);

await Promise.all(order(60).map((i) => sender.unicast(to, `${WAITING + i} new`)));
await until(WAITING + 60);
await sleep(300);
assert.deepEqual([...got].sort((a, b) => a - b), order(WAITING + 60), "messages sent afterwards arrive once each");

// Many short messages at once. A pull takes as many as fit, so they do not cost a round trip each.
const burst = Date.now(), have = got.length;
await Promise.all(order(1000).map((i) => sender.unicast(to, `${have + i} short`)));
await until(have + 1000);
const took = Date.now() - burst;
assert.deepEqual([...got].sort((a, b) => a - b), order(have + 1000), "1,000 short messages at once arrive once each");
assert.ok(took < 8_000, `and without a round trip for every few of them (${took} ms)`);

// Messages sent from before a start until after it, over several starts. A pull that is read to its end leaves
// no message behind that would wait for the broker's redelivery.
assert.equal(connections, 1, "and the connection was still the first one");
await back.stop();
let overlaps = 0, during = 0, early = 0, sent = got.length, stored = sent;
for (let round = 0; round < 8; round++) {
  const next = endpoint("away", away, `nats://127.0.0.1:${linkPort}`);
  let first = Infinity, last = 0, left = 5, started = false;
  listen(next, (m) => { got.push(Number(textOf(m).split(" ")[0])); first = Math.min(first, Date.now()); });
  const sending = (async () => { while (!started || left-- > 0) { last = Date.now(); await sender.unicast(to, `${sent++} new`); stored++; await sleep(15); } })();
  const already = stored;
  await next.start();
  started = true;
  if (stored > already) during++;
  if (first < Infinity) early++;
  await sending;
  await until(sent);
  if (first < last) overlaps++;
  await next.stop();
}
assert.deepEqual([...got].sort((a, b) => a - b), order(sent), "every message sent before, during and after a start arrives once");
assert.equal(during, 8, "in every round some were stored while the endpoint was starting");
assert.equal(overlaps, 8, "in every round the first arrived while others were still being sent");
assert.equal(early, 8, "in every round one had arrived before the start returned");
assert.equal(again, 0, "each at its first delivery");
assert.equal(connections, 9, "each endpoint kept its first connection to the end");
assert.equal(reports.join("; "), "", "no endpoint reported an error, and the agent's no warning but the one about the missing daemon");
const cut = readFileSync(log, "utf8").split("\n").filter((line) => /slow consumer/i.test(line));
assert.deepEqual(cut, [], "the broker reported no slow connection");

for (const e of [back, sender, dlv, sup, poster, mgr]) await e.stop().catch(() => {});
await watch.close();
link.close();
await killAndAwaitExit(child, "SIGTERM");
rmSync(dir, { recursive: true, force: true });
releaseBroker(); // last: ownership is held until this teardown has actually finished
emitSentinel({ passed: cells(), failed: 0 });
process.exit(0);
