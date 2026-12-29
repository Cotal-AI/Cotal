/** The auth service's answer for one channel read of a hosted run, and the login it reads with (SPEC 14.8).
 *  Run: pnpm exec tsx implementations/auth/smoke/run-channel-reader.smoke.ts */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AckPolicy, DeliverPolicy, jetstream, jetstreamManager } from "@nats-io/jetstream";
import { encodeUser, fmtCreds } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { connect, headers, type NatsConnection } from "@nats-io/transport-node";
import {
  channelRoute, chatHistDurable, chatStream, chatSubject, createSpaceAuth, DEV_OWNER, EpEnvelopeError, hasStoredOrigin, mintCreds, mintLifecycleUid, newIdentity,
  remoteManagerServePrincipal, runChannelReaderConfig, RunReadRefused, RUN_NOT_HOSTED_DETAIL_KIND, setupSpaceStreams, standaloneConnectOpts,
  type RemoteRunReadResult, type RunAdmissionView, type RunChannelReaderPin,
} from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { bootBroker } from "../../manager/smoke/_boot-broker.js";
import { NO_AGENT_LINKS } from "../src/agent-link-reader.js";
import { grantActor, revokeActor } from "../src/index.js";
import { writeLiveRightsLedger } from "../src/live-rights-records.js";
import { ManagerAuthorityRefusal, runReadRefusal } from "../src/manager-authority-client.js";
import { captureGrantOccurrence } from "../src/managed-parent-admission.js";
import { answerRemoteRunRead, type RunReadHost } from "../src/manager-run-read.js";
import { remoteManagerCurrentRegistrationProof } from "../src/retained-manager-validation.js";
import { boundReads, runChannelReader, streamStateReader, type ReadRunChannel } from "../src/run-channel-reader.js";

const suite = createSuite(), { finish } = suite;
/** A failed cell prints places and sizes, and nothing of what a message says. */
const check = (name: string, ok: boolean, extra?: unknown): void => suite.check(name, ok, extra === undefined ? undefined
  : JSON.stringify(extra, (key, value: unknown) => value instanceof Error ? { name: value.name, message: value.message } : key === "data" ? `${String(value).length} characters` : value));
const dir = mkdtempSync(join(tmpdir(), "cotal-run-reader-"));
const space = "run-reader", secret = "seed-of-this-fixture", accountPublicKey = `A${"A".repeat(55)}`;
const owner = `u_${"a".repeat(26)}`, stranger = `u_${"b".repeat(26)}`;
const instanceId = mintLifecycleUid(), managerLifecycleUid = mintLifecycleUid();
const runId = `run-${"1".repeat(32)}`;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Outcome = RemoteRunReadResult | EpEnvelopeError;
const outcomeOf = async (answer: Promise<RemoteRunReadResult>): Promise<Outcome> => answer.catch((error: unknown) => {
  if (error instanceof EpEnvelopeError) return error;
  throw error;
});
const said = (outcome: Outcome): string => outcome instanceof Error ? outcome.code : outcome.authorized ? "yes" : "no";
/** How the hosting Manager reads a refusal: a refusal of the read itself, or no answer. */
const heard = (outcome: Outcome): "refused" | "no answer" | "answer" => {
  if (!(outcome instanceof Error)) return "answer";
  // The service sends a bare permission-denied without a code.
  const bare = outcome.code === "permission-denied" && outcome.details === undefined;
  const body = { error: outcome.message, ...(bare ? {} : { code: outcome.code, ...(outcome.details !== undefined ? { details: outcome.details } : {}) }) };
  return runReadRefusal(new ManagerAuthorityRefusal(outcome.message, 403, body)) instanceof RunReadRefused ? "refused" : "no answer";
};

/** One read of the channel "build" through the whole answer, with `readChannel` as what reads the stream. */
type Through = (readChannel: ReadRunChannel, read: Record<string, unknown>) => Promise<Outcome>;

async function answerCells(): Promise<Through> {
  const identity = () => ({ id: newIdentity().id });
  const registration = { space, actor: "cli", instanceId, managerLifecycleUid,
    identities: { supervisor: identity(), executor: identity(), serve: identity(), goalWriter: identity(), sessionLedger: identity() } };
  const gate = { state: "open" as const, principal: remoteManagerServePrincipal(owner, instanceId), processEpoch: 3, registrationRevision: 5 };
  const request = (read: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => ({
    v: 1, kind: "manager-run-read", ...registration, requestId: `run${mintLifecycleUid()}`, accountPublicKey, processEpoch: 3,
    registrationProof: remoteManagerCurrentRegistrationProof(secret, owner, registration, gate), read: { runId, channel: "build", after: 7, ...read }, ...over,
  });
  const starter = grantActor(dir, { owner, actor: "starter", scope: ["run", "spawn"], allowSubscribe: ["build", "team.>"], allowPublish: [] });
  const view = (over: Partial<RunAdmissionView> = {}, admission: Record<string, unknown> = {}) => ({
    admission: { version: 1, space, endpoint: "manager", runId, instanceId, caller: { owner, actor: starter.actor, uid: starter.lifecycleUid },
      delegation: { scope: ["run"], allowSubscribe: ["build", "team.>", "later"], allowPublish: [] }, ...admission }, ...over,
  } as unknown as RunAdmissionView);
  const page = { messages: [{ sequence: 9, subject: "s", data: "eA==" }], after: 9 };
  const host = (over: Partial<RunReadHost> = {}): RunReadHost => ({
    space, endpoint: "manager", accountPublicKey, proofSecret: secret, dir, links: NO_AGENT_LINKS, observeManagerGate: async () => gate,
    readAdmission: async (asked) => { if (asked !== runId) throw new EpEnvelopeError("permission-denied", `no admission for ${asked}`); return view(); },
    readRunState: async () => "running",
    readLifecycle: async () => ({ mapping: { lifecycleUid: starter.lifecycleUid!, state: "active" } }),
    resolvePluginChannelState: async () => ({ enabled: false }), readChannel: async () => page, bound: boundReads(), refuseIfFenced: () => {}, ...over,
  });
  const ask = (over: Partial<RunReadHost> = {}, read: Record<string, unknown> = {}, body: Record<string, unknown> = {}, from = owner) =>
    outcomeOf(answerRemoteRunRead(host(over), from, request(read, body)));
  const down = (): never => { throw new Error("the store does not answer"); };

  const yes = await ask();
  check("a running run of this Manager gets the messages and the place", !(yes instanceof Error) && yes.authorized && yes.after === 9 && yes.messages?.length === 1, yes);
  check("a channel in a family the starter holds is read", said(await ask({}, { channel: "team.build" })) === "yes");
  const outside = await ask({}, { channel: "private" });
  check("a channel outside the starter's reads is a no without messages or a place", !(outside instanceof Error) && !outside.authorized && !("messages" in outside) && !("after" in outside), outside);
  check("a channel the run was admitted for and the starter does not hold now is a no", said(await ask({}, { channel: "later" })) === "no");
  check("an admission without a recorded grant is a no", said(await ask({ readAdmission: async () => view({}, { delegation: undefined }) })) === "no");
  check("a revoked run is a no", said(await ask({ readAdmission: async () => view({ revoked: { version: 1, runId, reason: "stop", by: "operator", revokedAt: 1 } }) })) === "no");
  check("a starter that has ended is a no", said(await ask({ readLifecycle: async () => ({ mapping: { lifecycleUid: starter.lifecycleUid!, state: "retired" } }) })) === "no");
  check("a new agent under the starter's name is a no", said(await ask({ readLifecycle: async () => ({ mapping: { lifecycleUid: mintLifecycleUid(), state: "active" } }) })) === "no");

  // The right goes between the read and the answer.
  let taken = false;
  const overlap = await ask({ readChannel: async () => {
    grantActor(dir, { owner, actor: "starter", scope: ["run", "spawn"], allowSubscribe: ["team.>"], allowPublish: [], lifecycleUid: starter.lifecycleUid! });
    taken = true;
    return page;
  } });
  check("a right taken after the read and before the answer: no message and no place", taken && !(overlap instanceof Error) && !overlap.authorized && !("messages" in overlap) && !("after" in overlap), overlap);
  grantActor(dir, { owner, actor: "starter", scope: ["run", "spawn"], allowSubscribe: ["build", "team.>"], allowPublish: [], lifecycleUid: starter.lifecycleUid! });
  /** The answer while `lose` takes a right away after the read, and the one from just before it. */
  const between = async (over: Partial<RunReadHost>, lose: () => unknown): Promise<{ before: string; empty: boolean; outcome: Outcome }> => {
    const before = said(await ask(over));
    let lost = false;
    const outcome = await ask({ ...over, readChannel: async () => { await lose(); lost = true; return page; } });
    return { before, empty: lost && !(outcome instanceof Error) && !outcome.authorized && !("messages" in outcome) && !("after" in outcome), outcome };
  };
  let ending = "active", stopped: RunAdmissionView["revoked"];
  const ends = await between({ readLifecycle: async () => ({ mapping: { lifecycleUid: starter.lifecycleUid!, state: ending } }) }, () => { ending = "retired"; });
  check("a starter that ends after the read and before the answer: no message and no place", ends.before === "yes" && ends.empty, ends);
  const revoked = await between({ readAdmission: async () => view(stopped === undefined ? {} : { revoked: stopped }) }, () => { stopped = { version: 1, runId, reason: "stop", by: "operator", revokedAt: 1 }; });
  check("a run revoked after the read and before the answer: no message and no place", revoked.before === "yes" && revoked.empty, revoked);
  let reads = 0;
  const gone = await ask({ readRunState: async () => ++reads === 1 ? "running" : down() });
  check("a run record that cannot be read before the answer: no message", said(gone) === "unavailable" && heard(gone) === "no answer", gone);

  // A service that found a fault or closes gives nothing out, also when it had the messages already.
  for (const when of ["after the last message", "while the right is asked again"]) {
    let fenced = false, states = 0;
    const outcome = await ask({
      refuseIfFenced: () => { if (fenced) throw new EpEnvelopeError("unavailable", "the auth service is momentarily unavailable"); },
      readChannel: async () => { fenced = when === "after the last message"; return page; },
      readRunState: async () => { if (++states === 2) fenced = true; return "running"; },
    });
    check(`a service that closes ${when}: unavailable, no message and no place`, fenced && said(outcome) === "unavailable" && heard(outcome) === "no answer", outcome);
  }

  // What cannot be read is never a no.
  const unreadable: [string, Partial<RunReadHost>][] = [
    ["the admission", { readAdmission: async () => down() }], ["the run's record", { readRunState: async () => down() }],
    ["the starter's lifecycle", { readLifecycle: async () => down() }], ["the channel routing", { resolvePluginChannelState: async () => down() }],
    ["the channel's stream", { readChannel: async () => down() }], ["the ledger", { dir: join(dir, "starter\0") }],
  ];
  for (const [what, over] of unreadable) {
    const outcome = await ask(over);
    check(`${what} cannot be read: unavailable, and the wait goes on`, said(outcome) === "unavailable" && heard(outcome) === "no answer", outcome);
  }

  // One refusal for every run this Manager does not host.
  const elsewhere = [
    await ask({}, { runId: `run-${"2".repeat(32)}` }),
    await ask({ readAdmission: async () => view({}, { instanceId: mintLifecycleUid() }) }),
    await ask({ readAdmission: async () => view({}, { caller: { owner: stranger, actor: "starter", uid: starter.lifecycleUid } }) }),
  ];
  check("an unknown run, one of another instance and one of another owner get the same refusal", new Set(elsewhere.map((o) =>
    o instanceof Error ? JSON.stringify([o.code, o.message, o.details]) : "answer")).size === 1, elsewhere);
  check("that refusal names itself by its detail and fails the step", elsewhere.every((o) => o instanceof EpEnvelopeError
    && o.details?.length === 1 && o.details[0]!.kind === RUN_NOT_HOSTED_DETAIL_KIND && heard(o) === "refused"), elsewhere);

  // A Manager registration the host does not accept says nothing about the read.
  const registrations: [string, Partial<RunReadHost>, Record<string, unknown>][] = [
    ["a wrong proof", {}, { registrationProof: `sha256:${"0".repeat(64)}` }], ["an older process", {}, { processEpoch: 2 }],
    ["a closed gate", { observeManagerGate: async () => ({ ...gate, state: "closing" as never }) }, {}], ["no gate", { observeManagerGate: async () => null }, {}],
  ];
  for (const [what, over, body] of registrations) {
    const outcome = await ask(over, {}, body);
    check(`a refused Manager registration (${what}) has no detail and is no answer to the read`, outcome instanceof EpEnvelopeError
      && outcome.code === "permission-denied" && outcome.details === undefined && heard(outcome) === "no answer", outcome);
  }
  // A space that routes plugin channels by themselves keeps their posts in a stream of its own.
  const plugin = "ext.board.updates";
  grantActor(dir, { owner, actor: "starter", scope: ["run", "spawn"], allowSubscribe: ["build", "team.>", plugin], allowPublish: [], lifecycleUid: starter.lifecycleUid! });
  let looked = false;
  const isolated: Partial<RunReadHost> = { resolvePluginChannelState: async () => ({ enabled: true }), readChannel: async () => { looked = true; return page; },
    readAdmission: async () => view({}, { delegation: { scope: ["run"], allowSubscribe: ["build", plugin], allowPublish: [] } }) };
  const board = await ask(isolated, { channel: plugin });
  check("a plugin channel is not read for a run, and the step says why", said(board) === "failed-precondition" && heard(board) === "refused" && /plugin channel/.test((board as Error).message) && !looked, board);
  check("an ordinary channel of the same space is read", said(await ask(isolated)) === "yes" && looked);
  const ended = await ask({ readRunState: async () => "completed" });
  check("a run that is not running is refused, and the step fails", said(ended) === "failed-precondition" && heard(ended) === "refused", ended);

  for (const [what, read] of [["a wildcard channel", { channel: "team.>" }], ["a wait over ten seconds", { waitMs: 10_001 }], ["a limit over sixteen", { limit: 17 }],
    ["a negative place", { after: -1 }], ["an unknown field", { from: "x" }]] as const)
    check(`${what} is refused before anything is read`, said(await ask({ readAdmission: async () => down() }, read)) === "bad-request");

  // The starter's own starter.
  const parent = grantActor(dir, { owner, actor: "parent", scope: ["run", "spawn"], allowSubscribe: ["build"], allowPublish: [] });
  const child = grantActor(dir, { owner, actor: "child", scope: ["run"], allowSubscribe: ["build"], allowPublish: [], parent: `${owner}.parent` });
  const asChild: Partial<RunReadHost> = { readAdmission: async () => view({}, { caller: { owner, actor: "child", uid: child.lifecycleUid } }),
    readLifecycle: async () => ({ mapping: { lifecycleUid: child.lifecycleUid!, state: "active" } }) };
  const parentReads = (allowSubscribe: string[]) =>
    grantActor(dir, { owner, actor: "parent", scope: ["run", "spawn"], allowSubscribe, allowPublish: [], lifecycleUid: parent.lifecycleUid! });
  const narrows = await between(asChild, () => parentReads(["other"]));
  check("a starter whose own starter loses the channel after the read and before the answer: no message and no place", narrows.before === "yes" && narrows.empty, narrows);
  check("a starter whose own starter lost the channel may not read it", said(await ask(asChild)) === "no");
  parentReads(["build"]);
  check("and may again once its own starter holds the channel", said(await ask(asChild)) === "yes");
  // What a person takes from a running agent, with its grant left as it is.
  for (const [whose, row] of [["the starter", child], ["the starter's own starter", parent]] as const) {
    const lifecycleUid = row.lifecycleUid!;
    const restricts = await between(asChild, () => {
      const occurrence = captureGrantOccurrence(dir, { owner, actor: row.actor, uid: lifecycleUid });
      if (occurrence === undefined) throw new Error("fixture: the grant's occurrence is not recorded");
      writeLiveRightsLedger(dir, { v: 1, space, owner, actor: row.actor, lifecycleUid, baseOccurrence: occurrence.grantOccurrence, revision: 1, asks: [], receipts: [],
        grants: [{ id: "1".padStart(32, "0"), effect: "restriction", approver: owner, approverActor: "cli", approverLifecycleUid: lifecycleUid, revision: 1, grantedAt: Date.now(),
          rights: [{ kind: "channel", action: "read", channel: "build" }] }] });
    });
    check(`the channel is taken from ${whose} live, after the read and before the answer: no message and no place`, restricts.before === "yes" && restricts.empty, restricts);
    rmSync(join(dir, "live-rights"), { recursive: true });
  }
  revokeActor(dir, owner, "starter");
  check("a starter without a grant is a no", said(await ask()) === "no");

  // Bounds.
  const bound = boundReads({ run: 1, owner: 2 });
  let release = (): void => {};
  const open = new Promise<void>((resolve) => { release = resolve; });
  const first = bound(owner, "run-a", () => open), second = bound(owner, "run-b", () => open);
  const full = async (from: string, run: string) => bound(from, run, async () => "read").catch((error: unknown) => error instanceof EpEnvelopeError ? error.code : String(error));
  const [sameRun, sameOwner, otherOwner] = [await full(owner, "run-a"), await full(owner, "run-c"), await full(stranger, "run-d")];
  release();
  await Promise.all([first, second]);
  check("the reads of one run and of one owner are bounded, and another owner's go on", sameRun === "resource-exhausted" && sameOwner === "resource-exhausted" && otherOwner === "read", { sameRun, sameOwner, otherOwner });
  check("a finished read makes room", await full(owner, "run-a") === "read");
  check("a full host is no answer", heard(new EpEnvelopeError("resource-exhausted", "full")) === "no answer");
  return (readChannel, read) => ask({ ...asChild, readChannel }, read);
}

async function brokerCells(through: Through): Promise<void> {
  const auth = await createSpaceAuth(space);
  const broker = await bootBroker(auth);
  const { servers } = broker;
  const connections: NatsConnection[] = [];
  const open = async (creds: string, inboxPrefix?: string) => {
    const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), ...(inboxPrefix ? { inboxPrefix } : {}), maxReconnectAttempts: 0 });
    connections.push(nc);
    return nc;
  };
  try {
    await setupSpaceStreams({ servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    const posterId = newIdentity();
    const poster = await open(await mintCreds(auth, posterId, "agent", { lifecycleUid: mintLifecycleUid(), allowSubscribe: [], allowPublish: ["build", "private"] }));
    const post = async (channel: string, body: string | Uint8Array, stored = false): Promise<number> => {
      const h = headers();
      if (stored) h.set("Nats-Sequence", "1");
      return (await jetstream(poster).publish(chatSubject(space, "local", posterId.id, channel), body, stored ? { headers: h } : undefined)).seq;
    };
    // A login of this suite alone that may do everything in the space's account.
    const inspectorId = newIdentity(), bytes = (seed: string) => fromSeed(new TextEncoder().encode(seed));
    const inspectorJwt = await encodeUser("reader-inspector", fromPublic(inspectorId.id), fromPublic(auth.account.pub), { pub: { allow: [">"] }, sub: { allow: [">"] } }, { signer: bytes(auth.account.signingSeed) });
    const jsm = await jetstreamManager(await open(new TextDecoder().decode(fmtCreds(inspectorJwt, bytes(inspectorId.seed)))));
    const logins: string[] = [];
    const read = runChannelReader({ server: servers, space, issuerAuth: () => auth, readStream: streamStateReader(jsm), onConnection: (_nc, name) => { logins.push(name); } });
    const build = channelRoute(space, "*", "*", "build", "legacy");
    const text = (page: { messages: { data: string }[] }) => page.messages.map(({ data }) => Buffer.from(data, "base64").toString());

    const empty = await read(build, { waitMs: 10_000, limit: 16 });
    check("a read without a place, on an empty channel, comes at once with place 0", empty.after === 0 && empty.messages.length === 0, empty);
    const [one, other, two] = [await post("build", "one"), await post("private", "not for this channel"), await post("build", "two")];
    const began = performance.now();
    const place = await read(build, { waitMs: 10_000, limit: 16 });
    check("a read without a place brings no messages, only the last sequence of the stream", place.after === two && place.messages.length === 0 && performance.now() - began < 5_000, place);
    const all = await read(build, { after: 0, waitMs: 0, limit: 16 });
    check("a read behind a place brings the channel's messages in order and nothing of another channel", JSON.stringify(text(all)) === '["one","two"]'
      && all.messages[0]!.sequence === one && all.after === two && all.messages[0]!.subject === chatSubject(space, "local", posterId.id, "build"), all);
    check("the same read brings the same messages again", JSON.stringify(await read(build, { after: 0, waitMs: 0, limit: 16 })) === JSON.stringify(all));
    const matched = await read(build, { after: two - 1, waitMs: 0, limit: 1 });
    check("one recorded message is read again by its place", matched.messages.length === 1 && matched.messages[0]!.sequence === two, matched);
    const none = await read(build, { after: two, waitMs: 0, limit: 16 });
    check("nothing behind the place: an answer at once, and the place stays usable", none.messages.length === 0 && none.after >= two, none);
    const latePost = wait(700).then(() => post("build", "late"));
    const lateBegan = performance.now();
    const late = await read(build, { after: two, waitMs: 10_000, limit: 16 });
    check("a held read answers with the message as soon as it is there", JSON.stringify(text(late)) === '["late"]' && performance.now() - lateBegan < 5_000, { late, took: performance.now() - lateBegan });
    await latePost;
    const heldBegan = performance.now();
    const quiet = await read(build, { after: late.after, waitMs: 1_500, limit: 16 });
    const took = performance.now() - heldBegan;
    check("a held read without a message answers after its time", quiet.messages.length === 0 && took > 1_300 && took < 6_000, { quiet, took });
    // The other channel's traffic moves the place on, and the next message behind it still comes.
    let elsewhere = 0;
    for (let i = 0; i < 5; i++) elsewhere = await post("private", "elsewhere");
    const moved = await read(build, { after: late.after, waitMs: 1_000, limit: 16 });
    const next = await post("build", "next");
    const behind = await read(build, { after: moved.after, waitMs: 0, limit: 16 });
    check("no message is lost behind a place that other channels moved on", moved.messages.length === 0 && moved.after === elsewhere && JSON.stringify(text(behind)) === '["next"]', { moved, behind, other });
    const stored = await post("build", "copied from elsewhere", true);
    const plain = await post("build", "plain");
    const left = await read(build, { after: next, waitMs: 0, limit: 16 });
    check("a message with stored-message headers is left out", JSON.stringify(text(left)) === '["plain"]' && left.after === plain && stored < plain, left);
    for (let i = 0; i < 20; i++) await post("build", `n${i}`);
    const page = await read(build, { after: plain, waitMs: 0, limit: 16 });
    const rest = await read(build, { after: page.after, waitMs: 0, limit: 16 });
    check("sixteen messages at most, and the next read goes on behind them", page.messages.length === 16 && rest.messages.length === 4 && text(rest)[3] === "n19", { page: page.messages.length, rest: rest.messages.length });
    // The starter reads the channel's history itself, with its own login. The run gets just that.
    const memberId = newIdentity(), memberUid = mintLifecycleUid();
    const member = await open(await mintCreds(auth, memberId, "agent", { lifecycleUid: memberUid, allowSubscribe: ["build"], allowPublish: [] }), `_INBOX_${memberId.id}`);
    const memberJsm = await jetstreamManager(member, { checkAPI: false }), history = chatHistDurable(DEV_OWNER, memberId.id, memberUid);
    const ownRead = async (after: number, subject = build.subject): Promise<string[]> => {
      const { num_pending } = await memberJsm.consumers.add(build.stream, { name: history, filter_subject: subject, ack_policy: AckPolicy.None, mem_storage: true,
        inactive_threshold: 30_000_000_000, deliver_policy: DeliverPolicy.StartSequence, opt_start_seq: after + 1 });
      const found: string[] = [];
      if (num_pending > 0) for await (const m of await (await jetstream(member).consumers.get(build.stream, history)).fetch({ max_messages: num_pending, expires: 5_000 }))
        if (!hasStoredOrigin(m.headers)) found.push(`${m.seq} ${m.subject} ${m.string()}`);
      await memberJsm.consumers.delete(build.stream, history);
      return found;
    };
    const runRead = async (after: number): Promise<string[]> => {
      const found: string[] = [];
      for (let from = -1; from !== after;) {
        from = after;
        const page = await read(build, { after, waitMs: 0, limit: 16 });
        found.push(...page.messages.map(({ sequence, subject, data }) => `${sequence} ${subject} ${Buffer.from(data, "base64").toString()}`));
        after = page.after;
      }
      return found;
    };
    for (const [what, after, count] of [["from the beginning", 0, 25], ["behind an old place", two, 23], ["behind a place past the end", rest.after + 500, 0]] as const) {
      const [own, run] = [await ownRead(after), await runRead(after)];
      check(`a read ${what} gives what the starter's own history read gives`, own.length === count && JSON.stringify(run) === JSON.stringify(own), { own, run });
    }
    check("the starter's own login cannot read the other channel's history either", await ownRead(0, channelRoute(space, "*", "*", "private", "legacy").subject).then(() => false, () => true));
    // The stream's state cannot be read. Without it the host cannot tell whether a message is missing.
    const lastSeen = rest.after;
    await post("private", "between");
    const unseen = await post("build", "still to come");
    const closed = await open(await mintCreds(auth, newIdentity(), "provisioner"));
    const closedState = streamStateReader(await jetstreamManager(closed, { checkAPI: false }));
    await closed.close();
    const state = streamStateReader(jsm);
    for (const [when, nth] of [["before the first message", 1], ["after the last message", 2], ["because its login is gone", 1]] as const) {
      let asked = 0;
      const blind = runChannelReader({ server: servers, space, issuerAuth: () => auth, readStream: async (...at) => {
        if (++asked < nth) return state(...at);
        return when === "because its login is gone" ? closedState(...at) : Promise.reject(new Error("the broker does not answer"));
      } });
      const outcome = await through(blind, { after: lastSeen });
      check(`the stream's state cannot be read ${when}: unavailable, without a message or a place`, asked === nth && said(outcome) === "unavailable" && heard(outcome) === "no answer"
        && !/still to come/.test(JSON.stringify(outcome)), { asked, outcome });
    }
    const after = await through(read, { after: lastSeen });
    check("the next read at the same place brings the message", !(after instanceof Error) && after.authorized && after.messages?.length === 1 && after.messages[0]!.sequence === unseen && after.after === unseen, after);
    const big = new Uint8Array(700 * 1024).fill(97), whole = new Uint8Array(1020 * 1024).fill(98);
    await post("build", big); await post("build", big); await post("build", whole); await post("build", "small");
    const sizes: number[][] = [];
    for (let after = unseen, i = 0; i < 4; i++) {
      const next = await read(build, { after, waitMs: 0, limit: 16 });
      sizes.push(next.messages.map(({ data }) => Buffer.from(data, "base64").length));
      after = next.after;
    }
    check("one answer holds at most one MiB, its first message is whole, and none is left out", JSON.stringify(sizes) === JSON.stringify([[big.length], [big.length], [whole.length, 5], []])
      || JSON.stringify(sizes) === JSON.stringify([[big.length], [big.length], [whole.length], [5]]), sizes);
    check("every read had a login of its own", logins.length > 10 && new Set(logins).size === 1, logins.length);

    // What the login may do, beside the same questions of a login that may do more.
    const consumers = async () => (await jsm.consumers.list(chatStream(space)).next()).filter(({ name }) => name.startsWith("wfr_")).length;
    check("no reader is left on the stream", await consumers() === 0);
    const pin: RunChannelReaderPin = { stream: build.stream, subject: build.subject, consumer: `wfr_${"c".repeat(32)}` };
    const readerId = newIdentity();
    const reader = await open(await mintCreds(auth, readerId, "run-channel-reader", { runChannelReader: pin, expiresInSeconds: 60 }), `_INBOX_${readerId.id}`);
    const readerJsm = await jetstreamManager(reader, { checkAPI: false });
    const refused = async (what: () => Promise<unknown>): Promise<boolean> => what().then(() => false, (error: unknown) => /permission/i.test(String((error as Error).message)) || (error as { name?: string }).name === "PermissionViolationError" || /timeout/i.test(String((error as Error).name + (error as Error).message)));
    const other2 = channelRoute(space, "*", "*", "private", "legacy");
    check("the login may not read another channel", await refused(() => readerJsm.consumers.add(pin.stream, runChannelReaderConfig({ ...pin, subject: other2.subject }, 0))));
    check("the login may not name another consumer", await refused(() => readerJsm.consumers.add(pin.stream, runChannelReaderConfig({ ...pin, consumer: `wfr_${"d".repeat(32)}` }, 0))));
    check("the login may not read the stream itself", await refused(() => readerJsm.streams.getMessage(pin.stream, { seq: 1 })));
    check("the login may not post", await refused(async () => { await jetstream(reader).publish(chatSubject(space, "local", posterId.id, "build"), "x", { timeout: 1_500 }); }));
    check("the login reads its own channel", (await readerJsm.consumers.add(pin.stream, runChannelReaderConfig(pin, 0))).num_pending > 0);
    const kept = (await jsm.consumers.info(pin.stream, pin.consumer)).config;
    check("a reader that is left goes after a minute without use, and holds nothing back", kept.inactive_threshold === 60_000_000_000 && kept.ack_policy === "none" && kept.filter_subject === build.subject, kept);

    // Messages that are gone before the run read them.
    const told = (page: { gap?: true }) => page.gap === true;
    check("no read so far said that a message is missing", ![empty, place, all, matched, none, late, quiet, moved, behind, left, page, rest].some(told));
    const chat = chatStream(space);
    const limits = async (config: Record<string, unknown>) => { await jsm.streams.update(chat, { ...(await jsm.streams.info(chat)).config, ...config }); };
    const standing = await consumers();
    const start = await post("private", "the place");
    const beyond = await read(build, { after: start + 50, waitMs: 0, limit: 16 });
    check("a place the stream has not reached is reported, and brings nothing", told(beyond) && beyond.messages.length === 0 && beyond.after === start, beyond);
    await limits({ max_msgs_per_subject: 5 });
    const otherId = newIdentity();
    const second = await open(await mintCreds(auth, otherId, "agent", { lifecycleUid: mintLifecycleUid(), allowSubscribe: [], allowPublish: ["build"] }));
    const postOther = async (body: string) => (await jetstream(second).publish(chatSubject(space, "local", otherId.id, "build"), body)).seq;
    // The first sender holds five from before the place. A few new ones of both push out only what lies before it.
    let end = 0;
    for (let i = 0; i < 4; i++) { await post("private", "between"); end = await post("build", `a${i}`); await postOther(`b${i}`); }
    const full = await read(build, { after: start, waitMs: 0, limit: 16 });
    check("a sender at the limit whose older messages were dropped is no loss to the read", !told(full) && full.messages.length === 8, { gap: full.gap, n: full.messages.length });
    for (let i = 4; i < 7; i++) end = await post("build", `a${i}`);
    const lost = await read(build, { after: start, waitMs: 0, limit: 16 });
    check("more messages of one sender than the limit keeps are reported", told(lost) && lost.messages.length === 9, { gap: lost.gap, n: lost.messages.length });
    const single = await read(build, { after: end - 1, waitMs: 0, limit: 1 });
    check("a read that passes nothing says nothing of the kind", !told(single) && single.messages.length === 1 && single.after === end, single);
    const none2 = await read(build, { after: (await postOther("b4")), waitMs: 0, limit: 16 });
    check("a quiet channel stays quiet at the limit", !told(none2) && none2.messages.length === 0, none2);
    check("the search for that sender leaves no reader behind", await consumers() === standing);
    // What goes away, or comes, while a read is under way: between its first look at the stream and its consumer.
    const during = (then: () => Promise<unknown>) => {
      let first = true;
      const state = streamStateReader(jsm);
      return runChannelReader({ server: servers, space, issuerAuth: () => auth, readStream: async (...at) => {
        const seen = await state(...at);
        if (first) { first = false; await then(); }
        return seen;
      } });
    };
    const here = await post("private", "the next place");
    const dropped = await during(async () => { await post("private", "between"); for (let i = 0; i < 7; i++) await post("build", `c${i}`); })(build, { after: here, waitMs: 5_000, limit: 16 });
    check("messages dropped after the read began are reported", told(dropped) && JSON.stringify(text(dropped)) === '["c2","c3","c4","c5","c6"]', dropped);
    const end2 = (await jsm.streams.info(chat)).state.last_seq;
    const outgrown = await during(async () => { for (let i = 0; i < 4; i++) await post("build", `d${i}`); })(build, { after: end2 + 2, waitMs: 5_000, limit: 16 });
    check("a place the stream only reaches while the read is under way is reported too", told(outgrown) && outgrown.messages.length === 0, outgrown);
    // One message of each sender is all the stream keeps now, and twelve come at once while a read is held open.
    await limits({ max_msgs_per_subject: 1 });
    const silent: unknown[] = [];
    for (let i = 0; i < 8; i++) {
      const from = (await jsm.streams.info(chat)).state.last_seq;
      const burst = wait(300).then(() => Promise.all(Array.from({ length: 12 }, (_, n) => post("build", `e${n}`))));
      const page = await read(build, { after: from, waitMs: 3_000, limit: 16 });
      await burst;
      if (!told(page) && page.after - from !== page.messages.length) silent.push({ from, page });
    }
    check("a read never passes a message of a burst in silence", silent.length === 0, silent);
    await limits({ max_msgs_per_subject: 1000 });
    const clearing = await post("private", "before the clearing");
    const wiped = await during(async () => { await post("build", "never read"); await jsm.streams.purge(chat); await post("private", "after it"); })(build, { after: clearing, waitMs: 0, limit: 16 });
    const next3 = await read(build, { after: wiped.after, waitMs: 0, limit: 16 });
    check("a history that is cleared while a read is under way is reported by that read or the next", told(wiped) || told(next3), { wiped, next3 });
    // By age: the oldest message that is left lies further on than the place.
    await limits({ max_msgs_per_subject: 1000, duplicate_window: 1_000_000_000, max_age: 2_000_000_000 });
    const old = await post("private", "old");
    await wait(3_500);
    const newest = await post("private", "new");
    const aged = await read(build, { after: old - 1, waitMs: 0, limit: 16 });
    check("messages past the limit's age are reported", told(aged) && aged.messages.length === 0, aged);
    const upToDate = await read(build, { after: newest, waitMs: 0, limit: 16 });
    check("a place at the end is no loss, whatever has gone before it", !told(upToDate), upToDate);
    const again = await read(build, { waitMs: 0, limit: 16 });
    check("a request for a place never says so", !told(again) && again.after === newest, again);
    // History that an operator clears.
    await limits({ max_age: 0 });
    const before = await post("build", "cleared before it was read");
    await jsm.streams.purge(chat);
    await post("private", "after the clearing");
    const cleared = await read(build, { after: before - 1, waitMs: 0, limit: 16 });
    const clearedAfter = await read(build, { after: before, waitMs: 0, limit: 16 });
    check("a cleared history is reported to a read from before it, and not to one that had come that far", told(cleared) && !told(clearedAfter), { cleared, clearedAfter });
  } finally {
    for (const nc of connections) await nc.close();
    await broker.stop();
  }
}

try {
  await brokerCells(await answerCells());
} finally { rmSync(dir, { recursive: true, force: true }); }
finish();
