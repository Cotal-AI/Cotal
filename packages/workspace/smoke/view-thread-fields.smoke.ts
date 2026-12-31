/**
 * MeshView feed entries keep the wire's reply link, mentions and conversation id. Run:
 * pnpm smoke:view-thread-fields (needs nats-server on PATH).
 *
 * Real traffic on a real broker: an agent publishes through `CotalEndpoint`, and an observer built
 * by `openObserver` (as `cotal watch` builds it) reads it through the history prefill and the live
 * tap. Each field is asserted on the entry the view produced, and a message that carries none of
 * them must produce an entry without them.
 */
import { connect } from "@nats-io/transport-node";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CotalEndpoint, chatWildcard, isReachable, setupSpaceStreams } from "@cotal-ai/core";
import { startEnabledPluginSpace } from "../../core/smoke/fixtures/enabled-plugin-space.js";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, freePort, killAndAwaitExit, teardownOnSignal, createSuite } from "@cotal-ai/smoke-kit";
import { MeshView, type FeedEntry } from "../src/view/mesh-view.js";
import { openObserver } from "../src/view/observer.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const { check, finish, passed, failed } = createSuite();
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// Exercise the shared view with a scoped endpoint. The CLI's observer profile has no plugin grants.
const fixture = await startEnabledPluginSpace();
try {
  const { channel, hiddenChannel, chatChannel } = fixture;
  const sibling = `${channel}.reply`;
  const reader = await fixture.mintAgent({ read: [">", channel, "ext.fixture.>"] });
  const writer = await fixture.mintAgent({ post: [channel, sibling, hiddenChannel, chatChannel] });
  const source = fixture.endpoint({ creds: writer.creds, lifecycleUid: writer.lifecycleUid,
    card: { kind: "agent", name: "poster" }, channels: [], consume: false, registerPresence: false });
  await source.start();
  const before = await source.multicast("retained thread", { channel });
  const ep = new CotalEndpoint({ space: fixture.space, servers: fixture.servers, creds: reader.creds,
    lifecycleUid: reader.lifecycleUid, card: { kind: "agent", name: "reader" },
    channels: [], consume: false, registerPresence: false });
  const view = new MeshView(ep, { tapSubject: chatWildcard(fixture.space) });
  try {
    await view.start();
    const listed = () => view.snapshot().channels.map(c => c.channel);
    for (let i = 0; i < 80 && !listed().includes(channel); i++) await wait(100);
    check("the scoped view lists its plugin grant and omits unrelated registry names",
      listed().includes(channel) && !listed().includes(hiddenChannel), listed());
    // Wait for the retained read to finish before publishing the live-only marker.
    const observed = (id: string) => view.snapshot().feed.filter(e => e.id === id);
    for (let i = 0; i < 80 && !observed(before.id).length; i++) await wait(100);
    check("the scoped view prefills the retained thread", observed(before.id).length === 1);
    const control = await source.multicast("chat control", { channel: chatChannel });
    for (let i = 0; i < 80 && !observed(control.id).length; i++) await wait(100);
    check("the scoped view receives ordinary chat", observed(control.id).length === 1);
    const hidden = await source.multicast("other thread", { channel: hiddenChannel });
    const live = await source.multicast("live thread", { channel, replyTo: "previous" });
    for (let i = 0; i < 50 && !observed(live.id).length; i++) await wait(100);
    check("one live plugin arrival preserves the thread and reply without observing another grant",
      observed(live.id).length === 1 && observed(live.id)[0].replyTo === "previous" && !observed(hidden.id).length &&
      view.snapshot().channels.some(c => c.channel === channel && c.arrivals === 1));
    const family = await source.multicast("family thread", { channel: sibling });
    await wait(2500); // span a successful channel refresh
    check("a live thread under a family remains visible without a fabricated retained count",
      observed(family.id).length === 1 && view.snapshot().channels.some(c => c.channel === sibling && c.arrivals === 1 && c.messages === 0));
  } finally { await view.stop(); }
} finally { await fixture.close(); }

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const srv: ChildProcess = spawn("nats-server", ["-js", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const release = teardownOnSignal(srv, dir);
const stops: (() => Promise<unknown>)[] = [];

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  const space = "view-thread-fields";
  await setupSpaceStreams({ servers, space });
  const peer = (name: string, role: string) => {
    const ep = new CotalEndpoint({ space, servers, card: { name, kind: "agent", role }, channels: ["general"] });
    ep.on("error", () => {});
    stops.push(() => ep.stop());
    return ep;
  };
  const alice = peer("alice", "worker");
  const bob = peer("bob", "reviewer");
  await alice.start();
  await bob.start();

  const before = await alice.multicast("from history", { channel: "general", mentions: ["Bob"], replyTo: "m-history", contextId: "ctx-history" });

  const wire = await connect({ servers });
  stops.push(() => wire.close());
  const publish = async (id: string, text: string) => {
    wire.publish(`cotal.${space}.chat.local.publisher.general`, JSON.stringify({
      id, ts: Date.now(), space, from: { id: "local.publisher", name: "publisher" },
      channel: "general", parts: [{ kind: "text", text }],
    }));
    await wire.flush();
  };
  await publish("", "empty-history-first");
  await publish("", "empty-history-second");

  const view = new MeshView(openObserver({ space, server: servers, name: "watch" }), {});
  stops.unshift(() => view.stop());
  await view.start();
  await wait(500);

  check("prefill retains both empty-ID messages", view.snapshot().feed.filter((e) => e.id === "").length === 2, view.snapshot().feed);
  const windowed = new MeshView(openObserver({ space, server: servers, name: "windowed" }), { window: 2 });
  stops.unshift(() => windowed.stop());
  await windowed.start();
  await wait(500);
  await publish("window-key", "window-nonempty");
  await publish("", "window-empty-first");
  await publish("", "window-empty-second");
  await wait(500);
  check("empty IDs survive independent window eviction", same(windowed.snapshot().feed.map((e) => e.text), ["window-empty-first", "window-empty-second"]), windowed.snapshot().feed);
  await publish("window-key", "window-reused");
  await publish("window-key", "window-duplicate");
  await wait(500);
  check("evicted nonempty ID can return and still deduplicates", same(windowed.snapshot().feed.map((e) => e.text), ["window-empty-second", "window-reused"]), windowed.snapshot().feed);

  const channel = await alice.multicast("@bob look", { channel: "general", mentions: ["bob", "carol"], replyTo: "m-1", contextId: "ctx-channel" });
  const bare = await alice.multicast("no thread fields", { channel: "general" });
  const dm = await alice.unicast(bob.card.id, "answer", { replyTo: channel.id, contextId: "ctx-dm" });
  const task = await alice.anycast("reviewer", "please review", { replyTo: "m-task", contextId: "ctx-task" });
  const firstTwin = await alice.unicast(bob.card.id, "same text", { contextId: "ctx-a" });
  const secondTwin = await alice.unicast(bob.card.id, "same text", { contextId: "ctx-b" });
  await wait(1500);

  const feed = view.snapshot().feed;
  const row = (id: string): FeedEntry | undefined => feed.find((e) => e.id === id);

  const history = row(before.id);
  check("a history row carries replyTo", history?.replyTo === "m-history", history);
  check("a history row carries the mentioned names", same(history?.mentions, ["bob"]), history);
  check("a history row carries contextId", history?.contextId === "ctx-history", history);

  const live = row(channel.id);
  check("a live channel row carries replyTo", live?.replyTo === "m-1", live);
  check("a live channel row carries the mentioned names", same(live?.mentions, ["bob", "carol"]), live);
  check("a live channel row carries contextId", live?.contextId === "ctx-channel", live);

  const plain = row(bare.id);
  check("a row whose message carries none of them has none of them",
    plain !== undefined && !("replyTo" in plain) && !("mentions" in plain) && !("contextId" in plain), plain);

  const direct = row(dm.id);
  check("a DM row carries replyTo", direct?.replyTo === channel.id, direct);
  check("a DM row carries contextId", direct?.contextId === "ctx-dm", direct);
  check("a DM row names its recipient", same(direct?.toIds, [bob.card.id]), direct);

  const anycast = row(task.id);
  check("an anycast row carries replyTo", anycast?.replyTo === "m-task", anycast);
  check("an anycast row carries contextId", anycast?.contextId === "ctx-task", anycast);

  const a = row(firstTwin.id), b = row(secondTwin.id);
  check("two DMs that differ only in contextId stay two rows, each with its own",
    a?.contextId === "ctx-a" && b?.contextId === "ctx-b" && a?.count === 1 && b?.count === 1, { a, b });
} finally {
  for (const stop of stops) await stop().catch(() => undefined);
  await killAndAwaitExit(srv, "SIGKILL");
  release();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${passed()} passed, ${failed()} failed`);
finish();
process.exit(failed() === 0 && passed() > 0 ? 0 : 1);
