import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { createSuite } from "@cotal-ai/smoke-kit";
import { LiveChannelReader } from "../src/live-channel-client.js";
import { LIVE_CHANNEL_FOLLOW, LIVE_CHANNEL_FOLLOW_CONTRACTS, LIVE_CHANNEL_FOLLOW_MAX_MEMBERSHIPS, type LiveFollowReply } from "../src/live-channel-contract.js";
import { EpEnvelopeError } from "../src/endpoint-error.js";
import type { CotalEndpoint } from "../src/endpoint.js";
import type { EpAttributedReply } from "../src/endpoint-verbs.js";

const { check, finish } = createSuite();
type Endpoint = Pick<CotalEndpoint, "invokeService" | "describeService">;
const generation = "a".repeat(26);
const response = (data: unknown): EpAttributedReply => ({ reply: { v: 1, id: "fixture", ok: true, data } }) as EpAttributedReply;
const forward = (channel: string, sequence: number) => ({ sequence, message: JSON.stringify({
  id: `message-${sequence}`, ts: 1, space: "fixture", channel, from: { id: "fixture.writer", name: "writer" }, parts: [{ kind: "text", text: "fixture" }],
}) });

function fixture(modern: boolean, overCapacity = false, handled = new Set<string>(), loseResetAtCapacity = false) {
  const calls: { command: string; args?: Record<string, unknown>; at: number }[] = [];
  const waits: ((reply: LiveFollowReply) => void)[] = [];
  const delivered: string[] = [];
  const warnings: string[] = [];
  const fallbackRefusals: string[] = [];
  const resetGeneration = "b".repeat(26);
  let resetLost = false;
  let active = 0, peak = 0;
  const endpoint: Endpoint = {
    describeService: async () => ({ commands: modern ? new Map([[LIVE_CHANNEL_FOLLOW, { contract: LIVE_CHANNEL_FOLLOW_CONTRACTS.follow! }]]) : new Map() }) as unknown as Awaited<ReturnType<Endpoint["describeService"]>>,
    async invokeService(_endpoint, command, args, opts) {
      calls.push({ command, args, at: performance.now() });
      if (command === "join") return response(resetLost ? { generation: resetGeneration, cursor: 1 } : { generation, cursor: 0 });
      if (command === "leave") return response({});
      if (command === "list") {
        if (resetLost && args?.generation !== resetGeneration) {
          fallbackRefusals.push("failed-precondition");
          throw new EpEnvelopeError("failed-precondition", "join the channel again before reading its live delivery cursor", undefined, "not-executed");
        }
        const sequence = resetLost ? 2 : 1;
        return response({ entries: [forward(String(args?.channel), sequence)], cursor: sequence, complete: true });
      }
      assert.equal(command, LIVE_CHANNEL_FOLLOW);
      if (overCapacity || resetLost) throw new EpEnvelopeError("resource-exhausted", "waiting read limit", undefined, "not-executed");
      if (loseResetAtCapacity) {
        resetLost = true;
        throw new EpEnvelopeError("deadline-exceeded", "fixture dropped a delivered reset reply");
      }
      active++;
      peak = Math.max(peak, active);
      const signal = opts?.signal;
      try {
        return response(await new Promise<LiveFollowReply>((resolve, reject) => {
          const abort = () => reject(signal?.reason);
          if (signal?.aborted) { abort(); return; }
          signal?.addEventListener("abort", abort, { once: true });
          waits.push(reply => { signal?.removeEventListener("abort", abort); resolve(reply); });
        }));
      } finally { active--; }
    },
  };
  const reader = new LiveChannelReader(endpoint, "fixture.reader", (msg, delivery) => {
    if (!handled.has(msg.id)) { handled.add(msg.id); delivered.push(msg.id); }
    delivery.ack();
  }, warning => { warnings.push(String(warning)); });
  return { reader, calls, waits, delivered, warnings, fallbackRefusals, peak: () => peak };
}

async function until(ready: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !ready(); attempt++) await pause(10);
  assert.ok(ready(), "the fixture did not reach its next read");
}

async function checkListTiming(overCapacity: boolean): Promise<void> {
  const channels = Array.from({ length: 10 }, (_, index) => `timing.${index}`);
  const delivered = new Set<string>();
  let missingChannel = false;
  let published = false, followCalls = 0;
  const endpoint: Endpoint = {
    describeService: async () => ({ commands: overCapacity ? new Map([[LIVE_CHANNEL_FOLLOW, { contract: LIVE_CHANNEL_FOLLOW_CONTRACTS.follow! }]]) : new Map() }) as unknown as Awaited<ReturnType<Endpoint["describeService"]>>,
    async invokeService(_endpoint, command, args, options) {
      if (command === "join") return response({ generation, cursor: 0 });
      if (command === LIVE_CHANNEL_FOLLOW) {
        followCalls++;
        throw new EpEnvelopeError("resource-exhausted", "waiting read limit", undefined, "not-executed");
      }
      assert.equal(command, "list");
      const entries = published && args?.after === 0 ? [forward(String(args.channel), 1)] : [];
      await pause(600, undefined, { signal: options?.signal });
      return response({ entries, cursor: entries[0]?.sequence ?? args?.after, complete: true });
    },
  };
  const reader = new LiveChannelReader(endpoint, "fixture.reader", (message, delivery) => {
    if (message.channel === undefined) missingChannel = true;
    else delivered.add(message.channel);
    delivery.ack();
  }, () => {});
  try {
    await Promise.all(channels.map(channel => reader.join(channel)));
    const start = performance.now(), limitMs = 3_000;
    published = true;
    while (delivered.size < channels.length && performance.now() - start < limitMs) await pause(20);
    if (missingChannel) throw new Error("the list timing fixture received a message without a channel");
    const elapsedMs = Math.round(performance.now() - start);
    check(overCapacity ? "ten channels keep polling side by side when all follow places are taken" : "ten channels on older Delivery receive within three seconds",
      elapsedMs <= limitMs && channels.every(channel => delivered.has(channel)) && (overCapacity ? followCalls > 0 : followCalls === 0),
      { received: delivered.size, elapsedMs, limitMs, followCalls });
  } finally { reader.stop(); }
}

async function checkBeyondFollowLimit(): Promise<void> {
  const channels = Array.from({ length: 33 }, (_, index) => `many.${index}`);
  const delivered = new Set<string>(), followSizes: number[] = [];
  let published = false;
  const endpoint: Endpoint = {
    describeService: async () => ({ commands: new Map([[LIVE_CHANNEL_FOLLOW, { contract: LIVE_CHANNEL_FOLLOW_CONTRACTS.follow! }]]) }) as unknown as Awaited<ReturnType<Endpoint["describeService"]>>,
    async invokeService(_endpoint, command, args, options) {
      if (command === "join") return response({ generation, cursor: 0 });
      if (command === "leave") return response({});
      if (command === "list") {
        const channel = String(args?.channel), cursor = Number(args?.after);
        const entries = published && cursor === 0 ? [forward(channel, 1)] : [];
        return response({ entries, cursor: entries[0]?.sequence ?? cursor, complete: true });
      }
      assert.equal(command, LIVE_CHANNEL_FOLLOW);
      const positions = args?.memberships as unknown[];
      followSizes.push(positions.length);
      if (positions.length > LIVE_CHANNEL_FOLLOW_MAX_MEMBERSHIPS)
        throw new EpEnvelopeError("bad-request", "follow accepts at most 32 memberships", undefined, "not-executed");
      await pause(25_000, undefined, { signal: options?.signal });
      return response({ pages: [] });
    },
  };
  const reader = new LiveChannelReader(endpoint, "fixture.reader", (message, delivery) => {
    if (message.channel !== undefined) delivered.add(message.channel);
    delivery.ack();
  }, () => {});
  try {
    await Promise.all(channels.map(channel => reader.join(channel)));
    published = true;
    const deadline = performance.now() + 2_000;
    while (delivered.size < channels.length && performance.now() < deadline) await pause(20);
    check("33 joined channels all deliver without an oversized follow request",
      channels.every(channel => delivered.has(channel)) && followSizes.every(size => size <= LIVE_CHANNEL_FOLLOW_MAX_MEMBERSHIPS), { delivered: delivered.size, followSizes });
    const beforeLeave = followSizes.length;
    await reader.leave(channels[32]!);
    const followDeadline = performance.now() + 2_000;
    while (!followSizes.slice(beforeLeave).includes(LIVE_CHANNEL_FOLLOW_MAX_MEMBERSHIPS) && performance.now() < followDeadline) await pause(20);
    const afterLeave = followSizes.slice(beforeLeave);
    check("leaving the 33rd channel resumes follow for the remaining 32",
      afterLeave.includes(LIVE_CHANNEL_FOLLOW_MAX_MEMBERSHIPS) && afterLeave.every(size => size <= LIVE_CHANNEL_FOLLOW_MAX_MEMBERSHIPS),
      { joined: reader.channels().length, followSizes });
  } finally { reader.stop(); }
}

async function checkUntakenChannel(waiting: boolean): Promise<void> {
  let alpha: (() => void) | undefined, betaReceived = false;
  let published = false;
  const seen = new Set<string>();
  const endpoint: Endpoint = {
    describeService: async () => ({ commands: waiting ? new Map([[LIVE_CHANNEL_FOLLOW, { contract: LIVE_CHANNEL_FOLLOW_CONTRACTS.follow! }]]) : new Map() }) as unknown as Awaited<ReturnType<Endpoint["describeService"]>>,
    async invokeService(_endpoint, command, args, options) {
      if (command === "join") return response({ generation, cursor: 0 });
      const positions = waiting ? args?.memberships as { channel: string; cursor: number }[] : [{ channel: String(args?.channel), cursor: Number(args?.after) }];
      const ready = positions.filter(position => published && !seen.has(position.channel) && (position.channel === "alpha" || alpha));
      if (!ready.length) {
        await pause(waiting ? 25_000 : 20, undefined, { signal: options?.signal });
        return waiting ? response({ pages: [] }) : response({ entries: [], cursor: positions[0]!.cursor, complete: true });
      }
      for (const { channel } of ready) seen.add(channel);
      if (waiting) return response({ pages: ready.map(({ channel }) => ({ channel, generation, state: "ready", cursor: 1, entries: [forward(channel, 1)] })) });
      return response({ entries: [forward(ready[0]!.channel, 1)], cursor: 1, complete: true });
    },
  };
  const reader = new LiveChannelReader(endpoint, "fixture.reader", (message, delivery) => {
    if (message.channel === "alpha") { alpha = delivery.nak; return; }
    betaReceived = true;
    delivery.ack();
  }, () => {});
  try {
    await reader.join("alpha");
    published = !waiting;
    if (!waiting) await until(() => alpha !== undefined);
    await reader.join("beta");
    published = true;
    await until(() => alpha !== undefined);
    const start = performance.now();
    while (!betaReceived && performance.now() - start < 5_000) await pause(20);
    const elapsedMs = Math.round(performance.now() - start);
    check(waiting ? "an untaken follow page does not block a later reply for another channel" : "an untaken list page does not block another channel",
      betaReceived && elapsedMs <= 5_000, { betaReceived, elapsedMs });
  } finally { reader.stop(); alpha?.(); }
}

async function checkQuietPeer(holdFirst: boolean): Promise<void> {
  const received: string[] = [], requests: string[][] = [], warnings: string[] = [];
  let releaseFirst: (() => void) | undefined, abortedQuietWaits = 0;
  const endpoint: Endpoint = {
    describeService: async () => ({ commands: new Map([[LIVE_CHANNEL_FOLLOW, { contract: LIVE_CHANNEL_FOLLOW_CONTRACTS.follow! }]]) }) as unknown as Awaited<ReturnType<Endpoint["describeService"]>>,
    async invokeService(_endpoint, command, args, options) {
      if (command === "join") return response({ generation, cursor: 0 });
      assert.equal(command, LIVE_CHANNEL_FOLLOW);
      const positions = args?.memberships as { channel: string; cursor: number }[];
      const channels = positions.map(({ channel }) => channel);
      if (channels.includes("beta")) requests.push(channels);
      const alpha = channels.includes("beta") && positions.find(position => position.channel === "alpha");
      if (alpha && alpha.cursor < (holdFirst ? 2 : 3)) {
        const cursor = alpha.cursor + 1;
        return response({ pages: [{ channel: "alpha", generation, state: "ready", cursor, entries: [forward("alpha", cursor)] }] });
      }
      try { await pause(25_000, undefined, { signal: options?.signal }); }
      finally { if (channels.join() === "beta" && options?.signal?.aborted) abortedQuietWaits++; }
      return response({ pages: [] });
    },
  };
  const reader = new LiveChannelReader(endpoint, "fixture.reader", (message, delivery) => {
    received.push(message.id);
    if (holdFirst && received.length === 1) releaseFirst = delivery.ack;
    else delivery.ack();
  }, warning => { warnings.push(String(warning)); });
  try {
    const start = performance.now();
    await Promise.all([reader.join("alpha"), reader.join("beta")]);
    if (holdFirst) {
      await pause(1_000);
      assert.ok(releaseFirst, "the fixture did not take delivery of alpha's first page");
      releaseFirst();
    }
    const resumedAt = holdFirst ? performance.now() : start;
    const count = holdFirst ? 2 : 3;
    while (received.length < count && performance.now() - resumedAt < 2_000) await pause(20);
    const elapsedMs = Math.round(performance.now() - resumedAt);
    check(holdFirst ? "a late channel acceptance ends the quiet follow and restores that channel within two seconds"
      : "three immediately accepted pages arrive within two seconds beside a quiet channel",
    received.join() === (holdFirst ? "message-1,message-2" : "message-1,message-2,message-3") && elapsedMs <= 2_000 &&
      !warnings.length && (!holdFirst || abortedQuietWaits === 1), { received, elapsedMs, requests, abortedQuietWaits, warnings });
  } finally { reader.stop(); }
}

try {
  const unavailable = fixture(true);
  try {
    const { reader, waits, warnings } = unavailable;
    await reader.join("alpha");
    for (const [index, state] of (["unavailable", "unavailable", "ready", "unavailable"] as const).entries()) {
      await until(() => waits.length > index);
      waits[index]!({ pages: [{ channel: "alpha", generation, state, cursor: 0, entries: [] }] });
      await until(() => waits.length > index + 1);
      assert.equal(warnings.length, index === 3 ? 2 : 1, `after page ${index + 1}`);
    }
    check("a channel warns once per unavailable streak and warns again after a usable page",
      warnings.every(warning => warning.includes("channel alpha can't be read right now; still trying")), warnings);
  } finally { unavailable.reader.stop(); }
  await checkBeyondFollowLimit();
  await checkListTiming(false);
  await checkUntakenChannel(false);
  await checkUntakenChannel(true);
  await checkListTiming(true);
  await checkQuietPeer(false);
  await checkQuietPeer(true);
  const old = fixture(false);
  try {
    await old.reader.join("archive");
    await until(() => old.delivered.length > 0);
    check("an older Delivery revision uses only mediated join and list", old.calls.map(call => call.command).join() === "join,list");
  } finally { old.reader.stop(); }

  const full = fixture(true, true);
  try {
    await full.reader.join("archive");
    await until(() => full.delivered.length > 0);
    const refused = full.calls.find(call => call.command === LIVE_CHANNEL_FOLLOW)!;
    const fallback = full.calls.find(call => call.command === "list")!;
    check("a refused wait pauses before using only the ordinary mediated list", fallback.at - refused.at >= 390 &&
      full.calls.map(call => call.command).join() === "join,follow,list", full.calls);
  } finally { full.reader.stop(); }

  const lost = fixture(true, false, new Set(), true);
  try {
    await lost.reader.join("archive");
    await until(() => lost.fallbackRefusals.length > 0);
    await pause(1_100);
    const joined = lost.reader.channels();
    const warnings = lost.warnings.filter(warning => /intervening messages may have been missed/.test(warning));
    const commands = lost.calls.map(call => call.command);
    check("a lost reset can rejoin through list when all follow places are taken",
      joined.join() === "archive" && lost.delivered.join() === "message-2" && warnings.length === 1 &&
      commands.filter(command => command === "join").length === 2,
      { joined, delivered: lost.delivered, warnings, commands, fallbackRefusals: lost.fallbackRefusals });
  } finally { lost.reader.stop(); }

  const current = fixture(true);
  try {
    const { reader, calls, waits, delivered } = current;
    await reader.join("alpha");
    await until(() => waits.length === 1);
    await reader.join("beta");
    await until(() => waits.length === 2);
    const latest = calls.filter(call => call.command === LIVE_CHANNEL_FOLLOW).at(-1);
    const requested = latest?.args?.memberships as { channel: string; cursor: number }[];
    check("joining a second channel replaces one outstanding request with both memberships", current.peak() === 1 &&
      requested.map(position => position.channel).join() === "alpha,beta", requested);
    // Queue an already-delivered frame again in the later batch to exercise local replay filtering.
    waits[1]!({ pages: [{ channel: "alpha", generation, state: "ready", cursor: 1, entries: [forward("alpha", 1)] }] });
    await until(() => waits.length === 3);
    waits[2]!({ pages: [{ channel: "alpha", generation, state: "ready", cursor: 2, entries: [forward("alpha", 1), forward("alpha", 2)] },
      { channel: "beta", generation, state: "ended", cursor: 0, entries: [] }] });
    await until(() => waits.length === 4);
    check("an accepted sequence is delivered once and a revoked membership is removed", delivered.join() === "message-1,message-2" &&
      reader.channels().join() === "alpha", { delivered, joined: reader.channels() });
  } finally { current.reader.stop(); }

  const carried = new Set<string>();
  const beforeHandoff = fixture(true, false, carried);
  try {
    await beforeHandoff.reader.join("alpha");
    await until(() => beforeHandoff.waits.length === 1);
    beforeHandoff.waits[0]!({ pages: [{ channel: "alpha", generation, state: "ready", cursor: 1, entries: [forward("alpha", 1)] }] });
    await until(() => beforeHandoff.delivered.length === 1);
  } finally { beforeHandoff.reader.stop(); }
  const afterHandoff = fixture(true, false, new Set(carried));
  try {
    await afterHandoff.reader.join("alpha");
    await until(() => afterHandoff.waits.length === 1);
    afterHandoff.waits[0]!({ pages: [{ channel: "alpha", generation, state: "ready", cursor: 2, entries: [forward("alpha", 1), forward("alpha", 2)] }] });
    await until(() => afterHandoff.waits.length === 2);
    const later = afterHandoff.calls.filter(call => call.command === LIVE_CHANNEL_FOLLOW).at(-1)?.args?.memberships as { cursor: number }[];
    check("a receiver restored with its handled IDs suppresses the replay and acknowledges what it took", afterHandoff.delivered.join() === "message-2" &&
      later[0]?.cursor === 2, { delivered: afterHandoff.delivered, later });
  } finally { afterHandoff.reader.stop(); }
} catch (error) {
  check("the waiting-read client fixture completed", false, (error as Error).stack);
} finally { finish(); }
