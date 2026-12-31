import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { CotalEndpoint, LIVE_CHANNEL_ENDPOINT, mediatedChatSubject, putArtifact, type CotalMessage } from "@cotal-ai/core";
import type { NatsConnection } from "@nats-io/transport-node";
import { MeshAgent } from "../../../extensions/connector-core/dist/agent.js";
import type { AgentConfig } from "../../../extensions/connector-core/dist/config.js";
import { cotalToolSpecs } from "../../../extensions/connector-core/dist/tool-specs.js";
import { trackChannelAccess, withChannelAccessCall } from "../../../extensions/connector-core/dist/channel-access-refresh.js";
import { canSessionAsk, sessionLiveRights, trackSessionCapabilities } from "../../../extensions/connector-core/dist/session-capabilities.js";

interface AgentFixture {
  target: { owner: string; actor: string; lifecycleUid: string };
  space: string;
  servers: string;
  channel: string;
  sentinelCreds: string;
  bearer(): Promise<string>;
  check(name: string, value: boolean, details?: unknown): void;
}

interface Fixture extends AgentFixture {
  grantPost(): Promise<{ revision: number }>;
  holdRead(hook?: () => Promise<void>): void;
  peer: CotalEndpoint;
  readFrontier(): Promise<number>;
  readStoredPost(): Promise<{ sequence: number; message: CotalMessage }>;
}

async function until<T>(probe: () => Promise<T | undefined> | T | undefined, failure: string, timeoutMs = 5_000): Promise<T> {
  const end = performance.now() + timeoutMs;
  do {
    const value = await probe();
    if (value !== undefined) return value;
    await delay(25);
  } while (performance.now() < end);
  throw new Error(failure);
}

function settledWire(agent: MeshAgent) {
  return until(() => {
    try { return agent.ep.nativeConnections()[0]; }
    catch (error) {
      if (error instanceof Error && error.message.startsWith("endpoint connection inventory is unsettled:")) return undefined;
      throw error;
    }
  }, "the native connection inventory did not settle");
}

async function waitForFixturePeer(endpoint: CotalEndpoint, label: string): Promise<void> {
  let why: string | undefined;
  try {
    await until(() => {
      try { return endpoint.nativeConnections()[0]; }
      catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith("endpoint connection inventory is unsettled:")) throw error;
        why = error.message;
      }
    }, `${label} did not finish reconnecting before its history read`, 15_000);
  } finally { if (why) console.log(`${label}: ${why}`); }
}

function makeAgent(fixture: AgentFixture, mediated?: true, bearerCmd?: string[]) {
  const { owner, actor, lifecycleUid } = fixture.target;
  const { space, servers, channel } = fixture;
  const config: AgentConfig = { space, servers, name: actor, kind: "agent", lifecycleUid, tls: false,
    userAuth: { owner, actor, sentinelCreds: fixture.sentinelCreds, ...(bearerCmd ? { bearerCmd } : { bearer: fixture.bearer }) },
    subscribe: [], allowSubscribe: [], allowPublish: [], ...(mediated === true ? { mediatedManagerIngress: true } : {}) };
  const agent = new MeshAgent(config, {}, { eventsArmed: false });
  agent.on("error", error => console.error(`owner-post fixture: ${String(error)}`));
  const tools = cotalToolSpecs(config, "smoke");
  const send = tools.find(tool => tool.name === "cotal_send")!;
  const invoke = tools.find(tool => tool.name === "cotal_invoke")!;
  return { agent, post: async (text: string) => send.run(agent, config, { channel, text }),
    invoke: async () => invoke.run(agent, config, { endpoint: LIVE_CHANNEL_ENDPOINT, command: "list", args: { rights: { waitMs: 0 } }, timeoutMs: 20_000 }) };
}

function showWithLostAck(agent: MeshAgent, recvKey: string) {
  const { nc } = (agent.ep as unknown as { conn: { nc: NatsConnection } }).conn;
  const publish = nc.publish;
  let dropped = 0;
  nc.publish = (subject, payload, options) => {
    if (subject.startsWith("$JS.ACK.") && payload instanceof Uint8Array && Buffer.from(payload).toString() === "+ACK") {
      dropped++;
      return;
    }
    return publish.call(nc, subject, payload, options);
  };
  try { return { shown: agent.drainInboxDeliveries([recvKey]), dropped }; }
  finally { nc.publish = publish; }
}

async function proveRightsWatchReturnsFromItsOwnRenewal(
  outcome: "renewed" | "busy" | "refused" | "refused while down",
  edit: "add" | "remove",
): Promise<void> {
  const agent = Object.assign(new EventEmitter(), { config: { userAuth: {}, liveRightAskTransport: { canAsk: async () => true } }, connected: true,
    transportConnected: true, stopping: false });
  const session = agent as unknown as MeshAgent;
  let rights = { revision: 1, scope: ["artifacts"], allowSubscribe: ["work.old"], allowPublish: [], ownAsks: [] };
  const reads: (number | undefined)[] = [];
  let renewals = 0;
  let renewalError: unknown;
  const views: ReturnType<typeof sessionLiveRights>[] = [];
  const staysDown = outcome === "refused while down";
  let releaseRenewal!: () => void;
  const finishRenewal = new Promise<void>(resolve => { releaseRenewal = resolve; });
  const endpoint = Object.assign(new EventEmitter(), {
    async invokeService(_endpoint: string, _command: string, args: { rights: { afterRevision?: number } }, options: { signal: AbortSignal }) {
      reads.push(args.rights.afterRevision);
      if (args.rights.afterRevision !== undefined) await delay(30_000, undefined, { signal: options.signal });
      return { reply: { ok: true, data: { rights } } };
    },
    async refreshCredsRequestSafe() {
      renewals++;
      assert.equal(canSessionAsk(session), true);
      const resume = await pause();
      try {
        if (outcome === "renewed" || staysDown) {
          agent.transportConnected = false;
          agent.emit("transport", { connected: false });
        }
        assert.deepEqual(sessionLiveRights(session), rights);
        await finishRenewal;
        if (outcome === "renewed") {
          agent.transportConnected = true;
          agent.emit("transport", { connected: true });
        }
        assert.deepEqual(reads, [undefined]);
      } catch (error) {
        renewalError = error;
        throw error;
      } finally {
        resume();
        if (staysDown && sessionLiveRights(session) !== "unavailable") {
          renewalError = new Error("a refused renewal kept stale rights visible with the transport down");
          throw renewalError;
        }
      }
      if (outcome !== "renewed") throw new Error(`modeled renewal ${outcome}`);
    },
  });
  let pauseReached = false;
  const pauseWatch = trackSessionCapabilities(session, endpoint as unknown as CotalEndpoint, () => { views.push(sessionLiveRights(session)); })!;
  const pause = async () => {
    const resume = await pauseWatch();
    pauseReached = true;
    return resume;
  };
  try {
    agent.emit("connection", { connected: true });
    await until(() => pauseReached || undefined, "the rights watch could not pause inside its own renewal");
    const previous = rights;
    assert.deepEqual(sessionLiveRights(session), previous);
    rights = { ...previous, revision: 2, scope: [], allowSubscribe: edit === "add" ? ["work.old", "work.new"] : [] };
    releaseRenewal();
    if (staysDown) {
      await until(() => sessionLiveRights(session) === "unavailable" || undefined, "a transport still down after resume stayed available");
      assert.deepEqual(reads, [undefined]);
      agent.transportConnected = true;
      agent.emit("transport", { connected: true });
      assert.equal(canSessionAsk(session), false);
    }
    await until(() => reads.length >= 3 || undefined, "the rights watch waited for its own renewal or did not resume");
    assert.equal(renewalError, undefined);
    assert.equal(renewals, 1);
    assert.deepEqual(reads, [undefined, undefined, 2]);
    assert.equal(views.filter(view => view === "unavailable").length, staysDown ? 1 : 0);
    assert.deepEqual(sessionLiveRights(session), rights);
    assert.equal(canSessionAsk(session), true);
    console.log("10496 rights watch resumed with a fresh view", JSON.stringify({ outcome, edit, reads, revision: rights.revision, read: rights.allowSubscribe }));
  } finally {
    releaseRenewal();
    agent.stopping = true;
    agent.transportConnected = false;
    agent.emit("transport", { connected: false });
  }
}

export async function proveRepeatedWideningAfterBind(mode: "readable" | "unreadable" | "slow" | "unanswered"): Promise<void> {
  const { owner, actor, lifecycleUid } = { owner: "local", actor: "probe", lifecycleUid: "fixture" };
  const origin = "http://127.0.0.1:1";
  const canPost = () => admitted > 1 && mode === "slow";
  const attempts: number[] = [];
  let bound = 1;
  let admitted = 0;
  let admissionRequests = 0;
  let blockedAdmissions = 0;
  let submitted: number | undefined;
  let dispatched: { at: number; canPost: boolean } | undefined;
  let binding: ReturnType<typeof setTimeout> | undefined;
  const endpoint = {
    mediatedChannels: false,
    nativeConnections: () => [{ serverId: "fixture", cid: bound }],
    listingCaller: async () => ({ generation: "fixture" }),
    installChannelAccess: () => { admitted = bound; return true; },
    channelAccess: () => ({ read: [], post: canPost() ? ["work.new"] : [], canRead: () => false, canPost }),
    channelRoutingMode: () => "legacy",
    async refreshCredsRequestSafe(options: { stillWidening(): Promise<boolean>; holdNewCalls(): void }) {
      assert.equal(await options.stillWidening(), true);
      options.holdNewCalls();
      attempts.push(performance.now());
      agent.transportConnected = false;
      agent.emit("transport", { connected: false });
      if (mode === "slow" || mode === "unanswered") {
        submitted = performance.now();
        void withChannelAccessCall(agent as unknown as MeshAgent, () => { dispatched = { at: performance.now(), canPost: canPost() }; });
      }
      binding = setTimeout(() => {
        bound++;
        agent.transportConnected = true;
        agent.emit("transport", { connected: true });
      }, 100);
    },
  };
  const agent = Object.assign(new EventEmitter(), { config: { lifecycleUid, userAuth: { owner, actor } },
    connected: true, transportConnected: true });
  const permissions = { publish: { allow: { mode: "none" }, deny: [] }, subscribe: { allow: { mode: "none" }, deny: [] } };
  const fetch = globalThis.fetch;
  const fixtureStop = new AbortController();
  let boundAt: number | undefined;
  agent.on("transport", ({ connected }: { connected: boolean }) => { if (connected) boundAt = performance.now(); });
  globalThis.fetch = async (input, init) => {
    if (input === `${origin}/exchange/access/admitted`) {
      admissionRequests++;
      if (bound > 1) {
        if (mode === "unreadable") {
          blockedAdmissions++;
          return new Response(null, { status: 503, headers: { "retry-after": "30" } });
        }
        if (mode === "slow") await delay(400, undefined, { signal: init?.signal ?? undefined });
        if (mode === "unanswered") {
          const signal = init?.signal ? AbortSignal.any([init.signal, fixtureStop.signal]) : fixtureStop.signal;
          await delay(60_000, undefined, { signal });
        }
      }
      return Response.json(permissions);
    }
    if (input === `${origin}/exchange/access`) return canPost() ? new Response(null, { status: 204 }) : Response.json({ revision: 1 });
    return fetch(input, init);
  };
  const started = performance.now();
  try {
    trackChannelAccess(agent as unknown as MeshAgent, endpoint as unknown as CotalEndpoint, async () => JSON.stringify({ url: `${origin}/exchange/access`,
      headers: { "content-type": "application/json" }, proof: { owner, actor, actorToken: "fixture" } }), async () => () => {});
    agent.emit("connection", { connected: true });
    const first = await until(() => attempts[0], "the first addition-driven reconnect did not start immediately");
    assert.ok(first - started < 5_000);
    if (mode === "slow" || mode === "unanswered") {
      const call = await until(() => dispatched, "the held call never dispatched", 6_000);
      assert.ok(submitted !== undefined && boundAt !== undefined, "the hold or renewed bind was not observed");
      const holdMs = call.at - submitted;
      const afterBindMs = call.at - boundAt;
      if (mode === "slow") assert.ok(afterBindMs >= 399 && holdMs < 5_000, `call dispatched ${afterBindMs} ms after bind`);
      else assert.ok(holdMs >= 4_999 && holdMs < 5_750, `call dispatched after ${holdMs} ms`);
      assert.equal(call.canPost, mode === "slow");
      console.log("10496 held call released", JSON.stringify({ mode, holdMs: Math.round(holdMs), afterBindMs: Math.round(afterBindMs), canPost: call.canPost }));
      return;
    }
    const intervalsMs: number[] = [];
    for (const backoff of [30_000, 60_000]) {
      const count = attempts.length;
      await until(() => admissionRequests >= count + 1 && (mode !== "readable" || admitted === count + 1) || undefined,
        "admission was not read after the unfinished bind");
      const next = await until(() => attempts[count], "the widening retry did not run within its backoff and floor", backoff + 10_000);
      const interval = next - attempts[count - 1]!;
      assert.ok(interval >= backoff, `retried after ${Math.round(interval)} ms with backoff ${backoff} ms (${mode})`);
      intervalsMs.push(Math.round(interval));
    }
    console.log("10496 unresolved widening backs off after unfinished binds", JSON.stringify({ mode, reconnects: attempts.length, intervalsMs }));
    if (mode === "unreadable") assert.ok(blockedAdmissions >= 2 && admitted === 1);
  } finally {
    agent.emit("stopping");
    fixtureStop.abort();
    clearTimeout(binding);
    globalThis.fetch = fetch;
  }
}

export async function proveNativePostRefresh(fixture: AgentFixture & {
  bearerCmd: string[];
  bearerStarts(): number;
  peer: CotalEndpoint;
  restore(): { allowPublish: string[] };
  dmConsumer(): Promise<{ num_ack_pending: number; delivered: { consumer_seq: number } }>;
  holdInvoke(cid: number): { entered: Promise<void>; release(): void; calls(): number };
  watching(cid: number): boolean;
}): Promise<void> {
  await proveRightsWatchReturnsFromItsOwnRenewal("renewed", "add");
  await proveRightsWatchReturnsFromItsOwnRenewal("renewed", "remove");
  await proveRightsWatchReturnsFromItsOwnRenewal("busy", "add");
  await proveRightsWatchReturnsFromItsOwnRenewal("refused", "remove");
  await proveRightsWatchReturnsFromItsOwnRenewal("refused while down", "add");
  const { agent, post, invoke } = makeAgent(fixture, undefined, fixture.bearerCmd);
  const { target, channel, peer } = fixture;
  const trace: { ms: number; event: string }[] = [];
  const started = performance.now();
  const note = (event: string) => trace.push({ ms: Math.round(performance.now() - started), event });
  const onTransport = ({ connected }: { connected: boolean }) => { note(connected ? "transport up" : "transport down"); };
  agent.on("transport", onTransport);
  try {
    void agent.start().catch(() => {});
    await agent.waitUntilConnected();
    const before = await settledWire(agent);
    const processBefore = process.pid;
    const identityBefore = agent.ep;
    await agent.setAttention("dnd");
    await until(() => agent.channelAccess().state === "current" ? true : undefined, "initial native channel admission was not read", 35_000);
    const idleStarts = fixture.bearerStarts();
    await delay(60_000);
    fixture.check("10496: an idle agent starts no bearer process in 60 seconds", fixture.bearerStarts() === idleStarts &&
      agent.ep.nativeConnections()[0]?.cid === before.cid, { before: idleStarts, after: fixture.bearerStarts() });
    await until(() => fixture.watching(before.cid) || undefined, "the connector did not start its Delivery rights watch on the original connection");
    note("background list observed on original connection");
    const denied = await post(`native post before Save ${randomUUID()}`);
    assert.equal(denied.isError, true);
    const contextId = randomUUID();
    agent.setContextId(contextId);
    const lostAck = await peer.unicastAttributed(`${target.owner}.${target.actor}`, `native refresh lost ack ${randomUUID()}`, { contextId });
    const toShow = await until(() => agent.peekInbox("all").find(item => item.id === lostAck.msg.id && item.deliveryCount !== undefined),
      "the durable DM for the lost ACK did not reach the inbox");
    const { shown, dropped } = showWithLostAck(agent, toShow.recvKey);
    const dm = await peer.unicastAttributed(`${target.owner}.${target.actor}`, `native refresh continuity ${randomUUID()}`, { contextId });
    const first = await until(() => agent.peekInbox("all").find(item => item.id === dm.msg.id && item.deliveryCount !== undefined),
      "the durable DM did not reach the original inbox");
    const firstDelivery = first.deliveryCount ?? 1;
    const marker = `native post after Save ${randomUUID()}`;
    let queuedPost: ReturnType<typeof post> | undefined;
    agent.on("transport", ({ connected }: { connected: boolean }) => {
      if (!connected && !agent.stopping && !queuedPost) {
        queuedPost = post(marker);
        void queuedPost.catch(() => {});
      }
    });
    let uploadStarted!: () => void;
    let uploadRelease!: () => void;
    const reading = new Promise<void>(resolve => { uploadStarted = resolve; });
    const mayRead = new Promise<void>(resolve => { uploadRelease = resolve; });
    const bytes = new TextEncoder().encode(`native refresh upload ${randomUUID()}`);
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    let hashed = false;
    const uploading = withChannelAccessCall(agent, () => putArtifact(agent.ep, { size: bytes.length,
      async read(offset, length) {
        if (hashed) { uploadStarted(); await mayRead; }
        hashed = true;
        return bytes.subarray(offset, offset + length);
      },
    }, { name: "access-refresh.txt", mediaType: "text/plain" }));
    void uploading.catch(() => {});
    await Promise.race([reading, uploading.then(() => { throw new Error("upload completed without reading its source again"); })]);
    const held = fixture.holdInvoke(before.cid);
    const invoked = invoke();
    void invoked.catch(() => {});
    let deliveryBeforeBind: Awaited<ReturnType<typeof fixture.dmConsumer>>;
    let commit: number;
    let uploadStayed: boolean;
    let invokeStayed: boolean;
    let invokeMs: number;
    try {
      await Promise.race([held.entered, invoked.then(() => { throw new Error("cotal_invoke answered before its handler reached the hold"); })]);
      commit = performance.now();
      fixture.restore();
      note("stored addition committed");
      await delay(5_250);
      uploadStayed = (await settledWire(agent)).cid === before.cid && !agent.channelAccess().canPost(channel);
      uploadRelease();
      await uploading;
      await delay(5_250);
      invokeMs = Math.round(performance.now() - commit);
      invokeStayed = (await settledWire(agent)).cid === before.cid && !agent.channelAccess().canPost(channel);
      deliveryBeforeBind = await fixture.dmConsumer();
    } finally { held.release(); uploadRelease(); }
    const invokeReply = await invoked;
    note(`held tool replied: ${invokeReply.isError ? "error" : "ok"}`);
    const invokeWire = await settledWire(agent);
    const uploaded = await uploading;
    fixture.check("10496: native widening waits through a file upload longer than five seconds", uploadStayed && uploaded.digest === digest,
      { stayed: uploadStayed, expected: digest, actual: uploaded.digest });
    await until(() => agent.channelAccess().canPost(channel) ? true : undefined, "the connector did not adopt the new post right", 15_000);
    note("post permission admitted");
    const adoptedMs = Math.round(performance.now() - commit);
    assert.ok(queuedPost, "the held send was not submitted during the reconnect");
    const accepted = await queuedPost;
    const id = accepted.text.match(/message_id: (\S+)/)?.[1];
    const after = await settledWire(agent);
    await until(() => fixture.watching(after.cid) || undefined, "the connector did not resume its Delivery rights watch after renewal");
    note("background list observed on renewed connection");
    fixture.check("10496: an in-flight cotal_invoke finishes once on the old connection before the addition is taken up",
      invokeStayed && invokeMs >= 5_000 && held.calls() === 1 && !invokeReply.isError && invokeWire.cid === before.cid && after?.cid !== before.cid,
      { invokeMs, calls: held.calls(), reply: invokeReply.text, cidAtReply: invokeWire.cid, cidAfterRefresh: after?.cid });
    const incoming = await until(() => agent.peekInbox("all").find(item => item.id === dm.msg.id && (item.deliveryCount ?? 1) > firstDelivery),
      "the broker did not redeliver the unacknowledged DM to the same inbox", 40_000);
    const redelivery = await until(async () => {
      const info = await fixture.dmConsumer();
      return info.delivered.consumer_seq >= deliveryBeforeBind.delivered.consumer_seq + 2 && info.num_ack_pending === 1 ? info : undefined;
    }, "the broker did not redeliver and settle the DM whose ACK was lost");
    fixture.check("10496: a shown DM whose ACK was lost is redelivered by the broker and never shown again",
      dropped === 1 && !shown.failedAckKeys?.length && shown.items.filter(item => item.id === lostAck.msg.id).length === 1 &&
      !agent.peekInbox("all").some(item => item.id === lostAck.msg.id),
      { dmId: lostAck.msg.id, dropped, pendingAtRefresh: deliveryBeforeBind.num_ack_pending,
        deliveredBefore: deliveryBeforeBind.delivered.consumer_seq, deliveredAfter: redelivery.delivered.consumer_seq });
    const buffered = agent.peekInbox("all").filter(item => item.id === dm.msg.id);
    const consumed = agent.drainInboxDeliveries([incoming.recvKey]);
    fixture.check("10496: the broker redelivers the unacknowledged DM but the inbox surfaces it once",
      deliveryBeforeBind.num_ack_pending === 2 && buffered.length === 1 && consumed.items.filter(item => item.id === dm.msg.id).length === 1 &&
      !consumed.failedAckKeys?.length && !agent.peekInbox("all").some(item => item.id === dm.msg.id),
      { dmId: dm.msg.id, firstDelivery, redelivered: incoming.deliveryCount, buffered: buffered.length, surfaced: consumed.items.length });
    await waitForFixturePeer(peer, "native refresh history peer");
    const retained = await peer.channelHistoryPage(channel, { limit: 25 });
    const published = retained.items.find(item => item.id === id);
    const facts = { before, after, adoptedMs, postId: id, peerCopies: retained.items.filter(item => item.id === id).length,
      processBefore, processAfter: process.pid, sameEndpoint: agent.ep === identityBefore,
      chatContextBefore: contextId, chatContextAfter: published?.contextId,
      lifecycleBefore: target.lifecycleUid, lifecycleAfter: agent.ep.serviceRailCaller().uid,
      dmId: incoming.id, dmSequence: dm.ack.seq, result: accepted.text };
    console.log(`10496_NATIVE_GREEN ${JSON.stringify(facts)}`);
    fixture.check("10496: native stock connector adopts the stored post right in the same process, lifecycle and chat", after !== undefined &&
      after.cid !== before.cid && !accepted.isError && id !== undefined && facts.peerCopies === 1 &&
      retained.items.filter(item => item.parts.some(part => part.kind === "text" && part.text === marker)).length === 1 && incoming.id === dm.msg.id &&
      facts.processBefore === facts.processAfter && facts.sameEndpoint && facts.chatContextBefore === facts.chatContextAfter &&
      facts.lifecycleBefore === facts.lifecycleAfter && !agent.joinedChannels().includes(channel) && /You can now post to/.test(accepted.text), facts);
  } finally {
    console.log("10496 native refresh trace", JSON.stringify(trace));
    agent.off("transport", onTransport);
    await agent.stop();
  }
}

export async function proveChannelAccessRecovery(fixture: AgentFixture & {
  bearerCmd: string[];
  restore(): { allowPublish: string[] };
  restartAuth(): Promise<void>;
  bearerStarts(): number;
}): Promise<void> {
  const { agent, post } = makeAgent(fixture, undefined, fixture.bearerCmd);
  const { channel, check } = fixture;
  try {
    void agent.start().catch(() => {});
    await agent.waitUntilConnected();
    await settledWire(agent);
    await until(() => agent.channelAccess().state === "current" ? true : undefined, "initial native admission was not read", 35_000);
    const before = fixture.bearerStarts();
    await fixture.restartAuth();
    fixture.restore();
    await until(() => agent.channelAccess().canPost(channel) ? true : undefined, "native channel access did not recover after auth restarted", 105_000);
    const posted = await post(`native post after auth restart ${randomUUID()}`);
    check("10496: the same session uses a new post right after auth restarts", fixture.bearerStarts() > before &&
      !posted.isError && agent.ep.serviceRailCaller().uid === fixture.target.lifecycleUid, posted.text);
  } finally { await agent.stop(); }
}

export async function proveChannelAccessBackoff(fixture: AgentFixture & {
  bearerCmd: string[];
  restore(): { allowPublish: string[] };
  refuseAdmission(): void;
}): Promise<void> {
  const { agent } = makeAgent(fixture, undefined, fixture.bearerCmd);
  try {
    void agent.start().catch(() => {});
    await agent.waitUntilConnected();
    await settledWire(agent);
    await until(() => agent.channelAccess().state === "current" ? true : undefined, "initial native admission was not read", 35_000);
    let reconnects = 0;
    agent.on("transport", ({ connected }: { connected: boolean }) => { if (!connected) reconnects++; });
    fixture.refuseAdmission();
    fixture.restore();
    await delay(60_000);
    fixture.check("10496: unreadable admission causes at most two reconnects in a minute", reconnects >= 1 && reconnects <= 2 &&
      !agent.channelAccess().canPost(fixture.channel), { reconnects });
  } finally { await agent.stop(); }
}

export async function proveWithdrawnChannelAccess(fixture: AgentFixture & {
  bearerCmd: string[];
  restore(): { allowPublish: string[] };
  withdrawnDuringRecheck(): Promise<void>;
}): Promise<void> {
  const { agent, post } = makeAgent(fixture, undefined, fixture.bearerCmd);
  try {
    void agent.start().catch(() => {});
    await agent.waitUntilConnected();
    const before = await settledWire(agent);
    await until(() => agent.channelAccess().state === "current" ? true : undefined, "initial native admission was not read", 35_000);
    fixture.restore();
    await fixture.withdrawnDuringRecheck();
    await delay(6_000);
    const beforeReconnect = await settledWire(agent);
    const alreadyRefused = await post(`withdrawn access before reconnect ${randomUUID()}`);
    // A caller-forced reconnect still has to re-read the current grant and must not announce the withdrawn right.
    const reconnected = await agent.reconnect();
    const after = await settledWire(agent);
    await until(() => agent.channelAccess().state === "current" ? true : undefined,
      "the connector did not read the narrowed admission after reconnect", 35_000);
    const refused = await post(`withdrawn access after reconnect ${randomUUID()}`);
    fixture.check("10496: withdrawing a noticed addition prevents automatic renewal and cannot grant or announce it on a later bind",
      beforeReconnect.cid === before.cid && reconnected.ok && after.cid !== before.cid &&
      alreadyRefused.isError === true && refused.isError === true && refused.text.startsWith(`Can't post to #${fixture.channel}:`) &&
      !agent.channelAccess().canPost(fixture.channel) &&
      ![alreadyRefused.text, refused.text].some(text => text.includes("You can now post to")),
      { before, beforeReconnect, after, beforeReply: alreadyRefused.text, afterReply: refused.text });
  } finally { await agent.stop(); }
}

export async function proveNativePostBaseline(fixture: AgentFixture & {
  edit(): Promise<Response>;
  restore(): { allowPublish: string[] };
}): Promise<void> {
  const { target, space, servers, channel } = fixture;
  const { agent, post } = makeAgent(fixture);
  try {
    void agent.start().catch(() => {});
    await agent.waitUntilConnected();
    const before = await settledWire(agent);
    const edit = await fixture.edit();
    const failure = await edit.json() as { code?: string };
    fixture.check("10496 native baseline: the owner edit refuses channel addition on the native profile",
      edit.status === 412 && failure.code === "failed-precondition", { status: edit.status, failure });
    const restored = fixture.restore();
    const start = performance.now();
    const refused = await post(`stored native restoration ${randomUUID()}`);
    const elapsedMs = Math.round(performance.now() - start);
    const after = agent.ep.nativeConnections()[0]!;
    const facts = { status: edit.status, code: failure.code, before, after, elapsedMs, refusal: refused.text, restored: restored.allowPublish };
    console.log(`10496_NATIVE_RED ${JSON.stringify(facts)}`);
    fixture.check("10496 native baseline: stored restoration leaves the connected cotal_send refused",
      restored.allowPublish.includes(channel) && refused.isError === true && /can't post to/i.test(refused.text) &&
      after.serverId === before.serverId && after.cid === before.cid, facts);

    const control = new CotalEndpoint({ space, servers, lifecycleUid: target.lifecycleUid,
      card: { owner: target.owner, actor: target.actor, name: target.actor, kind: "agent" },
      bearer: await fixture.bearer(), sentinelCreds: fixture.sentinelCreds, registerPresence: false, watchPresence: false, consume: false });
    try {
      await control.start();
      const admitted = await control.multicastWithAck(`fresh native admission ${randomUUID()}`, { channel });
      fixture.check("10496 native baseline: a fresh broker admission on the same lifecycle can post", admitted.seq > 0);
    } finally { await control.stop(); }
  } finally { await agent.stop(); }
}

export async function proveOwnerPostWidening(fixture: Fixture): Promise<void> {
  const { owner, actor, lifecycleUid } = fixture.target;
  const { space, channel, peer } = fixture;
  const { agent, post } = makeAgent(fixture, true);
  const marker = `owner post ${randomUUID()}`;
  const disconnects: unknown[] = [];
  agent.on("transport", (state: { connected: boolean }) => { if (!state.connected) disconnects.push(state); });
  let releaseRead!: () => void;
  const released = new Promise<void>(resolve => { releaseRead = resolve; });
  try {
    void agent.start().catch(() => {});
    await agent.waitUntilConnected();
    await settledWire(agent);
    const before = agent.ep.nativeConnections();
    assert.equal(before.length, 1);
    const denied = await post(marker);
    fixture.check("10496: cotal_send refuses the post before the owner gives the right", denied.isError === true && /does not permit/i.test(denied.text), denied.text);
    const frontierBefore = await fixture.readFrontier();
    const seenByPeer: string[] = [];
    await waitForFixturePeer(peer, "owner post history peer");
    peer.tap((_subject, message) => { if (message) seenByPeer.push(message.id); }, { subject: mediatedChatSubject(space, owner, actor, channel) });
    await peer.chatFrontier();

    let readArrived = false;
    fixture.holdRead(async () => {
      fixture.holdRead();
      readArrived = true;
      await released;
    });
    const reply = agent.ep.readHistory(channel, { limit: 1 });
    void reply.catch(() => {});
    await until(() => readArrived ? true : undefined, "the connector's history request did not reach Delivery");
    const editStarted = performance.now();
    const edit = await fixture.grantPost();
    const editAnswered = performance.now();
    const dm = await peer.unicastAttributed(`${owner}.${actor}`, `owner post continuity ${randomUUID()}`);
    const posted = await post(marker);
    const postAnswered = performance.now();
    releaseRead();
    const historyReply = await reply;
    const inbox = await until(() => agent.peekInbox("all").find(item => item.id === dm.msg.id), "the durable DM did not reach the same inbox");
    const after = agent.ep.nativeConnections();
    const frontierAfter = await fixture.readFrontier();
    const messageId = posted.text.match(/message_id: (\S+)/)?.[1];
    const stored = posted.isError ? undefined : await fixture.readStoredPost();
    if (messageId) await until(() => seenByPeer.includes(messageId) ? true : undefined, "the peer did not receive the live post");
    await waitForFixturePeer(peer, "owner post history peer");
    const peerHistory = await peer.channelHistoryPage(channel, { limit: 25 });
    const peerCopies = peerHistory.items.filter(item => item.id === messageId);
    const facts = { revision: edit.revision, commitToUsableMs: { lower: Math.round(postAnswered - editAnswered), upper: Math.round(postAnswered - editStarted) },
      before, after, disconnects: disconnects.length, messageId,
      frontierBefore, frontierAfter, brokerSequence: stored?.sequence, peerCopies: peerCopies.length,
      livePeerCopies: seenByPeer.filter(id => id === messageId).length,
      replyReceived: Array.isArray(historyReply.items),
      dmSequence: dm.ack.seq, inboxId: inbox.id, lifecycleUid: agent.ep.serviceRailCaller().uid };
    console.log(`10496_OWNER_POST ${JSON.stringify(facts)}`);
    fixture.check("10496: owner edit permits the next post with a peer copy, reply and durable DM on the same connection",
      !posted.isError && messageId !== undefined && stored !== undefined && stored.sequence > frontierBefore && stored.sequence <= frontierAfter &&
      stored.message.id === messageId && stored.message.from.id === `${owner}.${actor}` &&
      stored.message.parts.some(part => part.kind === "text" && part.text === marker) && peerCopies.length === 1 && facts.livePeerCopies === 1 &&
      facts.replyReceived && dm.ack.seq > 0 && inbox.id === dm.msg.id &&
      facts.lifecycleUid === lifecycleUid && disconnects.length === 0 && after.length === 1 &&
      after[0]!.serverId === before[0]!.serverId && after[0]!.cid === before[0]!.cid, { ...facts, posted: posted.text });
  } finally {
    fixture.holdRead();
    releaseRead();
    await agent.stop();
  }
}
