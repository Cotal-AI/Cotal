/**
 * Assembled E/F Product Continuity Proof:
 * Drives the actual assembled CLI / registered signerless Manager through its real HTTP authority path:
 * - Real HTTP /manager-service-authority route backed by openAuthAuthorityPlane
 * - Fresh first run admitted under caller's issued authority on the versioned rail
 * - Real seedless mintPublicUserJwt issuance for driver, mediator, and operator
 * - Real assembled CLI (cotal run start / journal / answer) against process-separated registered Manager
 * - Native workflow timer (sleep)
 * - Checkpoint pause and answering through stock run-answer
 * - Continuity through actual credential expiration and renewal with stable account and held public nkeys
 * - Last-good preservation on issuer refusal with recorded debt
 * - Candidate connectivity check before adoption
 * - Fail-closed verification after real broker credential expiration
 *
 * Run: pnpm exec tsx implementations/manager/smoke/remote-ef-continuity.smoke.ts (needs nats-server on PATH)
 */
if (process.argv[2] === "agent-bearer") {
  process.exit(0);
}

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
const authRequire = createRequire(new URL("../../auth/package.json", import.meta.url));
const { SignJWT, jwtVerify } = authRequire("jose") as { SignJWT: any; jwtVerify: any };
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import {
  createEndpointStreams,
  createSpaceAuth,
  ensureAdmissionStore,
  ensureAuthorityStores,
  ensureIssuedStores,
  isReachable,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  openRecordsBucket,
  readRunAdmission,
  readRunRecord,
  serverConfig,
  setupSpaceStreams,
  standaloneConnectOpts,
  type RunStatusView,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { authDir as workspaceAuthDir, recordMesh, saveSpaceAuth } from "@cotal-ai/workspace";
import {
  openAuthAuthorityPlane,
  handleManagerServiceAuthority,
  deriveOwnerForIdpSubject,
  grantActor,
  ledgerAuthorizeGrant,
} from "../../auth/src/index.js";
import { pickFreePort } from "./_free-port.js";
import { hostTimerWriter, type HostedTimerWriter } from "./_timer-writer.js";

const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const SPACE = `ef${Math.random().toString(36).slice(2, 10)}`;
const BROKER_DIR = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}ef-continuity-`));
const auth = await createSpaceAuth(SPACE);

writeFileSync(
  join(BROKER_DIR, "server.conf"),
  serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(BROKER_DIR, "js") }),
);
const broker = spawn("nats-server", ["-c", join(BROKER_DIR, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, BROKER_DIR);

let httpServer: import("node:http").Server | undefined;
let managerProc: ChildProcess | undefined;
let timerNc: Awaited<ReturnType<typeof connect>> | undefined;
let timerWriter: HostedTimerWriter | undefined;

let pass = 0;
let fail = 0;
async function cell(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.error(`  ✗ FAIL: ${name}`, e);
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Decode a raw user JWT payload (metadata only; never printed whole). */
function jwtPayload(jwt: string): any {
  return JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));
}
async function until(pred: () => boolean | Promise<boolean>, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return true;
    await wait(200);
  }
  return false;
}

try {
  await awaitBrokerReady(() => isReachable(SERVERS), { servers: SERVERS, attempts: 50, delayMs: 100 });
  const provCreds = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: SERVERS, space: SPACE, creds: provCreds });

  let provNc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: provCreds, tls: false }) });
  const jsm = await jetstreamManager(provNc);
  const kvm = new Kvm(provNc);
  await ensureAuthorityStores(jsm, kvm, SPACE);
  await ensureAdmissionStore(jsm, kvm, SPACE);
  await ensureIssuedStores(jsm, kvm, SPACE);
  await createEndpointStreams(jsm, kvm, SPACE);
  let recordsKv = await openRecordsBucket(provNc, SPACE);

  const dlvCreds = await mintCreds(auth, newIdentity(), "delivery");
  timerNc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: dlvCreds, tls: false }), maxReconnectAttempts: 0 });
  timerWriter = await hostTimerWriter(timerNc, SPACE, { pollMs: 1_000 });

  const idpPair = generateKeyPairSync("ed25519");
  const IDP_ISS = "https://idp.example/ef-joint";
  const IDP_SUB = "operator-ef";
  const OWNER_SECRET = "dummy-secret-value-32-chars-long!";
  const owner = deriveOwnerForIdpSubject(OWNER_SECRET, IDP_ISS, IDP_SUB);
  const authDir = mkdtempSync(join(tmpdir(), "cotal-ef-auth-"));

  grantActor(authDir, {
    owner,
    actor: "cli",
    scope: ["supervise", "spawn"],
    allowSubscribe: [">"],
    allowPublish: [">"],
    lifecycleUid: mintLifecycleUid(),
  });

  const REHEARSAL_STANDING_TTL = 10;
  const plane = await openAuthAuthorityPlane({
    server: SERVERS,
    space: SPACE,
    dir: authDir,
    identityRoot: authDir,
    dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    log: () => {},
    standingRenewableTtlSeconds: REHEARSAL_STANDING_TTL,
  });

  let refuseHttpRenewals = false;
  // Matched controls: "run" refuses only renewRunDriver (standing stays healthy); "all" refuses both.
  const REFUSE_SCOPE = (process.env.EF_REFUSE_SCOPE ?? "all") as "run" | "all";
  if (REFUSE_SCOPE !== "run" && REFUSE_SCOPE !== "all") throw new Error(`EF_REFUSE_SCOPE must be run|all`);
  console.log(`  refusal scope: ${REFUSE_SCOPE}`);
  let renewalCallCount = 0;
  let refusedRunRenewals = 0;
  const reachedAfterClear: Record<string, number> = {};
  let lastAttemptResult: any;
  let firstRunIssuanceWindow: { start: number; end: number } | undefined;

  let operatorIssuances = 0;
  let successfulRunRenewals = 0;
  const origIssueRunAttempt = plane.issueManagerRunAttempt;
  const wrappedIssueRunAttempt: typeof plane.issueManagerRunAttempt = async (args) => {
    const started = Math.floor(Date.now() / 1000);
    const res = await origIssueRunAttempt(args);
    // Keep only the FIRST driver/mediator pair: later operator issuances (journal/answer) reuse this
    // route and must not overwrite the run's original duty credentials.
    const creds = (res as any).credentials;
    if (creds?.driver && creds?.mediator) {
      if (!lastAttemptResult) {
        lastAttemptResult = res;
        firstRunIssuanceWindow = { start: started, end: Math.floor(Date.now() / 1000) };
      }
    } else operatorIssuances++;
    return res;
  };

  const origMgrAuthority = plane.issueManagerServiceAuthority;
  const wrappedMgrAuthority: typeof plane.issueManagerServiceAuthority = async (args) => {
    if (refuseHttpRenewals && (args.request.operation === "renewRunDriver" || (REFUSE_SCOPE === "all" && args.request.operation === "renewStandingBundle"))) {
      renewalCallCount++;
      if (args.request.operation === "renewRunDriver") refusedRunRenewals++;
      throw new Error("temporary rehearsal refusal: issuer unavailable");
    }
    if (args.request.operation === "renewStandingBundle" || args.request.operation === "renewRunDriver")
      reachedAfterClear[args.request.operation] = (reachedAfterClear[args.request.operation] ?? 0) + 1;
    let res: any;
    try {
      res = await origMgrAuthority(args);
    } catch (e) {
      if (args.request.operation === "renewStandingBundle" || args.request.operation === "renewRunDriver")
        console.log(`    issuer: ${args.request.operation} refused by real authority: ${(e as Error).message.slice(0, 160)}`);
      throw e;
    }
    if (args.request.operation === "renewRunDriver") {
      successfulRunRenewals++;
    }
    if (args.request.operation === "renewStandingBundle" || args.request.operation === "renewRunDriver") {
      renewalCallCount++;
    }
    return res;
  };

  // LABELLED TRUSTED FIXTURE HOST (not stock, not a production SandboxProvider): intercepts ONLY
  // managed-agent enrollment on its own path, as a platform that keeps its own writers does. It
  // authenticates the caller from the IdP token, derives scope from the ledger row (never from the
  // body) and asks the REAL plane's verifyManagedAgentEnrollment, the same decision the stock
  // loopback verify-enrollment door makes. Material issuance is the next step (see gap note).
  const fixtureHostEnrollments: any[] = [];
  const fixtureHostEnroll = async (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
    const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    let raw = "";
    for await (const chunk of req) raw += chunk;
    try {
      const body = JSON.parse(raw) as { idpToken: string; request: any };
      if (body.request?.kind !== "manager-managed-agent-enrollment") return send(400, { error: "fixture host intercepts managed-agent enrollment only" });
      const { payload } = await jwtVerify(body.idpToken, idpPair.publicKey, { issuer: IDP_ISS, audience: "cotal-services" });
      const callerOwner = deriveOwnerForIdpSubject(OWNER_SECRET, IDP_ISS, payload.sub);
      const scope = ledgerAuthorizeGrant(authDir)(callerOwner, body.request.actor).scope ?? [];
      const { request: verified } = await plane.verifyManagedAgentEnrollment({ owner: callerOwner, scope, request: body.request });
      fixtureHostEnrollments.push({ owner: callerOwner, actor: verified.target.actor, instanceId: verified.instanceId, serveEpoch: verified.serveEpoch });
      return send(501, { error: "fixture host verified enrollment; material issuance needs a callout sentinel and agent-bearer /exchange (next step)" });
    } catch (e) {
      return send(403, { error: (e as Error).message });
    }
  };

  httpServer = createServer((req, res) => {
    if (req.url === "/fixture-host/manager-service-authority") return void fixtureHostEnroll(req, res);
    void handleManagerServiceAuthority(req, res, {
      space: SPACE,
      dir: authDir,
      secrets: {} as never,
      cap: "cap",
      failures: [],
      badCaps: [],
      ownerSecret: "dummy-secret-value-32-chars-long!",
      bridgeIdp: { issuer: IDP_ISS, audience: "cotal-services", key: idpPair.publicKey as never },
      managerServiceAuthority: wrappedMgrAuthority,
      maintainRemoteManager: plane.maintainRemoteManager,
      validateRetainedAgent: plane.validateRetainedAgent,
      // This suite runs no callout, so the enrollment answer carries a labelled placeholder where the
      // stock daemon puts the callout's sentinel credentials; 8a reads only the status.
      enrollManagedAgent: (args: Parameters<typeof plane.verifyManagedAgentEnrollment>[0]) =>
        plane.enrollManagedAgent({ ...args, sentinelCreds: "fixture: no callout in this suite", agentBearerExchangeUrl: `http://127.0.0.1:${httpPort}` }),
      prepareManagedAgentRetirement: plane.prepareManagedAgentRetirement,
      scanManagerGoalIndex: plane.scanManagerGoalIndex,
      authorizeManagerAdmin: plane.authorizeManagerAdmin,
      authorizeManagerSkills: plane.authorizeManagerSkills,
      admitManagerRun: plane.admitManagerRun,
      issueManagerRunAttempt: wrappedIssueRunAttempt,
    }, {
      requireCapability: false,
      refuseViews: false,
      peerKey: () => "loopback",
      throttled: () => false,
      recordFailure: () => {},
    });
  });

  const httpPort = await pickFreePort();
  await new Promise<void>((resolve) => httpServer!.listen(httpPort, "127.0.0.1", resolve));
  const httpUrl = `http://127.0.0.1:${httpPort}/manager-service-authority`;

  // 3. Spawn signerless Manager in its own isolated child process and root
  const managerProcScript = resolve("implementations/manager/smoke/remote-manager-proc.ts");
  const wsDir = mkdtempSync(join(tmpdir(), "cotal-ef-ws-"));
  const cliDir = mkdtempSync(join(tmpdir(), "cotal-ef-cli-"));
  const homeDir = mkdtempSync(join(tmpdir(), "cotal-ef-home-"));
  const xdgDir = mkdtempSync(join(tmpdir(), "cotal-ef-xdg-"));
  mkdirSync(join(wsDir, ".cotal"), { recursive: true });

  const mintIdpJwt = async (sub = IDP_SUB) =>
    new SignJWT({})
      .setProtectedHeader({ alg: "EdDSA" })
      .setIssuer(IDP_ISS)
      .setAudience("cotal-services")
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(idpPair.privateKey);

  const managerBearerToken = await mintIdpJwt();

  const childEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    TMPDIR: tmpdir(),
    LANG: process.env.LANG ?? "C.UTF-8",
    LC_ALL: process.env.LC_ALL ?? "C.UTF-8",
    HOME: homeDir,
    COTAL_HOME: homeDir,
    XDG_CONFIG_HOME: xdgDir,
    COTAL_SKIP_CONNECTOR_SEED: "1",
    DO_NOT_TRACK: "1",
    COTAL_TELEMETRY: "off",
    ...(process.env.EF_PUBLIC_AUTHORITY === "1" ? { EF_PUBLIC_AUTHORITY: "1" } : {}),
  };

  const cotalBin = resolve("bin/cotal.ts");
  const tsxLoader = import.meta.resolve("tsx");

  let managerInstanceId = "";
  let publicAuthorityBound = false;
  managerProc = spawn(
    process.execPath,
    ["--import", tsxLoader, managerProcScript, SPACE, SERVERS, wsDir, httpUrl, owner, managerBearerToken],
    { cwd: wsDir, env: childEnv, stdio: ["pipe", "pipe", "pipe"] },
  );

  // Fixture-only probe of the child's ACTUAL held run credentials (non-secret metadata only).
  const probeWaiters: ((r: any) => void)[] = [];
  const enrollWaiters: ((r: any) => void)[] = [];
  const witnessWaiters: ((r: any) => void)[] = [];
  let probeBuf = "";
  managerProc.stdout?.on("data", (d) => {
    probeBuf += d.toString();
    let i: number;
    while ((i = probeBuf.indexOf("\n")) >= 0) {
      const line = probeBuf.slice(0, i);
      probeBuf = probeBuf.slice(i + 1);
      if (line === "PUBLIC_REMOTE_AUTHORITY_BOUND:package-root") publicAuthorityBound = true;
      const m = line.match(/^PROBE_RESULT:(.*)$/);
      if (m) probeWaiters.shift()?.(JSON.parse(m[1]!));
      const w = line.match(/^WITNESS_RESULT:(.*)$/);
      if (w) witnessWaiters.shift()?.(JSON.parse(w[1]!));
      const e = line.match(/^ENROLL_RESULT:(.*)$/);
      if (e) enrollWaiters.shift()?.(JSON.parse(e[1]!));
    }
  });
  const probeHeld = (runId: string) =>
    new Promise<any>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("probe timed out")), 10_000);
      probeWaiters.push((r) => { clearTimeout(t); resolve(r); });
      managerProc!.stdin!.write(`PROBE ${runId}\n`);
    });

  const witnessOp = (op: "RETAIN" | "DIAL_WITNESS" | "PAUSE_RENEWALS" | "RESUME_RENEWALS" | "PREPARE_RECOVERY" | "RELEASE", runId: string) =>
    new Promise<any>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("witness timed out")), 10_000);
      witnessWaiters.push((r) => { clearTimeout(t); resolve(r); });
      managerProc!.stdin!.write(`${op} ${runId}\n`);
    });

  await new Promise<void>((resolve, reject) => {
    managerProc!.stdout?.on("data", (d) => {
      const line = d.toString();
      const m = line.match(/MANAGER_READY:([a-z0-9]+)/);
      if (m) {
        managerInstanceId = m[1];
        resolve();
      }
    });
    let stderrOutput = "";
    managerProc!.stderr?.on("data", (d) => {
      stderrOutput += d.toString();
      for (const l of d.toString().split("\n")) {
        if (/renewal|refus|expired|Authorization|re-dialed|could not be restored/i.test(l)) console.log(`    mgr: ${l.slice(0, 220)}`);
      }
    });
    managerProc!.on("exit", (code) => {
      if (!managerInstanceId) reject(new Error(`manager process exited with code ${code} before ready:\n${stderrOutput}`));
    });
  });

  // 5. Setup CLI registered mesh and program file for real assembled CLI
  process.env.COTAL_HOME = homeDir;
  mkdirSync(join(cliDir, ".cotal"), { recursive: true });
  saveSpaceAuth(workspaceAuthDir(cliDir), auth);
  recordMesh({ space: SPACE, server: SERVERS, root: cliDir, mode: "auth", ts: new Date().toISOString() });

  // The timer (12s) outlasts the rehearsal duty lifetime (10s): the run's original driver/mediator
  // JWTs expire while the native timer is pending, so resuming it needs adopted renewed credentials.
  const program = `
    await sleep("12s");
    const cp = await checkpoint("review", "Proceed with deployment?");
    log("step_finished", cp.status);
  `;
  const programFile = join(cliDir, "program.cotal.js");
  writeFileSync(programFile, program);

  const runCli = (args: string[]) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const p = spawn(
        process.execPath,
        ["--import", tsxLoader, cotalBin, "run", ...args, "--space", SPACE, "--server", SERVERS],
        { cwd: cliDir, env: childEnv, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "", stderr = "";
      p.stdout?.on("data", (d) => { stdout += d.toString(); });
      p.stderr?.on("data", (d) => { stderr += d.toString(); });
      p.on("exit", (code) => resolve({ code, stdout, stderr }));
    });

  let activeRunId = "";
  let activeAdmission: any;

  // EF_EXECUTOR_SOAK=1: zero-agent real-wall-time soak across the ORIGINAL held executor's native
  // five-minute lifetime (no clock trick, no TTL knob). Cell 1's run start is then the first real
  // manager operation after that expiry.
  if (process.env.EF_EXECUTOR_SOAK === "1") {
    await cell("0. Executor soak: held executor re-adopted across its ORIGINAL 5-minute expiry (same nkey/account), broker-accepted after it", async () => {
      const start = await probeHeld("none");
      const orig = start.standing.executor;
      const t0 = Math.floor(Date.now() / 1000);
      console.log(`    evidence: soak start=${t0} originalExecutorExp=${orig.exp} lifetime~${orig.exp - t0}s sub=${orig.sub.slice(0, 6)}..`);
      assert.ok(orig.exp - t0 >= 240, "held executor lifetime is not the native five-minute class");
      let samples = 0;
      while (Date.now() / 1000 <= orig.exp + 2) { await wait(15_000); samples++; }
      const end = await probeHeld("none");
      const t1 = Math.floor(Date.now() / 1000);
      const ex = end.standing.executor;
      console.log(`    evidence: soak end=${t1} (> originalExp ${orig.exp}: ${t1 > orig.exp}) heldExecutorExp=${ex?.exp} sub=${ex?.sub?.slice(0, 6)}.. account=${ex?.account === auth.account.pub} live=${ex?.live} executorDialRefused=${end.executorDialRefused} samples=${samples} standingDebt=${JSON.stringify(end.standing.debt)}`);
      assert.ok(t1 > orig.exp, "soak did not cross the original executor expiry");
      assert.ok(ex.exp > orig.exp, "held executor was not re-adopted past its original expiry");
      assert.equal(ex.sub, orig.sub, "executor public nkey changed");
      assert.equal(ex.account, auth.account.pub, "executor account changed");
      assert.equal(end.executorDialRefused, false, "broker refused the held executor after the original expiry");
    });
    // FIXTURE setup only: the test's own one-shot provisioner reader (5-minute class) expired during
    // the soak; re-open the fixture's records reader with a fresh provisioner. No product credential.
    await provNc.close().catch(() => {});
    provNc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "provisioner"), tls: false }) });
    recordsKv = await openRecordsBucket(provNc, SPACE);
  }

  await cell("1. Fresh first run is admitted via HTTP route and starts on signerless manager", async () => {
    if (process.env.EF_PUBLIC_AUTHORITY === "1") {
      assert.equal(publicAuthorityBound, true, "native child must bind registration and authority helpers from the public package root");
    }
    assert.equal(existsSync(join(wsDir, "idp-key.pem")), false, "IdP private key must not exist in manager root");
    assert.equal(existsSync(join(wsDir, ".cotal", "auth")), false, "manager root must not contain local auth directory");
    const res = await runCli(["start", "--file", programFile]);
    assert.equal(res.code, 0, `cli run start failed: ${res.stderr}\nstdout: ${res.stdout}`);
    const m = res.stdout.match(/^\s*Run:\s+(run-[0-9a-f]+)\s*$/m);
    assert.ok(m, `runId not found in output: ${res.stdout}`);
    activeRunId = m[1];

    const admCreds = await mintCreds(auth, newIdentity(), "run-admitter", {
      runAdmitter: { endpoint: "manager", runId: activeRunId },
    });
    const admNc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: admCreds, tls: false }) });
    const admJsm = await jetstreamManager(admNc);
    const adm = await readRunAdmission(admJsm, SPACE, "manager", activeRunId);
    await admNc.close();
    activeAdmission = adm;
    assert.equal(adm.admission.runId, activeRunId);
    assert.equal(adm.admission.instanceId, managerInstanceId);
    assert.equal(adm.admission.provenance.kind, "issued");
    assert.ok(adm.admission.provenance.ref.generation);
  });

  await cell("1b. Standing duties are re-adopted before their ORIGINAL expiry (actual held objects, same nkeys/account)", async () => {
    const start = (await probeHeld(activeRunId)).standing;
    const names = ["supervisor", "serve", "goalWriter", "sessionLedger", "executor"] as const;
    const origExp = Math.min(...names.filter((k) => k !== "executor").map((k) => start[k].exp as number));
    // Poll only until just before the earliest original expiry: adoption must beat it.
    const adopted = await until(async () => {
      const p = (await probeHeld(activeRunId)).standing;
      return names.every((k) => p[k]?.exp > start[k].exp);
    }, Math.max(1_000, origExp * 1000 - Date.now() - 500));
    const p = (await probeHeld(activeRunId)).standing;
    console.log(`    evidence: standing re-adoption before exp=${origExp}: ${names.map((k) => `${k} ${start[k].exp}->${p[k]?.exp}`).join(" ")} adopted=${adopted}`);
    assert.ok(adopted, "standing duty not re-adopted before its original expiry");
    for (const k of names) {
      assert.equal(p[k].sub, start[k].sub, `${k} public nkey changed across re-adoption`);
      assert.equal(p[k].account, auth.account.pub, `${k} account changed`);
    }
  });

  // Cell 2's park is a precondition for 4a and 4b, so when it times out they fail on their own
  // terms and one root cause reads as four defects. Shard 0 reddened that way on 2026-10-01
  // (01c8af371): cells 2, 3, 4a and 4b all red, with 4a saying "run must be held by the manager"
  // and nothing saying the run had never parked. 4b already names its dependency on 4a; this gives
  // 4a the same courtesy about cell 2.
  let parkedAtCheckpoint = false;
  // Do NOT raise the 40s deadline below when this cell times out. Measured on the passing shard-0
  // run of 3a446822b: cell 1b completed at 21:20:45 and this cell at 21:20:56, so its own wait is
  // 11 seconds, and the deadline already carries 3.6x headroom. That 11s is not slack either, it is
  // the credential TTL: the second assertion in this cell requires the park to land AFTER the
  // original driver's expiry, so the wait cannot be shorter than that expiry by construction.
  // A timeout here therefore means the run took more than three and a half times its normal time to
  // park, which is the renewal-and-resume path stalling rather than a tight bound, and a longer
  // deadline would only hide it. Both invocations measured the same: 21:20:35 to 21:20:56 for the
  // first and 21:21:26 to 21:21:45 for the second, suite start to this cell inclusive.
  await cell("2. Workflow executes timer, parking at checkpoint", async () => {
    const ok = await until(async () => {
      const res = await runCli(["journal", activeRunId]);
      return res.stdout.includes("/checkpoint:review#0") && res.stdout.includes("Proceed with deployment?");
    }, 40_000);
    assert.ok(ok, "run did not park at waiting checkpoint");
    parkedAtCheckpoint = true;
    const orig = jwtPayload(lastAttemptResult.credentials.driver.jwt);
    const parkedAt = Math.floor(Date.now() / 1000);
    console.log(`    evidence: original driver exp=${orig.exp} parkedAt=${parkedAt} crossed=${parkedAt > orig.exp} runRenewals=${successfulRunRenewals}`);
    assert.ok(parkedAt > orig.exp, "native timer did not span the original run-driver expiry");
    assert.ok(successfulRunRenewals > 0, "timer resumed across expiry without any successful run renewal");
  });

  await cell("3. Identity, account, and role bindings are strictly checked", async () => {
    assert.ok(activeAdmission, "admission record must be captured");
    assert.equal(activeAdmission.admission.space, SPACE);
    assert.equal(activeAdmission.admission.endpoint, "manager");
    assert.equal(activeAdmission.admission.instanceId, managerInstanceId);
    assert.equal(activeAdmission.admission.provenance.kind, "issued");

    assert.ok(lastAttemptResult?.credentials?.driver?.jwt, "driver credential must be issued via HTTP attempt route");
    assert.ok(lastAttemptResult?.credentials?.mediator?.jwt, "mediator credential must be issued via HTTP attempt route");
    const driverClaims = jwtPayload(lastAttemptResult.credentials.driver.jwt);
    const mediatorClaims = jwtPayload(lastAttemptResult.credentials.mediator.jwt);
    // Account is nats.issuer_account (iss is the account SIGNING key).
    assert.equal(driverClaims.nats?.issuer_account, auth.account.pub, "driver must bind the space data account");
    assert.equal(mediatorClaims.nats?.issuer_account, auth.account.pub, "mediator must bind the space data account");
    assert.equal(driverClaims.iss, auth.account.signingPub, "driver must be signed by the issuer's account signing key");
    assert.match(driverClaims.sub, /^U[A-Z2-7]{55}$/, "driver must hold a public user nkey");
    assert.match(mediatorClaims.sub, /^U[A-Z2-7]{55}$/, "mediator must hold a public user nkey");
    // Expiry is captured before asynchronous signing; the JWT library stamps iat later.
    // Bind both expiries to the observed issuance window rather than assuming one clock tick.
    assert.ok(firstRunIssuanceWindow, "first run issuance timing must be captured");
    for (const claims of [driverClaims, mediatorClaims]) {
      assert.ok(claims.exp >= firstRunIssuanceWindow.start + REHEARSAL_STANDING_TTL &&
        claims.exp <= firstRunIssuanceWindow.end + REHEARSAL_STANDING_TTL,
      "run credential expiry must match the trusted-host rehearsal lifetime and issuance window");
    }
    console.log(`    evidence: driver role=${driverClaims.nats?.tags ?? driverClaims.name} mediator role=${mediatorClaims.nats?.tags ?? mediatorClaims.name} callerOwnerMatchesIdp=${activeAdmission.admission.caller.owner === owner}`);
    assert.notEqual(driverClaims.sub, mediatorClaims.sub, "driver and mediator must have distinct public nkeys");

    const rec = await readRunRecord(recordsKv, "manager", activeRunId);
    assert.equal(rec?.status?.value.epoch, 1);
    assert.equal(rec?.status?.value.state, "running");
    assert.ok(rec?.status?.value.holder?.startsWith(managerInstanceId) || rec?.status?.value.holder?.startsWith("U"));

    // Negative control: credential signed by a foreign account is refused by the space broker
    const foreignAuth = await createSpaceAuth("foreign-space");
    const foreignCreds = await mintCreds(foreignAuth, newIdentity(), "run-driver", {
      principal: { owner, actor: "wf_test" },
      runDriver: { endpoint: "manager", runId: activeRunId, takeoverId: "t1", instanceId: managerInstanceId, epoch: 1 },
    });
    let foreignRejected = false;
    try {
      const fnc = await connect({ servers: SERVERS, reconnect: false, authenticator: credsAuthenticator(new TextEncoder().encode(foreignCreds)) });
      await fnc.close();
    } catch {
      foreignRejected = true;
    }
    assert.ok(foreignRejected, "foreign account credential unexpectedly accepted by broker");
  });

  let answeredWhileExpired = false;
  let answerWhileExpiredWhy = "";
  const checkpointStep = "/checkpoint:review#0";
  const completeBeforeProbe = process.env.EF_COMPLETE_BEFORE_PROBE === "1";
  let expiredAttempt: { holder: string; epoch: number; fencingToken: number } | undefined;
  let lastGoodWitness: { sub: string; exp: number; account: string } | undefined;
  let lastGoodServeConnectionId: number | undefined;
  await cell("4a. Refused renewRunDriver keeps the held last-good driver/mediator (same nkey and exp) and records debt", async () => {
    // A successful request admitted before refusal may still be adopting its pair. Drain those
    // real calls before taking the witness, then deny issuance before resuming the scheduler.
    let pre: Awaited<ReturnType<typeof probeHeld>>;
    let retainedDriver: { sub: string; exp: number; account: string };
    try {
      const boundary = await witnessOp("PAUSE_RENEWALS", activeRunId);
      assert.equal(boundary.paused, true, "renewal sampling boundary must pause new calls");
      assert.equal(boundary.inFlight, 0, "renewal sampling boundary must drain admitted calls");
      pre = await probeHeld(activeRunId);
      assert.equal(pre.held, true, parkedAtCheckpoint
        ? "run must be held by the manager"
        : "run must be held by the manager, but cell 2 never saw it park at the checkpoint, so this is that failure and not a holding defect");
      assert.equal(pre.debt, null, "no renewal debt before refusal");
      assert.equal(pre.standing.serveConnClosed, false, "service connection must be open before refusal");
      assert.ok(Number.isSafeInteger(pre.standing.serveConnectionId), "held service connection must have an identity");
      lastGoodServeConnectionId = pre.standing.serveConnectionId;
      // Capture while renewals are drained, before waiting for the refused renewal tick. The
      // child's timestamp observes the retention itself, not the parent's later scheduling.
      const w = await witnessOp("RETAIN", activeRunId);
      assert.equal(w.retained, true, "the held last-good driver must be retainable before refusal");
      assert.deepEqual(w.driver, pre.driver, "expiry witness must be the sampled held last-good driver");
      assert.ok(w.retainedAt < w.driver.exp, "witness must be captured before the driver's real expiry");
      retainedDriver = w.driver;
      refuseHttpRenewals = true;
      refusedRunRenewals = 0;
    } finally {
      const resumed = await witnessOp("RESUME_RENEWALS", activeRunId);
      assert.equal(resumed.paused, false, "real renewal scheduling must resume for the refusal test");
    }
    await until(() => refusedRunRenewals > 0, 15_000);
    assert.ok(refusedRunRenewals > 0, "manager never attempted renewRunDriver while refusal was active");
    await wait(300);
    const post = await probeHeld(activeRunId);
    console.log(`    evidence: pre driver sub=${pre.driver.sub.slice(0, 8)}.. exp=${pre.driver.exp}; post exp=${post.driver?.exp} mediatorExp=${post.mediator?.exp} refused=${refusedRunRenewals} debt=${JSON.stringify(post.debt)}`);
    assert.deepEqual(post.driver, pre.driver, "held driver must stay the last-good credential after refusal");
    assert.deepEqual(post.mediator, pre.mediator, "held mediator must stay the last-good credential after refusal");
    assert.equal(post.driver.account, auth.account.pub);
    assert.ok(typeof post.debt === "string" && post.debt.includes("issuer unavailable"), "refusal must be recorded as renewal debt on the held run");
    assert.equal(post.dialRefused, false, "last-good driver must still be accepted before its real expiry");
    // Publish the pre-expiry witness only after the unchanged last-good pair and debt are verified.
    assert.deepEqual(retainedDriver, post.driver, "expiry witness must remain the verified last-good driver");
    lastGoodWitness = retainedDriver;
  });

  await cell("4b. Sustained refusal past the held credential's real expiry: broker refuses it and the parked run makes no progress", async () => {
    try {
      // The witness is 4a's verified pre-expiry observation; a missing one fails here, never skips.
      assert.ok(lastGoodWitness, "4b requires the verified pre-expiry last-good witness from 4a");
      const heldExp = lastGoodWitness.exp;
      await until(() => Date.now() / 1000 > heldExp + 1, 20_000);
      const after = await probeHeld(activeRunId);
      const dial = await witnessOp("DIAL_WITNESS", activeRunId);
      const now = Math.floor(Date.now() / 1000);
      const st = after.standing;
      const standingLive = ["supervisor", "executor", "serve", "goalWriter", "sessionLedger"].map((k) => `${k}:${st[k]?.live}`).join(",");
      console.log(`    evidence: witnessExp=${heldExp} now=${now} slotHeld=${after.held} heldExpAfter=${after.held ? after.driver?.exp : "released"} witnessDialRefused=${dial.dialRefused} heldDialRefused=${after.held ? after.dialRefused : "n/a"} refused=${refusedRunRenewals} standing[${standingLive}] standingDebt=${JSON.stringify(st.debt)}`);
      assert.ok(now > heldExp, "observation must be after the held credential's real expiry");
      // Independent broker verdict on the SAME last-good credential, whether or not the slot is still held.
      assert.deepEqual(dial.driver, lastGoodWitness, "the dialed witness must be the verified last-good driver");
      assert.equal(dial.dialRefused, true, "broker must refuse the expired last-good run-driver credential");
      // No adoption while the issuer refuses: either the slot is correctly released, or it still
      // holds exactly the expired last-good driver (never a newer one).
      if (after.held) {
        assert.deepEqual(after.driver, lastGoodWitness, "no credential may be adopted while the issuer refuses");
        assert.equal(after.dialRefused, true, "broker must refuse the expired held run-driver credential");
      }

      // Attempt real progress through the original parked run while its driver is expired.
      const ans = await runCli(["answer", activeRunId, checkpointStep, "--value", '"approved"']);
      answeredWhileExpired = ans.code === 0;
      if (!answeredWhileExpired) answerWhileExpiredWhy = `exit=${ans.code} err=${ans.stderr.trim().slice(0, 600)}`;
      console.log(`    evidence: answerWhileExpired exit=${ans.code}${answeredWhileExpired ? "" : ` ${answerWhileExpiredWhy}`}`);
      await wait(6_000);
      const status = (await readRunRecord(recordsKv, "manager", activeRunId))?.status?.value;
      assert.equal(status?.state, "running", "parked run must not finish with an expired driver");
      expiredAttempt = { holder: status.holder, epoch: status.epoch, fencingToken: status.fencingToken };
    } finally {
      refuseHttpRenewals = false;
    }
  });

  // Keep the Manager's serve connection stable for each CLI request. The original run attempt
  // can independently renew its driver and mediator once the issuer answers again.
  const runRecoveredCli = async (args: string[]) => {
    try {
      // Each call holds the 10s standing family, so a call that outlasts it under load lets it
      // expire. Wait for the manager's adopted live transport before the next recovery call.
      const recovered = await until(async () => {
        const s = (await probeHeld(activeRunId)).standing;
        return ["supervisor", "executor", "serve", "goalWriter", "sessionLedger"].every((k) => s[k]?.live) && s.debt === null && s.serveConnClosed === false;
      }, 45_000);
      assert.ok(recovered, "standing duties and the service connection must be live before a recovery call");
      const boundary = await witnessOp("PREPARE_RECOVERY", activeRunId);
      assert.equal(boundary.prepared, true, boundary.error ?? "service replacement and subscription flush must finish before the recovery call");
      assert.equal(boundary.inFlight, 0, "no renewal may race the recovery call");
      return await runCli(args);
    } finally {
      const renewal = await witnessOp("RESUME_RENEWALS", activeRunId);
      assert.equal(renewal.paused, false, "normal renewal scheduling must resume after the recovery call");
    }
  };
  const runStatus = async () => (await readRunRecord(recordsKv, "manager", activeRunId))?.status?.value;
  const journalView = async (): Promise<RunStatusView> => {
    const reply = await runRecoveredCli(["journal", activeRunId, "--json"]);
    assert.equal(reply.code, 0, `run journal failed: ${reply.stderr}`);
    return (JSON.parse(reply.stdout) as { result: { view: RunStatusView } }).result.view;
  };
  let recoveredAttempt = false;
  let completedView: RunStatusView | undefined;
  await cell("5. Post-expiry recovery: standing duties are live and the same run continues", async () => {
    const heldBefore = await probeHeld(activeRunId);
    console.log(`    evidence: after-clear slotHeld=${heldBefore.held} standingDebt=${JSON.stringify(heldBefore.standing.debt)}`);
    const names = ["supervisor", "executor", "serve", "goalWriter", "sessionLedger"] as const;
    const liveAll = await until(async () => {
      const p = await probeHeld(activeRunId);
      return names.every((k) => p.standing[k]?.live) && p.standing.debt === null;
    }, 20_000);
    const p = await probeHeld(activeRunId);
    const now = Math.floor(Date.now() / 1000);
    console.log(`    evidence: standing ${names.map((k) => `${k}{sub=${p.standing[k]?.sub?.slice(0, 6)} exp=${p.standing[k]?.exp} live=${p.standing[k]?.live}}`).join(" ")} now=${now} debt=${JSON.stringify(p.standing.debt)}`);
    assert.ok(liveAll, "standing duties were not re-adopted after the issuer resumed");
    for (const k of names) {
      assert.equal(p.standing[k].sub, heldBefore.standing[k].sub, `${k} public nkey changed across re-adoption`);
      assert.equal(p.standing[k].account, auth.account.pub, `${k} account changed across re-adoption`);
    }

    // All-duty renewal adopts a newly subscribed serve transport and retires the old one.
    // Its closed-connection recovery log is not emitted when that adoption wins the race.
    if (REFUSE_SCOPE === "all") {
      assert.ok(lastGoodServeConnectionId !== undefined, "recovery requires the pre-refusal service connection witness");
      assert.notEqual(p.standing.serveConnectionId, lastGoodServeConnectionId, "standing re-adoption must replace the pre-refusal service connection");
      assert.equal(p.standing.serveConnClosed, false, "the adopted service connection must be open");
      console.log(`    evidence: adopted service connection ${lastGoodServeConnectionId}->${p.standing.serveConnectionId} closed=${p.standing.serveConnClosed}`);
    }
    assert.ok(expiredAttempt, "recovery requires the parked attempt observed during refusal");
    if (completeBeforeProbe) {
      assert.equal(answeredWhileExpired, true,
        "completion control requires the real answer recorded while the driver was expired, and cell 4b's "
        + `\`run answer\` did not land: ${answerWhileExpiredWhy || "no exit code was recorded"}`);
      assert.ok(await until(async () => (await runStatus())?.state === "completed", 20_000),
        "the original workflow must finish once its issuer answers again");
      const completed = await runStatus();
      assert.deepEqual({ holder: completed?.holder, epoch: completed?.epoch, fencingToken: completed?.fencingToken }, expiredAttempt,
        "the original attempt must complete without a second activation");
      assert.ok(await until(async () => !(await probeHeld(activeRunId)).held, 5_000), "a completed run must free its slot");
      completedView = await journalView();
      console.log(`    evidence: no manual resume needed; the original attempt completed at epoch ${completed?.epoch}`);
    } else {
      // Reconnect keeps the original attempt alive. Do not send resume while an expired but
      // reconnecting driver owns the slot.
      const available = await until(async () => {
        const status = await runStatus();
        const held = await probeHeld(activeRunId);
        return status?.state === "completed" || (!held.held && status?.state !== "failed")
          || (held.held && held.dialRefused === false && held.driver?.exp > Math.floor(Date.now() / 1000));
      }, 20_000);
      assert.ok(available, "the run must reconnect, release its slot, or durably complete after issuance recovers");
      // Where the question is still open, let go of the run: a released one needs a manual takeover.
      if (REFUSE_SCOPE === "all" && !answeredWhileExpired) {
        assert.equal((await witnessOp("RELEASE", activeRunId)).released, true, "the Manager must still hold the parked run");
        assert.ok(await until(async () => !(await probeHeld(activeRunId)).held, 15_000), "a released run must free its slot");
      }
      const before = await runStatus();
      if (before?.state !== "completed" && !(await probeHeld(activeRunId)).held) {
        const r = await runRecoveredCli(["resume", activeRunId]);
        assert.equal(r.code, 0, `stock run resume failed: ${r.stderr}`);
        const resumed = await runStatus();
        assert.ok(resumed && resumed.epoch > expiredAttempt.epoch, "manual resume must fence with a new epoch");
      }
      const recovered = await runStatus();
      assert.ok(recovered?.state === "running" || recovered?.state === "completed", `unexpected run state: ${recovered?.state}`);
      console.log(`    evidence: recovery state=${recovered.state} epoch=${expiredAttempt.epoch}->${recovered.epoch}`);
    }
    recoveredAttempt = true;
  });

  await cell("6. The same run completes and consumes the checkpoint answer once", async () => {
    assert.ok(recoveredAttempt, "cell 5 did not verify recovery");
    // An operator answer recorded while the driver was expired settles the checkpoint durably but
    // must not have advanced the run (4b); only the recovered drive may consume it.
    if (!answeredWhileExpired) {
      const res = await runRecoveredCli(["answer", activeRunId, checkpointStep, "--value", '"approved"']);
      console.log(`    evidence: answer exit=${res.code} err=${res.stderr.trim().split("\n")[0]?.slice(0, 200)}`);
      // 4b's answer can time out with its outcome unknown and still land. Its step is then
      // settled, this second answer is refused, and the run must still complete on that one answer.
      const earlierLanded = res.code !== 0 && /that step has already settled/.test(res.stderr);
      if (earlierLanded) console.log("    evidence: 4b's timed-out answer had landed; the recovered drive consumes it");
      else assert.equal(res.code, 0, `run-answer failed: ${res.stderr}`);
    } else console.log("    evidence: answer was recorded while expired; recovered drive consumes it");
    assert.ok(await until(async () => (await runStatus())?.state === "completed", 15_000), "workflow did not complete after checkpoint answer");
    let resumeRefusal: string | undefined;
    if (completeBeforeProbe) {
      assert.ok(completedView);
      const refusal = await runRecoveredCli(["resume", activeRunId, "--json"]);
      assert.equal(refusal.code, 2, `resuming a completed workflow should refuse: ${refusal.stdout} ${refusal.stderr}`);
      const { error } = JSON.parse(refusal.stdout || refusal.stderr) as { error: { code: string; message: string } };
      assert.equal(error.code, "LIFECYCLE_BLOCKED");
      assert.match(error.message, /is already completed/);
      resumeRefusal = error.message;
    }
    const view = await journalView();
    assert.ok(view.journal.some(row => row.kind === "step" && row.effect === "sleep"), "recovery must keep the original timer journal");
    const answers = view.journal.filter(row => row.kind === "step" && row.step === checkpointStep && row.state === "settled");
    assert.equal(answers.length, 1, `expected exactly one settled checkpoint row: ${JSON.stringify(answers)}`);
    const [answer] = answers;
    assert.ok(answer?.kind === "step" && answer.outcome === "resolved" && answer.answer?.value === "approved", JSON.stringify(answer));
    if (completedView) {
      assert.deepEqual(view.status, completedView.status, "refused resume must leave the completed status unchanged");
      assert.deepEqual(view.journal, completedView.journal, "refused resume must not append a second activation");
      console.log(`    evidence: manual resume after completion was refused without changing the journal: ${resumeRefusal?.replace(/\s+/g, " ")}`);
    }
  });
  // The stock authority route enrolls the managed agent itself. 8b keeps the fixture host's
  // interception path, which a platform that owns its own writers still uses.
  const enrollProbe = (mode: string) => new Promise<any>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("enroll probe timed out")), 10_000);
    enrollWaiters.push((x) => { clearTimeout(t); resolve(x); });
    managerProc!.stdin!.write(`ENROLL_PROBE ${mode}\n`);
  });
  await cell("8a. Stock authority route enrolls the manager's managed agent itself (200)", async () => {
    const r = await enrollProbe("stock");
    console.log(`    evidence: stock status=${r.status} error=${r.error}`);
    assert.equal(r.status, 200, r.error);
  });
  await cell("8b. Fixture host interception: real plane verifies the manager's own enrollment; forged proof and unledgered caller actor are refused", async () => {
    const before = fixtureHostEnrollments.length;
    const ok = await enrollProbe("host");
    const forged = await enrollProbe("host-forged");
    const intruder = await enrollProbe("host-intruder");
    console.log(`    evidence: host status=${ok.status} verified=${fixtureHostEnrollments.length - before} rec=${JSON.stringify(fixtureHostEnrollments.at(-1))}`);
    console.log(`    evidence: forged status=${forged.status} error=${forged.error.slice(0, 120)} | intruder status=${intruder.status} error=${intruder.error.slice(0, 120)}`);
    assert.equal(fixtureHostEnrollments.length - before, 1, "exactly the genuine enrollment must be verified");
    assert.equal(fixtureHostEnrollments.at(-1).instanceId, managerInstanceId);
    assert.equal(fixtureHostEnrollments.at(-1).owner, owner);
    assert.equal(fixtureHostEnrollments.at(-1).actor, "sdk_fixture");
    assert.equal(forged.status, 403);
    assert.match(forged.error, /proof does not match/);
    assert.equal(intruder.status, 403);
  });
  {
    // Drive one REAL spawn goal through the stock CLI against the registered manager, to capture the
    // exact next refusal on the accepted-goal path. Recorded as a gap, never counted as a pass.
    const before = fixtureHostEnrollments.length;
    const cliRaw = (argv: string[]) => new Promise<{ code: number | null; out: string }>((resolve) => {
      const p = spawn(process.execPath, ["--import", tsxLoader, cotalBin, ...argv, "--space", SPACE, "--server", SERVERS],
        { cwd: cliDir, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      p.stdout?.on("data", (d) => { out += d.toString(); });
      p.stderr?.on("data", (d) => { out += d.toString(); });
      const t = setTimeout(() => p.kill("SIGTERM"), 60_000);
      p.on("exit", (code) => { clearTimeout(t); resolve({ code, out }); });
    });
    const ps = await cliRaw(["ps"]);
    console.log(`  ? GAP discriminator: same askManager rail, non-goal 'cotal ps': exit=${ps.code} out=${ps.out.replace(/\s+/g, " ").slice(0, 300)}`);
    const sp = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const p = spawn(process.execPath, ["--import", tsxLoader, cotalBin, "spawn", "--detach", "--name", "sdk_fixture", "--space", SPACE, "--server", SERVERS],
        { cwd: cliDir, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      p.stdout?.on("data", (d) => { out += d.toString(); });
      p.stderr?.on("data", (d) => { out += d.toString(); });
      const t = setTimeout(() => p.kill("SIGTERM"), 60_000);
      p.on("exit", (code) => { clearTimeout(t); resolve({ code, out }); });
    });
    console.log(`  ? GAP (accepted-goal) real CLI spawn: exit=${sp.code} hostVerified=${fixtureHostEnrollments.length - before} out=${sp.out.replace(/\s+/g, " ").slice(0, 400)}`);
  }
  console.log("  ? GAP (accepted-goal, next exact call): enrollment MATERIAL needs a callout sentinel credential and an agent-bearer /exchange URL; this fixture broker runs static operator trust with no auth callout, so the fixture host cannot issue material without moving onto the real startAuthService daemon");

  await cell("7. Broker control: fail-closed verification after real broker credential expiration", async () => {
    const expiredDriverIdentity = newIdentity();
    // Mint 5-second credential
    const shortCreds = await mintCreds(auth, expiredDriverIdentity, "run-driver", {
      principal: { owner, actor: "wf_test" },
      runDriver: { endpoint: "manager", runId: activeRunId, takeoverId: "t1", instanceId: managerInstanceId, epoch: 1 },
      expiresInSeconds: 5,
    });
    // Verify initially connects
    const testNc = await connect({
      servers: SERVERS,
      reconnect: false,
      authenticator: credsAuthenticator(new TextEncoder().encode(shortCreds)),
    });
    assert.ok(testNc.info?.server_id);
    await testNc.close();

    // Wait 6 seconds for real expiration
    await wait(6000);

    let rejected = false;
    try {
      const failNc = await connect({
        servers: SERVERS,
        reconnect: false,
        authenticator: credsAuthenticator(new TextEncoder().encode(shortCreds)),
      });
      await failNc.close();
    } catch {
      rejected = true;
    }
    assert.ok(rejected, "expired credential was unexpectedly accepted by broker");
  });

  await provNc.drain().catch(() => provNc.close());
} finally {
  if (managerProc) await killAndAwaitExit(managerProc).catch(() => {});
  await timerWriter?.stop().catch(() => {});
  await timerNc?.close().catch(() => {});
  if (httpServer) await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
  releaseBroker();
  await killAndAwaitExit(broker);
}

console.log(`\nremote-ef-continuity: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
