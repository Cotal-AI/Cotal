/**
 * The auth-hosted registry's registration executor, a standing reconnecting authority client, and what
 * its terminal close does to the plane: before the plane's close it fences the plane through the
 * registry's own failure path; during the close, an EXITED write lost with it is logged as unconfirmed
 * and the close still finishes and releases the claim; any other EXITED failure fails the close and
 * keeps the claim held, on a retry too.
 *
 * Lever: the data account claim is re-pushed with the executor's user key revoked (full resolver),
 * so the broker drops it and refuses every redial of the same JWT, and nats-core closes it.
 *
 * Cells: control, a plane with the registry closes, releases its claim and raises no fatal; lever,
 * the executor's connection ends closed while the plane is open; it then fences the plane with the
 * registry's reason; a clean close completes; the claim reads released. Then a second lever whose
 * terminal close lands after the plane's close has begun (the registry's close has set closing, which
 * suppresses its onFailure): the close completes, the claim reads released, and no fatal is
 * raised, the registry status reads ready or exited, and one fixed line says exited is unconfirmed.
 * Control: an exited write that fails while the executor stays open still fails the close and keeps
 * the claim held, with no such line, and a retried close fails the same way (cells 13-15). A registry
 * failure on a plane another loss has fenced adds no second fence line (cell 16). Guards 17-18 measure
 * the denied and the loss error shapes on the real broker. Cell 19 is NOT REACHED on this fixture.
 *
 * Not verified: a denied exited write followed by a prompt executor close is not run end to end; the
 * denial's cause type is measured (cell 17) and the rule rejects it by type. The classification is tied
 * to the pinned nats-core 3.5.0 error shapes, and a client upgrade needs cells 17 and 18 rerun. A retried
 * close after an executor close that itself throws is not run: no lever makes the client's close throw
 * on a real broker, so cell 15 guards the retry contract on a clean teardown only. The stop's 1 s settle
 * timer is cleared after its race; that a stopping process is not held open by it is not observable here.
 *
 * NOT REACHED is counted apart from passed and failed. The during-close cells (7-12) are the suite's
 * reason to exist, so a run in which their timing window was not reached exits 1 even though nothing
 * failed: a green exit always means they were graded. Failure details are labels, states and error
 * class names only.
 *
 * Run: pnpm smoke:auth-registry-executor-closed   (needs nats-server on PATH)
 */
import { decode, encodeAccount, encodeUser, type Account } from "@nats-io/jwt";
import { Kvm } from "@nats-io/kv";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { connect, credsAuthenticator, PermissionViolationError, RequestError, type NatsConnection } from "@nats-io/transport-node";
import { connzRequestSubject, credsFromJwt, decodeRecordJson, epAuthBucket, mintCreds, newIdentity, pushAccountClaim, recordsBucket, recordSpecKey, recordStatusKey, RECORD_KINDS, REGISTRY_ENDPOINT, setupSpaceStreams } from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { registryService } from "../../registry/src/host.js";
import { openAuthAuthorityPlane, type AuthAuthorityPlaneHandle } from "../src/index.js";
import { openAuthorityClient } from "../src/authority-client.js";
import { parsePlaneClaimRow, PLANE_CLAIM_KEY } from "../src/plane-claim.js";
import { claimRegistryIdentity } from "../src/registry-state.js";
import { startHostedAuthFixture, type HostedAuthAccount } from "./_hosted-auth-fixture.js";

const CELLS = 19;
const LABELS = {
  control: "control: a plane hosting the registry closes and releases its plane claim",
  deliberate: "control: that deliberate close raises no fatal",
  lever: "lever: the registry executor's connection leaves the broker while the plane is open",
  fencedBefore: "a registry executor that closes before the plane's close fences the plane with the registry's reason",
  closes: "after the executor closes, a clean plane close completes",
  released: "after the executor closes, the plane claim row reads released",
  duringReached: "lever: the registry executor ends closed after the plane's close has begun",
  duringCloses: "a plane whose registry executor closes during its close still completes the close",
  duringReleased: "after an executor loss during close, the plane claim row reads released",
  duringNoFatal: "an executor loss during close raises no fatal",
  statusNotExited: "after an executor loss during close, the registry status reads ready or exited, never unreadable, and the close does not claim which",
  closeLine: "after an executor loss during close, the plane logs once that the exited status is unconfirmed",
  unrelatedRetained: "control: an exited-status write that fails while the executor stays open fails the close and keeps the claim held",
  unrelatedNoLine: "control: that failed close does not log the closed-executor line",
  unrelatedRetried: "control: a retried close after that failure fails again and the claim stays held",
  registryAfterFence: "a registry failure on a plane already fenced by another loss writes no second fence line",
  deniedShape: "guard: the pinned client reports a publish-denied request as a RequestError whose cause is a permission violation",
  lossShape: "guard: the pinned client reports a request rejected by its own connection's close as a RequestError whose cause is a RequestError",
  deniedThenClosed: "a denied exited write propagates as its own failure even when the executor closes right after",
} as const;

// Three separate counts. A NOT REACHED cell is neither passed nor failed; the sentinel counts graded
// cells only and the not-reached count is printed beside it.
let passed = 0, failed = 0, unreached = 0, duringGraded = false;
const check = (label: string, ok: boolean, detail?: unknown): void => {
  if (ok) { passed++; console.log(`  ✓ ${label}`); } else { failed++; console.log(`  ✗ FAIL: ${label}`, detail ?? ""); }
};
const notReached = (label: string, why: string): void => { unreached++; console.log(`  - NOT REACHED: ${label} (${why})`); };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (probe: () => boolean | Promise<boolean>, ms: number): Promise<boolean> => {
  const end = Date.now() + ms;
  for (;;) { if (await probe()) return true; if (Date.now() >= end) return false; await wait(100); }
};
const bytes = (value: string) => new TextEncoder().encode(value);
const errorName = (error: unknown) => error instanceof Error ? error.name : "non-error";

const fx = await startHostedAuthFixture("registry-executor", 5, { fullResolver: true });
const planes: AuthAuthorityPlaneHandle[] = [];
let system: NatsConnection | undefined;
try {
  for (const a of fx.accounts) await setupSpaceStreams({ servers: fx.servers, space: a.space, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  const sys = fx.accounts[0]!.auth.sys, sysId = newIdentity(), sysSigner = fromSeed(bytes(sys.signingSeed!));
  let systemJwt: string;
  try {
    systemJwt = await encodeUser("registry-executor-system", fromPublic(sysId.id), fromPublic(sys.pub), {
      pub: { allow: ["$SYS.REQ.ACCOUNT.*.CLAIMS.UPDATE", "$SYS.REQ.ACCOUNT.*.CONNZ"] }, sub: { allow: [`_INBOX_${sysId.id}.>`] },
    }, { signer: sysSigner, exp: Math.floor(Date.now() / 1000) + 600 });
  } finally { sysSigner.clear(); }
  system = await connect({ servers: fx.servers, authenticator: credsAuthenticator(bytes(credsFromJwt(systemJwt, sysId))), inboxPrefix: `_INBOX_${sysId.id}`, reconnect: false });
  const sysNc = system;
  const connz = async (account: HostedAuthAccount, name: string) => {
    const reply = (await sysNc.request(connzRequestSubject(account.accountPublicKey), bytes(JSON.stringify({ auth: true, limit: 1024 })), { timeout: 2_000 }))
      .json<{ server?: { id?: string }; data?: { connections?: Array<{ name?: string; authorized_user?: string }> } }>();
    const row = reply.data?.connections?.find((c) => c.name === name);
    return row === undefined ? undefined : { userNkey: row.authorized_user, serverId: reply.server?.id };
  };
  const revoke = async (account: HostedAuthAccount, userNkey: string, serverId: string): Promise<void> => {
    const start = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) <= start) await wait(20);
    const original = decode<Account>(account.auth.account.jwt), operator = fromSeed(bytes(account.auth.operator.seed));
    let claim: string;
    try { claim = await encodeAccount(original.name, fromPublic(account.accountPublicKey), { ...original.nats, revocations: { ...(original.nats.revocations ?? {}), [userNkey]: Math.floor(Date.now() / 1000) } }, { signer: operator }); }
    finally { operator.clear(); }
    await pushAccountClaim(sysNc, { accountJwt: claim, expectedServerIds: [serverId], maxWaitMs: 3_000 });
  };
  const claimState = async (account: HostedAuthAccount): Promise<string> => {
    const c = await openAuthorityClient({ server: fx.servers, space: account.space, dataAccount: { pub: account.accountPublicKey, signingSeed: account.auth.account.signingSeed! },
      label: `harness:${account.space}`, grants: (id) => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
    try {
      const entry = await (await new Kvm(c.nc).open(epAuthBucket(account.space))).get(PLANE_CLAIM_KEY);
      return (entry ? parsePlaneClaimRow(entry.value)?.state : undefined) ?? "absent";
    } finally { await c.close(); }
  };
  const logs = new Map<string, string[]>();
  const open = (account: HostedAuthAccount, registryCredentialTtlSeconds?: number) => {
    const lines: string[] = [];
    logs.set(account.space, lines);
    return openAuthAuthorityPlane({ server: fx.servers, space: account.space, dir: account.stateDir,
      identityRoot: account.stateDir, identityStore: account.store, registryStore: account.store, registry: registryService,
      ...(registryCredentialTtlSeconds !== undefined ? { registryCredentialTtlSeconds } : {}),
      dataAccount: { pub: account.accountPublicKey, signingSeed: account.auth.account.signingSeed! }, log: (line) => lines.push(line) });
  };
  // The fixed operator line the close writes when its exited write was lost with an ended executor.
  // Its wording awaits approval; the cell matches its fixed prefix.
  const closeLineOf = (account: HostedAuthAccount) => (logs.get(account.space) ?? []).filter((line) => line.startsWith("registry: the exited status is unconfirmed")).length;
  // The registry's svc status as the records bucket holds it, read over a harness connection.
  const statusState = async (account: HostedAuthAccount): Promise<string> => {
    const identity = await claimRegistryIdentity(account.store, account.space, account.accountPublicKey);
    const c = await openAuthorityClient({ server: fx.servers, space: account.space, dataAccount: { pub: account.accountPublicKey, signingSeed: account.auth.account.signingSeed! },
      label: `harness:${account.space}`, grants: (id) => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
    try {
      const key = recordStatusKey(RECORD_KINDS.svc!, [REGISTRY_ENDPOINT, identity.instanceId]);
      const entry = await (await new Kvm(c.nc).open(recordsBucket(account.space))).get(key);
      if (!entry || entry.operation !== "PUT") return "absent";
      const state = (decodeRecordJson(entry.value, key) as { state?: unknown }).state;
      return typeof state === "string" ? state : "unreadable";
    } finally { await c.close(); }
  };
  const settledWithin = async (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => true), wait(ms).then(() => false)]);
  // Closed, not reconnecting: a reconnecting client keeps its native binding in the plane's custody.
  const ended = (plane: AuthAuthorityPlaneHandle, label: string) => {
    try { return !plane.nativeConnections().some((row) => row.label === label); } catch { return false; }
  };
  const closeOutcome = async (plane: AuthAuthorityPlaneHandle) => {
    const outcome = await Promise.race([plane.close().then(() => "closed", errorName), wait(30_000).then(() => "timeout")]);
    if (outcome === "closed") planes.splice(planes.indexOf(plane), 1);
    return outcome;
  };

  // Cells 1-2.
  const [a, b] = fx.accounts as [HostedAuthAccount, HostedAuthAccount];
  const control = await open(a); planes.push(control);
  const controlClose = await closeOutcome(control);
  const controlClaim = await claimState(a);
  check(LABELS.control, controlClose === "closed" && controlClaim === "released", { close: controlClose, claim: controlClaim });
  check(LABELS.deliberate, controlClose === "closed" && !(await settledWithin(control.fenced, 2_000)), { close: controlClose });

  // Cells 3-6.
  const plane = await open(b); planes.push(plane);
  const executorLabel = `cotal:registry-registration:${b.space}`;
  const executor = await connz(b, executorLabel);
  if (executor?.userNkey === undefined || executor.serverId === undefined) {
    for (const label of [LABELS.lever, LABELS.fencedBefore, LABELS.closes, LABELS.released]) notReached(label, "the broker reports no registry executor connection");
  } else {
    await revoke(b, executor.userNkey, executor.serverId);
    const gone = await until(async () => (await connz(b, executorLabel)) === undefined, 20_000);
    // A redial that is still running would show the label again; give nats-core time to give up.
    const stillGone = gone && (await wait(3_000), (await connz(b, executorLabel)) === undefined);
    if (!stillGone || !(await until(() => ended(plane, executorLabel), 10_000))) {
      for (const label of [LABELS.lever, LABELS.fencedBefore, LABELS.closes, LABELS.released]) notReached(label, "the executor connection did not end closed within 30 s");
    } else {
      check(LABELS.lever, true);
      const reason = await Promise.race([plane.fenced, wait(10_000).then(() => undefined)]);
      check(LABELS.fencedBefore, typeof reason === "string" && reason.startsWith("registry: "), { fenced: reason === undefined ? "not within 10 s" : reason.startsWith("registry: ") ? "registry" : "other" });
      const closed = await closeOutcome(plane);
      check(LABELS.closes, closed === "closed", { close: closed });
      const claim = await claimState(b);
      check(LABELS.released, claim === "released", { claim });
    }
  }

  // Cells 7-12: the executor's terminal close lands after the plane's close has begun. The broker
  // drops the revoked connection first; nats-core then redials and closes it on the next refusal,
  // so a close started at the drop meets the terminal close while it runs. The cells are graded only
  // when the order is measured that way.
  const c = fx.accounts[2]!;
  const duringLabels = [LABELS.duringReached, LABELS.duringCloses, LABELS.duringReleased, LABELS.duringNoFatal, LABELS.statusNotExited, LABELS.closeLine];
  const planeC = await open(c); planes.push(planeC);
  const executorC = await connz(c, `cotal:registry-registration:${c.space}`);
  if (executorC?.userNkey === undefined || executorC.serverId === undefined) for (const label of duringLabels) notReached(label, "the broker reports no registry executor connection");
  else {
    const labelC = `cotal:registry-registration:${c.space}`;
    await revoke(c, executorC.userNkey, executorC.serverId);
    const dropped = await until(async () => (await connz(c, labelC)) === undefined, 20_000);
    const endedBeforeClose = ended(planeC, labelC);
    const closing = closeOutcome(planeC);
    const endedDuring = !endedBeforeClose && await until(() => ended(planeC, labelC), 30_000);
    const closed = await closing;
    if (!dropped || endedBeforeClose || !endedDuring) for (const label of duringLabels) notReached(label, !dropped ? "the executor connection was not dropped within 20 s" : endedBeforeClose ? "the executor ended closed before the close began" : "the executor did not end closed during the close");
    else {
      duringGraded = true;
      check(LABELS.duringReached, true);
      check(LABELS.duringCloses, closed === "closed", { close: closed });
      const claim = await claimState(c);
      check(LABELS.duringReleased, claim === "released", { claim });
      check(LABELS.duringNoFatal, !(await settledWithin(planeC.fenced, 2_000)));
      const status = await statusState(c);
      // A write lost with its connection may or may not have reached the broker, so either state is
      // legitimate; the close must say it is unconfirmed (cell 12) rather than assume one.
      check(LABELS.statusNotExited, status === "ready" || status === "exited", { status });
      check(LABELS.closeLine, closeLineOf(c) === 1, { lines: closeLineOf(c) });
    }
  }

  // Cells 13-15: an exited write that fails for another reason, with the executor still open. The
  // records bucket's status key is made unwritable for this one write by deleting the svc spec row
  // the writer requires (writeServiceStatus checks the registered spec first), so it refuses with
  // failed-precondition while the executor connection stays live.
  const d = fx.accounts[3]!;
  const planeD = await open(d); planes.push(planeD);
  const identityD = await claimRegistryIdentity(d.store, d.space, d.accountPublicKey);
  const harnessD = await openAuthorityClient({ server: fx.servers, space: d.space, dataAccount: { pub: d.accountPublicKey, signingSeed: d.auth.account.signingSeed! },
    label: `harness:${d.space}`, grants: (id) => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
  let specRemoved = false;
  try {
    const kv = await new Kvm(harnessD.nc).open(recordsBucket(d.space));
    const specKey = recordSpecKey(RECORD_KINDS.svc!, [REGISTRY_ENDPOINT, identityD.instanceId]);
    const spec = await kv.get(specKey);
    if (spec?.operation === "PUT") { await kv.delete(specKey); specRemoved = true; }
  } finally { await harnessD.close(); }
  if (!specRemoved) for (const label of [LABELS.unrelatedRetained, LABELS.unrelatedNoLine, LABELS.unrelatedRetried]) notReached(label, "the registry's svc spec row could not be located to make the exited write fail");
  else {
    const executorD = await connz(d, `cotal:registry-registration:${d.space}`);
    const closedD = await closeOutcome(planeD);
    const claimD = await claimState(d);
    check(LABELS.unrelatedRetained, executorD !== undefined && closedD !== "closed" && closedD !== "timeout" && claimD === "held", { executorOpenAtClose: executorD !== undefined, close: closedD, claim: claimD });
    check(LABELS.unrelatedNoLine, closeLineOf(d) === 0, { lines: closeLineOf(d) });
    // The retry must not find the publication forgotten: the first failure is kept and the claim held.
    const retriedD = await closeOutcome(planeD);
    const claimRetried = await claimState(d);
    check(LABELS.unrelatedRetried, retriedD !== "closed" && retriedD !== "timeout" && claimRetried === "held", { close: retriedD, claim: claimRetried });
  }

  // Cell 16: a registry failure on a plane another loss has already fenced. The mint writer is revoked and
  // the plane fences on it. The fence aborts the registry lane, so the registry's next serve credential
  // renewal (an 8 s rehearsal lifetime here) is refused by its own availability check and reported
  // through the registry's failure path, which must add no second fence line. The executor's own close
  // after the fence is the abort's, not a loss, so it is not the failure this cell waits for.
  const f = fx.accounts[4]!;
  const planeF = await open(f, 8); planes.push(planeF);
  const mintF = await connz(f, `cotal:auth-mint:${f.space}`);
  if (mintF?.userNkey === undefined || mintF.serverId === undefined) notReached(LABELS.registryAfterFence, "the broker reports no mint writer connection");
  else {
    await revoke(f, mintF.userNkey, mintF.serverId);
    const firstReason = await Promise.race([planeF.fenced, wait(20_000).then(() => undefined)]);
    const fenceLines = () => (logs.get(f.space) ?? []).filter((line) => line.startsWith("auth-plane: "));
    if (firstReason === undefined || !firstReason.includes(`standing cotal:auth-mint:${f.space} connection`) || fenceLines().length !== 1) {
      notReached(LABELS.registryAfterFence, "the mint writer's loss did not fence the plane with one line within 20 s");
    } else {
      // Past one full rehearsal lifetime, so the serve credential's renewal has run against the aborted lane.
      await wait(12_000);
      const lines = fenceLines();
      check(LABELS.registryAfterFence, lines.length === 1 && lines[0] === `auth-plane: ${firstReason}`, { fenceLines: lines.length });
    }
  }

  // Cells 17-18 are guards that were never red: they measure the two error shapes publishExited tells
  // apart, on the real broker and the pinned client, and depend on nats-core only, not on this branch.
  const e = fx.accounts[0]!;
  const shapeId = newIdentity(), shapeSigner = fromSeed(bytes(e.auth.account.signingSeed!));
  let shapeJwt: string;
  try {
    shapeJwt = await encodeUser("registry-executor-shape", fromPublic(shapeId.id), fromPublic(e.accountPublicKey), {
      pub: { allow: ["registry-shape.allowed"] }, sub: { allow: [`_INBOX_${shapeId.id}.>`, "registry-shape.allowed"] },
    }, { signer: shapeSigner, exp: Math.floor(Date.now() / 1000) + 300 });
  } finally { shapeSigner.clear(); }
  const dialShape = () => connect({ servers: fx.servers, authenticator: credsAuthenticator(bytes(credsFromJwt(shapeJwt, shapeId))), inboxPrefix: `_INBOX_${shapeId.id}`, reconnect: false });
  const denied = await dialShape();
  try {
    const outcome = await denied.request("registry-shape.denied", undefined, { timeout: 5_000 }).then(() => "answered", (error: unknown) => error);
    check(LABELS.deniedShape, outcome instanceof RequestError && outcome.cause instanceof PermissionViolationError && !(outcome.cause instanceof RequestError),
      { type: errorName(outcome), cause: outcome instanceof Error ? errorName(outcome.cause) : "none" });
  } finally { await denied.close().catch(() => {}); }
  const closing = await dialShape();
  // A subscriber that never answers keeps the request in flight until the connection closes.
  const silent = closing.subscribe("registry-shape.allowed", { callback: () => {} });
  await closing.flush();
  const inFlight = closing.request("registry-shape.allowed", undefined, { timeout: 10_000 }).then(() => "answered", (error: unknown) => error);
  await wait(200);
  await closing.close();
  const lost = await inFlight;
  silent.unsubscribe();
  check(LABELS.lossShape, lost instanceof RequestError && lost.cause instanceof RequestError, { type: errorName(lost), cause: lost instanceof Error ? errorName(lost.cause) : "none" });
  // Cell 19 needs the registry's own exited write to be refused by a permission -ERR while its executor
  // stays open. That write rides the executor's JWT grants, which a harness cannot narrow without
  // closing the connection, so this fixture has no lever for it.
  notReached(LABELS.deniedThenClosed, "the executor's exited write cannot be permission-denied while its connection stays open on this fixture");
} catch (error) { check(`harness: ${errorName(error)}`, false); }
finally {
  for (const plane of planes.reverse()) await plane.close().catch((e: unknown) => console.log(`  cleanup: plane close refused (${errorName(e)})`));
  await system?.close();
  await fx.close();
  const ran = passed + failed + unreached;
  if (ran !== CELLS) check(`cell count: ran ${ran}, expected ${CELLS}`, false);
  console.log(`auth-registry-executor-closed: passed=${passed} failed=${failed} not-reached=${unreached}`);
  emitSentinel({ cells: passed + failed, passed, failed });
  if (!duringGraded) console.log("auth-registry-executor-closed: the during-close cells were not graded, so this run proves nothing about a loss during close");
  if (failed || !duringGraded) process.exitCode = 1;
}
process.exit(process.exitCode ?? 0);
