/**
 * The two callers that retry the holder liveness probe for a boot budget, Manager boot and a daemon
 * endpoint registration, driven over a frozen gate. The record read of the final diagnosis, which
 * runs after the budget, never answers: the refusal says the diagnosis did not finish and keeps the
 * lease as the attempts read it. A query that never left is reported as not sent.
 *
 * Broker-backed. A stand-in delivery daemon holds the lease and never answers the rail. Each caller
 * spends its real retry budget. Elapsed times are printed as observations; no cell asserts a bound
 * on them.
 * Run with: pnpm smoke:lease-diagnosis-callers
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ARTIFACTS_ENDPOINT,
  CONTROL_DELIVERY_ADMIN,
  DEV_OWNER,
  endpointRegistrationBarrier,
  epAuthBucket,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  principalKey,
  provisionEndpointGateOpen,
  recordsBucket,
  standaloneConnectOpts,
} from "@cotal-ai/core";
import { DAEMON_ENDPOINT_BOOTSTRAPS, DELIVERY_ADMIN_BOOT_WAIT_MS, registerDaemonEndpoint } from "@cotal-ai/workspace";
import { Kvm } from "@nats-io/kv";
import { connect } from "@nats-io/transport-node";
import { createSuite } from "@cotal-ai/smoke-kit";
import { Manager } from "../src/manager.js";
import { MANAGER_ENDPOINT } from "../src/manager-service-contract.js";
import { startEnabledPluginSpace } from "../../../packages/core/smoke/fixtures/enabled-plugin-space.js";
import { startLeaseRelay } from "./_lease-relay.js";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const home = mkdtempSync(join(tmpdir(), "cotal-lease-callers-"));
process.env.COTAL_HOME = join(home, "home");

const { check, finish } = createSuite();
const fixture = await startEnabledPluginSpace({ switchedOn: false });
const { auth, space } = fixture;
const servers = fixture.servers as string;
const relay = await startLeaseRelay(servers, space);
/** Past every attempt's read and short of the retry budget: only the final diagnosis reads after it. */
const DROP_AFTER_MS = DELIVERY_ADMIN_BOOT_WAIT_MS - 2_000;

/** An instance of `endpoint` whose gate a registration froze and never released. */
const frozenGate = async (endpoint: string) => {
  const instanceId = mintLifecycleUid();
  const serveIdentity = newIdentity();
  const creds = await mintCreds(auth, newIdentity(), "endpoint-serve-executor", { endpointServeExecutor: { endpoint, instanceId } });
  const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }) });
  const kvm = new Kvm(nc);
  const authKv = await kvm.open(epAuthBucket(space));
  const recordsKv = await kvm.open(recordsBucket(space));
  await provisionEndpointGateOpen(authKv, { endpoint, instanceId, principal: principalKey(DEV_OWNER, serveIdentity.id).key });
  const barrier = () => endpointRegistrationBarrier(authKv, space, { endpoint, instanceId, opId: mintLifecycleUid() });
  const open = await barrier().observe();
  if (open === null || (await barrier().freeze(open.revision)) === null) throw new Error(`the ${endpoint} gate did not freeze`);
  return { instanceId, serveIdentity, authKv, recordsKv, close: () => nc.close() };
};
type Gate = Awaited<ReturnType<typeof frozenGate>>;

/** Manager boot's repair of its own frozen gate. */
const boot = (gate: Gate) => {
  const manager = new Manager({ space, servers: relay.servers, runtime: "pty", workspaceRoot: join(home, "ws") });
  return manager["healFrozenRegistrationGate"](gate.authKv, gate.instanceId, auth, gate.recordsKv);
};
/** A daemon endpoint registration that finds the gate frozen. */
const registration = (gate: Gate) => registerDaemonEndpoint(
  { auth, servers: relay.servers, space, instanceId: gate.instanceId, serveIdentity: gate.serveIdentity, log: (line) => console.error(line) },
  DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!(),
);

/** One caller run to its refusal, with what it put on the wire. */
const refusal = async (endpoint: string, run: (gate: Gate) => Promise<unknown>) => {
  const gate = await frozenGate(endpoint);
  const from = relay.seen.length;
  const dropped = relay.dropped.length;
  const started = performance.now();
  try {
    const message = await run(gate).then(() => "no refusal", (e: Error) => e.message);
    const ended = performance.now();
    const opened = relay.seen.slice(from);
    return {
      message,
      took: Math.round(ended - started),
      sinceDrop: relay.dropped.length > dropped ? Math.round(ended - relay.dropped[dropped]!) : undefined,
      dropped: relay.dropped.length - dropped,
      requests: opened.reduce((n, c) => n + c.recordReads, 0),
      queries: opened.reduce((n, c) => n + c.railQueries, 0),
      alone: opened.filter((c) => c.name.includes("plugin-channel-state")).every((c) => c.alongside === 1),
    };
  } finally {
    await gate.close();
  }
};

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
  daemon.serveControl(CONTROL_DELIVERY_ADMIN, () => new Promise<never>(() => {}), { concurrent: () => true });

  for (const [caller, endpoint, run] of [["Manager boot", MANAGER_ENDPOINT, boot], ["daemon endpoint registration", ARTIFACTS_ENDPOINT, registration]] as const) {
    console.log(`${caller}: the final record read never answers`);
    const from = performance.now();
    relay.control.recordRead = () => (performance.now() - from > DROP_AFTER_MS ? "drop" : undefined);
    const hung = await refusal(endpoint, run);
    relay.control.recordRead = undefined;
    check(`${caller}: the refusal says the diagnosis did not finish, keeps the lease as the attempts read it, and the final read is asked once (no elapsed bound asserted)`,
      /final lease diagnosis: the diagnosis did not finish, plugin-channel-state-unavailable: .*; last read: lease\.0 is held by/.test(hung.message)
        && hung.message.includes("sent on the ctl.delivery-admin rail")
        && !hung.message.includes("lease.0 is absent") && hung.dropped === 1 && hung.requests === hung.queries + 1 && hung.alone, hung);
    console.log(`  observed, not a bound: the call took ${hung.took}ms; it returned ${hung.sinceDrop}ms after the final read was dropped; record-read-requests=${hung.requests} rail-queries=${hung.queries}`);
    console.log(`  reported: ${hung.message}`);

    console.log(`${caller}: control, the final record read is answered`);
    const answered = await refusal(endpoint, run);
    check(`${caller} control: an answered final read reports the lease it read and no unfinished diagnosis (no elapsed bound asserted)`,
      /final lease diagnosis: lease\.0 is held by/.test(answered.message) && !answered.message.includes("did not finish")
        && answered.dropped === 0 && answered.requests === answered.queries + 1 && answered.alone, answered);
    console.log(`  observed, not a bound: the call took ${answered.took}ms; record-read-requests=${answered.requests} rail-queries=${answered.queries}`);

    console.log(`${caller}: the rail query's connection never completes`);
    relay.control.hold = "manager-holder-liveness";
    const unsent = await refusal(endpoint, run);
    relay.control.hold = undefined;
    check(`${caller}: a query that never left is reported as not sent, not as ignored by the daemon`,
      unsent.message.includes("the liveness query was not sent (") && unsent.message.includes("The daemon was never asked")
        && !unsent.message.includes("sent on the ctl.delivery-admin rail") && unsent.queries === 0, unsent);
    console.log(`  observed, not a bound: the call took ${unsent.took}ms`);
  }
} finally {
  if (renew) clearInterval(renew);
  relay.close();
  await fixture.close();
  rmSync(home, { recursive: true, force: true });
}
finish();
process.exit(process.exitCode ?? 0);
