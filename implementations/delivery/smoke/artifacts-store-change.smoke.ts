/**
 * A space changing artifact store, through the real delivery daemon (SPEC 13.23): a real nats-server,
 * real minted credentials, the reference direct store on loopback, the daemon started over an injected
 * store as a hosted composition starts it.
 *
 * Cells: `artifactHolders` answers from a fresh scan and counts every hold kind, a jetstream
 * reservation alone included; a binding that would orphan live artifacts is refused at the stage and
 * names the fix; a hot adoption over another location is refused and deletes nothing; a takeover of an
 * empty index removes the left store's rows with the marker last and records them first; a cut after
 * the pending record is finished at the next start under the record's identity, even with the binding
 * put back; a pending record with a hold refuses; an inconsistent index is served as before; material
 * its bind record does not vouch for refuses (other bytes, no record, a record of another store during a
 * switch); `serveState.proofFailed`; and no signed link in any log.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { Kvm, type KV } from "@nats-io/kv";
import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, ARTIFACTS_PUT_BEGIN_COMMAND, ARTIFACTS_PUT_CHUNK_COMMAND, ARTIFACTS_PUT_COMMIT_COMMAND,
  artifactAttachBucket, artifactPossessBucket, artifactReserveBucket, composeSpaceAuth, confirmAttach, CotalEndpoint, createBrokerAuth,
  createSpaceAccountAuth, DEV_OWNER, fetchArtifact, idFromCreds, isReachable, mintConnectionEvictorCreds, mintCreds, mintLifecycleUid,
  mintMembershipObserverCreds, newIdentity, liveKvEntries, provisionAgentDurables, putArtifact, registry, serverConfig, setupSpaceStreams, type SecretStore,
} from "@cotal-ai/core";
import {
  DAEMON_ENDPOINT_BOOTSTRAPS, askArtifactsEndpoint, bootstrapDaemonEndpoint,
  clearArtifactStoreBinding, connectionEvictorCredsKey, daemonEndpointKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey,
  artifactStoreMaterialKey, readArtifactStoreResidue, renewDaemonEndpoint, writeArtifactStoreBound, writeArtifactStoreResidue,
} from "@cotal-ai/workspace";
import {
  REFERENCE_DIRECT_STORE, REFERENCE_MATERIAL_KIND, referenceConfigId, referenceDirectStore, referenceOpenFacets, referenceServer, stopReferenceServers,
} from "@cotal-ai/reference-direct-store";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { startDeliveryService, type DeliveryServiceHandle } from "../src/index.js";
import { attachmentKey, sharePlace } from "../src/artifact-keys.js";
import { JETSTREAM_ARTIFACT_STORE } from "../src/stores/jetstream-name.js";
import { servedIndex, unfenced } from "./_artifact-index.js";
import { pickFreePort } from "./_free-port.js";
import { withRequestAccount } from "./_request-account.js";
import { bindReference, referenceBinding } from "./_reference-bind.js";

const EXPECTED_CELLS = 27;
const { check, finish, passed, failed } = createSuite();

class MemoryStore implements SecretStore {
  readonly values = new Map<string, string>();
  constructor(readonly identity: { kind: "injected"; coordinate: string }) {}
  async get(k: string) { return this.values.get(k); }
  async put(k: string, v: string) { this.values.set(k, v); }
  async create(k: string, v: string) { if (this.values.has(k)) return false; this.values.set(k, v); return true; }
  async delete(k: string) { this.values.delete(k); }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const refusal = async (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: Error) => `!${e.message}`);
const raw = (ep: CotalEndpoint, command: string, args: Record<string, unknown>) =>
  ep.invokeService(ARTIFACTS_ENDPOINT, command, args).then((r) => { if (!r.reply.ok) throw r.reply.error; return r.reply.data as Record<string, unknown>; });

// ---- the reference store: two locations, A and B ----
const rootA = mkdtempSync(join(tmpdir(), "chg-ref-a-")), rootB = mkdtempSync(join(tmpdir(), "chg-ref-b-"));
const A = { root: rootA, port: await pickFreePort() }, B = { root: rootB, port: await pickFreePort() };
const serverA = await referenceServer(A);
/** A second store name over the same kind of server, for a switch between two stores. */
const OTHER_STORE = "reference-direct-b";
registry.register({ ...referenceDirectStore, name: OTHER_STORE });

// ---- broker ----
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = await createBrokerAuth("artifacts-store-change");
const space = `artchg-${Date.now()}`;
const account = await createSpaceAccountAuth(broker, space);
const auth = composeSpaceAuth(broker, account);
const requestAccount = await withRequestAccount(broker, account, auth);
const brokerDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const confPath = join(brokerDir, "server.conf");
writeFileSync(confPath, serverConfig(broker, [account], { transport: { kind: "plaintext" }, port, storeDir: join(brokerDir, "js"), extraAccounts: requestAccount.extraAccounts }));
const nats = spawn("nats-server", ["-c", confPath], { stdio: "ignore" });
const release = teardownOnSignal(nats, brokerDir);
const daemonLog: string[] = [];
for (const k of ["log", "error", "warn"] as const) {
  const orig = console[k].bind(console);
  console[k] = (...a: unknown[]) => { daemonLog.push(a.map(String).join(" ")); orig(...a); };
}
let handle: DeliveryServiceHandle | undefined;
const endpoints: CotalEndpoint[] = [];
const conns: NatsConnection[] = [];

/** Bind as a provisioner writes it: the bind record over the exact bytes, then the material, the binding last. */
const bindTo = (store: SecretStore, settings: { root: string; port: number }) => bindReference(store, space, settings);

try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(servers); if (!up) await wait(200); }
  if (!up) throw new Error(`nats-server did not come up on ${port}`);
  const provisionerId = newIdentity();
  const provisioner = await mintCreds(auth, provisionerId, "provisioner");
  await setupSpaceStreams({ servers, space, creds: provisioner });
  const provisionerEp = new CotalEndpoint({ space, servers, creds: provisioner, channels: [], consume: false, registerPresence: false, watchPresence: false,
    card: { id: provisionerId.id, name: "provisioner", role: "provisioner", kind: "agent" } });
  provisionerEp.on("error", () => {});
  endpoints.push(provisionerEp);
  await provisionerEp.start();

  const store = new MemoryStore({ kind: "injected", coordinate: `memory:${space}` });
  await requestAccount.save(store);
  const composition = { injected: true as const };
  await store.put(deliveryCredsKey(space, composition), await mintCreds(auth, newIdentity(), "delivery"));
  await store.put(membershipObserverCredsKey(space, composition), await mintMembershipObserverCreds(auth, newIdentity()));
  await store.put(membershipRwCredsKey(space, composition), await mintCreds(auth, newIdentity(), "membership-rw"));
  await store.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(auth, newIdentity()));
  let gen = 0;
  /** Start the daemon and register `artifacts`; returns the registration's outcome, never throws. */
  const start = async (): Promise<string> => {
    await handle?.close().catch(() => {});
    handle = await startDeliveryService({
      context: { accountPublicKey: account.account.pub, lifecycleUid: `artchg-${++gen}` },
      space, servers, store, storeIdentity: store.identity, stateDir: join(brokerDir, `state-${gen}`), endpoints: [ARTIFACTS_ENDPOINT],
    });
    return refusal(bootstrapDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!()));
  };
  const ask = (op: "serveState" | "artifactHolders") => askArtifactsEndpoint({ space, servers, auth }, op) as Promise<Record<string, unknown>>;

  const channel = "work.chg";
  const agentOf = async (actor: string) => {
    const uid = mintLifecycleUid();
    const principal = { owner: DEV_OWNER, actor };
    await provisionAgentDurables(provisionerEp, { ...principal, lifecycleUid: uid }, { subscribe: [], allowSubscribe: [channel] });
    const id = newIdentity();
    const c = await mintCreds(auth, id, "agent", { principal, lifecycleUid: uid, allowSubscribe: [channel], allowPublish: [channel], capabilities: [ARTIFACTS_CAPABILITY] });
    const ep = new CotalEndpoint({ space, servers, creds: c, lifecycleUid: uid, channels: [], allowSubscribe: [channel], watchChannels: false, watchPresence: false, registerPresence: false,
      card: { id: id.id, owner: DEV_OWNER, actor, name: actor, kind: "agent" } });
    ep.on("error", () => {});
    endpoints.push(ep);
    await ep.start();
    return ep;
  };
  const share = async (ep: CotalEndpoint, bytes: Uint8Array) => {
    const put = await putArtifact(ep, bytes, { name: "f.bin", mediaType: "application/octet-stream" });
    const posted = await ep.multicastWithAck("f", { channel, parts: [{ kind: "artifact", name: "f.bin", mediaType: "application/octet-stream", digest: put.digest, size: put.size }] });
    await confirmAttach(ep, { digest: put.digest, channel, seq: posted.seq });
    return put;
  };
  // The index, on the sweeper credential, for planting and reading rows as a hand edit would.
  const sweeperCreds = await mintCreds(auth, newIdentity(), "artifact-sweeper");
  const nc = await connect({ servers, authenticator: credsAuthenticator(new TextEncoder().encode(sweeperCreds)), inboxPrefix: `_INBOX_${idFromCreds(sweeperCreds)}` });
  conns.push(nc);
  const kvm = new Kvm(nc);
  const kv: Record<"attach" | "possess" | "reserve", KV> = {
    attach: await kvm.open(artifactAttachBucket(space)), possess: await kvm.open(artifactPossessBucket(space)), reserve: await kvm.open(artifactReserveBucket(space)),
  };
  const keys = async (b: KV, filter = ">") => { const out: string[] = []; for await (const k of await b.keys(filter)) out.push(k); return out.sort(); };
  // The sweeper credential scans; it holds no keyed read.
  const marker = async () => {
    const live = await liveKvEntries(kv.possess, "=g.current");
    return live[0]?.json<{ configId: string; generation: string }>();
  };
  /** Every artifacts entry but the two that hold keys (the credentials, and the NATS creds). */
  const snapshot = () => JSON.stringify([...store.values.entries()].filter(([k]) => k.includes("/endpoints/artifacts/") && !k.endsWith(".creds")).sort());

  // ---- jetstream first: a live artifact and a reservation alone ----
  const firstUp = await start();
  const alice = await agentOf("alice"), bob = await agentOf("bob");
  const js1 = await share(alice, randomBytes(30_000));
  const resvOnly = randomBytes(9000);
  {
    const b = await raw(bob, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "r", mediaType: "x/y", size: resvOnly.length, digest: sha(resvOnly) });
    await raw(bob, ARTIFACTS_PUT_CHUNK_COMMAND, { uploadId: b.uploadId, seq: 0, data: Buffer.from(resvOnly).toString("base64") });
    await raw(bob, ARTIFACTS_PUT_COMMIT_COMMAND, { uploadId: b.uploadId });
  }
  const h1 = await ask("artifactHolders");
  check("artifactHolders on jetstream: no marker, consistent, and it counts the attachment and a reservation with no attachment",
    firstUp === "ok" && h1.marker === null && h1.consistent === true && (h1.live as number) >= 2 && h1.serving === "jetstream", { firstUp, h1 });

  // ---- a binding to a direct store over live jetstream artifacts: refused at the stage, naming unbind ----
  await bindTo(store, A);
  const refusedUp = await start();
  const sState = await ask("serveState");
  const hRefused = await ask("artifactHolders");
  check("a binding to a direct store over live jetstream artifacts is refused at the stage and names `cotal artifacts store unbind`; the rest of the daemon serves",
    refusedUp !== "ok" && /would make them unreachable/.test(refusedUp) && /cotal artifacts store unbind --space/.test(refusedUp) && sState.bound === false, { refusedUp, sState });
  check("after a refused stage, artifactHolders still answers from a fresh scan and carries the refusal",
    hRefused.marker === null && (hRefused.live as number) >= 2 && hRefused.serving === null && /would make them unreachable/.test(String(hRefused.refused)), hRefused);
  // Put it back as the refusal says.
  await clearArtifactStoreBinding(store, space);
  const back = await start();
  const stillThere = await fetchArtifact(alice, js1.digest, channel).then((r) => sha(r.bytes), (e: Error) => `!${e.message}`);
  check("unbinding as named serves again, and the jetstream artifact is readable", back === "ok" && stillThere === js1.digest, { back, stillThere });

  // ---- an inconsistent index (a row of the service's own for another store) is served as before ----
  const strayKey = `=k.${"ab".repeat(32)}`;
  const strayRow = { uploadId: "0".repeat(32), epoch: "e", size: 1, name: "x", mediaType: "x/y", generation: "0".repeat(16), state: "kept" };
  await kv.possess.put(strayKey, JSON.stringify(strayRow));
  daemonLog.length = 0;
  const planted = await start();
  const hPlanted = await ask("artifactHolders");
  check("the same row written by anything but the service is not evidence of a second store: it is served past, logged as not used, and not counted",
    planted === "ok" && hPlanted.consistent === true && hPlanted.marker === null && hPlanted.live === h1.live && daemonLog.filter((l) => /1 value in space \S+'s artifact index is not used/.test(l)).length === 1, { planted, hPlanted });
  await (await servedIndex(nc, space, store, "f".repeat(64))).possess.put(strayKey, strayRow, unfenced);
  daemonLog.length = 0;
  const inc = await start();
  const hInc = await ask("artifactHolders");
  check("an index holding rows of two stores is served as before, logged once at start, and reported inconsistent; no marker is made for either",
    inc === "ok" && hInc.consistent === false && hInc.marker === null && (await marker()) === undefined && daemonLog.filter((l) => /holds rows of two stores/.test(l)).length === 1, { inc, hInc, lines: daemonLog.filter((l) => /two stores/.test(l)) });
  await kv.possess.delete(strayKey);

  // ---- every jetstream hold lapses; then a takeover to the direct store ----
  // A hold "lapses" here by its rows being removed, as the sweep removes them once their times pass.
  for (const k of await keys(kv.attach)) await kv.attach.delete(k);
  for (const k of await keys(kv.reserve)) await kv.reserve.delete(k);
  const before = { possess: (await keys(kv.possess)).length };
  await bindTo(store, A);
  daemonLog.length = 0;
  const took = await start();
  const residueA = await readArtifactStoreResidue(store, space);
  const afterTake = await keys(kv.possess);
  check("with nothing live, the bind to the direct store takes over: jetstream's rows go, the record says done with completed counts, and the daemon logs it",
    took === "ok" && afterTake.length === 0 && residueA !== undefined && residueA !== "does not parse" && residueA.state === "done" && residueA.left === "jetstream"
      && (residueA.completed?.possessions ?? 0) === before.possess && daemonLog.some((l) => /leaves jetstream; removing its index rows/.test(l)) && daemonLog.some((l) => /left jetstream; removed its index rows/.test(l)),
    { took, afterTake, residueA, before });
  const directA = await share(alice, randomBytes(40_000));
  const mA = await marker();
  check("the direct store then serves a put and a fetch and allocates its own marker", mA?.configId === referenceConfigId(A)
    && await fetchArtifact(bob, directA.digest, channel).then((r) => sha(r.bytes) === directA.digest, () => false), mA);
  const sBound = await ask("serveState");
  const hBound = await ask("artifactHolders");
  check("serveState on a bound direct store carries proofFailed (false after a passing bind), and artifactHolders carries no refusal while it serves",
    sBound.bound === true && (sBound.state as Record<string, unknown>).proofFailed === false && hBound.refused === undefined && hBound.serving === REFERENCE_DIRECT_STORE, { sBound, hBound });

  // The store fails its proof at start (its server answers nothing). The start proof is the bind proof: a store
  // that fails it is not served at all, so serveState is unbound with the proof's failure as the cause,
  // and a put-begin is refused because nothing serves. `proofFailed: true` is the daily proof's state on
  // a store already serving; the daemon's daily pass runs it a day after the bind, which the direct cuts
  // suite drives with a moved clock.
  {
    serverA.faults.stopped = true;
    const broken = await start();
    const sBroken = await ask("serveState");
    const hBroken = await ask("artifactHolders");
    const beginBroken = await refusal(raw(alice, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "x", mediaType: "x/y", size: 10, digest: sha(Buffer.alloc(10)), accept: ["link"] }));
    check("with the store unreachable at start, the bind proof fails: artifacts is not served, serveState names the proof failure, artifactHolders carries it as refused, and a put-begin is refused",
      broken !== "ok" && /do not prove/.test(broken) && sBroken.bound === false && /the last bind was refused: .*do not prove/.test(String(sBroken.cause))
        && /do not prove/.test(String(hBroken.refused)) && beginBroken !== "ok", { broken, sBroken, hBroken: hBroken.refused, beginBroken });
    serverA.faults.stopped = false;
    const restored = await start();
    const sRestored = await ask("serveState");
    const hRestored = await ask("artifactHolders");
    check("with the store back, the next start binds again: proofFailed false, no refusal, and the artifact reads",
      restored === "ok" && sRestored.bound === true && (sRestored.state as Record<string, unknown>).proofFailed === false && hRestored.refused === undefined
        && await fetchArtifact(bob, directA.digest, channel).then((r) => sha(r.bytes) === directA.digest, () => false), { restored, sRestored });
  }

  // ---- a hot adoption over another location: refused, nothing deleted ----
  const keysBefore = JSON.stringify([await keys(kv.possess), await keys(kv.reserve), await keys(kv.attach)]);
  await bindTo(store, B);
  const hot = await refusal(renewDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!()));
  const keysAfter = JSON.stringify([await keys(kv.possess), await keys(kv.reserve), await keys(kv.attach)]);
  const served = await fetchArtifact(bob, directA.digest, channel).then((r) => sha(r.bytes), (e: Error) => `!${e.message}`);
  check("a hot adoption over another location is refused, the last-good set keeps serving, and no index row is deleted",
    hot !== "ok" && keysBefore === keysAfter && served === directA.digest, { hot, served });

  // ---- a binding to location B at start while A holds live artifacts: refused, naming A ----
  const toB = await start();
  // The stored material is B's, so the refusal names A by its configId, and asks to bind it again.
  check("a start bound to another location while the first holds live artifacts is refused, naming the first by its configId",
    toB !== "ok" && /would make them unreachable/.test(toB) && toB.includes(referenceConfigId(A).slice(0, 12)) && /Bind the direct store/.test(toB)
      && !toB.includes(referenceConfigId(B).slice(0, 12)), toB);
  await bindTo(store, A);
  await start();

  // ---- material its bind record does not vouch for ----
  {
    const proofKey = daemonEndpointKey(space, ARTIFACTS_ENDPOINT, "store-proof.json");
    const materialKey = artifactStoreMaterialKey(space, REFERENCE_DIRECT_STORE, REFERENCE_MATERIAL_KIND);
    // A cut after the record of new bytes was written and before the bytes were: the record names
    // other bytes of the same location.
    const reformatted = JSON.stringify({ root: A.root, port: A.port }, null, 1);
    const { proof } = referenceBinding(A);
    const { directMaterialFingerprint } = await import("@cotal-ai/workspace");
    await store.put(proofKey, JSON.stringify({ ...proof, fingerprint: directMaterialFingerprint({ kinds: proof.kinds, entries: { [REFERENCE_MATERIAL_KIND]: reformatted } }) }));
    const mixed = await start();
    check("a cut after the bind record leaves material its record does not vouch for; the stage refuses and says to bind again, though both would prove",
      mixed !== "ok" && /is not the one last bound \(its bind record names other bytes\); bind the store again/.test(mixed), mixed);
    await bindTo(store, A);
    const repaired = await start();
    check("binding again repairs it and the daemon serves again", repaired === "ok", repaired);

    // Material written without a bind record is refused for a direct store.
    await store.delete(proofKey);
    const noRecord = await start();
    check("a direct store's material with no bind record is refused by name", noRecord !== "ok" && /it has no bind record/.test(noRecord), noRecord);

    // A switch from this store to another, cut after the other's record: the record cannot authorize
    // the store still bound, even though the material bytes are the same.
    const other = referenceBinding(A);
    await store.put(proofKey, JSON.stringify({ ...other.proof, store: OTHER_STORE }));
    const cut = await start();
    await writeArtifactStoreBound(store, space, { store: OTHER_STORE, entries: other.entries, proof: { ...other.proof, store: OTHER_STORE } });
    const completed = await start();
    await bindTo(store, A);
    const rebound = await start();
    check("a switch cut after the other store's record refuses the store still bound; completing the switch serves, and so does binding the first again",
      cut !== "ok" && new RegExp(`its bind record is for the ${OTHER_STORE} store`).test(cut) && completed === "ok" && rebound === "ok"
        && (await store.get(materialKey)) !== undefined, { cut, completed, rebound });
  }

  // ---- direct → jetstream once nothing is live: a cut after the pending record, with the binding put back ----
  for (const k of await keys(kv.attach)) await kv.attach.delete(k);
  for (const k of await keys(kv.reserve)) if (!k.startsWith("=u.") && !k.startsWith("=p.")) await kv.reserve.delete(k);
  const mBefore = (await marker())!;
  const planned = { possessions: (await keys(kv.possess, "*.*.*.*")).length, pointers: (await keys(kv.possess, "=k.*")).length, marker: 1 };
  // The cut: the daemon wrote its pending record and removed the pointers, then stopped. The operator
  // then put the binding back to the direct store before the next start.
  await writeArtifactStoreResidue(store, space, { at: new Date().toISOString(), left: "direct", configId: mBefore.configId, generation: mBefore.generation, state: "pending", planned });
  for (const k of await keys(kv.possess, "=k.*")) await kv.possess.delete(k);
  const resumed = await start();
  const residueB = await readArtifactStoreResidue(store, space);
  const mAfter = await marker();
  check("a takeover cut after its pending record is finished at the next start under the record's identity, even with the binding put back to the left store",
    resumed === "ok" && residueB !== undefined && residueB !== "does not parse" && residueB.state === "done" && residueB.configId === mBefore.configId
      && residueB.generation === mBefore.generation && mAfter === undefined, { resumed, residueB, mAfter });
  const again2 = await share(alice, randomBytes(20_000));
  const mNew = await marker();
  check("the store bound again starts a new generation, and the old one's objects stay in the store",
    mNew !== undefined && mNew.generation !== mBefore.generation && await fetchArtifact(bob, again2.digest, channel).then((r) => sha(r.bytes) === again2.digest, () => false)
      && serverA.list("objects/").some((o) => o.key.includes(`/${mBefore.generation}/`)), { mNew, mBefore });

  // ---- a pending record with a hold beside it: refused, nothing removed ----
  {
    const m = (await marker())!;
    await writeArtifactStoreResidue(store, space, { at: new Date().toISOString(), left: "direct", configId: m.configId, generation: m.generation, state: "pending", planned: { marker: 1 } });
    const snap = JSON.stringify([await keys(kv.possess), await keys(kv.attach)]);
    const held = await start();
    check("a pending record with a live hold refuses the stage and removes nothing",
      held !== "ok" && /changed while a store change was being finished/.test(held) && snap === JSON.stringify([await keys(kv.possess), await keys(kv.attach)]), held);
    await writeArtifactStoreResidue(store, space, { at: new Date().toISOString(), left: "direct", configId: m.configId, generation: m.generation, state: "done", planned: { marker: 1 }, completed: { marker: 1 } });
  }

  // ---- a pending record whose new store fails its proof: nothing is removed ----
  {
    for (const k of await keys(kv.attach)) await kv.attach.delete(k);
    for (const k of await keys(kv.reserve)) if (!k.startsWith("=u.") && !k.startsWith("=p.")) await kv.reserve.delete(k);
    const m = (await marker())!;
    await writeArtifactStoreResidue(store, space, { at: new Date().toISOString(), left: "direct", configId: m.configId, generation: m.generation, state: "pending", planned: { marker: 1 } });
    // The bound store no longer proves: material naming a port its server cannot listen on (the
    // broker's), bound as a provisioner would bind it.
    await bindTo(store, { root: A.root, port });
    const snap = JSON.stringify([await keys(kv.possess), await keys(kv.reserve), await keys(kv.attach)]);
    const failedProof = await start();
    const rec = await readArtifactStoreResidue(store, space);
    check("a pending store change whose bound store fails its proof removes nothing and stays pending",
      failedProof !== "ok" && /do not prove/.test(failedProof) && snap === JSON.stringify([await keys(kv.possess), await keys(kv.reserve), await keys(kv.attach)])
        && rec !== undefined && rec !== "does not parse" && rec.state === "pending", { failedProof, rec });
    // A record that does not parse: refused, so the left store's identity is not lost.
    await store.put(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, "store-residue.json"), "{not json");
    await bindTo(store, A);
    const unreadable = await start();
    check("a store-change record that does not parse refuses the stage and removes nothing",
      unreadable !== "ok" && /record does not parse/.test(unreadable) && snap === JSON.stringify([await keys(kv.possess), await keys(kv.reserve), await keys(kv.attach)]), unreadable);
    await writeArtifactStoreResidue(store, space, { at: new Date().toISOString(), left: "direct", configId: m.configId, generation: m.generation, state: "pending", planned: { marker: 1 } });
    const finished = await start();
    const done = await readArtifactStoreResidue(store, space);
    check("with the material fixed, the next start finishes the pending change",
      finished === "ok" && done !== undefined && done !== "does not parse" && done.state === "done" && (await marker()) === undefined, { finished, done });
  }

  // ---- an ended upload whose bytes the store did not let go: the space can still leave that store ----
  {
    await share(alice, randomBytes(10_000));
    const m = (await marker())!, own = await servedIndex(nc, space, store, m.configId);
    for (const k of await keys(kv.attach)) await kv.attach.delete(k);
    for (const k of await keys(kv.reserve)) if (!k.startsWith("=u.")) await kv.reserve.delete(k);
    const uploads = await own.reserve.live("=u.*"), ended = uploads[0]!, earlier = "1".repeat(16);
    await own.reserve.put(ended.key, { ...ended.json<object>(), left: true }, unfenced);
    await own.reserve.put(`=u.${"2".repeat(32)}`, { ...ended.json<object>(), left: true, generation: earlier }, unfenced);
    // Shares that are over, written for a store that the space left before: an earlier release did not remove them.
    const before = await servedIndex(nc, space, store, JETSTREAM_ARTIFACT_STORE), over = { confirmerLifecycleUid: "a", name: "f.bin", mediaType: "x/y", size: 1, createdAt: 0, pinned: false, share: { from: { owner: DEV_OWNER, actor: "alice" }, to: { owner: DEV_OWNER, actor: "bob", uid: "b" } } };
    await before.attach.put(attachmentKey(sharePlace("3".repeat(32)), sha(Buffer.from("lapsed"))), { ...over, state: "attached", expiresAt: 1 }, unfenced);
    await before.attach.put(attachmentKey(sharePlace("4".repeat(32)), sha(Buffer.from("ended"))), { ...over, state: "expired", expiresAt: Date.now() + 1_000_000 }, unfenced);
    const planted = (await keys(kv.attach)).length;
    const holders = await ask("artifactHolders"), from = daemonLog.length;
    await bindTo(store, B);
    const moved = await start();
    const rec = await readArtifactStoreResidue(store, space);
    const lines = daemonLog.slice(from).filter((l) => /leaves/.test(l));
    check("an ended upload that left bytes does not hold the space at its store: the store change removes its row, and names each generation in which bytes stay",
      holders.live === 0 && moved === "ok" && rec !== undefined && rec !== "does not parse" && rec.state === "done" && rec.generation === m.generation
        && rec.completed?.uploads === uploads.length + 1 && (await own.reserve.live("=u.*")).length === 0
        && serverA.list("objects/").some((o) => o.key.includes(`/${m.generation}/`)) && lines.some((l) => l.includes(m.generation)) && lines.some((l) => l.includes(earlier)),
      { holders, moved, rec, uploads: uploads.length, lines });
    const left = await keys(kv.attach);
    check("shares that are over and were written for an earlier store do not make the index one of two stores, and the store change removes them",
      planted === 2 && holders.consistent === true && left.length === 0, { planted, holders, left });
  }

  // ---- no link anywhere ----
  const leaks = (text: string) => /[?&]s=[A-Za-z0-9_-]{20}/.test(text) || text.includes(`127.0.0.1:${A.port}/o/`) || text.includes(`127.0.0.1:${B.port}/o/`);
  const log = daemonLog.join("\n"), entries = snapshot();
  // Every store space a stage opened is released: a refused or discarded candidate at once, a replaced
  // set after its successor installs, and the last set when the daemon closes.
  const whileServing = referenceOpenFacets();
  await handle?.close().catch(() => {});
  handle = undefined;
  check("every direct store space the daemon opened across these stages is closed: one while serving, none once the daemon closes",
    whileServing === 1 && referenceOpenFacets() === 0, { whileServing, after: referenceOpenFacets() });
  check("no signed link appears in the daemon's log or in any non-credential entry",
    !leaks(log) && !leaks(entries), { inLog: leaks(log), inEntries: leaks(entries), lines: daemonLog.length });
} catch (e) {
  check("the cell ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  for (const ep of endpoints) await ep.stop().catch(() => {});
  for (const c of conns) await c.close().catch(() => {});
  await handle?.close().catch(() => {});
  await release();
  await stopReferenceServers();
  rmSync(rootA, { recursive: true, force: true });
  rmSync(rootB, { recursive: true, force: true });
}
finish();
if (passed() + failed() !== EXPECTED_CELLS) { console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`); process.exitCode = 1; }
