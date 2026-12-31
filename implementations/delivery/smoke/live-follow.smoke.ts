import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { createSuite } from "@cotal-ai/smoke-kit";
import { liveChannelContracts, type CotalMessage, type EpServeContext, type LiveChannelAdmission, type LiveChannelDecision,
  type LiveFollowPosition, type LiveFollowReply, type LiveRightsTarget, type SecretStore } from "@cotal-ai/core";
import { LiveFollow } from "../src/live-follow.js";
import type { ServeScope } from "../src/endpoint-bind.js";

const { check, finish } = createSuite();
const saved = new Map<string, string>(), retained = new Map<string, { sequence: number; message: CotalMessage }[]>();
const rights = new Map<string, LiveChannelDecision>();
let broken = false, next = 0;
const store: SecretStore = {
  async get(key) { if (broken) throw new Error("fixture store is offline"); return saved.get(key); },
  async put(key, value) { saved.set(key, value); },
  async create(key, value) { if (saved.has(key)) return false; saved.set(key, value); return true; },
  async delete(key) { saved.delete(key); },
};
const serverId = `N${"A".repeat(55)}`;
const owner = `u_${"a".repeat(26)}`;
const first = { space: "follow-fixture", owner, actor: "first", lifecycleUid: "b".repeat(26) };
const second = { ...first, actor: "second", lifecycleUid: "c".repeat(26) };
const callers = new Map([first, second].map(target => [`${target.owner}.${target.actor}`, target]));
const allowed: LiveChannelDecision = { decision: "allowed", revision: 1, cutRevision: 0 };
const admission: LiveChannelAdmission = {
  space: first.space,
  serverIdFor: async () => serverId,
  authority: {
    channelProfile: async () => "mediated",
    resolveLiveRightsCaller: async ({ owner: askedOwner, actor }) => callers.get(`${askedOwner}.${actor}`)!,
    readLiveChannel: async ({ actor }, _action, channel) => rights.get(`${actor}.${channel}`) ?? allowed,
  },
};
let historyReads = 0;
let beforeHistory: ((channel: string) => Promise<void>) | undefined;
const delivery = {
  maxPayload: 4096,
  chatFrontier: async () => next,
  retainedChannelAfter: async (channel: string, after: number, limit: number) => {
    historyReads++;
    await beforeHistory?.(channel);
    const items = (retained.get(channel) ?? []).filter(item => item.sequence > after);
    const entries = items.slice(0, limit);
    return { entries, cursor: entries.at(-1)?.sequence ?? after, complete: entries.length === items.length };
  },
};
const scope = { generation: 1, fence: { check() {} } } as unknown as ServeScope;
let follow = new LiveFollow(delivery, admission, store);
const key = (target: LiveRightsTarget) => `${target.owner}.${target.actor}.${target.lifecycleUid}`;
const join = (target: LiveRightsTarget, channel: string) => follow.memberships.join(key(target), channel, next, allowed);

function append(channel: string, text: string) {
  const sequence = ++next;
  const addressed = retained.get(channel) ?? [];
  addressed.push({ sequence, message: { id: `message-${sequence}`, ts: Date.now(), space: first.space, channel,
    from: { id: `${owner}.writer`, name: "writer" }, parts: [{ kind: "text", text }] } });
  retained.set(channel, addressed);
  follow.wake(channel, sequence);
  return sequence;
}

function begin(target: LiveRightsTarget, positions: LiveFollowPosition[], deadlineMs = 8000) {
  let prepare: (() => Promise<{ data: unknown; release: () => void }>) | undefined;
  const context = {
    request: { args: { memberships: positions }, replyExpected: true, deadlineMs },
    subject: { caller: { ...target, uid: target.lifecycleUid } },
    publisherConnection: { principal: `${target.owner}.${target.actor}`, cid: 1 },
    replyFits: (value: unknown, max: number) => Buffer.byteLength(JSON.stringify(value)) <= max,
    prepareReply: (value: typeof prepare) => { prepare = value; },
  } as unknown as EpServeContext;
  const work = follow.read(context, scope);
  const reply = async (): Promise<LiveFollowReply> => {
    const data = await work;
    if (!prepare) return data;
    const ready = await prepare();
    ready.release();
    return ready.data as LiveFollowReply;
  };
  return { work, reply };
}

async function checkSharedChannel(): Promise<void> {
  const shared = "cohort.shared", peerChannel = "cohort.peer";
  const group = Array.from({ length: 50 }, (_, index) => ({ ...first, actor: `shared_${index}`, lifecycleUid: index.toString(36).padStart(26, "h") }));
  const peer = { ...second, owner: `u_${"z".repeat(26)}` };
  const answers = [];
  for (const agent of [...group, peer]) {
    const channel = agent === peer ? peerChannel : shared;
    callers.set(`${agent.owner}.${agent.actor}`, agent);
    const prior = historyReads;
    answers.push(begin(agent, [await join(agent, channel)]).reply().then(reply => ({ reply }), (error: Error) => ({ error: error.message })));
    for (let attempt = 0; historyReads === prior && attempt < 100; attempt++) await wait(5);
    assert.equal(historyReads, prior + 1, `the fixture did not park ${agent.actor}`);
  }
  const serviced: string[] = [];
  beforeHistory = async channel => { serviced.push(channel); await wait(15); };
  try {
    const message = append(shared, "one retained message for 50 parked agents");
    const other = append(peerChannel, "another owner's message");
    const results = await Promise.all(answers);
    check("50 parked lifecycles get the shared-channel message from follow and a second owner gets a scan turn",
      results.every((result, index) => "reply" in result && result.reply?.pages[0]?.entries[0]?.sequence === (index === group.length ? other : message)) &&
      serviced.indexOf(peerChannel) >= 0 && serviced.indexOf(peerChannel) < 8,
      { refusals: results.flatMap(result => "error" in result ? [result.error] : []), scans: serviced.length, peerTurn: serviced.indexOf(peerChannel) });
  } finally { beforeHistory = undefined; }
}

async function checkExpiredUnpreparedWait(): Promise<void> {
  const channel = "expired-unprepared";
  const cohort = Array.from({ length: 64 }, (_, index) => ({ ...first, actor: `unprepared_${index}`,
    lifecycleUid: index.toString(36).padStart(26, "v") }));
  for (const agent of cohort) callers.set(`${agent.owner}.${agent.actor}`, agent);
  const positions = await Promise.all(cohort.map(agent => join(agent, channel)));
  const successor = await join(first, channel);
  const message = append(channel, "available before reply preparation");
  const held = [];
  for (const [index, agent] of cohort.slice(0, -1).entries()) {
    const call = begin(agent, [positions[index]!], 20_000);
    await call.work;
    held.push(call);
  }
  const stale = begin(cohort.at(-1)!, [positions.at(-1)!], 1_000);
  await stale.work;
  await assert.rejects(begin(first, [successor]).reply(), /waiting read limit/);
  await wait(1_010);
  const admitted = await begin(first, [successor]).reply();
  await assert.rejects(stale.reply(), /cannot verify this follow now/);
  await Promise.all(held.map(call => call.reply()));
  check("an expired wait without reply preparation frees its owner's slot for a different lifecycle",
    admitted.pages[0]?.entries[0]?.sequence === message, admitted);
}

try {
  await checkSharedChannel();
  await checkExpiredUnpreparedWait();
  follow = new LiveFollow(delivery, admission, store);
  const legacy = liveChannelContracts(true), modern = liveChannelContracts(true, false, true);
  const grantsKept = ["join", "leave", "list", "post"].every(name =>
    legacy.contracts[name]?.input.closureDigest === modern.contracts[name]?.input.closureDigest &&
    legacy.contracts[name]?.output.closureDigest === modern.contracts[name]?.output.closureDigest);
  check("revision 6 adds follow without changing any existing command digest", modern.cluster.document.revision === 6 &&
    !legacy.contracts.follow && Boolean(modern.contracts.follow) && grantsKept);
  const a = await join(first, "alpha"), b = await join(first, "beta"), foreign = await join(second, "beta");
  const alpha = append("alpha", "a"), beta = append("beta", "b");
  const batch = await begin(first, [a, b]).reply();
  check("one follow returns ordered data for both joined channels", batch.pages.some(page => page.channel === a.channel && page.cursor === alpha) &&
    batch.pages.some(page => page.channel === b.channel && page.cursor === beta), batch);
  const failing = await join(first, "failing-history"), healthy = await join(first, "healthy-history");
  const missed = append(failing.channel, "retained while the read fails");
  const ready = append(healthy.channel, "available on the other channel");
  beforeHistory = async channel => { if (channel === failing.channel) throw new Error("fixture: history read unavailable"); };
  let whileFailed: LiveFollowReply;
  try { whileFailed = await begin(first, [failing, healthy]).reply(); }
  finally { beforeHistory = undefined; }
  const recoveredHistory = await begin(first, [failing]).reply();
  const unavailableHistory = whileFailed.pages.find(page => page.channel === failing.channel);
  check("a failed channel history read leaves other channels live and resumes from its untouched cursor",
    unavailableHistory?.state === "unavailable" && unavailableHistory.cursor === failing.cursor && unavailableHistory.entries.length === 0 &&
    whileFailed.pages.find(page => page.channel === healthy.channel)?.entries[0]?.sequence === ready &&
    recoveredHistory.pages[0]?.entries[0]?.sequence === missed, { whileFailed, recoveredHistory });
  const otherAlpha = await join(second, "alpha");
  assert.notEqual(otherAlpha.generation, a.generation);
  await assert.rejects(begin(second, [a]).reply(), /cursor was not issued/);
  await assert.rejects(begin(second, [{ ...foreign, cursor: beta + 100 }]).reply(), /cursor was not issued/);
  check("a forged cursor or different lifecycle cannot use another membership", true);

  const kept = { ...a, cursor: alpha };
  broken = true;
  await assert.rejects(begin(first, [kept]).reply(), /could not be read/);
  broken = false;
  const nextAlpha = append("alpha", "after store outage");
  const afterStore = await begin(first, [kept]).reply();
  check("temporary membership-store failure preserves established cursor", afterStore.pages[0]?.entries.map(entry => entry.sequence).join() === String(nextAlpha), afterStore);
  rights.set("first.alpha", { decision: "unavailable" });
  const denied = await begin(first, [kept]).reply();
  rights.set("first.alpha", allowed);
  const afterRight = await begin(first, [kept]).reply();
  check("temporarily unreadable rights release nothing and keep membership", denied.pages[0]?.state === "unavailable" &&
    denied.pages[0].entries.length === 0 && afterRight.pages[0]?.entries[0]?.sequence === nextAlpha, { denied, afterRight });

  const held = begin(first, [kept]);
  await held.work;
  rights.set("first.alpha", { decision: "denied" });
  const ended = await held.reply();
  check("a cut between fetch and reply releases no data", ended.pages[0]?.state === "ended" && ended.pages[0].entries.length === 0, ended);
  rights.set("first.alpha", { decision: "allowed", revision: 2, cutRevision: 2 });
  const reset = await begin(first, [kept]).reply();
  check("a restored authority starts a new generation at the frontier", reset.pages[0]?.state === "reset" &&
    reset.pages[0].generation !== a.generation && reset.pages[0].cursor === next, reset);

  follow = new LiveFollow(delivery, admission, store);
  const restored = begin(first, [{ ...b, cursor: beta }]);
  const arrived = append("beta", "after restart");
  const afterRestart = await restored.reply();
  check("restart resumes a stored uncut cursor without repeating it", afterRestart.pages[0]?.entries.map(entry => entry.sequence).join() === String(arrived), afterRestart);

  const crashChannel = await join(first, "crash"), crashFirst = append("crash", "before acknowledgment"), crashSecond = append("crash", "next in order");
  const received = await begin(first, [crashChannel]).reply();
  const packet = JSON.stringify(received);
  const child = spawn(process.execPath, ["-e", `process.stdin.setEncoding("utf8"); let data = "";
    process.stdin.on("data", chunk => { data += chunk; }); process.stdin.on("end", () => {
      const page = JSON.parse(data).pages[0]; process.stdout.write(page.entries.map(entry => JSON.parse(entry.message).id).join(",") + "\\n");
    }); setInterval(() => {}, 1000);`], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = once(child, "exit");
  try {
    const printed = once(child.stdout, "data", { signal: AbortSignal.timeout(5000) });
    child.stdin.end(packet);
    const [contents] = await printed;
    child.kill("SIGKILL");
    const [, signal] = await exited;
    const recovered = await join(first, "crash");
    const replay = await begin(first, [recovered]).reply();
    const replayed = replay.pages[0]?.entries.map(entry => JSON.parse(entry.message).id).join();
    check("hard receiver death before ack repeats the same IDs in order without advancing its cursor",
      signal === "SIGKILL" && recovered.cursor === crashChannel.cursor && replayed === String(contents).trim() &&
      replayed === `message-${crashFirst},message-${crashSecond}`, { recovered, replayed });
    const prior = { ...recovered, cursor: crashFirst };
    const acknowledged = await begin(first, [prior]).reply();
    const again = await begin(first, [prior]).reply();
    check("repeated cursor acknowledgments retain only the unaccepted suffix", [acknowledged, again].every(reply =>
      reply.pages[0]?.entries.map(entry => entry.sequence).join() === String(crashSecond)));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }

  const empty = await join(first, "empty");
  const older = begin(first, [empty]);
  await wait(10);
  const newer = begin(first, [empty]);
  const oldReply = await older.reply();
  const firstNew = append("empty", "new wait");
  const newReply = await newer.reply();
  check("same-lifecycle replacement answers older wait empty", !oldReply.pages.length && newReply.pages[0]?.cursor === firstNew, { oldReply, newReply });

  const heldRight = await join(first, "cut-while-waiting");
  const waitingRight = begin(first, [heldRight]);
  await wait(10);
  rights.set("first.cut-while-waiting", { decision: "denied" });
  append("cut-while-waiting", "must not be sent after cut");
  const cutReply = await waitingRight.reply();
  check("a channel revoked while parked returns only the ended membership", cutReply.pages[0]?.state === "ended" &&
    cutReply.pages[0]?.entries.length === 0, cutReply);

  const left = await join(first, "left"), right = await join(first, "right");
  for (let index = 0; index < 40; index++) append(left.channel, `left-${index}`);
  const rightMessage = append(right.channel, "other ready channel");
  const fair = await begin(first, [left, right]).reply();
  const leftPage = fair.pages.find(page => page.channel === left.channel);
  const laterFair = fair.pages.some(page => page.channel === right.channel) ? fair
    : await begin(first, [{ ...left, cursor: leftPage?.cursor ?? left.cursor }, right]).reply();
  check("a backlogged channel leaves a turn for the other ready channel", (leftPage?.entries.length ?? 0) < 40 &&
    laterFair.pages.some(page => page.channel === right.channel && page.cursor === rightMessage), laterFair);

  const addFirst = begin(first, [{ ...empty, cursor: firstNew }]);
  await wait(10);
  const newlyJoined = await join(first, "new-channel");
  const addNext = begin(first, [{ ...empty, cursor: firstNew }, newlyJoined]);
  const replaced = await addFirst.reply();
  const added = append("new-channel", "newly joined on the same caller connection");
  const addedReply = await addNext.reply();
  check("joining on the same connection replaces the wait and includes the new channel", !replaced.pages.length &&
    addedReply.pages.some(page => page.channel === newlyJoined.channel && page.cursor === added), addedReply);

  const giant = await join(second, "giant");
  const huge = append("giant", "x".repeat(8192));
  const tooLarge = await begin(second, [giant]).reply();
  const later = append("giant", "after explicit skip");
  const continuePage = await begin(second, [{ ...giant, cursor: huge }]).reply();
  check("oversized entry has no content and an explicit continuation cursor", tooLarge.pages[0]?.oversized === huge &&
    !tooLarge.pages[0].entries.length && continuePage.pages[0]?.entries[0]?.sequence === later, { tooLarge, continuePage });
  rights.set("second.giant", { decision: "denied" });
  rights.set("second.unknown", { decision: "denied" });
  const hidden = await begin(second, [giant]).reply();
  const absent = await begin(second, [{ ...giant, channel: "unknown" }]).reply();
  check("a forbidden channel with an oversized entry is indistinguishable from a missing forbidden channel",
    JSON.stringify(hidden) === JSON.stringify({ pages: absent.pages.map(page => ({ ...page, channel: giant.channel })) }) &&
    hidden.pages[0]?.state === "ended" && hidden.pages[0]?.oversized === undefined && hidden.pages[0]?.entries.length === 0, { hidden, absent });

  const untouched = await join(second, "untouched"), replacement = await join(first, "replacement");
  const independentWait = begin(second, [untouched]);
  const replacedWait = begin(first, [replacement]);
  await wait(10);
  const currentWait = begin(first, [replacement]);
  assert.deepEqual(await replacedWait.reply(), { pages: [] });
  append("replacement", "replacement data");
  const untouchedMessage = append("untouched", "a different lifecycle of the same owner");
  await currentWait.reply();
  check("replacement does not interrupt another lifecycle of the same owner",
    (await independentWait.reply()).pages[0]?.cursor === untouchedMessage);

  const timed = await join(first, "time-bound");
  const waitStart = performance.now();
  const expired = await begin(first, [timed], 60_000).reply();
  const duration = performance.now() - waitStart;
  check("a sixty-second request times out empty within twenty-five seconds", !expired.pages.length && !expired.retry &&
    duration >= 20_000 && duration <= 25_000, { duration, expired });

  const cohort = Array.from({ length: 50 }, (_, index) => ({ ...first, actor: `waiter_${index}`, lifecycleUid: index.toString(36).padStart(26, "d") }));
  const waiting = [];
  for (const [index, agent] of cohort.entries()) {
    callers.set(`${agent.owner}.${agent.actor}`, agent);
    waiting.push(begin(agent, [await join(agent, `cohort.${index}`)]));
    await wait(0);
  }
  await wait(10);
  const beforeWake = historyReads;
  const targeted = append("cohort.0", "one busy channel");
  const targetedReply = await waiting[0]!.reply();
  const wakes = historyReads - beforeWake;
  check("among 50 parked lifecycles only the channel reader wakes for its new message",
    targetedReply.pages[0]?.cursor === targeted && wakes === 1, { wakes, targetedReply });

  const stopping = begin(first, [{ ...empty, cursor: firstNew }]);
  const saturating = [];
  for (let index = 50; index < 64; index++) {
    const agent = { ...first, actor: `waiter_${index}`, lifecycleUid: index.toString(36).padStart(26, "d") };
    callers.set(`${agent.owner}.${agent.actor}`, agent);
    const call = begin(agent, [await join(agent, `cohort.${index}`)]);
    // Hold rejected results as values so a slow runner sees the exact admission error.
    saturating.push(call.reply().then(reply => reply.retry === true, (error: Error) => error.message));
    await wait(0);
  }
  const over = { ...first, actor: "over", lifecycleUid: "q".repeat(26) };
  callers.set(`${over.owner}.${over.actor}`, over);
  await assert.rejects(begin(over, [await join(over, "over")]).reply(), /waiting read limit/);
  const otherOwner = { ...first, owner: `u_${"z".repeat(26)}`, lifecycleUid: "r".repeat(26) };
  callers.set(`${otherOwner.owner}.${otherOwner.actor}`, otherOwner);
  const otherWait = begin(otherOwner, [await join(otherOwner, "other-owner")]);
  const deliveryForOther = append("other-owner", "another owner is admitted");
  check("one owner's waits do not take the places of other owners", (await otherWait.reply()).pages[0]?.cursor === deliveryForOther);

  await wait(10);
  follow.stop(scope.generation);
  check("retiring the serving generation releases its parked wait", (await stopping.reply()).retry === true);
  check("generation retirement releases the rest of the parked cohort", (await Promise.all(waiting.slice(1).map(call => call.reply()))).every(reply => reply.retry));
  check("all admitted waits at the owner limit end promptly", (await Promise.all(saturating)).every(retry => retry === true));
} catch (error) {
  check("waiting-read fixture completed", false, (error as Error).stack);
} finally { finish(); }
