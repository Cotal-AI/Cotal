/** Remaining acceptance: real signerless native manager, auth HTTP, encrypted broker callout,
 * issuer-observed keyed submission and actual seatless driver. No model seats or Cloud. */
if (process.argv[2] === "agent-bearer") {
  await import("../src/index.js");
  const { registry } = await import("@cotal-ai/core");
  const raw = process.argv.slice(3), values: Record<string, string | boolean> = {};
  for (let i = 0; i < raw.length; i++) {
    const flag = raw[i]!; if (!flag.startsWith("--")) throw new Error("fixture bearer expects flags");
    const next = raw[i + 1]; if (next && !next.startsWith("--")) { values[flag.slice(2)] = next; i++; }
    else values[flag.slice(2)] = true;
  }
  await registry.resolve<import("@cotal-ai/core").Command>("command", "agent-bearer").run({ values, positionals: [], raw });
  process.exit(0);
}
import nodeAssert from "node:assert/strict";
import { countedAssert, emitSentinel, privateUserHome } from "@cotal-ai/smoke-kit";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { availableParallelism, loadavg } from "node:os";
import { createServer } from "node:http";
import { connect as connectSocket, createServer as createRelay, type AddressInfo, type Socket } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { connect, credsAuthenticator, tokenAuthenticator } from "@nats-io/transport-node";
import {
  mintCreds, newIdentity, mintLifecycleUid, setupSpaceStreams, issuedUserCaller, resolveService,
  prepareKeyedRunSubmission, invokeKeyedRunSubmission, readKeyedRunSubmission, invokeCommand, inspectCredHealth,
  type RunStatusView,
} from "@cotal-ai/core";
import {
  cotalAuthProvider, deriveOwnerForIdpSubject, ensurePinnedIdp, grantActor, loadOwnerSecret, saveIdpSession, startAuthService,
  type AuthServiceHandle,
} from "../src/index.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { nativeRemoteManager } from "../../manager/smoke/_native-remote-manager.js";
import { interruptedRunRecoveryDir, readInterruptedRunRecovery } from "../../manager/src/interrupted-run-recovery.js";
import { bootDeliveryDaemon } from "../../manager/smoke/_boot-delivery.js";
import { homeCotalDir, recordMesh, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import "../../runtime/src/index.js";
privateUserHome();
const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;

const fx = await startHostedAuthFixture("keyed-native", 1), a = fx.accounts[0]!;
const previousHome = process.env.COTAL_HOME;
const home = join(fx.dir, "cli-home"); mkdirSync(home);
process.env.COTAL_HOME = home;
const { publicKey, privateKey } = await generateKeyPair("EdDSA");
const jwk = { ...await exportJWK(publicKey), kid: "keyed-idp", alg: "EdDSA" };
let runRecovery: "idp" | "idp-unsupported" | "idp-rate" | "connection" | "issuer" | "attempt" | "hold" | "permanent" | "rate-limit" | "rate-bare" | "rate-text" | "rate-read" | "cancel-wait" | "cancel-open" | "cancel-pair" | "not-implemented" | "unsupported-read" | undefined;
const pairRunIds = new Set<string>();
let recoveryRunId: string | undefined;
let recoveryRoot = "";
const recoveryFailures: string[] = [];
let recoveryRetryNoted = false;
/** When this run logged its retry after an identity-provider 429. */
let idpRateNotedAt: number | undefined;
let permanentRefusals = 0;
const idp = createServer(async (req, res) => {
  if (req.url === "/api/auth/token" && runRecovery === "idp") {
    recoveryFailures.push("IdP HTTP 500");
    runRecovery = "connection";
    res.writeHead(500).end();
    return;
  }
  if (req.url === "/api/auth/token" && runRecovery === "idp-unsupported") {
    // A token read is shared by every run still recovering. Answer 501 until this run
    // logs its retry, so an earlier run cannot spend the one refusal.
    if (!recoveryRetryNoted) {
      recoveryFailures.push(`IdP HTTP 501 at ${Date.now()}`);
      res.writeHead(501).end("plain");
      return;
    }
    recoveryFailures.push(`retried at ${Date.now()}`);
    runRecovery = undefined;
  }
  if (req.url === "/api/auth/token" && runRecovery === "idp-rate") {
    // A token read is shared by every run still recovering. Answer 429 until this run logs its
    // retry, so an earlier run cannot spend the refusal or be timed as this run's retry.
    if (idpRateNotedAt !== undefined) {
      recoveryFailures.push(`retried at ${Date.now()}`);
      runRecovery = undefined;
    } else {
      recoveryFailures.push(`IdP HTTP 429 at ${Date.now()}`);
      res.writeHead(429, { "retry-after": "2" }).end("plain");
      return;
    }
  }
  res.setHeader("content-type", "application/json");
  // A fresh short-lived proof makes each recovery attempt check the IdP, without a cache hit.
  res.end(JSON.stringify(req.url === "/api/auth/token" ? { token: await signProof("30s") } : { keys: [jwk] }));
});
await new Promise<void>(resolve => idp.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(idp.address() as import("node:net").AddressInfo).port}`;
const stateDir = join(fx.dir, "keyed-auth-state"); mkdirSync(stateDir);
ensurePinnedIdp(stateDir, `${origin}/api/auth`);
const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(a.store, a.space))!, origin, "keyed-human");
const cli = grantActor(stateDir, { owner, actor: "cli", scope: ["run", "supervise"], allowSubscribe: [], allowPublish: [] });
const signProof = (ttl: string) => new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: "keyed-idp" })
  .setSubject("keyed-human").setIssuer(origin).setAudience(origin).setIssuedAt().setExpirationTime(ttl).sign(privateKey);
let service: AuthServiceHandle | undefined;
let remote: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
const connections: Awaited<ReturnType<typeof connect>>[] = [];
let keyedHostCalls = 0, legacyHostAdmissions = 0;
let outageStart = Infinity;
const outageMs = 20_000;
const beforeSleepMs = 8_000;
const maxCredentialAgeMs = 30_000;
/** Time allowed for the driver to arm its pause between the parked row and the broker cut. It is a
 * delay, not a check that the pause is armed: nothing the suite can read says so. The driver appends
 * the row, then replays its journal and arms the pause, and a cut that lands inside that replay leaves
 * it waiting with no deadline. In the logs of three suite runs the first pause read began 14 to 77 ms
 * after the row; this is twenty times that. */
const armWindowMs = 1_500;
/** What the cell needs between the cut and the first sleep settling. The cut is the next statements
 * after the arm window (a flag and the socket destroys, no await between), so the margin only has to
 * cover a late timer or a slow turn of the event loop. Two seconds is about twenty times the few
 * milliseconds those statements take, and a settle that comes late only helps. */
const minSleepLeftAtCutMs = 2_000;
const standingRequests: { at: number; status: number }[] = [];
const brokerSockets = new Set<Socket>();
let brokerCut = false;
const brokerRelay = createRelay(client => {
  if (brokerCut) { client.destroy(); return; }
  const upstream = connectSocket(Number(new URL(fx.servers).port), "127.0.0.1");
  for (const socket of [client, upstream]) {
    brokerSockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => { brokerSockets.delete(socket); client.destroy(); upstream.destroy(); });
  }
  client.pipe(upstream).pipe(client);
});
const edge = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const now = Date.now();
    const request = req.method === "POST" ? JSON.parse(body).request : undefined;
    const standing = request?.operation === "renewStandingBundle";
    if (runRecovery === "cancel-open" && request?.kind === "manager-run-cancel" && request.stage === "commit") {
      // The intent is unobserved for this hold. Recovery may drop the note only after a committed revocation.
      await wait(1_000);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        v: 1, kind: "manager-run-cancel", requestId: request.requestId, runId: request.cancel.runId,
        stage: "commit", result: { kind: "refused-before-dispatch", code: "unavailable" },
      }));
      return;
    }
    if (request?.kind === "manager-run-attempt") {
      if (runRecovery === "permanent" && request.attempt?.epoch === 2) {
        permanentRefusals++;
        res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "the original run admission was revoked" }));
        return;
      }
      if (runRecovery === "connection") {
        recoveryFailures.push("exchange connection dropped");
        runRecovery = "issuer";
        req.socket.destroy();
        return;
      }
      if (runRecovery === "issuer") {
        recoveryFailures.push("issuer restart HTTP 403");
        runRecovery = "attempt";
        res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({
          error: `the auth service for space "${a.space}" is momentarily unavailable (it detected a fault and is restarting); retry shortly`,
        }));
        return;
      }
      if (runRecovery === "attempt" && request.attempt?.epoch === 2) {
        recoveryFailures.push("driver issuance HTTP 502");
        runRecovery = undefined;
        res.writeHead(502, { "content-type": "text/plain" }).end("Bad Gateway");
        return;
      }
      if (runRecovery === "hold" && request.attempt?.epoch === 2) {
        recoveryFailures.push(`driver issuance HTTP 502 at ${Date.now()}`);
        res.writeHead(502, { "content-type": "text/plain" }).end("Bad Gateway");
        return;
      }
      if (runRecovery === "rate-read" && request.operator?.runId === recoveryRunId && request.attempt === undefined) {
        if (recoveryFailures.length) {
          recoveryFailures.push(`retried at ${Date.now()}`);
          runRecovery = undefined;
        } else {
          recoveryFailures.push(`operator read HTTP 429 at ${Date.now()}`);
          res.writeHead(429, { "content-type": "application/json", "retry-after": "3" }).end(JSON.stringify({ error: "too many requests" }));
          return;
        }
      }
      if (runRecovery === "unsupported-read" && request.operator?.runId === recoveryRunId && request.attempt === undefined) {
        recoveryFailures.push("operator read HTTP 501");
        res.writeHead(501, { "content-type": "text/plain" }).end("plain");
        return;
      }
      if (runRecovery === "cancel-wait" && request.attempt?.epoch === 2) {
        recoveryFailures.push(`driver issuance HTTP 429 at ${Date.now()}`);
        res.writeHead(429, { "content-type": "application/json", "retry-after": "12" }).end(JSON.stringify({ error: "too many requests" }));
        return;
      }
      if (runRecovery === "cancel-open" && request.attempt?.epoch === 2) {
        if (!recoveryFailures.length) {
          recoveryFailures.push(`driver issuance HTTP 429 at ${Date.now()}`);
          res.writeHead(429, { "content-type": "application/json", "retry-after": "8" }).end(JSON.stringify({ error: "too many requests" }));
          return;
        }
        recoveryFailures.push(`retried at ${Date.now()}`);
        runRecovery = undefined;
      }
      if (runRecovery === "cancel-pair" && request.attempt?.epoch === 2 && pairRunIds.has(String(request.attempt.runId))) {
        const id = String(request.attempt.runId);
        if (!recoveryFailures.some((row) => row.startsWith(`429 ${id} `))) {
          recoveryFailures.push(`429 ${id} at ${Date.now()}`);
          res.writeHead(429, { "content-type": "application/json", "retry-after": "40" }).end(JSON.stringify({ error: "too many requests" }));
          return;
        }
      }
      if ((runRecovery === "rate-limit" || runRecovery === "rate-bare" || runRecovery === "rate-text") && request.attempt?.epoch === 2) {
        if (!recoveryFailures.length) {
          recoveryFailures.push(`driver issuance HTTP 429 at ${Date.now()}`);
          const text = runRecovery === "rate-text";
          res.writeHead(429, {
            "content-type": text ? "text/plain" : "application/json",
            ...(runRecovery === "rate-bare" ? {} : { "retry-after": "2" }),
          }).end(text ? "too many requests" : JSON.stringify({ error: "too many requests" }));
          return;
        }
        recoveryFailures.push(`retried at ${Date.now()}`);
        runRecovery = undefined;
      }
      if (runRecovery === "not-implemented" && request.attempt?.epoch === 2) {
        recoveryFailures.push("driver issuance HTTP 501");
        res.writeHead(501, { "content-type": "application/json" })
          .end(JSON.stringify({ error: "not implemented" }));
        return;
      }
    }
    const unavailable = req.url === "/manager-service-authority" && now >= outageStart && now < outageStart + outageMs;
    if (unavailable) {
      if (standing) standingRequests.push({ at: now, status: 503 });
      await wait(5_000);
      res.writeHead(503, { "content-type": "application/json" }).end('{"error":"backend_unavailable"}');
      return;
    }
    const upstream = await fetch(`${service!.publicUrl}${req.url}`, {
      method: req.method, headers: req.method === "POST" ? { "content-type": "application/json" } : {},
      ...(body ? { body } : {}),
    });
    if (standing) standingRequests.push({ at: now, status: upstream.status });
    res.writeHead(upstream.status, { "content-type": "application/json" }).end(await upstream.text());
  } catch (error) {
    res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: String(error) }));
  }
});

async function until<T>(description: string, observe: () => Promise<T | undefined>, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const result = await observe();
    if (result !== undefined) return result;
    assert.ok(Date.now() < end, description);
    await wait(200);
  }
}

// A cell added here polls run status across a broker cut. A closed connection is that poll waiting.
// Main's recovery checks use `until`, which does not swallow the error.
async function untilBroker<T>(description: string, observe: () => Promise<T | undefined>, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    let result: T | undefined;
    try {
      result = await observe();
    } catch (error) {
      const code = (error as { code?: string }).code;
      const waiting = error instanceof Error && (error.name === "ClosedConnectionError" || code === "unavailable" || code === "deadline-exceeded");
      if (!waiting) throw error;
    }
    if (result !== undefined) return result;
    assert.ok(Date.now() < end, description);
    await wait(200);
  }
}

/** Starts a cell with fresh standing credentials: the Manager's held supervisor credential, which
 * stands for the family adopted with it, is at most thirty seconds old. It claims nothing about where
 * the cut ends. A cut can last up to the 90 s release wait, and a renewal that falls inside it fails
 * and is retried when the link returns; cells passed that way in the logs. What a cell cannot survive
 * is the credential expiring, and thirty seconds of age leaves 98 s of a 128 s life for setup and the
 * cut. Reads the current Manager, because the restart cell replaces it. */
async function awaitFreshStandingFamily() {
  const read = () => {
    const held = inspectCredHealth((remote!.manager as unknown as { credentialRenewal: { remoteSupervisorCreds?: string } }).credentialRenewal.remoteSupervisorCreds ?? "");
    assert.ok(held.iat !== undefined && held.exp !== undefined, `the held supervisor credential has no readable lifetime (${held.state})`);
    return { lifeMs: (held.exp! - held.iat!) * 1000, leftMs: held.exp! * 1000 - Date.now() };
  };
  const end = Date.now() + read().lifeMs;
  for (;;) {
    const { lifeMs, leftMs } = read();
    if (leftMs >= lifeMs - maxCredentialAgeMs) {
      console.log(`standing credentials: ${Math.round(leftMs / 1000)}s left of a ${Math.round(lifeMs / 1000)}s life`);
      return;
    }
    assert.ok(Date.now() < end, `the standing credentials were not renewed within one life (${Math.round(leftMs / 1000)}s left of ${Math.round(lifeMs / 1000)}s)`);
    await wait(500);
  }
}

type JournalRow = RunStatusView["journal"][number];
const isParkedSleep = (row: JournalRow): row is Extract<JournalRow, { kind: "step" }> =>
  row.kind === "step" && row.step === "/sleep:before#0" && row.state === "pending";

/** Starts `count` runs and returns them once each is parked in its first sleep and has been given
 * {@link armWindowMs} to arm its pause, with at least {@link minSleepLeftAtCutMs} of the sleep still
 * left after that time, so the broker cut lands before the sleep settles. A run that is too late at
 * either check is let finish and replaced, up to three attempts, and the standing credentials are
 * checked again before each retry. */
async function startParked(
  count: number,
  start: () => Promise<string>,
  show: (runId: string) => Promise<RunStatusView>,
  describe: (runId: string) => string,
) {
  for (let attempt = 1; ; attempt++) {
    if (attempt > 1) await awaitFreshStandingFamily();
    const runIds: string[] = [];
    for (let n = 0; n < count; n++) runIds.push(await start());
    const parked: RunStatusView[] = [];
    for (const runId of runIds) {
      parked.push(await until(describe(runId), async () => {
        const view = await show(runId);
        return view?.journal.some(isParkedSleep) ? view : undefined;
      }, 10_000));
    }
    const sleepLeft = () => Math.min(...parked.map((view) => view.journal.find(isParkedSleep)!.startedAt + beforeSleepMs - Date.now()));
    let left = sleepLeft();
    console.log(`${count} run(s) parked with ${left}ms of the ${beforeSleepMs}ms sleep left (attempt ${attempt})`);
    let tooLate: string | undefined;
    if (left < armWindowMs + minSleepLeftAtCutMs) {
      tooLate = `it parked with ${left}ms of the sleep left, under the ${armWindowMs + minSleepLeftAtCutMs}ms that the ${armWindowMs}ms allowed for arming and the ${minSleepLeftAtCutMs}ms needed at the cut add up to`;
    } else {
      await wait(armWindowMs);
      left = sleepLeft();
      console.log(`${count} run(s) given ${armWindowMs}ms to arm; ${left}ms of the sleep left at the cut`);
      if (left >= minSleepLeftAtCutMs) return runIds.map((runId, i) => ({ runId, parked: parked[i]! }));
      tooLate = `only ${left}ms of the sleep were left after the ${armWindowMs}ms allowed for arming, under the ${minSleepLeftAtCutMs}ms needed at the cut`;
    }
    assert.ok(attempt < 3, `a run did not keep ${minSleepLeftAtCutMs}ms of its ${beforeSleepMs}ms sleep for the cut on each of three attempts; on the last, ${tooLate}`);
    for (const runId of runIds) {
      await until(`run ${runId} did not finish its sleep before the next attempt`, async () =>
        (await show(runId))?.status?.state === "completed" ? true : undefined, 30_000);
    }
  }
}

async function recoverInterruptedRun(
  start: () => Promise<string>,
  show: (runId: string) => Promise<RunStatusView>,
  outcome: boolean | "rate-limit" | "rate-bare" | "rate-read" | "rate-text" | "idp-rate" | "idp-unsupported" | "not-implemented" | "unsupported-read" | "cancel-wait" | "cancel-open" | "cancel-backoff" | "restart" = false,
  bootAgain?: () => Promise<void>,
  onWait?: (readResumed?: () => boolean) => Promise<void>,
) {
  await awaitFreshStandingFamily();
  recoveryFailures.length = 0;
  recoveryRetryNoted = false;
  idpRateNotedAt = undefined;
  let resumedAt: number | undefined;
  saveIdpSession(homeCotalDir(), `${origin}/api/auth`, { token: "fixture-session", expiresAt: Math.floor(Date.now() / 1000) + 600, sub: "keyed-human" });
  const { runId, parked } = (await startParked(1, start, show, () => "run did not park before the outage"))[0]!;
  assert.equal(parked.status?.epoch, 1);
  const log = console.error;
  let releasePending = false;
  const recoveryLogs: string[] = [];
  const resumedLogs: string[] = [];
  console.error = (...args: unknown[]) => {
    const line = args.map(String).join(" ");
    releasePending ||= line.includes(runId) && (
      line.includes(`the "released" status write did not land`)
      || line.includes(`the "released" status was recorded after the broker became available`)
      || line.includes("released - JournalAppendRejected"));
    if (line.includes(runId) && /retrying automatic recovery|could not resume after the broker interruption/.test(line)) recoveryLogs.push(line);
    if (line.includes(runId) && line.includes("retrying automatic recovery") && line.includes("HTTP 501")) recoveryRetryNoted = true;
    if (line.includes(runId) && line.includes("retrying automatic recovery") && line.includes("HTTP 429")) idpRateNotedAt ??= Date.now();
    if (line.includes(runId) && line.includes("resumed on endpoint")) resumedAt ??= Date.now();
    if (line.includes(runId) && line.includes("resumed on endpoint")) resumedLogs.push(line);
    log(...args);
  };
  try {
    brokerCut = true;
    for (const socket of brokerSockets) socket.destroy();
    await until("the outage did not interrupt a journal append", async () => releasePending || undefined, 90_000);
    runRecovery = outcome === "restart" || outcome === "cancel-backoff" ? "hold"
      : outcome === true ? "permanent"
      : outcome === false ? "idp"
      : outcome;
    recoveryRunId = runId;
    brokerCut = false;
    if (outcome === true) {
      await until("the permanent issuer refusal did not stop recovery", async () => recoveryLogs[0], 20_000);
      await wait(2_500);
      assert.equal(permanentRefusals, 1);
      assert.equal(recoveryLogs.length, 1);
      assert.match(recoveryLogs[0]!, /could not resume after the broker interruption: .*the original run admission was revoked$/);
      assert.equal((await show(runId)).status?.state, "released");
      console.log("PASS a permanent issuer refusal ended automatic recovery on the first attempt");
      return;
    }
    if (outcome === "not-implemented") {
      await until("the unsupported issuance did not stop recovery", async () => recoveryLogs[0], 20_000);
      await wait(2_500);
      assert.equal(recoveryFailures.length, 1);
      assert.match(recoveryLogs[0]!, /could not resume/);
      assert.ok(!recoveryLogs[0]!.includes("Resume it"), recoveryLogs[0]);
      await untilBroker("the run did not stay released", async () => (await show(runId))?.status?.state === "released" ? true : undefined, 15_000);
      console.log("PASS an HTTP 501 ended automatic recovery on the first attempt");
      return;
    }
    if (outcome === "cancel-wait") {
      await until("automatic recovery did not start before the cancel", async () => recoveryLogs[0], 30_000);
      assert.match(recoveryLogs[0]!, /retrying automatic recovery/);
      const limitedAt = Number(/429.*?at (\d+)/.exec(recoveryFailures[0] ?? "")?.[1]);
      await onWait!();
      await until("the rate-limit wait did not finish", async () => Date.now() - limitedAt >= 18_000 ? true : undefined, 22_000);
      assert.equal(recoveryFailures.length, 1, recoveryFailures.join("\n"));
      assert.ok(!recoveryLogs.some((line) => /could not resume|was revoked/.test(line)), recoveryLogs.join("\n"));
      const view = await show(runId);
      assert.notEqual(view?.status?.epoch, 2);
      console.log("PASS a cancel during the rate-limit wait ended recovery with no new failure line");
      return;
    }
    if (outcome === "cancel-open") {
      await until("automatic recovery did not start before the uncommitted cancel", async () => recoveryLogs[0], 30_000);
      assert.match(recoveryLogs[0]!, /retrying automatic recovery/);
      await onWait!(() => resumedAt !== undefined);
      const noted = readInterruptedRunRecovery(interruptedRunRecoveryDir(recoveryRoot, a.space));
      assert.ok(noted.notes.some((item) => item.runId === runId), "a cancel that did not commit dropped the note");
      const recovered = await untilBroker("the run did not stay recoverable after the uncommitted cancel", async () => {
        const view = await show(runId);
        return view?.status && ["running", "completed"].includes(view.status.state) && view.status.epoch === 2 ? view : undefined;
      }, 40_000);
      assert.equal(recovered.status?.epoch, 2);
      assert.ok(!recoveryLogs.some((line) => /could not resume/.test(line)), recoveryLogs.join("\n"));
      console.log("PASS a cancel that did not commit during the rate-limit wait left the note and the run recoverable");
      return;
    }
    if (outcome === "rate-limit" || outcome === "rate-bare" || outcome === "rate-read" || outcome === "rate-text") {
      const bareMinute = outcome === "rate-bare";
      // A status read takes a fresh operator credential. Polling it before the recovery retry
      // would record that poll as the retry.
      if (outcome === "rate-read") {
        await until("the rate-limited read was not retried", async () => recoveryFailures.length >= 2 ? true : undefined, 40_000);
      }
      const recovered = await untilBroker("a rate-limited issuance did not recover", async () => {
        const view = await show(runId);
        return view?.status && ["running", "completed"].includes(view.status.state) && view.status.epoch === 2 ? view : undefined;
      }, bareMinute ? 180_000 : 40_000);
      const limitedAt = Number(/429.*?at (\d+)/.exec(recoveryFailures[0] ?? "")?.[1]);
      const retriedAt = Number(/retried at (\d+)/.exec(recoveryFailures[1] ?? "")?.[1]);
      const gap = retriedAt - limitedAt;
      if (outcome === "rate-limit" || outcome === "rate-text") assert.ok(gap >= 2_500, `recovery retried ${gap}ms after Retry-After: 2`);
      else if (bareMinute) assert.ok(gap >= 50_000, `recovery retried ${gap}ms after a rate limit with no Retry-After`);
      else assert.ok(gap >= 3_500, `recovery retried ${gap}ms after Retry-After: 3`);
      assert.equal(recovered.status?.epoch, 2);
      if (outcome !== "rate-read") assert.equal(recoveryLogs.length, 1);
      console.log(`PASS one HTTP 429 ${outcome} recovered inside the same window`);
      return;
    }
    if (outcome === "idp-unsupported") {
      await until("the identity-provider server error was not retried", async () =>
        recoveryLogs[0] && recoveryFailures.some((row) => row.startsWith("retried")) ? true : undefined, 40_000);
      assert.match(recoveryLogs[0]!, /retrying automatic recovery/);
      console.log("PASS one HTTP 501 from the identity provider was retried as a server error");
      return;
    }
    if (outcome === "idp-rate") {
      // A status read takes a fresh operator credential. Polling it before the recovery retry
      // spends the identity provider's 429, and the read comes back as main's internal refusal.
      await until("the identity-provider rate limit was not retried", async () =>
        recoveryFailures.some((row) => row.startsWith("retried")) ? true : undefined, 40_000);
      const recovered = await untilBroker("an identity-provider rate limit did not recover", async () => {
        const view = await show(runId);
        return view.status && ["running", "completed"].includes(view.status.state) && view.status.epoch === 2 ? view : undefined;
      }, 40_000);
      const limited = recoveryFailures.filter((row) => row.startsWith("IdP HTTP 429"));
      // The reader retries a 429 once itself, so this run saw at least two before it logged.
      assert.ok(limited.length >= 2, recoveryFailures.join("\n"));
      assert.match(recoveryLogs[0] ?? "", /retrying automatic recovery.*HTTP 429/);
      // The retry line is logged before the Retry-After wait, and the resume follows the retry.
      const gap = (resumedAt ?? 0) - (idpRateNotedAt ?? Infinity);
      assert.ok(gap >= 2_500, `run ${runId} resumed ${gap}ms after it logged the identity provider's HTTP 429 with Retry-After: 2`);
      assert.equal(recovered.status?.epoch, 2);
      console.log("PASS one identity-provider HTTP 429 recovered inside the same window");
      return;
    }
    if (outcome === "cancel-backoff") {
      await until("automatic recovery did not start before the cancel", async () => recoveryLogs[0], 30_000);
      assert.match(recoveryLogs[0]!, /retrying automatic recovery/);
      await onWait!();
      const revoked = await until("a cancel during the ordinary backoff did not report the revocation", async () =>
        recoveryLogs.find((line) => /could not resume.*revoked/.test(line)), 25_000);
      assert.match(revoked, /a revoked run is not resumed$/);
      assert.ok(!revoked.includes("Resume it"), revoked);
      const view = await show(runId);
      assert.equal(view.status?.state, "released");
      assert.notEqual(view.status?.epoch, 2);
      console.log("PASS a cancel during the ordinary backoff reported the revocation");
      return;
    }
    if (outcome === "unsupported-read") {
      await until("the unsupported read did not stop recovery", async () => recoveryLogs[0], 20_000);
      assert.match(recoveryLogs[0]!, /could not resume/);
      assert.ok(!recoveryLogs[0]!.includes("Resume it"), recoveryLogs[0]);
      await wait(2_500);
      assert.equal(recoveryLogs.length, 1);
      console.log(`PASS one HTTP 501 ${outcome} ended automatic recovery on the first attempt`);
      return;
    }
    if (outcome === "restart") {
      await until("automatic recovery did not start before the stop", async () => recoveryLogs[0], 30_000);
      assert.match(recoveryLogs[0]!, /retrying automatic recovery/);
      assert.equal(resumedLogs.length, 0, resumedLogs.join("\n"));
      await remote!.manager.stop();
      // An issuance already on the wire still has to be refused. The loop then sees the stop and leaves the note.
      await wait(1_000);
      const noted = readInterruptedRunRecovery(interruptedRunRecoveryDir(recoveryRoot, a.space));
      const row = noted.notes.find((item) => item.runId === runId);
      if (row === undefined) throw new Error("the stop left no note of the released run");
      assert.equal(row.epoch, parked.status?.epoch);
      runRecovery = undefined;
      await bootAgain!();
      const recovered = await untilBroker("the restarted Manager did not continue the released run from its note", async () => {
        const view = await show(runId);
        return view.status && ["running", "completed"].includes(view.status.state) && view.status.epoch === row.epoch + 1 ? view : undefined;
      }, 40_000);
      const left = readInterruptedRunRecovery(interruptedRunRecoveryDir(recoveryRoot, a.space));
      assert.ok(!left.notes.some((item) => item.runId === runId), "the note was still there after the resume");
      assert.ok(resumedLogs.length >= 1, resumedLogs.join("\n"));
      assert.equal(recovered.status?.epoch, row.epoch + 1);
      console.log("PASS the same Manager continued a released run from its note after it stopped during recovery");
      return;
    }
    await until("automatic recovery did not reach driver issuance after the transient errors", async () => runRecovery === undefined || undefined, 80_000);
    const recovered = await until("the Manager did not recover its released run", async () => {
      const view = await show(runId);
      return view?.status && ["running", "completed"].includes(view.status.state) && view.status.epoch === 2 ? view : undefined;
    }, 75_000);
    assert.deepEqual(recoveryFailures, ["IdP HTTP 500", "exchange connection dropped", "issuer restart HTTP 403", "driver issuance HTTP 502"]);
    assert.equal(recoveryLogs.length, 1);
    assert.match(recoveryLogs[0]!, /retrying automatic recovery.*HTTP 500/);
    assert.equal(recovered.status?.holder.split(".")[0], parked.status?.holder.split(".")[0]);
    assert.equal(recovered.status?.fencingToken, 2);
    assert.deepEqual(recovered.journal.flatMap(row => row.kind === "activation" ? [row.epoch] : []), [1, 2]);
    console.log("PASS the same Manager reactivated exactly once after temporary authority failures without a resume command");
  } finally {
    brokerCut = false;
    runRecovery = undefined;
    recoveryRunId = undefined;
    console.error = log;
  }
}

async function recoverTwoRateLimitWaits(
  start: () => Promise<string>,
  show: (runId: string) => Promise<RunStatusView>,
  cancel: (runId: string) => Promise<void>,
) {
  await awaitFreshStandingFamily();
  recoveryFailures.length = 0;
  pairRunIds.clear();
  saveIdpSession(homeCotalDir(), `${origin}/api/auth`, { token: "fixture-session", expiresAt: Math.floor(Date.now() / 1000) + 600, sub: "keyed-human" });
  const log = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
    log(...args);
  };
  const released = (runId: string) => lines.some((line) => line.includes(runId) && (
    line.includes(`the "released" status write did not land`)
    || line.includes(`the "released" status was recorded after the broker became available`)
    || line.includes("released - JournalAppendRejected")));
  const notes = () => readInterruptedRunRecovery(interruptedRunRecoveryDir(recoveryRoot, a.space)).notes.map((item) => item.runId);
  try {
    const started = await startParked(2, start, show, (runId) => `run ${runId} did not park before the outage`);
    const [earlier, later] = started.map((row) => row.runId) as [string, string];
    for (const { parked } of started) assert.equal(parked.status?.epoch, 1);
    pairRunIds.add(earlier);
    pairRunIds.add(later);
    brokerCut = true;
    for (const socket of brokerSockets) socket.destroy();
    await until("the outage did not interrupt both journal appends", async () =>
      released(earlier) && released(later) ? true : undefined, 90_000);
    runRecovery = "cancel-pair";
    brokerCut = false;
    await until("both runs did not enter a rate-limit wait", async () =>
      recoveryFailures.some((row) => row.startsWith(`429 ${earlier} `)) && recoveryFailures.some((row) => row.startsWith(`429 ${later} `))
        ? true : undefined, 40_000);
    await wait(300);
    assert.ok(notes().includes(earlier) && notes().includes(later), notes().join(","));
    await cancel(earlier);
    await until("the earlier run's note was not dropped", async () => notes().includes(earlier) ? undefined : true, 5_000);
    assert.ok(notes().includes(later), "the later run's note was dropped with the earlier cancel");
    assert.ok(!lines.some((line) => line.includes(earlier) && /could not resume|was revoked/.test(line)), lines.filter((line) => line.includes(earlier)).join("\n"));
    const recovered = await untilBroker("the later run did not recover from its own rate-limit wait", async () => {
      const view = await show(later);
      return view.status && ["running", "completed"].includes(view.status.state) && view.status.epoch === 2 ? view : undefined;
    }, 80_000);
    assert.equal(recovered.status?.epoch, 2);
    const earlierView = await show(earlier);
    assert.equal(earlierView.status?.state, "released");
    assert.notEqual(earlierView.status?.epoch, 2);
    assert.ok(!lines.some((line) => line.includes(earlier) && /could not resume|was revoked/.test(line)), lines.filter((line) => line.includes(earlier)).join("\n"));
    console.log("PASS two rate-limit waits ended on their own: the earlier cancel dropped its note, and the later run recovered");
  } finally {
    brokerCut = false;
    runRecovery = undefined;
    pairRunIds.clear();
    console.error = log;
  }
}

async function restartAuthority(root: string, runIds: string[], manager: Awaited<ReturnType<typeof nativeRemoteManager>>) {
  const { state: { instanceId }, remote: { supervisorCreds } } = manager;
  const renewedSupervisor = () => (manager.manager as unknown as { credentialRenewal: { remoteSupervisorCreds?: string } }).credentialRenewal.remoteSupervisorCreds;
  const entry = fileURLToPath(new URL("../../../bin/dist/cotal.js", import.meta.url));
  const cli = (args: string[]) => new Promise<{ code: number | string; text: string }>((resolve) => {
    execFile(process.execPath, [entry, ...args, "--space", a.space, "--on", instanceId], { cwd: root, timeout: 15_000 }, (error, stdout, stderr) => {
      const text = `${stdout}${stderr}`.trim();
      // A killed read has no exit status. The probe records it as a timeout, and keeps anything it printed.
      const timedOut = !!error && (error as { killed?: boolean }).killed === true;
      resolve({ code: timedOut ? "timeout" : (error?.code ?? 0), text: text || (error instanceof Error ? error.message : "") });
    });
  });
  const probe = () => Promise.all(runIds.map(runId => cli(["run", "show", runId, "--json"])));
  const baseline = await probe();
  assert.ok(baseline.every(result => result.code === 0), `run show must answer before the restart: ${baseline.find(result => result.code !== 0)?.text}`);
  const { renewAt, exp } = inspectCredHealth(supervisorCreds);
  assert.ok(renewAt && exp);
  await wait(Math.max(0, renewAt * 1000 - Date.now() - 1_000));
  outageStart = Date.now();
  const restoredAt = outageStart + outageMs;
  console.log(`authority restart: ${outageMs}ms outage, original supervisor expires ${exp * 1000 - restoredAt}ms from restoration`);
  let firstStatus: number | undefined;
  let adoption: number | undefined;
  let duringRefusal: string | undefined;
  // A run show can use the whole 15s probe. Adoption is the assignment of the renewed
  // supervisor credential, so that clock is not the moment the show returns.
  const watchAdoption = (async () => {
    while (adoption === undefined && Date.now() < restoredAt + 12_000) {
      if (renewedSupervisor() !== supervisorCreds) adoption = Date.now() - restoredAt;
      else await wait(200);
    }
  })();
  while (Date.now() < restoredAt + 12_000) {
    // The refusal is already in hand. Another read started now cannot finish
    // until after restoration, and that wait pushes the recovery sample past 10s.
    if (duringRefusal && Date.now() < restoredAt) {
      await wait(restoredAt - Date.now());
      continue;
    }
    const at = Date.now() - restoredAt;
    // Three shows plus ps at once miss the 15s print when the machine is busy.
    // One show records the refusal. All three are read again after restoration.
    const ids = duringRefusal ? runIds : runIds.slice(0, 1);
    const [results, managerStatus] = await Promise.all([
      Promise.all(ids.map(runId => cli(["run", "show", runId, "--json"]))),
      at < -10_000 ? cli(["ps", "--json"]) : undefined,
    ]);
    if (managerStatus && typeof managerStatus.code === "number") assert.equal(managerStatus.code, 0, `Manager ps must still answer: ${managerStatus.text}`);
    const allOk = results.every(result => result.code === 0);
    const refusal = results.find((result) => typeof result.code === "number" && result.code !== 0)
      ?? results.find((result) => result.code === "timeout" && result.text.includes('"code":"unavailable"'));
    if (at < 0 && refusal) duringRefusal ??= refusal.text;
    if (at >= 0 && allOk) firstStatus ??= Date.now() - restoredAt;
    console.log(`run show at ${at}ms from authority restoration: ${results.map(result => result.code).join(",")}${allOk ? "" : ` ${results.find(result => result.code !== 0)?.text}`}`);
    if (firstStatus !== undefined && adoption !== undefined) break;
    await wait(1_000);
  }
  await watchAdoption;
  console.log("standing renewal HTTP results (ms from restoration):", standingRequests.map(row => [row.at - restoredAt, row.status]));
  assert.ok(standingRequests.some(row => row.status === 503), "scheduled renewal must hit the restart");
  const load = () => `host load ${loadavg().map((value) => value.toFixed(1)).join(" ")} on ${availableParallelism()} processors`;
  assert.match(duringRefusal ?? "", /"cause":\{"code":"unavailable"\}/, `the outage must return a retryable native code (${load()})`);
  assert.match(duringRefusal ?? "", /retry the read in a few seconds/);
  const renewed = standingRequests.find(row => row.at >= restoredAt && row.status === 200);
  assert.ok(renewed && renewed.at - restoredAt < 8_000, "standing renewal must retry within 8 seconds of restoration");
  assert.ok(adoption !== undefined && adoption >= 0 && adoption < 10_000, `standing family adoption after authority restoration: ${adoption}ms (${load()})`);
  assert.ok(firstStatus !== undefined && firstStatus < 10_000, `run show recovery after authority restoration: ${firstStatus}ms (${load()})`);
  console.log(`PASS Manager adopted the renewed family within ${adoption}ms and all three run-status reads recovered within ${firstStatus}ms of authority restoration`);
}
async function post<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`${service!.url}${path}`, { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${service!.cap}` }, body: JSON.stringify(body) });
  const result = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${result.error ?? "refused"}`);
  return result;
}
try {
  await setupSpaceStreams({ servers: fx.servers, space: a.space, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space: a.space, servers: fx.servers, auth: a.auth, reloadStoreIdentity: a.store.identity });
  service = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() },
    space: a.space, servers: fx.servers, stateDir, store: a.store, storeIdentity: a.store.identity,
    publicFace: { port: 0, trustedProxy: false }, standingRenewableTtlSeconds: Number(process.env.F_STANDING_TTL ?? 128) });
  const root = join(fx.dir, "keyed-manager"); mkdirSync(root);
  recoveryRoot = root;
  await new Promise<void>(resolve => edge.listen(0, "127.0.0.1", resolve));
  const edgeUrl = `http://127.0.0.1:${(edge.address() as AddressInfo).port}`;
  await new Promise<void>(resolve => brokerRelay.listen(0, "127.0.0.1", resolve));
  const brokerUrl = `nats://127.0.0.1:${(brokerRelay.address() as AddressInfo).port}`;
  const dir = userAuthStateDir(root, a.space);
  const store = workspaceSecretStore(root);
  mkdirSync(dir, { recursive: true });
  const sentinel = join(dir, "sentinel.creds");
  writeFileSync(sentinel, a.sentinelCreds, { mode: 0o600 });
  recordMesh({ space: a.space, server: fx.servers, root, mode: "user", origin: "manual", policy: { events: "required" },
    userAuth: { provider: "cotal", remote: true, idp: { url: `${origin}/api/auth`, issuer: origin, audience: origin }, endpoints: { url: edgeUrl }, sentinelCredsPath: sentinel }, ts: new Date().toISOString() });
  saveIdpSession(homeCotalDir(), `${origin}/api/auth`, { token: "fixture-session", expiresAt: Math.floor(Date.now() / 1000) + 600, sub: "keyed-human" });
  const exchangeUrl = service.publicUrl!;
  async function bootManager() {
    return nativeRemoteManager({ space: a.space, servers: brokerUrl, root, exchangeUrl, execution: "runtime", runtime: "pty",
      call: async request => {
        if (request.kind === "manager-run-submission") keyedHostCalls++;
        if (request.kind === "manager-run-admission") legacyHostAdmissions++;
        if (request.operation === "renewStandingBundle") return cotalAuthProvider.managerServiceAuthority!({ store, dir, request });
        if (request.kind === "manager-run-attempt") return cotalAuthProvider.requestRemoteRunAttempt!({ store, dir, request });
        if (request.kind === "manager-run-cancel") return cotalAuthProvider.requestRemoteRunCancel!({ store, dir, request });
        return post("/manager-service-authority", { idpToken: await signProof("10m"), request });
      } });
  }
  remote = await bootManager();
  assert.equal(remote.owner, owner);
  async function dial() {
    const exchange = await post<{ token: string }>("/exchange", { idpToken: await signProof("10m"), actor: "cli", view: "manager-caller", managerInstanceId: remote!.state.instanceId });
    const nonce = mintLifecycleUid();
    const nc = await connect({ servers: fx.servers,
      authenticator: [credsAuthenticator(new TextEncoder().encode(a.sentinelCreds)), tokenAuthenticator(exchange.token)],
      name: nonce, inboxPrefix: `_INBOX_${nonce}`, maxReconnectAttempts: 0, timeout: 5000 });
    connections.push(nc);
    const caller = await issuedUserCaller(nc, a.space, nonce, { owner, actor: "cli", uid: cli.lifecycleUid! });
    const selected = await resolveService(nc, a.space, "manager", caller, { instanceId: remote!.state.instanceId, deadlineMs: 10_000 });
    return { nc, caller, selected };
  }
  const d = await dial(), source = { source: 'log("signerless keyed native");', file: "signerless-keyed.cotal.js" };
  const submission = prepareKeyedRunSubmission(a.space, d.selected, mintLifecycleUid(), source);
  const results = await Promise.all(Array.from({ length: 4 }, () => invokeKeyedRunSubmission(d.nc, a.space, submission, { deadlineMs: 30_000 })));
  const runId = results[0]!.runId!;
  assert.equal(new Set(results.map(r => r.runId)).size, 1);
  assert.equal((await readKeyedRunSubmission(d.nc, a.space, submission, { deadlineMs: 5000 })).runId, runId);
  assert.equal(legacyHostAdmissions, 0); assert.ok(keyedHostCalls >= 5);
  console.log("PASS actual signerless manager forwards only keyed HTTP protocol and original caller native issued evidence binds one run");
  let completed = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    const status = await invokeCommand(d.nc, a.space, d.selected, "run-status", { runId }, { deadlineMs: 5000 });
    assert.equal(status.reply.ok, true);
    if ((status.reply.data as { status?: { state: string } }).status?.state === "completed") { completed = true; break; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(completed); console.log("PASS actual signerless driver completes harmless run with no locally held account signer or model seat");
  // Fresh exchange is a new generation, not authority to take over the original reservation.
  const fresh = await dial(); assert.notEqual(fresh.caller.generation, d.caller.generation);
  const freshSameId = prepareKeyedRunSubmission(a.space, fresh.selected, submission.submissionId, source);
  await assert.rejects(invokeKeyedRunSubmission(fresh.nc, a.space, freshSameId, { deadlineMs: 5000 }));
  assert.equal((await readKeyedRunSubmission(d.nc, a.space, submission, { deadlineMs: 5000 })).runId, runId);
  console.log("PASS fresh issued generation cannot adopt the original binding, original exact pinned read remains stable");
  const runIds = [runId];
  for (let n = 0; n < 2; n++) {
    const next = await invokeKeyedRunSubmission(d.nc, a.space, prepareKeyedRunSubmission(a.space, d.selected, mintLifecycleUid(), source), { deadlineMs: 30_000 });
    assert.ok(next.runId);
    runIds.push(next.runId);
  }
  await restartAuthority(root, runIds, remote);
  let current = await dial();
  const call = async (command: string, data: Record<string, unknown>, deadlineMs: number) => {
    const once = () => invokeCommand(current.nc, a.space, current.selected, command, data, { deadlineMs });
    try {
      return await once();
    } catch (error) {
      // A closed broker connection is this call waiting for a new one.
      if (!(error instanceof Error && error.name === "ClosedConnectionError")) throw error;
      try { await current.nc.close(); } catch { /* the broker already dropped it */ }
      current = await dial();
      return await once();
    }
  };
  const start = async () => {
    const end = Date.now() + 30_000;
    for (;;) {
      try {
        const reply = await call("run-start", {
          source: 'await sleep("8s", { name: "before" }); await sleep("1s", { name: "after" });',
        }, 15_000);
        assert.equal(reply.reply.ok, true, JSON.stringify(reply.reply.error ?? reply.reply).slice(0, 400));
        return (reply.reply.data as { runId: string }).runId;
      } catch (error) {
        // The identity-provider 501 cell renews the serve connection out from under this call.
        // A late or missing reply is the next start waiting for the replacement endpoint.
        const code = (error as { code?: string }).code;
        const waiting = error instanceof Error && (error.name === "ClosedConnectionError" || code === "unavailable" || code === "deadline-exceeded");
        if (!waiting || Date.now() >= end) throw error;
        await wait(1_000);
      }
    }
  };
  const show = async (runId: string): Promise<RunStatusView> => {
    const reply = await call("run-status", { runId }, 5_000);
    assert.equal(reply.reply.ok, true, JSON.stringify(reply.reply.error ?? reply.reply).slice(0, 400));
    return reply.reply.data as RunStatusView;
  };
  const recoveryCells = [
    undefined, true, "not-implemented", "rate-limit", "rate-bare", "rate-read", "rate-text",
    "idp-rate", "unsupported-read", "idp-unsupported", "cancel-wait", "cancel-backoff", "cancel-open", "cancel-pair", "restart",
  ] as const;
  if (process.argv.includes("--workflow-preservation-repro")) {
    await recoverInterruptedRun(start, show, "cancel-open", undefined, async (readResumed) => {
      assert.ok(recoveryRunId);
      assert.equal(remote!.manager.hostedRunId(), recoveryRunId);
      const attempt = "workflow-review-recovery";
      try {
        const prepared = await remote!.manager.preparePreservation(attempt);
        assert.equal(prepared.ok, true);
        await wait(11_000);
        assert.equal(readResumed?.(), false);
        assert.equal(remote!.manager.hostedRunId(), recoveryRunId);
        console.log("PASS a recovering workflow is visible and cannot start another drive while preservation is held");
      } finally { remote!.manager.abortPreservation(attempt); }
    });
  } else {
  for (const outcome of recoveryCells) {
    if (outcome === "cancel-pair") {
      await recoverTwoRateLimitWaits(start, show, async (waiting) => {
        const reply = await call("run-cancel", { runId: waiting, reason: "stop the earlier waiting retry" }, 15_000);
        assert.equal(reply.reply.ok, true, JSON.stringify(reply.reply.error ?? reply.reply).slice(0, 500));
      });
      continue;
    }
    await recoverInterruptedRun(start, show, outcome, outcome === "restart" ? async () => {
      remote = await bootManager();
      await current.nc.close();
      current = await dial();
    } : undefined, outcome === "cancel-wait" || outcome === "cancel-backoff" ? async () => {
      const reply = await call("run-cancel", { runId: recoveryRunId, reason: "stop the waiting retry" }, 15_000);
      assert.equal(reply.reply.ok, true, JSON.stringify(reply.reply.error ?? reply.reply).slice(0, 500));
    } : outcome === "cancel-open" ? async () => {
      const reply = await call("run-cancel", { runId: recoveryRunId, reason: "stop the waiting retry" }, 15_000);
      assert.equal(reply.reply.ok, false, JSON.stringify(reply.reply.error ?? reply.reply).slice(0, 500));
    } : undefined);
  }
  }
  console.log(JSON.stringify({ scope: "owned native signerless Manager + actual auth HTTP/encrypted callout + driver, not Cloud/webhook/deployment",
    instanceId: remote.state.instanceId, epoch: remote.epoch, submissionId: submission.submissionId, runId, keyedHostCalls, legacyHostAdmissions,
    modelSeats: 0 }));
} finally {
  const errors: unknown[] = [];
  for (const close of [...connections.map(nc => () => nc.close()), () => remote?.manager.stop(), () => service?.close(), () => delivery?.stop(),
    () => brokerRelay.listening ? new Promise<void>(resolve => {
      for (const socket of brokerSockets) socket.destroy();
      brokerRelay.close(() => resolve());
    }) : undefined,
    () => edge.listening ? new Promise<void>(resolve => edge.close(() => resolve())) : undefined,
    () => new Promise<void>((resolve, reject) => idp.close(error => error ? reject(error) : resolve())), () => fx.stopBroker()]) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  console.log(JSON.stringify({ cleanup: errors.length ? "failed" : "complete", retainedScratch: fx.dir, scope: "owned signerless fixture only" }));
  if (previousHome === undefined) delete process.env.COTAL_HOME;
  else process.env.COTAL_HOME = previousHome;
  if (errors.length) throw new AggregateError(errors, "owned signerless fixture cleanup failed");
}
emitSentinel({ passed: counted.cells(), failed: 0 });
