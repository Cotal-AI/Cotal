import { strict as nodeAssert } from "node:assert";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { writeFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import net from "node:net";
import { SMOKE_BROKER_TOKEN, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "./_free-port.js";
import {
  createSpaceAuth, serverConfig, mintCreds, newIdentity, isReachable,
  setupSpaceStreams, seedChannelRegistry, provisionAgent, CotalEndpoint,
  principalKey, DEV_OWNER, mintLifecycleUid,
  type CotalMessage, type Delivery,
} from "../src/index.js";
const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const cells = counted.cells;

// An agent whose link carries 1.5 MB a second joins a channel that holds 40 posts of 900 KB. The broker
// queues what a pull asks for on the connection at once, so a pull bounded only by a message count
// queued all 36 MB. Nothing else got through for as long as they took, and with 80 posts the broker cut
// the connection as too slow and the join delivered 23 of them.
// Every message has to arrive, and another request on the connection is answered meanwhile.
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
// An OS-assigned port, not the 4227 this suite used to hardcode. Two concurrent runs collided by
// construction, and the collision did not report itself as one: the second broker died with
// `bind: address already in use` in its own log, the suite then reached the FIRST run's broker,
// whose trust chain rejected these creds, and the failure surfaced as `AuthorizationError:
// Authorization Violation` from deep inside the test. Reproduced before this line changed.
const port = await pickFreePort();
const space = "slowlink", server = `nats://127.0.0.1:${port}`, storeDir = join(dir, "nats"), conf = join(dir, "slowlink.conf"), log = join(dir, "slowlink.log");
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
let up = false;
for (let i = 0; i < 50; i++) {
  // OUR child, before reachability. `isReachable` answers true against a FOREIGN broker squatting
  // the port, so waiting on reachability alone is what turned a bind failure into an authorization
  // error above. Our server exits within ~100ms of a failed bind, so it is visible right here.
  if (child.exitCode !== null) break;
  if (await isReachable(server, { creds: mgrCreds })) { up = true; break; }
  await sleep(200);
}
if (!up) throw new Error(`server not up (exit ${child.exitCode}):\n${readFileSync(log, "utf8")}`);

await setupSpaceStreams({ servers: server, space, creds: mgrCreds });
await seedChannelRegistry({ servers: server, space, creds: mgrCreds, file: { defaults: { replay: false }, channels: { log: { replay: true }, incident: { replay: true } } } });

const mgr = new CotalEndpoint({ space, servers: server, creds: mgrCreds, card: { name: "mgr", kind: "endpoint" }, consume: false, watchPresence: false, registerPresence: false });
mgr.on("error", (e) => console.log("mgr err:", e.message));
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
dlv.on("error", (e) => console.log("dlv err:", e.message));
await dlv.start();

// The former allow-all manager is split into scoped creds (PR 1.5): the provisioner endpoint (`mgr`)
// keeps setupSpaceStreams/seedChannelRegistry/provisionAgent; a `supervisor` cred serves the control
// tiers; an `operator` cred posts chat AS itself. (The daemon's fan-out reads CHAT and delivers.)
const sup = new CotalEndpoint({ space, servers: server, creds: await mintCreds(auth, newIdentity(), "supervisor"), card: { name: "sup", kind: "endpoint" }, consume: false, watchPresence: false, registerPresence: false });
sup.on("error", (e) => console.log("sup err:", e.message));
await sup.start();
const poster = new CotalEndpoint({ space, servers: server, creds: await mintCreds(auth, newIdentity(), "operator"), card: { name: "poster", kind: "endpoint" }, consume: false, watchPresence: false, registerPresence: false });
poster.on("error", (e) => console.log("poster err:", e.message));
await poster.start();


const POSTS = 40, SIZE = 900_000, RATE = 1_500_000;
for (let i = 0; i < POSTS; i++) await poster.multicast(`${i} ${"x".repeat(SIZE)}`, { channel: "incident" });
for (let i = 0; i < 250; i++) await poster.multicast(`${i} small`, { channel: "log" });

// The agent's link: RATE bytes a second from the broker, everything else at once.
const linkPort = await pickFreePort();
const link = net.createServer((near) => {
  const far = net.connect(port, "127.0.0.1");
  near.on("error", () => {}); far.on("error", () => {});
  near.pipe(far);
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

const allowSub = ["log", "incident"], uid = mintLifecycleUid(), ident = newIdentity();
const creds = await provisionAgent(mgr, auth, ident, { subscribe: ["log"], allowSubscribe: allowSub, lifecycleUid: uid });
const owner = principalKey(DEV_OWNER, ident.id).key;
await dlv.startPlane3((who) => (who === owner ? allowSub : undefined));
const seen: Record<string, number[]> = { log: [], incident: [] }, short: number[] = [], down: string[] = [];
const agent = new CotalEndpoint({ space, servers: `nats://127.0.0.1:${linkPort}`, creds, card: { name: "ag1", kind: "agent", id: ident.id }, channels: ["log"], lifecycleUid: uid });
agent.on("error", (e: Error) => console.log("agent err:", e.message));
agent.on("message", (m: CotalMessage, d: Delivery) => { 
  const [n, body] = textOf(m).split(" ");
  if (m.channel) seen[m.channel]?.push(Number(n));
  if (m.channel === "incident" && body?.length !== SIZE) short.push(Number(n));
  d.ack();
});
agent.on("connection", (e: { connected: boolean }) => { if (!e.connected) down.push("disconnected"); });
await agent.start();
const order = (n: number) => Array.from({ length: n }, (_, i) => i);
assert.deepEqual(seen.log, order(250), "a history of small messages longer than one pull arrives whole and in order");

let joined = false;
const joining = agent.joinChannel("incident").finally(() => { joined = true; });
while (!joined && seen.incident.length === 0) await sleep(20);
const had = seen.incident.length, asked = Date.now(); await agent.listChannels(); const answered = Date.now() - asked;
assert.ok(had > 0 && !joined && seen.incident.length < POSTS, `control: history was arriving before and after the other request (${had}, then ${seen.incident.length} of ${POSTS})`);
assert.ok(answered < 5_000, `another request on the connection is answered while the join reads (${answered} ms)`);
const result = await joining;
assert.deepEqual(result, { joined: true, backfilled: POSTS, durable: true }, "the join replays every retained post");
assert.deepEqual(seen.incident, order(POSTS), "every large post arrives once and in order");
assert.deepEqual(short, [], "and with its whole text");
assert.deepEqual(down, [], "the connection stays up");

for (const e of [agent, dlv, sup, poster, mgr]) await e.stop().catch(() => {});
link.close();
await killAndAwaitExit(child, "SIGTERM");
rmSync(dir, { recursive: true, force: true });
releaseBroker(); // last: ownership is held until this teardown has actually finished
emitSentinel({ passed: cells(), failed: 0 });
process.exit(0);
