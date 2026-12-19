/**
 * SESSION-WRITER FAMILY + RENEWAL + CONFINEMENT smoke (control-surface P2 item 6, 6b-2) — the
 * broker-enforced musts for the manager's standing session-LEDGER credential (the goal-writer precedent,
 * spawn-action-auth.smoke.ts):
 *
 *   FAMILY      the session-ledger credId is STAGED in the §13.1 revocation family
 *               (epcred.<e>.<iid>) alongside the serve + goal-writer creds — so the takeover
 *               barrier's existing enumerate + revoke + evict retires a deposed manager's
 *               ledger credential with NO barrier code change (a successor's new epoch also refuses
 *               the old grants). The family now carries >= 3 distinct active holders.
 *   RENEWAL     the manager is the session-ledger's renewal owner — re-minting the SAME nkey
 *               through the scoped executor writes a DISTINCT §13.1 ledger row (a fresh credId for
 *               the same holderPrincipal), so the standing connection never dies at its TTL.
 *   CONFINEMENT (live §13.9 subject-blindness) the session-ledger cred can leader-read its OWN
 *               dedicated sessions bucket but is broker-DENIED a read of the AUTH bucket — creds +
 *               gates are structurally unreachable. The dedicated bucket IS the fix.
 *
 * NOTE: the per-session SERVING credentials join this SAME family, one per live session; they are
 * covered by session-cap + mesh-attach-plane. This suite covers the STANDING half.
 *
 * Run: pnpm smoke:session-ledger-family   (needs nats-server + node on PATH; boots its own broker)
 */
import { spawn as spawnProc, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import {
  isReachable, createSpaceAuth, serverConfig, setupSpaceStreams, mintCreds, newIdentity,
  mintLifecycleUid, standaloneConnectOpts, principalKey, DEV_OWNER, credentialIdOf, EpEnvelopeError,
  epAuthBucket, epcredFamilyPrefix, sessionsBucket, recordsBucket, recordStatusKey, RECORD_KINDS,
  parseServiceStatus, signArtifact, verifyArtifactSignature, type ServiceStatus, type SignerAnchor,
} from "@cotal-ai/core";
import { authDir, saveSpaceAuth } from "@cotal-ai/workspace";
import { Manager } from "../src/manager.js";
import { kvManagerSessionLedger } from "../src/session/plane.js";
import { MANAGER_ENDPOINT } from "../src/manager-service-contract.js";
import { SMOKE_BROKER_TOKEN, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";

const enc = new TextEncoder(), dec = new TextDecoder();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra !== undefined ? JSON.stringify(extra) : ""); }
};

const credId = credentialIdOf;

const PORT = await freePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const space = `sesswriter-fam-${mintLifecycleUid().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const dir = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}sesswriter-fam-`));
const workspaceRoot = join(dir, "ws");
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
saveSpaceAuth(authDir(workspaceRoot), auth);
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));

const kids: ChildProcess[] = [];
const conns: NatsConnection[] = [];
const srv = spawnProc("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
teardownOnSignal(srv);
kids.push(srv);
let mgr: InstanceType<typeof Manager> | undefined;

try {
  let up = false;
  for (let i = 0; i < 60; i++) { if (await isReachable(SERVERS)) { up = true; break; } await wait(200); }
  if (!up) throw new Error(`auth nats-server did not come up on ${PORT}`);
  await setupSpaceStreams({ servers: SERVERS, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });

  mgr = new Manager({ space, servers: SERVERS, runtime: "pty", workspaceRoot });
  // Count the status writes the session signer makes after registration. None at boot means the
  // registration's own first status carried the anchor.
  const S = (mgr as unknown as { servePlane: {
    sessionSigner: { keyId: string; sign(input: Uint8Array): Uint8Array; anchors(now?: number): SignerAnchor[]; renew(publish: (anchors: SignerAnchor[]) => Promise<void>, now?: number): Promise<string | undefined> };
    publishSessionAnchors(anchors: readonly SignerAnchor[]): Promise<void>;
    serviceServe: { grant: { epoch: number } };
  } }).servePlane;
  let anchorPublishes = 0;
  const publishSessionAnchors = S.publishSessionAnchors.bind(S);
  S.publishSessionAnchors = (anchors) => { anchorPublishes++; return publishSessionAnchors(anchors); };
  await mgr.start();
  const M = mgr as unknown as {
    managerInstanceId: string;
    mintAndStageSessionLedger(authKv: unknown): Promise<string>;
    servePlane: { sessionLedgerIdentity?: { id: string }; sessionLedgerCreds?: string; sessionPlane?: { liveSessions: number }; };
  };
  // The registration gate + §13.1 family are keyed by the persisted registration instanceId
  // (item 3's split), NOT the per-process lifecycleUid — read/drive at the same key the manager registers under.
  const iid = M.managerInstanceId;

  check("the manager stood up its ONE session plane at boot", M.servePlane.sessionPlane !== undefined && M.servePlane.sessionPlane.liveSessions === 0);
  check("the session-ledger credential is minted + stashed (auth mode)", typeof M.servePlane.sessionLedgerCreds === "string" && M.servePlane.sessionLedgerCreds.length > 0);

  const swPrincipal = principalKey(DEV_OWNER, M.servePlane.sessionLedgerIdentity!.id).key;
  const gwId0 = credId(M.servePlane.sessionLedgerCreds!);

  // Read the §13.1 revocation family over a scoped executor (the FAMILY + RENEWAL assertions).
  const execCreds = await mintCreds(auth, newIdentity(), "endpoint-serve-executor", { endpointServeExecutor: { endpoint: MANAGER_ENDPOINT, instanceId: iid } });
  const execNc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: execCreds, tls: false }), maxReconnectAttempts: 0 });
  conns.push(execNc);
  const authKv = await new Kvm(execNc).open(epAuthBucket(space));
  const familyRows = async (): Promise<Array<{ holderPrincipal?: string; state?: string; credentialId?: string }>> => {
    const rows: Array<{ holderPrincipal?: string; state?: string; credentialId?: string }> = [];
    for await (const k of await authKv.keys(`${epcredFamilyPrefix(MANAGER_ENDPOINT, iid)}.>`)) {
      const e = await authKv.get(k);
      if (e && e.operation === "PUT") rows.push(JSON.parse(dec.decode(e.value)));
    }
    return rows;
  };

  // ── FAMILY: the session-ledger credId is STAGED alongside the serve + goal-writer creds ──────
  {
    const rows = await familyRows();
    const active = rows.filter((r) => r.state === "active");
    const activeHolders = new Set(active.map((r) => r.holderPrincipal));
    check("FAMILY the session-ledger cred joined the §13.1 revocation family (epcred.<e>.<iid>)", activeHolders.has(swPrincipal), { activeHolders: [...activeHolders], swPrincipal });
    check("FAMILY its active row carries the CURRENT session-ledger credId", active.some((r) => r.holderPrincipal === swPrincipal && r.credentialId === gwId0), gwId0);
    check("FAMILY the family carries >= 3 distinct active holders (serve + goal-writer + session-ledger)", activeHolders.size >= 3, [...activeHolders]);
  }

  // ── RENEWAL: re-minting the SAME nkey stages a DISTINCT ledger row (the renewal owner tick) ──
  {
    // JWT iat/exp are second-granularity, so a same-second re-mint would be byte-identical (production
    // renewal is a half-TTL apart). Cross a second boundary so the fresh issuance is genuinely distinct.
    await wait(1100);
    const fresh = await M.mintAndStageSessionLedger(authKv);
    const freshId = credId(fresh);
    check("RENEWAL a renewal tick re-mints the session-ledger cred (a fresh credId for the SAME nkey)", freshId !== gwId0, { gwId0, freshId });
    const rows = await familyRows();
    const swRows = rows.filter((r) => r.holderPrincipal === swPrincipal && r.state === "active");
    check("RENEWAL the fresh credId is staged in the family (a distinct §13.1 row, same holderPrincipal)", swRows.some((r) => r.credentialId === freshId), swRows.map((r) => r.credentialId));
  }

  // ── CONFINEMENT (live §13.9): the session-ledger cred reads its OWN sessions bucket, DENIED the auth
  //    bucket. Raw STREAM.MSG.GET requests: an ALLOWED read returns a response (even "not found"); a
  //    DENIED read gets no responder → times out (the M7 broker-denial pattern). ─────────────────
  {
    const swNc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: M.servePlane.sessionLedgerCreds!, tls: false }), maxReconnectAttempts: 0 });
    conns.push(swNc);
    const msgGet = async (bucket: string, key: string): Promise<boolean> => {
      // true = ALLOWED (a response arrived); false = DENIED (no responder / timeout).
      try { await swNc.request(`$JS.API.STREAM.MSG.GET.KV_${bucket}`, enc.encode(JSON.stringify({ last_by_subj: `$KV.${bucket}.${key}` })), { timeout: 1500 }); return true; }
      catch { return false; }
    };
    check("CONFINEMENT the session-ledger cred CAN leader-read its OWN sessions bucket", await msgGet(sessionsBucket(space), "session.probe"));
    check("CONFINEMENT the session-ledger cred is broker-DENIED a read of the AUTH bucket (creds/gates unreachable — the §13.9 subject-blindness fix)", !(await msgGet(epAuthBucket(space), "cred.probe.probe")));

    // REFUSED CREATE. The grant writes `session.<iid>.*` and nothing else, so a ledger pointed at
    // ANOTHER instance's subtree is refused by the broker at publish. The answer a refused create
    // gives is the whole point: `exists` means the one-use was burned by a racing writer, and the
    // caller renders that into "a fresh sessionId never repeats". A write that never reached the
    // stream must not produce that sentence, because nothing was recorded and the id is untouched.
    //
    // This drives the REAL adapter against a REAL broker refusal rather than a thrown stub, so it
    // measures the classification on the path a manager actually takes.
    {
      const foreignIid = mintLifecycleUid();
      const sessKv = await new Kvm(swNc).open(sessionsBucket(space));
      const foreign = kvManagerSessionLedger(sessKv, foreignIid);
      const row = { sessionId: mintLifecycleUid(), state: "issuing" } as unknown as Parameters<typeof foreign.createIssuing>[0];
      let answer: unknown, thrown: unknown;
      try { answer = await foreign.createIssuing(row); } catch (e) { thrown = e; }
      check("REFUSED CREATE a create the grant does not carry is not reported as `exists`", answer !== "exists", { answer });
      check("REFUSED CREATE it throws, and says the write did not execute rather than that the id was taken",
        thrown instanceof EpEnvelopeError && thrown.code === "permission-denied" && thrown.outcome === "not-executed",
        { code: (thrown as { code?: unknown })?.code, outcome: (thrown as { outcome?: unknown })?.outcome });
      // The control: the SAME adapter against its OWN subtree still creates, so the cell above is
      // measuring the refusal and not an adapter that cannot write at all.
      const own = kvManagerSessionLedger(sessKv, iid);
      const ownRow = { sessionId: mintLifecycleUid(), state: "issuing" } as unknown as Parameters<typeof own.createIssuing>[0];
      check("REFUSED CREATE (control) the same adapter still creates inside its own subtree", await own.createIssuing(ownRow) === "created");
      // The OTHER control, and the one the narrowing could break. `exists` is now reached only
      // through `isCasLoss`, so if that predicate did not match what the KV client raises for a
      // create on a key that is already there, a genuine duplicate would THROW instead. That
      // breaks core's one authenticated exception: a holder whose redemption response was lost
      // retries the same call and must re-release the same credential. Create the SAME row twice.
      check("REFUSED CREATE (control) a real duplicate still answers `exists`, so the lost-response replay survives",
        await own.createIssuing(ownRow) === "exists");
    }
  }

  // ── ANCHORS: the session signing key's anchors ride in the manager's own service status ─────
  {
    const recordsKv = await new Kvm(execNc).open(recordsBucket(space));
    const statusKey = recordStatusKey(RECORD_KINDS.svc, [MANAGER_ENDPOINT, iid]);
    const readStatus = async (): Promise<{ status: ServiceStatus; revision: number }> => {
      const entry = await recordsKv.get(statusKey);
      return { status: parseServiceStatus(JSON.parse(dec.decode(entry!.value))), revision: entry!.revision };
    };
    const keyIds = (status: ServiceStatus) => ((status.sessionAnchors ?? []) as SignerAnchor[]).map((anchor) => anchor.keyId);
    const anchorOf = (status: ServiceStatus, keyId: string) => ((status.sessionAnchors ?? []) as SignerAnchor[]).find((anchor) => anchor.keyId === keyId);
    // A signature made now by the signing key, checked against an anchor read from the status.
    const verifies = (anchor: SignerAnchor | undefined): boolean => {
      if (!anchor) return false;
      const signed = signArtifact({ probe: "session-anchor" }, { sign: (input) => S.sessionSigner.sign(input) });
      try { verifyArtifactSignature(signed, anchor); return true; } catch { return false; }
    };
    const g0 = `mgr-sessions-${M.servePlane.sessionLedgerIdentity!.id.slice(0, 12)}`;
    const boot = await readStatus();
    check("ANCHORS the registration's own status names the signing key's anchor, with no later write",
      anchorPublishes === 0 && keyIds(boot.status).join() === g0 && S.sessionSigner.keyId === g0, { anchorPublishes, keyIds: keyIds(boot.status) });
    check("ANCHORS that status is this incarnation's, keeps its connector rows, and the anchor holds the sessions role",
      boot.status.epoch === S.serviceServe.grant.epoch && Array.isArray(boot.status.connectors) && anchorOf(boot.status, g0)?.roles.join() === "sessions", boot.status);
    check("ANCHORS a signature of the signing key verifies against the published anchor", verifies(anchorOf(boot.status, g0)));

    const HOUR = 60 * 60 * 1000;
    const later = Date.now() + 9 * HOUR; // past a third of the key's 24h window
    const rotated = await S.sessionSigner.renew((anchors) => S.publishSessionAnchors(anchors), later);
    const renewed = await readStatus();
    check("ANCHORS a renewal publishes the next anchor beside the one still inside its overlap",
      rotated === `${g0}-g1` && anchorPublishes === 1 && keyIds(renewed.status).join() === `${g0},${g0}-g1`, { rotated, keyIds: keyIds(renewed.status) });
    check("ANCHORS the renewed key signs once its anchor is in the status",
      S.sessionSigner.keyId === `${g0}-g1` && verifies(anchorOf(renewed.status, `${g0}-g1`)) && !verifies(anchorOf(renewed.status, g0)));
    check("ANCHORS the renewal keeps every other status field",
      renewed.revision > boot.revision && renewed.status.state === boot.status.state && renewed.status.epoch === boot.status.epoch &&
        renewed.status.observedSpecRevision === boot.status.observedSpecRevision && JSON.stringify(renewed.status.connectors) === JSON.stringify(boot.status.connectors), renewed.status);

    let refused = false;
    await S.sessionSigner.renew(async () => { throw new Error("status write refused"); }, later + 9 * HOUR).catch(() => { refused = true; });
    const afterFailure = await readStatus();
    check("ANCHORS a renewal whose publish fails keeps the current key signing and leaves the status as it was",
      refused && S.sessionSigner.keyId === `${g0}-g1` && afterFailure.revision === renewed.revision && verifies(anchorOf(afterFailure.status, `${g0}-g1`)));
    let attempts = 0;
    const held = await S.sessionSigner.renew(async () => { attempts++; }, later + 9 * HOUR + 1_000);
    check("ANCHORS a failed publish holds off the next attempt", held === undefined && attempts === 0);
    const retried = await S.sessionSigner.renew((anchors) => S.publishSessionAnchors(anchors), later + 9 * HOUR + 61_000);
    const last = await readStatus();
    check("ANCHORS the attempt after the hold-off publishes and then signs, under a key id never used before",
      retried === `${g0}-g3` && S.sessionSigner.keyId === retried && keyIds(last.status).join() === `${g0},${g0}-g1,${g0}-g3` && verifies(anchorOf(last.status, `${g0}-g3`)),
      { retried, keyIds: keyIds(last.status) });

    // A status write that leaves out the key in use. Nothing in the product makes one today.
    const throwsOnSign = (): string | undefined => {
      try { S.sessionSigner.sign(new Uint8Array([1])); return undefined; } catch (e) { return e instanceof Error ? e.message : String(e); }
    };
    const full = last.status.sessionAnchors as SignerAnchor[];
    await S.publishSessionAnchors(full.filter((anchor) => anchor.keyId !== retried));
    const dropped = await readStatus();
    const refusal = throwsOnSign();
    await S.publishSessionAnchors(full);
    const restored = await readStatus();
    check("ANCHORS the key in use does not sign while the status carries no anchor for it, and signs again once the status names it",
      !keyIds(dropped.status).includes(retried!) && /has no anchor in this manager's service status/.test(refusal ?? "") &&
        keyIds(restored.status).includes(retried!) && throwsOnSign() === undefined && verifies(anchorOf(restored.status, retried!)),
      { dropped: keyIds(dropped.status), refusal, restored: keyIds(restored.status) });
  }

  console.log(`\nsession-ledger-family smoke: ${pass} passed, ${fail} failed`);
} finally {
  for (const c of conns) await c.drain().catch(() => c.close());
  await mgr?.stop({ withAgents: true }).catch(() => {});
  for (const k of kids) { k.kill("SIGKILL"); }
  await wait(200);
}

process.exit(fail > 0 ? 1 : 0);
