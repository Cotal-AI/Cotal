/**
 * A crashed Manager takeover rolled back to the release before the holder-only cursor (design cells 2w2(a), 2w2(f)).
 *
 * This build leaves a Manager repair cursor saved mid-attempt, and, in (f), an unanswered publication note as a crash
 * between the note write and "jwt updated" leaves it. The base release's own reconciler, loaded from a built checkout
 * of that release, then repairs the gate: it must parse the cursor (no unknown field, no key fields), reopen by holder
 * eviction with no refusal, and leave the note in place.
 *
 * COTAL_BASE_CHECKOUT names that checkout, installed and built (`pnpm install && pnpm build`). Unset, the suite fails
 * and says so; it never skips.
 *
 * Run: COTAL_BASE_CHECKOUT=<dir> tsx implementations/manager/smoke/manager-cursor-rollback.smoke.ts   (needs nats-server)
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { Kvm, type KV } from "@nats-io/kv";
import {
  DEV_OWNER, createSpaceAuth, credsClaims, endpointRegistrationBarrier, epAuthBucket, epgateKey, evictDeniedPrincipals, isReachable,
  loadEndpointRepairCursor, mintConnectionEvictorCreds, mintCreds, mintLifecycleUid, mintMembershipObserverCreds, newIdentity,
  parseEndpointGate, principalKey, provisionEndpointGateOpen, recordsBucket, saveEndpointRepairCursor, serveIssuanceGateKv, serverConfig,
  setupSpaceStreams, standaloneConnectOpts, MEMBERSHIP_INBOX_PREFIX,
} from "@cotal-ai/core";
import { authDir, saveSpaceAuth, spaceSegment } from "@cotal-ai/workspace";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

const base = process.env.COTAL_BASE_CHECKOUT;
const baseCore = base ? join(base, "packages", "core", "dist", "index.js") : undefined;
if (!base || !existsSync(baseCore!)) {
  console.error(`✗ manager-cursor-rollback needs COTAL_BASE_CHECKOUT set to a built checkout of the release before this change; ${base ? `${baseCore} does not exist (run pnpm install && pnpm build there)` : "it is unset"}. This suite does not skip.`);
  process.exit(1);
}
type BaseCore = { reconcileEndpointGate: (opts: Record<string, unknown>) => Promise<{ reopenedAtGeneration: number }> };
const baseLib = (await import(pathToFileURL(baseCore!).href)) as BaseCore;
// The base release's scanners refuse a KV that is not its own `@nats-io/kv` Bucket (`instanceof`), so every bucket it
// is handed is dialled and opened through the transport and KV modules the base checkout's core resolves, never
// this checkout's.
const baseRequire = createRequire(baseCore!);
const baseKvm = (await import(pathToFileURL(baseRequire.resolve("@nats-io/kv")).href)) as { Kvm: new (nc: unknown) => { open(bucket: string): Promise<KV> } };
const baseTransport = (await import(pathToFileURL(baseRequire.resolve("@nats-io/transport-node")).href)) as {
  connect: (opts: Record<string, unknown>) => Promise<{ close(): Promise<void> }>;
  credsAuthenticator: (creds: Uint8Array) => unknown;
};
/** A connection and bucket from the base checkout's own modules. */
const baseBucket = async (creds: string, bucket: string): Promise<KV> => {
  // The reply inbox the product's own connect uses for these credentials: `_INBOX_<the credential's key>`.
  const nc = await baseTransport.connect({ servers: SERVERS, authenticator: baseTransport.credsAuthenticator(enc(creds)), inboxPrefix: `_INBOX_${credsClaims(creds).sub}`, maxReconnectAttempts: 0 });
  baseConns.push(nc);
  return new baseKvm.Kvm(nc).open(bucket);
};

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); }
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const enc = (s: string) => new TextEncoder().encode(s);
const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const space = `rollback-${randomUUID().slice(0, 8)}`;
const ENDPOINT = "manager";
const auth = await createSpaceAuth(space);
const observerCreds = await mintMembershipObserverCreds(auth, newIdentity());
const evictorCreds = await mintConnectionEvictorCreds(auth, newIdentity());
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const root = join(dir, "ws");
mkdirSync(authDir(root), { recursive: true });
saveSpaceAuth(authDir(root), auth);
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));
const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const release = teardownOnSignal(srv, dir);
const conns: NatsConnection[] = [];
const baseConns: { close(): Promise<void> }[] = [];

/** A frozen Manager family of two holders, and a holder-only cursor as this build saves it after verifying one. */
async function crashedTakeover(kv: KV, instanceId: string): Promise<string[]> {
  const a = principalKey(DEV_OWNER, newIdentity().id).key, b = principalKey(DEV_OWNER, newIdentity().id).key;
  await provisionEndpointGateOpen(kv, { endpoint: ENDPOINT, instanceId, principal: a });
  const gate = serveIssuanceGateKv(kv, space, { endpoint: ENDPOINT, instanceId });
  const now = Math.floor(Date.now() / 1000);
  for (const holder of [a, b]) {
    const key = newIdentity().id;
    await gate.stage({ credentialId: mintLifecycleUid(), credentialKey: key, iat: now, holderPrincipal: holder, endpoint: ENDPOINT, lifecycleUid: instanceId,
      sourceChain: ["root"], state: "active", exp: now + 3600, generation: 0, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0 });
  }
  const opId = mintLifecycleUid();
  const token = await endpointRegistrationBarrier(kv, space, { endpoint: ENDPOINT, instanceId, opId }).freeze((await gate.observe())!.revision);
  const holders = [a, b].sort();
  await saveEndpointRepairCursor(kv, ENDPOINT, instanceId, { v: 1, opId, freezeToken: token!, holders, verified: [holders[0]!] }, null);
  return holders;
}

try {
  for (let i = 0; i < 50 && !(await isReachable(SERVERS)); i++) await wait(200);
  await setupSpaceStreams({ servers: SERVERS, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const observer = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(observerCreds)), inboxPrefix: MEMBERSHIP_INBOX_PREFIX, maxReconnectAttempts: 0 });
  const evictor = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(evictorCreds)), maxReconnectAttempts: 0 });
  conns.push(observer, evictor);
  const execFor = async (instanceId: string) => {
    const nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "endpoint-serve-executor", { endpointServeExecutor: { endpoint: ENDPOINT, instanceId } }), tls: false }), maxReconnectAttempts: 0 });
    conns.push(nc);
    return new Kvm(nc).open(epAuthBucket(space));
  };
  const baseRecordsKv = await baseBucket(await mintCreds(auth, newIdentity(), "provisioner"), recordsBucket(space));
  const baseRepair = async (instanceId: string) => {
    const evicted: string[][] = [];
    const kv = await baseBucket(await mintCreds(auth, newIdentity(), "endpoint-serve-executor", { endpointServeExecutor: { endpoint: ENDPOINT, instanceId } }), epAuthBucket(space));
    try {
      const report = await baseLib.reconcileEndpointGate({
        kv, recordsKv: baseRecordsKv, space, endpoint: ENDPOINT, instanceId, probeHolder: async () => ({ state: "gone", detail: "cell" }), log: () => {},
        evictHolders: async (h: readonly string[]) => { evicted.push([...h]); return (await evictDeniedPrincipals(observer, evictor, auth.account.pub, h, { maxWaitMs: 1500, settleMs: 200, maxVerifyRounds: 3 })).map((r) => r.verifiedGone); },
      });
      return { ok: true as const, report, evicted };
    } catch (e) { return { ok: false as const, message: (e as Error).message, evicted }; }
  };

  // 2w2(a): the base release resumes this build's holder-only cursor by holder eviction, and reopens.
  {
    const instanceId = mintLifecycleUid();
    const kvFor = await execFor(instanceId);
    const holders = await crashedTakeover(kvFor, instanceId);
    const stored = await loadEndpointRepairCursor(kvFor, ENDPOINT, instanceId);
    check("2w2(e): the saved Manager cursor carries only v, opId, freezeToken, holders and verified",
      JSON.stringify(Object.keys(stored!.cursor).sort()) === JSON.stringify(["freezeToken", "holders", "opId", "v", "verified"]), stored);
    const r = await baseRepair(instanceId);
    const key = epgateKey(ENDPOINT, instanceId);
    const gate = parseEndpointGate((await kvFor.get(key))!.value, key);
    check("2w2(a): the base release parses the cursor, evicts by holder with no refusal, and reopens the gate",
      r.ok && gate.state === "open" && r.evicted.flat().every((h) => holders.includes(h)), r);
  }

  // 2w2(f): a crash between the note write and "jwt updated", then the base release: it reopens by holder eviction, and
  // the note stays, so the next push on that run refuses until a proven broker replacement.
  {
    const instanceId = mintLifecycleUid();
    const kv = await execFor(instanceId);
    await crashedTakeover(kv, instanceId);
    const notePath = join(authDir(root), `${spaceSegment(space)}.claims-unconfirmed.json`);
    const runId = observer.info!.server_id;
    writeFileSync(notePath, JSON.stringify({ v: 1, serverId: runId, servers: SERVERS, pushKey: newIdentity().id, at: new Date().toISOString() }));
    const r = await baseRepair(instanceId);
    const key = epgateKey(ENDPOINT, instanceId);
    check("2w2(f): after a crash mid-push, the base release reopens by holder eviction and the note remains",
      r.ok && parseEndpointGate((await kv.get(key))!.value, key).state === "open" && existsSync(notePath), r);
  }
  console.log(`\nMANAGER CURSOR ROLLBACK ${fail === 0 ? "OK" : "FAILED"} (${pass} passed, ${fail} failed)`);
  if (fail) process.exitCode = 1;
} catch (e) {
  console.error((e as Error).stack ?? String(e));
  process.exitCode = 1;
} finally {
  for (const c of [...conns, ...baseConns]) await c.close().catch(() => {});
  srv.kill("SIGKILL");
  await wait(200);
  rmSync(dir, { recursive: true, force: true });
  release();
}
