import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EpEnvelopeError, epRequestSubject, subjectPatternCovers, subjectsOverlap, type CotalEndpoint, type RegistryService } from "@cotal-ai/core";
import { NoRespondersError, RequestError, type NatsConnection } from "@nats-io/transport-node";
import { jetstream, jetstreamManager, StorageType } from "@nats-io/jetstream";
import type { createSuite } from "@cotal-ai/smoke-kit";
import { openAuthorityClient } from "../src/authority-client.js";
import { openAuthAuthorityPlane } from "../src/service.js";
import { openAuthRegistry } from "../src/registry-host.js";
import { discoveryReceiptKey, DISCOVERY_RECEIPT_PREFIX, readDiscoveryDecision } from "../src/discovery-decision.js";
import type { HostedAuthAccount } from "./_hosted-auth-fixture.js";
import { profileFixtures } from "./prototypes/issued-profile-census.js";
import { assertOffEnforcement, checkDiscoveryOwnerControl, discoveryControlFixture, discoveryFixtureBirth, discoveryFixtureInput } from "./_discovery-owner-control.js";

const birth = "current-birth";
const stop = {
  v: 1, revision: 0, state: "off", changed: false,
  actor: { kind: "person", id: `u_${"a".repeat(26)}` }, tenure: "tenure", requestId: "stop", at: 1,
};
const nativeStop = { ...stop, birth, effectiveChangeId: null, inputDigest: "stop-digest" };
const nativeOn = { ...nativeStop, revision: 1, state: "on", changed: true, requestId: "on", effectiveChangeId: "on", inputDigest: "on-digest" };
type FixtureReceipt = { kind: "native"; row: unknown } | { kind: "legacy"; row: unknown; provenBirth?: string };
const native = (row: unknown): FixtureReceipt => ({ kind: "native", row });
const legacy = (provenBirth?: string): FixtureReceipt => ({ kind: "legacy", row: stop, ...(provenBirth ? { provenBirth } : {}) });

const FIXTURE_RECEIPT_SUBJECT = `a3_fixture.${DISCOVERY_RECEIPT_PREFIX}`;
const FIXTURE_RECEIPT_STREAM = "A3_FIXTURE_DISCOVERY";

async function openReceiptFixture(server: string, account: HostedAuthAccount) {
  const { space, accountPublicKey: pub, auth } = account;
  const stream = FIXTURE_RECEIPT_STREAM;
  const client = await openAuthorityClient({ server, space, dataAccount: { pub, signingSeed: auth.account.signingSeed! },
    label: "a3-discovery-fixture", log: () => {}, grants: (id) => ({
      publish: ["$JS.API.INFO", `$JS.API.STREAM.CREATE.${stream}`, `$JS.API.STREAM.INFO.${stream}`, `$JS.API.STREAM.MSG.GET.${stream}`, `${FIXTURE_RECEIPT_SUBJECT}.>`],
      subscribe: [`_INBOX_${id}.>`],
    }),
  });
  try {
    const manager = await jetstreamManager(client.nc);
    await manager.streams.add({ name: stream, subjects: [`${FIXTURE_RECEIPT_SUBJECT}.*.*`], storage: StorageType.Memory });
    const js = jetstream(client.nc);
    return {
      append: (row: FixtureReceipt, operation: number) => js.publish(`a3_fixture.${discoveryReceiptKey(birth, operation)}`, JSON.stringify(row)),
      count: async () => (await manager.streams.info(stream)).state.last_seq,
      async *receipts() {
        const { state: { last_seq } } = await manager.streams.info(stream);
        for (let seq = 1; seq <= last_seq; seq++) {
          const message = await manager.streams.getMessage(stream, { seq });
          assert.equal(message?.subject, `a3_fixture.${discoveryReceiptKey(birth, seq)}`);
          yield JSON.parse(new TextDecoder().decode(message.data)) as FixtureReceipt;
        }
      },
      close: () => client.close(),
    };
  } catch (error) { await client.close(); throw error; }
}

export async function checkDiscoveryHost({ account, server, implementation, caller, connection, suite }: {
  account: HostedAuthAccount; server: string; implementation: RegistryService; caller: CotalEndpoint;
  connection: () => NatsConnection;
  suite: ReturnType<typeof createSuite>;
}): Promise<void> {
  const { space, stateDir, store, accountPublicKey, auth } = account;
  const dataAccount = { pub: accountPublicKey, signingSeed: auth.account.signingSeed! };
  const log = () => {};
  await checkReceiptPermissions(space, suite);
  const authority = await openAuthAuthorityPlane({ server, space, dir: stateDir, identityRoot: stateDir, identityStore: store, dataAccount, log });
  let fixture: Awaited<ReturnType<typeof openReceiptFixture>> | undefined;
  const overlap = observeListingDrain(implementation);
  try {
    fixture = await openReceiptFixture(server, account);
    const openHost: OpenFixtureHost = (readDiscoveryDecision, start, onFailure = reason => { throw new Error(reason); }) => openAuthRegistry({
      server, space, dataAccount, store, signal: new AbortController().signal, log, readDiscoveryDecision,
      onCustody: () => {}, onFailure, implementation: { ...implementation, start },
    });
    const askClosed = () => askClosedListing(caller, connection(), space);
    await checkRegistryDiscovery({ caller, suite, fixture, overlap, askClosed, openHost });
    await checkDiscoveryLifecycle({ caller, suite, askClosed, openHost, implementation });
    await checkDiscoveryOwnerControl();
    await checkOwnerStopOnBroker(caller, askClosed, openHost, implementation.start);
    await checkLegacyStopOnBroker(caller, askClosed, openHost, implementation.start);
    suite.check("RB14/16/17/21: owner decisions, numbered close, mixed versions and tenant isolation", true);
  } finally { await fixture?.close(); await authority.close(); }
}

type OpenFixtureHost = (
  read: NonNullable<Parameters<typeof openAuthRegistry>[0]["readDiscoveryDecision"]>,
  start: RegistryService["start"], onFailure?: (reason: string) => void,
) => ReturnType<typeof openAuthRegistry>;

async function checkOwnerStopOnBroker(caller: CotalEndpoint, askClosed: () => Promise<void>, openHost: OpenFixtureHost,
  start: RegistryService["start"]): Promise<void> {
  const fixture = discoveryControlFixture(caller.space);
  let fault = false, starts = 0;
  const source = async () => fault ? "unknown" : (await fixture.discovery()).state;
  const countStart: RegistryService["start"] = async inputs => { starts++; return start(inputs); };
  try {
    const host = await openHost(source, countStart);
    try {
      assert.equal(starts, 1);
      const listing = await caller.listEndpoints({});
      assert.ok(!listing.unbound, "the fixture caller must have a bound listing before Stop");
      assert.equal(listing.reply.reply.ok, true, "the bound listing must succeed before Stop");
      assert.ok(listing.page, "the successful listing must include a page before Stop");
      assert.equal(listing.page.source, "recorded-ceiling");
      const before = await caller.describeService("auth", { refresh: true });
      const control = fixture.open(async position => {
        const closed = await host.refreshDiscovery();
        if (closed.state !== "off") return undefined;
        await askClosed();
        const startProbe = await openHost(source, countStart);
        await startProbe.close();
        assert.equal(starts, 1);
        return { ...position, closed: true, laterStartsFenced: true };
      });
      assert.deepEqual(fixture.operations(), []);
      const stop = await control.write(fixture.caller, discoveryFixtureInput("stop"));
      assert.equal(stop.status, "accepted");
      assert.equal(Object.hasOwn(stop.receipt, "enforcement"), false);
      const target = { birth: discoveryFixtureBirth, operation: 1 };
      fault = true;
      assert.equal(await control.acknowledgeClose(target), "unconfirmed");
      fault = false;
      const pending = await control.read(fixture.caller);
      assert.equal(pending.status, "read");
      assertOffEnforcement(pending.current, "pending");
      assert.equal(await control.acknowledgeClose(target), "complete");
      const confirmed = await control.read(fixture.caller);
      assert.equal(confirmed.status, "read");
      assertOffEnforcement(confirmed.current, "in-force");
      const after = await caller.describeService("auth", { refresh: true });
      assert.equal(after.responder.instanceId, before.responder.instanceId);
      assert.deepEqual([...after.commands.keys()], [...before.commands.keys()]);
    } finally { await host.close(); }
  } finally { fixture.close(); }
}

async function checkLegacyStopOnBroker(caller: CotalEndpoint, askClosed: () => Promise<void>, openHost: OpenFixtureHost,
  start: RegistryService["start"]): Promise<void> {
  const fixture = discoveryControlFixture(caller.space);
  fixture.seedLegacy();
  let starts = 0;
  const source = async () => (await fixture.discovery()).state;
  const countStart: RegistryService["start"] = async inputs => { starts++; return start(inputs); };
  try {
    const host = await openHost(source, countStart);
    try {
      const control = fixture.open(async position => {
        const closed = await host.refreshDiscovery();
        if (closed.state !== "off") return undefined;
        await askClosed();
        assert.equal(starts, 0);
        return { ...position, closed: true, laterStartsFenced: true };
      });
      const pending = await control.read(fixture.caller);
      assert.equal(pending.status, "read");
      assertOffEnforcement(pending.current, "pending");
      assert.equal(await control.reconcileLegacyClose(discoveryFixtureBirth), "complete");
      const confirmed = await fixture.open().read(fixture.caller);
      assert.equal(confirmed.status, "read");
      assertOffEnforcement(confirmed.current, "in-force");
      assert.deepEqual(fixture.operations().map(row => row.kind), ["legacy-close", "registry-ack"]);
    } finally { await host.close(); }
  } finally { fixture.close(); }
}

async function askClosedListing(caller: CotalEndpoint, nc: NatsConnection, space: string) {
  const listing = await caller.listingCaller();
  assert.ok(listing);
  const subject = epRequestSubject(space, { route: { mode: "one" }, endpoint: "registry", command: "endpoints", caller: listing, nonce: randomUUID() });
  await assert.rejects(() => nc.request(subject, new Uint8Array(), { timeout: 2000 }),
    (error) => error instanceof NoRespondersError || (error instanceof RequestError && error.isNoResponders()));
}

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function observeListingDrain(implementation: RegistryService) {
  const entered = latch();
  const release = latch();
  const stopping = latch();
  const order: string[] = [];
  let armed = false;
  return {
    arm: () => { armed = true; }, entered: entered.promise, release: release.resolve, stopping: stopping.promise, order,
    implementation: {
      ...implementation,
      async start(inputs: Parameters<RegistryService["start"]>[0]) {
        const check = inputs.checkListingDiscovery;
        assert.ok(check);
        let checks = 0;
        const handle = await implementation.start({ ...inputs, async checkListingDiscovery() {
          if (armed && ++checks === 2) {
            // The real handler calls this after calculating the page, before it can return it.
            entered.resolve();
            await release.promise;
            try { await check(); }
            finally { order.push("listing check finished"); }
          } else await check();
        } });
        let drain: Promise<void> | undefined;
        return { ...handle, stop() {
          if (armed) stopping.resolve();
          return drain ??= handle.stop().then(() => { if (armed) order.push("handler drained"); });
        } };
      },
    },
  };
}

async function checkReceiptPermissions(space: string, suite: ReturnType<typeof createSuite>): Promise<void> {
  // The tag store has no shipping stream coordinate. Bind this census to it when it is provisioned.
  const bucket = `cotal_tags_${space}`;
  const stream = `KV_${bucket}`;
  const receipt = `$KV.${bucket}.${DISCOVERY_RECEIPT_PREFIX}.*.*`;
  const api = "$JS.API";
  const unsafe = [receipt, `${api}.STREAM.MSG.GET.${stream}`, `${api}.DIRECT.GET.${stream}`, `${api}.DIRECT.GET.${stream}.${receipt}`,
    `${api}.CONSUMER.CREATE.${stream}`, `${api}.CONSUMER.CREATE.${stream}.*`, `${api}.CONSUMER.CREATE.${stream}.*.${receipt}`,
    `${api}.CONSUMER.DURABLE.CREATE.${stream}.*`, `${api}.CONSUMER.MSG.NEXT.${stream}.*`];
  const grants = (await profileFixtures(space)).flatMap(({ profile, variant, permissions }) =>
    (["pub", "sub"] as const).flatMap(direction => {
      const { allow, deny = [] } = permissions[direction] as { allow?: string[]; deny?: string[] } ?? {};
      const prohibited = direction === "pub" ? unsafe : [receipt];
      return (allow?.length ? allow : [">"]).filter(row => prohibited.some(subject =>
        subjectsOverlap(row.split(" ")[0]!, subject) && !deny.some(rule => subjectPatternCovers(rule, subject) || subjectPatternCovers(rule, row))))
        .map(row => `${profile}/${variant} ${direction}: ${row}`);
    }));
  suite.check("minted profiles grant neither receipt access nor unscoped tag-store reads", grants.length === 0, grants.join("; "));
}

async function checkRegistryDiscovery({ caller, askClosed, fixture, openHost, overlap, suite }: {
  caller: CotalEndpoint; askClosed: () => Promise<void>;
  fixture: Awaited<ReturnType<typeof openReceiptFixture>>;
  openHost: OpenFixtureHost;
  overlap: ReturnType<typeof observeListingDrain>;
  suite: ReturnType<typeof createSuite>;
}): Promise<void> {
  let fault = false;
  const read = () => readDiscoveryDecision(async () => {
    if (fault) throw new Error("fixture receipt store unavailable");
    return { birth, receipts: fixture.receipts() };
  });
  await checkReceiptReads(suite);
  suite.check("RB14: a readable empty broker stream defaults to On without appending a decision", (await read()).state === "on" && await fixture.count() === 0);
  await fixture.append(legacy(birth), 1);
  let starts = 0;
  const start: RegistryService["start"] = async inputs => { starts++; return overlap.implementation.start(inputs); };
  const unexpected = () => Promise.resolve(undefined) as unknown as Promise<"on">;
  let startupError: unknown;
  try {
    const unexpectedHost = await openHost(unexpected, start);
    await unexpectedHost.close();
  } catch (error) { startupError = error; }
  suite.check("RB15: an unexpected discovery source value refuses startup without subscribing",
    startupError instanceof EpEnvelopeError && startupError.code === "unavailable" && starts === 0, { startupError, starts });
  starts = 0;
  const authBefore = await caller.describeService("auth", { refresh: true });
  const host = await openHost(async () => (await read()).state, start);
  try {
    suite.check("RB21: a confirmed Stop fences registry subscriptions at startup", starts === 0);
    await askClosed();
    const current = await host.refreshDiscovery();
    suite.check("RB21: only a positive Off read confirms the non-policy close", current.state === "off" && current.closed);
    const authAfter = await caller.describeService("auth", { refresh: true });
    suite.check("RB21: the Stop leaves direct describe of another endpoint unchanged",
      authBefore.responder.instanceId === authAfter.responder.instanceId && authAfter.commands.has("retire-lifecycle"));

    fault = true;
    await assert.rejects(() => host.refreshDiscovery(), (error) => error instanceof EpEnvelopeError && error.code === "unavailable");
    suite.check("RB15: an unknown read neither confirms a close nor starts a host", starts === 0);

    fault = false;
    await fixture.append(native(nativeOn), 2);
    await fixture.append(legacy(birth), 3);
    await host.refreshDiscovery();
    const opened = await caller.listEndpoints({});
    suite.check("RB21: a positive On reopens the registry on the existing caller connection", starts === 1 && !opened.unbound && opened.page?.source === "recorded-ceiling");

    fault = true;
    const failed = await caller.listEndpoints({});
    suite.check("RB15: the live listing refuses an unreadable decision with unavailable", !failed.unbound && failed.reply.reply.ok === false
      && failed.reply.reply.error.code === "unavailable" && failed.page === undefined);
    suite.check("RB15: the listing guard leaves registry describe available",
      (await caller.describeService("registry", { refresh: true })).commands.has("endpoints"));
    fault = false;
    const restored = await caller.listEndpoints({});
    suite.check("RB15: a readable On restores listing without resubscribing", starts === 1 && !restored.unbound && restored.page?.source === "recorded-ceiling");

    await checkListingDrain({ caller, fixture, host, overlap, suite });
    await askClosed();
    suite.check("RB21: the broker reports no responders for endpoints after the close", true);
    suite.check("RB14: registry reconciliation never appends receipt rows", await fixture.count() === 4);
  } finally { await host.close(); }
}

async function checkDiscoveryLifecycle({ caller, suite, askClosed, openHost, implementation }: {
  caller: CotalEndpoint; suite: ReturnType<typeof createSuite>; askClosed: () => Promise<void>;
  openHost: OpenFixtureHost; implementation: RegistryService;
}) {
  let state: "on" | "off" | "unknown" = "on";
  const read = async () => state;
  const startThen = (next: "off" | "unknown"): RegistryService["start"] => async inputs => {
    const handle = await implementation.start(inputs);
    await handle.bound();
    state = next;
    return handle;
  };
  let host: Awaited<ReturnType<OpenFixtureHost>> | undefined;
  try {
    host = await openHost(read, startThen("off"));
    suite.check("RB21: a Stop during cold startup leaves no listing subscription", await askClosed().then(() => true, () => false));
  } finally { await host?.close(); }

  state = "off";
  host = await openHost(read, startThen("unknown"));
  try {
    state = "on";
    const reopened = await host.refreshDiscovery().then(result => result.state, error => error instanceof EpEnvelopeError && error.code);
    suite.check("RB15: an unreadable decision during reopen returns unavailable and leaves no listing subscription",
      reopened === "unavailable" && await askClosed().then(() => true, () => false), reopened);
  } finally { await host.close(); }

  state = "on";
  const failed = latch();
  let reader: NatsConnection | undefined;
  let starts = 0;
  host = await openHost(read, async inputs => { reader = inputs.reader; starts++; return implementation.start(inputs); }, () => failed.resolve());
  try {
    const initial = await caller.listEndpoints({});
    assert.ok(!initial.unbound && initial.page);
    await reader!.close();
    await failed.promise;
    const refresh = () => host!.refreshDiscovery().then(result => result.state, error => error instanceof EpEnvelopeError && error.code);
    suite.check("an inner reader failure makes the outer registry handle unavailable", await refresh() === "unavailable");
    state = "off";
    const closed = await refresh();
    state = "on";
    suite.check("a failed registry handle cannot reopen after an Off then On", await refresh() === "unavailable" && closed === "unavailable" && starts === 1);
  } finally { await host.close(); }
}

async function checkListingDrain({ caller, fixture, host, overlap, suite }: {
  caller: CotalEndpoint; fixture: Awaited<ReturnType<typeof openReceiptFixture>>;
  host: Awaited<ReturnType<typeof openAuthRegistry>>; overlap: ReturnType<typeof observeListingDrain>;
  suite: ReturnType<typeof createSuite>;
}): Promise<void> {
  overlap.arm();
  const listing = caller.listEndpoints({}, { deadlineMs: 2000 }).then(result => ({ result }), error => ({ error }));
  const resultIfPremature = () => listing.then(() => { throw new Error("listing settled before reaching the controlled interleaving"); });
  try {
    await Promise.race([overlap.entered, resultIfPremature()]);
    suite.check("RB21: the in-flight listing reached the real handler's final discovery check", true);
    await fixture.append(native({ ...nativeStop, revision: 2, changed: true, effectiveChangeId: "stop" }), 4);
    const closing = host.refreshDiscovery().then(result => {
      overlap.order.push("close confirmed");
      return result;
    });
    void closing.catch(() => {});
    await Promise.race([overlap.stopping, closing.then(() => { throw new Error("close confirmed before stopping the registry"); }), resultIfPremature()]);
    suite.check("RB21: entering the registry stop does not confirm the close while a listing is held", overlap.order.length === 0);
    overlap.release();
    const closed = await closing;
    suite.check("RB21: the admitted listing finishes before a positive close confirmation", closed.state === "off" && closed.closed
      && overlap.order.join(",") === "listing check finished,handler drained,close confirmed", overlap.order);
  } finally { overlap.release(); await listing; }
}

async function checkReceiptReads(suite: ReturnType<typeof createSuite>): Promise<void> {
  const decision = (receipts: FixtureReceipt[]) => readDiscoveryDecision(async () => ({ birth, receipts }));
  suite.check("RB14: an empty, readable receipt store defaults to On", (await decision([])).state === "on");
  const old = await decision([legacy(birth)]);
  suite.check("RB14: revision-zero legacy Stop stands and its absent change ID stays absent", old.state === "off" && !("effectiveChangeId" in old));
  suite.check("RB15: an earlier birth's Stop has no effect", (await decision([native({ ...nativeStop, birth: "prior-birth" })])).state === "on");
  suite.check("RB15: unproved legacy provenance cannot be read as absent", (await decision([legacy()])).state === "unknown");
  suite.check("RB15: conflicting receipts cannot select a decision", (await decision([native(nativeStop), native({ ...nativeStop, state: "on" })])).state === "unknown");
  const partial = await readDiscoveryDecision(async () => ({ birth, receipts: (async function* () {
    yield { kind: "native" as const, row: nativeOn };
    throw new Error("incomplete scan");
  })() }));
  suite.check("RB15: a readable prefix does not prove a complete read", partial.state === "unknown");
}
