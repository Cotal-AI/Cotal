import { strict as nodeAssert } from "node:assert";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { writeFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import net from "node:net";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { encodeUser, fmtCreds } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { awaitBrokerReady, SMOKE_BROKER_TOKEN, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "./_free-port.js";
import {
  createSpaceAuth, serverConfig, mintCreds, newIdentity,
  setupSpaceStreams, seedChannelRegistry, provisionAgent, CotalEndpoint,
  principalKey, DEV_OWNER, mintLifecycleUid, chatStream, inboxStream, dinboxSubject,
  type CotalMessage, type Delivery, type MessageMeta,
} from "../src/index.js";
import type { EndpointDurable } from "../src/endpoint-durable.js";
const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const cells = counted.cells;

// A history read whose link breaks after the broker has sent the posts. The broker sends each post once on the reader's
// consumer, so the ones that were on their way are gone: a join must not report success with the posts that arrived, a
// recall must not return them as the whole history, and a stored copy must not count as done. Asked again, each is whole.
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const port = await pickFreePort();
const space = "cutlink", server = `nats://127.0.0.1:${port}`, storeDir = join(dir, "nats"), conf = join(dir, "cutlink.conf"), log = join(dir, "cutlink.log");
const textOf = (m: CotalMessage) => m.parts.map((p) => (p.kind === "text" ? p.text : "")).join("");

mkdirSync(storeDir, { recursive: true });
const auth = await createSpaceAuth(space);
writeFileSync(conf, serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir }));
const fd = openSync(log, "w");
const child = spawn("nats-server", ["-c", conf], { stdio: ["ignore", fd, fd] });
// Owned, so a signalled run takes the broker and its folder with it.
const releaseBroker = teardownOnSignal(child, dir);

const mgrCreds = await mintCreds(auth, newIdentity(), "provisioner");
// Our own broker's word, not that something answers on the port: another run may have taken it.
await awaitBrokerReady(async () => readFileSync(log, "utf8").includes("Server is ready"), { servers: server, attempts: 100, delayMs: 100, output: () => readFileSync(log, "utf8") });

await setupSpaceStreams({ servers: server, space, creds: mgrCreds });
await seedChannelRegistry({ servers: server, space, creds: mgrCreds, file: { defaults: { replay: false }, channels: { log: { replay: true }, incident: { replay: true } } } });

const mgr = new CotalEndpoint({ space, servers: server, creds: mgrCreds, card: { name: "mgr", kind: "endpoint" }, consume: false, watchPresence: false, registerPresence: false });
mgr.on("error", (e) => console.log("mgr err:", e.message));
await mgr.start();
// An account user that may read everything: it counts what is stored.
const inspector = newIdentity();
const inspectorJwt = await encodeUser("inspector", fromPublic(inspector.id), fromPublic(auth.account.pub),
  { pub: { allow: [">"] }, sub: { allow: [">"] } }, { signer: fromSeed(new TextEncoder().encode(auth.account.signingSeed)) });
const inspect = await connect({ servers: server, authenticator: credsAuthenticator(fmtCreds(inspectorJwt, fromSeed(new TextEncoder().encode(inspector.seed)))) });
const jsm = await jetstreamManager(inspect);

/** A link to the broker. Armed, it lets one post of the next pull through on a consumer whose name starts with `mark`,
 *  loses the others and breaks the connection a moment later. `meanwhile` runs while the connection is away. */
async function faultyLink(mark: string) {
  const state: { armed: boolean; breaks: number; connections: number; meanwhile?: () => Promise<void> } = { armed: false, breaks: 0, connections: 0 };
  let back = Promise.resolve();
  const link = net.createServer(async (near) => {
    near.on("error", () => {});
    await back;
    state.connections++;
    const far = net.connect(port, "127.0.0.1");
    far.on("error", () => {});
    let held: Buffer = Buffer.alloc(0), sent = 0, losing = false;
    near.on("data", (chunk: Buffer) => far.write(chunk));
    far.on("data", (chunk: Buffer) => {
      held = Buffer.concat([held, chunk]);
      for (;;) {
        const eol = held.indexOf("\r\n");
        if (eol < 0) return;
        const line = held.subarray(0, eol).toString("latin1");
        const whole = eol + 2 + (/^H?MSG /.test(line) ? Number(line.split(" ").at(-1)) + 2 : 0);
        if (held.length < whole) return;
        const pulled = /^H?MSG /.test(line) && line.includes("$JS.ACK.") && line.includes(`.${mark}`);
        if (state.armed && pulled && ++sent === 2) {
          state.armed = false; state.breaks++; losing = true;
          setTimeout(() => { back = state.meanwhile?.() ?? Promise.resolve(); near.destroy(); far.destroy(); }, 400);
        }
        if (!(losing && pulled)) near.write(held.subarray(0, whole));
        held = held.subarray(whole);
      }
    });
    far.on("close", () => near.destroy()); near.on("close", () => far.destroy());
  });
  const at = await pickFreePort();
  await new Promise<void>((done) => link.listen(at, "127.0.0.1", done));
  return { state, url: `nats://127.0.0.1:${at}`, close: () => link.close() };
}
const daemonLink = await faultyLink("cu_");
const dlvId = newIdentity();
const dlv = new CotalEndpoint({
  space, servers: daemonLink.url, creds: await mintCreds(auth, dlvId, "delivery"),
  card: { id: dlvId.id, name: "delivery", role: "delivery", kind: "endpoint" },
  channels: [], consume: false, registerPresence: false, watchPresence: true,
});
dlv.on("error", (e) => console.log("dlv err:", e.message));
await dlv.start();

const sup = new CotalEndpoint({ space, servers: server, creds: await mintCreds(auth, newIdentity(), "supervisor"), card: { name: "sup", kind: "endpoint" }, consume: false, watchPresence: false, registerPresence: false });
sup.on("error", (e) => console.log("sup err:", e.message));
await sup.start();
const poster = new CotalEndpoint({ space, servers: server, creds: await mintCreds(auth, newIdentity(), "operator"), card: { name: "poster", kind: "endpoint" }, consume: false, watchPresence: false, registerPresence: false });
poster.on("error", (e) => console.log("poster err:", e.message));
await poster.start();

for (const text of ["0 small", "1 small", "2 small", "3 small"]) await poster.multicast(text, { channel: "incident" });
/** The posts of the channel as the broker has them, each with its position. */
async function posts(): Promise<{ seq: number; text: string }[]> {
  const stream = chatStream(space), { state } = await jsm.streams.info(stream), found: { seq: number; text: string }[] = [];
  for (let seq = state.first_seq; seq <= state.last_seq; seq++) {
    const m = await jsm.streams.getMessage(stream, { seq });
    if (m && m.json<CotalMessage>().channel === "incident") found.push({ seq, text: textOf(m.json<CotalMessage>()) });
  }
  return found;
}
const allowSub = ["log", "incident"], acl = new Map<string, string[]>(), agents: CotalEndpoint[] = [];
await dlv.startPlane3((who) => acl.get(who));
async function newAgent(name: string) {
  const link = await faultyLink("chathist_"), uid = mintLifecycleUid(), ident = newIdentity();
  const creds = await provisionAgent(mgr, auth, ident, { subscribe: ["log"], allowSubscribe: allowSub, lifecycleUid: uid });
  const owner = principalKey(DEV_OWNER, ident.id).key, seen: { text: string; historical: boolean }[] = [];
  acl.set(owner, allowSub);
  const agent = new CotalEndpoint({ space, servers: link.url, creds, card: { name, kind: "agent", id: ident.id }, channels: ["log"], lifecycleUid: uid });
  agent.on("error", (e: Error) => console.log(`${name} err:`, e.message));
  agent.on("message", (m: CotalMessage, d: Delivery, { historical }: MessageMeta) => { if (m.channel === "incident") seen.push({ text: textOf(m), historical: historical === true }); d.ack(); });
  await agent.start();
  agents.push(agent);
  return { agent, link, uid, owner, actor: ident.id, seen };
}

const say = (text: string) => async () => { await poster.multicast(text, { channel: "incident" }); };
const LOST = "the connection broke during the read, and messages the broker had sent were lost";
/** A link that breaks shows the loss in two ways: nothing more comes, or a later post comes after the hole. */
const LINKS = [
  { on: "a whole link", breaks: 0 },
  { on: "a link that loses the last posts", breaks: 1 },
  { on: "a link that loses posts before a later one", breaks: 1, later: true },
] as const;
type Link = Awaited<ReturnType<typeof faultyLink>>;
const arm = ({ state }: Link, { breaks, ...link }: typeof LINKS[number], what: string) => {
  state.armed = breaks > 0;
  state.meanwhile = "later" in link ? say(`sent while the link of ${what} was away`) : undefined;
  return [state.breaks + breaks, state.connections + breaks];
};
for (const test of LINKS) {
  const { agent, link, seen } = await newAgent(`join-${LINKS.indexOf(test)}`), expected = arm(link, test, "a join");
  const first = await agent.joinChannel("incident").then(({ joined, backfilled }) => ({ joined, backfilled }), (e: Error) => e.message);
  assert.deepEqual([link.state.breaks, link.state.connections], expected, `control: join over ${test.on}`);
  if (test.breaks) {
    assert.equal(first, "channel history replay did not complete. Delivered 1 messages before the read ended.", `a join over ${test.on} fails and says how many posts it delivered`);
    assert.equal(seen.length, 1, `control: one post arrived over ${test.on}`);
    assert.deepEqual(await agent.joinChannel("incident").then(({ joined, backfilled }) => ({ joined, backfilled })), { joined: true, backfilled: (await posts()).length - 1 }, `joining again after ${test.on} replays the rest`);
  } else assert.deepEqual(first, { joined: true, backfilled: (await posts()).length }, `a join over ${test.on} replays every post`);
  assert.deepEqual(seen, (await posts()).map(({ text }) => ({ text, historical: true })), `${test.on}: in the end the agent has every post, once and in order`);
}
for (const test of LINKS) {
  const { agent, link } = await newAgent(`recall-${LINKS.indexOf(test)}`), expected = arm(link, test, "a recall");
  const { history } = agent as unknown as { history: { recallChannel(channel: string, sinceSeq: number): Promise<{ messages: CotalMessage[]; seqs: number[]; dropped: boolean; unanswered: boolean }> } };
  const recall = async () => {
    const { messages, seqs, dropped, unanswered } = await history.recallChannel("incident", 0);
    return { posts: messages.map((m, i) => ({ seq: seqs[i], text: textOf(m) })), dropped, unanswered };
  };
  const first = await recall(), whole = { posts: await posts(), dropped: false, unanswered: false };
  assert.deepEqual([link.state.breaks, link.state.connections], expected, `control: recall over ${test.on}`);
  assert.deepEqual(first, test.breaks ? { posts: [], dropped: true, unanswered: true } : whole, `a recall over ${test.on} ${test.breaks ? "says that it has no answer" : "returns every post at its position"}`);
  assert.deepEqual(await recall(), whole, `a second recall over ${test.on} returns every post at its position`);
}
// The delivery daemon's copy for a member's inbox, asked for as the daemon asks itself.
const { durable } = dlv as unknown as { durable: EndpointDurable };
for (const test of LINKS) {
  const { owner, actor, uid } = await newAgent(`copy-${LINKS.indexOf(test)}`), generation = 90 + LINKS.indexOf(test), expected = arm(daemonLink, test, "a stored copy");
  const copy = () => durable.catchupCopy(owner, uid, "incident", 0, 1_000_000, generation).catch((e: Error) => e.message);
  const first = await copy(), all = await posts();
  assert.deepEqual([daemonLink.state.breaks, daemonLink.state.connections], expected, `control: stored copy over ${test.on}`);
  assert.equal(first, test.breaks ? LOST : all.length, `a stored copy over ${test.on} ${test.breaks ? "fails" : "stores every post"}`);
  if (test.breaks) assert.equal(await copy(), all.length, `the same copy after ${test.on} reaches every post`);
  const stored: { channel: string; generation: number; seq: number; text: string }[] = [];
  const stream = inboxStream(space), { state } = await jsm.streams.info(stream);
  for (let seq = state.first_seq; seq <= state.last_seq; seq++) {
    const m = await jsm.streams.getMessage(stream, { seq });
    if (m?.subject !== dinboxSubject(space, DEV_OWNER, actor, uid)) continue;
    const entry = m.json<{ msg: CotalMessage; channel: string; seq: number; generation: number }>();
    stored.push({ channel: entry.channel, generation: entry.generation, seq: entry.seq, text: textOf(entry.msg) });
  }
  assert.deepEqual(stored, all.map((post) => ({ channel: "incident", generation, ...post })), `${test.on}: in the end the member's inbox has every post, once and in order`);
}

for (const e of [...agents, dlv, sup, poster, mgr]) await e.stop().catch(() => {});
await inspect.close();
daemonLink.close();
await killAndAwaitExit(child, "SIGTERM");
rmSync(dir, { recursive: true, force: true });
releaseBroker(); // last: ownership is held until this teardown has actually finished
emitSentinel({ passed: cells(), failed: 0 });
process.exit(0);
