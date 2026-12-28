import { strict as nodeAssert } from "node:assert";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { writeFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import net from "node:net";
import { awaitBrokerReady, SMOKE_BROKER_TOKEN, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "./_free-port.js";
import {
  createSpaceAuth, serverConfig, mintCreds, newIdentity,
  setupSpaceStreams, seedChannelRegistry, provisionAgent, CotalEndpoint,
  principalKey, DEV_OWNER, mintLifecycleUid,
  chatStream, chatSubject, type CotalMessage, type Delivery,
} from "../src/index.js";
import type { JsMsg } from "@nats-io/jetstream";
import type { ConnectionState } from "../src/endpoint-connection-state.js";
import type { EndpointDurable } from "../src/endpoint-durable.js";
const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const cells = counted.cells;

// An agent whose link carries 1.5 MB a second joins a channel that holds 40 posts of 900 KB. The broker
// queues what a pull asks for on the connection at once, so a pull bounded only by a message count
// queued all 36 MB. Nothing else got through for as long as they took, and with 80 posts the broker cut
// the connection as too slow and the join delivered 23 of them.
// Every message has to arrive, and another request on the connection is answered meanwhile.
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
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
// Our own broker's word, not that something answers on the port: another run may have taken it.
await awaitBrokerReady(async () => readFileSync(log, "utf8").includes("Server is ready"), { servers: server, attempts: 100, delayMs: 100, output: () => readFileSync(log, "utf8") });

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


const POSTS = 40, SIZE = 900_000, RATE = 1_500_000, BODY = "x".repeat(SIZE);
for (let i = 0; i < POSTS; i++) await poster.multicast(`${i} ${BODY}`, { channel: "incident" });
for (let i = 0; i < 250; i++) await poster.multicast(`${i} small`, { channel: "log" });

// The agent's link: RATE bytes a second from the broker, everything else at once.
const linkPort = await pickFreePort();
let connections = 0;
// The history pulls the agent asked for, counted on its link. A request can be cut in two on the way.
let pulls = 0, heard = "";
const countPulls = (chunk: Buffer) => {
  const parts = (heard + chunk.toString("latin1")).split(`$JS.API.CONSUMER.MSG.NEXT.${chatStream(space)}.chathist_`);
  pulls += parts.length - 1;
  heard = parts.at(-1)!.slice(-200);
};
const link = net.createServer((near) => {
  connections++;
  const far = net.connect(port, "127.0.0.1");
  near.on("error", () => {}); far.on("error", () => {});
  near.on("data", (chunk: Buffer) => { countPulls(chunk); far.write(chunk); });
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
const seen: Record<string, number[]> = { log: [], incident: [] }, changed: number[] = [];
const agent = new CotalEndpoint({ space, servers: `nats://127.0.0.1:${linkPort}`, creds, card: { name: "ag1", kind: "agent", id: ident.id }, channels: ["log"], lifecycleUid: uid });
agent.on("error", (e: Error) => console.log("agent err:", e.message));
agent.on("message", (m: CotalMessage, d: Delivery) => {
  const text = textOf(m), n = text.slice(0, text.indexOf(" "));
  if (m.channel) seen[m.channel]?.push(Number(n));
  if (m.channel === "incident" && text !== `${n} ${BODY}`) changed.push(Number(n));
  d.ack();
});
await agent.start();
const order = (n: number) => Array.from({ length: n }, (_, i) => i);
assert.deepEqual(seen.log, order(250), "a history of small messages longer than one pull arrives whole and in order");

let joined = false;
const before = pulls;
const joining = agent.joinChannel("incident").finally(() => { joined = true; });
// Requests one after the other for as long as the join reads, with the number of posts at each answer.
// The first one goes out with the first pull, before any post has arrived.
const answers: number[] = [];
let slowest = 0;
while (!joined && pulls === before) await sleep(5);
const early = !joined && pulls === before + 1 && seen.incident.length === 0;
while (!joined) {
  const asked = Date.now();
  await agent.listChannels();
  slowest = Math.max(slowest, Date.now() - asked);
  if (!joined && seen.incident.length < POSTS) answers.push(seen.incident.length);
}
assert.ok(early, "control: the first request went out while the first pull was read");
assert.ok(new Set(answers).size >= 3, `control: the history went on between the answers (posts at each: ${answers.join(" ")})`);
assert.ok(slowest < 5_000, `other requests on the connection are answered while the join reads (${slowest} ms at most)`);
const result = await joining;
assert.deepEqual(result, { joined: true, backfilled: POSTS, durable: true }, "the join replays every retained post");
assert.deepEqual(seen.incident, order(POSTS), "every large post arrives once and in order");
assert.deepEqual(changed, [], "and with the text that was posted");
assert.equal(connections, 1, "all of it over the first connection");

// Reads that end at a post with more behind it: one pull holds the four, and nothing asks for the rest.
const incident = chatSubject(space, "*", "*", "incident");
const { history } = agent as unknown as { history: { collectHistory(subject: string, from: { seq: number }, opts: { untilSeq?: number; limit?: number }): Promise<JsMsg[]> } };
const start = (await history.collectHistory(incident, { seq: 1 }, { limit: 1 }))[0].seq;
const asked = pulls;
const four = await history.collectHistory(incident, { seq: start }, { untilSeq: start + 3 });
assert.deepEqual([four.map((m) => m.seq - start), pulls - asked], [[0, 1, 2, 3], 1], "a read up to the fourth post takes one pull");
const { durable, conn } = dlv as unknown as { durable: EndpointDurable; conn: ConnectionState };
const { consumers } = conn.js!, get = consumers.get.bind(consumers);
let copies = 0;
consumers.get = async (...args) => {
  const consumer = await get(...args), fetch = consumer.fetch.bind(consumer);
  consumer.fetch = (opts) => { copies++; return fetch(opts); };
  return consumer;
};
assert.deepEqual([await durable.catchupCopy(owner, uid, "incident", start - 1, start + 3, 99), copies], [4, 1], "a stored copy up to the fourth post takes one pull");

for (const e of [agent, dlv, sup, poster, mgr]) await e.stop().catch(() => {});
link.close();
await killAndAwaitExit(child, "SIGTERM");
rmSync(dir, { recursive: true, force: true });
releaseBroker(); // last: ownership is held until this teardown has actually finished
emitSentinel({ passed: cells(), failed: 0 });
process.exit(0);
