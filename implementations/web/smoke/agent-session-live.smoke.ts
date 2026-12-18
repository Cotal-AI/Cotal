/**
 * One agent's event plane, served on demand: the live half, against a real broker and the shipped
 * `web` entry point.
 *
 * An agent publishes frames on its own event channel the way the connector's emitter does: a chat
 * message on `events.<owner>.<actor>` whose one part is an `ag-ui.frame`. Two browser feeds are
 * open. Only the feed that watches the agent receives its frames, as `agent-frame`, and neither ever
 * receives them as `message`. After `unwatch` the next frame reaches nobody. Ordinary chat still
 * reaches both feeds. The events route reads the newest page of the agent's channel, only what the
 * agent itself published there, and a broker refusal of that read is an answer rather than an error.
 *
 * ORDER IS THE BARRIER, NOT TIME. "Received nothing" cannot be proved by waiting. Every negative
 * cell publishes a chat marker from the same connection after the frame in question and waits for
 * the marker to reach the feed. The observer's tap is one subscription and the publisher one
 * connection, so the marker cannot arrive before the frame did.
 *
 * Needs nats-server on PATH. Run: pnpm smoke:web-agent-session-live
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { startEnabledPluginSpace } from "../../../packages/core/smoke/fixtures/enabled-plugin-space.js";
import { tmpdir } from "node:os";
import { createConnection, createServer, type Socket } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CotalEndpoint, eventChannel, isReachable, newIdentity, setupSpaceStreams, type CotalMessage, type Part } from "@cotal-ai/core";
import { PortInUseError, SMOKE_BROKER_TOKEN, freePort, killAndAwaitExit, onFreePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { EventSource } from "eventsource";
import { openFeed as browserFeed, type FeedSource } from "../client/src/api/feed.js";
import { httpApi } from "../client/src/api/http.js";
import { startDashboard } from "../client/src/state/boot.js";
import { createStore } from "../client/src/state/store.js";
import { initialState } from "../client/src/state/types.js";
import { gate } from "./controller-harness.js";
import { MAX_HISTORY_LIMIT } from "../src/web.js";

let cells = 0, failed = 0;
const ok = (name: string, cond: boolean, detail?: unknown): void => {
  cells++;
  if (cond) {
    console.log(`  ok ${name}`);
    return;
  }
  failed++;
  console.log(`  x FAIL ${name}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Polls until `cond` holds or `ms` passes, and says which. */
const until = async (cond: () => boolean, ms = 10_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (cond()) return true;
  return cond();
};

type Ev = { event: string; data: Record<string, unknown> };
/** One browser feed: every named SSE event it received, in order, decoded. */
const openFeed = (url: string, cookie: string): { events: Ev[]; close(): void } => {
  const ac = new AbortController();
  const events: Ev[] = [];
  void (async () => {
    const r = await fetch(url, { headers: { cookie }, signal: ac.signal });
    const reader = r.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += dec.decode(value, { stream: true });
      for (let i = buf.indexOf("\n\n"); i !== -1; i = buf.indexOf("\n\n")) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let event = "message";
        const data: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice("event: ".length);
          else if (line.startsWith("data: ")) data.push(line.slice("data: ".length));
        }
        // A `: ping` comment has no data and is not an event.
        if (data.length > 0) events.push({ event, data: JSON.parse(data.join("\n")) });
      }
    }
  })().catch(() => {});
  return { events, close: () => ac.abort() };
};
/** The ids of the messages a feed received as `event`. */
const idsOf = (feed: { events: Ev[] }, event: string): string[] =>
  feed.events.filter((e) => e.event === event).map((e) => (e.data.msg as CotalMessage | undefined)?.id ?? "");

type Answer = { status: number; body: string } | null;
const call = async (url: string, cookie: string, method = "GET"): Promise<Answer> => {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 20_000);
  try {
    const r = await fetch(url, { method, headers: { cookie }, signal: ac.signal });
    return { status: r.status, body: await r.text() };
  } catch { return null; } finally { clearTimeout(t); }
};
const parsed = (a: Answer): Record<string, unknown> => {
  try { return JSON.parse(a?.body ?? "") as Record<string, unknown>; } catch { return {}; }
};

const PORT = await freePort();
const SERVER = `nats://127.0.0.1:${PORT}`;
const SPACE = "agentsession";
const store = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-p", String(PORT), "-js", "-sd", store, "-a", "127.0.0.1"], { stdio: "ignore" });
const release = teardownOnSignal(broker, store);
const webs: ReturnType<typeof spawn>[] = [];
const feedsOpen: { close(): void }[] = [];
let agent: CotalEndpoint | undefined;
let mallory: CotalEndpoint | undefined;
try {
  let up = false;
  for (let i = 0; i < 80; i++) { if (await isReachable(SERVER)) { up = true; break; } await wait(150); }
  if (!up) throw new Error("nats-server did not start");
  await setupSpaceStreams({ servers: SERVER, space: SPACE });

  const runWeb = fileURLToPath(new URL("./run-web.mts", import.meta.url));
  const bootWeb = (env: Record<string, string> = {}, target?: { space: string; servers: string; file: string }): Promise<{ cookie: string; base: string }> => onFreePort(async (port) => {
    const ch = spawn(process.execPath, ["--import", "tsx", runWeb, "--space", target?.space ?? SPACE, "--server", target?.servers ?? SERVER,
      ...(target ? ["--creds", target.file] : []),
      "--port", String(port), "--no-open"], { stdio: ["ignore", "pipe", "pipe"], env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), ...env } });
    webs.push(ch);
    let log = "";
    ch.stdout?.on("data", (d: Buffer) => { log += d.toString(); });
    ch.stderr?.on("data", (d: Buffer) => { log += d.toString(); });
    const taken = `Port ${port} is in use`;
    let launchUrl: string | undefined;
    for (let i = 0; i < 200 && launchUrl === undefined && !log.includes(taken); i++) {
      launchUrl = log.match(/http:\/\/127\.0\.0\.1:\d+\/\?k=[A-Za-z0-9_-]+/)?.[0];
      await wait(250);
    }
    if (launchUrl === undefined && log.includes(taken)) throw new PortInUseError(port, log);
    const exchange = launchUrl === undefined ? undefined : await fetch(launchUrl, { redirect: "manual" }).catch(() => undefined);
    const session = /(?:^|,\s*)cotal_web_session=([^;]+)/.exec(exchange?.headers.get("set-cookie") ?? "")?.[1];
    if (exchange?.status !== 302 || session === undefined) throw new Error(`web launch failed: ${log.slice(-300)}`);
    return { cookie: `cotal_web_session=${session}`, base: `http://127.0.0.1:${port}` };
  });
  const fixture = await startEnabledPluginSpace();
  // Only the dashboard uses this loopback hop. Drop its transport without stopping the broker,
  // disconnecting the publisher or touching either browser connection.
  const sockets = new Set<Socket>();
  let offline = false;
  const relay = createServer(client => {
    if (offline) return client.destroy();
    const upstream = createConnection(Number(new URL(fixture.servers).port), "127.0.0.1");
    sockets.add(client);
    client.on("close", () => { sockets.delete(client); upstream.destroy(); });
    upstream.on("close", () => client.destroy());
    client.on("error", () => client.destroy());
    upstream.on("error", () => upstream.destroy());
    client.pipe(upstream).pipe(client);
  });
  try {
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    const address = relay.address();
    if (!address || typeof address === "string") throw new Error("dashboard relay did not bind");
    const servers = `nats://127.0.0.1:${address.port}`;
    const { space, channel, chatChannel, hiddenChannel } = fixture;
    const writer = await fixture.mintAgent({ read: [channel], post: [channel, chatChannel] });
    const source = fixture.endpoint({ creds: writer.creds, lifecycleUid: writer.lifecycleUid,
      channels: [], consume: false, registerPresence: false, card: { kind: "agent", name: "poster" } });
    await source.start();
    const retained = await source.multicast("retained plugin post", { channel });
    ok("the scoped publisher can read its retained plugin post",
      (await source.channelHistoryPage(channel)).items.some(m => m.id === retained.id));
    await fixture.seedMembership(writer.principal, { live: [chatChannel, channel], durable: [hiddenChannel] });
    const file = join(store, "observer.creds");
    writeFileSync(file, await fixture.mintObserver(), { mode: 0o600 });
    const shared = await bootWeb({ COTAL_HOME: store }, { space, servers, file });
    const read = (path: string) => call(`${shared.base}/api/${path}`, shared.cookie);
    const feeds = [openFeed(`${shared.base}/feed`, shared.cookie), openFeed(`${shared.base}/feed`, shared.cookie)];
    feedsOpen.push(...feeds);
    const visible = (text: string) => text.includes(chatChannel) && !text.includes(channel) && !text.includes(hiddenChannel);
    const [list, membership, history] = await Promise.all([read("channels"), read("membership"), read(`channels/${channel}/history`)]);
    ok("the dashboard lists chat without the saved plugin entry", list?.status === 200 && visible(list.body));
    ok("HTTP membership keeps chat and omits plugin edges", membership?.status === 200 && visible(membership.body));
    ok("shared history returns no plugin rows", history?.status === 200 && history.body === "[]", history?.status);
    const bothSaw = (marker: string) => until(() => feeds.every(feed => feed.events.some(e =>
      e.event === "membership" && JSON.stringify(e.data).includes(marker))));
    ok("both opening membership snapshots contain only chat", await bothSaw(chatChannel) &&
      feeds.every(feed => visible(JSON.stringify(feed.events))));
    await fixture.seedMembership(writer.principal, { live: [chatChannel, hiddenChannel, "changed-chat"], durable: [channel] });
    ok("both live membership snapshots omit plugin edges", await bothSaw("changed-chat") &&
      feeds.every(feed => visible(JSON.stringify(feed.events.filter(e => JSON.stringify(e.data).includes("changed-chat"))))));
    const live = await source.multicast("live plugin post", { channel });
    const control = await source.multicast("ordinary control", { channel: chatChannel });
    ok("both shared feeds receive chat without plugin traffic", await until(() => feeds.every(feed => idsOf(feed, "message").includes(control.id))) &&
      feeds.every(feed => !idsOf(feed, "message").includes(live.id)));
    const activity = await read("activity");
    ok("activity includes the ordinary control without plugin posts", activity?.status === 200 && activity.body.includes(control.id) &&
      !activity.body.includes(retained.id) && !activity.body.includes(live.id));
    for (const feed of feeds) feed.close();

    // Run the shipped boot and history merge with an EventSource that supplies the test cookie.
    const releaseReads = gate<void>();
    let delayReads = false;
    const pages = ["activity", "history"].map(readName => {
      let attempts = 0, held = false;
      const state = createStore(structuredClone(initialState));
      const dash = startDashboard({
        store: state,
        api: httpApi(async (path, init) => {
          const response = await fetch(`${shared.base}${path}`, { ...init, headers: { cookie: shared.cookie } });
          if (delayReads && !held && String(path).includes(`/${readName}?`)) {
            held = true;
            await releaseReads.promise;
          }
          return response;
        }),
        openFeed: h => browserFeed(h, path => new EventSource(`${shared.base}${path}`, {
          fetch: (url, init) => {
            attempts++;
            return fetch(url, { ...init, headers: { ...init.headers, cookie: shared.cookie } });
          },
        }) as unknown as FeedSource),
      });
      feedsOpen.push({ close: dash.stop });
      return { ...dash, state, retried: () => attempts > 1, held: () => held };
    });
    const both = (check: (s: typeof initialState) => boolean) => pages.every(p => check(p.state.get()));
    ok("both dashboards are live and have the retained control", await until(() => both(s =>
      s.connection === "connected" && s.activity.some(e => e.msg.id === control.id))));
    await Promise.all(pages.map(p => p.controller.open(chatChannel)));
    await fixture.recreatePluginHistoryAtNextEpoch();
    if (!sockets.size) throw new Error("dashboard was not connected through the relay");
    offline = true;
    for (const socket of sockets) socket.destroy();
    const missed = await source.multicast("post during observer outage", { channel: chatChannel });
    ok("both dashboards show the interrupted feed", await until(() => both(s => s.connection === "reconnecting"), 5000));
    ok("both clients retry while the observer is offline", await until(() => pages.every(p => p.retried())));
    await fixture.seedMembership(writer.principal, { live: [chatChannel, channel, "rebound-chat"], durable: [] });
    offline = false;
    ok("both dashboards recover membership without plugin names", await until(() => both(s =>
      s.connection === "connected" && JSON.stringify(s.membership).includes("rebound-chat") && visible(JSON.stringify(s.membership))), 25_000));
    const after = await read("activity");
    ok("the outage post is retained and readable", after?.status === 200 && after.body.includes(missed.id));
    await Promise.all(pages.map(p => p.controller.refreshChannels()));
    const next = await source.multicast("post after rebind", { channel: chatChannel });
    ok("both dashboards receive live chat again", await until(() => both(s => s.activity.some(e => e.msg.id === next.id && "senderId" in e && e.senderId))));
    ok("Activity and the open channel each show the outage post and both controls once", await until(() => both(s =>
      [control, missed, next].every(({ id }) => s.activity.filter(e => e.msg.id === id).length === 1 &&
        s.open?.messages.filter(e => e.msg.id === id).length === 1) && visible(JSON.stringify(s.activity)))));
    // A second interruption, this time on the same routing epoch. Delay real responses from
    // before the cut: Activity on one page and the open channel on the other.
    delayReads = true;
    const oldReads = Promise.all([pages[0]!.controller.refresh(), pages[1]!.controller.open(chatChannel)]);
    ok("both pre-cut responses are in flight", await until(() => pages.every(p => p.held())));
    offline = true;
    for (const socket of sockets) socket.destroy();
    const overlap = await source.multicast("post behind pending reads", { channel: chatChannel });
    ok("both pages see the second interruption", await until(() => both(s => s.connection === "reconnecting")));
    offline = false;
    ok("the feed reopens while the pre-cut responses are still held", await until(() => both(s => s.connection === "connected"), 25_000));
    const fence = await source.multicast("live after second reconnect", { channel: chatChannel });
    ok("both reopened feeds deliver the live marker", await until(() => both(s => s.activity.some(e => e.msg.id === fence.id && "senderId" in e && e.senderId))));
    ok("the page with pending channel history has completed its Activity catch-up", await until(() =>
      pages[1]!.state.get().activity.some(e => e.msg.id === overlap.id)));
    releaseReads.resolve();
    await oldReads;
    ok("older reads cannot absorb the reconnect catch-up", await until(() => both(s =>
      [overlap, fence].every(({ id }) => s.activity.filter(e => e.msg.id === id).length === 1 &&
        s.open?.messages.filter(e => e.msg.id === id).length === 1))), pages.map(p => ({
          activity: p.state.get().activity.filter(e => e.msg.id === overlap.id).length,
          channel: p.state.get().open?.messages.filter(e => e.msg.id === overlap.id).length,
        })));
    for (const page of pages) page.stop();
    await killAndAwaitExit(webs.pop()!);
  } finally {
    relay.close();
    for (const socket of sockets) socket.destroy();
    await fixture.close();
  }

  const web = await bootWeb();
  const W = web.base;

  // The agent, publishing as its own principal on an open mesh.
  agent = new CotalEndpoint({ space: SPACE, servers: SERVER, channels: [], consume: false, registerPresence: false,
    card: { id: newIdentity().id, name: "engine", kind: "agent" } });
  agent.on("error", () => {});
  await agent.start();
  const AGENT_ID = agent.card.id;
  const EVENTS = eventChannel(agent.principal);
  const AGENT_PATH = encodeURIComponent(AGENT_ID);
  let seq = 0;
  /** One frame on the agent's event channel, shaped as the connector's emitter publishes it. */
  const publishFrame = (): Promise<CotalMessage> => {
    seq++;
    const frame = {
      kind: "ag-ui.frame",
      protocol: "ag-ui/0.0.57",
      threadId: "T1",
      runId: "R1",
      epoch: "E1",
      seq,
      events: [{ type: "TEXT_MESSAGE_CONTENT", messageId: `p${seq}`, delta: `step ${seq}` }],
    };
    return agent!.multicast("", { channel: EVENTS, parts: [frame as unknown as Part] });
  };
  let marks = 0;
  /** A chat message after everything published so far, and a wait for it to reach both feeds. */
  const barrier = async (feeds: { events: Ev[] }[]): Promise<boolean> => {
    const mark = await agent!.multicast(`mark ${++marks}`, { channel: "team" });
    return until(() => feeds.every((f) => idsOf(f, "message").includes(mark.id)));
  };

  // ── 1. every feed is named first ──────────────────────────────────────────────────────────────
  console.log("1. every feed opens with a hello naming it");
  const A = openFeed(`${W}/feed`, web.cookie);
  const B = openFeed(`${W}/feed`, web.cookie);
  feedsOpen.push(A, B);
  await until(() => A.events.some((e) => e.event === "roster") && B.events.some((e) => e.event === "roster"));
  ok("1.1 the first event on every feed is hello, before the roster",
    A.events[0]?.event === "hello" && B.events[0]?.event === "hello" && A.events[1]?.event === "roster",
    [A.events.slice(0, 2).map((e) => e.event), B.events.slice(0, 2).map((e) => e.event)]);
  const feedA = String(A.events[0]?.data.feed ?? "");
  const feedB = String(B.events[0]?.data.feed ?? "");
  ok("1.2 each feed has its own id", feedA !== "" && feedB !== "" && feedA !== feedB, { feedA, feedB });

  // ── 2. only the watching feed receives the agent's frames ─────────────────────────────────────
  console.log("2. a watched agent's frames reach the feed that watches it, and no other");
  const watch = await call(`${W}/api/agents/${AGENT_PATH}/watch?feed=${encodeURIComponent(feedA)}`, web.cookie, "POST");
  ok("2.1 a watch answers 204 with no body", watch?.status === 204 && watch.body === "", watch);
  const again = await call(`${W}/api/agents/${AGENT_PATH}/watch?feed=${encodeURIComponent(feedA)}`, web.cookie, "POST");
  ok("2.2 watching again is still 204", again?.status === 204, again);
  const frames = [await publishFrame(), await publishFrame(), await publishFrame()];
  const frameIds = frames.map((m) => m.id);
  const settled = await barrier([A, B]);
  ok("2.3 control: the barrier reached both feeds, so the cells below are about order and not time", settled);
  const toA = A.events.filter((e) => e.event === "agent-frame");
  ok("2.4 a feed that watches the agent receives each frame as agent-frame, with the agent's id, once and in order",
    JSON.stringify(toA.map((e) => (e.data.msg as CotalMessage).id)) === JSON.stringify(frameIds)
      && toA.every((e) => e.data.id === AGENT_ID && Object.keys(e.data).sort().join() === "id,msg"),
    toA.map((e) => ({ id: e.data.id, msg: (e.data.msg as CotalMessage).id })));
  ok("2.5 and never as message", frameIds.every((id) => !idsOf(A, "message").includes(id)), idsOf(A, "message"));
  ok("2.6 a second feed that does not watch receives nothing for the agent",
    !B.events.some((e) => e.event === "agent-frame") && frameIds.every((id) => !idsOf(B, "message").includes(id)),
    B.events.map((e) => e.event));

  // ── 3. ordinary chat still reaches everyone ───────────────────────────────────────────────────
  console.log("3. a chat message on an ordinary channel still reaches both feeds as message");
  const chat = await agent.multicast("hello team", { channel: "team" });
  await until(() => idsOf(A, "message").includes(chat.id) && idsOf(B, "message").includes(chat.id));
  ok("3.1 a chat message on an ordinary channel reaches both feeds as message",
    idsOf(A, "message").includes(chat.id) && idsOf(B, "message").includes(chat.id));
  const asMessage = A.events.find((e) => e.event === "message" && (e.data.msg as CotalMessage).id === chat.id);
  ok("3.2 with today's fields: the mode, the verified sender and the policed channel",
    asMessage?.data.mode === "chat" && asMessage.data.senderId === AGENT_ID && asMessage.data.channel === "team", asMessage?.data);

  // ── 4. the events route ───────────────────────────────────────────────────────────────────────
  console.log("4. the events route reads the newest page of the agent's channel");
  const two = await call(`${W}/api/agents/${AGENT_PATH}/events?limit=2`, web.cookie);
  const twoBody = parsed(two);
  ok("4.1 ?limit=2 over three frames answers the newest two, oldest first, more: true",
    two?.status === 200 && twoBody.more === true
      && JSON.stringify((twoBody.frames as CotalMessage[] | undefined)?.map((m) => m.id)) === JSON.stringify(frameIds.slice(1)),
    { status: two?.status, body: two?.body.slice(0, 300) });
  const all = await call(`${W}/api/agents/${AGENT_PATH}/events?limit=200`, web.cookie);
  const allBody = parsed(all);
  ok("4.2 ?limit=200 answers all three, more: false",
    all?.status === 200 && allBody.more === false
      && JSON.stringify((allBody.frames as CotalMessage[] | undefined)?.map((m) => m.id)) === JSON.stringify(frameIds),
    { status: all?.status, body: all?.body.slice(0, 300) });
  const dflt = parsed(await call(`${W}/api/agents/${AGENT_PATH}/events`, web.cookie));
  ok("4.3 with no limit the route reads its default page, which holds all three", (dflt.frames as unknown[] | undefined)?.length === 3, dflt);
  const over = await call(`${W}/api/agents/${AGENT_PATH}/events?limit=${MAX_HISTORY_LIMIT + 1}`, web.cookie);
  ok(`4.4 ?limit=${MAX_HISTORY_LIMIT + 1} is a 400 naming the ceiling`,
    over?.status === 400 && String(parsed(over).error ?? "").includes(`${MAX_HISTORY_LIMIT} messages`), over);
  const notAnId = await call(`${W}/api/agents/abc/events`, web.cookie);
  ok("4.5 /api/agents/abc/events is a 400: abc is not an agent id", notAnId?.status === 400 && notAnId.body.includes("abc"), notAnId);
  const posted = await call(`${W}/api/agents/${AGENT_PATH}/events?limit=2`, web.cookie, "POST");
  ok("4.6 any method but GET on the events route is a 405 saying GET only, and no read",
    posted?.status === 405 && parsed(posted).error === "GET only" && !("frames" in parsed(posted)), posted);

  // ── 5. watch refusals ─────────────────────────────────────────────────────────────────────────
  console.log("5. a watch names a feed that is open");
  const unknown = await call(`${W}/api/agents/${AGENT_PATH}/watch?feed=not-a-feed`, web.cookie, "POST");
  ok("5.1 a watch with an unknown feed is a 400 naming it", unknown?.status === 400 && unknown.body.includes("not-a-feed"), unknown);
  const missing = await call(`${W}/api/agents/${AGENT_PATH}/watch`, web.cookie, "POST");
  ok("5.2 a watch with no feed is a 400 naming the parameter", missing?.status === 400 && missing.body.includes("feed"), missing);
  const badAgent = await call(`${W}/api/agents/a-b.c/watch?feed=${encodeURIComponent(feedB)}`, web.cookie, "POST");
  ok("5.3 a watch for something that is not an agent id is a 400", badAgent?.status === 400, badAgent);

  // ── 6. unwatch ────────────────────────────────────────────────────────────────────────────────
  console.log("6. after unwatch, the agent's frames reach no feed");
  const unwatch = await call(`${W}/api/agents/${AGENT_PATH}/unwatch?feed=${encodeURIComponent(feedA)}`, web.cookie, "POST");
  ok("6.1 an unwatch answers 204", unwatch?.status === 204, unwatch);
  const after = await publishFrame();
  const afterSettled = await barrier([A, B]);
  ok("6.2 after unwatch, the next frame reaches no feed",
    afterSettled && [A, B].every((f) => !idsOf(f, "agent-frame").includes(after.id) && !idsOf(f, "message").includes(after.id)),
    { settled: afterSettled, a: idsOf(A, "agent-frame"), b: idsOf(B, "agent-frame") });
  const notWatched = await call(`${W}/api/agents/${AGENT_PATH}/unwatch?feed=${encodeURIComponent(feedB)}`, web.cookie, "POST");
  ok("6.3 unwatching what is not watched is 204", notWatched?.status === 204, notWatched);

  // ── 7. a refusal is an answer ─────────────────────────────────────────────────────────────────
  console.log("7. a broker refusal of the events read is an answer, with no grant on an open mesh");
  const refusing = await bootWeb({ COTAL_WEB_SMOKE_REFUSE_EVENTS: "1" });
  const refused = await call(`${refusing.base}/api/agents/${AGENT_PATH}/events`, refusing.cookie);
  const refusedBody = parsed(refused);
  ok("7.1 the route answers 200 { refused } holding the broker's text, and no grant on this open mesh",
    refused?.status === 200 && String(refusedBody.refused ?? "").includes(`Permissions Violation for Subscription to`)
      && String(refusedBody.refused ?? "").includes(EVENTS) && !("grant" in refusedBody) && !("frames" in refusedBody),
    refused);
  const control = await call(`${refusing.base}/api/channels/team/history`, refusing.cookie);
  ok("7.2 control: the same server still reads an ordinary channel, so 7.1 is the refusal and not a broken server",
    control?.status === 200, control);

  // ── 8. history is sender-checked ──────────────────────────────────────────────────────────────
  console.log("8. a frame another principal published on the agent's channel is not in its history");
  // On this open mesh anyone may publish on the agent's event channel. The live feed drops such a
  // frame (see the pure suite's 1.10); the history read must not hand it back either.
  mallory = new CotalEndpoint({ space: SPACE, servers: SERVER, channels: [], consume: false, registerPresence: false,
    card: { id: newIdentity().id, name: "mallory", kind: "agent" } });
  mallory.on("error", () => {});
  await mallory.start();
  const forged = await mallory.multicast("", { channel: EVENTS, parts: [{ kind: "ag-ui.frame", events: [{ type: "RUN_STARTED" }] } as unknown as Part] });
  await barrier([A, B]);
  const stored = parsed(await call(`${W}/api/channels/${encodeURIComponent(EVENTS)}/history?limit=200`, web.cookie)) as unknown;
  const storedIds = Array.isArray(stored) ? (stored as CotalMessage[]).map((m) => m.id) : [];
  ok("8.1 control: the broker stored the forged frame on the agent's event channel, so its absence below is the check",
    storedIds.includes(forged.id), storedIds);
  const history = parsed(await call(`${W}/api/agents/${AGENT_PATH}/events?limit=200`, web.cookie));
  const historyIds = ((history.frames as CotalMessage[] | undefined) ?? []).map((m) => m.id);
  ok("8.2 the events route reads only the frames the agent published: the forged one is absent and the agent's own are all there",
    !historyIds.includes(forged.id) && JSON.stringify(historyIds) === JSON.stringify([...frameIds, after.id]),
    { historyIds, forged: forged.id });
  const legacy = await agent.multicast("legacy chat", { channel: "ext.fixture.issue" });
  const legacyHistory = await call(`${W}/api/channels/ext.fixture.issue/history`, web.cookie);
  ok("legacy reserved names still have ordinary dashboard history", legacyHistory?.status === 200 && legacyHistory.body.includes(legacy.id));
} finally {
  for (const f of feedsOpen) f.close();
  await mallory?.stop().catch(() => {});
  await agent?.stop().catch(() => {});
  for (const w of webs) w.kill("SIGKILL");
  release(); broker.kill("SIGKILL");
  rmSync(store, { recursive: true, force: true });
}
console.log(`COTAL_SMOKE_SENTINEL cells=${cells} passed=${cells - failed} failed=${failed}`);
process.exit(failed === 0 ? 0 : 1);
