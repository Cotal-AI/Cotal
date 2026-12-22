/**
 * A later controller `cotal up` over a user stack whose auth member ended itself. Today that `up`
 * refuses LIFECYCLE_BLOCKED (stack-up.ts:1276-1279) because the broker runs and the auth member does
 * not. This suite pins what a recovery must start, what it must leave alone, and when it must still
 * refuse. It is a red reproduction: U1 and U3a fail on stock.
 *
 * Fixture: `_auth-member-stack.ts`, a private foreground user stack with the full account resolver.
 * S3 releases the foreground hold with SIGHUP, so no process holds the stack; S4 makes the exact dead
 * member through the lever (the auth scanner's key revoked in the data account), so the service takes
 * its real fenced exit. A launch is graded by occurrence: the same instance id, a new launchRequestId
 * and its own process, with readiness bound to that process (service-process.ts:670-673).
 *
 * Setup gates S3 and S4 are not cells: printed only when they do not hold. Cells: U1a-f what `up` starts; U2a-f what it leaves alone; U3a-b the persisted
 * relaunch record, and a cleared cap not reset by a restarted foreground up; U4 options in the request refuse; U5 a dead dependency refuses; U6 a stop the
 * operator asked for (the controller's process stop and its process-exit receipt) is not recovered;
 * U7 a live foreground holder, stopped so it cannot relaunch the member itself, refuses, with launches attributed by each record's launcher pid; U8 a changed endpoint
 * refuses (always NOT REACHED here: the controller route has no public face); U9 down then up control.
 * Output is labels, codes, booleans and counts. Processes are ended only by owned handles, the lever,
 * or a pid whose record's start token still names it; the scratch folder is kept if any cleanup step fails.
 *
 * Needs `nats-server` on PATH. Run: pnpm smoke:up-auth-member-recovery:live
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { chatStream, dlvStream, dmStream, inboxStream, mintCreds, newIdentity, taskStream } from "@cotal-ai/core";
import { AUTH_PIDFILE, deliveryCredsKey, findMesh, getSpaceAuth, localProcessPath, processStopped, readPidfile, spaceKey, userAuthStateDir, verifyIdentityPin, workspaceSecretStore } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { spawn } from "node:child_process";
import { foregroundCliProbe } from "./_foreground-cli-probe.js";
import { observeOwnedChild } from "./_foreground-owned-child.js";
import { cliEntry, killRecorded, processLive, provenGone, revokeAuthScanner, sleep, stackFixture, tsx, until, type Stack } from "./_auth-member-stack.js";
import { serviceDefinitionStore } from "../src/lib/service-definitions.js";
import { readStackJournal } from "../src/lib/stack-journal.js";
import { exitedUnreaped, observeServiceProcess, type ServiceInstance } from "../src/lib/service-instances.js";

process.env.DO_NOT_TRACK = "1";
if (process.platform !== "linux") skipSuite("the hold is released with SIGHUP and a dead auth member is read from Linux process state");
const CELLS = 22;
const LABELS = {
  u1a: "U1a a bare controller up over the dead auth member exits 0 with outcome ok",
  u1b: "U1b the same auth instance runs again under a new launchRequestId with its own new process",
  u1c: "U1c the new auth process has adapter readiness bound to it",
  u1d: "U1d the stack journal's auth member names the new process",
  u1e: "U1e the discovery record names the new pid and /health answers with the exchange issuer",
  u1f: "U1f the auth pidfile names the new pid with a matching pin",
  u2a: "U2a the broker occurrence is unchanged",
  u2b: "U2b the delivery occurrence and its credential file are unchanged",
  u2c: "U2c the space's message streams keep their creation times and none was recreated",
  u2d: "U2d the saved auth definition's revision and options are unchanged",
  u2e: "U2e the registry entry's user auth is unchanged",
  u2f: "U2f the auth instance's definition revision is unchanged",
  u3a: "U3a a recovery that passed U1e clears a planted capped relaunch record",
  u3b: "U3b a recovery refused for a changed endpoint leaves the planted relaunch record",
  u3c: "U3c after a recovery cleared the cap, a foreground up restarted within the stable time does not start its count again",
  u4: "U4 an up that names --auth-timeout over the dead member refuses and launches nothing",
  u5: "U5 an up over the dead member with delivery also gone refuses and launches neither",
  u6: "U6 an auth member stopped through the controller's process stop, recorded stopped with its process-exit receipt, is not started by up",
  u7: "U7 an up over the dead member while a foreground holder lives refuses and launches nothing of its own",
  u8: "U8 an up whose recovered daemon serves another public endpoint refuses",
  u9: "U9 control: down then up starts a fresh stack with a new auth launch and no relaunch record",
  u10: "U10 an up over the dead member with an unreadable relaunch record refuses and launches nothing",
} as const;

const stacks = stackFixture("auth-recovery");
// Three separate counts. A NOT REACHED cell is neither passed nor failed: a cell this fixture cannot
// reach (U3b, U8), one whose precondition is an earlier cell graded FAIL (U3a and U3c after U1e), and every
// cell whose own setup did not hold. The setup gates S3 and S4 are not cells. A setup that did not hold is
// never graded; it makes the suite exit 1 instead.
let passed = 0, failed = 0, unreached = 0, setupMissed = 0;
const check = (label: string, ok: boolean, detail?: unknown): void => {
  if (ok) { passed++; console.log(`  ✓ ${label}`); } else { failed++; console.log(`  ✗ FAIL: ${label}`, detail ?? ""); }
};
const notReached = (label: string, why: string): void => { unreached++; console.log(`  - NOT REACHED: ${label} (${why})`); };
/** A cell whose own setup did not hold is NOT REACHED with the setup's reason. */
const setupFailed = (label: string, why: string): void => { setupMissed++; notReached(label, `setup: ${why}`); };
/** Setup gates are not cells: printed only when they do not hold, counted in no column, and the suite exits 1. */
const GATES = {
  s3: "S3 setup: SIGHUP releases the foreground hold with exit 129 and leaves broker, delivery and auth running",
  s4: "S4 setup: the lever leaves the auth member positively dead while broker and delivery run",
} as const;
const gateMissed = (gate: string, why: string): void => { setupMissed++; console.log(`  - SETUP DID NOT HOLD: ${gate} (${why})`); };
const harness = (stage: string, error: unknown): void => check(`harness (${stage}): ${error instanceof Error ? error.name : "non-error"}`, false);
// An unread value is undefined, and `same` refuses it: two absent values are never equal evidence.
const sha = (path: string) => existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : undefined;
const occurrence = (m: ServiceInstance | undefined) => m?.process ? `${m.instanceId}|${m.launchRequestId}|${m.process.pid}|${m.process.token}` : undefined;
const same = (a: string | undefined, b: string | undefined) => a !== undefined && a === b;
const exchangeIssuer = (space: string) => `urn:cotal:auth:${space}`;
/** The relaunch record's path, its name built from the space's key as the product's per-space files are. */
const relaunchRecord = (stack: Stack) => join(stack.mesh, ".cotal", `auth-relaunch.${spaceKey(stack.space)}.json`);

/** Everything U2 compares, read from the stack's own records and broker. */
async function snapshot(stack: Stack) {
  const definition = stack.underHome(() => serviceDefinitionStore(stack.space).read("stack-auth"));
  const journal = stack.underHome(() => readStackJournal(stack.mesh)?.journal);
  const auth = await getSpaceAuth(workspaceSecretStore(stack.mesh), stack.space);
  let streams: string | undefined;
  if (auth) {
    let nc: NatsConnection | undefined;
    try {
      // A provisioner may subscribe only under its own inbox, so the client must use that prefix.
      const provisioner = newIdentity();
      nc = await connect({ servers: stack.server, authenticator: credsAuthenticator(new TextEncoder().encode(await mintCreds(auth, provisioner, "provisioner"))), inboxPrefix: `_INBOX_${provisioner.id}`, reconnect: false });
      // The provisioner holds STREAM.INFO per space stream, not STREAM.NAMES, so the fixed set a stack
      // creates is read one by one: each stream's name and creation time. A stream recreated by the up
      // shows a new creation time, one deleted shows as absent.
      const jsm = await jetstreamManager(nc);
      const rows: string[] = [];
      for (const name of [chatStream(stack.space), dmStream(stack.space), taskStream(stack.space), inboxStream(stack.space), dlvStream(stack.space)]) {
        const info = await jsm.streams.info(name).catch(() => undefined);
        rows.push(`${name}=${info ? info.created : "absent"}`);
      }
      streams = rows.join(",");
    } catch { streams = undefined; } finally { await nc?.close().catch(() => {}); }
  }
  return {
    broker: occurrence(stack.members("stack-broker")[0]),
    delivery: occurrence(stack.members("stack-delivery")[0]),
    auth: stack.members("stack-auth")[0],
    authDefinition: definition ? `${definition.record.revision}|${JSON.stringify(definition.record.value.launch)}` : undefined,
    journalAuthProcess: journal?.members.find((m) => m.role === "auth")?.process,
    journalOperation: journal?.operation,
    streams,
    deliveryCreds: sha(join(stack.mesh, ".cotal", deliveryCredsKey(stack.space, { injected: false, root: stack.mesh }))),
    userAuth: ((value) => value === undefined ? undefined : JSON.stringify(value))(stack.underHome(() => findMesh(stack.space)?.userAuth)),
  };
}
type Snapshot = Awaited<ReturnType<typeof snapshot>>;

/** S3: release the foreground hold, leaving the stack running. */
async function releaseHold(stack: Stack): Promise<boolean> {
  const before = { broker: occurrence(stack.running("stack-broker")[0]), delivery: occurrence(stack.running("stack-delivery")[0]), auth: occurrence(stack.running("stack-auth")[0]) };
  if (!stack.signal("SIGHUP")) return false;
  await until(() => stack.state.exited, 15_000);
  const after = { broker: occurrence(stack.running("stack-broker")[0]), delivery: occurrence(stack.running("stack-delivery")[0]), auth: occurrence(stack.running("stack-auth")[0]) };
  return stack.state.code === 129 && !existsSync(join(stack.mesh, ".cotal", "stack-foreground.hold"))
    && same(before.broker, after.broker) && same(before.delivery, after.delivery) && same(before.auth, after.auth);
}

type LeverResult = "dead" | "no-running-auth" | "no-scanner-to-revoke" | "still-running" | "not-proven-gone" | "launch-replaced" | "record-stopped" | "broker-or-delivery-down";
/** S4: the lever, held when the auth member is positively dead with the broker and delivery still running.
 *  Positive death is the recorded process proven gone by pid and start token, under the same launch. An
 *  exited process its new parent has not reaped yet (Linux state Z, same start token) is dead, by the
 *  product's own rule (observeServiceProcess). The record's state and the pidfile are evidence, not
 *  conditions: with no foreground up left, nothing settles the record, which stays as the launch wrote it
 *  (starting, running or unknown), and nothing removes the pidfile, until a controller does. A stopped
 *  record is not death. `lever` names the first condition that did not hold, from a closed set:
 *  - no-running-auth: no auth member was recorded running before the lever;
 *  - no-scanner-to-revoke: the broker reported no auth scanner connection, so nothing was revoked;
 *  - still-running: after 20 s the recorded process still runs (the lever did not end it);
 *  - not-proven-gone: after 20 s the process is neither running nor proven gone (`process` says how);
 *  - launch-replaced: the instance's record now names another launch or process;
 *  - record-stopped: the record reads stopping or stopped, or is absent;
 *  - broker-or-delivery-down: the broker or delivery is not running exactly once. */
async function killAuthByLever(stack: Stack): Promise<{ lever: LeverResult; observed: string; pidfileRetained: boolean; state: string }> {
  const first = stack.running("stack-auth")[0];
  if (!first?.process) return { lever: "no-running-auth", observed: "not-read", pidfileRetained: false, state: "not-read" };
  if (!(await revokeAuthScanner(stack))) return { lever: "no-scanner-to-revoke", observed: "not-read", pidfileRetained: false, state: "not-read" };
  const ended = await until(() => provenGone(first), 20_000);
  const observed = observeServiceProcess(first);
  const row = stack.members("stack-auth").find((m) => m.instanceId === first.instanceId);
  const pidfile = stack.underHome(() => readPidfile(localProcessPath(AUTH_PIDFILE, { root: stack.mesh, space: stack.space })));
  const sameLaunch = row?.launchRequestId === first.launchRequestId && row.process?.pid === first.process.pid && row.process.token === first.process.token;
  const unstopped = row !== undefined && ["starting", "running", "unknown", "failed"].includes(row.state);
  const lever: LeverResult = !ended ? (observed === "running" ? "still-running" : "not-proven-gone")
    : processLive(first.process) ? "still-running"
    : !sameLaunch ? "launch-replaced"
    : !unstopped ? "record-stopped"
    : stack.running("stack-broker").length !== 1 || stack.running("stack-delivery").length !== 1 ? "broker-or-delivery-down"
    : "dead";
  return { lever, observed: observed === "gone" && exitedUnreaped(first.process) ? "gone-unreaped" : observed, pidfileRetained: pidfile === String(first.process.pid), state: row?.state ?? "absent" };
}

/** Run one controller `up` from the project and read its JSON outcome. */
async function upJson(stack: Stack, extra: string[] = []) {
  const run = await foregroundCliProbe(cliEntry, tsx, stack.mesh, stack.env, ["up", "--no-manager", "--root", stack.mesh, "--json", ...extra], 180_000);
  let outcome = "unparsed", code = "none", streamsRecreated: boolean | undefined;
  try {
    const out = JSON.parse(run.out) as { outcome?: string; error?: { code?: string }; result?: { streamsRecreated?: unknown } };
    outcome = out.outcome ?? "none"; code = out.error?.code ?? "none";
    if (typeof out.result?.streamsRecreated === "boolean") streamsRecreated = out.result.streamsRecreated;
  } catch { /* graded as unparsed */ }
  return { exit: run.code, outcome, code, streamsRecreated };
}

/** U1-U3 on one stack. */
async function recoveryCells(): Promise<void> {
  const u1 = [LABELS.u1a, LABELS.u1b, LABELS.u1c, LABELS.u1d, LABELS.u1e, LABELS.u1f];
  const u2 = [LABELS.u2a, LABELS.u2b, LABELS.u2c, LABELS.u2d, LABELS.u2e, LABELS.u2f];
  const owned: { close?: () => Promise<void> } = {};
  try {
    const stack = await stacks.open("recover", owned, "full");
    const s2 = await snapshot(stack);
    const released = await releaseHold(stack);
    if (!released) {
      gateMissed(GATES.s3, `SIGHUP did not release the hold with exit 129 and every member unchanged (exit ${stack.state.code ?? "none"})`);
      for (const label of [...u1, ...u2, LABELS.u3a]) setupFailed(label, "S3 did not release the hold");
      notReached(LABELS.u3b, "needs U8, which this fixture cannot reach");
      notReached(LABELS.u3c, "needs a recovery, which this setup did not reach");
      return;
    }
    const death = await killAuthByLever(stack);
    console.log(`  S4 evidence: lever ${death.lever}, process ${death.observed}, record ${death.state}, pidfile ${death.pidfileRetained ? "retained" : "not retained"}`);
    if (death.lever !== "dead" || !s2.auth?.process) {
      gateMissed(GATES.s4, s2.auth?.process ? `the lever did not leave the auth member positively dead (${death.lever})` : "the snapshot before the lever recorded no auth process");
      for (const label of [...u1, ...u2, LABELS.u3a]) setupFailed(label, "S4 did not leave the auth member positively dead");
      notReached(LABELS.u3b, "needs U8, which this fixture cannot reach");
      notReached(LABELS.u3c, "needs a recovery, which this setup did not reach");
      return;
    }
    stack.observe();
    const seen = new Set(stack.occurrences().map((o) => o.launchRequestId));
    writeFileSync(relaunchRecord(stack), `${JSON.stringify({ v: 1, instanceId: s2.auth.instanceId, attempts: [], cappedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
    const up = await upJson(stack);
    stack.observe();
    check(LABELS.u1a, up.exit === 0 && up.outcome === "ok", { exit: up.exit, outcome: up.outcome, code: up.code });
    const next = stack.occurrences().find((o) => o.definition === "stack-auth" && o.instanceId === s2.auth!.instanceId && !seen.has(o.launchRequestId) && o.seenRunning && o.process !== undefined);
    const newProcess = next?.process !== undefined && (next.process.pid !== s2.auth.process.pid || next.process.token !== s2.auth.process.token) && processLive(next.process);
    check(LABELS.u1b, newProcess, { newLaunch: next !== undefined });
    if (next) await until(() => next.readyAt !== undefined, 15_000);
    check(LABELS.u1c, next?.readyAt !== undefined);
    const after = await snapshot(stack);
    // A new up operation, completed, whose auth member names the new process.
    const op = after.journalOperation, newCompletedUp = op !== undefined && s2.journalOperation !== undefined && op.id !== s2.journalOperation.id && op.kind === "up" && op.phase === "completed";
    check(LABELS.u1d, newCompletedUp && next?.process !== undefined && after.journalAuthProcess?.pid === next.process.pid && after.journalAuthProcess?.token === next.process.token,
      { newCompletedUp, namesNewProcess: next?.process !== undefined && after.journalAuthProcess?.pid === next.process.pid });
    const info = (() => { try { return JSON.parse(readFileSync(join(userAuthStateDir(stack.mesh, stack.space, { readOnly: true }), "auth-service.json"), "utf8")) as { url?: unknown; pid?: unknown }; } catch { return undefined; } })();
    const health = next?.process && typeof info?.url === "string" && info.pid === next.process.pid
      ? await fetch(`${info.url.replace(/\/$/, "")}/health`, { signal: AbortSignal.timeout(2_000) }).then(async (r) => r.status === 200 ? (await r.json() as { issuer?: unknown }).issuer : undefined).catch(() => undefined)
      : undefined;
    const u1e = health === exchangeIssuer(stack.space);
    check(LABELS.u1e, u1e, { discoveryNamesNewPid: next?.process !== undefined && info?.pid === next.process.pid, issuerMatches: u1e });
    const pidPath = stack.underHome(() => localProcessPath(AUTH_PIDFILE, { root: stack.mesh, space: stack.space }));
    const pin = existsSync(pidPath) ? verifyIdentityPin(pidPath) : undefined;
    check(LABELS.u1f, next?.process !== undefined && pin?.kind === "match" && pin.record.pid === next.process.pid, { pin: pin?.kind ?? "absent" });
    check(LABELS.u2a, same(after.broker, s2.broker), { read: after.broker !== undefined && s2.broker !== undefined });
    check(LABELS.u2b, same(after.delivery, s2.delivery) && same(after.deliveryCreds, s2.deliveryCreds), { delivery: same(after.delivery, s2.delivery), creds: same(after.deliveryCreds, s2.deliveryCreds) });
    // A completed up reports streamsRecreated in its result and must report false; a refused up writes no
    // result, so its flag must be absent, and the stream names alone show nothing was created.
    const flagOk = up.outcome === "ok" ? up.streamsRecreated === false : up.outcome === "refused" && up.streamsRecreated === undefined;
    check(LABELS.u2c, same(after.streams, s2.streams) && flagOk, { namesRead: after.streams !== undefined && s2.streams !== undefined, namesEqual: same(after.streams, s2.streams), outcome: up.outcome, recreatedFlag: up.streamsRecreated ?? "absent" });
    check(LABELS.u2d, same(after.authDefinition, s2.authDefinition), { read: after.authDefinition !== undefined });
    check(LABELS.u2e, same(after.userAuth, s2.userAuth), { read: after.userAuth !== undefined });
    check(LABELS.u2f, same(after.auth?.definitionRevision, s2.auth.definitionRevision));
    const record = existsSync(relaunchRecord(stack)) ? (JSON.parse(readFileSync(relaunchRecord(stack), "utf8")) as { cappedAt?: unknown }) : undefined;
    if (!u1e) notReached(LABELS.u3a, "U1e did not pass");
    else check(LABELS.u3a, record?.cappedAt === undefined, { recordPresent: record !== undefined });
    notReached(LABELS.u3b, "needs U8, which this fixture cannot reach");
    if (!u1e || !next?.process) notReached(LABELS.u3c, "U1e did not pass, so no recovery cleared the cap");
    else await restartedForegroundCell(stack, s2.auth.instanceId, next.process);
  } catch (error) { harness("recover stack", error); }
  finally { await owned.close?.(); }
}

/** U3c: after the recovery, a foreground `up` is started again on the same stack, and the recovered member
 *  is ended by the lever within the stable time. The relaunch record must keep counting from the recovery:
 *  more attempts than a fresh count's one. The second foreground up is this suite's own owned child. */
async function restartedForegroundCell(stack: Stack, instanceId: string, recovered: { pid: number; token: string }): Promise<void> {
  const attemptsOf = () => {
    try {
      const value = JSON.parse(readFileSync(relaunchRecord(stack), "utf8")) as { instanceId?: unknown; attempts?: unknown };
      return value.instanceId === instanceId && Array.isArray(value.attempts) ? value.attempts.length : undefined;
    } catch { return undefined; }
  };
  const afterRecovery = attemptsOf();
  if (afterRecovery === undefined || afterRecovery < 1) { notReached(LABELS.u3c, "the recovery left no relaunch record with an attempt"); return; }
  const child = spawn(process.execPath, ["--import", tsx, cliEntry, "up", "--foreground", "--no-manager"], { cwd: stack.mesh, env: stack.env, stdio: ["ignore", "pipe", "pipe"] });
  const state = observeOwnedChild(child);
  let out = "";
  child.stdout?.on("data", (chunk: Buffer) => { out += chunk.toString(); });
  try {
    if (!(await until(() => state.exited || /Operation: +up completed/.test(out), 120_000)) || state.exited) { setupFailed(LABELS.u3c, "the second foreground up did not complete its start"); return; }
    stack.observe();
    const seen = new Set(stack.occurrences().map((o) => o.launchRequestId));
    if (!(await revokeAuthScanner(stack)) || !(await until(() => !processLive(recovered), 20_000))) { setupFailed(LABELS.u3c, "the lever did not end the recovered member"); return; }
    await until(() => stack.occurrences().some((o) => o.definition === "stack-auth" && o.instanceId === instanceId && !seen.has(o.launchRequestId) && o.seenRunning), 60_000);
    const relaunched = stack.occurrences().some((o) => o.definition === "stack-auth" && o.instanceId === instanceId && !seen.has(o.launchRequestId) && o.seenRunning);
    if (!relaunched) { notReached(LABELS.u3c, "the second foreground up did not relaunch the member"); return; }
    const attempts = attemptsOf();
    check(LABELS.u3c, attempts !== undefined && attempts > afterRecovery, { attemptsAfterRecovery: afterRecovery, attemptsAfterRelaunch: attempts ?? "unreadable" });
  } finally {
    if (!state.exited) child.kill("SIGTERM");
    await until(() => state.exited, 120_000);
  }
}

/** A refusing cell: S1-S4 (S3 optional), a change, one `up`, then no launch of the named members. */
async function refusalCell(label: string, name: string, opts: { code: string; holdLives?: boolean; stopHolder?: boolean; before?: (stack: Stack, s2: Snapshot) => Promise<string | undefined>; args?: string[]; startArgs?: string[]; lever?: boolean }): Promise<void> {
  const owned: { close?: () => Promise<void> } = {};
  try {
    const stack = await stacks.open(name, owned, "full", opts.startArgs);
    const s2 = await snapshot(stack);
    if (!opts.holdLives && !(await releaseHold(stack))) { setupFailed(label, "S3 did not release the hold"); return; }
    // A stopped holder cannot run its relaunch tick, and its recorded start token still names it, so the
    // up under test meets a live holder that does not start the dead member itself. The stop comes before the
    // lever: no attempt is in flight while the member is alive.
    const gate = opts.stopHolder === true;
    if (gate && (stack.holderPid === undefined || !stack.signal("SIGSTOP") || !(await until(() => processStopped(stack.holderPid!), 5_000)))) { setupFailed(label, "the foreground holder was not stopped"); return; }
    if (opts.lever !== false) {
      const death = await killAuthByLever(stack);
      if (death.lever !== "dead") { setupFailed(label, `S4 did not leave the auth member positively dead (${death.lever})`); return; }
    }
    const setup = await opts.before?.(stack, s2);
    if (setup) { setupFailed(label, setup); return; }
    stack.observe();
    const seen = new Set(stack.occurrences().map((o) => o.launchRequestId));
    const deliveryBefore = new Set(stack.members("stack-delivery").map((m) => m.launchRequestId));
    const up = await upJson(stack, opts.args);
    await sleep(2_000);
    stack.observe();
    // A live holder may launch on its own; only launches whose recorded launcher is not the holder
    // belong to the `up` under test. Without a holder every new launch does.
    const holder = opts.holdLives ? stack.holderPid : undefined;
    if (opts.holdLives && holder === undefined) { setupFailed(label, "the holder's pid is not known, so a launch cannot be attributed"); return; }
    const attributable = stack.occurrences().filter((o) => o.definition === "stack-auth" && !seen.has(o.launchRequestId));
    const authLaunches = attributable.filter((o) => o.launcher.pid !== holder).length;
    const holderLaunches = attributable.length - authLaunches;
    const deliveryLaunches = stack.members("stack-delivery").filter((m) => !deliveryBefore.has(m.launchRequestId) && m.launcher.pid !== holder).length;
    const after = await snapshot(stack);
    const credsUnchanged = same(after.deliveryCreds, s2.deliveryCreds), definitionUnchanged = same(after.authDefinition, s2.authDefinition);
    // Read after the up, and printed on every graded run, so a pass shows the holder was still stopped.
    const heldStopped = !gate || (holder !== undefined && processStopped(holder));
    if (gate) console.log(`  ${label.slice(0, 2)} gate: holder stopped before the lever and still stopped after the up: ${heldStopped}`);
    check(label, up.exit === 2 && up.outcome === "refused" && up.code === opts.code && authLaunches === 0 && deliveryLaunches === 0 && credsUnchanged && definitionUnchanged && heldStopped,
      { exit: up.exit, outcome: up.outcome, code: up.code, expectedCode: opts.code, authLaunches, deliveryLaunches, ...(opts.holdLives ? { holderLaunches } : {}), credsUnchanged, definitionUnchanged, ...(gate ? { heldStopped } : {}) });
  } catch (error) { harness(`${name} stack`, error); }
  finally { await owned.close?.(); }
}

/** U9: a whole stop then a fresh start, as the control. */
async function controlCell(): Promise<void> {
  const owned: { close?: () => Promise<void> } = {};
  try {
    const stack = await stacks.open("control", owned, "full");
    const s2 = await snapshot(stack);
    if (!(await releaseHold(stack))) { setupFailed(LABELS.u9, "S3 did not release the hold"); return; }
    const death = await killAuthByLever(stack);
    if (death.lever !== "dead") { setupFailed(LABELS.u9, `S4 did not leave the auth member positively dead (${death.lever})`); return; }
    stack.observe();
    const seen = new Set(stack.occurrences().map((o) => o.launchRequestId));
    // The fixture guards the down it runs itself; this cell runs its own, so it carries the same
    // proof. Without it a computed root that is not the sandbox would take the operator's own mesh
    // down, and nothing in the probe would say so.
    assertSmokeSandboxDown(stack.sandbox, ["down", "--yes"], { cwd: stack.mesh, env: stack.env });
    const down = await foregroundCliProbe(cliEntry, tsx, stack.mesh, stack.env, ["down", "--yes"], 120_000);
    const space = stack.space, server = stack.server;
    const up = await foregroundCliProbe(cliEntry, tsx, stack.mesh, stack.env, ["up", "--no-manager", "--user-auth", "--space", space, "--server", server, "--root", stack.mesh, "--json"], 180_000);
    stack.observe();
    const fresh = stack.occurrences().some((o) => o.definition === "stack-auth" && !seen.has(o.launchRequestId) && o.seenRunning && o.process !== undefined && processLive(o.process));
    check(LABELS.u9, down.code === 0 && up.code === 0 && fresh && !existsSync(relaunchRecord(stack)) && occurrence(stack.members("stack-auth")[0]) !== undefined && occurrence(stack.members("stack-auth")[0]) !== occurrence(s2.auth),
      { down: down.code, up: up.code, freshAuthLaunch: fresh });
  } catch (error) { harness("control stack", error); }
  finally { await owned.close?.(); }
}

try {
  await recoveryCells();
  // The stack records --auth-timeout 3; naming the same value passes the option check (stack-up.ts:979-984)
  // and reaches the recovery decision, which refuses a request that names options.
  await refusalCell(LABELS.u4, "options", { code: "LIFECYCLE_BLOCKED", startArgs: ["--auth-timeout", "3"], args: ["--auth-timeout", "3"] });
  await refusalCell(LABELS.u5, "delivery-down", { code: "LIFECYCLE_BLOCKED",
    before: async (stack) => {
      const delivery = stack.running("stack-delivery")[0];
      if (!killRecorded(delivery?.process) || !(await until(() => provenGone(delivery!), 10_000))) return "delivery was not proven gone";
      return undefined;
    },
  });
  await refusalCell(LABELS.u6, "operator-stop", { code: "LIFECYCLE_BLOCKED",
    lever: false,
    before: async (stack) => {
      // The auth adapter declares no native stop (service-adapter.ts:51-75), so the controller's own
      // process stop applies: it signals the verified record and writes state stopped with a
      // process-exit receipt (service-process.ts:1039). No signal is sent by the suite.
      const stop = await foregroundCliProbe(cliEntry, tsx, stack.mesh, stack.env, ["service", "stop", "stack-auth", "--space", stack.space, "--yes", "--json"], 60_000);
      const row = stack.members("stack-auth")[0];
      if (stop.code !== 0 || row?.state !== "stopped" || row.processStop?.kind !== "process-exit" || !row.process || row.processStop.process.pid !== row.process.pid) return "the controller's process stop did not record a stopped auth member with its process-exit receipt";
      return undefined;
    },
  });
  await refusalCell(LABELS.u7, "holder", { code: "LIFECYCLE_BLOCKED", holdLives: true, stopHolder: true });
  // The record is a count, and bytes that do not parse leave it unknown. The refusal is the one a stopped auth
  // member gets, with nothing started. It fails if a later up starts the member over a record it cannot read
  // (auth-recovery.ts:71 and :118), or ends in another code than LIFECYCLE_BLOCKED.
  await refusalCell(LABELS.u10, "unreadable-record", { code: "LIFECYCLE_BLOCKED",
    before: async (stack) => {
      writeFileSync(relaunchRecord(stack), "{ this is not a relaunch record\n", { mode: 0o600 });
      return undefined;
    },
  });
  notReached(LABELS.u8, "the controller route refuses public-exchange inputs, so this fixture has no public endpoint to change");
  await controlCell();
} finally { stacks.finish(); }
const ran = passed + failed + unreached;
if (ran !== CELLS) { failed++; console.log(`  ✗ FAIL: cell count: ran ${ran}, expected ${CELLS}`); }
// The sentinel counts graded cells only; NOT REACHED cells are reported beside it, never as failed.
console.log(`up-auth-member-recovery: passed=${passed} failed=${failed} not-reached=${unreached}`);
emitSentinel({ cells: passed + failed, passed, failed });
if (setupMissed > 0) console.log(`  setup did not hold for ${setupMissed} cell(s); those requirements were not checked`);
process.exit(failed || setupMissed || stacks.cleanupFailures.length ? 1 : 0);
