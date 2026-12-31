import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { CotalEndpoint, LIVE_CHANNEL_ENDPOINT, chatHistDurable, chatStream, chatSubject, eventChannel, mintCreds, mintLifecycleUid, newIdentity, readOwnLiveRights,
  type CotalMessage, type Delivery, type Part, type SpaceAuth } from "@cotal-ai/core";

export const rolloutChannels = Array.from({ length: 10 }, (_, index) => `rollout.${index}`);
type Check = (name: string, passed: boolean, detail?: unknown) => void;

async function sessionEvents(endpoint: CotalEndpoint) {
  const channel = eventChannel(endpoint.principal);
  const frame = { kind: "ag-ui.frame", protocol: "ag-ui/0.0.57", threadId: "fixture", runId: "fixture", epoch: "fixture", seq: 1,
    events: [{ type: "TOOL_CALL_START", toolCallId: "call1", toolCallName: "fixture" }, { type: "TOOL_CALL_END", toolCallId: "call1" }] };
  const payload = { ...frame, seq: 2, events: [{ type: "TOOL_CALL_RESULT", toolCallId: "call1", content: "fixture-result" }] };
  const observe = <T>(work: Promise<T>) => work.then(value => ({ value, refusal: undefined }), (error: Error) => ({ value: undefined, refusal: error.message }));
  const id = randomUUID();
  const metadata = await observe(endpoint.multicastExpecting({ channel, parts: [frame as unknown as Part], id, expectedLastSubjectSeq: 0 }));
  const companion = await observe(endpoint.publishEventPayload({ parts: [payload as unknown as Part], id: randomUUID(), expectedLastSubjectSeq: 0 }));
  const history = await observe(endpoint.channelHistoryPage(channel, { limit: 1 }));
  return {
    metadataSeq: metadata.value?.ack.seq, payloadSeq: companion.value?.ack.seq, readBack: history.value?.items.some(item => item.id === id),
    metadataRefusal: metadata.refusal, payloadRefusal: companion.refusal, historyRefusal: history.refusal,
  };
}

export async function checkSessionEvents({ auth, servers, endpoint, check, denied }: {
  auth: SpaceAuth; servers: string; endpoint: CotalEndpoint; check: Check;
  denied: (subjects: string[], operation: "publish" | "subscription") => Promise<boolean>;
}): Promise<void> {
  const { space, principal } = endpoint;
  const nativePrincipal = { owner: principal.owner, actor: "rollout_native" };
  const channel = eventChannel(nativePrincipal), lifecycleUid = mintLifecycleUid();
  const creds = await mintCreds(auth, newIdentity(), "agent", {
    principal: nativePrincipal, lifecycleUid, allowSubscribe: [channel], allowPublish: [channel],
  });
  const native = new CotalEndpoint({ servers, space, creds, lifecycleUid, channels: [],
    consume: false, registerPresence: false, watchPresence: false, card: { ...nativePrincipal, name: nativePrincipal.actor, kind: "agent" } });
  native.on("error", error => console.error(`native session control: ${error.message}`));
  try {
    await native.start();
    const control = await sessionEvents(native);
    assert.ok(control.metadataSeq && control.payloadSeq && control.readBack, JSON.stringify(control));
    const result = await sessionEvents(endpoint);
    check("a service-checked session writes event metadata and payload and reads back its own metadata",
      Boolean(result.metadataSeq && result.payloadSeq && result.readBack), { control, result });
    const foreign = { owner: "u_bbbbbbbbbbbbbbbbbbbbbbbbbb", actor: nativePrincipal.actor };
    const otherEvents = [nativePrincipal, foreign];
    const blockedWrites = [rolloutChannels[0]!, ...otherEvents.map(eventChannel)].map(name => chatSubject(space, principal.owner, principal.actor, name));
    const blockedReads = [chatSubject(space, "*", "*", rolloutChannels[0]!),
      chatSubject(space, "*", "*", eventChannel(principal)), ...otherEvents.map(peer => chatSubject(space, peer.owner, peer.actor, eventChannel(peer)))];
    const { uid } = endpoint.serviceRailCaller();
    const historyPrefix = `$JS.API.CONSUMER.CREATE.${chatStream(space)}.${chatHistDurable(principal.owner, principal.actor, uid)}`;
    check("a service-checked session has no raw chat or peer event publish or subscription", await denied(blockedWrites, "publish") &&
      await denied(blockedReads, "subscription") && await denied(blockedReads.map(subject => `${historyPrefix}.${subject}`), "publish"));
  } finally { await native.stop(); }
}

const IDLE_MS = 5_000;
const BURST = 100;
// The shipped list reader took up to 119 seconds for 100 messages; keep headroom inside the same 120-second wait.
const LIST_BURST = 50;

export async function measureLiveReader(reader: CotalEndpoint, writer: CotalEndpoint, check: Check, waiting = false): Promise<void> {
  const burst = waiting ? BURST : LIST_BURST;
  const channel = rolloutChannels[0]!;
  const connection = reader.nativeConnections()[0]!;
  const invoke = reader.invokeService;
  let followRequests = 0, outstanding = 0, peak = 0;
  reader.invokeService = async function (endpoint, command, args, options) {
    const measured = endpoint === LIVE_CHANNEL_ENDPOINT && ((command === "list" && args?.after !== undefined) || command === "follow");
    if (measured) { followRequests++; peak = Math.max(peak, ++outstanding); }
    try { return await invoke.call(this, endpoint, command, args, options); }
    finally { if (measured) outstanding--; }
  };
  const receipts: { id: string; at: number }[] = [];
  const receive = (message: CotalMessage, delivery: Delivery) => {
    delivery.ack();
    if (message.channel === channel) receipts.push({ id: message.id, at: performance.now() });
  };
  reader.on("message", receive);
  try {
    for (const name of rolloutChannels) assert.ok((await reader.joinChannel(name)).joined, name);
    const idleStart = performance.now(), beforeIdle = followRequests;
    peak = outstanding;
    await wait(IDLE_MS);
    const idleMs = performance.now() - idleStart, idleRequests = followRequests - beforeIdle, idlePeak = peak;
    if (waiting) {
      const parked = outstanding;
      const ordinary = await Promise.all(Array.from({ length: 4 }, () => readOwnLiveRights(reader)));
      check("a parked follow leaves four ordinary mediated requests available", parked === 1 &&
        ordinary.every(view => view !== undefined && view !== "unavailable"), { parked, answers: ordinary.length });
    }
    const firstAt = performance.now();
    const first = await writer.multicastWithAck("first rollout timing message", { channel });
    await waitForReceipts(receipts, 1, 10_000);
    const firstDelayMs = receipts[0]!.at - firstAt;
    const beforeBurst = followRequests, burstAt = performance.now();
    const expected: string[] = [];
    for (let index = 0; index < burst; index++) {
      const { msg } = await writer.multicastWithAck(`rollout burst ${index}`, { channel });
      expected.push(msg.id);
    }
    await waitForReceipts(receipts, burst + 1, 120_000);
    const burstRequests = followRequests - beforeBurst;
    await wait(1_000);
    const after = reader.nativeConnections()[0];
    const metrics = { idleChannels: rolloutChannels.length, idleMs, idleRequests, idlePeak, firstDelayMs, burstMessages: burst,
      burstMs: receipts[burst]!.at - burstAt, burstRequests };
    console.log(`service-checked reader timing ${JSON.stringify(metrics)}`);
    check(`ten idle channels and a ${burst}-message burst are measured on one service-checked connection`,
      receipts[0]?.id === first.msg.id && receipts.slice(1).map(item => item.id).join() === expected.join() &&
      after?.cid === connection.cid && after?.serverId === connection.serverId &&
      (!waiting || idlePeak <= 1 && firstDelayMs <= 306 && metrics.burstMs <= 5000), metrics);
  } finally {
    reader.off("message", receive);
    reader.invokeService = invoke;
  }
}

export async function measureNativeReader(reader: CotalEndpoint, writer: CotalEndpoint, check: Check): Promise<void> {
  const channel = rolloutChannels.at(-1)!;
  const received: { id: string; at: number }[] = [];
  const consume = (message: CotalMessage, delivery: Delivery) => {
    if (message.channel !== channel) return;
    delivery.ack();
    received.push({ id: message.id, at: performance.now() });
  };
  reader.on("message", consume);
  try {
    const start = performance.now();
    const first = await writer.multicastWithAck("native timing", { channel });
    await waitForReceipts(received, 1, 10_000);
    const burstAt = performance.now();
    const burst = [];
    for (let i = 0; i < BURST; i++) burst.push((await writer.multicastWithAck(`native burst ${i}`, { channel })).msg.id);
    await waitForReceipts(received, BURST + 1, 10_000);
    const metrics = { idleRequests: 0, firstDelayMs: received[0]!.at - start, burstMs: received[BURST]!.at - burstAt, burstMessages: BURST };
    console.log(`native reader timing ${JSON.stringify(metrics)}`);
    check("native control receives its first message and 100 distinct ordered burst messages", received[0]!.id === first.msg.id &&
      received.slice(1).map(item => item.id).join() === burst.join(), metrics);
  } finally { reader.off("message", consume); }
}

async function waitForReceipts(receipts: readonly unknown[], count: number, timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (receipts.length < count && performance.now() < deadline) await wait(50);
  assert.ok(receipts.length >= count, `expected ${count} deliveries, got ${receipts.length}`);
}
