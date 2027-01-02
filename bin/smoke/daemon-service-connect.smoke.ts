/**
 * `cotal daemon` service connection: live, red-first cells against a REAL stock auth service with
 * `serviceEndpoints` on, a real JWT-permission broker and the stock native service callout, in an
 * owned sandbox. The daemon is the shipped `serveDaemon`, reached over its real unix socket; it
 * connects with the stock renewal source (`AuthProvider.serviceEndpointRenewal`) and a real
 * `CotalEndpoint`, and reports the stock `ready` acceptance.
 *
 * Approval and name binding stay the fixture's: it plays the space operator and owner through the
 * stock host, as the register smoke does. That is fixture authority over a fixture space.
 *
 * Cells (each asserts counts):
 *  C0  a space without a register request reports not-requested before and after a refused connect,
 *      an explicit disconnect and a daemon restart, through the socket and CLI, without space calls;
 *  C1  register and connect before approval: `approval-pending`, never connected; no renewal record; the space
 *      reports no ready status;
 *  C2  after the owner's approval: `connected`, and the space independently reads this instance as
 *      `ready` through the stock door; status agrees offline; the renewal record is 0600;
 *  C3  two concurrent connects while connected share it: both connected, still one renewal record;
 *      registration replay does not replace the live connection state;
 *  C4  connect for a refused proposal: `refused`; for a space without service endpoints: not
 *      connected;
 *  C5  explicit disconnect: `disconnected`, status agrees, and the recorded connect intent is gone,
 *      so the disconnect outlives a restart;
 *  C6  restart resumes by itself: a connected space records its intent 0600; a new daemon over the
 *      same machine home reaches `connected` with nothing run against it, reports exactly 1 resumed
 *      connection, and reuses the same persisted activate and renew ids. After an explicit
 *      disconnect a restart resumes nothing;
 *  C6b shipped startup with authority or broker unavailable retries recorded intent, keeps the
 *      dependency refusal visible during a held retry, retries broker loss during ready, serves
 *      after recovery, and cancels pending retries on disconnect and shutdown;
 *  C6c shipped disconnect and SIGTERM cancel held startup HTTP requests before their release,
 *      forget or preserve intent respectively, cancel explicit registration, and allow retry
 *      after repairing a failed intent removal;
 *  C7  outage: with the authority door unreachable, a fresh connect is not `connected`; once the
 *      door is back it is `connected` again;
 *  C7b a changed authority account stays account-mismatch in the socket, CLI and offline status,
 *      with no POST or changed identity or request; restoring the account reconnects;
 *  C8  terminal: the owner revokes; the state becomes `ended approval-revoked`, never connected again;
 *  C9  daemon shutdown: the socket is gone and nothing answers;
 *  C10 no IdP session, JWT, access bearer or renewal proof in any frame or CLI output;
 *  C11 the CLI through the composition root, after C9's restart: `service-status` is not connected
 *      (state is per daemon process), `service-connect` for the revoked registration refuses and never
 *      connects, `service-connect` with no register request refuses TARGET_NOT_FOUND, and
 *      `service-disconnect` answers disconnected;
 *  C12 a connection held past two 60 s access-bearer lifetimes stays connected or connecting (never
 *      unavailable or ended), is connected for at least 80% of 1 s samples and returns to connected
 *      within 15 s after sampling, and the space still reads it ready. Sample counts are printed;
 *  C13 (runs last, on its own space) broker loss while connected: the daemon's own broker path for
 *      this space (a TCP pass-through the suite cuts) is unreachable while the space's auth service
 *      keeps its broker; no 500 ms sample over 8 s says connected (all say connecting); after the
 *      path returns it is connected again, which needs a fresh ready, and the space reads ready;
 *  C14 the SHIPPED binary starts with a damaged ready or renewal record: resume and the real CLI
 *      identify local state, the damaged bytes stay private and unchanged, no responder is left, and
 *      restoring the original record recovers serving under the same request ids.
 *  C18 a shipped daemon whose clock is behind reports a not-yet-valid credential, never a network
 *      outage; clocks within tolerance connect, and recovery keeps the persisted request ids.
 *  C18 a shipped daemon five minutes ahead rejects newly issued credentials as credential-expired,
 *      not an unreachable space; synchronized clocks recover with the same renewal request ids.
 *
 * Run: tsx bin/smoke/daemon-service-connect.smoke.ts   (Linux only; needs nats-server)
 * Running-seat shutdown: --hosting-only --account-only --stop-seat-only, optionally --three-seats
 * and --account-hosted (without service endpoints).
 * An agent's terminal on its own computer, with the space out of reach: the same with --account-hosted
 * and --desktop-agent-attach-probe.
 * Account startup intent: --hosting-only --account-only --account-restart-repro, optionally
 * --account-hosted. Uses power cuts, a held initial account reply, and offline/legacy controls.
 * Hosted startup collision: --hosting-only --account-only --account-hosted --manager-start-single-flight.
 * Closed account proposal: --hosting-only --account-only --account-closed-proposal.
 * Approved machine service still registering: --hosting-only --account-only --account-registering.
 * Hosted identity recovery: --hosting-only --account-only --account-hosted --manager-identity-recovery,
 * optionally with --manager-identity-repair or --manager-identity-first-crash.
 * Hosted record without an instance beside a surviving identity: --hosting-only --account-only
 * --account-hosted --unbound-cleanup. A red reproduction; a setup that does not hold is NOT REACHED and exits 1.
 * The same record through one local sign-out: --unbound-signout=<local-only-no-id|local-no-id|local-only-with-id|local-with-id>.
 * Service identity loss after registration: --status-only --service-identity-recovery.
 * Direct per-space withdrawal: --hosting-only --account-only --account-unsupported
 * --direct-disconnect-repro. Checks live-seat retirement and cleanup refusals cannot retain the
 * machine connection. Add --direct-disconnect-intent-repro to check failed intent removal.
 * Account pin regression only: add --account-mismatch-only (C1, C2, C7b and C10).
 * Offline status regression only: add --status-only (C0, C1, C2, C3, C5, C6, C10 and C15).
 * Add --setup-hints-only to run approval and setup follow-up checks with a leading-hyphen space.
 * Setup progress regression only: add --setup-progress-only (uses the shipped foreground daemon).
 * Clock-behind regression only: add --clock-behind-only (C1, C2, C15, C18 and C10).
 * Add --cancel-only for C1, C2, C15, C6c and C10; --keep-fixture retains the sandbox after shutdown.
 * Add --retirement-only for shipped disconnect/uninstall credential erasure and sign-out guidance.
 * Add --renewal-only for the two-access-lifetime service renewal observation.
 * Add --renewal-resume-only for shipped restarts with an expired or removed human sign-in.
 * Service-only setup: --hosting-only --no-manager-only, optionally --account-only.
 * Skills notice in both space setup modes: --hosting-only --skills-notice-only.
 * Lost daemon-home recovery with a hosted seat: --hosting-only --lost-home-seat-repro.
 * Stock connector seeding: --hosting-only with --daemon-seed-repro or --hosted-seed-repro.
 * Both seed modes supply a stand-in pi executable without starting a seat.
 * Claude Code host setup: --hosting-only --claude-wake-only (stock connector, stand-in executable).
 * Late Claude Code install: --hosting-only --claude-wake-late-repro.
 * Add --hosting-only --updater-ownership-repro for two living updater clients' restart admission ownership.
 * Add --hosting-only --exchange-retry-repro for shipped updater outage and denial controls.
 * Add --hosting-only --exchange-budget-repro for the updater's exchange budget across a stalled sign-in proof,
 * a silent exchange host and a slow census of five hosted Managers (about eight minutes of real waiting).
 * Sleep and wake: --hosting-only --sleep-wake-repro freezes the service and its hosted Manager past
 * a 40 s standing credential, then requires the same Manager answering within 30 s, renewed, unrestarted.
 * Manual empty-legacy admission: --hosting-only --update-repro --manual-admission-race-repro.
 * Add --manual-admission-empty-repro instead for empty admission fencing and failure release.
 * Uses private same-source upgrade archives and holds then fails npm before replacement.
 * Occupied service handoff: daemon-generation-live.smoke.ts --retain-hosted-repro, with a real systemd user manager.
 * Idle move of a kept Manager, with --retain-hosted-repro --real-manager-units (any one):
 * --retained-idle-move, --idle-move-start (a start sent during the move runs once),
 * --idle-move-launch-fails-once, --idle-move-launch-fails, --idle-move-sleeper (an asleep seat record keeps the Manager),
 * --idle-move-agents (an agent that runs in the Manager's process sleeps, the Manager moves, and it wakes in its conversation),
 * --idle-move-slow-start (a start still provisioning when the quiet minute ends keeps the Manager),
 * --idle-move-setup (the request setup sends, repeated through the move, never gets the old restart advice),
 * --idle-move-account-poll (the daemon signed in to an account, so it probes the Manager every 5 s, and a login shell that takes a second to start).
 * Add --retained-service-connection for the machine endpoint, client sockets and push watches;
 * add --retained-service-requests to hold device login and a finite authority check at activation.
 * Credential expiry regression only: add --credential-expiry-only (C1, C2, C7, C10, C15 and C18).
 */
import assert from "node:assert/strict";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { closeSync, constants as fsConstants, cpSync, mkdtempSync, chmodSync, mkdirSync, openSync, rmSync, existsSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { Transform } from "node:stream";
import { lockExclusiveNb, peerCredentials } from "@cotal-ai/seat";
import { connect as connectNats } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { readSvcRecordLeader } from "../../packages/core/src/endpoint-service.js";
import { describeEndpoint } from "../../packages/core/src/endpoint-caller.js";
import {
  CotalEndpoint, EpEnvelopeError, SERVICE_AUTHORITY_MAX_BYTES, VOID_SCHEMA, compileContract, epAuthBucket, epCall, unansweredRequest, composeSpaceAuth, createBrokerAuth, createSpaceAccountAuth, isReachable, mintCreds, mintLifecycleUid, mkSecretDir, newIdentity, serverConfig, setupSpaceStreams,
  standaloneConnectOpts, issuedUserCaller, resolveService, invokeCommand, partsToText, provisionAgentDurables, type CotalMessage,
  serveIssuanceGateKv,
  writeSecretFileAtomic, mintMembershipObserverCreds, mintConnectionEvictorCreds, type RunStatusView, type SecretStore,
} from "@cotal-ai/core";
import {
  deleteIdpSession, deriveOwnerForIdpSubject, ensureCalloutAuth, ensureIssuer, ensureOwnerSecret, ensurePinnedIdp, findActorUnified, grantActor, loadIdpSession, loadOwnerSecret, saveIdpSession,
  saveServiceKeys, startAuthService, cotalAuthProvider, mintServiceCallerPayloadObserverCreds, openSessionAuthStore, type AuthServiceHandle,
} from "@cotal-ai/auth";
import { agentLifecycleSecretFilePaths, agentSecretKeyForFile, isConnectRefusal, canonicalLocalProcessPath, connectionEvictorCredsKey, deliveryCredsKey, MANAGER_SEAT_CAP_RECORD, membershipObserverCredsKey, membershipRwCredsKey, findMesh, meshFile, readUpdateRecovery, removeMesh, recordMesh, resolveControlTarget, SEEDED_EXTENSIONS, spaceKey, spaceSegment, userAuthStateDir, workspaceSecretStore, type MeshEntry } from "@cotal-ai/workspace";
import { askManager } from "@cotal-ai/workspace/control";
import { FROM_CLOUD_NOTICE } from "@cotal-ai/workspace";
import { startDeliveryService } from "@cotal-ai/delivery";
import { freePort, killAndAwaitExit, skipSuite, smokeTelemetryOff, teardownOnSignal, SMOKE_BROKER_TOKEN } from "@cotal-ai/smoke-kit";
import { openLifecycleRegistry, readLifecycleHeadForOperation } from "../../implementations/auth/src/lifecycle-registry.js";
import { openAuthorityClient } from "../../implementations/auth/src/authority-client.js";
import { daemonPaths, daemonPathsFor } from "../daemon/endpoint.js";
import { lostHomeNativeFixture } from "./fixtures/daemon-lost-home.js";
import { refusedBeforeSend } from "./fixtures/move-refusals.js";
import { holdUpdateRequests, observeAcrossActivation, probeVerifiedClient, readMachineBindings, updateRequestGate, watchDesktopUpdate, watchUpdateConnections } from "./fixtures/daemon-update-connections.js";
import { cachedDaemonStatus } from "../daemon/client.js";
import { exchangeDesktopRequest } from "../daemon/desktop.js";
import { processBirth } from "../daemon/lifetime.js";
import { managerCleanupFile, STALE_MANAGER_CLEANUP, writeManagerCleanup } from "../daemon/manager-cleanup.js";
import { recordedManagerInvocation } from "../daemon/manager-unit.js";
import { writeManagerWithdrawal } from "../daemon/manager-withdrawal.js";
import { daemonManagerRoot } from "../daemon/manager-root.js";
import { daemonConnectIntentFile } from "../daemon/service.js";
import { runSetup } from "../daemon/setup.js";
import { serveDaemon } from "../daemon/server.js";
import { personStopped, unitReceiptFile } from "../daemon/install.js";

if (process.platform !== "linux") skipSuite(`daemon-service-connect smoke: Linux only; skipped on ${process.platform}`);
const scratchParent = process.env.COTAL_DAEMON_SMOKE_TMP ?? tmpdir();
const upgradeFixture = process.env.COTAL_DAEMON_UPGRADE_FIXTURE;
const retiredAppRuntime = process.env.COTAL_DAEMON_RETIRED_APP_RUNTIME;
const upgrading = ["--upgrade-repro", "--update-repro", "--setup-upgrade-repro"].some((flag) => process.argv.includes(flag));
const retainHostedRepro = process.argv.includes("--retain-hosted-repro");
const terminalProbe = process.argv.includes("--desktop-agent-attach-probe");
/** The Manager runs as a unit of its own, as under the installed service. An owned stand-in for systemd starts it. */
const managerUnits = retainHostedRepro || terminalProbe;
const repairMoveArm = process.argv.find(arg => arg.startsWith("--repair-move-arm="))?.split("=")[1];
const retainedLateIdentity = process.argv.includes("--retained-late-identity");
const retainedSelfUpdate = process.argv.includes("--retained-self-update");
const retainedIncompatibleWorker = process.argv.includes("--retained-incompatible-worker");
const retainedInterruptedUpdate = process.argv.includes("--retained-interrupted-update");
// AGTEC-7275 qualification: the retained-Manager slice still restarts the daemon's serving sockets.
const retainedServiceConnection = process.argv.includes("--retained-service-connection");
const intentSaveOnly = process.argv.includes("--intent-save-only");
const doneWithIntentSave = Symbol("intent save fixture finished");
const retainedWorkerDeath = process.argv.includes("--retained-worker-death");
const retainedRenewal = process.argv.includes("--retained-service-renewal");
const retainedRequests = process.argv.includes("--retained-service-requests");
if (retainedRequests) assert.ok(retainedServiceConnection && retainHostedRepro, "held requests require the retained service connection cell");
const retainedAutoUpdate = process.argv.includes("--retained-auto-update");
const retainedForeignUpdater = process.argv.includes("--retained-foreign-updater");
const retainedSlowUpdate = process.argv.includes("--retained-slow-update");
const retainedOfflineStop = process.argv.includes("--retained-offline-stop");
const retainedOfflineLogout = process.argv.includes("--retained-offline-logout");
const retainedDamagedLocalLogout = process.argv.includes("--retained-damaged-local-logout");
const damagedLogoutCase = process.argv.find(arg => arg.startsWith("--damaged-logout-case="))?.split("=")[1];
const damagedLogoutOnMain = process.argv.includes("--damaged-logout-on-main");
const retainedInterruptedLogout = process.argv.includes("--retained-interrupted-logout");
const retainedLocalLogoutRetry = process.argv.includes("--retained-local-logout-retry");
const retainedDesiredLogout = process.argv.includes("--retained-desired-logout");
const retainedAdoptionRetry = process.argv.includes("--retained-adoption-retry");
const retainedWithdrawal = process.argv.includes("--retained-withdrawal");
const retainedReadOnlyInstall = process.argv.includes("--retained-readonly-install");
const retainedNativeIdentity = process.argv.includes("--retained-native-identity");
const retainedFreshIdentity = process.argv.includes("--retained-fresh-identity");
const occupiedBridgeRepro = process.argv.includes("--occupied-bridge-repro");
const realManagerUnits = process.argv.includes("--real-manager-units");
const overlapEarly = process.argv.includes("--update-service-overlap-a-early");
const overlapLate = process.argv.includes("--update-service-overlap-a-late");
const overlapControl = process.argv.includes("--update-service-overlap-control");
const overlapStopped = process.argv.includes("--update-service-overlap-stopped");
const overlapAlreadyStopped = process.argv.includes("--update-service-overlap-already-stopped");
const overlapA = overlapEarly || overlapLate || overlapControl || overlapStopped || overlapAlreadyStopped;
const overlapB = process.argv.includes("--update-service-overlap-b");
if (overlapA || overlapB) assert.ok(realManagerUnits && retainHostedRepro && upgrading && [overlapEarly, overlapLate, overlapControl, overlapStopped, overlapAlreadyStopped, overlapB].filter(Boolean).length === 1);
const idleMoveStart = process.argv.includes("--idle-move-start");
const idleMoveFailsOnce = process.argv.includes("--idle-move-launch-fails-once");
const idleMoveFails = process.argv.includes("--idle-move-launch-fails");
const idleMoveSleeper = process.argv.includes("--idle-move-sleeper");
const idleMoveSlowStart = process.argv.includes("--idle-move-slow-start");
const idleMoveSetup = process.argv.includes("--idle-move-setup");
const idleMoveAgents = process.argv.includes("--idle-move-agents");
const idleMoveAccountPoll = process.argv.includes("--idle-move-account-poll");
const retainedIdleMove = process.argv.includes("--retained-idle-move") || idleMoveStart || idleMoveFailsOnce || idleMoveFails || idleMoveSleeper || idleMoveSlowStart || idleMoveSetup || idleMoveAccountPoll || idleMoveAgents;
if (retainedIdleMove) assert.ok(retainHostedRepro && upgrading, "the idle move cells require the occupied installed-upgrade cell");
const realUserRuntime = `/run/user/${process.getuid!()}`;
const realUserBus = `unix:path=${realUserRuntime}/bus`;
// A Manager takes a move only from the service it was started under, which it knows by this name.
const realFixtureUnit = retainedAutoUpdate || repairMoveArm || retainedIdleMove ? "cotal-daemon.service" : `cotal-handoff-smoke-${process.pid}.service`;
if (realManagerUnits) assert.ok(retainHostedRepro && upgrading, "real user units require the occupied installed-upgrade cell");
const manualAdmissionEmpty = process.argv.includes("--manual-admission-empty-repro");
const restoreWait = process.argv.includes("--round-three-rollback-private");
const restoreBound = process.argv.includes("--rollback-wait-bound");
const restoreObstructed = process.argv.includes("--rollback-obstruction");
const manualAdmissionRace = manualAdmissionEmpty || process.argv.includes("--manual-admission-race-repro");
const deferredActivationRepro = process.argv.includes("--deferred-activation-repro");
const legacyStopConsentRepro = process.argv.includes("--legacy-stop-consent-repro");
const brokerUpdateRepro = process.argv.includes("--broker-update-repro");
const invalidManagerRepro = process.argv.includes("--invalid-manager-update-repro");
const wholeHostUpdateRepro = process.argv.includes("--whole-host-update-repro");
const liveBrokerUpdateRepro = process.argv.includes("--live-broker-update-repro");
const liveWssUpdateRepro = process.argv.includes("--live-wss-update-repro");
const serviceDnsUpdateRepro = process.argv.includes("--service-dns-update-repro");
const proxyUpdateRepro = process.argv.includes("--proxy-update-repro");
const tlsUpdateRepro = wholeHostUpdateRepro || proxyUpdateRepro || serviceDnsUpdateRepro || liveWssUpdateRepro;
const managerUpdateRepro = tlsUpdateRepro || brokerUpdateRepro || invalidManagerRepro || liveBrokerUpdateRepro;
const deferredActivationEmpty = process.argv.includes("--deferred-activation-empty");
const workflowActivationRepro = process.argv.includes("--workflow-activation-repro");
if (manualAdmissionRace && (!process.argv.includes("--hosting-only") || !process.argv.includes("--update-repro"))) throw new Error("manual admission repro requires --hosting-only --update-repro");
const setupHintsOnly = process.argv.includes("--setup-hints-only");
const cancelOnly = process.argv.includes("--cancel-only");
const keepFixture = process.argv.includes("--keep-fixture");
const desktopGapOnly = process.argv.includes("--desktop-gap-only");
const desktopSetupOnly = process.argv.includes("--desktop-setup-only");
const originalPath = process.env.PATH;
const setupProgressOnly = process.argv.includes("--setup-progress-only");
const claudeWakeLateRepro = process.argv.includes("--claude-wake-late-repro");
const claudeCurrentUpdate = process.argv.includes("--claude-current-update");
const claudeWakeOnly = claudeWakeLateRepro || process.argv.includes("--claude-wake-only") || claudeCurrentUpdate;
// The CLI children get no mesh identity or connection material from whatever runs this suite.
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_TELEMETRY") delete process.env[key];

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const fixtureVersion = (JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8")) as { version: string }).version;
const authRequire = createRequire(join(repo, "implementations", "auth", "package.json"));
// jose is a dependency of implementations/auth, not of this package; resolve it from its owner, as the
// daemon-login smoke resolves better-auth. Typed structurally for what this file uses.
type Jose = {
  generateKeyPair(alg: string): Promise<{ publicKey: CryptoKey; privateKey: CryptoKey }>;
  exportJWK(key: CryptoKey): Promise<Record<string, unknown>>;
  SignJWT: new (payload: Record<string, unknown>) => {
    setProtectedHeader(h: Record<string, unknown>): any; setIssuer(v: string): any; setAudience(v: string): any; setSubject(v: string): any;
    setIssuedAt(v: number): any; setExpirationTime(v: number): any; sign(k: CryptoKey): Promise<string>;
  };
};
const { SignJWT, exportJWK, generateKeyPair } = await import(pathToFileURL(authRequire.resolve("jose")).href) as Jose;
const peerUid = (s: Socket) => peerCredentials(s).uid;
const peerPid = (s: Socket) => peerCredentials(s).pid;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const { parseHostedAgents } = await import("../daemon/agents.js");
const { assertHostedGenerationEmpty } = await import("../daemon/manager.js");
const { hostedManagerChildren } = await import("../daemon/manager-children.js");
const inventoryRow = { name: "writer", application: "codex", cwd: "/projects/cotal", startedAt: "2026-11-11T20:00:00.000Z", state: "running" };
assert.deepEqual(parseHostedAgents([{ ...inventoryRow, token: "secret", prompt: "private" }]), [inventoryRow]);
const largerInventory = Array.from({ length: 80 }, (_, i) => ({ ...inventoryRow, name: `writer-${i}` }));
assert.deepEqual(parseHostedAgents(largerInventory), largerInventory);
assert.throws(() => parseHostedAgents(largerInventory.map((row) => ({ ...row, cwd: "/" + "x".repeat(1024) }))));
assert.throws(() => parseHostedAgents([{ ...inventoryRow, name: "bad\nname" }]));
assert.throws(() => parseHostedAgents([{ ...inventoryRow, startedAt: "invalid" }]));
const realisticInventory = Array.from({ length: 175 }, (_, i) => ({
  ...inventoryRow, name: `code-review-worker-${i}`, id: `local.hosted-code-review-worker-${i}`,
  lifecycleUid: String(i).padStart(26, "0"), application: "claude-code", model: "claude-opus-4-7",
  cwd: "/home/operator/worktrees/product/packages/service-operations",
}));
assert.equal(parseHostedAgents(realisticInventory.slice(0, 120)).length, 120);
const oversizedInventory = async () => parseHostedAgents(realisticInventory);
await assert.rejects(assertHostedGenerationEmpty(175, "test-space", "test-manager", oversizedInventory),
  { code: "SEATS_ACTIVE", message: /175 active seat.*inventory could not be read/ });
// Inspect the exact child that exited before its count was available. No inventory request may
// follow its exit. A known positive count still refuses even if fetching details fails.
{
  const child = spawn(process.execPath, ["-e", ""], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  await new Promise<void>((resolve, reject) => {
    child.once("exit", () => resolve());
    child.once("error", reject);
  });
  const { generationCall } = hostedManagerChildren({ home: tmpdir(), notify: () => {} });
  const seats = await generationCall(child, "exited-count", "inspect");
  assert.equal(seats, undefined);
  await assertHostedGenerationEmpty(seats, "test-space", "test-manager", async () => {
    assert.fail("a child that exited before the count cannot supply inventory details");
  });
  console.log("  ✓ an exited hosted child does not refuse generation preparation");
}
let pass = 0, fail = 0, unreached = 0;
/** A computer without an agent app: its agent host is connected, and setup registered no service of this computer in the space. */
const hostOnly = (r: { state?: string; launchReady?: boolean; instanceId?: string; manager?: { state?: string }; steps?: { step: string; outcome: string }[] } | undefined): boolean =>
  r?.launchReady === false && r.manager?.state === "answering" && r.state === "connected" && r.instanceId === undefined
  && r.steps?.find(({ step }) => step === "connect")?.outcome === "connected";
/** The heading that `cotal daemon setup` prints for such a result. */
const connectedHeading = (out: string): boolean => /^Connected$/m.test(out) && !out.includes("Machine service:");
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL: ${name}`, JSON.stringify(extra ?? "")?.slice(0, 600)); }
};
async function exerciseRestoreWait(opts: {
  root: string; home: string; space: string; managerPid: number; bound: boolean;
  start(name: string): Promise<{ ok: boolean; error?: string }>;
  status(): Promise<{ ok: boolean; data?: unknown }>;
  finished: Promise<number | null>; output(): string;
  runUpdate(...args: string[]): Promise<{ code: number | null; text: string }>;
  automaticResult(): Promise<string | undefined>;
}) {
  const { root, home, space, managerPid, status, start, finished, output, bound, runUpdate, automaticResult } = opts;
  const gate = join(root, "updater-release");
  const waitFor = async (label: string, ready: () => boolean, limit = 60_000) => {
    const deadline = Date.now() + limit;
    while (!ready()) { if (Date.now() >= deadline) throw new Error(`${label}: ${output()}`); await sleep(20); }
  };
  let suspended = false;
  try {
    await waitFor("fresh rollback fence", () => existsSync(join(root, "updater-entered")));
    assert.equal(readUpdateRecovery()?.phase, "restoring");
    const managerLog = join(home, "daemon", spaceSegment(space), "manager", "manager.log");
    const waits = () => (readFileSync(managerLog, "utf8").match(/waiting for a Cotal update to finish/g) ?? []).length;
    const emptyBefore = await status();
    const rows = emptyBefore.data as { agentCount: number; stopImpact: { reservedLaunches: number } };
    assert.ok(emptyBefore.ok && rows.agentCount === 0 && rows.stopImpact.reservedLaunches === 0);
    const prior = waits();
    let outcome: Awaited<ReturnType<typeof start>> | undefined;
    const launching = start("restore_waiting_launch").then(reply => { outcome = reply; return reply; });
    void launching.catch(() => {});
    await waitFor("ordinary Manager launch waiting for closure access", () => {
      assert.equal(outcome, undefined, "launch returned before it waited on the closure");
      return waits() > prior;
    });
    console.log("ROLLBACK ordinary launch reached the held closure before the fresh fence");
    if (bound) { process.kill(managerPid, "SIGSTOP"); suspended = true; }
    const releasedAt = Date.now();
    writeFileSync(gate, "ready");
    if (!bound) {
      const result = await launching;
      check("Restore lets the waiting launch settle with the existing refusal", !result.ok && /an update is in progress, retry in a minute|takes no new requests/.test(result.error ?? ""), result);
      check("Restore reconciles without operator repair after the launch settles", await finished === 1 && !readUpdateRecovery() && output().includes("was restored and reconciled") && !output().includes("Automatic updates are paused."), output());
      return;
    }
    assert.equal(await finished, 1, output());
    const elapsed = Date.now() - releasedAt;
    const pending = readUpdateRecovery();
    check("Restore remains pending when its 30-second admission wait expires", elapsed >= 29_000 && elapsed < 50_000 && pending?.phase === "restoring" && pending.installed === "0.151.2" && pending.reason.includes("restore is waiting") && output().includes(pending.reason) && !output().includes("Automatic updates are paused."), { elapsed, pending, output: output() });
    const report = await runUpdate("--check", "--json");
    const reconciliation = JSON.parse(report.text).result.reconciliation;
    check("Update check reports a waiting restore, not a repair", report.code === 0 && reconciliation.recovery.phase === "restoring" && reconciliation.instruction === pending?.reason && !reconciliation.instruction.includes("repair"), report);
    process.kill(managerPid, "SIGCONT"); suspended = false;
    const result = await launching;
    check("The contending launch did not start a seat", !result.ok, result);
    const attemptLog = join(home, "update-attempt.log");
    const completed = "Restored cotal-ai@0.151.2 after an interrupted update.";
    await waitFor("automatic restore to finish and clear the journal", () => {
      const recovery = readUpdateRecovery();
      const log = existsSync(attemptLog) ? readFileSync(attemptLog, "utf8") : "";
      if (recovery?.phase === "paused") throw new Error(`automatic restore paused: ${recovery.reason}\n${log.slice(-3000)}`);
      return !recovery && log.includes(completed);
    }, 150_000);
    // The child's final line precedes its exit. Wait for the daemon to reap it and report the outcome.
    const resultDeadline = Date.now() + 20_000;
    let recorded = await automaticResult();
    while (recorded !== "update failed; restored and reconciled 0.151.2" && Date.now() < resultDeadline) {
      await sleep(100);
      recorded = await automaticResult();
    }
    check("The automatic update run completed the restore without a command", recorded === "update failed; restored and reconciled 0.151.2" && !existsSync(pending!.snapshot!), recorded);
  } finally {
    if (suspended) process.kill(managerPid, "SIGCONT");
    writeFileSync(gate, "ready");
  }
}
async function cell(title: string, body: () => Promise<void>): Promise<void> {
  if (repairMoveArm && !/^(C1 |C2 |D0 |H1 )/.test(title)) return;
  if (process.argv.includes("--service-identity-recovery") && !title.startsWith("C1 ")) return;
  if (process.argv.includes("--renewal-resume-only") && !/^(C1 |C2 |C15 |C6d |C14 |C8 |C11 |C10 )/.test(title)) return;
  if (process.argv.includes("--renewal-only") && !/^(C1 |C2 |C15 |C12 |C10 )/.test(title)) return;
  if (process.argv.includes("--retirement-only") && !/^(C1 |C2 |C15 |C3 |C5r |C10 )/.test(title)) return;
  if (title.startsWith("C5r ") && !process.argv.includes("--retirement-only")) return;
  if (process.argv.includes("--clock-behind-only") && !/^(C1 |C2 |C15 |C18 |C10 )/.test(title)) return;
  if (desktopGapOnly && !/^(C1 |C2 |D0 |C10 )/.test(title)) return;
  if (setupProgressOnly && !/^(C1 |C1b |C2 |C4 |C17 |C17b |C10 )/.test(title)) return;
  if (process.argv.includes("--hosting-only") && !title.startsWith("H1")) return;
  if (process.argv.includes("--account-mismatch-only") && !/^(C1 |C2 |C7b |C10 )/.test(title)) return;
  if (process.argv.includes("--status-only") && !/^C(0|1|2|3|5|6|10|15) /.test(title)) return;
  if (process.argv.includes("--service-only") && title.startsWith("H1")) return;
  if (process.argv.includes("--resume-only") && !/^(C1 |C2 |C15 |C6b )/.test(title)) return;
  if (cancelOnly && !/^(C1 |C2 |C15 |C6c |C10 )/.test(title)) return;
  if (setupHintsOnly && !["C1 ", "C2 ", "C17 "].some((prefix) => title.startsWith(prefix))) return;
  if ((process.argv.includes("--setup-session-only") || process.argv.includes("--static-setup-only")) && !title.startsWith("H2")) return;
  if (process.argv.includes("--credential-expiry-only") && !/^C(1|2|7|10|15|18) /.test(title)) return;
  console.log(title);
  try { await body(); } catch (e) { fail++; console.log(`  ✗ FAIL: ${title} crashed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 600)); }
}
type Frame = Record<string, unknown>;

function logoutReviewConsent(reply: Frame | undefined) {
  assert.equal(reply?.ok, true, "sign-out review was refused");
  const { idp, mode, account, spaces } = reply!.result as import("../daemon/protocol.js").LogoutReview;
  return { idp, mode, account, spaces: spaces.map(({ space, agents }) => ({ space, agents: agents?.map(agent => agent.id) ?? null })) };
}
let seq = 0;
async function ask(socket: string, req: Frame, ms = 40_000): Promise<Frame> {
  const sock = netConnect(socket);
  await new Promise<void>((res, rej) => { sock.once("connect", () => res()); sock.once("error", rej); });
  const id = `g${++seq}`;
  sock.write(`${JSON.stringify({ v: 1, id, ...req })}\n`);
  sock.setEncoding("utf8");
  let buf = "";
  try {
    return await new Promise<Frame>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no reply within ${ms}ms; got ${buf.slice(0, 300)}`)), ms);
      sock.on("data", (c: string) => { buf += c; const nl = buf.indexOf("\n"); if (nl !== -1) { clearTimeout(t); resolve(JSON.parse(buf.slice(0, nl)) as Frame); } });
      sock.once("error", (e) => { clearTimeout(t); reject(e); });
    });
  } finally { sock.destroy(); }
}
function pollStartupStatus(socket: string) {
  let stopped = false;
  let replies = 0, slowestMs = 0;
  let failure: unknown;
  const poll = (async () => {
    while (!stopped) {
      const started = performance.now();
      const reply = await ask(socket, { op: "status" }, 1000);
      assert.equal(reply.ok, true);
      slowestMs = Math.max(slowestMs, performance.now() - started);
      replies++;
      await sleep(100);
    }
  })().catch(error => { failure = error; });
  return async () => {
    stopped = true;
    await poll;
    check("desktop Manager startup keeps new status connections responsive", failure === undefined && replies > 1 && slowestMs < 1000, { replies, slowestMs, failure: String(failure ?? "") });
  };
}
async function retainedSeatReply(caller: CotalEndpoint, seatId: string, text: string) {
  const replies: CotalMessage[] = [];
  const hear = (message: CotalMessage, delivery: { ack(): void }) => {
    if (message.from.id === seatId) replies.push(message);
    delivery.ack();
  };
  caller.on("message", hear);
  try {
    const sent = await caller.unicast(seatId, text);
    const deadline = Date.now() + 5000;
    do {
      const reply = replies.find(message => message.replyTo === sent.id);
      if (reply) return partsToText(reply.parts);
      await sleep(50);
    } while (Date.now() < deadline);
    throw new Error(`live seat did not answer ${text}`);
  } finally { caller.off("message", hear); }
}
const resultOf = (f: Frame) => (f.result ?? {}) as Record<string, any>;
type Removal = { op: "service-disconnect-review"; space: string } | { op: "service-disconnect"; space: string; reviewed: { agents: string[] | null } };
/** Remove a space as the window does: read which agents stop, then send that list. A list that changed in between comes
 *  back with the refusal, and is sent at most twice more. */
async function removeReviewed<Reply>(space: string, send: (request: Removal) => Promise<Reply>): Promise<Reply> {
  let review = resultOf(await send({ op: "service-disconnect-review", space }) as Frame);
  for (let changed = 0; ; changed++) {
    assert.ok(review.agents === null || Array.isArray(review.agents), JSON.stringify(review));
    const reply = await send({ op: "service-disconnect", space, reviewed: { agents: review.agents?.map((agent: { id: string }) => agent.id) ?? null } });
    const error = (reply as Frame).error as { code?: string; review?: Record<string, any> } | undefined;
    if (error?.code !== "REVIEW_REQUIRED" || changed === 2) return reply;
    review = error.review ?? {};
  }
}
const errorOf = (f: Frame) => (f.error ?? {}) as Record<string, unknown>;

class MemoryStore implements SecretStore /* the auth services' stores; the daemon uses its own file store */ {
  readonly values = new Map<string, string>();
  constructor(readonly identity: { kind: "injected"; coordinate: string }) {}
  async get(k: string) { return this.values.get(k); }
  async put(k: string, v: string) { this.values.set(k, v); }
  async create(k: string, v: string) { if (this.values.has(k)) return false; this.values.set(k, v); return true; }
  async delete(k: string) { this.values.delete(k); }
}

// ---------- owned sandbox ----------
const root = mkdtempSync(join(scratchParent, process.argv.includes("--account-intent") ? "dcomp-" : process.argv.includes("--account-only") || process.argv.includes("--signin-parity") ? "dacct-" : "cdr-"));
chmodSync(root, 0o700);
const home = join(root, claudeCurrentUpdate ? "home with spaces" : "home"), participant = join(root, "participant"), rtDir = repairMoveArm ? realUserRuntime : join(root, "rt"), jsDir = mkdtempSync(join(scratchParent, `${SMOKE_BROKER_TOKEN}a2b2-js-`));
for (const d of [home, participant, ...(repairMoveArm ? [] : [rtDir])]) mkdirSync(d, { mode: 0o700 });
process.env.COTAL_HOME = home;
Object.assign(process.env, smokeTelemetryOff);
{
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(root, "config");
  process.env.XDG_RUNTIME_DIR = rtDir;
  process.env.XDG_DATA_HOME = join(root, "data");
  process.env.XDG_CACHE_HOME = join(root, "cache");
}
const lostHomeSeat = process.argv.includes("--lost-home-seat-repro");
const explicitHome = lostHomeSeat || process.argv.includes("--explicit-home-repro") ? join(root, "explicit-daemon") : undefined;
const paths = explicitHome ? daemonPathsFor(explicitHome, { XDG_RUNTIME_DIR: rtDir }) : daemonPaths({ XDG_RUNTIME_DIR: rtDir });

// A loopback signed-JWT IdP: /jwks and /token (bearer = the session handle).
const key = await generateKeyPair("EdDSA");
const jwk = { ...await exportJWK(key.publicKey), kid: "a2b2-idp" };
const SESSION = "a2b2-session-handle-not-a-secret";
let idpOrigin = "";
const accountOnly = process.argv.includes("--account-only");
const managerStartSingleFlight = process.argv.includes("--manager-start-single-flight");
const startupFailureRepro = process.argv.includes("--account-manager-failure-repro");
const liveProbeRepro = process.argv.includes("--account-manager-live-probe-repro");
const accessProbe = process.argv.includes("--account-manager-access-refusal");
const startupCause = process.argv.find(arg => arg.startsWith("--startup-cause="))?.split("=")[1] ?? "connector-setup-failed";
const prerequisite = process.argv.find(arg => arg.startsWith("--startup-prerequisite="))?.split("=")[1];
if (process.argv.includes("--account-custody-repro")) {
  assert.ok(accountOnly && !process.argv.includes("--no-manager-only"), "custody cases require the hosted account-computer fixture");
}
let accountDesired = false;
let accountRevision = 1;
let accountRepairPlan = false;
let accountRegistration: { managers?: { spaceId: string; instanceId: string }[]; managerStartFailures?: unknown; repair?: import("../daemon/cloud-repair.js").RepairAck } | undefined;
let probeHeartbeats: unknown[] = [];
let accountPolls = 0;
let accountBindingRevision = 1;
let accountHttp = 200;
let intentConflicts = 0;
let intentWrites = 0;
let intentHttp = 200;
let accountHang = false;
let accountHangs = 0;
let accountGetGate: (() => Promise<void>) | undefined;
let catalog: unknown;
const accountTargets = new Map<string, string>();
const declinedProposal = process.argv.includes("--account-declined-proposal");
const closedProposal = declinedProposal || process.argv.includes("--account-closed-proposal");
const registeringApart = process.argv.includes("--account-registering");
let registeringHeld = false;
const accountRegisters: { requestId: string; status: number; proposalId?: string; reason?: string }[] = [];
let catalogSpace: string | undefined;
let catalogTarget: string | undefined;
let deregisterMode: "unsupported" | "unknown" | undefined;
let refuseDeregisterAt: number | undefined;
let deregisterRequests = 0;
let holdRemoval: Promise<void> | undefined;
let retainedDesiredSpace: string | undefined;
const jwtsIssued: string[] = [];
/** R11: the IdP rejects the session handle, as for an expired or revoked session. */
let idpRevoked = false;
/** The member the provider signs in, when it is not the fixture's own. */
let signedInMember: string | undefined;
let signOutRequests = 0;
let signOutSuccesses = 0;
let signOutHttp = 200;
let idpJwtTtl = deferredActivationRepro || manualAdmissionRace || managerUpdateRepro ? 900 : 120;
let tokenFailure: "unreachable" | "unusable" | undefined;
/** The token route's status while a hosted space runs (--token-outage-repro). */
let tokenOutage: number | undefined;
let recoverOnApproval = false;
let deviceCodeRequests = 0;
let deviceFailure: "denied" | "expired" | "unreachable" | undefined;
let deviceTokenGate: (() => Promise<void>) | undefined;
let catalogUnavailable = false;
let repairCatalogGate: (() => Promise<void>) | undefined;
let catalogAuthorityDown = false;
let refuseReplacementManager = false;
/** What the space answers with 403 when this Manager instance asks for a registration. Undefined: the real answer. */
let refusePrepare: ((instanceId: string) => object | undefined) | undefined;
let standingRenewals = 0;
let shutdownLatency = false;
let catalogAuthorityRequests = 0;
let catalogManagerStarts = 0;
let heldManagerBoot: ((instanceId: string) => Promise<void>) | undefined;
const managerStartupOperations: string[] = [];
async function observeManagerBoot(body: Buffer): Promise<void> {
  const { request } = JSON.parse(body.toString()) as { request?: { kind?: string; operation?: string; instanceId?: string } };
  if (request?.operation === "prepare" || request?.operation === "activate") managerStartupOperations.push(request.operation);
  if (request?.kind === "manager-goal-index-scan" && request.instanceId) await heldManagerBoot?.(request.instanceId);
}
let tokenGate: ((res: ServerResponse) => Promise<void>) | undefined;
let exchangeGate: ((view: unknown, res: ServerResponse) => Promise<boolean>) | undefined;
let managerAdminFailure: number | "unreachable" | undefined;
let managerAdminCallsBeforeFailure = 0;
let hostedEnrollmentReply: ((actor: string, answer: Response, res: ServerResponse) => Promise<void>) | undefined;
let accessExchange: "refused" | "unavailable" | "timeout" | "untyped-429" | "legacy-429" | "cloud-429" | "typed-429" | undefined;
const exchangeReads: Array<{ view: unknown; managerInstanceId: unknown }> = [];
let unsupportedComputerReads = 0;
let custodyOldFails = false;
let custodyStatus = 503;
const custodySubject = (host?: string) => process.argv.includes("--account-recovery-repro") && host !== new URL(idpOrigin).host
  ? { sub: "replacement-owner" }
  : {};
const privateTls = tlsUpdateRepro ? await (async () => {
  const { getCACertificates, setDefaultCACertificates } = await import("node:tls");
  const keyFile = join(root, "edge.key"), certFile = join(root, "edge.crt");
  const result = spawnSync("openssl", ["req", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost", "-keyout", keyFile, "-out", certFile]);
  assert.equal(result.status, 0, String(result.stderr));
  const cert = readFileSync(certFile, "utf8");
  setDefaultCACertificates([...getCACertificates("default"), cert]);
  return { key: readFileSync(keyFile), cert, certFile };
})() : undefined;
let hostedEdgeUp = true;
let refuseWebSocketUpgrade = false;
const hostedSockets = new Set<Socket>();
const idpRequest = async (req: IncomingMessage, res: ServerResponse) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/api/auth/sign-out") {
    signOutRequests++;
    if (req.method !== "POST") { res.writeHead(405); res.end("{}"); return; }
    if (req.headers.authorization !== `Bearer ${SESSION}`) { res.writeHead(401); res.end("{}"); return; }
    if (signOutHttp !== 200) { res.writeHead(signOutHttp); res.end("{}"); return; }
    idpRevoked = true;
    signOutSuccesses++;
    res.end("{}"); return;
  }
  if (req.url === "/api/auth/device/code") { deviceCodeRequests++; if (deviceFailure === "unreachable") { req.socket.destroy(); return; } return void res.end(JSON.stringify({ device_code: "daemon-smoke-device", user_code: "DAEMON", verification_uri: `${idpOrigin}/approve`, verification_uri_complete: `${idpOrigin}/approve?code=DAEMON`, expires_in: 60, interval: 1 })); }
  if (req.url === "/api/auth/device/token" && deviceFailure) { res.writeHead(400); return void res.end(JSON.stringify({ error: deviceFailure === "denied" ? "access_denied" : "expired_token" })); }
  if (req.url === "/api/auth/device/token") {
    await deviceTokenGate?.();
    if (res.destroyed) return;
    if (recoverOnApproval) idpRevoked = false;
    return void res.end(JSON.stringify({ access_token: SESSION, expires_in: 3600 }));
  }
  // Per-space fixtures do not implement account-computer routes.
  if (!accountOnly && !((retainedDesiredLogout || idleMoveAccountPoll || damagedLogoutCase === "restored") && accountDesired) && (req.url?.startsWith("/api/cli/machines/") || req.url?.startsWith("/api/machines/"))) {
    if (process.argv.includes("--exchange-retry-repro")) {
      if (req.headers.authorization !== `Bearer ${SESSION}`) { res.writeHead(401); res.end("{}"); return; }
      unsupportedComputerReads++;
    }
    res.writeHead(404); res.end("{}"); return;
  }
  if (accountOnly && req.url?.startsWith("/api/machines/")) {
    if (req.headers.authorization !== `Bearer ${SESSION}`) { res.writeHead(401); res.end("{}"); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const intent = JSON.parse(Buffer.concat(chunks).toString()) as { enabled: boolean; expectedRevision: number };
    intentWrites++;
    if (intentHttp !== 200) { res.writeHead(intentHttp); res.end("{}"); return; }
    if (intentConflicts > 0) { intentConflicts--; accountRevision++; res.writeHead(409); res.end(JSON.stringify({ revision: accountRevision })); return; }
    if (intent.expectedRevision !== accountRevision) { res.writeHead(409); res.end(JSON.stringify({ revision: accountRevision })); return; }
    if (accountDesired !== intent.enabled) { accountDesired = intent.enabled; accountBindingRevision = ++accountRevision; }
    res.end(JSON.stringify({ v: 1, machineId: req.url.split("/")[3], revision: accountRevision })); return;
  }
  if ((accountOnly || retainedDesiredLogout || idleMoveAccountPoll || damagedLogoutCase === "restored") && req.url?.startsWith("/api/cli/machines/")) {
    if (process.argv.includes("--account-custody-repro") && req.headers.host === new URL(idpOrigin).host && custodyOldFails) {
      if (custodyStatus === 429) res.setHeader("retry-after", "1");
      res.writeHead(custodyStatus); res.end("{}"); return;
    }
    const machineId = req.url.split("/")[4];
    if (req.method === "PUT" && process.argv.includes("--account-unsupported")) { res.writeHead(404); res.end("{}"); return; }
    if (req.method === "PUT") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      accountRegistration = JSON.parse(Buffer.concat(chunks).toString()) as typeof accountRegistration;
      if (liveProbeRepro) probeHeartbeats.push(accountRegistration?.managerStartFailures);
      res.writeHead(200); res.end(JSON.stringify({ v: 1, machine: { id: machineId, lastSeenAt: new Date().toISOString() } })); return;
    }
    accountPolls++;
    await accountGetGate?.();
    if (accountHang && req.method === "GET") { accountHangs++; return; }
    if (accountHttp !== 200) { res.writeHead(accountHttp); res.end(accountHttp === 304 ? undefined : "{}"); return; }
    const snapshot = catalog as { account: unknown; spaces: { id: string }[] };
    const spaces = snapshot.spaces.filter(row => accountDesired || row.id === retainedDesiredSpace).map(row => {
      if (!process.argv.includes("--account-custody-repro") || req.headers.host === new URL(idpOrigin).host) return row;
      if (process.env.CUSTODY_RELEASE_ENTRY) return { id: row.id, slug: row.id, name: row.id, kind: "team", role: "owner", unavailable: "fixture authority unavailable" };
      const aliasRow = JSON.parse(JSON.stringify(row));
      const auth = aliasRow.registration.userAuth;
      auth.idp.url = `http://${req.headers.host}/api/auth`;
      for (const field of ["url", "agentProvisioningUrl", "managerAuthorityUrl"]) if (auth.endpoints[field]) auth.endpoints[field] = auth.endpoints[field].replace(idpOrigin, `http://${req.headers.host}`);
      return aliasRow;
    });
    res.setHeader("etag", JSON.stringify(accountRevision));
    res.end(JSON.stringify({ v: 1, machineId, revision: accountRevision, account: process.argv.includes("--account-custody-repro") ? { ...(snapshot.account as object), idpUrl: `http://${req.headers.host}/api/auth`, ...custodySubject(req.headers.host) } : snapshot.account, spaces, bindingRevisions: Object.fromEntries(spaces.map(row => [row.id, accountBindingRevision])), ...(accountRepairPlan ? { repair: { request: "plan", revision: 1 } } : {}) })); return;
  }
  if (req.url === "/catalog" && repairCatalogGate) await repairCatalogGate();
  if (req.url === "/catalog" && catalogUnavailable) { res.writeHead(503); return void res.end("{}"); }
  if (req.url === "/catalog" && catalog) return void res.end(JSON.stringify(process.argv.includes("--account-custody-repro") ? { ...(catalog as object), account: { ...(catalog as { account: object }).account, idpUrl: `http://${req.headers.host}/api/auth`, ...custodySubject(req.headers.host) } } : catalog));
  const accountTarget = [...accountTargets].find(([space]) => req.url?.startsWith(`/account-space/${space}/`));
  if (accountOnly && accountTarget) {
    const [space, target] = accountTarget;
    if (process.argv.includes("--account-hosted") && req.url?.endsWith("/service-endpoint-authority")) { res.writeHead(404); res.end("{}"); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const answer = await fetch(`${target}${req.url!.slice(`/account-space/${space}`.length)}`, { method: req.method, headers: { "content-type": "application/json" }, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) });
    res.writeHead(answer.status); res.end(Buffer.from(await answer.arrayBuffer())); return;
  }
  if (catalogSpace && catalogTarget && req.url?.startsWith(`/space/${catalogSpace}/`)) {
    if (req.url.endsWith("/endpoint-deregister")) {
      deregisterRequests++;
      await holdRemoval;
      if (deregisterMode === "unsupported" || deregisterRequests === refuseDeregisterAt) { res.writeHead(404); res.end("{}"); return; }
      if (deregisterMode === "unknown") { req.socket.destroy(); return; }
    }
    if (req.url.endsWith("/service-endpoint-authority")) {
      if (startupFailureRepro && (prerequisite === "authority-401" || prerequisite === "authority-403")) {
        res.writeHead(prerequisite === "authority-401" ? 401 : 403);
        return void res.end(JSON.stringify({ error: "fixture authority refusal" }));
      }
      if (process.argv.includes("--account-hosted")) { res.writeHead(404); return void res.end("{}"); }
    }
    catalogAuthorityRequests++;
    if (shutdownLatency) await sleep(150);
    if (catalogAuthorityDown) { res.writeHead(503); res.end("{}"); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.method === "POST" && req.url.endsWith("/service-endpoint-authority")) {
      await connectGates.get(catalogSpace)?.(String(JSON.parse(Buffer.concat(chunks).toString()).request?.operation), res);
      if (res.destroyed) return;
    }
    if (req.method === "POST" && req.url.endsWith("/manager-service-authority") && JSON.parse(Buffer.concat(chunks).toString()).request?.operation === "prepare") catalogManagerStarts++;
    if (managerStartSingleFlight && req.method === "POST" && req.url.endsWith("/manager-service-authority")) await observeManagerBoot(Buffer.concat(chunks));
    if (refuseReplacementManager && req.url.endsWith("/manager-service-authority")) {
      res.writeHead(400).end(JSON.stringify({ error: "fixture temporarily refuses Manager startup" }));
      return;
    }
    if (refusePrepare && req.method === "POST" && req.url.endsWith("/manager-service-authority")) {
      const { operation, instanceId } = JSON.parse(Buffer.concat(chunks).toString()).request ?? {}, refusal = operation === "prepare" ? refusePrepare(instanceId) : undefined;
      if (refusal) return void res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify(refusal));
    }
    if (startupFailureRepro && req.url.endsWith("/manager-service-authority") && ["permission-denied", "start-failed"].includes(startupCause)) {
      res.writeHead(startupCause === "permission-denied" ? 403 : 400);
      res.end(JSON.stringify({ error: "fixture authority refusal" })); return;
    }
    if (managerAdminFailure !== undefined && req.url.endsWith("/manager-service-authority") && JSON.parse(Buffer.concat(chunks).toString()).request?.kind === "manager-admin-authorization"
      && managerAdminCallsBeforeFailure-- <= 0) {
      if (managerAdminFailure === "unreachable") res.destroy();
      else res.writeHead(managerAdminFailure, { "retry-after": "7" }).end(managerAdminFailure === 503 ? "fixture gateway failure"
        : JSON.stringify({ error: `fixture admin refusal ${managerAdminFailure}` }));
      return;
    }
    if (req.url === `/space/${catalogSpace}/exchange`) {
      const request = JSON.parse(Buffer.concat(chunks).toString()) as { view?: unknown; managerInstanceId?: unknown };
      exchangeReads.push({ view: request.view, managerInstanceId: request.managerInstanceId });
      if (await exchangeGate?.(request.view, res)) return;
      if (accessProbe && request.view === "manager-caller") {
        if (accessExchange === "timeout") { await new Promise(resolve => res.once("close", resolve)); return; }
        if (accessExchange) {
          const status = accessExchange === "refused" ? 401 : accessExchange === "unavailable" ? 503 : 429;
          res.writeHead(status, { "content-type": "application/json" });
          const error = accessExchange === "legacy-429" ? "RATE_LIMITED: fixture retry later"
            : accessExchange === "cloud-429" ? "actor cli of owner u_fixture is over its limit of 60 connects a minute - retry in 2s"
            : "private fixture exchange diagnostic";
          res.end(JSON.stringify({ error, ...(accessExchange === "typed-429"
            ? { code: "RATE_LIMITED", retryAfterSeconds: 2, limit: "actor" } : {}) }));
          return;
        }
        chunks.splice(0, chunks.length, Buffer.from(JSON.stringify({ ...request, ttlSec: 10 })));
      }
    }
    if (Buffer.concat(chunks).toString().includes('"renewStandingBundle"')) standingRenewals++;
    const answer = await fetch(`${catalogTarget}${req.url.slice(`/space/${catalogSpace}`.length)}`, { method: req.method, headers: { "content-type": "application/json" }, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) });
    if (hostedEnrollmentReply && answer.ok && req.url.endsWith("/manager-service-authority")) {
      const { request } = JSON.parse(Buffer.concat(chunks).toString());
      if (request?.kind === "manager-managed-agent-enrollment") return hostedEnrollmentReply(request.target.actor, answer, res);
    }
    if (closedProposal && req.method === "POST" && req.url.endsWith("/service-endpoint-authority")) {
      const { request } = JSON.parse(Buffer.concat(chunks).toString());
      if (request?.operation === "register") {
        const { proposalId, reason } = await answer.clone().json() as { proposalId?: string; reason?: string };
        accountRegisters.push({ requestId: request.requestId, status: answer.status, proposalId, reason });
      }
    }
    if (registeringHeld && req.method === "POST" && req.url.endsWith("/service-endpoint-authority")) {
      const { request } = JSON.parse(Buffer.concat(chunks).toString());
      if (request?.operation === "register" && answer.status === 200 && (await answer.clone().json() as { state?: string }).state === "registered") {
        const { v, kind, operation, requestId, space, accountPublicKey, endpoint, instanceId } = request;
        res.writeHead(202, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ v, kind, operation, requestId, space, accountPublicKey, endpoint, instanceId, state: "pending", operationId: "fixture-registering", phase: "approved-unregistered" }));
      }
    }
    res.writeHead(answer.status);
    return void res.end(Buffer.from(await answer.arrayBuffer()));
  }
  if (req.url === "/api/auth/jwks") return void res.end(JSON.stringify({ keys: [jwk] }));
  if (req.url === "/api/auth/token" && tokenFailure === "unreachable") { req.socket.destroy(); return; }
  if (req.url === "/api/auth/token" && tokenFailure === "unusable") { res.writeHead(503); return void res.end("{}"); }
  if (req.url === "/api/auth/token" && tokenOutage) { res.writeHead(tokenOutage); return void res.end("{}"); }
  if (req.url === "/api/auth/token" && idpRevoked) { res.writeHead(401); return void res.end("{}"); }
  if (req.url === "/api/auth/token" && startupFailureRepro && prerequisite?.startsWith("provider-") && accountDesired) { res.writeHead(Number(prerequisite.slice("provider-".length))); return void res.end("{}"); }
  if (req.url === "/api/auth/token" && (req.headers.authorization ?? "") === `Bearer ${SESSION}`) {
    await tokenGate?.(res);
    if (res.destroyed) return;
    if (catalog) res.setHeader("link", `</catalog>; rel="https://cotal.ai/relations/space-catalog"`);
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ email: "operator@example.test" }).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(idpOrigin).setAudience(idpOrigin).setSubject(signedInMember ?? custodySubject(req.headers.host).sub ?? "machine-owner").setIssuedAt(now).setExpirationTime(now + idpJwtTtl).sign(key.privateKey);
    jwtsIssued.push(token);
    return void res.end(JSON.stringify({ token }));
  }
  res.writeHead(401); res.end("{}");
};
/** A request whose client went away while the handler waited, as when a held deregistration's caller is killed, ends quietly.
 *  Any other failure is rethrown and still stops the suite. */
const abortedQuietly = (handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) => (req: IncomingMessage, res: ServerResponse): void => {
  handler(req, res).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ECONNRESET" && req.destroyed) return;
    throw error;
  });
};
const idp = privateTls ? createHttpsServer(privateTls, abortedQuietly(idpRequest)) : createHttpServer(abortedQuietly(idpRequest));
if (privateTls) idp.on("connection", (socket: Socket) => {
  if (!hostedEdgeUp) { socket.destroy(); return; }
  hostedSockets.add(socket);
  socket.once("close", () => hostedSockets.delete(socket));
});
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", () => r()));
idpOrigin = `${privateTls ? "https" : "http"}://127.0.0.1:${(idp.address() as AddressInfo).port}`;
const idpUrl = `${idpOrigin}/api/auth`;

// Count every request reaching each public face's authority route, through a counting relay.
const hits: Array<{ space: string; method: string; path: string; operation?: string; status?: number; state?: string }> = [];
let dropServiceCloseReply = false;
/** C7: spaces whose authority door the relay drops, as an unreachable auth service. */
const relayDown = new Set<string>();
const changedAccount = new Map<string, string>();
const droppedAt = new Map<string, number[]>();
const authorityGates = new Map<string, () => Promise<void>>();
const readyGates = new Map<string, () => Promise<void>>();
const connectGates = new Map<string, (operation: string, res: ServerResponse) => Promise<void>>();
let relayExchangeDelayMs = 0;
let relayExchanges = 0;
const withoutIssuer = new Set<string>();
async function relay(space: string, target: string): Promise<string> {
  const s = createHttpServer(async (req, res) => {
    if (relayDown.has(space)) {
      const times = droppedAt.get(space) ?? []; times.push(Date.now()); droppedAt.set(space, times);
      req.socket.destroy(); return;
    }
    if (req.method === "GET" && req.url === "/service-endpoint-authority") await authorityGates.get(space)?.();
    if (req.destroyed) return;
    const chunks: Buffer[] = [];
    try { for await (const c of req) chunks.push(c as Buffer); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ECONNRESET") return; throw error; }
    if (req.url === "/service-endpoint-authority") {
      const operation = req.method === "GET" ? "info" : String(JSON.parse(Buffer.concat(chunks).toString()).request?.operation);
      await connectGates.get(space)?.(operation, res);
      if (res.destroyed) return;
    }
    if (req.url === "/exchange") {
      relayExchanges++;
      if (relayExchangeDelayMs) await sleep(relayExchangeDelayMs);
      if (res.destroyed) return;
    }
    const hit = { space, method: req.method ?? "", path: new URL(req.url!, "http://x").pathname,
      operation: req.method === "POST" && (req.url === "/service-endpoint-authority" || req.url === "/service-endpoint-host") ? JSON.parse(Buffer.concat(chunks).toString()).request?.operation as string | undefined : undefined,
      status: undefined as number | undefined, state: undefined as string | undefined };
    hits.push(hit);
    let up: Response;
    try { up = await fetch(`${target}${req.url}`, { method: req.method, headers: { "content-type": req.headers["content-type"] ?? "application/json" }, body: chunks.length ? Buffer.concat(chunks) : undefined, redirect: "manual" }); }
    catch { req.socket.destroy(); return; }
    const headers: Record<string, string> = {};
    up.headers.forEach((v, k) => { if (k !== "content-length" && k !== "transfer-encoding") headers[k] = v; });
    let body = Buffer.from(await up.arrayBuffer());
    hit.status = up.status;
    if (hit.operation && up.ok) hit.state = (JSON.parse(body.toString()) as { state?: string }).state;
    if (dropServiceCloseReply && hit.path === "/service-endpoint-host" && hit.operation === "decide") {
      dropServiceCloseReply = false;
      req.socket.destroy();
      return;
    }
    if (changedAccount.has(space) && req.method === "GET" && req.url === "/service-endpoint-authority" && up.ok) {
      const info = JSON.parse(body.toString()) as Record<string, unknown>;
      info.accountPublicKey = changedAccount.get(space);
      body = Buffer.from(JSON.stringify(info));
    }
    if (req.method === "POST" && req.url === "/service-endpoint-authority" && JSON.parse(Buffer.concat(chunks).toString()).request?.operation === "ready") await readyGates.get(space)?.();
    if (withoutIssuer.has(space) && req.method === "GET" && req.url === "/service-endpoint-authority" && up.ok) {
      const info = JSON.parse(body.toString()) as Record<string, unknown>;
      delete info.issuer; delete info.keys;
      body = Buffer.from(JSON.stringify(info));
    }
    res.writeHead(up.status, headers);
    res.end(body);
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  relays.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
const relays: ReturnType<typeof createHttpServer>[] = [];
const posts = (space: string) => hits.filter((h) => h.space === space && h.method !== "GET").length;

const broker = await createBrokerAuth("a2b2-broker");
const stamp = Date.now();
const spaces = ["on", "off", "deny", "brk", "session"].map((s) => `${setupHintsOnly ? "-" : ""}a2b2-${s}-${stamp}`);
const accounts = await Promise.all(spaces.map((s) => createSpaceAccountAuth(broker, s)));
const handles: AuthServiceHandle[] = [];
let nats: ChildProcess | undefined, release: (() => void) | undefined;
const fixture = { owner: "", cliUid: "", callerUid: "", sentinelCreds: "" };

try {
  const ctx = await Promise.all(spaces.map(async (space, i) => {
    const auth = composeSpaceAuth(broker, accounts[i]!);
    const store = new MemoryStore({ kind: "injected", coordinate: `memory:${space}` });
    const callout = await ensureCalloutAuth(store, { space, operatorSeed: broker.operator.seed!, accountPub: auth.account.pub });
    await ensureIssuer(store, space); await ensureOwnerSecret(store, space);
    await saveServiceKeys(store, space, { dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed! } });
    const stateDir = join(root, `state-${i}`); mkdirSync(stateDir, { mode: 0o700 });
    ensurePinnedIdp(stateDir, idpUrl);
    return { space, auth, store, stateDir, callout };
  }));
  const port = await freePort();
  const wsPort = tlsUpdateRepro ? await freePort() : undefined;
  const servers = `nats://127.0.0.1:${port}`;
  const monitorPort = retainedServiceConnection ? await freePort() : undefined;
  // The sign-in services answer from this process. On a busy machine an answer can take longer than nats-server's 2 seconds.
  const authTimeout = 10;
  writeFileSync(join(jsDir, "server.conf"), serverConfig(broker, accounts, { transport: { kind: "plaintext" }, port, wsPort, storeDir: jsDir, authTimeout, maxPayload: SERVICE_AUTHORITY_MAX_BYTES + 1024, extraAccounts: ctx.map((c) => ({ pub: c.callout.account.pub, jwt: c.callout.account.jwt })) })
    + (monitorPort ? `\nhttp: "127.0.0.1:${monitorPort}"\n` : ""));
  if (wsPort !== undefined) idp.on("upgrade", (request, socket, head) => {
    if (!hostedEdgeUp || request.url !== "/mesh-ws") { socket.destroy(); return; }
    if (refuseWebSocketUpgrade) { socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); return; }
    const upstream = netConnect(wsPort, "127.0.0.1");
    const close = () => { upstream.destroy(); socket.destroy(); };
    socket.on("error", close); upstream.on("error", close); socket.on("close", close); upstream.on("close", close);
    upstream.write(`GET / HTTP/${request.httpVersion}\r\n${request.rawHeaders.map((h, i) => i % 2 ? `${h}\r\n` : `${h}: `).join("")}\r\n`);
    upstream.write(head);
    socket.pipe(upstream); upstream.pipe(socket);
  });
  nats = spawn("nats-server", ["-c", join(jsDir, "server.conf")], { stdio: "ignore" });
  release = teardownOnSignal(nats, jsDir);
  for (let i = 0; i < 50 && !(await isReachable(servers)); i++) await sleep(200);
  for (const c of ctx) await setupSpaceStreams({ servers, space: c.space, creds: await mintCreds(c.auth, newIdentity(), "provisioner") });

  // The owner's interactive row, derived exactly as the stock service derives it.
  for (const c of ctx) {
    const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(c.store, c.space))!, idpOrigin, "machine-owner");
    const seededCli = grantActor(c.stateDir, { owner, actor: "cli", scope: [], allowSubscribe: [], allowPublish: [] });
    if (c === ctx[0]) {
      fixture.owner = owner;
      fixture.cliUid = seededCli.lifecycleUid!;
      fixture.callerUid = grantActor(c.stateDir, { owner, actor: "probe", scope: [], allowSubscribe: [], allowPublish: [] }).lifecycleUid!;
    }
  }
  const svc = await Promise.all(ctx.map((c, i) => startAuthService({ context: { accountPublicKey: c.auth.account.pub, lifecycleUid: mintLifecycleUid() }, space: c.space, servers,
    store: c.store, storeIdentity: c.store.identity, stateDir: c.stateDir, publicFace: { port: 0, trustedProxy: false },
    calloutLimits: { authTimeoutMs: authTimeout * 1000 },
    ...(process.argv.includes("--renewal-abort-repro") || process.argv.includes("--sleep-wake-repro") ? { standingRenewableTtlSeconds: 40 } : {}),
    ...(i === 1 || (process.argv.includes("--account-hosted") && (i === 0 || i === 2)) ? {} : { serviceEndpoints: { startup: { kind: "normal" as const },
      callerPayload: { observerCreds: () => mintServiceCallerPayloadObserverCreds({ pub: c.auth.sys.pub, signingSeed: c.auth.sys.signingSeed! }) } } }) })));
  handles.push(...svc);

  // The participant records each space from the bundle the real public face serves, behind a counting relay.
  // C13: the BRK space's participant reaches the broker through a TCP pass-through the suite can cut,
  // so a broker loss is the daemon's alone; the auth services keep their own broker connections.
  let brokerPathUp = true;
  let stallBrokerHandshake = false;
  const coldRestart = process.argv.includes("--cold-restart-repro");
  let brokerReplyDelay = coldRestart ? 100 : 0;
  let contractPublishes = 0;
  const pathSockets = new Set<Socket>();
  const brokerPath: NetServer = createNetServer((inbound) => {
    if (!brokerPathUp) { inbound.destroy(); return; }
    const outbound = netConnect(port, "127.0.0.1");
    pathSockets.add(inbound); pathSockets.add(outbound);
    const drop = () => { inbound.destroy(); outbound.destroy(); pathSockets.delete(inbound); pathSockets.delete(outbound); };
    inbound.on("error", drop); outbound.on("error", drop); inbound.on("close", drop);
    if (stallBrokerHandshake) {
      outbound.once("data", bytes => { inbound.write(bytes); outbound.destroy(); });
      return;
    }
    outbound.on("close", drop);
    if (coldRestart) {
      let pending = Buffer.alloc(0);
      inbound.on("data", (chunk: Buffer) => {
        pending = Buffer.concat([pending, chunk]);
        for (;;) {
          const end = pending.indexOf("\r\n");
          if (end === -1) return;
          const line = pending.subarray(0, end).toString();
          const pub = /^H?PUB (\S+) .*?(\d+)$/.exec(line);
          // Skip the body by byte length. TCP chunks can split or coalesce NATS frames.
          const next = end + 2 + (pub ? Number(pub[2]) + 2 : 0);
          if (pending.length < next) return;
          if (pub && /^cotal\.[^.]+\.epc\.[0-9a-f]{64}$/.test(pub[1]!)) contractPublishes++;
          pending = pending.subarray(next);
        }
      });
    }
    inbound.pipe(outbound);
    if (process.argv.includes("--hosted-latency")) {
      outbound.on("data", chunk => {
        setTimeout(() => { if (!inbound.destroyed) inbound.write(chunk); }, brokerReplyDelay);
      });
    } else outbound.pipe(new Transform({ transform(chunk, _encoding, done) {
      if (brokerReplyDelay) setTimeout(() => done(null, chunk), brokerReplyDelay);
      else done(null, chunk);
    } })).pipe(inbound);
  });
  await new Promise<void>((r) => brokerPath.listen(0, "127.0.0.1", () => r()));
  const brokerPathPort = (brokerPath.address() as AddressInfo).port;
  const brokerPathUrl = tlsUpdateRepro ? `wss://${serviceDnsUpdateRepro ? "localhost" : "127.0.0.1"}:${new URL(idpOrigin).port}/mesh-ws` : `nats://127.0.0.1:${brokerPathPort}`;
  const cutBrokerPath = () => { brokerPathUp = false; for (const s of pathSockets) s.destroy(); pathSockets.clear(); };
  for (const [i, c] of ctx.entries()) {
    const face = await relay(c.space, svc[i]!.publicUrl!.replace(/\/$/, ""));
    const bundle = await (await fetch(`${svc[i]!.publicUrl!.replace(/\/$/, "")}/.well-known/cotal-mesh`)).json() as { server: string; userAuth: MeshEntry["userAuth"]; sentinelCreds: string };
    if (i === 0) fixture.sentinelCreds = bundle.sentinelCreds;
    const dir = userAuthStateDir(participant, c.space); mkSecretDir(dir);
    const sentinelCredsPath = join(dir, "sentinel.creds"); writeSecretFileAtomic(sentinelCredsPath, bundle.sentinelCreds);
    recordMesh({ space: c.space, server: i === 3 ? brokerPathUrl : bundle.server, root: participant, mode: "user", origin: "manual",
      userAuth: { ...bundle.userAuth!, endpoints: { ...bundle.userAuth!.endpoints, url: face }, remote: true, sentinelCredsPath }, ts: new Date().toISOString() });
  }
  saveIdpSession(home, idpUrl, { token: SESSION, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "machine-owner" });

  const [ON, OFF, DENY, BRK] = spaces as [string, string, string, string];
  const host = svc[0]!.serviceEndpointHost!, denyHost = svc[2]!.serviceEndpointHost!, brkHost = svc[3]!.serviceEndpointHost!;
  const operator = { kind: "operator", auditId: "a2b2-fixture-operator" } as const;
  const rid = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const regFile = (space: string) => readdirSync(join(home, "daemon"), { recursive: true }).map(String).find((p) => p.includes(".".concat(Buffer.from(space).toString("hex"))) && p.endsWith("register-request.json"));
  const regRecord = (space: string) => { const f = regFile(space); return f ? JSON.parse(readFileSync(join(home, "daemon", f), "utf8")) as Record<string, unknown> : undefined; };


  // ---- independent observations (the fixture's own stock clients, never the daemon's) ----
  const daemonDir = join(home, "daemon");
  /** Where a space's resume intent is recorded, read the way the daemon derives it. */
  const intentFile = (space: string) => daemonConnectIntentFile(space, home);
  const filesUnder = (dir: string) => existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String) : [];
  /** A real unit and receipt in the fixture manager's reported directory. Operational native
   *  calls reach only an owned recorder; the default fixture admits directory reads only. */
  const seedUnitReceipt = (entry = join(repo, "bin/dist/cotal.js"), marked = false, node = process.execPath): string => {
    const native = join(root, "native"), config = join(root, "config");
    mkdirSync(native, { recursive: true, mode: 0o700 });
    mkdirSync(join(config, "systemd", "user"), { recursive: true, mode: 0o700 });
    writeFileSync(join(native, "systemctl"), `#!${process.execPath}
const args = process.argv.slice(2);
const cleanEnv = { ...process.env };
for (const key of Object.keys(cleanEnv)) if (key.startsWith("COTAL_")) delete cleanEnv[key];
if (args.filter(arg => arg !== "--no-ask-password").join(" ") === "--user show-environment") {
  console.log(${JSON.stringify(`XDG_CONFIG_HOME=${config}`)});
} else if (${overlapA || overlapB} && args.includes("cotal-daemon.service") && ["show", "start", "stop", "restart", "is-enabled", "is-active"].some(op => args.includes(op))) {
  if (args.some(arg => arg.endsWith('.service') && arg !== 'cotal-daemon.service')) process.exit(89);
  if (${overlapStopped || overlapAlreadyStopped} && args.includes("--property=UnitFileState")) { console.log("transient"); process.exit(0); }
  const owned = args.map(arg => arg === "cotal-daemon.service" ? ${JSON.stringify(realFixtureUnit)} : arg);
  const r = require('node:child_process').spawnSync('/usr/bin/systemctl', owned, { stdio: 'inherit', env: { ...cleanEnv, XDG_RUNTIME_DIR: ${JSON.stringify(realUserRuntime)}, DBUS_SESSION_BUS_ADDRESS: ${JSON.stringify(realUserBus)} } });
  process.exit(r.status ?? 89);
} else if (${realManagerUnits && retainedAutoUpdate} && args[2] === "show" && args[3] === "cotal-daemon.service" && args.includes("--property=FragmentPath")) {
  console.log(${JSON.stringify(join(config, "systemd", "user", "cotal-daemon.service"))});
} else if (${realManagerUnits && retainedAutoUpdate} && args[2] === "show" && (args[3] === "cotal-daemon.service" || /^cotal-update-[a-f0-9]+\\.scope$/.test(args[3]))) {
  const r = require('node:child_process').spawnSync('/usr/bin/systemctl', args, { stdio: 'inherit', env: { ...cleanEnv, XDG_RUNTIME_DIR: ${JSON.stringify(realUserRuntime)}, DBUS_SESSION_BUS_ADDRESS: ${JSON.stringify(realUserBus)} } });
  process.exit(r.status ?? 89);
} else if (${realManagerUnits && retainedIdleMove} && args[2] === "show" && args.at(-1) === "cotal-daemon.service" && args.some(arg => arg.includes("InvocationID"))) {
  // This fixture runs the service as a transient unit. The installed service is none, and a Manager takes changes only from that one.
  const r = require('node:child_process').spawnSync('/usr/bin/systemctl', args, { encoding: 'utf8', env: { ...cleanEnv, XDG_RUNTIME_DIR: ${JSON.stringify(realUserRuntime)}, DBUS_SESSION_BUS_ADDRESS: ${JSON.stringify(realUserBus)} } });
  process.stdout.write((r.stdout ?? '').replace(/^Transient=yes$/m, 'Transient=no'));
  process.stderr.write(r.stderr ?? '');
  process.exit(r.status ?? 89);
} else if (${realManagerUnits} && ["show", "stop", "kill"].includes(args[2]) && args.slice(3).some(arg => /^cotal-(?:manager|daemon-worker)-[a-f0-9-]+\\.service$/.test(arg))) {
  const r = require('node:child_process').spawnSync('/usr/bin/systemctl', args, { stdio: 'inherit', env: { ...cleanEnv, XDG_RUNTIME_DIR: ${JSON.stringify(realUserRuntime)}, DBUS_SESSION_BUS_ADDRESS: ${JSON.stringify(realUserBus)} } });
  process.exit(r.status ?? 89);
} else if (${managerUnits} && args[2] === "show" && /^cotal-manager-[a-f0-9-]+\\.service$/.test(args.at(-1))) {
  const fs = require('node:fs');
  const file = ${JSON.stringify(native)} + '/' + args.at(-1);
  if (!args.includes('--value') && args.some(arg => arg.includes('InvocationID'))) console.log('InvocationID=' + require('node:crypto').createHash('sha256').update(args.at(-1)).digest('hex').slice(0,32));
  try {
    const pid = Number(fs.readFileSync(file, 'utf8'));
    if (/\\) [ZX] /.test(fs.readFileSync('/proc/' + pid + '/stat', 'utf8'))) {
      console.log('LoadState=not-found\\nActiveState=inactive');
      process.exit(0);
    }
  } catch {}
  try { const pid = Number(fs.readFileSync(file, 'utf8')); process.kill(pid, 0); const group = fs.readFileSync('/proc/' + pid + '/cgroup', 'utf8').trim().slice(3); console.log(args.includes('--value') ? pid : 'LoadState=loaded\\nActiveState=active\\nTransient=yes\\nMainPID=' + (fs.existsSync(${JSON.stringify(join(root, "unit-identity-withheld"))}) ? 0 : pid) + '\\nControlGroup=' + group); }
  catch { console.log('LoadState=not-found\\nActiveState=inactive'); }
} else if (${retainedOfflineStop} && args.includes('disable') && args.at(-1) === 'cotal-daemon.service') {
} else if (${retainedOfflineStop} && args.includes('--property=UnitFileState')) {
  console.log('disabled');
} else if (${retainedOfflineStop} && args.includes('stop') && args.at(-1) === 'cotal-daemon.service') {
} else if (${retainedOfflineStop || retainedOfflineLogout || retainedWithdrawal} && args.includes('stop') && /^cotal-manager-[a-f0-9-]+\\.service$/.test(args.at(-1))) {
  const fs = require('node:fs');
  const pid = Number(fs.readFileSync(${JSON.stringify(native)} + '/' + args.at(-1), 'utf8'));
  if (${damagedLogoutCase === "before-stop"}) {
    const cut = ${JSON.stringify(join(root, "unit-stop-entry-cut"))};
    if (!fs.existsSync(cut)) { fs.writeFileSync(cut, "1"); process.kill(process.ppid, 'SIGKILL'); process.exit(0); }
  }
  process.kill(pid, 'SIGTERM');
  const until = Date.now() + 20000;
  for (;;) {
    try { if (/\\) [ZX] /.test(fs.readFileSync('/proc/' + pid + '/stat', 'utf8'))) break; }
    catch (error) { if (error.code === 'ENOENT') break; throw error; }
    if (Date.now() >= until) process.exit(89);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  if (${retainedInterruptedLogout || damagedLogoutCase === "restored"}) process.kill(process.ppid, 'SIGKILL');
} else process.exit(89);
`, { mode: 0o700 });
    if (managerUnits) writeFileSync(join(native, "systemd-run"), `#!${process.execPath}
const args = process.argv.slice(2);
const match = /^--unit=(cotal-(?:manager${realManagerUnits ? "|daemon-worker" : ""})-[a-f0-9-]+\\.service)$/.exec(args.find(arg => arg.startsWith('--unit=')) ?? '');
const work = args.find(arg => arg.startsWith('--working-directory='));
const sep = args.indexOf('--');
if (!match || !work || sep < 0 || !args.includes('--user')) process.exit(89);
const fs = require('node:fs');
const envFile = args.find(arg => arg.startsWith('--property=EnvironmentFile='));
if (!envFile) process.exit(89);
const env = { ...Object.fromEntries([...fs.readFileSync(envFile.slice('--property=EnvironmentFile='.length), 'utf8').matchAll(/^([A-Za-z_][A-Za-z0-9_]*)="((?:\\\\[\\s\\S]|[^"\\\\])*)"$/gm)].map(row => [row[1], row[2].replace(/\\\\(["\\\\])/g, '$1')])), ...${JSON.stringify(smokeTelemetryOff)} };
const failures = ${JSON.stringify(join(root, "manager-launch-failures"))};
if (match[1].startsWith('cotal-manager-') && fs.existsSync(failures)) {
  const left = Number(fs.readFileSync(failures, 'utf8'));
  if (left > 1) fs.writeFileSync(failures, String(left - 1)); else fs.rmSync(failures);
  console.error('Failed to start transient service unit: Access denied.');
  process.exit(1);
}
if (${realManagerUnits}) {
  const cleanEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv)) if (key.startsWith("COTAL_")) delete cleanEnv[key];
  const runnerEnv = {
    ...cleanEnv,
    XDG_RUNTIME_DIR: ${JSON.stringify(realUserRuntime)},
    DBUS_SESSION_BUS_ADDRESS: ${JSON.stringify(`unix:path=/run/user/${process.getuid!()}/bus`)},
  };
  const r = require('node:child_process').spawnSync('/usr/bin/systemd-run', args, { stdio: 'inherit', env: runnerEnv });
  process.exit(r.status ?? 89);
}
const [command, ...argv] = args.slice(sep + 1).map(arg => arg.replaceAll('$$', '$'));
const file = ${JSON.stringify(native)} + '/' + match[1];
env.INVOCATION_ID = require('node:crypto').createHash('sha256').update(match[1]).digest('hex').slice(0,32);
const log = fs.openSync(file + '.log', 'a', 0o600);
const gate = ${JSON.stringify(join(root, "release-manager-identity"))};
const launch = ${retainedLateIdentity} ? ['-e', 'const fs = require("node:fs"); const [gate, command, ...args] = process.argv.slice(1); const timer = setInterval(() => { if (fs.existsSync(gate)) { clearInterval(timer); process.execve(command, [command, ...args], process.env); } }, 50);', '--', gate, command, ...argv] : argv;
const child = require('node:child_process').spawn(${retainedLateIdentity} ? process.execPath : command, launch, { cwd: work.slice(20), env, detached: true, stdio: ['ignore', log, log] });
child.once('spawn', () => { fs.writeFileSync(file, String(child.pid), { mode: 0o600 }); child.unref(); });
child.once('error', error => { console.error(error.message); process.exitCode = 89; });
`, { mode: 0o700 });
    process.env.PATH = `${native}:${originalPath ?? ""}`;
    const unit = explicitHome ? `cotal-daemon-${createHash("sha256").update(explicitHome).digest("hex").slice(0, 16)}.service` : "cotal-daemon.service";
    const unitPath = join(config, "systemd", "user", unit);
    const unitBytes = `[Unit]\nDescription=Cotal machine daemon\n\n[Service]\nType=simple\nExecStart="${node}" "${entry}" daemon serve${explicitHome ? ` --daemon-home "${explicitHome}"` : ""}\n${marked ? "Environment=COTAL_DAEMON_NATIVE_SERVICE=1\n" : ""}Restart=always\n\n[Install]\nWantedBy=default.target\n`;
    writeFileSync(unitPath, unitBytes, { mode: 0o600 });
    mkdirSync(paths.state, { recursive: true, mode: 0o700 });
    writeFileSync(unitReceiptFile(paths), `${JSON.stringify({ v: 1, unit, unitPath, unitSha256: createHash("sha256").update(unitBytes).digest("hex"), installedAt: new Date().toISOString(), ...(explicitHome ? { daemonHome: explicitHome } : {}) })}\n`, { mode: 0o600 });
    return unit;
  };
  const identityOf = (space: string) => {
    const f = filesUnder(daemonDir).find((p) => p.includes(Buffer.from(space).toString("hex")) && p.endsWith("service-identity.json"));
    return f ? JSON.parse(readFileSync(join(daemonDir, f), "utf8")) as { instanceId: string; endpoint: string; accountPublicKey: string } : undefined;
  };
  /** The space's own view of this daemon's instance, read through the stock door with the owner's IdP proof. */
  const instanceAuthority = async (space: string) => {
    const id = identityOf(space);
    if (!id) return undefined;
    const root = findMesh(space)?.root ?? participant;
    const r = await cotalAuthProvider.serviceEndpointAuthority!({ store: workspaceSecretStore(root), dir: userAuthStateDir(root, space, { readOnly: true }),
      request: { v: 1, kind: "service-endpoint-authority", operation: "status", requestId: rid(), space, accountPublicKey: id.accountPublicKey, endpoint: id.endpoint,
        instanceId: id.instanceId, target: { kind: "instance" } } as never });
    return r.result;
  };
  const instanceStatus = async (space: string): Promise<string | undefined> => {
    const result = await instanceAuthority(space);
    if (!result) return undefined;
    return result.state === "status" ? result.status.state : `denied:${(result as { reason?: string }).reason}`;
  };
  const frames: string[] = [];
  const askLogged = async (req: Frame, ms?: number) => { const f = await ask(paths.socket, req, ms); frames.push(JSON.stringify(f)); return f; };
  const connectS = async (space: string) => { await reenrollFixture(space); return askLogged({ op: "service-connect", space }, 90_000); };
  const statusS = (space: string) => askLogged({ op: "service-status", space });
  const disconnectS = (space: string) => askLogged({ op: "service-disconnect", space });
  const cli = async (argv: string[], format: "--plain" | "--json" = "--json", onStderr?: (text: string) => void) => {
    if (argv[0] === "service-connect" || argv[0] === "setup") await reenrollFixture(ON);
    const child = spawn(process.execPath, [join(repo, "bin/dist/cotal.js"), "daemon", ...argv, format], {
      cwd: root, env: { ...process.env, XDG_RUNTIME_DIR: rtDir, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"], timeout: 90_000, killSignal: "SIGKILL",
    });
    let out = "", err = "";
    child.stdout.on("data", (b) => { out += String(b); });
    child.stderr.on("data", (b) => { err += String(b); onStderr?.(err); });
    const status = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
    frames.push(out, err);
    const doc = format === "--json" ? JSON.parse(out) as Record<string, any> : undefined;
    return { status, doc, out, err };
  };
  const desktop = async (request: Record<string, unknown>): Promise<Record<string, any> & { events: Record<string, any>[] }> => {
    const child = spawn(process.execPath, [join(repo, "bin/dist/cotal.js"), "daemon", "desktop"], {
      cwd: root, env: { ...process.env, XDG_RUNTIME_DIR: rtDir, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"], timeout: 180_000, killSignal: "SIGKILL",
    });
    let out = "", err = "";
    child.stdout.on("data", (b) => { out += String(b); });
    child.stderr.on("data", (b) => { err += String(b); });
    child.stdin.end(`${JSON.stringify(request)}\n`);
    const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    if (code !== 0) throw new Error(`desktop adapter exited ${code}: ${err}`);
    frames.push(out, err);
    const events = out.trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>);
    const result = events.at(-1)!;
    if (result.event !== "result") throw new Error("desktop adapter returned no final result");
    return { ...result, events };
  };
  const stateOf = (f: Frame) => resultOf(f).state as string | undefined;
  const waitState = async (space: string, want: (s: string | undefined) => boolean, ms = 60_000) => {
    const t0 = Date.now(); let last: string | undefined;
    while (Date.now() - t0 < ms) { last = stateOf(await statusS(space)); if (want(last)) return last; await sleep(500); }
    return last;
  };
  const approve = async (h: typeof host, space: string, owner: string) => {
    const name = await h({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "name-read", granter: operator,
      input: { endpoint: "ai.cotal.machine" } }) as { state: string; record?: { value: { revision: number } } };
    const bound = name.state === "present" ? { state: "bound", binding: name.record!.value }
      : await h({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "name-bind", granter: operator,
        input: { endpoint: "ai.cotal.machine", owner, expectedRevision: 0, claimReference: "connect-fixture-namespace" } } as never) as { state: string; binding?: { revision: number } };
    const reg = await ask(paths.socket, { op: "register", space });
    const pid = resultOf(reg).proposalId as string;
    const p = await h({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "proposal-read", input: { proposalId: pid }, granter: operator } as never) as { record?: { revision: number } };
    const decided = await h({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "decide", granter: { kind: "owner", owner },
      input: { proposalId: pid, expectedProposalRevision: p.record?.revision ?? 0, expectedNameRevision: bound.binding?.revision ?? 0, decision: "approve",
        callerCeiling: [{ endpoint: "ai.cotal.machine", command: "machine-status", instanceId: identityOf(space)!.instanceId, instanceOnly: true }] } } as never) as { state: string; approval?: { assignment: { assignmentDigest: string } } };
    return { bound, decided, pid };
  };

  let probeCalls = 0;
  const openMachineProbe = async (direct?: { instanceId: string; epoch: number }, idpToken?: string, renewable = false) => {
    const fetchToken = async () => {
      let proof = idpToken;
      if (!proof) {
        const tokenResponse = await fetch(`${idpUrl}/token`, { headers: { authorization: `Bearer ${SESSION}` } });
        if (!tokenResponse.ok) throw new Error("fixture IdP refused the probe");
        proof = (await tokenResponse.json() as { token: string }).token;
      }
      const exchange = await fetch(`${svc[0]!.publicUrl!.replace(/\/$/, "")}/exchange`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken: proof, actor: "probe" }),
      });
      if (!exchange.ok) throw new Error(`fixture probe exchange refused (${exchange.status})`);
      return (await exchange.json() as { token: string }).token;
    };
    const token = await fetchToken();
    let first = true;
    let directCall: (() => ReturnType<typeof epCall>) | undefined;
    let directDescribe: (() => ReturnType<typeof describeEndpoint>) | undefined;
    const contract = compileContract({ root: VOID_SCHEMA });
    const caller = new CotalEndpoint({ space: ON, servers, sentinelCreds: fixture.sentinelCreds, bearer: async () => {
      if (!first && renewable) return fetchToken();
      first = false;
      return token;
    },
      onConnection: (nc) => {
        if (!direct) return;
        const principal = { owner: fixture.owner, actor: "probe", uid: fixture.callerUid };
        directCall = () => epCall(nc, ON, { mode: "inst", ...direct }, {
          endpoint: "ai.cotal.machine", command: "machine-status", contract: { input: contract, output: contract }, caller: principal, bind: direct,
        }, { deadlineMs: 3000 });
        directDescribe = () => describeEndpoint(nc, ON, "ai.cotal.machine", principal, { instanceId: direct.instanceId, deadlineMs: 3000 });
      },
      card: { name: "daemon-probe", kind: "endpoint", owner: fixture.owner, actor: "probe" }, lifecycleUid: fixture.callerUid,
      channels: [], registerPresence: false, watchPresence: false, watchChannels: false, consume: false });
    caller.on("warning", () => {}); caller.on("error", () => {});
    try { await caller.start(); }
    catch (error) { await caller.stop(); throw error; }
    return {
      call() {
        probeCalls++;
        if (direct) {
          if (!directCall) throw new Error("fixture caller has no transport");
          return directCall();
        }
        return caller.invokeService("ai.cotal.machine", "machine-status", undefined, { instanceId: identityOf(ON)!.instanceId, deadlineMs: 3000 });
      },
      describe: () => caller.describeService("ai.cotal.machine", { instanceId: direct?.instanceId ?? identityOf(ON)!.instanceId, deadlineMs: 3000 }),
      async pinnedDescribe() {
        assert.ok(direct && directDescribe, "fixture caller has no pinned describe transport");
        const { responder } = await directDescribe();
        assert.deepEqual(responder, direct);
      },
      stop: () => caller.stop(),
    };
  };
  const probeMachine = async (direct?: { instanceId: string; epoch: number }, idpToken?: string) => {
    const probe = await openMachineProbe(direct, idpToken);
    try { return await probe.call(); }
    finally { await probe.stop(); }
  };

  let d = await serveDaemon({ paths, version: fixtureVersion, peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
  let foreground: ChildProcess | undefined;
  let assignmentDigest = "";
  let approvedInstance = "";
  let callerGranted = false;
  // Explicit disconnect destroys the service identity. Subsequent independent cells need the
  // fixture owner to approve a NEW instance and grant its caller, never restore erased secrets.
  async function reenrollFixture(space: string): Promise<void> {
    if (process.argv.includes("--retirement-only") || space !== ON || !assignmentDigest || (regRecord(space) && identityOf(space)?.instanceId === approvedInstance)) return;
    const approved = await approve(host, space, fixture.owner);
    assert.equal(approved.decided.state, "approved");
    assignmentDigest = approved.decided.approval!.assignment.assignmentDigest;
    approvedInstance = identityOf(space)!.instanceId;
    assert.equal(resultOf(await ask(paths.socket, { op: "register", space })).outcome, "registered");
    if (callerGranted) {
      const id = identityOf(space)!;
      const status = await cotalAuthProvider.serviceEndpointAuthority!({ store: workspaceSecretStore(participant), dir: userAuthStateDir(participant, space, { readOnly: true }),
        request: { v: 1, kind: "service-endpoint-authority", operation: "status", requestId: rid(), space,
          accountPublicKey: id.accountPublicKey, endpoint: id.endpoint, instanceId: id.instanceId, target: { kind: "instance" } } });
      assert.equal(status.result.state, "status");
      if (status.result.state !== "status" || !("witness" in status.result.status)) throw new Error("fixture registration has no witness");
      const grantee = { owner: fixture.owner, actor: "probe", lifecycleUid: fixture.callerUid };
      const policy = await host({ v: 1, kind: "service-endpoint-host", operation: "caller-policy-read", requestId: rid(), granter: { kind: "owner", owner: fixture.owner }, input: { grantee, service: null } });
      const granted = await host({ v: 1, kind: "service-endpoint-host", operation: "caller-grant", requestId: rid(), granter: { kind: "owner", owner: fixture.owner },
        input: { grantee, service: { endpoint: id.endpoint, instanceId: id.instanceId, approvalDigest: status.result.status.witness.approvalDigest },
          capabilities: [{ endpoint: id.endpoint, command: "machine-status", instanceId: id.instanceId, instanceOnly: true }], expectedPolicyRevision: policy.state === "present" ? policy.record.revision : 0 } });
      assert.equal(granted.state, "granted");
    }
  }
  async function pauseFixtureConnection(): Promise<void> {
    // These cells exercise reuse of an existing registration, not explicit credential erasure.
    // Stop the daemon and withdraw only fixture resume intent before reopening its local endpoint.
    await d.close();
    rmSync(intentFile(ON), { force: true });
    d = await serveDaemon({ paths, version: fixtureVersion, peerUid, sessionDir: home });
  }
  try {
    await cell("C0 offline status without a register request is independent of connect history", async () => {
      const missing = "no-such-space";
      const beforeHits = hits.length;
      for (const phase of ["initial", "after refused connect", "after disconnect", "after restart"]) {
        if (phase === "after refused connect") {
          const r = await cli(["service-connect", "--space", OFF]);
          check("C0 connect without a request refuses NOT_REQUESTED", r.status === 2 && r.doc?.error?.code === "TARGET_NOT_FOUND" && r.doc?.error?.cause?.code === "NOT_REQUESTED", r.doc);
        } else if (phase === "after disconnect") {
          check("C0 disconnect remains an explicit successful operation", stateOf(await disconnectS(OFF)) === "disconnected");
        } else if (phase === "after restart") {
          await d.close();
          d = await serveDaemon({ paths, version: fixtureVersion, peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
        }
        for (const space of [missing, OFF]) {
          const known = space === OFF;
          const expectedState = known ? "not-requested" : "not-registered";
          const expectedCode = known ? "NOT_REQUESTED" : "NOT_REGISTERED";
          const next = (format: "json" | "plain") => known ? `cotal daemon register --space ${space}` : `\`cotal daemon spaces --${format}\``;
          const socket = await statusS(space);
          check(`C0 ${phase}: socket status for ${space} is ${expectedState}`, stateOf(socket) === expectedState, socket);
          const json = await cli(["service-status", "--space", space]);
          check(`C0 ${phase}: JSON status for ${space} refuses ${expectedCode} and names its next step`, json.status === 2 && json.doc?.error?.code === "TARGET_NOT_FOUND" && json.doc?.error?.cause?.code === expectedCode && json.doc.error.remedy?.includes(next("json")), json.doc);
          const plain = await cli(["service-status", "--space", space], "--plain");
          check(`C0 ${phase}: text status for ${space} shows ${expectedCode} and the next step`, plain.status === 2 && plain.err.includes(expectedCode) && plain.err.includes("TARGET_NOT_FOUND") && plain.err.includes(next("plain")), plain.err);
        }
      }
      const file = join(daemonDir, spaceSegment(OFF), "register-request.json");
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, "{", { flag: "wx", mode: 0o600 });
      try {
        const damaged = await cli(["service-status", "--space", OFF]);
        check("C0 cold status distinguishes a truncated request from a disconnected service", damaged.status === 2
          && damaged.doc?.error?.cause?.code === "LOCAL_STATE_ERROR" && !damaged.doc.error.remedy?.includes("daemon register")
          && readFileSync(file, "utf8") === "{", damaged.doc);
      } finally { rmSync(file); }
      check("C0 status and refused connect never contact the space", hits.length === beforeHits, { beforeHits, afterHits: hits.length });
      check("C0 status creates no registration or connection records", !filesUnder(daemonDir).some((p) => /(?:register-request|service-identity|service-connect)\.json$|service-store/.test(p)));
    });

    if (setupProgressOnly) {
      await d.close();
      foreground = spawn(process.execPath, [join(repo, "bin/dist/cotal.js"), "daemon", "serve"], {
        cwd: root, env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"],
      });
      await new Promise<void>((resolve, reject) => {
        let out = "", err = "";
        const timer = setTimeout(() => reject(new Error(`foreground daemon readiness timeout: ${err}`)), 20_000);
        foreground!.stdout!.on("data", (b) => {
          out += String(b);
          if (out.includes("daemon ready at ")) { clearTimeout(timer); resolve(); }
        });
        foreground!.stderr!.on("data", (b) => { err += String(b); });
        foreground!.once("error", (e) => { clearTimeout(timer); reject(e); });
        foreground!.once("exit", (code) => { clearTimeout(timer); reject(new Error(`foreground daemon exited ${code}: ${err}`)); });
      });
    }
    await cell("C1 connect before approval is approval-pending, never connected", async () => {
      const registration = await ask(paths.socket, { op: "register", space: ON });
      if (process.argv.includes("--service-identity-recovery")) {
        assert.equal(resultOf(registration).outcome, "approval-required");
        if (process.argv.includes("--service-registration-progress")) {
          seedUnitReceipt();
          const dir = join(home, "daemon", spaceSegment(ON));
          const identity = join(dir, "service-identity.json"), request = join(dir, "register-request.json");
          const oldId = JSON.parse(readFileSync(identity, "utf8")).instanceId;
          for (const name of ["service-identity.json", "register-request.json"]) {
            const file = join(dir, name), original = readFileSync(file);
            writeFileSync(file, "{damaged");
            try {
              const progress: unknown[] = [];
              let failure: unknown;
              try {
                await runSetup({ paths, daemonHome: undefined, noManager: true, space: ON, idp: idpUrl, peerUid, peerPid, waitSeconds: 0,
                  report: (line, event) => progress.push({ line, event }), onPrompt: () => { throw new Error("unexpected sign-in"); } });
              } catch (error) { failure = error; }
              const refusal = failure as { message?: string; native?: { code?: string }; detail?: { native?: { code?: string } } } | undefined;
              check("Setup distinguishes saved registration failures without exposing a filename", !!refusal
                && (refusal.native?.code ?? refusal.detail?.native?.code) === (name === "service-identity.json" ? "SAVED_SERVICE_IDENTITY" : "SAVED_SERVICE_REQUEST")
                && !JSON.stringify([refusal.message, progress]).includes(name)
                && progress.length > 0, { refusal, progress });
            } finally { writeFileSync(file, original); }
          }
          writeFileSync(identity, "{damaged");
          const plan = await desktop({ op: "repair-plan", space: ON });
          assert.equal(plan.result?.steps[0]?.step, "service-registration");
          const repaired = await desktop({ op: "repair-apply", space: ON, digest: plan.result.digest, consent: ["replace-service-registration"] });
          check("One scoped Repair replaces the damaged identity after closing its request", repaired.result?.repaired === true
            && JSON.parse(readFileSync(identity, "utf8")).instanceId !== oldId, repaired.result);
          const requests = hits.filter(hit => hit.space === ON && hit.operation === "register").length;
          writeFileSync(request, "{damaged");
          const blocked = await desktop({ op: "repair-plan", space: ON });
          check("An unidentifiable request is kept without sending a replacement", blocked.result?.steps.length === 0
            && readFileSync(request, "utf8") === "{damaged" && hits.filter(hit => hit.space === ON && hit.operation === "register").length === requests, blocked.result);
          return;
        }
        const active = process.argv.includes("--service-identity-active");
        if (active) {
          await approve(host, ON, fixture.owner);
          assert.equal(resultOf(await connectS(ON)).state, "connected");
        }
        const directory = join(home, "daemon", spaceSegment(ON));
        const request = join(directory, "register-request.json");
        const identity = join(directory, "service-identity.json");
        const original = readFileSync(request);
        assert.equal(JSON.parse(original.toString()).instanceId, JSON.parse(readFileSync(identity, "utf8")).instanceId);
        const damage = process.argv.includes("--service-identity-directory");
        renameSync(identity, `${identity}.fixture-moved`);
        if (damage) {
          mkdirSync(identity, { mode: 0o700 });
          writeFileSync(join(identity, "marker"), "preserve-me", { mode: 0o600 });
          assert.equal(resultOf(await ask(paths.socket, { op: "register", space: DENY })).outcome, "approval-required");
        }
        const readiness = resultOf(await ask(paths.socket, { op: "connect-check", space: ON }));
        check("Readiness does not replace an unusable identity while the request survives", readiness.outcome === "local-state-error" && (damage ? statSync(identity).isDirectory() : !existsSync(identity)), readiness);
        const posts = hits.filter(hit => hit.space === ON && hit.method === "POST").length;
        const retry = resultOf(await ask(paths.socket, { op: "register", space: ON }));
        check("Registration keeps the original request and sends no new POST", retry.outcome === "local-state-error" && readFileSync(request).equals(original)
          && hits.filter(hit => hit.space === ON && hit.method === "POST").length === posts, retry);
        seedUnitReceipt();
        const plan = await desktop({ op: "repair-plan", space: ON });
        assert.equal(plan.ok, true, JSON.stringify(plan));
        assert.deepEqual(plan.result.steps.map((step: { step: string }) => step.step), ["service-registration"]);
        const apply = () => desktop({ op: "repair-apply", space: ON, digest: plan.result.digest, consent: ["replace-service-registration"] });
        const lost = process.argv.includes("--service-identity-lost-reply");
        if (lost) dropServiceCloseReply = true;
        const first = await apply();
        if (active || lost) {
          check("Repair preserves the old local records without confirmation", first.result?.repaired === false && !existsSync(identity) && readFileSync(request).equals(original), first.result);
          if (active) {
            check("Repair does not close an active registration", first.result.steps[0]?.failed === "The old registration is still active, so nothing changed. Try again in a moment."
              && !hits.some(hit => hit.space === ON && hit.path === "/service-endpoint-host" && hit.operation === "decide"));
            return;
          }
          const blocked = resultOf(await ask(paths.socket, { op: "status" }));
          check("Status exposes that Repair could not confirm closure", blocked.serviceIdentityRepair?.some((row: any) => row.space === ON && row.unconfirmed === true));
          assert.equal(hits.filter(hit => hit.space === ON && hit.path === "/service-endpoint-host" && hit.operation === "decide").length, 1);
        }
        const applied = lost ? await apply() : first;
        assert.equal(applied.result?.repaired, true, JSON.stringify(applied));
        if (damage) {
          assert.equal(resultOf(await ask(paths.socket, { op: "service-status", space: ON })).state, "approval-pending");
          const archives = () => readdirSync(directory).filter(name => name.startsWith(".damaged-service-identity-"));
          assert.equal(archives().length, 1);
          assert.equal(readFileSync(join(directory, archives()[0]!, "service-identity.json", "marker"), "utf8"), "preserve-me");
          check("One Repair preserves the damaged entry and replaces the closed request", applied.result.steps[0]?.changed === "Cotal set the damaged registration aside and asked the space owner to approve this computer again."
            && JSON.parse(readFileSync(request, "utf8")).instanceId !== JSON.parse(original.toString()).instanceId);
          const good = readFileSync(identity);
          renameSync(identity, `${identity}.healthy`);
          writeFileSync(identity, "{damaged", { mode: 0o600 });
          const removed = resultOf(await ask(paths.socket, { op: "service-disconnect", space: ON }));
          check("Disconnect preserves the damaged bytes and withdraws only this space", removed.state === "disconnected" && !existsSync(identity)
            && archives().some(name => { const path = join(directory, name, "service-identity.json"); return statSync(path).isFile() && readFileSync(path, "utf8") === "{damaged"; })
            && readFileSync(`${identity}.healthy`).equals(good));
          return;
        }
        const after = JSON.parse(readFileSync(request, "utf8"));
        const replacement = JSON.parse(readFileSync(identity, "utf8")).instanceId;
        check("One Repair closes the old proposal and submits one replacement", after.instanceId === replacement
          && after.instanceId !== JSON.parse(original.toString()).instanceId
          && hits.filter(hit => hit.space === ON && hit.operation === "register").length === 2, applied.result);
        if (lost) check("Retry reads the closed proposal without repeating the close", hits.filter(hit => hit.space === ON && hit.path === "/service-endpoint-host" && hit.operation === "decide").length === 1);
        const prior = await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "proposal-read", granter: { kind: "owner", owner: fixture.owner },
          input: { proposalId: resultOf(registration).proposalId } });
        check("The real authority records the old proposal as refused", prior.operation === "proposal-read" && prior.state === "present" && prior.record.value.state === "refused", prior);
        return;
      }
      check("C1 registration alone retains approval-pending for offline status", stateOf(await statusS(ON)) === "approval-pending");
      const r = await connectS(ON);
      check("C1 approval-pending", r.ok === true && stateOf(r) === "approval-pending", r);
      check("C1 no renewal record written for this space", !filesUnder(daemonDir).some((p) => p.includes("service-renewal")), filesUnder(daemonDir));
      check("C1 the space reports no ready status", (await instanceStatus(ON)) !== "ready");
    });

    await cell("C1b setup before the owner approves ends partial and says what is already done", async () => {
      // The headless case an operator meets first: the machine is registered and waiting on a
      // person. `--wait 0` reports what it reached instead of sitting there.
      seedUnitReceipt();
      const lines: string[] = [];
      let failure: Record<string, any> | undefined;
      try {
        await runSetup({ paths, daemonHome: undefined, noManager: true, space: ON, peerUid, peerPid, waitSeconds: 0,
          report: (l) => lines.push(l), onPrompt: () => { throw new Error("setup asked for a sign-in it did not need"); } });
      } catch (e) { failure = e as Record<string, any>; }
      check("C1b it ends partial, not a success and not a plain failure", failure?.outcome === "partial", failure && { outcome: failure.outcome, code: failure.code });
      check("C1b it reports the approval as what is blocking", failure?.code === "OPERATION_PARTIAL" && (failure?.detail?.native?.code ?? failure?.native?.code) === "APPROVAL_PENDING", { code: failure?.code, native: failure?.detail?.native ?? failure?.native });
      check("C1b it says the registration is already sent, so a rerun continues", String(failure?.message ?? "").includes("registration request is sent"), failure?.message);
      check("C1b its remedy names the owner's approval and the command to rerun", /approve this machine/.test(String((failure?.detail?.remedy ?? failure?.remedy) ?? "")) && /cotal daemon setup --space/.test(String((failure?.detail?.remedy ?? failure?.remedy) ?? "")), failure?.detail?.remedy ?? failure?.remedy);
      check("C1b nothing is connected and no resume intent was recorded", stateOf(await statusS(ON)) !== "connected" && !existsSync(intentFile(ON)));
      check("C1b it reported the final pending connect state", lines.filter((l) => l.startsWith("connect: approval-pending;")).length === 1, lines);
      for (const format of ["--plain", "--json"] as const) {
        const pending = await cli(["setup", "--no-manager", `--space=${ON}`, "--wait", "0"], format);
        check(`C1b ${format} exits partial with pending approval`, pending.status === 4 && (format === "--json"
          ? pending.doc?.error?.code === "OPERATION_PARTIAL" && pending.doc?.error?.cause?.code === "APPROVAL_PENDING"
          : pending.err.includes("OPERATION_PARTIAL") && pending.err.includes("APPROVAL_PENDING")), pending);
        check(`C1b ${format} reports every reached stage on stderr`, ["service", "sign-in", "register", "connect"].every((stage) => pending.err.split("\n").some((line) => line.startsWith(`${stage}: `))), pending.err);
        check(`C1b ${format} reports the final pending connect state once`, pending.err.split("\n").filter((line) => line.startsWith("connect: approval-pending;")).length === 1, pending.err);
      }
    });

    await cell("C1c service-only setup stops at failed prerequisites without repeating the check", async () => {
      for (const [space, code, native] of [[`${ON}-missing`, "TARGET_NOT_FOUND", "NOT_REGISTERED"], [OFF, "UNSUPPORTED", "UNSUPPORTED_BY_SPACE"]] as const) {
        const before = hits.length;
        const lines: string[] = [];
        let failure: Record<string, any> | undefined;
        try {
          await runSetup({ paths, daemonHome: undefined, noManager: true, space, idp: idpUrl, peerUid, peerPid, waitSeconds: 0,
            report: line => lines.push(line), onPrompt: () => { throw new Error("a failed prerequisite requested sign-in"); } });
        } catch (e) { failure = e as Record<string, any>; }
        const requests = hits.slice(before).filter(hit => hit.space === space && hit.path === "/service-endpoint-authority");
        check(`C1c ${native} preserves its refusal`, failure?.code === code && failure?.native?.code === native, failure);
        check(`C1c ${native} reports no sign-in or registration`, !lines.some(line => /^(sign-in|register|connect):/.test(line)), lines);
        check(`C1c ${native} checks once and never submits registration`, requests.length === (space === OFF ? 1 : 0) && requests.every(hit => hit.method === "GET"), requests);
        check(`C1c ${native} records no registration or connection`, !regRecord(space) && !existsSync(intentFile(space)));
      }
    });

    await cell("C2 after approval: connected only with a broker connection and the space's ready", async () => {
      seedUnitReceipt();
      let approval: ReturnType<typeof approve> | undefined;
      const waiting = await cli(["setup", "--no-manager", `--space=${ON}`, "--wait", "30"], "--plain", (text) => {
        if (!approval && text.includes("connect: waiting up to 30s")) approval = approve(host, ON, fixture.owner);
      });
      if (!approval) throw new Error("setup never reported waiting for approval");
      const a = await approval;
      check("C2 setup reports waiting before its terminal connected line", waiting.status === 0 && /^connect: waiting up to 30s/m.test(waiting.err)
        && waiting.err.split("\n").filter((line) => line.startsWith("connect: connected;")).length === 1
        && waiting.err.indexOf("connect: connected;") > waiting.err.indexOf("connect: waiting up to 30s"), waiting);
      assignmentDigest = a.decided.approval?.assignment.assignmentDigest ?? "";
      approvedInstance = identityOf(ON)!.instanceId;
      check("C2 instrument: fixture operator bound and fixture owner approved through the stock host", a.bound.state === "bound" && a.decided.state === "approved", a);
      if (intentSaveOnly) return;
      const r = await connectS(ON);
      const spaceSays = await instanceStatus(ON);
      check("C2 connected", r.ok === true && stateOf(r) === "connected", r);
      check("C2 the space independently reads this instance as ready", spaceSays === "ready", spaceSays);
      const s = await statusS(ON);
      check("C2 offline status agrees and names the witness instance", stateOf(s) === "connected" && resultOf(s).instanceId === identityOf(ON)?.instanceId, s);
      check("C2 the private renewal record exists, mode 0600 in a 0700 directory",
        filesUnder(daemonDir).filter((p) => p.includes("service-renewal") && p.endsWith(".json")).every((p) => (statSync(join(daemonDir, p)).mode & 0o777) === 0o600)
        && filesUnder(daemonDir).some((p) => p.includes("service-renewal")));
    });

    if (intentSaveOnly) {
      await cell("reconnect intent write refused by the filesystem", async () => {
        await pauseFixtureConnection();
        const intent = intentFile(ON);
        mkdirSync(intent, { mode: 0o700 });
        const connected = await desktop({ op: "service-connect", space: ON });
        const current = await desktop({ op: "service-status", space: ON });
        const broker = await instanceStatus(ON);
        assert.equal(broker, "ready", "the real transport came up despite the write fault");
        assert.ok(statSync(intent).isDirectory());
        console.log(`  Reconnect write blocked by a directory at the intent path; authority=${broker}; desktop connect=${connected.result?.state}; desktop status=${current.result?.state}`);
        await d.close();
        d = await serveDaemon({ paths, version: fixtureVersion, peerUid, sessionDir: home });
        const afterRestart = await desktop({ op: "service-status", space: ON });
        console.log(`  Same daemon home after restart: desktop status=${afterRestart.result?.state}`);
        assert.notEqual(afterRestart.result?.state, "connected", "no usable reconnect intent existed");
        assert.notEqual(connected.result?.state, "connected", "desktop must see that reconnect intent was not saved");
        assert.equal(current.result?.state, "reconnect-not-saved", "the next status read must preserve the failure");
        assert.equal((await desktop({ op: "service-connect", space: ON })).result?.state, "reconnect-not-saved");
        assert.deepEqual((await desktop({ op: "status" })).result?.reconnectNotSaved, [ON]);
        const plan = (await desktop({ op: "repair-plan", space: ON })).result;
        assert.deepEqual(plan?.steps.map((step: any) => [step.step, step.outcome]), [["space-reconnect", "fix"]]);
        renameSync(intent, `${intent}.obstruction`);
        const repaired = await desktop({ op: "repair-apply", space: ON, digest: plan.digest, consent: [] });
        assert.equal(repaired.result?.repaired, true, JSON.stringify(repaired));
        assert.equal(JSON.parse(readFileSync(intent, "utf8")).space, ON);
        await d.close();
        d = await serveDaemon({ paths, version: fixtureVersion, peerUid, sessionDir: home });
        assert.equal(await waitState(ON, state => state === "connected"), "connected");
        console.log("  Scoped Repair saved the intent; the next restart reconnected the space.");
      });
      throw doneWithIntentSave;
    }

    await cell("D0 current desktop connection has no hosted launch target", async () => {
      const registered = await desktop({ op: "register", space: ON });
      const connected = await desktop({ op: "service-connect", space: ON });
      const status = await desktop({ op: "status" });
      const manager = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }));
      check("D0 current app register and service-connect really reach connected", registered.ok === true && registered.result.outcome === "registered" && connected.ok === true && connected.result.state === "connected", connected);
      check("D0 independently verified machine service is ready", await instanceStatus(ON) === "ready");
      console.log("  D0 BASELINE GAP", JSON.stringify({ connected: connected.result.state, managers: status.result.managers, managerState: manager.state }));
      check("D0 connected app has zero hosted Managers and no launch-ready instance", status.ok === true && status.result.managers.length === 0 && manager.state === "stopped" && !manager.instanceId, manager);
      let refusal = "";
      try { await resolveControlTarget({ space: ON }, "control-caller-privileged", undefined, { onRefusal: "throw", readOnly: true }); }
      catch (error) { refusal = String(error); }
      check("D0 real launch caller cannot resolve a Manager target", refusal.length > 0, refusal);
      const rejected = await desktop({ op: "setup", space: ON, idp: idpUrl, PATH: "/foreign" });
      check("D0 desktop setup rejects renderer-supplied PATH", rejected.ok === false && rejected.error.code === "BAD_REQUEST", rejected);
    });

    await cell("C15 an explicitly granted native caller reaches the daemon's registered command", async () => {
      const id = identityOf(ON)!;
      const status = await cotalAuthProvider.serviceEndpointAuthority!({ store: workspaceSecretStore(participant), dir: userAuthStateDir(participant, ON, { readOnly: true }),
        request: { v: 1, kind: "service-endpoint-authority", operation: "status", requestId: rid(), space: ON,
          accountPublicKey: id.accountPublicKey, endpoint: id.endpoint, instanceId: id.instanceId, target: { kind: "instance" } } });
      if (status.result.state !== "status" || status.result.status.state !== "ready") throw new Error("fixture service is not ready");
      const witness = status.result.status.witness;
      const live = await statusS(ON);
      check("C15 instrument: daemon is connected at the same instance before the denied call", stateOf(live) === "connected" && resultOf(live).instanceId === id.instanceId);
      const beforeCalls = probeCalls;
      const direct = { instanceId: witness.instanceId, epoch: witness.processEpoch };
      // Skip discovery for this control: a denied Describe or schema read is not an invoke denial.
      let denied = false;
      try { await probeMachine(direct); } catch (e) { denied = e instanceof EpEnvelopeError && e.code === "permission-denied"; }
      check("C15 exactly one ungranted direct invoke is permission-denied while connected", denied && probeCalls === beforeCalls + 1);
      const granted = await host({ v: 1, kind: "service-endpoint-host", operation: "caller-grant", requestId: rid(), granter: { kind: "owner", owner: fixture.owner },
        input: { grantee: { owner: fixture.owner, actor: "probe", lifecycleUid: fixture.callerUid },
          service: { endpoint: id.endpoint, instanceId: id.instanceId, approvalDigest: witness.approvalDigest },
          capabilities: [{ endpoint: id.endpoint, command: "machine-status", instanceId: id.instanceId, instanceOnly: true }], expectedPolicyRevision: 0 } });
      check("C15 instrument: owner explicitly granted the exact instance and command", granted.state === "granted");
      if (granted.state !== "granted") throw new Error("fixture caller grant refused");
      callerGranted = true;
      const reply = await probeMachine(direct);
      check("C15 exactly one granted direct invoke answers void from the registered daemon instance", probeCalls === beforeCalls + 2 && reply.reply.ok && reply.reply.data === null && reply.responder.instanceId === id.instanceId);
      const resolved = await probeMachine();
      check("C15 the ordinary stock resolve and invoke path also reaches the daemon", probeCalls === beforeCalls + 3 && resolved.reply.ok && resolved.reply.data === null && resolved.responder.instanceId === id.instanceId);
    });

    await cell("C3 a second connect shares the connection", async () => {
      const [x, y] = await Promise.all([connectS(ON), connectS(ON)]);
      check("C3 both connected", stateOf(x) === "connected" && stateOf(y) === "connected", { x, y });
      check("C3 still exactly one renewal record", filesUnder(daemonDir).filter((p) => p.includes("service-renewal") && p.endsWith(".json")).length === 1);
      await ask(paths.socket, { op: "register", space: ON });
      check("C3 registration replay keeps the live connection state", stateOf(await statusS(ON)) === "connected");
    });

    await cell("C4 a refused proposal is refused, never connected", async () => {
      const first = await ask(paths.socket, { op: "register", space: DENY });
      const pid = resultOf(first).proposalId;
      const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(ctx[2]!.store, DENY))!, idpOrigin, "machine-owner");
      const p = await denyHost({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "proposal-read", input: { proposalId: pid }, granter: operator } as never) as { record?: { revision: number } };
      await denyHost({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "decide", granter: { kind: "owner", owner },
        input: { proposalId: pid, expectedProposalRevision: p.record?.revision ?? 0, expectedNameRevision: 0, decision: "refuse", callerCeiling: [] } } as never);
      const r = await connectS(DENY);
      check("C4 refused", stateOf(r) === "refused", r);
      check("C4 status keeps the owner's refusal reason", resultOf(await statusS(DENY)).reason === "proposal-refused");
      const off = await connectS(OFF);
      check("C4 a space without service endpoints is not connected", stateOf(off) !== "connected" && stateOf(off) !== undefined, off);
    });

    await cell("C5r shipped credential retirement preserves other spaces and reports failures", async () => {
      const otherOwner = deriveOwnerForIdpSubject((await loadOwnerSecret(ctx[2]!.store, DENY))!, idpOrigin, "machine-owner");
      assert.equal((await approve(denyHost, DENY, otherOwner)).decided.state, "approved");
      assert.equal(stateOf(await connectS(DENY)), "connected");
      const instanceId = identityOf(ON)!.instanceId;
      await d.close();
      foreground = spawn(process.execPath, [join(repo, "bin/dist/cotal.js"), "daemon", "serve"], {
        cwd: root, env: { ...process.env, XDG_RUNTIME_DIR: rtDir, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1" }, stdio: ["ignore", "pipe", "pipe"],
      });
      foreground.stdout!.resume(); foreground.stderr!.resume();
      try {
        for (let i = 0; ; i++) {
          try { await ask(paths.socket, { op: "status" }); break; }
          catch { assert.ok(i < 100 && foreground.exitCode === null, "foreground daemon must publish its endpoint"); await sleep(100); }
        }
        assert.equal(await waitState(ON, s => s === "connected"), "connected");
        assert.equal(await waitState(DENY, s => s === "connected"), "connected");
        assert.ok((await probeMachine()).reply.ok, "positive control: shipped foreground daemon answers");
        const store = join(daemonDir, spaceSegment(ON), "service-store");
        const peerStore = join(daemonDir, spaceSegment(DENY), "service-store");
        const managerFile = join(daemonDir, spaceSegment(ON), "unrelated.json");
        writeFileSync(managerFile, "retained", { mode: 0o600 });
        chmodSync(store, 0o500);
        try {
          const refused = await cli(["service-disconnect", "--space", ON]);
          assert.equal(refused.status, 2);
          assert.equal(refused.doc?.error?.cause?.code, "LOCAL_STATE_ERROR");
          assert.equal(stateOf(await statusS(ON)), "local-state-error");
          assert.ok(existsSync(store), "failed cleanup is not reported as erased");
        } finally { chmodSync(store, 0o700); }
        const disconnected = await cli(["service-disconnect", "--space", ON], "--plain");
        assert.equal(disconnected.status, 0, disconnected.err);
        assert.match(disconnected.out, /removed local service records/);
        assert.match(disconnected.out, /dashboard/);
        for (const name of ["service-connect.json", "register-request.json", "service-identity.json", "service-store"])
          assert.equal(existsSync(join(daemonDir, spaceSegment(ON), name)), false, name);
        assert.equal(readFileSync(managerFile, "utf8"), "retained");
        assert.ok(existsSync(peerStore), "disconnect leaves the other space's proof alone");
        assert.equal(stateOf(await statusS(DENY)), "connected");
        let unanswered = false;
        try { await probeMachine({ instanceId, epoch: 1 }); } catch (error) { unanswered = unansweredRequest(error); }
        assert.ok(unanswered, "the removed service has no responder");
        assert.equal((await cli(["service-disconnect", "--space", ON])).status, 0, "repeat cleanup is idempotent");
        assert.equal((await cli(["service-connect", "--space", ON])).doc?.error?.cause?.code, "NOT_REQUESTED");

        try {
          const logout = spawn(process.execPath, [join(repo, "bin/dist/cotal.js"), "logout", "--idp", idpUrl, "--local", "--plain"], {
            cwd: root, env: { ...process.env, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1" }, stdio: ["ignore", "pipe", "pipe"],
          });
          let out = "", err = "", timedOut = false;
          const timer = setTimeout(() => { timedOut = true; logout.kill("SIGKILL"); }, 30_000);
          logout.stdout.on("data", b => out += String(b)); logout.stderr.on("data", b => err += String(b));
          const exitCode = await new Promise<number | null>((resolve, reject) => {
            logout.once("error", error => { clearTimeout(timer); reject(error); });
            logout.once("exit", code => { clearTimeout(timer); if (timedOut) reject(new Error("C5r logout timed out")); else resolve(code); });
          });
          assert.equal(exitCode, 0, err);
          frames.push(out, err);
          assert.match(out, /Signed out on this computer/);
          assert.match(out, new RegExp(`Spaces disconnected:\\s+${DENY}`));
          assert.match(out, /Sign in again to use this computer from your spaces\./);
          assert.equal(stateOf(await statusS(DENY)), "not-requested", "logout disconnects the account's connected service");
          assert.equal(existsSync(peerStore), false, "logout retires the disconnected space's service credentials");
          const signedOutDisconnect = await cli(["service-disconnect", "--space", ON]);
          assert.equal(signedOutDisconnect.status, 0, "local credential retirement must work after logout");
        } finally {
          try { saveIdpSession(home, idpUrl, { token: SESSION, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "machine-owner" }); } catch {}
          try { rmSync(join(home, "daemon", "signed-out-account.json"), { force: true }); } catch {}
          if (foreground?.exitCode === null) {
            try {
              if (stateOf(await statusS(DENY)) !== "connected") {
                await approve(denyHost, DENY, otherOwner);
                await connectS(DENY);
              }
            } catch {}
          }
        }
        assert.equal(stateOf(await statusS(DENY)), "connected");
        await killAndAwaitExit(foreground, "SIGTERM"); foreground = undefined;

        // Every native operation is a recorder, never the host's service manager.
        const native = join(root, "native");
        writeFileSync(join(native, "systemctl"), `#!${process.execPath}\nconst args=process.argv.slice(2).join(' ');if(args==='--user show-environment')console.log(${JSON.stringify(`XDG_CONFIG_HOME=${join(root, "config")}`)});else if(!['--user --no-ask-password --no-pager stop cotal-daemon.service','--user --no-ask-password --no-pager disable cotal-daemon.service','--user --no-ask-password --no-pager daemon-reload'].includes(args))process.exit(99);\n`, { mode: 0o700 });
        const preview = await cli(["uninstall", "--dry-run"]);
        assert.equal(preview.status, 0); assert.ok(existsSync(peerStore), "preview preserves credentials");
        chmodSync(peerStore, 0o500);
        try {
          const refused = await cli(["uninstall", "--yes"]);
          assert.notEqual(refused.status, 0);
          assert.match(refused.doc?.error?.message, /removing local service credentials/);
          assert.ok(existsSync(unitReceiptFile(paths)), "failed removal retains the receipt for retry");
        } finally { chmodSync(peerStore, 0o700); }
        const removed = await cli(["uninstall", "--yes"]);
        assert.equal(removed.status, 0, removed.err);
        assert.ok(removed.doc?.result?.removedServiceRecords.includes(`${spaceSegment(DENY)}/service-store`));
        assert.equal(existsSync(peerStore), false);
        assert.equal(existsSync(unitReceiptFile(paths)), false);
        assert.ok(existsSync(paths.lock), "the lifetime lock inode remains");
        assert.equal(readFileSync(managerFile, "utf8"), "retained");
        check("C5r live retirement, failure recovery, isolation and sign-out passed", true);
      } finally {
        if (foreground) { await killAndAwaitExit(foreground, "SIGTERM"); foreground = undefined; }
      }
    });

    await cell("C5 explicit disconnect", async () => {
      check("C5 instrument: the connection recorded its intent before the disconnect", existsSync(intentFile(ON)));
      const instance = identityOf(ON)!.instanceId;
      const r = await disconnectS(ON);
      check("C5 disconnected", stateOf(r) === "disconnected", r);
      check("C5 status has no registration request", stateOf(await statusS(ON)) === "not-requested");
      check("C5 service credentials and identity are gone", !existsSync(join(daemonDir, spaceSegment(ON), "service-store")) && !identityOf(ON) && !regRecord(ON));
      check("C5 the recorded connect intent is gone, so the disconnect outlives a restart", !existsSync(intentFile(ON)));
      let unanswered = false;
      try { await probeMachine({ instanceId: instance, epoch: 1 }); } catch (e) { unanswered = unansweredRequest(e); }
      check("C5 the disconnected daemon no longer answers an authorized caller", unanswered);
    });

    await cell("C6 a restarted daemon resumes its connection by itself, under the same ids", async () => {
      // C5 disconnected ON and forgot its intent, so re-establish it and prove it was recorded.
      check("C6 instrument: no intent is recorded after C5's disconnect", !existsSync(intentFile(ON)));
      check("C6 instrument: connected again", stateOf(await connectS(ON)) === "connected");
      check("C6 a connection that the space accepted records its intent 0600", existsSync(intentFile(ON)) && (statSync(intentFile(ON)).mode & 0o777) === 0o600, existsSync(intentFile(ON)) ? (statSync(intentFile(ON)).mode & 0o777).toString(8) : "absent");
      const before = filesUnder(daemonDir).filter((p) => p.includes("service-renewal") && p.endsWith(".json")).map((p) => readFileSync(join(daemonDir, p), "utf8"));
      const ids0 = before.map((t) => { const o = JSON.parse(t) as Record<string, string>; return `${o.activateRequestId}/${o.renewRequestId}`; });
      await d.close();
      d = await serveDaemon({ paths, version: fixtureVersion, peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
      // Nothing is run against this daemon: the state it reports is the one its own resume reached.
      const st = await waitState(ON, (x) => x === "connected", 90_000);
      check("C6 it reaches connected with nothing run against it", st === "connected", st);
      check("C6 it reports exactly 1 resumed connection", d.counters.connectionsResumed === 1, d.counters);
      const after = filesUnder(daemonDir).filter((p) => p.includes("service-renewal") && p.endsWith(".json")).map((p) => JSON.parse(readFileSync(join(daemonDir, p), "utf8")) as Record<string, string>);
      check("C6 the same activate and renew ids", ids0.length === 1 && after.length === 1 && ids0[0] === `${after[0]!.activateRequestId}/${after[0]!.renewRequestId}`, { ids0, after: after.map((o) => `${o.activateRequestId}/${o.renewRequestId}`) });
      // And the other direction: an explicit disconnect must not come back.
      check("C6 instrument: an explicit disconnect forgets the intent", stateOf(await disconnectS(ON)) === "disconnected" && !existsSync(intentFile(ON)));
      await d.close();
      d = await serveDaemon({ paths, version: fixtureVersion, peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
      check("C6 a restart after an explicit disconnect resumes 0 connections and has no registration", d.counters.connectionsResumed === 0 && stateOf(await statusS(ON)) === "not-requested", { counters: d.counters, state: stateOf(await statusS(ON)) });
      check("C6 instrument: connected again for the cells that follow", stateOf(await connectS(ON)) === "connected");
    });

    await cell("C6d stored renewal proof resumes the shipped daemon without human sign-in", async () => {
      seedUnitReceipt();
      await d.close();
      const original = findMesh(ON)!;
      const recordPath = filesUnder(daemonDir).find((p) => p.includes("service-renewal") && p.endsWith(".json"));
      assert.ok(recordPath, "connected control must have a renewal record");
      const renewalFile = join(daemonDir, recordPath);
      const initial = JSON.parse(readFileSync(renewalFile, "utf8"));
      const identityBytes = readFileSync(join(daemonDir, spaceSegment(ON), "service-identity.json"), "utf8");
      const requestBytes = readFileSync(join(daemonDir, spaceSegment(ON), "register-request.json"), "utf8");
      assert.ok(initial.material.renewalExpiresAt > Date.now() / 1000 + 3600, "control has a current service proof");
      const probeToken = (await (await fetch(`${idpUrl}/token`, { headers: { authorization: `Bearer ${SESSION}` } })).json() as { token: string }).token;
      const stop = async () => {
        if (foreground) await killAndAwaitExit(foreground, "SIGTERM");
        foreground = undefined;
      };
      const start = async () => {
        foreground = spawn(process.execPath, [join(repo, "bin/dist/cotal.js"), "daemon", "serve"], {
          cwd: root, env: { ...process.env, COTAL_SKIP_CONNECTOR_SEED: "1", ...smokeTelemetryOff, NO_COLOR: "1" }, stdio: "ignore",
        });
        for (let i = 0; i < 100; i++) {
          try { await ask(paths.socket, { op: "status" }, 1000); return; } catch { await sleep(100); }
        }
        throw new Error("renewal-resume daemon did not publish its endpoint");
      };
      try {
        for (const mode of ["expired at provider", "removed locally"]) {
          idpRevoked = true;
          if (mode === "removed locally") deleteIdpSession(home, idpUrl);
          const before = hits.length;
          await start();
          const resumed = await waitState(ON, (s) => s === "connected" || s === "not-signed-in" || s === "local-state-error", 15_000);
          check(`C6d ${mode}: automatic resume connects without sign-in`, resumed === "connected", resumed);
          const connected = await cli(["service-connect", "--space", ON]);
          check(`C6d ${mode}: explicit service-connect succeeds`, connected.status === 0 && connected.doc?.result?.state === "connected");
          const posts = hits.slice(before).filter((h) => h.space === ON && h.method === "POST");
          check(`C6d ${mode}: only service renewal and ready are posted`, posts.some((h) => h.operation === "renew") && posts.every((h) => h.operation === "renew" || h.operation === "ready"), posts);
          check(`C6d ${mode}: an independently authorized caller reaches machine-status`, (await probeMachine(undefined, probeToken)).reply.ok);
          const current = JSON.parse(readFileSync(renewalFile, "utf8"));
          check(`C6d ${mode}: original request ids and assignment remain`, current.activateRequestId === initial.activateRequestId && current.renewRequestId === initial.renewRequestId
            && readFileSync(join(daemonDir, spaceSegment(ON), "service-identity.json"), "utf8") === identityBytes
            && readFileSync(join(daemonDir, spaceSegment(ON), "register-request.json"), "utf8") === requestBytes);
          await stop();
        }
        // The same proof must never silently repin a replacement account.
        changedAccount.set(ON, (await createSpaceAccountAuth(broker, "renewal-replacement")).account.pub);
        const beforeMismatch = hits.length;
        await start();
        check("C6d account mismatch refuses without a POST", await waitState(ON, (s) => s === "account-mismatch", 10_000) === "account-mismatch"
          && !hits.slice(beforeMismatch).some((h) => h.method === "POST"));
        await stop();
        changedAccount.delete(ON);
        // Expiry is a real local deadline check, not new service authority. Missing human login
        // must report sign-in required, leave the material untouched, and send no register/activate.
        const current = JSON.parse(readFileSync(renewalFile, "utf8"));
        const expired = JSON.stringify({ ...current, material: { ...current.material, renewalExpiresAt: Math.floor(Date.now() / 1000) - 1 } });
        writeFileSync(renewalFile, expired, { mode: 0o600 });
        const beforeExpired = hits.length;
        await start();
        check("C6d expired proof without login reports not-signed-in", await waitState(ON, (s) => s === "not-signed-in", 10_000) === "not-signed-in");
        const refused = await cli(["service-connect", "--space", ON]);
        check("C6d expired proof explicit connect needs sign-in", refused.status === 2 && refused.doc?.error?.code === "AUTH_REQUIRED");
        check("C6d expired proof changes no records or remote authority", readFileSync(renewalFile, "utf8") === expired
          && !hits.slice(beforeExpired).some((h) => h.method === "POST"));
        await stop();
        writeFileSync(renewalFile, JSON.stringify(current), { mode: 0o600 });
      } finally {
        await stop();
        changedAccount.delete(ON);
        recordMesh(original);
        idpRevoked = false;
        saveIdpSession(home, idpUrl, { token: SESSION, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "machine-owner" });
        d = await serveDaemon({ paths, version: fixtureVersion, peerUid, sessionDir: home });
      }
    });

    await cell("C6b shipped startup retries unavailable intent and cancels pending retries", async () => {
      seedUnitReceipt();
      await d.close();
      const original = findMesh(ON)!;
      const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"),
        XDG_CACHE_HOME: join(root, "cache"), XDG_RUNTIME_DIR: rtDir, TMPDIR: scratchParent, COTAL_HOME: home,
        COTAL_SKIP_CONNECTOR_SEED: "1", ...smokeTelemetryOff, NO_COLOR: "1" };
      const entry = join(repo, "bin/dist/cotal.js");
      let child: ChildProcess | undefined;
      const stop = async (signal: NodeJS.Signals) => {
        if (child) await killAndAwaitExit(child, signal);
        child = undefined;
      };
      const start = async () => {
        child = spawn(process.execPath, [entry, "daemon", "serve"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
        child.stdout!.resume(); child.stderr!.resume();
        for (let i = 0; i < 100; i++) {
          try { await ask(paths.socket, { op: "status" }, 1000); return; } catch { await sleep(100); }
        }
        throw new Error("C6b shipped daemon did not publish its local endpoint");
      };
      const cli = async (mode: string) => {
        if (mode === "service-connect") await reenrollFixture(ON);
        const proc = spawn(process.execPath, [entry, "daemon", mode, "--space", ON, "--json"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
        let out = "", err = "";
        proc.stdout.on("data", (b) => { out += String(b); }); proc.stderr.on("data", (b) => { err += String(b); });
        const timer = setTimeout(() => proc.kill("SIGKILL"), 40_000);
        const code = await new Promise<number | null>((resolve) => proc.once("exit", resolve)); clearTimeout(timer);
        frames.push(out, err);
        return { code, doc: JSON.parse(out) as Record<string, any> };
      };
      try {
        // Pause a real retry request so a status sample cannot miss its in-flight state.
        relayDown.add(ON);
        await start();
        check("C6b slow retry instrument: startup is unavailable", (await waitState(ON, (s) => s === "unavailable", 15_000)) === "unavailable");
        let entered!: () => void, release!: () => void;
        const requested = new Promise<void>((resolve) => { entered = resolve; });
        const held = new Promise<void>((resolve) => { release = resolve; });
        authorityGates.set(ON, async () => { entered(); await held; });
        relayDown.delete(ON);
        try {
          await Promise.race([requested, sleep(15_000).then(() => { throw new Error("C6b retry did not reach authority gate"); })]);
          const status = await cli("service-status");
          check("C6b in-flight background retry preserves dependency refusal", status.code === 2 && status.doc.error?.code === "DEPENDENCY_UNAVAILABLE" && status.doc.error?.cause?.code === "UNAVAILABLE", status);
        } finally { authorityGates.delete(ON); release(); }
        check("C6b released retry connects and serves", (await waitState(ON, (s) => s === "connected", 15_000)) === "connected" && (await probeMachine()).reply.ok);
        await stop("SIGKILL");

        // Let the authority accept ready, but drop the broker before delivering that answer.
        recordMesh({ ...original, server: brokerPathUrl });
        let readyEntered!: () => void, releaseReady!: () => void;
        const readyRequested = new Promise<void>((resolve) => { readyEntered = resolve; });
        const readyHeld = new Promise<void>((resolve) => { releaseReady = resolve; });
        readyGates.set(ON, async () => { readyEntered(); await readyHeld; });
        try {
          await start();
          await Promise.race([readyRequested, sleep(15_000).then(() => { throw new Error("C6b startup did not reach ready gate"); })]);
          cutBrokerPath();
          await sleep(500);
          readyGates.delete(ON); releaseReady();
          const state = await waitState(ON, (s) => s === "unavailable", 15_000);
          check("C6b broker lost during ready leaves retryable unavailable state", state === "unavailable", state);
          brokerPathUp = true;
          check("C6b broker lost during ready recovers and serves without service-connect", (await waitState(ON, (s) => s === "connected", 15_000)) === "connected" && (await probeMachine()).reply.ok);
        } finally { readyGates.delete(ON); releaseReady(); brokerPathUp = true; }
        await stop("SIGKILL");
        recordMesh(original);

        for (const dependency of ["authority", "broker"]) {
          const droppedBeforeStart = droppedAt.get(ON)?.length ?? 0;
          if (dependency === "authority") relayDown.add(ON);
          else { recordMesh({ ...original, server: brokerPathUrl }); cutBrokerPath(); }
          await start();
          check(`C6b ${dependency} startup reports unavailable without blocking local status`, (await waitState(ON, (s) => s === "unavailable", 15_000)) === "unavailable");
          const outage = await cli("service-status");
          check(`C6b ${dependency} CLI reports dependency refusal`, outage.code === 2 && outage.doc.error?.code === "DEPENDENCY_UNAVAILABLE", outage);
          if (dependency === "authority") {
            const deadline = Date.now() + 5000;
            while ((droppedAt.get(ON)?.length ?? 0) < droppedBeforeStart + 2 && Date.now() < deadline) await sleep(25);
            check("C6b an unavailable startup makes another authority attempt", (droppedAt.get(ON)?.length ?? 0) >= droppedBeforeStart + 2);
            relayDown.delete(ON);
            const response = await fetch(`${original.userAuth!.endpoints!.url}/service-endpoint-authority`);
            check("C6b authority recovery is independently reachable", response.status === 200);
            await response.arrayBuffer();
          } else brokerPathUp = true;
          const recovered = await waitState(ON, (s) => s === "connected", 15_000);
          const status = await cli("service-status");
          check(`C6b ${dependency} recovery connects without service-connect`, recovered === "connected" && status.code === 0 && status.doc.result?.state === "connected", status);
          check(`C6b ${dependency} recovery serves an authorized caller`, (await probeMachine()).reply.ok);
          await stop("SIGKILL");
        }
        // Recover just after a third failed authority attempt, where immediate exponential
        // backoff otherwise leaves four seconds before the next attempt.
        recordMesh(original);
        relayDown.add(ON);
        const droppedBefore = droppedAt.get(ON)?.length ?? 0;
        await start();
        const retryDeadline = Date.now() + 15_000;
        while ((droppedAt.get(ON)?.length ?? 0) < droppedBefore + 3 && Date.now() < retryDeadline) await sleep(25);
        check("C6b recovery-latency instrument: three startup attempts failed", (droppedAt.get(ON)?.length ?? 0) >= droppedBefore + 3);
        relayDown.delete(ON);
        const recoveredAt = Date.now();
        const promptly = await waitState(ON, (s) => s === "connected", 3000);
        check("C6b early outage recovers within three seconds of authority restoration", promptly === "connected", { state: promptly, elapsedMs: Date.now() - recoveredAt });
        check("C6b recovery latency positive control eventually connects and serves", (await waitState(ON, (s) => s === "connected", 15_000)) === "connected" && (await probeMachine()).reply.ok);
        await stop("SIGKILL");
        relayDown.add(ON);
        const timesBefore = droppedAt.get(ON)?.length ?? 0;
        await start();
        const scheduleDeadline = Date.now() + 100_000;
        while ((droppedAt.get(ON)?.length ?? 0) < timesBefore + 16 && Date.now() < scheduleDeadline) await sleep(100);
        const times = (droppedAt.get(ON) ?? []).slice(timesBefore);
        const gaps = times.slice(1).map((time, i) => time - times[i]!);
        console.log(`  C6b startup retry gaps ms: ${gaps.join(",")}`);
        check("C6b first ten retries stay near one second", gaps.length >= 15 && gaps.slice(0, 10).every((gap) => gap >= 950 && gap < 2000), gaps);
        check("C6b long outage backs off to the thirty-second cap", [2000, 4000, 8000, 16000, 30000].every((delay, i) => gaps[i + 10] !== undefined && gaps[i + 10]! >= delay - 50 && gaps[i + 10]! < delay + 2000), gaps);
        const longOutage = await cli("service-status");
        check("C6b capped outage keeps dependency status", longOutage.code === 2 && longOutage.doc.error?.code === "DEPENDENCY_UNAVAILABLE", longOutage);
        await stop("SIGKILL");
        relayDown.delete(ON);
        recordMesh(original);
        for (const action of ["disconnect", "shutdown"]) {
          relayDown.add(ON);
          await start();
          check(`C6b ${action} instrument: resume is unavailable`, (await waitState(ON, (s) => s === "unavailable", 15_000)) === "unavailable");
          if (action === "disconnect") {
            const disconnected = await cli("service-disconnect");
            check("C6b disconnect cancels remembered intent during outage", disconnected.code === 0 && !existsSync(intentFile(ON)), disconnected);
          } else await stop("SIGTERM");
          const before = droppedAt.get(ON)?.length ?? 0;
          await sleep(2500);
          check(`C6b ${action} leaves no pending retry`, (droppedAt.get(ON)?.length ?? 0) === before);
          relayDown.delete(ON);
          if (action === "disconnect") {
            await stop("SIGTERM");
            await start();
            const status = await cli("service-status");
            check("C6b disconnected intent has no registration after restart", status.code === 2 && stateOf(await statusS(ON)) === "not-requested");
            check("C6b explicit connect restores intent for shutdown control", (await cli("service-connect")).code === 0 && existsSync(intentFile(ON)));
            await stop("SIGKILL");
          } else check("C6b shutdown closes its socket but retains intent", !existsSync(paths.socket) && existsSync(intentFile(ON)));
        }
      } finally {
        authorityGates.delete(ON); readyGates.delete(ON);
        relayDown.delete(ON); brokerPathUp = true; recordMesh(original);
        await stop("SIGTERM");
        d = await serveDaemon({ paths, version: fixtureVersion, peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
      }
    });

    await cell("C6c shipped disconnect and SIGTERM cancel held startup requests", async () => {
      seedUnitReceipt();
      await d.close();
      const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"),
        XDG_CACHE_HOME: join(root, "cache"), XDG_RUNTIME_DIR: rtDir, TMPDIR: scratchParent, COTAL_HOME: home,
        COTAL_SKIP_CONNECTOR_SEED: "1", ...smokeTelemetryOff, NO_COLOR: "1" };
      const entry = join(repo, "bin/dist/cotal.js");
      let child: ChildProcess | undefined;
      const stop = async () => { if (child) await killAndAwaitExit(child, "SIGTERM"); child = undefined; };
      const start = async () => {
        child = spawn(process.execPath, [entry, "daemon", "serve"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
        child.stdout!.resume(); child.stderr!.resume();
        for (let i = 0; i < 100; i++) {
          try { await ask(paths.socket, { op: "status" }, 1000); return; } catch { await sleep(100); }
        }
        throw new Error("C6c shipped daemon did not publish its endpoint");
      };
      const cli = async (mode: string) => {
        if (mode === "service-connect") await reenrollFixture(ON);
        const proc = spawn(process.execPath, [entry, "daemon", mode, "--space", ON, "--json"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
        let out = "", err = "";
        proc.stdout!.on("data", (b) => { out += String(b); }); proc.stderr!.on("data", (b) => { err += String(b); });
        const timer = setTimeout(() => proc.kill("SIGKILL"), 10_000);
        try {
          const code = await new Promise<number | null>((resolve) => proc.once("exit", resolve));
          frames.push(out, err);
          return { code, doc: JSON.parse(out) as Record<string, any> };
        } finally { clearTimeout(timer); }
      };
      const within = async <T>(work: Promise<T>, ms: number): Promise<T | undefined> => {
        let timer!: ReturnType<typeof setTimeout>;
        try { return await Promise.race([work, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]); }
        finally { clearTimeout(timer); }
      };
      // The CLI starts a fresh process. Its startup is not the cancellation contract. Keep the
      // upstream request held until settlement, with a bound below its 30-second HTTP timeout
      // and the fixture CLI's 10-second kill timer, rather than measuring a 2.5-second startup race.
      const cancellationDeadlineMs = 8000;
      try {
        await start();
        check("C6c healthy control connects and records intent", (await cli("service-connect")).code === 0 && existsSync(intentFile(ON)));
        await stop();
        // Current service proofs skip human sign-in and registration. Missing or locally expired
        // material takes the signed-in path instead. Hold only requests each path actually makes.
        const recoveryPaths = [
          { material: "current", phases: ["info", "renew", "ready"] },
          { material: "missing", phases: ["token", "info", "register", "activate", "ready"] },
          { material: "expired", phases: ["token", "info", "register", "activate", "ready"] },
        ];
        for (const recovery of recoveryPaths) for (const phase of recovery.phases) {
          for (const action of ["disconnect", "SIGTERM"]) {
            const label = `${recovery.material} ${phase}`;
            const renewalFiles = filesUnder(daemonDir).filter((p) => p.includes("service-renewal") && p.endsWith(".json"));
            assert.equal(renewalFiles.length, 1, "startup cancellation needs one connected renewal record");
            const renewalFile = join(daemonDir, renewalFiles[0]!);
            const record = JSON.parse(readFileSync(renewalFile, "utf8"));
            assert.ok(record.material?.renewalExpiresAt > Date.now() / 1000, "control has a current renewal proof");
            const ids = [record.activateRequestId, record.renewRequestId];
            if (recovery.material !== "current") writeFileSync(renewalFile, JSON.stringify({ ...record,
              material: recovery.material === "missing" ? null : { ...record.material, renewalExpiresAt: Math.floor(Date.now() / 1000) - 1 },
            }), { mode: 0o600 });
            const before = hits.length, tokensBefore = jwtsIssued.length;
            let entered!: () => void, release!: () => void, aborted!: () => void;
            const requested = new Promise<void>((resolve) => { entered = resolve; });
            let released = false;
            const held = new Promise<void>((resolve) => { release = () => { released = true; resolve(); }; });
            const cancelled = new Promise<boolean>((resolve) => { aborted = () => resolve(true); });
            const gate = async (res: ServerResponse) => { res.once("close", aborted); entered(); await held; };
            if (phase === "token") tokenGate = gate;
            else connectGates.set(ON, async (operation, res) => { if (operation === phase) await gate(res); });
            try {
              await start();
              if (await within(requested.then(() => true), 15_000) !== true) throw new Error(`C6c ${recovery.material} startup did not reach ${phase}`);
              const status = await cli("service-status");
              check(`C6c ${label} ${action} instrument: startup is connecting`, status.code === 2 && status.doc.error?.cause?.code === "CONNECTING", status);
              if (recovery.material === "current") check(`C6c ${label} startup uses no human proof or register request`, jwtsIssued.length === tokensBefore
                && hits.slice(before).every((hit) => hit.space === ON && (hit.method === "GET" || hit.operation === "renew" || hit.operation === "ready")));
              const started = Date.now();
              if (action === "disconnect") {
                const pending = cli("service-disconnect");
                const reply = await within(pending, cancellationDeadlineMs);
                check(`C6c ${label} disconnect returns before release and forgets intent`, !released && reply?.code === 0 && reply.doc.result?.state === "disconnected" && !existsSync(intentFile(ON)), reply);
                // Release only after observing the bound, even on failure, then settle the child.
                if (!reply) release();
                await pending;
              } else {
                const exited = new Promise<number | null>((resolve) => child!.once("exit", resolve));
                child!.kill("SIGTERM");
                const code = await within(exited, cancellationDeadlineMs);
                check(`C6c ${label} SIGTERM exits cleanly before release and retains intent`, !released && code === 0 && !existsSync(paths.socket) && existsSync(intentFile(ON)), { code });
                if (code === undefined) release();
                await exited;
                child = undefined;
              }
              console.log(`  C6c ${label} ${action} elapsed ms: ${Date.now() - started}`);
              check(`C6c ${label} ${action} closes the held HTTP request`, await within(cancelled, 1000) === true);
            } finally { tokenGate = undefined; connectGates.delete(ON); release(); await stop(); }
            await start();
            if (action === "disconnect") {
              const status = await cli("service-status");
              check(`C6c ${label} explicit disconnect has no registration after restart`, status.code === 2 && status.doc.error?.cause?.code === "NOT_REQUESTED", status);
              check(`C6c ${label} explicit reconnect restores intent`, (await cli("service-connect")).code === 0 && existsSync(intentFile(ON)));
            } else {
              check(`C6c ${label} healthy restart resumes and serves`, (await waitState(ON, (state) => state === "connected", 15_000)) === "connected" && (await probeMachine()).reply.ok);
              const after = JSON.parse(readFileSync(renewalFile, "utf8"));
              check(`C6c ${label} healthy restart reuses activate and renew ids`, after.activateRequestId === ids[0] && after.renewRequestId === ids[1]);
            }
            await stop();
          }
        }
        // Explicit registration shares the same queue as connect, including when a live
        // connection already exists. Own its cancellation before its first network request.
        for (const phase of ["token", "info", "register"]) {
          for (const action of ["disconnect", "SIGTERM"]) {
            await start();
            check(`C6c register ${phase} ${action} prepare: disconnect`, (await cli("service-disconnect")).code === 0);
            await stop();
            await start();
            // Hold metadata/POST over an already connected endpoint to check that registration
            // does not replace that endpoint's cancellation ownership or connection state.
            if (phase !== "token") check(`C6c register ${phase} ${action} prepare: connect`, (await cli("service-connect")).code === 0);
            let entered!: () => void, release!: () => void, aborted!: () => void;
            const requested = new Promise<boolean>((resolve) => { entered = () => resolve(true); });
            let released = false;
            const held = new Promise<void>((resolve) => { release = () => { released = true; resolve(); }; });
            const cancelled = new Promise<boolean>((resolve) => { aborted = () => resolve(true); });
            const gate = async (res: ServerResponse) => { res.once("close", aborted); entered(); await held; };
            if (phase === "token") tokenGate = gate;
            else connectGates.set(ON, async (operation, res) => { if (operation === phase) await gate(res); });
            const pending = cli("register").then((reply) => reply, () => undefined);
            try {
              if (await within(requested, 15_000) !== true) throw new Error(`C6c explicit register did not reach ${phase}`);
              if (phase !== "token") check(`C6c register ${phase} preserves connected status while pending`, (await cli("service-status")).doc.result?.state === "connected");
              const started = Date.now();
              if (action === "disconnect") {
                const disconnect = cli("service-disconnect");
                const reply = await within(disconnect, cancellationDeadlineMs);
                check(`C6c register ${phase} disconnect settles before release`, !released && reply?.code === 0 && reply.doc.result?.state === "disconnected" && !existsSync(intentFile(ON)), reply);
                if (!reply) release();
                await disconnect;
              } else {
                const exited = new Promise<number | null>((resolve) => child!.once("exit", resolve));
                child!.kill("SIGTERM");
                const code = await within(exited, cancellationDeadlineMs);
                check(`C6c register ${phase} SIGTERM exits before release`, !released && code === 0 && !existsSync(paths.socket), { code });
                if (code === undefined) release();
                await exited;
                child = undefined;
              }
              console.log(`  C6c explicit register ${phase} ${action} elapsed ms: ${Date.now() - started}`);
              check(`C6c register ${phase} ${action} closes the held HTTP request`, await within(cancelled, 1000) === true);
              check(`C6c register ${phase} ${action} settles the registration client`, await within(pending.then(() => true), 2500) === true);
            } finally { tokenGate = undefined; connectGates.delete(ON); release(); await pending; }
            if (action === "SIGTERM") await start();
            await reenrollFixture(ON);
            check(`C6c register ${phase} ${action} can register again`, (await cli("register")).doc.result?.outcome === "registered");
            check(`C6c register ${phase} ${action} can connect again`, (await cli("service-connect")).code === 0);
            await stop();
          }
        }
        await start();
        check("C6c intent-removal failure control connects", (await cli("service-connect")).code === 0);
        const intent = intentFile(ON), saved = `${intent}.before-removal-error`, blocked = `${intent}.blocked-directory`;
        renameSync(intent, saved);
        mkdirSync(intent, { mode: 0o700 });
        try {
          const refused = await cli("service-disconnect");
          check("C6c intent-removal failure remains visible", refused.code === 2 && refused.doc.error?.cause?.code === "LOCAL_STATE_ERROR", refused);
        } finally {
          // Preserve the failed filesystem input instead of deleting evidence.
          renameSync(intent, blocked);
          renameSync(saved, intent);
        }
        check("C6c repaired intent permits connect in the same daemon", (await cli("service-connect")).code === 0);
        check("C6c repaired intent status is connected", (await cli("service-status")).doc.result?.state === "connected");
        check("C6c repaired intent permits a later disconnect", (await cli("service-disconnect")).code === 0 && !existsSync(intent));
        check("C6c restore connected intent for following cells", (await cli("service-connect")).code === 0);
        await stop();
      } finally {
        tokenGate = undefined; connectGates.delete(ON); await stop();
        d = await serveDaemon({ paths, version: fixtureVersion, peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
      }
    });

    await cell("C12 held past two access-bearer lifetimes: the space keeps it ready and connected returns after each reconnect", async () => {
      assert.equal(await waitState(ON, state => state === "connected"), "connected", "resumed service must be connected before renewal sampling");
      const samples: string[] = [];
      const t0 = Date.now();
      while (Date.now() - t0 < 130_000) { samples.push(String(stateOf(await statusS(ON)))); await sleep(1000); }
      const connected = samples.filter((s) => s === "connected").length, other = samples.filter((s) => s !== "connected" && s !== "connecting");
      console.log(`  C12 ${samples.length} samples: ${connected} connected, ${samples.length - connected - other.length} connecting, ${other.length} other`);
      check("C12 never unavailable or ended while the space stands; only connected or connecting", other.length === 0, other.slice(0, 5));
      check("C12 connected for most of the window", connected >= samples.length * 0.8, { connected, n: samples.length });
      // A credential can expire on the last sample too. The documented reconnect must finish
      // within the same bound used for startup recovery, rather than win an arbitrary sample.
      check("C12 connected again within fifteen seconds after the sampling window", await waitState(ON, state => state === "connected", 15_000) === "connected");
      check("C12 the space still reads the instance as ready", (await instanceStatus(ON)) === "ready");
      const reply = await probeMachine();
      check("C12 the registered command still answers after credential renewals", reply.reply.ok && reply.reply.data === null && reply.responder.instanceId === identityOf(ON)!.instanceId);
    });

    await cell("C12b real socket logout disconnects the service and clears registration on the same instance", async () => {
      const session = loadIdpSession(home, idpUrl);
      if (!session) throw new Error("logout control requires a cached session");
      const wasRevoked = idpRevoked;
      const requests = signOutRequests, successes = signOutSuccesses;
      check("C12b service is connected before logout", stateOf(await connectS(ON)) === "connected");
      const instanceId = identityOf(ON)!.instanceId;
      const before = resultOf(await askLogged({ op: "status" }));
      // Obtain the independent caller's proof before revoking the machine's login.
      const response = await fetch(`${idpUrl}/token`, { headers: { authorization: `Bearer ${SESSION}` } });
      if (!response.ok) throw new Error("fixture IdP refused the independent caller proof");
      const proof = (await response.json() as { token: string }).token;
      let restoredOn = false;
      try {
        const logout = await askLogged({ op: "logout", idp: idpUrl });
        const result = resultOf(logout);
        check("C12b socket logout confirms server revocation and local removal", logout.ok === true && result.kind === "logout" && result.serverRevoked === true && result.localLoginCleared === true, logout);
        check("C12b explicit sign-out route receives and completes exactly one request", signOutRequests === requests + 1 && signOutSuccesses === successes + 1 && idpRevoked);
        check("C12b socket logout removes the cached session", loadIdpSession(home, idpUrl) === undefined);
        check("C12b socket logout result exposes no session or caller proof", !JSON.stringify(logout).includes(SESSION) && !JSON.stringify(logout).includes(proof));
        let unanswered = false;
        try { await probeMachine({ instanceId, epoch: 1 }, proof); } catch (e) { unanswered = unansweredRequest(e); }
        check("C12b socket logout disconnects the service and stops its responder", Array.isArray(result.disconnectedSpaces) && result.disconnectedSpaces.includes(ON) && unanswered && !existsSync(intentFile(ON)) && !existsSync(join(daemonDir, spaceSegment(ON), "service-store")), { disconnectedSpaces: result.disconnectedSpaces, unanswered });
        check("C12b socket logout removes the registration", stateOf(await statusS(ON)) === "not-requested" && identityOf(ON) === undefined && regRecord(ON) === undefined);
        const after = resultOf(await askLogged({ op: "status" }));
        check("C12b the same instance answers status as signed-out", after.pid === before.pid && after.startedAt === before.startedAt && after.account?.mode === "signed-out" && after.account?.idpUrl === idpUrl && after.account?.sub === undefined && Array.isArray(after.account?.accounts) && after.account.accounts.length === 0, { before: before.account, after: after.account });
      } finally {
        idpRevoked = wasRevoked;
        try { saveIdpSession(home, idpUrl, session); } catch {}
        try { rmSync(join(home, "daemon", "signed-out-account.json"), { force: true }); } catch {}
        try { restoredOn = stateOf(await connectS(ON)) === "connected"; } catch {}
        try {
          if (regRecord(DENY) === undefined) {
            const denyReg = await ask(paths.socket, { op: "register", space: DENY });
            const denyPid = denyReg.ok ? resultOf(denyReg).proposalId as string | undefined : undefined;
            if (typeof denyPid === "string") {
              const denyOwner = deriveOwnerForIdpSubject((await loadOwnerSecret(ctx[2]!.store, DENY))!, idpOrigin, "machine-owner");
              const denyProp = await denyHost({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "proposal-read", input: { proposalId: denyPid }, granter: operator } as never) as { record?: { revision: number } };
              await denyHost({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "decide", granter: { kind: "owner", owner: denyOwner },
                input: { proposalId: denyPid, expectedProposalRevision: denyProp.record?.revision ?? 0, expectedNameRevision: 0, decision: "refuse", callerCeiling: [] } } as never);
            }
          }
        } catch {}
      }
      assert.equal(restoredOn, true, "C12b restored ON connected for subsequent cells");
    });

    await cell("C7 outage: not connected while the door is gone, connected again after", async () => {
      relayDown.add(ON);
      try {
        await pauseFixtureConnection();
        const r = await connectS(ON);
        check("C7 while the door is unreachable the state is unavailable", stateOf(r) === "unavailable", r);
        const c = await cli(["service-connect", "--space", ON]);
        check("C7 the shipped CLI reports a genuine dependency outage", c.status === 2 && c.doc?.error?.code === "DEPENDENCY_UNAVAILABLE" && c.doc.error?.cause?.code === "UNAVAILABLE", c.doc?.error);
      } finally { relayDown.delete(ON); }
      const back = await connectS(ON);
      check("C7 once the door is back, connected again", stateOf(back) === "connected", back);
    });

    await cell("C18 the shipped daemon identifies locally expired credentials without claiming a network outage", async () => {
      await pauseFixtureConnection();
      await d.close();
      const renewalFile = filesUnder(daemonDir).find((p) => p.includes("service-renewal") && p.endsWith(".json"));
      if (!renewalFile) throw new Error("fixture has no renewal record");
      const target = join(daemonDir, renewalFile), original = readFileSync(target, "utf8");
      const requestIds = (raw: string) => {
        const o = JSON.parse(raw) as { activateRequestId: string; renewRequestId: string };
        return [o.activateRequestId, o.renewRequestId].join("/");
      };
      const skew = join(root, "daemon-clock-skew.mjs");
      writeFileSync(skew, "const now = Date.now.bind(Date); Date.now = () => now() + 300_000;\n");
      const native = join(root, "expiry-native");
      mkdirSync(native, { mode: 0o700 });
      for (const command of ["systemctl", "loginctl", "launchctl", "schtasks"])
        writeFileSync(join(native, command), "#!/bin/sh\nexit 89\n", { mode: 0o700 });
      const env = { PATH: `${native}:${originalPath ?? ""}`, HOME: home, XDG_CONFIG_HOME: join(root, "config"), XDG_RUNTIME_DIR: rtDir,
        COTAL_HOME: home, TMPDIR: scratchParent, COTAL_SKIP_CONNECTOR_SEED: "1", ...smokeTelemetryOff, NO_COLOR: "1" };
      const startSkewed = () => spawn(process.execPath, ["--import", pathToFileURL(skew).href, join(repo, "bin/dist/cotal.js"), "daemon", "serve"], {
        cwd: root, env, stdio: ["ignore", "pipe", "pipe"],
      });
      let child = startSkewed();
      let output = "";
      const capture = () => {
        child.stdout!.on("data", (b) => { output += String(b); });
        child.stderr!.on("data", (b) => { output += String(b); });
        return new Promise<void>((resolve) => child.once("exit", () => resolve()));
      };
      let exited = capture();
      try {
        for (let i = 0; i < 100 && !existsSync(paths.socket) && child.exitCode === null; i++) await sleep(100);
        seedUnitReceipt();
        for (const op of ["connect-check", "register", "service-connect", "service-status", "setup"] as const) {
          const earlyBefore = hits.length;
          const early = await cli([op, ...(op === "setup" ? ["--no-manager", "--wait", "0"] : []), "--space", ON]);
          check(`C18 ${op === "service-connect" || op === "service-status" ? "service credential" : "IdP proof"} expiry ${op} names clocks and fails closed`, early.status === 2
            && early.doc?.error?.code === "LIFECYCLE_BLOCKED" && early.doc.error?.cause?.code === "CREDENTIAL_EXPIRED"
            && /expired according to this machine's clock/.test(early.doc.error.message) && /check.*clocks/.test(early.doc.error.message), early);
          const during = hits.slice(earlyBefore);
          if (op === "service-connect") {
            // A current service proof must be tried before human sign-in. The five-minute
            // skew rejects its freshly minted access bearer, not the unrelated IdP proof.
            check("C18 proof-first connect only reads the pinned account and renews", during.length === 2
              && during[0]?.space === ON && during[0].method === "GET" && during[0].path === "/service-endpoint-authority" && during[0].status === 200
              && during[1]?.space === ON && during[1].method === "POST" && during[1].operation === "renew"
              && during[1].status === 200 && during[1].state === "credential", during);
          } else {
            check(`C18 early IdP expiry ${op} contacts no space authority`, during.length === 0, during);
          }
        }
        check("C18 rejected proof-first credential preserves renewal material", readFileSync(target, "utf8") === original);
        check("C18 rejected proof-first credential records no connect intent", !existsSync(intentFile(ON)));
        let unanswered = false;
        try { await probeMachine(); } catch (e) { unanswered = unansweredRequest(e); }
        check("C18 rejected proof-first credential leaves no serving responder", unanswered);
        await killAndAwaitExit(child, "SIGTERM");
        await exited;
        // Isolate the original service-credential expiry path with a proof valid beyond the skew.
        idpJwtTtl = 600;
        child = startSkewed();
        exited = capture();
        for (let i = 0; i < 100 && !existsSync(paths.socket) && child.exitCode === null; i++) await sleep(100);
        const before = hits.length;
        const text = await cli(["service-connect", "--space", ON], "--plain");
        check("C18 plain connect rejects the credential and names local expiry and clock checks", text.status === 2
          && /LIFECYCLE_BLOCKED/.test(text.err) && /CREDENTIAL_EXPIRED/.test(text.err)
          && /expired according to this machine's clock/.test(text.err) && /check.*clocks/.test(text.err)
          && !/could not be reached/.test(text.err), { status: text.status, err: text.err });
        for (const op of ["service-connect", "service-status"]) {
          const c = await cli([op, "--space", ON]);
          check(`C18 JSON ${op} retains the credential expiry diagnosis`, c.status === 2 && c.doc?.outcome === "refused"
            && c.doc.error?.code === "LIFECYCLE_BLOCKED" && c.doc.error?.cause?.code === "CREDENTIAL_EXPIRED", c.doc?.error);
        }
        check("C18 offline status names credential-expired", stateOf(await statusS(ON)) === "credential-expired");
        check("C18 the reachable authority issued credentials for both connect attempts", hits.slice(before).filter((h) => h.space === ON
          && h.path === "/service-endpoint-authority" && h.status === 200 && h.state === "credential").length === 2);
        check("C18 expired material is not saved and no connect intent is recorded", readFileSync(target, "utf8") === original && !existsSync(intentFile(ON)));
        seedUnitReceipt();
        let setupFailure: Record<string, any> | undefined;
        const started = Date.now();
        try {
          await runSetup({ paths, daemonHome: undefined, noManager: true, space: ON, peerUid, peerPid, waitSeconds: 60,
            report: () => {}, onPrompt: () => { throw new Error("setup asked for an unnecessary sign-in"); } });
        } catch (e) { setupFailure = e as Record<string, any>; }
        check("C18 setup stops on credential expiry without the approval wait", setupFailure?.outcome === "refused"
          && setupFailure.code === "LIFECYCLE_BLOCKED" && setupFailure.native?.code === "CREDENTIAL_EXPIRED"
          && Date.now() - started < 5000, setupFailure && { outcome: setupFailure.outcome, code: setupFailure.code, native: setupFailure.native });
        check("C18 diagnostics do not expose credential material", ![SESSION, ...jwtsIssued].some((t) => output.includes(t))
          && !/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./.test(output + frames.join("\n")));
      } finally {
        idpJwtTtl = 120;
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        await exited;
        d = await serveDaemon({ paths, version: fixtureVersion, peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
      }
      const recovered = await cli(["service-connect", "--space", ON]);
      check("C18 synchronized clocks reconnect with the same request ids", recovered.status === 0 && recovered.doc?.result?.state === "connected"
        && requestIds(readFileSync(target, "utf8")) === requestIds(original));
      check("C18 the authority independently reads the recovered instance as ready", await instanceStatus(ON) === "ready");
    });

    await cell("C17 `cotal daemon setup` reaches connected in one call", async () => {
      seedUnitReceipt();
      // Start from not connected, so reaching connected is this call's own work.
      await pauseFixtureConnection();
      check("C17 instrument: not connected, and no resume record, before setup runs", stateOf(await statusS(ON)) === "disconnected" && !existsSync(intentFile(ON)));
      const lines: string[] = [];
      const r = await runSetup({ paths, daemonHome: undefined, noManager: true, space: ON, peerUid, peerPid, waitSeconds: 60,
        report: (l) => lines.push(l), onPrompt: () => { throw new Error("setup asked for a sign-in it did not need"); } });
      check("C17 it reaches connected", r.state === "connected", r);
      check("C17 it ran four steps, in order", r.steps.map((x) => x.step).join(",") === "install,sign-in,register,connect", r.steps);
      check("C17 it skipped the install, because a unit was already recorded", r.steps[0]!.outcome === "already-installed", r.steps[0]);
      check("C17 it skipped the sign-in, because this machine is signed in", r.steps[1]!.outcome === "already-signed-in", r.steps[1]);
      check("C17 it reported the registration the space holds", ["registered", "pending", "approval-required"].includes(r.steps[2]!.outcome), r.steps[2]);
      check("C17 it names the unit and the instance", r.unit === "cotal-daemon.service" && r.instanceId === identityOf(ON)?.instanceId, { unit: r.unit, instanceId: r.instanceId });
      check("C17 it reports the final connected state once", lines.filter((l) => l.startsWith("connect: connected;")).length === 1, lines);
      for (const format of ["--plain", "--json"] as const) {
        await pauseFixtureConnection();
        const connected = await cli(["setup", "--no-manager", `--space=${ON}`, "--wait", "30"], format);
        check(`C17 ${format} first-poll connection succeeds`, connected.status === 0 && (format !== "--json" || connected.doc?.result?.state === "connected"), connected);
        check(`C17 ${format} reports every reached stage on stderr`, ["service", "sign-in", "register", "connect"].every((stage) => connected.err.split("\n").some((line) => line.startsWith(`${stage}: `))), connected.err);
        check(`C17 ${format} reports connected once without waiting`, connected.err.split("\n").filter((line) => line.startsWith("connect: connected;")).length === 1 && !connected.err.includes("connect: waiting"), connected.err);
      }
      const status = await cli(["service-status", `--space=${ON}`]);
      check("C17 independent CLI status agrees with connected setup", status.status === 0 && status.doc?.result?.state === "connected", status);
      check("C17 the connection it made is recorded for resume", existsSync(intentFile(ON)));
      check("C17 the space reads this instance ready", stateOf(await statusS(ON)) === "connected");
      check("C17 nothing secret reached its progress lines", !lines.some((l) => [SESSION, ...jwtsIssued].some((t) => l.includes(t))) && !lines.some((l) => /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./.test(l)));
      const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state"), XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"), XDG_RUNTIME_DIR: rtDir, TMPDIR: scratchParent, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", ...smokeTelemetryOff, NO_COLOR: "1" };
      const followupCli = async (args: string[]) => {
        const child = spawn(process.execPath, [join(repo, "bin/dist/cotal.js"), ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
        let out = "", err = "";
        child.stdout.on("data", (b) => { out += String(b); });
        child.stderr.on("data", (b) => { err += String(b); });
        const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
        try { return { code: await new Promise<number | null>((resolve) => child.once("exit", resolve)), out, err }; }
        finally { clearTimeout(timer); }
      };
      const setup = await followupCli(["daemon", "setup", "--no-manager", `--space=${ON}`, "--wait", "0", "--plain"]);
      const spaceOption = ON.startsWith("-") ? `--space=${ON}` : `--space ${ON}`;
      check("C17 shipped setup retains its space in both follow-up options, attaching leading-hyphen values", setup.code === 0 && setup.out.includes(`cotal daemon service-status ${spaceOption}`) && setup.out.includes(`cotal daemon service-disconnect ${spaceOption}`), setup);
      const suggested = [...setup.out.matchAll(/`(cotal daemon service-(?:status|disconnect) [^`]+)`/g)].map((match) => match[1]!);
      check("C17 setup offers two copyable follow-up commands", suggested.length === 2, suggested);
      for (const command of suggested) {
        const result = await followupCli(command.split(" ").slice(1));
        check(`C17 suggested ${command.includes("service-status") ? "status" : "disconnect"} command succeeds verbatim`, result.code === 0 && new RegExp(`Machine service:\\s+${command.includes("service-status") ? "connected" : "disconnected"}(?:\\n|$)`).test(result.out), result);
      }
      check("C17 restore connection after the suggested disconnect", stateOf(await connectS(ON)) === "connected");
    });

    await cell("BASELINE shipped setup connects but provides no Manager to call", async () => {
      const child = spawn(process.execPath, [join(repo, "bin", "dist", "cotal.js"), "daemon", "setup", "--no-manager", "--space", ON, "--wait", "0", "--json"], {
        cwd: root,
        env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"), XDG_RUNTIME_DIR: rtDir, TMPDIR: scratchParent, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", ...smokeTelemetryOff, NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "", err = "";
      child.stdout.on("data", (b) => { out += String(b); }); child.stderr.on("data", (b) => { err += String(b); });
      const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
      const doc = JSON.parse(out) as { result?: { state?: string } };
      check("BASELINE shipped setup exits 0 connected", code === 0 && doc.result?.state === "connected", { code, out, err });
      const idpToken = (await (await fetch(`${idpUrl}/token`, { headers: { authorization: `Bearer ${SESSION}` } })).json() as { token: string }).token;
      const catalogResponse = await fetch(`${svc[0]!.publicUrl!.replace(/\/$/, "")}/manager-instances`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken }) });
      const catalog = await catalogResponse.json() as { complete?: boolean; instances?: unknown[] };
      check("BASELINE owner's complete Manager catalog is empty", catalogResponse.ok && catalog.complete === true && catalog.instances?.length === 0, catalog);
      const callerResponse = await fetch(`${svc[0]!.publicUrl!.replace(/\/$/, "")}/exchange`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken, actor: "cli", view: "manager-caller" }) });
      const refusal = await callerResponse.json() as { error?: string; code?: string };
      check("BASELINE manager-caller has no Manager to call", !callerResponse.ok, { status: callerResponse.status, ...refusal });
      console.log(`  BASELINE connected setup exit=${code}, complete catalog instances=${catalog.instances?.length}, manager-caller HTTP=${callerResponse.status}`);
    });

    await cell("C17b setup stops at the space's own refusal and connects nothing", async () => {
      // A refused proposal is not a wait: nothing is pending, so this is a refusal at the register
      // step and the connect step never runs.
      const lines: string[] = [];
      let failure: Record<string, any> | undefined;
      try {
        await runSetup({ paths, daemonHome: undefined, noManager: true, space: DENY, peerUid, peerPid, waitSeconds: 60,
          report: (l) => lines.push(l), onPrompt: () => { throw new Error("setup asked for a sign-in it did not need"); } });
      } catch (e) { failure = e as Record<string, any>; }
      check("C17b it refuses rather than claiming a connection", failure?.outcome === "refused" && failure?.code === "PERMISSION_DENIED", failure && { outcome: failure.outcome, code: failure.code });
      check("C17b it carries the space's own reason as the native code", (failure?.detail?.native?.code ?? failure?.native?.code) === "PROPOSAL_REFUSED", { native: failure?.detail?.native ?? failure?.native });
      check("C17b it stopped before the connect step, so it printed no connect line", !lines.some((l) => l.startsWith("connect: ")), lines);
      check("C17b it recorded no resume intent for a space it never connected", !existsSync(intentFile(DENY)));
      const refused = await cli(["setup", "--no-manager", `--space=${DENY}`, "--wait", "30"]);
      check("C17b shipped setup refuses before connect and retains JSON failure", refused.status === 2 && refused.doc?.error?.code === "PERMISSION_DENIED"
        && refused.doc?.error?.cause?.code === "PROPOSAL_REFUSED" && !/^connect: /m.test(refused.err), refused);
      check("C17b the space it did connect is untouched", stateOf(await statusS(ON)) === "connected");
    });

    await cell("C17c setup stops on local record damage without waiting for an owner", async () => {
      const file = join(home, "daemon", regFile(ON)!);
      const original = readFileSync(file);
      const marker = "PRIVATE_SETUP_RECORD_MARKER";
      for (const [phase, nativeCode] of [
        ["before-registration", "SAVED_SERVICE_REQUEST"],
        ["before-connect", "LOCAL_STATE_ERROR"],
      ] as const) {
        await pauseFixtureConnection();
        const lines: string[] = [];
        let failure: Record<string, any> | undefined;
        try {
          if (phase === "before-registration") writeFileSync(file, marker);
          const started = Date.now();
          try {
            await runSetup({ paths, daemonHome: undefined, noManager: true, space: ON, peerUid, peerPid, waitSeconds: 60,
              report: (line) => { lines.push(line); if (phase === "before-connect" && line.startsWith("register: ")) writeFileSync(file, marker); },
              onPrompt: () => { throw new Error("setup asked for an unnecessary sign-in"); } });
          } catch (e) { failure = e as Record<string, any>; }
          check(`C17c ${phase} refuses with ${nativeCode} without the approval wait`, failure?.outcome === "refused" && failure?.code === "CONFLICT" && failure?.native?.code === nativeCode && Date.now() - started < 5000, failure && { outcome: failure.outcome, code: failure.code, native: failure.native });
          if (phase === "before-registration") {
            check("C17c before-registration explains why Setup cannot make a new request",
              failure?.message === "Cotal couldn't read this computer's earlier registration request for this space, so it can't safely make a new one.");
          }
          check(`C17c ${phase} keeps the damaged record private and creates no resume intent`, readFileSync(file, "utf8") === marker && !JSON.stringify({ lines, message: failure?.message }).includes(marker) && !existsSync(intentFile(ON)));
        } finally { writeFileSync(file, original); }
        const restored = await connectS(ON);
        check(`C17c ${phase} restores the same registration and serves again`, stateOf(restored) === "connected" && readFileSync(file).equals(original) && (await probeMachine()).reply.ok);
      }
    });

    await cell("C16 an authority without issuer identity cannot start a serving daemon", async () => {
      await pauseFixtureConnection();
      withoutIssuer.add(ON);
      try {
        const r = await connectS(ON);
        check("C16 missing pinned issuer identity refuses connection", stateOf(r) === "unavailable", r);
        check("C16 status remains unavailable", stateOf(await statusS(ON)) === "unavailable");
      } finally { withoutIssuer.delete(ON); }
      const r = await connectS(ON);
      check("C16 restored authority identity permits the same registration", stateOf(r) === "connected", r);
      const reply = await probeMachine();
      check("C16 restored connection actually serves", reply.reply.ok && reply.reply.data === null);
    });

    await cell("C14 the shipped daemon diagnoses damaged ready and renewal records", async () => {
      await d.close();
      const env = { PATH: process.env.PATH ?? "", HOME: home, XDG_RUNTIME_DIR: rtDir, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", ...smokeTelemetryOff, NO_COLOR: "1" };
      const cli = async (mode: string) => {
        const child = spawn(process.execPath, [join(repo, "bin", "dist", "cotal.js"), "daemon", mode, "--space", ON, "--json"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
        let out = "", err = "";
        child.stdout.on("data", (b) => { out += String(b); }); child.stderr.on("data", (b) => { err += String(b); });
        const timer = setTimeout(() => child.kill("SIGKILL"), 40_000);
        const status = await new Promise<number | null>((r) => child.once("exit", r)); clearTimeout(timer);
        let doc: Record<string, any> = {};
        try { doc = JSON.parse(out) as Record<string, any>; } catch { /* asserted below */ }
        return { status, doc, out, err };
      };
      const marker = "PRIVATE_SERVICE_RECORD_MARKER";
      let crashed = false;
      try {
        for (const kind of ["daemon-ready", "service-renewal"]) {
          const files = filesUnder(daemonDir).filter((p) => p.includes(kind) && p.endsWith(".json"));
          check(`C14 instrument: one ${kind} record exists`, files.length === 1, files);
          if (files.length !== 1) continue;
          const target = join(daemonDir, files[0]!);
          const ids = (raw: string) => {
            const o = JSON.parse(raw) as Record<string, unknown>;
            return JSON.stringify(kind === "daemon-ready" ? [o.requestId] : [o.activateRequestId, o.renewRequestId]);
          };
          for (const damaged of [`not-json ${marker}`, JSON.stringify({ v: 1, secret: marker })]) {
            const original = readFileSync(target, "utf8"), originalIds = ids(original);
            writeFileSync(target, damaged, { mode: 0o600 });
            // Damage exists before startup, so this exercises automatic resume as well as retry.
            const child = spawn(process.execPath, [join(repo, "bin", "dist", "cotal.js"), "daemon", "serve"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
            let childErr = ""; child.stderr!.on("data", (b) => { childErr += String(b); });
            const childExit = new Promise<number | null>((r) => child.once("exit", r));
            try {
              for (let i = 0; i < 100 && !existsSync(paths.socket); i++) await sleep(100);
              const resumed = await waitState(ON, (s) => s === "unavailable" || s === "local-state-error", 30_000);
              check(`C14 ${kind} resume identifies local state`, resumed === "local-state-error", { resumed });
              for (const mode of ["service-status", "service-connect"]) {
                const c = await cli(mode);
                check(`C14 ${kind} ${mode} reports a local conflict`, c.status === 2 && c.doc.error?.code === "CONFLICT" && c.doc.error?.cause?.code === "LOCAL_STATE_ERROR", { status: c.status, error: c.doc.error });
                check(`C14 ${kind} ${mode} preserves damaged bytes and hides them`, readFileSync(target, "utf8") === damaged && !(c.out + c.err).includes(marker));
              }
              let unanswered = false;
              try { await probeMachine(); } catch (e) { unanswered = unansweredRequest(e); }
              check(`C14 ${kind} failure leaves no live responder`, unanswered);
              const exited = await Promise.race([childExit, sleep(5000).then(() => "running" as const)]);
              check(`C14 ${kind} failure leaves the shipped daemon running`, exited === "running", { exited });
              writeFileSync(target, original, { mode: 0o600 });
              const again = await cli("service-connect");
              check(`C14 restoring ${kind} reconnects with the same request ids`, again.status === 0 && again.doc.result?.state === "connected" && ids(readFileSync(target, "utf8")) === originalIds, { status: again.status, state: again.doc.result?.state });
              const probe = await probeMachine();
              check(`C14 restoring ${kind} serves an authorized caller`, probe.reply.ok && probe.reply.data === null);
              check(`C14 ${kind} never exposes tokens or damaged contents on stderr`, !childErr.includes(marker) && ![SESSION, ...jwtsIssued].some((t) => childErr.includes(t)) && !/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./.test(childErr));
            } finally {
              if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await childExit; }
              // Restore after shutdown only if a failing cell left the damaged fixture behind.
              if (readFileSync(target, "utf8") === damaged) writeFileSync(target, original, { mode: 0o600 });
              crashed = child.exitCode !== 0 && existsSync(paths.socket);
            }
          }
        }
      } finally {
        d = await serveDaemon({ paths, version: fixtureVersion, peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
        if (crashed) check("C14 the successor recovered the crashed child's socket by itself (1 recovery)", d.counters.socketsRecovered === 1, d.counters);
      }
    });

    await cell("H2 shipped setup checks local spaces and recovers rejected cached sessions", async () => {
      seedUnitReceipt();
      await d.close();
      const sessionSpace = spaces[4]!;
      const sessionHost = svc[4]!.serviceEndpointHost!;
      const sessionOwner = deriveOwnerForIdpSubject((await loadOwnerSecret(ctx[4]!.store, sessionSpace))!, idpOrigin, "machine-owner");
      const cliEntry = join(repo, "bin/dist/cotal.js");
       const env: NodeJS.ProcessEnv = { USER: "smoke", LOGNAME: "smoke", PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"), XDG_RUNTIME_DIR: rtDir, TMPDIR: scratchParent, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", ...smokeTelemetryOff, NO_COLOR: "1" };
      const cli = async (...args: string[]) => {
        const child = spawn(process.execPath, [cliEntry, "daemon", ...args, "--json"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
        let out = "", err = "";
        child.stdout.on("data", (b) => { out += String(b); }); child.stderr.on("data", (b) => { err += String(b); });
        const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
        return { code, doc: JSON.parse(out) as Record<string, any>, err };
      };
      const start = async () => {
        const child = spawn(process.execPath, [cliEntry, "daemon", "serve"], { cwd: root, env, stdio: ["ignore", "ignore", "ignore"] });
        for (let i = 0; i < 100 && !existsSync(paths.socket) && child.exitCode === null; i++) await sleep(100);
        if (!existsSync(paths.socket)) { await killAndAwaitExit(child, "SIGTERM"); throw new Error("shipped daemon did not bind its socket"); }
        return child;
      };
      let child = await start();
      let otherProviderRequests = 0;
      const otherProvider = createHttpServer((_req, res) => {
        otherProviderRequests++;
        res.writeHead(500); res.end("{}");
      });
      await new Promise<void>((resolve) => otherProvider.listen(0, "127.0.0.1", resolve));
      const otherIdp = `http://127.0.0.1:${(otherProvider.address() as AddressInfo).port}/api/auth`;
      recoverOnApproval = true;
      try {
        const localSpace = "local-static";
        const localRecord = meshFile(localSpace);
        const legacyRecord = join(dirname(localRecord), `${localSpace}.json`);
        const localState = join(home, "daemon", spaceSegment(localSpace));
        const refusal = join(localState, "manager-refusal.json");
        const localGuidance = (text: unknown) => /cotal up/.test(String(text)) && !/cotal daemon (setup|register)|cotal manager start/.test(String(text));
        recordMesh({ space: localSpace, server: "nats://127.0.0.1:1", root, mode: "auth", origin: "up", ts: new Date().toISOString() });
        try {
          const setup = await cli("setup", "--space", localSpace);
          check("H2 static setup refuses at the connection check without writing per-space state", setup.code === 2
            && setup.doc.error?.code === "UNSUPPORTED" && setup.doc.error?.cause?.code === "NOT_USER_AUTH"
            && localGuidance(setup.doc.error?.remedy) && !/turning on the space|starting the agent host/.test(setup.err)
            && !existsSync(localState), setup);
          const service = await cli("service-status", "--space", localSpace);
          check("H2 static service-status recommends the local stack rather than registration", service.code === 2
            && service.doc.error?.code === "UNSUPPORTED" && localGuidance(service.doc.error?.remedy), service.doc);
          const registration = await cli("register", "--space", localSpace);
          check("H2 static register preserves NOT_USER_AUTH and gives local guidance", registration.code === 2
            && registration.doc.error?.cause?.code === "NOT_USER_AUTH" && localGuidance(registration.doc.error?.remedy), registration.doc);

          await killAndAwaitExit(child, "SIGTERM");
          child = await start();
          const restartedAll = await cli("status");
          const restarted = await cli("status", "--space", localSpace);
          check("H2 restarting the daemon does not reveal a static setup refusal", restartedAll.code === 0
            && restartedAll.doc.result?.managers?.length === 0 && restarted.code === 2
            && restarted.doc.error?.code === "TARGET_NOT_FOUND" && restarted.doc.error?.cause?.code === "NOT_REQUESTED"
            && String(restarted.doc.error?.message).includes("The background service does not run local spaces")
            && String(restarted.doc.error?.message).includes(root)
            && restarted.doc.error?.remedy === `Run \`cotal status --space ${localSpace}\` to inspect its local stack in ${root}.`
            && !existsSync(localState), { all: restartedAll.doc, space: restarted.doc });

          // Earlier versions persisted this refusal. Disconnect still has to clear it.
          const seedRefusal = () => {
            mkdirSync(localState, { recursive: true, mode: 0o700 });
            writeFileSync(refusal, JSON.stringify({ space: localSpace, state: "refused", restarts: 0,
              reason: "hosted Managers require a registered user-auth participant space",
              next: "use `cotal manager start` from the folder that hosts the space" }), { mode: 0o600 });
          };
          renameSync(localRecord, legacyRecord);
          seedRefusal();
          const legacyStatus = await cli("service-status", "--space", localSpace);
          const disconnected = await cli("service-disconnect", "--space", localSpace);
          check("H2 legacy static registrations keep local guidance and disconnect clears the old refusal", legacyStatus.code === 2
            && legacyStatus.doc.error?.code === "UNSUPPORTED" && localGuidance(legacyStatus.doc.error?.remedy)
            && disconnected.code === 0 && localGuidance(disconnected.doc.result?.manager?.next) && !existsSync(refusal),
          { status: legacyStatus.doc, disconnect: disconnected.doc });

          seedRefusal();
          writeFileSync(localRecord, "{", { mode: 0o600 });
          const damaged = await cli("service-status", "--space", localSpace);
          const overall = await cli("status");
          const cleared = await cli("service-disconnect", "--space", localSpace);
          check("H2 a damaged registration neither breaks daemon-wide status nor blocks cleanup", damaged.code === 2
            && damaged.doc.error?.code === "DEPENDENCY_UNAVAILABLE" && overall.code === 0
            && cleared.code === 0 && !existsSync(refusal) && !/cotal daemon setup/.test(String(cleared.doc.result?.manager?.next)),
          { status: damaged.doc, disconnect: cleared.doc });
        } finally {
          rmSync(localRecord, { force: true });
          rmSync(legacyRecord, { force: true });
        }
        if (process.argv.includes("--static-setup-only")) return;
        deleteIdpSession(home, idpUrl);
        const mismatchBefore = deviceCodeRequests, postsBefore = posts(sessionSpace);
        for (const serviceOnly of [true, false]) {
          const mismatch = await cli("setup", "--space", sessionSpace, "--idp", otherIdp,
            ...(serviceOnly ? ["--no-manager", "--wait", "0"] : []));
          check(`H2 ${serviceOnly ? "service-only" : "Manager"} setup rejects a different provider before approval`,
            mismatch.code === 1 && mismatch.doc.error?.code === "USAGE_INVALID" && mismatch.doc.error?.cause?.code === "IDP_MISMATCH"
            && !mismatch.err.includes("Approval code") && !mismatch.err.includes("signed in as"), mismatch.doc);
          check("H2 mismatch remedy names the pinned provider and matching setup mode",
            String(mismatch.doc.error?.remedy).includes(idpUrl)
            && String(mismatch.doc.error?.remedy).includes("cotal daemon setup --space")
            && String(mismatch.doc.error?.remedy).includes("--no-manager") === serviceOnly, mismatch.doc.error);
        }
        const missingProvider = await cli("setup", "--no-manager", "--space", sessionSpace, "--wait", "0");
        check("H2 omitted provider still requires explicit sign-in", missingProvider.code === 2
          && missingProvider.doc.error?.code === "AUTH_REQUIRED" && missingProvider.doc.error?.cause?.code === "NOT_SIGNED_IN");
        check("H2 refused setup makes no device requests or registration posts",
          otherProviderRequests === 0 && deviceCodeRequests === mismatchBefore && posts(sessionSpace) === postsBefore);
        const login = await cli("setup", "--no-manager", "--space", sessionSpace, "--wait", "0", "--idp", `${idpUrl}/`);
        check("H2 normalized matching provider starts one device approval and reaches registration",
          login.code === 4 && login.doc.error?.cause?.code === "APPROVAL_PENDING"
          && deviceCodeRequests === mismatchBefore + 1 && otherProviderRequests === 0, login.doc);
        idpRevoked = true;
        console.log("  H2 waiting past the stock 60-second JWT cache cap");
        await sleep(61_000);
        const setupArgs = ["setup", "--no-manager", "--space", sessionSpace, "--wait", "0"];
        const before = deviceCodeRequests;
        const rejected = await cli("connect-check", "--space", sessionSpace);
        const missing = await cli(...setupArgs);
        check("H2 rejected cached session refuses connect-check and setup without --idp", rejected.code === 2 && rejected.doc.error?.code === "AUTH_REQUIRED" && missing.code === 2 && missing.doc.error?.code === "AUTH_REQUIRED" && deviceCodeRequests === before);
        const recovered = await cli(...setupArgs, "--idp", idpUrl);
        check("H2 revoked session starts one new device sign-in and reaches registration", deviceCodeRequests === before + 1 && recovered.err.includes("Approval code") && recovered.code === 4 && recovered.doc.error?.code === "OPERATION_PARTIAL" && recovered.doc.error?.cause?.code === "APPROVAL_PENDING", { code: recovered.code, error: recovered.doc.error });
        await approve(sessionHost, sessionSpace, sessionOwner);
        const validBefore = deviceCodeRequests;
        const valid = await cli(...setupArgs, "--idp", idpUrl);
        check("H2 valid session reuses sign-in and connects after approval", valid.code === 0 && valid.doc.result?.state === "connected" && deviceCodeRequests === validBefore && valid.doc.result?.steps?.some((step: { step: string; outcome: string }) => step.step === "sign-in" && step.outcome === "already-signed-in"), { code: valid.code, error: valid.doc.error });
        await cli("service-disconnect", "--space", sessionSpace);
        await killAndAwaitExit(child, "SIGTERM");
        saveIdpSession(home, idpUrl, { token: SESSION, expiresAt: 1, sub: "machine-owner" });
        idpRevoked = true;
        child = await start();
        for (const failure of ["unreachable", "unusable"] as const) {
          tokenFailure = failure;
          const requests = deviceCodeRequests, authorityPosts = posts(sessionSpace);
          const unavailable = await cli(...setupArgs, "--idp", idpUrl);
          check(`H2 ${failure} provider stops without device login or registration`, unavailable.code === 2 && unavailable.doc.error?.code === "DEPENDENCY_UNAVAILABLE" && deviceCodeRequests === requests && posts(sessionSpace) === authorityPosts && !unavailable.err.includes("already signed in"));
        }
        tokenFailure = undefined;
        const expired = await cli("connect-check", "--space", sessionSpace);
        const expiredBefore = deviceCodeRequests;
        const renewed = await cli(...setupArgs, "--idp", idpUrl);
        check("H2 expired rejected session signs in once and requests new approval after disconnect", expired.code === 2 && expired.doc.error?.code === "AUTH_REQUIRED"
          && renewed.code === 4 && renewed.doc.error?.cause?.code === "APPROVAL_PENDING" && deviceCodeRequests === expiredBefore + 1);
        assert.equal((await approve(sessionHost, sessionSpace, sessionOwner)).decided.state, "approved");
        const reconnected = await cli(...setupArgs, "--idp", idpUrl);
        check("H2 fresh approval reconnects without another sign-in", reconnected.code === 0 && reconnected.doc.result?.state === "connected" && deviceCodeRequests === expiredBefore + 1);
        await cli("service-disconnect", "--space", sessionSpace);
      } finally {
        tokenFailure = undefined; idpRevoked = false; recoverOnApproval = false;
        await new Promise<void>((resolve, reject) => otherProvider.close((error) => error ? reject(error) : resolve()));
        await killAndAwaitExit(child, "SIGTERM");
        d = await serveDaemon({ paths, version: fixtureVersion, peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
      }
    });

    await cell("H1 shipped setup hosts an answering Manager independently of machine approval", async () => {
      if (!lostHomeSeat && !repairMoveArm) seedUnitReceipt(join(repo, "bin/dist/cotal.js"), true);
      await d.close();
      // D0 already activated this interactive actor. Extend its grant without replacing its lifecycle.
      const cliLifecycle = grantActor(ctx[0]!.stateDir, { owner: fixture.owner, actor: "cli", lifecycleUid: fixture.cliUid, scope: ["supervise", "spawn", "run", "role:default"], allowSubscribe: [">"], allowPublish: [">"] }).lifecycleUid!;
      const original = findMesh(ON)!;
      const published = await (await fetch(`${svc[0]!.publicUrl!.replace(/\/$/, "")}/.well-known/cotal-mesh`)).json() as { server: string; tlsRequired?: boolean; userAuth: NonNullable<MeshEntry["userAuth"]> };
      if (terminalProbe || process.argv.includes("--local-stop-disconnected") || managerUpdateRepro || liveProbeRepro || process.argv.includes("--cold-restart-repro") || process.argv.includes("--slow-status-repro") || process.argv.includes("--hosted-latency")) published.server = brokerPathUrl;
      const deliveryStore = new MemoryStore({ kind: "injected", coordinate: `memory:delivery:${ON}` });
      const composition = { injected: true } as const;
      await deliveryStore.put(deliveryCredsKey(ON, composition), await mintCreds(ctx[0]!.auth, newIdentity(), "delivery"));
      await deliveryStore.put(membershipRwCredsKey(ON, composition), await mintCreds(ctx[0]!.auth, newIdentity(), "membership-rw"));
      await deliveryStore.put(membershipObserverCredsKey(ON, composition), await mintMembershipObserverCreds(ctx[0]!.auth, newIdentity()));
      await deliveryStore.put(connectionEvictorCredsKey(ON, composition), await mintConnectionEvictorCreds(ctx[0]!.auth, newIdentity()));
      const delivery = await startDeliveryService({ context: { accountPublicKey: ctx[0]!.auth.account.pub, lifecycleUid: mintLifecycleUid() }, space: ON, servers, store: deliveryStore, storeIdentity: deliveryStore.identity, stateDir: join(root, "delivery") });
      let secondDelivery: Awaited<ReturnType<typeof startDeliveryService>> | undefined;
      // Like remote-manager-goal-reader: this owned loopback stack is plaintext, while the public
      // face advertises production TLS. Pin the fixture transport explicitly, with a warm policy.
      recordMesh({ ...original, server: published.server, tlsRequired: tlsUpdateRepro, policyCheckedAt: new Date(Date.now() + 3600_000).toISOString(), userAuth: { ...published.userAuth, remote: true, sentinelCredsPath: original.userAuth!.sentinelCredsPath } });
      const discovery = { ...published, space: ON, tlsRequired: tlsUpdateRepro, userAuth: { ...published.userAuth, endpoints: { url: `${idpOrigin}/space/${ON}` } } };
      catalogSpace = ON; catalogTarget = svc[0]!.publicUrl!.replace(/\/$/, "");
      catalog = { v: 1, account: { idpUrl, issuer: idpOrigin, sub: "machine-owner" }, spaces: [{ id: ON, slug: ON, name: "Daemon smoke", kind: "team", role: "owner", registration: discovery }] };
      removeMesh(ON);
      check("H0 requested space is absent from local registry before setup", findMesh(ON) === undefined);
      deleteIdpSession(home, idpUrl);
      const prefix = join(root, "config", "cotal", "extensions");
      const pkg = join(prefix, "node_modules", "daemon-smoke-connector");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "daemon-smoke-connector", version: "1.0.0", type: "module", main: "index.js", peerDependencies: { "@cotal-ai/core": ">=0.1.0" } }));
      const coreUrl = pathToFileURL(upgrading ? join(root, "global-cli/lib/node_modules/cotal-ai/node_modules/@cotal-ai/core/dist/index.js") : join(repo, "packages/core/dist/index.js")).href;
      const connectorCoreUrl = pathToFileURL(join(repo, "extensions/connector-core/dist/index.js")).href;
      const seatScript = join(root, "seat.mjs");
      const starterRunWitness = process.argv.includes("--hosted-default-persona-repro") ? join(root, "starter-run.json") : undefined;
       writeFileSync(seatScript, `import {CotalEndpoint, partsToText} from ${JSON.stringify(coreUrl)}; import {readFileSync, appendFileSync} from 'node:fs'; import {execFile} from 'node:child_process';
const cmd=JSON.parse(process.env.COTAL_BEARER_CMD); const bearer=()=>new Promise((resolve,reject)=>execFile(cmd[0],cmd.slice(1),(e,out)=>e?reject(e):resolve(out.trim())));
const ep=new CotalEndpoint({space:process.env.COTAL_SPACE,servers:process.env.COTAL_SERVERS,bearer,sentinelCreds:readFileSync(process.env.COTAL_SENTINEL_CREDS,'utf8'),lifecycleUid:process.env.COTAL_LIFECYCLE_UID,channels:[],consume:${retainHostedRepro},card:{owner:process.env.COTAL_OWNER,actor:process.env.COTAL_ACTOR,name:process.env.COTAL_NAME,kind:'agent'}});ep.on('error',()=>{});
${retainHostedRepro ? `const evidence = ${JSON.stringify(join(root, "seat-processes.log"))};
if (process.env.COTAL_NAME === 'retained_upgrade_seat') {
  appendFileSync(evidence, 'start ' + process.pid + '\\n');
  ep.on('transport', state => { if (!state.connected) appendFileSync(evidence, 'disconnect ' + process.pid + '\\n' + 'at ' + Date.now() + '\\n'); });
}
if (['move_seat', 'slow_seat'].includes(process.env.COTAL_NAME)) appendFileSync(evidence + '.move', 'start ' + process.pid + '\\n');
if (process.env.COTAL_NAME === 'slow_seat') await new Promise(resolve => setTimeout(resolve, 20000));
ep.on('message', (message, delivery) => {
  const text = partsToText(message.parts);
  if (!text.startsWith('retain-hosted:')) { delivery.ack(); return; }
  void ep.unicast(message.from.id, process.pid + ':' + text, { replyTo: message.id }).then(() => delivery.ack());
});` : ""}${idleMoveAgents ? `
const { control, state, session } = JSON.parse(process.env.COTAL_SMOKE_REST);
const { writeFileSync } = await import('node:fs');
const { startControlServer } = await import(${JSON.stringify(connectorCoreUrl)});
const say = status => writeFileSync(state, JSON.stringify({ version: 1, sessionId: session, status }));
const end = () => { say('quit'); process.exit(0); };
say('running');
startControlServer({}, control, async () => ({}), { onShutdown: end, onSession: () => session, onUnquiesce: () => ({ ok: true }),
  onSleepCheck: () => ({ ok: true, sessionId: session, background: 'none' }), onQuiesce: () => ({ ok: true, sessionId: session }) });
process.on('SIGTERM', end);
` : ""}
await ep.start();
${starterRunWitness ? `if (process.env.COTAL_NAME === 'run_default') {
  const permitted = async channel => { try { await ep.multicast('starter grant smoke', { channel }); return true; } catch { return false; } };
  appendFileSync(${JSON.stringify(starterRunWitness)}, JSON.stringify({
    channels: JSON.parse(process.env.COTAL_SMOKE_CHANNELS),
    post: [await permitted('general'), await permitted('newly_granted')],
  }));
}` : ""}${idleMoveAgents ? `
if (process.env.COTAL_NAME === 'rest_seat') appendFileSync(evidence + '.rest', process.pid + ' ' + session + '\\n');` : ""}`);
      // A self-update rebinds the extension's core peer to the generation importing it.
      const registryImport = retainHostedRepro || retainedSelfUpdate || deferredActivationRepro || manualAdmissionRace || managerUpdateRepro ? "@cotal-ai/core" : coreUrl;
      const starterRunEnv = starterRunWitness ? "COTAL_SMOKE_CHANNELS:JSON.stringify([o.subscribe,o.allowSubscribe,o.allowPublish])," : "";
      writeFileSync(join(pkg, "index.js"), `import {registry} from ${JSON.stringify(registryImport)}; registry.register({kind:"connector",name:"daemon-smoke",requires:["node"],${process.argv.includes("--dashboard-shape-repro") ? 'eventChannel: p=>"events."+p.owner+"."+p.actor,' : ""}buildLaunch:o=>({command:process.execPath,args:[${JSON.stringify(seatScript)}],env:{${starterRunEnv}PATH:process.env.PATH,HOME:process.env.HOME,XDG_CONFIG_HOME:process.env.XDG_CONFIG_HOME,COTAL_HOME:process.env.COTAL_HOME,COTAL_SKIP_CONNECTOR_SEED:'1',COTAL_SPACE:o.space,COTAL_SERVERS:o.servers,COTAL_NAME:o.name,COTAL_OWNER:o.userAuth.owner,COTAL_ACTOR:o.userAuth.actor,COTAL_SENTINEL_CREDS:o.userAuth.sentinelCredsPath,COTAL_BEARER_CMD:JSON.stringify(o.userAuth.bearerCmd),COTAL_LIFECYCLE_UID:o.lifecycleUid}})});`);
      if (idleMoveAgents) {
        // An agent without a terminal runs in the Manager's own process on Linux as well, as every agent does on macOS and Windows.
        const index = join(pkg, "index.js"), plain = readFileSync(index, "utf8"), launch = "buildLaunch:o=>(";
        assert.equal(plain.split(launch).length, 2);
        writeFileSync(index, `import {randomUUID} from "node:crypto"; import {join} from "node:path"; import {controlEndpoint} from ${JSON.stringify(connectorCoreUrl)};
function rest(o,spec){const artifacts=[],control=controlEndpoint(o.space,o.name,artifacts),state=join(o.workspaceRoot,o.lifecycleUid+".session.json"),session=o.reopenSession??o.continueSession??randomUUID();
return{...spec,artifacts,control,sessionStatePath:state,...(o.name==="rest_seat"?{headless:true}:{}),env:{...spec.env,COTAL_SMOKE_REST:JSON.stringify({control,state,session})}};}
${plain.replace(launch, `supportsSleep:true,supportsSessionReopen:true,supportsSessionContinuation:true,buildLaunch:o=>rest(o,`)}`);
      }
      writeFileSync(join(prefix, "extensions.json"), JSON.stringify({ extensions: [{ pkg: "daemon-smoke-connector", version: "1.0.0", spec: "daemon-smoke-connector@1.0.0", provides: [{ kind: "connector", name: "daemon-smoke" }], commands: [], connectors: [{ name: "daemon-smoke", requires: ["node"], eventPlane: process.argv.includes("--dashboard-shape-repro") }] }] }));
      const hostedSeedRepro = process.argv.includes("--hosted-seed-repro");
      const daemonSeedRepro = process.argv.includes("--daemon-seed-repro");
      const cleanSeed = claudeWakeOnly || hostedSeedRepro || daemonSeedRepro;
      if (cleanSeed) rmSync(prefix, { recursive: true });
      else if (!upgrading) {
        const seed = join(root, "config", "cotal", "seed");
        mkdirSync(seed, { recursive: true, mode: 0o700 });
        for (const file of ["authority.json", "authority.bak.json"]) writeFileSync(join(seed, file), JSON.stringify({ everSeeded: ["claude", "opencode", "codex", "hermes", "jcode", "pi", "web"] }));
        writeFileSync(join(seed, "witness.json"), JSON.stringify({ initialized: true, firstGeneration: fixtureVersion }));
        writeFileSync(join(seed, "stamp.json"), JSON.stringify({ generation: fixtureVersion }));
      }
      const env: NodeJS.ProcessEnv = { USER: "smoke", LOGNAME: "smoke", PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"), XDG_RUNTIME_DIR: rtDir, TMPDIR: scratchParent, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", ...smokeTelemetryOff, NO_COLOR: "1" };
      env.PATH = env.PATH!.split(":").filter(entry => entry.startsWith("/")).join(":");
      if (privateTls) env.NODE_EXTRA_CA_CERTS = privateTls.certFile;
      if (serviceDnsUpdateRepro) env.NODE_OPTIONS = "--dns-result-order=ipv4first";
      const seedBin = join(root, "seed-bin");
      const seedPi = join(seedBin, "pi");
      if (daemonSeedRepro || hostedSeedRepro) {
        mkdirSync(seedBin, { mode: 0o700 });
        writeFileSync(seedPi, "#!/bin/sh\nexit 99\n", { mode: 0o700 });
        env.PATH = `${seedBin}:${env.PATH}`;
      }
      if (daemonSeedRepro) env.COTAL_ALLOW_CHECKOUT_SEED = "1";
      if (startupFailureRepro) env.COTAL_ALLOW_CHECKOUT_SEED = "1";
      if (claudeWakeOnly || hostedSeedRepro) {
        delete env.COTAL_SKIP_CONNECTOR_SEED;
        env.COTAL_ALLOW_CHECKOUT_SEED = "1";
      }
      let claudeUpdateEntry: string | undefined;
      if (claudeWakeOnly) {
        if (claudeCurrentUpdate) {
          const globalPrefix = join(root, "Cotal CLI");
          const installed = join(globalPrefix, "lib/node_modules/cotal-ai");
          const pack = spawnSync(process.execPath, [join(repo, "bin/scripts/copy-seeded-connectors.mjs")], { cwd: repo, env, encoding: "utf8", timeout: 120_000 });
          assert.equal(pack.status, 0, pack.stdout + pack.stderr);
          for (const item of ["dist", "package.json", "seeded-connectors"]) cpSync(join(repo, "bin", item), join(installed, item), { recursive: true });
          const scope = join(installed, "node_modules/@cotal-ai");
          mkdirSync(scope, { recursive: true });
          for (const name of readdirSync(join(repo, "bin/node_modules/@cotal-ai"))) {
            if (name !== "cli") symlinkSync(join(repo, "bin/node_modules/@cotal-ai", name), join(scope, name));
          }
          symlinkSync(join(repo, "bin/node_modules/jose"), join(installed, "node_modules/jose"));
          for (const item of ["dist", "package.json"]) cpSync(join(repo, "implementations/cli", item), join(scope, "cli", item), { recursive: true });
          symlinkSync(join(repo, "implementations/cli/node_modules"), join(scope, "cli/node_modules"));
          claudeUpdateEntry = join(installed, "dist/cotal.js");
          mkdirSync(join(globalPrefix, "bin"));
          symlinkSync(claudeUpdateEntry, join(globalPrefix, "bin", "cotal"));
          env.PATH = `${join(globalPrefix, "bin")}:${env.PATH}`;
          seedUnitReceipt(claudeUpdateEntry, true);
          delete env.COTAL_ALLOW_CHECKOUT_SEED;
        }
        const claudeBin = join(root, "claude-bin");
        mkdirSync(claudeBin);
        writeFileSync(join(claudeBin, claudeWakeLateRepro ? "claude.pending" : "claude"), `#!${process.execPath}
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { spawn } = require('node:child_process');
const [family, group, action, ...tail] = process.argv.slice(2);
const home = ${JSON.stringify(home)};
const plugin = join(home, 'claude-plugin', 'cotal');
if (family === '--version') { console.log('2.1.327 (Claude Code)'); return; }
if (family === 'plugin') {
  const enabled = existsSync(join(home, 'claude-installed'));
  if (group === 'marketplace' && action === 'list') console.log('[]');
  else if (group === 'install') {
    writeFileSync(join(home, 'claude-installed'), '');
    if (${claudeCurrentUpdate}) {
      const cache = join(home, '.claude', 'plugins');
      mkdirSync(cache, { recursive: true });
      writeFileSync(join(cache, 'installed_plugins.json'), JSON.stringify({ plugins: { 'cotal@cotal-mesh': [{}] } }));
    }
  }
  else if (group === 'list') console.log(JSON.stringify(enabled ? [{ id: 'cotal@cotal-mesh', scope: 'user', enabled, readFromFolder: plugin }] : []));
  else if (group !== 'marketplace' && group !== 'update') process.exit(99);
  return;
}
if (family === 'mcp' && group === 'add') {
  const delay = join(home, 'delay-claude-registration');
  if (existsSync(delay)) {
    writeFileSync(join(home, 'claude-registration-entered'), '');
    const deadline = Date.now() + 15000;
    const wait = new Int32Array(new SharedArrayBuffer(4));
    while (existsSync(delay) && Date.now() < deadline) Atomics.wait(wait, 0, 0, 25);
  }
  if (existsSync(join(home, 'reject-claude-registration'))) { console.error('fixture registration blocked'); process.exit(1); }
  const [command, ...args] = tail.slice(tail.indexOf('--') + 1);
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { cotal: { command, args } } }));
  return;
}
const argv = process.argv.slice(2);
if (${claudeCurrentUpdate}) {
  const pluginRoot = argv[argv.indexOf('--plugin-dir') + 1];
  const types = join(pluginRoot, '.claude-plugin', 'types');
  for (const file of [join(pluginRoot, 'tsconfig.json'), ...['.gitignore', 'tsconfig.json', 'claude-code/index.d.ts', 'claude-code-mcp/index.d.ts', 'claude-code-tools/index.d.ts'].map(name => join(types, name))]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'Claude fixture output');
  }
  writeFileSync(join(home, 'claude-generated-plugin-root'), pluginRoot);
}
writeFileSync(join(home, 'claude-launch-entered'), '');
const config = JSON.parse(argv[argv.indexOf('--mcp-config') + 1]);
const user = JSON.parse(readFileSync(join(home, '.claude.json'))).mcpServers.cotal;
if (!user.args.some(arg => arg === join(plugin, 'dist', 'seat.cjs'))) process.exit(99);
console.log('WARNING: Loading development channels');
process.stdin.once('data', () => {
  console.log('messages from server:cotal inject directly in this session');
  console.log('(shift+tab to cycle)');
  const { command, args } = config.mcpServers.cotal;
  const seat = spawn(command, args, { stdio: ['pipe', 'ignore', 'inherit'] });
  seat.once('exit', code => process.exit(code ?? 1));
});
`, { mode: 0o700 });
        if (!claudeCurrentUpdate) writeFileSync(join(home, "reject-claude-registration"), "");
        if (!claudeWakeLateRepro) env.PATH = `${claudeBin}:${env.PATH}`;
        if (claudeWakeLateRepro) assert.equal((spawnSync("claude", ["--version"], { env }).error as NodeJS.ErrnoException | undefined)?.code, "ENOENT");
        env.COTAL_NO_UPDATE_CHECK = "1";
        const seeded = spawnSync(process.execPath, [claudeUpdateEntry ?? join(repo, "bin/dist/cotal.js"), "ext", "seed"], { cwd: root, env, encoding: "utf8", timeout: 180_000 });
        assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr);
        env.COTAL_SKIP_CONNECTOR_SEED = "1";
      }
      if (upgrading && !upgradeFixture) throw new Error("upgrade proofs require COTAL_DAEMON_UPGRADE_FIXTURE from build-daemon-upgrade-fixture.mjs");
      let npmRegistry: ReturnType<typeof createHttpServer> | undefined;
      let npmRegistryUrl = "";
      const closureRollback = process.argv.includes("--closure-rollback-repro");
      const closureArchives = new Map<string, Buffer>();
      if (closureRollback) {
        for (const version of ["0.151.2", "0.151.3"]) {
          const payload = join(root, `closure-${version}`, "package");
          mkdirSync(payload, { recursive: true });
          writeFileSync(join(payload, "package.json"), JSON.stringify({ name: "@cotal-ai/rollback-fixture", version, type: "module", main: "index.js", peerDependencies: { "@cotal-ai/core": version }, ...(version === "0.151.3" ? process.argv.includes("--closure-preflight-repro") ? { dependencies: { "unavailable-closure-fixture": "1.0.0" } } : { scripts: { postinstall: "node -e \"console.error('closure post-preflight fixture failure');process.exit(1)\"" } } : {}) }));
          writeFileSync(join(payload, "index.js"), 'import { registry } from "@cotal-ai/core"; registry.register({ kind: "command", name: "rollback-fixture", description: "Private closure acceptance", run: async () => {} });\n');
          const archive = join(root, `closure-${version}.tgz`);
          const packed = spawnSync("tar", ["-czf", archive, "-C", join(root, `closure-${version}`), "package"]);
          if (packed.status !== 0) throw new Error("could not assemble closure fixture archive");
          closureArchives.set(version, readFileSync(archive));
        }
      }
      const sdkRoot = join(dirname(fileURLToPath(import.meta.url)), "../../extensions/connector-jcode/node_modules/@1jehuang/jcode-sdk");
      const sdkArchive = join(root, "jcode-sdk.tgz");
      if (closureRollback) {
        const packed = spawnSync("tar", ["-czhf", sdkArchive, "--transform=s,^\\./,package/,", "-C", sdkRoot, "."]);
        if (packed.status !== 0) throw new Error("could not assemble installed SDK fixture archive");
      }
      const fixtureUpdateRegistry = process.argv.includes("--update-repro") || retainedSelfUpdate || retainedAutoUpdate;
      if (fixtureUpdateRegistry || overlapA || overlapB) {
        npmRegistry = createHttpServer(async (request, response) => {
          if ((overlapA || overlapB) && !/^\/(?:cotal-ai(?:-0\.151\.[23]\.tgz)?|@cotal-ai%2f[a-z0-9-]+|@cotal-ai\/[a-z0-9-]+)(?:\?.*)?$/i.test(request.url ?? "")) {
            response.writeHead(404).end("not a fixture registry path");
            return;
          }
          if (closureRollback && request.url === "/jcode-sdk.tgz") { response.end(readFileSync(sdkArchive)); return; }
          if (closureRollback && decodeURIComponent(request.url ?? "").includes("@1jehuang/jcode-sdk")) {
            const metadata = JSON.parse(readFileSync(join(sdkRoot, "package.json"), "utf8"));
            response.end(JSON.stringify({ name: metadata.name, "dist-tags": { latest: metadata.version }, versions: { [metadata.version]: { ...metadata, dist: { tarball: `${npmRegistryUrl}/jcode-sdk.tgz` } } } })); return;
          }
          const externalName = decodeURIComponent((request.url ?? "").slice(1).split("?")[0]!);
          if (closureRollback && (externalName.startsWith("fixture-external/") || !externalName.startsWith("@cotal-ai/") && externalName !== "cotal-ai" && !externalName.endsWith(".tgz") && externalName !== "unavailable-closure-fixture")) {
            const name = externalName.replace(/^fixture-external\//, "").replace(/\.tgz$/, "");
            const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
            const candidates = [join(repo, "extensions/connector-jcode/node_modules", name), join(upgradeFixture!, "hoisted-fix2-0.151.2/node_modules", name)];
            const pnpm = join(repo, "node_modules/.pnpm");
            for (const entry of readdirSync(pnpm)) candidates.push(join(pnpm, entry, "node_modules", name));
            const source = candidates.find(candidate => existsSync(join(candidate, "package.json")));
            if (!source) { response.writeHead(404).end(JSON.stringify({ error: `missing offline fixture package ${name}` })); return; }
            const metadata = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
            const archive = join(root, `external-${name.replaceAll("/", "_")}.tgz`);
            if (externalName.startsWith("fixture-external/")) {
              if (!existsSync(archive)) {
                const packed = spawnSync("tar", ["-czhf", archive, "--transform=s,^\\./,package/,", "-C", source, "."]);
                if (packed.status !== 0) { response.writeHead(500).end(); return; }
              }
              response.end(readFileSync(archive)); return;
            }
            response.end(JSON.stringify({ name, "dist-tags": { latest: metadata.version }, versions: { [metadata.version]: { ...metadata, dist: { tarball: `${npmRegistryUrl}/fixture-external/${encodeURIComponent(name)}.tgz` } } } })); return;
          }
          if (closureRollback && externalName.startsWith("@cotal-ai/") && externalName !== "@cotal-ai/rollback-fixture") {
            const builtins = join(upgradeFixture!, "hoisted-fix2-0.151.2/seeded-connectors");
            const builtin = readdirSync(builtins).find(name => {
              const file = join(builtins, name, "package.json");
              return existsSync(file) && JSON.parse(readFileSync(file, "utf8")).name === externalName;
            });
            if (builtin) {
              const versions = Object.fromEntries(["0.151.2", "0.151.3"].map(version => {
                const source = join(upgradeFixture!, `hoisted-fix2-${version}/seeded-connectors`, builtin);
                const metadata = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
                const archive = join(root, `builtin-${builtin}-${version}.tgz`);
                if (!existsSync(archive)) {
                  const packed = spawnSync("tar", ["-czhf", archive, "--transform=s,^\\./,package/,", "-C", source, "."]);
                  if (packed.status !== 0) throw new Error("cannot archive bundled connector");
                }
                closureArchives.set(`builtin-${builtin}-${version}`, readFileSync(archive));
                return [version, { ...metadata, dist: { tarball: `${npmRegistryUrl}/closure-builtin-${builtin}-${version}.tgz` } }];
              }));
              response.end(JSON.stringify({ name: externalName, "dist-tags": { latest: "0.151.3" }, versions })); return;
            }
          }
          response.setHeader("content-type", "application/json");
          if (closureRollback && request.url?.includes("unavailable-closure-fixture")) { response.writeHead(404).end(JSON.stringify({ error: "fixture dependency unavailable" })); return; }
          if (closureRollback && request.url?.includes("closure-")) {
            response.setHeader("content-type", "application/octet-stream");
            response.end(closureArchives.get(request.url.slice(1).replace(/^closure-/, "").replace(/\.tgz$/, ""))); return;
          }
          if (closureRollback && decodeURIComponent(request.url ?? "").includes("@cotal-ai/rollback-fixture")) {
            const versions = Object.fromEntries([...closureArchives].map(([version, bytes]) => [version, {
              name: "@cotal-ai/rollback-fixture", version, type: "module", main: "index.js", peerDependencies: { "@cotal-ai/core": version },
              ...(version === "0.151.3" ? process.argv.includes("--closure-preflight-repro") ? { dependencies: { "unavailable-closure-fixture": "1.0.0" } } : { scripts: { postinstall: "node -e \"console.error('closure post-preflight fixture failure');process.exit(1)\"" } } : {}),
              dist: { tarball: `${npmRegistryUrl}/closure-${version}.tgz`, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` },
            }]));
            response.end(JSON.stringify({ name: "@cotal-ai/rollback-fixture", "dist-tags": { latest: "0.151.3" }, versions })); return;
          }
          const requestedVersion = request.url?.includes("0.151.2") ? "0.151.2" : "0.151.3";
          if (request.url?.includes(".tgz")) {
            if (process.argv.includes("--auto-failure-repro") && requestedVersion === "0.151.3") { response.writeHead(503).end("fixture archive unavailable"); return; }
            if (process.argv.includes("--auto-seat-race-repro") && requestedVersion === "0.151.3") {
              let prepared = false;
              try { prepared = JSON.parse(readFileSync(join(home, "update-recovery.json"), "utf8"))?.preparedRestart === true; } catch { /* Preflight is not a prepared transaction. */ }
              if (prepared && !existsSync(join(root, "race-seat-ready"))) {
                const deadline = Date.now() + 60_000;
                while (!existsSync(join(root, "race-seat-ready"))) {
                  if (Date.now() > deadline) { response.writeHead(503).end("race synchronization timed out"); return; }
                  await sleep(10);
                }
              }
            }
            response.setHeader("content-type", "application/octet-stream"); response.end(readFileSync(join(upgradeFixture!, `cotal-ai-${requestedVersion}.tgz`))); return;
          }
          const versions = Object.fromEntries(["0.151.2", "0.151.3"].map(version => {
            const name = decodeURIComponent((request.url ?? "/cotal-ai").slice(1).split("?")[0]!);
            const packageName = name.startsWith("@cotal-ai/") ? name : "cotal-ai";
            const packageRoot = join(upgradeFixture!, `hoisted-fix2-${version}`);
            const metadata = JSON.parse(readFileSync(join(packageRoot, ...(packageName === "cotal-ai" ? [] : ["node_modules", packageName]), "package.json"), "utf8"));
            const bytes = readFileSync(join(upgradeFixture!, `cotal-ai-${version}.tgz`));
            return [version, { ...metadata, dist: { tarball: `${npmRegistryUrl}/cotal-ai-${version}.tgz`, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` } }];
          }));
          response.end(JSON.stringify({ name: "cotal-ai", "dist-tags": { latest: "0.151.3" }, versions }));
        });
        await new Promise<void>((resolve) => npmRegistry!.listen(0, "127.0.0.1", resolve));
        npmRegistryUrl = `http://127.0.0.1:${(npmRegistry.address() as AddressInfo).port}`;
        if (fixtureUpdateRegistry) env.npm_config_registry = npmRegistryUrl;
         if (process.argv.includes("--auto-update-repro") || retainedAutoUpdate) {
          writeFileSync(join(home, "update-settings.json"), JSON.stringify({ v: 1, auto: false, notify: true }), { mode: 0o600 });
          writeFileSync(join(home, "update-check.json"), JSON.stringify({ v: 1, latest: "0.151.3", checkedAt: Date.now(), attemptedAt: Date.now(), firstSeenAt: Date.now() - 3601_000 }));
          writeFileSync(join(home, "update-attempt.json"), JSON.stringify({ version: "0.151.3", failures: 0, result: "fixture due", next: 0 }));
        }
      }
      let cliEntry = claudeUpdateEntry ?? process.env.CUSTODY_RELEASE_ENTRY ?? join(repo, "bin", "dist", "cotal.js");
      let cliNode = process.execPath;
       const npmRun = async (args: string[]) => {
         const child = spawn("npm", retainHostedRepro || occupiedBridgeRepro ? [...args, "--offline", "--no-audit"] : args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
        let output = "";
        child.stdout.on("data", (b) => { output += String(b); }); child.stderr.on("data", (b) => { output += String(b); });
        const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
        console.log("  npm fixture", JSON.stringify({ args, code, output: output.slice(-1500) }));
        if (code !== 0) throw new Error("owned npm fixture install failed");
      };
      const globalPrefix = join(root, "global-cli");
      if (upgrading) {
        await npmRun(["install", "-g", "--prefix", globalPrefix, "--ignore-scripts", join(upgradeFixture!, "cotal-ai-0.151.2.tgz")]);
        cliEntry = join(globalPrefix, "lib/node_modules/cotal-ai/dist/cotal.js");
        if (process.platform === "linux" && restoreBound && !realManagerUnits) {
          // This fixture mocks native service ownership and has no systemd bus at its private socket runtime.
          // Set the scheduler's existing fixture option only in this disposable installed copy.
          const scheduler = join(globalPrefix, "lib/node_modules/cotal-ai/dist/daemon/auto-update.js");
          const source = readFileSync(scheduler, "utf8");
          const entry = "function automaticUpdates(host, observe) {";
          if (source.includes("host.testDetachedUpdater")) {
            assert.equal(source.split(entry).length, 2, "expected one installed automatic update scheduler entry");
            writeFileSync(scheduler, source.replace(entry, `${entry}\n    host = { ...host, testDetachedUpdater: true };`));
          }
        }
        if (process.argv.includes("--desktop-update-repro")) {
          writeFileSync(join(globalPrefix, "lib/node_modules/cotal-ai/desktop-runtime.json"), "{}\n");
          writeFileSync(join(home, "update-attempt.log"), "desktop fixture retained log\n");
        }
        if (process.argv.includes("--auto-admission-race-repro") || process.argv.includes("--rollback-busy-repro") || restoreWait) {
          const gate = join(root, "updater-gate.cjs");
          writeFileSync(gate, `const fs = require('node:fs'); const net = require('node:net'); const original = net.Socket.prototype.write; if (process.argv.includes('update') && process.argv.includes('--self')) net.Socket.prototype.write = function(chunk, ...args) { if (String(chunk).includes('managers-prepare-restart') && (${!restoreWait && !process.argv.includes("--rollback-busy-repro")} || (fs.existsSync(${JSON.stringify(join(home, "update-recovery.json"))}) && JSON.parse(fs.readFileSync(${JSON.stringify(join(home, "update-recovery.json"))}, 'utf8'))?.phase === 'restoring'))) { fs.writeFileSync(${JSON.stringify(join(root, "updater-entered"))}, 'ready'); const end = Date.now() + 60000; while (!fs.existsSync(${JSON.stringify(join(root, "updater-release"))})) { if (Date.now() > end) throw new Error('fixture updater gate timed out'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); } } return original.call(this, chunk, ...args); };`);
          Object.assign(env, { NODE_OPTIONS: `--require=${gate}` });
        }
        if (!repairMoveArm) seedUnitReceipt(cliEntry, true);
      }
       const connectorUpgrade = process.argv.includes("--upgrade-connectors-repro");
       const installedExtensionRoot = () => {
         const result = spawnSync(cliNode, [cliEntry, "ext", "root"], { cwd: root, env, encoding: "utf8" });
         assert.ifError(result.error);
         assert.equal(result.status, 0, result.stderr);
         const directory = result.stdout.trim();
         assert.ok(directory.startsWith(`${root}/`), result.stdout);
         return directory;
       };
      let repairedAppSelection: string | undefined;
      let originalAppSet: string | undefined;
      const hostedRepairRefusal = process.argv.includes("--hosted-repair-refusal");
      if (retiredAppRuntime) {
        cliEntry = join(retiredAppRuntime, "dist/cotal.js");
        cliNode = join(retiredAppRuntime, "../../MacOS/cotal-node");
        seedUnitReceipt(cliEntry, true, cliNode);
        const fixturePackage = join(root, "daemon-smoke-connector");
        renameSync(pkg, fixturePackage);
        const index = join(fixturePackage, "index.js");
        writeFileSync(index, readFileSync(index, "utf8").replace(JSON.stringify(coreUrl), '"@cotal-ai/core"'));
        rmSync(join(prefix, "extensions.json"));
        const added = spawnSync(cliNode, [cliEntry, "ext", "add", fixturePackage], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
        assert.equal(added.status, 0, added.stdout + added.stderr);
        console.log("  retired runtime: public ext add exited 0");
        const version = JSON.parse(readFileSync(join(retiredAppRuntime, "package.json"), "utf8")).version;
        const entry = realpathSync(cliEntry);
        const sets = join(root, "config", "cotal", "installs", createHash("sha256").update(entry).digest("hex"), "sets");
        const predecessor = hostedRepairRefusal ? version : "0.151.1";
        const set = join(sets, predecessor);
        const selection = join(set, "cotal");
        originalAppSet = selection;
        mkdirSync(selection, { recursive: true, mode: 0o700 });
        cpSync(prefix, join(selection, "extensions"), { recursive: true, verbatimSymlinks: true });
        mkdirSync(join(selection, "seed"), { mode: 0o700 });
        const record = JSON.stringify({ v: 1, entry, version: predecessor, root: selection });
        writeFileSync(join(set, "selection.json"), record, { mode: 0o600 });
        writeFileSync(join(sets, "current.json"), record, { mode: 0o600 });
        repairedAppSelection = join(sets, version, "selection.json");
        assert.equal(existsSync(repairedAppSelection), hostedRepairRefusal);
        for (const [file, data] of [["stamp.json", { generation: version }], ["witness.json", { initialized: true, firstGeneration: predecessor }], ["authority.json", { everSeeded: Object.keys(SEEDED_EXTENSIONS) }], ["authority.bak.json", { everSeeded: Object.keys(SEEDED_EXTENSIONS) }]] as const) {
          writeFileSync(join(selection, "seed", file), JSON.stringify(data));
        }
        saveIdpSession(home, idpUrl, { token: SESSION, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "machine-owner" });
      }
      if (upgrading) {
        const fixturePackage = join(root, "daemon-smoke-connector");
        renameSync(pkg, fixturePackage);
        const adding = spawn(process.execPath, [cliEntry, "ext", "add", fixturePackage], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
        let addingOutput = "";
        adding.stdout.on("data", (b) => { addingOutput += String(b); }); adding.stderr.on("data", (b) => { addingOutput += String(b); });
        const added = await new Promise<number | null>((resolve) => adding.once("exit", resolve));
        if (added !== 0) throw new Error(`owned stand-in ext add failed: ${addingOutput}`);
        const seed = join(root, "config", "cotal", "seed");
        mkdirSync(seed, { recursive: true, mode: 0o700 });
        for (const file of ["authority.json", "authority.bak.json"]) writeFileSync(join(seed, file), JSON.stringify({ everSeeded: [...(connectorUpgrade ? [] : ["claude"]), "opencode", "codex", "hermes", "jcode", "pi", "web"] }));
        writeFileSync(join(seed, "witness.json"), JSON.stringify({ initialized: true, firstGeneration: "0.151.2" }));
        writeFileSync(join(seed, "stamp.json"), JSON.stringify({ generation: "0.151.2" }));
        if (connectorUpgrade) {
        const seedChild = spawn(process.execPath, [cliEntry, "ext", "seed"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
        let output = ""; seedChild.stdout.on("data", (b) => { output += String(b); }); seedChild.stderr.on("data", (b) => { output += String(b); });
        const code = await new Promise<number | null>((resolve) => seedChild.once("exit", resolve));
         const installed = JSON.parse(readFileSync(join(installedExtensionRoot(), "extensions.json"), "utf8")).extensions;
        check("U0 actual seed installs one current-generation stock connector", code === 0 && installed.some((entry: { pkg: string; source?: string; version: string }) => entry.pkg === "@cotal-ai/connector-claude-code" && entry.source === "seeded" && entry.version === "0.151.2"), { code, output });
        }
      }
      const cli = async (...args: string[]) => {
        if (desktopSetupOnly && args[0] === "setup") {
          const shellPath = env.PATH!.split(":").filter(entry => entry.startsWith("/")).join(":");
          // Setup reads PATH from an interactive login shell: bash reads .bash_profile, sh reads .profile, and zsh reads .zprofile and then .zshrc.
          for (const profile of [".bash_profile", ".zprofile", ".zshrc", ".profile"]) writeFileSync(join(home, profile), `export PATH=${JSON.stringify(shellPath)}\n`, { mode: 0o600 });
          const child = spawn(process.execPath, [cliEntry, "daemon", "desktop"], { cwd: root, env: { ...env, PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "pipe"], timeout: 180_000, killSignal: "SIGKILL" });
          let out = "", err = "";
          const progress: string[] = [];
          let buffer = "";
          child.stdout.on("data", (b) => {
            out += String(b); buffer += String(b);
            let newline: number;
            while ((newline = buffer.indexOf("\n")) >= 0) {
              const frame = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
              if (frame.event === "setup-progress") progress.push(frame.line);
            }
          });
          child.stderr.on("data", (b) => { err += String(b); });
          child.stdin.end(`${JSON.stringify({ op: "setup", space: ON, idp: idpUrl })}\n`);
          const exit = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
          if (exit !== 0) throw new Error(`desktop setup exited ${exit}: ${err}`);
          const frames = out.trim().split("\n").map(line => JSON.parse(line));
          const frame = frames.at(-1);
          check("D1 setup streams reached steps before its final result", progress.length > 0 && frames[0].event === "setup-progress" && frame.event === "result");
          const reports = frames.filter(frame => frame.event === "setup-progress");
          check("D1 every report carries structured step metadata", reports.every(frame => typeof frame.progress?.step === "string" && typeof frame.progress?.outcome === "string" && typeof frame.progress?.detail === "string"));
          check("D1 progress preserves service diagnostics and application inventory", reports.some(frame => frame.progress.step === "install" && frame.line.startsWith("service:")) && (!reports.some(frame => frame.progress.step === "applications") || reports.filter(frame => frame.progress.step === "applications").every(frame => Array.isArray(frame.progress.applications))));
          check("D1 setup frames contain no session or JWT", !out.includes(SESSION) && !/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./.test(out));
          return { code: frame.ok ? 0 : 2, doc: { result: frame.result, error: frame.error ? { ...frame.error, cause: frame.error.native } : undefined } as Record<string, any>, err: progress.join("\n") };
        }
        // These cells remove a space whatever runs there. daemon-logout-confirmation.smoke.ts covers the question.
        const child = spawn(cliNode, [cliEntry, "daemon", ...args, ...(args[0] === "service-disconnect" ? ["--stop-agents"] : []), ...(explicitHome ? ["--daemon-home", explicitHome] : []), "--json"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
        let out = "", err = "";
        child.stdout.on("data", (b) => { out += String(b); }); child.stderr.on("data", (b) => { err += String(b); });
        const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
        return { code, doc: JSON.parse(out) as Record<string, any>, err };
      };
      const plainCommand = async (...args: string[]) => {
        const process = spawn(globalThis.process.execPath, [cliEntry, "daemon", ...args, "--plain"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
        let out = "", err = "";
        process.stdout.on("data", (b) => { out += String(b); }); process.stderr.on("data", (b) => { err += String(b); });
        const code = await new Promise<number | null>((resolve) => process.once("exit", resolve));
        console.log("  H1 plain stdout", JSON.stringify(out));
        console.log("  H1 plain stderr", JSON.stringify(err));
        return { code, out, err };
      };
       let serviceDnsCut = false;
       let serviceProxy = false;
       const fixtureDaemonUnit = realFixtureUnit;
       const realNativeEnv = { ...process.env, XDG_RUNTIME_DIR: realUserRuntime, DBUS_SESSION_BUS_ADDRESS: realUserBus };
       if (realManagerUnits && retainedAutoUpdate) {
         const state = spawnSync("/usr/bin/systemctl", ["--user", "show", "--property=LoadState", "--value", fixtureDaemonUnit], { env: realNativeEnv, encoding: "utf8", timeout: 5000 });
         assert.equal(state.stdout?.trim(), "not-found", "the automatic-update native fixture requires a disposable user's free cotal-daemon.service name");
       }
       const stopRealDaemon = () => promisify(execFile)("/usr/bin/systemctl", ["--user", "--no-ask-password", "stop", fixtureDaemonUnit], { env: realNativeEnv, timeout: 95_000 }).catch((error: unknown) => {
         if ((overlapStopped || overlapAlreadyStopped) && error instanceof Error && /not loaded|could not be found/i.test(error.message)) return;
         throw error;
       });
       const fixtureWorkers = async () => {
         const { stdout } = await promisify(execFile)("/usr/bin/systemctl", ["--user", "list-units", "cotal-daemon-worker-*.service", "--no-legend", "--plain"], { env: realNativeEnv });
         const rows = await Promise.all(stdout.trim().split("\n").filter(Boolean).map(async line => {
           const unit = line.trim().split(/\s+/)[0]!;
           const result = await promisify(execFile)("/usr/bin/systemctl", ["--user", "show", "-p", "MainPID", "-p", "BindsTo", unit], { env: realNativeEnv });
           const pid = Number(/^MainPID=(\d+)$/m.exec(result.stdout)?.[1]);
           return /^BindsTo=(.+)$/m.exec(result.stdout)?.[1]?.split(/\s+/).includes(fixtureDaemonUnit) && pid > 0 ? { unit, pid } : undefined;
         }));
         return rows.filter(row => row !== undefined);
       };
      let accessLog = "";
      const startDaemon = async (managedHome = explicitHome) => {
        const socket = managedHome ? daemonPathsFor(managedHome, env).socket : paths.socket;
        // A mode that pins PATH in the unit runs the daemon with that PATH, as the native service does,
        // so an application installed into a directory only the terminal has stays unseen until setup refreshes it.
        const servicePath = process.argv.includes("--setup-path-repro") || process.argv.includes("--account-setup-journey") || process.argv.includes("--setup-no-connectors-repro") ? JSON.parse(/^Environment=PATH=(.+)$/m.exec(readFileSync(join(root, "config/systemd/user/cotal-daemon.service"), "utf8"))![1]!) as string : env.PATH;
        let recoveryRestarts = 0;
        const launch = () => spawn(cliNode, [cliEntry, "daemon", "serve", ...(managedHome ? ["--daemon-home", managedHome] : [])], { cwd: root, env: { ...env, ...(serviceDnsCut ? { NODE_OPTIONS: "--dns-result-order=ipv6first --no-network-family-autoselection" } : {}), ...(serviceProxy ? { NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://127.0.0.1:1" } : {}), PATH: servicePath, COTAL_SKIP_CONNECTOR_SEED: "1", ...(!startupFailureRepro && (!upgrading || !process.argv.includes("--generation-process-skew-repro") || process.argv.includes("--generation-marked-repro")) ? { COTAL_DAEMON_NATIVE_SERVICE: "1" } : {}), ...smokeTelemetryOff }, stdio: ["ignore", "pipe", "pipe"] as const });
         const launchReal = () => spawn("/usr/bin/systemd-run", ["--user", "--no-ask-password", "--quiet", "--wait", "--collect",
           "--service-type=exec", `--unit=${fixtureDaemonUnit}`, "--property=Restart=always", "--property=RestartSec=1s", "--property=KillMode=mixed", "--property=TimeoutStopSec=90s",
           `--working-directory=${root}`, ...Object.keys({ ...env, ...smokeTelemetryOff }).filter(key => key !== "INVOCATION_ID").map(key => `--setenv=${key}`),
            "--setenv=COTAL_DAEMON_NATIVE_SERVICE=1", `--setenv=COTAL_DAEMON_OWNER_UNIT=${fixtureDaemonUnit}`, "--", cliNode, cliEntry, "daemon", "serve"],
         { cwd: root, env: { ...realNativeEnv, ...env, DBUS_SESSION_BUS_ADDRESS: realUserBus, ...smokeTelemetryOff }, stdio: ["ignore", "pipe", "pipe"] });
         let child = realManagerUnits ? launchReal() : launch();
        let errors = "";
        const attach = () => {
          child.stdout.on("data", chunk => { if (accessProbe) accessLog += String(chunk); if (process.argv.includes("--rollback-busy-repro")) console.log("RB DAEMON STDOUT", String(chunk)); });
          errors = "";
          child.stderr.on("data", chunk => { if (accessProbe) accessLog += String(chunk); errors = (errors + String(chunk)).slice(-4000); if (upgrading) console.log("owned daemon", String(chunk)); });
          child.once("exit", code => {
            if (process.argv.includes("--rollback-busy-repro") && code !== 0 && errors.includes("restart the daemon with the restored CLI")) {
              check("RB simulated supervisor restarts only after single recovery clears journal", recoveryRestarts++ === 0 && JSON.parse(readFileSync(join(home, "update-recovery.json"), "utf8")) === null);
              child = launch(); attach();
            }
          });
        };
        attach();
         for (let i = 0; i < (process.argv.includes("--rollback-busy-repro") ? 1200 : realManagerUnits ? 400 : 100); i++) {
          if (child.exitCode !== null || child.signalCode !== null) break;
           try { if ((await ask(socket, { op: "status" }, 1000)).ok) return child; } catch {}
           await sleep(100);
        }
         if (realManagerUnits) await stopRealDaemon();
         else await killAndAwaitExit(child, "SIGTERM");
        throw new Error(`shipped daemon did not answer${errors ? `: ${errors.trim()}` : ""}`);
      };
      if (process.argv.includes("--setup-no-connectors-repro")) {
        writeFileSync(join(pkg, "index.js"), `import {registry} from ${JSON.stringify(coreUrl)}; registry.register({kind:"connector",name:"daemon-smoke",requires:["cotal-owned-missing-harness"],buildLaunch:()=>{throw new Error("unavailable connector must not launch")}});`);
        const manifest = JSON.parse(readFileSync(join(prefix, "extensions.json"), "utf8"));
        manifest.extensions[0].connectors[0].requires = ["cotal-owned-missing-harness"];
        writeFileSync(join(prefix, "extensions.json"), JSON.stringify(manifest));
      }
      const pathRecovery = process.argv.includes("--setup-path-repro");
      const pathRecording = pathRecovery || process.argv.includes("--setup-no-connectors-repro");
      const pathCalls: string[] = [];
      let pathControl: ReturnType<typeof createHttpServer> | undefined;
      const pathUnit = join(root, "config/systemd/user/cotal-daemon.service");
      const pathReceipt = unitReceiptFile(paths);
      const pathBin = join(root, "path-native");
      const oldBin = join(root, "old-application-bin");
      if (pathRecording) {
        for (const dir of [pathBin, oldBin]) mkdirSync(dir, { mode: 0o700 });
        env.PATH = `${pathBin}:${oldBin}:${env.PATH}`;
        const bytes = readFileSync(pathUnit, "utf8").replace("[Service]\n", `[Service]\nEnvironment=PATH=${JSON.stringify(env.PATH)}\n`);
        writeFileSync(pathUnit, bytes);
        const receipt = JSON.parse(readFileSync(pathReceipt, "utf8"));
        writeFileSync(pathReceipt, JSON.stringify({ ...receipt, unitSha256: createHash("sha256").update(bytes).digest("hex") }));
      }
      if (pathRecovery) {
        // The retained Manager's account read fails persistently. Setup still has the caller's PATH
        // and must try the existing native PATH repair when a new executable appears there.
        for (const profile of [".bash_profile", ".bashrc", ".zprofile", ".zshrc", ".profile"])
          writeFileSync(join(home, profile), "exit 42\n", { mode: 0o600 });
        writeFileSync(join(oldBin, "old-application"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
        const source = readFileSync(join(pkg, "index.js"), "utf8");
        writeFileSync(join(pkg, "index.js"), source.replace('requires:["node"]', 'requires:["cotal-owned-first-app"]') + "\n" + source.slice(source.indexOf("registry.register")).replace('name:"daemon-smoke"', 'name:"daemon-second"').replace('requires:["node"]', 'requires:["cotal-owned-second-app"]'));
        const manifest = JSON.parse(readFileSync(join(prefix, "extensions.json"), "utf8"));
        manifest.extensions[0].provides.push({ kind: "connector", name: "daemon-second" });
        manifest.extensions[0].connectors = [{ name: "daemon-smoke", requires: ["cotal-owned-first-app"], eventPlane: false, setup: null }, { name: "daemon-second", requires: ["cotal-owned-second-app"], eventPlane: false, setup: null }];
        writeFileSync(join(prefix, "extensions.json"), JSON.stringify(manifest));
      }
       const recoveryBin = join(root, "application-bin");
       mkdirSync(recoveryBin, { mode: 0o700 });
       env.PATH = `${recoveryBin}:${env.PATH}`;
        if (managerUnits && !realManagerUnits) env.INVOCATION_ID = "00000000000000000000000000000001";
       if (realManagerUnits) env.DBUS_SESSION_BUS_ADDRESS = realUserBus;
       if (realManagerUnits && retainedAutoUpdate) env.npm_config_prefix = globalPrefix;
       if (retainedReadOnlyInstall) chmodSync(join(globalPrefix, "lib/node_modules"), 0o555);
      if (damagedLogoutCase === "restored" && !damagedLogoutOnMain) {
        const owner = createHash("sha256").update(`${idpOrigin}\0machine-owner`).digest("hex");
        writeFileSync(join(daemonDir, "account-spaces.json"), JSON.stringify({ v: 1, spaces: { [ON]: { owner, id: ON, revision: accountBindingRevision } } }), { mode: 0o600 });
      }
      const lostHomeNative = lostHomeSeat ? lostHomeNativeFixture(root, explicitHome!, home, env.XDG_CONFIG_HOME) : undefined;
      if (lostHomeNative) {
        mkdirSync(explicitHome!, { recursive: true, mode: 0o700 });
        Object.assign(env, lostHomeNative.env);
        const installed = await cli("install");
        assert.equal(installed.code, 0, JSON.stringify(installed));
      }
      const crashMarker = join(root, "identity-published-before-crash");
      if (process.argv.includes("--manager-identity-first-crash")) {
        const hook = join(root, "crash-after-identity.mjs");
        writeFileSync(hook, `
          import fs from 'node:fs';
          import { syncBuiltinESMExports } from 'node:module';
          const link = fs.linkSync;
          fs.linkSync = (src, dest) => {
            link(src, dest);
            if (!process.argv.includes('__machine-manager') || !String(dest).startsWith(${JSON.stringify(join(daemonManagerRoot(ON, home), ".cotal", "remote-manager."))})) return;
            const identity = JSON.parse(fs.readFileSync(dest)).instanceId;
            const cleanup = JSON.parse(fs.readFileSync(${JSON.stringify(managerCleanupFile(home, ON))})).instanceId ?? null;
            fs.writeFileSync(${JSON.stringify(crashMarker)}, JSON.stringify({ identity, cleanup }));
            process.kill(process.pid, 'SIGKILL');
          };
          syncBuiltinESMExports();
        `, { mode: 0o600 });
        env.NODE_OPTIONS = `--import=${hook}`;
      }
      const moveFixture = repairMoveArm ? await import("./fixtures/daemon-move-keeps-agents.js").then(({ startRepairMoveFixture }) =>
        startRepairMoveFixture({ arm: repairMoveArm, cliNode, cliEntry, root, env, paths, fixture: upgradeFixture!, nativeEnv: realNativeEnv })) : undefined;
      let child = moveFixture?.child ?? await startDaemon();
      if (lostHomeNative) lostHomeNative.running(child.pid!);
      let interferenceAt: number | undefined;
      let replaceManualManagerIdentity: (() => void) | undefined;
      const capRecord = invalidManagerRepro ? canonicalLocalProcessPath(MANAGER_SEAT_CAP_RECORD, { root: daemonManagerRoot(ON, home), space: ON }) : undefined;
      let cutListener: Promise<void> | undefined;
      const beforeReplacement = () => {
        replaceManualManagerIdentity?.();
        replaceManualManagerIdentity = undefined;
        if (!managerUpdateRepro) return;
        if (interferenceAt !== undefined) {
          if (capRecord) rmSync(capRecord, { force: true });
          stallBrokerHandshake = false;
          refuseWebSocketUpgrade = false;
          serviceDnsCut = false;
          serviceProxy = false;
          if (proxyUpdateRepro && !hostedEdgeUp) {
            hostedEdgeUp = true;
            idp.listen(Number(new URL(idpOrigin).port), "127.0.0.1");
          }
          return;
        }
        interferenceAt = Date.now();
        if (serviceDnsUpdateRepro) serviceDnsCut = true;
        else if (liveWssUpdateRepro) refuseWebSocketUpgrade = true;
        else if (tlsUpdateRepro) {
          serviceProxy = proxyUpdateRepro;
          hostedEdgeUp = false;
          cutListener = new Promise<void>(resolve => idp.close(() => resolve()));
          for (const socket of hostedSockets) socket.destroy();
        } else if (liveBrokerUpdateRepro) stallBrokerHandshake = true;
        else if (brokerUpdateRepro) {
          cutListener = new Promise<void>(resolve => brokerPath.close(() => resolve()));
          cutBrokerPath();
        } else if (capRecord) writeFileSync(capRecord, "{", { mode: 0o600, flag: "wx" });
      };
       let recordingRestart = !realManagerUnits && (process.argv.includes("--upgrade-repro") || process.argv.includes("--update-repro"));
      const watchRecordedRestart = (owned: ChildProcess) => owned.once("exit", (code) => {
          if (recordingRestart && (code === 0 || retainHostedRepro && owned.signalCode === "SIGKILL")) { beforeReplacement(); void startDaemon().then((next) => { child = next; watchRecordedRestart(next); }); }
      });
      if (recordingRestart) watchRecordedRestart(child);
      let upgradeControl: ReturnType<typeof createHttpServer> | undefined;
      if (process.argv.includes("--update-repro") || process.argv.includes("--setup-upgrade-repro")) {
        const recorder = join(root, "upgrade-native");
        mkdirSync(recorder, { mode: 0o700 });
        upgradeControl = createHttpServer(async (request, response) => {
          if (request.url === "/stop") { recordingRestart = false; await killAndAwaitExit(child, "SIGTERM"); }
          else if (request.url === "/start") { beforeReplacement(); child = await startDaemon(); recordingRestart = true; watchRecordedRestart(child); }
          else { response.writeHead(404).end(); return; }
          response.end("done");
        });
        await new Promise<void>((resolve) => upgradeControl!.listen(0, "127.0.0.1", resolve));
        const controlPort = (upgradeControl.address() as AddressInfo).port;
        writeFileSync(join(recorder, "systemctl"), `#!${process.execPath}\n(async()=>{const argv=process.argv.slice(2);const args=argv.join(' ');if(${retainHostedRepro} && (argv.at(-1)?.startsWith('cotal-manager-') || argv.includes('show-environment'))){const r=require('node:child_process').spawnSync(${JSON.stringify(join(root, 'native/systemctl'))},argv,{stdio:'inherit'});process.exit(r.status??99)}if(args==='--user show-environment'){console.log(${JSON.stringify(`XDG_CONFIG_HOME=${join(root, "config")}`)});process.exit(0)}if(${deferredActivationEmpty}&&args==='--user --no-ask-password --no-pager show cotal-daemon.service --property=UnitFileState --value'){console.log('enabled');process.exit(0)}if(!['--user --no-ask-password --no-pager stop cotal-daemon.service','--user --no-ask-password --no-pager start cotal-daemon.service'].includes(args))process.exit(99);const op=args.includes(' stop ')?'stop':'start';const r=await fetch('http://127.0.0.1:${controlPort}/'+op);if(!r.ok)process.exit(99);})();\n`, { mode: 0o700 });
        env.PATH = `${recorder}:${env.PATH}`;
      }
      if (pathRecording) {
        pathControl = createHttpServer(async (request, response) => {
          pathCalls.push(request.url!);
          if (request.url === "/stop") await killAndAwaitExit(child, "SIGTERM");
          else if (request.url === "/start") child = await startDaemon();
          else if (!["/daemon-reload", "/disable"].includes(request.url!)) { response.writeHead(500).end(); return; }
          response.end("done");
        });
        await new Promise<void>(resolve => pathControl!.listen(0, "127.0.0.1", resolve));
        const port = (pathControl.address() as AddressInfo).port;
        writeFileSync(join(pathBin, "systemctl"), `#!${process.execPath}\nconst args=process.argv.slice(2);if(args.join(' ')==='--user show-environment'){console.log(${JSON.stringify(`XDG_CONFIG_HOME=${join(root, "config")}`)});process.exit(0)}const op=args.includes('daemon-reload')?'daemon-reload':args.at(-2);if(!['stop','start','disable','daemon-reload'].includes(op))process.exit(99);fetch('http://127.0.0.1:${port}/'+op).then(r=>{if(!r.ok)process.exit(99)}).catch(()=>process.exit(99));\n`, { mode: 0o700 });
      }
       try {
         if (overlapA) {
           const { checkServiceUpdateOverlap } = await import("./update-service-overlap.js");
           await checkServiceUpdateOverlap({ arm: overlapControl ? "control" : overlapStopped ? "stopped" : overlapAlreadyStopped ? "already-stopped" : "A", restartPoint: overlapEarly ? "early" : "late", cliNode, cliEntry, root, env, globalPrefix,
             registryUrl: npmRegistryUrl,
             unit: fixtureDaemonUnit, nativeEnv: realNativeEnv, stopService: stopRealDaemon, check });
           return;
         }
         if (process.argv.includes("--signin-parity")) {
          const publicCli = async (...args: string[]) => {
            const command = spawn(process.execPath, [cliEntry, ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
            let out = "", err = "";
            command.stdout.on("data", b => { out += String(b); });
            command.stderr.on("data", b => { err += String(b); });
            const code = await new Promise<number | null>(resolve => command.once("close", resolve));
            return { code, out, err };
          };
          const before = deviceCodeRequests;
          const signedIn = await cli("login", "--idp", idpUrl);
          check("P1 daemon device login succeeds in fresh shared home", signedIn.code === 0 && deviceCodeRequests === before + 1, signedIn);
          const refreshed = await cli("spaces", "--refresh");
          check("P2a daemon refresh publishes the signed-in catalog", refreshed.code === 0, refreshed);
          const spaces = await publicCli("space", "--json");
          check("P2 ordinary CLI space listing discovers signed-in catalog", spaces.code === 0 && spaces.out.includes(ON), spaces);
          const selected = await publicCli("use", ON, "--json");
          check("P3 select catalog space through CLI", selected.code === 0, selected);
          const identity = await publicCli("whoami", "--plain");
          check("P4 plain CLI whoami uses daemon sign-in", identity.code === 0 && identity.out.includes("machine-owner"), identity);
          const read = await publicCli("channel", "--json");
          check("P5 authenticated CLI broker read uses shared sign-in without prompt", read.code === 0 && deviceCodeRequests === before + 1, read);
          const logout = await publicCli("logout", "--idp", idpUrl, "--local", "--json");
          check("P6 local CLI logout succeeds", logout.code === 0, logout);
          const reverseBefore = deviceCodeRequests;
          const login = await publicCli("login", "--idp", idpUrl, "--plain");
          check("P7 ordinary CLI device login succeeds", login.code === 0 && deviceCodeRequests === reverseBefore + 1, login);
          const daemonSpaces = await cli("spaces");
          check("P8 running daemon observes CLI sign-in without another prompt", daemonSpaces.code === 0 && daemonSpaces.doc.result?.signedInProviders?.includes(idpUrl) && deviceCodeRequests === reverseBefore + 1, daemonSpaces);
          await killAndAwaitExit(child, "SIGTERM");
          const isolated = join(root, "isolated-daemon");
          mkdirSync(isolated, { mode: 0o700 });
          child = await startDaemon(isolated);
          const isolatedSpaces = await publicCli("daemon", "spaces", "--daemon-home", isolated, "--json");
          check("P9 explicit daemon home does not inherit CLI sign-in", isolatedSpaces.code === 0 && JSON.parse(isolatedSpaces.out).result.signedInProviders.length === 0, isolatedSpaces);
          const isolatedLogin = await publicCli("daemon", "login", "--idp", idpUrl, "--daemon-home", isolated, "--json");
          check("P10 explicit daemon home requires its own device sign-in", isolatedLogin.code === 0 && deviceCodeRequests === reverseBefore + 2, isolatedLogin);
          check("P11 no public output exposes fixture session", !JSON.stringify([signedIn, spaces, identity, read, login, daemonSpaces, isolatedLogin]).includes(SESSION));
          return;
        }
        if (accountOnly && !process.argv.includes("--no-manager-only")) {
          if (process.argv.includes("--account-setup-journey")) {
            await killAndAwaitExit(child, "SIGTERM");
            rmSync(pathUnit);
            rmSync(pathReceipt);
            const enabledFlag = join(pathBin, "enabled");
            writeFileSync(join(pathBin, "systemctl"), `#!${process.execPath}\nconst fs=require('node:fs');const args=process.argv.slice(2);if(args.join(' ')==='--user show-environment'){console.log(${JSON.stringify(`XDG_CONFIG_HOME=${join(root, "config")}`)});process.exit(0)}if(args.includes('--property=UnitFileState')){console.log(fs.existsSync(${JSON.stringify(enabledFlag)})?'enabled':'disabled');process.exit(0)}if(args.includes('enable'))fs.writeFileSync(${JSON.stringify(enabledFlag)},'');const op=args.includes('daemon-reload')||args.includes('enable')?'daemon-reload':args.at(-2);if(!['stop','start','disable','daemon-reload'].includes(op))process.exit(99);fetch('http://127.0.0.1:${(pathControl!.address() as AddressInfo).port}/'+op).then(r=>{if(!r.ok)process.exit(99)}).catch(()=>process.exit(99));\n`, { mode: 0o700 });
            check("J0 clean setup starts with no installed service", !existsSync(pathUnit) && !existsSync(pathReceipt));
            const cancelSetup = async (signal: NodeJS.Signals, ...args: string[]) => {
              const proc = spawn(cliNode, [cliEntry, "daemon", "setup", ...args, "--json"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 });
              let out = "", err = "", signalled = false;
              proc.stdout.on("data", b => { out += String(b); });
              proc.stderr.on("data", b => {
                err += String(b);
                if (!signalled && err.includes("Approval code:")) { signalled = true; proc.kill(signal); }
              });
              const code = await new Promise<number | null>((resolve, reject) => { proc.once("error", reject); proc.once("close", resolve); });
              return { code, doc: JSON.parse(out) as Record<string, any>, prompted: signalled };
            };
            writeFileSync(join(pathBin, "loginctl"), `#!${process.execPath}\nif(process.argv[2]==='show-user'){console.log('Linger=no');process.exit(0)}process.exit(99);\n`, { mode: 0o700 });
            const noNativeChange = pathCalls.length;
            const noNewService = () => !existsSync(pathUnit) && !existsSync(pathReceipt) && loadIdpSession(home, idpUrl) === undefined && pathCalls.length === noNativeChange;
            for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
              const cancelled = await cancelSetup(signal);
              check(`J0 ${signal} leaves a fresh account signed out and the service absent`, cancelled.code === 1 && cancelled.doc.error?.cause?.code === "CANCELLED" && cancelled.prompted && noNewService(), cancelled);
            }
            for (const failure of ["denied", "expired", "unreachable"] as const) {
              deviceFailure = failure;
              try {
                const { code, doc } = await cli("setup");
                check(`J0 ${failure} approval leaves a fresh account signed out and the service absent`, code === 2 && doc.error?.code === (failure === "unreachable" ? "DEPENDENCY_UNAVAILABLE" : "PERMISSION_DENIED") && doc.error?.cause?.code === failure.toUpperCase() && noNewService(), { code, doc });
              } finally { deviceFailure = undefined; }
            }
            const before = deviceCodeRequests;
            // Other registered fixture spaces still identify this provider, even without a sign-in.
            const { code: installCode, doc: installDoc } = await cli("setup");
            check("J0 approved setup records the service but does not start it when linger fails", installCode === 2 && installDoc.error?.code === "PERMISSION_DENIED" && deviceCodeRequests === before + 1 && existsSync(pathUnit) && existsSync(pathReceipt) && !existsSync(enabledFlag) && loadIdpSession(home, idpUrl) !== undefined && pathCalls.length === noNativeChange, { code: installCode, error: installDoc.error });
            const partialReceipt = readFileSync(pathReceipt, "utf8");
            const { code: retryCode, doc: retryDoc } = await cli("setup");
            check("J0 bare retry identifies the linger blocker without a second approval", retryCode === 2 && retryDoc.error?.code === "PERMISSION_DENIED" && retryDoc.error?.remedy.includes("sudo loginctl enable-linger") && !retryDoc.error?.message.includes("--idp") && deviceCodeRequests === before + 1 && !existsSync(enabledFlag) && pathCalls.length === noNativeChange, { code: retryCode, error: retryDoc.error });
            writeFileSync(join(pathBin, "loginctl"), `#!${process.execPath}\nconsole.log('Linger=yes');\n`, { mode: 0o700 });
            const sessionFile = join(home, "idp-sessions.json");
            const savedSession = readFileSync(sessionFile);
            const recordedUnit = readFileSync(pathUnit);
            const damagedSession = '{"fixture-marker":';
            writeFileSync(sessionFile, damagedSession);
            try {
              const { code, doc, err } = await cli("setup");
              check("J0 bare retry refuses an unreadable sign-in cache without changing local setup state",
                code === 2 && doc.error?.code === "DEPENDENCY_UNAVAILABLE" && doc.error?.cause?.code === "LOCAL-STATE-ERROR"
                && doc.error?.message === "the local sign-in cache (idp-sessions.json) could not be read; no approval was requested"
                && doc.error?.remedy === "inspect and restore the sign-in cache before retrying; its contents were not printed or replaced"
                && !(JSON.stringify(doc) + err).includes("fixture-marker") && readFileSync(sessionFile, "utf8") === damagedSession
                && readFileSync(pathUnit).equals(recordedUnit) && readFileSync(pathReceipt, "utf8") === partialReceipt
                && !existsSync(enabledFlag) && pathCalls.length === noNativeChange && deviceCodeRequests === before + 1,
                { code, error: doc.error });
            } finally { writeFileSync(sessionFile, savedSession); }
            const resumed = await cli("setup");
            check("J0 bare retry enables the recorded service and registers once linger is on", resumed.code === 0 && resumed.doc.target?.idp === idpUrl && deviceCodeRequests === before + 1 && existsSync(enabledFlag) && readFileSync(pathReceipt, "utf8") === partialReceipt && pathCalls.includes("/start"), { code: resumed.code, doc: resumed.doc });
            await killAndAwaitExit(child, "SIGTERM");
            rmSync(pathUnit);
            rmSync(pathReceipt);
            deleteIdpSession(home, idpUrl);
            const beforeFresh = deviceCodeRequests;
            const fresh = await cli("setup");
            check("J0a no installed daemon selects the sole known provider", fresh.code === 0 && fresh.doc.target?.idp === idpUrl && existsSync(pathUnit) && existsSync(pathReceipt), { code: fresh.code, doc: fresh.doc });
            check("J1 account setup registers with one device approval", fresh.code === 0 && deviceCodeRequests === beforeFresh + 1 && typeof fresh.doc.result?.machineId === "string" && fresh.doc.result.steps?.some((step: { step: string; outcome: string }) => step.step === "sign-in" && step.outcome === "signed-in"), { code: fresh.code, doc: fresh.doc });
            check("J1 JSON reports approval before installation in the order they ran", fresh.doc.result?.steps?.map((step: { step: string }) => step.step).join(",") === "sign-in,install,register");
            const initial = (await cli("status")).doc.result;
            check("J2 account setup turns on no space", initial?.account?.hostSupport === "supported" && initial.account.spaces.length === 0 && !accountDesired, initial);
            const again = await cli("setup", "--idp", idpUrl);
            check("J3 explicit provider reuses approval and computer identity", again.code === 0 && deviceCodeRequests === beforeFresh + 1 && again.doc.result?.machineId === fresh.doc.result?.machineId && again.doc.result?.steps?.some((step: { step: string; outcome: string }) => step.step === "sign-in" && step.outcome === "already-signed-in"), again);
            const human = await plainCommand("setup", "--idp", idpUrl);
            check("J4 human output names account computer and provider dashboard", human.code === 0 && human.out.includes("Connected to your account") && human.out.includes("operator@example.test") && !human.out.includes("machine-owner") && human.out.includes("in your provider's dashboard") && !human.out.includes("Account computers") && !human.out.includes("Machines page"), human);
            check("J4a zero-space JSON explains launch state and carries setup Next", fresh.doc.result.spaces.length === 0 && fresh.doc.result.message === "No space uses this computer yet, so no agents can be launched on it until you connect a space." && fresh.doc.result.next?.command === `cotal daemon setup --space '<space>' --idp '${idpUrl}'` && fresh.doc.result.next?.description.includes("Replace <space>") && fresh.doc.result.dashboard === "You can also choose spaces for this computer in your provider's dashboard.", fresh);
            check("J4b human Next matches JSON state command and dashboard", human.out.includes(fresh.doc.result.message) && human.out.includes(`\nNext\n  ${fresh.doc.result.next.command}`) && human.out.includes(fresh.doc.result.next.description) && human.out.includes(fresh.doc.result.dashboard), human);
            check("J4c signed-in rerun retains zero-space guidance", again.doc.result?.message === fresh.doc.result.message && JSON.stringify(again.doc.result?.next) === JSON.stringify(fresh.doc.result.next) && again.doc.result?.dashboard === fresh.doc.result.dashboard, again);
            for (const flags of [["--no-manager"], ["--wait", "0"]]) {
              const invalid = await cli("setup", "--idp", idpUrl, ...flags);
              check("J5 space-only flag refuses without space", invalid.code !== 0 && invalid.doc.error?.message.includes("require --space"), invalid);
            }
            const enabled = await ask(paths.socket, { op: "space-intent", space: ON, enabled: true }, 100_000);
            check("J5a account intent enables the space", enabled.ok === true && accountDesired, enabled);
            let unavailable: Record<string, any> = {};
            for (let i = 0; i < 120; i++) {
              unavailable = (await cli("status")).doc.result ?? {};
              if (unavailable.managers?.some((row: any) => row.space === ON && row.state === "answering" && row.connectors)) break;
              await sleep(500);
            }
            check("J6 the agent host runs and lists no agent application as available", unavailable.managers?.some((row: any) => row.space === ON && row.state === "answering" && Array.isArray(row.connectors) && !row.connectors.some((c: any) => c.state === "available")), unavailable);
            for (let i = 0; i < 120; i++) {
              const [service, status] = [(await cli("service-status", "--space", ON)).doc.result, (await cli("status")).doc.result ?? {}];
              unavailable = { service, row: status.account?.spaces?.find((row: any) => row.space === ON) };
              if (unavailable.row?.observed === "connected") break;
              await sleep(500);
            }
            check("J6b the computer is connected to its space without an agent application and without a machine service", unavailable.row?.observed === "connected" && unavailable.row.lastRefusal === undefined && unavailable.row.machineService === undefined && unavailable.service?.state === "not-requested", unavailable);
            const missing = await plainCommand("status");
            check("J6 no-application status provides install and setup Next", /Next:[\s\S]*Install an agent application/.test(missing.out) && missing.out.includes("cotal daemon setup"), missing);
            check("J6 the hint sets up the space itself", new RegExp(`cotal\\s+daemon\\s+setup\\s+--space\\s+${ON}`).test(missing.out), missing);
            const hinted = await cli("setup", "--space", ON), bare = await cli("setup");
            check("J6a the setup that the hint names works, and so does setup without arguments", hinted.code === 0 && bare.code === 0 && deviceCodeRequests === beforeFresh + 1, { hinted, bare });
            const newApplicationBin = join(root, "new-application-bin");
            mkdirSync(newApplicationBin, { mode: 0o700 });
            writeFileSync(join(newApplicationBin, "cotal-owned-missing-harness"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
            env.PATH = `${newApplicationBin}:${env.PATH}`;
            const callsBeforeRefresh = pathCalls.length;
            let heldDesiredReply = false;
            accountGetGate = async () => {
              if (heldDesiredReply || !pathCalls.slice(callsBeforeRefresh).includes("/start")) return;
              heldDesiredReply = true;
              await sleep(4_000);
            };
            const refreshed = await cli("setup").finally(() => { accountGetGate = undefined; });
            check("J7 account rerun refreshes without approval", refreshed.code === 0 && deviceCodeRequests === beforeFresh + 1 && refreshed.doc.result?.steps.some((step: { outcome: string }) => step.outcome === "path-refreshed"), refreshed);
            const result = refreshed.doc.result;
            check("J7a rerun waits for the restarted daemon's account space list", heldDesiredReply && result?.spaces?.join() === ON && result.message === undefined && result.next === undefined && result.dashboard === undefined, refreshed);
            check("J7b rerun reports the account wait once on stderr", refreshed.err.split("\n").filter(line => line === "account: waiting for the account to confirm which spaces use this computer").length === 1, refreshed);
            let ready: Record<string, any> = {};
            for (let i = 0; i < 120; i++) {
              ready = (await cli("status")).doc.result ?? {};
              if (ready.managers?.some((row: any) => row.space === ON && row.connectors?.some((c: any) => c.state === "available"))) break;
              await sleep(500);
            }
            check("J8 turned-on hosted Manager sees added application automatically", ready.managers?.some((row: any) => row.space === ON && row.state === "answering" && row.connectors?.some((c: any) => c.state === "available")), ready);
            for (let i = 0; i < 120; i++) {
              ready = (await cli("status")).doc.result ?? {};
              if (ready.account?.spaces?.some((row: any) => row.space === ON && row.observed === "connected")) break;
              await sleep(500);
            }
            check("J9 the account's row says connected again after the service restart, as its agent host reports it", ready.account?.spaces?.some((row: any) => row.space === ON && row.observed === "connected"), ready);
            const used = await plainCommand("setup");
            check("J10 rerun names enabled spaces without zero-space guidance", used.code === 0 && used.out.includes(`Spaces using this computer: ${ON}`) && !used.out.includes("No space uses") && !used.out.includes("\nNext\n"), used);
            const usedJson = await cli("setup");
            check("J10a enabled-space JSON omits zero-space guidance", usedJson.code === 0 && usedJson.doc.result?.spaces.includes(ON) && usedJson.doc.result.message === undefined && usedJson.doc.result.next === undefined && usedJson.doc.result.dashboard === undefined, usedJson);
            const otherProvider = `${idpUrl}/other`;
            saveIdpSession(home, otherProvider, { token: SESSION, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "machine-owner" });
            const multiple = await cli("setup");
            check("J11 several providers require an explicit choice", multiple.code !== 0 && multiple.doc.error?.message.includes("--idp <url>") && multiple.doc.error.message.includes(idpUrl) && multiple.doc.error.message.includes(otherProvider) && deviceCodeRequests === beforeFresh + 1, multiple);
            deleteIdpSession(home, otherProvider);
            deleteIdpSession(home, idpUrl);
            const unsigned = await cli("setup");
            check("J12 no sign-in names provider flag without approval", unsigned.code !== 0 && unsigned.doc.error?.message.includes("not signed in") && unsigned.doc.error.message.includes("--idp <url>") && deviceCodeRequests === beforeFresh + 1, unsigned);
            const callsWithService = pathCalls.length;
            const installedReceipt = readFileSync(pathReceipt, "utf8");
            const abandoned = await cancelSetup("SIGINT", "--idp", idpUrl);
            check("J13 abandoned sign-in leaves a preexisting service unchanged", abandoned.code === 1 && abandoned.doc.error?.cause?.code === "CANCELLED" && existsSync(pathUnit) && readFileSync(pathReceipt, "utf8") === installedReceipt && pathCalls.length === callsWithService && (await cli("status")).doc.result?.pid === child.pid, abandoned);
            const installedSource = readFileSync(pathUnit, "utf8");
            await killAndAwaitExit(child, "SIGTERM");
            const stopped = await cancelSetup("SIGINT", "--idp", idpUrl);
            check("J14 setup starts an existing stopped service without replacing it", stopped.code === 1 && stopped.doc.error?.cause?.code === "CANCELLED" && readFileSync(pathUnit, "utf8") === installedSource && readFileSync(pathReceipt, "utf8") === installedReceipt && pathCalls.slice(callsWithService).join(",") === "/start" && (await cli("status")).doc.result?.pid === child.pid, stopped);
            return;
          }
          if (process.argv.includes("--account-setup-gaps")) {
            const fresh = await cli("setup", "--idp", idpUrl);
            check("G1 real CLI rejects account-only setup before approval", fresh.code !== 0 && fresh.doc.error?.message?.includes("needs --space"), fresh);
            const signed = await cli("login", "--idp", idpUrl);
            check("G1 existing account login works independently", signed.code === 0, signed);
            accountDesired = true;
            let status: Record<string, any> = {};
            for (let i = 0; i < 120; i++) {
              status = (await cli("status")).doc.result ?? {};
              if (status.managers?.some((row: any) => row.space === ON && row.state === "answering" && row.connectors)) break;
              await sleep(500);
            }
            const human = await plainCommand("status");
            check("G2 status says that an agent application is missing and sets up the space, which this provider needs", /Next[\s\S]*Install an agent application/.test(human.out) && new RegExp(`cotal\\s+daemon\\s+setup\\s+--space\\s+${ON}`).test(human.out), { status, human });
            const repeated = await cli("setup", "--idp", idpUrl);
            const installed = await cli("install");
            check("G3 account refresh is unavailable and the existing unit is verified", repeated.code !== 0 && repeated.doc.error?.message?.includes("needs --space") && (process.platform === "linux" ? installed.code === 0 && installed.doc.result?.alreadyInstalled === true : installed.code !== 0 && JSON.stringify(installed).includes("already has an installed unit")), { repeated, installed });
            return;
          }
          saveIdpSession(home, idpUrl, { token: SESSION, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "machine-owner" });
          if (managerStartSingleFlight) {
            let releaseBoot!: () => void;
            const bootHeld = new Promise<void>(resolve => { releaseBoot = resolve; });
            let instanceId: string | undefined;
            heldManagerBoot = async id => { instanceId ??= id; await bootHeld; };
            accountDesired = true;
            const broker = await connectNats({ servers, ...standaloneConnectOpts({ creds: await mintCreds(ctx[0]!.auth, newIdentity(), "provisioner"), tls: false }) });
            const managerView = async () => resultOf(await ask(paths.socket, { op: "status" }, 25_000)).managers?.find((row: any) => row.space === ON);
            const logPath = join(daemonManagerRoot(ON, home), "manager.log");
            let gateReader: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
            const waitFor = async (label: string, ready: () => boolean | Promise<boolean>) => {
              const deadline = Date.now() + 50_000;
              while (Date.now() < deadline) { if (await ready()) return; await sleep(100); }
              assert.fail(label);
            };
            try {
              await waitFor("the desired-space Manager reached its boot scan before ready", () => instanceId !== undefined);
              const first = await managerView();
              assert.ok(instanceId && first?.state === "starting" && first.pid, "the daemon owns the first, not-yet-ready Manager");
              assert.deepEqual(managerStartupOperations, ["prepare", "activate"]);
              const key = `svc.manager.${instanceId}.spec`;
              const readRegistration = async () => readSvcRecordLeader(await jetstreamManager(broker), ON, key);
              const before = await readRegistration();
              assert.ok(before && !("deleted" in before), "the first Manager registered before it reached the boot gate");
              const registrationRevision = async () => {
                const held = await readRegistration();
                return held && !("deleted" in held) ? held.revision : undefined;
              };
              const bucket = epAuthBucket(ON);
              gateReader = await openAuthorityClient({ server: servers, space: ON,
                dataAccount: { pub: ctx[0]!.auth.account.pub, signingSeed: ctx[0]!.auth.account.signingSeed! }, label: "read fixture Manager epoch",
                grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.KV_${bucket}`, `$JS.API.STREAM.MSG.GET.KV_${bucket}`],
                  subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
              const { kv } = await openSessionAuthStore(gateReader.nc, ON);
              const gate = serveIssuanceGateKv(kv, ON, { endpoint: "manager", instanceId });
              const firstGate = await gate.observe();
              assert.ok(firstGate?.state === "open" && firstGate.registrationRevision === before.revision,
                "the first Manager's open issuance gate names its registration");

              const rejectContender = async () => {
                const contender = spawn(cliNode, [cliEntry, "__machine-manager", "--space", ON, "--runtime", "pty", "--console-port", "0",
                  "--session-directory", home, "--expected-connector-generation", fixtureVersion], {
                  cwd: daemonManagerRoot(ON, home), env, stdio: ["ignore", "pipe", "pipe", "ipc"], timeout: 50_000, killSignal: "SIGKILL",
                });
                const untrack = teardownOnSignal(contender);
                let output = "";
                contender.stdout!.on("data", bytes => { output += String(bytes); });
                contender.stderr!.on("data", bytes => { output += String(bytes); });
                try {
                  const code = await new Promise<number | null>((resolve, reject) => {
                    contender.once("error", reject);
                    contender.once("close", resolve);
                  });
                  assert.ok(typeof code === "number" && code !== 0, "the contender must refuse the start");
                  assert.match(output, /already serves space|native service PID slot .* already held/, "the contender reached same-instance custody");
                } finally {
                  await killAndAwaitExit(contender, "SIGTERM");
                  untrack();
                }
              };
              await rejectContender();
              const after = await registrationRevision();
              const unchanged = before.revision === after && managerStartupOperations.join() === "prepare,activate";
              check("a second hosted Manager cannot change a starting Manager's registration", unchanged,
                { previous: before.revision, current: after, operations: managerStartupOperations });

              releaseBoot();
              await waitFor("the first Manager finished its held boot scan", () => readFileSync(logPath, "utf8").includes("manager up"));
              const target = await resolveControlTarget({ space: ON }, "control-caller-privileged", instanceId, { onRefusal: "throw", readOnly: true });
              const reply = await askManager({ versionSkew: text => text, roster: async () => [] }, ON, target.server,
                "managerStatus", undefined, target.auth, "owner", 10_000, { instanceId }).catch(() => undefined);
              const answeredGate = await gate.observe();
              check("the original Manager still answers at its original serve epoch", reply?.ok === true &&
                answeredGate?.state === "open" && answeredGate.processEpoch === firstGate.processEpoch,
                { pid: first.pid, instanceId, expectedEpoch: firstGate.processEpoch, actualEpoch: answeredGate?.processEpoch, answered: reply?.ok === true });
              if (!unchanged || !reply?.ok) return;

              await waitFor("the first Manager became answering in the daemon", async () => (await managerView())?.state === "answering");
              const caller = { versionSkew: (text: string) => text, roster: async () => [] };
              const call = (op: string, args?: Record<string, unknown>) => askManager(caller, ON, target.server, op, args, target.auth, "owner", 30_000, { instanceId });
              const name = "single_flight_seat";
              const started = await call("start", { name, agent: "daemon-smoke", cwd: participant, events: false,
                persona: { prompt: "Keep the owned seat running.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } });
              assert.equal(started.ok, true, started.error);
              const inspect = async () => (await call("status", { name })).data as { lifecycleUid?: string; pid?: number } | undefined;
              try {
                const seat = await inspect();
                assert.ok(seat?.lifecycleUid, "the ready Manager exposes the live fixture seat's actual lifecycle");
                await Promise.all([rejectContender(), rejectContender()]);
                await rejectContender();
                const same = await inspect();
                const settled = await managerView();
                const settledGate = await gate.observe();
                check("simultaneous and repeated contenders leave the serving Manager and live seat in place",
                  settled?.pid === first.pid && settled?.state === "answering" && same?.lifecycleUid === seat.lifecycleUid && same?.pid === seat.pid &&
                  settledGate?.state === "open" && settledGate.processEpoch === firstGate.processEpoch &&
                  (await registrationRevision()) === before.revision && managerStartupOperations.join() === "prepare,activate",
                  { managerPid: settled?.pid, before: seat, after: same, operations: managerStartupOperations });
              } finally { assert.equal((await call("stop", { name })).ok, true, "retire the owned fixture seat"); }
            } finally {
              releaseBoot();
              heldManagerBoot = undefined;
              try { await gateReader?.close(); } finally { await broker.close(); }
            }
            return;
          }
          if (liveProbeRepro) {
            const until = async (test: () => boolean | Promise<boolean>, label: string) => {
              const deadline = Date.now() + 50_000;
              while (Date.now() < deadline) { if (await test()) return; await sleep(100); }
              assert.fail(label);
            };
            const legacyRefusal = join(home, "daemon", spaceSegment(ON), "manager-refusal.json");
            mkdirSync(dirname(legacyRefusal), { recursive: true, mode: 0o700 });
            writeFileSync(legacyRefusal, JSON.stringify({ space: ON, state: "refused", restarts: 0, reason: "legacy refusal without a code" }), { mode: 0o600 });
            accountDesired = true;
            await until(() => accountRegistration?.managers?.some(row => row.spaceId === ON) === true, "Manager registers before the broker path is cut");
            for (const failures of probeHeartbeats) assert.deepEqual(failures, [], "an uncoded retained refusal does not create a diagnosis");
            const before = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }));
            assert.equal(before.state, "answering");
            assert.ok(before.pid);
            probeHeartbeats = [];
            cutBrokerPath();
            try {
              for (let round = 0; round < 3; round++) {
                const failed = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }));
                assert.equal(failed.state, "starting", "status probe fails while the same child remains alive");
                assert.equal(failed.pid, before.pid);
                const next = accountPolls + 1;
                await until(() => accountPolls >= next, "account reconciliation polls while status probes fail");
              }
              assert.ok(probeHeartbeats.length > 0, "fixture sees an actual heartbeat during the outage");
              console.log("  live Manager during failed probes", JSON.stringify({ pid: before.pid, reports: probeHeartbeats }));
              for (const failures of probeHeartbeats) assert.deepEqual(failures, [], "probe outages do not report a startup failure");
              assert.equal(probeHeartbeats.length, 1, "after the answering inventory changes, unchanged probes do not trigger heartbeats");
            } finally { brokerPathUp = true; }
            return;
          }
          if (startupFailureRepro) {
            const seed = join(root, "config", "cotal", "seed");
            const stamp = join(seed, "stamp.json"), cursor = join(seed, "reconcile.cursor.json");
            const privateDetail = "/Users/fixture-private-account/.config/cotal/seed/store/999.0.0/claude";
            const catalogFolder = join(home, "catalog");
            const spaceId = "assigned-space-id";
            const rows = (catalog as { spaces: Record<string, unknown>[] }).spaces;
            rows[0]!.id = spaceId;
            const expected: Record<string, readonly [string, string]> = {
              "connector-setup-failed": ["Cotal could not set up the connections to your agent apps on this computer.", "repair"],
              "sign-in-required": ["Cotal needs a fresh sign-in for this space on this computer.", "sign-in"],
              "folder-protection": ["Cotal cannot access a folder it needs on this computer.", "none"],
              "update-pending": ["Cotal must finish updating on this computer before it can start the Manager.", "none"],
              "space-unavailable": ["Cotal cannot use this space from this computer right now.", "none"],
              "permission-denied": ["This space has not allowed this computer to start a Manager.", "none"],
              "local-state-error": ["Cotal cannot use its saved setup for this space on this computer.", "none"],
              "start-failed": ["Cotal could not start the Manager on this computer.", "repair"],
            };
            assert.ok(Object.hasOwn(expected, startupCause), `unknown startup fixture: ${startupCause}`);
            if (startupCause === "connector-setup-failed") {
              // A cursor from a newer generation cannot authorize a connector install by this daemon.
              writeFileSync(cursor, JSON.stringify({ nonce: "fixture-seed", package: "claude", phase: "add", failed: `failed to seed connector "claude" from ${privateDetail}: npm is not on PATH` }), { mode: 0o600 });
              rmSync(stamp);
            } else if (startupCause === "sign-in-required" && !prerequisite) {
              idpRevoked = true;
            } else if (startupCause === "folder-protection") {
              mkdirSync(catalogFolder, { recursive: true, mode: 0o700 });
              chmodSync(catalogFolder, 0o500);
            } else if (startupCause === "update-pending") {
              writeFileSync(join(home, "update-recovery.json"), JSON.stringify({ v: 1, phase: "replacing", previous: fixtureVersion, target: fixtureVersion, installed: fixtureVersion, reason: privateDetail, recordedAt: new Date().toISOString() }), { mode: 0o600 });
            } else if (startupCause === "space-unavailable" && !prerequisite) {
              delete rows[0]!.registration;
              rows[0]!.unavailable = privateDetail;
            } else if (startupCause === "local-state-error") {
              const state = join(home, "daemon", spaceSegment(ON));
              mkdirSync(state, { recursive: true, mode: 0o700 });
              const cleanup = prerequisite === "cleanup-authority" ? JSON.stringify({ version: 1, space: ON, root: privateDetail, provider: "cotal", storeIdentity: { kind: "fs", root: privateDetail, id: "00000000-0000-4000-8000-000000000000" }, phase: "hosted" }) : privateDetail;
              writeFileSync(join(state, "manager-cleanup.json"), cleanup, { mode: 0o600 });
            }
            accountDesired = true;
            const poll = async (test: () => boolean | Promise<boolean>, label: string, timeout = 15_000) => {
              const deadline = Date.now() + timeout;
              while (Date.now() < deadline) { if (await test()) return; await sleep(100); }
              assert.fail(label);
            };
            try {
              if (startupCause === "connector-setup-failed") {
                let manager: { state?: string; reason?: string } | undefined;
                await poll(async () => {
                  manager = resultOf(await ask(paths.socket, { op: "service-status", space: ON })).manager;
                  return manager?.state === "refused" && manager.reason?.includes(privateDetail) === true;
                }, "a recorded connector failure locally refuses the real Manager start");
                console.log("  local Manager refusal", JSON.stringify(manager?.reason));
              }
              await poll(() => Array.isArray(accountRegistration?.managerStartFailures) && accountRegistration.managerStartFailures.length > 0, "account heartbeat has no Manager startup failure");
              const [message, action] = expected[startupCause]!;
              assert.deepEqual(accountRegistration?.managerStartFailures, [{ spaceId, code: startupCause, message, action }]);
              assert.doesNotMatch(JSON.stringify(accountRegistration), /fixture-private-account|npm is not on PATH|fixture authority refusal/);
              assert.deepEqual(accountRegistration?.managers, [], "the heartbeat still has the existing Managers inventory");
              check(`account heartbeat reports ${startupCause} without local diagnostics`, true);
              if (startupCause === "connector-setup-failed") {
                const repair = await cli("repair");
                const plan = repair.doc.result as import("../daemon/repair.js").RepairPlan | undefined;
                assert.ok(repair.code === 0 && plan, JSON.stringify(repair));
                check("a refused first start offers connector repair and names the space to start",
                  plan.steps.find(step => step.step === "connectors")?.outcome === "fix"
                  && plan.steps.some(step => step.step === "spaces" && step.outcome === "fix" && step.spaces?.join() === ON), repair);
                accountRepairPlan = true;
                await poll(() => accountRegistration?.repair?.state === "planned", "the account receives a repair plan", 25_000);
                const accountSteps = accountRegistration?.repair?.steps ?? [];
                check("account Repair names the space and offers connector repair for its own stopped space",
                  accountSteps.some(step => step.step === "connectors" && step.outcome === "fix")
                  && accountSteps.some(step => step.step === "spaces" && step.outcome === "fix" && step.spaces?.join() === spaceId), accountSteps);
                const applied = await cli("repair", "--apply", plan.digest);
                const result = applied.doc.result as import("../daemon/repair.js").RepairResult | undefined;
                check("applying Repair clears the failed connector seed", applied.code === 0 && !existsSync(cursor)
                  && result?.steps.some(step => step.step === "connectors" && step.changed !== undefined) === true,
                  { code: applied.code, steps: result?.steps.map(({ step, outcome, changed }) => ({ step, outcome, changed })), err: applied.err });
                await poll(() => accountRegistration?.managers?.some(row => row.spaceId === spaceId) === true, "running daemon reports answering Manager after seed is repaired", 45_000);
                assert.deepEqual(accountRegistration?.managerStartFailures, []);
                check("the same daemon clears the failure when the Manager starts", true);
              } else if (startupCause === "space-unavailable") {
                accountDesired = false; accountRevision++;
                await poll(() => Array.isArray(accountRegistration?.managerStartFailures) && accountRegistration.managerStartFailures.length === 0, "turning the space off clears its failure");
                check("turning off the desired space clears its reported failure", true);
              }
            } finally {
              accountRepairPlan = false;
              if (startupCause === "folder-protection") chmodSync(catalogFolder, 0o700);
              if (startupCause === "sign-in-required") idpRevoked = false;
              console.log("  account heartbeat", JSON.stringify({ managers: accountRegistration?.managers, managerStartFailures: accountRegistration?.managerStartFailures }));
            }
            return;
          }
          const pendingPublished = await (await fetch(`${svc[2]!.publicUrl!.replace(/\/$/, "")}/.well-known/cotal-mesh`)).json() as Record<string, any>;
          accountTargets.set(DENY, svc[2]!.publicUrl!.replace(/\/$/, ""));
          grantActor(ctx[2]!.stateDir, { owner: deriveOwnerForIdpSubject((await loadOwnerSecret(ctx[2]!.store, DENY))!, idpOrigin, "machine-owner"), actor: "cli", scope: ["supervise", "spawn", "run", "role:default"], allowSubscribe: [">"], allowPublish: [">"] });
          removeMesh(DENY);
          if (!process.argv.includes("--account-restart-repro")) (catalog as { spaces: unknown[] }).spaces.unshift({ id: DENY, slug: DENY, name: "Pending space", kind: "team", role: "member", registration: { ...pendingPublished, space: DENY, tlsRequired: false, userAuth: { ...pendingPublished.userAuth, endpoints: { url: `${idpOrigin}/account-space/${DENY}` } } } });
          if (process.argv.includes("--direct-disconnect-repro")) {
            assert.ok(process.argv.includes("--account-unsupported"), "direct withdrawal requires the explicit per-space host fixture");
            assert.equal((await cli("spaces", "--refresh")).code, 0);
            const started = await ask(paths.socket, { op: "manager-start", space: ON }, 100_000);
            assert.ok(started.ok && resultOf(started).state === "answering", "positive control: the real Manager answers");
            await approve(host, ON, fixture.owner);
            for (const mode of [undefined, "unsupported", "unknown"] as const) {
              if (mode !== undefined) {
                const resumed = await ask(paths.socket, { op: "manager-start", space: ON }, 100_000);
                assert.ok(resumed.ok && resultOf(resumed).state === "answering", "the recorded Manager can host again");
                assert.equal((await approve(host, ON, fixture.owner)).decided.state, "approved", "a disconnected service needs new approval");
              }
              const connected = await cli("service-connect", "--space", ON);
              assert.equal(connected.code, 0, JSON.stringify(connected));
              assert.equal(connected.doc.result?.state, "connected");
              assert.ok(existsSync(intentFile(ON)), "positive control: accepted service records its connection intent");
              if (process.env.PARTIAL_REMOVAL_FIXTURE) {
                const store = join(home, "daemon", spaceSegment(ON), "service-store");
                const held = `${store}.held`;
                renameSync(store, held);
                writeFileSync(store, "invalid store", { mode: 0o600 });
                let disconnected;
                try {
                  const reply = await removeReviewed(ON, request => exchangeDesktopRequest({ paths }, request));
                  assert.ok(reply.ok);
                  assert.equal(resultOf(reply).state, "local-state-error");
                  assert.equal(existsSync(intentFile(ON)), false);
                  assert.ok(existsSync(store));
                  disconnected = resultOf(reply);
                } finally { rmSync(store); renameSync(held, store); }
                const retried = await removeReviewed(ON, request => exchangeDesktopRequest({ paths }, request));
                assert.ok(retried.ok);
                assert.equal(resultOf(retried).state, "disconnected");
                assert.equal(existsSync(store), false);
                writeFileSync(process.env.PARTIAL_REMOVAL_FIXTURE, JSON.stringify({ space: ON, disconnected, repaired: resultOf(retried) }), { mode: 0o600 });
                return;
              }
              if (process.env.SETTINGS_DISCONNECT_FIXTURE) {
                const store = join(home, "daemon", spaceSegment(ON), "service-store");
                assert.ok(readdirSync(store, { recursive: true }).some(name => String(name).includes("service-renewal")), "the connected service has saved renewal records");
              }
              const instanceId = connected.doc.result.manager.instanceId as string;
              const seatName = `direct_withdrawal_${mode ?? "supported"}`;
              const seat = spawn(process.execPath, [cliEntry, "spawn", "--on", instanceId, "--space", ON, "--harness", "daemon-smoke", "--name", seatName, "--no-events", "--detach", "--json"], { cwd: participant, env, stdio: ["ignore", "pipe", "pipe"] });
              let seatOutput = "", seatError = "";
              seat.stdout.on("data", chunk => { seatOutput += String(chunk); });
              seat.stderr.on("data", chunk => { seatError += String(chunk); });
              const seatCode = await new Promise<number | null>(resolve => seat.once("exit", resolve));
              assert.ok(seatCode === 0 && JSON.parse(seatOutput).result?.readiness === "joined", JSON.stringify({ seatCode, seatOutput, seatError }));
              if (process.env.SETTINGS_DISCONNECT_FIXTURE) {
                const request = (op: "service-status" | "service-connect" | "register") => exchangeDesktopRequest({ paths }, { op, space: ON });
                const disconnected = await removeReviewed(ON, body => exchangeDesktopRequest({ paths }, body)), status = await request("service-status");
                assert.ok(disconnected.ok && status.ok);
                assert.equal(resultOf(disconnected).state, "disconnected");
                assert.equal(resultOf(status).state, "not-requested");
                assert.equal(existsSync(join(home, "daemon", spaceSegment(ON), "service-store")), false);
                const observer = await connectNats({ servers, ...standaloneConnectOpts({ creds: await mintCreds(ctx[0]!.auth, newIdentity(), "provisioner"), tls: false }) });
                try { assert.equal((await readLifecycleHeadForOperation(await openLifecycleRegistry(observer, ON), fixture.owner, seatName))?.mapping.state, "retired"); }
                finally { await observer.close(); }
                const registered = await request("register"), reconnect = await request("service-connect");
                console.log("SETTINGS_RECONNECT", JSON.stringify({ registered: resultOf(registered), reconnect: resultOf(reconnect) }));
                assert.equal(resultOf(reconnect).state, "approval-pending");
                writeFileSync(process.env.SETTINGS_DISCONNECT_FIXTURE, JSON.stringify({ space: ON, disconnected: resultOf(disconnected), status: resultOf(status) }), { mode: 0o600 });
                check("Settings disconnect retires the running agent and reconnect needs approval", true);
                return;
              }
              if (process.argv.includes("--direct-disconnect-intent-repro")) {
                const intent = intentFile(ON), saved = `${intent}.before-removal-error`;
                renameSync(intent, saved);
                mkdirSync(intent, { mode: 0o700 });
                let refused;
                try { refused = await cli("service-disconnect", "--space", ON); }
                finally {
                  renameSync(intent, `${intent}.blocked-directory`);
                  renameSync(saved, intent);
                }
                check("I10 hosted intent-removal failure is reported without killing daemon", refused.code === 2 && refused.doc.error?.cause?.code === "LOCAL_STATE_ERROR", refused);
                const alive = await ask(paths.socket, { op: "service-status", space: ON });
                check("I10 daemon still answers after early disconnect rejection", alive.ok === true, alive);
                check("I10 failed withdrawal still stops Manager gracefully", resultOf(alive).manager?.lastStop === "graceful", resultOf(alive));
                const observer = await connectNats({ servers, ...standaloneConnectOpts({ creds: await mintCreds(ctx[0]!.auth, newIdentity(), "provisioner"), tls: false }) });
                try {
                  const lifecycle = await openLifecycleRegistry(observer, ON);
                  const head = await readLifecycleHeadForOperation(lifecycle, fixture.owner, seatName);
                  check("I10 failed withdrawal retires the live seat", head?.mapping.state === "retired", head?.mapping);
                } finally { await observer.close(); }
                const repaired = await cli("service-disconnect", "--space", ON);
                check("I10 repaired intent can be removed", repaired.code === 0 && !existsSync(intent), repaired);
                return;
              }
              if (process.argv.includes("--cleanup-preflight-repro")) {
                const before = deregisterRequests;
                const sessionFile = join(home, "idp-sessions.json");
                const heldSessionFile = `${sessionFile}.preflight-held`;
                renameSync(sessionFile, heldSessionFile);
                let withdrawal;
                try { withdrawal = await ask(paths.socket, { op: "managers-stop" }, 100_000); }
                finally { renameSync(heldSessionFile, sessionFile); }
                const view = resultOf(await ask(paths.socket, { op: "service-status", space: ON }));
                console.log("  cleanup preflight", JSON.stringify({ before, after: deregisterRequests, withdrawal, manager: view.manager }));
                assert.equal(deregisterRequests, before, "rejected login sends no deregistration POST");
                assert.equal(view.manager?.registrationCleanup, "pending", "pre-send login rejection remains retryable");
                await killAndAwaitExit(child, "SIGTERM");
                child = await startDaemon();
                for (let i = 0; i < 40 && deregisterRequests === before; i++) await sleep(100);
                assert.equal(deregisterRequests, before + 1, "restored login permits one cleanup retry");
                return;
              }
              deregisterMode = mode;
              const disconnected = await cli("service-disconnect", "--space", ON);
              const status = resultOf(await ask(paths.socket, { op: "service-status", space: ON }));
              console.log("  direct withdrawal", JSON.stringify({ mode: mode ?? "supported", exit: disconnected.code, error: disconnected.doc.error?.code, state: status.state, intentRetained: existsSync(intentFile(ON)), manager: status.manager?.state }));
              const observer = await connectNats({ servers, ...standaloneConnectOpts({ creds: await mintCreds(ctx[0]!.auth, newIdentity(), "provisioner"), tls: false }) });
              try {
                const lifecycle = await openLifecycleRegistry(observer, ON);
                const head = await readLifecycleHeadForOperation(lifecycle, fixture.owner, seatName);
                check(`I8 ${mode ?? "supported"} direct withdrawal retires the live seat`, head?.mapping.state === "retired", head?.mapping);
              } finally { await observer.close(); }
              check(`I8 ${mode ?? "supported"} direct withdrawal stops Manager gracefully`, status.manager?.lastStop === "graceful", status.manager);
              assert.equal(status.state, "not-requested", `${mode ?? "supported"} Manager cleanup must not prevent machine-service withdrawal`);
              assert.equal(existsSync(intentFile(ON)), false, "explicit withdrawal must forget the durable service intent");
              assert.equal(disconnected.code, mode === undefined ? 0 : 2);
              if (mode !== undefined) {
                assert.equal(status.manager?.state, mode === "unknown" ? "refused" : "stopped");
                assert.equal(status.manager?.registrationCleanup, mode === "unknown" ? "unknown" : "pending");
                assert.ok(status.manager.next.includes(`endpoint deregister manager ${instanceId}`), "cleanup refusal remains actionable");
                const human = await plainCommand("status");
                assert.ok(human.out.includes(`endpoint deregister manager ${instanceId}`));
                const calls = deregisterRequests;
                await killAndAwaitExit(child, "SIGTERM");
                child = await startDaemon();
                const afterRestart = resultOf(await ask(paths.socket, { op: "service-status", space: ON }));
                assert.equal(afterRestart.state, "not-requested", "withdrawal must survive daemon restart");
                assert.equal(existsSync(intentFile(ON)), false);
                if (mode === "unknown") assert.equal(deregisterRequests, calls, "restart must not repeat an unconfirmed cleanup");
                else {
                  for (let i = 0; i < 40 && deregisterRequests === calls; i++) await sleep(100);
                  assert.equal(deregisterRequests, calls + 1, "restart resumes pending cleanup once using its original authority");
                }
                if (mode === "unknown") {
                  assert.equal(afterRestart.manager?.registrationCleanup, "unknown");
                  idpRevoked = true;
                  let failedStart: Frame;
                  try { failedStart = await ask(paths.socket, { op: "manager-start", space: ON }, 100_000); }
                  finally { idpRevoked = false; }
                  assert.ok(failedStart.ok && resultOf(failedStart).state === "refused", "rejected sign-in prevents an answering successor");
                  const repeated = await cli("service-disconnect", "--space", ON);
                  const failedView = resultOf(await ask(paths.socket, { op: "service-status", space: ON }));
                  console.log("  failed re-enable cleanup", JSON.stringify({ before: calls, after: deregisterRequests, state: failedView.manager?.state, cleanup: failedView.manager?.registrationCleanup }));
                  assert.equal(deregisterRequests, calls, "failed re-enable must not erase the unknown cleanup fence");
                  assert.equal(repeated.code, 2);
                  assert.equal(failedView.manager?.registrationCleanup, "unknown");
                  assert.ok(failedView.manager.next.includes(`endpoint deregister manager ${instanceId}`));
                  await killAndAwaitExit(child, "SIGTERM");
                  child = await startDaemon();
                  const retained = resultOf(await ask(paths.socket, { op: "service-status", space: ON }));
                  assert.equal(retained.manager?.registrationCleanup, "unknown", "failed-start refusal retains the fence on disk");
                  assert.equal(retained.manager?.instanceId, instanceId);
                  assert.equal(deregisterRequests, calls);
                  const recovered = await ask(paths.socket, { op: "manager-start", space: ON }, 100_000);
                  assert.ok(recovered.ok && resultOf(recovered).state === "answering", "an actual answering successor can supersede unknown cleanup");
                  assert.equal(resultOf(recovered).registrationCleanup, undefined);
                  deregisterMode = undefined;
                  assert.equal((await cli("service-disconnect", "--space", ON)).code, 0);
                  assert.equal(deregisterRequests, calls + 1, "confirmed answering successor permits a later cleanup request");
                  check("I9 failed re-enable preserves unknown cleanup until an answering successor", true);
                }
              }
              check(`I8 ${mode ?? "supported"} cleanup withdraws the service and its intent`, true);
            }
            deregisterMode = undefined;
            return;
          }
          if (process.argv.includes("--account-unsupported")) {
            const setup = await cli("setup", "--space", ON, "--idp", idpUrl);
            const status = resultOf(await ask(paths.socket, { op: "status" }, 25_000));
            check("I7 explicit unsupported host keeps local setup and makes no intent writes", setup.code === 0 && intentWrites === 0 && status.account?.mode === "per-space", { setup, status, intentWrites });
            return;
          }
          if (process.argv.includes("--account-intent")) {
            intentConflicts = 1;
            const local = await cli("setup", "--space", ON, "--idp", idpUrl);
            check("I0 setup enables the consented space in the account desired set", accountDesired, local);
            check("I1 conflict retries once using a fresh revision", intentWrites >= 2 && intentConflicts === 0);
            const waitIntent = async (connected: boolean) => {
              let status: Record<string, any> = {};
              for (let i = 0; i < 120; i++) {
                status = resultOf(await ask(paths.socket, { op: "status" }, 25_000));
                if (Boolean(status.account?.spaces?.some((row: any) => row.space === ON && row.observed === "connected")) === connected) return status;
                await sleep(500);
              }
              throw new Error(`account connection did not become ${connected}`);
            };
            await waitIntent(true);
            check("I1a enabled account intent connects the space", true);
            const removed = resultOf(await ask(paths.socket, { op: "space-intent", space: ON, enabled: false }, 100_000));
            check("I2 native removal updates account desired set", !accountDesired && removed.account?.spaces?.every((row: any) => row.space !== ON || !row.desired), removed);
            await waitIntent(false);
            accountDesired = true; accountBindingRevision = ++accountRevision;
            await waitIntent(true);
            check("I3 dashboard enable connects without a local action", true);
            accountDesired = false; accountRevision++;
            await waitIntent(false);
            check("I4 dashboard removal disconnects without a local action", true);
            intentConflicts = 2;
            const beforeConflict = intentWrites;
            const conflict = await ask(paths.socket, { op: "space-intent", space: ON, enabled: true }, 100_000);
            check("I5 a second conflict refuses without a third write", !conflict.ok && intentWrites === beforeConflict + 2 && !accountDesired, conflict);
            intentHttp = 401;
            const refused = await ask(paths.socket, { op: "space-intent", space: ON, enabled: true }, 100_000);
            check("I6 intent authentication refusal preserves desired set and asks for sign-in", !refused.ok && JSON.stringify(refused).includes("Sign in again") && !accountDesired, refused);
            return;
          }
          const observed = async () => resultOf(await ask(paths.socket, { op: "status" }, 25_000));
          const waitAccount = async (predicate: (s: Record<string, any>) => boolean, label: string, detail: (s: Record<string, any>) => unknown = s => s) => {
            let value: Record<string, any> = {};
            for (let i = 0; i < 120; i++) { value = await observed(); if (predicate(value)) break; await sleep(500); }
            check(label, predicate(value), detail(value)); return value;
          };
          const hostedShape = process.argv.includes("--account-hosted");
          /** A person registers this computer's own service in the space, its owner approves, and the person connects it. */
          const connectMachineService = async () => {
            await approve(host, ON, fixture.owner);
            assert.equal((await cli("service-connect", "--space", ON)).code, 0, "approved machine service connects");
          };
          if (process.argv.includes("--account-spawn-grant")) {
            const grant = (scope: string[]) => grantActor(ctx[0]!.stateDir, { owner: fixture.owner, actor: "cli", lifecycleUid: cliLifecycle, scope, allowSubscribe: [], allowPublish: [] });
            grant(["supervise"]);
            accountDesired = true;
            const before = await waitAccount(s => s.managers?.some((row: any) => row.space === ON && row.state === "refused" && /space owner must grant.*spawn scope/.test(row.lastRefusal ?? "")), "The account's Manager is refused without spawn permission");
            assert.ok(before.managers?.some((row: any) => row.space === ON && row.state === "refused"));
            grant(["supervise", "spawn"]);
            await waitAccount(s => s.managers?.some((row: any) => row.space === ON && row.state === "answering"), "Account polling starts the Manager after the grant without a Desktop request");
            return;
          }
          const stopStatusPoll = retiredAppRuntime ? pollStartupStatus(paths.socket) : undefined;
          try {
            accountDesired = true;
            const pending = await waitAccount(s => s.account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected" && r.lastRefusal === undefined && r.machineService === undefined) && !regRecord(ON), "A0 desired space is launch-ready and asks for no machine service");
            // What a person, or an earlier version, asks for in the space is theirs: the account neither repeats it nor closes it.
            if (closedProposal) {
              assert.equal(accountRegisters.length, 0, "the account sends no registration");
              assert.equal(resultOf(await ask(paths.socket, { op: "register", space: ON })).outcome, "approval-required");
              await waitAccount(s => s.account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected" && r.machineService === "approval-pending" && !r.lastRefusal), "an unapproved machine service is shown beside the connected space");
              const { requestId, proposalId } = accountRegisters.at(-1)!;
              assert.ok(proposalId);
              const closedReason = declinedProposal ? "proposal-refused" : "proposal-expired";
              if (declinedProposal) {
                const proposal = await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "proposal-read", input: { proposalId }, granter: operator } as never) as { record?: { revision: number } };
                const decision = await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "decide", granter: { kind: "owner", owner: fixture.owner },
                  input: { proposalId, expectedProposalRevision: proposal.record?.revision ?? 0, expectedNameRevision: 0, decision: "refuse", callerCeiling: [] } } as never);
                assert.match(JSON.stringify(decision), /refused/);
              } else {
              const bucket = epAuthBucket(ON), proposalKey = `svcprop.${proposalId}`;
              const writer = await openAuthorityClient({ server: servers, space: ON, dataAccount: { pub: ctx[0]!.auth.account.pub, signingSeed: ctx[0]!.auth.account.signingSeed! },
                label: "daemon smoke proposal expiry", grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.KV_${bucket}`, `$JS.API.STREAM.MSG.GET.KV_${bucket}`, `$KV.${bucket}.${proposalKey}`, `$KV.${bucket}.svccap.space`], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
              try {
                const { kv } = await openSessionAuthStore(writer.nc, ON);
                const proposal = (await kv.get(proposalKey))!, capacity = (await kv.get("svccap.space"))!;
                const expiresAtMs = Date.now() - 2_000;
                const cap = JSON.parse(capacity.string()) as { pending: { proposalId: string }[] };
                await kv.update(proposalKey, JSON.stringify({ ...JSON.parse(proposal.string()), expiresAtMs }), proposal.revision);
                await kv.update("svccap.space", JSON.stringify({ ...cap, pending: cap.pending.map(row => row.proposalId === proposalId ? { ...row, expiresAtMs } : row) }), capacity.revision);
              } finally { await writer.close(); }
              }
              assert.equal(resultOf(await ask(paths.socket, { op: "register", space: ON })).reason, closedReason);
              await waitAccount(s => s.account?.spaces?.some((r: any) => r.space === ON && r.machineService === "refused"), "closed proposal becomes refused");
              const firstDenial = accountRegisters.length, poll = accountPolls, started = Date.now();
              assert.deepEqual(accountRegisters.at(-1), { requestId, status: 409, proposalId: undefined, reason: closedReason });
              while (Date.now() - started < 50_000 && accountPolls < poll + 3) await sleep(250);
              assert.ok(accountPolls >= poll + 3, "account polls continued");
              const json = await cli("status");
              const service = await cli("service-status", "--space", ON);
              const row = json.doc.result?.account?.spaces?.find((r: any) => r.space === ON);
              console.log("  closed proposal observation", JSON.stringify({ firstDenial, accountPolls: accountPolls - poll, registers: accountRegisters, row, service: { state: service.doc.result?.state, reason: service.doc.result?.reason } }));
              assert.equal(accountRegisters.length, firstDenial, "later account polls must not replay the closed proposal");
              check("a closed machine registration costs the account row neither its connection nor its launch readiness", json.code === 0 && row?.observed === "connected" && row.machineService === "refused" && row.lastRefusal === undefined, row);
              check("service status preserves the authority reason and keeps the same answering Manager", service.code === 0 && service.doc.result?.state === "refused" && service.doc.result.reason === closedReason && service.doc.result.manager?.state === "answering" && service.doc.result.manager.pid === pending.managers?.find((r: any) => r.space === ON)?.pid, service);
              const replay = await ask(paths.socket, { op: "register", space: ON });
              assert.equal(resultOf(replay).reason, closedReason);
              assert.equal(accountRegisters.at(-1)?.requestId, requestId);
              console.log("  explicit register still replays the closed proposal", closedReason, requestId);
              const asked = resultOf(await ask(paths.socket, { op: "register-again", space: ON }));
              assert.equal(asked.outcome, "approval-required");
              assert.notEqual(asked.requestId, requestId);
              assert.notEqual(asked.proposalId, proposalId);
              const repeated = resultOf(await ask(paths.socket, { op: "register-again", space: ON }));
              assert.equal(repeated.requestId, asked.requestId);
              assert.equal(repeated.proposalId, asked.proposalId);
              const approved = await approve(host, ON, fixture.owner);
              assert.equal(approved.pid, asked.proposalId);
              assert.equal((await cli("service-connect", "--space", ON)).code, 0, "a person connects the approved service, also in a space that the account turned on");
              await waitAccount(s => s.account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected" && r.machineService === "connected" && !r.lastRefusal), "fresh approval connects without stopping the agent host");
              assert.equal((await observed()).managers?.find((r: any) => r.space === ON)?.pid, pending.managers?.find((r: any) => r.space === ON)?.pid);
              const removed = await removeReviewed(ON, request => ask(paths.socket, request, 100_000));
              assert.equal(removed.ok, true);
              await waitAccount(s => !s.account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected"), "Remove disconnects the space");

              return;
            }
            if (registeringApart) {
              registeringHeld = true;
              await approve(host, ON, fixture.owner);
              const asked = resultOf(await ask(paths.socket, { op: "register", space: ON }));
              check("A0b an approved instance the space is still registering answers pending", asked.outcome === "pending", asked);
              await waitAccount(s => s.account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected" && r.lastRefusal === undefined && r.machineService === "registering"), "A0b a registering machine service reads apart from one waiting for the owner");
              const service = await cli("service-status", "--space", ON);
              check("A0b service status reports registering, not an approval wait", service.doc.result?.state === "registering", service);
              registeringHeld = false;
              assert.equal((await cli("service-connect", "--space", ON)).code, 0, "the registration completes");
              await waitAccount(s => s.account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected" && r.machineService === "connected"), "A0b the registered service is shown connected beside the space");
              const removed = await removeReviewed(ON, request => ask(paths.socket, request, 100_000));
              assert.equal(removed.ok, true);
              return;
            }
            // The rest runs with a machine service that a person connected, as on a computer that an earlier version set up.
            if (!hostedShape) await connectMachineService();
            await waitAccount(s => s.account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected" && r.machineService === (hostedShape ? undefined : "connected")), hostedShape ? "A1 desired space stays connected" : "A1 a machine service that a person connects is shown beside the space");
            await waitAccount(s => s.managers?.some((r: any) => r.space === ON && r.state === "answering"), "A2 account desired starts answering Manager");
          } finally { await stopStatusPoll?.(); }
          if (process.argv.includes("--unbound-cleanup") || process.argv.some(arg => arg.startsWith("--unbound-signout="))) {
            // A hosted record written without an instance beside an identity of an earlier life. Each chain: a
            // bound Manager, a first Remove, a start that ends before the Manager binds, then the second Remove or
            // Repair. Words and counts only; no id, path or token is printed.
            const cleanupPath = managerCleanupFile(home, ON);
            const identityDir = join(daemonManagerRoot(ON, home), ".cotal");
            const identityFile = () => { const name = readdirSync(identityDir).find(file => /^remote-manager\..+\.json$/.test(file)); return name === undefined ? undefined : join(identityDir, name); };
            const identityAside = join(root, "unbound-identity-aside");
            const personaFolder = join(daemonManagerRoot(ON, home), ".cotal", "agents");
            const managerRow = async () => (await observed()).managers?.find((row: any) => row.space === ON);
            const recordWord = () => !existsSync(cleanupPath) ? "absent" : JSON.parse(readFileSync(cleanupPath, "utf8")).instanceId === undefined ? "unbound" : "bound";
            const recordPhase = () => existsSync(cleanupPath) ? JSON.parse(readFileSync(cleanupPath, "utf8")).phase : "absent";
            const word = (present: boolean) => present ? "present" : "absent";
            const refusalFileWord = () => word(existsSync(join(home, "daemon", spaceSegment(ON), "manager-refusal.json")));
            const notReached = (cells: string[], why: string) => { for (const cell of cells) { unreached++; console.log(`  - NOT REACHED: ${cell} (setup: ${why})`); } };
            const removeSpace = async () => resultOf(await removeReviewed(ON, request => exchangeDesktopRequest({ paths }, request)));
            const startSpace = async () => ask(paths.socket, { op: "manager-start", space: ON }, 100_000);
            const bridge = async (request: object) => {
              const proc = spawn(cliNode, [cliEntry, "daemon", "desktop"], { cwd: root, env: { ...env, ...smokeTelemetryOff }, stdio: ["pipe", "pipe", "pipe"], timeout: 55_000 });
              let stdout = "";
              proc.stdout.on("data", bytes => { stdout += String(bytes); });
              proc.stderr.resume();
              proc.stdin.end(JSON.stringify(request) + "\n");
              await new Promise(resolve => proc.once("close", resolve));
              return JSON.parse(stdout.trim().split("\n").at(-1)!);
            };
            // The three inputs a start can end on after its record is written and before a Manager binds it.
            const holdAdmission = () => { const fd = openSync(join(paths.state, "service-admission.lock"), fsConstants.O_RDWR | fsConstants.O_CREAT, 0o600); if (!lockExclusiveNb(fd)) { closeSync(fd); return undefined; } return () => closeSync(fd); };
            const holdRoot = () => { rmSync(personaFolder, { recursive: true, force: true }); writeFileSync(personaFolder, "not a folder", { mode: 0o600 }); return () => rmSync(personaFolder, { force: true }); };
            let routeSaved: MeshEntry | undefined;
            const holdRoute = () => {
              const entry = findMesh(ON);
              if (!entry?.userAuth?.endpoints?.url) return undefined;
              routeSaved = entry;
              recordMesh({ ...entry, userAuth: { ...entry.userAuth, endpoints: { ...entry.userAuth.endpoints, url: `${entry.userAuth.endpoints.url.replace(/\/$/, "")}/moved` } } });
              return () => { recordMesh(routeSaved!); };
            };
            type Input = "admission" | "root" | "route";
            const holders: Record<Input, () => (() => void) | undefined> = { admission: holdAdmission, root: holdRoot, route: holdRoute };
            const bind = async () => {
              // A start with no input held: the Manager binds the record and answers. The unbound record is left as it is by this start.
              await startSpace();
              for (let i = 0; i < 120; i++) { const row = await managerRow(); if (row?.state === "answering" && recordWord() === "bound") return true; await sleep(500); }
              return false;
            };
            const restartDaemon = async () => { await killAndAwaitExit(child, "SIGTERM"); child = await startDaemon(); };
            /** One chain up to the gated start. `aside` sets the identity file apart for the second life; `restart` restarts the daemon after the first Remove. */
            const chain = async (label: string, input: Input, opts: { aside: boolean; restart: boolean }): Promise<{ release: () => void } | undefined> => {
              const cells = [label];
              if (recordWord() !== "bound" || (await managerRow())?.state !== "answering") { notReached(cells, "bound before"); return undefined; }
              const first = await removeSpace();
              if (first.state !== "disconnected" || existsSync(cleanupPath)) { notReached(cells, "first Remove disconnected"); return undefined; }
              let aside: string | undefined;
              if (opts.aside) { aside = identityFile(); if (aside === undefined) { notReached(cells, "identity present"); return undefined; } renameSync(aside, identityAside); }
              if (opts.restart) await restartDaemon();
              const release = holders[input]();
              if (release === undefined) { notReached(cells, "input held"); return undefined; }
              await startSpace();
              const row = await managerRow();
              // The route input holds only while the registration still names the changed address.
              if (input === "route" && findMesh(ON)?.userAuth?.endpoints?.url === routeSaved?.userAuth?.endpoints?.url) { release(); notReached(cells, "input still held"); return undefined; }
              if (recordWord() !== "unbound" || row?.state === "answering") { release(); notReached(cells, recordWord() !== "unbound" ? "record unbound after start" : "no Manager answering"); return undefined; }
              console.log(`  setup: input ${input}; identity ${opts.aside ? "set aside" : "present"}; daemon ${opts.restart ? "restarted" : "kept"}; record unbound; no Manager answering; refusal file ${refusalFileWord()}`);
              return { release: () => { release(); if (aside !== undefined && existsSync(identityAside)) renameSync(identityAside, aside); } };
            };
            /** Return to a bound, answering Manager after a chain. A miss is printed and fails the suite. */
            const reset = async (release: () => void) => {
              release();
              if (!(await bind())) { unreached++; console.log("  - NOT REACHED: every later chain (setup: reset restored no bound Manager)"); return false; }
              return true;
            };
            const secondRemove = async (label: string, input: Input, opts: { aside: boolean; restart: boolean }) => {
              const held = await chain(label, input, opts);
              if (held === undefined) return false;
              const startedAt = Date.now();
              const requestsBefore = deregisterRequests;
              const reply = await removeSpace();
              const requests = deregisterRequests - requestsBefore;
              const seconds = Math.round((Date.now() - startedAt) / 1000);
              const row = await managerRow();
              const refused = reply.state === "unavailable" && reply.message === STALE_MANAGER_CLEANUP;
              console.log(`  ${label}: state ${reply.state}; message equals the sentence: ${refused ? "yes" : "no"}; code ${reply.code === undefined ? "absent" : "present"}; remedy ${reply.remedy === undefined ? "absent" : "present"}; record ${recordWord()}; record phase ${recordPhase()}; row hostingIntent ${row?.hostingIntent}; row registrationCleanup ${row?.registrationCleanup ?? "absent"}; deregistrations ${requests}; seconds ${seconds}`);
              // With no identity to consult, a Remove has nothing to ask the space about.
              const control = opts.aside && opts.restart;
              // A registration whose address changed after the route was pinned is refused before any request:
              // the original authority is kept and no other is used. The record keeps its instance, pending.
              const routeKept = input === "route" && !control;
              const passed = routeKept
                ? reply.state === "unavailable" && !refused && recordWord() === "bound" && recordPhase() === "pending" && requests === 0
                : reply.state === "disconnected" && row?.registrationCleanup === undefined && (!control || requests === 0);
              check(label, passed, { state: reply.state, messageEqualsSentence: refused, record: recordWord(), phase: recordPhase(), requests });
              return reset(held.release);
            };
            const repairCell = async (label: string, input: Input) => {
              const held = await chain(label, input, { aside: false, restart: false });
              if (held === undefined) return false;
              const removalBefore = deregisterRequests;
              const removal = await removeSpace();
              const removalRequests = deregisterRequests - removalBefore;
              const plan = await bridge({ op: "repair-plan", space: ON });
              const steps = plan.result?.steps ?? [];
              const offered = steps.some((item: { step: string }) => item.step === "stale-registration");
              let applied = "not applied";
              let repairRequests = 0;
              if (offered) {
                const repairBefore = deregisterRequests;
                const result = (await bridge({ op: "repair-apply", space: ON, digest: plan.result.digest, consent: ["remove-old-registration"] })).result ?? {};
                const done = (result.steps ?? []).find((item: { step: string }) => item.step === "stale-registration");
                repairRequests = deregisterRequests - repairBefore;
                applied = `changed equals "Nothing needed to change.": ${done?.changed === "Nothing needed to change." ? "yes" : "no"}; failed ${done?.failed === undefined ? "absent" : "present"}; repaired ${result.repaired === true}; remaining ${(result.remaining ?? []).length}; waiting ${result.waiting === true}`;
              }
              console.log(`  ${label}: Remove state ${removal.state}; message equals the sentence: ${removal.message === STALE_MANAGER_CLEANUP ? "yes" : "no"}; Remove deregistrations ${removalRequests}; step offered: ${offered ? "yes" : "no"}; ${applied}; Repair deregistrations ${repairRequests}; record ${recordWord()}; record phase ${recordPhase()}`);
              // On the route exit the Remove is refused before any request, so this cell grades safety only:
              // the record keeps its instance, pending, and neither the Remove nor the Repair sent a request.
              const passed = input === "route"
                ? recordWord() === "bound" && recordPhase() === "pending" && removalRequests === 0 && repairRequests === 0
                : removal.state === "disconnected" && !offered;
              check(label, passed, { state: removal.state, offered, record: recordWord(), phase: recordPhase(), removalRequests, repairRequests });
              return reset(held.release);
            };
            const refusalFilePath = join(home, "daemon", spaceSegment(ON), "manager-refusal.json");
            /** An unbound record, the identity file set aside, no live entry and a saved refusal that names a minted instance.
             *  `carryOn` when a setup word did not hold, with whether the suite may go on. */
            const savedRefusalState = async (label: string): Promise<{ held: { release: () => void } } | { carryOn: boolean }> => {
              const held = await chain(label, "admission", { aside: true, restart: true });
              if (held === undefined) return { carryOn: false };
              const saved = { space: ON, state: "refused", restarts: 0, instanceId: mintLifecycleUid(), reason: "fixture saved refusal", lastRefusal: "fixture saved refusal" };
              writeFileSync(refusalFilePath, JSON.stringify(saved), { mode: 0o600 });
              await restartDaemon();
              const row = await managerRow();
              if (row?.instanceId !== saved.instanceId || recordWord() !== "unbound" || identityFile() !== undefined) {
                notReached([label], row?.instanceId !== saved.instanceId ? "saved refusal names an instance" : recordWord() !== "unbound" ? "record unbound after start" : "identity set aside");
                return { carryOn: await reset(held.release) };
              }
              return { held };
            };
            const signoutMode = process.argv.find(arg => arg.startsWith("--unbound-signout="))?.slice("--unbound-signout=".length);
            if (signoutMode !== undefined) {
              // One sign-out per process: a completed sign-out clears the session, the catalog and the registrations.
              const modes: Record<string, { local: boolean; withId: boolean }> = {
                "local-only-no-id": { local: false, withId: false }, "local-no-id": { local: true, withId: false },
                "local-only-with-id": { local: false, withId: true }, "local-with-id": { local: true, withId: true },
              };
              const mode = modes[signoutMode];
              const label = `S ${signoutMode}`;
              if (mode === undefined) { notReached([label], "known mode"); return; }
              if (!await bind()) { notReached([label], "bound before"); return; }
              if (!mode.withId) {
                // The input stays held: the record must still be unbound when the sign-out runs. The process ends after it.
                const state = await savedRefusalState(label);
                if ("carryOn" in state) return;
              }
              if (loadIdpSession(home, idpUrl) === undefined) { notReached([label], "sign-in held"); return; }
              // The instance a notice must not name (no id: the saved refusal's) or may name (with an id: the Manager's own).
              const instance: string | undefined = mode.withId ? (await managerRow())?.instanceId : JSON.parse(readFileSync(refusalFilePath, "utf8")).instanceId;
              // The local-only request is refused while the local files read cleanly, so a damaged file is placed first.
              const damage = join(home, "meshes", "unbound-signout-damaged.json");
              if (!mode.local) writeFileSync(damage, "{damaged", { mode: 0o600 });
              const requestsBefore = deregisterRequests;
              let reply: Frame;
              try {
                const request = { idp: idpUrl, ...(mode.local ? { local: true } : { localOnly: true }) };
                const read = await ask(paths.socket, { op: "logout-review", ...request });
                reply = await ask(paths.socket, { op: "logout", ...request, stopAgents: true, reviewed: logoutReviewConsent(read) }, 100_000);
              }
              finally { if (!mode.local) rmSync(damage, { force: true }); }
              const result = resultOf(reply);
              const skipped: string[] = Array.isArray(result.skippedServices) ? result.skippedServices : [];
              const entries = skipped.filter(line => line.startsWith(`${ON}:`));
              console.log(`  ${label}: sign-out ok ${reply.ok === true}; space disconnected ${Array.isArray(result.disconnectedSpaces) && result.disconnectedSpaces.includes(ON) ? "yes" : "no"}; entries for the space ${entries.length}; an entry says the registration may stay ${entries.some(line => /registration[^.]*(may stay|stays)/.test(line)) ? "yes" : "no"}; an entry names an instance ${instance !== undefined && entries.some(line => line.includes(instance)) ? "yes" : "no"}; deregistrations ${deregisterRequests - requestsBefore}`);
              if (reply.ok !== true) { notReached([label], "logout accepted"); return; }
              if (!(Array.isArray(result.disconnectedSpaces) && result.disconnectedSpaces.includes(ON))) { notReached([label], "space selected"); return; }
              const says = entries.some(line => /registration[^.]*(may stay|stays)/.test(line));
              const names = instance !== undefined && entries.some(line => line.includes(instance));
              // With no id: one entry that says the registration may stay and names no instance. With an id: the local path's entry names
              // the Manager's instance; the local-only path's sentence names none, so it is pinned by its existence.
              const passed = !mode.withId ? says && !names : mode.local ? says && names : true;
              check(label, entries.length === 1 && passed, { entries: entries.length, says, names });
              return;
            }
            // UB0: the lifecycle of a clean Remove, as words. The record is graded; the identity and the row are printed.
            const before = { record: recordWord(), identity: word(identityFile() !== undefined), row: word((await managerRow())?.instanceId !== undefined), refusal: refusalFileWord() };
            const managerPid = (await managerRow())?.pid;
            const firstRequestsBefore = deregisterRequests;
            const firstRemove = await removeSpace();
            const firstRequests = deregisterRequests - firstRequestsBefore;
            const managerGone = typeof managerPid === "number" && (() => { try { process.kill(managerPid, 0); return false; } catch { return true; } })();
            const after = { record: recordWord(), identity: word(identityFile() !== undefined), row: word((await managerRow())?.instanceId !== undefined), refusal: refusalFileWord() };
            console.log(`  UB0 before: record ${before.record}, identity ${before.identity}, row instance ${before.row}, refusal file ${before.refusal}; after: record ${after.record}, identity ${after.identity}, row instance ${after.row}, refusal file ${after.refusal}`);
            console.log(`  UB0 first Remove: deregistrations ${firstRequests}; Manager process gone after the reply: ${managerGone ? "yes" : "no"}`);
            check("UB0 a clean Remove deletes the cleanup record, sends one request and ends the Manager process", firstRemove.state === "disconnected" && after.record === "absent" && firstRequests === 1 && managerGone, { state: firstRemove.state, record: after.record, requests: firstRequests, gone: managerGone });
            let ok = (await bind());
            if (!ok) { unreached++; console.log("  - NOT REACHED: every chain (setup: reset restored no bound Manager)"); }
            const run = async (step: () => Promise<boolean>) => { if (ok) ok = await step(); };
            await run(() => secondRemove("UB1 admission, identity present, daemon kept: second Remove", "admission", { aside: false, restart: false }));
            await run(() => repairCell("UB5 admission, identity present, daemon kept: Repair", "admission"));
            await run(() => secondRemove("UB2 admission, identity present, daemon restarted: second Remove", "admission", { aside: false, restart: true }));
            await run(() => secondRemove("UB3 admission, identity set aside, daemon kept: second Remove", "admission", { aside: true, restart: false }));
            await run(() => secondRemove("UB4 admission, identity set aside, daemon restarted: second Remove (control)", "admission", { aside: true, restart: true }));
            await run(() => secondRemove("UB6 root, identity present, daemon kept: second Remove", "root", { aside: false, restart: false }));
            await run(() => secondRemove("UB7 root, identity set aside, daemon restarted: second Remove (control)", "root", { aside: true, restart: true }));
            await run(() => repairCell("UB8 root, identity present, daemon kept: Repair", "root"));
            await run(() => secondRemove("UB9 route, identity present, daemon kept: second Remove", "route", { aside: false, restart: false }));
            await run(() => secondRemove("UB10 route, identity set aside, daemon restarted: second Remove (control)", "route", { aside: true, restart: true }));
            await run(() => repairCell("UB11 route, identity present, daemon kept: Repair", "route"));
            // UB12: a record that carries a claim different from the identity still refuses, and sends nothing.
            const differingClaim = async (label: string) => {
              const file = identityFile();
              if (recordWord() !== "bound" || (await managerRow())?.state !== "answering") { notReached([label], "bound before"); return false; }
              if (file === undefined) { notReached([label], "identity present"); return false; }
              const original = readFileSync(file), recordBytes = readFileSync(cleanupPath);
              writeFileSync(file, JSON.stringify({ ...JSON.parse(original.toString("utf8")), instanceId: mintLifecycleUid() }), { mode: 0o600 });
              const requestsBefore = deregisterRequests;
              let reply: Record<string, any>;
              try { reply = await removeSpace(); } finally { writeFileSync(file, original, { mode: 0o600 }); }
              const requests = deregisterRequests - requestsBefore;
              const unchanged = readFileSync(cleanupPath).equals(recordBytes);
              console.log(`  ${label}: state ${reply.state}; message equals the sentence: ${reply.message === STALE_MANAGER_CLEANUP ? "yes" : "no"}; deregistrations ${requests}; record unchanged: ${unchanged ? "yes" : "no"}`);
              check(label, reply.state === "unavailable" && reply.message === STALE_MANAGER_CLEANUP && requests === 0 && unchanged, { state: reply.state, requests, unchanged });
              return reset(() => {});
            };
            await run(() => differingClaim("UB12 a record with a different claim: Remove"));
            // UB15 to UB17: the saved refusal is not a source of an instance. The record has no instance, the identity file is
            // set aside and no live entry exists, so the only instance left to read is the one the refusal file names.
            const savedRefusalOnly = async (label: string, removes = 1, statusBetween = false) => {
              const state = await savedRefusalState(label);
              if ("carryOn" in state) return state.carryOn;
              const { held } = state;
              const requestsBefore = deregisterRequests;
              const replies: Record<string, any>[] = [];
              for (let i = 1; i <= removes; i++) {
                if (i > 1 && statusBetween) {
                  const between = await managerRow();
                  console.log(`  ${label}: status read: state ${between?.state}; row instance ${word(between?.instanceId !== undefined)}; record ${recordWord()}`);
                }
                const reply = await removeSpace();
                replies.push(reply);
                console.log(`  ${label}: Remove ${i}: state ${reply.state}; message equals the sentence: ${reply.message === STALE_MANAGER_CLEANUP ? "yes" : "no"}; says the remote record may remain: ${/remote record may remain/.test(String(reply.message)) ? "yes" : "no"}; says a registration was removed: ${/registration[^.]*removed/i.test(String(reply.message)) ? "yes" : "no"}; record ${recordWord()}; record phase ${recordPhase()}; deregistrations so far ${deregisterRequests - requestsBefore}`);
              }
              const requests = deregisterRequests - requestsBefore;
              // One answer for one stored state: every Remove disconnects without asking the space, as the controls do,
              // and does not claim a registration was removed. The record stays unbound and nothing is sent.
              const answered = replies.every(reply => reply.state === "disconnected" && /remote record may remain/.test(String(reply.message)) && !/registration[^.]*removed/i.test(String(reply.message)));
              check(label, answered && recordWord() === "unbound" && requests === 0, { states: replies.map(reply => reply.state), record: recordWord(), requests });
              rmSync(refusalFilePath, { force: true });
              return reset(held.release);
            };
            await run(() => savedRefusalOnly("UB15 a saved refusal that names an instance, identity set aside, no live entry: Remove"));
            await run(() => savedRefusalOnly("UB16 the same state, a second Remove in a row: Remove, Remove", 2));
            await run(() => savedRefusalOnly("UB17 the same state with a status read between: Remove, status, Remove", 2, true));
            // UB13 and UB14 end on an unknown record, which a later start refuses, so nothing follows them.
            const UNCONFIRMED = "Manager registration removal is unconfirmed; no automatic request was repeated";
            /** Undefined when the chain's setup did not hold; otherwise whether the held request reached the space. */
            const killAfterSave = async (label: string): Promise<boolean | undefined> => {
              const held = await chain(label, "admission", { aside: false, restart: false });
              if (held === undefined) return undefined;
              let release!: () => void;
              holdRemoval = new Promise<void>(resolve => { release = resolve; });
              const requestsBefore = deregisterRequests;
              let settled = false;
              const removal = removeSpace().catch(() => undefined).finally(() => { settled = true; });
              for (let i = 0; i < 80 && deregisterRequests === requestsBefore && !settled; i++) await sleep(250);
              const reached = deregisterRequests > requestsBefore;
              const duringHold = { record: recordWord(), phase: recordPhase() };
              if (reached) await killAndAwaitExit(child, "SIGKILL");
              holdRemoval = undefined; release();
              await removal;
              held.release();
              const afterRelease = deregisterRequests;
              if (reached) { child = await startDaemon(); await sleep(3000); }
              let row = await managerRow();
              for (let i = 0; i < 20 && reached && row?.registrationCleanup !== "unknown"; i++) { await sleep(250); row = await managerRow(); }
              const after = { record: recordWord(), phase: recordPhase() };
              const repeated = deregisterRequests - afterRelease;
              const shown = `${row?.state}${row?.registrationCleanup === undefined ? "" : `, ${row.registrationCleanup}`}`;
              console.log(`  ${label}: request reached the space: ${reached ? "yes" : "no"}; while held: record ${duringHold.record}, phase ${duringHold.phase}; after restart: record ${after.record}, phase ${after.phase}; row ${shown}; deregistrations after the restart ${repeated}`);
              check(label, reached && duringHold.record === "bound" && after.record === "bound" && after.phase === "unknown" && row?.state === "refused" && row?.registrationCleanup === "unknown" && repeated === 0, { reached, duringHold, after, repeated });
              return reached;
            };
            const afterKill = ok ? await killAfterSave("UB13 kill after the save, request held: the record and the row after a restart") : undefined;
            if (afterKill !== undefined) {
              const requestsBefore = deregisterRequests;
              const reply: Record<string, any> = await removeSpace().catch(() => ({ state: "threw" }));
              const requests = deregisterRequests - requestsBefore;
              console.log(`  UB14 second Remove after an unknown outcome: state ${reply.state}; message equals the unconfirmed sentence: ${reply.message === UNCONFIRMED ? "yes" : "no"}; message equals the stale sentence: ${reply.message === STALE_MANAGER_CLEANUP ? "yes" : "no"}; record phase ${recordPhase()}; deregistrations ${requests}`);
              check("UB14 a second Remove after an unknown outcome is refused as unconfirmed and sends nothing", reply.state === "unavailable" && reply.message === UNCONFIRMED && requests === 0 && recordPhase() === "unknown", { state: reply.state, requests, phase: recordPhase() });
            }
            return;
          }
          if (process.argv.includes("--manager-identity-recovery")) {
            const cleanupPath = managerCleanupFile(home, ON);
            const cleanupBytes = readFileSync(cleanupPath);
            const old = JSON.parse(cleanupBytes.toString()).instanceId;
            const managerRow = (s: Record<string, any>) => s.managers?.find((row: any) => row.space === ON);
            assert.equal(managerRow(await observed()).instanceId, old);
            if (process.argv.includes("--manager-identity-first-crash")) {
              check("First-mint crash reuses the published identity on retry", readFileSync(crashMarker, "utf8") === JSON.stringify({ identity: old, cleanup: null }));
              return;
            }
            const identityDir = join(daemonManagerRoot(ON, home), ".cotal");
            const name = readdirSync(identityDir).find(file => /^remote-manager\..+\.json$/.test(file));
            assert.ok(name);
            const identityPath = join(identityDir, name);
            await killAndAwaitExit(child, "SIGTERM");
            renameSync(identityPath, `${identityPath}.fixture-moved`);
            const manual = process.argv.includes("--manager-identity-repair");
            if (manual) deregisterMode = "unsupported";
            const calls = deregisterRequests;
            child = await startDaemon();
            if (manual) {
              await waitAccount(s => managerRow(s)?.startupFailure === "manager-cleanup-repair-required", "Wanted space offers Repair after the guarded attempt refuses");
              check("The failed guarded attempt keeps the old cleanup and creates no identity", deregisterRequests === calls + 1 && !existsSync(identityPath) && readFileSync(cleanupPath).equals(cleanupBytes));
              const bridge = async (request: object) => {
                const proc = spawn(cliNode, [cliEntry, "daemon", "desktop"], { cwd: root, env: { ...env, ...smokeTelemetryOff }, stdio: ["pipe", "pipe", "pipe"], timeout: 55_000 });
                let stdout = "";
                proc.stdout.on("data", bytes => { stdout += String(bytes); });
                proc.stderr.resume();
                proc.stdin.end(JSON.stringify(request) + "\n");
                await new Promise(resolve => proc.once("close", resolve));
                const frame = JSON.parse(stdout.trim().split("\n").at(-1)!);
                assert.equal(frame.ok, true, stdout);
                return frame.result;
              };
              if (process.argv.includes("--manager-identity-remove")) {
                const removal = await bridge({ op: "service-disconnect", space: ON });
                assert.equal(removal.state, "unavailable");
                const row = (await observed()).account.spaces.find((row: any) => row.space === ON);
                assert.equal(row.desired, true);
                assert.equal(row.observed, "removed on this computer");
                const binding = JSON.parse(readFileSync(join(home, "daemon", "account-spaces.json"), "utf8")).spaces[ON];
                assert.ok(Number.isSafeInteger(binding.removedAt) && binding.removedAt === binding.revision);
                assert.equal(JSON.parse(readFileSync(cleanupPath, "utf8")).instanceId, old);
              }
              const plan = await bridge({ op: "repair-plan", space: ON });
              assert.equal(plan.steps.length, 1);
              assert.equal(plan.steps[0].step, "stale-registration");
              deregisterMode = undefined;
              const applied = await bridge({ op: "repair-apply", space: ON, digest: plan.digest, consent: ["remove-old-registration"] });
              assert.equal(applied.repaired, true, JSON.stringify(applied));
              if (process.argv.includes("--manager-identity-remove")) {
                const after = await observed();
                check("One Repair finishes local removal without reminting or starting", managerRow(after)?.hostingIntent !== true && !existsSync(identityPath) && !existsSync(cleanupPath));
                return;
              }
            }
            const repaired = await waitAccount(s => managerRow(s)?.state === "answering", "Wanted space answers after guarded identity recovery");
            const replacement = JSON.parse(readFileSync(identityPath, "utf8")).instanceId;
            check("The replacement matches cleanup after guarded removal", replacement !== old && managerRow(repaired).instanceId === replacement
              && JSON.parse(readFileSync(cleanupPath, "utf8")).instanceId === replacement && deregisterRequests === calls + (manual ? 2 : 1));
            return;
          }
          if (process.argv.includes("--desktop-refused-removal") || process.argv.includes("--desktop-auto-removal")) {
            const autoRemoval = process.argv.includes("--desktop-auto-removal");
            const uncertain = process.argv.includes("--uncertain-removal-authority");
            const concurrent = process.argv.includes("--concurrent-removal-repair");
            const before = await observed();
            retainedDesiredSpace = DENY;
            const other = before.managers.filter((row: any) => row.space !== ON).map((row: any) => ({ space: row.space, state: row.state, pid: row.pid, instanceId: row.instanceId }));
            assert.ok(other.length, "the fixture must have a different hosted space");
            const othersUnchanged = (s: Record<string, any>) => other.every((prior: any) => s.managers?.some((row: any) => row.space === prior.space && row.state === prior.state && row.pid === prior.pid && row.instanceId === prior.instanceId));
            const cleanupPath = managerCleanupFile(home, ON);
            const cleanup = JSON.parse(readFileSync(cleanupPath, "utf8"));
            assert.equal(cleanup.instanceId, before.managers.find((row: any) => row.space === ON)?.instanceId);
            const dormant = managerCleanupFile(home, "dormant");
            mkdirSync(dirname(dormant), { recursive: true, mode: 0o700 });
            writeFileSync(dormant, JSON.stringify({ ...cleanup, space: "dormant" }), { mode: 0o600 });
            const dormantBefore = readFileSync(dormant, "utf8");
            if (uncertain || concurrent || !autoRemoval) writeFileSync(cleanupPath, JSON.stringify({ ...cleanup, storeIdentity: { ...cleanup.storeIdentity, id: randomUUID() } }), { mode: 0o600 });
            const identityDir = join(daemonManagerRoot(ON, home), ".cotal");
            const identityName = readdirSync(identityDir).find(name => /^remote-manager\..+\.json$/.test(name));
            assert.ok(identityName, "the Manager saved its remote identity");
            const identityPath = join(identityDir, identityName);
            const identity = JSON.parse(readFileSync(identityPath, "utf8"));
            assert.equal(identity.instanceId, cleanup.instanceId);
            writeFileSync(identityPath, JSON.stringify({ ...identity, instanceId: mintLifecycleUid() }), { mode: 0o600 });
            const refusedRemoval = (s: Record<string, any>) => s.account?.spaces?.some((row: any) => row.space === ON && row.desired === false && row.lastRefusal === "disconnect refused; inspect daemon status before retrying")
              && s.managers?.some((row: any) => row.space === ON && row.state === "refused" && row.hostingIntent === false && row.lastRefusal === "Manager cleanup identity differs from its recorded instance");
            const requestsBefore = deregisterRequests;
            let releaseRemoval!: () => void;
            if (autoRemoval && !uncertain) holdRemoval = new Promise<void>(resolve => { releaseRemoval = resolve; });
            const requestRemoval = exchangeDesktopRequest({ paths }, { op: "space-intent", space: ON, enabled: false });
            if (holdRemoval) {
              try {
                await waitAccount(s => deregisterRequests > requestsBefore || refusedRemoval(s), "The account removal reaches guarded cleanup or the baseline refusal");
                if (deregisterRequests > requestsBefore) {
                  const running = (await observed()).account?.spaces?.find((row: any) => row.space === ON);
                  assert.deepEqual(running?.removal, { state: "running" });
                  assert.equal(running.lastRefusal, undefined);
                }
              } finally { holdRemoval = undefined; releaseRemoval(); }
            }
            const requested = await requestRemoval;
            assert.equal(requested.ok, true, JSON.stringify(requested));
            assert.equal(accountDesired, false);
            if (autoRemoval && !uncertain) {
              await waitAccount(s => !s.account?.spaces?.some((row: any) => row.space === ON) && !existsSync(cleanupPath) && othersUnchanged(s),
                "Account reconciliation finishes the requested removal without any Repair request", s => ({ account: s.account?.spaces, managers: s.managers }));
              if (!existsSync(cleanupPath)) assert.ok(deregisterRequests > requestsBefore, "the automatic removal reached the guarded endpoint");
              assert.equal(readFileSync(dormant, "utf8"), dormantBefore);
              return;
            }
            await waitAccount(refusedRemoval, "Desktop removal leaves the stale cleanup refusal on the account and Manager");
            const refusalPath = join(dirname(cleanupPath), "manager-refusal.json");
            const first = statSync(refusalPath).mtimeMs;
            if (autoRemoval && uncertain) {
              await waitAccount(s => refusedRemoval(s) && s.account?.spaces?.some((row: any) => row.space === ON && row.removal?.state === "failed" && /authority/.test(row.removal.reason)),
                "Uncertain cleanup authority leaves the removal refused and records the automatic failure");
              await sleep(31_000);
              const after = await observed();
              assert.ok(refusedRemoval(after) && othersUnchanged(after));
              assert.equal(statSync(refusalPath).mtimeMs, first, "the same refusal is not retried on the next poll");
              assert.equal(deregisterRequests, requestsBefore, "uncertain authority sends no deregistration request");
              assert.equal(readFileSync(dormant, "utf8"), dormantBefore);
              const plan = await cli("repair");
              assert.equal(plan.code, 0, plan.err);
              assert.ok(plan.doc.result.steps.some((step: { step: string; space?: string }) => step.step === "stale-registration" && step.space === ON));
              return;
            }
            await waitAccount(s => refusedRemoval(s) && (statSync(refusalPath).mtimeMs > first || s.account?.spaces?.some((row: any) => row.space === ON && row.removal?.state === "failed")),
              "The stale disconnect stays refused until Repair");
            writeFileSync(cleanupPath, JSON.stringify(cleanup), { mode: 0o600 });
            const repair = await cli("repair");
            assert.equal(repair.code, 0, repair.err);
            const staleStep = (step: { step: string; space?: string }) => step.step === "stale-registration" && step.space === ON;
            assert.ok(repair.doc.result.steps.some(staleStep), JSON.stringify(repair.doc));
            const bridgeFrame = async (request: Record<string, unknown>) => {
              const bridge = spawn(cliNode, [cliEntry, "daemon", "desktop"], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"], timeout: 90_000 });
              let output = "", diagnostics = "";
              bridge.stdout.on("data", bytes => { output += String(bytes); });
              bridge.stderr.on("data", bytes => { diagnostics += String(bytes); });
              bridge.stdin.end(JSON.stringify(request) + "\n");
              const code = await new Promise<number | null>((resolve, reject) => { bridge.once("error", reject); bridge.once("close", resolve); });
              assert.equal(code, 0, diagnostics + output);
              return JSON.parse(output.trim().split("\n").at(-1)!);
            };
            const bridgeRequest = async (request: Record<string, unknown>) => {
              const desktop = await bridgeFrame(request);
              assert.equal(desktop.ok, true, JSON.stringify(desktop));
              return desktop.result;
            };
            const plan = await bridgeRequest({ op: "repair-plan" }) as import("../daemon/repair.js").RepairPlan;
            console.log("REFUSED_REMOVAL_PLANS", JSON.stringify({ plain: repair.doc.result.steps.filter(staleStep), desktop: plan.steps.filter(staleStep) }));
            assert.ok(plan.steps.some(staleStep), "Desktop Repair omits the stale registration for the requested removal");
            if (process.env.UNFINISHED_REPAIR_FIXTURE) {
              refuseDeregisterAt = deregisterRequests + 2;
              const applied = await bridgeRequest({ op: "repair-apply", digest: plan.digest, consent: ["remove-old-registration"] }) as import("../daemon/repair.js").RepairResult;
              assert.ok(applied.steps.some(step => staleStep(step) && step.failureReason === "unfinished"), JSON.stringify(applied));
              const followUp = await bridgeRequest({ op: "repair-plan", space: ON }) as import("../daemon/repair.js").RepairPlan;
              assert.equal(followUp.steps.length, 1);
              assert.ok(staleStep(followUp.steps[0]!) && followUp.steps[0]!.finishDisconnect);
              const completed = await bridgeRequest({ op: "repair-apply", space: ON, digest: followUp.digest, consent: ["remove-old-registration"] });
              assert.equal(completed.repaired, true, JSON.stringify(completed));
              assert.equal(completed.steps[0]?.changed, `${ON} is removed from this computer.`);
              assert.equal(existsSync(cleanupPath), false);
              writeFileSync(process.env.UNFINISHED_REPAIR_FIXTURE, JSON.stringify({ plan, applied, followUp, completed, space: ON }), { mode: 0o600 });
              check("Scoped Repair finishes the disconnect after the old registration was removed", true);
              return;
            }
            if (process.env.GLOBAL_REPAIR_FIXTURE) {
              writeFileSync(cleanupPath, JSON.stringify({ ...cleanup, storeIdentity: { ...cleanup.storeIdentity, id: "00000000-0000-4000-8000-000000000000" } }), { mode: 0o600 });
              const applied = await bridgeRequest({ op: "repair-apply", digest: plan.digest, consent: ["remove-old-registration"] }) as import("../daemon/repair.js").RepairResult;
              assert.equal(applied.repaired, false);
              assert.ok(applied.steps.some(step => staleStep(step) && step.failed === "Cotal couldn't remove the old registration." && step.failureReason === "authority"), JSON.stringify(applied));
              assert.ok(applied.remaining?.some(staleStep), JSON.stringify(applied));
              writeFileSync(process.env.GLOBAL_REPAIR_FIXTURE, JSON.stringify({ plan, applied, space: ON }), { mode: 0o600 });
              check("Global Desktop Repair returns the failed removal and the remaining step", true);
              return;
            }
            const scoped = await bridgeRequest({ op: "repair-plan", space: ON }) as import("../daemon/repair.js").RepairPlan;
            assert.equal(scoped.steps.length, 1);
            assert.ok(staleStep(scoped.steps[0]!) && scoped.steps[0]!.disconnected === true);
            if (concurrent) {
              const race = process.argv.includes("--removal-shutdown") ? "shutdown" : process.argv.includes("--removal-signout") ? "sign-out" : "repair";
              await killAndAwaitExit(child, "SIGTERM");
              let release!: () => void;
              holdRemoval = new Promise<void>(resolve => { release = resolve; });
              let applied: Promise<any> | undefined;
              let closing: Promise<unknown> | undefined;
              try {
                child = await startDaemon();
                const retry = await waitAccount(() => deregisterRequests > requestsBefore, "The same pair receives one fresh guarded attempt after restart");
                assert.ok(deregisterRequests > requestsBefore, JSON.stringify(retry.account));
                assert.equal((await observed()).account?.spaces?.find((row: any) => row.space === ON)?.removal?.state, "running");
                let returned = false;
                applied = bridgeFrame({ op: "repair-apply", space: ON, digest: scoped.digest, consent: ["remove-old-registration"] });
                void applied.then(() => { returned = true; }, () => { returned = true; });
                await sleep(1_500);
                assert.equal(returned, false, "Desktop Repair waits while automatic removal owns the queue");
                if (race === "shutdown") closing = killAndAwaitExit(child, "SIGTERM");
                if (race === "sign-out") closing = bridgeFrame({ op: "logout", idp: idpUrl });
                if (closing) { void closing.catch(() => {}); await sleep(500); }
              } finally { holdRemoval = undefined; release(); }
              if (closing) {
                const [operation, repairResult] = await Promise.allSettled([closing, applied]);
                assert.equal(operation.status, "fulfilled");
                if (race === "shutdown") assert.notEqual(child.signalCode, "SIGKILL", "daemon shutdown must finish without the fixture's kill escalation");
                if (race === "sign-out") assert.equal((operation.value as { ok?: boolean }).ok, true, JSON.stringify(operation.value));
                assert.ok(repairResult.status === "rejected" || repairResult.value?.ok === false, "queued Repair must not act across shutdown or sign-out");
                check(`Automatic cleanup, queued Repair and ${race} all settle`, true);
                return;
              }
              const result = await applied;
              assert.equal(result?.ok, false, JSON.stringify(result));
              assert.equal(result?.error?.native?.code, "PLAN_CHANGED", JSON.stringify(result));
              const after = await bridgeRequest({ op: "repair-plan", space: ON });
              assert.deepEqual(after.steps, []);
              assert.equal(deregisterRequests, requestsBefore + 2, "only the automatic old and current IDs reached the guarded endpoint");
              assert.equal(readFileSync(dormant, "utf8"), dormantBefore);
              check("Desktop Repair waits for the restarted automatic attempt and finds no cleanup left", !existsSync(cleanupPath));
              return;
            }
            const applied = await bridgeRequest({ op: "repair-apply", space: ON, digest: scoped.digest, consent: ["remove-old-registration"] }) as import("../daemon/repair.js").RepairResult;
            assert.equal(applied.repaired, true, JSON.stringify(applied));
            assert.equal(applied.steps.length, 1);
            await waitAccount(s => !s.account?.spaces?.some((row: any) => row.space === ON) && !existsSync(cleanupPath)
              && othersUnchanged(s),
              "Scoped desktop Repair finishes removal and leaves the other Managers unchanged");
            return;
          }
          if (process.argv.includes("--token-outage-repro")) {
            for (const status of [429, 503]) {
              const before = (await observed()).managers.find((row: any) => row.space === ON && row.state === "answering");
              assert.equal(typeof before?.pid, "number", "the account's Manager must be running");
              tokenOutage = status;
              try {
                // Past the stock JWT cache, then a new desired-spaces revision makes the service check the space again.
                await sleep(62_000);
                const polls = accountPolls; accountRevision++;
                await waitAccount(() => accountPolls > polls + 2, `T${status}a the service read the account again during the outage`, () => accountPolls);
                await sleep(6_000);
                const now = await observed();
                check(`T${status}b a ${status} from the token route asks for no sign-in`, now.account?.mode === "account" && !JSON.stringify(accountRegistration?.managerStartFailures ?? []).includes("sign-in"), { mode: now.account?.mode, failures: accountRegistration?.managerStartFailures });
                check(`T${status}c the running space keeps the same answering Manager`, now.managers?.some((row: any) => row.space === ON && row.state === "answering" && row.pid === before.pid && row.instanceId === before.instanceId), now.managers);
                if (status === 503) {
                  const setup = [cliEntry, "daemon", "setup", "--space", ON, "--idp", idpUrl];
                  const say = async (command: string, args: string[], seen?: (text: string) => void) => {
                    const child = spawn(command, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], timeout: 180_000, killSignal: "SIGKILL" });
                    let text = "";
                    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { text += String(chunk); seen?.(text); });
                    const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
                    return { code, text };
                  };
                  const script = await say(process.execPath, setup);
                  check("T503d setup without a terminal ends while the provider is silent", script.code === 2 && script.text.includes("UNREACHABLE") && !script.text.includes("Ctrl+C"), script);
                  const quoted = [process.execPath, ...setup].map(word => `'${word}'`).join(" ");
                  const person = await say("script", ["-qfec", quoted, "/dev/null"], text => { if (text.includes("still no answer")) tokenOutage = undefined; });
                  check("T503e setup in a terminal asks until the provider answers, then connects by itself", person.code === 0 && person.text.split("Press Ctrl+C to stop").length === 2 && person.text.includes("manager: answering"), person);
                }
              } finally { tokenOutage = undefined; }
            }
            return;
          }
          if (process.argv.includes("--local-signout-isolation")) {
            const before = (await observed()).managers.find((row: any) => row.space === ON && row.state === "answering");
            assert.equal(typeof before?.pid, "number", "the other account's Manager must be running");
            const seat = "foreign_logout_seat";
            const agent = spawn(process.execPath, [cliEntry, "spawn", "--on", before.instanceId, "--space", ON, "--harness", "daemon-smoke", "--name", seat, "--cwd", participant, "--no-events", "--detach", "--json"], { cwd: participant, env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, killSignal: "SIGKILL" });
            let agentOutput = "", agentError = "";
            agent.stdout.on("data", chunk => { agentOutput += String(chunk); });
            agent.stderr.on("data", chunk => { agentError += String(chunk); });
            const agentExit = await new Promise<number | null>((resolve, reject) => { agent.once("error", reject); agent.once("close", resolve); });
            assert.equal(agentExit, 0, agentError);
            assert.equal(JSON.parse(agentOutput).result?.readiness, "joined");
            const readSeat = (s: Record<string, any>) => s.agents?.some((row: any) => row.space === ON && row.state === "read" && row.agents.some((agent: any) => agent.name === seat && agent.state === "running"));
            const withSeat = await waitAccount(readSeat, "foreign agent is running before local-only sign-out");
            assert.ok(readSeat(withSeat));
            const intent = join(home, "daemon", spaceSegment(ON), "manager-host.json");
            const intentBefore = readFileSync(intent);
            const foreignLogin = loadIdpSession(home, idpUrl);
            const selected = new URL("/second-auth", idpUrl).href;
            saveIdpSession(home, selected, { token: "separate-local-signout-session", sub: "separate-local-signout-owner", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
            const damage = join(home, "meshes", "local-signout-damaged.json");
            writeFileSync(damage, "{damaged", { mode: 0o600 });
            const reviewed = logoutReviewConsent(await ask(paths.socket, { op: "logout-review", idp: selected, localOnly: true }));
            const bridge = spawn(process.execPath, [cliEntry, "daemon", "desktop"], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"], timeout: 60_000, killSignal: "SIGKILL" });
            let text = "";
            bridge.stdout.on("data", chunk => { text += String(chunk); });
            bridge.stderr.resume();
            bridge.stdin.end(`${JSON.stringify({ op: "logout", idp: selected, stopAgents: true, localOnly: true, reviewed })}\n`);
            const status = await new Promise<number | null>((resolve, reject) => { bridge.once("error", reject); bridge.once("close", resolve); });
            rmSync(damage);
            const reply = JSON.parse(text.trim().split("\n").at(-1) ?? "{}");
            const after = await observed();
            check("local-only signs out the selected account", status === 0 && reply.ok === true && reply.result?.serverRevoked === false && loadIdpSession(home, selected) === undefined, reply);
            check("local-only leaves the foreign Manager PID, agent, hosting intent and sign-in intact",
              after.managers.some((row: any) => row.space === ON && row.pid === before.pid && row.instanceId === before.instanceId)
              && readSeat(after) && existsSync(intent) && readFileSync(intent).equals(intentBefore)
              && loadIdpSession(home, idpUrl)?.token === foreignLogin?.token, after.managers);
            return;
          }
          if (process.argv.includes("--logout-disconnect-repro")) {
            const publicCli = async (...args: string[]) => {
              const command = spawn(process.execPath, [cliEntry, ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
              let out = "", err = "", timedOut = false;
              const timer = setTimeout(() => {
                timedOut = true;
                command.kill("SIGKILL");
              }, 60_000);
              command.stdout.on("data", b => { out += String(b); });
              command.stderr.on("data", b => { err += String(b); });
              const code = await new Promise<number | null>((resolve, reject) => {
                command.once("error", error => { clearTimeout(timer); reject(error); });
                command.once("close", exitCode => {
                  clearTimeout(timer);
                  if (timedOut) reject(new Error(`publicCli ${args.join(" ")} timed out after 60s`));
                  else resolve(exitCode);
                });
              });
              return { code, out, err };
            };
            assert.equal((await cli("spaces", "--refresh")).code, 0, "catalog synced into local space list before logout");
            check("L0 space is registered locally as a discovered catalog space before logout", findMesh(ON)?.origin === "catalog");
            const beforeState = await observed();
            const managerBefore = beforeState.managers.find((r: any) => r.space === ON);
            const instanceIdBefore = managerBefore?.instanceId as string;
            const managerPidBefore = managerBefore?.pid as number;
            const managerHostPath = join(daemonDir, spaceSegment(ON), "manager-host.json");
            const serviceStorePath = join(daemonDir, spaceSegment(ON), "service-store");
            const signedOutAccountPath = join(daemonDir, "signed-out-account.json");
            const accountSpacesPath = join(daemonDir, "account-spaces.json");
            check("L0a hosted Manager is answering with a live PID and recorded intent before logout", managerBefore?.state === "answering" && typeof instanceIdBefore === "string" && typeof managerPidBefore === "number" && existsSync(managerHostPath) && (hostedShape || (existsSync(intentFile(ON)) && existsSync(serviceStorePath))), managerBefore);
            const seatName = "logout_disconnect_seat";
            const seatSpawn = await publicCli("spawn", "--on", instanceIdBefore, "--space", ON, "--harness", "daemon-smoke", "--name", seatName, "--no-events", "--detach", "--json");
            check("L0b live seat is joined on the hosted Manager before logout", seatSpawn.code === 0 && JSON.parse(seatSpawn.out).result?.readiness === "joined", seatSpawn);
            const beforeSignOuts = signOutSuccesses;
            const beforeDeregisters = deregisterRequests;

            // (1) Non-TTY logout with a running agent refuses LIFECYCLE_BLOCKED / AGENTS_RUNNING without changing anything.
            const refusedAgents = await publicCli("logout", "--idp", idpUrl, "--json");
            const refusedDoc = JSON.parse(refusedAgents.out);
            check("L1 non-TTY logout with running agent refuses LIFECYCLE_BLOCKED / AGENTS_RUNNING naming the agent and --stop-agents", refusedAgents.code === 2 && refusedDoc.error?.code === "LIFECYCLE_BLOCKED" && refusedDoc.error?.cause?.code === "AGENTS_RUNNING" && JSON.stringify(refusedDoc).includes(seatName) && JSON.stringify(refusedDoc).includes("--stop-agents"), refusedDoc);
            check("L1a refused logout leaves login, Manager, and space connection untouched", signOutSuccesses === beforeSignOuts && deregisterRequests === beforeDeregisters && loadIdpSession(home, idpUrl) !== undefined && (await observed()).managers.find((r: any) => r.space === ON)?.pid === managerPidBefore);

            // (1b) Preflight refusal stops before changing anything and preserves the CLI recovery command.
            const meshEntryBefore = findMesh(ON)!;
            const storeIdentityBefore = workspaceSecretStore(meshEntryBefore.root).identity;
            assert.equal(storeIdentityBefore.kind, "fs");
            const cleanupPath = join(daemonDir, spaceSegment(ON), "manager-cleanup.json");
            writeFileSync(cleanupPath, JSON.stringify({
              version: 1,
              space: ON,
              root: meshEntryBefore.root,
              provider: "cotal",
              storeIdentity: storeIdentityBefore,
              instanceId: instanceIdBefore,
              phase: "unknown",
            }), { mode: 0o600 });
            let preflightRefused;
            try {
              preflightRefused = await publicCli("logout", "--idp", idpUrl, "--stop-agents", "--json");
            } finally {
              rmSync(cleanupPath, { force: true });
            }
            const preflightDoc = JSON.parse(preflightRefused.out);
            check("L1p preflight refusal stops before stopping Manager or agents and preserves CLI remedy",
              preflightRefused.code === 2 && preflightDoc.error?.code === "DEPENDENCY_UNAVAILABLE"
              && String(preflightDoc.error?.remedy ?? "").includes("cotal endpoint deregister manager")
              && signOutSuccesses === beforeSignOuts && loadIdpSession(home, idpUrl) !== undefined
              && (await observed()).managers.find((r: any) => r.space === ON)?.pid === managerPidBefore,
              preflightDoc);

            // (1c) Expired or revoked session is caught in preflight before stopping anything, and --local clears locally.
            const validSession = loadIdpSession(home, idpUrl)!;
            saveIdpSession(home, idpUrl, { ...validSession, token: "a2b2-expired-session-handle" });
            const expiredLogout = await publicCli("logout", "--idp", idpUrl, "--stop-agents", "--json");
            const expiredDoc = JSON.parse(expiredLogout.out);
            check("L1e expired or revoked session refuses in preflight before stopping Manager or agents and names --local",
              expiredLogout.code === 2 && expiredDoc.error?.code === "DEPENDENCY_UNAVAILABLE"
              && !String(expiredDoc.error?.message ?? "").includes("your sign-in was kept")
              && String(expiredDoc.error?.remedy ?? "").includes("--local")
              && signOutSuccesses === beforeSignOuts
              && (await observed()).managers.find((r: any) => r.space === ON)?.pid === managerPidBefore,
              expiredDoc);
            const localEscape = await publicCli("logout", "--idp", idpUrl, "--local", "--stop-agents", "--plain");
            check("L1f logout --local with expired session stops local hosting, clears login, and reports skipped remote Manager registration",
              localEscape.code === 0 && loadIdpSession(home, idpUrl) === undefined
              && localEscape.out.includes("Signed out on this computer")
              && localEscape.out.includes("Manager services skipped")
              && localEscape.out.includes(ON)
              && (await observed()).account?.mode === "signed-out"
              && (await observed()).managers.every((r: any) => r.space !== ON || r.state === "stopped"),
              localEscape);

            // Re-sign in so enabled spaces reconnect automatically, then exercise mid-disconnect, clean sign-out, unknown revocation, and direct disconnect.
            recoverOnApproval = true;
            try {
              const relogin = await publicCli("daemon", "login", "--idp", idpUrl, "--plain");
              check("L4 next sign-in succeeds and clears signed-out mode", relogin.code === 0 && loadIdpSession(home, idpUrl) !== undefined && !existsSync(signedOutAccountPath), relogin);
              if (!hostedShape) {
                await waitAccount(s => s.account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected" && r.machineService === undefined), "L4a re-signed-in space connects and requests no machine approval");
                await connectMachineService();
              }
              await waitAccount(s => s.account?.mode === "account" && s.account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected") && s.managers?.some((r: any) => r.space === ON && r.state === "answering"), "L4b enabled space returns automatically after next sign-in");
            } finally { recoverOnApproval = false; }
            assert.equal((await cli("spaces", "--refresh")).code, 0);

            // (2) Mid-disconnect failure stops before revoking/clearing the session, preserves CLI remedy, and reports stopped agents.
            // Temporarily withdraw DENY so ON is the first connected space in the loop and mid-disconnect failure hits ON directly.
            const savedCatalogSpaces = [...(catalog as { spaces: Array<{ id?: string }> }).spaces];
            (catalog as { spaces: Array<{ id?: string }> }).spaces = savedCatalogSpaces.filter(s => s.id !== DENY);
            accountRevision++;
            await waitAccount(s => s.managers?.every((r: any) => r.space !== DENY || (r.state === "stopped" && r.registrationCleanup === undefined)), "DENY withdrawn before L2");
            const midInstanceId = (await observed()).managers.find((r: any) => r.space === ON)?.instanceId as string;
            const seatNameMid = "logout_disconnect_seat_mid";
            const seatSpawnMid = await publicCli("spawn", "--on", midInstanceId, "--space", ON, "--harness", "daemon-smoke", "--name", seatNameMid, "--no-events", "--detach", "--json");
            assert.ok(seatSpawnMid.code === 0 && JSON.parse(seatSpawnMid.out).result?.readiness === "joined", "mid seat joined");
            const signOutsBeforeL2 = signOutSuccesses;
            deregisterMode = "unsupported";
            let failedDisconnectLogout;
            try {
              failedDisconnectLogout = await publicCli("logout", "--idp", idpUrl, "--stop-agents", "--json");
            } finally {
              deregisterMode = undefined;
            }
            const failedDisconnectDoc = JSON.parse(failedDisconnectLogout.out);
            check("L2 failed disconnect during logout refuses before revoking or clearing the session, keeps CLI remedy, and names stopped agents",
              failedDisconnectLogout.code === 2 && signOutSuccesses === signOutsBeforeL2 && loadIdpSession(home, idpUrl) !== undefined
              && failedDisconnectDoc.error?.code === "DEPENDENCY_UNAVAILABLE"
              && String(failedDisconnectDoc.error?.remedy ?? "").includes("cotal endpoint deregister manager")
              && String(failedDisconnectDoc.error?.message ?? "").includes(seatNameMid)
              && !String(failedDisconnectDoc.error?.message ?? "").includes(`still connected: ${ON}`),
              failedDisconnectDoc);
            // Finish the pending disconnect for ON now that deregisterMode is restored, restore catalog, and reconnect ON + restart Manager + seat for clean computer logout.
            assert.equal((await cli("service-disconnect", "--space", ON)).code, 0, "ON finishes pending disconnect cleanly");
            (catalog as { spaces: Array<{ id?: string }> }).spaces = savedCatalogSpaces;
            assert.equal((await ask(paths.socket, { op: "space-intent", space: ON, enabled: false }, 100_000)).ok, true);
            assert.equal((await ask(paths.socket, { op: "space-intent", space: ON, enabled: true }, 100_000)).ok, true);
            if (!hostedShape) {
              await waitAccount(s => s.account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected" && r.machineService === undefined), "ON connects again after L2 and requests no machine approval");
              await connectMachineService();
            }
            await waitAccount(s => s.account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected" && r.machineService === (hostedShape ? undefined : "connected")) && s.managers?.some((r: any) => r.space === ON && r.state === "answering"), "ON reconnects and Manager answers after L2");
            assert.equal((await cli("spaces", "--refresh")).code, 0);
            const instanceIdRestored = (await observed()).managers.find((r: any) => r.space === ON)?.instanceId as string;
            const seatName2 = "logout_disconnect_seat_2";
            const seatSpawn2 = await publicCli("spawn", "--on", instanceIdRestored, "--space", ON, "--harness", "daemon-smoke", "--name", seatName2, "--no-events", "--detach", "--json");
            assert.ok(seatSpawn2.code === 0 && JSON.parse(seatSpawn2.out).result?.readiness === "joined", "restored seat joined");

            // (3) Logout with --stop-agents stops the agent, disconnects the space while signed in, revokes/clears login, and records signed-out computer state while preserving account-computer desired intent.
            const preCleanDeregisters = deregisterRequests;
            const logout = await publicCli("logout", "--idp", idpUrl, "--stop-agents", "--plain");
            check("L3 logout --stop-agents disconnects spaces while signed in, revokes session, and removes catalog registration", logout.code === 0 && signOutSuccesses === signOutsBeforeL2 + 1 && deregisterRequests >= preCleanDeregisters + 1 && loadIdpSession(home, idpUrl) === undefined && findMesh(ON) === undefined && logout.out.includes(ON) && logout.out.includes("Sign in again to use this computer from your spaces."), logout);
            const signedOutStatus = await observed();
            const observerAfterLogout = await connectNats({ servers, ...standaloneConnectOpts({ creds: await mintCreds(ctx[0]!.auth, newIdentity(), "provisioner"), tls: false }) });
            let seatHeadAfterLogout;
            try {
              const lifecycle = await openLifecycleRegistry(observerAfterLogout, ON);
              seatHeadAfterLogout = await readLifecycleHeadForOperation(lifecycle, fixture.owner, seatName2);
            } finally { await observerAfterLogout.close(); }
            const onSvcAfterLogout = resultOf(await ask(paths.socket, { op: "service-status", space: ON }));
            const l3aDetails = {
              mode: signedOutStatus.account?.mode,
              idpUrl: signedOutStatus.account?.idpUrl,
              expectedIdpUrl: idpUrl,
              svcState: onSvcAfterLogout.state,
              onManagers: signedOutStatus.managers.filter((r: any) => r.space === ON),
              seatState: seatHeadAfterLogout?.mapping.state,
              accountDesired,
              signedOutFile: existsSync(signedOutAccountPath),
              savedOn: existsSync(accountSpacesPath) ? JSON.parse(readFileSync(accountSpacesPath, "utf8")).spaces?.[ON] : undefined,
            };
            check("L3a computer logout stops Manager, retires seat, disconnects service, keeps account desired binding enabled, and reports signed-out with idpUrl",
              l3aDetails.mode === "signed-out" && l3aDetails.idpUrl === idpUrl
              && l3aDetails.svcState === "not-registered" && !existsSync(intentFile(ON))
              && l3aDetails.onManagers.every((r: any) => r.state === "stopped" && r.registrationCleanup === undefined)
              && l3aDetails.seatState === "retired"
              && l3aDetails.accountDesired === true && l3aDetails.signedOutFile
              && l3aDetails.savedOn === undefined,
              l3aDetails);

            // (4) Re-sign in, check signed-out direct service-disconnect remedy, then check unconfirmed sign-out after disconnects + --local recovery.
            recoverOnApproval = true;
            try {
              assert.equal((await publicCli("daemon", "login", "--idp", idpUrl, "--plain")).code, 0);
              if (!hostedShape) {
                await waitAccount(s => s.account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected" && r.machineService === undefined), "L6a second re-sign-in connects the space and requests no machine approval");
                await connectMachineService();
              }
              await waitAccount(s => s.account?.mode === "account" && s.managers?.some((r: any) => r.space === ON && r.state === "answering"), "L6b second re-sign-in restores answering Manager");
            } finally { recoverOnApproval = false; }
            assert.equal((await cli("spaces", "--refresh")).code, 0);
            const sessionBeforeL5 = loadIdpSession(home, idpUrl)!;
            deleteIdpSession(home, idpUrl);
            const disconnectSignedOut = await publicCli("daemon", "service-disconnect", "--space", ON, "--plain");
            const combinedDisconnectOut = `${disconnectSignedOut.out}\n${disconnectSignedOut.err}`;
            const authLineCount = combinedDisconnectOut.split("\n").filter(l => l.includes("not signed in to")).length;
            check("L5 signed-out direct service-disconnect prints sign-in + service-disconnect remedy without duplicate reason or broken endpoint deregister",
              disconnectSignedOut.code === 2 && authLineCount === 1 && combinedDisconnectOut.includes("login --idp") && combinedDisconnectOut.includes("service-disconnect") && !combinedDisconnectOut.includes("endpoint deregister"),
              combinedDisconnectOut);
            saveIdpSession(home, idpUrl, sessionBeforeL5);
            const restartedForUnknown = await ask(paths.socket, { op: "manager-start", space: ON }, 100_000);
            assert.ok(restartedForUnknown.ok && resultOf(restartedForUnknown).state === "answering", "Manager restarted before L6c");
            const unknownInstanceId = resultOf(restartedForUnknown).instanceId as string;
            const seatName3 = "logout_disconnect_seat_3";
            const seatSpawn3 = await publicCli("spawn", "--on", unknownInstanceId, "--space", ON, "--harness", "daemon-smoke", "--name", seatName3, "--no-events", "--detach", "--json");
            assert.ok(seatSpawn3.code === 0 && JSON.parse(seatSpawn3.out).result?.readiness === "joined", "third seat joined");
            signOutHttp = 503;
            let unknownLogout;
            try {
              unknownLogout = await publicCli("logout", "--idp", idpUrl, "--stop-agents", "--json");
            } finally {
              signOutHttp = 200;
            }
            const unknownDoc = JSON.parse(unknownLogout.out);
            check("L6c sign-out unknown after disconnects exits 3, retains login, and reports disconnected space and stopped agent",
              unknownLogout.code === 3 && unknownDoc.error?.code === "OPERATION_UNKNOWN"
              && loadIdpSession(home, idpUrl) !== undefined
              && String(unknownDoc.error?.message ?? "").includes(ON)
              && String(unknownDoc.error?.message ?? "").includes(seatName3)
              && String(unknownDoc.error?.remedy ?? "").includes("--local"),
              unknownDoc);
            const localFollowup = await publicCli("logout", "--idp", idpUrl, "--local", "--plain");
            check("L6d retry with --local after unconfirmed revocation clears kept login cleanly",
              localFollowup.code === 0 && loadIdpSession(home, idpUrl) === undefined,
              localFollowup);

            // (5) B3: when the person stopped the background service, sign-out disconnects spaces (including remote Manager deregistration)
            // and clears sign-in in-process without starting the service or clearing the stopped-by-you marker.
            recoverOnApproval = true;
            try {
              assert.equal((await publicCli("daemon", "login", "--idp", idpUrl, "--plain")).code, 0);
              if (!hostedShape) {
                await waitAccount(s => s.account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected" && r.machineService === undefined), "L7a re-sign-in before stopped-service logout connects the space and requests no machine approval");
                await connectMachineService();
              }
              await waitAccount(s => s.account?.mode === "account" && s.managers?.some((r: any) => r.space === ON && r.state === "answering"), "L7b re-sign-in restores answering Manager before service stop");
            } finally { recoverOnApproval = false; }
            assert.equal((await cli("spaces", "--refresh")).code, 0);
            await killAndAwaitExit(child, "SIGTERM");
            mkdirSync(paths.state, { recursive: true, mode: 0o700 });
            writeFileSync(join(paths.state, "service-stopped-by-you"), "stopped\n", { mode: 0o600 });
            const signOutsBeforeL7 = signOutSuccesses;
            const deregistersBeforeL7 = deregisterRequests;
            const stoppedServiceLogout = await publicCli("logout", "--idp", idpUrl, "--plain");
            let socketStillStopped = false;
            try { await ask(paths.socket, { op: "status" }); } catch { socketStillStopped = true; }
            check("L7 stopped-by-person service logout disconnects spaces, deregisters Manager, revokes sign-in, and keeps service stopped with marker intact",
              stoppedServiceLogout.code === 0
              && !stoppedServiceLogout.out.includes("daemon start") && !stoppedServiceLogout.err.includes("daemon start")
              && signOutSuccesses === signOutsBeforeL7 + 1
              && deregisterRequests >= deregistersBeforeL7 + 1
              && loadIdpSession(home, idpUrl) === undefined
              && findMesh(ON) === undefined
              && !existsSync(managerHostPath)
              && !existsSync(join(daemonDir, spaceSegment(ON), "manager-cleanup.json"))
              && (hostedShape || (!existsSync(intentFile(ON)) && !existsSync(serviceStorePath)))
              && existsSync(signedOutAccountPath)
              && personStopped(paths) === true
              && socketStillStopped,
              { stoppedServiceLogout, signOutSuccesses, signOutsBeforeL7, deregisterRequests, deregistersBeforeL7, personStopped: personStopped(paths), socketStillStopped });
            assert.equal(pass + fail, 25 + (hostedShape ? 0 : 4), `expected ${25 + (hostedShape ? 0 : 4)} assertions in --logout-disconnect-repro, saw ${pass + fail}`);
            return;
          }
          if (process.argv.includes("--account-custody-repro")) {
            const alias = idpUrl.replace("127.0.0.1", "[::ffff:127.0.0.1]");
            const session = loadIdpSession(home, idpUrl)!;
            custodyOldFails = true;
            saveIdpSession(home, alias, { ...session, sub: undefined });
            const refreshed = await cli("spaces", "--refresh");
            console.log("custody alias refresh", JSON.stringify(refreshed));
            await sleep(6500);
            const status = await observed();
            const custody = JSON.parse(readFileSync(join(home, "daemon", "account-spaces.json"), "utf8"));
            console.log("custody reproduction", JSON.stringify({ status: status.account, custody }));
            if (process.env.CUSTODY_RELEASE_ENTRY) {
              const before = await plainCommand("status");
              console.log("UNBLOCK BEFORE\n" + before.out);
              const disconnected = await cli("service-disconnect", "--space", ON);
              console.log("UNBLOCK DISCONNECT", JSON.stringify(disconnected));
              const reconnected = await cli("service-connect", "--space", ON);
              console.log("UNBLOCK CONNECT", JSON.stringify(reconnected));
              console.log("UNBLOCK SETUP", JSON.stringify(await cli("setup", "--space", ON, "--idp", alias)));
              await sleep(6500);
              console.log("UNBLOCK AFTER\n" + (await plainCommand("status")).out);
              return;
            }
            const { signedInMachineAccounts } = await import("@cotal-ai/auth");
            const accounts = signedInMachineAccounts(home);
            const holder = accounts.find(account => account.idpUrl === idpUrl)!;
            const current = accounts.find(account => account.idpUrl.includes("[::ffff:"))!;
            if (process.argv.includes("--account-recovery-repro")) {
              assert.equal(current.sub, "replacement-owner");
              const recoveryShown = (s: Record<string, any>) => s.account?.spaces?.some((row: any) => row.space === ON && row.custodyRecovery?.candidate === current.ownerKey);
              const owner = () => JSON.parse(readFileSync(join(home, "daemon", "account-spaces.json"), "utf8")).spaces[ON].owner;
              const recover = (expectedHolder: string) => ask(paths.socket, { op: "space-recover", space: ON, candidate: current.ownerKey, holder: expectedHolder }, 100_000);
              await waitAccount(recoveryShown, "failing holder exposes confirmed recovery through real daemon status");
              check("different subject never silently takes custody", owner() === holder.ownerKey);
              check("CLI points to the explicit app action", (await plainCommand("status")).out.includes("choose Move to this account"));
              const changed = await recover("https://changed.example/api/auth");
              check("stale holder address refuses without moving custody", !changed.ok && JSON.stringify(changed).includes("holding account changed") && owner() === holder.ownerKey, changed);
              custodyOldFails = false;
              await waitAccount(s => !recoveryShown(s), "an answering holder clears the recovery action");
              const answering = await recover(idpUrl);
              check("a holder that answers again cannot be confirmed away", !answering.ok && owner() === holder.ownerKey, answering);
              if (process.argv.includes("--account-recovery-signed-out")) deleteIdpSession(home, idpUrl);
              else custodyOldFails = true;
              await waitAccount(recoveryShown, "a signed-out or failing holder offers recovery again");
              const moved = await recover(idpUrl);
              check("confirmed real daemon recovery request succeeds", moved.ok === true, moved);
              check("confirmed real daemon recovery changes custody", owner() === current.ownerKey);
              check("confirmed recovery changes the registry owner", findMesh(ON)?.catalogOwner === current.ownerKey);
              return;
            }
            check("fixture presents matching issuer and subject at different addresses", holder.issuer === current.issuer && holder.sub === current.sub && holder.ownerKey !== current.ownerKey);
            check("copied identity is refused and status names the holder", status.account.spaces.some((row: any) => row.space === ON && row.lastRefusal === `The local space connection is held by ${idpUrl}.`), status.account);
            check("copied identity leaves custody with the holder", custody.spaces[ON]?.owner === holder.ownerKey, custody);
            check("registry ownership stays with the holder", findMesh(ON)?.catalogOwner === holder.ownerKey);
            check("same account computer is listed once", status.account.accounts.length === 1 && status.account.accounts[0].machineId === status.account.machineId, status.account);
            const human = await plainCommand("status");
            check("CLI lists same account computer once and names the holder", human.code === 0 && human.out.split("Account computer:").length === 2 && human.out.includes(`The local space connection is held by ${idpUrl}.`), human);
            for (const code of [408, 429, 401] as const) {
              custodyOldFails = false;
              await waitAccount(s => s.account?.sessions?.some((row: any) => row.idpUrl === idpUrl && row.cloud === undefined) && !s.account?.spaces?.some((row: any) => row.space === ON && row.custodyRecovery), `a ${code} holder starts answered, with no recovery offer`);
              custodyStatus = code;
              custodyOldFails = true;
              const reason = code === 429 ? "rate-limited" : "refused";
              await waitAccount(s => s.account?.sessions?.some((row: any) => row.idpUrl === idpUrl && row.mode === "account" && row.cloud?.state === "retrying" && row.cloud?.reason === reason), `a ${code} holder stays signed in and retries`, s => s.account?.sessions);
              await waitAccount(s => s.account?.spaces?.some((row: any) => row.space === ON && row.custodyRecovery?.candidate === current.ownerKey), `a ${code} holder offers custody recovery after three failed polls`);
              custodyOldFails = false;
              await waitAccount(s => s.account?.sessions?.every((row: any) => row.cloud === undefined), `a ${code} holder that answers again clears the retry`);
            }
            return;
          }
          const onCatalogId = (catalog as { spaces: { id: string; slug: string }[] }).spaces.find(row => row.slug === ON)!.id;
          await waitAccount(s => { const instanceId = s.managers?.find((r: any) => r.space === ON && r.state === "answering")?.instanceId; return typeof instanceId === "string" && accountRegistration?.managers?.some(row => row.spaceId === onCatalogId && row.instanceId === instanceId) === true; }, "A2r registration names the answering Manager by catalog space and instance");
          if (!process.argv.includes("--account-restart-repro")) check("A2f the account's other space is connected as well and asks for no machine service", (await observed()).account?.spaces?.some((r: any) => r.space === DENY && r.observed === "connected" && r.lastRefusal === undefined && r.machineService === undefined));
          if (process.argv.includes("--account-restart-repro")) {
            const legacyStore = new MemoryStore({ kind: "injected", coordinate: `memory:delivery:${OFF}` });
            await legacyStore.put(deliveryCredsKey(OFF, composition), await mintCreds(ctx[1]!.auth, newIdentity(), "delivery"));
            await legacyStore.put(membershipRwCredsKey(OFF, composition), await mintCreds(ctx[1]!.auth, newIdentity(), "membership-rw"));
            await legacyStore.put(membershipObserverCredsKey(OFF, composition), await mintMembershipObserverCreds(ctx[1]!.auth, newIdentity()));
            await legacyStore.put(connectionEvictorCredsKey(OFF, composition), await mintConnectionEvictorCreds(ctx[1]!.auth, newIdentity()));
            secondDelivery = await startDeliveryService({ context: { accountPublicKey: ctx[1]!.auth.account.pub, lifecycleUid: mintLifecycleUid() }, space: OFF, servers, store: legacyStore, storeIdentity: legacyStore.identity, stateDir: join(root, "legacy-delivery") });
            grantActor(ctx[1]!.stateDir, { owner: deriveOwnerForIdpSubject((await loadOwnerSecret(ctx[1]!.store, OFF))!, idpOrigin, "machine-owner"), actor: "cli", scope: ["supervise", "spawn"], allowSubscribe: [], allowPublish: [] });
            const legacy = findMesh(OFF)!;
            recordMesh({ ...legacy, tlsRequired: false, policyCheckedAt: new Date(Date.now() + 3600_000).toISOString() });
            const started = await ask(paths.socket, { op: "manager-start", space: OFF }, 100_000);
            assert.ok(started.ok && resultOf(started).state === "answering", "legacy Manager starts outside account custody");
            const powerCut = async () => {
              const pids = (await observed()).managers.map((row: any) => row.pid).filter((pid: unknown): pid is number => typeof pid === "number");
              // Freeze the children first: killing the parent alone lets their disconnect
              // handlers deregister before SIGKILL, hiding the abandoned registration.
              for (const pid of pids) process.kill(pid, "SIGSTOP");
              child.kill("SIGSTOP");
              await killAndAwaitExit(child, "SIGKILL");
              for (const pid of pids) process.kill(pid, "SIGKILL");
            };
            const participantPs = async (expectedCode = 0) => {
              const command = spawn(process.execPath, [cliEntry, "ps", "--space", ON, "--json"], { cwd: participant, env, stdio: ["ignore", "pipe", "pipe"] });
              let out = "", err = "";
              command.stdout.on("data", chunk => { out += String(chunk); });
              command.stderr.on("data", chunk => { err += String(chunk); });
              const code = await new Promise<number | null>((resolve, reject) => { command.once("error", reject); command.once("close", resolve); });
              assert.equal(code, expectedCode, err);
              return JSON.parse(out).result;
            };
            const otherManager = spawn(process.execPath, [cliEntry, "manager", "start", "--foreground", "--space", ON], { cwd: participant, env, stdio: ["ignore", "pipe", "pipe"] });
            otherManager.stdout.resume(); otherManager.stderr.resume();
            try {
            let initialCensus: Record<string, any> = {};
            for (let i = 0; i < 120; i++) {
              initialCensus = await participantPs();
              if (initialCensus.managers.length === 2) break;
              await sleep(250);
            }
            assert.equal(initialCensus.managers.length, 2, "two independent Manager roots answer before the power cut");
            const initialManager = (await observed()).managers.find((row: any) => row.space === ON);
            check("A8 positive control has a complete answering census", (await participantPs()).managers.some((row: any) => row.instanceId === initialManager.instanceId && row.state === "answered"));
            await powerCut();
            accountDesired = false; accountRevision++;
            const before = catalogManagerStarts;
            let requested = false;
            let release!: () => void;
            const held = new Promise<void>(resolve => { release = resolve; });
            accountGetGate = async () => { requested = true; await held; };
            try {
              child = await startDaemon();
              for (let i = 0; i < 120 && !requested; i++) await sleep(100);
              assert.ok(requested, "restarted daemon reached desired-space GET");
              const during = await observed();
              check("A8 removed space never starts before initial account reply", during.managers.every((row: any) => row.space !== ON || row.state === "stopped") && catalogManagerStarts === before, during);
              const ps = await participantPs(4);
              check("A8 power cut leaves its recorded Manager registered but silent", ps.managers.some((row: any) => row.instanceId === initialManager.instanceId && row.state === "silent"), ps);
            } finally { accountGetGate = undefined; release(); }
            await waitAccount(s => s.account?.desiredRevision === accountRevision && !s.account.spaces.some((row: any) => row.space === ON), "A8 current removal applies before saved resume");
            check("A8 removed space makes no Manager registration calls after initial account reply", catalogManagerStarts === before);
            check("A8 participant sees only the other Manager after reconciliation", (await participantPs()).managers.length === 1);
            check("A8 daemon used the guarded registration removal door", deregisterRequests === 1);
            await waitAccount(s => s.managers.some((row: any) => row.space === OFF && row.state === "answering"), "A8 legacy per-space Manager resumes outside account desired set");

            accountDesired = true; accountBindingRevision = ++accountRevision;
            await waitAccount(s => s.managers.some((row: any) => row.space === ON && row.state === "answering"), "A9 dashboard re-enable starts Manager");
            await powerCut();
            child = await startDaemon();
            await waitAccount(s => s.account?.desiredRevision === accountRevision && s.managers.some((row: any) => row.space === ON && row.state === "answering"), "A9 still-desired space answers after power cut");
            check("A9 participant sees still-desired Manager", (await participantPs()).kind === "seats");
            check("A9 still-desired recovery does not deregister its Manager", deregisterRequests === 1);

            // Old authorities must leave an actionable, durable refusal without rehosting.
            await powerCut();
            accountDesired = false; accountRevision++;
            deregisterMode = "unsupported";
            child = await startDaemon();
            await waitAccount(s => s.managers.some((row: any) => row.space === ON && row.state === "stopped" && row.registrationCleanup === "pending" && row.next?.includes(`endpoint deregister manager ${initialManager.instanceId}`)), "A9 unsupported removal names the recorded instance and recovery command");
            const unsupported = await plainCommand("status");
            check("A9 human status reports the registration left behind", unsupported.out.includes("registration is left behind") && unsupported.out.includes(`endpoint deregister manager ${initialManager.instanceId}`), unsupported);
            check("A9 unsupported cleanup keeps the registration visible", (await participantPs(4)).managers.some((row: any) => row.instanceId === initialManager.instanceId && row.state === "silent"));
            deregisterMode = undefined;
            await killAndAwaitExit(child, "SIGTERM");
            child = await startDaemon();
            await waitAccount(s => !s.account?.spaces?.some((row: any) => row.space === ON), "A9 a confirmed refusal can recover on restart");
            check("A9 supported cleanup restores a complete census", (await participantPs()).managers.length === 1);

            accountDesired = true; accountBindingRevision = ++accountRevision;
            await waitAccount(s => s.managers.some((row: any) => row.space === ON && row.state === "answering"), "A9 re-enable restores the recorded Manager");
            await powerCut();
            accountDesired = false; accountRevision++;
            deregisterMode = "unknown";
            child = await startDaemon();
            await waitAccount(s => s.managers.some((row: any) => row.space === ON && row.registrationCleanup === "unknown" && row.reason?.includes("did not confirm")), "A9 an unconfirmed removal is visible");
            const unknownRequests = deregisterRequests;
            await killAndAwaitExit(child, "SIGTERM");
            deregisterMode = undefined;
            child = await startDaemon();
            await waitAccount(s => s.managers.some((row: any) => row.space === ON && row.registrationCleanup === "unknown" && row.next?.includes("endpoint deregister")), "A9 unconfirmed removal stays actionable across restart");
            check("A9 unknown removal is not automatically repeated", deregisterRequests === unknownRequests);
            check("A9 unknown removal does not hide the abandoned registration", (await participantPs(4)).managers.some((row: any) => row.instanceId === initialManager.instanceId && row.state === "silent"));

            accountDesired = true; accountBindingRevision = ++accountRevision;
            await waitAccount(s => s.managers.some((row: any) => row.space === ON && row.state === "answering"), "A10 renewed consent can resume after unconfirmed cleanup");

            await powerCut();
            accountHttp = 503;
            child = await startDaemon();
            await waitAccount(s => s.account?.cloud?.state === "retrying" && s.account?.mode === "account" && s.managers.some((row: any) => row.space === ON && row.state === "answering"), "A10 unavailable account preserves saved-intent recovery");
            check("A10 participant sees saved Manager during account outage", (await participantPs()).kind === "seats");
            return;
            } finally { await killAndAwaitExit(otherManager, "SIGTERM"); }
          }
          if (process.argv.includes("--stop-seat-only")) {
            const manager = (await observed()).managers.find((row: any) => row.space === ON);
            const countArg = process.argv.find(arg => arg.startsWith("--seats="));
            const count = countArg ? Number(countArg.slice(8)) : process.argv.includes("--three-seats") ? 3 : 1;
            const observer = await connectNats({ servers, ...standaloneConnectOpts({ creds: await mintCreds(ctx[0]!.auth, newIdentity(), "provisioner"), tls: false }) });
            try {
              const lifecycle = await openLifecycleRegistry(observer, ON);
              for (let index = 0; index < count; index++) {
                const seat = spawn(process.execPath, [cliEntry, "spawn", "--on", manager.instanceId, "--space", ON, "--harness", "daemon-smoke", "--name", `shutdown_seat_${index}`, "--cwd", participant, "--no-events", "--detach", "--json"], { cwd: participant, env, stdio: ["ignore", "pipe", "pipe"] });
                let output = "", error = "";
                seat.stdout.on("data", chunk => { output += String(chunk); });
                seat.stderr.on("data", chunk => { error += String(chunk); });
                const code = await new Promise<number | null>(resolve => seat.once("exit", resolve));
                check("S0 real hosted running seat joined", code === 0 && JSON.parse(output).result?.readiness === "joined", { code, output, error });
                if (code !== 0) throw new Error("running-seat prerequisite failed");
              }
              const inventoryStatus = await observed();
              const inventory = inventoryStatus.agents?.find((row: any) => row.space === ON);
              check("S0a parent IPC inventory reads real hosted seats", inventory?.state === "read" && inventory.agents.length === count && inventory.agents.every((a: any) => a.name.startsWith("shutdown_seat_") && a.application === "daemon-smoke" && a.cwd === participant && a.state === "running" && Number.isFinite(Date.parse(a.startedAt))), inventory);
              const inventoryJson = await cli("status");
              check("S0b CLI JSON exposes the same real inventory", inventoryJson.doc.result?.agents?.some((row: any) => row.space === ON && row.state === "read" && row.agents.length === count), inventoryJson);
              const inventoryText = await plainCommand("status");
              check("S0c CLI text names real seat and folder", inventoryText.code === 0 && inventoryText.out.includes("shutdown_seat_0") && inventoryText.out.includes(participant), inventoryText);
              if (accessProbe) {
                const lifecycleUid = inventory.agents[0].lifecycleUid;
                assert.equal(typeof lifecycleUid, "string");
                const request = { space: ON, lifecycleUid };
                const refresh = async () => resultOf(await ask(paths.socket, { op: "manager-status", space: ON }, 25_000));
                const row = (status: Record<string, any>) => status.account?.spaces?.find((item: any) => item.space === ON);
                const waiting = "space-access-unconfirmed";
                const action = "Cotal couldn't confirm this computer's access to this space, so it can't open or stop this agent from here. The agent keeps running.";
                const baseline = await refresh();
                assert.equal(baseline.state, "answering");
                assert.equal(row(await observed())?.observed, "connected");
                accessLog = "";
                accessExchange = "refused";
                accountRevision++;
                await waitAccount(s => row(s)?.lastRefusal === waiting
                  && s.managers?.some((item: any) => item.space === ON && item.accessObservation === waiting), "A account reconciliation reports the access observation");
                for (let attempt = 0; attempt < 2; attempt++) {
                  await sleep(5_100);
                  const again = await refresh();
                  assert.equal(again.pid, baseline.pid);
                  assert.equal(again.accessObservation, waiting);
                  assert.equal(again.state, "starting");
                  assert.match(again.reason, /private fixture exchange diagnostic/);
                }
                check("A refusal logged once without a startup failure", accessLog.split("\n").filter(line => line.includes("could not confirm this computer's access")).length === 1
                  && !accessLog.includes(`the Manager for ${ON} did not start`));
                const exchanges = exchangeReads.length;
                const refusedStop = await exchangeDesktopRequest({ paths }, { ...request, op: "agent-stop" });
                assert.ok(!refusedStop.ok);
                assert.equal(refusedStop.error.message, action);
                assert.ok("native" in refusedStop.error);
                assert.deepEqual(refusedStop.error.native, { code: "SPACE_ACCESS_UNCONFIRMED" });
                const ownTerminal = await exchangeDesktopRequest({ paths }, { ...request, op: "agent-terminal" });
                check("E Stop refuses before an exchange, this computer's own terminal needs none, and the seat stays running", ownTerminal.ok && exchangeReads.length === exchanges
                  && (await observed()).agents?.some((item: any) => item.space === ON && item.agents?.some((agent: any) => agent.lifecycleUid === lifecycleUid && agent.state === "running")));
                assert.equal(typeof baseline.pid, "number");
                process.kill(baseline.pid, "SIGSTOP");
                try {
                  await waitAccount(s => s.managers?.some((item: any) => item.space === ON && item.reason === "the hosted Manager parent IPC probe did not answer"
                    && item.accessObservation === undefined && item.pid === baseline.pid), "J parent observation supersedes the access observation");
                  const exchangesBefore = exchangeReads.length;
                  await sleep(5_100);
                  const stillSuspended = await refresh();
                  check("J a fresh exchange refusal cannot hide the parent-channel failure", exchangeReads.length > exchangesBefore
                    && stillSuspended.state === "starting" && stillSuspended.accessObservation === undefined && stillSuspended.pid === baseline.pid);
                  const start = await ask(paths.socket, { op: "manager-start", space: ON }, 25_000);
                  const started = resultOf(start);
                  check("J start keeps the same child without an access observation", start.ok === true && started.state === "starting"
                    && started.accessObservation === undefined && started.pid === baseline.pid);
                  for (const op of ["agent-terminal", "agent-stop"] as const) {
                    const result = await exchangeDesktopRequest({ paths }, { ...request, op });
                    assert.ok(!result.ok);
                    assert.equal(result.error.message, "The Manager for this local agent is not answering.");
                  }
                } finally { process.kill(baseline.pid, "SIGCONT"); }
                await waitAccount(s => s.managers?.some((item: any) => item.space === ON && item.accessObservation === waiting
                  && item.pid === baseline.pid), "J the access observation returns after the parent channel answers");
                accessExchange = undefined;
                await sleep(5_100);
                const recovered = await refresh();
                check("C fresh access confirms the same Manager", recovered.state === "answering" && recovered.accessObservation === undefined && recovered.pid === baseline.pid);
                await waitAccount(s => row(s)?.observed === "connected" && row(s)?.lastRefusal === undefined, "C account row reconnects");

                accessExchange = "unavailable";
                const unavailable = await refresh();
                check("B 503 preserves ordinary starting", unavailable.state === "starting" && unavailable.accessObservation === undefined && unavailable.pid === baseline.pid);
                accessExchange = "refused";
                await sleep(5_100);
                assert.equal((await refresh()).accessObservation, waiting);
                // The row may still say "not answering" from the 503 above, and the same words again are not logged again.
                await waitAccount(s => row(s)?.lastRefusal === waiting, "B the account row shows the refused access again");
                accessExchange = "timeout";
                accessLog = "";
                await sleep(5_100);
                const silent = await refresh();
                check("D deadline clears the earlier access observation", silent.state === "starting" && silent.accessObservation === undefined && silent.pid === baseline.pid);
                const ordinaryLog = `daemon: the Manager for ${ON} is running, but its status could not be confirmed; trying again`;
                // Force another reconciliation of the same desired space, without changing its binding.
                accountRevision++;
                await waitAccount(s => row(s)?.lastRefusal === "Manager is not answering" && accessLog.includes(ordinaryLog), "L live timeout is logged as an unconfirmed status");
                const retryExchanges = exchangeReads.length + 2;
                await waitAccount(() => exchangeReads.length >= retryExchanges, "L the account and Manager continue retrying during the timeout");
                check("L repeated timeout logs only once, without a startup failure", accessLog.split(ordinaryLog).length === 2
                  && !accessLog.includes(`the Manager for ${ON} did not start`));
                accessExchange = undefined;
                await waitAccount(s => s.managers?.some((item: any) => item.space === ON && item.state === "answering" && item.pid === baseline.pid),
                  "L fresh access is confirmed after the last timed-out exchange ends");
                accessExchange = "typed-429";
                const beforeTyped = exchangeReads.length;
                await sleep(5_100);
                const limited = await refresh();
                check("H typed rate limit preserves the previous observation", exchangeReads.length > beforeTyped
                  && limited.state === "answering" && limited.accessObservation === undefined);
                accessExchange = "legacy-429";
                const beforeLegacy = exchangeReads.length;
                await sleep(5_100);
                const legacyLimited = await refresh();
                check("I legacy rate-limit text preserves the previous observation", exchangeReads.length > beforeLegacy && legacyLimited.state === "answering"
                  && legacyLimited.observedAt === limited.observedAt && legacyLimited.accessObservation === undefined);
                accessExchange = "cloud-429";
                const beforeCloud = exchangeReads.length;
                await sleep(5_100);
                const cloudLimited = await refresh();
                check("I Cloud rate-limit text preserves the previous observation", exchangeReads.length > beforeCloud && cloudLimited.state === "answering"
                  && cloudLimited.observedAt === limited.observedAt && cloudLimited.accessObservation === undefined);
                accessExchange = "untyped-429";
                await sleep(5_100);
                const throttled = await refresh();
                check("H untyped 429 reports unconfirmed access", throttled.state === "starting" && throttled.accessObservation === waiting && throttled.pid === baseline.pid);
                await waitAccount(s => row(s)?.lastRefusal === waiting, "H account row shows the access reason");
                accessExchange = undefined;
                await sleep(5_100);
                const afterThrottle = await refresh();
                check("H fresh access clears the untyped 429", afterThrottle.state === "answering" && afterThrottle.accessObservation === undefined && afterThrottle.pid === baseline.pid);
                const terminal = await exchangeDesktopRequest({ paths }, { ...request, op: "agent-terminal" });
                check("E control permits terminal selection while answering", terminal.ok && "result" in terminal && "argv" in terminal.result);
                const stopped = await exchangeDesktopRequest({ paths }, { ...request, op: "agent-stop" });
                check("E control permits Stop while answering", stopped.ok);
                return;
              }
              if (terminalProbe) {
                const lifecycleUid = inventory.agents[0].lifecycleUid;
                assert.equal(typeof lifecycleUid, "string");
                const request = { op: "agent-terminal", space: ON, lifecycleUid } as const;
                const select = async (): Promise<readonly string[]> => {
                  const answer = await exchangeDesktopRequest({ paths }, request);
                  assert.ok(answer.ok && "result" in answer && "argv" in answer.result, JSON.stringify(answer));
                  assert.doesNotMatch(JSON.stringify(answer), /eyJ[A-Za-z0-9_-]{12,}|Bearer /);
                  return answer.result.argv;
                };
                /** Runs the command as a terminal does, types once the agent's screen is there, and detaches when the text has come back. */
                const open = async (argv: readonly string[], text: string) => {
                  const command = argv.map(value => `'${value.replaceAll("'", "'\\''")}'`).join(" ");
                  const attach = spawn("script", ["-qefc", command, "/dev/null"], { cwd: root, env: { ...env, TERM: "xterm" }, stdio: ["pipe", "pipe", "pipe"] });
                  let output = "", typed = false, back = false;
                  const collect = (chunk: Buffer) => {
                    output += chunk.toString();
                    if (!typed && /attached to/i.test(output)) { typed = true; setTimeout(() => { if (!attach.stdin.destroyed) attach.stdin.write(text); }, 200); }
                    if (typed && !back && output.includes(text)) { back = true; setTimeout(() => { if (!attach.stdin.destroyed) attach.stdin.write("\x1d"); }, 100); }
                  };
                  attach.stdout.on("data", collect);
                  attach.stderr.on("data", collect);
                  attach.stdin.on("error", () => {});
                  const timeout = setTimeout(() => attach.kill("SIGTERM"), 45_000);
                  try {
                    const code = await new Promise<number | null>((resolve, reject) => { attach.once("error", reject); attach.once("close", resolve); });
                    console.log("ATTACH PROBE", JSON.stringify({ code, output }));
                    return { code, output, typed, back };
                  } finally { clearTimeout(timeout); }
                };
                try {
                  const argv = await select();
                  assert.deepEqual(argv, [process.execPath, cliEntry, "attach", "shutdown_seat_0", "--on", manager.instanceId, "--space", ON]);
                  const online = await open(argv, "typed-while-online");
                  check("an agent of this computer opens here, and typed text comes back", online.back && online.code === 0 && online.output.includes("on this computer"), online);
                  cutBrokerPath();
                  check("the space is out of reach", !(await isReachable(brokerPathUrl)));
                  const offline = await open(await select(), "typed-while-offline");
                  check("with the space out of reach it opens all the same, and typed text comes back", offline.back && offline.code === 0 && offline.output.includes("on this computer"), offline);
                  const elsewhere = [...manager.instanceId as string].reverse().join("");
                  const other = await open(argv.map(word => word === manager.instanceId ? elsewhere : word), "typed-elsewhere");
                  check("another Manager's id opens nothing here", !other.typed && other.code !== 0, other);
                  const log = readFileSync(join(home, "daemon", spaceSegment(ON), "manager", "manager.log"), "utf8");
                  check("the Manager's log has one line for each opened terminal, and nothing that was typed", log.split("terminal of shutdown_seat_0 opened on this computer").length === 3 && !log.includes("typed-while"), log.slice(-2000));
                } finally { brokerPathUp = true; }
                let stopped = await exchangeDesktopRequest({ paths }, { ...request, op: "agent-stop" });
                for (let i = 0; i < 45 && !stopped.ok; i++) { await sleep(2_000); stopped = await exchangeDesktopRequest({ paths }, { ...request, op: "agent-stop" }); }
                assert.equal(stopped.ok, true, JSON.stringify(stopped));
                await waitAccount(s => s.agents?.some((row: any) => row.space === ON && row.state === "read" && !row.agents.some((seat: any) => seat.lifecycleUid === lifecycleUid && seat.state === "running")), "the stopped agent leaves the list");
                const stale = await exchangeDesktopRequest({ paths }, request);
                check("terminal command refuses the exited lifecycle", !stale.ok && stale.error.code === "TARGET_NOT_FOUND", stale);
                // The Manager outlives the service, as it does under systemd, so this fixture ends it.
                await killAndAwaitExit(child, "SIGTERM");
                for (const unit of readdirSync(join(root, "native")).filter(name => /^cotal-manager-.*\.service$/.test(name)))
                  try { process.kill(Number(readFileSync(join(root, "native", unit), "utf8")), "SIGKILL"); } catch { /* it has ended */ }
                return;
              }
              if (process.argv.includes("--local-stop-disconnected")) {
                const target = inventory.agents[0];
                assert.equal(count, 1);
                assert.equal(typeof target.lifecycleUid, "string");
                assert.equal(findMesh(ON)?.server, brokerPathUrl);
                assert.ok(pathSockets.size > 0 && await isReachable(brokerPathUrl));
                cutBrokerPath();
                try {
                  assert.equal(await isReachable(brokerPathUrl), false);
                  assert.ok(await isReachable(`nats://127.0.0.1:${port}`));
                  await sleep(2500);
                  const seatView = async () => {
                    const s = await observed();
                    const row = s.agents?.find((r: any) => r.space === ON);
                    const seats = row?.agents?.filter((a: any) => a.lifecycleUid === target.lifecycleUid) ?? [];
                    return { state: row?.state, count: seats.length, sameStart: seats[0]?.startedAt === target.startedAt,
                      manager: s.managers?.find((r: any) => r.space === ON)?.state, running: seats[0]?.state === "running" };
                  };
                  if (process.argv.includes("--refresh-offline")) {
                    const refreshed = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }, 25_000));
                    console.log("offline refresh", JSON.stringify({ state: refreshed.state, sameInstance: refreshed.instanceId === manager.instanceId }));
                    assert.equal(refreshed.state, "starting");
                    assert.equal(refreshed.instanceId, manager.instanceId);
                    assert.equal(await isReachable(brokerPathUrl), false);
                  }
                  const before = await seatView();
                  console.log("offline inventory", JSON.stringify(before));
                  check("local inventory keeps the same running seat during broker loss", before.state === "read" && before.count === 1 && before.sameStart && before.running, before);
                  const wrong = await exchangeDesktopRequest({ paths }, { op: "agent-stop", space: ON, lifecycleUid: "unlisted-lifecycle" });
                  const retained = await seatView();
                  check("offline Stop refuses another lifecycle and leaves the original running", !wrong.ok && wrong.error.code === "TARGET_NOT_FOUND" && retained.sameStart && retained.running);
                  const request = { op: "agent-stop", space: ON, lifecycleUid: target.lifecycleUid } as const;
                  const original = loadIdpSession(home, idpUrl);
                  assert.ok(original?.sub);
                  try {
                    for (const sub of [undefined, "other-local-owner"]) {
                      if (sub) saveIdpSession(home, idpUrl, { ...original, sub });
                      else deleteIdpSession(home, idpUrl);
                      const denied = await exchangeDesktopRequest({ paths }, request);
                      const still = await seatView();
                      check(`offline Stop refuses ${sub ? "a different" : "a missing"} owner`,
                        !denied.ok && denied.error.code === "TARGET_UNAVAILABLE" && still.sameStart && still.running);
                    }
                    saveIdpSession(home, idpUrl, { ...original, expiresAt: Math.floor(Date.now() / 1000) - 60 });
                    assert.equal(await isReachable(brokerPathUrl), false);
                    const reply = await exchangeDesktopRequest({ paths }, request);
                    const code = reply.ok ? "OK" : reply.error.code;
                    console.log("offline stop", code);
                    let after = await seatView();
                    for (let i = 0; reply.ok && i < 20 && after.count; i++) { await sleep(250); after = await seatView(); }
                    console.log("offline after", JSON.stringify(after));
                    check("local Stop confirms removal while the broker is disconnected", reply.ok && after.state === "read" && after.count === 0, { code, after });
                  } finally { saveIdpSession(home, idpUrl, original); }
                } finally { brokerPathUp = true; }
                return;
              }
              if (process.argv.includes("--desktop-agent-stop")) {
                const lifecycleUid = inventory.agents[0].lifecycleUid;
                assert.equal(typeof lifecycleUid, "string");
                const request = { op: "agent-stop", space: ON, lifecycleUid } as const;
                const stopped = await exchangeDesktopRequest({ paths }, request);
                check("desktop Stop reaches the hosted Manager", stopped.ok, stopped);
                await waitAccount(s => s.agents?.some((row: any) => row.space === ON && row.state === "read" && !row.agents.some((seat: any) => seat.lifecycleUid === lifecycleUid && seat.state === "running")), "desktop Stop removes the selected running seat");
                const refused = await exchangeDesktopRequest({ paths }, request);
                check("desktop Stop refuses the exited lifecycle", !refused.ok && refused.error.code === "TARGET_NOT_FOUND", refused);
                const unknown = await exchangeDesktopRequest({ paths }, { ...request, lifecycleUid: "not-a-hosted-lifecycle" });
                check("desktop Stop rejects a lifecycle that the local Manager did not report", !unknown.ok && unknown.error.code === "TARGET_NOT_FOUND", unknown);
                return;
              }
              shutdownLatency = process.argv.includes("--hosted-latency");
              if (shutdownLatency) brokerReplyDelay = 150;
              const started = Date.now();
              accountDesired = false; accountRevision++;
              const stopping = await waitAccount(s => s.managers?.some((r: any) => r.space === ON && r.state === "stopping" && r.pid === manager.pid), "S7 Manager stays stopping while child is alive");
              const stopStarted = Date.parse(stopping.managers.find((r: any) => r.space === ON).observedAt);
              const stopped = await waitAccount(s => !s.account?.spaces?.some((r: any) => r.space === ON) && s.managers?.every((r: any) => r.space !== ON || r.state === "stopped"), "S1 dashboard removal stops hosted Manager");
              const log = readFileSync(join(home, "daemon", spaceSegment(ON), "manager", "manager.log"), "utf8");
              const timestamps = log.split("\n").filter(line => /seat reaped: shutdown_seat_|deregistered manager instance/.test(line)).map(line => Date.parse(line.slice(0, 24)));
              const shutdownMs = Math.max(...timestamps) - stopStarted;
              console.log("S shutdown observation", JSON.stringify({ count, elapsedMs: Date.now() - started, shutdownMs, managers: stopped.managers, log }));
              const row = stopped.managers.find((entry: any) => entry.space === ON);
              check("S4 clean stop has no last exit and names dashboard", row?.state === "stopped" && !row.lastExit && row.next?.includes("dashboard"), row);
              check("S5 retirement completes within bounded graceful window", shutdownMs < Math.min(60_000, 15_000 + count * 5000) && row.lastStop === "graceful", { shutdownMs, lastStop: row.lastStop });
              const human = await plainCommand("status", "--space", ON);
              check("S6 human status has dashboard hint and no crash line", human.code === 0 && human.out.includes("dashboard") && !human.out.includes("Last exit:"), human);
              check("S2 running-seat shutdown has no IPC crash", !log.includes("ERR_IPC_CHANNEL_CLOSED"), stopped.managers);
              for (let index = 0; index < count; index++) {
                const head = await readLifecycleHeadForOperation(lifecycle, fixture.owner, `shutdown_seat_${index}`);
                check(`S3 seat ${index} lifecycle retired before Manager exit`, head?.mapping.state === "retired", head?.mapping);
              }
            } finally { await observer.close(); }
            return;
          }
          accountHttp = 503; await sleep(5500);
          check("A2c 503 never disconnects a connected space", (await observed()).account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected"));
          accountHttp = 304; await sleep(5500);
          check("A2d 304 never disconnects a connected space", (await observed()).account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected"));
          accountHttp = 200;
          accountHang = true;
          for (let i = 0; i < 120 && !accountHangs; i++) await sleep(500);
          await sleep(31_000);
          check("A2e real request timeout never disconnects connected space", accountHangs > 0 && (await observed()).account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected"));
          accountHang = false;
          const humanStatus = await plainCommand("status");
          check("A2a CLI human status names account computer and desired revision", humanStatus.code === 0 && humanStatus.out.includes("Account computer") && humanStatus.out.includes("Desired revision") && humanStatus.out.includes(ON), humanStatus);
          const jsonStatus = await cli("status");
          check("A2b CLI status JSON includes account desired and observed fields", jsonStatus.doc.result?.account?.spaces?.some((r: any) => r.space === ON && r.desired && r.observed === "connected"), jsonStatus);
          const cleanupPath = join(home, "daemon", spaceSegment(ON), "manager-cleanup.json");
          const retainedCleanup = JSON.parse(readFileSync(cleanupPath, "utf8"));
          check("A2f Manager cleanup retains only original nonsecret coordinates before removal",
            retainedCleanup.space === ON && retainedCleanup.phase === "hosted" && typeof retainedCleanup.instanceId === "string"
            && retainedCleanup.storeIdentity?.kind === "fs"
            && Object.keys(retainedCleanup).sort().join(",") === "instanceId,phase,provider,root,space,storeIdentity,version"
            && (process.platform === "win32" || (statSync(cleanupPath).mode & 0o777) === 0o600));
          removeMesh(ON);
          await sleep(6000);
          let removedStatus: Record<string, any> = {};
          for (let i = 0; i < 60; i++) {
            removedStatus = await observed();
            if (removedStatus.account?.spaces?.some((row: any) => row.space === ON && row.observed === "removed on this computer") && removedStatus.managers?.every((row: any) => row.space !== ON || row.state === "stopped") && !existsSync(cleanupPath)) break;
            await sleep(500);
          }
          check("A2g local registry removal stops the Manager and marks local veto", removedStatus.account?.spaces?.some((row: any) => row.space === ON && row.observed === "removed on this computer") && removedStatus.managers?.every((row: any) => row.space !== ON || row.state === "stopped"), { account: removedStatus.account?.spaces?.find((row: any) => row.space === ON), manager: removedStatus.managers?.find((row: any) => row.space === ON) });
          check("A2g confirmed registration cleanup removes its durable record", !existsSync(cleanupPath));
          accountBindingRevision = ++accountRevision;
          await waitAccount(s => s.account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected"), "A2h dashboard rebind restores locally removed registration");
          removeMesh(ON);
          await waitAccount(s => s.account?.spaces?.some((r: any) => r.space === ON && r.observed === "removed on this computer"), "A3 missing registry records local removal veto");
          accountRevision++;
          await sleep(6000);
          await waitAccount(s => s.account?.spaces?.some((r: any) => r.space === ON && r.observed === "removed on this computer"), "A3 unrelated machine revision cannot clear local veto");
          accountHttp = 304; await sleep(5500);
          check("A4 304 keeps local veto", (await observed()).account?.spaces?.some((r: any) => r.observed === "removed on this computer"));
          accountHttp = 503; await sleep(5500);
          check("A5 503 keeps local veto", (await observed()).account?.spaces?.some((r: any) => r.observed === "removed on this computer"));
          accountHttp = 200; accountBindingRevision = ++accountRevision;
          await waitAccount(s => s.account?.spaces?.some((r: any) => r.space === ON && r.observed === "connected"), "A6 same-binding revision releases local veto");
          accountDesired = false; accountRevision++;
          await waitAccount(s => !s.account?.spaces?.some((r: any) => r.space === ON) && s.managers?.every((r: any) => r.space !== ON || r.state === "stopped"), "A7 desired removal disconnects service and stops Manager");
          return;
        }
        if (explicitHome) {
          saveIdpSession(explicitHome, idpUrl, { token: SESSION, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "machine-owner" });
          recordMesh({ ...original, server: published.server, tlsRequired: false, policyCheckedAt: new Date(Date.now() + 3600_000).toISOString(), userAuth: { ...published.userAuth, remote: true, sentinelCredsPath: original.userAuth!.sentinelCredsPath } });
        }
        if (process.argv.includes("--skills-notice-only")) {
          saveIdpSession(home, idpUrl, { token: SESSION, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "machine-owner" });
          await killAndAwaitExit(child, "SIGTERM");
          child = await startDaemon();
          assert.equal((await cli("spaces", "--refresh")).code, 0);
          // Setup asks nobody to approve this computer. The service-only setup does.
          for (const flags of [[], ["--no-manager"]]) {
            if (flags.length) assert.equal((await approve(host, ON, fixture.owner)).decided.state, "approved");
            const args = ["setup", "--space", ON, ...flags];
            const json = await cli(...args);
            const plain = await plainCommand(...args);
            const label = flags[0] ?? "with Manager";
            check(`setup ${label} connects`, json.code === 0 && json.doc.result?.state === "connected", json);
            check(`setup ${label} shows the notice on Cloud in JSON`, json.doc.result?.notice === FROM_CLOUD_NOTICE, json.doc.result);
            check(`setup ${label} shows the notice on Cloud once in text`, plain.code === 0 && plain.out.split(FROM_CLOUD_NOTICE).length === 2, plain.out);
          }
          return;
        }
        if (process.argv.includes("--no-manager-only")) {
          saveIdpSession(home, idpUrl, { token: SESSION, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "machine-owner" });
          await killAndAwaitExit(child, "SIGTERM");
          child = await startDaemon();
          const discovered = await cli("spaces", "--refresh");
          check("H6 shipped discovery registers service-only target", discovered.code === 0 && findMesh(ON) !== undefined, discovered);
          const writesBefore = intentWrites;
          const intent = join(home, "daemon", `space.${Buffer.from(ON).toString("hex")}`, "manager-host.json");
          const before = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }));
          check("H6 fresh daemon has no child or hosting intent", before.state === "stopped" && !existsSync(intent), before);
          const setup = await cli("setup", "--no-manager", "--space", ON, "--idp", idpUrl, "--wait", "0");
          console.log("  H6 shipped no-manager setup", JSON.stringify(setup));
          const after = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }));
          check("H6 --no-manager starts no child or hosting intent", after.state === "stopped" && !existsSync(intent) && intentWrites === writesBefore && !accountDesired, { after, intentWrites, writesBefore, accountDesired });
          check("H6 --no-manager omits agent-host progress", !setup.err.includes("Starting the agent host") && !setup.err.includes("starting the agent host") && !setup.err.includes("turning on the space"), setup.err);
          if (accountOnly) {
            check("H6 account-managed --no-manager refuses with dashboard guidance", setup.code === 2 && setup.doc.error?.code === "UNSUPPORTED" && setup.doc.error?.message?.includes("dashboard") && setup.doc.error?.message?.includes("per-space"), setup);
            check("H6 account-managed refusal sends no service registration", !existsSync(join(dirname(intent), "register-request.json")) && !setup.err.includes("register:"), setup);
          } else {
            check("H6 --no-manager preserves machine-service registration", setup.code === 4 && setup.doc.error?.cause?.code === "APPROVAL_PENDING", setup);
          }
          return;
        }
        if (process.argv.includes("--hosted-refusal-repro")) {
          const refused = resultOf(await ask(paths.socket, { op: "manager-start", space: ON }, 100_000));
          assert.equal(refused.state, "refused");
          assert.match(refused.lastRefusal, /no longer registered/);
          console.log("HOSTED_REFUSAL before setup", JSON.stringify(refused));
        }
        const stopStatusPoll = retiredAppRuntime && !explicitHome ? pollStartupStatus(paths.socket) : undefined;
        if (retainedFreshIdentity) writeFileSync(join(root, "unit-identity-withheld"), "unknown");
        const setup = explicitHome
          ? { code: 0, doc: { result: { launchReady: true, manager: resultOf(await ask(paths.socket, { op: "manager-start", space: ON }, 100_000)) } } as Record<string, any>, err: "" }
          : await cli("setup", "--space", ON, "--idp", idpUrl).finally(() => {
            stopStatusPoll?.();
            if (retainedLateIdentity) writeFileSync(join(root, "release-manager-identity"), "released", { mode: 0o600 });
          });
        console.log("  H1 setup", JSON.stringify(setup));
        if (retainedLateIdentity) {
          assert.match(setup.doc.error?.message ?? "", /did not publish its process identity/);
          const native = join(root, "native");
          const unit = readdirSync(native).find(file => /^cotal-manager-.*\.service$/.test(file));
          assert.ok(unit, "the supervisor must still own the original Manager launch");
          const pid = Number(readFileSync(join(native, unit), "utf8"));
          const deadline = Date.now() + 35_000;
          const identity = join(daemonDir, spaceSegment(ON), "manager-unit.json.pid");
          while (!existsSync(identity) && Date.now() < deadline) await sleep(100);
          assert.equal(JSON.parse(readFileSync(identity, "utf8")).pid, pid, "the original unit must publish its identity after setup returns");
          let manager;
          do {
            manager = resultOf(await ask(paths.socket, { op: "status" })).managers?.find((row: { space: string }) => row.space === ON);
            if (manager?.state === "answering") break;
            assert.notEqual(manager?.state, "refused", "late identity must not leave the hosted Manager refused");
            await sleep(200);
          } while (Date.now() < deadline);
          assert.equal(manager?.state, "answering", "the daemon must adopt the late Manager without another setup");
          assert.equal(manager.pid, pid, "adoption must keep the original Manager process");
          check("RH automatically adopts the original Manager after a late identity", true);
          return;
        }
        if (retainedFreshIdentity) {
          rmSync(join(root, "unit-identity-withheld"));
          assert.notEqual(setup.doc.result?.manager?.state, "answering", "a fresh Manager must not answer until systemd confirms its MainPID and cgroup");
          check("RH unverified fresh Manager refused", true);
          return;
        }
        if (pathRecovery) {
          const waiting = setup.doc.result?.steps?.find((step: { step: string }) => step.step === "applications");
          check("P1 initial setup starts the agent host without applications and says that agents wait", setup.code === 0 && setup.doc.result?.launchReady === false && setup.doc.result?.manager?.state === "answering" && waiting?.outcome === "unavailable", setup);
          check("P1 setup connects the agent host and registers no machine service", hostOnly(setup.doc.result), setup);
          // The account's login shell fails here. Setup in a terminal says that first, because no app can be found until it works.
          check("P1 the next step names what to do in the terminal", waiting?.detail?.includes(desktopSetupOnly ? "make sure it runs in this terminal" : "Check that the login shell returns") && !waiting?.detail?.includes("daemon's PATH"), waiting);
          const daemonBefore = desktopSetupOnly ? resultOf(await ask(paths.socket, { op: "status" })).pid : child.pid;
          const unitBeforePickup = readFileSync(pathUnit, "utf8");
          const pinFromUnit = (source: string): string => JSON.parse(/^Environment=PATH=(.+)$/m.exec(source)![1]!);
          writeFileSync(join(recoveryBin, "cotal-owned-first-app"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
          // The terminal has a new directory and no longer carries the old application's directory.
          env.PATH = env.PATH!.split(":").filter(entry => entry !== oldBin).join(":");
          const recovered = await cli("setup", "--space", ON);
          console.log("  P1 setup after PATH addition", JSON.stringify(recovered));
          if (desktopSetupOnly) {
            check("P1 desktop Setup becomes launch-ready after a late install", recovered.code === 0 && recovered.doc.result?.launchReady === true, recovered);
            const daemonAfter = resultOf(await ask(paths.socket, { op: "status" })).pid;
            check("P1 desktop Setup keeps the daemon running", typeof daemonBefore === "number" && daemonAfter === daemonBefore, { before: daemonBefore, after: daemonAfter });
          } else {
            check("P1 Setup repairs the service PATH after a late install even while the account PATH read fails", recovered.code === 0 && recovered.doc.result?.launchReady === true && child.pid !== daemonBefore, recovered);
          }
          if (recovered.code !== 0) return;
          let manager = recovered.doc.result.manager;
          const target = await resolveControlTarget({ space: ON }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw", readOnly: true });
          const client = { versionSkew: (s: string) => s, roster: async () => [] };
          const launched = await askManager(client, ON, servers, "start", { name: "path_seat", agent: "daemon-smoke", events: false, persona: { prompt: "Owned PATH test", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } }, target.auth, "owner", 40_000, { instanceId: manager.instanceId });
          check("P2 first discovered application launches a real seat", launched.ok, launched.error);
          const secondBin = join(root, "second-application-bin"); mkdirSync(secondBin, { mode: 0o700 });
          writeFileSync(join(secondBin, "cotal-owned-second-app"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
          env.PATH = `${secondBin}:${env.PATH}`;
          const beforeCalls = pathCalls.length;
          const occupiedPid = desktopSetupOnly ? resultOf(await ask(paths.socket, { op: "status" })).pid : child.pid;
          const beforeUnit = readFileSync(pathUnit, "utf8"), beforeReceipt = readFileSync(pathReceipt, "utf8");
          const occupiedSetup = await cli("setup", "--space", ON);
          console.log("  P2 occupied setup", JSON.stringify(occupiedSetup));
          const daemonAfter = desktopSetupOnly ? resultOf(await ask(paths.socket, { op: "status" })) : undefined;
          const after = daemonAfter?.managers?.find((row: { space: string }) => row.space === ON);
          const status = await askManager(client, ON, servers, "managerStatus", undefined, target.auth, "owner", 3000, { instanceId: manager.instanceId });
          if (desktopSetupOnly) {
            check("P2 desktop Setup succeeds with an occupied seat", occupiedSetup.code === 0, occupiedSetup.doc.error);
            check("P2 daemon PID is unchanged", typeof occupiedPid === "number" && daemonAfter?.pid === occupiedPid, { before: occupiedPid, after: daemonAfter?.pid });
            check("P2 hosted Manager PID is unchanged", typeof manager.pid === "number" && after?.pid === manager.pid, { before: manager.pid, after: after?.pid });
            check("P2 hosted Manager instance is unchanged", typeof manager.instanceId === "string" && after?.instanceId === manager.instanceId, { before: manager.instanceId, after: after?.instanceId });
            check("P2 the Manager still reports one seat", status.ok && (status.data as { agentCount?: number })?.agentCount === 1, status);
            check("P2 installed unit bytes are unchanged", readFileSync(pathUnit, "utf8") === beforeUnit);
            check("P2 install receipt bytes are unchanged", readFileSync(pathReceipt, "utf8") === beforeReceipt);
            check("P2 Setup issued no native service changes", pathCalls.length === beforeCalls, pathCalls.slice(beforeCalls));
            check("P2 the new application is available with the seat still running", after?.connectors?.some((entry: { agent: string; state: string }) => entry.agent === "daemon-second" && entry.state === "available") === true, after?.connectors);
          } else {
            check("P2 occupied seat prevents any service mutation or restart", launched.ok && occupiedSetup.code === 2 && child.pid === occupiedPid && pathCalls.length === beforeCalls && readFileSync(pathUnit, "utf8") === beforeUnit && readFileSync(pathReceipt, "utf8") === beforeReceipt && status.ok && (status.data as { agentCount?: number })?.agentCount === 1, occupiedSetup);
            check("P2 refusal says stop seats then rerun setup", /after the seats stop/.test(occupiedSetup.doc.error?.message ?? "") && /setup/.test(occupiedSetup.doc.error?.remedy ?? ""), occupiedSetup);
          }
          await askManager(client, ON, servers, "stop", { name: "path_seat" }, target.auth, "owner", 10_000, { instanceId: manager.instanceId });
          const second = await cli("setup", "--space", ON);
          console.log("  P3 second application setup", JSON.stringify(second));
          manager = second.doc.result?.manager;
          check("P3 setup discovers second application while first was already available", second.code === 0 && manager?.connectors?.filter((entry: any) => entry.state === "available").length === 2, second);
          const pin = pinFromUnit(readFileSync(pathUnit, "utf8"));
          if (desktopSetupOnly) {
            check("P4 live pickup keeps the exact original service PATH order", pin === pinFromUnit(unitBeforePickup), pin);
            check("P4 the account's new directories are not written into the service PATH", !pin.split(":").includes(recoveryBin) && !pin.split(":").includes(secondBin), pin);
          } else {
            check("P4 terminal entries lead and old PATH entries survive", pin.startsWith([...new Set(env.PATH!.split(":"))].join(":")) && pin.split(":").includes(oldBin) && new Set(pin.split(":")).size === pin.split(":").length, pin);
          }
          check("P4 old application still executes through the service PATH", spawnSync("old-application", [], { env: { ...env, PATH: pin } }).status === 0);
          const receipt = JSON.parse(readFileSync(pathReceipt, "utf8"));
          check("P5 receipt digest names the actual unit", receipt.unitPath === pathUnit && receipt.unitSha256 === createHash("sha256").update(readFileSync(pathUnit)).digest("hex"));
          const idlePid = child.pid, idleCalls = pathCalls.length;
          const repeated = await cli("setup", "--space", ON);
          check("P6 no new application leaves service running unchanged", repeated.code === 0 && child.pid === idlePid && pathCalls.length === idleCalls, repeated);
          if (desktopSetupOnly) {
            const before = child.pid;
            await killAndAwaitExit(child, "SIGTERM"); child = await startDaemon();
            const relaunched = await cli("setup", "--space", ON);
            check("D2 reopening the app after daemon restart restores launch-readiness", child.pid !== before && relaunched.code === 0 && relaunched.doc.result?.manager?.state === "answering", relaunched);
            const instanceId = relaunched.doc.result?.manager?.instanceId;
            const resumedTarget = await resolveControlTarget({ space: ON }, "control-caller-privileged", instanceId, { onRefusal: "throw", readOnly: true });
            const launch = await askManager(client, ON, servers, "start", { name: "desktop_relaunch", agent: "daemon-smoke", events: false, persona: { prompt: "Owned desktop relaunch", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } }, resumedTarget.auth, "owner", 40_000, { instanceId });
            check("D2 dashboard-shaped caller launches on the restarted desktop Manager", launch.ok, launch.error);
            if (launch.ok) await askManager(client, ON, servers, "stop", { name: "desktop_relaunch" }, resumedTarget.auth, "owner", 10_000, { instanceId });
          }
          const removed = await cli("uninstall", "--yes");
          check("P5 uninstall accepts the receipt and removes unit and daemon", removed.code === 0 && !existsSync(pathUnit) && !existsSync(pathReceipt) && !existsSync(paths.socket), removed);
          return;
        }
        if (process.argv.includes("--setup-no-connectors-repro")) {
          const waiting = setup.doc.result?.steps?.find((step: { step: string }) => step.step === "applications");
          check("3A setup starts the agent host without an agent application", setup.code === 0 && setup.doc.result?.launchReady === false && setup.doc.result?.manager?.state === "answering", setup);
          check("3A setup starts it once", setup.doc.result?.manager?.restarts === 0, setup.doc.result?.manager);
          check("3A setup connects the agent host and registers no machine service", hostOnly(setup.doc.result), setup);
          const printed = await plainCommand("setup", "--space", ON);
          check("3A the command calls the computer connected and says that no agent can be launched yet", printed.code === 0 && connectedHeading(printed.out) && printed.out.includes("Agents can't be launched on this computer yet"), printed);
          check("setup names the missing agent application and the next step", waiting?.outcome === "unavailable" && waiting.detail.includes("cotal-owned-missing-harness") && waiting.detail.includes("run the same setup command again"), setup);
          const before = (await cli("status", "--space", ON)).doc.result?.managers?.[0];
          writeFileSync(join(recoveryBin, "cotal-owned-missing-harness"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
          const recovered = await cli("setup", "--space", ON);
          console.log("  setup after application install", JSON.stringify(recovered));
          check("setup after application install restarts idle child and becomes launch-ready", recovered.code === 0 && recovered.doc.result?.launchReady === true && recovered.doc.result?.manager?.pid !== before?.pid && recovered.doc.result?.manager?.connectors?.some((connector: any) => connector.state === "available"), recovered);
          return;
        }
        if (!claudeWakeOnly) check(explicitHome ? "Explicit-home manager-start returns answering hosted Manager" : "H1 setup exits 0 with answering hosted Manager", setup.code === 0 && setup.doc.result?.launchReady === true && setup.doc.result?.manager?.state === "answering", setup);
        if (lostHomeNative) {
          const manager = setup.doc.result?.manager;
          assert.equal(manager?.state, "answering");
          saveIdpSession(home, idpUrl, { token: SESSION, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "machine-owner" });
          const target = await resolveControlTarget({ space: ON }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw", readOnly: true });
          const client = { versionSkew: (text: string) => text, roster: async () => [] };
          const name = "lost_home_seat";
          const launched = await askManager(client, ON, servers, "start", { name, agent: "daemon-smoke", events: false, persona: { prompt: "Keep the owned seat running through recovery.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } }, target.auth, "owner", 40_000, { instanceId: manager.instanceId });
          assert.ok(launched.ok, JSON.stringify(launched.error));
          const seat = (snapshot: any) => snapshot?.agents?.flatMap((row: any) => row.agents ?? []).find((agent: any) => agent.name === name && agent.state === "running");
          const before = (await cli("status")).doc.result;
          assert.ok(seat(before)?.lifecycleUid, "the named seat is running before losing the daemon home");
          const recordedCalls = readFileSync(lostHomeNative.calls, "utf8").length;
          rmSync(explicitHome!, { recursive: true });
          const receipt = await cli("install");
          assert.equal(receipt.doc.result?.recovered, true, JSON.stringify(receipt));
          const after = await cli("status");
          assert.equal(after.code, 0, JSON.stringify(after));
          check("H1 home recovery keeps the daemon and the same hosted agent serving", after.doc.result.pid === before.pid && after.doc.result.startedAt === before.startedAt
            && seat(after.doc.result)?.lifecycleUid === seat(before).lifecycleUid);
          assert.doesNotMatch(readFileSync(lostHomeNative.calls, "utf8").slice(recordedCalls), /"operation":"(?:start|stop|restart|enable|disable|daemon-reload)"/);
          await askManager(client, ON, servers, "stop", { name }, target.auth, "owner", 10_000, { instanceId: manager.instanceId });
          return;
        }
        if (daemonSeedRepro || hostedSeedRepro) {
          const pi = setup.doc.result?.manager?.connectors?.find((row: { agent: string }) => row.agent === "pi");
          check("H1 hosted Manager discovers the seed fixture's pi executable", pi?.state === "available" && pi.binaries?.pi === seedPi, pi);
        }
        if (!explicitHome && !claudeWakeOnly && !retiredAppRuntime) {
          check("H0 fresh setup prints device URL and code on stderr", setup.err.includes(`${idpOrigin}/approve?code=DAEMON`) && setup.err.includes("Approval code") && setup.err.includes("DAEMON"));
          check("H0 fresh discovery preserves the signed-in step", setup.doc.result?.steps?.some((step: { step: string; outcome: string }) => step.step === "sign-in" && step.outcome === "signed-in"));
        }
        if (claudeWakeOnly) {
          const run = async (...args: string[]) => {
            const command = spawn(process.execPath, [cliEntry, ...args], { cwd: participant, env, stdio: ["ignore", "pipe", "pipe"], timeout: 90_000 });
            let out = "", err = "";
            command.stdout.on("data", (chunk) => { out += String(chunk); });
            command.stderr.on("data", (chunk) => { err += String(chunk); });
            const code = await new Promise<number | null>((resolve, reject) => { command.once("error", reject); command.once("close", resolve); });
            return { code, out, err };
          };
          const launch = (instance: string) => run("spawn", "--space", ON, "--on", instance, "--harness", "claude", "--name", "daemon_claude_wake", "--no-events", "--detach", "--json");
          const status = async () => (await cli("status", "--space", ON)).doc.result.managers[0];
          const view = await status();
          const userConfig = join(home, ".claude.json");
          const remedy = `cotal daemon setup --space ${ON}`;
          if (claudeCurrentUpdate) {
            assert.equal(setup.code, 0, setup.err);
            const launched = await launch(view.instanceId);
            assert.equal(launched.code, 0, launched.out + launched.err);
            const receipt = JSON.parse(launched.out).result;
            assert.equal(receipt.readiness, "joined");
            const metadata = createHttpServer((_req, res) => res.end(JSON.stringify({ name: "cotal-ai", "dist-tags": { latest: fixtureVersion }, versions: { [fixtureVersion]: { name: "cotal-ai", version: fixtureVersion } } })));
            await new Promise<void>(resolve => metadata.listen(0, "127.0.0.1", resolve));
            env.npm_config_registry = `http://127.0.0.1:${(metadata.address() as AddressInfo).port}`;
            try {
              const seat = async () => {
                const result = await run("ps", "--space", ON, "--on", view.instanceId, "--json");
                assert.equal(result.code, 0, result.out + result.err);
                const row = JSON.parse(result.out).result.items.find((item: { name: string }) => item.name === "daemon_claude_wake");
                assert.ok(row?.pid && row.lifecycleUid);
                return [row.pid, row.lifecycleUid];
              };
              const before = await seat();
              const pluginRoot = readFileSync(join(home, "claude-generated-plugin-root"), "utf8");
              const types = join(pluginRoot, ".claude-plugin", "types");
              assert.ok(existsSync(join(types, "claude-code", "index.d.ts")));
              // The metadata controls target the selected copy; they do not verify the copy held by the running seat.
              const installKey = createHash("sha256").update(realpathSync(cliEntry)).digest("hex");
              const selection = join(env.XDG_CONFIG_HOME!, "cotal", "installs", installKey, "sets", fixtureVersion, "selection.json");
              const selectedPlugin = () => join(JSON.parse(readFileSync(selection, "utf8")).root, "extensions/node_modules/@cotal-ai/connector-claude-code");
              const sameSeat = async () => {
                assert.deepEqual(await seat(), before);
                const currentManager = await status();
                assert.equal(currentManager.pid, view.pid);
                assert.equal(currentManager.instanceId, view.instanceId);
                assert.equal(resultOf(await ask(paths.socket, { op: "status" })).pid, child.pid);
              };
              const currentUpdate = async (args: string[], expected: RegExp) => {
                const result = await run("update", ...args);
                assert.equal(result.code, 0, result.out + result.err);
                assert.doesNotMatch(result.out + result.err, /cannot preserve running agents|Stop these agents/);
                assert.match(result.out, expected);
                await sameSeat();
                check(`current update ${args.join(" ")} preserves the joined Claude connector seat`, true);
              };
              const metadataFile = ".claude-plugin/types/future-editor-metadata.json";
              for (const withMetadata of [false, true]) {
                if (withMetadata) {
                  const file = join(selectedPlugin(), metadataFile);
                  mkdirSync(dirname(file), { recursive: true });
                  writeFileSync(file, "{}\n");
                }
                await currentUpdate(["--self"], /installed package closure is current/);
                await currentUpdate([], /connector integrations refreshed/);
                const checked = await run("update", "--check", "--json");
                assert.equal(checked.code, 0, checked.out + checked.err);
                const { result } = JSON.parse(checked.out);
                assert.equal(result.current, fixtureVersion);
                assert.equal(result.latest, fixtureVersion);
                assert.equal(result.updateAvailable, false);
                assert.equal(result.installationChanged, false);
                assert.equal(result.processesRestarted, false);
                await sameSeat();
                assert.ok(existsSync(join(types, "claude-code", "index.d.ts")));
                if (withMetadata) assert.equal(readFileSync(join(selectedPlugin(), metadataFile), "utf8"), "{}\n");
                const refreshed = join(home, "claude-plugin", "cotal", ".claude-plugin");
                assert.ok(existsSync(join(refreshed, "plugin.json")));
                assert.ok(!existsSync(join(refreshed, "types")), "refresh does not copy Claude's generated editor metadata");
              }
              const hooksFile = "hooks/hooks.json";
              for (const [relative, plant] of [
                [".claude-plugin/types/unexpected.js", (file: string) => writeFileSync(file, "")],
                [".claude-plugin/types/linked.d.ts", (file: string, shipped: string) => symlinkSync(shipped, file)],
                ["unshipped.json", (file: string) => writeFileSync(file, "{}")],
                [hooksFile, (file: string) => writeFileSync(file, `${readFileSync(file, "utf8")}\n`)],
              ] as const) {
                const selected = selectedPlugin();
                const shipped = join(selected, hooksFile);
                const original = readFileSync(shipped);
                const file = join(selected, relative);
                mkdirSync(dirname(file), { recursive: true });
                plant(file, shipped);
                const guarded = await run("update", "--self");
                assert.equal(guarded.code, 1, `update --self (${relative}) exited ${guarded.code}: ${guarded.err}\n${guarded.out}`);
                assert.match(guarded.err, /will switch to the new version after the running agents finish/);
                assert.equal(selectedPlugin(), selected);
                await sameSeat();
                const repaired = await run("update");
                assert.equal(repaired.code, 0, `update (${relative}) exited ${repaired.code}: ${repaired.err.trim().split("\n").slice(-5).join("\n")}`);
                assert.match(repaired.out, /connectors reconciled - .*refreshed claude/);
                assert.deepEqual(readFileSync(join(selectedPlugin(), hooksFile)), original);
                if (relative !== hooksFile) assert.equal(existsSync(join(selectedPlugin(), relative)), false);
                await sameSeat();
              }
              check("only Claude's unshipped generated files are ignored by update", true);
            } finally {
              await run("stop", "daemon_claude_wake", "--space", ON, "--on", view.instanceId, "--json");
              await new Promise<void>(resolve => metadata.close(() => resolve()));
            }
            return;
          }
          if (claudeWakeLateRepro) {
            const inventory = (manager: typeof view) => manager.connectors.find((row: any) => row.agent === "claude");
            const sameManager = (manager: typeof view) => manager.state === "answering" && manager.pid === view.pid && manager.instanceId === view.instanceId;
            const delayRegistration = join(home, "delay-claude-registration");
            check("hosted Manager booted without claude or a user MCP entry", view.state === "answering" && inventory(view)?.state === "unavailable" && inventory(view)?.reason?.includes("claude harness needs claude on PATH") && !existsSync(userConfig), view);
            const daemonPid = resultOf(await ask(paths.socket, { op: "status" })).pid;
            writeFileSync(delayRegistration, "");
            const lateBin = join(root, "claude-bin");
            renameSync(join(lateBin, "claude.pending"), join(lateBin, "claude"));
            for (const profile of [".bash_profile", ".bashrc", ".zprofile", ".zshrc", ".profile"])
              writeFileSync(join(home, profile), `export PATH=${JSON.stringify(`${lateBin}:${env.PATH}`)}\n`, { mode: 0o600 });
            const started = Date.now();
            const first = await cli("status", "--space", ON);
            const entered = join(home, "claude-registration-entered");
            check("explicit daemon status returns the unavailable Claude row before wake registration completes", first.code === 0 && Date.now() - started < 10_000 && first.doc.result?.pid === daemonPid && sameManager(first.doc.result.managers[0]) && inventory(first.doc.result.managers[0])?.state === "unavailable" && !existsSync(userConfig), first);
            for (let i = 0; i < 100 && !existsSync(entered); i++) await sleep(50);
            const pending = await status();
            check("status reports that Claude was found and wake setup is running", existsSync(entered) && sameManager(pending) && inventory(pending)?.state === "unavailable" && inventory(pending)?.reason?.includes("Claude Code was found. Wake setup is running") && !existsSync(userConfig), pending);
            rmSync(delayRegistration);
            const refused = await launch(view.instanceId);
            writeFileSync(delayRegistration, "");
            const failed = await status();
            const row = inventory(failed);
            check("failed wake registration leaves Claude unavailable with the cause and remedy", sameManager(failed) && row?.state === "unavailable" && row.reason?.includes("fixture registration blocked") && row.reason?.includes(remedy) && !existsSync(userConfig), failed);
            check("the wake retry remains a separate sentence after the actionable failure", row?.reason?.includes("on this computer. Wake setup is retrying.") === true, row);
            check("pinned Claude spawn refuses with the cause and never starts a seat", refused.code !== 0 && refused.out.includes("fixture registration blocked") && refused.out.includes(remedy) && !existsSync(join(home, "claude-launch-entered")), refused);
            rmSync(join(home, "reject-claude-registration"));
            rmSync(delayRegistration);
            const repaired = await launch(view.instanceId);
            check("the same Manager joins Claude after successful wake setup", repaired.code === 0 && JSON.parse(repaired.out).result?.readiness === "joined", repaired);
            const ready = await status();
            const registered = existsSync(userConfig) ? JSON.parse(readFileSync(userConfig, "utf8")).mcpServers.cotal : undefined;
            check("the same Manager advertises Claude from the new PATH directory only with the installed user wake channel", sameManager(ready) && inventory(ready)?.state === "available" && registered?.args.includes(join(home, "claude-plugin", "cotal", "dist", "seat.cjs")) && existsSync(join(home, "claude-installed")) && !existsSync(join(participant, ".mcp.json")), ready);
            if (repaired.code === 0) {
              const stopped = await run("stop", "daemon_claude_wake", "--space", ON, "--on", view.instanceId, "--json");
              check("the late-started Claude seat stops through its original Manager", stopped.code === 0, stopped);
            }
            return;
          }
          const reason = view.connectors.find((row: any) => row.agent === "claude" && row.state === "unavailable")?.reason;
          check("Claude is unavailable when user MCP registration fails", reason?.includes("fixture registration blocked") && !existsSync(userConfig), { view });
          check("setup connects the agent host all the same, and says that no agent can be launched and why", setup.code === 0 && hostOnly(setup.doc.result)
            && setup.doc.result.steps?.some((step: { step: string; outcome: string; detail: string }) => step.step === "applications" && step.outcome === "unavailable" && step.detail.includes("fixture registration blocked")), setup);
          const first = await launch(view.instanceId);
          check("Claude spawn refusal names the daemon setup command", first.code !== 0 && first.out.includes(remedy), first);
          const before = await run("status", "--plain");
          check("status reports a missing wake entry with daemon guidance", before.out.includes("not registered") && before.out.includes("cotal daemon setup --space <space>"), before);
          rmSync(join(home, "reject-claude-registration"));
          const repaired = await cli("setup", "--space", ON);
          const manager = repaired.doc.result?.manager;
          check("daemon setup retries installation and reports Claude available", repaired.code === 0 && manager?.connectors.some((row: any) => row.agent === "claude" && row.state === "available"), repaired);
          const registered = JSON.parse(readFileSync(userConfig, "utf8")).mcpServers.cotal;
          check("Claude has the user-scope wake entry and installed plugin without a prepared project", registered.args.includes(join(home, "claude-plugin", "cotal", "dist", "seat.cjs")) && existsSync(join(home, "claude-installed")) && !existsSync(join(participant, ".mcp.json")), registered);
          const second = await launch(manager.instanceId);
          check("Claude launches and joins from the daemon-only computer", second.code === 0 && JSON.parse(second.out).result?.readiness === "joined", second);
          if (second.code === 0) {
            const stopped = await run("stop", "daemon_claude_wake", "--space", ON, "--on", manager.instanceId, "--json");
            check("Claude seat stops through its hosted Manager", stopped.code === 0, stopped);
          }
          return;
        }
        if (setup.doc.result?.manager?.state !== "answering") throw new Error("setup did not become launch-ready");
        const manager = setup.doc.result.manager;
        if (managerUpdateRepro) {
          const before = await cachedDaemonStatus({ paths });
          assert.equal(before?.version, "0.151.2");
          assert.equal(before?.managers?.find(row => row.space === ON)?.state, "answering");
          assert.equal(findMesh(ON)?.server, brokerPathUrl);
          assert.equal(await isReachable(brokerPathUrl), true);
          const updater = spawn(join(globalPrefix, "bin", "cotal"), ["update", "--self"], { cwd: root, env: { ...env, npm_config_prefix: globalPrefix }, stdio: ["ignore", "pipe", "pipe"], timeout: 420_000, killSignal: "SIGKILL" });
          let output = "";
          updater.stdout.on("data", chunk => { output += String(chunk); });
          updater.stderr.on("data", chunk => { output += String(chunk); });
          let finished = false;
          const replacementStates = new Set<string>();
          const observeReplacement = serviceDnsUpdateRepro || proxyUpdateRepro || liveWssUpdateRepro ? (async () => {
            while (!finished) {
              const status = await cachedDaemonStatus({ paths });
              const row = status?.managers?.find(manager => manager.space === ON);
              if (status?.version === "0.151.3" && row) replacementStates.add(`${row.state}:${row.connection?.state ?? "unconfirmed"}`);
              await sleep(250);
            }
          })() : undefined;
          try {
            const code = await new Promise<number | null>((resolve, reject) => { updater.once("error", reject); updater.once("close", resolve); });
            finished = true;
            await observeReplacement;
            const afterRestartMs = interferenceAt === undefined ? undefined : Date.now() - interferenceAt;
            const after = await cachedDaemonStatus({ paths });
            const brokerReachable = await isReachable(brokerPathUrl);
            console.log("Manager update result", { code, afterRestartMs, version: after?.version, automatic: after?.update?.automatic, brokerReachable, replacementStates: [...replacementStates], output });
            assert.notEqual(after?.pid, before?.pid);
            assert.notEqual(afterRestartMs, undefined, "the test must change conditions at replacement");
            if (wholeHostUpdateRepro) {
              for (const url of [`${idpUrl}/jwks`, `${idpOrigin}/space/${ON}/manager-service-authority`]) {
                await assert.rejects(fetch(url, { signal: AbortSignal.timeout(2000) }));
              }
              assert.equal(await isReachable(servers), true, "the backing broker still answers outside the cut edge");
            }
            if (serviceDnsUpdateRepro || proxyUpdateRepro || liveWssUpdateRepro) {
              assert.equal(brokerReachable, true, "the restored Manager has a reachable broker");
              if (serviceDnsUpdateRepro) assert.ok(replacementStates.has("restarting:unreachable"), "the replacement reported an outage that the updater did not confirm");
              else assert.deepEqual([...replacementStates].filter(state => state.startsWith("restarting:")), ["restarting:unconfirmed"], "the candidate must not report proxy ambiguity or a WSS response as an outage");
              check("unconfirmed outage blocks publication and restores the answering predecessor", code === 1 && after?.version === "0.151.2" && after.update?.automatic === true && after.managers?.find(row => row.space === ON)?.state === "answering", output);
              assert.match(output, /Restoring verified cotal-ai@0\.151\.2/);
              assert.doesNotMatch(output, /hosted Manager for .* is not connected/);
            } else if (brokerUpdateRepro || wholeHostUpdateRepro) {
              check("a failed broker dial does not delay activation or pause automatic updates", code === 0 && after?.version === "0.151.3" && after.update?.automatic === true && !brokerReachable && afterRestartMs! < 90_000, output);
              assert.equal(output.split(`hosted Manager for ${ON} is not connected: 127.0.0.1 is not answering`).length, 2, output);
              brokerPathUp = true;
              hostedEdgeUp = true;
              await cutListener;
              const listener = wholeHostUpdateRepro ? idp : brokerPath;
              const port = wholeHostUpdateRepro ? Number(new URL(idpOrigin).port) : brokerPathPort;
              await new Promise<void>(resolve => listener.listen(port, "127.0.0.1", resolve));
              const deadline = Date.now() + 60_000;
              while (Date.now() < deadline && (await cachedDaemonStatus({ paths }))?.managers?.find(row => row.space === ON)?.state !== "answering") await sleep(250);
              const recovered = await cachedDaemonStatus({ paths });
              check("the replacement reconnects without another update", recovered?.pid === after?.pid && recovered?.managers?.find(row => row.space === ON)?.state === "answering", recovered);
            } else {
              check("a broken Manager with a reachable broker restores the previous generation", code === 1 && after?.version === "0.151.2" && after.update?.automatic === true && brokerReachable && after.managers?.find(row => row.space === ON)?.state === "answering", output);
              if (invalidManagerRepro) assert.match(output, /hosted Manager .*: .*seat-cap record .*is not valid JSON/);
              else assert.match(output, /no convergence progress for 120s.*: hosted Manager/);
              assert.doesNotMatch(output, /hosted Manager for .* is not connected/);
              assert.match(output, /Restoring verified cotal-ai@0\.151\.2/);
            }
          } finally {
            finished = true;
            await observeReplacement;
            brokerPathUp = true;
            hostedEdgeUp = true;
            stallBrokerHandshake = false;
            refuseWebSocketUpgrade = false;
            if (capRecord) rmSync(capRecord, { force: true });
          }
          return;
        }
        if (process.argv.includes("--hosted-refusal-repro")) {
          assert.equal(manager.lastRefusal, undefined, "a verified answering Manager supersedes its previous refusal");
          assert.ok(!existsSync(join(home, "daemon", spaceSegment(ON), "manager-refusal.json")));
          const refreshed = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }, 25_000));
          assert.equal(refreshed.state, "answering");
          assert.equal(refreshed.lastRefusal, undefined);
          const repeated = resultOf(await ask(paths.socket, { op: "manager-start", space: ON }, 25_000));
          assert.equal(repeated.state, "answering");
          assert.equal(repeated.lastRefusal, undefined);
          const human = await plainCommand("status", "--space", ON);
          assert.equal(human.code, 0);
          assert.ok(!human.out.includes("Last refusal:"), "human status omits the superseded refusal");
          // A second member, who holds the supervise scope, signs in on this computer. The Manager's instance
          // stays registered to the first (#12663).
          const member = "second-member", stateDir = ctx[0]!.stateDir;
          const secondOwner = deriveOwnerForIdpSubject((await loadOwnerSecret(ctx[0]!.store, ON))!, idpOrigin, member);
          const grantSecond = (scope: string[]) => grantActor(stateDir, { owner: secondOwner, actor: "cli", scope, allowSubscribe: [], allowPublish: [] });
          await cli("service-disconnect", "--space", ON);
          grantSecond(["supervise", "spawn"]);
          signedInMember = member;
          saveIdpSession(home, idpUrl, { token: SESSION, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: member });
          const foreign = resultOf(await ask(paths.socket, { op: "manager-start", space: ON }, 100_000));
          console.log("HOSTED_REFUSAL another member", JSON.stringify(foreign));
          assert.equal(foreign.state, "refused");
          assert.match(foreign.lastRefusal, /gate belongs to/, "the refusal names the member the instance is registered to");
          assert.doesNotMatch(foreign.next, /scope/, "a member who holds the scope is not told to ask for it");
          assert.match(foreign.next, /account that registered this computer's Manager.*cotal daemon login --idp /);
          grantSecond(["spawn"]);
          const scopeless = resultOf(await ask(paths.socket, { op: "manager-start", space: ON }, 100_000));
          assert.equal(scopeless.state, "refused");
          assert.match(scopeless.lastRefusal, /needs scope "supervise"/);
          assert.match(scopeless.next, /grant your cli actor the supervise scope/, "a member without the scope is told to ask for it");
          signedInMember = undefined;
          saveIdpSession(home, idpUrl, { token: SESSION, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "machine-owner" });
          const returned = resultOf(await ask(paths.socket, { op: "manager-start", space: ON }, 100_000));
          assert.equal(returned.state, "answering", "signing in with the account that registered the Manager starts it again");
          assert.equal(returned.instanceId, manager.instanceId);

          // The space refuses this computer's registration and names no reason. Only the person's own choice replaces it.
          const first = manager.instanceId as string, asked: string[] = [], noReason = () => ({ error: "fixture refusal without a reason" });
          const space403 = (answer: (instanceId: string) => object | undefined) => { asked.length = 0; refusePrepare = instanceId => { asked.push(instanceId); return answer(instanceId); }; };
          const recorded = (): string => {
            const dir = join(daemonManagerRoot(ON, home), ".cotal"), files = readdirSync(dir).filter(name => /^remote-manager\..+\.json$/.test(name));
            assert.equal(files.length, 1, "one identity is recorded");
            return JSON.parse(readFileSync(join(dir, files[0]!), "utf8")).instanceId;
          };
          const hostRow = async () => resultOf(await ask(paths.socket, { op: "manager-status", space: ON }, 25_000));
          const startsAgain = async () => resultOf(await ask(paths.socket, { op: "manager-start", space: ON }, 100_000));
          const settles = async (state: string) => {
            let row = await hostRow();
            for (const until = Date.now() + 100_000; row.state !== state && Date.now() < until; row = await hostRow()) await sleep(250);
            assert.equal(row.state, state, JSON.stringify(row));
            return row;
          };
          const app = async (request: Record<string, unknown>) => {
            const bridge = spawn(cliNode, [cliEntry, "daemon", "desktop"], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"], timeout: 120_000 });
            let output = "", diagnostics = "";
            bridge.stdout.on("data", bytes => { output += String(bytes); });
            bridge.stderr.on("data", bytes => { diagnostics += String(bytes); });
            bridge.stdin.end(JSON.stringify(request) + "\n");
            const code = await new Promise<number | null>((resolve, reject) => { bridge.once("error", reject); bridge.once("close", resolve); });
            assert.equal(code, 0, diagnostics + output);
            return JSON.parse(output.trim().split("\n").at(-1)!) as { ok: boolean; result?: any; error?: unknown };
          };
          const planned = async () => {
            const plan = await app({ op: "repair-plan", space: ON });
            assert.equal(plan.ok, true, JSON.stringify(plan));
            return plan.result as import("../daemon/repair.js").RepairPlan;
          };
          const chooses = async (digest: string, consent = ["replace-service-registration"]) => app({ op: "repair-apply", space: ON, digest, consent });

          space403(noReason);
          await killAndAwaitExit(child, "SIGTERM");
          child = await startDaemon();
          const refusedRow = await settles("refused");
          console.log("HOSTED_REFUSAL without a reason", JSON.stringify(refusedRow));
          assert.equal(refusedRow.refusedInstance, first);
          assert.match(refusedRow.next, /^choose Register again on this space in the app, or run `cotal daemon repair`/);
          assert.equal((await startsAgain()).refusedInstance, first);
          assert.deepEqual([[...new Set(asked)], recorded()], [[first], first], "a start by itself replaces nothing");

          const offer = await planned();
          assert.deepEqual(offer.steps.map(({ step, outcome, consent, refusedHost }) => ({ step, outcome, consent, refusedHost })), [{ step: "service-registration", outcome: "fix", consent: "replace-service-registration", refusedHost: true }]);
          space403(noReason);
          assert.equal((await chooses(offer.digest, [])).ok, false, "the person is asked first");
          assert.deepEqual([asked, recorded()], [[], first]);

          // The space refuses the new one too.
          const denied = await chooses(offer.digest);
          console.log("HOSTED_REFUSAL new registration refused", JSON.stringify(denied));
          assert.deepEqual([denied.ok, denied.result?.repaired], [true, false]);
          assert.deepEqual([asked.length, asked[0], asked[1] !== first, recorded()], [2, first, true, first], "a new registration asks once and isn't kept");
          const deniedRow = await settles("refused");
          assert.equal(deniedRow.refusedInstance, undefined);
          assert.match(deniedRow.next, /^ask the space owner to help with this refusal/);
          assert.deepEqual((await planned()).steps, []);

          // Every refusal that names a reason keeps its own next step, also one that this version doesn't know.
          for (const refusal of ["scope-missing", "instance-owned-by-another", "a-later-kind"]) {
            space403(() => ({ error: `fixture refusal: ${refusal}`, refusal }));
            const named = await startsAgain();
            assert.deepEqual([named.state, named.refusedInstance, (await planned()).steps, [...new Set(asked)], recorded()], ["refused", undefined, [], [first], first], refusal);
          }

          // The space accepts the new one.
          space403(instanceId => instanceId === first ? noReason() : undefined);
          assert.equal((await startsAgain()).refusedInstance, first);
          const second = await planned(), removalsBefore = deregisterRequests;
          asked.length = 0;
          const accepted = await chooses(second.digest);
          console.log("HOSTED_REFUSAL new registration accepted", JSON.stringify(accepted));
          assert.deepEqual([accepted.ok, accepted.result?.repaired], [true, true]);
          const registered = await settles("answering");
          assert.notEqual(registered.instanceId, first);
          assert.deepEqual([asked[0], new Set(asked).size, recorded(), registered.refusedInstance, registered.lastRefusal], [first, 2, registered.instanceId, undefined, undefined]);
          assert.ok(deregisterRequests > removalsBefore, "the old registration is removed");
          assert.equal(JSON.parse(readFileSync(managerCleanupFile(home, ON), "utf8")).instanceId, registered.instanceId);
          refusePrepare = undefined;
          assert.deepEqual((await planned()).steps, []);
          console.log("HOSTED_REFUSAL a refused registration was replaced once, by the person's own choice");
          return;
        }
        if (retiredAppRuntime) {
          assert.ok(repairedAppSelection && existsSync(repairedAppSelection), "the initial hosted start published the current connector selection");
          const current = JSON.parse(readFileSync(repairedAppSelection, "utf8"));
          if (!hostedRepairRefusal) {
            assert.notEqual(current.root, originalAppSet);
            check("hosted start repaired the predecessor selection and reached answering", manager.state === "answering");
          }
          assert(manager.connectors?.some((connector: { agent: string; state: string }) => connector.agent === "daemon-smoke" && connector.state === "available"));
          if (hostedRepairRefusal) {
            const manifest = join(current.root, "extensions", "extensions.json");
            const stamp = join(current.root, "seed", "stamp.json");
            const originalStamp = readFileSync(stamp, "utf8");
            const inventory = readFileSync(manifest, "utf8");
            const skew = JSON.parse(inventory);
            skew.extensions.push({ pkg: "@cotal-ai/connector-claude-code", version: "0.0.0", source: "seeded", commands: [], provides: [{ kind: "connector", name: "claude" }] });
            writeFileSync(manifest, JSON.stringify(skew));
            // Repair must never move a newer store back to this app's release.
            writeFileSync(stamp, JSON.stringify({ generation: "999.0.0" }));
            try {
              const attempted = await ask(paths.socket, { op: "manager-start", space: ON }, 25_000);
              assert.equal(attempted.ok, false);
              const still = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }, 25_000));
              assert.equal(still.state, "answering");
              assert.equal(still.pid, manager.pid);
              assert.equal(still.restarts, manager.restarts);
              check("failed unattended repair preserved the answering Manager", /connector-claude-code@0\.0\.0 does not match.*Automatic connector repair failed/.test((attempted.error as { message?: string } | undefined)?.message ?? ""));
            } finally { writeFileSync(manifest, inventory); writeFileSync(stamp, originalStamp); }
            return;
          }
          const observeCli = async (...args: string[]) => {
            const command = spawn(process.execPath, [join(repo, "bin/dist/cotal.js"), ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
            let out = "", err = "";
            command.stdout.on("data", b => { out += String(b); });
            command.stderr.on("data", b => { err += String(b); });
            const code = await new Promise<number | null>((resolve, reject) => { command.once("error", reject); command.once("close", resolve); });
            return { code, out, err };
          };
          const app = join(retiredAppRuntime, "../../..");
          const birth = processBirth(manager.pid);
          assert(birth);
          renameSync(app, `${app}.retired`);
          try {
            assert(!existsSync(cliEntry) && !existsSync(cliNode));
            const observe = await observeCli("ps", "--on", manager.instanceId, "--space", ON, "--json");
            assert.equal(observe.code, 0, observe.out + observe.err);
            assert(JSON.parse(observe.out).result.managers.some((row: any) => row.instanceId === manager.instanceId && row.state === "answered"), observe.out);
            console.log(`  retired runtime: public ps answered on original instance ${manager.instanceId}`);
            const launch = await observeCli("spawn", "--agent", "daemon-smoke", "--on", manager.instanceId, "--name", "retired_runtime_seat", "--detach", "--no-events", "--space", ON);
            console.log(`  retired runtime: public spawn exited ${launch.code}\n${launch.out}${launch.err}`);
            assert.equal(launch.code, 0, launch.out + launch.err);
            const after = await observeCli("ps", "--on", manager.instanceId, "--space", ON, "--json");
            assert.equal(after.code, 0, after.out + after.err);
            const seats = JSON.parse(after.out).result;
            check("retained hosted Manager joins a seat on first use of the installed connector",
              processBirth(manager.pid) === birth && seats.managers.some((row: any) => row.instanceId === manager.instanceId && row.state === "answered")
                && seats.items.some((row: any) => row.name === "retired_runtime_seat" && typeof row.lifecycleUid === "string"), seats);
          } finally {
            renameSync(`${app}.retired`, app);
          }
          return;
        }
        if (deferredActivationRepro) {
          const extensionRoot = installedExtensionRoot();
          assert.notEqual(extensionRoot, prefix, "hosted setup must select a connector set even with a current shared stamp");
          const selection = JSON.parse(readFileSync(join(dirname(dirname(extensionRoot)), "selection.json"), "utf8"));
          assert.equal(selection.version, "0.151.2");
          assert.equal(selection.root, dirname(extensionRoot));
          const target = await resolveControlTarget({ space: ON }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw", readOnly: true });
          const caller = { versionSkew: (text: string) => text, roster: async () => [] };
          const seat = "deferred_activation_seat";
          const request = (command: "start" | "stop" | "managerStatus", body?: Record<string, unknown>) =>
            askManager(caller, ON, target.server, command, body, target.auth, "owner", 40_000, { instanceId: manager.instanceId });
          const installed = async (...args: string[]) => {
            const proc = spawn(join(globalPrefix, "bin", "cotal"), args, { cwd: root, env: { ...env, npm_config_prefix: globalPrefix }, stdio: ["ignore", "pipe", "pipe"], timeout: 360_000, killSignal: "SIGKILL" });
            let text = "";
            proc.stdout.on("data", b => { text += String(b); });
            proc.stderr.on("data", b => { text += String(b); });
            const code = await new Promise<number | null>((resolve, reject) => { proc.once("error", reject); proc.once("close", resolve); });
            console.log("DEFERRED_ACTIVATION command", JSON.stringify({ args, code, text }));
            return { code, text };
          };
          const daemon = async () => {
            const observed = await cli("status");
            assert.equal(observed.code, 0, observed.err);
            return observed.doc.result;
          };
          const { legacyStopConsentHint, waitForLegacySeats } = await import("../daemon/update-watcher-admission.js");
          const start = () => request("start", { name: seat, agent: "daemon-smoke", events: false, persona: { prompt: "Owned activation regression, no model.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } });
          const started = await start();
          assert.ok(started.ok, started.error);
          try {
            const before = await daemon();
            assert.equal(before.version, "0.151.2");
            assert.equal(before.generation, undefined);
            const record = join(home, `update-activation-${createHash("sha256").update(cliEntry).digest("hex")}.json`);
            if (!workflowActivationRepro) {
              const initial = await installed("update", "--self");
              assert.equal(initial.code, 0, initial.text);
              assert.ok(initial.text.includes(process.platform === "linux" ? legacyStopConsentHint : waitForLegacySeats), initial.text);
              assert.match(initial.text, /cotal-ai@0\.151\.3 in use and reconciled/);
              assert.ok(!existsSync(record), "the legacy occupancy deferral belongs to the service watcher");
              const waiting = await daemon();
              const occupied = await request("managerStatus");
              assert.equal(waiting.pid, before.pid);
              assert.equal(waiting.version, "0.151.2");
              assert.ok(occupied.ok && (occupied.data as any).stopImpact?.agents?.some((agent: any) => agent.name === seat && agent.lifecycleUid === (started.data as any).lifecycleUid));
              check("Publication leaves the old service and the same occupied seat running", true);
              if (legacyStopConsentRepro) {
                const legacyRecord = JSON.stringify({ v: 1, installation: cliEntry, target: "0.151.3", reason: waitForLegacySeats });
                writeFileSync(record, legacyRecord, { mode: 0o600 });
                const retry = await installed("update", "--self");
                assert.equal(retry.code, 0, retry.text);
                assert.match(retry.text, /switch the background service now instead of waiting.*cotal update --self --stop-agents/);
                assert.equal((await daemon()).pid, before.pid);
                writeFileSync(record, "{", { mode: 0o600 });
                const refused = await installed("update", "--self", "--stop-agents");
                assert.notEqual(refused.code, 0, refused.text);
                assert.equal((await daemon()).pid, before.pid);
                writeFileSync(record, legacyRecord, { mode: 0o600 });
                const activation = await installed("update", "--self", "--stop-agents");
                const ready = await daemon();
                check("Current self-update honors stop consent after a legacy activation deferral", activation.code === 0 && ready.version === "0.151.3" && ready.agents?.every((row: any) => row.state === "read" && row.agents.length === 0), { activation, ready });
                return;
              }
              if (deferredActivationEmpty) {
                const held = await ask(paths.socket, { op: "managers-prepare-restart", holdWorkflowsOnly: true });
                assert.equal(held.ok, true, JSON.stringify(held));
                try {
                  assert.ok((await request("stop", { name: seat })).ok, "the workflow hold must not fence agent controls");
                } finally {
                  const released = await ask(paths.socket, { op: "managers-abort-restart" });
                  assert.equal(released.ok, true, JSON.stringify(released));
                }
                check("The workflow hold allows the last agent to stop", true);
              } else {
                assert.ok((await request("stop", { name: seat })).ok);
              }
              const deadline = Date.now() + 60_000;
              for (;;) {
                const ready = await daemon().catch(() => undefined);
                if (ready?.version === "0.151.3" && ready.pid !== before.pid && !ready.generation && !existsSync(record)) break;
                assert.ok(Date.now() < deadline, JSON.stringify(ready));
                await sleep(250);
              }
              check("The watcher activates the published version after the last seat stops", true);
              return;
            }
            const withoutRecord = process.argv.includes("--workflow-activation-without-record");
            const file = join(root, "activation.cotal.js");
            writeFileSync(file, 'await checkpoint("release", "Continue the workflow?", { timeout: "3m" });');
            const run = async (...args: string[]) => {
              const reply = await installed("run", ...args, "--space", ON, "--json");
              assert.equal(reply.code, 0, reply.text);
              return JSON.parse(reply.text.split(/\r?\n/).find(line => line.startsWith("{"))!).result;
            };
            const { runId } = (await run("start", "--file", file)).result;
            const show = async (): Promise<RunStatusView> => (await run("show", runId)).view;
            const awaitRun = async (reached: (view: RunStatusView) => boolean) => {
              const deadline = Date.now() + 15_000;
              for (;;) {
                const view = await show();
                if (reached(view)) return view;
                assert.ok(Date.now() < deadline, JSON.stringify(view));
                await sleep(200);
              }
            };
            const open = (view: RunStatusView) => view.journal.some(row => row.kind === "step" && row.state === "pending" && row.asks === "Continue the workflow?");
            await awaitRun(open);
            const initial = await installed("update", "--self");
            assert.equal(initial.code, 0, initial.text);
            assert.match(initial.text, /cotal-ai@0\.151\.3 in use and reconciled/);
            const reason = JSON.parse(readFileSync(record, "utf8")).reason;
            assert.ok(typeof reason === "string" && reason.includes(`workflow run ${runId} in space ${ON}`), initial.text);
            if (withoutRecord) rmSync(record);
            const active = await show();
            assert.equal(active.status?.state, "running");
            if (withoutRecord) assert.ok((await request("stop", { name: seat })).ok);
            const during = await daemon();
            for (const flags of withoutRecord ? [] : [["--self", "--stop-agents"], ["--self"], []]) {
              const retry = await installed("update", ...flags);
              const after = await daemon();
              const observed = await show();
              assert.equal(retry.code, 0, retry.text);
              assert.ok(retry.text.includes(reason), retry.text);
              assert.equal(after.pid, during.pid);
              assert.equal(after.managers?.[0]?.pid, during.managers?.[0]?.pid);
              assert.deepEqual(observed.journal, active.journal);
              assert.equal(observed.status?.epoch, active.status?.epoch);
              if (!withoutRecord) assert(after.agents?.some((row: any) => row.space === ON && row.agents?.some((agent: any) => agent.name === seat && agent.lifecycleUid === (started.data as any).lifecycleUid)));
            }
            check("The workflow gate preserves the Manager and workflow journal", true);
            if (withoutRecord) assert.ok(!existsSync(record));
            else assert.equal(JSON.parse(readFileSync(record, "utf8")).reason, reason);
            const deadline = Date.now() + 30_000;
            for (;;) {
              const watching = await daemon();
              assert.equal(watching.pid, during.pid);
              if (watching.generation?.waiting === reason) break;
              assert.ok(Date.now() < deadline, JSON.stringify(watching.generation));
              await sleep(250);
            }
            const status = await installed("status", "--space", ON, "--json");
            assert.equal(status.code, 0, status.text);
            const report = JSON.parse(status.text.split(/\r?\n/).find(line => line.startsWith("{"))!);
            assert(report.result.hints.includes(reason));
            check("the generation watcher and status carry the same live reason as update", true);
            if (!withoutRecord) assert.ok((await request("stop", { name: seat })).ok);
            await run("answer", runId, "/checkpoint:release#0");
            const activationDeadline = Date.now() + 45_000;
            for (;;) {
              const ready = await daemon().catch(() => undefined);
              if (ready?.version === "0.151.3" && ready.pid !== during.pid && !ready.generation && !existsSync(record) && ready.managers?.some((manager: any) => manager.space === ON && manager.state === "answering")) break;
              assert.ok(Date.now() < activationDeadline, JSON.stringify(ready));
              await sleep(250);
            }
            const completed = await awaitRun(view => view.status?.state === "completed");
            assert.equal(completed.status?.epoch, active.status?.epoch);
            check("the service activates the release and clears the reason without another update command", true);
          } finally { await request("stop", { name: seat }).catch(() => {}); }
          return;
        }
        if (process.argv.includes("--current-update-repro")) {
          const target = await resolveControlTarget({ space: ON }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw", readOnly: true });
          const caller = { versionSkew: (text: string) => text, roster: async () => [] };
          const pin = { instanceId: manager.instanceId };
          const call = (op: "start" | "managerStatus" | "ps" | "stop", args?: Record<string, unknown>) => askManager(caller, ON, target.server, op, args, target.auth, "owner", 40_000, pin);
          const seatIdentity = (rows: unknown) => (rows as { pid: number; lifecycleUid: string }[]).map(({ pid, lifecycleUid }) => [pid, lifecycleUid]);
          const started = await call("start", { name: "idle_update_seat", agent: "daemon-smoke", events: false, persona: { prompt: "Owned updater regression, no model.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } });
          assert.equal(started.ok, true, started.error);
          // The pending operator extension is installed from this registry, so it serves the checkout's own build.
          // Shaped as published: the built dist and a manifest without workspace-only fields.
          const tmuxSource = join(repo, "extensions/tmux");
          assert.ok(existsSync(join(tmuxSource, "dist/index.js")), "build @cotal-ai/tmux before --current-update-repro");
          const { devDependencies: _dev, scripts: _scripts, ...tmuxManifest } = JSON.parse(readFileSync(join(tmuxSource, "package.json"), "utf8")) as Record<string, unknown>;
          const tmuxStage = join(root, "current-update-tmux", "package");
          mkdirSync(tmuxStage, { recursive: true });
          cpSync(join(tmuxSource, "dist"), join(tmuxStage, "dist"), { recursive: true });
          writeFileSync(join(tmuxStage, "package.json"), JSON.stringify(tmuxManifest));
          const tmuxArchive = join(root, "current-update-tmux.tgz");
          const packed = spawnSync("tar", ["-czf", tmuxArchive, "-C", dirname(tmuxStage), "package"]);
          assert.equal(packed.status, 0, String(packed.stderr));
          const tmuxBytes = readFileSync(tmuxArchive);
          const metadata = createHttpServer((req, res) => {
            const name = decodeURIComponent((req.url ?? "").slice(1).split("?")[0]!);
            if (name === "current-update-tmux.tgz") { res.end(tmuxBytes); return; }
            if (name === "@cotal-ai/tmux") {
              const dist = { tarball: `http://127.0.0.1:${(metadata.address() as AddressInfo).port}/current-update-tmux.tgz`, integrity: `sha512-${createHash("sha512").update(tmuxBytes).digest("base64")}` };
              res.end(JSON.stringify({ name, "dist-tags": { latest: tmuxManifest.version }, versions: { [String(tmuxManifest.version)]: { ...tmuxManifest, dist } } }));
              return;
            }
            res.end(JSON.stringify({ name: "cotal-ai", "dist-tags": { latest: fixtureVersion }, versions: { [fixtureVersion]: { name: "cotal-ai", version: fixtureVersion } } }));
          });
          await new Promise<void>(resolve => metadata.listen(0, "127.0.0.1", resolve));
          try {
            const status = await call("managerStatus");
            assert.equal((status.data as { custody: string }).custody, "legacy");
            assert.equal((status.data as { agentCount: number }).agentCount, 1);
            const before = await call("ps");
            assert.equal(before.ok, true, before.error);
            assert.equal(seatIdentity(before.data).length, 1);
            const updateEnv = { ...Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("COTAL_"))), COTAL_HOME: home,
              COTAL_ALLOW_CHECKOUT_SEED: "1", npm_config_registry: `http://127.0.0.1:${(metadata.address() as AddressInfo).port}` };
            const { legacyStopConsentHint } = await import("../daemon/update-watcher-admission.js");
            const seatPid = (before.data as { pid: number }[])[0]!.pid;
            const seatStart = processBirth(seatPid);
            assert.ok(seatStart, "the seat's process start must be readable");
            for (const mode of ["self", "plain", "nonterminal", "seed-pending", "pending"] as const) {
              const seedStamp = join(root, "config", "cotal", "seed", "stamp.json");
              // Pending seed or extension work no longer asks: on Linux a legacy seat defers activation, and
              // connectors are written beside the copy the running seat uses, so the update reconciles it and exits 0.
              const pending = mode === "pending";
              const seedPending = mode === "seed-pending";
              const reconciles = pending || seedPending;
              const nonterminal = mode === "nonterminal";
              if (nonterminal) rmSync(unitReceiptFile(paths));
              if (mode === "seed-pending") writeFileSync(seedStamp, JSON.stringify({ generation: "0.0.1" }));
              if (mode === "pending") {
                // A real installation records each operator extension as a prefix dependency, so npm keeps it
                // while it reinstalls a sibling. Record the hand-placed fixture connector the same way.
                const connectorSource = join(root, "current-update-connector");
                cpSync(join(prefix, "node_modules", "daemon-smoke-connector"), connectorSource, { recursive: true });
                const added = spawnSync(process.execPath, [cliEntry, "ext", "add", connectorSource], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
                assert.equal(added.status, 0, `fixture connector ext add exited ${added.status}: ${(added.stdout + added.stderr).slice(-600)}`);
                const inventory = join(prefix, "extensions.json");
                const manifest = JSON.parse(readFileSync(inventory, "utf8"));
                manifest.extensions.push({ pkg: "@cotal-ai/tmux", version: "0.161.1", spec: "@cotal-ai/tmux@0.161.1", provides: [], commands: [], connectors: [] });
                writeFileSync(inventory, JSON.stringify(manifest));
              }
              const args = [cliEntry, "update", ...(mode === "self" ? ["--self"] : [])];
              const command = [process.execPath, ...args].map(value => `'${value.replaceAll("'", "'\\''")}'`).join(" ");
              const updating = nonterminal
                ? spawn(process.execPath, args, { cwd: root, env: { ...updateEnv, ...smokeTelemetryOff }, stdio: ["ignore", "pipe", "pipe"], timeout: 75_000 })
                : spawn("script", ["-q", "-e", "-c", command, "/dev/null"], { cwd: root, env: { ...updateEnv, ...smokeTelemetryOff }, stdio: ["pipe", "pipe", "pipe"], timeout: 75_000 });
              let text = "", declined = false;
              updating.stdout.on("data", chunk => { text += String(chunk); if (!declined && text.includes("[y/N]")) { declined = true; updating.stdin?.write("N\n"); } });
              updating.stderr.on("data", chunk => { text += String(chunk); });
              const code = await new Promise<number | null>((resolve, reject) => { updating.once("error", reject); updating.once("close", resolve); });
              // The cell cuts its failure message, so name the exit code and keep the end of the output.
              if (code !== 0 || declined) console.log(`CURRENT_UPDATE ${mode} exit ${code}${declined ? " after a prompt" : ""}`, text.slice(-600));
              assert.equal(code, 0, `update (${mode}) exited ${code}: ${text.slice(-600)}`);
              assert.equal(declined, false, `update (${mode}) prompted: ${text.slice(-600)}`);
              assert.match(text, /no newer latest tag/);
              assert.match(text, mode === "self" ? /installed package closure is current/ : reconciles ? /connectors reconciled/ : /connector integrations refreshed/);
              if (nonterminal) assert.match(text, /no recorded user service, left running/);
              if (reconciles) assert.ok(text.includes(legacyStopConsentHint), text);
              if (seedPending) assert.equal(JSON.parse(readFileSync(seedStamp, "utf8")).generation, fixtureVersion, "the update reconciles pending seed work");
              if (pending) {
                assert.ok(text.includes(`Reconciling extension @cotal-ai/tmux@${fixtureVersion}`), text);
                const recorded = (JSON.parse(readFileSync(join(prefix, "extensions.json"), "utf8")).extensions as { pkg: string; version: string }[]).find(entry => entry.pkg === "@cotal-ai/tmux");
                assert.equal(recorded?.version, fixtureVersion, "the update reconciles the pending operator extension");
              }
              const after = await call("ps");
              assert.equal(after.ok, true, after.error);
              assert.deepEqual(seatIdentity(after.data), seatIdentity(before.data));
              assert.equal(processBirth(seatPid), seatStart, "the seat's process is the one that started before the update");
              const daemonAfter = resultOf(await ask(paths.socket, { op: "status" }));
              assert.equal(daemonAfter.pid, child.pid);
              assert.equal(daemonAfter.managers.find((row: any) => row.instanceId === manager.instanceId)?.pid, manager.pid);
              check(`update (${mode}) gives the expected admission result and preserves the daemon, Manager and seat`, true);
            }
          } finally {
            await call("stop", { name: "idle_update_seat" });
            await new Promise<void>(resolve => metadata.close(() => resolve()));
          }
          return;
        }
        if (process.argv.includes("--update-stop-agents-repro")) {
          const target = await resolveControlTarget({ space: ON }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw", readOnly: true });
          const caller = { versionSkew: (text: string) => text, roster: async () => [] };
          const pin = { instanceId: manager.instanceId };
          const started = await askManager(caller, ON, target.server, "start", { name: "idle_update_seat", agent: "daemon-smoke", events: false, persona: { prompt: "Owned updater regression, no model.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } }, target.auth, "owner", 40_000, pin);
          assert.equal(started.ok, true, started.error);
          let updateLatest = "0.164.1";
          const metadata = createHttpServer(async (req, res) => {
            if (req.url?.endsWith(".tgz")) {
              const upstream = await fetch(`https://registry.npmjs.org${req.url}`);
              res.writeHead(upstream.status); res.end(Buffer.from(await upstream.arrayBuffer())); return;
            }
            res.end(JSON.stringify({ name: "cotal-ai", "dist-tags": { latest: updateLatest }, versions: { [updateLatest]: { name: "cotal-ai", version: updateLatest } } }));
          });
          await new Promise<void>(resolve => metadata.listen(0, "127.0.0.1", resolve));
          try {
            const updating = spawn(process.execPath, [cliEntry, "update", "--self", "--space", ON], { cwd: root, env: { ...env, npm_config_registry: `http://127.0.0.1:${(metadata.address() as AddressInfo).port}` }, stdio: ["ignore", "pipe", "pipe"] });
            let text = "";
            updating.stdout.on("data", chunk => { text += String(chunk); });
            updating.stderr.on("data", chunk => { text += String(chunk); });
            const code = await new Promise<number | null>(resolve => updating.once("close", resolve));
            console.log("UPDATE_STOP_AGENTS baseline", JSON.stringify({ code, text }));
            assert.notEqual(code, 0);
            assert.match(text, /cannot preserve running agents.*idle_update_seat/);
            const status = await askManager(caller, ON, target.server, "managerStatus", undefined, target.auth, "owner", 10_000, pin);
            assert.equal((status.data as { agentCount: number }).agentCount, 1, "refusal must leave owned seat alive");
            if (process.argv.includes("--after-fix")) {
              const deferred = await ask(paths.socket, { op: "managers-prepare-restart" }, 30_000);
              assert.equal(deferred.ok, false);
              assert.match(JSON.stringify(deferred), /idle_update_seat/, "unattended deferral names blocking agents");
            }
            if (process.argv.includes("--pending-reconcile-repro")) {
              updateLatest = fixtureVersion;
              const manifestFile = join(prefix, "extensions.json");
              const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
              manifest.extensions.push({ pkg: "@cotal-ai/tmux", version: "0.161.1", spec: "@cotal-ai/tmux@0.161.1", provides: [{ kind: "runtime", name: "tmux" }], commands: [], connectors: [] });
              writeFileSync(manifestFile, JSON.stringify(manifest));
              const pending = spawn(process.execPath, [cliEntry, "update", "--self", "--space", ON], { cwd: root, env: { ...env, npm_config_registry: `http://127.0.0.1:${(metadata.address() as AddressInfo).port}` }, stdio: ["ignore", "pipe", "pipe"] });
              let pendingText = "";
              pending.stdout.on("data", chunk => { pendingText += String(chunk); });
              pending.stderr.on("data", chunk => { pendingText += String(chunk); });
              await new Promise<void>(resolve => pending.once("close", () => resolve()));
              console.log("UPDATE_PENDING same generation", pendingText);
              assert.match(pendingText, /cannot preserve running agents/);
              if (!process.argv.includes("--after-fix")) {
                manifest.extensions.pop();
                writeFileSync(manifestFile, JSON.stringify(manifest));
              }
            }
            if (process.argv.includes("--after-fix")) {
              const terminal = process.argv.includes("--terminal-consent");
              if (terminal) {
                const command = [process.execPath, cliEntry, "update", "--self", "--space", ON].map(value => `'${value.replaceAll("'", "'\\''")}'`).join(" ");
                const declined = spawn("script", ["-q", "-e", "-c", command, "/dev/null"], { cwd: root, env: { ...env, npm_config_registry: `http://127.0.0.1:${(metadata.address() as AddressInfo).port}` }, stdio: ["pipe", "pipe", "pipe"] });
                let declinedText = "", declinedAnswered = false;
                declined.stdout.on("data", chunk => { declinedText += String(chunk); if (!declinedAnswered && declinedText.includes("[y/N]")) { declinedAnswered = true; declined.stdin.write("no\n"); } });
                declined.stderr.on("data", chunk => { declinedText += String(chunk); });
                assert.notEqual(await new Promise<number | null>(resolve => declined.once("close", resolve)), 0);
                const occupied = await askManager(caller, ON, target.server, "managerStatus", undefined, target.auth, "owner", 10_000, pin);
                assert.equal((occupied.data as { agentCount: number }).agentCount, 1, "terminal decline preserves the seat");
              }
              if (process.argv.includes("--pending-reconcile-repro")) {
                env.COTAL_ALLOW_CHECKOUT_SEED = "1";
                writeFileSync(join(root, "repair.npmrc"), "@cotal-ai:registry=https://registry.npmjs.org/\n");
                env.npm_config_userconfig = join(root, "repair.npmrc");
              }
              const approvedArgs = [cliEntry, "update", "--self", ...(terminal ? [] : ["--stop-agents"]), "--space", ON];
              const approved = terminal
                ? spawn("script", ["-q", "-e", "-c", [process.execPath, ...approvedArgs].map(value => `'${value.replaceAll("'", "'\\''")}'`).join(" "), "/dev/null"], { cwd: root, env: { ...env, npm_config_registry: `http://127.0.0.1:${(metadata.address() as AddressInfo).port}` }, stdio: ["pipe", "pipe", "pipe"] })
                : spawn(process.execPath, approvedArgs, { cwd: root, env: { ...env, npm_config_registry: `http://127.0.0.1:${(metadata.address() as AddressInfo).port}` }, stdio: ["pipe", "pipe", "pipe"] });
              let approvedText = "", answered = false;
              approved.stdout.on("data", chunk => { approvedText += String(chunk); if (terminal && !answered && approvedText.includes("[y/N]")) { answered = true; approved.stdin.write("yes\n"); } });
              approved.stderr.on("data", chunk => { approvedText += String(chunk); });
              const approvedCode = await new Promise<number | null>(resolve => approved.once("close", resolve));
              console.log("UPDATE_STOP_AGENTS consent", JSON.stringify({ code: approvedCode, text: approvedText }));
              if (process.argv.includes("--pending-reconcile-repro")) {
                assert.equal(approvedCode, 0, approvedText);
                assert.match(approvedText, /Built-in connectors/, "same-version pending update must reach guarded reconciliation");
                const repaired = JSON.parse(readFileSync(join(prefix, "extensions.json"), "utf8"));
                assert.equal(repaired.extensions.find((entry: { pkg: string }) => entry.pkg === "@cotal-ai/tmux")?.version, fixtureVersion);
              }
              assert.doesNotMatch(approvedText, /cannot preserve running agents/);
              const empty = await askManager(caller, ON, target.server, "managerStatus", undefined, target.auth, "owner", 10_000, pin);
              assert.equal((empty.data as { agentCount: number }).agentCount, 0, "explicit consent stops the owned seat before replacement");
            }
          } finally {
            await askManager(caller, ON, target.server, "stop", { name: "idle_update_seat" }, target.auth, "owner", 20_000, pin);
            await new Promise<void>(resolve => metadata.close(() => resolve()));
          }
          return;
        }
        if (manualAdmissionRace) {
          const target = await resolveControlTarget({ space: ON }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw", readOnly: true });
          const caller = { versionSkew: (text: string) => text, roster: async () => [] };
          const pin = { instanceId: manager.instanceId };
          const status = () => askManager(caller, ON, target.server, "managerStatus", undefined, target.auth, "owner", 10_000, pin);
          const start = (name: string) => askManager(caller, ON, target.server, "start", { name, agent: "daemon-smoke", events: false, persona: { prompt: "Owned manual update admission regression, no model.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } }, target.auth, "owner", 40_000, pin);
          const stop = async (name: string) => {
            const stopped = await askManager(caller, ON, target.server, "stop", { name }, target.auth, "owner", 20_000, pin);
            assert.equal(stopped.ok, true, `could not stop owned seat ${name}: ${stopped.error}`);
          };
          const runUpdate = async (...args: string[]) => {
            const updating = spawn(process.execPath, [cliEntry, "update", ...args], { cwd: root, env: { ...env, npm_config_prefix: globalPrefix }, stdio: ["ignore", "pipe", "pipe"], timeout: 360_000, killSignal: "SIGKILL" });
            let text = "";
            updating.stdout.on("data", b => { text += String(b); }); updating.stderr.on("data", b => { text += String(b); });
            const code = await new Promise<number | null>((resolve, reject) => { updating.once("error", reject); updating.once("close", resolve); });
            return { code, text };
          };
          const before = await status();
          console.log("MANUAL_ADMISSION initial real status", JSON.stringify(before));
          assert.ok(before.ok && (before.data as any)?.custody === "legacy" && (before.data as any)?.agentCount === 0, "requires a real empty legacy Manager");
          const npm = spawnSync("which", ["npm"], { env, encoding: "utf8" });
          assert.equal(npm.status, 0, "real npm must be available for offline preflight and restoration");
          const npmBin = join(root, "manual-admission-npm"), entered = join(root, "manual-install-entered"), release = join(root, "manual-install-release"), npmLog = join(root, "manual-npm.jsonl");
          const rootEntered = join(root, "manual-root-entered"), rootRelease = join(root, "manual-root-release");
          mkdirSync(npmBin, { mode: 0o700 });
          // The staged route resolves its global root without npm. Hold the fixture target's
          // actual read-only pre-install receipt after continuity, before parent admission.
          // A raced seat defers activation without blocking publication. Both cases hold installed
          // verification after publication, then fail the target to exercise rollback.
          writeFileSync(join(npmBin, "npm"), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(npmLog)}, JSON.stringify({ pid: process.pid, args }) + '\\n');
const result = require('node:child_process').spawnSync(${JSON.stringify(npm.stdout.trim())}, args, { env: process.env, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status === 0 && args[0] === 'install' && args.includes('-g') && args.includes('cotal-ai@0.151.3')) {
  const prefix = args[args.indexOf('--prefix') + 1];
  if (!prefix || !prefix.includes('/.cotal-generations/.installing-')) throw Error('manual fixture requires private staging');
  const path = require('node:path');
  const target = path.join(prefix, 'lib/node_modules/cotal-ai');
  const preinstall = path.join(target, 'dist/execution-preinstall.js');
  fs.renameSync(preinstall, path.join(target, 'dist/manual-real-preinstall.js'));
  fs.writeFileSync(preinstall, ${JSON.stringify(`import {executionPreinstall} from './manual-real-preinstall.js';
let receipt = ''; const original = process.stdout.write.bind(process.stdout);
process.stdout.write = text => { receipt += String(text); return true; };
await executionPreinstall(process.argv[2]); process.stdout.write = original;
const fs = await import('node:fs'); const marker = ${JSON.stringify(rootEntered)}, staged = marker + '.' + process.pid;
fs.writeFileSync(staged, JSON.stringify({pid:process.pid,checkpoint:'target-preinstall-receipt',receipt:JSON.parse(receipt.split('\\n').find(line=>line.startsWith('COTAL_PREINSTALL_RESULT ')).slice('COTAL_PREINSTALL_RESULT '.length))}), {flag:'wx',mode:0o600});
fs.renameSync(staged, marker);
const deadline=Date.now()+120000; while(!fs.existsSync(${JSON.stringify(rootRelease)})){if(Date.now()>deadline)throw Error('MANUAL_ADMISSION_HOLD_TIMEOUT');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);}
process.stdout.write(receipt);
`)});
  const bootstrap = path.join(target, 'dist/cotal.js');
  const gate = ${JSON.stringify(`
if (process.argv[2] === '--version' && import.meta.url === ${JSON.stringify(pathToFileURL(join(globalPrefix, 'lib/node_modules/cotal-ai/dist/cotal.js')).href)}) {
  const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(entered)}, JSON.stringify({pid:process.pid,checkpoint:'published-target-verification'}));
  const deadline=Date.now()+120000; while(!fs.existsSync(${JSON.stringify(release)})){if(Date.now()>deadline)throw Error('MANUAL_INSTALL_HOLD_TIMEOUT');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);}
  process.stderr.write('MANUAL_TARGET_VERIFICATION_FAILED_AFTER_PUBLICATION'); process.exit(91);
}
`)};
  const text = fs.readFileSync(bootstrap, 'utf8'); const newline = text.indexOf('\\n');
  fs.writeFileSync(bootstrap, text.slice(0,newline+1)+gate+text.slice(newline+1));
}
process.exit(result.status ?? 93);
`, { mode: 0o700 });
          const updater = spawn(process.execPath, [cliEntry, "update", "--self", "--space", ON], { cwd: root, env: { ...env, PATH: `${npmBin}:${env.PATH}`, npm_config_prefix: globalPrefix }, stdio: ["ignore", "pipe", "pipe"] });
          let output = "", raceSeat = false;
          let racedLifecycle: string | undefined;
          const sameRacedSeat = async () => {
            const occupied = await status();
            return occupied.ok && (occupied.data as any)?.stopImpact?.agents?.some((agent: any) => agent.name === "manual_install_race" && agent.lifecycleUid === racedLifecycle) === true;
          };
          updater.stdout.on("data", b => { output += String(b); }); updater.stderr.on("data", b => { output += String(b); });
          const finished = new Promise<number | null>((resolve, reject) => { updater.once("error", reject); updater.once("close", resolve); });
          try {
            const deadline = Date.now() + 300_000;
            while (!existsSync(rootEntered)) {
              if (updater.exitCode !== null || updater.signalCode !== null || Date.now() > deadline) throw new Error(`manual updater did not reach target admission hold: ${output}`);
              await sleep(20);
            }
            const heldReceipt = JSON.parse(readFileSync(rootEntered, 'utf8'));
            assert.equal(heldReceipt.receipt.occupied, 0, 'actual target receipt must follow a zero-seat read');
            console.log("MANUAL_ADMISSION target receipt held after continuity", JSON.stringify({ updaterPid: updater.pid, target: heldReceipt, output }));
            if (manualAdmissionEmpty) {
              writeFileSync(rootRelease, "release\n");
              const installDeadline = Date.now() + 90_000;
              while (!existsSync(entered)) {
                if (updater.exitCode !== null || updater.signalCode !== null || Date.now() > installDeadline) throw new Error(`empty manual updater did not reach npm install: ${output}`);
                await sleep(20);
              }
              const journal = JSON.parse(readFileSync(join(home, "update-recovery.json"), "utf8"));
              assert.equal(journal.phase, "replacing");
              // A cold connector would block on the closure lock without a real Manager fence.
              // Do not submit that unbounded work unless the installed preparation is proven.
              check("Manual empty install holds prepared restart custody", journal.preparedRestart === true, journal.preparedRestart);
              assert.equal(journal.preparedRestart, true, "empty install must prepare before replacing");
              const started = await start("manual_install_race");
              raceSeat = started.ok;
              const during = await status();
              const daemon = resultOf(await ask(paths.socket, { op: "status" }, 25_000));
              const inventory = daemon.agents?.find((row: any) => row.space === ON);
              const evidence = daemon.update?.restartEvidence;
              console.log("MANUAL_ADMISSION empty install direct spawn", JSON.stringify({ started, during, inventory, evidence }));
              check("Manual empty install fences real spawn before connector loading", !started.ok && started.answered === true && started.outcome === "not-executed" && /fenced|takes no new requests/.test(started.error ?? ""), started);
              assert.ok(!during.ok && during.answered === true && during.outcome === "not-executed" && /fenced|takes no new requests/.test(during.error ?? ""), "ordinary status must report its real maintenance refusal");
              assert.ok(evidence?.prepared === true && evidence.managers.some((row: any) => row.space === ON && row.fenced === true && row.seats === 0) && inventory?.state === "read" && inventory.agents.length === 0, "prepared install must retain empty fenced evidence and independent IPC inventory");
              if (restoreObstructed) mkdirSync(join(journal.snapshot, "failed-extensions"));
            } else {
              const started = await start("manual_install_race");
              raceSeat = started.ok;
              const during = await status();
              const inventory = resultOf(await ask(paths.socket, { op: "status" }, 25_000)).agents?.find((row: any) => row.space === ON);
              console.log("MANUAL_ADMISSION real start after continuity while npm root held", JSON.stringify({ started, during, inventory }));
              assert.equal(started.ok, true, "real seat must be admitted after the updater continuity read");
              racedLifecycle = (started.data as { lifecycleUid?: string }).lifecycleUid;
              assert.ok(racedLifecycle, "real seat must have a lifecycle identity");
              assert.ok(during.ok && (during.data as any)?.agentCount === 1, "real Manager inventory must agree with spawn result");
              assert.ok(inventory?.state === "read" && inventory.agents.length === 1, "daemon IPC inventory must independently observe the seat count");
              assert.equal(inventory.agents[0].name, "manual_install_race");
              writeFileSync(rootRelease, "release\n");
              const installDeadline = Date.now() + 90_000;
              while (!existsSync(entered) && updater.exitCode === null && updater.signalCode === null) {
                if (Date.now() > installDeadline) throw new Error(`manual updater neither refused admission nor reached install: ${output}`);
                await sleep(20);
              }
              const published = existsSync(entered);
              if (published) {
                const journal = JSON.parse(readFileSync(join(home, "update-recovery.json"), "utf8"));
                assert.equal(journal.phase, "replacing");
                assert.equal(JSON.parse(readFileSync(join(globalPrefix, "lib/node_modules/cotal-ai/package.json"), "utf8")).version, "0.151.2");
                const occupied = await status();
                const sameSeat = (occupied.data as any)?.stopImpact?.agents?.some((agent: any) => agent.lifecycleUid === racedLifecycle);
                check("Manual updater publishes but defers activation and preserves the raced seat", journal.preparedRestart === false && journal.admission?.disposition === "deferred" && journal.admission.reason.includes("SEATS_ACTIVE") && occupied.ok && (occupied.data as any)?.agentCount === 1 && sameSeat, { admission: journal.admission, preparedRestart: journal.preparedRestart, occupied });
              } else {
                check("Manual updater publishes but defers activation and preserves the raced seat", false, output);
              }
            }
          } finally {
            writeFileSync(rootRelease, "release\n");
            writeFileSync(release, "release\n");
            // Do not strand a held npm child or an updater finishing its owned rollback.
            const timer = setTimeout(() => { if (updater.exitCode === null && updater.signalCode === null) updater.kill("SIGKILL"); }, 180_000);
            try {
              if (restoreWait) await exerciseRestoreWait({ root, home, space: ON, managerPid: manager.pid!, status, start, finished, output: () => output, bound: restoreBound, runUpdate,
                automaticResult: async () => resultOf(await ask(paths.socket, { op: "status" }, 5_000)).update?.lastResult,
              });
              const code = await finished;
              console.log("MANUAL_ADMISSION updater completed", JSON.stringify({ code, output, npm: readFileSync(npmLog, "utf8") }));
              const { selectExecutionProgram } = await import("../cotal.js");
              const selected = selectExecutionProgram(dirname(dirname(cliEntry)));
              const version = JSON.parse(readFileSync(join(selected.root, "package.json"), "utf8")).version;
              const pending = readUpdateRecovery() !== undefined;
              const reconciled = output.includes("was restored and reconciled");
              if (restoreObstructed) {
                const recovery = readUpdateRecovery();
                check("A blocked snapshot restore still pauses for operator repair", code === 1 && version === "0.151.2" && recovery?.phase === "paused" && recovery.reason.includes("restore destination already exists") && output.includes("Automatic updates are paused.") && output.includes("Run `cotal update --self` to repair this installation."), { code, recovery, output });
              } else if (!restoreBound) {
                check("Manual failed install restores and reconciles the old generation", code === 1 && output.includes("MANUAL_TARGET_VERIFICATION_FAILED_AFTER_PUBLICATION") && reconciled && version === "0.151.2" && !pending, { code, reconciled, version, pending });
                if (manualAdmissionEmpty) check("Manual empty rollback verifies a fresh empty restart fence", output.includes("daemon verified prepared fences and zero seats"), output);
                else check("Manual live-seat rollback does not report a finished update or ask to stop agents", !output.includes("software update finished") && !output.includes("--stop-agents"), output);
              }
            } finally { clearTimeout(timer); }
          }
          if (restoreObstructed) return;
          try {
            const managerStatus = async () => resultOf(await ask(paths.socket, { op: "manager-status", space: ON }, 30_000));
            let after = await managerStatus();
            const availableBy = Date.now() + 20_000;
            while (restoreBound && after.state !== "answering" && Date.now() < availableBy) {
              await sleep(200);
              after = await managerStatus();
            }
            check("Manual install failure retains same answering hosted Manager", after.state === "answering" && after.instanceId === manager.instanceId && after.pid === manager.pid, after);
            if (racedLifecycle) check("Manual rollback keeps the raced seat on the same lifecycle", await sameRacedSeat());
            const recovered = await start("manual_install_released");
            try { check("Manual install failure releases real spawn admission without external abort", recovered.ok, recovered); }
            finally { if (recovered.ok) await stop("manual_install_released"); }
            if (racedLifecycle) {
              // The retry uses the healthy target from the same loopback registry, without the npm fault shim.
              const retry = await runUpdate("--self");
              const daemon = resultOf(await ask(paths.socket, { op: "status" }, 25_000));
              console.log("MANUAL_ADMISSION plain retry", JSON.stringify({ ...retry, daemonVersion: daemon.version }));
              const { legacyStopConsentHint } = await import("../daemon/update-watcher-admission.js");
              check("Plain self-update reconciles while the old daemon and raced seat stay live", retry.code === 0 && retry.text.includes("cotal-ai@0.151.3 in use and reconciled") && retry.text.split(/\r?\n/).includes(legacyStopConsentHint) && daemon.version === "0.151.2" && !readUpdateRecovery() && await sameRacedSeat(), retry);
              if (process.argv.includes("--replacement-manager-identity")) replaceManualManagerIdentity = () => {
                const state = join(daemonManagerRoot(ON, home), ".cotal");
                const identity = readdirSync(state).find(name => /^remote-manager\..+\.json$/.test(name));
                assert.ok(identity, "old Manager saved a remote identity");
                // The old daemon has exited. Start the new process without its predecessor's identity.
                rmSync(join(state, identity));
                rmSync(managerCleanupFile(home, ON));
                refuseReplacementManager = process.argv.includes("--manual-admission-hosting-recovery");
              };
            }
          } finally { if (raceSeat) await stop("manual_install_race"); }
          // Stopping the raced seat releases the activation the daemon already queued behind it, and the
          // Manager refuses ordinary control work while that activation prepares and restarts it. Read the
          // seat count only once the activation has finished: the daemon reports no pending generation and
          // its Manager answers. A daemon that is mid-restart does not answer, which counts as not finished.
          const activationState = async () => {
            try {
              const daemonStatus = resultOf(await ask(paths.socket, { op: "status" }, 5_000));
              const hosted = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }, 5_000));
              return { version: daemonStatus.version, generation: daemonStatus.generation ?? null, prepared: daemonStatus.update?.restartEvidence?.prepared ?? null, managerState: hosted.state ?? null, managerInstance: hosted.instanceId ?? null, managerPid: hosted.pid ?? null };
            } catch { return { version: null, generation: "daemon did not answer", prepared: null, managerState: null, managerInstance: null, managerPid: null }; }
          };
          const logWait = (when: string, state: Awaited<ReturnType<typeof activationState>>) =>
            console.log("MANUAL_ADMISSION cleanup wait", JSON.stringify({ when, generation: state.generation, prepared: state.prepared, managerState: state.managerState, sameManager: state.managerInstance === manager.instanceId }));
          let released = await activationState();
          logWait("after the seat stop", released);
          if (released.generation === null) console.log("MANUAL_ADMISSION cleanup wait", JSON.stringify({ when: "first poll", note: "no pending generation was reported at the first poll; the wait ended at once" }));
          const activationBy = Date.now() + 20_000;
          while ((released.generation !== null || released.managerState !== "answering") && Date.now() < activationBy) {
            await sleep(200);
            released = await activationState();
            logWait("poll", released);
          }
          // The child that makes the fixture refuse the replacement Manager on purpose ends in "refused", and the
          // recovery step after the count restores it. Every other child ends in "answering".
          const refusedOnPurpose = process.argv.includes("--manual-admission-hosting-recovery");
          const endState = refusedOnPurpose ? "refused" : "answering";
          const activationDone = released.generation === null && released.managerState === endState;
          check("The activation the seat stop released has finished before the seat count is read", activationDone, released);
          assert.ok(activationDone, `the activation the seat stop released had not finished after 20 s; last generation ${JSON.stringify(released.generation)}, Manager ${JSON.stringify(released.managerState)}, expected ${endState}`);
          // The claim is about the computer: no real seat is left, on whichever Manager is current now.
          // The same instance answers the pinned read as before. When the update replaced the Manager, the old
          // instance must no longer answer (so no seat can sit on it) and the count is read from the new one.
          // The old count read the pinned Manager that the update was about to retire; it only returned there
          // because the read landed before the retirement.
          const replaced = released.managerInstance !== null && released.managerInstance !== manager.instanceId;
          let empty: Awaited<ReturnType<typeof status>> | undefined;
          if (refusedOnPurpose) {
            console.log("MANUAL_ADMISSION cleanup count", JSON.stringify({ manager: "refused on purpose", note: "the count is left to the recovery step that follows" }));
          } else if (!replaced) {
            console.log("MANUAL_ADMISSION cleanup count", JSON.stringify({ manager: "same instance" }));
            empty = await status();
          } else {
            console.log("MANUAL_ADMISSION cleanup count", JSON.stringify({ manager: "replaced", oldInstance: manager.instanceId, newInstance: released.managerInstance }));
            // The broker refuses a connection pinned to an instance that is no longer registered. Only that
            // refusal, which names this instance, counts as "no longer answers". Any other throw or any
            // reply fails the cell. The thrown error is a ConnectRefusal for the connect stage with code
            // PERMISSION_DENIED; the broker's own "is not registered" reason is only in its auth log, so the
            // instance in the message is what ties the refusal to this instance.
            let oldAnswers: unknown = "no reply";
            try { oldAnswers = await askManager(caller, ON, target.server, "managerStatus", undefined, target.auth, "owner", 10_000, pin); }
            catch (error) {
              const refusal = isConnectRefusal(error) && error.native?.code === "connect-refused" && String(error.message).includes(`manager instance ${manager.instanceId}`);
              oldAnswers = refusal ? "refused at connect" : error;
            }
            check("The replaced Manager instance no longer answers", oldAnswers === "refused at connect", oldAnswers);
            const next = await resolveControlTarget({ space: ON }, "control-caller-privileged", released.managerInstance!, { onRefusal: "throw", readOnly: true });
            empty = await askManager(caller, ON, next.server, "managerStatus", undefined, next.auth, "owner", 10_000, { instanceId: released.managerInstance! });
          }
          if (empty) check("Manual admission cleanup leaves zero real seats", empty.ok && (empty.data as any)?.agentCount === 0, empty);
          if (racedLifecycle) {
            const activation = await runUpdate();
            const daemon = resultOf(await ask(paths.socket, { op: "status" }, 25_000));
            const evidence = { ...activation, daemonVersion: daemon.version };
            console.log("MANUAL_ADMISSION post-seat activation", JSON.stringify(evidence));
            check("Plain update after the raced seat exits activates the reconciled daemon release", activation.code === 0 && daemon.version === "0.151.3", evidence);
            if (refuseReplacementManager) {
              refuseReplacementManager = false;
              const recovery = await plainCommand("setup", "--space", ON);
              const restored = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }, 30_000));
              check("The suggested setup restores hosting after the authority returns", activation.text.includes(`cotal daemon setup --space ${ON}`) && recovery.code === 0 && restored.state === "answering", { code: recovery.code, state: restored.state });
            } else if (process.argv.includes("--replacement-manager-identity")) {
              const replacement = daemon.managers?.find((row: any) => row.space === ON);
              const alreadyActivated = replaced && released.version === "0.151.3";
              const answeringReplacement = replacement?.state === "answering" && typeof replacement.pid === "number" && replacement.pid !== manager.pid && !!replacement.instanceId && replacement.instanceId !== manager.instanceId;
              // If the watcher already finished, the plain update can just report its version.
              // Tie the final status to the same replacement whose pinned count we read above.
              const verified = answeringReplacement && (alreadyActivated
                ? replacement.pid === released.managerPid && replacement.instanceId === released.managerInstance && !daemon.generation && empty?.ok === true && (empty.data as any)?.agentCount === 0
                : activation.text.includes(`instance ${replacement.instanceId} answered; 0 seat(s)`));
              check("Plain update checks the answering replacement under its own instance", verified, { alreadyActivated, beforeUpdate: released, previous: manager.instanceId, replacement: replacement?.instanceId, state: replacement?.state, code: activation.code, output: activation.text });
            }
            if (!process.argv.includes("--replacement-manager-identity")) {
              const foreign = join(root, "foreign-install");
              mkdirSync(foreign, { mode: 0o700 });
              writeFileSync(join(foreign, "package.json"), '{"bin":{"cotal":"./cotal.js"}}');
              const entry = join(foreign, "cotal.js");
              writeFileSync(entry, 'console.log("ready"); setInterval(() => {}, 1000);');
              const peer = spawn(process.execPath, [entry, "__machine-manager", "--space", ON, "--session-directory", join(foreign, "missing-home")], { cwd: foreign, stdio: ["ignore", "pipe", "inherit"] });
              try {
                await new Promise<void>((ready, reject) => {
                  peer.stdout.once("data", () => ready());
                  peer.once("error", reject);
                  peer.once("exit", code => reject(new Error(`foreign Manager fixture exited ${code}`)));
                });
                const reconciled = await runUpdate();
                check("Plain update ignores a foreign Manager with a missing session directory", reconciled.code === 0 && !reconciled.text.includes("cannot resolve machine Manager session directory"), { code: reconciled.code });
              } finally { await killAndAwaitExit(peer, "SIGTERM"); }
            }
          }
          return;
        }
        if (process.argv.includes("--exchange-budget-repro")) {
          const metadata = createHttpServer((_req, res) => res.end(JSON.stringify({ name: "cotal-ai", "dist-tags": { latest: fixtureVersion }, versions: { [fixtureVersion]: { name: "cotal-ai", version: fixtureVersion } } })));
          await new Promise<void>(resolve => metadata.listen(0, "127.0.0.1", resolve));
          const exchangeUrl = `${idpOrigin}/space/${ON}/exchange`;
          const hostSentence = "did not answer the continuity exchange";
          const seedStamp = join(root, "config", "cotal", "seed", "stamp.json");
          const deliveries: Awaited<ReturnType<typeof startDeliveryService>>[] = [];
          // A pending seed generation keeps the plain update off its current-installation shortcut,
          // so it reads every hosted Manager's custody under the updater's exchange budget.
          const runUpdate = async (label: string, extra: Record<string, string> = {}) => {
            writeFileSync(seedStamp, JSON.stringify({ generation: "0.0.1" }));
            exchangeReads.length = 0;
            relayExchanges = 0;
            const started = Date.now();
            const updating = spawn(process.execPath, [cliEntry, "update"], { cwd: root, env: { ...env, ...extra, COTAL_ALLOW_CHECKOUT_SEED: "1", npm_config_registry: `http://127.0.0.1:${(metadata.address() as AddressInfo).port}` }, stdio: ["ignore", "pipe", "pipe"] });
            let text = "";
            updating.stdout.on("data", chunk => { text += String(chunk); });
            updating.stderr.on("data", chunk => { text += String(chunk); });
            try {
              const code = await new Promise<number | null>((resolve, reject) => { updating.once("error", reject); updating.once("close", resolve); });
              const result = { label, code, elapsed: Date.now() - started, requests: exchangeReads.length + relayExchanges, text };
              console.log("EXCHANGE_BUDGET", JSON.stringify(result));
              return result;
            } finally {
              if (updating.exitCode === null && updating.signalCode === null) await killAndAwaitExit(updating, "SIGTERM");
              // The daemon's own connector reconciliation refuses a pending stamp from a source checkout.
              writeFileSync(seedStamp, JSON.stringify({ generation: fixtureVersion }));
            }
          };
          try {
            // Control first: with a healthy host the custody census sends exchange requests.
            const healthy = await runUpdate("healthy host");
            const censused = healthy.code === 0 && healthy.requests >= 2 && healthy.text.includes(`instance ${manager.instanceId} answered`);
            check("setup: a healthy update reads hosted custody through the exchange", censused, healthy);
            assert.ok(censused, "the update did not reach the hosted custody census; the cells below would not test the budget");

            // (b) The sign-in service takes the proof read and never answers. The exchange host is healthy.
            // The documented IdP timeout is raised past the budget so that the budget, not that timeout, ends the read.
            let stalled = 0;
            tokenGate = async (res) => { stalled++; await new Promise(resolve => res.once("close", resolve)); };
            const proof = await runUpdate("stalled sign-in proof", { COTAL_IDP_TIMEOUT_MS: "200000" });
            tokenGate = undefined;
            const proofEvidence = { ...proof, stalled };
            check("(b) stalled proof: the update fails without any exchange request", proof.code === 1 && proof.requests === 0 && stalled > 0, proofEvidence);
            check("(b) stalled proof: the message does not name the exchange host", !proof.text.includes(hostSentence) && !proof.text.includes(exchangeUrl), proofEvidence);
            check("(b) stalled proof: the message names the sign-in service", proof.text.includes(idpUrl), proofEvidence);

            // (c) Control: an exchange host that takes requests and never answers.
            exchangeGate = async (_view, res) => { await new Promise(resolve => res.once("close", resolve)); return true; };
            const silent = await runUpdate("silent exchange host");
            exchangeGate = undefined;
            check("(c) silent host: fails after the bounded retries, with requests sent", silent.code === 1 && silent.requests >= 2 && silent.elapsed >= 119_000 && silent.elapsed < 200_000, silent);
            check("(c) silent host: the message names the exchange host and the retry was shown", silent.text.includes(hostSentence) && silent.text.includes(exchangeUrl) && silent.text.includes("is not answering the continuity exchange; retrying") && silent.text.includes("run `cotal update` again"), silent);

            // (a) Every other fixture space gets its own hosted Manager, so the census reads five.
            for (const [i, space] of spaces.entries()) {
              if (space === ON) continue;
              const other = ctx[i]!;
              grantActor(other.stateDir, { owner: deriveOwnerForIdpSubject((await loadOwnerSecret(other.store, space))!, idpOrigin, "machine-owner"), actor: "cli", scope: ["supervise", "spawn"], allowSubscribe: [], allowPublish: [] });
              const store = new MemoryStore({ kind: "injected", coordinate: `memory:budget-delivery:${space}` });
              const composition = { injected: true } as const;
              await store.put(deliveryCredsKey(space, composition), await mintCreds(other.auth, newIdentity(), "delivery"));
              await store.put(membershipRwCredsKey(space, composition), await mintCreds(other.auth, newIdentity(), "membership-rw"));
              await store.put(membershipObserverCredsKey(space, composition), await mintMembershipObserverCreds(other.auth, newIdentity()));
              await store.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(other.auth, newIdentity()));
              deliveries.push(await startDeliveryService({ context: { accountPublicKey: other.auth.account.pub, lifecycleUid: mintLifecycleUid() }, space, servers, store, storeIdentity: store.identity, stateDir: join(root, `budget-delivery-${i}`) }));
              const entry = findMesh(space)!;
              recordMesh({ ...entry, tlsRequired: false, policyCheckedAt: new Date(Date.now() + 3600_000).toISOString() });
              const hosted = resultOf(await ask(paths.socket, { op: "manager-start", space }, 100_000));
              assert.equal(hosted.state, "answering", `setup: the hosted Manager for fixture space ${i} did not answer: ${JSON.stringify(hosted)}`);
            }
            const fleet = resultOf(await ask(paths.socket, { op: "status" }, 25_000));
            const answering = (fleet.managers ?? []).filter((row: any) => row.state === "answering" && row.pid !== undefined).length;
            check("setup: five hosted Managers answer", answering === spaces.length, fleet.managers);
            // Every exchange answers after 14 s, inside the 15 s each attempt allows, so the host answers each request.
            // Five Managers with two exchanges each take about 140 s.
            relayExchangeDelayMs = 14_000;
            exchangeGate = async () => { await sleep(14_000); return false; };
            const census = await runUpdate("slow healthy census");
            relayExchangeDelayMs = 0;
            exchangeGate = undefined;
            check("(a) long census on a healthy host: the census took longer than the old budget", census.elapsed >= 120_000, census);
            check("(a) long census on a healthy host: the update finishes", census.code === 0, census);
            check("(a) long census on a healthy host: no claim that the exchange host did not answer", !census.text.includes(hostSentence), census);
            check("(a) long census on a healthy host: no retry was needed", !census.text.includes("is not answering the continuity exchange; retrying"), census);
            check("(a) long census on a healthy host: every hosted Manager is read", spaces.every(space => census.text.includes(`hosted Manager ${space}: instance`)), census);
          } finally {
            tokenGate = undefined;
            exchangeGate = undefined;
            relayExchangeDelayMs = 0;
            writeFileSync(seedStamp, JSON.stringify({ generation: fixtureVersion }));
            for (const delivery of deliveries) await delivery.close();
            await new Promise<void>(resolve => metadata.close(() => resolve()));
          }
          return;
        }
        if (process.argv.includes("--exchange-retry-repro")) {
          const initial = resultOf(await ask(paths.socket, { op: "status" }, 25_000));
          check("Exchange fixture explicitly admits per-space hosting on an unsupported account host", unsupportedComputerReads > 0 && initial.account?.mode === "per-space" && initial.account?.hostSupport === "unsupported", initial.account);
          const metadata = createHttpServer((_req, res) => res.end(JSON.stringify({ name: "cotal-ai", "dist-tags": { latest: fixtureVersion }, versions: { [fixtureVersion]: { name: "cotal-ai", version: fixtureVersion } } })));
          await new Promise<void>(resolve => metadata.listen(0, "127.0.0.1", resolve));
          const seedStamp = join(root, "config", "cotal", "seed", "stamp.json");
          // A current installation with answering hosted Managers skips the custody read, so no
          // exchange would be made. Pending seed work keeps that read, as it does for a person.
          const runUpdate = async (label: string, expected: number) => {
            writeFileSync(seedStamp, JSON.stringify({ generation: "0.0.1" }));
            exchangeReads.length = 0;
            const started = Date.now();
            const updating = spawn(process.execPath, [cliEntry, "update", "--space", ON], { cwd: root, env: { ...env, COTAL_ALLOW_CHECKOUT_SEED: "1", npm_config_registry: `http://127.0.0.1:${(metadata.address() as AddressInfo).port}` }, stdio: ["ignore", "pipe", "pipe"] });
            let text = "";
            updating.stdout.on("data", chunk => { text += String(chunk); });
            updating.stderr.on("data", chunk => { text += String(chunk); });
            try {
              const code = await new Promise<number | null>((resolve, reject) => { updating.once("error", reject); updating.once("close", resolve); });
              const elapsed = Date.now() - started;
              console.log("exchange retry", JSON.stringify({ label, code, elapsed, requests: exchangeReads.length, text }));
              check(`${label}: expected exit and reconciliation admission`, code === expected && text.includes("Built-in connectors") === (expected === 0), text);
              check(`${label}: every Manager view stays instance-pinned`, exchangeReads.filter(row => row.view === "manager-caller").every(row => row.managerInstanceId === manager.instanceId), exchangeReads);
              if (expected === 0) check(`${label}: fresh custody answer before reconciliation`, text.indexOf(`instance ${manager.instanceId} answered; 0 seat(s)`) >= 0 && text.indexOf("answered; 0 seat(s)") < text.indexOf("Built-in connectors"), text);
              return { text, elapsed, requests: exchangeReads.length };
            } finally {
              if (updating.exitCode === null && updating.signalCode === null) await killAndAwaitExit(updating, "SIGTERM");
              // The daemon's own connector reconciliation refuses a pending stamp from a source checkout.
              writeFileSync(seedStamp, JSON.stringify({ generation: fixtureVersion }));
            }
          };
          try {
            for (const mode of ["timeout", "502", "view-503"] as const) {
              let outageStarted = 0;
              let failures = 0;
              exchangeGate = async (view, res) => {
                // The view-only case proves recovery after the base bearer has already succeeded.
                if (mode === "view-503" && view !== "manager-caller") return false;
                outageStarted ||= Date.now();
                // A timed-out attempt takes 15 s and the pause 5 s, so a 20 s window would end exactly
                // when the second attempt arrives. Thirty seconds holds two timed-out attempts.
                if (Date.now() - outageStarted >= (mode === "timeout" ? 30_000 : 20_000)) return false;
                failures++;
                if (mode === "timeout") await sleep(16_500);
                if (!res.destroyed) res.writeHead(mode === "view-503" ? 503 : 502).end("<html>host restarting</html>");
                return true;
              };
              const result = await runUpdate(`${mode === "timeout" ? 30 : 20}s ${mode} outage`, 0);
              check(`${mode}: retried unavailable host visibly`, failures >= 2 && result.text.includes("is not answering the continuity exchange; retrying"), result);
            }
            for (const status of [400, 401, 403, 404, 429]) {
              exchangeGate = async (_view, res) => { res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: "fixture credential refused" })); return true; };
              const result = await runUpdate(`HTTP ${status} denial`, 1);
              // The refused base exchange ends the update. The count of one stands for three properties:
              // one base exchange, no manager-caller view requested after it, and no retry line.
              check(`HTTP ${status}: no retry or installation repair`, result.requests === 1 && result.elapsed < 15_000 && !result.text.includes("retrying"), result);
            }
            exchangeGate = async (_view, res) => { res.writeHead(502).end("host unavailable"); return true; };
            const exhausted = await runUpdate("persistent HTTP 502", 1);
            check("persistent outage: one bounded budget and host recovery guidance", exhausted.elapsed >= 119_000 && exhausted.elapsed < 140_000 && exhausted.text.includes("within 120 seconds") && exhausted.text.includes("run `cotal update` again") && !exhausted.text.includes("re-register"), exhausted);
            exchangeGate = undefined;
            await runUpdate("healthy exchange after refusal without re-registration", 0);
          } finally {
            exchangeGate = undefined;
            await new Promise<void>(resolve => metadata.close(() => resolve()));
          }
          return;
        }
        if (process.argv.includes("--slow-status-repro")) {
          brokerReplyDelay = 350;
          try {
            const begin = Date.now();
            const raw = resultOf(await ask(paths.socket, { op: "status" }, 25_000));
            console.log("6270 delayed status", JSON.stringify({ elapsedMs: Date.now() - begin, managers: raw.managers }));
            check("6270 raw daemon status remains answering on a delayed broker", raw.managers?.some((row: any) => row.instanceId === manager.instanceId && row.state === "answering"), raw.managers);
            const desktop = spawn(process.execPath, [cliEntry, "daemon", "desktop"], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
            desktop.stdin.end(`${JSON.stringify({ op: "status" })}\n`);
            let output = "";
            desktop.stdout.on("data", chunk => { output += String(chunk); });
            desktop.stderr.resume();
            await new Promise<void>(resolve => desktop.once("exit", () => resolve()));
            const frame = JSON.parse(output);
            console.log("6270 desktop status", JSON.stringify(frame));
            check("6270 desktop stdio status preserves connected Manager on a delayed broker", frame.ok && frame.result?.managers?.some((row: any) => row.instanceId === manager.instanceId && row.state === "answering"), frame);
            const metadata = createHttpServer((_req, res) => res.end(JSON.stringify({ name: "cotal-ai", "dist-tags": { latest: fixtureVersion }, versions: { [fixtureVersion]: { name: "cotal-ai", version: fixtureVersion } } })));
            await new Promise<void>(resolve => metadata.listen(0, "127.0.0.1", resolve));
            try {
              // A current installation with answering hosted Managers skips the custody read this cell
              // proves. Pending seed work keeps that read, and the update then reconciles it from this checkout.
              const seedStamp = join(root, "config", "cotal", "seed", "stamp.json");
              writeFileSync(seedStamp, JSON.stringify({ generation: "0.0.1" }));
              const updating = spawn(process.execPath, [cliEntry, "update", "--space", ON], { cwd: root, env: { ...env, COTAL_ALLOW_CHECKOUT_SEED: "1", npm_config_registry: `http://127.0.0.1:${(metadata.address() as AddressInfo).port}` }, stdio: ["ignore", "pipe", "pipe"] });
              let text = "";
              updating.stdout.on("data", chunk => { text += String(chunk); });
              updating.stderr.on("data", chunk => { text += String(chunk); });
              try { await new Promise<void>(resolve => updating.once("exit", () => resolve())); }
              finally { writeFileSync(seedStamp, JSON.stringify({ generation: fixtureVersion })); }
              console.log("6270 update continuity", text.slice(0, 2000));
              check("6270 updater reaches reconciliation after fresh pinned custody on delayed broker", text.includes("answered; 0 seat(s)") && text.includes("Built-in connectors") && !text.includes("running manager continuity check:"), text);
            } finally { await new Promise<void>(resolve => metadata.close(() => resolve())); }
          } finally { brokerReplyDelay = 0; }
          return;
        }
        if (coldRestart) {
          const client = { versionSkew: (text: string) => text, roster: async () => [] };
          check("6267 first setup publishes missing Manager contracts", contractPublishes > 0, { contractPublishes });
          for (let run = 1; run <= 3; run++) {
            const started = Date.now();
            const beforePublishes = contractPublishes;
            await killAndAwaitExit(child, "SIGTERM");
            child = await startDaemon();
            const daemonReadyMs = Date.now() - started;
            let replacement: Record<string, any> = {};
            while (Date.now() - started < 100_000) {
              replacement = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }));
              if (replacement.state === "answering" || replacement.state === "refused") break;
              await sleep(100);
            }
            const answeringMs = Date.now() - started;
            check(`6267 restart ${run} answers on the same instance within 30s without setup`, replacement.state === "answering" && replacement.instanceId === manager.instanceId && answeringMs < 30_000, { answeringMs, replacement });
            check(`6267 restart ${run} does not republish verified Manager contracts`, contractPublishes === beforePublishes, { publishes: contractPublishes - beforePublishes });
            const target = await resolveControlTarget({ space: ON }, "control-caller-privileged", replacement.instanceId, { onRefusal: "throw", readOnly: true });
            const resolves: number[] = [];
            for (const temperature of ["cold", "warm"]) {
              const begin = Date.now();
              const resolved = await askManager(client, ON, target.server, "resolveAgent", { name: "default", agent: "daemon-smoke" }, target.auth, "owner", 10_000, { instanceId: replacement.instanceId });
              resolves.push(Date.now() - begin);
              check(`6267 restart ${run} ${temperature} resolve succeeds within 10s`, resolved.ok && resolves.at(-1)! < 10_000, resolved);
            }
            console.log("6267 timing", JSON.stringify({ run, startedAt: new Date(started).toISOString(), daemonReadyMs, answeringMs, coldResolveMs: resolves[0], warmResolveMs: resolves[1] }));
          }
          console.log("6267 manager log", readFileSync(join(home, "daemon", spaceSegment(ON), "manager", "manager.log"), "utf8").replace(/http:\/\/127\.0\.0\.1:\d+\/#t=\S+/g, "<private-console>"));
          return;
        }
        if (process.argv.includes("--generation-process-skew-repro")) {
          if (!upgrading) throw new Error("generation process skew requires a private installed fixture");
          const metadataFile = join(globalPrefix, "lib/node_modules/cotal-ai/package.json");
          const originalBytes = readFileSync(metadataFile, "utf8");
          const installed = JSON.parse(originalBytes);
          const implementationMetadataFile = join(dirname(metadataFile), "node_modules/@cotal-ai/cli/package.json");
          const implementationBytes = readFileSync(implementationMetadataFile, "utf8");
          const foreground = process.argv.includes("--generation-foreground-repro");
          const marked = process.argv.includes("--generation-marked-repro");
          if (marked) recordingRestart = false;
          const receipt = unitReceiptFile(paths);
          const savedReceipt = readFileSync(receipt);
          if (foreground) rmSync(receipt);
          try {
            writeFileSync(metadataFile, JSON.stringify({ ...installed, version: "9.9.9" }));
            const stamp = JSON.parse(readFileSync(join(root, "config/cotal/seed/stamp.json"), "utf8"));
            check("Generation instrument: stamp still matches daemon while installation changes", stamp.generation === installed.version, stamp);
            process.kill(manager.pid, "SIGKILL");
            let observed: Record<string, any> | undefined;
            for (let i = 0; i < 40; i++) {
              await sleep(500);
              observed = (await cli("status", "--space", ON)).doc.result?.managers?.[0];
              if (observed?.state === "refused" || observed?.state === "answering" && observed?.pid !== manager.pid) break;
            }
            console.log("Generation replaced-tree restart", JSON.stringify({ installed: "9.9.9", stamp, observed }));
            check("Old daemon refuses replacement-tree child even with matching stamp", observed?.state === "refused" && !observed?.pid && observed.reason.includes(installed.version) && observed.reason.includes("9.9.9"), observed);
            const next = String(observed?.next);
            const homeFlag = explicitHome ? ` --daemon-home ${explicitHome}` : "";
            check("Replacement refusal never prescribes seed repair", !/ext seed/.test(next), observed);
            check("Replacement refusal names usable case-specific installed restart", process.argv.includes("--generation-marked-repro")
              ? next.includes("verified recorded native service will activate") && next.includes("after all hosted seats stop") && next.includes(`cotal daemon status${homeFlag} --space ${ON}`)
              : foreground
              ? next.includes("explicitly stop") && next.includes(`cotal daemon serve${homeFlag}`) && !next.includes("cotal daemon start")
              : next.includes("no verified native launch marker") && next.includes(`cotal daemon setup${homeFlag} --space ${ON}`), observed);
            if (marked) {
              check("Metadata-only replacement keeps the old daemon running", child.exitCode === null, { exitCode: child.exitCode });
              // The entry reports the loaded implementation's version, not the npm wrapper's.
              writeFileSync(implementationMetadataFile, JSON.stringify({ ...JSON.parse(implementationBytes), version: "9.9.9" }));
              for (let i = 0; i < 100 && child.exitCode === null; i++) await sleep(100);
              check("Verified native daemon releases old generation for activation", child.exitCode === 0, { exitCode: child.exitCode });
            } else {
              await sleep(2500);
              const later = (await cli("status", "--space", ON)).doc.result?.managers?.[0];
              check("Replacement refusal remains childless across later observations", later?.state === "refused" && !later.pid && later.restarts === observed?.restarts, later);
            }
          } finally {
            writeFileSync(metadataFile, originalBytes);
            writeFileSync(implementationMetadataFile, implementationBytes);
            if (foreground) writeFileSync(receipt, savedReceipt);
          }
          return;
        }
        if (process.argv.includes("--connector-generation-scope-repro")) {
          const launchSeat = async (instance: string, harness: string, name: string) => {
            const seat = spawn(process.execPath, [cliEntry, "spawn", "--on", instance, "--space", ON, "--harness", harness, "--name", name, "--no-events", "--detach", "--json"], { cwd: participant, env, stdio: ["ignore", "pipe", "pipe"] });
            let output = "", error = "";
            seat.stdout.on("data", (chunk) => { output += String(chunk); });
            seat.stderr.on("data", (chunk) => { error += String(chunk); });
            const code = await new Promise<number | null>((resolve) => seat.once("exit", resolve));
            const doc = JSON.parse(output);
            console.log("3B scope launch", JSON.stringify({ instance, harness, name, code, doc, error }));
            return { code, doc, output };
          };
          const control = async (instance: string, op: string, args?: Record<string, unknown>) => {
            const target = await resolveControlTarget({ space: ON }, "control-caller-privileged", instance, { onRefusal: "throw", readOnly: true });
            return askManager({ versionSkew: (text: string) => text, roster: async () => [] }, ON, target.server, op, args, target.auth, "owner", 10_000, { instanceId: instance });
          };
          const manifestFile = join(prefix, "extensions.json");
          const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
          const installSeeded = (packageName: string, connector: string, version: string) => {
            const dir = join(prefix, "node_modules", packageName);
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, "package.json"), JSON.stringify({ name: packageName, version, type: "module", main: "index.js", peerDependencies: { "@cotal-ai/core": ">=0.1.0" } }));
            writeFileSync(join(dir, "index.js"), readFileSync(join(pkg, "index.js"), "utf8").replace('name:"daemon-smoke"', `name:${JSON.stringify(connector)}`));
            const entry = { pkg: packageName, version, spec: `${packageName}@${version}`, source: "seeded", provides: [{ kind: "connector", name: connector }], commands: [], connectors: [{ name: connector, requires: ["node"], eventPlane: false }] };
            const existing = manifest.extensions.findIndex((candidate: { pkg: string }) => candidate.pkg === packageName);
            if (existing < 0) manifest.extensions.push(entry); else manifest.extensions[existing] = entry;
            writeFileSync(manifestFile, JSON.stringify(manifest));
          };
          const original = await launchSeat(manager.instanceId, "daemon-smoke", "generation_original");
          check("Hosted generation instrument: existing third-party seat joined", original.code === 0 && original.doc.result?.readiness === "joined", original);
          installSeeded("@cotal-ai/connector-claude-code", "generation-warm", fixtureVersion);
          const warm = await launchSeat(manager.instanceId, "generation-warm", "generation_warm");
          check("Hosted generation instrument: matching first-party connector loads before store moves", warm.code === 0 && warm.doc.result?.readiness === "joined", warm);
          installSeeded("@cotal-ai/connector-claude-code", "generation-warm", "9.9.9");
          installSeeded("@cotal-ai/connector-codex", "generation-cold", "9.9.9");
          writeFileSync(join(root, "config/cotal/seed/stamp.json"), JSON.stringify({ generation: "9.9.9" }));
          for (const [connector, packageName, name] of [["generation-cold", "@cotal-ai/connector-codex", "generation_cold_refused"], ["generation-warm", "@cotal-ai/connector-claude-code", "generation_warm_refused"]]) {
            const result = await launchSeat(manager.instanceId, connector!, name!);
            check(`Hosted generation ${connector} refuses mismatched new launch with cause and restart`, result.code === 2 && result.doc.result === null && result.output.includes(packageName!) && result.output.includes("9.9.9") && /restart/.test(result.output), result);
            if (result.code === 0) await control(manager.instanceId, "stop", { name });
          }
          const live = await control(manager.instanceId, "managerStatus");
          const row = (await cli("status", "--space", ON)).doc.result?.managers?.[0];
          check("Hosted generation refuses new work without touching existing seats or Manager custody", live.ok && (live.data as { agentCount?: number }).agentCount === 2 && row?.pid === manager.pid && row?.restarts === manager.restarts, { live, row });
          await control(manager.instanceId, "stop", { name: "generation_original" });
          await control(manager.instanceId, "stop", { name: "generation_warm" });
          const hostedPersona = readFileSync(join(home, "daemon", spaceSegment(ON), "manager", ".cotal", "agents", "default.md"), "utf8");
          await cli("service-disconnect", "--space", ON);
          const entry = findMesh(ON)!;
          const stockCatalog = join(entry.root, ".cotal", "agents");
          mkdirSync(stockCatalog, { recursive: true });
          writeFileSync(join(stockCatalog, "default.md"), hostedPersona);
          const stock = spawn(process.execPath, [cliEntry, "manager", "start", "--foreground", "--space", ON], { cwd: participant, env, stdio: ["ignore", "pipe", "pipe"] });
          let diagnostics = "";
          stock.stdout.on("data", (chunk) => { diagnostics += String(chunk); });
          stock.stderr.on("data", (chunk) => { diagnostics += String(chunk); });
          try {
            let selected: Awaited<ReturnType<typeof resolveControlTarget>> | undefined;
            for (let i = 0; i < 120 && stock.exitCode === null; i++) {
              try { selected = await resolveControlTarget({ space: ON }, "control-caller-privileged", undefined, { onRefusal: "throw", readOnly: true }); if (selected.auth.managerInstanceId && selected.auth.managerInstanceId !== manager.instanceId) break; } catch { /* stock entry is still starting */ }
              await sleep(250);
            }
            const instance = selected?.auth.managerInstanceId;
            if (!instance || instance === manager.instanceId) throw new Error(`stock Manager did not answer: ${diagnostics.slice(-1500)}`);
            const launched = await launchSeat(instance, "generation-cold", "generation_stock");
            check("Stock Manager also refuses a changed first-party generation with restart guidance", launched.code === 2 && launched.doc.result === null && launched.output.includes("9.9.9") && launched.output.includes(fixtureVersion) && /restart/.test(launched.output), launched);
            if (launched.code === 0) await control(instance, "stop", { name: "generation_stock" });
          } finally { await killAndAwaitExit(stock, "SIGTERM"); }
          // A direct machine entry launch needs the same unbound cleanup record as a daemon-launched child.
          const storeIdentity = workspaceSecretStore(entry.root).identity;
          assert.ok(entry.userAuth && storeIdentity.kind === "fs");
          writeManagerCleanup(home, { version: 1, space: ON, provider: entry.userAuth.provider, root: entry.root, storeIdentity, phase: "hosted" });
          const handoff = spawn(process.execPath, [cliEntry, "__machine-manager", "--space", ON, "--runtime", "pty", "--console-port", "0", "--session-directory", home, "--expected-connector-generation", "9.9.9"], { cwd: participant, env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
          let handoffOutput = "";
          handoff.stdout?.on("data", (chunk) => { handoffOutput += String(chunk); });
          handoff.stderr?.on("data", (chunk) => { handoffOutput += String(chunk); });
          try {
            const code = await Promise.race([new Promise<number | null>((resolve) => handoff.once("exit", resolve)), sleep(15_000).then(() => "timeout" as const)]);
            check("Machine entry refuses a handed generation different from its loaded implementation", code === 1 && handoffOutput.includes("expected connector generation 9.9.9") && handoffOutput.includes(`loaded generation ${fixtureVersion}`) && handoffOutput.includes("restart"), { code, handoffOutput });
          } finally {
            await killAndAwaitExit(handoff, "SIGTERM");
            rmSync(managerCleanupFile(home, ON), { force: true });
          }
          return;
        }
        if (process.argv.includes("--setup-unsupported-repro")) {
          const other = ctx[1]!;
          grantActor(other.stateDir, { owner: deriveOwnerForIdpSubject((await loadOwnerSecret(other.store, OFF))!, idpOrigin, "machine-owner"), actor: "cli", scope: ["supervise", "spawn"], allowSubscribe: [], allowPublish: [] });
          const offEntry = findMesh(OFF)!;
          recordMesh({ ...offEntry, tlsRequired: false, policyCheckedAt: new Date(Date.now() + 3600_000).toISOString() });
          const before = hits.filter(hit => hit.space === OFF && hit.path === "/service-endpoint-authority").length;
          const unsupported = await cli("setup", "--space", OFF);
          const human = await plainCommand("setup", "--space", OFF);
          console.log("3A unsupported setup", JSON.stringify({ unsupported, human }));
          check("3A a space without machine services is set up like any other", unsupported.code === 0 && unsupported.doc.result?.state === "connected" && unsupported.doc.result.manager?.state === "answering" && !human.out.includes("Machine service:"), { unsupported, human });
          check("3A a space without machine services preserves verified sign-in", unsupported.doc.result?.steps?.some((step: { step: string; outcome: string }) => step.step === "sign-in" && step.outcome === "already-signed-in"), unsupported);
          check("3A each setup asks such a space for its account only once", hits.filter(hit => hit.space === OFF && hit.path === "/service-endpoint-authority").length - before === 2);
          return;
        }
        if (daemonSeedRepro) {
          const installed = existsSync(join(prefix, "extensions.json")) ? JSON.parse(readFileSync(join(prefix, "extensions.json"), "utf8")).extensions : [];
          check("3A daemon reconciles seven stock packages even when setup skips first-use seed", installed.filter((entry: { source?: string }) => entry.source === "seeded").length === 7, installed);
          return;
        }
        if (process.argv.includes("--stock-persona-repro")) {
          const showDefault = async (instanceId: string) => {
            const process_ = spawn(process.execPath, [cliEntry, "persona", "show", "default", "--on", instanceId, "--space", ON, "--json"], { cwd: participant, env, stdio: ["ignore", "pipe", "pipe"] });
            let output = "";
            process_.stdout.on("data", (chunk) => { output += String(chunk); });
            process_.stderr.on("data", (chunk) => { output += String(chunk); });
            const code = await new Promise<number | null>((resolve) => process_.once("exit", resolve));
            return { code, output };
          };
          const hosted = await showDefault(manager.instanceId);
          await cli("service-disconnect", "--space", ON);
          const stock = spawn(process.execPath, [cliEntry, "manager", "start", "--foreground", "--space", ON], { cwd: participant, env, stdio: ["ignore", "pipe", "pipe"] });
          let diagnostics = "";
          stock.stdout.on("data", (chunk) => { diagnostics += String(chunk); });
          stock.stderr.on("data", (chunk) => { diagnostics += String(chunk); });
          try {
            let selected: Awaited<ReturnType<typeof resolveControlTarget>> | undefined;
            for (let i = 0; i < 120 && stock.exitCode === null; i++) {
              try { selected = await resolveControlTarget({ space: ON }, "control-caller-privileged", undefined, { onRefusal: "throw", readOnly: true }); if (selected.auth.managerInstanceId) break; } catch { /* original stock entry has not answered yet */ }
              await sleep(250);
            }
            if (!selected?.auth.managerInstanceId) throw new Error(`stock manager start never answered: ${diagnostics.slice(-1500)}`);
            const fresh = await showDefault(selected.auth.managerInstanceId);
            console.log("  3A stock default parity", JSON.stringify({ hosted, stock: fresh, stockInstance: selected.auth.managerInstanceId }));
            check("3A stock manager-start and hosted default have the same owner readability", hosted.code === 2 && fresh.code === hosted.code && hosted.output.includes("TARGET_NOT_FOUND") && fresh.output.includes("TARGET_NOT_FOUND"), { hosted, fresh });
          } finally { await killAndAwaitExit(stock, "SIGTERM"); }
          return;
        }
        if (process.argv.includes("--dashboard-shape-repro")) {
          const webLifecycle = grantActor(ctx[0]!.stateDir, { owner: fixture.owner, actor: "web", scope: ["spawn", "run", "role:default"], allowSubscribe: [">"], allowPublish: [">"] }).lifecycleUid!;
          const view = await cotalAuthProvider.userCredentials({ store: workspaceSecretStore(findMesh(ON)!.root), dir: userAuthStateDir(findMesh(ON)!.root, ON), space: ON, actor: "web", view: "manager-caller", managerInstanceId: manager.instanceId });
          const target = { server: findMesh(ON)!.server, auth: { bearer: view.bearer, sentinelCreds: view.sentinelCreds, epCaller: { owner: fixture.owner, actor: "web", uid: webLifecycle } } };
          const options = standaloneConnectOpts({ bearer: target.auth.bearer, sentinelCreds: target.auth.sentinelCreds, tls: false });
          const nc = await connectNats({ servers: target.server, ...options });
          try {
            const caller = await issuedUserCaller(nc, ON, String(options.name), target.auth.epCaller!);
            const service = await resolveService(nc, ON, "manager", caller, { instanceId: manager.instanceId });
            const call = async (command: string, args?: Record<string, unknown>) => {
              const reply = await invokeCommand(nc, ON, service, command, args, { deadlineMs: 40_000 });
              check(`Dashboard ${command} answers from pinned hosted instance`, reply.reply.ok && reply.responder.instanceId === manager.instanceId, reply.reply);
              return reply.reply.ok ? reply.reply.data as any : undefined;
            };
            const personaName = `cloud_${createHash("sha256").update("owned dashboard proof").digest("hex").slice(0, 16)}`;
            check("Dashboard caller uses owner web actor distinct from daemon cli", caller.owner === fixture.owner && caller.actor === "web", caller);
            await call("list-personas");
            await call("define-persona", { name: personaName, persona: "Owned dashboard launch proof." });
            const saved = await call("show-persona", { name: personaName });
            check("Dashboard defined persona is readable by its owner web caller", JSON.stringify(saved).includes("Owned dashboard launch proof."), saved);
            await call("resolve-agent", { name: personaName, agent: "daemon-smoke" });
            await call("models", {});
            const liveStatus = await call("status");
            check("Dashboard resolved harness is available before Launch", liveStatus?.connectors?.some((row: any) => row.agent === "daemon-smoke" && row.state === "available"), liveStatus);
            const launched = await call("spawn", { name: personaName, agent: "daemon-smoke" });
            console.log("  Dashboard exact spawn result", JSON.stringify(launched));
            let terminal: any;
            for (let i = 0; i < 120 && launched?.goalId; i++) {
              const result = await invokeCommand(nc, ON, service, "goal-result", { goalId: launched.goalId }, { deadlineMs: 5000 });
              terminal = result.reply.ok ? result.reply.data : result.reply.error;
              if (typeof terminal?.result?.state === "string") break;
              await sleep(250);
            }
            console.log("  Dashboard exact spawn terminal", JSON.stringify(terminal));
            check("Dashboard exact spawn shape observes owned seat join", terminal?.result?.state === "succeeded" && terminal?.result?.committer?.instanceId === manager.instanceId, terminal);
          } finally { await nc.drain(); }
          const selected = await resolveControlTarget({ space: ON }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw", readOnly: true });
          await askManager({ versionSkew: (text: string) => text, roster: async () => [] }, ON, selected.server, "stop", { name: `cloud_${createHash("sha256").update("owned dashboard proof").digest("hex").slice(0, 16)}` }, selected.auth, "owner", 10_000, { instanceId: manager.instanceId });
          return;
        }
        if (process.argv.includes("--ipc-health-repro")) {
          await sleep(1500);
          const before = catalogAuthorityRequests;
          await sleep(11_000);
          check("3A periodic hosted liveness makes no authority calls", catalogAuthorityRequests === before, { before, after: catalogAuthorityRequests });
          catalogAuthorityDown = true;
          try { await sleep(8000); }
          finally { catalogAuthorityDown = false; }
          let after = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }, 5000));
          for (let i = 0; i < 80 && after.state !== "answering"; i++) { await sleep(250); after = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }, 5000)); }
          check("3A authority outage never restarts a healthy IPC-responsive hosted Manager", after.state === "answering" && after.pid === manager.pid && after.restarts === manager.restarts, after);
          return;
        }
        if (process.argv.includes("--updater-ownership-repro")) {
          // Each updater is an independent, living Node process using the real daemon socket.
          const updaterSource = `
            const { connect } = require('node:net');
            process.on('message', ({ socket, request }) => {
              const client = connect(socket);
              let buffer = '';
              const timer = setTimeout(() => { client.destroy(); process.send({ failure: 'socket reply timeout' }); }, 30000);
              client.setEncoding('utf8');
              client.once('connect', () => client.write(JSON.stringify({ v: 1, id: 'updater-' + process.pid, ...request }) + '\\n'));
              client.on('data', chunk => {
                buffer += chunk;
                const end = buffer.indexOf('\\n');
                if (end < 0) return;
                clearTimeout(timer);
                client.destroy();
                process.send({ reply: JSON.parse(buffer.slice(0, end)), pid: process.pid });
              });
              client.once('error', error => { clearTimeout(timer); process.send({ failure: error.message }); });
            });
          `;
          const updaters: ChildProcess[] = [];
          const request = (child: ChildProcess, op: string) => new Promise<Frame>((resolve, reject) => {
            const timeout = setTimeout(() => finish(new Error(`updater ${child.pid} timed out`)), 35_000);
            const onExit = () => finish(new Error(`updater ${child.pid} exited before reply`));
            const onMessage = (message: any) => finish(message.failure ? new Error(message.failure) : undefined, message.reply);
            const finish = (error?: Error, reply?: Frame) => {
              clearTimeout(timeout);
              child.off("exit", onExit);
              child.off("message", onMessage);
              if (error) reject(error); else resolve(reply!);
            };
            child.once("exit", onExit);
            child.once("message", onMessage);
            child.send({ socket: paths.socket, request: { op } });
          });
          try {
            for (let i = 0; i < 2; i++) updaters.push(spawn(process.execPath, ["-e", updaterSource], { cwd: root, env: { ...process.env }, stdio: ["ignore", "inherit", "inherit", "ipc"] }));
            const [a, b] = updaters;
            check("Ownership independent updater processes", a.pid !== b.pid && !!a.pid && !!b.pid, { a: a.pid, b: b.pid });
            const preparedA = await request(a, "managers-prepare-restart");
            check("Ownership A prepares real hosted Manager", preparedA.ok === true, preparedA);
            assert.equal(preparedA.ok, true);
            const initial = await ask(paths.socket, { op: "manager-start", space: ON });
            check("Ownership A fence refuses admission with GENERATION_PENDING", initial.ok === false && errorOf(initial).code === "GENERATION_PENDING", initial);
            assert.equal(errorOf(initial).code, "GENERATION_PENDING");
            const unownedAbortB = await request(b, "managers-abort-restart");
            check("Ownership B abort before prepare succeeds without ownership", unownedAbortB.ok === true, unownedAbortB);
            assert.equal(unownedAbortB.ok, true);
            const afterUnownedAbort = await ask(paths.socket, { op: "manager-start", space: ON });
            check("Ownership B abort before prepare preserves A fence", afterUnownedAbort.ok === false && errorOf(afterUnownedAbort).code === "GENERATION_PENDING", afterUnownedAbort);
            assert.equal(errorOf(afterUnownedAbort).code, "GENERATION_PENDING");
            const duplicateA = await request(a, "managers-prepare-restart");
            check("Ownership duplicate A prepare is idempotent", duplicateA.ok === true, duplicateA);
            assert.equal(duplicateA.ok, true);
            const preparedB = await request(b, "managers-prepare-restart");
            check("Ownership B independently prepares", preparedB.ok === true, preparedB);
            assert.equal(preparedB.ok, true);
            const abortedB = await request(b, "managers-abort-restart");
            check("Ownership B aborts its preparation", abortedB.ok === true, abortedB);
            assert.equal(abortedB.ok, true);
            const aliveA = a.exitCode === null && a.signalCode === null && !!a.pid && process.kill(a.pid, 0);
            const afterB = await ask(paths.socket, { op: "manager-start", space: ON });
            console.log("  Ownership exact admission result", JSON.stringify({ updaterA: a.pid, updaterB: b.pid, aliveA, initial, preparedB, abortedB, afterB }));
            check("Ownership A remains alive after B abort", aliveA === true);
            check("Ownership B abort must preserve A GENERATION_PENDING admission fence", aliveA === true && afterB.ok === false && errorOf(afterB).code === "GENERATION_PENDING", afterB);
            const reacquiredB = await request(b, "managers-prepare-restart");
            check("Ownership B reacquires preparation", reacquiredB.ok === true, reacquiredB);
            assert.equal(reacquiredB.ok, true);
            const abortedA = await request(a, "managers-abort-restart");
            check("Ownership A aborts its duplicate preparation once", abortedA.ok === true, abortedA);
            assert.equal(abortedA.ok, true);
            const afterA = await ask(paths.socket, { op: "manager-start", space: ON });
            check("Ownership A abort preserves reacquired B fence", afterA.ok === false && errorOf(afterA).code === "GENERATION_PENDING", afterA);
            assert.equal(errorOf(afterA).code, "GENERATION_PENDING");
            const releasedB = await request(b, "managers-abort-restart");
            check("Ownership last owner B aborts", releasedB.ok === true, releasedB);
            assert.equal(releasedB.ok, true);
            const released = await ask(paths.socket, { op: "manager-start", space: ON });
            const resumed = resultOf(released);
            check("Ownership final B abort permits admission to same Manager", released.ok === true && resumed.state === "answering" && resumed.instanceId === manager.instanceId && resumed.pid === manager.pid, released);
          } finally {
            try {
              const aborts = await Promise.allSettled(updaters.map(child => request(child, "managers-abort-restart")));
              for (const [index, aborted] of aborts.entries()) {
                check("Ownership finally explicitly aborts its own preparation", aborted.status === "fulfilled" && aborted.value.ok === true,
                  { pid: updaters[index]?.pid, ...(aborted.status === "fulfilled" ? { reply: aborted.value } : { failure: String(aborted.reason) }) });
              }
            } finally {
              await Promise.all(updaters.map(async (child) => { await killAndAwaitExit(child, "SIGKILL"); }));
              console.log("  Ownership updater children reaped", JSON.stringify(updaters.map(child => ({ pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode }))));
            }
            const after = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }, 30_000));
            check("Ownership cleanup retains same answering Manager", after.state === "answering" && after.instanceId === manager.instanceId && after.pid === manager.pid, after);
          }
          return;
        }
        if (process.argv.includes("--prepare-observation-repro")) {
          process.kill(manager.pid, "SIGSTOP");
          try {
            // The composed status observation can take 15s, including caller issuance and admission.
            const frozen = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }, 20_000));
            check("6217 failed observation withdraws answering", frozen.state === "starting", frozen);
            const prepared = ask(paths.socket, { op: "managers-prepare-restart" }, 30_000);
            setTimeout(() => process.kill(manager.pid, "SIGCONT"), 500);
            const result = await prepared;
            check("6217 preparation reobserves a recovered child instead of trusting stale failure", result.ok === true, result);
            await ask(paths.socket, { op: "managers-abort-restart" }, 30_000);
          } finally { process.kill(manager.pid, "SIGCONT"); }
          const after = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }, 10_000));
          check("6217 preparation keeps the original Manager alive", after.pid === manager.pid && after.state === "answering", after);
          process.kill(manager.pid, "SIGSTOP");
          try {
            const refused = await ask(paths.socket, { op: "managers-prepare-restart" }, 45_000);
            const error = refused.error as { message?: string; remedy?: string } | undefined;
            check("6217 unavailable preparation names its actual condition and retry", refused.ok === false && String(error?.message).includes("generation request") && String(error?.remedy).includes("same command again"), refused);
          } finally { process.kill(manager.pid, "SIGCONT"); }
          return;
        }
        if (process.argv.includes("--fresh-status-repro")) {
          process.kill(manager.pid, "SIGSTOP");
          try {
            const service = await cli("service-status", "--space", ON);
            const direct = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }, 30_000));
            console.log("  R2-6 fresh status results", JSON.stringify({ service, direct }));
            check("R2-6 immediate service-status probes instead of returning remembered success", service.code !== 0 && service.doc.error?.remedy?.includes(ON), service);
            check("R2-6 manager-status observes failed pinned instance", direct.state !== "answering" && direct.instanceId === manager.instanceId && typeof direct.reason === "string", direct);
          } finally { process.kill(manager.pid, "SIGCONT"); }
          const recovered = await cli("service-status", "--space", ON);
          check("R2-6 next service-status freshly confirms restored same instance", recovered.code === 0 && recovered.doc.result?.manager?.instanceId === manager.instanceId && recovered.doc.result?.manager?.state === "answering", recovered);
          return;
        }
        if (process.argv.includes("--fence-exit-repro")) {
          const prepared = await ask(paths.socket, { op: "managers-prepare-restart" }, 30_000);
          check("R2-9 instrument: real hosted generation fence is held", prepared.ok === true, prepared);
          process.kill(manager.pid, "SIGKILL");
          await sleep(500);
          const during = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }));
          check("R2-9 child exit under pending fence withdraws answering and records signal", during.state !== "answering" && String(during.lastExit).includes("SIGKILL"), during);
          await ask(paths.socket, { op: "managers-abort-restart" }, 30_000);
          let after: Record<string, any> = {};
          for (let i = 0; i < 120; i++) {
            after = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }));
            if (after.state === "answering" && after.pid !== manager.pid) break;
            await sleep(250);
          }
          check("R2-9 rollback reschedules exited hosted Manager", after.state === "answering" && after.pid !== manager.pid, after);
          return;
        }
        if (process.argv.includes("--renewal-abort-repro")) {
          const initial = standingRenewals;
          for (let i = 0; i < 180 && standingRenewals === initial; i++) await sleep(250);
          check("R2-2 remote standing renewal runs before preservation", standingRenewals > initial, { initial, standingRenewals });
          const prepared = await ask(paths.socket, { op: "managers-prepare-restart" }, 30_000);
          const aborted = await ask(paths.socket, { op: "managers-abort-restart" }, 30_000);
          check("R2-2 real hosted preservation fence prepares and aborts", prepared.ok === true && aborted.ok === true, { prepared, aborted });
          const atAbort = standingRenewals;
          process.kill(child.pid!, "SIGSTOP");
          try { await sleep(32_000); }
          finally { process.kill(child.pid!, "SIGCONT"); }
          console.log("  R2-2 renewal counts", JSON.stringify({ initial, atAbort, after: standingRenewals }));
          check("R2-2 remote standing renewal continues after aborted preservation", standingRenewals > atAbort, { atAbort, standingRenewals });
          return;
        }
        if (process.argv.includes("--sleep-wake-repro")) {
          // A computer that sleeps freezes the background service, its hosted Manager and every
          // process under them at once, while the space and its auth service keep running. Freeze
          // that whole tree past the standing credential's expiry (40 s TTL here), then wake it and
          // require it to come back by itself: the same Manager answering, a renewal after waking,
          // and no restart. SIGSTOP keeps the monotonic clock running, which a real suspend does not,
          // so timers here fire sooner after waking than they would after a real sleep.
          const tree = (rootPid: number): number[] => {
            const parents = new Map<number, number[]>();
            for (const entry of readdirSync("/proc")) {
              if (!/^\d+$/.test(entry)) continue;
              try {
                const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
                const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
                parents.set(ppid, [...(parents.get(ppid) ?? []), Number(entry)]);
              } catch { /* the process exited while listing */ }
            }
            const out: number[] = [];
            const walk = (pid: number) => { out.push(pid); for (const kid of parents.get(pid) ?? []) walk(kid); };
            walk(rootPid);
            return out;
          };
          const SLEEP_MS = 50_000, WAKE_BOUND_MS = 30_000;
          const before = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }, 25_000));
          check("SW-0 the hosted Manager answers before sleep", before.state === "answering" && before.pid === manager.pid, before);
          const frozen = tree(child.pid!);
          check("SW-1 the frozen tree holds the service and its hosted Manager", frozen.includes(child.pid!) && frozen.includes(manager.pid), { frozen, daemon: child.pid, manager: manager.pid });
          for (const pid of frozen) { try { process.kill(pid, "SIGSTOP"); } catch { /* exited */ } }
          let wokeAt = 0;
          try { await sleep(SLEEP_MS); }
          finally {
            for (const pid of [...frozen].reverse()) { try { process.kill(pid, "SIGCONT"); } catch { /* exited */ } }
            wokeAt = Date.now();
          }
          const atWake = standingRenewals;
          let after: Record<string, any> = {};
          let answeredAfterMs = -1;
          while (Date.now() - wokeAt < WAKE_BOUND_MS + 15_000) {
            try { after = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }, 20_000)); } catch (error) { after = { error: String(error) }; }
            if (after.state === "answering" && standingRenewals > atWake) { answeredAfterMs = Date.now() - wokeAt; break; }
            await sleep(500);
          }
          console.log("  SW counts", JSON.stringify({ sleptMs: SLEEP_MS, ttlSeconds: 40, renewalsAtWake: atWake, renewalsAfter: standingRenewals, answeredAfterMs, pidBefore: manager.pid, pidAfter: after.pid, restartsBefore: before.restarts, restartsAfter: after.restarts, stateAfter: after.state, reason: after.reason }));
          check("SW-2 the Manager answers again within 30 s of waking", answeredAfterMs >= 0 && answeredAfterMs <= WAKE_BOUND_MS, { answeredAfterMs, after });
          check("SW-3 the standing credential is renewed after waking", standingRenewals > atWake, { atWake, standingRenewals });
          check("SW-4 waking does not restart the Manager", after.pid === manager.pid && after.restarts === before.restarts, { before: { pid: manager.pid, restarts: before.restarts }, after: { pid: after.pid, restarts: after.restarts } });
          const service = await cli("service-status", "--space", ON);
          check("SW-5 a fresh service-status after waking confirms the same instance", service.code === 0 && service.doc.result?.manager?.instanceId === manager.instanceId && service.doc.result?.manager?.state === "answering", service);
          return;
        }
        if (process.argv.includes("--hosted-login-repro")) {
          const managedHome = join(root, "login-home");
          mkdirSync(managedHome, { mode: 0o700 });
          const managedPaths = daemonPathsFor(managedHome, env);
          saveIdpSession(managedHome, idpUrl, { token: SESSION, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "machine-owner" });
          const owned = await startDaemon(managedHome);
          try {
            idpRevoked = true;
            const refusal = resultOf(await ask(managedPaths.socket, { op: "manager-start", space: ON }, 100_000));
            check("3A explicit-home login reason has no command and Next targets the owning daemon", refusal.state === "refused" && typeof refusal.reason === "string" && refusal.reason.length > 0 && !/`|cotal [a-z]|https?:\/\//.test(refusal.reason) && refusal.next?.includes(`--daemon-home ${managedHome}`), refusal);
          } finally { idpRevoked = false; await killAndAwaitExit(owned, "SIGTERM"); }
          await cli("service-disconnect", "--space", ON);
          idpRevoked = true;
          let missing: Record<string, any>;
          try { missing = resultOf(await ask(paths.socket, { op: "manager-start", space: ON }, 100_000)); }
          finally { idpRevoked = false; }
          const remedy = `cotal daemon login --idp ${idpUrl}`;
          console.log("  HM009 login refusal", JSON.stringify(missing));
          check("HM009 sign-in refusal keeps the command in Next only, reason in plain words", missing.state === "refused" && /rejected the cached session/.test(missing.reason ?? "") && !/`|cotal [a-z]|https?:\/\//.test(missing.reason ?? "") && missing.next?.includes(remedy), missing);
          return;
        }
        if (process.argv.includes("--hosted-corrupt-repro")) {
          const corruptSpace = `${ON}-corrupt`;
          const corruptDir = join(home, "daemon", spaceSegment(corruptSpace));
          mkdirSync(corruptDir, { recursive: true, mode: 0o700 });
          for (const name of ["manager-host.json", "manager-refusal.json"]) {
            const file = join(corruptDir, name);
            writeFileSync(file, "not-json", { mode: 0o600 });
            const all = await cli("status");
            console.log("  HM008 running corruption", JSON.stringify({ name, all }));
            const rows = all.doc.result?.managers ?? [];
            check(`HM008 ${name} status isolates corrupt space with named file`, all.code === 0 && rows.some((row: any) => row.space === corruptSpace && row.state === "refused" && row.reason?.includes(file)) && rows.some((row: any) => row.space === ON && row.state === "answering"), all);
            rmSync(file);
          }
          const intent = join(home, "daemon", spaceSegment(ON), "manager-host.json");
          const recorder = join(root, "corrupt-native");
          mkdirSync(recorder, { mode: 0o700 });
          // Stopping the fixture process leaves its unit enabled. Accept start without launching a daemon.
          writeFileSync(join(recorder, "systemctl"), `#!${process.execPath}
const args = process.argv.slice(2).join(' ');
if (args === '--user show-environment') console.log(${JSON.stringify(`XDG_CONFIG_HOME=${join(root, "config")}`)});
else if (args === '--user --no-ask-password --no-pager show cotal-daemon.service --property=UnitFileState --value') console.log('enabled');
else if (args !== '--user --no-ask-password --no-pager start cotal-daemon.service') process.exit(99);
`, { mode: 0o700 });
          env.PATH = `${recorder}:${env.PATH}`;
          writeFileSync(intent, "not-json", { mode: 0o600 });
          const repaired = await cli("setup", "--space", ON);
          console.log("  HM008 setup repair", JSON.stringify(repaired));
          check("HM008 setup repairs live corrupt hosting record without internal output error", repaired.code === 0 && repaired.doc.result?.launchReady === true && JSON.parse(readFileSync(intent, "utf8")).space === ON, repaired);
          const refusal = join(home, "daemon", spaceSegment(ON), "manager-refusal.json");
          writeFileSync(refusal, "not-json", { mode: 0o600 });
          await killAndAwaitExit(child, "SIGTERM");
          child = await startDaemon();
          const restarted = await cli("status");
          check("HM008 corrupt refusal survives restart as a named per-space refusal", restarted.code === 0 && restarted.doc.result?.managers?.some((row: any) => row.space === ON && row.state === "refused" && row.reason?.includes(refusal)), restarted);
          const repairedRefusal = await cli("setup", "--space", ON);
          check("HM008 setup repairs restarted refusal and restores readiness", repairedRefusal.code === 0 && repairedRefusal.doc.result?.launchReady === true && !existsSync(refusal), repairedRefusal);
          await killAndAwaitExit(child, "SIGTERM");
          const timeout = await cli("setup", "--space", ON);
          check("HM008 actual daemon start timeout emits supported dependency refusal",
            timeout.code === 2 && timeout.doc.outcome === "refused" && timeout.doc.error?.code === "DEPENDENCY_UNAVAILABLE"
            && timeout.doc.error.cause?.code === "NOT_ANSWERING" && !JSON.stringify(timeout).includes("internal error"), timeout);
          return;
        }
        if (hostedSeedRepro) {
          const manifest = join(prefix, "extensions.json");
          const installed = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).extensions : [];
          console.log("  HM003 connectors after fresh setup", JSON.stringify(installed.map((entry: { pkg: string; source?: string; version: string }) => ({ pkg: entry.pkg, source: entry.source, version: entry.version }))));
          check("HM003 fresh setup reconciles stock connector packages before readiness", installed.filter((entry: { source?: string }) => entry.source === "seeded").length === 7);
          return;
        }
        if (!process.argv.includes("--skip-default-probe")) {
          const statusPlain = await plainCommand("status");
          console.log("  HM001 plain daemon status", JSON.stringify(statusPlain));
          check("HM001 plain status exposes hosted Manager and instance", statusPlain.code === 0 && statusPlain.out.includes(manager.instanceId) && statusPlain.out.includes("Manager"), statusPlain);
          const call = async (...args: string[]) => {
            const child = spawn(process.execPath, [cliEntry, ...args, "--space", ON, "--json"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
            let out = "", err = "";
            child.stdout.on("data", (b) => { out += String(b); }); child.stderr.on("data", (b) => { err += String(b); });
            const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
            return { code, out, err };
          };
          const launch = (...persona: string[]) => call("spawn", ...persona, "--on", manager.instanceId, "--harness", "daemon-smoke", "--no-events", "--detach");
          const { code, out, err } = await launch();
          console.log("  HM002 default launch", JSON.stringify({ code, out, err }));
          check("HM002 default spawn joins after setup alone", code === 0 && JSON.parse(out).result?.readiness === "joined", { code, out, err });
          if (starterRunWitness) {
            const stateDir = ctx[0]!.stateDir;
            const full = findActorUnified(stateDir, fixture.owner, "default_agent");
            check("HM002 the full starter delegates wildcard read and post", JSON.stringify([full?.allowSubscribe, full?.allowPublish]) === '[[">"],[">"]]', full);
            const grant = (channels: string[]) => grantActor(stateDir, { owner: fixture.owner, actor: "cli", lifecycleUid: cliLifecycle,
              scope: ["supervise", "spawn", "run", "role:default"], allowSubscribe: channels, allowPublish: channels });
            grant(["general"]);
            const narrow = await launch("--name", "narrow_default");
            const narrowRow = findActorUnified(stateDir, fixture.owner, "narrow_default");
            check("HM002 a narrow starter joins with its own lists on the same Manager", narrow.code === 0 && JSON.parse(narrow.out).result?.readiness === "joined"
              && JSON.stringify([narrowRow?.allowSubscribe, narrowRow?.allowPublish]) === '[["general"],["general"]]', { narrow, narrowRow });
            const target = await resolveControlTarget({ space: ON }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw" });
            const control = { versionSkew: (text: string) => text, roster: async () => [] };
            const servedStart = (identity: string, name = "default") => askManager(control, ON, target.server, "start", { name, identity, agent: "daemon-smoke", events: false }, target.auth, "owner", 30_000, { instanceId: manager.instanceId });
            const session = loadIdpSession(home, idpUrl);
            assert.ok(session, "the hosted Manager has an interactive session before the refusal check");
            deleteIdpSession(home, idpUrl);
            try {
              const reply = await servedStart("exchange_signed_out");
              check("HM002 a missing Manager sign-in refuses with sign-in guidance", !reply.ok && reply.code === "unauthenticated"
                && reply.nativeOutcome === "not-executed" && !!reply.error?.includes("cotal login")
                && findActorUnified(stateDir, fixture.owner, "exchange_signed_out") === undefined, reply);
            } finally { saveIdpSession(home, idpUrl, session); }
            for (const [status, code] of [[400, "permission-denied"], [401, "unauthenticated"], [403, "permission-denied"]] as const) {
              managerAdminCallsBeforeFailure = 0;
              managerAdminFailure = status;
              const identity = `admin_denied_${status}`;
              try {
                const reply = await servedStart(identity);
                check(`HM002 HTTP ${status} at the admin grant check is a definitive refusal`, !reply.ok && reply.code === code
                  && reply.nativeOutcome === "not-executed" && !!reply.error?.includes(`fixture admin refusal ${status}`)
                  && !reply.error.includes("retry") && findActorUnified(stateDir, fixture.owner, identity) === undefined, reply);
              } finally { managerAdminFailure = undefined; }
            }
            writeFileSync(join(daemonManagerRoot(ON, home), ".cotal", "agents", "owned_starter.md"),
              `---\nname: owned_starter\nowner: ${fixture.owner}.cli\nsubscribe: []\nchannelAccess: starter\n---\n`);
            managerAdminCallsBeforeFailure = 1;
            managerAdminFailure = 403;
            try {
              const reply = await servedStart("owned_starter", "owned_starter");
              check("HM002 the persona ownership grant check preserves the host's denial", !reply.ok && reply.code === "permission-denied"
                && reply.nativeOutcome === "not-executed" && !!reply.error?.includes("fixture admin refusal 403")
                && !reply.error.includes("retry") && managerAdminCallsBeforeFailure === -1, reply);
            } finally { managerAdminFailure = undefined; }
            for (const [failure, remedy] of [[429, "Retry in 7s"], [503, "retry"], ["unreachable", "retry"]] as const) {
              managerAdminCallsBeforeFailure = 0;
              managerAdminFailure = failure;
              const identity = `admin_check_${failure}`;
              try {
                const reply = await servedStart(identity);
                check(`HM002 an admin grant check with ${failure} refuses before launch with retry guidance`, !reply.ok && reply.code === "unavailable"
                  && reply.nativeOutcome === "not-executed" && !!reply.error?.includes(remedy)
                  && findActorUnified(stateDir, fixture.owner, identity) === undefined, reply);
              } finally { managerAdminFailure = undefined; }
            }
            for (const [identity, status, body, message, remedy] of [
              ["exchange_throttle_json", 429, JSON.stringify({ error: "fixture exchange rate limited" }), "fixture exchange rate limited", "Retry in 7s"],
              ["exchange_throttle_object", 429, JSON.stringify({ error: { code: "slow_down" } }), "withheld the reason (HTTP 429)", "Retry in 7s"],
              ["exchange_throttle_not_granted", 429, JSON.stringify({ error: 'actor "cli" is not granted for this user' }), "is not granted for this user", "Retry in 7s"],
              ["exchange_throttle_text", 429, "Fixture gateway rate limit", "answered HTTP 429", "Retry in 7s"],
              ["exchange_outage", 503, "{}", "answered HTTP 503", "check the space's auth service and gateway, then retry"],
              ["exchange_unreachable", undefined, "", "did not answer", "check the network"],
            ] as const) {
              exchangeGate = async (view, res) => {
                if (view !== undefined) return false;
                if (status === undefined) res.destroy();
                else res.writeHead(status, status === 429 ? { "retry-after": "7" } : {}).end(body);
                return true;
              };
              try {
                const reply = await servedStart(identity);
                check(`HM002 ${identity} refuses with retry guidance`, !reply.ok && reply.code === "unavailable"
                  && reply.nativeOutcome === "not-executed" && !!reply.error?.includes(message) && reply.error.includes(remedy)
                  && findActorUnified(stateDir, fixture.owner, identity) === undefined, reply);
              } finally { exchangeGate = undefined; }
            }
            const custom = "channel_less";
            writeFileSync(join(daemonManagerRoot(ON, home), ".cotal", "agents", `${custom}.md`), `---\nname: ${custom}\n---\n`);
            const legacy = await launch(custom);
            const legacyRow = findActorUnified(stateDir, fixture.owner, custom);
            check("HM002 an unmarked catalog file still enrolls no channel access", legacy.code === 0 && JSON.parse(legacy.out).result?.readiness === "joined"
              && JSON.stringify([legacyRow?.allowSubscribe, legacyRow?.allowPublish]) === '[[],[]]', { legacy, legacyRow });
            const path = join(daemonManagerRoot(ON, home), ".cotal", "agents", "run_default.md");
            writeFileSync(path, "---\nname: run_default\nagent: daemon-smoke\nrole: default\nsubscribe: []\nchannelAccess: starter\ncapabilities: [spawn, run]\n---\n");
            const program = join(root, "starter.cotal.js");
            writeFileSync(program, `await checkpoint("release", "Continue the workflow?", { timeout: "3m" });\nawait spawn("run_default", { placement: { endpoint: "manager", instanceId: ${JSON.stringify(manager.instanceId)} }, events: false });\nawait checkpoint("keep", "Keep helper alive?", { timeout: "3m" });\n`);
            const run = async (...args: string[]) => {
              const answer = await call("run", ...args);
              assert.equal(answer.code, 0, answer.out + answer.err);
              return JSON.parse(answer.out).result;
            };
            const { runId } = (await run("start", "--file", program)).result;
            const deadline = Date.now() + 30_000;
            for (;;) {
              const { view } = await run("show", runId) as { view: RunStatusView };
              if (view.journal.some(row => row.kind === "step" && row.state === "pending" && row.asks === "Continue the workflow?")) break;
              assert.ok(Date.now() < deadline, JSON.stringify(view));
              await sleep(250);
            }
            grant(["general", "newly_granted"]);
            await run("answer", runId, "/checkpoint:release#0");
            const until = Date.now() + 25_000;
            while (!existsSync(starterRunWitness) && Date.now() < until) await sleep(250);
            const joined = existsSync(starterRunWitness) ? JSON.parse(readFileSync(starterRunWitness, "utf8")) : undefined;
            const child = findActorUnified(stateDir, fixture.owner, "run_default");
            const { view } = await run("show", runId);
            check("HM002 a run cannot grant channels added after admission", JSON.stringify([child?.allowSubscribe, child?.allowPublish]) === '[["general"],["general"]]'
              && JSON.stringify(joined) === '{"channels":[[],["general"],["general"]],"post":[true,false]}', { joined, last: view.journal.at(-1), preceding: view.journal.at(-2) });
            const rejectedActor = "unexpected_joins";
            let enrolledUid: string | undefined;
            hostedEnrollmentReply = async (actor, answer, res) => {
              const result = await answer.json();
              if (actor === rejectedActor) {
                enrolledUid = result.material.lifecycleUid;
                assert.equal(findActorUnified(stateDir, fixture.owner, actor)?.lifecycleUid, enrolledUid);
                result.material.subscribe = ["general"];
              }
              res.writeHead(answer.status).end(JSON.stringify(result));
            };
            try {
              const refused = await launch("--name", rejectedActor);
              check("HM002 an unexpected subscription refuses before starting a seat", refused.code !== 0 && Boolean(enrolledUid)
                && refused.out.includes("the host enrolled this agent with unexpected subscriptions"), refused);
            } finally { hostedEnrollmentReply = undefined; }
            assert.ok(enrolledUid, "the fixture host must commit a real enrollment");
            const managerRoot = daemonManagerRoot(ON, home);
            const files = agentLifecycleSecretFilePaths(managerRoot, ON, rejectedActor, enrolledUid);
            const secrets = workspaceSecretStore(managerRoot);
            const observer = await connectNats({ servers, ...standaloneConnectOpts({ creds: await mintCreds(ctx[0]!.auth, newIdentity(), "provisioner"), tls: false }) });
            try {
              const lifecycle = await openLifecycleRegistry(observer, ON);
              const deadline = Date.now() + 20_000;
              let retired = false;
              while (!retired && Date.now() < deadline) {
                const head = await readLifecycleHeadForOperation(lifecycle, fixture.owner, rejectedActor);
                retired = head?.mapping.state === "retired" && head.mapping.lifecycleUid === enrolledUid;
                if (!retired) await sleep(250);
              }
              const localGone = !Object.values(files).some(path => existsSync(path));
              const stored = await Promise.all([files.actorToken, files.sentinelCreds, files.creds].map(path => secrets.get(agentSecretKeyForFile(path, ON))));
              const pending = await secrets.get(`manager/enrollments/${spaceKey(ON)}/${manager.instanceId}/${rejectedActor}.json`);
              const grantGone = findActorUnified(stateDir, fixture.owner, rejectedActor) === undefined;
              check("HM002 unexpected subscriptions retire the enrolled UID and remove its credentials", retired && localGone
                && stored.every(value => value === undefined) && pending === undefined && grantGone, { retired, localGone, grantGone });
            } finally { await observer.close(); }
            return;
          }
          if (process.argv.includes("--hosted-stopped-repro")) {
            const observed = (await cli("status", "--space", ON)).doc.result?.managers?.[0];
            const disconnected = await cli("service-disconnect", "--space", ON);
            check("HM006 explicit disconnect withdraws hosting", observed?.hostingIntent === true && disconnected.code === 0 && disconnected.doc.result?.state === "disconnected", disconnected);
            const stopped = (await cli("status", "--space", ON)).doc.result?.managers?.[0];
            const refused = await plainCommand("service-status", "--space", ON);
            console.log("  HM006 stopped observation", JSON.stringify({ observed, stopped, refused }));
            check("HM006 stopped status retains instance and last observation", stopped?.state === "stopped" && stopped?.instanceId === observed?.instanceId && stopped?.observedAt === observed?.observedAt, stopped);
            check("HM006 stopped Manager status names setup without retaining hosting intent", stopped?.hostingIntent === false && !stopped.pid && stopped.next?.includes(`cotal daemon setup --space ${ON}`), stopped);
            check("HM006 service-status reports the withdrawn machine registration", refused.code === 2 && refused.out === ""
              && refused.err.includes("TARGET_NOT_FOUND") && refused.err.includes("NOT_REQUESTED")
              && ["cotal", "pnpm cotal"].some(launcher => refused.err.includes(`\`${launcher} daemon register --space ${ON}\``)), refused);
            return;
          }
          if (process.argv.includes("--hosted-health-repro")) {
            const before = (await cli("status", "--space", ON)).doc.result?.managers?.[0];
            process.kill(manager.pid, "SIGSTOP");
            try {
              await sleep(25_000);
              const after = (await cli("status", "--space", ON)).doc.result?.managers?.[0];
              const service = await cli("service-status", "--space", ON);
              console.log("  HM007 stopped occupied Manager observation", JSON.stringify({ before, after, service }));
              check("HM007 failed periodic probe withdraws answering and advances observation", after?.state !== "answering" && after?.observedAt > before?.observedAt && after?.instanceId === manager.instanceId && typeof after?.next === "string", after);
              check("HM007 failed hosted health makes service-status nonzero", service.code !== 0, service);
              let alive = false;
              try { process.kill(manager.pid, 0); alive = true; } catch { /* failure reported */ }
              check("HM007 unknown occupied custody is not killed by health recovery", alive && after?.pid === manager.pid, after);
            } finally { process.kill(manager.pid, "SIGCONT"); }
            let recovered: any;
            for (let i = 0; i < 100; i++) {
              recovered = (await cli("status", "--space", ON)).doc.result?.managers?.[0];
              if (recovered?.state === "answering") break;
              await sleep(250);
            }
            check("HM007 periodic probe recovers same occupied instance without setup", recovered?.state === "answering" && recovered?.instanceId === manager.instanceId, recovered);
            const selected = await resolveControlTarget({ space: ON }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw", readOnly: true });
            const reply = await askManager({ versionSkew: (text: string) => text, roster: async () => [] }, ON, selected.server, "managerStatus", undefined, selected.auth, "owner", 3000, { instanceId: manager.instanceId });
            check("HM007 occupied seat survives health outage", reply.ok && (reply.data as { agentCount?: number })?.agentCount === 1, reply);
            await askManager({ versionSkew: (text: string) => text, roster: async () => [] }, ON, selected.server, "stop", { name: "default_agent" }, selected.auth, "owner", 10_000, { instanceId: manager.instanceId });
            catalogAuthorityDown = true;
            try { await sleep(8000); }
            finally { catalogAuthorityDown = false; }
            const empty = (await cli("status", "--space", ON)).doc.result?.managers?.[0];
            check("HM007 authority outage keeps empty IPC-responsive child custody", empty?.pid === manager.pid && empty?.restarts === recovered?.restarts, empty);
            check("HM007 same empty Manager answers after authority returns", empty?.state === "answering" && empty?.instanceId === manager.instanceId, empty);
            return;
          }
          if (process.argv.includes("--generation-cause-repro")) {
            const occupied = await ask(paths.socket, { op: "managers-prepare-restart" }, 30_000);
            console.log("  R2-8 occupied refusal", JSON.stringify(occupied));
            check("R2-8 occupied fence refusal names actual seats and selected space", occupied.ok === false && errorOf(occupied).code === "SEATS_ACTIVE" && String(errorOf(occupied).message).includes(ON) && String(errorOf(occupied).remedy).includes(ON) && /seat/i.test(String(errorOf(occupied).message)), occupied);
            await ask(paths.socket, { op: "managers-abort-restart" }, 30_000);
          }
          const defaultFile = join(home, "daemon", spaceSegment(ON), "manager", ".cotal", "agents", "default.md");
          const editedDefault = `${readFileSync(defaultFile, "utf8")}\nOwned fixture edit.\n`;
          writeFileSync(defaultFile, editedDefault);
          await cli("setup", "--space", ON);
          check("HM002 repeated setup keeps an edited hosted persona", readFileSync(defaultFile, "utf8") === editedDefault);
          const selected = await resolveControlTarget({ space: ON }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw", readOnly: true });
          await askManager({ versionSkew: (text: string) => text, roster: async () => [] }, ON, selected.server, "stop", { name: "default_agent" }, selected.auth, "owner", 10_000, { instanceId: manager.instanceId });
          if (process.argv.includes("--hosted-default-repro")) return;
        }
        const deviceBeforeMissing = deviceCodeRequests;
        const missing = await cli("setup", "--space", `${ON}-missing`, "--idp", idpUrl);
        check("H0 absent space does not repeat a valid provider device sign-in", missing.code === 2 && missing.doc.error?.code === "TARGET_NOT_FOUND" && deviceCodeRequests === deviceBeforeMissing, { missing, deviceCodeRequests, deviceBeforeMissing });
        catalogUnavailable = true;
        try {
          const failedCatalog = await cli("setup", "--space", `${ON}-missing`, "--idp", idpUrl);
          check("H0 failed catalog refresh is dependency refusal, not missing target or new sign-in", failedCatalog.code === 2 && failedCatalog.doc.error?.code === "DEPENDENCY_UNAVAILABLE" && deviceCodeRequests === deviceBeforeMissing, failedCatalog);
        } finally { catalogUnavailable = false; }
        if (process.argv.includes("--discovery-repro")) return;
        check("H1 setup names the Manager's instance and no machine service", setup.doc.result.manager?.instanceId === manager.instanceId && setup.doc.result.instanceId === undefined && setup.doc.result.state === "connected", setup.doc.result);
        const badWait = await cli("setup", "--space", ON, "--wait", "0");
        check("H1 wait without no-manager refuses usage", badWait.code === 1 && badWait.doc.error?.code === "USAGE_INVALID");
        const log = join(home, "daemon", spaceSegment(ON), "manager", "manager.log");
        check("H1 hosted Manager keeps a private bounded diagnostic log", existsSync(log) && (statSync(log).mode & 0o777) === 0o600 && statSync(log).size <= 1024 * 1024);
        const plain = await plainCommand("setup", "--space", ON);
        check("H1 human success names launch-ready computer, space and instance", plain.code === 0 && plain.out.includes(`Agents can now be launched on this computer from space ${ON} through Manager instance ${manager.instanceId}.`));
        check("HM004 setup says that agents can start and nothing about a machine service", /^Ready to launch$/m.test(plain.out) && !plain.out.includes("Machine service"), plain.out);
        check("H1 human fields name the Manager instance and no other", plain.out.includes(`Manager instance: ${manager.instanceId}`) && !/^\s*Instance:/m.test(plain.out), plain.out);
        const plainStatus = await plainCommand("service-status", "--space", ON);
        check("H1 service-status names independent machine service and answering Manager", plainStatus.code === 0 && plainStatus.out.includes("Machine service and Manager") && !plainStatus.out.includes("\nDisconnected\n") && plainStatus.out.includes(manager.instanceId));
        const daemonStatus = await cli("status", "--space", ON);
        console.log("  H1 status JSON", JSON.stringify(daemonStatus.doc));
        check("H1 per-space status carries the same Manager instance", daemonStatus.doc.result?.managers?.[0]?.instanceId === manager.instanceId);
        if (!upgrading) {
          const prepared = await ask(paths.socket, { op: "managers-prepare-restart" });
          const fenced = await ask(paths.socket, { op: "manager-start", space: ON });
          const aborted = await ask(paths.socket, { op: "managers-abort-restart" });
          const resumed = await cli("setup", "--space", ON);
          if (process.argv.includes("--generation-cause-repro")) {
            check("R2-8 pending generation refusal names transition cause", fenced.ok === false && errorOf(fenced).code === "GENERATION_PENDING" && /generation|transition/.test(String(errorOf(fenced).message)), fenced);
            return;
          }
          check("H1 restart fence denies admission and rollback restores fresh readiness", prepared.ok === true && fenced.ok === false && aborted.ok === true && resumed.code === 0 && resumed.doc.result?.manager?.instanceId === manager.instanceId, { prepared, fenced, aborted, resumed });
        }
        if (process.argv.includes("--setup-upgrade-repro")) {
          // Setup only replaces its recorded installation. A different prefix is foreign reuse.
          await npmRun(["install", "-g", "--prefix", globalPrefix, "--ignore-scripts", join(upgradeFixture!, "cotal-ai-0.151.3.tgz")]);
          const setupNew = await cli("setup", "--space", ON);
          const after = await cli("status", "--space", ON);
          check("U3 setup restarts recorded old-generation daemon and restores readiness", setupNew.code === 0 && after.doc.result?.version === "0.151.3" && setupNew.doc.result?.manager?.state === "answering", { setupNew, after });
          return;
        }
        if (retainHostedRepro || occupiedBridgeRepro) {
          const name = "retained_upgrade_seat";
          const renewalStage = retainedRenewal ? join(globalPrefix, "lib/node_modules", ".renewal-fixture-staged") : undefined;
          if (renewalStage) cpSync(join(upgradeFixture!, "hoisted-fix2-0.151.3"), renewalStage, { recursive: true, verbatimSymlinks: true });
          const pin = { instanceId: manager.instanceId };
          const resolveTarget = () => resolveControlTarget({ space: ON }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw", readOnly: true });
          const target = await resolveTarget();
           const renewProbeAuth = realManagerUnits;
          const control = { versionSkew: (text: string) => text, roster: async () => [] };
          const call = async (op: "start" | "stop" | "ps" | "managerStatus", args?: Record<string, unknown>) => {
            const { server, auth } = renewProbeAuth ? await resolveTarget() : target;
            return askManager(control, ON, server, op, args, auth, "owner", 40_000, pin);
          };
          const provisioner = new CotalEndpoint({ space: ON, servers: target.server, creds: await mintCreds(ctx[0]!.auth, newIdentity(), "provisioner"),
            channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
            card: { name: "retained-upgrade-provisioner", kind: "endpoint" } });
          try {
            await provisioner.start();
            await provisionAgentDurables(provisioner, { owner: fixture.owner, actor: "cli", lifecycleUid: cliLifecycle });
          } finally { await provisioner.stop(); }
          const fetchBearer = async () => {
            const token = await fetch(`${idpUrl}/token`, { headers: { authorization: `Bearer ${SESSION}` } });
            assert.ok(token.ok);
            const { token: idpToken } = await token.json() as { token: string };
            const exchange = await fetch(`${catalogTarget}/exchange`, {
              method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken, actor: "cli" }),
            });
            assert.ok(exchange.ok, `fixture messaging exchange returned ${exchange.status}`);
            return (await exchange.json() as { token: string }).token;
          };
          // Keep the probe usable without changing the Manager or seat being observed.
          const bearer = renewProbeAuth ? fetchBearer : await fetchBearer();
          const caller = new CotalEndpoint({ space: ON, servers: target.server, sentinelCreds: fixture.sentinelCreds, bearer,
            lifecycleUid: cliLifecycle, channels: [], registerPresence: false, watchPresence: false, watchChannels: false,
            card: { name: "retained-upgrade-probe", kind: "endpoint", owner: fixture.owner, actor: "cli" } });
          caller.on("error", () => {});
          const leaseReader = retainHostedRepro ? new CotalEndpoint({ space: ON, servers: target.server,
            creds: await mintCreds(ctx[0]!.auth, newIdentity(), "deployer", { lifecycleUid: mintLifecycleUid() }), channels: [], consume: false,
            registerPresence: false, watchPresence: false, watchChannels: false, card: { name: "retained-lease-reader", kind: "endpoint" } }) : undefined;
          leaseReader?.on("error", () => {});
          const seat = async () => {
            const reply = await call("ps");
            assert.equal(reply.ok, true, reply.error);
            const rows = reply.data as { name: string; id: string; pid: number; lifecycleUid: string }[];
            assert.deepEqual(rows.map(row => row.name), [name]);
            const { id, pid, lifecycleUid } = rows[0]!;
            assert.ok(id && Number.isInteger(pid) && pid > 0 && lifecycleUid);
            return { id, pid, lifecycleUid };
          };
          const desktop = async (request: Frame = { op: "service-status", space: ON }) => {
            const bridge = spawn(cliNode, [cliEntry, "daemon", "desktop"], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"], timeout: 15_000 });
            let out = "", err = "";
            bridge.stdout.on("data", bytes => { out += String(bytes); });
            bridge.stderr.on("data", bytes => { err += String(bytes); });
            bridge.stdin.end(`${JSON.stringify(request)}\n`);
            const code = await new Promise<number | null>((resolve, reject) => { bridge.once("error", reject); bridge.once("close", resolve); });
            assert.equal(code, 0, err);
            return out.trim().split("\n").map(line => JSON.parse(line) as Frame);
          };
          let watcher: Awaited<ReturnType<typeof watchUpdateConnections>> | undefined;
          let desktopWatch: ReturnType<typeof watchDesktopUpdate> | undefined;
          let heldRequests: Awaited<ReturnType<typeof holdUpdateRequests>> | undefined;
          let releaseRequests: (() => void) | undefined;
          let renewalGate: ReturnType<typeof updateRequestGate> | undefined;
          let renewalReleased = false;
          const renewalCallFailures = { machineStatus: 0, describe: 0 };
          let finishRenewal: (() => Promise<void>) | undefined;
          const bindingSwitch = updateRequestGate();
          let machineProbe: Awaited<ReturnType<typeof openMachineProbe>> | undefined;
          const endObservation = new AbortController();
          let observations: ReturnType<typeof observeAcrossActivation>[] = [];
          try {
            await caller.start();
            await leaseReader?.start();
            const launched = await call("start", { name, agent: "daemon-smoke", events: false, persona: { prompt: "Owned occupied upgrade probe.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } });
            assert.equal(launched.ok, true, launched.error);
            const before = resultOf(await ask(paths.socket, { op: "status" }));
            assert.equal(before.version, "0.151.2");
             const previous = await seat();
             if (overlapB) {
               const { checkServiceUpdateOverlap } = await import("./update-service-overlap.js");
               await checkServiceUpdateOverlap({ arm: "B", cliNode, cliEntry, root, env, globalPrefix,
                 unit: fixtureDaemonUnit, nativeEnv: realNativeEnv, registryUrl: npmRegistryUrl, stopService: stopRealDaemon, check, async endAgent() {
                   const inventory = await call("ps");
                   assert.ok(inventory.ok && Array.isArray(inventory.data), inventory.error);
                   const current = (inventory.data as { name: string; id: string; lifecycleUid: string }[]).find(row => row.name === name);
                   if (!current) return false;
                   assert.equal(current.id, previous.id);
                   assert.equal(current.lifecycleUid, previous.lifecycleUid);
                   const stopped = await call("stop", { name });
                   assert.ok(stopped.ok, stopped.error);
                   return true;
                 } });
               return;
             }
            if (moveFixture) {
              await moveFixture.exercise({ manager, before: { pid: before.pid, version: before.version }, previous, seat, space: ON, check,
                reply: text => retainedSeatReply(caller, previous.id, `retain-hosted:${text}`),
                async newSeat() {
                  const name = "move_seat";
                  const launched = await call("start", { name, agent: "daemon-smoke", events: false, persona: { prompt: "Check seat admission after Repair.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } });
                  assert.ok(launched.ok, launched.error);
                  assert.ok((await call("stop", { name })).ok);
                },
                beginBusy() {
                  const gate = updateRequestGate();
                  repairCatalogGate = gate.wait;
                  return { entered: gate.entered, work: ask(paths.socket, { op: "spaces", refresh: true }), release() { repairCatalogGate = undefined; gate.release(); } };
                },
              });
              return;
            }
            if (retainedServiceConnection) {
              const { decided } = await approve(host, ON, fixture.owner);
              assert.equal(decided.state, "approved");
              const connected = await cli("service-connect", "--space", ON);
              assert.equal(connected.doc.result?.state, "connected", JSON.stringify(connected.doc));
              const { instanceId, endpoint } = identityOf(ON)!;
              const authority = await instanceAuthority(ON);
              assert.ok(authority?.state === "status" && authority.status.state === "ready");
              const witness = authority.status.witness;
              const grant = await host({ v: 1, kind: "service-endpoint-host", operation: "caller-grant", requestId: rid(), granter: { kind: "owner", owner: fixture.owner },
                input: { grantee: { owner: fixture.owner, actor: "probe", lifecycleUid: fixture.callerUid },
                  service: { endpoint, instanceId, approvalDigest: witness.approvalDigest },
                  capabilities: [{ endpoint, command: "machine-status", instanceId, instanceOnly: true }], expectedPolicyRevision: 0 } });
              assert.equal(grant.state, "granted");
              const probe = machineProbe = await openMachineProbe({ instanceId, epoch: witness.processEpoch }, undefined, true);
              const checkMachine = async () => {
                const reply = await probe.call();
                assert.ok(reply.reply.ok, "machine-status did not answer");
                assert.equal(reply.reply.data, null);
                assert.equal(reply.responder.instanceId, instanceId);
                assert.equal(reply.responder.epoch, witness.processEpoch);
              };
              await checkMachine();
              await probe.describe();
               const bindings = () => readMachineBindings(monitorPort!, ON, instanceId);
               const initialBindings = await bindings();
                if (retainedRenewal) {
                  renewalGate = updateRequestGate();
                  connectGates.set(ON, async operation => { if (operation === "renew" && !renewalReleased) await renewalGate!.wait(); });
                }
               if (retainedRenewal) {
                 finishRenewal = async () => {
                   assert.deepEqual(await bindings(), initialBindings, "the worker switch changed the binding before credential renewal completed");
                   renewalReleased = true;
                   renewalGate!.release();
                   const deadline = Date.now() + 15_000;
                   while (Date.now() < deadline) {
                      const current = await bindings().catch(() => undefined);
                      if (current?.length === initialBindings.length && current.every(row => !initialBindings.some(old => old.cid === row.cid))) {
                       console.log("RH overlapped credential renewal", JSON.stringify({ before: [...new Set(initialBindings.map(row => row.cid))], after: [...new Set(current.map(row => row.cid))] }));
                       return;
                     }
                     await sleep(100);
                   }
                   assert.fail("the held credential renewal did not complete after the worker switch");
                 };
               }
              watcher = await watchUpdateConnections(paths);
              await watcher.checkA();
              desktopWatch = watchDesktopUpdate(cliNode, cliEntry, root, env);
              await desktopWatch.check("0.151.2", 10000);
                let lastBindings = initialBindings;
                let lastBindingVersion = "0.151.2";
                const duringRenewal = (kind: keyof typeof renewalCallFailures, call: () => Promise<void>) => async () => {
                  const rotating = renewalReleased;
                  try { await call(); }
                  catch (error) { if (!rotating && !renewalReleased) throw error; renewalCallFailures[kind]++; }
                };
                observations = [
                  observeAcrossActivation(endObservation.signal, duringRenewal("machineStatus", checkMachine)),
                 observeAcrossActivation(endObservation.signal, async () => {
                  const status = await probeVerifiedClient(paths);
                  const initialAccount = before.account?.machineId;
                  if (initialAccount) assert.equal(status.account?.machineId, initialAccount, "account identity disappeared during activation");
                  const hosted = status.managers?.find(row => row.space === ON);
                  assert.ok(hosted, "the daemon stopped reporting the retained Manager");
                  assert.equal(hosted.instanceId, manager.instanceId);
                  assert.equal(hosted.pid, manager.pid);
                 }),
                 observeAcrossActivation(endObservation.signal, async () => {
                   const rows = await bindings().catch(error => { if (!renewalReleased) throw error; });
                   if (!rows) return;
                   const status = await probeVerifiedClient(paths);
                   const same = lastBindings.every(row => rows.some(current => current.cid === row.cid && current.subject === row.subject && current.qgroup === row.qgroup));
                   if (lastBindingVersion !== status.version) {
                     assert.ok(same, "machine service changed broker connection or queue membership at the worker switch");
                     void bindingSwitch.wait();
                     console.log("RH worker switch broker CIDs", JSON.stringify({ before: [...new Set(lastBindings.map(row => row.cid))], after: [...new Set(rows.map(row => row.cid))], at: Date.now() }));
                   } else if (!same && !retainedRenewal && !retainedWorkerDeath) {
                     console.log("RH natural broker CID change", JSON.stringify({ before: [...new Set(lastBindings.map(row => row.cid))], after: [...new Set(rows.map(row => row.cid))], at: Date.now() }));
                   }
                   if (!same && !renewalReleased && (retainedRenewal || retainedWorkerDeath)) assert.fail("machine binding was replaced during the continuity observation");
                   lastBindings = rows.filter(row => rows.filter(other => other.cid === row.cid).length === initialBindings.length);
                   lastBindingVersion = status.version;
                 }),
                 observeAcrossActivation(endObservation.signal, duringRenewal("describe", () => probe.pinnedDescribe())),
              ];
            }
            const birth = processBirth(previous.pid), managerBirth = processBirth(manager.pid);
            assert.ok(birth && managerBirth);
            if (realManagerUnits) {
              const cgroup = (pid: number) => readFileSync(`/proc/${pid}/cgroup`, "utf8");
              assert.notEqual(cgroup(manager.pid), cgroup(before.pid));
              assert.match(cgroup(manager.pid), /cotal-manager-[a-f0-9-]+\.service/);
              if (idleMoveAgents) assert.match(cgroup(previous.pid), /cotal-work-[a-z0-9]+\.scope/, "an agent that can sleep has a scope of its own");
              else assert.equal(cgroup(previous.pid), cgroup(manager.pid));
            }
            const lease = async () => {
              const row = await leaseReader!.readOwnManagerLease(manager.instanceId);
              assert.ok(row, "the original Manager must hold its mesh lease");
              const { holder, instanceId, pid, root } = row.info;
              return { holder, instanceId, pid, root };
            };
             const leaseBefore = leaseReader ? await lease() : undefined;
             const workerBefore = realManagerUnits ? (await fixtureWorkers())[0] : undefined;
             if (realManagerUnits) assert.ok(workerBefore, "A must run in a separate systemd worker unit");
             const readyAfter = async (version: string, previousPid: number, changingWorker = false) => {
              let observed: Record<string, any> = {};
              const deadline = Date.now() + 40_000;
              do {
                const status = await ask(paths.socket, { op: "status" }, 1000).catch(() => undefined);
                if (status?.ok) observed = resultOf(status);
                if (occupiedBridgeRepro && /1 seat\(s\)|running agents to finish/.test(observed.generation?.waiting ?? "")) break;
                 if (observed.version === version && (changingWorker || observed.pid !== previousPid) && observed.managers?.some((row: any) => row.space === ON && row.state === "answering")) break;
                await sleep(250);
              } while (Date.now() < deadline);
              return observed;
            };
             if (retainHostedRepro) assert.equal(await retainedSeatReply(caller, previous.id, "retain-hosted:before"), `${previous.pid}:retain-hosted:before`);
             if (retainedWorkerDeath) {
               assert.ok(workerBefore && watcher);
               const token = updateRequestGate();
               const checkRequest = updateRequestGate();
               releaseRequests = () => { token.release(); checkRequest.release(); };
               deviceTokenGate = token.wait;
               authorityGates.set(DENY, checkRequest.wait);
               heldRequests = await holdUpdateRequests(paths, idpUrl, DENY);
               await heldRequests.prompt();
               await Promise.race([checkRequest.entered, sleep(5000).then(() => { throw new Error("fixture did not hold the in-flight connect-check"); })]);
               await promisify(execFile)("/usr/bin/systemctl", ["--user", "kill", "--kill-who=main", "--signal=SIGKILL", workerBefore.unit], { env: realNativeEnv });
               await heldRequests.interrupted();
               const deadline = Date.now() + 30_000;
               let workerAfter: Awaited<ReturnType<typeof fixtureWorkers>>[number] | undefined;
               while (Date.now() < deadline) {
                 workerAfter = (await fixtureWorkers()).find(row => row.unit === workerBefore.unit && row.pid !== workerBefore.pid);
                 if (workerAfter) {
                   const reply = await probeVerifiedClient(paths);
                   if (!reply.generation && reply.managers?.some(row => row.pid === manager.pid && row.state === "answering")) break;
                 }
                 await sleep(100);
               }
               assert.ok(workerAfter && Date.now() < deadline, "systemd did not return an answering worker");
               watcher.checkWorkerRestart();
               await desktopWatch!.check("0.151.2", 1000);
               endObservation.abort();
               const reports = await Promise.all(observations);
               for (const { failures } of reports) assert.deepEqual(failures, []);
               console.log("RH worker restart", JSON.stringify({ before: workerBefore, after: workerAfter, reports }));
               check("RH systemd restarted the worker without interrupting watches or machine bindings", true);
               return;
             }
            if (retainedReadOnlyInstall) {
              check("RH a read-only global installation hosts an answering Manager and live seat", true);
              return;
            }
            if (retainedOfflineLogout) {
              recordingRestart = false;
              await killAndAwaitExit(child, "SIGKILL");
              if (!damagedLogoutOnMain) {
                const refused = (await desktop({ op: "logout", idp: idpUrl })).at(-1);
                assert.equal(errorOf(refused!).code, "AGENTS_RUNNING", JSON.stringify(refused));
                assert.equal(processBirth(previous.pid), birth);
              }
              if (retainedDamagedLocalLogout) {
                const accountFile = join(daemonDir, "account-spaces.json");
                const originalAccountState = existsSync(accountFile) ? readFileSync(accountFile) : undefined;
                const broker = await connectNats({ servers, ...standaloneConnectOpts({ creds: await mintCreds(ctx[0]!.auth, newIdentity(), "provisioner"), tls: false }) });
                const readRegistration = async () => readSvcRecordLeader(await jetstreamManager(broker), ON, `svc.manager.${manager.instanceId}.spec`);
                const restore = () => {
                  // The suite brings its own daemon back after this cell.
                  if (originalAccountState) writeFileSync(accountFile, originalAccountState, { mode: 0o600 });
                  else rmSync(accountFile, { force: true });
                };
                const exited = (pid: number, started: string) => processBirth(pid) !== started || /\) [ZX] /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
                try {
                  if (damagedLogoutOnMain) {
                    const deadline = Date.now() + 10_000;
                    while (!exited(manager.pid, managerBirth) && Date.now() < deadline) await sleep(100);
                  }
                  const registration = await readRegistration();
                  const lifecycle = await openLifecycleRegistry(broker, ON);
                  const seatHead = await readLifecycleHeadForOperation(lifecycle, fixture.owner, name);
                  if (!damagedLogoutOnMain) assert.ok(registration && "revision" in registration, "broker must record the Manager before logout");
                  const intent = join(daemonDir, spaceSegment(ON), "manager-host.json");
                  if (damagedLogoutCase === "forged" || damagedLogoutCase === "stale") {
                    if (damagedLogoutCase === "stale") {
                      const current = recordedManagerInvocation(home, ON, paths);
                      assert.ok(current);
                      writeManagerWithdrawal(home, ON, { ...current, invocation: "f".repeat(32), binding: { ...current.binding, revision: current.binding.revision + 1 } }, true);
                    } else writeFileSync(`${intent}.withdrawn`, JSON.stringify({ v: 1, space: ON, local: true }), { mode: 0o600 });
                    child = await startDaemon();
                    const deadline = Date.now() + 15_000;
                    let attached = false;
                    while (Date.now() < deadline && !exited(manager.pid, managerBirth)) {
                      const status = resultOf(await ask(paths.socket, { op: "status" }));
                      if (status.managers?.some((row: any) => row.pid === manager.pid && row.state === "answering")) { attached = true; break; }
                      await sleep(100);
                    }
                    assert.ok(attached, "an unbound withdrawal must not stop an answering Manager");
                    assert.equal(processBirth(previous.pid), birth);
                    check("RH ignores a fabricated withdrawal", true);
                    return;
                  }
                  if (damagedLogoutCase === "before-stop") {
                    writeFileSync(accountFile, "{", { mode: 0o600 });
                    await assert.rejects(desktop({ op: "logout", idp: idpUrl, localOnly: true }));
                    assert.ok(existsSync(`${intent}.withdrawn`));
                    assert.equal(processBirth(previous.pid), birth, "the cut must precede unit stop");
                    const restarting = startDaemon().then(next => { child = next; }, () => {});
                    const deadline = Date.now() + 20_000;
                    while (!exited(manager.pid, managerBirth) && Date.now() < deadline) await sleep(100);
                    await restarting;
                    assert.ok(exited(manager.pid, managerBirth) && exited(previous.pid, birth), "startup must stop the withdrawn unit even while account state is damaged");
                    assert.deepEqual(await readRegistration(), registration);
                    assert.deepEqual((await readLifecycleHeadForOperation(lifecycle, fixture.owner, name))?.mapping, seatHead?.mapping);
                    check("RH resumes local withdrawal before parsing account state", true);
                    return;
                  }
                  if (damagedLogoutCase === "restored") {
                    const owner = createHash("sha256").update(`${idpOrigin}\0machine-owner`).digest("hex");
                    const backup = JSON.stringify({ v: 1, spaces: { [ON]: { owner, id: ON, revision: accountBindingRevision } } });
                    writeFileSync(accountFile, "{", { mode: 0o600 });
                    if (!damagedLogoutOnMain) await assert.rejects(desktop({ op: "logout", idp: idpUrl, localOnly: true }));
                    assert.ok(exited(manager.pid, managerBirth), "the original Manager must exit before account state is restored");
                    assert.ok(loadIdpSession(home, idpUrl), "the interrupted sign-out must still have a login");
                    writeFileSync(accountFile, backup, { mode: 0o600 });
                    const intent = join(daemonDir, spaceSegment(ON), "manager-host.json");
                    const pollsBefore = accountPolls;
                    const startsBefore = catalogManagerStarts;
                    const registrationsBefore = exchangeReads.length;
                    accountDesired = true;
                    child = await startDaemon();
                    const deadline = Date.now() + 45_000;
                    while (accountPolls < pollsBefore + 7 && Date.now() < deadline) await sleep(100);
                    assert.ok(accountPolls >= pollsBefore + 7, "the restored binding must be polled repeatedly");
                    const status = resultOf(await ask(paths.socket, { op: "status" }));
                    const withdrew = status.account?.spaces?.find((row: { space: string }) => row.space === ON)?.observed;
                    const custody = JSON.parse(readFileSync(accountFile, "utf8")).spaces[ON];
                    const attempts = catalogManagerStarts - startsBefore;
                    const managerMints = exchangeReads.slice(registrationsBefore).filter(row => row.managerInstanceId === manager.instanceId).length;
                    console.log("RH restored state", JSON.stringify({ intent: existsSync(intent), custody, attempts, managerMints, polls: accountPolls - pollsBefore }));
                    if (!damagedLogoutOnMain) {
                      assert.equal(withdrew, "removed on this computer", "the restored binding must remain explicitly withdrawn");
                      assert.equal(existsSync(intent), false, "restoring account state cannot rehost a locally withdrawn Manager");
                      assert.equal(attempts, 0, "restoring account state cannot request fresh Manager authority for a withdrawn space");
                      assert.equal(managerMints, 0, "restoring account state cannot mint credentials for a withdrawn Manager");
                    }
                    check("RH restored account state was reconciled after interrupted local-only sign-out", true);
                    return;
                  }
                  if (damagedLogoutCase === "empty-binding") {
                    await call("stop", { name });
                    const spare = `${ON}-unhosted`;
                    const owner = createHash("sha256").update(`${idpOrigin}\0machine-owner`).digest("hex");
                    writeFileSync(accountFile, JSON.stringify({ v: 1, spaces: { [spare]: { owner, id: spare, revision: 1 } } }), { mode: 0o600 });
                    const retry = spawn(cliNode, [cliEntry, "logout", "--idp", idpUrl, "--local", "--stop-agents", "--json"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
                    let output = "";
                    retry.stdout.on("data", bytes => { output += String(bytes); });
                    retry.stderr.on("data", bytes => { output += String(bytes); });
                    const code = await new Promise<number | null>((resolve, reject) => { retry.once("error", reject); retry.once("close", resolve); });
                    assert.equal(code, 0, output);
                    check("RH local sign-out handles a binding with no Manager directory", true);
                    return;
                  }
                  if (damagedLogoutCase === "missing-mesh") removeMesh(ON);
                  writeFileSync(accountFile, damagedLogoutCase === "schema" || damagedLogoutCase === "missing-mesh" ? '{"v":1,"spaces":[]}' : "{", { mode: 0o600 });
                  const review = (await desktop({ op: "logout-review", idp: idpUrl, localOnly: true })).at(-1);
                  const signedOut = (await desktop({ op: "logout", idp: idpUrl, localOnly: true, stopAgents: true, reviewed: logoutReviewConsent(review) })).at(-1);
                  const after = await readRegistration();
                  const seatHeadAfter = await readLifecycleHeadForOperation(lifecycle, fixture.owner, name);
                  if (damagedLogoutOnMain) {
                    console.log("RH main local-only", JSON.stringify({ signedOut, registrationBefore: registration, registrationAfter: after, managerExited: exited(manager.pid, managerBirth), seatExited: exited(previous.pid, birth), loginKept: Boolean(loadIdpSession(home, idpUrl)) }));
                    return;
                  }
                  assert.equal(signedOut?.ok, true, JSON.stringify(signedOut));
                  assert.equal(resultOf(signedOut!).localLoginCleared, true, JSON.stringify(signedOut));
                  assert.equal(resultOf(signedOut!).serverRevoked, false);
                  assert.ok(resultOf(signedOut!).disconnectedSpaces?.includes(ON));
                  assert.equal(loadIdpSession(home, idpUrl), undefined);
                  assert.ok(exited(manager.pid, managerBirth));
                  assert.ok(exited(previous.pid, birth), "offline local-only sign-out must stop the live seat");
                  assert.deepEqual(after, registration, "local-only sign-out must leave the Manager's broker registration untouched");
                  assert.deepEqual(seatHeadAfter?.mapping, seatHead?.mapping, "local-only sign-out must leave the seat's broker lifecycle untouched");
                  check("RH offline local-only sign-out retires the retained Manager despite damaged account state", true);
                } finally { accountDesired = false; restore(); await broker.close(); }
                return;
              }
              if (retainedInterruptedLogout) {
                if (retainedDesiredLogout) {
                  const owner = createHash("sha256").update(`${idpOrigin}\0machine-owner`).digest("hex");
                  writeFileSync(join(daemonDir, "account-spaces.json"), JSON.stringify({ v: 1, spaces: { [ON]: { owner, id: ON, revision: accountBindingRevision } } }), { mode: 0o600 });
                }
                const review = (await desktop({ op: "logout-review", idp: idpUrl })).at(-1);
                await assert.rejects(desktop({ op: "logout", idp: idpUrl, stopAgents: true, reviewed: logoutReviewConsent(review) }));
                const intent = join(home, "daemon", spaceSegment(ON), "manager-host.json");
                assert.ok(existsSync(`${intent}.withdrawn`), "interrupted offline sign-out must leave a durable withdrawal before stopping the unit");
                if (retainedLocalLogoutRetry) {
                  const before = deregisterRequests;
                  const retry = spawn(cliNode, [cliEntry, "logout", "--idp", idpUrl, "--local", "--stop-agents", "--json"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
                  let output = "";
                  retry.stdout.on("data", bytes => { output += String(bytes); });
                  retry.stderr.on("data", bytes => { output += String(bytes); });
                  const code = await new Promise<number | null>((resolve, reject) => { retry.once("error", reject); retry.once("close", resolve); });
                  assert.equal(code, 0, output);
                  assert.equal(deregisterRequests, before, "an explicit local retry must not deregister the retained Manager remotely");
                  check("RH offline local retry narrows the pending withdrawal", true);
                  return;
                }
                const pollsBefore = accountPolls;
                if (retainedDesiredLogout) accountDesired = true;
                child = await startDaemon();
                const deadline = Date.now() + (retainedDesiredLogout ? 45_000 : 15_000);
                while (existsSync(`${intent}.withdrawn`) && Date.now() < deadline) await sleep(100);
                if (retainedDesiredLogout) {
                  while (accountPolls < pollsBefore + 3 && !existsSync(intent) && Date.now() < deadline) await sleep(100);
                  assert.ok(existsSync(intent) || accountPolls >= pollsBefore + 3, "the restarted daemon must reconcile the still-desired account binding across multiple polls");
                  const custody = JSON.parse(readFileSync(join(daemonDir, "account-spaces.json"), "utf8")).spaces[ON];
                  assert.equal(custody.removedAt, accountBindingRevision, "the completed withdrawal must fence rehosting at the current desired binding revision");
                }
                assert.equal(existsSync(intent), false, "startup must finish the withdrawal without relaunching the Manager");
                check("RH interrupted offline sign-out leaves no Manager to relaunch", true);
                return;
              }
              const review = (await desktop({ op: "logout-review", idp: idpUrl })).at(-1);
              const stopped = (await desktop({ op: "logout", idp: idpUrl, stopAgents: true, reviewed: logoutReviewConsent(review) })).at(-1);
              assert.equal(stopped?.ok, true, JSON.stringify(stopped));
              assert.ok(processBirth(manager.pid) !== managerBirth || /\) [ZX] /.test(readFileSync(`/proc/${manager.pid}/stat`, "utf8")));
              check("RH offline sign-out requires consent and retires only the selected account's retained Manager", true);
              return;
            }
            if (retainedOfflineStop) {
              recordingRestart = false;
              await killAndAwaitExit(child, "SIGKILL");
              const terminal = await cli("stop");
              assert.notEqual(terminal.code, 0, "offline terminal Stop requires consent");
              assert.match(`${terminal.err}\n${JSON.stringify(terminal.doc.error)}`, new RegExp(name), "offline terminal Stop must name the live seat");
              const reply = (await desktop({ op: "stop" })).at(-1);
              assert.equal(resultOf(reply!).state, "needs-confirm", `Stop must name the live agents even while the daemon is down: ${JSON.stringify(reply)}`);
              assert.ok(resultOf(reply!).agents.some((label: string) => label.startsWith(name)));
              const stopped = (await desktop({ op: "stop", confirm: true, agents: resultOf(reply!).lines.map((line: { id: string }) => line.id) })).at(-1);
              assert.equal(resultOf(stopped!).state, "stopped", JSON.stringify(stopped));
              assert.ok(processBirth(manager.pid) !== managerBirth || /\) [ZX] /.test(readFileSync(`/proc/${manager.pid}/stat`, "utf8")));
              check("RH offline Stop lists and retires the independent Manager and seat", true);
              return;
            }

            // Only install B. The recorded supervisor relaunches the daemon if its watcher exits.
            if (retainedRequests) {
              const token = updateRequestGate();
              const check = updateRequestGate();
              releaseRequests = () => { token.release(); check.release(); };
              deviceTokenGate = token.wait;
              authorityGates.set(DENY, check.wait);
              heldRequests = await holdUpdateRequests(paths, idpUrl, DENY);
              await heldRequests.prompt();
              await Promise.race([Promise.all([token.entered, check.entered]), sleep(5000).then(() => { throw new Error("fixture did not hold both local operations"); })]);
            }
            if (retainedNativeIdentity) writeFileSync(join(root, "unit-identity-withheld"), "unknown");
             if (retainedForeignUpdater) {
               assert.ok(realManagerUnits && retainedAutoUpdate && workerBefore);
               const scope = `cotal-smoke-outside-worker-${process.pid}.scope`;
               const { stdout, stderr } = await promisify(execFile)("/usr/bin/systemd-run", ["--user", "--scope", "--quiet", `--unit=${scope}`,
                 "/usr/bin/env", `XDG_RUNTIME_DIR=${env.XDG_RUNTIME_DIR}`, "COTAL_AUTO_UPDATE=1", cliNode, cliEntry, "update", "--self"],
               { cwd: root, env: { ...env, XDG_RUNTIME_DIR: realUserRuntime, DBUS_SESSION_BUS_ADDRESS: realUserBus }, timeout: 240_000 }).then(
                 result => assert.fail(`an updater outside the worker was accepted: ${result.stdout}`),
                 (error: Error & { code?: number | string; stdout: string; stderr: string }) => {
                   assert.equal(error.code, 1, `${error.stdout}\n${error.stderr}`);
                   return error;
                 });
               const output = `${stdout}\n${stderr}`;
               const refusal = output.split("\n").find(line => line.includes("updater pair is neither in its owned service nor its authenticated transaction scope"));
               assert.ok(refusal?.includes("reconciliation was not started"), output);
               assert.doesNotMatch(output, /connectors reconciled|connector integrations refreshed/);
               const current = await probeVerifiedClient(paths);
               assert.equal(current.version, before.version);
               assert.equal(current.pid, before.pid);
               assert.deepEqual((await fixtureWorkers()).find(row => row.unit === workerBefore.unit), workerBefore);
               console.log("RH foreign updater refusal", refusal);
               check("RH a same-user updater outside the worker unit cannot reconcile", true);
               return;
             }
             if (retainedAutoUpdate) {
              writeFileSync(join(home, "update-settings.json"), JSON.stringify({ v: 1, auto: true, notify: true }), { mode: 0o600 });
              const deadline = Date.now() + 40_000;
              for (;;) {
                const attempt = JSON.parse(readFileSync(join(home, "update-attempt.json"), "utf8"));
                assert.doesNotMatch(attempt.result, /waiting for idle Managers/, "scheduled updates must not wait for occupied independent Managers");
                if (attempt.result === "updated to 0.151.3" || (attempt.result === "updating to 0.151.3" && !realManagerUnits)) {
                  console.log(`RH automatic scheduler persisted result: ${attempt.result}`);
                  break;
                }
                 if (realManagerUnits && Date.now() >= deadline + 240_000) {
                   const updateLog = join(home, "update-attempt.log");
                   if (existsSync(updateLog)) console.log("RH automatic updater log", readFileSync(updateLog, "utf8"));
                   assert.fail(`automatic update did not advance: ${attempt.result}`);
                 }
                 assert.ok(realManagerUnits || Date.now() < deadline, `automatic update did not advance: ${attempt.result}`);
                await sleep(250);
              }
              if (!realManagerUnits) {
                check("RH automatic scheduler admits a host with a live seat", true);
                return;
              }
              if (retainedSlowUpdate) {
                console.log("RH holding the scheduled update probe past five minutes before checking the retained seat");
                await sleep(310_000);
              }
            } else if (retainedSelfUpdate) {
              const gate = join(root, "updater-before-completion");
              const preload = join(root, "updater-before-completion.cjs");
              if (retainedInterruptedUpdate) writeFileSync(preload, `const fs = require('node:fs');
const write = process.stdout.write;
if (process.argv.includes('--self')) process.stdout.write = function(chunk, ...rest) {
  if (String(chunk).includes('Removing completed update recovery snapshot')) {
    fs.writeFileSync(${JSON.stringify(gate)}, 'ready');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120000);
  }
  return write.call(this, chunk, ...rest);
};`);
              const updater = spawn(cliNode, [cliEntry, "update", "--self", ...(occupiedBridgeRepro || process.argv.includes("--retained-stop-consent") ? ["--stop-agents"] : [])], { cwd: root, env: { ...env, ...(retainedInterruptedUpdate ? { NODE_OPTIONS: `--require=${preload}` } : {}), npm_config_prefix: globalPrefix, ...smokeTelemetryOff }, stdio: ["ignore", "pipe", "pipe"], timeout: 240_000 });
              let output = "";
              updater.stdout.on("data", bytes => { output += String(bytes); });
              updater.stderr.on("data", bytes => { output += String(bytes); });
              if (retainedInterruptedUpdate) {
                try {
                  const deadline = Date.now() + 180_000;
                  while (!existsSync(gate) && updater.exitCode === null && Date.now() < deadline) await sleep(100);
                  assert.ok(existsSync(gate), output);
                  const published = await readyAfter("0.151.3", before.pid);
                  assert.equal(published.version, "0.151.3");
                  assert.equal(readUpdateRecovery()?.phase, "verified-ready");
                  await killAndAwaitExit(updater, "SIGKILL");
                  const restored = await readyAfter("0.151.2", published.pid);
                  assert.equal(restored.version, "0.151.2", "the daemon must finish rollback without waiting on its own reconcile child");
                  assert.equal(processBirth(manager.pid), managerBirth);
                  assert.deepEqual(await seat(), previous);
                  assert.deepEqual(await lease(), leaseBefore);
                  check("RH interrupted update restores A with the same Manager, seat and mesh lease", true);
                } finally { if (updater.exitCode === null && updater.signalCode === null) await killAndAwaitExit(updater, "SIGKILL"); }
                return;
              }
              const code = await new Promise<number | null>((resolve, reject) => { updater.once("error", reject); updater.once("close", resolve); });
               console.log("RH self-update", JSON.stringify({ code, output }));
               assert.doesNotMatch(output, new RegExp(`Managers outside the machine daemon were not all read[^\\n]*Manager pid ${manager.pid}(?:\\D|$)`));
               assert.doesNotMatch(output, new RegExp(`kill -TERM ${manager.pid}(?:\\D|$)`));
               if (retainedIncompatibleWorker) {
                 assert.notEqual(code, 0, "an incompatible worker must fail the update");
                 assert.match(output, /owner supports \[1, 2\]; worker requires one of \[99\]/);
                 const current = await probeVerifiedClient(paths);
                 assert.equal(current.version, before.version);
                 assert.equal(current.pid, before.pid);
                 assert.deepEqual((await fixtureWorkers()).find(row => row.unit === workerBefore?.unit), workerBefore);
                 await watcher?.checkA();
                 await desktopWatch?.check(before.version, 1000);
                 if (machineProbe) { assert.ok((await machineProbe.call()).reply.ok); await machineProbe.pinnedDescribe(); }
                 check("RH incompatible worker protocol fails the update while A keeps serving", true);
                 return;
               }
              assert.equal(code, 0, `occupied cotal update --self must succeed without stopping agents or asking for consent: ${output.trim()}`);
              assert.doesNotMatch(output, /stop (?:these |the )?(?:running )?agents|waiting for (?:1|\d+) seat/i);
              if (!occupiedBridgeRepro) assert.doesNotMatch(output, /activation deferred/i);
             } else if (renewalStage && renewalGate) {
               const installed = dirname(dirname(cliEntry));
               await Promise.race([renewalGate.entered, sleep(55_000).then(() => { throw new Error("fixture did not observe machine credential renewal"); })]);
               renameSync(installed, `${renewalStage}-previous`);
               renameSync(renewalStage, installed);
             } else await npmRun(["install", "-g", "--prefix", globalPrefix, "--ignore-scripts", join(upgradeFixture!, "cotal-ai-0.151.3.tgz")]);
            if (retainedNativeIdentity) {
              try {
                await sleep(12_000);
                const whileUnverified = resultOf(await ask(paths.socket, { op: "status" }));
                assert.equal(whileUnverified.pid, before.pid, "the daemon must keep serving until systemd confirms its Manager identity");
              } finally { rmSync(join(root, "unit-identity-withheld")); }
            }
              const rolling = realManagerUnits;
             const after = await readyAfter("0.151.3", before.pid, rolling);
            releaseRequests?.();
            const frames = await desktop();
            const bridge = frames.at(-1);
            if (occupiedBridgeRepro) {
              assert.equal(after.version, "0.151.2", "the compatibility cell must still be talking to A");
              assert.equal(bridge?.ok, true, `B desktop must forward A's supported service-status while its seat is live: ${JSON.stringify(bridge?.error)}`);
              assert.equal(resultOf(bridge!).manager?.pid, manager.pid);
              const status = resultOf((await desktop({ op: "status" })).at(-1)!);
              assert.equal(status.compatibleServiceVersion, true);
              assert.equal(status.serviceActivationPending, true);
              assert.match(status.generation.waiting, /will switch to the new version after the running agents finish/);
              assert.deepEqual(await seat(), previous);
              check("RH B desktop keeps A's occupied service controls available", true);
              return;
            }
            assert.equal(after.version, "0.151.3", `installed service must activate B while its seat is live; generation=${JSON.stringify(after.generation)}; desktop=${JSON.stringify(bridge?.error)}`);
             if (rolling) {
               assert.equal(after.pid, before.pid, "the connection owner must keep its PID");
               const workerAfter = (await fixtureWorkers()).find(row => row.unit !== workerBefore!.unit);
               assert.ok(workerAfter && workerAfter.pid !== workerBefore!.pid, "B must be a new systemd worker process");
                console.log("RH worker activation", JSON.stringify({ before: { ...workerBefore, version: before.version }, after: { ...workerAfter, version: after.version }, owner: after.pid, observedAt: Date.now() }));
             }
             else assert.notEqual(after.pid, before.pid, "the service must have switched daemon processes");
            assert.equal(bridge?.ok, true, JSON.stringify(frames));
             if (watcher) {
               const streams = await Promise.allSettled([watcher.checkB(), desktopWatch!.check("0.151.3", 1000), ...(heldRequests ? [heldRequests.results()] : [])]);
                console.log("RH stream observations", JSON.stringify(streams.map(result => result.status === "fulfilled" ? "open" : (result.reason as Error).message)));
                let reports: Awaited<(typeof observations)[number]>[] = [];
                try {
                  await Promise.race([bindingSwitch.entered, sleep(3000).then(() => { throw new Error("broker bindings were not sampled on both sides of the worker switch"); })]);
                  await finishRenewal?.();
                  if (retainedRenewal) { assert.ok((await machineProbe!.call()).reply.ok); await machineProbe!.pinnedDescribe(); }
                } finally {
                  endObservation.abort();
                  reports = await Promise.all(observations);
                  console.log("RH connection observations", JSON.stringify({ machineCalls: reports[0], newClients: reports[1], machineBindings: reports[2], describeCalls: reports[3] }));
                }
              for (const stream of streams) if (stream.status === "rejected") throw stream.reason;
               if (retainedRenewal) console.log("RH natural renewal call failures", JSON.stringify(renewalCallFailures));
               for (const { successes, failures } of reports) {
                 assert.ok(successes > 1, "probe must answer repeatedly during activation");
                 assert.deepEqual(failures, []);
              }
              await machineProbe!.describe();
              assert.equal(await instanceStatus(ON), "ready");
              assert.equal((await cli("service-status", "--space", ON)).doc.result?.state, "connected");
            }
            assert.ok(!frames.some(frame => frame.event === "login-prompt" || resultOf(frame).state === "needs-confirm"));
            const retained = after.managers?.find((row: any) => row.space === ON);
            assert.equal(retained?.pid, manager.pid, "the Manager PID must survive the daemon switch");
            assert.equal(retained?.instanceId, manager.instanceId);
            assert.equal(retained?.retained, true, "daemon B must report the original Manager as retained");
            assert.equal(retained?.managerVersion, "0.151.2");
            assert.equal(processBirth(manager.pid), managerBirth);
            const managerStatus = await call("managerStatus");
            assert.equal(managerStatus.ok, true, managerStatus.error);
            assert.equal((managerStatus.data as { version: string }).version, "0.151.2");
            assert.deepEqual(await seat(), previous);
            assert.equal(processBirth(previous.pid), birth);
            assert.equal(await retainedSeatReply(caller, previous.id, "retain-hosted:after"), `${previous.pid}:retain-hosted:after`);
            assert.deepEqual(await lease(), leaseBefore);
            // The slow run outlives the seat's 300 s credential, and each renewal reconnects its transport.
            const seatEvents = () => readFileSync(join(root, "seat-processes.log"), "utf8").trimEnd().split("\n")
              .filter(line => !retainedSlowUpdate || line !== `disconnect ${previous.pid}`);
            assert.deepEqual(seatEvents(), [`start ${previous.pid}`], "the seat must neither relaunch nor disconnect");
            check(retainedAutoUpdate
              ? "RH scheduled update activates B with the same Manager, seat and mesh lease"
              : "RH installed daemon activates B with the same answering Manager and seat", true);
            if (retainedWithdrawal) {
              const intent = join(home, "daemon", spaceSegment(ON), "manager-host.json");
              const invocation = recordedManagerInvocation(home, ON, paths);
              assert.ok(invocation);
              writeManagerWithdrawal(home, ON, invocation, true);
              const remoteBefore = deregisterRequests;
              rmSync(intent);
              await killAndAwaitExit(child, "SIGKILL");
              const deadline = Date.now() + 30_000;
              while ((existsSync(intent) || existsSync(managerCleanupFile(home, ON))) && Date.now() < deadline) await sleep(250);
              assert.equal(existsSync(`${intent}.withdrawn`), true, "completed local withdrawal must keep fencing automatic rehosting");
              assert.equal(existsSync(intent), false, "withdrawal must not recreate hosting intent");
              assert.equal(deregisterRequests, remoteBefore, "a crash must not turn local withdrawal into remote deregistration");
              check("RH startup completes a durable Manager withdrawal", true);
              return;
            }
            if (retainedAdoptionRetry) process.kill(manager.pid, "SIGSTOP");
            if (realManagerUnits) process.kill(after.pid, "SIGKILL");
            else { assert.equal(child.pid, after.pid); await killAndAwaitExit(child, "SIGKILL"); }
            if (retainedAdoptionRetry) {
              try {
                const deadline = Date.now() + 5000;
                let startup: Frame | undefined;
                while (!startup && Date.now() < deadline) {
                  startup = await ask(paths.socket, { op: "status" }, 500).catch(() => undefined);
                  if (!startup) await sleep(50);
                }
                if (startup?.ok) assert.ok(resultOf(startup).agents?.some((row: Frame) => row.space === ON), "a replacement must not report an empty inventory while adoption is unresolved");
                await sleep(16_000);
              }
              finally { process.kill(manager.pid, "SIGCONT"); }
            }
            if (retainedAdoptionRetry) {
              const reconnection = await ask(paths.socket, { op: "manager-start", space: ON }, 20_000);
              assert.equal(reconnection.ok, true, `a transient hosted adoption failure must not block a later Manager request: ${JSON.stringify(reconnection.error)}`);
            }
            const recovered = await readyAfter("0.151.3", after.pid);
            assert.equal(recovered.version, "0.151.3");
            assert.notEqual(recovered.pid, after.pid);
            const adopted = recovered.managers?.find((row: any) => row.space === ON);
            assert.equal(adopted?.pid, manager.pid);
            assert.equal(adopted?.instanceId, manager.instanceId);
            assert.equal(processBirth(manager.pid), managerBirth);
            assert.deepEqual(await seat(), previous);
            assert.deepEqual(await lease(), leaseBefore);
            assert.equal(await retainedSeatReply(caller, previous.id, "retain-hosted:after-crash"), `${previous.pid}:retain-hosted:after-crash`);
            assert.deepEqual(seatEvents(), [`start ${previous.pid}`], "the seat must neither relaunch nor disconnect after the crash");
            check("RH daemon crash reattaches to the same Manager, lease and seat", true);
            const other = ctx[1]!;
            grantActor(other.stateDir, { owner: deriveOwnerForIdpSubject((await loadOwnerSecret(other.store, OFF))!, idpOrigin, "machine-owner"), actor: "cli", scope: ["supervise", "spawn"], allowSubscribe: [], allowPublish: [] });
            recordMesh({ ...findMesh(OFF)!, tlsRequired: false, policyCheckedAt: new Date(Date.now() + 3600_000).toISOString() });
            const second = await ask(paths.socket, { op: "manager-start", space: OFF }, 100_000);
            assert.equal(second.ok, true, JSON.stringify(second.error));
            const fresh = resultOf(second);
            assert.equal(fresh?.state, "answering");
            assert.equal(fresh?.managerVersion, "0.151.3");
            assert.notEqual(fresh?.pid, manager.pid);
            check("RH a Manager first started after activation runs B", true);
            if (retainedIdleMove) try {
              // A look that meets the agent while it starts is repeated after five minutes.
              const moveBoundMs = idleMoveAgents ? 480_000 : 300_000;
              if (idleMoveAccountPoll) {
                // A computer signed in to an account: the daemon asks the account service for its spaces every 5 s and, for every space it hosts, probes the
                // Manager with a pinned status request that reads the login shell's PATH. Every other cell runs per-space, where there is no such poll.
                // The Manager's PATH read runs "<login shell> -l -i -c" with HOME from the fixture, so a profile that sleeps a second makes each read take one.
                // A machine service of the space is approved and connected first, as on a computer that an earlier version set up.
                const { decided } = await approve(host, ON, fixture.owner);
                assert.equal(decided.state, "approved");
                const connected = await cli("service-connect", "--space", ON);
                assert.equal(connected.doc.result?.state, "connected", JSON.stringify(connected.doc));
                writeFileSync(join(home, ".bash_profile"), "sleep 1\n", { mode: 0o600 });
                const owner = createHash("sha256").update(`${idpOrigin}\0machine-owner`).digest("hex");
                writeFileSync(join(daemonDir, "account-spaces.json"), JSON.stringify({ v: 1, spaces: { [ON]: { owner, id: ON, revision: accountBindingRevision } } }), { mode: 0o600 });
                accountDesired = true; accountBindingRevision = ++accountRevision; retainedDesiredSpace = ON;
                const pollsBefore = accountPolls;
                const daemonPid = resultOf(await ask(paths.socket, { op: "status" })).pid as number;
                process.kill(daemonPid, "SIGKILL");
                const until = Date.now() + 90_000;
                let ready = false;
                while (Date.now() < until && !ready) {
                  const frame = await ask(paths.socket, { op: "status" }, 2000).catch(() => undefined);
                  const row = frame?.ok ? resultOf(frame).managers?.find((item: any) => item.space === ON) : undefined;
                  ready = !!row && row.state === "answering" && row.pid === manager.pid && resultOf(frame!).pid !== daemonPid && accountPolls >= pollsBefore + 3;
                  if (!ready) await sleep(500);
                }
                assert.ok(ready, "the restarted daemon must adopt the same Manager and poll the account service three times");
                const readStart = Date.now();
                assert.equal((await ask(paths.socket, { op: "status" }, 10_000)).ok, true);
                const readMs = Date.now() - readStart;
                assert.ok(readMs >= 1000, `the login shell's one second sleep did not reach the Manager's PATH read: a daemon status read took ${readMs} ms`);
                console.log("RH account poll: a daemon status read takes", readMs, "ms");
                assert.equal((await cli("service-status", "--space", ON)).doc.result?.state, "connected", "the machine service is still connected after the daemon restarted");
                check("RH the daemon is signed in to an account and polls it, with a login shell that takes a second", true);
              }
              const managerRow = async () => {
                const reply = await ask(paths.socket, { op: "status" }, 2000).catch(() => undefined);
                return reply?.ok ? resultOf(reply).managers?.find((row: any) => row.space === ON) : undefined;
              };
              const kept = await managerRow();
              assert.ok(kept && kept.pid === manager.pid && kept.managerVersion === "0.151.2", JSON.stringify(kept));
              for (const until = Date.now() + 20_000; Date.now() < until; await sleep(1000)) {
                const row = await managerRow();
                assert.equal(row?.pid, manager.pid, "a Manager that hosts an agent must not be replaced");
                assert.equal(row?.managerVersion, "0.151.2");
              }
              assert.equal(processBirth(previous.pid), birth, "the agent must still run");
              check("RH an occupied kept Manager is not moved", true);
              if (idleMoveFails || idleMoveFailsOnce) writeFileSync(join(root, "manager-launch-failures"), idleMoveFails ? "100000" : "1");
              const sleeperRecord = join(daemonManagerRoot(ON, home), ".cotal", "seat-records", ON, "sleeper.json");
              if (idleMoveSleeper) {
                mkdirSync(dirname(sleeperRecord), { recursive: true, mode: 0o700 });
                writeFileSync(sleeperRecord, JSON.stringify({ version: "cotal-seat-record/v2", state: "asleep", instanceId: manager.instanceId, crashes: [] }), { mode: 0o600 });
              }
              let endedAt = Date.now();
              const ended = await call("stop", { name });
              assert.equal(ended.ok, true, ended.error);
              const restSeat = async () => ((await call("ps")).data as { name: string; status: string; pid?: number; lifecycleUid: string }[] | undefined)?.find(row => row.name === "rest_seat");
              let resting: Awaited<ReturnType<typeof restSeat>>;
              if (idleMoveAgents) {
                const started = await call("start", { name: "rest_seat", agent: "daemon-smoke", events: false, persona: { prompt: "Owned rest probe, no model.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } });
                assert.equal(started.ok, true, started.error);
                endedAt = Date.now();
                resting = await restSeat();
                assert.ok(resting?.lifecycleUid);
              }
              try {
                if (idleMoveSleeper) {
                  for (const until = Date.now() + 100_000; Date.now() < until; await sleep(1000)) {
                    const row = await managerRow();
                    assert.equal(row?.pid, manager.pid, "a Manager with an asleep seat record must not be replaced");
                    assert.equal(row?.managerVersion, "0.151.2");
                  }
                  rmSync(sleeperRecord, { force: true });
                  endedAt = Date.now();
                }
              } finally { if (idleMoveSleeper) rmSync(sleeperRecord, { force: true }); }
              if (idleMoveSetup) {
                // The request setup sends. Its status probe counts as one operation in flight, so a steady stream would keep the quiet minute from
                // completing: ask once a second near the end of the quiet minute, and every 100 ms once the service row leaves answering.
                const replies: { at: number; ms: number; state?: string; version?: string; next?: string; ok: boolean }[] = [];
                const advice = /correct its connection or restart the daemon/;
                let finalReply: Record<string, any> | undefined;
                for (let idleSince = Date.now(); Date.now() < endedAt + moveBoundMs; ) {
                  const row = await managerRow();
                  const moving = Date.now() > endedAt + 50_000 && (row?.state !== "answering" || row?.managerVersion !== "0.151.2");
                  if (Date.now() > endedAt + 50_000 && (moving || Date.now() - idleSince >= 1000)) {
                    idleSince = Date.now();
                    const begun = Date.now();
                    const reply = await ask(paths.socket, { op: "manager-start", space: ON }, 100_000);
                    const view = resultOf(reply);
                    replies.push({ at: begun - endedAt, ms: Date.now() - begun, ok: reply.ok === true, state: view.state, version: view.managerVersion, next: view.next ?? (reply.error as { message?: string } | undefined)?.message });
                    if (reply.ok && view.state === "answering" && view.managerVersion === "0.151.3") { finalReply = view; break; }
                  }
                  await sleep(moving ? 100 : 250);
                }
                const longest = Math.max(0, ...replies.map(row => row.ms));
                const advised = replies.filter(row => advice.test(String(row.next)));
                console.log("RH idle move setup", JSON.stringify({ seconds: Math.round((Date.now() - endedAt) / 1000), requests: replies.length, longestMs: longest, states: [...new Set(replies.map(row => `${row.state}@${row.version}`))], advised: advised.length, last: replies.at(-1) }));
                assert.deepEqual(advised, [], "no answer to the request setup sends carries the advice to correct its connection or restart the daemon");
                assert.ok(finalReply, `the request setup sends never got the installed version answering: ${JSON.stringify(replies.slice(-3))}`);
                assert.equal(finalReply.instanceId, manager.instanceId, "the moved Manager keeps its instance id");
                assert.equal(finalReply.restarts, kept.restarts + 1, "one launch: the move counted exactly one restart");
                check("RH the request setup sends, repeated through a move, never gets the restart advice and ends on the installed version", true);
                return;
              }
              if (idleMoveSlowStart) {
                const steady = async () => {
                  const row = await managerRow();
                  if (row) {
                    assert.equal(row.pid, manager.pid, "a Manager with a start in flight must not be replaced");
                    assert.equal(row.managerVersion, "0.151.2");
                    assert.equal(row.restarts, kept.restarts, "no move may be counted");
                  }
                };
                while (Date.now() < endedAt + 50_000) { await steady(); await sleep(1000); }
                let answered = false;
                const slow = call("start", { name: "slow_seat", agent: "daemon-smoke", events: false, persona: { prompt: "Owned slow start probe, no model.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } });
                void slow.then(() => { answered = true; }, () => { answered = true; });
                while (!answered) { await steady(); await sleep(500); }
                const reply = await slow;
                assert.equal(reply.ok, true, reply.error);
                const answeredAt = Date.now();
                console.log("RH slow start", JSON.stringify({ sinceEndSeconds: Math.round((answeredAt - endedAt) / 1000) }));
                while (Date.now() < answeredAt + 30_000) { await steady(); await sleep(1000); }
                assert.equal(readFileSync(join(root, "seat-processes.log.move"), "utf8").trimEnd().split("\n").length, 1, "a start accepted before the quiet minute ended must run once");
                assert.deepEqual(((await call("ps")).data as { name: string }[]).map(row => row.name), ["slow_seat"]);
                await call("stop", { name: "slow_seat" });
                check("RH a start still provisioning when the quiet minute ends keeps the Manager and is answered once", true);
                return;
              }
              // Each probe the daemon's own refresh makes of the Manager sets the row's observedAt; the mover's read does not. Distinct values are polls.
              const observed = new Map<string, number>();
              const states: string[] = [];
              const transitions: string[] = [];
              const refusals: string[] = [];
              const refusedAt: number[] = [];
              let duringMove: Promise<unknown> | undefined;
              // The auth service sheds a principal that has had 30 pinned selection refusals in a rolling minute: it answers "wait a minute and retry" to
              // every pinned exchange of that principal, including the daemon's own read of the Manager it just started, until the oldest refusals are a
              // minute old. A start refused at the exchange spends one of the 30, and so does each failed pinned read the daemon makes. Stay far under it:
              // 200 ms apart for the first 10 refusals, 3 s for the next 5, then 10 s. No rolling minute holds more than 19 of this cell's refusals, and the
              // first 10 cover the first two seconds of the gap, where the typed fence refusal and the first exchange refusals fall.
              const pace = () => refusedAt.length < 10 ? 200 : refusedAt.length < 15 ? 3000 : 10_000;
              if (idleMoveStart) {
                duringMove = (async () => {
                  // The window between the old Manager leaving and the new one registering is about three seconds. Watch the old process itself, which a
                  // read costs nothing, and the service row off the same loop, and start as soon as either shows the move.
                  let rowChanged = false;
                  void (async () => {
                    while (!rowChanged && Date.now() < endedAt + moveBoundMs) {
                      const row = await managerRow();
                      if (row && row.state !== "answering") rowChanged = true;
                      else await sleep(1000);
                    }
                  })();
                  const gone = () => processBirth(manager.pid) !== managerBirth || /\) [ZX] /.test(readFileSync(`/proc/${manager.pid}/stat`, "utf8"));
                  while (!rowChanged && Date.now() < endedAt + moveBoundMs) {
                    let exited = false;
                    try { exited = gone(); } catch { exited = true; }
                    if (exited) break;
                    await sleep(20);
                  }
                  while (Date.now() < endedAt + moveBoundMs) {
                    let reply: Awaited<ReturnType<typeof call>>;
                    try {
                      reply = await call("start", { name: "move_seat", agent: "daemon-smoke", events: false, persona: { prompt: "Owned idle move probe, no model.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } });
                    } catch (error) {
                      // Between the old Manager's deregistration and the new one's registration a pinned caller is turned away before anything is sent to a Manager:
                      // at the credential exchange with the auth service, or at the connection the broker refuses.
                      const text = error instanceof Error ? error.message : String(error);
                      if (!refusedBeforeSend(text)) throw error;
                      refusals.push(text.slice(0, 500));
                      refusedAt.push(Date.now());
                      await sleep(pace());
                      continue;
                    }
                    if (reply.ok) return reply;
                    refusals.push(JSON.stringify({ ...reply, data: undefined }).slice(0, 500));
                    refusedAt.push(Date.now());
                    assert.notEqual((reply as { nativeOutcome?: string }).nativeOutcome, "executed", "a refused start must not have run");
                    await sleep(pace());
                  }
                  throw new Error("the start sent during the move was never answered");
                })();
                void duringMove.catch(() => {});
              }
              let moved: any;
              let last: any;
              while (Date.now() < endedAt + moveBoundMs) {
                last = await managerRow();
                if (typeof last?.observedAt === "string" && !observed.has(last.observedAt)) observed.set(last.observedAt, Date.now() - endedAt);
                if (last && states.at(-1) !== last.state) { states.push(last.state); transitions.push(`${Math.round((Date.now() - endedAt) / 100) / 10}s ${last.state}`); }
                if (last?.managerVersion === "0.151.3" && last.state === "answering") { moved = last; break; }
                if (idleMoveFails && last?.state === "refused" && !last.pid) break;
                await sleep(100);
              }
              const pollsFirstMinute = [...observed.values()].filter(at => at <= 60_000).length;
              if (idleMoveAccountPoll) console.log("RH account polls", JSON.stringify({ firstMinute: pollsFirstMinute, wholeWait: observed.size, at: [...observed.values()].map(at => Math.round(at / 100) / 10) }));
              console.log("RH idle move", JSON.stringify({ seconds: Math.round((Date.now() - endedAt) / 1000), states, transitions, firstRefusedAtS: refusedAt.length ? Math.round((refusedAt[0]! - endedAt) / 100) / 10 : undefined, refusals: [...new Set(refusals)], refused: refusals.length, refusedForMs: refusedAt.length ? refusedAt.at(-1)! - refusedAt[0]! : 0, last }));
              if (idleMoveAccountPoll) assert.ok(pollsFirstMinute >= 8, `the daemon polled the Manager ${pollsFirstMinute} times in the first minute after its agent ended, fewer than 8: this run does not exercise a computer signed in to an account`);
              if (idleMoveFails) {
                assert.ok(!moved, "a Manager whose new start keeps failing must not report the installed version");
                assert.ok(last?.state === "refused" && !last.pid, `status must say there is no Manager: ${JSON.stringify(last)}`);
                assert.match(String(last.reason), /transient service unit|Access denied/, "status must carry why the new start failed");
                assert.match(String(last.next), /cotal daemon setup/, "status must carry the existing next step");
                assert.notEqual(processBirth(manager.pid), managerBirth, "the old Manager cannot be kept once it has stopped");
                rmSync(join(root, "manager-launch-failures"), { force: true });
                const restarted = await ask(paths.socket, { op: "manager-start", space: ON }, 100_000);
                assert.equal(restarted.ok, true, JSON.stringify(restarted.error));
                assert.equal(resultOf(restarted).managerVersion, "0.151.3");
                check("RH a new start that keeps failing reports why, and the existing next step starts the installed version", true);
              } else {
                assert.ok(moved, `the kept Manager still reported ${last?.managerVersion} ${moveBoundMs / 1000} seconds after its last agent ended`);
                assert.equal(moved.instanceId, manager.instanceId, "the moved Manager keeps its instance id");
                assert.notEqual(moved.pid, manager.pid);
                assert.notEqual(moved.retained, true);
                assert.ok(moved.restarts > kept.restarts, "restarts must say a move happened");
                const allowed = idleMoveFailsOnce ? ["answering", "stopping", "starting", "restarting", "refused"] : ["answering", "stopping", "starting"];
                assert.deepEqual(states.filter(state => !allowed.includes(state)), [], `a move showed ${states.join(" > ")}`);
                assert.equal(states.at(-1), "answering");
                if (idleMoveFailsOnce) assert.ok(states.some(state => state === "refused" || state === "restarting"), `the failed start must be visible before the retry: ${states.join(" > ")}`);
                assert.equal(((await call("managerStatus")).data as { version: string }).version, "0.151.3");
                assert.equal((await lease()).instanceId, leaseBefore!.instanceId, "the moved Manager holds the same mesh lease identity");
                if (idleMoveAgents) {
                  let woken = await restSeat();
                  // The agent writes its line once it is on the mesh, a moment after its process runs.
                  const started = () => readFileSync(join(root, "seat-processes.log.rest"), "utf8").trimEnd().split("\n").map(line => line.split(" "));
                  for (const until = Date.now() + 90_000; (woken?.status !== "running" || started().length < 2) && Date.now() < until; woken = await restSeat()) await sleep(3_000);
                  const starts = started();
                  console.log("RH rest", JSON.stringify({ secondsToAwake: Math.round((Date.now() - endedAt) / 1000), before: resting, after: woken, starts }));
                  assert.equal(woken?.status, "running", "the agent is awake again");
                  assert.equal(woken?.lifecycleUid, resting!.lifecycleUid, "it is the same agent");
                  assert.equal(starts.length, 2, "it started once before the move and once after");
                  assert.equal(starts[0]![1], starts[1]![1], "it woke in its conversation");
                  assert.notEqual(starts[0]![0], starts[1]![0]);
                }
                if (idleMoveStart) {
                  await duringMove;
                  assert.equal(readFileSync(join(root, "seat-processes.log.move"), "utf8").trimEnd().split("\n").length, 1, "a start sent during the move must run once");
                  const rows = (await call("ps")).data as { name: string }[];
                  assert.deepEqual(rows.map(row => row.name), ["move_seat"]);
                  await call("stop", { name: "move_seat" });
                  check("RH a start sent during the move runs once", true);
                } else check(idleMoveAgents ? "RH an agent that runs in the Manager's process sleeps, the Manager moves, and the agent wakes in its conversation" : idleMoveSleeper ? "RH an asleep seat record keeps the Manager for longer than the quiet period, and removing it lets the Manager move" : idleMoveFailsOnce ? "RH a new start that fails once is retried onto the installed version" : "RH a kept Manager moves to the installed version after its last agent ended, with the same instance id", true);
              }
            } catch (error) {
              throw new Error(`RH idle move cell (${process.argv.filter(arg => /^--(retained-idle-move|idle-move-)/.test(arg)).join(" ")}): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
            }
          } finally {
            endObservation.abort();
            watcher?.close();
            desktopWatch?.close();
            heldRequests?.close();
             if (releaseRequests) {
              deviceTokenGate = undefined;
              authorityGates.delete(DENY);
               releaseRequests();
             }
             if (renewalGate) { connectGates.delete(ON); renewalGate.release(); }
             bindingSwitch.release();
            await Promise.all(observations);
            await machineProbe?.stop();
            await call("stop", { name }).catch(() => {});
            await leaseReader?.stop();
            await caller.stop();
          }
          return;
        }
        if (process.argv.includes("--upgrade-repro") || process.argv.includes("--update-repro")) {
          if (process.argv.includes("--prepare-abort-repro")) {
            const prepared = await ask(paths.socket, { op: "managers-prepare-restart" });
            const aborted = await ask(paths.socket, { op: "managers-abort-restart" });
            console.log("PA CONTROL", JSON.stringify({ prepared, aborted }));
            const target = await resolveControlTarget({ space: ON }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw", readOnly: true });
            const started = await askManager({ versionSkew: (text: string) => text, roster: async () => [] }, ON, target.server, "start", { name: "prepare_abort_seat", agent: "daemon-smoke", events: false, persona: { prompt: "Owned prepare abort proof.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } }, target.auth, "owner", 40_000, { instanceId: manager.instanceId });
            check("PA real seat starts after prepare and abort without update", started.ok, started);
            if (!started.ok) console.log("PA MANAGER LOG", readFileSync(join(home, "daemon", spaceSegment(ON), "manager", "manager.log"), "utf8").replace(/http:\/\/127\.0\.0\.1:\d+\/#t=\S+/g, "<private-console>"));
            else await askManager({ versionSkew: (text: string) => text, roster: async () => [] }, ON, target.server, "stop", { name: "prepare_abort_seat" }, target.auth, "owner", 10_000, { instanceId: manager.instanceId });
            return;
          }
          let activeTarget: Awaited<ReturnType<typeof resolveControlTarget>> | undefined;
          const watcherSeatRepro = process.argv.includes("--watcher-seat-repro");
          const watcherCaller = { versionSkew: (text: string) => text, roster: async () => [] };
          const readUpgradeCustody = async () => {
            assert.ok(activeTarget);
            const daemon = resultOf(await ask(paths.socket, { op: "status" }));
            const hosted = daemon.managers?.find((row: { space: string }) => row.space === ON);
            const target = { instanceId: manager.instanceId };
            const health = await askManager(watcherCaller, ON, activeTarget.server, "managerStatus", undefined, activeTarget.auth, "owner", 5000, target);
            const seats = await askManager(watcherCaller, ON, activeTarget.server, "ps", undefined, activeTarget.auth, "owner", 5000, target);
            assert.ok(health.ok && seats.ok && hosted?.pid);
            const { lifecycleUid } = health.data as { lifecycleUid?: string };
            const seat = (seats.data as { name: string; id: string; pid: number; lifecycleUid: string }[]).find(row => row.name === "npm_upgrade_custody");
            assert.ok(lifecycleUid && seat?.id && seat.pid && seat.lifecycleUid);
            const managerBirth = processBirth(hosted.pid), seatBirth = processBirth(seat.pid);
            assert.ok(managerBirth && seatBirth);
            return { manager: { pid: hosted.pid, birth: managerBirth, instanceId: hosted.instanceId, epoch: health.managerEpoch, lifecycleUid },
              seat: { id: seat.id, pid: seat.pid, birth: seatBirth, lifecycleUid: seat.lifecycleUid } };
          };
          let custodyBefore: Awaited<ReturnType<typeof readUpgradeCustody>> | undefined;
          if (process.argv.includes("--upgrade-active-repro")) {
            activeTarget = await resolveControlTarget({ space: ON }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw", readOnly: true });
            const launched = await askManager({ versionSkew: (text: string) => text, roster: async () => [] }, ON, activeTarget.server, "start", { name: "npm_upgrade_custody", agent: "daemon-smoke", events: false, persona: { prompt: "Owned direct upgrade custody smoke.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } }, activeTarget.auth, "owner", 40_000, { instanceId: manager.instanceId });
            check("U1 direct upgrade starts with a real legacy seat", launched.ok, launched.error);
            if (watcherSeatRepro && launched.ok) custodyBefore = await readUpgradeCustody();
          }
          if (process.argv.includes("--notify-check-repro")) {
            writeFileSync(join(home, "update-settings.json"), JSON.stringify({ v: 1, auto: false, notify: true }), { mode: 0o600 });
            writeFileSync(join(home, "update-check.json"), JSON.stringify({ v: 1, attemptedAt: 0 }));
            writeFileSync(join(home, "update-attempt.json"), JSON.stringify({ failures: 0, result: "notify-only due", next: 0 }));
            await sleep(35_000);
            const checked = await cli("status");
            check("NC notify-only daemon refreshes configured registry latest", checked.doc.result?.update?.latest === "0.151.3" && !!checked.doc.result.update.lastCheck && checked.doc.result.update.automatic === false && checked.doc.result.update.failures === 0, checked);
            return;
          }
          if (process.argv.includes("--desktop-update-repro")) {
            writeFileSync(join(home, "update-settings.json"), JSON.stringify({ v: 1, auto: true, notify: true }), { mode: 0o600 });
            writeFileSync(join(home, "update-attempt.json"), JSON.stringify({ version: "0.151.3", failures: 0, result: "fixture due", next: 0 }));
            await sleep(35_000);
            const status = await cli("status");
            check("DU desktop runtime reports newer release without automatic attempt", status.doc.result?.update?.channel === "desktop" && status.doc.result.update.latest === "0.151.3" && status.doc.result.update.automatic === false && status.doc.result.update.failures === 0 && status.doc.result.update.lastResult === "Cotal Desktop updates this service", status);
            check("DU desktop runtime never truncates updater log", readFileSync(join(home, "update-attempt.log"), "utf8") === "desktop fixture retained log\n");
            const preference = spawn(process.execPath, [cliEntry, "update", "--auto", "on"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
            let preferenceOutput = "";
            preference.stdout.on("data", chunk => preferenceOutput += chunk);
            preference.stderr.on("data", chunk => preferenceOutput += chunk);
            const preferenceCode = await new Promise(resolve => preference.once("exit", resolve));
            check("DU desktop auto on points to the app's Settings and exits successfully", preferenceCode === 0 && preferenceOutput.includes("in the app's Settings"), preferenceOutput);
            const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
            const terminal = spawn("script", ["-qec", `${quote(process.execPath)} ${quote(cliEntry)} --version`, "/dev/null"], { cwd: root, env: { ...env, CI: "", CONTINUOUS_INTEGRATION: "", BUILD_NUMBER: "", COTAL_NO_UPDATE_CHECK: "" }, stdio: ["ignore", "pipe", "pipe"] });
            let terminalOutput = "";
            terminal.stdout.on("data", chunk => terminalOutput += chunk);
            terminal.stderr.on("data", chunk => terminalOutput += chunk);
            const terminalCode = await new Promise(resolve => terminal.once("exit", resolve));
            check("DU real terminal notice names the update command", terminalCode === 0 && terminalOutput.includes("update available") && terminalOutput.includes("Run `cotal update --self`."), terminalOutput);
            return;
          }
          if (process.argv.includes("--auto-update-repro")) {
            check("AU off preserves installed generation", JSON.parse(readFileSync(join(globalPrefix, "lib/node_modules/cotal-ai/package.json"), "utf8")).version === "0.151.2");
            writeFileSync(join(home, "update-settings.json"), JSON.stringify({ v: 1, auto: true, notify: true }), { mode: 0o600 });
            await sleep(35_000);
            const waiting = await cli("status", "--space", ON);
            check("AU automatic update waits for a running seat", waiting.doc.result?.version === "0.151.2" && waiting.doc.result?.update?.lastResult?.includes("waiting for idle"), waiting);
            if (!activeTarget) throw new Error("automatic acceptance requires active seat");
            await askManager({ versionSkew: (text: string) => text, roster: async () => [] }, ON, activeTarget.server, "stop", { name: "npm_upgrade_custody" }, activeTarget.auth, "owner", 10_000, { instanceId: manager.instanceId });
            activeTarget = undefined;
            if (process.argv.includes("--auto-admission-race-repro")) {
              const deadline = Date.now() + 90_000;
              while (!existsSync(join(root, "updater-entered"))) { if (Date.now() > deadline) throw new Error("automatic updater never reached process gate"); await sleep(20); }
              const target = await resolveControlTarget({ space: ON }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw", readOnly: true });
              const started = await askManager({ versionSkew: (text: string) => text, roster: async () => [] }, ON, target.server, "start", { name: "admission_race", agent: "daemon-smoke", events: false, persona: { prompt: "Owned pre-fence admission race.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } }, target.auth, "owner", 40_000, { instanceId: manager.instanceId });
              check("PR real seat enters after daemon idle check before updater fence", started.ok, started);
              writeFileSync(join(root, "updater-release"), "ready");
              let status: Record<string, any> = {};
              for (let i = 0; i < 20; i++) { await sleep(4000); status = (await cli("status", "--space", ON)).doc.result; if (readFileSync(join(home, "update-attempt.log"), "utf8").includes("update admission refused") && status?.update?.lastResult?.includes("waiting for agents to stop")) break; }
              console.log("PR STATUS", JSON.stringify(status));
              check("PR updater refuses active seats without replacement or journal", readFileSync(join(home, "update-attempt.log"), "utf8").includes("SEATS_ACTIVE") && status?.update?.failures === 0 && Date.parse(status.update.nextAttempt) - Date.now() > 40_000 && Date.parse(status.update.nextAttempt) - Date.now() <= 60_000 && JSON.parse(readFileSync(join(globalPrefix, "lib/node_modules/cotal-ai/package.json"), "utf8")).version === "0.151.2" && !existsSync(join(home, "update-recovery.json")), status);
              const stopped = await askManager({ versionSkew: (text: string) => text, roster: async () => [] }, ON, target.server, "stop", { name: "admission_race" }, target.auth, "owner", 10_000, { instanceId: manager.instanceId });
              check("PR owned seat survives updater refusal and can be stopped", stopped.ok, stopped);
              return;
            }
            if (process.argv.includes("--auto-seat-race-repro")) {
              const deadline = Date.now() + 90_000;
              for (;;) {
                try { if (JSON.parse(readFileSync(join(home, "update-recovery.json"), "utf8"))?.preparedRestart) break; } catch { /* Parent has not fenced yet. */ }
                if (Date.now() > deadline) throw new Error("automatic parent never recorded prepared restart");
                await sleep(5);
              }
              const abortRace = await ask(paths.socket, { op: "managers-abort-restart" });
              console.log("AR ABORT", JSON.stringify(abortRace));
              check("AR authenticated operator abort releases fence", abortRace.ok === true, abortRace);
              writeFileSync(join(root, "race-seat-ready"), "ready\n");
              {
                const until = Date.now() + 90_000;
                for (;;) {
                  const log = existsSync(join(home, "update-attempt.log")) ? readFileSync(join(home, "update-attempt.log"), "utf8") : "";
                  if (log.includes("prepared update admission is no longer fenced and empty")) break;
                  if (Date.now() > until) throw new Error("bound child never refused changed admission");
                  await sleep(20);
                }
                check("AR bound child refuses changed real custody", true);
              }
              if (process.argv.includes("--rollback-busy-repro")) {
                const until = Date.now() + 60_000;
                while (!existsSync(join(root, "updater-entered"))) { if (Date.now() > until) throw new Error("rollback never reached prepare gate"); await sleep(20); }
                if (process.argv.includes("--silent-host-repro")) {
                  process.kill(child.pid!, "SIGSTOP");
                  writeFileSync(join(root, "updater-release"), "ready");
                  try {
                    let paused: any;
                    for (let i = 0; i < 180; i++) { paused = JSON.parse(readFileSync(join(home, "update-recovery.json"), "utf8")); if (paused?.phase === "paused") break; await sleep(1000); }
                    check("SH live silent lifetime refuses rollback reconciliation", paused?.phase === "paused" && paused.reason.includes("daemon") && existsSync(paused.snapshot), paused);
                  } finally { process.kill(child.pid!, "SIGCONT"); }
                  return;
                }
                recordingRestart = false;
                await killAndAwaitExit(child, "SIGTERM");
                check("RB owned daemon stopped after old closure restoration", !existsSync(paths.socket));
                if (process.argv.includes("--power-loss-repro")) {
                  const journal = JSON.parse(readFileSync(join(home, "update-recovery.json"), "utf8"));
                  process.kill(journal.owner.pid, "SIGKILL");
                  writeFileSync(join(root, "updater-release"), "ready");
                  await sleep(1000);
                  if (process.argv.includes("--power-start-repro")) {
                    child = await startDaemon();
                    const recovered = await cli("status");
                    check("PL daemon start recovers killed owner without live host", recovered.doc.result?.version === "0.151.2" && JSON.parse(readFileSync(join(home, "update-recovery.json"), "utf8")) === null && !existsSync(journal.snapshot), recovered);
                    return;
                  }
                  const recovery = spawn(process.execPath, [cliEntry, "update", "--self"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
                  let output = ""; recovery.stdout.on("data", b => output += b); recovery.stderr.on("data", b => output += b);
                  const code = await new Promise(resolve => recovery.once("close", resolve));
                  console.log("PL RECOVERY", code, output);
                  check("PL update self recovers killed owner without daemon", code === 0 && JSON.parse(readFileSync(join(home, "update-recovery.json"), "utf8")) === null && !existsSync(journal.snapshot), output);
                  child = await startDaemon();
                  check("PL recovered daemon serves", (await cli("status")).doc.result?.version === "0.151.2");
                  return;
                }
                writeFileSync(join(root, "updater-release"), "ready");
                let paused: any;
                for (let i = 0; i < 30; i++) { paused = JSON.parse(readFileSync(join(home, "update-recovery.json"), "utf8")); if (paused?.phase === "paused") break; await sleep(1000); }
                console.log("RB PAUSED", JSON.stringify(paused));
                check("RB unreachable daemon leaves restored closure paused", paused?.phase === "paused" && /daemon|connect|ENOENT|socket/i.test(paused.reason) && JSON.parse(readFileSync(join(globalPrefix, "lib/node_modules/cotal-ai/package.json"), "utf8")).version === "0.151.2", paused);
                child = await startDaemon();
                let recovered: any;
                for (let i = 0; i < 60; i++) { recovered = await cli("status"); if (recovered.doc.result?.managers?.[0]?.state === "answering") break; await sleep(1000); }
                check("RB next daemon start completes recovery and clears snapshot", recovered?.doc.result?.managers?.[0]?.state === "answering" && JSON.parse(readFileSync(join(home, "update-recovery.json"), "utf8")) === null && !existsSync(paused.snapshot), recovered);
                return;
              }
              console.log("AR RECOVERY", readFileSync(join(home, "update-recovery.json"), "utf8"), "INSTALLED", readFileSync(join(globalPrefix, "lib/node_modules/cotal-ai/package.json"), "utf8"), "UPDATER", readFileSync(join(home, "update-attempt.log"), "utf8"));
              let restored;
              for (let i = 0; i < 20; i++) {
                restored = await cli("status");
                if (restored.doc.result?.version === "0.151.2" && restored.doc.result.update?.failures === 1 && restored.doc.result.managers?.[0]?.state === "answering" && JSON.parse(readFileSync(join(home, "update-recovery.json"), "utf8")) === null) break;
                await sleep(4000);
              }
              check("AR refused changed custody restores previous answering generation", restored?.doc.result?.version === "0.151.2" && restored.doc.result.managers?.[0]?.state === "answering" && JSON.parse(readFileSync(join(home, "update-recovery.json"), "utf8")) === null, restored);
              return;
            }
            if (process.argv.includes("--auto-failure-repro")) {
              let failedStatus;
              for (let i = 0; i < 100; i++) {
                failedStatus = await cli("status", "--space", ON);
                if (failedStatus.doc.result?.update?.lastResult?.startsWith("update failed")) break;
                await sleep(1000);
              }
              check("AF failed preflight keeps old daemon and records backoff", failedStatus?.doc.result?.version === "0.151.2" && failedStatus.doc.result.update.failures === 1 && Date.parse(failedStatus.doc.result.update.nextAttempt) > Date.now() + 3500_000, failedStatus);
              const attemptFile = join(home, "update-attempt.json");
              const attempt = JSON.parse(readFileSync(attemptFile, "utf8"));
              writeFileSync(attemptFile, JSON.stringify({ ...attempt, next: 0 }));
              await sleep(35_000);
              failedStatus = await cli("status", "--space", ON);
              check("AF second failed attempt is recorded", failedStatus.doc.result?.update?.failures === 2, failedStatus);
              writeFileSync(attemptFile, JSON.stringify({ ...JSON.parse(readFileSync(attemptFile, "utf8")), next: 0 }));
              await sleep(35_000);
              const suppressed = await cli("status", "--space", ON);
              check("AF same version is suppressed after two failures", suppressed.doc.result?.update?.failures === 2 && suppressed.doc.result.update.lastResult.includes("failed twice"), suppressed);
              const cacheFile = join(home, "update-check.json");
              writeFileSync(cacheFile, JSON.stringify({ v: 1, latest: "0.151.4", checkedAt: Date.now(), attemptedAt: Date.now(), firstSeenAt: Date.now() }));
              writeFileSync(attemptFile, JSON.stringify({ ...JSON.parse(readFileSync(attemptFile, "utf8")), next: 0 }));
              await sleep(35_000);
              const newer = await cli("status", "--space", ON);
              check("AF newer release clears failed-version suppression and holds publication", newer.doc.result?.update?.failures === 0 && newer.doc.result.update.lastResult === "waiting for release hold", newer);
              writeFileSync(attemptFile, JSON.stringify({ version: "0.151.3", failures: 2, result: "suppressed fixture", next: Date.now() + 86400_000 }));
              const manual = spawn(process.execPath, [cliEntry, "update"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
              let manualOutput = ""; manual.stdout.on("data", chunk => manualOutput += chunk); manual.stderr.on("data", chunk => manualOutput += chunk);
              const manualCode = await new Promise(resolve => manual.once("exit", resolve));
              const reset = await cli("status", "--space", ON);
              check("AF successful manual reconcile clears automatic failure suppression", manualCode === 0 && reset.doc.result?.update?.failures === 0 && reset.doc.result.update.lastResult === "manual update reconciled", { manualCode, manualOutput, reset });
              return;
            }
            let upgraded;
            for (let i = 0; i < 180; i++) {
              try {
                upgraded = await cli("status", "--space", ON);
                if (upgraded.doc.result?.version === "0.151.3" && upgraded.doc.result?.managers?.[0]?.state === "answering") break;
                if (upgraded.doc.result?.update?.failures > 0 && upgraded.doc.result?.version !== "0.151.3" && (upgraded.doc.result?.update?.lastResult?.startsWith("update failed") || upgraded.doc.result?.update?.lastResult?.startsWith("automatic updates paused"))) break;
              } catch { /* Native generation restart is in flight. */ }
              await sleep(4000);
            }
            console.log("AU UPDATER LOG", existsSync(join(home, "update-attempt.log")) ? readFileSync(join(home, "update-attempt.log"), "utf8") : "absent");
            check("AU daemon installs fixture release without an update command", upgraded?.doc.result?.version === "0.151.3" && upgraded.doc.result?.managers?.[0]?.state === "answering", upgraded);
          } else if (process.argv.includes("--update-repro")) {
            const other = ctx[1]!;
            grantActor(other.stateDir, { owner: deriveOwnerForIdpSubject((await loadOwnerSecret(other.store, OFF))!, idpOrigin, "machine-owner"), actor: "cli", scope: ["supervise", "spawn"], allowSubscribe: [], allowPublish: [] });
            const secondStore = new MemoryStore({ kind: "injected", coordinate: `memory:delivery:${OFF}` });
            await secondStore.put(deliveryCredsKey(OFF, composition), await mintCreds(other.auth, newIdentity(), "delivery"));
            await secondStore.put(membershipRwCredsKey(OFF, composition), await mintCreds(other.auth, newIdentity(), "membership-rw"));
            await secondStore.put(membershipObserverCredsKey(OFF, composition), await mintMembershipObserverCreds(other.auth, newIdentity()));
            await secondStore.put(connectionEvictorCredsKey(OFF, composition), await mintConnectionEvictorCreds(other.auth, newIdentity()));
            secondDelivery = await startDeliveryService({ context: { accountPublicKey: other.auth.account.pub, lifecycleUid: mintLifecycleUid() }, space: OFF, servers, store: secondStore, storeIdentity: secondStore.identity, stateDir: join(root, "second-delivery") });
            const secondEntry = findMesh(OFF)!;
            recordMesh({ ...secondEntry, tlsRequired: false, policyCheckedAt: new Date(Date.now() + 3600_000).toISOString() });
            const second = resultOf(await ask(paths.socket, { op: "manager-start", space: OFF }, 100_000));
            check("U2 a second space has an answering hosted Manager", second.state === "answering", second);
            const secondTarget = await resolveControlTarget({ space: OFF }, "control-caller-privileged", second.instanceId, { onRefusal: "throw", readOnly: true });
            const secondCaller = { versionSkew: (text: string) => text, roster: async () => [] };
            const seat = await askManager(secondCaller, OFF, secondTarget.server, "start", { name: "upgrade_custody", agent: "daemon-smoke", events: false, persona: { prompt: "Owned update custody smoke, no model.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } }, secondTarget.auth, "owner", 40_000, { instanceId: second.instanceId });
            check("U2 unselected Manager has a real legacy seat", seat.ok, seat.error);
            for (const flags of [[], ["--self"]]) {
              const blocked = spawn(process.execPath, [cliEntry, "update", ...flags, "--space", ON], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
              let stdout = "", stderr = "";
              blocked.stdout.on("data", (bytes) => { stdout += String(bytes); }); blocked.stderr.on("data", (bytes) => { stderr += String(bytes); });
              const code = await new Promise<number | null>((resolve) => blocked.once("exit", resolve));
              check(`U2 update ${flags.join(" ")} refuses unselected running agents with recovery commands`, code === 1
                && stderr.includes("running agents on this computer") && stderr.includes("restarting it would end them")
                && stderr.includes("upgrade_custody") && stderr.includes("requires admin scope")
                && stderr.includes(`cotal ps --on ${second.instanceId} --space ${OFF}`)
                && stderr.includes(`cotal stop <name> --on ${second.instanceId} --space ${OFF}`)
                && stderr.includes("rerun the same update command")
                && !stdout.includes("cotal update --self") && !stdout.includes("installing cotal-ai@"), { code, stdout, stderr });
            }
            await askManager(secondCaller, OFF, secondTarget.server, "stop", { name: "upgrade_custody" }, secondTarget.auth, "owner", 10_000, { instanceId: second.instanceId });
            const seed = join(root, "config", "cotal", "seed");
            mkdirSync(seed, { recursive: true, mode: 0o700 });
            for (const file of ["authority.json", "authority.bak.json"]) writeFileSync(join(seed, file), JSON.stringify({ everSeeded: ["claude", "opencode", "codex", "hermes", "jcode", "pi", "web"] }));
            writeFileSync(join(seed, "witness.json"), JSON.stringify({ initialized: true, firstGeneration: "0.151.2" }));
            writeFileSync(join(seed, "stamp.json"), JSON.stringify({ generation: "0.151.2" }));
            env.npm_config_prefix = globalPrefix;
            if (closureRollback) {
              const seeded = spawn(process.execPath, [cliEntry, "ext", "seed", "--reset"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
              let seedOutput = ""; seeded.stdout.on("data", b => { seedOutput += String(b); }); seeded.stderr.on("data", b => { seedOutput += String(b); });
              const seedCode = await new Promise<number | null>(resolve => seeded.once("exit", resolve));
              console.log("CL SEED OUTPUT", seedOutput);
              check("CL previous seeded closure installs through shipped CLI", seedCode === 0, seedOutput);
              if (seedCode !== 0) return;
              if (process.argv.includes("--closure-parallel-repro")) {
                let failures = 0, falseUpdates = 0;
                for (let round = 0; round < 4; round++) {
                  const results = await Promise.all(Array.from({ length: 40 }, async () => {
                    const child = spawn(process.execPath, [cliEntry, "meshes", "--json"], { cwd: root, env: { ...env, COTAL_SKIP_CONNECTOR_SEED: "" }, stdio: ["ignore", "pipe", "pipe"] });
                    let text = "";
                    child.stdout.on("data", chunk => text += chunk);
                    child.stderr.on("data", chunk => text += chunk);
                    const code = await new Promise(resolve => child.once("exit", resolve));
                    return { code, text };
                  }));
                  failures += results.filter(row => row.code !== 0).length;
                  falseUpdates += results.filter(row => row.text.includes("an update is in progress")).length;
                  console.log("PARALLEL ROUND", JSON.stringify({ round, failures, falseUpdates, samples: results.filter(row => row.code !== 0).slice(0, 2) }));
                }
                check("CL steady seeded 40-way commands never refuse concurrent readers", failures === 0 && falseUpdates === 0, { failures, falseUpdates });
                return;
              }
              const added = spawn(process.execPath, [cliEntry, "ext", "add", "@cotal-ai/rollback-fixture@0.151.2"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
              let addedOutput = ""; added.stdout.on("data", b => { addedOutput += String(b); }); added.stderr.on("data", b => { addedOutput += String(b); });
              const addedCode = await new Promise<number | null>(resolve => added.once("exit", resolve));
              check("CL previous operator extension installs through shipped CLI", addedCode === 0, addedOutput);
            }
            const updater = spawn(process.execPath, [cliEntry, "update", "--self", "--space", ON], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
            let output = ""; updater.stdout.on("data", (b) => { output += String(b); }); updater.stderr.on("data", (b) => { output += String(b); });
            if (closureRollback && process.argv.includes("--closure-dead-owner-repro")) {
              const deadline = Date.now() + 90_000;
              for (;;) {
                try {
                  const pkg = JSON.parse(readFileSync(join(globalPrefix, "lib/node_modules/cotal-ai/package.json"), "utf8"));
                  const journal = JSON.parse(readFileSync(join(home, "update-recovery.json"), "utf8"));
                  if (pkg.version === "0.151.3" && journal?.phase === "replacing") break;
                } catch { /* Replacement writes the package and journal independently. */ }
                if (Date.now() > deadline) throw new Error("dead-owner fixture never reached replacement");
                await sleep(5);
              }
              updater.kill("SIGKILL");
            }
            let waiters: Promise<{ code: number | null; text: string; firstError?: number; lastError?: number }[]> | undefined;
            if (process.argv.includes("--closure-waiters-repro")) {
              const deadline = Date.now() + 90_000;
              for (;;) {
                try {
                  const journal = JSON.parse(readFileSync(join(home, "update-recovery.json"), "utf8"));
                  const installed = JSON.parse(readFileSync(join(globalPrefix, "lib/node_modules/cotal-ai/package.json"), "utf8"));
                  if (journal?.phase === "replacing" && installed.version === "0.151.3" && existsSync(join(globalPrefix, "lib/node_modules/cotal-ai/node_modules/@cotal-ai/manager/dist/resume.js"))) break;
                } catch { /* Wait for real replacement tree under its journal. */ }
                if (Date.now() > deadline) throw new Error("real updater never created replacing journal");
                await sleep(5);
              }
              waiters = Promise.all(Array.from({ length: 40 }, async () => {
                const child = spawn(process.execPath, [cliEntry, "meshes", "--json"], { cwd: root, env: { ...env, COTAL_SKIP_CONNECTOR_SEED: "" }, stdio: ["ignore", "pipe", "pipe"] });
                let text = "", firstError: number | undefined, lastError: number | undefined;
                child.stdout.on("data", chunk => text += chunk); child.stderr.on("data", chunk => { text += chunk; if (/ENOENT|MODULE_NOT_FOUND/.test(String(chunk))) { firstError ??= Date.now(); lastError = Date.now(); } });
                const code = await new Promise<number | null>(resolve => child.once("exit", resolve));
                return { code, text, firstError, lastError };
              }));
            }
            let code = await new Promise<number | null>((resolve) => updater.once("exit", resolve));
            if (waiters) {
              const rows = await waiters;
              writeFileSync(join(process.env.TMPDIR ?? root, "auto-update-waiter-results.json"), JSON.stringify(rows, null, 2));
              const loader = rows.filter(row => !row.text.includes("waiting for a Cotal update to finish") && /ENOENT|MODULE_NOT_FOUND/.test(row.text));
              const gated = rows.filter(row => !loader.includes(row));
              const first = Math.min(...loader.map(row => row.firstError ?? Infinity));
              const last = Math.max(...loader.map(row => row.lastError ?? 0));
              console.log("WAITER COUNTS", JSON.stringify({ total: rows.length, loaderFailures: loader.length, loaderWindowMs: loader.length ? last - first : 0, firstError: first, lastError: last, gated: gated.length, waiting: gated.filter(row => row.text.includes("waiting for a Cotal update to finish")).length }));
              check("CL real-update waiters finish after restoration without false refusals", gated.length > 0 && gated.every(row => row.code === 0 && !row.text.includes("an update is in progress")) && gated.filter(row => row.text.includes("waiting for a Cotal update to finish")).every(row => row.text.includes("restarting command with the installed CLI")), { failures: gated.filter(row => row.code !== 0) });
            }
            if (closureRollback && process.argv.includes("--closure-dead-owner-repro")) {
              await sleep(3000);
              const startRecovery = process.argv.includes("--closure-start-repro");
              const resumed = spawn(process.execPath, startRecovery ? [cliEntry, "daemon", "serve"] : [cliEntry, "update", "--space", ON], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
              resumed.stdout.on("data", b => { output += String(b); }); resumed.stderr.on("data", b => { output += String(b); });
              const resumedCode = await new Promise<number | null>(resolve => resumed.once("exit", resolve));
              check(startRecovery ? "CL real daemon start restores dead replacement and requests fresh CLI" : "CL next real update resumes dead replacement owner", startRecovery ? resumedCode !== 0 && output.includes("restart the daemon with the restored CLI") : resumedCode === 0 && output.includes("after an interrupted update"), { resumedCode, output });
              code = 1;
            }
            console.log("  UPDATE REPRO", JSON.stringify({ code, output }));
            if (closureRollback) {
              if (process.argv.includes("--closure-preflight-repro")) {
                check("CL dependency preflight refuses before global replacement", code === 1 && output.includes("unavailable-closure-fixture") && output.includes("no global install was attempted") && !output.includes("installing cotal-ai@"), { code, output });
                const unchanged = await cli("status");
                check("CL preflight leaves original Manager lifetime answering", unchanged.doc.result?.version === "0.151.2" && unchanged.doc.result?.managers?.some((row: { instanceId: string; state: string }) => row.instanceId === manager.instanceId && row.state === "answering"), unchanged);
                return;
              }
              check("CL failed update restores previous generation", process.argv.includes("--closure-dead-owner-repro") ? output.includes("after an interrupted update") : code === 1 && output.includes("closure post-preflight fixture failure") && output.includes("was restored and reconciled"), { code, output });
              const installed = JSON.parse(readFileSync(join(globalPrefix, "lib/node_modules/cotal-ai/package.json"), "utf8"));
              const entries = JSON.parse(readFileSync(join(prefix, "extensions.json"), "utf8")).extensions;
              check("CL global and seven seeded surfaces return to previous generation", installed.version === "0.151.2" && entries.filter((e: { source?: string; version?: string }) => e.source === "seeded" && e.version === "0.151.2").length === 7, entries);
              const extension = JSON.parse(readFileSync(join(prefix, "node_modules/@cotal-ai/rollback-fixture/package.json"), "utf8"));
              check("CL operator extension returns to previous generation", extension.version === "0.151.2", extension);
              check("CL restored seed stamp matches previous generation", JSON.parse(readFileSync(join(seed, "stamp.json"), "utf8")).generation === "0.151.2");
              check("CL successful restore removes private snapshot", !readdirSync(join(root, "config", "cotal")).some(name => name.startsWith(".update-snapshot-")));
              check("CL recovery fence clears after verified rollback", JSON.parse(readFileSync(join(home, "update-recovery.json"), "utf8")) === null);
              let recovered: Awaited<ReturnType<typeof cli>> | undefined;
              for (let attempt = 0; attempt < 120; attempt++) {
                try {
                  recovered = await cli("status");
                  if (recovered.doc.result?.version === "0.151.2" && [ON, OFF].every(space => recovered!.doc.result?.managers?.some((row: { space: string; state: string }) => row.space === space && row.state === "answering"))) break;
                } catch { /* Native generation recovery can replace the socket. */ }
                await sleep(1000);
              }
              check("CL both hosted Managers answer after previous generation recovery", recovered?.doc.result?.version === "0.151.2" && [ON, OFF].every(space => recovered!.doc.result?.managers?.some((row: { space: string; state: string }) => row.space === space && row.state === "answering")), recovered);
              const sharedCore = JSON.parse(readFileSync(join(prefix, "node_modules/@cotal-ai/rollback-fixture/node_modules/@cotal-ai/core/package.json"), "utf8"));
              check("CL operator shared core matches restored generation", sharedCore.version === "0.151.2", sharedCore);
              return;
            }
            check("U2 cotal update self checks both hosted instances and completes native reconcile", code === 0 && output.includes(`instance ${manager.instanceId} answered`) && output.includes(`instance ${second.instanceId} answered`));
            const secondAfter = resultOf(await ask(paths.socket, { op: "manager-status", space: OFF }));
            check("U2 update waits for both hosted Managers to answer again", secondAfter.state === "answering");
          } else {
            const archive = join(upgradeFixture!, "cotal-ai-0.151.3.tgz");
            const coldSeed = process.argv.includes("--generation-cold-seed-repro");
            if (connectorUpgrade) {
              const stagedPrefix = join(root, "staged-upgrade");
              const staged = join(stagedPrefix, "lib/node_modules/cotal-ai");
              const installed = dirname(dirname(cliEntry));
              await npmRun(["install", "-g", "--prefix", stagedPrefix, "--ignore-scripts", archive]);
              const payload = "seeded-connectors/claude";
              const program = "dist/cotal-program.js";
              const hold = (relative: string) => renameSync(join(staged, relative), join(staged, `${relative}.held`));
              const release = (relative: string) => renameSync(join(installed, `${relative}.held`), join(installed, relative));
              hold(payload);
              if (!coldSeed) hold(program);
              const before = resultOf(await ask(paths.socket, { op: "status" }));
              const waitForStatus = async (matches: (status: Record<string, any>) => boolean) => {
                const deadline = Date.now() + 120_000;
                let observed: Record<string, any> = {};
                do {
                  const frame = await ask(paths.socket, { op: "status" }, 1000).catch(() => undefined);
                  if (frame?.ok) {
                    observed = resultOf(frame);
                    if (matches(observed)) return observed;
                  }
                  await sleep(250);
                } while (Date.now() < deadline);
                throw new Error(`expected replacement state was not observed: ${JSON.stringify(observed)}`);
              };
              const managerIn = (status: Record<string, any>) => status.managers?.find((row: any) => row.space === ON);
              const hasRunningSeats = (status: Record<string, any>) => status.agents?.some((row: any) =>
                row.space === ON && row.agents?.some((agent: any) => agent.state === "running")) ?? false;
              const persona = join(daemonManagerRoot(ON, home), ".cotal", "agents", "default.md");
              const personaBefore = readFileSync(persona, "utf8");
              assert.equal(hasRunningSeats(before), false);
              // Publish B only after both obstructions are in place.
              renameSync(installed, join(stagedPrefix, "previous"));
              renameSync(staged, installed);
              try {
                if (!coldSeed) {
                  try {
                    const held = await waitForStatus(status => status.generation?.installed === "0.151.3"
                      && status.generation.waiting.includes("entry verification did not confirm its version"));
                    const row = managerIn(held);
                    check("U0 an unverifiable replacement leaves the original daemon and Manager answering",
                      held.version === "0.151.2" && held.pid === before.pid && row?.state === "answering"
                      && row.pid === manager.pid && row.instanceId === manager.instanceId && !hasRunningSeats(held), held);
                  } finally { release(program); }
                }
                const held = await waitForStatus(status => status.version === "0.151.3" && managerIn(status)?.state === "refused");
                const row = managerIn(held);
                check("3A replacement restarts before reconcile and refuses stale connectors without an old Manager",
                  held.pid !== before.pid && row.pid === undefined && row.hostingIntent === true
                  && /reconcil|seed/i.test(String(row.reason)) && !hasRunningSeats(held)
                  && readFileSync(persona, "utf8") === personaBefore, held);
              } finally { release(payload); }
              const recovered = await waitForStatus(status => status.version === "0.151.3" && managerIn(status)?.state === "answering");
              check("3A failed startup reconciliation retries into an answering new-generation Manager",
                !hasRunningSeats(recovered) && readFileSync(persona, "utf8") === personaBefore, recovered);
              if (coldSeed) return;
            } else {
              await npmRun(["install", "-g", "--prefix", globalPrefix, "--ignore-scripts", archive]);
            }
          }
          if (activeTarget) {
            await sleep(4000);
            const held = await cli("status", "--space", ON);
            const status = await askManager({ versionSkew: (text: string) => text, roster: async () => [] }, ON, activeTarget.server, "managerStatus", undefined, activeTarget.auth, "owner", 3000, { instanceId: manager.instanceId });
            check("U1 installed replacement waits without killing active legacy custody", held.doc.result?.version === "0.151.2" && status.ok && (status.data as { agentCount?: number }).agentCount === 1, { held, status });
            if (watcherSeatRepro) {
              const waiting = held.doc.result?.generation;
              check("R2-1 occupied replacement is visible in daemon status", waiting?.installed === "0.151.3" && waiting?.waiting?.includes("1 seat(s)") && waiting?.waiting?.includes(ON), held);
              const admitted = await askManager({ versionSkew: (text: string) => text, roster: async () => [] }, ON, activeTarget.server, "start", { name: "watcher_admission", agent: "daemon-smoke", events: false, persona: { prompt: "Owned admission during pending version.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } }, activeTarget.auth, "owner", 40_000, { instanceId: manager.instanceId });
              check("R2-1 waiting version does not block a new seat", admitted.ok, admitted);
              const custodyAfter = await readUpgradeCustody();
              assert.deepEqual(custodyAfter.manager, custodyBefore?.manager, "the original Manager PID and lifecycle survive the new start");
              assert.deepEqual(custodyAfter.seat, custodyBefore?.seat, "the original agent PID and lifecycle survive the new start");
              check("R2-1 new start preserves the Manager and running agent", true);
              await askManager({ versionSkew: (text: string) => text, roster: async () => [] }, ON, activeTarget.server, "stop", { name: "watcher_admission" }, activeTarget.auth, "owner", 10_000, { instanceId: manager.instanceId });
              if (admitted.ok) {
                const entry = realpathSync(cliEntry);
                const sets = join(root, "config", "cotal", "installs", createHash("sha256").update(entry).digest("hex"), "sets");
                const selection = join(sets, "0.151.2", "selection.json");
                const original = JSON.parse(readFileSync(selection, "utf8"));
                const lineage = readFileSync(join(sets, "current.json"));
                const managerLog = join(daemonManagerRoot(ON, home), "manager.log");
                const recoveries = () => readFileSync(managerLog, "utf8").split("\n")
                  .filter(line => line.endsWith("restored the connector selection for the release this Manager runs")).length;
                const loggedBefore = recoveries();
                rmSync(selection);
                const repaired = await askManager(watcherCaller, ON, activeTarget.server, "start", { name: "watcher_repaired_selection", agent: "daemon-smoke", events: false, persona: { prompt: "Owned admission with a missing connector selection.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } }, activeTarget.auth, "owner", 40_000, { instanceId: manager.instanceId });
                check("R2-1 a missing selection is repaired from the held connector copy", repaired.ok && existsSync(selection), repaired);
                assert.deepEqual(JSON.parse(readFileSync(selection, "utf8")), original);
                assert.deepEqual(readFileSync(join(sets, "current.json")), lineage);
                assert.deepEqual(await readUpgradeCustody(), custodyBefore);
                assert.equal(recoveries(), loggedBefore + 1);
                if (repaired.ok) await askManager(watcherCaller, ON, activeTarget.server, "stop", { name: "watcher_repaired_selection" }, activeTarget.auth, "owner", 10_000, { instanceId: manager.instanceId });
              }
            }
            await askManager({ versionSkew: (text: string) => text, roster: async () => [] }, ON, activeTarget.server, "stop", { name: "npm_upgrade_custody" }, activeTarget.auth, "owner", 10_000, { instanceId: manager.instanceId });
          }
          let after: Awaited<ReturnType<typeof cli>> | undefined;
          for (let i = 0; i < 160; i++) {
            try { after = await cli("status", "--space", ON); if (after.doc.result?.version === "0.151.3" && after.doc.result?.managers?.[0]?.state === "answering") break; } catch { /* recorded restart is between generations */ }
            await sleep(250);
          }
          console.log("  UPGRADE REPRO", JSON.stringify(after));
          check("U1 npm upgrade restarts daemon at the installed generation", after?.doc.result?.version === "0.151.3");
          const current = after?.doc.result?.managers?.[0];
          const selected = await resolveControlTarget({ space: ON }, "control-caller-privileged", current?.instanceId ?? manager.instanceId, { onRefusal: "throw", readOnly: true });
          const reply = await askManager({ versionSkew: (s: string) => s, roster: async () => [] }, ON, selected.server, "managerStatus", undefined, selected.auth, "owner", 3000, { instanceId: current?.instanceId ?? manager.instanceId });
          console.log("  UPGRADE MANAGER", JSON.stringify(reply));
          check("U1 npm upgrade restores answering Manager at installed generation", reply.ok && (reply.data as { version?: string })?.version === "0.151.3");
          if (connectorUpgrade) {
            const installedPrefix = installedExtensionRoot();
            const installed = JSON.parse(readFileSync(join(installedPrefix, "extensions.json"), "utf8")).extensions;
            check("U0 replacement activation installs core-matched seeded connector", installed.some((entry: { pkg: string; source?: string; version: string }) => entry.pkg === "@cotal-ai/connector-claude-code" && entry.source === "seeded" && entry.version === "0.151.3"));
            const meta = JSON.parse(readFileSync(join(installedPrefix, "node_modules/@cotal-ai/connector-claude-code/package.json"), "utf8"));
            check("U0 installed connector bytes identify replacement generation", meta.version === "0.151.3");
          }
          return;
        }
        if (!process.argv.includes("--upgrade-repro")) {
          process.kill(manager.pid, "SIGSTOP");
          try {
            const rerun = await cli("setup", "--space", ON);
            console.log("  READINESS REPRO", JSON.stringify(rerun));
            check("H1 setup refuses a live child that does not answer", rerun.code === 2 && rerun.doc.result === null);
          } finally { process.kill(manager.pid, "SIGCONT"); }
          if (process.argv.includes("--readiness-repro")) return;
          const recovered = await cli("setup", "--space", ON);
          check("H1 resumed child answers a fresh setup probe", recovered.code === 0 && recovered.doc.result?.manager?.state === "answering");
        }
        check("H0 setup discovers the space through daemon-held sign-in", findMesh(ON)?.origin === "catalog");
        const target = await resolveControlTarget({ space: ON }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw", readOnly: true });
        const client = { versionSkew: (s: string) => s, roster: async () => [] };
        const status = await askManager(client, ON, servers, "managerStatus", undefined, target.auth, "owner", 3000, { instanceId: manager.instanceId });
        check("H1 independent manager-caller status answers from selected instance", status.ok);
        const launch = await askManager(client, ON, servers, "start", { name: "daemon_smoke_seat", agent: "daemon-smoke", events: false, persona: { prompt: "Smoke stand-in, no model or external services.", subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [] } }, target.auth, "owner", 40_000, { instanceId: manager.instanceId });
        console.log("  H1 spawn goal", JSON.stringify({ ok: launch.ok, error: launch.error, receipt: launch.request }));
        check("H1 spawn goal is accepted by hosted instance (installed stand-in connector)", launch.request !== undefined && launch.request.managerInstanceId === manager.instanceId);
        check("H1 stand-in seat joins through native user auth", launch.ok, launch.error);
        if (launch.ok) await askManager(client, ON, servers, "stop", { name: "daemon_smoke_seat" }, target.auth, "owner", 10_000, { instanceId: manager.instanceId });
        const intent = join(home, "daemon", `space.${Buffer.from(ON).toString("hex")}`, "manager-host.json");
        check("H1 hosting intent recorded after status", existsSync(intent));
        const killTarget = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }));
        assert.ok(killTarget.state === "answering" && killTarget.instanceId === manager.instanceId && Number.isInteger(killTarget.pid), "kill the currently supervised answering Manager, not the snapshot from before the suspension test");
        process.kill(killTarget.pid, "SIGKILL");
        let replacement: Record<string, any> = {};
        for (let i = 0; i < 200; i++) { replacement = resultOf(await ask(paths.socket, { op: "manager-status", space: ON })); if (replacement.state === "answering" && replacement.pid !== killTarget.pid) break; await sleep(250); }
        check("H2 killed Manager restarts and answers without a command", replacement.state === "answering" && replacement.pid !== killTarget.pid, replacement);
        check("H2 unexpected child exit retains its native signal", String(replacement.lastExit).includes("SIGKILL"));
        const predecessorManager = replacement.pid;
        await killAndAwaitExit(child, "SIGKILL");
        child = await startDaemon();
        for (let i = 0; i < 200; i++) { replacement = resultOf(await ask(paths.socket, { op: "manager-status", space: ON })); if (replacement.state === "answering") break; await sleep(250); }
        check("H3 killed daemon resumes answering Manager without setup", replacement.state === "answering", replacement);
        let predecessorAlive = false;
        try { process.kill(predecessorManager, 0); predecessorAlive = true; } catch { /* owned predecessor exited */ }
        check("H3 killed daemon leaves no unsupervised Manager predecessor", !predecessorAlive);
        await cli("service-disconnect", "--space", ON);
        check("H4 disconnect forgets intent and stops Manager", !existsSync(intent) && resultOf(await ask(paths.socket, { op: "manager-status", space: ON })).state === "stopped");
        grantActor(ctx[0]!.stateDir, { owner: fixture.owner, actor: "cli", lifecycleUid: cliLifecycle, scope: [], allowSubscribe: [], allowPublish: [] });
        const refused = await cli("setup", "--space", ON);
        const before = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }));
        const plainRefused = await plainCommand("service-status", "--space", ON);
        check("H5 service-status refusal includes Manager state, cause and next action", plainRefused.code === 2 && plainRefused.err.includes("Manager refused") && plainRefused.err.includes("supervise") && plainRefused.err.includes("Next"), plainRefused);
        await sleep(3500);
        const after = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }));
        check("H5 missing supervise scope refuses with native cause and remedy", refused.code === 2 && /supervise|scope/i.test(refused.doc.error?.message ?? "") && /supervise/.test(refused.doc.error?.remedy ?? ""), refused);
        check("H5 one permanent refusal, no child restart loop or intent", before.state === "refused" && after.state === "refused" && before.restarts === after.restarts && !existsSync(intent), { before, after });
        grantActor(ctx[0]!.stateDir, { owner: fixture.owner, actor: "cli", lifecycleUid: cliLifecycle, scope: ["supervise", "spawn"], allowSubscribe: [], allowPublish: [] });
        const h6Disconnect = await cli("service-disconnect", "--space", ON);
        const h6Setup = await cli("setup", "--no-manager", "--space", ON, "--wait", "0");
        const h6Status = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }));
        check("H6 --no-manager starts no child or hosting intent", h6Status.state === "stopped" && !existsSync(intent), { disconnect: h6Disconnect, setup: h6Setup, status: h6Status, intentExists: existsSync(intent) });
        grantActor(ctx[0]!.stateDir, { owner: fixture.owner, actor: "cli", lifecycleUid: cliLifecycle, scope: ["supervise", "spawn"], allowSubscribe: [], allowPublish: [] });
        idpRevoked = true;
        try {
          const rejected = resultOf(await ask(paths.socket, { op: "manager-start", space: ON }, 100_000));
          await sleep(1500);
          const later = resultOf(await ask(paths.socket, { op: "manager-status", space: ON }));
          check("H6 revoked native IdP session is a permanent structured refusal", rejected.state === "refused" && later.state === "refused" && rejected.restarts === later.restarts, { rejected, later });
        } finally { idpRevoked = false; await cli("service-disconnect", "--space", ON); }
        const managedHome = join(root, "managed-daemon");
        mkdirSync(managedHome, { mode: 0o700 });
        const managedPaths = daemonPathsFor(managedHome, env);
        const managedUnit = `cotal-daemon-${createHash("sha256").update(managedHome).digest("hex").slice(0, 16)}.service`;
        const unitPath = join(root, "config", "systemd", "user", managedUnit);
        const unitBytes = `[Unit]\nDescription=Owned recording fixture\n[Service]\nExecStart="${process.execPath}" "${cliEntry}" daemon serve --daemon-home "${managedHome}"\nEnvironment=COTAL_DAEMON_NATIVE_SERVICE=1\nRestart=always\n`;
        writeFileSync(unitPath, unitBytes, { mode: 0o600 });
        writeFileSync(join(managedHome, "service-unit.json"), JSON.stringify({ v: 1, unit: managedUnit, unitPath, unitSha256: createHash("sha256").update(unitBytes).digest("hex"), installedAt: new Date().toISOString(), daemonHome: managedHome }), { mode: 0o600 });
        let managedChild = await startDaemon(managedHome);
        try {
          for (const failure of ["denied", "expired", "unreachable"] as const) {
            deviceFailure = failure;
            try {
              const account = await cli("setup", "--idp", idpUrl, "--no-browser", "--daemon-home", managedHome);
              check(`H7 account setup retains ${failure} without saving a session`, account.code === 2 && account.doc.error?.code === (failure === "unreachable" ? "DEPENDENCY_UNAVAILABLE" : "PERMISSION_DENIED") && account.doc.error?.cause?.code === failure.toUpperCase() && !existsSync(join(managedHome, "idp-sessions.json")), account.doc.error?.code);
              const rejected = await cli("setup", "--space", `${ON}-missing`, "--idp", idpUrl, "--daemon-home", managedHome);
              check(`H7 discovery ${failure} retains native reason and actionable refusal`, rejected.code === 2 && rejected.doc.error?.code === (failure === "unreachable" ? "DEPENDENCY_UNAVAILABLE" : "PERMISSION_DENIED") && rejected.doc.error?.cause?.code === (failure === "unreachable" ? "SIGN_IN_UNREACHABLE" : failure.toUpperCase()) && rejected.doc.error?.remedy?.includes("daemon login"), rejected);
            } finally { deviceFailure = undefined; }
          }
          const setupManaged = await cli("setup", "--space", ON, "--idp", idpUrl, "--daemon-home", managedHome);
          let managed = setupManaged.doc.result?.manager;
          const managedIntent = join(managedHome, "daemon", spaceSegment(ON), "manager-host.json");
          check("H7 explicit home signs in and hosts its own answering Manager", setupManaged.code === 0 && setupManaged.doc.result?.launchReady === true && managed?.state === "answering" && existsSync(managedIntent), setupManaged);
          check("H7 setup is through without a machine registration", setupManaged.code === 0 && setupManaged.doc.result?.state === "connected" && setupManaged.doc.result?.instanceId === undefined, setupManaged);
          const pendingManaged = await cli("setup", "--no-manager", "--space", ON, "--wait", "0", "--daemon-home", managedHome);
          check("H7 pending setup remedy keeps the selected daemon and service-only mode", pendingManaged.code === 4 && pendingManaged.doc.error?.remedy === `ask the space owner to approve this machine, then run \`cotal daemon setup --space ${ON} --no-manager --daemon-home ${managedHome}\` again`, pendingManaged);
          check("H7 explicit home does not host in the default daemon", resultOf(await ask(paths.socket, { op: "manager-status", space: ON })).state === "stopped" && !existsSync(intent));
          const recorder = join(root, "native-recorder");
          mkdirSync(recorder, { mode: 0o700 });
          const nativeLog = join(root, "native-recorder.log");
          const nativeControl = createHttpServer(async (request, response) => {
            if (request.url !== "/stop") { response.writeHead(404).end(); return; }
            await killAndAwaitExit(managedChild, "SIGTERM");
            response.end("stopped");
          });
          await new Promise<void>((resolve) => nativeControl.listen(0, "127.0.0.1", resolve));
          const nativePort = (nativeControl.address() as AddressInfo).port;
          writeFileSync(join(recorder, "systemctl"), `#!${process.execPath}\nconst fs=require('node:fs'); (async()=>{const args=process.argv.slice(2).join(' ');if(args==='--user show-environment'){console.log(${JSON.stringify(`XDG_CONFIG_HOME=${join(root, "config")}`)});process.exit(0)}fs.appendFileSync(${JSON.stringify(nativeLog)},args+'\\n');if(args==='--user --no-ask-password --no-pager stop ${managedUnit}'){const r=await fetch('http://127.0.0.1:${nativePort}/stop');if(!r.ok)process.exit(99);}else if(!['--user --no-ask-password --no-pager disable ${managedUnit}','--user --no-ask-password --no-pager daemon-reload'].includes(args))process.exit(99);})();\n`, { mode: 0o700 });
          const priorPath = env.PATH;
          env.PATH = `${recorder}:${priorPath}`;
          let removed;
          if (!process.argv.includes("--shutdown-repro")) {
            process.kill(managed.pid, "SIGSTOP");
            const uninstalling = ask(managedPaths.socket, { op: "managers-stop" }, 85_000);
            // Unknown inventory permits a 10-second probe and 60-second retirement grace.
            const ended = await Promise.race([uninstalling.then(() => true), sleep(80_000).then(() => false)]);
            console.log("  STOP REPRO bounded uninstall", ended);
            check("H8 unresponsive owned child cannot hang uninstall", ended);
            try { process.kill(managed.pid, "SIGCONT"); } catch { /* forced stop already reaped it */ }
            await uninstalling;
            check("H8 forced child stop is visible in Manager status", resultOf(await ask(managedPaths.socket, { op: "manager-status", space: ON })).lastStop === "killed");
            managed = (await cli("setup", "--space", ON, "--daemon-home", managedHome)).doc.result?.manager;
            check("H8 uninstall begins with a new hosted child alive", managed?.state === "answering");
            process.kill(managed.pid, "SIGSTOP");
            managedChild.kill("SIGTERM");
            await sleep(250);
            const raced = await ask(managedPaths.socket, { op: "manager-start", space: ON }, 1500);
            check("H8 start racing shutdown receives a refusal", raced.ok === false && ["MANAGER_UNAVAILABLE", "GENERATION_PENDING"].includes(String(errorOf(raced).code)), raced);
            try { process.kill(managed.pid, "SIGCONT"); } catch { /* owned child was already reaped */ }
            await killAndAwaitExit(managedChild, "SIGTERM");
            managedChild = await startDaemon(managedHome);
            managed = (await cli("setup", "--space", ON, "--daemon-home", managedHome)).doc.result?.manager;
          } else if (process.argv.includes("--shutdown-repro")) {
            process.kill(managed.pid, "SIGSTOP");
            managedChild.kill("SIGTERM");
            await sleep(250);
            let raced: Frame = {};
            try { raced = await ask(managedPaths.socket, { op: "manager-start", space: ON }, 1500); } catch { /* expected baseline leaves no response */ }
            console.log("  SHUTDOWN REPRO frame", JSON.stringify(raced));
            check("H8 start racing shutdown receives a refusal", raced.ok === false && ["MANAGER_UNAVAILABLE", "GENERATION_PENDING"].includes(String(errorOf(raced).code)), raced);
            try { process.kill(managed.pid, "SIGCONT"); } catch { /* child already exited */ }
            return;
          }
          try { removed ??= await cli("uninstall", "--yes", "--daemon-home", managedHome); }
          finally { env.PATH = priorPath; nativeControl.close(); }
          check("H8 uninstall removes the owned recorded unit and hosting intent", removed.code === 0 && removed.doc.result?.state === "removed" && !existsSync(unitPath) && !existsSync(managedIntent), removed);
          let managerAlive = false;
          if (typeof managed?.pid === "number") { try { process.kill(managed.pid, 0); managerAlive = true; } catch { /* the owned Manager exited */ } }
          check("H8 uninstall leaves the real hosted Manager exited and records native removal", typeof managed?.pid === "number" && !managerAlive && !existsSync(managedPaths.socket) && !existsSync(join(managedHome, "service-unit.json")) && readFileSync(nativeLog, "utf8").trim().split("\n").length === 3);
          check("H8 uninstall leaves the default daemon answering", resultOf(await ask(paths.socket, { op: "status" })).state === "ready");
        } finally { await killAndAwaitExit(managedChild, "SIGTERM"); }
        const defaultSetup = await cli("setup", "--space", ON);
        const defaultManager = defaultSetup.doc.result?.manager;
        check("HM005 default home has an answering Manager before uninstall", defaultManager?.state === "answering", defaultSetup);
        const defaultRecorder = join(root, "default-native");
        mkdirSync(defaultRecorder, { mode: 0o700 });
        const defaultControl = createHttpServer(async (request, response) => {
          if (request.url !== "/stop") { response.writeHead(404).end(); return; }
          await killAndAwaitExit(child, "SIGTERM"); response.end("stopped");
        });
        await new Promise<void>((resolve) => defaultControl.listen(0, "127.0.0.1", resolve));
        const defaultPort = (defaultControl.address() as AddressInfo).port;
        writeFileSync(join(defaultRecorder, "systemctl"), `#!${process.execPath}\n(async()=>{const args=process.argv.slice(2).join(' ');if(args==='--user show-environment'){console.log(${JSON.stringify(`XDG_CONFIG_HOME=${join(root, "config")}`)});process.exit(0)}if(args==='--user --no-ask-password --no-pager stop cotal-daemon.service'){const r=await fetch('http://127.0.0.1:${defaultPort}/stop');if(!r.ok)process.exit(99);}else if(!['--user --no-ask-password --no-pager disable cotal-daemon.service','--user --no-ask-password --no-pager daemon-reload'].includes(args))process.exit(99);})().catch(()=>process.exit(99));\n`, { mode: 0o700 });
        const defaultPath = env.PATH;
        env.PATH = `${defaultRecorder}:${env.PATH}`;
        try {
          const removed = await cli("uninstall", "--yes");
          check("HM005 default-home uninstall reports Removed and forgets hosting", removed.code === 0 && removed.doc.result?.state === "removed" && !existsSync(intent), removed);
          let alive = false;
          try { process.kill(defaultManager.pid, 0); alive = true; } catch { /* retained owned Manager exited */ }
          check("HM005 native stop leaves actual hosted Manager and socket gone", !alive && !existsSync(paths.socket));
          seedUnitReceipt();
          child = await startDaemon();
          const reinstalledStatus = await cli("status");
          const reinstalledManagers = reinstalledStatus.doc.result?.managers as Record<string, any>[] | undefined;
          // Durable cleanup may retain a stopped observation after the hosting intent is removed.
          check("HM005 later installation resumes no hosted Manager", reinstalledStatus.code === 0 && Array.isArray(reinstalledManagers)
            && reinstalledManagers.every(manager => manager.state === "stopped" && manager.pid === undefined)
            && !existsSync(intent), { code: reinstalledStatus.code, managers: reinstalledManagers, error: reinstalledStatus.doc.error, err: reinstalledStatus.err });
        } finally { env.PATH = defaultPath; defaultControl.close(); }
      } finally {
        if (retainedReadOnlyInstall) chmodSync(join(globalPrefix, "lib/node_modules"), 0o755);
        recordingRestart = false;
        if (moveFixture) await moveFixture.close();
        else if (realManagerUnits) await stopRealDaemon();
        else await killAndAwaitExit(child, "SIGTERM");
        npmRegistry?.close();
        upgradeControl?.close();
        pathControl?.close();
        recordMesh(original);
        catalog = undefined; catalogSpace = undefined; catalogTarget = undefined;
        await delivery.close();
        await secondDelivery?.close();
        d = await serveDaemon({ paths, version: fixtureVersion, peerUid, sessionDir: home });
      }
    });

    await cell("C7b account mismatch survives service connection and CLI presentation", async () => {
      check("C7b instrument: connected and independently ready before the account change",
        stateOf(await connectS(ON)) === "connected" && await instanceStatus(ON) === "ready");
      await pauseFixtureConnection();
      const records = ["service-identity.json", "register-request.json"].map((name) => join(home, "daemon", spaceSegment(ON), name));
      const before = records.map((path) => readFileSync(path));
      const beforePosts = posts(ON);
      changedAccount.set(ON, accounts[2]!.account.pub);
      try {
        const checkResult = resultOf(await askLogged({ op: "connect-check", space: ON }));
        const connection = resultOf(await connectS(ON));
        check("C7b socket preserves account-mismatch and the readiness explanation",
          checkResult.outcome === "account-mismatch" && connection.state === "account-mismatch" && connection.message === checkResult.message, connection);
        check("C7b offline status retains account-mismatch", stateOf(await statusS(ON)) === "account-mismatch");
        const plain = await cli(["service-connect", "--space", ON], "--plain");
        check("C7b plain CLI names CONFLICT and native ACCOUNT_MISMATCH with the account explanation",
          plain.status === 2 && /Code:\s+CONFLICT/.test(plain.err) && /Native code:\s+ACCOUNT_MISMATCH/.test(plain.err)
          && plain.err.includes(String(checkResult.message)), plain);
        for (const op of ["service-connect", "service-status"]) {
          const json = await cli([op, "--space", ON]);
          const doc = json.doc!;
          check(`C7b JSON ${op} names CONFLICT and native ACCOUNT_MISMATCH`, json.status === 2 && doc.outcome === "refused"
            && doc.error?.code === "CONFLICT" && doc.error?.cause?.code === "ACCOUNT_MISMATCH"
            && String(doc.error?.message).startsWith(String(checkResult.message)), doc);
        }
        check("C7b no registration or credential POST reached the changed account", posts(ON) === beforePosts);
        check("C7b pinned identity and register request remain byte-identical", records.every((path, i) => readFileSync(path).equals(before[i]!)));
      } finally { changedAccount.delete(ON); }
      check("C7b restoring the account reconnects and the space reads ready",
        stateOf(await connectS(ON)) === "connected" && await instanceStatus(ON) === "ready");
    });

    await cell("C18 the shipped daemon identifies a credential issued ahead of its clock", async () => {
      await pauseFixtureConnection();
      await d.close();
      const clockModule = join(root, "daemon-clock.mjs");
      writeFileSync(clockModule, "const now = Date.now; Date.now = () => now() + Number(process.env.DAEMON_CLOCK_OFFSET_MS);\n", { mode: 0o600 });
      const config = join(root, "clock-config"), native = join(root, "clock-native");
      mkdirSync(config, { mode: 0o700 }); mkdirSync(native, { mode: 0o700 });
      for (const name of ["systemctl", "loginctl", "launchctl", "schtasks"])
        writeFileSync(join(native, name), "#!/bin/sh\nexit 89\n", { mode: 0o700 });
      const env = { PATH: `${native}:${originalPath ?? ""}`, HOME: home, XDG_CONFIG_HOME: config,
        XDG_RUNTIME_DIR: rtDir, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", ...smokeTelemetryOff, NO_COLOR: "1" };
      const renewalFile = filesUnder(daemonDir).find((p) => p.includes(Buffer.from(ON).toString("hex")) && p.includes("service-renewal") && p.endsWith(".json"));
      if (!renewalFile) throw new Error("C18 needs the renewal record from C2");
      const requestIds = () => {
        const record = JSON.parse(readFileSync(join(daemonDir, renewalFile), "utf8")) as { activateRequestId: string; renewRequestId: string };
        return JSON.stringify([record.activateRequestId, record.renewRequestId]);
      };
      const ids = requestIds();
      try {
        for (const offset of [-300, -3, 0]) {
          foreground = spawn(process.execPath, ["--import", clockModule, join(repo, "bin/dist/cotal.js"), "daemon", "serve"], {
            cwd: root, env: { ...env, DAEMON_CLOCK_OFFSET_MS: String(offset * 1000) }, stdio: ["ignore", "pipe", "pipe"],
          });
          let daemonOutput = "";
          foreground.stdout!.on("data", (b) => { daemonOutput += String(b); });
          foreground.stderr!.on("data", (b) => { daemonOutput += String(b); });
          try {
            let ready = false;
            for (let i = 0; i < 100; i++) {
              if (foreground.exitCode !== null) throw new Error("C18 foreground daemon exited before its socket was ready");
              try { await ask(paths.socket, { op: "status" }, 1000); ready = true; break; } catch { await sleep(100); }
            }
            if (!ready) throw new Error("C18 foreground daemon socket did not become ready");
            const before = hits.length;
            const connected = await cli(["service-connect", "--space", ON]);
            const status = await cli(["service-status", "--space", ON]);
            if (offset === -300) {
              for (const [mode, answer] of [["connect", connected], ["status", status]] as const) {
                check(`C18 ${mode} identifies a not-yet-valid credential, not an outage`, answer.status === 2
                  && answer.doc?.outcome === "refused" && answer.doc?.error?.code === "PERMISSION_DENIED"
                  && answer.doc?.error?.cause?.code === "CREDENTIAL_NOT_YET_VALID"
                  && /not yet valid/.test(String(answer.doc?.error?.message))
                  && /machine.*authority.*clocks/.test(String(answer.doc?.error?.message)), answer.doc);
              }
              const plain = await cli(["service-connect", "--space", ON], "--plain");
              check("C18 plain refusal includes the clock diagnosis", plain.status === 2
                && /Native code:\s+CREDENTIAL_NOT_YET_VALID/.test(plain.err) && /not yet valid/.test(plain.err)
                && /machine.*authority.*clocks/.test(plain.err), plain);
              const during = hits.slice(before).filter((hit) => hit.space === ON);
              check("C18 the reachable authority returned a fresh credential", during.some((hit) => hit.status === 200 && hit.state === "credential"));
              check("C18 a rejected credential records no intent and sends no ready request",
                !existsSync(intentFile(ON)) && !during.some((hit) => hit.operation === "ready"));
              let unanswered = false;
              try { await probeMachine(); } catch (e) { unanswered = unansweredRequest(e); }
              check("C18 a rejected credential leaves no serving responder", unanswered);
            } else {
              check(`C18 ${offset}s clock connects and status agrees`, connected.status === 0 && connected.doc?.result?.state === "connected"
                && status.status === 0 && status.doc?.result?.state === "connected", { connected: connected.doc, status: status.doc });
              check(`C18 ${offset}s clock reaches ready and serves an authorized caller`, await instanceStatus(ON) === "ready" && (await probeMachine()).reply.ok);
            }
            check(`C18 ${offset}s clock preserves activate and renew request ids`, requestIds() === ids);
            // Compare clocks against one registration. Shutdown preserves credentials, whereas
            // explicit service-disconnect deliberately erases the record being compared.
            rmSync(intentFile(ON), { force: true });
          } finally {
            await killAndAwaitExit(foreground, "SIGTERM"); foreground = undefined;
            check(`C18 ${offset}s clock logs contain no bearer or session`, !daemonOutput.includes(SESSION)
              && !/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./.test(daemonOutput));
          }
        }
      } finally {
        d = await serveDaemon({ paths, version: fixtureVersion, peerUid, sessionDir: home });
      }
    });

    await cell("C8 the owner revokes: ended, never connected again", async () => {
      check("C8 instrument: connected before the revoke", stateOf(await connectS(ON)) === "connected");
      const id = identityOf(ON)!;
      const rv = await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "revoke", granter: { kind: "owner", owner: fixture.owner },
        input: { endpoint: id.endpoint, instanceId: id.instanceId, expectedAssignmentDigest: assignmentDigest, cause: "owner-request" } } as never) as { state: string };
      check("C8 instrument: the fixture owner revoked through the stock host", rv.state !== "denied", rv);
      const st = await waitState(ON, (s) => s === "ended", 90_000);
      const s = await statusS(ON);
      check("C8 ended approval-revoked", st === "ended" && resultOf(s).reason === "approval-revoked", s);
      const again = await connectS(ON);
      check("C8 a later connect stays ended", stateOf(again) === "ended", again);
    });

    await cell("C9 daemon shutdown closes the connection and its socket", async () => {
      await d.close();
      check("C9 the daemon socket is gone after close", !existsSync(paths.socket));
      let refused = false;
      try { await ask(paths.socket, { op: "service-status", space: ON }, 2000); } catch { refused = true; }
      check("C9 nothing answers after shutdown", refused);
      d = await serveDaemon({ paths, version: fixtureVersion, peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
    });

    await cell("C11 the CLI through the composition root", async () => {
      const st = await cli(["service-status", "--space", ON]);
      // The owner revoked in C8, so the restart's own resume cannot reach connected: a revoked
      // registration is refused however the connect was started.
      check("C11 after a daemon restart `service-status` for the revoked registration is not connected, exit 2", st.status === 2 && st.doc!.result === null && st.doc!.error?.code !== undefined && st.doc!.error.code !== "OK", { status: st.status, out: st.out.slice(0, 400) });
      const re = await cli(["service-connect", "--space", ON]);
      check("C11 `service-connect` for the revoked registration refuses (exit 2) and never connects", re.status === 2 && re.doc!.outcome === "refused" && re.doc!.result === null, { status: re.status, out: re.out.slice(0, 400) });
      const off = await cli(["service-connect", "--space", OFF]);
      check("C11 `service-connect` with no register request refuses TARGET_NOT_FOUND (exit 2)", off.status === 2 && off.doc!.error?.code === "TARGET_NOT_FOUND" && off.doc!.error?.cause?.code === "NOT_REQUESTED", { status: off.status, out: off.out.slice(0, 400) });
      const dis = await cli(["service-disconnect", "--space", OFF]);
      check("C11 `cotal daemon service-disconnect` answers disconnected (exit 0)", dis.status === 0 && dis.doc!.result?.state === "disconnected", { status: dis.status, out: dis.out.slice(0, 400) });

      const acctHome = join(root, "acct-desired-home");
      mkdirSync(acctHome, { mode: 0o700 });
      const acctPaths = daemonPathsFor(acctHome, { XDG_RUNTIME_DIR: rtDir });
      let acctRevision = 1;
      let enteredStartingNow = false;
      let releaseStartingNow: (() => void) | undefined;
      const reconcileGate = new Promise<void>(resolve => { releaseStartingNow = resolve; });
      const failingSpace = "acct-failing";
      const startingNowSpace = "acct-on-its-way";
      const acctServer = createHttpServer(async (req, res) => {
        for await (const _ of req) { /* drain */ }
        res.setHeader("content-type", "application/json");
        if (req.url === "/api/auth/token") {
          enteredStartingNow = true;
          await reconcileGate;
          res.writeHead(401).end("{}");
          return;
        }
        const machine = req.url?.match(/^\/api\/cli\/machines\/([0-9a-f-]+)(\/spaces)?$/);
        if (machine && !machine[2] && req.method === "PUT") {
          res.end(JSON.stringify({ v: 1, machine: { id: machine[1], lastSeenAt: new Date().toISOString(), revision: acctRevision } }));
          return;
        }
        if (machine?.[2] && req.method === "GET") {
          res.setHeader("etag", JSON.stringify(acctRevision));
          const spaces = acctRevision === 1
            ? [{ id: failingSpace, slug: failingSpace, name: failingSpace, kind: "team", role: "owner", unavailable: "fixture authority unavailable" }]
            : [{ id: startingNowSpace, slug: startingNowSpace, name: startingNowSpace, kind: "team", role: "owner", registration: { space: startingNowSpace, server: "nats://127.0.0.1:1", tlsRequired: false, sentinelCreds: "fixture-sentinel", userAuth: { provider: "cotal", idp: { url: acctIdp, issuer: acctOrigin, audience: acctOrigin }, endpoints: { url: `${acctOrigin}/space/${startingNowSpace}` } } } }];
          const bindingRevisions = acctRevision === 1 ? { [failingSpace]: 1 } : { [startingNowSpace]: 1 };
          res.end(JSON.stringify({ v: 1, machineId: machine[1], revision: acctRevision, account: { idpUrl: acctIdp, issuer: acctOrigin, sub: "machine-owner" }, spaces, bindingRevisions }));
          return;
        }
        res.writeHead(404).end("{}");
      });
      await new Promise<void>(resolve => acctServer.listen(0, "127.0.0.1", resolve));
      const acctOrigin = `http://127.0.0.1:${(acctServer.address() as AddressInfo).port}`;
      const acctIdp = `${acctOrigin}/api/auth`;
      saveIdpSession(acctHome, acctIdp, { token: SESSION, sub: "machine-owner", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
      let acctDaemon: Awaited<ReturnType<typeof serveDaemon>> | undefined;
      try {
        acctDaemon = await serveDaemon({ paths: acctPaths, version: fixtureVersion, peerUid, sessionDir: acctHome } as Parameters<typeof serveDaemon>[0]);
        for (let i = 0; i < 200 && !acctDaemon.status().account?.spaces.some(row => row.space === failingSpace && row.lastRefusal); i++) await sleep(50);

        // Cell 1 (failing): account.spaces marks failingSpace desired: true with lastRefusal and it is not in managers.
        const failingJson = await cli(["status", "--space", failingSpace, "--daemon-home", acctHome]);
        const failingPlain = await cli(["status", "--space", failingSpace, "--daemon-home", acctHome], "--plain");
        check("C11 account-desired failing space refuses LIFECYCLE_BLOCKED / ACCOUNT_DESIRED naming lastRefusal instead of NOT_REQUESTED / setup",
          failingJson.status === 2
          && failingJson.doc!.outcome === "refused"
          && failingJson.doc!.target?.space === failingSpace
          && failingJson.doc!.error?.code === "LIFECYCLE_BLOCKED"
          && failingJson.doc!.error?.cause?.code === "ACCOUNT_DESIRED"
          && String(failingJson.doc!.error?.message).includes(`Space ${failingSpace} is turned on for this computer, but its Manager could not start. Reason: account space is currently unavailable.`)
          && String(failingJson.doc!.error?.message).endsWith("The background service is not hosting any spaces.")
          && String(failingJson.doc!.error?.remedy).includes("cotal daemon status --daemon-home")
          && !String(failingJson.doc!.error?.remedy).includes("cotal daemon setup")
          && failingPlain.status === 2
          && failingPlain.err.includes("account space is currently unavailable")
          && !failingPlain.err.includes("cotal daemon setup"),
          { failingJson, failingPlain });

        // Cell 2 (on its way): advance revision and hold reconciliation before Manager startup completes or refuses.
        acctRevision = 2;
        for (let i = 0; i < 300 && !enteredStartingNow; i++) await sleep(50);
        try {
          const onItsWayJson = await cli(["status", "--space", startingNowSpace, "--daemon-home", acctHome]);
          const onItsWayPlain = await cli(["status", "--space", startingNowSpace, "--daemon-home", acctHome], "--plain");
          check("C11 account-desired on-its-way space refuses LIFECYCLE_BLOCKED / ACCOUNT_DESIRED and says nothing needs to be run",
            enteredStartingNow
            && onItsWayJson.status === 2
            && onItsWayJson.doc!.outcome === "refused"
            && onItsWayJson.doc!.target?.space === startingNowSpace
            && onItsWayJson.doc!.error?.code === "LIFECYCLE_BLOCKED"
            && onItsWayJson.doc!.error?.cause?.code === "ACCOUNT_DESIRED"
            && String(onItsWayJson.doc!.error?.message).includes(`Space ${startingNowSpace} is turned on for this computer, and the background service hasn't started its Manager yet.`)
            && String(onItsWayJson.doc!.error?.message).endsWith("The background service is not hosting any spaces.")
            && String(onItsWayJson.doc!.error?.remedy).startsWith("Nothing needs to be run. Check `cotal daemon status")
            && !String(onItsWayJson.doc!.error?.remedy).includes("cotal daemon setup")
            && onItsWayPlain.status === 2
            && onItsWayPlain.err.includes("Nothing needs to be run.")
            && !onItsWayPlain.err.includes("cotal daemon setup"),
            { enteredStartingNow, onItsWayJson, onItsWayPlain });
        } finally {
          releaseStartingNow?.();
        }
      } finally {
        releaseStartingNow?.();
        await acctDaemon?.close();
        await new Promise<void>(resolve => acctServer.close(() => resolve()));
        for (const space of [failingSpace, startingNowSpace]) rmSync(meshFile(space), { force: true });
      }
    });

    await cell("C10 nothing secret crosses the endpoint or the CLI", async () => {
      const text = frames.join("\n");
      check("C10 no IdP session, JWT, access bearer or renewal proof in any frame", ![SESSION, ...jwtsIssued].some((s) => text.includes(s)) && !/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./.test(text) && !/accessBearer|renewalProof/.test(text), frames.length);
    });

    // Last, on its own space: stopping the broker also leaves the stock auth services' own contexts
    // unready for a while, so no other cell runs after it.
    await cell("C13 broker loss: connected is withdrawn at once and reclaimed only after the broker and a fresh ready", async () => {
      const brkOwner = deriveOwnerForIdpSubject((await loadOwnerSecret(ctx[3]!.store, BRK))!, idpOrigin, "machine-owner");
      await ask(paths.socket, { op: "register", space: BRK });
      const a = await approve(brkHost, BRK, brkOwner);
      const first = await connectS(BRK);
      check("C13 instrument: approved and connected before the broker stops", a.decided.state === "approved" && stateOf(first) === "connected", first);
      cutBrokerPath();
      const during: string[] = [];
      let gone = false;
      try {
        gone = !(await isReachable(brokerPathUrl));
        const t0 = Date.now();
        while (Date.now() - t0 < 8000) { during.push(String(stateOf(await statusS(BRK)))); await sleep(500); }
      } finally { brokerPathUp = true; }
      console.log(`  C13 broker down: ${during.length} samples, ${during.filter((s) => s === "connected").length} connected, states ${[...new Set(during)].join(",")}`);
      check("C13 instrument: the daemon's broker path is unreachable while the space stays up", gone && (await isReachable(`nats://127.0.0.1:${port}`)));
      check("C13 no sample after the broker stopped says connected", during.length >= 12 && during.every((s) => s !== "connected"), during);
      check("C13 the state is connecting while the broker is down (not ended)", during.every((s) => s === "connecting"), [...new Set(during)]);
      const back = await waitState(BRK, (s) => s === "connected", 90_000);
      check("C13 after the broker path returns, connected again and the space reads ready", back === "connected" && (await instanceStatus(BRK)) === "ready", back);
    });
  } finally {
    if (foreground && foreground.exitCode === null && foreground.signalCode === null) await killAndAwaitExit(foreground, "SIGTERM");
    await d.close(); brokerPath.close(); for (const s of pathSockets) s.destroy();
  }
} catch (e) {
  if (e !== doneWithIntentSave) {
    fail++;
    console.error("  ✗ smoke crashed:", e instanceof Error ? (e.stack ?? e.message) : e);
  }
} finally {
  for (const h of handles) await h.close().catch(() => {});
  for (const r of relays) r.close();
  idp.close();
  if (nats) await killAndAwaitExit(nats, "SIGTERM").catch(() => {});
  release?.();
  if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
  if (setupProgressOnly || keepFixture || process.argv.includes("--clock-behind-only")) console.log(`Retained daemon fixture: ${root}; broker store: ${jsDir}`);
  else {
    rmSync(jsDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

console.log(`\nDAEMON SERVICE CONNECT SMOKE ${fail === 0 && unreached === 0 ? "OK" : "FAILED"}  (${pass} passed, ${fail} failed${unreached ? `, ${unreached} not reached` : ""})`);
process.exit(fail === 0 && unreached === 0 ? 0 : 1);
