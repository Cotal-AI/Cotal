/**
 * The shared lease diagnosis mints its `observer` credential in the shape the space's plugin channel
 * record asks for, and mints none when the record cannot be read. The record is read once for each
 * diagnosis on a short-lived provisioner credential, never two at once, and an attempt the wait has
 * abandoned mints nothing more.
 *
 * Broker-backed. The probe is called with the options its callers use: one attempt, as the Manager's
 * operator repair does, and a bounded wait, as Manager boot and the daemon endpoint registration do.
 * A stand-in delivery daemon holds the lease and answers the rail. The probe reaches the broker
 * through a relay that records the credential each connection presents and whether it is still open,
 * and can delay or drop the record's leader read.
 * Run with: pnpm smoke:lease-diagnosis-mode
 */
import { createServer, connect as connectTcp, type Socket } from "node:net";
import {
  CONTROL_DELIVERY_ADMIN,
  deliveryBucket,
  legacyPluginChannelFilters,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  principalKey,
  recordsBucket,
  standaloneConnectOpts,
  DEV_OWNER,
  credsClaims,
} from "@cotal-ai/core";
import { makeManagerHolderLivenessProbe, withScopedEndpoint } from "@cotal-ai/workspace";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { createSuite } from "@cotal-ai/smoke-kit";
import { startEnabledPluginSpace } from "../../../packages/core/smoke/fixtures/enabled-plugin-space.js";

const { check, finish } = createSuite();
const fixture = await startEnabledPluginSpace({ switchedOn: false });
const { auth, servers, space } = fixture;
const principal = principalKey(DEV_OWNER, newIdentity().id).key;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Seen = { name: string; jwt: string; open: boolean };
const seen: Seen[] = [];
const sockets = new Set<Socket>();
/** `undefined` forwards the record read, a number delays it that long, `"drop"` never forwards it. */
let recordRead: number | "drop" | undefined;
const recordReadSubject = `$JS.API.STREAM.MSG.GET.KV_${recordsBucket(space)}`;
const relay = createServer((client) => {
  const upstream = connectTcp(Number(new URL(servers as string).port), "127.0.0.1");
  const row: Seen = { name: "", jwt: "", open: true };
  sockets.add(client).add(upstream);
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
  client.on("close", () => { row.open = false; upstream.destroy(); });
  upstream.on("close", () => client.destroy());
  upstream.pipe(client);
  let pending = Buffer.alloc(0);
  client.on("data", (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      const end = pending.indexOf("\r\n");
      if (end < 0) return;
      const line = pending.subarray(0, end).toString();
      const [verb, subject, ...rest] = line.split(" ");
      const publish = verb === "PUB" || verb === "HPUB";
      const length = end + 2 + (publish ? Number(rest.at(-1)) + 2 : 0);
      if (pending.length < length) return;
      const frame = pending.subarray(0, length);
      pending = pending.subarray(length);
      if (verb === "CONNECT") {
        const hello = JSON.parse(line.slice(verb.length + 1)) as { name?: string; jwt?: string };
        Object.assign(row, { name: hello.name ?? "", jwt: hello.jwt ?? "" });
        seen.push(row);
      }
      if (publish && subject === recordReadSubject && recordRead !== undefined) {
        if (recordRead !== "drop") setTimeout(() => { if (!upstream.destroyed) upstream.write(frame); }, recordRead);
        continue;
      }
      upstream.write(frame);
    }
  });
});
await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
const target = { space, servers: `nats://127.0.0.1:${(relay.address() as { port: number }).port}`, auth };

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
  await wait(settleMs);
  const opened = seen.slice(from);
  const named = (name: string) => opened.filter((c) => c.name.includes(name));
  return {
    verdict, took, opened,
    reads: named("plugin-channel-state"), observers: named("manager-lease-diagnosis"), asks: named("manager-holder-liveness"),
    closed: opened.every((c) => !c.open),
  };
};
const summary = (d: Awaited<ReturnType<typeof diagnosed>>) =>
  ({ verdict: d.verdict, took: d.took, opened: d.opened.map((c) => `${c.name}${c.open ? " (open)" : ""}`) });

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
  daemon.serveControl(CONTROL_DELIVERY_ADMIN, (req) => {
    if (answer === "silent") return new Promise<never>(() => {});
    if (answer === "refuse") return { ok: false, error: "refused by the stand-in" };
    return { ok: true, data: { principal: (req.args as { principal: string }).principal, state: "gone", sweepComplete: true } };
  }, { concurrent: () => true });

  console.log("one attempt, one read, one observer in the record's shape");
  await record(false);
  const off = await diagnosed();
  check("record off: a successful probe makes one record read, mints one legacy observer after it, and leaves neither open",
    off.verdict.state === "gone" && off.reads.length === 1 && off.observers.length === 1 && shapeOf(off.observers[0]!.jwt) === "legacy"
      && off.opened.indexOf(off.reads[0]!) < off.opened.indexOf(off.observers[0]!) && off.closed, summary(off));
  await record(true);
  const on = await diagnosed();
  check("record on: the observer takes the isolated shape",
    on.verdict.state === "gone" && on.reads.length === 1 && on.observers.length === 1 && shapeOf(on.observers[0]!.jwt) === "isolated" && on.closed, summary(on));
  const plain = credsClaims(await mintCreds(auth, newIdentity(), "provisioner")) as unknown as Claims;
  check("record on: the record is read on the provisioner rows a mint without the mode gives",
    rowsWithoutId(claimsOf(on.reads[0]!.jwt)) === rowsWithoutId(plain), { read: claimsOf(on.reads[0]!.jwt).nats, plain: plain.nats });

  answer = "refuse";
  const refused = await diagnosed();
  check("a refused query diagnoses again with its own read, and names the held lease",
    refused.verdict.state === "unestablishable" && /lease\.0 is held by/.test(refused.verdict.detail) && refused.reads.length === 2 && refused.observers.length === 2 && refused.closed, summary(refused));

  console.log("an unreadable record is not an absent lease");
  await fixture.writeAuthority("not-a-record");
  const unreadable = await diagnosed();
  check("record unreadable: the lease reads unreadable, naming the record, and no observer is minted",
    /lease\.0 is unreadable \(plugin-channel-state-unavailable: /.test(unreadable.verdict.detail) && unreadable.observers.length === 0 && unreadable.closed, summary(unreadable));
  check("record unreadable: the delivery daemon is still asked",
    unreadable.asks.length === 1 && unreadable.verdict.detail.includes("refused by the stand-in"), summary(unreadable));

  console.log("a slow or silent record read");
  await record(true);
  recordRead = "drop";
  const stalled = await diagnosed();
  check("a record read that never answers reads unreadable within its bound, mints no observer, and is closed",
    /lease\.0 is unreadable \(plugin-channel-state-unavailable: /.test(stalled.verdict.detail) && stalled.took < 30_000 && stalled.reads.length === 2 && stalled.observers.length === 0 && stalled.closed, summary(stalled));
  recordRead = 3_500;
  const abandoned = await diagnosed(1_500, 4_000);
  recordRead = undefined;
  check("an attempt the wait abandons opens no second read while it is still reading, and mints no observer and asks nothing afterwards",
    /lease\.0 is unreadable \(an abandoned attempt is still reading it\)/.test(abandoned.verdict.detail)
      && abandoned.reads.length === 1 && abandoned.observers.length === 0 && abandoned.asks.length === 0 && abandoned.closed, summary(abandoned));

  console.log("an unanswered rail and a missing lease bucket");
  answer = "silent";
  const silent = await diagnosed(3_000, 1_000);
  // A retry that starts in the wait's last moments is still reading when the wait ends.
  check("a silent rail ends at the wait, reads the held lease or says an abandoned attempt is still reading it, and leaves no connection open",
    silent.verdict.state === "unestablishable" && /lease\.0 is (held by|unreadable \(an abandoned attempt)/.test(silent.verdict.detail) && silent.closed, summary(silent));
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
  for (const socket of sockets) socket.destroy();
  await fixture.close();
}
finish();
