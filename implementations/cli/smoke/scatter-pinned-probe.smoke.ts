/**
 * THE CLI's PINNED LIVENESS PROBE — what `cotal ps` asks, what it refuses to ask, and what it says.
 *
 * THE SHAPE UNDER TEST. A class scatter's gather ends when every frozen slot has answered, or at the
 * deadline. A registration whose host died can never answer, so the deadline is paid in full on
 * every scatter in the space, forever. The fix is to let the BROKER say an instance holds no
 * subscription on its own rail — but that question is a publish on that instance's `inst` rail, and
 * a one-shot instrument minted before the class is known holds no such row. So the CLI freezes the
 * class on one connection and re-mints, pinned to exactly those ids, before scattering on a second.
 *
 * WHY THE HOOK IS THE CALLER'S AND NOT CORE'S, which is the whole reason this suite is in the CLI:
 * a refused publish does not fail. The violation arrives on the CONNECTION, asynchronously, while
 * the publish returns normally — so a probe with no grant goes quiet, and quiet is exactly what a
 * live-but-slow instance looks like. Core cannot tell those apart because core does not know what
 * the credential carries. This layer does, so it asks only what it may ask, and says so out loud
 * when the broker refuses anyway.
 *
 * THE POSITIVE CONTROL IS A CELL, not a note. Section 4 withholds ONE instance's probe grant and
 * requires the run to go slow again AND the violation to be named. Without it, "the probe made it
 * fast" is a correlation: something else could have ended the gather, and a suite that only ever
 * observes the fast path cannot tell.
 *
 * AND THE ATTRIBUTION ITSELF IS A CELL (section 6). Naming the refused instance is only useful if
 * the name is right: lifecycle tokens are variable-length, so one frozen id can be a strict prefix
 * of another, and a refusal matched anywhere inside the subject text was charged to both. Section 6
 * builds that pair and requires one refusal to stay one instance's.
 *
 * Run: pnpm smoke:scatter-pinned-probe   (needs nats-server + node on PATH; boots its own JWT broker)
 */
import { randomUUID } from "node:crypto";
import { exec, execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { execWords } from "../src/lib/exec-words.js";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import type { EpCaller } from "@cotal-ai/core";
import { openTelemetryIntake } from "./_telemetry-intake.js";
// The manager is the FIXTURE, reached by source path rather than as a dependency: `implementations/*`
// never depend on each other, and a smoke must not be the thing that creates one. It is here because
// only a real registration can produce the state under test, and `packages/workspace/smoke/pid.smoke.ts`
// reaches across the same way for the same reason.

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
process.env.COTAL_HOME = join(dir, "home");
const {
  isReachable, createSpaceAuth, serverConfig, setupSpaceStreams, mintCreds, newIdentity,
  mintLifecycleUid, standaloneConnectOpts, DEV_OWNER, instancePinnedInstrumentCapabilities,
  freezeExpectedSet, recordsBucket, resolveService, scatterCommand,
} = await import("@cotal-ai/core");
const { authDir, canonicalLocalProcessPath, MANAGER_PIDFILE, saveSpaceAuth, recordMesh } = await import("@cotal-ai/workspace");
const { Manager } = await import("../../manager/src/manager.js");
const { managerRailGone, pinnedLivenessProbe, scatterResolveCommands } = await import("../../../packages/workspace/dist/control/index.js");
const { pickFreePort } = await import("../../../packages/core/smoke/_free-port.js");

const EXPECTED_CELLS = 46;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra !== undefined ? JSON.stringify(extra) : ""); }
};

const MANAGER_ENDPOINT = "manager";
const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const SPACE = `pinprobe-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(SPACE);
const mkRoot = (tag: string): string => {
  const r = join(dir, tag);
  mkdirSync(join(r, ".cotal", "agents"), { recursive: true });
  saveSpaceAuth(authDir(r), auth);
  return r;
};
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));

type MgrPriv = { managerInstanceId: string; leaseStopping: boolean; servePlane: { serviceServe?: { nc: NatsConnection }; } };
const kids: ReturnType<typeof spawn>[] = [];
const conns: NatsConnection[] = [];
let releaseBroker: (() => void) | undefined;
let live: InstanceType<typeof Manager> | undefined;
let corpse: InstanceType<typeof Manager> | undefined;
try {
  const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
  kids.push(srv);
  releaseBroker = teardownOnSignal(srv, dir);
  let up = false;
  for (let i = 0; i < 60; i++) { if (await isReachable(SERVERS)) { up = true; break; } await wait(200); }
  if (!up) throw new Error(`auth nats-server did not come up on ${PORT}`);
  await setupSpaceStreams({ servers: SERVERS, space: SPACE, creds: await mintCreds(auth, newIdentity(), "provisioner") });

  const rootLive = mkRoot("live"), rootCorpse = mkRoot("corpse project");
  for (const r of [rootLive, rootCorpse]) recordMesh({ space: SPACE, server: SERVERS, root: r, mode: "auth", ts: new Date().toISOString() });
  /** One connection under a `control-caller-privileged` instrument pinned to exactly `pins` — the
   *  credential the CLI re-mints after its freeze, built here the same way and from the same seed. */
  const openPinned = async (pins: string[]): Promise<{ nc: NatsConnection; caller: EpCaller; creds: string }> => {
    const id = newIdentity();
    const uid = mintLifecycleUid();
    const creds = await mintCreds(auth, id, "control-caller-privileged", {
      lifecycleUid: uid,
      ...(pins.length ? { endpointCapabilities: instancePinnedInstrumentCapabilities("privileged", pins) } : {}),
    });
    const nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
    conns.push(nc);
    return { nc, caller: { owner: DEV_OWNER, actor: id.id, uid }, creds };
  };
  /** The real binary in the live manager's root, run as a child so this process keeps serving both
   *  managers while it runs. Its home and config are this suite's own. Each call that connects names
   *  `--space`: both roots record the one space, so the registry keeps only the corpse's root, and
   *  this folder alone would resolve to the default broker address instead of this suite's. */
  const cliEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(cliEnv)) if (key.startsWith("COTAL_")) delete cliEnv[key];
  Object.assign(cliEnv, { HOME: join(dir, "cli-home"), XDG_CONFIG_HOME: join(dir, "cli-xdg"), COTAL_HOME: process.env.COTAL_HOME, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off" });
  const cli = (args: string[], extraEnv: NodeJS.ProcessEnv = {}, preload?: string): Promise<{ status: number | null; stdout: string; stderr: string }> => new Promise((resolve) => {
    const entry = ["--import", import.meta.resolve("tsx"), ...(preload ? ["--import", preload] : []), join(import.meta.dirname, "..", "..", "..", "bin", "cotal.ts")];
    const child = spawn(process.execPath, [...entry, ...args], { cwd: rootLive, env: { ...cliEnv, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"], ...(preload ? { timeout: 45_000 } : {}) });
    kids.push(child);
    let stdout = "", stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr!.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });

  const fault = new URL("./fixtures/second-manager-freeze-fault.mjs", import.meta.url).href;
  const trace = join(dir, "last-manager-freeze"), release = join(dir, "release-last-manager-freeze"), bucket = recordsBucket(SPACE);
  // The withdrawal case owns a different identity from the managers in the remaining cells.
  live = new Manager({ space: SPACE, servers: SERVERS, runtime: "pty", workspaceRoot: mkRoot("withdrawing") });
  await live.start();
  const withdrawal = cli(["ps", "--space", SPACE, "--server", SERVERS, "--json"], {
    SMOKE_FREEZE_TRACE: trace, SMOKE_FREEZE_SUBJECT: `$JS.API.STREAM.INFO.KV_${bucket}`,
    SMOKE_FREEZE_FILTER: `$KV.${bucket}.svc.manager.*.spec`, SMOKE_FREEZE_RELEASE: release,
  }, fault);
  try {
    const deadline = Date.now() + 25_000;
    while (!existsSync(trace) || !readFileSync(trace, "utf8").includes("paused\n")) {
      if (Date.now() >= deadline) throw new Error("the last Manager never reached the second registry read");
      await wait(20);
    }
    await live.stop();
    live = undefined;
  } finally { writeFileSync(release, "release\n"); }
  const empty = await withdrawal;
  let emptyReport: { outcome?: string; target?: { space?: string }; result?: unknown; error?: { code?: string; message?: string; cause?: { code?: string } } } | undefined;
  try { emptyReport = JSON.parse(empty.stdout); } catch { /* reported below */ }
  check("the last Manager withdrawing after the first freeze leaves an unavailable roster",
    empty.status === 2 && readFileSync(trace, "utf8") === "forwarded\npaused\nforwarded\n" &&
    emptyReport?.outcome === "refused" && emptyReport.target?.space === SPACE && emptyReport.result === null &&
    emptyReport.error?.code === "TARGET_UNAVAILABLE" && emptyReport.error.cause?.code === "failed-precondition" &&
    emptyReport.error.message?.includes("no roster request was sent") === true, { exit: empty.status, code: emptyReport?.error?.code });

  live = new Manager({ space: SPACE, servers: SERVERS, runtime: "pty", workspaceRoot: rootLive });
  corpse = new Manager({ space: SPACE, servers: SERVERS, runtime: "pty", workspaceRoot: rootCorpse });
  await live.start();
  await corpse.start();
  const IID_LIVE = (live as unknown as MgrPriv).managerInstanceId;
  const IID_CORPSE = (corpse as unknown as MgrPriv).managerInstanceId;
  // The crash shape: connections drop, nothing is written, the registration survives.
  // The manager treats any serve-connection close that is not its own stop() as a fault and
  // re-dials it (#2073), which would bring this corpse back to answer. Set the stop fence first,
  // as a host that dies mid-teardown does, so the close stays a close and nothing deregisters.
  (corpse as unknown as MgrPriv).leaseStopping = true;
  await ((corpse as unknown as MgrPriv).servePlane.serviceServe as { nc: NatsConnection }).nc.close();
  await wait(500);

  console.log("1. the freeze names both, because a record is all the freeze knows");
  const observer = await openPinned([IID_LIVE, IID_CORPSE]);
  const jsm = await jetstreamManager(observer.nc, { checkAPI: false });
  const frozen = (await freezeExpectedSet(jsm, SPACE, MANAGER_ENDPOINT)).map((f) => f.instanceId);
  check("the class freezes to both the live manager and the corpse", frozen.includes(IID_LIVE) && frozen.includes(IID_CORPSE), frozen);

  console.log("2. the closure asks only what its credential may ask");
  // "NOT SENT" is observed on the CONNECTION's own outbound message counter, not argued from the
  // return value. Watching the instance rail instead would have been wrong twice over: a caller
  // credential holds no `sub` row on an `inst` rail (§13.9 gives it pub there and its reply rail
  // only), and a subscriber on that rail is exactly the interest the broker's no-responders verdict
  // asks about, so the instrument would have destroyed the state it was measuring.
  // The counter's own positive control is section 3's first cell: the same delta moves for an id
  // that IS pinned. A zero no instrument can be shown to notice is not evidence.
  const asker = await openPinned([IID_LIVE, IID_CORPSE]);
  const OUTSIDER = "z".repeat(26);
  const narrow = pinnedLivenessProbe(asker.nc, {
    space: SPACE, endpoint: MANAGER_ENDPOINT, caller: asker.caller,
    pinned: new Set([IID_LIVE, IID_CORPSE]), probeDeadlineMs: 2_000, report: () => {},
  });
  const outBefore = asker.nc.stats().outMsgs;
  const outsiderVerdict = await narrow.probeLiveness(OUTSIDER).catch((e: Error) => `threw: ${e.message.slice(0, 80)}`);
  const outsiderSent = asker.nc.stats().outMsgs - outBefore;
  check("an id OUTSIDE the pinned set is UNKNOWN - never `gone`, so it can never shortcut a deadline",
    outsiderVerdict === "unknown", outsiderVerdict);
  check("...and NOTHING left the connection for it: a request the credential cannot back is not sent",
    outsiderSent === 0, { outsiderSent });
  check("...and its row says NOT-PROBED, which is a fact about this command, not about the instance",
    narrow.livenessOf(OUTSIDER) === "not-probed", narrow.livenessOf(OUTSIDER));
  // A row can also be asked about an instance the hook NEVER SAW: a gather that ends early never
  // probes what already answered, and the scatter re-freezes on its own connection, so it can name
  // an id this credential was not minted against. That fallback is a different branch from the
  // verdicts recorded above, and the mutation pass found it uncovered, so it gets its own cells.
  const unasked = pinnedLivenessProbe(asker.nc, {
    space: SPACE, endpoint: MANAGER_ENDPOINT, caller: asker.caller,
    pinned: new Set([IID_LIVE]), probeDeadlineMs: 2_000, report: () => {},
  });
  check("an id never handed to the hook, but inside the pinned set, reads UNKNOWN: nothing was established",
    unasked.livenessOf(IID_LIVE) === "unknown", unasked.livenessOf(IID_LIVE));
  check("...and one outside the set reads NOT-PROBED without the hook ever running",
    unasked.livenessOf(OUTSIDER) === "not-probed", unasked.livenessOf(OUTSIDER));

  console.log("3. an id INSIDE the set is asked, and the broker answers about it");
  const pinnedBefore = asker.nc.stats().outMsgs;
  const goneVerdict = await narrow.probeLiveness(IID_CORPSE);
  const pinnedSent = asker.nc.stats().outMsgs - pinnedBefore;
  check("a PINNED id DOES move the counter (the positive control that makes cell 2 mean something)",
    pinnedSent >= 1, { pinnedSent, outsiderSent });
  check("the corpse is affirmed GONE by the broker", goneVerdict === "gone", goneVerdict);
  check("...and its row says the registration is stale", narrow.livenessOf(IID_CORPSE) === "gone", narrow.livenessOf(IID_CORPSE));
  const liveVerdict = await narrow.probeLiveness(IID_LIVE);
  check("a LIVE instance is never `gone` - it holds its subscriptions, so the broker reports interest", liveVerdict !== "gone", liveVerdict);

  console.log("4. THE POSITIVE CONTROL: withhold ONE probe grant and the saving disappears");
  // Same corpse, same scatter, ONE row removed from the credential. If the timing below did not move,
  // the probe would not be what produces the fast path and every claim in this suite would be a
  // coincidence. It also reproduces the failure this design exists to make impossible: a missing
  // grant that presents as a slow manager.
  const withheld = await openPinned([IID_LIVE]); // the corpse's row, deliberately absent
  const violations: string[] = [];
  const blind = pinnedLivenessProbe(withheld.nc, {
    space: SPACE, endpoint: MANAGER_ENDPOINT, caller: withheld.caller,
    // The corpse IS in the pinned set as far as the closure knows, so it publishes — and the broker
    // refuses. This is the case the closure cannot prevent and must therefore report.
    pinned: new Set([IID_LIVE, IID_CORPSE]), probeDeadlineMs: 4_000, report: (l) => violations.push(l),
  });
  const svcBlind = await resolveService(withheld.nc, SPACE, MANAGER_ENDPOINT, withheld.caller, { deadlineMs: 8_000 });
  const tBlind = Date.now();
  const rBlind = await scatterCommand(withheld.nc, SPACE, svcBlind, "ps", undefined, { deadlineMs: 3_000, probeLiveness: blind.probeLiveness });
  const blindMs = Date.now() - tBlind;
  check("WITHOUT the corpse's probe grant the gather pays the full deadline again", blindMs >= 2_900, { blindMs, budgetMs: 3_000 });
  check("the broker's refusal is REPORTED, not left to expire into silence", violations.length >= 1, violations);
  check("...and it names the instance whose rail was refused", violations.some((v) => v.includes(IID_CORPSE)), violations);
  check("...and the row says the probe was REFUSED, distinct from an instance that stayed silent",
    blind.livenessOf(IID_CORPSE) === "probe-refused", blind.livenessOf(IID_CORPSE));
  check("the corpse is still reported unreachable, never dropped (pin 3 holds either way)", rBlind.missing.includes(IID_CORPSE), rBlind.missing);

  console.log("5. and with the grant, the same scatter ends early");
  const granted = await openPinned([IID_LIVE, IID_CORPSE]);
  const armed = pinnedLivenessProbe(granted.nc, {
    space: SPACE, endpoint: MANAGER_ENDPOINT, caller: granted.caller,
    pinned: new Set([IID_LIVE, IID_CORPSE]), probeDeadlineMs: 4_000, report: (l) => violations.push(l),
  });
  const svcArmed = await resolveService(granted.nc, SPACE, MANAGER_ENDPOINT, granted.caller, { deadlineMs: 8_000 });
  const tArmed = Date.now();
  const rArmed = await scatterCommand(granted.nc, SPACE, svcArmed, "ps", undefined, { deadlineMs: 3_000, probeLiveness: armed.probeLiveness });
  const armedMs = Date.now() - tArmed;
  check("WITH it, the gather ends as soon as the corpse is accounted for", armedMs < 1_000 && rArmed.missing.includes(IID_CORPSE), { armedMs, blindMs, missing: rArmed.missing });
  check("and no permission violation was raised on the granted connection", violations.every((v) => !v.includes(granted.caller.actor)), violations);

  console.log("6. one refusal is ONE instance's refusal, even when another frozen id is its prefix");
  // FOUND BY REVIEW, and it is a wrong ANSWER rather than a slow one. A lifecycle token is
  // `[a-z0-9]{26,32}`, so one frozen id can be a strict prefix of another; attribution used to test
  // whether the refused subject CONTAINED an id, and a single refusal on the longer rail was then
  // charged to both. The operator is told the CLI could not ask about a manager it never published
  // for, and that manager's row reads `probe-refused` on evidence from someone else's rail.
  //
  // The ids are FABRICATED and pinned in the credential, not registered: what is under test is the
  // attribution of a broker refusal to a rail, which needs no instance behind it. The credential
  // carries the SHORTER id's rail and not the longer one's, so the broker refuses exactly one probe
  // and the shorter id's own probe can still be answered - by the broker, with the no-responders
  // verdict its empty rail earns.
  const PREFIX_ID = "p".repeat(26);
  const LONGER_ID = `${PREFIX_ID}9`;
  const pairConn = await openPinned([PREFIX_ID]);
  const pairViolations: string[] = [];
  const pair = pinnedLivenessProbe(pairConn.nc, {
    space: SPACE, endpoint: MANAGER_ENDPOINT, caller: pairConn.caller,
    pinned: new Set([PREFIX_ID, LONGER_ID]), probeDeadlineMs: 3_000, report: (l) => pairViolations.push(l),
  });
  await pair.probeLiveness(LONGER_ID);
  check("the refusal of the LONGER id produces exactly ONE violation line, not one per id inside it",
    pairViolations.length === 1, pairViolations);
  check("...attributed to the instance whose rail was actually refused", pairViolations[0]?.includes(`instance ${LONGER_ID}:`), pairViolations);
  check("...and that id's row says probe-refused (the attribution happened at all)", pair.livenessOf(LONGER_ID) === "probe-refused", pair.livenessOf(LONGER_ID));
  const prefixVerdict = await pair.probeLiveness(PREFIX_ID);
  check("THE POINT: the id that is a PREFIX of the refused one keeps its own verdict, from its own rail",
    prefixVerdict === "gone" && pair.livenessOf(PREFIX_ID) === "gone", { prefixVerdict, row: pair.livenessOf(PREFIX_ID), pairViolations });

  console.log("7. an unpinned spawn's census asks the broker the same question, so the corpse costs no deadline");
  // The live manager has no agent application, so it keeps off the class queue and no manager takes
  // the launch. Asking the corpse for its status waited out a 10 s describe and hid that reason.
  const census = await openPinned([IID_LIVE, IID_CORPSE]);
  const censusAuth = { creds: census.creds, epCaller: census.caller };
  check("managerRailGone affirms the corpse gone", await managerRailGone(SPACE, SERVERS, censusAuth, IID_CORPSE));
  check("...and never calls a live manager gone", !(await managerRailGone(SPACE, SERVERS, censusAuth, IID_LIVE)));
  // A live manager never answers the probe, so the census stops it once the manager's own status is in.
  const settled = new AbortController();
  const abortedAt = performance.now();
  setTimeout(() => settled.abort(), 100);
  const abortedVerdict = await managerRailGone(SPACE, SERVERS, censusAuth, IID_LIVE, settled.signal);
  const abortedMs = performance.now() - abortedAt;
  check("...and an aborted probe of a live manager settles false at once, not at its 5 s budget", !abortedVerdict && abortedMs < 2_000, { abortedVerdict, abortedMs });
  const spawnedAt = performance.now();
  const unpinned = await cli(["spawn", "nobody", "-d", "--json", "--space", SPACE]);
  const spawnMs = performance.now() - spawnedAt;
  let refusal: { error?: { code?: string; message?: string }; warnings?: { code: string; message: string }[] } | undefined;
  try { refusal = JSON.parse(unpinned.stdout); } catch { /* reported below */ }
  check("an unpinned spawn skips the corpse without waiting out its 10 s describe, names it in a warning and gives the reason the live manager reports",
    spawnMs < 10_000 && unpinned.status === 2 && refusal?.error?.code === "DEPENDENCY_UNAVAILABLE" && typeof refusal.error.message === "string" && refusal.error.message.startsWith(`no manager of yours takes unpinned launches: none that answered has an agent application installed (manager ${IID_LIVE} on host `) && refusal.error.message.endsWith("); nothing was launched")
      && Boolean(refusal.warnings?.some((w) => w.code === "MANAGER_SILENT" && w.message.startsWith(`manager ${IID_CORPSE} was skipped: its registration is stale`))),
    { spawnMs, status: unpinned.status, out: unpinned.stdout.slice(0, 900), err: unpinned.stderr.slice(-600) });

  console.log("8. ps names a removal that works on this space, resolves only its commands, and the legacy spelling refuses without its usage");
  const psCommands = scatterResolveCommands("ps", true);
  const barePsCommands = scatterResolveCommands("ps", false);
  const statusCommands = scatterResolveCommands("status", true);
  check("multi-manager ps resolves only ps and optional status closures instead of the manager's full contract surface",
    psCommands.length === 2 && psCommands[0] === "ps" && psCommands[1] === "status" &&
      barePsCommands.length === 1 && barePsCommands[0] === "ps" &&
      statusCommands.length === 1 && statusCommands[0] === "status",
    { psCommands, barePsCommands, statusCommands });
  const ps = await cli(["ps", "--space", SPACE]);
  check("ps lists the corpse as stale and names endpoint deregister from this space's own root",
    ps.status === 4 && ps.stdout.includes(`remove the record from this space's own root: \`cotal endpoint deregister manager ${IID_CORPSE} --yes\``), { status: ps.status, out: ps.stdout.slice(-700) });
  const retryEnv = { PATH: join(dir, "no-global-cli") };
  for (const flags of [[], ["--slots"]]) {
    const trace = join(dir, flags.length ? "slots-freeze" : "ps-freeze"), bucket = recordsBucket(SPACE);
    const timeout = await cli(["ps", ...flags, "--space", SPACE, "--server", SERVERS, "--json"], {
      ...retryEnv, NODE_OPTIONS: `--import=${fault}`,
      SMOKE_FREEZE_TRACE: trace, SMOKE_FREEZE_SUBJECT: `$JS.API.STREAM.INFO.KV_${bucket}`, SMOKE_FREEZE_FILTER: `$KV.${bucket}.svc.manager.*.spec`,
    });
    let report: { outcome?: string; target?: { space?: string }; result?: unknown; error?: { code?: string; message?: string; remedy?: string; cause?: { code?: string } } } | undefined;
    try { report = JSON.parse(timeout.stdout); } catch { /* reported below */ }
    const copy = /^retry (`+)(.+)\1 once the broker's registry responds$/.exec(report?.error?.remedy ?? "")?.[2];
    const retry = copy && await new Promise<{ status: number | string; out: string }>(resolve => {
      exec(copy, { cwd: rootLive, env: { ...cliEnv, ...retryEnv }, timeout: 45_000 }, (error, out) => resolve({ status: error?.code ?? 0, out }));
    });
    const view = retry && retry.status === 4 ? JSON.parse(retry.out) : undefined;
    check(`the second registry freeze timeout is unavailable and its printed ${flags.length ? "slots" : "ps"} retry reads the same Manager`,
      timeout.status === 2 && existsSync(trace) && readFileSync(trace, "utf8") === "forwarded\nunanswered\n" &&
      report?.outcome === "refused" && report.target?.space === SPACE && report.result === null &&
      report.error?.code === "TARGET_UNAVAILABLE" && report.error.cause?.code === "failed-precondition" &&
      /registry.*unreadable.*timeout/.test(report.error.message ?? "") &&
      copy?.endsWith(` ps ${flags.length ? "--slots " : ""}--json --space ${SPACE} --server ${SERVERS}`) === true &&
      view?.target?.space === SPACE && view.result?.kind === (flags.length ? "slots" : "seats") &&
      view.result.managers.some((row: { instanceId: string; state: string }) => row.state === "answered" && row.instanceId === IID_LIVE),
      { exit: timeout.status, code: report?.error?.code, remedy: report?.error?.remedy });
  }
  const intake = await openTelemetryIntake();
  try {
    const trace = join(dir, "ps-frozen-instance"), key = `svc.manager.${IID_LIVE}.spec`;
    const timedOut = await cli(["ps", "--space", SPACE, "--server", SERVERS, "--json"], {
      SMOKE_FREEZE_TRACE: trace, SMOKE_FREEZE_SUBJECT: `$JS.API.STREAM.MSG.GET.KV_${bucket}`,
      SMOKE_FREEZE_FIELD: "last_by_subj", SMOKE_FREEZE_FILTER: `$KV.${bucket}.${key}`,
      DO_NOT_TRACK: "0", COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intake.url,
    }, fault);
    const report = JSON.parse(timedOut.stdout);
    check("a timed-out second freeze leader read names the affected registry key locally",
      timedOut.status === 2 && report.outcome === "refused" && report.target?.space === SPACE && report.result === null &&
      report.error?.code === "TARGET_UNAVAILABLE" && report.error?.cause?.code === "failed-precondition" &&
      report.error?.message?.includes(key) && readFileSync(trace, "utf8") === "forwarded\nunanswered\n", { status: timedOut.status, code: report.error?.code });
    await intake.waitForCommand();
    const events = intake.received.filter(event => event.event === "command"), [event] = events;
    const privateFree = !JSON.stringify(event ?? {}).includes(IID_LIVE);
    check("a roster registry timeout sends a fixed diagnostic without the Manager instance id",
      events.length === 1 && event?.command === "ps" && event.exitCode === 2 && event.outcome === "refused" &&
      event.errorCode === "TARGET_UNAVAILABLE" && event.errorMessage === "the Manager registry read timed out" &&
      event.errorStack === null && privateFree, { count: events.length, code: event?.errorCode, privateFree });
  } finally { await new Promise<void>(resolve => intake.server.close(() => resolve())); }
  const partialIntake = await openTelemetryIntake();
  try {
    for (const [kind, verb, ...args] of [["seats", "ps"], ["slots", "ps", "--slots"], ["agent", "status", "manager"]] as const) {
      const before = partialIntake.received.length;
      const partial = await cli([verb, ...args, "--space", SPACE, "--server", SERVERS, "--json"], {
        DO_NOT_TRACK: "0", COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: partialIntake.url,
      });
      const report = JSON.parse(partial.stdout);
      const managers = report.result?.managers as { instanceId: string; state: string }[] | undefined;
      check(`a partial ${kind} roster still names the answering and stale Managers locally`,
        partial.status === 4 && report.outcome === "partial" && report.error?.code === "OPERATION_PARTIAL" && report.result?.kind === kind &&
        managers?.some(row => row.instanceId === IID_LIVE && row.state === "answered") === true &&
        managers.some(row => row.instanceId === IID_CORPSE && row.state === "silent"), { exit: partial.status, code: report.error?.code });
      await partialIntake.waitForCommand(before);
      const events = partialIntake.received.slice(before).filter(row => row.event === "command"), [event] = events;
      check(`a partial ${kind} roster records a fixed diagnostic without Manager details`,
        events.length === 1 && event?.command === verb && event.outcome === "error" && event.exitCode === 4 &&
        event.errorCode === "OPERATION_PARTIAL" && event.errorStack === null && event.errorMessage === "the Manager roster read was incomplete" &&
        ![IID_LIVE, IID_CORPSE, SPACE, SERVERS].some(detail => JSON.stringify(events).includes(detail)),
        { events: events.length, code: event?.errorCode, blank: event?.errorMessage === null });
    }
  } finally { await new Promise<void>(resolve => partialIntake.server.close(() => resolve())); }
  const noLauncher = { PATH: join(dir, "empty-path") };
  mkdirSync(noLauncher.PATH);
  const slotRead = await cli(["ps", "--slots", "--space", SPACE, "--server", SERVERS, "--json"], noLauncher);
  const slotReport = JSON.parse(slotRead.stdout);
  const next = /read one manager with `([^`]+)`/.exec(slotReport.error?.remedy ?? "")?.[1].replace("<instance>", IID_LIVE);
  const [file, ...args] = next ? execWords(next) : [];
  let view: { result?: { kind?: string }; target?: { managerInstanceId?: string; space?: string } } | undefined;
  if (file) try {
    const pinned = await promisify(execFile)(file, args, { cwd: rootLive, env: { ...cliEnv, ...noLauncher }, timeout: 45_000 });
    view = JSON.parse(pinned.stdout);
  } catch { /* a missing launcher or a non-JSON answer fails the assertion below */ }
  check("the partial JSON slot read's printed retry works off PATH and reads the answering manager at the same broker",
    slotRead.status === 4 && args.includes(SERVERS) && view?.result?.kind === "slots" && view.target?.space === SPACE && view.target.managerInstanceId === IID_LIVE);
  const legacy = await cli(["deregister-instance", "--instance", IID_CORPSE]);
  check("deregister-instance refuses naming endpoint deregister and the static authority it needs, and prints no usage after it",
    legacy.status === 1 && legacy.stderr.includes("the legacy deregistration spelling no longer executes") && legacy.stderr.includes("cotal endpoint deregister <class> <full-instance-id>") &&
      legacy.stderr.includes("which needs a static space's signing authority or the user-auth space's governing removal authority; an open space has no native registration authority") && !/^(Usage|Options)$/m.test(legacy.stderr), legacy.stderr);

  console.log("9. with every registered manager gone, an unpinned launch's describe draws no answer and nothing is sent");
  // The live manager now crashes the same way, so the registry lists two managers and neither answers.
  (live as unknown as MgrPriv).leaseStopping = true;
  await ((live as unknown as MgrPriv).servePlane.serviceServe as { nc: NatsConnection }).nc.close();
  await wait(500);
  const unanswered = await cli(["spawn", "nobody", "-d", "--json", "--space", SPACE]);
  let silent: { target?: { requestId?: string }; error?: { code?: string; message?: string } } | undefined;
  try { silent = JSON.parse(unanswered.stdout); } catch { /* reported below */ }
  check("the spawn refuses TARGET_UNAVAILABLE, exit 2, saying the launch was not sent, with no request id",
    unanswered.status === 2 && silent?.error?.code === "TARGET_UNAVAILABLE" && silent.error.message === "no manager answered, so the launch was not sent and nothing was launched" && silent.target?.requestId === undefined,
    { status: unanswered.status, out: unanswered.stdout.slice(0, 900), err: unanswered.stderr.slice(-600) });
  // This folder's own stack records a running manager. The request waits on the queue all managers
  // share, so nothing shows that this one is the silent one.
  recordMesh({ space: SPACE, server: SERVERS, root: rootLive, mode: "auth", origin: "up", ts: new Date().toISOString() });
  const ownManager = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "supervise"], { stdio: "ignore" });
  const releaseOwn = teardownOnSignal(ownManager);
  const ownPidfile = canonicalLocalProcessPath(MANAGER_PIDFILE, { root: rootLive, space: SPACE });
  writeFileSync(ownPidfile, String(ownManager.pid));
  const shared = await cli(["spawn", "nobody", "-d", "--json", "--space", SPACE]);
  let sharedReply: { error?: { code?: string; message?: string; remedy?: string } } | undefined;
  try { sharedReply = JSON.parse(shared.stdout); } catch { /* reported below */ }
  check("with a manager of this folder running, the unanswered spawn names no process and advises no kill",
    shared.status === 2 && sharedReply?.error?.code === "TARGET_UNAVAILABLE" && sharedReply.error.message === "no manager answered, so the launch was not sent and nothing was launched" &&
      sharedReply.error.remedy?.includes("--on <instance>") === true && !shared.stdout.includes("kill") && !shared.stdout.includes(`pid ${ownManager.pid}`),
    { status: shared.status, out: shared.stdout.slice(0, 900), err: shared.stderr.slice(-600) });
  const roster = await cli(["ps", "--json", "--space", SPACE]);
  let rosterReply: { error?: { code?: string; message?: string; remedy?: string } } | undefined;
  try { rosterReply = JSON.parse(roster.stdout); } catch { /* reported below */ }
  check("ps names no process for the same silence, advises no kill and points to status",
    roster.status === 2 && rosterReply?.error?.code === "TARGET_UNAVAILABLE" && rosterReply.error.message === "no manager answered, so no agents were listed" &&
      rosterReply.error.remedy?.includes(`status --space ${SPACE}`) === true && !roster.stdout.includes("kill") && !roster.stdout.includes(`pid ${ownManager.pid}`),
    { status: roster.status, out: roster.stdout.slice(0, 900), err: roster.stderr.slice(-600) });
  rmSync(ownPidfile, { force: true });
  ownManager.kill("SIGKILL");
  releaseOwn();

  console.log("10. stopped local broker: deregistration refuses and tells the operator where to restart");
  recordMesh({ space: SPACE, server: SERVERS, root: rootCorpse, mode: "auth", origin: "up", ts: new Date().toISOString() });
  const deregister = ["endpoint", "deregister", "manager", IID_CORPSE, "--space", SPACE];
  const override = await cli([...deregister, "--server", `nats://127.0.0.1:${await pickFreePort()}`, "--yes", "--plain"]);
  check("a failed --server override does not tell the operator to restart the running recorded broker",
    override.status === 2 && override.stderr.includes("TARGET_UNAVAILABLE") && !override.stderr.includes("cotal up"), override);
  await live.stop();
  live = undefined;
  await corpse.stop();
  corpse = undefined;
  await new Promise<void>((resolve) => { srv.once("exit", () => resolve()); srv.kill("SIGTERM"); });
  const stopped = await cli([...deregister, "--yes", "--json"]);
  const stoppedReceipt = JSON.parse(stopped.stdout) as { outcome?: string; target?: { instanceId?: string }; error?: { code?: string; message?: string; remedy?: string } };
  check("a stopped recorded broker refuses before deletion and names the quoted project restart and exact registration",
    stopped.status === 2 && stoppedReceipt.outcome === "refused" && stoppedReceipt.target?.instanceId === IID_CORPSE && stoppedReceipt.error?.code === "TARGET_UNAVAILABLE" &&
    stoppedReceipt.error.message?.includes(`no mesh running at ${SERVERS}`) === true && stoppedReceipt.error.message.includes(rootCorpse) && stoppedReceipt.error.message.includes("no record deletion was attempted") &&
    stoppedReceipt.error.remedy?.includes(`\`cd '${rootCorpse}'\` and run \`cotal up\``) === true && stoppedReceipt.error.remedy.includes("recheck this exact registration"), stopped);
  const preview = await cli([...deregister, "--dry-run", "--plain"]);
  check("deregistration preview still works offline without suggesting a restart",
    preview.status === 0 && preview.stdout.includes("No connection or deletion was attempted by this preview") && !preview.stdout.includes("cotal up"), preview);
} finally {
  for (const nc of conns) { try { await nc.drain(); } catch { /* ignore */ } }
  await live?.stop().catch(() => {});
  for (const k of kids) { try { k.kill("SIGKILL"); } catch { /* best effort */ } }
  await wait(200);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker?.();
}

const counted = pass + fail;
if (counted !== EXPECTED_CELLS) {
  console.log(`  ✗ FAIL: expected ${EXPECTED_CELLS} cells, ran ${counted} - a cell that stops running stops guarding`);
  fail++;
}
console.log(`\n${fail === 0 ? "SCATTER PINNED PROBE SMOKE OK ✅" : "SCATTER PINNED PROBE SMOKE FAILED"}  (${pass} passed, ${fail} failed, ${EXPECTED_CELLS} expected)`);
process.exit(fail === 0 ? 0 : 1);
