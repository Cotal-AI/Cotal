/**
 * The shared lease diagnosis connects its `observer` in the shape the space's plugin channel record
 * asks for, and connects none when the record cannot be read. The record is read once for each
 * diagnosis on a short-lived provisioner credential, never two at once, and an attempt the wait has
 * abandoned opens no further connection and publishes no query.
 *
 * Broker-backed. The probe is called with the options its callers use: one attempt, as the Manager's
 * operator repair does, and a bounded wait, as Manager boot and the daemon endpoint registration do.
 * A stand-in delivery daemon holds the lease and answers the rail. The probe reaches the broker
 * through the relay in `_lease-relay.ts`. Elapsed times are printed as observations; no cell asserts
 * a bound on them.
 * Run with: pnpm smoke:lease-diagnosis-mode
 */
import {
  CONTROL_DELIVERY_ADMIN,
  deliveryBucket,
  legacyPluginChannelFilters,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  principalKey,
  standaloneConnectOpts,
  DEV_OWNER,
  credsClaims,
} from "@cotal-ai/core";
import { makeManagerHolderLivenessProbe, withScopedEndpoint } from "@cotal-ai/workspace";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { createSuite } from "@cotal-ai/smoke-kit";
import { startEnabledPluginSpace } from "../../../packages/core/smoke/fixtures/enabled-plugin-space.js";
import { startLeaseRelay } from "./_lease-relay.js";

const { check, finish } = createSuite();
const fixture = await startEnabledPluginSpace({ switchedOn: false });
const { auth, servers, space } = fixture;
const principal = principalKey(DEV_OWNER, newIdentity().id).key;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const relay = await startLeaseRelay(servers as string, space);
const { seen, control } = relay;
const target = { space, servers: relay.servers, auth };

let epoch = 0;
const record = (enabled: boolean) => fixture.writeAuthority({ version: 1, enabled, epoch: ++epoch });
const reserved = legacyPluginChannelFilters(space);
type Claims = { sub: string; nats: { pub?: { deny?: string[] }; sub?: { deny?: string[] } } };
const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8")) as Claims;
const shapeOf = (jwt: string) => {
  const { nats } = claimsOf(jwt);
  const found = [nats.pub?.deny, nats.sub?.deny].reduce((n, deny) => n + reserved.filter((row) => deny?.includes(row)).length, 0);
  return found === 0 ? "legacy" : found === reserved.length * 2 ? "isolated" : "mixed";
};
const rowsWithoutId = (claims: Claims) => JSON.stringify(claims.nats).replaceAll(claims.sub, "<id>");

const probe = (waitMs?: number) => makeManagerHolderLivenessProbe({ ...target, log: () => {}, ...(waitMs === undefined ? {} : { unreachableWaitMs: waitMs }) });
/** One probe, with every connection it opened. `settleMs` lets an abandoned attempt run out first. */
const diagnosed = async (waitMs?: number, settleMs = 200) => {
  const from = seen.length;
  const started = Date.now();
  const verdict = await probe(waitMs)(principal) as { state: string; detail: string };
  const took = Date.now() - started;
  const openAtReturn = seen.slice(from).filter((c) => c.open).map((c) => c.name);
  await wait(settleMs);
  const opened = seen.slice(from);
  const named = (name: string) => opened.filter((c) => c.name.includes(name));
  return {
    verdict, took, opened, openAtReturn,
    reads: named("plugin-channel-state"), observers: named("manager-lease-diagnosis"),
    requests: opened.reduce((n, c) => n + c.recordReads, 0),
    queries: opened.reduce((n, c) => n + c.railQueries, 0),
    closed: opened.every((c) => !c.open),
  };
};
type Diagnosed = Awaited<ReturnType<typeof diagnosed>>;
const summary = (d: Diagnosed) =>
  ({ verdict: d.verdict, took: d.took, requests: d.requests, queries: d.queries, opened: d.opened.map((c) => `${c.name}${c.open ? " (open)" : ""}`) });
/** What a cell counted on the wire, with the record read's own settings. */
const counts = (label: string, d: Diagnosed) =>
  console.log(`  ${label}: connections=${d.opened.length} record-read-requests=${d.requests} observer-connections=${d.observers.length} rail-queries=${d.queries} most-read-connections-open-at-once=${Math.max(0, ...d.reads.map((c) => c.alongside))} probe-returned-after=${d.took}ms (observed, not a bound); each record read: 5000ms connect, 5000ms request`);
/** The record read's action for each read of one probe in turn: the first is answered, the rest never are. */
const answerFirstReadOnly = () => {
  let reads = 0;
  return () => (reads++ === 0 ? undefined : "drop" as const);
};
const notSent = (d: Diagnosed) =>
  d.verdict.detail.includes("the liveness query was not sent to the delivery daemon") && !d.verdict.detail.includes("is not reachable on the ctl.delivery-admin rail");

// Never runs: the smoke typecheck fails if either of these calls starts to compile.
void (() => [
  // @ts-expect-error only an observer takes the plugin channel mode
  withScopedEndpoint(target, "provisioner", "refused", async () => {}, 60, true),
  // @ts-expect-error only an observer takes the plugin channel mode
  withScopedEndpoint(target, "endpoint-evictor", "refused", async () => {}, 60, true),
]);

let renew: ReturnType<typeof setInterval> | undefined;
try {
  const holder = newIdentity();
  const daemon = fixture.endpoint({
    creds: await mintCreds(auth, holder, "delivery"), channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
    card: { id: holder.id, name: "delivery", role: "delivery", kind: "endpoint" },
  });
  await daemon.start();
  let revision = await daemon.acquireDeliveryLease(0);
  renew = setInterval(() => void daemon.renewDeliveryLease(0, revision).then((next) => { revision = next; }, () => {}), 5_000);
  let answer: "gone" | "refuse" | "silent" = "gone";
  const serve = () => daemon.serveControl(CONTROL_DELIVERY_ADMIN, (req) => {
    if (answer === "silent") return new Promise<never>(() => {});
    if (answer === "refuse") return { ok: false, error: "refused by the stand-in" };
    return { ok: true, data: { principal: (req.args as { principal: string }).principal, state: "gone", sweepComplete: true } };
  }, { concurrent: () => true });
  let rail = serve();

  console.log("one attempt, one read, one observer in the record's shape");
  await record(false);
  const off = await diagnosed();
  check("record off: a successful probe publishes one record read and one rail query, connects one legacy observer after the read, and leaves no connection open",
    off.verdict.state === "gone" && off.requests === 1 && off.queries === 1 && off.observers.length === 1 && shapeOf(off.observers[0]!.jwt) === "legacy"
      && off.opened.indexOf(off.reads[0]!) < off.opened.indexOf(off.observers[0]!) && off.closed, summary(off));
  counts("successful probe", off);
  await record(true);
  const on = await diagnosed();
  check("record on: the observer connects in the isolated shape",
    on.verdict.state === "gone" && on.requests === 1 && on.observers.length === 1 && shapeOf(on.observers[0]!.jwt) === "isolated" && on.closed, summary(on));
  const plain = credsClaims(await mintCreds(auth, newIdentity(), "provisioner")) as unknown as Claims;
  check("record on: the record is read on the provisioner rows a mint without the mode gives",
    rowsWithoutId(claimsOf(on.reads[0]!.jwt)) === rowsWithoutId(plain), { read: claimsOf(on.reads[0]!.jwt).nats, plain: plain.nats });

  const from = seen.length;
  await withScopedEndpoint(target, "provisioner", "scoped-provisioner", async () => {});
  const scoped = seen.slice(from).find((c) => c.name.includes("scoped-provisioner"));
  check("record on: a provisioner minted through the scoped endpoint carries the rows a plain mint gives",
    scoped !== undefined && rowsWithoutId(claimsOf(scoped.jwt)) === rowsWithoutId(plain), { scoped: scoped && claimsOf(scoped.jwt).nats, plain: plain.nats });

  answer = "refuse";
  const refused = await diagnosed();
  check("one attempt, as the operator reconcile passes it: a refused query makes two record reads, one before the query and one after, and names the held lease",
    refused.verdict.state === "unestablishable" && /lease\.0 is held by/.test(refused.verdict.detail) && !refused.verdict.detail.includes("did not finish")
      && refused.requests === 2 && refused.queries === 1 && refused.observers.length === 2 && refused.reads.every((c) => c.alongside === 1) && refused.closed, summary(refused));
  counts("refused query", refused);

  console.log("a final diagnosis that does not finish");
  control.recordRead = answerFirstReadOnly();
  const lost = await diagnosed();
  control.recordRead = undefined;
  check("a final record read that never answers is asked once, says the diagnosis did not finish, and keeps the lease as last read (no elapsed bound asserted)",
    /lease\.0 is held by .*, as last read; the diagnosis did not finish, plugin-channel-state-unavailable: /.test(lost.verdict.detail)
      && !lost.verdict.detail.includes("lease.0 is absent") && lost.requests === 2 && lost.observers.length === 1 && lost.closed, summary(lost));
  counts("final read hung", lost);

  console.log("an unreadable record is not an absent lease");
  await fixture.writeAuthority("not-a-record");
  const unreadable = await diagnosed();
  check("record unreadable: the lease reads unreadable, naming the record, and no observer connects",
    /lease\.0 is unreadable \(the diagnosis did not finish, plugin-channel-state-unavailable: /.test(unreadable.verdict.detail) && unreadable.observers.length === 0 && unreadable.closed, summary(unreadable));
  check("record unreadable: the delivery daemon is still asked",
    unreadable.queries === 1 && unreadable.verdict.detail.includes("refused by the stand-in"), summary(unreadable));

  console.log("a slow or silent record read");
  await record(true);
  control.recordRead = () => "drop";
  const stalled = await diagnosed();
  check("record reads that never answer read unreadable and never absent, connect no observer, and are closed (no elapsed bound asserted)",
    /lease\.0 is unreadable \(the diagnosis did not finish, plugin-channel-state-unavailable: /.test(stalled.verdict.detail) && stalled.requests === 2 && stalled.observers.length === 0 && stalled.closed, summary(stalled));
  counts("every read hung", stalled);
  const left = await diagnosed(1_500, 12_000);
  check("a hung record read the wait abandons is still open when the probe returns and closes afterwards (no elapsed bound asserted)",
    left.openAtReturn.some((name) => name.includes("plugin-channel-state")) && left.requests === 1 && left.closed, summary(left));
  counts("abandoned hung read", left);
  control.recordRead = () => 3_500;
  const abandoned = await diagnosed(1_500, 4_000);
  check("an attempt the wait abandons during the record read opens no second read, connects no observer, publishes no query, and says the diagnosis did not finish and the query was not sent",
    /lease\.0 is unreadable \(the diagnosis did not finish, /.test(abandoned.verdict.detail) && notSent(abandoned)
      && abandoned.requests === 1 && abandoned.observers.length === 0 && abandoned.queries === 0 && abandoned.closed, summary(abandoned));
  counts("abandoned during the record read", abandoned);
  answer = "gone";
  const patient = await diagnosed(12_000);
  check("control: the same slow record read inside the wait connects the observer and asks the daemon once",
    patient.verdict.state === "gone" && patient.requests === 1 && patient.observers.length === 1 && patient.queries === 1 && patient.closed, summary(patient));
  control.recordRead = undefined;

  console.log("the deadline is checked before the rail query's connection");
  control.leaseRead = 3_500;
  const lateAsk = await diagnosed(1_500, 4_000);
  check("an attempt the wait abandons during the lease read publishes no query, and the refusal says it was not sent",
    lateAsk.observers.length === 1 && lateAsk.queries === 0 && lateAsk.requests === 1 && notSent(lateAsk) && lateAsk.closed, summary(lateAsk));
  const inTime = await diagnosed(12_000);
  check("control: the same slow lease read inside the wait publishes the query once",
    inTime.verdict.state === "gone" && inTime.queries === 1 && inTime.closed, summary(inTime));
  control.leaseRead = undefined;

  console.log("a probe of several attempts");
  rail.unsubscribe();
  const retried = await diagnosed(3_000, 1_000);
  check("each attempt and the final diagnosis read in turn, never two read connections open at once, and every connection is closed",
    retried.queries >= 2 && retried.requests >= retried.queries + 1 && retried.requests <= retried.queries + 2
      && retried.reads.every((c) => c.alongside === 1) && retried.closed, summary(retried));
  counts("unanswered rail", retried);
  rail = serve();

  console.log("an unanswered rail and a missing lease bucket");
  answer = "silent";
  const silent = await diagnosed(3_000, 1_000);
  // A retry that starts in the wait's last moments is still reading when the wait ends.
  check("a silent rail reads the held lease or says the diagnosis did not finish, says the daemon did not answer a query it was sent, and leaves no connection open",
    silent.verdict.state === "unestablishable" && /lease\.0 is (held by|unreadable \(the diagnosis did not finish, )/.test(silent.verdict.detail)
      && silent.verdict.detail.includes("is not reachable on the ctl.delivery-admin rail") && silent.queries >= 1 && silent.closed, summary(silent));
  answer = "refuse";
  clearInterval(renew);
  const teardown = await connect({ servers, ...standaloneConnectOpts({
    creds: await mintCreds(auth, newIdentity(), "teardown", { lifecycleUid: mintLifecycleUid(), transferStreams: [] }), tls: false,
  }) });
  await (await jetstreamManager(teardown)).streams.delete(`KV_${deliveryBucket(space)}`);
  await teardown.close();
  const missing = await diagnosed();
  check("a missing lease bucket still reads absent", /lease\.0 is absent/.test(missing.verdict.detail) && missing.observers.length === 2 && missing.closed, summary(missing));
} finally {
  if (renew) clearInterval(renew);
  relay.close();
  await fixture.close();
}
finish();
process.exit(process.exitCode ?? 0);
