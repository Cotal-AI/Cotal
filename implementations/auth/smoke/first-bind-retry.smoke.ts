/** Run after building: pnpm smoke:first-bind-retry:auth (needs nats-server).
 * One lost broker reply during first bind on a REAL JWT broker with the stock auth service.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { connect as tcpConnect, createServer, type Socket } from "node:net";
import { decodeJwt } from "jose";
import {
  AUTH_ENDPOINT, CotalEndpoint, DISPLAY_LABEL_COMMANDS, REGISTRY_ENDPOINT, REGISTRY_ENDPOINTS_COMMAND, TAGS_CAPABILITY,
  connectionAcceptedToken, epRequestSubject, issuedPermitsSubject, listingAcceptedToken, mintCreds, mintLifecycleUid,
  newIdentity, presenceKeySubject, readAcceptedRow, setupSpaceStreams, withIssuerSession,
} from "@cotal-ai/core";
import { createSuite, privateUserHome, withDeadline } from "@cotal-ai/smoke-kit";
import { MeshAgent } from "../../../extensions/connector-core/dist/agent.js";
import { runRegistryFixture } from "../../registry/smoke/_fixture.js";
import {
  deriveOwnerToken, grantManagedActor, loadOwnerSecret, newActorToken, observeLiveManagerIngress, startAuthService,
  type AuthServiceHandle,
} from "../src/index.js";
import { withManagedGrantTransaction } from "../src/ledger.js";
import { recordServiceCheckedEnrollment } from "../src/live-channel-admission.js";
import { startHostedAuthFixture, type HostedAuthAccount } from "./_hosted-auth-fixture.js";

const cells = [
  { id: "A", actor: "ordinary", scope: [] },
  { id: "B", actor: "tag_holder", scope: [TAGS_CAPABILITY] },
  { id: "C", actor: "mediated", scope: [] },
] as const;
type Cell = typeof cells[number];
type Target = { space: string; owner: string; actor: string; lifecycleUid: string };
type Listing = "not queried" | "unbound" | string[];
type Observation = { connected: boolean; issue?: string; listing: Listing };
const RETRY_MS = 500;
const RETRY_FAILURES = 4;
const LABEL_COMMAND = `${AUTH_ENDPOINT}.${DISPLAY_LABEL_COMMANDS.list}`;

/** Forward the real presence write but withhold its reply on the first wire only. */
async function holdFirstPresence(servers: string, subject: string) {
  const sockets = new Set<Socket>();
  const marker = `PUB ${subject} `; // matches both PUB and HPUB
  let held = false;
  const relay = createServer(client => {
    const upstream = tcpConnect(Number(new URL(servers).port), "127.0.0.1");
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => socket.destroy());
      socket.on("close", () => { sockets.delete(socket); client.destroy(); upstream.destroy(); });
    }
    upstream.pipe(client);
    let tail = "";
    client.on("data", (bytes: Buffer) => {
      if (!held) {
        const text = tail + bytes.toString("latin1");
        if (text.includes(marker)) {
          held = true;
          // Keep the socket open so JetStream, rather than a disconnect, times out the write.
          upstream.unpipe(client);
          upstream.pause();
        } else {
          tail = text.slice(1 - marker.length);
        }
      }
      upstream.write(bytes);
    });
  }).listen(0, "127.0.0.1");
  await once(relay, "listening");
  const address = relay.address();
  assert.ok(address && typeof address !== "string");
  return {
    servers: `nats://127.0.0.1:${address.port}`,
    held: () => held,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => relay.close(() => resolve()));
    },
  };
}

async function provision(a: HostedAuthAccount, servers: string, target: Target) {
  const { space } = a;
  const creds = await mintCreds(a.auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ space, servers, creds });
  const ep = new CotalEndpoint({ space, servers, creds, channels: [], consume: false, registerPresence: false,
    watchPresence: false, card: { name: "provisioner", kind: "endpoint" } });
  try {
    await ep.start();
    await ep.provisionDmInbox(target.owner, target.actor, target.lifecycleUid);
  } finally { await ep.stop(); }
}

async function exchange(service: AuthServiceHandle, target: Target, actorToken: string, scope: readonly string[]) {
  const { owner, actor, lifecycleUid } = target;
  const response = await fetch(`${service.url}/exchange`, {
    method: "POST", headers: { authorization: `Bearer ${service.cap}`, "content-type": "application/json" },
    body: JSON.stringify({ owner, actor, actorToken }), signal: AbortSignal.timeout(5_000),
  });
  const answer = await response.json() as { token?: string; error?: string };
  assert.ok(response.ok && typeof answer.token === "string", `fixture exchange for ${actor}: ${response.status} ${answer.error ?? ""}`);
  const { exp, act } = decodeJwt<{ act: { lifecycleUid: string; credentialId: string; scope?: string[] } }>(answer.token);
  assert.ok(exp && act?.credentialId && act.lifecycleUid === lifecycleUid, "the exchange must issue for the fixture lifecycle");
  assert.deepEqual(act.scope ?? [], scope, "the bearer must carry the cell's actual scope");
  return { token: answer.token, exp };
}

async function firstAdmission(a: HostedAuthAccount, servers: string, cell: Cell, target: Target, connId: string, exp: number) {
  const { space, owner, actor, lifecycleUid: uid } = target;
  const token = cell.id === "C" ? connectionAcceptedToken(connId) : listingAcceptedToken(connId, exp);
  await withIssuerSession({ space, servers, auth: a.auth, tls: false }, async session => {
    const ref = await readAcceptedRow(session.nc, space, token);
    assert.deepEqual({ owner: ref.owner, actor: ref.actor, uid: ref.uid }, { owner, actor, uid });
    const { evidence } = await session.store.observe(ref);
    const caller = { owner, actor, uid, generation: ref.generation };
    const permits = (endpoint: string, command: string) => issuedPermitsSubject(evidence.permissions.publish,
      epRequestSubject(space, { endpoint, command, caller, route: { mode: "one" }, nonce: mintLifecycleUid() }));
    assert.ok(permits(REGISTRY_ENDPOINT, REGISTRY_ENDPOINTS_COMMAND), "the first credential must hold its listing");
    if (cell.id === "B") assert.ok(permits(AUTH_ENDPOINT, DISPLAY_LABEL_COMMANDS.list), "the first credential must hold the label grant");
    if (cell.id === "C") assert.ok(permits("manager", "live-spawn"), "the first credential must hold the mediated ingress row");
  });
}

async function recover(a: HostedAuthAccount, servers: string, cell: Cell, target: Target,
  bearer: Awaited<ReturnType<typeof exchange>>, observed: Observation) {
  const { space, owner, actor, lifecycleUid } = target;
  const relay = await holdFirstPresence(servers, presenceKeySubject(space, owner, actor));
  let finish!: () => void;
  const finished = new Promise<true>(resolve => { finish = () => resolve(true); });
  const failures: string[] = [];
  let firstConnId: string | undefined;
  let agent: MeshAgent | undefined;
  let listing: Awaited<ReturnType<CotalEndpoint["listEndpoints"]>> | undefined;
  try {
    const seat = agent = new MeshAgent({
      space, servers: relay.servers, name: actor, kind: "agent", lifecycleUid, tls: false,
      subscribe: [], allowSubscribe: [], allowPublish: [], turnRelay: false,
      userAuth: { owner, actor, bearer: async () => bearer.token, sentinelCreds: a.sentinelCreds },
      ...(cell.id === "C" ? { mediatedManagerIngress: true } : {}),
    }, {}, { eventsArmed: false, writeDiagnostic: line => {
      if (!line.endsWith(`; retrying in ${RETRY_MS}ms\n`)) return;
      failures.push(line.trimEnd());
      if (failures.length === 1 + RETRY_FAILURES) finish();
    } });
    seat.on("error", () => {});
    seat.on("transport", ({ connected }: { connected: boolean }) => {
      if (connected) firstConnId ??= seat.ep["identity"].connId;
    });
    const started = seat.start(RETRY_MS).then(() => true as const);
    assert.ok(await withDeadline(Promise.race([started, finished]), 20_000, `${cell.id} connector retry window`),
      `connector did not finish its retry window: ${failures.join("; ")}`);
    assert.ok(relay.held(), "the first connection must reach the held broker write");
    assert.match(failures[0] ?? "", /presence registration failed.*tim(?:eout|ed out)/i,
      "the first startup must fail on the withheld first presence write");
    if (seat.connected) {
      listing = await seat.ep.listEndpoints({}, { deadlineMs: 5_000 });
      observed.listing = listing.unbound ? "unbound" : (listing.page?.rows ?? [])
        .flatMap(row => row.commands.map(command => `${row.endpoint}.${command.name}`));
    }
  } finally {
    observed.connected = agent?.connected === true;
    observed.issue = agent?.connectionIssue;
    try { await agent?.stop(); } finally { await relay.close(); }
  }
  assert.ok(firstConnId, "the first connection must be admitted");
  await firstAdmission(a, servers, cell, target, firstConnId, bearer.exp);
  assert.ok(observed.connected, `the connector did not bind after the fault cleared: ${observed.issue ?? "no diagnosis"}`);
  assert.equal(failures.length, 1, "the first retry must bind");
  assert.ok(listing && !listing.unbound && listing.page?.source === "recorded-ceiling", "the retry must hold its recorded endpoint listing");
  assert.ok(observed.listing.includes(`${REGISTRY_ENDPOINT}.${REGISTRY_ENDPOINTS_COMMAND}`), "the listing must include the registry command");
  if (cell.id === "B") assert.ok(observed.listing.includes(LABEL_COMMAND), "the retry must hold the label command");
}

async function exercise(a: HostedAuthAccount, servers: string, cell: Cell, observed: Observation) {
  const { space, accountPublicKey, store, stateDir } = a;
  const ownerSecret = await loadOwnerSecret(store, space);
  assert.ok(ownerSecret);
  const target = { space, owner: deriveOwnerToken(ownerSecret, "first-bind-fixture"), actor: cell.actor, lifecycleUid: mintLifecycleUid() };
  const { actorToken, tokenHash } = newActorToken();
  const row = { ...target, scope: [...cell.scope], allowSubscribe: [], allowPublish: [], tokenHash, custody: { kind: "foreground" as const } };
  // A host chooses the service-checked profile when it enrolls the agent. A sign-in never upgrades an agent enrolled without it.
  if (cell.id === "C") withManagedGrantTransaction(stateDir, tx => {
    tx.grantManaged(row, false, undefined, "service-checked");
    recordServiceCheckedEnrollment(stateDir, target);
  });
  else grantManagedActor(stateDir, row);
  await provision(a, servers, target);
  // The issuer's hosted profile selection is local to this lifecycle. No live Manager calls are made.
  const eligible = (candidate: Target) => candidate.owner === target.owner && candidate.actor === target.actor &&
    candidate.space === space && candidate.lifecycleUid === target.lifecycleUid;
  const ready = async (candidate: Target) => eligible(candidate);
  const service = await startAuthService({ space, servers, stateDir, store, storeIdentity: store.identity,
    context: { accountPublicKey, lifecycleUid: mintLifecycleUid() },
    ...(cell.id === "C" ? {
      liveChannelAdmission: { issuerTopology: "single" as const, managerIngress: true as const, mayStartMediated: ready, ready },
      liveRightsChannelPolicy: async () => ({ mediatedChannels: true, isCurrent: eligible, governs: () => false, permits: () => false }),
      liveManagerAdmissionSource: observeLiveManagerIngress(space, accountPublicKey, async () => undefined),
    } : {}),
  });
  try {
    const registry = await runRegistryFixture({ space, servers, auth: a.auth });
    try {
      const bearer = await exchange(service, target, actorToken, cell.scope);
      await recover(a, servers, cell, target, bearer, observed);
    } finally { await registry.stop(); }
  } finally { await service.close(); }
}

const suite = createSuite();
const home = privateUserHome();
const stderr = console.error;
const firstCommand = process.env.COTAL_FIRST_COMMAND_FILE;
delete process.env.COTAL_FIRST_COMMAND_FILE;
try {
  const fx = await startHostedAuthFixture("firstbind", cells.length);
  try {
    for (const [index, cell] of cells.entries()) {
      const a = fx.accounts[index]!;
      const refusals: string[] = [];
      const observed: Observation = { connected: false, listing: "not queried" };
      const denial = /^auth callout: level=\w+ outcome=denied space=(\S+) .* actor=(\S+) .* reason=(".*")$/;
      console.error = (...args: unknown[]) => {
        const match = typeof args[0] === "string" && denial.exec(args[0]);
        if (match && match[1] === a.space && match[2] === cell.actor) refusals.push(JSON.parse(match[3]!) as string);
        else stderr(...args);
      };
      let passed = false;
      let failure: unknown;
      try { await exercise(a, fx.servers, cell, observed); passed = true; }
      catch (error) { failure = error; }
      finally { console.error = stderr; }
      const ceilingRefusals = refusals.filter(reason => reason.includes("was issued for a different ceiling"));
      const label = cell.id === "B" ? `; label command=${JSON.stringify(observed.listing.includes(LABEL_COMMAND) ? LABEL_COMMAND : "none")}` : "";
      console.log(`FIRST BIND RETRY ${cell.id}: connected=${observed.connected}; listing=${JSON.stringify(observed.listing)}; ` +
        `connection issue=${JSON.stringify(observed.issue ?? "none")}; ceiling refusals=${ceilingRefusals.length}; ` +
        `auth refusals=${JSON.stringify([...new Set(refusals)])}${label}`);
      suite.check(`${cell.id} ${cell.actor}: the connector retries and holds its endpoint listing`, passed, failure);
    }
  } finally { await fx.close(); }
} finally {
  if (firstCommand !== undefined) process.env.COTAL_FIRST_COMMAND_FILE = firstCommand;
  home.restore();
}
console.log(`FIRST BIND RETRY (${suite.passed()} passed, ${suite.failed()} failed)`);
suite.finish();
