/**
 * SECRET-STORE SEAM smoke (control-surface v0.4, Lane B finding 2) — the manager has ONE
 * `SecretStore` (`this.secrets`, the injected `ManagerOptions.secretStore` or the workspace FS
 * default). Every credential the manager reads, writes, or deletes MUST go through it.
 *
 * Four sites bypassed the seam and built their own `workspaceSecretStore(this.workspaceRoot)`:
 * the managed-cred renewal scan, the static-resume seed recovery, the retirement cleanup, and the
 * managed-cred re-sign. On a workstation the two stores happen to be the same object graph, so
 * nothing looks wrong; against ANY injected store (a hosted KMS/Vault adapter, which is the whole
 * point of the seam) the manager renews from a store it never reads, and a retired agent's
 * credential is never removed from the configured backend.
 *
 * The probe is a RECORDING PROXY over the real FS store, injected as `secretStore`. Behaviour is
 * byte-identical to today's default — the only observable is WHICH accesses arrived at the seam.
 * The lifecycle below is real: a real broker, real auth, a real spawn, the real renewal pass, the
 * real re-sign, the real retirement. Each check asserts the seam saw the access AND that the
 * access really happened (the file moved / the row landed), so a check can never pass by the
 * access simply not occurring.
 *
 * Run: pnpm smoke:secret-store-seam   (needs nats-server + node on PATH; boots its own broker)
 */
import { spawn as spawnProc, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSpaceAuth, inspectCredHealth, isReachable, mintCreds, mintLifecycleUid, newIdentity,
  principalKey, registry, serveIssuanceGateKv, serverConfig, setupSpaceStreams, DEV_OWNER,
  type AgentHandle, type Connector, type LaunchSpec, type Presence, type SecretStore,
} from "@cotal-ai/core";
import { authDir, deliveryCredsKey, saveSpaceAuth, workspaceSecretStore, agentSecretKeyForFile } from "@cotal-ai/workspace";
import { Manager } from "../src/manager.js";
import { MANAGER_ENDPOINT } from "../src/manager-service-contract.js";
import { bootDeliveryDaemon, type DeliveryDaemon } from "./_boot-delivery.js";
import { SMOKE_BROKER_TOKEN, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra !== undefined ? JSON.stringify(extra) : ""); }
};

/** The seam probe: a real store that records every access that reaches it. */
interface Access { op: "get" | "put" | "create" | "delete"; key: string }
function recordingStore(inner: SecretStore): SecretStore & { seen: Access[]; sawSince(from: number, op: Access["op"], key: string): boolean } {
  const seen: Access[] = [];
  return {
    seen,
    sawSince: (from, op, key) => seen.slice(from).some((a) => a.op === op && a.key === key),
    async get(key) { seen.push({ op: "get", key }); return inner.get(key); },
    async put(key, value) { seen.push({ op: "put", key }); return inner.put(key, value); },
    async create(key, value) { seen.push({ op: "create", key }); return inner.create(key, value); },
    async delete(key) { seen.push({ op: "delete", key }); return inner.delete(key); },
  };
}

const PORT = await freePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const space = `secseam-${mintLifecycleUid().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const dir = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}secseam-`));
const prevHome = process.env.COTAL_HOME;
process.env.COTAL_HOME = join(dir, "home");
mkdirSync(process.env.COTAL_HOME, { recursive: true });
const workspaceRoot = join(dir, "ws");
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
saveSpaceAuth(authDir(workspaceRoot), auth);
writeFileSync(
  join(workspaceRoot, ".cotal", "agents", "worker.md"),
  `---\nname: worker\nrole: worker\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nbody\n`,
);
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));

const kids: ChildProcess[] = [];
const srv = spawnProc("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
teardownOnSignal(srv);
kids.push(srv);
let mgr: InstanceType<typeof Manager> | undefined;
let delivery: DeliveryDaemon | undefined;

const store = recordingStore(workspaceSecretStore(workspaceRoot));
process.env.COTAL_SECRET_STORE = `fs:${workspaceRoot}`;

try {
  let up = false;
  for (let i = 0; i < 60; i++) { if (await isReachable(SERVERS)) { up = true; break; } await wait(200); }
  if (!up) throw new Error(`auth nats-server did not come up on ${PORT}`);
  await setupSpaceStreams({ servers: SERVERS, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  // Section D drives a REAL static retirement of an agent that really minted credentials, so SPEC
  // 13.1's terminal barrier really requires "cluster-verified eviction of every revoked credential's
  // live connections" here — the ledger names a holder. Without the daemon serving the
  // `ctl.delivery-admin` rail the barrier fails closed (correctly) and the retirement never reaches
  // the teardown this suite is about. Boot the shipped daemon rather than weaken the barrier.
  delivery = await bootDeliveryDaemon({
    space, servers: SERVERS, auth,
    reloadStoreIdentity: { kind: "injected", coordinate: process.env.COTAL_SECRET_STORE! },
  });

  mgr = new Manager({ space, servers: SERVERS, runtime: "pty", workspaceRoot, secretStore: store });
  // A fake runtime + connector: nothing launches, the credential lifecycle is fully real.
  const fakeSession = { cols: 80, rows: 24, backlog: () => Buffer.alloc(0), onData: () => () => {}, onExit: () => () => {}, write: () => {}, resize: () => {} };
  const fakeHandle = (name: string): AgentHandle => ({ name, kind: "fake", status: () => "running", stop: () => {}, interrupt: () => {}, attach: () => fakeSession });
  (mgr as unknown as { runtime: { kind: string; spawn: (n: string, s: LaunchSpec) => AgentHandle } }).runtime = { kind: "fake", spawn: (name) => fakeHandle(name) };
  (mgr as unknown as { ep: Record<string, unknown> }).ep = {
    ref: () => ({ id: "smoke-mgr" }), on: () => {}, off: () => {},
    waitForPresenceSnapshot: () => Promise.resolve(),
    getRoster: (): Presence[] =>
      [...(mgr as unknown as { agents: Map<string, { id: string; name: string; lifecycleUid: string }> }).agents.values()].map(
        (a): Presence => ({ card: { id: principalKey(DEV_OWNER, a.id).key, name: a.name, role: "worker", kind: "agent", description: "", tags: [] }, status: "idle", lifecycleUid: a.lifecycleUid, ts: 0 }),
      ),
  };
  const con: Connector = { kind: "connector", name: "smoke-ss", requires: ["node"], buildLaunch: () => ({ command: "true", args: [], env: {} }) };
  registry.register(con);

  await mgr.start();
  // Readiness is presence convergence of a REAL connector process; nothing launches here (fake
  // runtime), so it is stubbed after start. Orthogonal to the seam under test — the credential
  // mint / materialize / renew / teardown path below is entirely real.
  (mgr as unknown as { awaitReadiness(): Promise<{ ok: true }> }).awaitReadiness = async () => ({ ok: true });
  const M = mgr as unknown as {
    agents: Map<string, { id: string; name: string; lifecycleUid: string; seed?: string; terminalizing?: boolean; secretPaths?: { creds?: string } }>;
    renewDaemonCreds(): Promise<void>;
    renewManagedStaticCred(a: unknown): Promise<void>;
    retirement: {
      deprovision(a: { id: string; name: string; lifecycleUid: string; secretPaths?: { creds?: string } }): Promise<void>;
      retiring: Map<string, unknown>;
    };
    namesCapacity: {
      freeSlot(a: unknown, floor: boolean, cause: import("../src/manager.js").FreeSlotCause): void;
    };
  };

  const spawned = await mgr.startAgent({ name: "worker", agent: "smoke-ss", events: false });
  check("fixture: the agent spawned with a materialized static credential", spawned.ok === true, spawned);
  const a = M.agents.get("worker")!;
  const credsPath = a.secretPaths?.creds;
  check("fixture: the spawn recorded a credential path", typeof credsPath === "string" && existsSync(credsPath), credsPath);
  const credKey = agentSecretKeyForFile(credsPath!, space);

  // ── SITE renewManagedStaticCred: the re-sign must WRITE through the seam ──────────────────────
  console.log("A. the managed-cred re-sign writes through the injected store");
  {
    await wait(1100); // JWT iat is second-granular; step past the boundary so the re-sign is real
    const before = store.seen.length;
    const fileBefore = readFileSync(credsPath!, "utf8");
    await M.renewManagedStaticCred(a);
    const fileAfter = readFileSync(credsPath!, "utf8");
    check("the re-sign really happened (the credential file changed)", fileAfter !== fileBefore);
    check("the renewed credential was PUT through the injected store", store.sawSince(before, "put", credKey), store.seen.slice(before));
  }

  // ── SITE renewCredentials: the managed-cred renewal scan must READ through the seam ───────────
  console.log("B. the renewal pass reads the managed credential through the injected store");
  {
    const before = store.seen.length;
    await M.renewDaemonCreds();
    check("the renewal pass READ the managed credential through the injected store (a scan that reads a different store silently renews nothing)",
      store.sawSince(before, "get", credKey), store.seen.slice(before).filter((x) => x.op === "get"));
  }

  console.log("B.2. a refused delivery renewal claim leaves manager credentials eligible for renewal");
  {
    const manager = mgr;
    const serving = manager["servePlane"].serviceServe;
    if (!serving || !a.seed) throw new Error("fixture needs serve and managed-static identities");
    const deliveryKey = deliveryCredsKey(space, { injected: true });
    const stagedDelivery = await mintCreds(auth, newIdentity(), "delivery", { expiresInSeconds: 30 });
    await store.put(deliveryKey, stagedDelivery);

    async function checkRenewal(label: string, ownsDeliveryRenewal: boolean): Promise<void> {
      const expiresAt = Math.floor(Date.now() / 1000) + 20;
      const stagedServe = await manager["withEndpointServeExecutor"](({ authKv }) =>
        mintCreds(auth, serving!.identity, "endpoint-serve", {
          endpointServe: serving!.grant,
          serveIssuance: serveIssuanceGateKv(authKv, space, {
            endpoint: MANAGER_ENDPOINT, instanceId: serving!.grant.instanceId,
          }),
          expiresAt,
        }));
      const stagedStatic = await mintCreds(auth, { id: a.id, seed: a.seed! }, "agent", {
        lifecycleUid: a.lifecycleUid, expiresAt,
      });
      serving!.creds = stagedServe;
      await store.put(credKey, stagedStatic);
      const renewAt = Math.max(inspectCredHealth(stagedServe).renewAt!, inspectCredHealth(stagedStatic).renewAt!);
      // A timer can end up to a millisecond early, which still reads as the second before.
      await wait(Math.max(0, renewAt * 1000 - Date.now() + 25));
      check(`${label}: both staged credentials are near expiry`,
        inspectCredHealth(stagedServe).state === "near-expiry" && inspectCredHealth(stagedStatic).state === "near-expiry");
      await M.renewDaemonCreds();
      check(`${label}: the manager's daemon renewal ownership is ${ownsDeliveryRenewal}`,
        manager["credentialRenewal"].daemonRenewalOwner === ownsDeliveryRenewal);
      const renewedStatic = await store.get(credKey);
      check(`${label}: the managed-static credential was renewed`,
        renewedStatic !== undefined && renewedStatic !== stagedStatic && inspectCredHealth(renewedStatic).state === "healthy");
      const renewedServe = serving!.creds;
      check(`${label}: the endpoint-serve credential was renewed`,
        renewedServe !== undefined && renewedServe !== stagedServe && inspectCredHealth(renewedServe).state === "healthy");
      check(`${label}: delivery credentials change only with daemon renewal ownership`,
        (await store.get(deliveryKey) !== stagedDelivery) === ownsDeliveryRenewal);
    }

    // The live holder keeps its lease but takes its admin responder off the rail.
    await delivery.ep.quiescePlane3();
    try {
      await checkRenewal("refused claim", false);
    } finally {
      await delivery.ep.rearmPlane3();
    }
    await checkRenewal("shared store control", true);
  }

  // ── SITE launchPreparedResume: the adopted-credential seed recovery must READ through the seam ─
  console.log("C. the static-resume seed recovery reads the adopted credential through the injected store");
  {
    const before = store.seen.length;
    const entry = {
      space, name: "resumed", role: "worker",
      identity: { mode: "static" as const, id: a.id, lifecycleUid: a.lifecycleUid, credential: { kind: "file" as const, path: credsPath!, sha256: "" } },
      launch: {
        connector: "smoke-ss", runtime: "fake", cwd: process.cwd(),
        source: { kind: "persona" as const, ref: "worker", configPath: join(workspaceRoot, ".cotal", "agents", "worker.md"), configSha256: "" },
        allowSubscribe: ["general"],
      },
      dependencies: [], spawner: "smoke", startedAt: new Date().toISOString(),
    };
    const prepared = { spec: { command: "true", args: [], env: {} } };
    const resumed = await (mgr as unknown as { preservedResumeComponent: { launchPreparedResume(e: unknown, p: unknown, b: boolean): Promise<{ ok: boolean; error?: string }> } })
      .preservedResumeComponent.launchPreparedResume(entry, prepared, true);
    check("the resume path really ran (it adopted the credential and reported a launch outcome)", typeof resumed.ok === "boolean", resumed);
    check("the adopted credential was READ through the injected store (else the manager cannot recover the seed it renews from)",
      store.sawSince(before, "get", credKey), store.seen.slice(before).filter((x) => x.op === "get"));
    (mgr as unknown as { agents: Map<string, unknown> }).agents.delete("resumed");
  }

  // ── SITE driveStaticRetirement cleanup: the teardown must DELETE through the seam ─────────────
  console.log("D. the retirement teardown deletes the credential through the injected store");
  {
    const before = store.seen.length;
    M.namesCapacity.freeSlot(a, false, "process-exit");
    await M.retirement.deprovision({ id: a.id, name: a.name, lifecycleUid: a.lifecycleUid, secretPaths: a.secretPaths });
    for (let i = 0; i < 150 && M.retirement.retiring.has("worker"); i++) await wait(200);
    check("the teardown really happened (the credential file is gone)", !existsSync(credsPath!));
    check("the credential was DELETED through the injected store (else a retired agent's cred is left in the configured backend)",
      store.sawSince(before, "delete", credKey), store.seen.slice(before).filter((x) => x.op === "delete"));
  }

  console.log(`\nsecret-store-seam smoke: ${pass} passed, ${fail} failed`);
} finally {
  await mgr?.stop({ withAgents: true }).catch(() => {});
  await delivery?.stop();
  for (const k of kids) { k.kill("SIGKILL"); }
  await wait(200);
  if (prevHome === undefined) delete process.env.COTAL_HOME;
  else process.env.COTAL_HOME = prevHome;
}

process.exit(fail > 0 ? 1 : 0);
