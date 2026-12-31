import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { CotalEndpoint, EpEnvelopeError, LIVE_CHANNEL_ENDPOINT, mintConnectionEvictorCreds, mintCreds, mintLifecycleUid,
  mintMembershipObserverCreds, newIdentity, provisionAgentDurables, seedChannelRegistry, setupSpaceStreams,
  type LiveChannelJoin, type LiveFollowPosition, type LiveFollowReply, type LiveRightsTarget, type ReadRules, type ReadRulesPosition } from "@cotal-ai/core";
import { bootstrapDaemonEndpoint, connectionEvictorCredsKey, deliveryCredsKey, liveChannelBootstrap, membershipObserverCredsKey,
  membershipRwCredsKey } from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { startDeliveryService } from "../../delivery/src/index.js";
import { grantActor, liveChannelAuthority, newActorToken, startAuthService } from "../src/index.js";
import { withManagedGrantTransaction } from "../src/ledger.js";
import { recordServiceCheckedEnrollment } from "../src/live-channel-admission.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const { check, finish } = createSuite();
const alpha = "follow.alpha", beta = "follow.beta", shared = "follow.shared";
const owner = `u_${"a".repeat(26)}`;

async function observeUntil(condition: () => boolean, ms: number): Promise<boolean> {
  const deadline = performance.now() + ms;
  while (!condition() && performance.now() < deadline) await pause(20);
  return condition();
}

function observe(endpoint: CotalEndpoint, dropReset?: () => Promise<void>) {
  const ids: string[] = [], warnings: string[] = [], commands: string[] = [], refusals: string[] = [];
  let waits = 0;
  endpoint.on("message", (message, delivery) => { ids.push(message.id); delivery.ack(); });
  endpoint.on("warning", error => { warnings.push(String(error)); });
  const invoke = endpoint.invokeService;
  endpoint.invokeService = async function (name, command, args, options) {
    if (name !== LIVE_CHANNEL_ENDPOINT) return invoke.call(this, name, command, args, options);
    if (command === "list" || command === "follow") commands.push(command);
    if (command === "follow") waits++;
    try {
      const answer = await invoke.call(this, name, command, args, options);
      if (command === "list" && !answer.reply.ok) refusals.push(`list:${answer.reply.error?.code ?? "missing error code"}`);
      if (command !== "follow") return answer;
      if (!answer.reply.ok) refusals.push(answer.reply.error?.code ?? "missing error code");
      else if (dropReset && (answer.reply.data as LiveFollowReply).pages.some(page => page.state === "reset")) {
        await dropReset();
        throw new EpEnvelopeError("deadline-exceeded", "fixture dropped a delivered reset reply");
      }
      return answer;
    } catch (error) {
      if ((command === "follow" || command === "list") && !options?.signal?.aborted)
        refusals.push(`${command === "list" ? "list:" : ""}${error instanceof EpEnvelopeError ? error.code : String(error)}`);
      throw error;
    } finally { if (command === "follow") waits--; }
  };
  return { ids, warnings, commands, refusals, parked: () => waits === 1 };
}

async function checkLostReset(endpoint: CotalEndpoint, writer: CotalEndpoint, cutAndRestore: () => Promise<void>): Promise<void> {
  let dropped = false;
  const original = endpoint.nativeConnections()[0];
  const traffic = observe(endpoint, async () => {
    dropped = true;
    await endpoint.joinChannel(beta);
  });
  await endpoint.joinChannel(alpha);
  assert.ok(await observeUntil(traffic.parked, 3_000), "the original wait did not start");
  await cutAndRestore();
  const gap = await writer.multicastWithAck("forces the real reset", { channel: alpha });
  assert.ok(await observeUntil(() => dropped && endpoint.joinedChannels().includes(beta), 5_000), "the service did not issue a reset for the old generation");
  const left = await writer.multicastWithAck("after the dropped reset", { channel: alpha });
  const right = await writer.multicastWithAck("joined while the answer was dropped", { channel: beta });
  const recovered = await observeUntil(() => traffic.ids.includes(left.msg.id) && traffic.ids.includes(right.msg.id), 6_000);
  await pause(900);
  const warnings = traffic.warnings.filter(warning => /intervening messages may have been missed|cursor was not issued/.test(warning));
  const current = endpoint.nativeConnections()[0];
  check("a lost reset rejoins both channels on the same connection, reports the gap once and resumes both",
    recovered && !traffic.ids.includes(gap.msg.id) && warnings.length === 1 && /intervening messages/.test(warnings[0]!) &&
    original?.cid === current?.cid && original?.serverId === current?.serverId, { recovered, warnings, refusals: traffic.refusals });
}

async function checkLostResetAtCapacity(endpoint: CotalEndpoint, writer: CotalEndpoint,
  fillers: { endpoint: CotalEndpoint; membership: LiveChannelJoin }[], cutAndRestore: () => Promise<void>): Promise<void> {
  const parked = new AbortController();
  const waits: Promise<void>[] = [];
  const fillerFailures: string[] = [];
  const original = endpoint.nativeConnections()[0];
  const traffic = observe(endpoint, async () => {
    for (const { endpoint: filler, membership } of fillers) {
      waits.push(filler.invokeService(LIVE_CHANNEL_ENDPOINT, "follow", { memberships: [{ channel: shared, ...membership }] },
        { signal: parked.signal, deadlineMs: 30_000 }).then(({ reply }) => {
        if (!reply.ok) fillerFailures.push(reply.error?.code ?? "missing error code");
      }, error => { if (!parked.signal.aborted) fillerFailures.push(String(error)); }));
    }
    await pause(1_750);
  });
  try {
    await endpoint.joinChannel(alpha);
    assert.ok(await observeUntil(traffic.parked, 3_000));
    await cutAndRestore();
    const gap = await writer.multicastWithAck("forces a reset before all follow places are taken", { channel: alpha });
    const reachedList = await observeUntil(() => traffic.refusals.includes("resource-exhausted") &&
      traffic.refusals.includes("list:failed-precondition"), 12_000);
    const next = await writer.multicastWithAck("delivered through list after rejoining", { channel: alpha });
    const recovered = reachedList && await observeUntil(() => traffic.ids.includes(next.msg.id), 7_000);
    const warnings = traffic.warnings.filter(warning => /intervening messages may have been missed/.test(warning));
    const current = endpoint.nativeConnections()[0];
    check("a lost reset recovers through the real broker when all follow places are taken",
      recovered && !fillerFailures.length && endpoint.joinedChannels().includes(alpha) && !traffic.ids.includes(gap.msg.id) && warnings.length === 1 &&
      original?.cid === current?.cid && original?.serverId === current?.serverId,
      { reachedList, recovered, joined: endpoint.joinedChannels(), warnings, refusals: traffic.refusals, waits: waits.length, fillerFailures });
  } finally { parked.abort(); await Promise.all(waits); }
}

async function checkCompetingClients(left: CotalEndpoint, right: CotalEndpoint, writer: CotalEndpoint): Promise<void> {
  const a = observe(left), b = observe(right);
  await left.joinChannel(shared);
  assert.ok(await observeUntil(a.parked, 3_000));
  await right.joinChannel(shared);
  assert.ok(await observeUntil(b.parked, 3_000));
  await pause(5_000);
  const commands = [...a.commands, ...b.commands];
  const message = await writer.multicastWithAck("both clients still receive", { channel: shared });
  const received = await observeUntil(() => a.ids.includes(message.msg.id) && b.ids.includes(message.msg.id), 8_000);
  check("two clients of one lifecycle pace replacements for five seconds and both receive the retained message",
    received && commands.length <= 16 && commands.every(command => command === "follow") && !a.refusals.length && !b.refusals.length,
    { received, requests: commands.length, leftRefusals: a.refusals, rightRefusals: b.refusals });
}

async function checkWithdrawnRule(endpoint: CotalEndpoint, writer: CotalEndpoint,
  ruleReadCount: () => number, withdraw: () => void): Promise<void> {
  const { reply: joined } = await endpoint.invokeService(LIVE_CHANNEL_ENDPOINT, "join", { channel: alpha });
  assert.ok(joined.ok, JSON.stringify(joined));
  const position = { channel: alpha, ...(joined.data as LiveChannelJoin) };
  const follow = () => endpoint.invokeService(LIVE_CHANNEL_ENDPOINT, "follow", { memberships: [position] }, { deadlineMs: 8_000 });
  const previous = ruleReadCount();
  const pending = follow();
  const parked = await observeUntil(() => ruleReadCount() > previous, 3_000);
  withdraw();
  await writer.multicastWithAck("written after the trusted reader rule was withdrawn", { channel: alpha });
  const { reply: first } = await pending;
  await writer.multicastWithAck("another message after the rule was withdrawn", { channel: alpha });
  const { reply: second } = await follow();
  const { reply: listed } = await endpoint.invokeService(LIVE_CHANNEL_ENDPOINT, "list", { channel: alpha });
  const endedWithoutDelivery = (reply: typeof first) => {
    if (!reply.ok) return false;
    const [page, ...rest] = (reply.data as LiveFollowReply).pages;
    return !rest.length && page?.channel === alpha && page.state === "ended" && page.cursor === position.cursor &&
      !page.entries.length && page.oversized === undefined;
  };
  check("withdrawing the trusted reader rule during a wait silences that channel on this wait and future reads",
    parked && endedWithoutDelivery(first) && endedWithoutDelivery(second) && !listed.ok && listed.error?.code === "permission-denied",
    { parked, first, second, listed });
}

function followOnce(endpoint: CotalEndpoint, position: LiveFollowPosition) {
  let pending = true;
  const reply = endpoint.invokeService(LIVE_CHANNEL_ENDPOINT, "follow", { memberships: [position] }, { deadlineMs: 30_000 })
    .then(({ reply }) => reply, (error: unknown) => ({ ok: false as const, error: String(error) }))
    .finally(() => { pending = false; });
  return { reply, pending: () => pending };
}

async function checkConfirmationDuringWaits(
  readers: [CotalEndpoint, CotalEndpoint], withdrawn: CotalEndpoint, writer: CotalEndpoint, admin: CotalEndpoint,
  rules: { position: ReadRulesPosition; proved: number[]; withdraw(actor: string): void; reads(actor: string): number },
): Promise<void> {
  const confirm = (position: ReadRulesPosition) => admin.requestDeliveryAdmin("confirmReadRules", { position }, 15_000);
  // Verify the holder and close any predecessors before measuring a fresh position's drain.
  const warm = await confirm(rules.position);
  assert.ok(warm.ok, JSON.stringify(warm));
  assert.deepEqual(warm.data, { confirmed: rules.position });
  const positions = await Promise.all([...readers, withdrawn].map(async endpoint => {
    const { reply } = await endpoint.invokeService(LIVE_CHANNEL_ENDPOINT, "join", { channel: shared });
    assert.ok(reply.ok, JSON.stringify(reply));
    return { channel: shared, ...(reply.data as LiveChannelJoin) };
  }));
  const actors = ["confirm_left", "confirm_right"];
  const before = actors.map(rules.reads);
  const parked = readers.map((endpoint, i) => followOnce(endpoint, positions[i]!));
  assert.ok(await observeUntil(() => actors.every((actor, i) => rules.reads(actor) > before[i]!), 5_000),
    "both follows must reach the server's initial rule lookup");
  assert.ok(parked.every(wait => wait.pending()), "both waits must still be parked after that lookup");

  rules.withdraw("confirm_withdrawn");
  const fresh = rules.position;
  const started = performance.now();
  const confirmation = await confirm(fresh).catch((error: unknown) => ({ ok: false as const, error: String(error) }));
  const elapsedMs = performance.now() - started;
  const proofRead = rules.proved.filter(sequence => sequence === fresh.sequence).length === 1;

  // A refused confirmation leaves the old waits armed. Wake them so this cell can report the refusal and drain its fixture.
  if (!confirmation.ok) await writer.multicastWithAck("release waits after a refused confirmation", { channel: shared });
  const interrupted = await Promise.all(parked.map(wait => wait.reply));
  const retried = interrupted.every(reply => reply.ok && (reply.data as LiveFollowReply).retry === true && !(reply.data as LiveFollowReply).pages.length);
  let recovered = false, silenced = false;
  if (retried) {
    const following = [...readers, withdrawn].map((endpoint, i) => followOnce(endpoint, positions[i]!));
    const next = await writer.multicastWithAck("after the fresh rule position was confirmed", { channel: shared });
    const [left, right, refused] = await Promise.all(following.map(wait => wait.reply));
    recovered = [left, right].every(reply => reply?.ok && (reply.data as LiveFollowReply).pages.some(page =>
      page.channel === shared && page.state === "ready" && page.entries.some(entry => entry.sequence === next.seq)));
    const pages = refused?.ok ? (refused.data as LiveFollowReply).pages : [];
    const [page] = pages;
    silenced = pages.length === 1 && page?.channel === shared && page.state === "ended" && page.entries.length === 0 &&
      page.cursor === positions[2]!.cursor && page.oversized === undefined;
  }
  const confirmed = confirmation.ok ? (confirmation.data as { confirmed?: ReadRulesPosition })?.confirmed : undefined;
  check("a fresh trusted-reader confirmation finishes within 2s, retries parked follows and silences the withdrawn reader",
    confirmed?.incarnation === fresh.incarnation && confirmed.sequence === fresh.sequence &&
    elapsedMs <= 2_000 && proofRead && retried && recovered && silenced,
    { confirmation, elapsedMs, proofRead, interrupted, recovered, silenced });
}

async function run(): Promise<void> {
  const fixture = await startHostedAuthFixture("followbroker", 1, { fullResolver: true, serverName: "follow-broker" });
  const { servers } = fixture, { space, accountPublicKey, auth, stateDir, store, sentinelCreds } = fixture.accounts[0]!;
  let authHandle: Awaited<ReturnType<typeof startAuthService>> | undefined;
  let delivery: Awaited<ReturnType<typeof startDeliveryService>> | undefined;
  const endpoints: CotalEndpoint[] = [];
  const context = () => ({ accountPublicKey, lifecycleUid: mintLifecycleUid() });
  const hosted = { space, servers, stateDir, store, storeIdentity: store.identity };
  const composition = { injected: true as const };
  try {
    const creds = await mintCreds(auth, newIdentity(), "provisioner");
    await setupSpaceStreams({ space, servers, creds });
    await seedChannelRegistry({ space, servers, creds, file: { channels: Object.fromEntries([alpha, beta, shared].map(channel => [channel, { deliveryClass: "durable" as const }])) } });
    const authority = authHandle = await startAuthService({ ...hosted, context: context(), publicFace: { port: 0, trustedProxy: false },
      liveRightsChannelPolicy: async () => ({ mediatedChannels: true, isCurrent: () => true, governs: (person, target) => person.owner === target.owner, permits: () => true }),
      liveChannelAdmission: { issuerTopology: "single", mayStartMediated: async () => true, ready: async () => true, follow: true },
    });
    await store.put(deliveryCredsKey(space, composition), await mintCreds(auth, newIdentity(), "delivery"));
    await store.put(membershipRwCredsKey(space, composition), await mintCreds(auth, newIdentity(), "membership-rw"));
    await store.put(membershipObserverCredsKey(space, composition), await mintMembershipObserverCreds(auth, newIdentity()));
    await store.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(auth, newIdentity()));
    const open = async (options: ConstructorParameters<typeof CotalEndpoint>[0]) => {
      const endpoint = new CotalEndpoint(options);
      endpoint.on("error", error => { console.error(String(error)); });
      endpoints.push(endpoint);
      await endpoint.start();
      return endpoint;
    };
    const quiet = { space, servers, channels: [], consume: false, watchPresence: false, registerPresence: false };
    const provisioner = await open({ ...quiet, creds, card: { name: "provisioner", kind: "endpoint" } });
    const serverId = provisioner.nativeConnections()[0]!.serverId;
    const ruleReads = new Map<string, number>(), withdrawnRules = new Set<string>(), proved: number[] = [];
    const reads = (actor: string) => ruleReads.get(actor) ?? 0;
    const confirmationRules = {
      position: { incarnation: "follow-broker-rules", sequence: 1 }, proved, reads,
      withdraw(actor: string) {
        withdrawnRules.add(actor);
        this.position = { ...this.position, sequence: this.position.sequence + 1 };
      },
    };
    const readRules: ReadRules = {
      async decide({ actor }) {
        ruleReads.set(actor, reads(actor) + 1);
        return withdrawnRules.has(actor) ? "denied" : "by-list";
      },
      async readAt(position) {
        if (position.incarnation !== confirmationRules.position.incarnation || position.sequence !== confirmationRules.position.sequence) return false;
        proved.push(position.sequence);
        return true;
      },
    };
    delivery = await startDeliveryService({ ...hosted, context: context(), endpoints: [LIVE_CHANNEL_ENDPOINT],
      liveChannels: { authority: liveChannelAuthority(authority.liveRights!), expectedServerIds: [serverId], follow: true },
      readRules,
    });
    await bootstrapDaemonEndpoint({ auth, space, servers, store, log: () => {} }, liveChannelBootstrap(false, false, true));
    const allChannels = [alpha, beta, shared];
    const cli = grantActor(stateDir, { owner, actor: "cli", scope: ["spawn"], allowSubscribe: allChannels, allowPublish: [] });
    const reviewer = { kind: "person" as const, owner, actor: "cli", lifecycleUid: cli.lifecycleUid! };
    const writerPrincipal = { owner, actor: "writer" }, writerUid = mintLifecycleUid();
    await provisionAgentDurables(provisioner, { ...writerPrincipal, lifecycleUid: writerUid }, { subscribe: [], allowSubscribe: [] });
    const writer = await open({ ...quiet, lifecycleUid: writerUid, creds: await mintCreds(auth, newIdentity(), "agent", {
      principal: writerPrincipal, lifecycleUid: writerUid, allowPublish: allChannels,
    }), card: { ...writerPrincipal, name: "writer", kind: "agent" } });
    const enroll = async (actor: string, channels: string[]) => {
      const target: LiveRightsTarget = { space, owner, actor, lifecycleUid: mintLifecycleUid() };
      const { actorToken, tokenHash } = newActorToken();
      withManagedGrantTransaction(stateDir, tx => {
        tx.grantManaged({ ...target, scope: [], allowSubscribe: channels, allowPublish: [], tokenHash, custody: { kind: "foreground" } }, false, undefined, "service-checked");
        recordServiceCheckedEnrollment(stateDir, target);
      });
      await provisionAgentDurables(provisioner, target, { subscribe: [], allowSubscribe: channels });
      const response = await fetch(`${authority.url}/exchange`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${authority.cap}` },
        body: JSON.stringify({ owner, actor, actorToken }) });
      const { token, error } = await response.json() as { token?: string; error?: string };
      assert.ok(response.ok && token, `managed reader exchange failed: ${response.status} ${error}`);
      return { target, connect: () => open({ ...quiet, bearer: token, sentinelCreds, lifecycleUid: target.lifecycleUid,
        mediatedChannels: true, card: { owner, actor, name: actor, kind: "agent" } }) };
    };
    const withdrawn = await (await enroll("withdrawn_reader", [alpha])).connect();
    try { await checkWithdrawnRule(withdrawn, writer, () => reads("withdrawn_reader"), () => confirmationRules.withdraw("withdrawn_reader")); }
    finally { await withdrawn.stop(); }
    const confirmationReader = async (actor: string) => (await enroll(actor, [shared])).connect();
    const [leftWait, rightWait, withdrawnWait] = await Promise.all([
      confirmationReader("confirm_left"), confirmationReader("confirm_right"), confirmationReader("confirm_withdrawn"),
    ] as const);
    const adminId = newIdentity();
    const admin = await open({ ...quiet, creds: await mintCreds(auth, adminId, "supervisor"),
      card: { id: adminId.id, name: "follow-confirmation", kind: "endpoint" } });
    const holder = delivery;
    try {
      assert.ok(await observeUntil(() => {
        try { return holder.nativeConnections().some(({ label }) => label === "timer-writer"); }
        catch { return false; }
      }, 5_000), "the delivery holder's connection inventory did not settle");
      await checkConfirmationDuringWaits([leftWait, rightWait], withdrawnWait, writer, admin, confirmationRules);
    } finally { await Promise.all([admin.stop(), leftWait.stop(), rightWait.stop(), withdrawnWait.stop()]); }
    const cutAndRestore = async (target: LiveRightsTarget) => {
      const edit = authority.liveRights!.edit;
      const cut = await edit(target, reviewer, { kind: "restrict", rights: [{ kind: "channel", action: "read", channel: alpha }],
        operationId: randomBytes(16).toString("hex"), expectedRevision: 0 });
      assert.ok(cut.grantId);
      await edit(target, reviewer, { kind: "remove", grantId: cut.grantId, operationId: randomBytes(16).toString("hex"), expectedRevision: cut.revision });
    };
    const reset = await enroll("reset_reader", [alpha, beta]);
    const endpoint = await reset.connect();
    try { await checkLostReset(endpoint, writer, () => cutAndRestore(reset.target)); }
    finally { await endpoint.stop(); }
    const competing = await enroll("competing_reader", [shared]);
    const left = await competing.connect(), right = await competing.connect();
    try { await checkCompetingClients(left, right, writer); }
    finally { await Promise.all([left.stop(), right.stop()]); }
    const crowded = await enroll("crowded_reset_reader", [alpha]);
    const fillers: { endpoint: CotalEndpoint; membership: LiveChannelJoin }[] = [];
    for (let index = 0; index < 64; index++) {
      const filler = await (await enroll(`parked_${index}`, [shared])).connect();
      const { reply } = await filler.invokeService(LIVE_CHANNEL_ENDPOINT, "join", { channel: shared });
      assert.ok(reply.ok, JSON.stringify(reply));
      fillers.push({ endpoint: filler, membership: reply.data as LiveChannelJoin });
    }
    await checkLostResetAtCapacity(await crowded.connect(), writer, fillers, () => cutAndRestore(crowded.target));
  } finally {
    await Promise.allSettled(endpoints.map(endpoint => endpoint.stop()));
    await delivery?.close().catch(() => {});
    await authHandle?.close().catch(() => {});
    await fixture.close();
  }
}

try { await run(); }
catch (error) { check("the real waiting-read regression fixture reached its acceptance cells", false, (error as Error).stack); }
finally { finish(); }
