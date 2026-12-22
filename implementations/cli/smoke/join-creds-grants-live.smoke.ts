/** Credential joins diagnose missing read grants and mismatched lifecycles (#6009).
 * Runs the published command entry with credentials minted by `auth mint --provision`,
 * against a real authenticated broker and bound delivery responder. */
import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect as tcpConnect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  CotalEndpoint, DEV_OWNER, SERVICE_READY, authorizeServeGrant, channelBucket, channelRoute, chatHistDurable, chatStream, chatSubject,
  compileContract, contractArtifactCanonicalBytes, contractDigest, contractStoreContext, createSpaceAuth, credsClaims, credsFromJwt,
  legacyPluginChannelFilters, mintCreds, mintLifecycleUid, newIdentity, openRecordsBucket, pluginChannelStream,
  principalKey, publishContractArtifact, registerServiceInstance, rejectionText, seedChannelRegistry,
  serveEndpoint, setupSpaceStreams, singleDocumentClosure, standaloneConnectOpts, writeServiceStatus,
} from "@cotal-ai/core";
import { AckPolicy, DeliverPolicy, jetstream, jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { connect } from "@nats-io/transport-node";
import { encodeUser } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { agentGrants, agentSecretFilePaths, authDir, recordMesh, saveSpaceAuth } from "@cotal-ai/workspace";
import { emitSentinel, freePort, killAndAwaitExit } from "@cotal-ai/smoke-kit";
import { bootBroker } from "../../manager/smoke/_boot-broker.js";
import { startEnabledPluginSpace } from "../../../packages/core/smoke/fixtures/enabled-plugin-space.js";
import { PLUGIN_CHANNEL_PROJECTION_KEY } from "../../../packages/core/src/plugin-channel-projection.js";
import { pluginChannelSpaceStateSubject } from "../../../packages/core/src/plugin-channel-space-state.js";
import { makeIssuanceGate } from "../../../packages/core/smoke/_issuance-gate.js";
import { cotalPty, clean, type Pty } from "./_console-pty.js";

const tree = resolve(import.meta.dirname, "../../..");
const dir = mkdtempSync(join(tmpdir(), "join-creds-grants-"));
const project = join(dir, "project");
mkdirSync(project);
const space = "join-creds-grants";
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith("COTAL_")) delete env[key];
Object.assign(env, { COTAL_HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "xdg"), COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_PROMPT: "1", COTAL_TELEMETRY: "off" });
// The parent also writes only this fixture's registry.
process.env.COTAL_HOME = env.COTAL_HOME;
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const children = new Set<ChildProcess>();
const terminals = new Set<Pty>();
function cli(...args: string[]) {
  const proc = spawn(process.execPath, ["--import", tsxLoader, join(tree, "bin/cotal.ts"), ...args], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
  children.add(proc);
  let text = "";
  proc.stdout.on("data", (b: Buffer) => { text += b.toString(); });
  proc.stderr.on("data", (b: Buffer) => { text += b.toString(); });
  const exited = new Promise<number | null>((resolve, reject) => {
    proc.once("error", reject);
    proc.once("close", (code) => { children.delete(proc); resolve(code); });
  });
  return { proc, exited, output: () => text.replace(/\x1b\[[0-9;]*m/g, "") };
}

interface JsonEnvelope {
  outcome?: string;
  error?: { code?: string };
  changed?: { kind?: string; acknowledged?: boolean }[];
  result?: {
    kind?: string;
    changed?: { kind?: string; acknowledged?: boolean }[];
    grants?: { read?: string[]; post?: string[]; fromIdentity?: string[] };
  };
  warnings?: { code?: string; message?: string }[];
}

function jsonEnvelope(output: string): JsonEnvelope {
  const line = output.split("\n").find((candidate) => candidate.startsWith('{"schemaVersion"'));
  if (!line) return {};
  try { return JSON.parse(line) as JsonEnvelope; }
  catch { return {}; }
}

function cellDetail(output: string, facts: Record<string, unknown>): string {
  return `${JSON.stringify({ ...facts, envelope: jsonEnvelope(output) })}\n${output}`;
}
async function until(cond: () => boolean, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.ok(cond(), "CLI did not reach a terminal or ready state before its deadline");
}
let passed = 0;
function check(name: string, condition: boolean, detail?: string) {
  assert.ok(condition, `${name}${detail ? `: ${detail}` : ""}`);
  passed++;
  console.log(`  ✓ ${name}`);
}

async function serveCallerFixture(auth: Awaited<ReturnType<typeof createSpaceAuth>>, servers: string, space: string, endpoint = "com.example.static-issuer") {
  const instanceId = mintLifecycleUid(), actor = "static_issuer_service";
  const executor = await mintCreds(auth, newIdentity(), "endpoint-serve-executor", { endpointServeExecutor: { endpoint, instanceId } });
  const nc = await connect({ servers, ...standaloneConnectOpts({ creds: executor, tls: false }) });
  const records = await openRecordsBucket(nc, space), epoch = 1;
  const inputRoot = { type: "object", additionalProperties: false };
  const outputRoot = { type: "object", additionalProperties: false };
  const input = compileContract({ root: inputRoot });
  const output = compileContract({ root: outputRoot });
  const document = { urn: endpoint, revision: 1, attributes: [], events: [], commands: [{ name: "echo", class: "ephemeral" as const,
    targeted: false, capability: "echo", inputDigest: input.closureDigest, outputDigest: output.closureDigest }] };
  const manifest = { v: 1 as const, root: contractDigest(document), members: [] as string[] };
  const artifacts = [inputRoot, singleDocumentClosure(inputRoot).manifest, outputRoot, singleDocumentClosure(outputRoot).manifest, document, manifest];
  const byDigest = new Map(artifacts.map((value) => [contractDigest(value), value]));
  const store = await contractStoreContext(nc, space);
  for (const value of artifacts) await publishContractArtifact(store, contractArtifactCanonicalBytes(value));
  const authority = { authorize: (name: string, owner: string) => ({ authorized: name === endpoint && owner === DEV_OWNER, revision: 0 }) };
  const registrationGate = makeIssuanceGate({ space, endpoint, lifecycleUid: instanceId, processEpoch: epoch, principal: principalKey(DEV_OWNER, actor).key });
  const barrier = registrationGate.barrier;
  const registration = await registerServiceInstance(records, { space, spec: { endpoint, owner: DEV_OWNER, clusterDigests: [contractDigest(manifest)], protocol: { v: 1 as const } },
    instanceId, registrant: { owner: DEV_OWNER }, authority, barrier, readClusterArtifact: (digest) => byDigest.get(digest) });
  const grant = await authorizeServeGrant(records, { space, endpoint, instanceId, epoch, holder: { owner: DEV_OWNER }, authority,
    readProcessEpoch: () => epoch, readClusterArtifact: (digest) => byDigest.get(digest) });
  await writeServiceStatus(records, { endpoint, instanceId, epoch, status: { state: SERVICE_READY, epoch,
    observedSpecRevision: registration.registrationRevision }, readProcessEpoch: () => epoch });
  const serveGate = makeIssuanceGate({ space, endpoint, lifecycleUid: instanceId, generation: 1, processEpoch: epoch,
    registrationRevision: registration.registrationRevision, principal: principalKey(DEV_OWNER, actor).key });
  const identity = newIdentity();
  const creds = await mintCreds(auth, identity, "endpoint-serve", { principal: { owner: DEV_OWNER, actor }, endpointServe: grant,
    serveIssuance: serveGate.seam });
  const serveNc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), inboxPrefix: `_INBOX_${identity.id}` });
  const serving = serveEndpoint(serveNc, space, grant, [{ command: "echo", contract: { input, output }, handler: () => ({}) }], { public: true });
  await serving.bound();
  return { endpoint, close: async () => { await serving.stop(); await serveNc.close(); await nc.close(); } };
}

async function delayedMintProvisionerRelay(upstream: string, delayMs: number) {
  const sockets = new Set<Socket>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let armed = false, connections = 0, delayedConnections = 0;
  const server = createServer((client) => {
    const broker = tcpConnect(Number(new URL(upstream).port), "127.0.0.1");
    sockets.add(client); sockets.add(broker); broker.pipe(client);
    let prefix = Buffer.alloc(0), target = false, classified = false, delayed = false, held: Buffer[] | undefined;
    const forward = (data: Buffer) => {
      if (!target || !armed) { broker.write(data); return; }
      if (held) { held.push(Buffer.from(data)); return; }
      if (!delayed) { delayed = true; delayedConnections++; }
      held = [Buffer.from(data)];
      const timer = setTimeout(() => {
        timers.delete(timer);
        for (const chunk of held ?? []) broker.write(chunk);
        held = undefined;
      }, delayMs);
      timers.add(timer);
    };
    client.on("data", (data: Buffer) => {
      if (!classified) {
        prefix = Buffer.concat([prefix, data]);
        const end = prefix.indexOf("\r\n");
        if (end < 0) return;
        classified = true;
        const connectLine = prefix.subarray(0, end + 2), remainder = prefix.subarray(end + 2);
        target = /"name"\s*:\s*"cotal:mint-provisioner"/.test(connectLine.toString("utf8"));
        if (target) connections++;
        broker.write(connectLine); prefix = Buffer.alloc(0);
        if (remainder.length) forward(remainder);
        return;
      }
      forward(data);
    });
    const close = () => { client.destroy(); broker.destroy(); sockets.delete(client); sockets.delete(broker); };
    client.on("error", close); broker.on("error", close); client.on("close", close); broker.on("close", close);
  });
  await new Promise<void>((ready, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", ready); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("the delayed provisioner relay did not bind a TCP port");
  return { server: `nats://127.0.0.1:${address.port}`, arm: () => { armed = true; }, connections: () => connections,
    delayedConnections: () => delayedConnections, close: async () => {
    for (const timer of timers) clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  } };
}

async function dropNamedConnectionRelay(upstream: string, name: string) {
  const sockets = new Set<Socket>();
  let dropped = 0;
  const server = createServer((client) => {
    const broker = tcpConnect(Number(new URL(upstream).port), "127.0.0.1");
    sockets.add(client); sockets.add(broker); broker.pipe(client);
    let prefix = Buffer.alloc(0), classified = false;
    client.on("data", (data: Buffer) => {
      if (classified) { broker.write(data); return; }
      prefix = Buffer.concat([prefix, data]);
      if (!prefix.includes("\r\n")) return;
      classified = true;
      if (new RegExp(`"name"\\s*:\\s*"cotal:${name}"`).test(prefix.toString("utf8"))) {
        dropped++; client.resetAndDestroy(); broker.destroy(); return;
      }
      broker.write(prefix); prefix = Buffer.alloc(0);
    });
    const close = () => { client.destroy(); broker.destroy(); sockets.delete(client); sockets.delete(broker); };
    client.on("error", close); broker.on("error", close); client.on("close", close); broker.on("close", close);
  });
  await new Promise<void>((ready, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", ready); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("the named-connection relay did not bind a TCP port");
  return { server: `nats://127.0.0.1:${address.port}`, dropped: () => dropped, close: async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  } };
}

const auth = await createSpaceAuth(space);
const broker = await bootBroker(auth);
let daemon: CotalEndpoint | undefined;
try {
  saveSpaceAuth(authDir(project), auth);
  recordMesh({ space, server: broker.servers, root: project, mode: "auth", ts: new Date().toISOString() });
  const provisioner = await mintCreds(auth, newIdentity(), "provisioner", { initializePluginChannelState: true, pluginChannelsEnabled: true });
  await setupSpaceStreams({ servers: broker.servers, space, creds: provisioner, pluginChannels: true });
  await seedChannelRegistry({ servers: broker.servers, space, creds: provisioner, file: { channels: { general: {}, "review.code": {}, "-general": {} } } });
  daemon = new CotalEndpoint({ space, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "delivery"), consume: false, registerPresence: false, card: { name: "delivery", kind: "endpoint" } });
  daemon.on("error", () => {});
  await daemon.start();
  const lease = await daemon.acquireDeliveryLease(0);
  await daemon.startPlane3((owner, uid) => daemon!.aclForOwner(owner, uid));
  await daemon.markDeliveryLeaseReady(0, lease);
  check("delivery responder has bound and marked its lease ready", true);

  // The endpoint caller writes its local intent before opening the provisioning connection. A
  // loopback relay forwards discovery, then drops every new connection once that file appears: the
  // command must distinguish the acknowledged write from a failure to start the provisioner. The
  // missing output is the control for no completed caller.
  {
    const service = await serveCallerFixture(auth, broker.servers, space);
    const sockets = new Set<Socket>();
    let dropped = 0;
    let relay: ReturnType<typeof createServer> | undefined;
    try {
      const out = join(dir, "caller-after-intent.creds"), intent = `${out}.issuance.json`;
      const upstreamPort = Number(new URL(broker.servers).port);
      relay = createServer((client) => {
        sockets.add(client);
        client.once("close", () => sockets.delete(client));
        client.on("error", () => {});
        if (existsSync(intent)) {
          dropped++;
          client.resetAndDestroy();
          return;
        }
        const upstream = tcpConnect(upstreamPort, "127.0.0.1");
        sockets.add(upstream);
        upstream.once("close", () => { sockets.delete(upstream); client.destroy(); });
        upstream.on("error", () => client.destroy());
        client.on("close", () => upstream.destroy());
        client.pipe(upstream).pipe(client);
      });
      await new Promise<void>((ready, reject) => {
        relay!.once("error", reject);
        relay!.listen(0, "127.0.0.1", ready);
      });
      const address = relay.address();
      if (!address || typeof address === "string") throw new Error("the caller fixture relay did not bind a TCP port");
      recordMesh({ space, server: `nats://127.0.0.1:${address.port}`, root: project, mode: "auth", ts: new Date().toISOString() });
      const run = cli("auth", "mint", "caller_after_intent", "--space", space, "--endpoint", service.endpoint, "--out", out, "--json");
      const code = await run.exited;
      const text = run.output();
      const reason = text.includes("the original local issuance intent was written; no caller provisioning was submitted and the intent was retained") ? "intent-written"
        : text.includes("intent publication was not confirmed") ? "publication-unconfirmed" : "other";
      check("endpoint caller failure after its intent write has one complete retained-intent outcome",
        code === 3 && dropped > 0 && existsSync(intent) && !existsSync(out) && text.includes("OPERATION_UNKNOWN")
          && reason === "intent-written", text);
      console.log(`OBS static_issuer caller_after_intent reason=${reason} intent=present output=absent provisioning=submission-not-reached relay_drops=${dropped}`);
    } finally {
      recordMesh({ space, server: broker.servers, root: project, mode: "auth", ts: new Date().toISOString() });
      for (const socket of sockets) socket.destroy();
      if (relay?.listening) await new Promise<void>((done) => relay!.close(() => done()));
      await service.close();
    }
  }

  // The first mint-routing connection creates the short-lived credential. The relay delays only
  // the later `mint-provisioner` connection after it starts, so the two-second credential expires
  // during shipped provisioning. The default-lifetime call through the same relay is the control.
  {
    const relay = await delayedMintProvisionerRelay(broker.servers, 2_200);
    try {
      recordMesh({ space, server: relay.server, root: project, mode: "auth", ts: new Date().toISOString() });
      const controlFile = join(dir, "expiry-control.creds");
      const control = cli("auth", "mint", "expiry_control", "--space", space, "--provision", "--no-persona", "--out", controlFile, "--json");
      const controlCode = await control.exited;
      check("expiry control survives the same delayed provisioning", controlCode === 0 && existsSync(controlFile), control.output());
      const beforeConnections = relay.connections();
      relay.arm();

      const label = "expiry_race", standingFile = agentSecretFilePaths(project, space, label).creds;
      const standing = cli("auth", "mint", label, "--space", space, "--no-expiry", "--no-persona", "--json");
      check("expiry race starts with one unbounded standing credential", await standing.exited === 0 && existsSync(standingFile), standing.output());
      const before = readFileSync(standingFile);
      const race = cli("auth", "mint", label, "--space", space, "--replace", "--provision", "--expires-in", "2", "--no-persona", "--json");
      const raceCode = await race.exited;
      const raceText = race.output(), raceEnvelope = jsonEnvelope(raceText);
      const after = readFileSync(standingFile);
      const disposition = after.equals(before) ? "standing-preserved" : (credsClaims(after.toString("utf8")).exp ?? Infinity) * 1000 <= Date.now() ? "expired-published" : "other";
      const footprint = raceEnvelope.changed?.filter((row) => row.kind === "native-agent-footprint" && row.acknowledged === true) ?? [];
      const expiryFacts = { exit: raceCode, disposition, provisionerConnections: relay.connections() - beforeConnections,
        delayedConnections: relay.delayedConnections(), outcome: raceEnvelope.outcome, code: raceEnvelope.error?.code,
        footprints: footprint.length, credentialReceipt: raceText.includes('"kind":"credential-minted"') };
      check("expiry race reports its acknowledged footprint and preserves the standing credential",
        relay.connections() === beforeConnections + 1 && relay.delayedConnections() === 1 && raceCode === 4 && disposition === "standing-preserved"
          && raceEnvelope.outcome === "partial" && raceEnvelope.error?.code === "OPERATION_PARTIAL" && footprint.length === 1
          && raceText.includes("expired before provisioning and publication could finish")
          && !raceText.includes('"kind":"credential-minted"'), cellDetail(raceText, expiryFacts));
      console.log(`OBS static_issuer expiry_during_provisioning disposition=${disposition} exit=${raceCode} provisioner_connections=${relay.connections() - beforeConnections} delayed_connections=${relay.delayedConnections()}`);
    } finally {
      recordMesh({ space, server: broker.servers, root: project, mode: "auth", ts: new Date().toISOString() });
      await relay.close();
    }
  }

  // S1 observes the shipped `cotal auth mint` issuer in all three protected-record states. Its row
  // counts classify the complete credential shape; the enabled assertion below requires isolated,
  // while the absent and later-off states are controls and stay legacy.
  {
    const wire = await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds: provisioner, tls: false }) });
    try {
      const jsm = await jetstreamManager(wire);
      const registry = await new Kvm(wire).open(channelBucket(space));
      const channel = "ext.fixture.static-issuer";
      const mintForState = async (label: string, expected: "legacy" | "isolated") => {
        const file = join(dir, `routing-${label}.creds`);
        const run = cli("auth", "mint", `routing_${label.replaceAll("-", "_")}`, "--space", space, "--provision", "--no-persona",
          "--allow-subscribe", channel, "--allow-publish", channel, "--out", file);
        const code = await run.exited;
        check(`S1 ${label}: shipped auth mint writes one credential`, code === 0 && existsSync(file), run.output());
        const claims = credsClaims(readFileSync(file, "utf8"));
        const actor = claims.sub!;
        const pub = claims.nats?.pub?.allow ?? [];
        const sub = claims.nats?.sub?.allow ?? [];
        const pubDeny = claims.nats?.pub?.deny ?? [], subDeny = claims.nats?.sub?.deny ?? [];
        const legacy = channelRoute(space, DEV_OWNER, actor, channel, "legacy");
        const isolated = channelRoute(space, DEV_OWNER, actor, channel, "isolated");
        const legacyRead = channelRoute(space, "*", "*", channel, "legacy");
        const isolatedRead = channelRoute(space, "*", "*", channel, "isolated");
        const count = (rows: readonly string[], row: string) => rows.filter((entry) => entry === row).length;
        const history = (route: typeof legacy) => pub.filter((entry) =>
          entry.startsWith(`$JS.API.CONSUMER.CREATE.${route.stream}.`) && entry.endsWith(`.${route.subject}`)).length;
        const legacyCounts = [count(pub, legacy.subject), count(sub, legacyRead.subject), history(legacyRead)];
        const isolatedCounts = [count(pub, isolated.subject), count(sub, isolatedRead.subject), history(isolatedRead)];
        const reserved = legacyPluginChannelFilters(space);
        const legacyDenyCounts = [
          ...reserved.map((row) => count(pubDeny, row)),
          ...reserved.map((row) => count(pubDeny, `$JS.API.CONSUMER.CREATE.${chatStream(space)}.*.${row}`)),
          ...reserved.map((row) => count(subDeny, row)),
        ];
        const shape = legacyCounts.every((value) => value === 1) && isolatedCounts.every((value) => value === 0) && legacyDenyCounts.every((value) => value === 0) ? "legacy"
          : isolatedCounts.every((value) => value === 1) && legacyCounts.every((value) => value === 0) && legacyDenyCounts.every((value) => value === 1) ? "isolated" : "mixed";
        if (shape === "mixed") {
          const lifecycleUid = /^\s*Lifecycle:\s+(\S+)/m.exec(run.output())?.[1];
          const redact = (value: string) => value.replaceAll(DEV_OWNER, "<owner>").replaceAll(actor, "<actor>")
            .replaceAll(lifecycleUid ?? "lifecycle-not-reported", "<uid>");
          const pattern = (route: typeof legacy) => ({
            startsWith: `$JS.API.CONSUMER.CREATE.${route.stream}.`,
            endsWith: `.${route.subject}`,
          });
          console.log(`  S1 ${label}: consumer publish rows ${JSON.stringify(pub.filter((entry) => entry.startsWith("$JS.API.CONSUMER.")).map(redact))}`);
          console.log(`  S1 ${label}: compared history patterns ${JSON.stringify({ legacy: pattern(legacyRead), isolated: pattern(isolatedRead) }, (_key, value) => typeof value === "string" ? redact(value) : value)}`);
        }
        check(`S1 ${label}: credential has the ${expected} routing shape by row name and count`, shape === expected,
          JSON.stringify({ expected, shape, legacyCounts, isolatedCounts, legacyDenyCounts }));
        console.log(`  S1 ${label}: ${shape}; legacy allow rows ${legacyCounts.join("/")}; isolated allow rows ${isolatedCounts.join("/")}; legacy deny rows ${legacyDenyCounts.join("/")}`);
        return shape;
      };
      const absent = await mintForState("absent", "legacy");
      await jsm.jetstream().publish(pluginChannelSpaceStateSubject(space), JSON.stringify({ version: 1, epoch: 1, enabled: true }));
      await registry.put(PLUGIN_CHANNEL_PROJECTION_KEY, JSON.stringify({ enabled: true, epoch: 1 }));
      const enabled = await mintForState("enabled", "isolated");
      const offlineFile = join(dir, "routing-offline-enabled.creds");
      const offline = cli("auth", "mint", "routing_offline_enabled", "--space", space, "--no-persona",
        "--allow-subscribe", channel, "--allow-publish", channel, "--out", offlineFile);
      const offlineCode = await offline.exited;
      let offlineShape = "no-credential";
      if (offlineCode === 0 && existsSync(offlineFile)) {
        const offlineClaims = credsClaims(readFileSync(offlineFile, "utf8"));
        const offlineActor = offlineClaims.sub!;
        const offlinePub = offlineClaims.nats?.pub?.allow ?? [], offlineSub = offlineClaims.nats?.sub?.allow ?? [];
        const legacyPost = channelRoute(space, DEV_OWNER, offlineActor, channel, "legacy").subject;
        const isolatedPost = channelRoute(space, DEV_OWNER, offlineActor, channel, "isolated").subject;
        const legacyRead = channelRoute(space, "*", "*", channel, "legacy").subject;
        const isolatedRead = channelRoute(space, "*", "*", channel, "isolated").subject;
        offlineShape = offlinePub.includes(legacyPost) && offlineSub.includes(legacyRead) ? "legacy"
          : offlinePub.includes(isolatedPost) && offlineSub.includes(isolatedRead) ? "isolated" : "mixed";
      }
      console.log(`OBS static_issuer S1 offline_enabled_not_done code=${offlineCode} credential=${existsSync(offlineFile) ? "present" : "absent"} shape=${offlineShape}`);

      await jsm.jetstream().publish(pluginChannelSpaceStateSubject(space), JSON.stringify({ version: 1, epoch: 2, enabled: false }));
      await registry.put(PLUGIN_CHANNEL_PROJECTION_KEY, JSON.stringify({ enabled: false, epoch: 2 }));
      const laterOff = await mintForState("later-off", "legacy");
      check("S1 states select isolated only while enabled", absent === "legacy" && enabled === "isolated" && laterOff === "legacy",
        JSON.stringify({ absent, enabled, laterOff }));
    } finally { await wire.close(); }
  }

  // An agent remint carries semantic channel grants from both routing rails, then the current
  // protected state chooses the new credential's rail. Each source also carries `general`, the
  // ordinary-channel control whose row is the same in both modes.
  {
    const channel = "ext.fixture.carried";
    const setMode = async (enabled: boolean, epoch: number) => {
      const wire = await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds: provisioner, tls: false }) });
      try {
        await (await jetstreamManager(wire)).jetstream().publish(pluginChannelSpaceStateSubject(space), JSON.stringify({ version: 1, epoch, enabled }));
        await (await new Kvm(wire).open(channelBucket(space))).put(PLUGIN_CHANNEL_PROJECTION_KEY, JSON.stringify({ enabled, epoch }));
      } finally { await wire.close(); }
    };
    const source = async (label: string, isolated: boolean) => {
      const file = join(dir, `${label}-source.creds`);
      writeFileSync(file, await mintCreds(auth, newIdentity(), "agent", {
        lifecycleUid: mintLifecycleUid(), allowSubscribe: ["general", channel], allowPublish: ["general", channel], pluginChannelsEnabled: isolated,
      }), { mode: 0o600 });
      return file;
    };
    const shapeOf = (file: string): "legacy" | "isolated" | "missing" | "mixed" => {
      const claims = credsClaims(readFileSync(file, "utf8"));
      const actor = claims.sub!;
      const pub = claims.nats?.pub?.allow ?? [], sub = claims.nats?.sub?.allow ?? [];
      const has = (mode: "legacy" | "isolated") => pub.includes(channelRoute(space, DEV_OWNER, actor, channel, mode).subject)
        && sub.includes(channelRoute(space, "*", "*", channel, mode).subject);
      const legacy = has("legacy"), isolated = has("isolated");
      return legacy && isolated ? "mixed" : isolated ? "isolated" : legacy ? "legacy" : "missing";
    };
    const carry = async (label: string, from: "legacy" | "isolated", current: "legacy" | "isolated", epoch: number) => {
      await setMode(current === "isolated", epoch);
      const identity = await source(label, from === "isolated");
      const out = join(dir, `${label}-carried.creds`);
      const run = cli("auth", "mint", label, "--space", space, "--identity", identity, "--provision", "--no-persona", "--out", out, "--json");
      const code = await run.exited;
      const shape = code === 0 && existsSync(out) ? shapeOf(out) : "missing";
      const grants = code === 0 ? (JSON.parse(run.output().split("\n").find((line) => line.startsWith('{"schemaVersion"')) ?? "{}") as { result?: { grants?: { read?: string[]; post?: string[]; fromIdentity?: string[] } } }).result?.grants : undefined;
      const complete = code === 0 && existsSync(out) && shape === current
        && grants?.read?.includes("general") === true && grants.post?.includes("general") === true
        && grants.read.includes(channel) && grants.post.includes(channel)
        && grants.fromIdentity?.includes("read") === true && grants.fromIdentity.includes("post");
      check(`grant carry ${from} to ${current}: shipped identity remint has one complete credential outcome`, complete, run.output());
      console.log(`OBS static_issuer grant_carry from=${from} current=${current} shape=${shape} plugin_read=${grants?.read?.includes(channel) === true} plugin_post=${grants?.post?.includes(channel) === true} carried=${grants?.fromIdentity?.join("/") ?? "none"}`);
      return { shape, grants };
    };
    const sameMode = await carry("carry_isolated", "isolated", "isolated", 4);
    const routedOff = await carry("carry_isolated_off", "isolated", "legacy", 5);
    const routedOn = await carry("carry_legacy_on", "legacy", "isolated", 6);
    check("grant carry uses the current routing rail in all three source/current combinations",
      sameMode.shape === "isolated" && routedOff.shape === "legacy" && routedOn.shape === "isolated",
      JSON.stringify({ sameMode: sameMode.shape, routedOff: routedOff.shape, routedOn: routedOn.shape }));

    // Replacement warnings read the old credential but never inherit from it. One replacement
    // deliberately drops the old grants; the control names the same grants explicitly.
    const mintStanding = async (label: string) => {
      const run = cli("auth", "mint", label, "--space", space, "--provision", "--no-expiry", "--no-persona",
        "--allow-subscribe", channel, "--allow-publish", channel, "--json");
      check(`${label}: enabled-mode replacement fixture is provisioned`, await run.exited === 0, run.output());
    };
    await mintStanding("replace_plugin_drop");
    const dropped = cli("auth", "mint", "replace_plugin_drop", "--space", space, "--replace", "--no-persona", "--json");
    const droppedCode = await dropped.exited;
    const droppedWarning = (JSON.parse(dropped.output().split("\n").find((line) => line.startsWith('{"schemaVersion"')) ?? "{}") as { warnings?: { code?: string; message?: string }[] })
      .warnings?.find((warning) => warning.code === "REPLACED_GRANTS_CHANGED")?.message;
    check("plugin replacement drop names the held plugin read and post grants",
      droppedCode === 0 && droppedWarning?.includes(`held read ${channel}, post ${channel}`) === true
        && droppedWarning.includes(`--allow-subscribe ${channel} --allow-publish ${channel}`), dropped.output());
    console.log(`OBS static_issuer replace_plugin_drop warning=${JSON.stringify(droppedWarning ?? "absent")}`);

    await mintStanding("replace_plugin_same");
    const same = cli("auth", "mint", "replace_plugin_same", "--space", space, "--replace", "--no-persona",
      "--allow-subscribe", channel, "--allow-publish", channel, "--json");
    const sameCode = await same.exited;
    const sameEnvelope = jsonEnvelope(same.output());
    const sameWarning = sameEnvelope.warnings?.find((warning) => warning.code === "REPLACED_GRANTS_CHANGED")?.message;
    check("file-only plugin replacement keeps main's changed-grants warning",
      sameCode === 0 && sameEnvelope.outcome === "ok" && sameEnvelope.result?.kind === "credential-minted" && sameWarning !== undefined,
      cellDetail(same.output(), { exit: sameCode, outcome: sameEnvelope.outcome, resultKind: sameEnvelope.result?.kind, warningPresent: sameWarning !== undefined }));
    console.log(`OBS static_issuer replace_plugin_same warning=${JSON.stringify(sameWarning ?? "absent")}`);

    for (const [label, grant] of [["file_only_ext", "ext"], ["file_only_ext_family", "ext.>"], ["file_only_ext_team", "ext.team"], ["file_only_ext_star", "ext.*.x"]] as const) {
      const identity = join(dir, `${label}-source.creds`), sourceIdentity = newIdentity();
      writeFileSync(identity, await mintCreds(auth, sourceIdentity, "agent", { lifecycleUid: mintLifecycleUid(), allowSubscribe: [grant], allowPublish: [grant] }), { mode: 0o600 });
      const out = join(dir, `${label}-new.creds`);
      const run = cli("auth", "mint", label, "--space", space, "--identity", identity, "--out", out, "--json");
      const code = await run.exited, envelope = jsonEnvelope(run.output()), claims = code === 0 ? credsClaims(readFileSync(out, "utf8")) : undefined;
      const actor = claims?.sub ?? "missing";
      check(`file-only identity carry keeps main's legacy chat shape for ${grant}`,
        code === 0 && envelope.outcome === "ok" && envelope.result?.kind === "credential-minted"
          && claims?.nats?.sub?.allow?.includes(channelRoute(space, "*", "*", grant, "legacy").subject) === true
          && claims.nats?.pub?.allow?.includes(channelRoute(space, DEV_OWNER, actor, grant, "legacy").subject) === true,
        cellDetail(run.output(), { exit: code, outcome: envelope.outcome, resultKind: envelope.result?.kind, outputExists: existsSync(out), readLegacy: claims?.nats?.sub?.allow?.includes(channelRoute(space, "*", "*", grant, "legacy").subject) === true,
          postLegacy: claims?.nats?.pub?.allow?.includes(channelRoute(space, DEV_OWNER, actor, grant, "legacy").subject) === true }));
    }

    const overriddenSource = await source("file_only_overridden", true);
    const overriddenOut = join(dir, "file-only-overridden.creds");
    const overridden = cli("auth", "mint", "file_only_overridden", "--space", space, "--identity", overriddenSource,
      "--allow-subscribe", "general", "--allow-publish", "general", "--out", overriddenOut, "--json");
    const overriddenCode = await overridden.exited, overriddenEnvelope = jsonEnvelope(overridden.output());
    const overriddenClaims = overriddenCode === 0 ? credsClaims(readFileSync(overriddenOut, "utf8")) : undefined;
    check("file-only explicit ACL flags replace both plugin grants",
      overriddenCode === 0 && overriddenEnvelope.outcome === "ok" && overriddenEnvelope.result?.kind === "credential-minted"
        && overriddenClaims?.nats?.sub?.allow?.some((row) => row.endsWith(".chat.*.*.general")) === true
        && !JSON.stringify(overriddenClaims.nats).includes(channel),
      cellDetail(overridden.output(), { exit: overriddenCode, outcome: overriddenEnvelope.outcome, resultKind: overriddenEnvelope.result?.kind,
        outputExists: existsSync(overriddenOut), generalRead: overriddenClaims?.nats?.sub?.allow?.some((row) => row.endsWith(".chat.*.*.general")) === true,
        pluginGrantPresent: (JSON.stringify(overriddenClaims?.nats) ?? "").includes(channel) }));

    const inPlaceSource = join(dir, "file-only-in-place.creds"), inPlaceIdentity = newIdentity();
    writeFileSync(inPlaceSource, await mintCreds(auth, inPlaceIdentity, "agent", { lifecycleUid: mintLifecycleUid(), allowSubscribe: ["ext.team"], allowPublish: ["ext.team"] }), { mode: 0o600 });
    const inPlace = cli("auth", "mint", "file_only_in_place", "--space", space, "--identity", inPlaceSource, "--out", inPlaceSource, "--json");
    const inPlaceCode = await inPlace.exited, inPlaceEnvelope = jsonEnvelope(inPlace.output());
    check("file-only in-place identity remint succeeds with legacy chat grants",
      inPlaceCode === 0 && inPlaceEnvelope.outcome === "ok" && inPlaceEnvelope.result?.kind === "credential-minted"
        && credsClaims(readFileSync(inPlaceSource, "utf8")).nats?.sub?.allow?.some((row) => row.includes(".chat.*.*.ext.team")) === true,
      cellDetail(inPlace.output(), { exit: inPlaceCode, outcome: inPlaceEnvelope.outcome, resultKind: inPlaceEnvelope.result?.kind,
        outputExists: existsSync(inPlaceSource), legacyRead: credsClaims(readFileSync(inPlaceSource, "utf8")).nats?.sub?.allow?.some((row) => row.includes(".chat.*.*.ext.team")) === true }));

    const mine = channelRoute(space, "*", "*", channel, "isolated").subject;
    const foreign = channelRoute("foreign-space", "*", "*", channel, "isolated").subject;
    const foreignDecoded = agentGrants({ sub: { allow: [foreign] }, pub: { allow: [] } }, space);
    const mineDecoded = agentGrants({ sub: { allow: [mine] }, pub: { allow: [] } }, space);
    const foreignDisposition = foreignDecoded.unrepresentable?.some((row) => row.reason === "foreign-space") ? "refused"
      : foreignDecoded.read.includes(channel) ? "leaked" : "dropped";
    check("foreign-space plugin grant is named unrepresentable and keeps the same-space control",
      foreignDisposition === "refused" && foreignDecoded.read.length === 0 && JSON.stringify(mineDecoded.read) === JSON.stringify([channel]),
      JSON.stringify({ foreignDisposition, foreignDecoded, mineDecoded, sameSpaceControl: JSON.stringify(mineDecoded.read) === JSON.stringify([channel]) }));
    console.log(`OBS static_issuer foreign_plugin_grant disposition=${foreignDisposition}`);

    const partialAllow = channelRoute(space, "*", "*", "ext.slack.>", "isolated").subject;
    const partialDeny = channelRoute(space, "*", "*", "ext.slack.private", "isolated").subject;
    const partialDecoded = agentGrants({ sub: { allow: [partialAllow], deny: [partialDeny] }, pub: { allow: [] } }, space);
    const partialDisposition = (partialDecoded as { unrepresentable?: unknown }).unrepresentable !== undefined ? "unrepresentable"
      : partialDecoded.read.includes("ext.slack.>") ? "kept" : "dropped";
    check("representable partially denied plugin grant decoding keeps the exact logical allow and deny",
      partialDisposition === "kept" && JSON.stringify(partialDecoded.read) === JSON.stringify(["ext.slack.>"])
        && JSON.stringify(partialDecoded.denyRead) === JSON.stringify(["ext.slack.private"]),
      JSON.stringify({ partialDisposition, partialDecoded }));
    console.log(`OBS static_issuer partial_deny disposition=${partialDisposition}`);
    const partialIdentity = newIdentity();
    const signer = fromSeed(new TextEncoder().encode(auth.account.signingSeed));
    try {
      const jwt = await encodeUser("agent", fromPublic(partialIdentity.id), fromPublic(auth.account.pub), {
        sub: { allow: [partialAllow], deny: [partialDeny] }, pub: { allow: [] },
      }, { signer, exp: Math.floor(Date.now() / 1000) + 600 });
      const partialSource = join(dir, "partial-deny-source.creds"), partialOut = join(dir, "partial-deny-remint.creds");
      writeFileSync(partialSource, credsFromJwt(jwt, partialIdentity), { mode: 0o600 });
      const partialMint = cli("auth", "mint", "partial_deny_remint", "--space", space, "--identity", partialSource, "--provision", "--out", partialOut, "--json");
      const partialCode = await partialMint.exited;
      const partialEnvelope = jsonEnvelope(partialMint.output());
      const partialClaims = partialCode === 0 && existsSync(partialOut) ? credsClaims(readFileSync(partialOut, "utf8")) : undefined;
      const exactRemainder = partialClaims?.nats?.sub?.allow?.includes(partialAllow) === true && partialClaims.nats.sub.deny?.includes(partialDeny) === true;
      check("representable partially denied plugin grant re-mints the exact allow and deny",
        partialCode === 0 && partialEnvelope.outcome === "ok" && partialEnvelope.result?.kind === "credential-minted" && exactRemainder,
        cellDetail(partialMint.output(), { exit: partialCode, outcome: partialEnvelope.outcome, resultKind: partialEnvelope.result?.kind,
          outputExists: existsSync(partialOut), exactAllow: partialClaims?.nats?.sub?.allow?.includes(partialAllow) === true,
          exactDeny: partialClaims?.nats?.sub?.deny?.includes(partialDeny) === true }));
    } finally { signer.clear(); }

    const unrepresentableIdentity = newIdentity();
    const unrepresentableDeny = channelRoute(space, DEV_OWNER, "another_actor", "ext.slack.private", "isolated").subject;
    const unrepresentableSigner = fromSeed(new TextEncoder().encode(auth.account.signingSeed));
    try {
      const jwt = await encodeUser("agent", fromPublic(unrepresentableIdentity.id), fromPublic(auth.account.pub), {
        sub: { allow: [partialAllow], deny: [unrepresentableDeny] }, pub: { allow: [] },
      }, { signer: unrepresentableSigner, exp: Math.floor(Date.now() / 1000) + 600 });
      const source = join(dir, "unrepresentable-deny-source.creds");
      writeFileSync(source, credsFromJwt(jwt, unrepresentableIdentity), { mode: 0o600 });
      const before = readFileSync(source);
      const remint = cli("auth", "mint", "unrepresentable_deny_remint", "--space", space, "--identity", source, "--provision", "--out", source, "--json");
      const code = await remint.exited;
      const text = remint.output(), envelope = jsonEnvelope(text), unchanged = readFileSync(source).equals(before);
      check("unrepresentable partially denied plugin grant refuses by name without changing the standing file",
        code === 2 && envelope.outcome === "refused" && envelope.error?.code === "PERMISSION_DENIED" && unchanged
          && text.includes("native denies") && !text.includes('"kind":"credential-minted"'),
        cellDetail(text, { exit: code, outcome: envelope.outcome, code: envelope.error?.code, unchanged,
          namedNativeDenies: text.includes("native denies"), credentialReceipt: text.includes('"kind":"credential-minted"') }));
    } finally { unrepresentableSigner.clear(); }

    const agents = join(project, ".cotal", "agents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, "plugin_boot.md"), "---\nname: plugin_boot\nsubscribe: [ext.fixture.boot]\nallowSubscribe: ['>']\n---\nPlugin boot fixture.\n");
    const pluginBootOut = join(dir, "plugin-boot.creds");
    const pluginBoot = cli("auth", "mint", "plugin_boot", "--space", space, "--provision", "--out", pluginBootOut, "--json");
    const pluginBootCode = await pluginBoot.exited;
    const pluginBootDisposition = pluginBootCode === 0 && existsSync(pluginBootOut) ? "minted" : pluginBootCode !== 0 && !existsSync(pluginBootOut) ? "refused" : "split";
    check("enabled plugin boot mismatch refuses before publication",
      pluginBootCode === 1 && !existsSync(pluginBootOut) && jsonEnvelope(pluginBoot.output()).outcome === "refused"
        && jsonEnvelope(pluginBoot.output()).error?.code === "SCHEMA_INVALID",
      cellDetail(pluginBoot.output(), { exit: pluginBootCode, disposition: pluginBootDisposition, outputExists: existsSync(pluginBootOut) }));
    console.log(`OBS static_issuer plugin_boot_mismatch disposition=${pluginBootDisposition}`);
    writeFileSync(join(agents, "ordinary_boot.md"), "---\nname: ordinary_boot\nsubscribe: [general]\nallowSubscribe: ['>']\n---\nOrdinary boot control.\n");
    const ordinaryBootOut = join(dir, "ordinary-boot.creds");
    const ordinaryBoot = cli("auth", "mint", "ordinary_boot", "--space", space, "--provision", "--out", ordinaryBootOut, "--json");
    const ordinaryBootCode = await ordinaryBoot.exited, ordinaryBootEnvelope = jsonEnvelope(ordinaryBoot.output());
    check("ordinary boot pattern remains a successful control",
      ordinaryBootCode === 0 && ordinaryBootEnvelope.outcome === "ok" && ordinaryBootEnvelope.result?.kind === "credential-minted" && existsSync(ordinaryBootOut),
      cellDetail(ordinaryBoot.output(), { exit: ordinaryBootCode, outcome: ordinaryBootEnvelope.outcome,
        resultKind: ordinaryBootEnvelope.result?.kind, outputExists: existsSync(ordinaryBootOut) }));

    writeFileSync(join(agents, "identity_persona_overlay.md"), "---\nname: identity_persona_overlay\nsubscribe: [general]\nallowSubscribe: ['>']\n---\nIdentity precedence fixture.\n");
    const identityPersonaSource = join(dir, "identity-persona-source.creds");
    writeFileSync(identityPersonaSource, await mintCreds(auth, newIdentity(), "agent", {
      lifecycleUid: mintLifecycleUid(), allowSubscribe: ["ops"], allowPublish: [], pluginChannelsEnabled: true,
    }), { mode: 0o600 });
    const identityPersonaOut = join(dir, "identity-persona-out.creds");
    const identityPersona = cli("auth", "mint", "identity_persona_overlay", "--space", space, "--identity", identityPersonaSource,
      "--provision", "--out", identityPersonaOut, "--json");
    const identityPersonaCode = await identityPersona.exited, identityPersonaText = identityPersona.output();
    const identityPersonaEnvelope = jsonEnvelope(identityPersonaText);
    const identityPersonaClaims = identityPersonaCode === 0 && existsSync(identityPersonaOut) ? credsClaims(readFileSync(identityPersonaOut, "utf8")) : undefined;
    const identityPersonaRead = channelRoute(space, "*", "*", "ops", "isolated").subject;
    const personaRead = channelRoute(space, "*", "*", "general", "isolated").subject;
    const identityPersonaChanges = identityPersonaEnvelope.result?.changed?.map((row) => row.kind) ?? [];
    check("provisioned identity carry takes its read list in place of persona subscriptions",
      identityPersonaCode === 0 && identityPersonaEnvelope.outcome === "ok" && identityPersonaEnvelope.result?.kind === "credential-minted"
        && identityPersonaEnvelope.result.grants?.read?.length === 1 && identityPersonaEnvelope.result.grants.read[0] === "ops"
        && identityPersonaEnvelope.result.grants.fromIdentity?.includes("read") === true
        && identityPersonaClaims?.nats?.sub?.allow?.includes(identityPersonaRead) === true
        && identityPersonaClaims.nats.sub.allow.includes(personaRead) === false
        && ["native-agent-footprint", "private-credential-file", "credential-export-record"].every((kind) => identityPersonaChanges.includes(kind)),
      cellDetail(identityPersonaText, { exit: identityPersonaCode, outcome: identityPersonaEnvelope.outcome,
        resultKind: identityPersonaEnvelope.result?.kind, grants: identityPersonaEnvelope.result?.grants,
        outputExists: existsSync(identityPersonaOut), carriedReadPresent: identityPersonaClaims?.nats?.sub?.allow?.includes(identityPersonaRead) === true,
        personaReadPresent: identityPersonaClaims?.nats?.sub?.allow?.includes(personaRead) === true, changedKinds: identityPersonaChanges }));

    const invalidService = await serveCallerFixture(auth, broker.servers, space, "com.example.invalid-caller");
    try {
      const occupiedOut = join(dir, "occupied-caller.creds"), occupiedIntent = `${occupiedOut}.issuance.json`;
      writeFileSync(occupiedOut, "occupied\n", { mode: 0o600 });
      const occupiedBefore = readFileSync(occupiedOut);
      const occupied = cli("auth", "mint", "occupied_caller", "--space", space, "--endpoint", invalidService.endpoint,
        "--out", occupiedOut, "--json");
      const occupiedCode = await occupied.exited, occupiedText = occupied.output(), occupiedEnvelope = jsonEnvelope(occupiedText);
      const occupiedUnchanged = readFileSync(occupiedOut).equals(occupiedBefore);
      check("endpoint caller pre-intent output conflict stays an unchanged refusal",
        occupiedCode === 2 && occupiedEnvelope.outcome === "refused" && occupiedEnvelope.error?.code === "CONFLICT"
          && occupiedEnvelope.changed === undefined && occupiedUnchanged && !existsSync(occupiedIntent)
          && occupiedText.includes("caller output already exists; it was not replaced and no new caller was provisioned")
          && !occupiedText.includes("remove the retained issuance intent"),
        cellDetail(occupiedText, { exit: occupiedCode, outcome: occupiedEnvelope.outcome, code: occupiedEnvelope.error?.code,
          changed: occupiedEnvelope.changed ?? "absent", outputUnchanged: occupiedUnchanged, intentExists: existsSync(occupiedIntent),
          falseIntentRemedy: occupiedText.includes("remove the retained issuance intent") }));

      const invalidOut = join(dir, "invalid-caller.creds");
      const invalid = cli("auth", "mint", "invalid_caller", "--space", space, "--endpoint", invalidService.endpoint,
        "--channels", "ext.>", "--out", invalidOut, "--json");
      const invalidCode = await invalid.exited, invalidText = invalid.output();
      const invalidEnvelope = jsonEnvelope(invalidText);
      const invalidDisposition = invalidEnvelope.outcome ?? "other";
      check("invalid endpoint caller plugin pattern is partial after its retained intent and before provisioning",
        invalidCode === 4 && !existsSync(invalidOut) && invalidEnvelope.outcome === "partial" && invalidEnvelope.error?.code === "OPERATION_PARTIAL"
          && invalidEnvelope.changed?.some((row) => row.kind === "private-issuance-intent" && row.acknowledged === true) === true
          && invalidText.includes("no caller provisioning was submitted"),
        cellDetail(invalidText, { exit: invalidCode, disposition: invalidDisposition, outputExists: existsSync(invalidOut),
          retainedIntent: invalidEnvelope.changed?.some((row) => row.kind === "private-issuance-intent" && row.acknowledged === true) === true }));
      console.log(`OBS static_issuer invalid_endpoint_caller disposition=${invalidDisposition}`);
    } finally { await invalidService.close(); }
    await setMode(false, 7);
  }

  // A routing provisioner dropped after the command's successful preflight is a dependency
  // failure, never an input-schema error. The relay classifies the shipped result before the fix.
  {
    const relay = await dropNamedConnectionRelay(broker.servers, "mint-routing-provisioner");
    try {
      recordMesh({ space, server: relay.server, root: project, mode: "auth", ts: new Date().toISOString() });
      const out = join(dir, "routing-provisioner-drop.creds");
      const run = cli("auth", "mint", "routing_provisioner_drop", "--space", space, "--provision", "--no-persona", "--out", out, "--json");
      const code = await run.exited, text = run.output();
      const disposition = text.includes("DEPENDENCY_UNAVAILABLE") ? "dependency" : text.includes("SCHEMA_INVALID") ? "schema" : "other";
      const envelope = jsonEnvelope(text);
      check("routing provisioner drop is a dependency refusal with no publication",
        code === 2 && relay.dropped() > 0 && !existsSync(out) && disposition === "dependency"
          && envelope.outcome === "refused" && envelope.error?.code === "DEPENDENCY_UNAVAILABLE",
        cellDetail(text, { exit: code, disposition, dropped: relay.dropped(), outputExists: existsSync(out) }));
      console.log(`OBS static_issuer routing_provisioner_drop disposition=${disposition} dropped=${relay.dropped()}`);
    } finally {
      recordMesh({ space, server: broker.servers, root: project, mode: "auth", ts: new Date().toISOString() });
      await relay.close();
    }
  }

  // S4 uses the same shipped command with an unreadable protected record. The later-off control
  // above wrote its file. The issuer must stop before publishing a credential or broker footprint.
  {
    const wire = await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds: provisioner, tls: false }) });
    try {
      await (await jetstreamManager(wire)).jetstream().publish(pluginChannelSpaceStateSubject(space), "not-json");
    } finally { await wire.close(); }
    const file = join(dir, "routing-unreadable.creds");
    const run = cli("auth", "mint", "routing_unreadable", "--space", space, "--provision", "--no-persona",
      "--allow-subscribe", "ext.fixture.static-issuer", "--allow-publish", "ext.fixture.static-issuer", "--out", file);
    const code = await run.exited;
    const outcome = code !== 0 && !existsSync(file) && /Code: +DEPENDENCY_UNAVAILABLE/.test(run.output()) &&
      run.output().includes("plugin-channel-state-unavailable:") && run.output().includes("no credential or broker footprint was minted") ? "stopped" : "wrong";
    check("S4 unreadable protected record: shipped auth mint stops before credential publication", outcome === "stopped", run.output());
    console.log(`  S4 unreadable protected record: ${outcome}; exit ${code}; credential file ${existsSync(file) ? "present" : "absent"}`);
    const wire2 = await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds: provisioner, tls: false }) });
    try {
      await (await jetstreamManager(wire2)).jetstream().publish(pluginChannelSpaceStateSubject(space), JSON.stringify({ version: 1, epoch: 3, enabled: false }));
    } finally { await wire2.close(); }
  }

  async function mint(name: string, ...grants: string[]) {
    const file = join(dir, `${name}.creds`);
    const run = cli("auth", "mint", name, "--space", space, "--provision", "--role", "reviewer", ...grants, "--out", file);
    await until(() => run.proc.exitCode !== null);
    const code = await run.exited;
    check(`${name}: real auth mint --provision succeeds`, code === 0, run.output());
    const uid = /^\s*Lifecycle:\s+(\S+)/m.exec(run.output())?.[1];
    assert.ok(uid, "mint did not report its lifecycle UID");
    return { file, uid };
  }
  async function refused(name: string, file: string, uid: string, expected: RegExp) {
    const run = cli("join", "--space", space, "--creds", file, "--lifecycle-uid", uid, "--name", name, "--channel", "general");
    await until(() => run.proc.exitCode !== null);
    const code = await run.exited;
    const out = run.output();
    console.log(`${name}: exit ${code}\n${out}`);
    check(`${name}: classified permission refusal`, code === 2 && /Code: +PERMISSION_DENIED/.test(out), out);
    check(`${name}: names the specific cause and remedy`, expected.test(out), out);
    check(`${name}: does not blame delivery or leak a broker permission error`, !/DELIVERY DAEMON|Permissions Violation|at Object\./i.test(out), out);
  }

  const fixture = await startEnabledPluginSpace();
  try {
    // Observation only: a stale credential is deliberately minted without pluginChannelsEnabled,
    // while the control uses the isolated shape. Nothing below is a verdict for the suite.
    {
      const channel = "ext.demo.room";
      const stale = await fixture.mintAgent({ read: [channel], post: [channel], legacy: true });
      const isolated = await fixture.mintAgent({ read: [channel], post: [channel] });
      const open = async (creds: string, actor: string) => connect({ servers: fixture.servers, ...standaloneConnectOpts({ creds, tls: false }), inboxPrefix: `_INBOX_${actor}`, reconnect: false });
      const staleNc = await open(stale.creds, stale.actor), isolatedNc = await open(isolated.creds, isolated.actor);
      const staleJsm = await jetstreamManager(staleNc), chat = chatStream(fixture.space), plugin = pluginChannelStream(fixture.space);
      const chatPost = chatSubject(fixture.space, DEV_OWNER, stale.actor, channel);
      const chatRead = chatSubject(fixture.space, "*", "*", channel);
      const pluginPost = channelRoute(fixture.space, DEV_OWNER, stale.actor, channel, "isolated").subject;
      const pluginRead = channelRoute(fixture.space, "*", "*", channel, "isolated").subject;
      const text = (error: unknown) => rejectionText(error).replace(/\s+/g, " ").slice(0, 240);
      const publish = async (nc: Awaited<ReturnType<typeof open>>, subject: string) =>
        jetstream(nc, { timeout: 800 }).publish(subject, new TextEncoder().encode("stale observation")).then(() => "accepted", (error: unknown) => `refused: ${text(error)}`);
      const armSubscribe = async (nc: Awaited<ReturnType<typeof open>>, filter: string) => {
        let denied = "", received = 0, listening = true;
        void (async () => { for await (const status of nc.status()) {
          if (!listening) break;
          const rendered = JSON.stringify(status);
          if (/permission|authorization/i.test(rendered) && rendered.includes(filter))
            denied = text((status as { error?: unknown }).error ?? status);
        } })().catch(() => {});
        const sub = nc.subscribe(filter, { callback: (error) => { if (error) denied = text(error); else received++; } });
        await nc.flush();
        return async () => {
          for (let i = 0; i < 20 && !denied && received === 0; i++) await new Promise(resolve => setTimeout(resolve, 20));
          sub.unsubscribe(); listening = false;
          return { subscribe: denied ? `refused: ${denied}` : "succeeded", received };
        };
      };
      try {
        // Predicted before run: ordinary publish accepted and CHAT +1; old live read succeeds with
        // one message; isolated chat subscribe is refused and receives none; old CHAT history create
        // succeeds and fetches retained messages; plugin reader and plugin publish are refused, with
        // the plugin frontier unchanged.
        const staleLiveResult = await armSubscribe(staleNc, chatRead);
        const isolatedLiveResult = await armSubscribe(isolatedNc, chatRead);
        const chatBefore = (await staleJsm.streams.info(chat)).state.last_seq;
        const ordinaryPublish = await publish(staleNc, chatPost);
        const chatAfter = (await staleJsm.streams.info(chat)).state.last_seq;
        const staleLive = await staleLiveResult(), isolatedLive = await isolatedLiveResult();
        console.log(`OBS stale_cred ordinary_publish=${ordinaryPublish}`);
        console.log(`OBS stale_cred chat_seq=${chatBefore}->${chatAfter}`);
        console.log(`OBS stale_cred old_chat_subscribe=${staleLive.subscribe} received=${staleLive.received}`);
        console.log(`OBS stale_cred isolated_chat_subscribe=${isolatedLive.subscribe} received=${isolatedLive.received}`);

        const history = chatHistDurable(DEV_OWNER, stale.actor, stale.lifecycleUid);
        let historyCreate = "created", historyFetched = 0;
        try {
          await staleJsm.consumers.add(chat, { name: history, filter_subject: chatRead, deliver_policy: DeliverPolicy.All,
            ack_policy: AckPolicy.None, inactive_threshold: 10_000_000_000 });
          const reader = await jetstream(staleNc).consumers.get(chat, history);
          for await (const _ of await reader.fetch({ max_messages: 20, expires: 5_000 })) historyFetched++;
        } catch (error) { historyCreate = `refused: ${text(error)}`; }
        console.log(`OBS stale_cred chat_history=${historyCreate} messages_fetched=${historyFetched}`);

        let pluginCreate = "created";
        try {
          await staleJsm.consumers.add(plugin, { name: history, filter_subject: pluginRead, deliver_policy: DeliverPolicy.All,
            ack_policy: AckPolicy.None, inactive_threshold: 10_000_000_000 });
        } catch (error) { pluginCreate = `refused: ${text(error)}`; }
        console.log(`OBS stale_cred plugin_reader=${pluginCreate}`);
        const pluginBefore = (await fixture.jsm.streams.info(plugin)).state.last_seq;
        const pluginPublish = await publish(staleNc, pluginPost);
        const pluginAfter = (await fixture.jsm.streams.info(plugin)).state.last_seq;
        console.log(`OBS stale_cred plugin_publish=${pluginPublish}`);
        console.log(`OBS stale_cred plugin_seq=${pluginBefore}->${pluginAfter}`);
      } finally { await Promise.allSettled([staleNc.close(), isolatedNc.close()]); }
    }
    const delivery = await fixture.startDelivery();
    const revision = await delivery.acquireDeliveryLease(0);
    await delivery.markDeliveryLeaseReady(0, revision);
    const { channel, servers } = fixture;
    const address = ["--space", fixture.space, "--server", servers];
    const guest = async (name: string, read: string[], post: string[]) => {
      const agent = await fixture.mintAgent({ read, post });
      const file = join(dir, `${name}.creds`);
      writeFileSync(file, agent.creds, { mode: 0o600 });
      const session = terminal(name, file, agent.lifecycleUid, channel, address);
      await until(() => session.output().includes("Commands:") || session.code() !== undefined);
      return session;
    };
    const chat = await guest("chat_only", [">"], [">"]);
    check("a chat wildcard cannot join an isolated thread", chat.code() === 2 && /PERMISSION_DENIED/.test(chat.output()) &&
      chat.output().includes(`#${channel}`) && !chat.output().includes("auth mint"), chat.output());
    const poster = await guest("poster", [channel], [channel]);
    check("a plugin reader with a post grant can broadcast", poster.output().includes("Type to broadcast"), poster.output());
    const listener = await guest("listener", [channel], [">"]);
    check("a chat post wildcard leaves the plugin reader read-only", listener.output().includes(`Read-only on #${channel}`), listener.output());
    poster.proc.write("isolated broadcast\r");
    await until(() => listener.output().includes("isolated broadcast") || listener.code() !== undefined);
    check("the reader receives the joined thread broadcast", listener.output().includes(`#${channel} poster`) && listener.output().includes("isolated broadcast"), listener.output());
    listener.proc.write("forbidden broadcast\r");
    await until(() => listener.output().includes("nothing was sent") || listener.code() !== undefined);
    check("a read-only post stays local without a chat mint suggestion", listener.output().includes("nothing was sent") && !listener.output().includes("auth mint"), listener.output());
    for (const session of [poster, listener]) session.proc.write("/quit\r");
    await until(() => poster.code() !== undefined && listener.code() !== undefined);
    check("both plugin joins leave cleanly", poster.code() === 0 && listener.code() === 0);
  } finally { await fixture.close(); }

  const empty = await mint("no_read");
  await refused("no-read", empty.file, empty.uid, /does not grant read access to #general[\s\S]*--allow-subscribe general/);
  const allowed = await mint("allowed", "--allow-subscribe", "general", "--allow-publish", "general");
  const wrongUid = mintLifecycleUid();
  await refused("wrong-uid", allowed.file, wrongUid, new RegExp(`does not grant inbox access for lifecycle ${wrongUid}[\\s\\S]*lifecycle UID.*mint`));
  const other = await mint("other_channel", "--allow-subscribe", "review.>");
  await refused("other-channel", other.file, other.uid, /does not grant read access to #general[\s\S]*--allow-subscribe general/);

  async function joins(name: string, file: string, uid: string, channel: string) {
    const run = cli("join", "--space", space, "--creds", file, "--lifecycle-uid", uid, "--name", name, `--channel=${channel}`);
    await until(() => run.output().includes("holding presence") || run.proc.exitCode !== null);
    check(`${name}: matching lifecycle and read grant join successfully`, run.proc.exitCode === null && run.output().includes("holding presence"), run.output());
    await killAndAwaitExit(run.proc);
    await run.exited;
  }

  // #10691: the missing read-grant refusal's Next is a complete owner mint that writes a private
  // file for the guest (space + --out), not a standing credential under the space's project.
  {
    const denied = cli("join", "--space", space, "--creds", empty.file, "--lifecycle-uid", empty.uid, "--name", "no_read_fix", "--channel", "general");
    const code = await denied.exited;
    const out = denied.output();
    const advice = /`cotal auth mint (<name> [^`]+)`/.exec(out)?.[1];
    assert.ok(advice?.includes(`--provision --allow-subscribe general --space ${space} --no-persona --out <file>`), out);
    check("no-read: the remedy mints to a private file in the named space", code === 2 && /Code: +PERMISSION_DENIED/.test(out), out);
    const granted = join(dir, "no-read-repair.creds");
    const repair = cli("auth", "mint", ...advice!.split(" ").map((arg) => arg === "<name>" ? "no_read_repair" : arg === "<file>" ? granted : arg));
    check("no-read: the printed remedy mints a private file the guest can join with", await repair.exited === 0 &&
      new RegExp(`Private file: +${granted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(repair.output()), repair.output());
    const grantedUid = /^\s*Lifecycle:\s+(\S+)/m.exec(repair.output())?.[1];
    assert.ok(grantedUid && grantedUid !== empty.uid, repair.output());
    check("no-read: the remedy writes no standing credential under the label", !existsSync(join(project, ".cotal", "auth", "creds", `space.${Buffer.from(space).toString("hex")}`, "no_read_repair.creds")), repair.output());
    await joins("no-read-repair", granted, grantedUid, "general");
  }
  const truncated = join(dir, "truncated.creds");
  writeFileSync(truncated, readFileSync(other.file, "utf8").split("\n").slice(0, 2).join("\n") + "\n", { mode: 0o600 });
  const absent = join(dir, "absent.creds");
  for (const [kind, file, exitCode, code, diagnosis, firstStep, channel, subscribe] of [
    ["truncated", truncated, 1, "SCHEMA_INVALID", "no complete NATS user JWT block", "pass the complete credential file", "review.code", "--allow-subscribe review.code"],
    ["absent", absent, 2, "TARGET_NOT_FOUND", `creds file not found: ${absent}`, "check the path", "review.code", "--allow-subscribe review.code"],
    ["dash_channel", absent, 2, "TARGET_NOT_FOUND", `creds file not found: ${absent}`, "check the path", "-general", "--allow-subscribe=-general"],
  ] as const) {
    const attempt = cli("join", "--space", space, "--creds", file, "--lifecycle-uid", other.uid, `--channel=${channel}`);
    const status = await attempt.exited;
    const output = attempt.output();
    check(`${kind} file: join diagnoses the file and explains how to pair the replacement`, status === exitCode &&
      new RegExp(`Code: +${code}`).test(output) && output.includes(diagnosis) && output.includes(firstStep) &&
      output.includes("--lifecycle-uid set to the new UID that mint reports"), output);
    const advice = /`cotal auth mint (<name> [^`]+)`/.exec(output)?.[1];
    assert.ok(advice && advice.includes(`--provision ${subscribe} --space ${space} --no-persona --out <file>`), output);
    const repaired = join(dir, `${kind}-repair.creds`);
    const mint = cli("auth", "mint", ...advice.split(" ").map((arg) => arg === "<name>" ? `${kind}_repair` : arg === "<file>" ? repaired : arg));
    check(`${kind} file: the suggested command mints a replacement`, await mint.exited === 0, mint.output());
    const replacementUid = /^\s*Lifecycle:\s+(\S+)/m.exec(mint.output())?.[1];
    assert.ok(replacementUid && replacementUid !== other.uid, mint.output());
    await joins(`${kind}-repair`, repaired, replacementUid, channel);
  }

  const foreign = join(dir, "foreign.creds"), foreignUid = mintLifecycleUid();
  const foreignAuth = await createSpaceAuth("elsewhere");
  writeFileSync(foreign, await mintCreds(foreignAuth, newIdentity(), "agent", {
    lifecycleUid: foreignUid, allowSubscribe: ["general"], allowPublish: ["general"], role: "reviewer",
  }), { mode: 0o600 });
  const foreignRoot = join(dir, "elsewhere");
  mkdirSync(foreignRoot);
  const foreignServer = `nats://127.0.0.1:${await freePort()}`;
  recordMesh({ space: "elsewhere", server: foreignServer, root: foreignRoot, mode: "auth", ts: new Date().toISOString() });
  const foreignArgs = ["join", "--creds", foreign, "--lifecycle-uid", foreignUid, "--name", "foreign"];
  const foreignEmpty = join(dir, "foreign-empty.creds");
  const foreignWildcard = join(dir, "foreign-wildcard.creds");
  for (const [file, read] of [[foreignEmpty, []], [foreignWildcard, ["review.>"]]] as const) {
    writeFileSync(file, await mintCreds(foreignAuth, newIdentity(), "agent", {
      lifecycleUid: foreignUid, allowSubscribe: [...read], allowPublish: [],
    }), { mode: 0o600 });
  }
  for (const [name, file, channel, flags] of [
    ["cross_repair", foreign, "general", "--allow-subscribe general --allow-publish general --role reviewer"],
    ["cross_read_only", foreignEmpty, "general", "--allow-subscribe general --allow-publish ''"],
    ["cross_dash", foreignEmpty, "-general", "--allow-subscribe=-general --allow-publish ''"],
    ["cross_wildcard", foreignWildcard, "review.code", "--allow-subscribe 'review.>' --allow-publish ''"],
  ] as const) {
    const rejected = cli("join", "--creds", file, "--lifecycle-uid", foreignUid, "--name", name, "--space", space, `--channel=${channel}`);
    const code = await rejected.exited;
    const out = rejected.output();
    check(`${name}: wrong-space join names both spaces and how to use the original file`, code === 2 &&
      /Code: +PERMISSION_DENIED/.test(out) && out.includes(`Space:   ${space}`) &&
      out.includes(`is a credential for space "elsewhere", not "${space}"`) && out.includes("use it with --space elsewhere"), out);
    const replacementArgs = /`(?:pnpm )?cotal auth mint (<label> [^`]+)`/.exec(out)?.[1];
    assert.ok(replacementArgs?.includes(`--space ${space} --provision ${flags} --no-persona`), out);
    check(`${name}: the remedy names the owner-approved read grant and lifecycle pairing`,
      out.includes(`ask the owner of "${space}" to mint a replacement with read access to the landing channel`) &&
      out.includes("join with the lifecycle UID that mint reports"), out);
    const crossRepair = join(dir, `${name}.creds`);
    const crossMint = cli("auth", "mint", ...replacementArgs!.split(" ").map((arg) => arg === "<label>" ? name : arg === "<file>" ? crossRepair : arg.replace(/^'|'$/g, "")));
    check(`${name}: the printed remedy mints a replacement`, await crossMint.exited === 0, crossMint.output());
    const crossUid = /^\s*Lifecycle:\s+(\S+)/m.exec(crossMint.output())?.[1];
    assert.ok(crossUid && crossUid !== foreignUid, crossMint.output());
    await joins(name, crossRepair, crossUid, channel);
  }

  // Use the broker's exact numeric address in the link so DNS and address family cannot change the result.
  const wrongLink = cli(...foreignArgs, "--link", `${broker.servers.replace(/^nats:/, "cotal:")}/elsewhere`);
  check("a link to the wrong broker reports the registered address and how to drop the link", await wrongLink.exited === 2 &&
    /Code: +PERMISSION_DENIED/.test(wrongLink.output()) && wrongLink.output().includes(`registered here at ${foreignServer}`) &&
    wrongLink.output().includes("--space elsewhere without --link"), wrongLink.output());
  const unnamed = cli(...foreignArgs, "--server", broker.servers);
  check("a broker without a named target does not get a guessed replacement space", await unnamed.exited === 2 &&
    unnamed.output().includes('is a credential for space "elsewhere"') && !/Space:|auth mint/.test(unnamed.output()), unnamed.output());

  await joins("allowed", allowed.file, allowed.uid, "general");
  const legacy = await mint("legacy", "--allow-subscribe", "ext.fixture.issue");
  await joins("legacy", legacy.file, legacy.uid, "ext.fixture.issue");
  // Read grants alone suffice for joining, and wildcard coverage must not be mistaken for denial.
  await joins("wildcard", other.file, other.uid, "review.code");
  const unpaired = cli("join", "--space", space, "--creds", allowed.file);
  await until(() => unpaired.proc.exitCode !== null);
  check("missing lifecycle explains pairing and the provisioning mint", await unpaired.exited === 1 && /lifecycle-paired/.test(unpaired.output()) && /--lifecycle-uid/.test(unpaired.output()) && /auth mint.*--provision/.test(unpaired.output()), unpaired.output());

  // #7531: observer and admin credentials refuse PERMISSION_DENIED (exit 2) before lifecycle pairing or binding,
  // naming the required provisioned agent credential rather than demanding --lifecycle-uid, blaming delivery, or printing dm-durable-missing.
  for (const profile of ["observer", "admin"] as const) {
    const profFile = join(dir, `${profile}.creds`);
    const minted = cli("auth", "mint", `fixed_${profile}`, "--space", space, "--profile", profile, "--out", profFile);
    await until(() => minted.proc.exitCode !== null);
    check(`#7531 fixture: auth mint --profile ${profile} succeeds`, await minted.exited === 0, minted.output());
    for (const [label, extra] of [["without --lifecycle-uid", []], ["with --lifecycle-uid", ["--lifecycle-uid", wrongUid, "--channel", "general"]]] as const) {
      const attempt = cli("join", "--space", space, "--creds", profFile, "--name", `try_${profile}`, ...extra);
      await until(() => attempt.proc.exitCode !== null);
      const code = await attempt.exited;
      const out = attempt.output();
      check(`#7531: ${profile} credential ${label} refuses PERMISSION_DENIED naming agent mint`,
        code === 2 &&
          /Code: +PERMISSION_DENIED/.test(out) &&
          out.includes(`an ${profile}-profile credential cannot join as a mesh participant`) &&
          out.includes("cotal auth mint <name> --provision --allow-subscribe general --out <file>") &&
          !/lifecycle-paired|DELIVERY DAEMON|dm-durable-missing/i.test(out),
        out);
    }
  }
  const unprovisioned = join(dir, "unprovisioned.creds");
  const mintOnly = cli("auth", "mint", "unprovisioned", "--space", space, "--allow-subscribe", "general,review.>", "--allow-publish", "general", "--out", unprovisioned);
  check("mint without provisioning succeeds", await mintOnly.exited === 0, mintOnly.output());
  const uid = /^\s*Lifecycle:\s+(\S+)/m.exec(mintOnly.output())?.[1];
  assert.ok(uid, "mint did not report its lifecycle UID");
  const missing = cli("join", "--space", space, "--creds", unprovisioned, "--lifecycle-uid", uid, "--name", "unprovisioned", "--channel", "review.code");
  const missingCode = await missing.exited;
  check("unprovisioned join names lifecycle and provisioning remedy", missingCode === 2 && /TARGET_NOT_FOUND/.test(missing.output()) && missing.output().includes(uid) && /auth mint.*--provision/.test(missing.output()), missing.output());
  check("unprovisioned join hides raw durable error", !/dm-durable-missing|DmDurableMissingError/.test(missing.output()), missing.output());
  const command = /`cotal auth mint (<name> --provision [^`]+)`/.exec(missing.output())?.[1];
  assert.ok(command?.includes("--allow-subscribe review.code"), missing.output());
  const replacement = join(dir, "replacement.creds");
  const repair = cli("auth", "mint", ...command!.split(" ").map((arg) => arg === "<name>" ? "replacement" : arg === "<file>" ? replacement : arg));
  check("the exact missing-inbox remedy mints a replacement for the chosen channel", await repair.exited === 0, repair.output());
  const repairedUid = /^\s*Lifecycle:\s+(\S+)/m.exec(repair.output())?.[1];
  assert.ok(repairedUid, repair.output());
  await joins("replacement", replacement, repairedUid, "review.code");
  check("the remedy explains how to preserve additional grants", missing.output().includes("replace `--allow-subscribe review.code` with `--identity <original-file>`"), missing.output());

  function terminal(name: string, file: string, uid: string, channel = "general", address = ["--space", space]) {
    const terminalEnv = { ...env };
    delete terminalEnv.COTAL_NO_PROMPT;
    const proc = cotalPty(["join", ...address, "--creds", file, "--lifecycle-uid", uid, "--name", name, "--channel", channel], {
      cwd: project, env: Object.fromEntries(Object.entries(terminalEnv).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    });
    terminals.add(proc);
    let text = "", code: number | undefined;
    proc.onData((chunk) => { text += chunk; });
    proc.onExit((result) => { code = result.exitCode; terminals.delete(proc); });
    return { proc, output: () => clean(text), code: () => code };
  }
  const readOnly = await mint("read_only", "--allow-subscribe", "general");
  const reader = terminal("reader", readOnly.file, readOnly.uid);
  await until(() => reader.output().includes("Commands:") || reader.code() !== undefined);
  check("read-only join does not invite broadcasting", /read-only.*#general/i.test(reader.output()) && !reader.output().includes("Type to broadcast"), reader.output());
  reader.proc.write("read-only forbidden post\r");
  await until(() => reader.output().includes("nothing was sent") || reader.code() !== undefined);
  check("read-only broadcast names missing publish grant and mint remedy", /--allow-subscribe general.*--allow-publish general/.test(reader.output()) && !/Permissions Violation/.test(reader.output()), reader.output());
  reader.proc.write("/who\r");
  await until(() => reader.output().includes("Roster:"));
  check("read-only session keeps roster command available", reader.code() === undefined, reader.output());

  const writer = terminal("writer", allowed.file, allowed.uid);
  await until(() => writer.output().includes("Commands:") || writer.code() !== undefined);
  check("publish-capable join advertises broadcasting", writer.output().includes("Type to broadcast"), writer.output());
  writer.proc.write("permitted writer post\r");
  await until(() => reader.output().includes("permitted writer post"));
  check("writer post reaches read-only reader", /#general writer.*permitted writer post/.test(reader.output()), reader.output());
  const history = cli("history", "general", "--space", space);
  check("history read succeeds", await history.exited === 0, history.output());
  check("only authorized broadcast is stored", history.output().includes("permitted writer post") && !history.output().includes("read-only forbidden post"), history.output());
  reader.proc.write("/dm writer hello privately\r");
  await until(() => writer.output().includes("hello privately"));
  check("read-only reader can still send a DM", /\(DM\).*reader.*hello privately/.test(writer.output()), writer.output());
  reader.proc.write("/quit\r");
  writer.proc.write("/quit\r");
  await until(() => reader.code() !== undefined && writer.code() !== undefined);
  check("both interactive sessions quit successfully", reader.code() === 0 && writer.code() === 0);

  const family = await mint("family", "--allow-subscribe", "review.>", "--allow-publish", "review.code");
  const follower = terminal("follower", family.file, family.uid, "review.>");
  await until(() => follower.output().includes("Commands:") || follower.code() !== undefined);
  check("family join announces that broadcasts need a concrete channel", follower.output().includes("Broadcasts need a concrete channel") && !follower.output().includes("Type to broadcast"), follower.output());
  follower.proc.write("not a broadcast target\r");
  await until(() => follower.output().includes("Nothing was sent.") || follower.code() !== undefined);
  check("broadcast to a family is refused without suggesting a credential change", follower.output().includes("Nothing was sent.") && !follower.output().includes("auth mint"), follower.output());
  follower.proc.write("/quit\r");
  await until(() => follower.code() !== undefined);
  check("interactive family join quits successfully", follower.code() === 0, follower.output());
  emitSentinel({ passed, failed: 0 });
} finally {
  for (const terminal of terminals) terminal.kill();
  for (const child of children) await killAndAwaitExit(child);
  await daemon?.stop();
  await broker.stop();
  rmSync(dir, { recursive: true, force: true });
}
