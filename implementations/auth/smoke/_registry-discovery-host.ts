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
  try {
    fixture = await openReceiptFixture(server, account);
    await checkRegistryDiscovery({ caller, connection, space, suite, fixture, openHost: (readDiscoveryDecision, onStart) => openAuthRegistry({
      server, space, dataAccount, store, signal: new AbortController().signal, log, readDiscoveryDecision,
      onCustody: () => {}, onFailure: (reason) => { throw new Error(reason); },
      implementation: { ...implementation, start: async (inputs) => { onStart(); return implementation.start(inputs); } },
    }) });
  } finally { await fixture?.close(); await authority.close(); }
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

async function checkRegistryDiscovery({ caller, connection, space, fixture, openHost, suite }: {
  caller: CotalEndpoint; connection: () => NatsConnection; space: string;
  fixture: Awaited<ReturnType<typeof openReceiptFixture>>;
  openHost: (read: NonNullable<Parameters<typeof openAuthRegistry>[0]["readDiscoveryDecision"]>, onStart: () => void) => ReturnType<typeof openAuthRegistry>;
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
  const askClosed = async () => {
    const listing = await caller.listingCaller();
    assert.ok(listing);
    const subject = epRequestSubject(space, { route: { mode: "one" }, endpoint: "registry", command: "endpoints", caller: listing, nonce: randomUUID() });
    await assert.rejects(() => connection().request(subject, new Uint8Array(), { timeout: 2000 }),
      (error) => error instanceof NoRespondersError || (error instanceof RequestError && error.isNoResponders()));
  };
  let starts = 0;
  const authBefore = await caller.describeService("auth", { refresh: true });
  const host = await openHost(async () => (await read()).state, () => { starts++; });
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

    await fixture.append(native({ ...nativeStop, revision: 2, changed: true, effectiveChangeId: "stop" }), 4);
    const closed = await host.refreshDiscovery();
    suite.check("RB21: a later Stop closes the running registry", closed.state === "off" && closed.closed);
    await askClosed();
    suite.check("RB21: the broker reports no responders for endpoints after the close", true);
    suite.check("RB14: registry reconciliation never appends receipt rows", await fixture.count() === 4);
  } finally { await host.close(); }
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
