/**
 * `cotal who` and `cotal whoami` on the structured output contract, against a broker this suite owns.
 * Real agents register presence with harness, model and host metadata; the CLI child reads them with
 * its own one-shot credential. Covers the default, `--waiting` and `--all` filters, the rich and
 * plain reports, the managed column with no manager present and with a manager that does not answer
 * (a partial read, exit 4), a credential that may not read the roster, and `whoami` for a signer, an
 * open mesh, an unregistered `--server` (unknown, partial, also from the space's own folder), a
 * `--creds` file of each fixed profile, and each user-auth grant state (the last through a stub
 * provider, in process).
 *
 * Isolation: every CLI child gets a sandboxed HOME / XDG_CONFIG_HOME / TMPDIR / COTAL_HOME, and
 * inherited COTAL_* is stripped.
 *
 * Run: pnpm smoke:who-roster
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { encodeUser } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  CotalEndpoint,
  channelBucket,
  PLUGIN_CHANNEL_ROOT,
  createSpaceAuth,
  credsClaims,
  credsFromJwt,
  isPublishPermissionDenied,
  isReachable,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  presenceBucket,
  provisionAgent,
  probeConnect,
  readChannelRegistry,
  registry,
  seedChannelRegistry,
  serverConfig,
  setupSpaceStreams,
} from "@cotal-ai/core";
import { createSuite, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal, teardownPathOnSignal } from "@cotal-ai/smoke-kit";
import { agentGrants, authDir, recordMesh, recordPreparedSpace, saveSpaceAuth, setCurrent, userAuthStateDir } from "@cotal-ai/workspace";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
import { openTelemetryIntake } from "./_telemetry-intake.js";

const BIN = join(import.meta.dirname, "..", "..", "..", "bin", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}
const { check, finish } = createSuite();
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Row = { name: string; kind: string; sessionKind?: string | null; status: string; activity: string | null; condition: { code: string } | null; harness: string | null; model: string | null; host: string | null; managed: boolean | null; attention: string | null };
type Envelope = {
  outcome: string;
  completeness: string;
  command: string;
  target: { space: string; scope?: string; root?: string };
  result: { kind: string; server?: string | null; view?: string; managers?: string; hidden?: number; items?: Row[]; identity?: { kind: string; principal: string | null; owner?: string | null; actor?: string | null; subject?: string | null; grant: string | null }; read?: unknown; post?: unknown; dms?: boolean | string | null; capabilities?: unknown; space?: string | null; profile?: string | null; principal?: string | null; lifecycleUid?: string | null; expired?: boolean } | null;
  warnings: { code: string; message: string }[];
  error?: { code: string; message: string; remedy?: string };
};

const space = `whosmoke-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const urlUser = `synthetic-user-${randomUUID()}`;
const urlPassword = `synthetic-password-${randomUUID()}`;
const urlToken = `synthetic-token-${randomUUID()}`;
const controlServer = "wss://127.0.0.1:1/route\u001b]0;cotal-fixture-title\u0007\u202e";
const controlDisplay = "wss://127.0.0.1:1/route\\u001b]0;cotal-fixture-title\\u0007\\u202e";
const urlCases = [
  { label: "password", space: "url-password", server: `nats://${urlUser}:${urlPassword}@127.0.0.1:1`, shown: "nats://127.0.0.1:1" },
  { label: "token", space: "url-token", server: `nats://${urlToken}@127.0.0.1:1`, shown: "nats://127.0.0.1:1" },
  { label: "bare address", space: "url-bare", server: `${urlUser}:${urlPassword}@127.0.0.1:1`, shown: "127.0.0.1:1" },
  { label: "multiple addresses", space: "url-multiple", server: `nats://${urlUser}:${urlPassword}@127.0.0.1:1,nats://${urlToken}@127.0.0.1:2`, shown: "nats://127.0.0.1:1,nats://127.0.0.1:2" },
  { label: "query", space: "url-query", server: `wss://127.0.0.1:1/mesh?access_token=${urlToken}`, shown: "wss://127.0.0.1:1/mesh" },
  { label: "fragment", space: "url-fragment", server: `nats://127.0.0.1:1#${urlToken}`, shown: "nats://127.0.0.1:1" },
  { label: "invalid address", space: "url-invalid", server: `nats://${urlUser}:${urlPassword}@[invalid`, shown: null },
  { label: "protocol-relative address", space: "url-relative", server: `//${urlUser}:${urlPassword}@127.0.0.1:1`, shown: null },
  { label: "empty-host path", space: "url-empty-host", server: `nats:////${urlUser}:${urlPassword}@127.0.0.1:1`, shown: null },
  { label: "bare path", space: "url-bare-path", server: `/${urlUser}:${urlPassword}@127.0.0.1:1`, shown: null },
  { label: "TCP path", space: "url-tcp-path", server: `nats://127.0.0.1:1/${urlUser}:${urlPassword}@host`, shown: null },
  { label: "TLS path", space: "url-tls-path", server: `tls://127.0.0.1:1/${urlUser}:${urlPassword}@host`, shown: null },
  { label: "missing scheme slashes", space: "url-scheme-slashes", server: `nats:/${urlUser}:${urlPassword}@127.0.0.1:1`, shown: null },
  { label: "unsupported scheme", space: "url-http", server: `http://${urlUser}:${urlPassword}@127.0.0.1:1/`, shown: null },
  { label: "missing host", space: "url-missing-host", server: `nats://?auth=${urlToken}`, shown: null },
  { label: "TLS address", space: "url-tls", server: "tls://127.0.0.1:1", shown: "tls://127.0.0.1:1" },
  { label: "WebSocket route", space: "url-ws-route", server: "ws://127.0.0.1:1/mesh", shown: "ws://127.0.0.1:1/mesh" },
  { label: "bare IPv6 address", space: "url-ipv6", server: "[::1]:1", shown: "[::1]:1" },
  { label: "WebSocket route controls", space: "url-ws-controls", server: controlServer, shown: controlDisplay },
];
const redactUrlMarkers = (text: string): string => [urlUser, urlPassword, urlToken]
  .reduce((value, marker) => value.replaceAll(marker, "<redacted-synthetic-marker>"), text)
  .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

// Every scratch root below holds a creds file, and a creds path that crosses a symlink is refused:
// another local writer could repoint the link. On macOS `tmpdir()` is under `/var/folders` and
// `/var` is a symlink to `/private/var`, so the suite resolves the physical root once, which is the
// remedy the refusal itself names. No effect where `tmpdir()` is already physical.
const tmpRoot = realpathSync(tmpdir());

const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const storeDir = mkdtempSync(join(tmpRoot, SMOKE_BROKER_TOKEN));
writeFileSync(join(storeDir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(storeDir, "js") }));
const broker = spawn("nats-server", ["-c", join(storeDir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, storeDir);

// Recovery must reach an auth-required address with no other space registered there.
// Sharing the roster broker instead exercises the resolver's valid address-conflict refusal.
const recoveryPort = await pickFreePort();
const recoveryServers = `nats://127.0.0.1:${recoveryPort}`;
const recoveryStoreDir = mkdtempSync(join(tmpRoot, SMOKE_BROKER_TOKEN));
writeFileSync(join(recoveryStoreDir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: recoveryPort, storeDir: join(recoveryStoreDir, "js") }));
const recoveryBroker = spawn("nats-server", ["-c", join(recoveryStoreDir, "server.conf")], { stdio: "ignore" });
const releaseRecoveryBroker = teardownOnSignal(recoveryBroker, recoveryStoreDir);

const home = mkdtempSync(join(tmpRoot, "cotal-who-home-"));
const releaseHome = teardownPathOnSignal(home);
mkdirSync(join(home, ".cotal"), { recursive: true });
const xdg = join(home, "xdg");
mkdirSync(xdg);
const meshRoot = join(home, "mesh-root");
mkdirSync(join(meshRoot, ".cotal"), { recursive: true });
const openRoot = join(home, "open-root");
mkdirSync(join(openRoot, ".cotal"), { recursive: true });
const shell = join(home, "shell");
mkdirSync(join(shell, ".cotal"), { recursive: true });

const cleanEnv: NodeJS.ProcessEnv = { ...process.env, DO_NOT_TRACK: "1" };
for (const key of Object.keys(cleanEnv)) if (key.startsWith("COTAL_") || key === "FORCE_COLOR" || key === "NO_COLOR") delete cleanEnv[key];
const isolatedEnv: NodeJS.ProcessEnv = { ...cleanEnv, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, TMPDIR: home, COTAL_HOME: join(home, ".cotal"), XDG_CONFIG_HOME: xdg, COTAL_SKIP_CONNECTOR_SEED: "1" };

const run = (args: string[], extra: NodeJS.ProcessEnv = {}, preload?: string, timeoutMs = 120_000, cwd = shell): Promise<{ status: number; stdout: string; stderr: string; envelope?: Envelope }> =>
  new Promise((resolve) => {
    execFile(process.execPath, [...(preload ? ["--import", pathToFileURL(preload).href] : []), BIN, ...args], { cwd, env: { ...isolatedEnv, ...extra }, timeout: timeoutMs }, (err, stdout, stderr) => {
      const lines = stdout.split("\n").filter(Boolean);
      const envelope = lines.length === 1 && lines[0]!.startsWith("{") ? (JSON.parse(lines[0]!) as Envelope) : undefined;
      resolve({ status: err && typeof err.code === "number" ? err.code : err ? 1 : 0, stdout, stderr, envelope });
    });
  });
const shown = (r: { status: number; stdout: string; stderr: string }) => ({ status: r.status, stdout: r.stdout.slice(0, 1200), stderr: r.stderr.slice(0, 600) });
const rowsOf = (r: { envelope?: Envelope }) => Object.fromEntries((r.envelope?.result?.items ?? []).map((row) => [row.name, row]));

function probeTraceResult(read: Awaited<ReturnType<typeof run>>, trace: string) {
  return {
    status: read.status,
    code: read.envelope?.error?.code,
    stderrBytes: Buffer.byteLength(read.stderr),
    trace: existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as unknown) : [],
  };
}

function probeTraceLine(value: ReturnType<typeof probeTraceResult> & { format?: string; attempt?: number }): string {
  return `WHO_PROBE_TRACE ${JSON.stringify(value)}`;
}

const endpoints: CotalEndpoint[] = [];
let provisioner: CotalEndpoint | undefined;
try {
  let ready = false;
  for (let i = 0; i < 50 && !ready; i++) {
    ready = await isReachable(servers);
    if (!ready) await wait(100);
  }
  check("control: the owned broker is ready", ready, servers);
  let recoveryReady = false;
  for (let i = 0; i < 50 && !recoveryReady; i++) {
    recoveryReady = await isReachable(recoveryServers);
    if (!recoveryReady) await wait(100);
  }
  check("control: the separate owned auth recovery broker is ready", recoveryReady, recoveryServers);
  const provisionerCreds = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers, space, creds: provisionerCreds });
  await seedChannelRegistry({ servers, space, creds: provisionerCreds, file: { channels: { general: {} } } });
  saveSpaceAuth(authDir(meshRoot), auth);
  const openServer = `nats://127.0.0.1:${await pickFreePort()}`;
  const priorHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = isolatedEnv.COTAL_HOME;
  try {
    recordMesh({ space, server: servers, root: meshRoot, mode: "auth", origin: "manual", ts: new Date().toISOString() });
    recordMesh({ space: "openmesh", server: openServer, root: openRoot, mode: "open", origin: "manual", ts: new Date().toISOString() });
    for (const entry of urlCases)
      recordMesh({ space: entry.space, server: entry.server, root: openRoot, mode: "open", origin: "manual", ts: new Date().toISOString() });
    recordMesh({ space: "url-auth-recovery", server: `nats://${urlUser}:${urlPassword}@127.0.0.1:${recoveryPort}`, root: openRoot, mode: "open", origin: "manual", ts: new Date().toISOString() });
    setCurrent(space);
  } finally {
    if (priorHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = priorHome;
  }
  provisioner = new CotalEndpoint({ space, servers, creds: provisionerCreds, card: { name: "who-provisioner", kind: "endpoint" }, consume: false, watchPresence: false, registerPresence: false });
  await provisioner.start();

  /** One participant on the roster under its own provisioned credential. */
  const join_ = async (name: string, card: { role?: string; kind: "agent" | "endpoint"; meta?: Record<string, string> }) => {
    const identity = newIdentity();
    const lifecycleUid = mintLifecycleUid();
    const creds = await provisionAgent(provisioner!, auth, identity, { lifecycleUid, ...(card.role ? { role: card.role } : {}), subscribe: [], allowSubscribe: [] });
    const ep = new CotalEndpoint({ space, servers, creds, lifecycleUid, card: { name, id: identity.id, ...card }, channels: [], heartbeatMs: 500, ttlMs: 10_000 });
    ep.on("error", () => {});
    await ep.start();
    endpoints.push(ep);
    return ep;
  };
  const alice = await join_("alice", { role: "builder", kind: "agent", meta: { connector: "claude-code", model: "opus-test", host: "box-a" } });
  const bob = await join_("bob", { role: "reviewer", kind: "agent", meta: { connector: "jcode", model: "glm-test", host: "box-b" } });
  const carol = await join_("carol", { kind: "agent" });
  await join_("logger", { role: "logger", kind: "endpoint" });
  const idle = await run(["who", "--all", "--json"]);
  check("the unfiltered roster lists the idle agent", idle.status === 0 && rowsOf(idle).alice?.status === "idle", shown(idle));
  for (const [flags, label] of [[[], "agents"], [["--all"], "participants"]] as const) {
    const empty = await run(["who", ...flags, "--waiting", "--plain"]);
    check(`--waiting reports no matching ${label} when everyone is idle`,
      empty.status === 0 && empty.stderr === "" && empty.stdout.includes(`no ${label} match --waiting in ${space}`) &&
      !empty.stdout.includes(`no ${label} present`) && !empty.stdout.includes("alice/builder"), shown(empty));
  }
  await alice.setStatus("working");
  await bob.setStatus("waiting");
  await bob.setActivity("reviewing the change");
  await carol.setCondition({ code: "auth", source: "harness", since: Date.now() });
  await wait(1_000);

  // ── the default roster ──────────────────────────────────────────────────────────────────────────
  const json = await run(["who", "--json"]);
  const env = json.envelope;
  const rows = rowsOf(json);
  check("who --json is one complete ok envelope", json.status === 0 && env?.outcome === "ok" && env.completeness === "complete" && env.command === "who", shown(json));
  check("its target names the selected space and the agents scope", env?.target.space === space && env.target.scope === "agents", env?.target);
  check("every agent is listed and the infrastructure endpoint is not", Object.keys(rows).sort().join() === "alice,bob,carol" && env?.result?.hidden === 1, Object.keys(rows));
  check("the CLI's own one-shot endpoint is not on the roster", !Object.keys(rows).some((n) => n === "who"), Object.keys(rows));
  check("harness, model and host come from the presence metadata", rows.alice?.harness === "claude-code" && rows.alice.model === "opus-test" && rows.alice.host === "box-a" && rows.carol?.harness === null, rows.alice);
  check("status, activity and condition are each row's own", rows.alice?.status === "working" && rows.bob?.status === "waiting" && rows.bob.activity === "reviewing the change" && rows.carol?.condition?.code === "auth", { alice: rows.alice, bob: rows.bob, carol: rows.carol });
  check("with no manager on the roster, no seat is managed and nothing is asked", env?.result?.managers === "none-present" && Object.values(rows).every((r) => r.managed === false), env?.result);
  check("--json writes nothing on stderr", json.stderr === "", json.stderr);

  // Real CLI children read the owned broker while a test-only preload holds or fails their live
  // KV iterators. Presence state is computed by core, not supplied by a fake endpoint or view.
  const faultPreload = join(home, "who watch # fault.mjs");
  writeFileSync(faultPreload, `import ${JSON.stringify(new URL("./fixtures/who-watch-fault.mjs", import.meta.url).href)};`);
  for (const [fault, code] of [["unpopulated", "ROSTER_INCOMPLETE"], ["stale", "ROSTER_STALE"], ["error", "ROSTER_ERROR"]] as const) {
    const trace = join(home, `who-${fault}.json`);
    const read = await run(["who", "--json"], { SMOKE_WHO_WATCH_FAULT: fault, SMOKE_WHO_WATCH_TRACE: trace }, faultPreload);
    const observed = existsSync(trace) ? JSON.parse(readFileSync(trace, "utf8")) as { fault: string; events: string[] } : undefined;
    check(`a live ${fault} roster is partial with ${code} and exit 4`,
      observed?.fault === fault && observed.events.some((e) => e.startsWith("observed ")) && read.status === 4 &&
      read.envelope?.outcome === "partial" && read.envelope.completeness === "partial" &&
      read.envelope.warnings.some((w) => w.code === code), { observed, ...shown(read) });
    const rows = Object.values(rowsOf(read));
    check(`a ${fault} roster cannot rule out managers for the seats it saw`,
      read.envelope?.result?.managers === "unread" && (fault === "unpopulated" ? rows.length === 0 : rows.length > 0 && rows.every((row) => row.managed === null)), shown(read));
  }
  const presenceIntake = await openTelemetryIntake();
  const partialPlain = await run(["who", "--space", space, "--plain"], { DO_NOT_TRACK: undefined, COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: presenceIntake.url, SMOKE_WHO_WATCH_FAULT: "unpopulated", SMOKE_WHO_WATCH_TRACE: join(home, "partial-plain.json") }, faultPreload)
    .finally(async () => {
      await presenceIntake.waitForCommand();
      await new Promise<void>(resolve => presenceIntake.server.close(() => resolve()));
    });
  const presenceEvents = presenceIntake.received.filter(row => row.event === "command");
  check("an incomplete presence read records a fixed diagnostic without local details", presenceEvents.length === 1 && presenceEvents[0]?.errorCode === "OPERATION_PARTIAL" &&
    presenceEvents[0].errorMessage === "the presence roster could not be read completely" && presenceEvents[0].errorStack === null && !JSON.stringify(presenceIntake.received).includes(space));
  check("a partial roster with no rows does not declare the space empty", partialPlain.status === 4 && partialPlain.stdout.includes("partial roster has no agent rows") && !partialPlain.stdout.includes("no agents present"), shown(partialPlain));

  const diagnosticMarker = "fixture: probe module failed";
  const diagnosticFailure = join(home, "probe-error.mjs");
  writeFileSync(diagnosticFailure, `throw new Error(${JSON.stringify(diagnosticMarker)});`);
  const failedDiagnostic = await run(["--version"], {}, diagnosticFailure);
  const diagnosticResult = probeTraceResult(failedDiagnostic, join(home, "absent-probe-trace.jsonl"));
  check("native probe diagnostics omit a real module error message", failedDiagnostic.status === 1 && failedDiagnostic.stderr.includes(diagnosticMarker) && diagnosticResult.stderrBytes > 0 && !JSON.stringify(diagnosticResult).includes(diagnosticMarker), { status: failedDiagnostic.status, fields: Object.keys(diagnosticResult), stderrBytes: diagnosticResult.stderrBytes });

  const traceControl = join(home, "probe-control.jsonl");
  const traceRead = await run(["--version"], { SMOKE_WHO_PROBE_TRACE: traceControl }, join(import.meta.dirname, "fixtures", "who-probe-trace.mjs"));
  const traceLine = probeTraceLine(probeTraceResult(traceRead, traceControl));
  console.log(traceLine);
  const tracePayload = JSON.parse(traceLine.slice("WHO_PROBE_TRACE ".length)) as ReturnType<typeof probeTraceResult>;
  check("native probe diagnostics preserve nested module records as one JSON line", traceRead.status === 0 && tracePayload.trace.some((record) => typeof record === "object" && record !== null && "kind" in record && record.kind === "module-matched" && "sourceSha256" in record && /^[a-f0-9]{64}$/.test(String(record.sourceSha256))), { status: traceRead.status, traceLine, stderr: traceRead.stderr });

  const waiting = await run(["who", "--waiting", "--json"]);
  check("--waiting keeps the waiting row and the row with a condition", Object.keys(rowsOf(waiting)).sort().join() === "bob,carol" && waiting.envelope?.target.scope === "waiting", Object.keys(rowsOf(waiting)));
  const all = await run(["who", "--all", "--json"]);
  check("--all adds the infrastructure endpoint, with no managed answer", rowsOf(all).logger?.kind === "endpoint" && rowsOf(all).logger?.managed === null && all.envelope?.result?.hidden === 0, rowsOf(all).logger);

  // `endpoints --json` carries the presence values; the report words them.
  const live = await run(["endpoints", "--json"]);
  const liveRows: Record<string, Record<string, unknown>> = Object.fromEntries(((live.envelope?.result?.items ?? []) as unknown as Record<string, unknown>[]).map((row) => [String(row.name), row]));
  const stamp = (v: unknown) => typeof v === "string" && new Date(Date.parse(v)).toISOString() === v;
  check("endpoints --json items carry presence values and no rendered text",
    live.status === 0 && Object.values(liveRows).length > 0 &&
    Object.values(liveRows).every((row) => Object.keys(row).sort().join() === "activeAt,activity,activitySince,condition,id,kind,name,reportedStatus,role,statusSince" && stamp(row.statusSince)) &&
    (liveRows.carol?.condition as { code?: string } | null)?.code === "auth" && liveRows.bob?.activity === "reviewing the change" && stamp(liveRows.bob?.activitySince) && liveRows.alice?.activitySince === null,
    { status: live.status, bob: liveRows.bob, carol: liveRows.carol });
  const livePlain = await run(["endpoints", "--plain"]);
  // The live fixture may outlast the seconds display on a busy host.
  check("the endpoints report words the condition and the ages from those values",
    livePlain.status === 0 && /carol\s.*idle \(auth for \d+[smhd]\) - unchanged for \d+[smhd]\b/.test(livePlain.stdout) &&
    /reviewing the change \(set \d+[smhd] ago\)/.test(livePlain.stdout), shown(livePlain));
  const targetedPresence = await run(["endpoints", "--space", space, "--server", servers, "--plain"]);
  const rosterCommand = /^  (cotal who[^\r\n]*?)(?: {2,}Read the agent roster|$)/m.exec(targetedPresence.stdout)?.[1];
  const rosterRetry = rosterCommand && await run(rosterCommand.split(" ").slice(1));
  check("the live endpoint roster shortcut preserves the space and broker and reads that roster",
    targetedPresence.status === 0 && rosterCommand === `cotal who --plain --space ${space} --server ${servers}` &&
    !!rosterRetry && rosterRetry.status === 0 && rosterRetry.stdout.startsWith(`Mesh: ${space}\n`) && rosterRetry.stdout.includes("bob/reviewer"),
    { presence: shown(targetedPresence), rosterCommand, rosterRetry: rosterRetry && shown(rosterRetry) });

  // Force the watch-backed presence read, and deny the unrelated channel registry at the broker.
  const watcher = join(home, "endpoint-watcher.creds");
  const watchIdentity = newIdentity();
  const { pub, sub } = credsClaims(await mintCreds(auth, watchIdentity, "observer")).nats!;
  const channelStream = `KV_${channelBucket(space)}`;
  const signer = fromSeed(new TextEncoder().encode(auth.account.signingSeed));
  try {
    const jwt = await encodeUser("observer", fromPublic(watchIdentity.id), fromPublic(auth.account.pub), {
      pub: { ...pub, deny: [...(pub?.deny ?? []), `$JS.API.DIRECT.GET.KV_${presenceBucket(space)}`,
        `$JS.API.STREAM.INFO.${channelStream}`, `$JS.API.CONSUMER.CREATE.${channelStream}.>`] }, sub,
    }, { signer, exp: Math.floor(Date.now() / 1000) + 600 });
    writeFileSync(watcher, credsFromJwt(jwt, watchIdentity), { mode: 0o600 });
  } finally { signer.clear(); }
  let channelDenied = false;
  try { await readChannelRegistry({ servers, space, creds: readFileSync(watcher, "utf8"), directGet: true }); }
  catch (error) { channelDenied = isPublishPermissionDenied(error); }
  check("the broker denies the scoped observer's channel registry read", channelDenied);
  const watchTarget = ["--space", space, "--server", servers];
  const watchScope = [...watchTarget, "--creds", watcher];
  const endpointScope = ["endpoints", ...watchScope];
  const healthyWatch = await run([...endpointScope, "--json"]);
  check("endpoints reads a healthy watch as complete", healthyWatch.status === 0 && healthyWatch.envelope?.completeness === "complete" && !!rowsOf(healthyWatch).alice, {
    exit: healthyWatch.status, code: healthyWatch.envelope?.error?.code,
  });
  const whoWatch = await run(["who", ...watchScope, "--json"]);
  check("who returns the authorized roster without channel registry access", whoWatch.status === 0 &&
    whoWatch.envelope?.outcome === "ok" && whoWatch.envelope.completeness === "complete" && whoWatch.envelope.result?.view === "current" && !!rowsOf(whoWatch).alice,
    { exit: whoWatch.status, code: whoWatch.envelope?.error?.code, hasAlice: !!rowsOf(whoWatch).alice });

  const catalog = join(meshRoot, ".cotal", "agents");
  mkdirSync(catalog, { mode: 0o700 });
  writeFileSync(join(catalog, "alice.md"), "---\nname: alice\nsubscribe: []\n---\nFixture only.\n", { mode: 0o600 });
  const personaOverlay = ["personas", "list", "--running", ...watchTarget];
  const ordinaryOverlay = await run(personaOverlay);
  check("the ordinary persona overlay marks the live catalog name as running",
    ordinaryOverlay.status === 0 && /^alice\s+● running$/m.test(ordinaryOverlay.stdout), { exit: ordinaryOverlay.status });
  const scopedOverlay = await run([...personaOverlay, "--creds", watcher]);
  check("the persona overlay marks the authorized agent running without channel registry access",
    scopedOverlay.status === 0 && /^alice\s+● running$/m.test(scopedOverlay.stdout), { exit: scopedOverlay.status });

  for (const [fault, code] of [["unpopulated", "ROSTER_INCOMPLETE"], ["stale", "ROSTER_STALE"], ["error", "ROSTER_ERROR"]] as const) {
    const trace = join(home, `endpoints-${fault}.json`);
    const read = await run([...endpointScope, "--json"], { SMOKE_WATCH_ENDPOINT: "endpoints", SMOKE_WHO_WATCH_FAULT: fault, SMOKE_WHO_WATCH_TRACE: trace }, faultPreload);
    const observed = existsSync(trace) ? JSON.parse(readFileSync(trace, "utf8")) as { fault: string; events: string[] } : undefined;
    const expectedRows = fault === "unpopulated" ? Object.keys(rowsOf(read)).length === 0 : !!rowsOf(read).alice;
    check(`endpoints reports a live ${fault} watch as partial`, observed?.fault === fault && observed.events.some(e => e.startsWith("observed "))
      && expectedRows && read.status === 4 && read.envelope?.outcome === "partial" && read.envelope.completeness === "partial"
      && read.envelope.warnings.some(w => w.code === code) && read.stderr === "", {
        observed: observed?.events.some(e => e.startsWith("observed ")) === true, expectedRows, exit: read.status, completeness: read.envelope?.completeness,
      });
  }
  const partialEndpoints = await run([...endpointScope, "--plain"], {
    SMOKE_WATCH_ENDPOINT: "endpoints", SMOKE_WHO_WATCH_FAULT: "unpopulated", SMOKE_WHO_WATCH_TRACE: join(home, "endpoints-partial-plain.json"),
  }, faultPreload);
  check("a partial endpoints report does not declare the snapshot empty", partialEndpoints.status === 4
    && partialEndpoints.stdout.includes("The partial presence snapshot returned no participant rows.")
    && !partialEndpoints.stdout.includes("No participants in this presence snapshot."), { exit: partialEndpoints.status });

  const plain = await run(["who", "--plain"], { FORCE_COLOR: "1" });
  const rich = await run(["who"], { FORCE_COLOR: "1" });
  check("the plain report is a table with every state word and no ANSI", plain.status === 0 && !/\x1b\[/.test(plain.stdout) && new RegExp(`^Who's here - ${space}\\n {2}Agent\\s+State\\s+Attention`, "m").test(plain.stdout) && /bob\/reviewer\s+waiting/.test(plain.stdout) && /idle \(auth for/.test(plain.stdout), shown(plain));
  check("the plain report adds --all to the same read", plain.stdout.includes("1 infrastructure endpoint is not listed; repeat this command with `--all` to list them"), plain.stdout);
  const waitingPlain = await run(["who", "--space", space, "--server", servers, "--waiting", "--plain"]);
  check("the targeted waiting report replaces the filter without dropping the target", waitingPlain.status === 0 && waitingPlain.stdout.includes("repeat this command with `--all` instead of `--waiting` to list them"), shown(waitingPlain));
  const richText = rich.stdout.replace(/\x1b\[[0-9;]*m/g, "");
  check(
    "the rich report is colored, marks each state and keeps every state word",
    rich.status === 0 && /\x1b\[/.test(rich.stdout) && /● working · progress unknown/.test(richText) && /◐ waiting/.test(richText) && /○ idle \(auth for/.test(richText),
    richText.slice(0, 800),
  );

  // ── a manager on the roster that does not answer: the managed column is unknown, the read partial ─
  await join_("manager", { role: "manager", kind: "endpoint" });
  await wait(800);
  const censusIntake = await openTelemetryIntake();
  const unread = await run(["who", "--json"], { DO_NOT_TRACK: undefined, COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: censusIntake.url })
    .finally(async () => {
      await censusIntake.waitForCommand();
      await new Promise<void>((resolve) => censusIntake.server.close(() => resolve()));
    });
  check("a manager that does not answer makes who partial with exit 4", unread.status === 4 && unread.envelope?.outcome === "partial" && unread.envelope.completeness === "partial" && unread.envelope.error?.code === "OPERATION_PARTIAL", shown(unread));
  const censusEvents = censusIntake.received.filter(row => row.event === "command");
  const censusEvent = censusEvents[0];
  check("who records the unread Manager census without space or stack details", censusEvents.length === 1 && censusEvent?.errorCode === "OPERATION_PARTIAL" &&
    censusEvent?.errorMessage === "the Manager census could not be read during the roster check" && censusEvent?.errorStack === null && !JSON.stringify(censusIntake.received).includes(space),
    { exit: unread.status, code: censusEvent?.errorCode, diagnosticPresent: Boolean(censusEvent?.errorMessage) });
  check("the warning names the unread census and every agent's managed is unknown", unread.envelope?.warnings.some((w) => w.code === "MANAGERS_UNREAD") === true && unread.envelope.result?.managers === "unread" && Object.values(rowsOf(unread)).every((r) => r.managed === null), { warnings: unread.envelope?.warnings, managers: unread.envelope?.result?.managers });
  const unreadPlain = await run(["who", "--plain"]);
  check("the report still prints, with managed shown as unknown", unreadPlain.status === 4 && /alice\/builder\s+working.*unknown/.test(unreadPlain.stdout) && /MANAGERS_UNREAD|could not ask the managers/.test(unreadPlain.stderr), shown(unreadPlain));

  // ── a chat session: a person drives it, so it is listed with its kind and is not infrastructure ──
  // The manager above still does not answer, so each read is partial and hides the logger and the manager.
  const dana = await join_("dana", { kind: "endpoint", meta: { sessionKind: "chat" } });
  await dana.setStatus("waiting");
  await wait(1_000);
  const chat = await run(["who", "--json"]);
  check("a chat session is listed with its session kind, and only the infrastructure endpoints are hidden",
    chat.status === 4 && rowsOf(chat).dana?.kind === "endpoint" && rowsOf(chat).dana?.sessionKind === "chat" && rowsOf(chat).dana?.managed === null && rowsOf(chat).alice?.sessionKind === null && chat.envelope?.result?.hidden === 2, { dana: rowsOf(chat).dana, hidden: chat.envelope?.result?.hidden });
  const chatWaiting = await run(["who", "--waiting", "--json"]);
  check("--waiting keeps a waiting chat session", Object.keys(rowsOf(chatWaiting)).sort().join() === "bob,carol,dana", Object.keys(rowsOf(chatWaiting)));
  const chatPlain = await run(["who", "--plain"]);
  check("the plain report adds the Kind column, naming the chat session and each agent's kind",
    /^ {2}Agent\s+Kind\s+State/m.test(chatPlain.stdout) && /dana\s+chat session\s+waiting/.test(chatPlain.stdout) && /alice\/builder\s+agent\s+working/.test(chatPlain.stdout) && /2 infrastructure endpoints are not listed/.test(chatPlain.stdout), shown(chatPlain));

  // ── a credential that may not read the roster ───────────────────────────────────────────────────
  const probe = join(home, "probe.creds");
  writeFileSync(probe, await mintCreds(auth, newIdentity(), "probe"), { mode: 0o600 });
  const denied = await run(["who", "--json", "--creds", probe, "--space", space, "--server", servers]);
  check("a credential that may not read presence is a PERMISSION_DENIED refusal, exit 2, not an empty roster", denied.status === 2 && denied.envelope?.outcome === "refused" && denied.envelope.error?.code === "PERMISSION_DENIED" && denied.envelope.result === null, shown(denied));
  const endpointsDenied = await run(["endpoints", "--json", "--creds", probe, "--space", space, "--server", servers]);
  const endpointRefusal = endpointsDenied.envelope?.error;
  check("endpoints still refuses a denied presence read and asks only for presence access", endpointsDenied.status === 2 && endpointRefusal?.code === "PERMISSION_DENIED" &&
    endpointRefusal.remedy?.includes("read the presence bucket") === true && endpointsDenied.envelope?.result === null,
    { exit: endpointsDenied.status, code: endpointRefusal?.code });
  const personaDenied = await run([...personaOverlay, "--creds", probe]);
  check("the persona overlay still refuses a credential denied presence without marking the catalog",
    personaDenied.status === 2 && personaDenied.stderr.includes("may not read") && !/^alice\s+[●○]/m.test(personaDenied.stdout),
    { exit: personaDenied.status });

  // ── a --creds credential that may read the roster, with the manager still on it ──────────────────
  const reader = join(home, "reader.creds");
  writeFileSync(reader, await mintCreds(auth, newIdentity(), "agent", { lifecycleUid: mintLifecycleUid() }), { mode: 0o600 });
  const credsRead = await run(["who", "--json", "--creds", reader, "--space", space, "--server", servers]);
  check("a --creds credential is a complete read, exit 0, with the managers labelled denied and not left unread",
    credsRead.status === 0 && credsRead.envelope?.outcome === "ok" && credsRead.envelope.completeness === "complete" && credsRead.envelope.result?.managers === "denied" &&
    credsRead.envelope.warnings.some((w) => w.code === "MANAGERS_DENIED") && !credsRead.envelope.warnings.some((w) => w.code === "MANAGERS_UNREAD") &&
    rowsOf(credsRead).alice?.managed === null, shown(credsRead));
  const credentialPresence = await run(["endpoints", "--plain", "--creds", reader, "--space", space, "--server", servers]);
  check("live endpoint presence with a raw caller names the selectors for describe instead of printing a contract shortcut",
    credentialPresence.status === 0 && credentialPresence.stdout.includes("with the same `--space` and `--server`") &&
    credentialPresence.stdout.includes("use a paired native caller file") && !/^  cotal endpoint describe /m.test(credentialPresence.stdout), shown(credentialPresence));

  // ── whoami ──────────────────────────────────────────────────────────────────────────────────────
  const me = await run(["whoami", "--json"]);
  check("whoami on a signer's mesh is one complete envelope naming the signer", me.status === 0 && me.envelope?.outcome === "ok" && me.envelope.result?.identity?.kind === "space-signer" && me.envelope.result.read === "all" && me.envelope.result.dms === true, shown(me));
  const mePlain = await run(["whoami", "--plain"]);
  check("its report names the space and what the identity may do", mePlain.status === 0 && new RegExp(`space:\\s+${space}`).test(mePlain.stdout) && /identity:\s+this machine's space signer/.test(mePlain.stdout) && /capabilities:\s+all/.test(mePlain.stdout), shown(mePlain));
  const open = await run(["whoami", "--space", "openmesh", "--json"]);
  check("whoami on an open mesh says nothing is authenticated", open.status === 0 && open.envelope?.result?.identity?.kind === "open", shown(open));
  check("whoami on an open mesh reports DM history as readable without a credential", open.status === 0 && open.envelope?.result?.dms === true, shown(open));
  for (const entry of urlCases) {
    for (const format of ["--json", "--plain", undefined] as const) {
      const read = await run(["whoami", "--space", entry.space, ...(format ? [format] : [])]);
      const hidden = [urlUser, urlPassword, urlToken].every((marker) => !read.stdout.includes(marker) && !read.stderr.includes(marker));
      const safe = entry.shown === null
        ? read.status === 1 && (format !== "--json" || read.envelope?.error?.code === "SCHEMA_INVALID")
        : read.status === 0 && (format === "--json" ? read.envelope?.result?.server === entry.shown : read.stdout.includes(entry.shown));
      const detail = shown(read);
      check(`whoami ${format ?? "human"} redacts broker URL secrets for ${entry.label}`, hidden && safe, { status: detail.status, stdout: redactUrlMarkers(detail.stdout), stderr: redactUrlMarkers(detail.stderr) });
    }
  }
  for (const format of ["--json", "--plain"] as const) {
    const read = await run(["who", "--space", "url-password", format]);
    const hidden = [urlUser, urlPassword, urlToken].every((marker) => !read.stdout.includes(marker) && !read.stderr.includes(marker));
    const detail = shown(read);
    check(`who ${format} redacts broker URL secrets from an offline refusal`, read.status === 2 && hidden, { status: detail.status, stdout: redactUrlMarkers(detail.stdout), stderr: redactUrlMarkers(detail.stderr) });
  }
  for (const format of ["--json", "--plain"] as const) {
    // Under --json the envelope alone reports a refusal, and stderr stays empty.
    const reportOf = (r: { stderr: string; envelope?: Envelope }) => format === "--json" ? (r.stderr === "" ? r.envelope?.error?.message ?? "" : "") : r.stderr;
    const refused = await run(["who", "--space", "not-registered-raw", "--server", urlCases[0]!.server, format]);
    const unsaid = [urlUser, urlPassword, urlToken].every((marker) => !refused.stdout.includes(marker) && !refused.stderr.includes(marker));
    const detailRefused = shown(refused);
    check(`who ${format} refuses a --server with a user and password before the raw read, without printing them`,
      refused.status === 1 && unsaid && /--server must not embed credentials; the command did not run/.test(reportOf(refused)) && (format !== "--json" || refused.envelope?.error?.code === "USAGE_INVALID"),
      { status: detailRefused.status, stdout: redactUrlMarkers(detailRefused.stdout), stderr: redactUrlMarkers(detailRefused.stderr) });
    // Query-bearing routes are refused before the raw read since strict broker URL validation.
    const read = await run(["who", "--space", "not-registered-raw", "--server", urlCases.find((entry) => entry.label === "query")!.server, format]);
    const hidden = [urlUser, urlPassword, urlToken].every((marker) => !read.stdout.includes(marker) && !read.stderr.includes(marker));
    const detail = shown(read);
    check(`who ${format} refuses a query-bearing broker URL without exposing its secrets`, read.status === 1 && hidden && reportOf(read).split("\n").some(line => line.trim() === "--server must be a bare broker URL - drop its query string; the command did not run") && (format !== "--json" || read.envelope?.error?.code === "USAGE_INVALID"), { status: detail.status, stdout: redactUrlMarkers(detail.stdout), stderr: redactUrlMarkers(detail.stderr) });
    const invalid = await run(["whoami", "--space", "openmesh", "--server", urlCases.find((entry) => entry.shown === null)!.server, format]);
    const safe = [urlUser, urlPassword, urlToken].every((marker) => !invalid.stdout.includes(marker) && !invalid.stderr.includes(marker));
    const shownInvalid = shown(invalid);
    check(`whoami ${format} treats an unparseable --server as safe usage refusal`, invalid.status === 1 && safe && (format !== "--json" || invalid.envelope?.error?.code === "USAGE_INVALID"), { status: shownInvalid.status, stdout: redactUrlMarkers(shownInvalid.stdout), stderr: redactUrlMarkers(shownInvalid.stderr) });
  }
  for (const format of ["--json", "--plain", undefined] as const) {
    const read = await run(["who", "--space", "url-auth-recovery", ...(format ? [format] : [])]);
    const hidden = [urlUser, urlPassword, urlToken].every((marker) => !read.stdout.includes(marker) && !read.stderr.includes(marker));
    const message = format === "--json" ? read.envelope?.error?.remedy : read.stderr;
    const detail = shown(read);
    const diagnostic = message?.includes("--server <url> --mode auth --force") ? undefined : await (async () => {
      let tracedAttempts = 0;
      for (let attempt = 0; attempt < 8; attempt++) {
        const trace = join(home, `probe-${format ?? "human"}-${attempt}.jsonl`);
        const traced = await run(["who", "--space", "url-auth-recovery", ...(format ? [format] : [])], { SMOKE_WHO_PROBE_TRACE: trace }, join(import.meta.dirname, "fixtures", "who-probe-trace.mjs"), 10_000);
        const result = probeTraceResult(traced, trace);
        console.log(probeTraceLine({ ...result, format: format ?? "human", attempt }));
        tracedAttempts++;
        if (result.trace.some((record) => typeof record === "object" && record !== null && "kind" in record && record.kind === "classification" && "reason" in record && ["unreachable", "timeout"].includes(String(record.reason)))) break;
      }
      return {
        brokerExitCode: recoveryBroker.exitCode,
        brokerSignalCode: recoveryBroker.signalCode,
        plain: await probeConnect(recoveryServers),
        userinfo: await probeConnect(`nats://${urlUser}:${urlPassword}@127.0.0.1:${recoveryPort}`),
        tracedAttempts,
      };
    })();
    check(`who ${format ?? "human"} keeps a placeholder for a private broker URL in auth recovery`, read.status === 2 && hidden && message?.includes("--server <url> --mode auth --force") === true, { status: detail.status, stdout: redactUrlMarkers(detail.stdout), stderr: redactUrlMarkers(detail.stderr), diagnostic });
  }
  for (const target of ["raw", "registered"] as const) {
    for (const format of ["--json", "--plain"] as const) {
      const args = target === "raw"
        ? ["--space", "not-registered-controls", "--server", controlServer]
        : ["--space", "url-ws-controls"];
      const read = await run(["who", ...args, format]);
      const message = format === "--json" ? read.envelope?.error?.message : read.stderr;
      const safe = !/[\u001b\u0007\u202e]/u.test(read.stdout + read.stderr + (message ?? ""));
      const detail = shown(read);
      check(`who ${format} escapes broker route controls in a ${target} refusal`, read.status === 2 && safe && message?.includes(controlDisplay) === true, { status: detail.status, stdout: redactUrlMarkers(detail.stdout), stderr: redactUrlMarkers(detail.stderr) });
    }
  }
  const unknown = await run(["whoami", "--space", "not-registered-whoami", "--server", "nats://127.0.0.1:1", "--json"]);
  check("whoami refuses an unregistered --space even with --server", unknown.status === 2 && unknown.envelope?.error?.code === "TARGET_NOT_FOUND", shown(unknown));
  // An address no registration names, from a folder with no trust for it, is not reported as open:
  // whoami does not contact the broker, so what the identity may do there is unknown.
  const unprobed = await run(["whoami", "--server", "nats://127.0.0.1:3", "--json"]);
  const unprobedResult = unprobed.envelope?.result as { mode?: unknown } & NonNullable<Envelope["result"]> | null | undefined;
  check("whoami --server at an unregistered address is partial, exit 4, with the identity unknown",
    unprobed.status === 4 && unprobed.envelope?.completeness === "partial" && unprobedResult?.identity?.kind === "unknown" && unprobedResult.mode === null && unprobedResult.read === null && unprobedResult.post === null && unprobedResult.dms === null && unprobedResult.capabilities === null && unprobed.envelope?.warnings.some((w) => w.code === "BROKER_NOT_PROBED") === true, shown(unprobed));
  const unprobedPlain = await run(["whoami", "--server", "nats://127.0.0.1:3", "--plain"]);
  check("its report calls the identity unknown and names no access", unprobedPlain.status === 4 && /identity:\s+unknown: this address is not registered here/.test(unprobedPlain.stdout) && /read:\s+unknown/.test(unprobedPlain.stdout) && !/:\s+all$/m.test(unprobedPlain.stdout), shown(unprobedPlain));
  // The space's own folder holds its trust, which does not reach an address the space is not
  // registered at, so that address is unprobed the same way.
  const trusted = await run(["whoami", "--server", "nats://127.0.0.1:3", "--json"], {}, undefined, 120_000, meshRoot);
  check("whoami --server at an unregistered address from the space's own folder is partial, exit 4, with the identity unknown",
    trusted.status === 4 && trusted.envelope?.completeness === "partial" && trusted.envelope.result?.identity?.kind === "unknown" && trusted.envelope.result.read === null &&
      trusted.envelope.warnings.some((w) => w.code === "BROKER_NOT_PROBED" && w.message.includes(`is not where ${space} is registered here`)) && trusted.envelope.error?.remedy?.includes(`cotal whoami --space ${space}`) === true, shown(trusted));
  const overridden = await run(["whoami", "--space", space, "--server", "nats://127.0.0.1:3", "--json"]);
  check("so is --space with a --server that space is not registered at", overridden.status === 4 && overridden.envelope?.warnings.some((w) => w.code === "BROKER_NOT_PROBED") === true, shown(overridden));
  const retryWords = /`cotal (whoami --space [^` ]+ --json)`/.exec(overridden.envelope?.error?.remedy ?? "");
  const retried = retryWords && await run(retryWords[1]!.split(" "));
  check("the printed whoami retry reads the registered address in JSON", retried?.status === 0 && retried.envelope?.completeness === "complete" && retried.envelope.result?.identity?.kind === "space-signer", retried && shown(retried));
  const plainOverride = await run(["whoami", "--space", space, "--server", "nats://127.0.0.1:3", "--plain"]);
  check("the whoami retry keeps plain output when dropping the broker override", plainOverride.status === 4 && (plainOverride.stdout + plainOverride.stderr).includes(`whoami --space ${space} --plain`), shown(plainOverride));
  const atRegistered = await run(["whoami", "--server", servers, "--json"], {}, undefined, 120_000, meshRoot);
  check("control: --server at the space's registered address from its folder is complete", atRegistered.status === 0 && atRegistered.envelope?.completeness === "complete" && atRegistered.envelope.result?.identity?.kind === "space-signer", shown(atRegistered));
  const openByServer = await run(["whoami", "--server", openServer, "--json"]);
  check("whoami --server at the open mesh's registered address still reports it open", openByServer.status === 0 && openByServer.envelope?.result?.identity?.kind === "open" && openByServer.envelope.completeness === "complete", shown(openByServer));
  // ── whoami --creds: what a credential file's own claims permit, with no broker contacted ─────────
  const agentId = newIdentity(), agentUid = mintLifecycleUid();
  const agentFile = join(home, "whoami-agent.creds");
  const agentCredential = await mintCreds(auth, agentId, "agent", { lifecycleUid: agentUid, allowSubscribe: ["general", "team.>"], allowPublish: ["general"] });
  writeFileSync(agentFile, agentCredential, { mode: 0o600 });
  const agentRows = credsClaims(agentCredential).nats;
  const decodedGrants = agentGrants(agentRows ?? {}, space);
  check("workspace agent grants decode the exact read and post subject rows",
    agentRows?.sub?.allow?.includes(`cotal.${space}.chat.*.*.general`) === true && agentRows.sub.allow.includes(`cotal.${space}.chat.*.*.team.>`) &&
      agentRows.pub?.allow?.includes(`cotal.${space}.chat.local.${agentId.id}.general`) === true &&
      JSON.stringify(decodedGrants) === JSON.stringify({ read: ["general", "team.>"], post: ["general"], role: null, hasPluginRow: false }), decodedGrants);
  const asAgent = await run(["whoami", "--creds", agentFile, "--json"]);
  const agentResult = asAgent.envelope?.result;
  check("whoami --creds reports an agent credential's space, profile, principal, lifecycle and channel grants",
    asAgent.status === 0 && asAgent.envelope?.completeness === "complete" && agentResult?.kind === "credential" && agentResult.space === space && agentResult.profile === "agent" &&
      agentResult.principal === `local.${agentId.id}` && agentResult.lifecycleUid === agentUid && JSON.stringify(agentResult.read) === JSON.stringify(["general", "team.>"]) &&
      JSON.stringify(agentResult.post) === JSON.stringify(["general"]) && agentResult.dms === "own" && agentResult.expired === false, shown(asAgent));
  const thread = `${PLUGIN_CHANNEL_ROOT}.fixture.issue`;
  const family = `${PLUGIN_CHANNEL_ROOT}.fixture.>`;
  const pluginFile = join(home, "whoami-plugin.creds");
  const report = async (read: string[], post: string[], enabled: boolean) => {
    const credential = await mintCreds(auth, newIdentity(), "agent", { lifecycleUid: mintLifecycleUid(),
      allowSubscribe: read, allowPublish: post, pluginChannelsEnabled: enabled });
    writeFileSync(pluginFile, credential, { mode: 0o600 });
    const r = await run(["whoami", "--creds", pluginFile, "--json"]);
    const grants = r.envelope?.result;
    check(`whoami reports ${enabled ? "isolated" : "legacy"} claims for read ${read.join()} and post ${post.join()}`,
      r.status === 0 && grants?.space === space && JSON.stringify(grants.read) === JSON.stringify(read) &&
      JSON.stringify(grants.post) === JSON.stringify(post), { status: r.status, read: grants?.read, post: grants?.post });
  };
  const chatOnly = await mintCreds(auth, newIdentity(), "agent", { lifecycleUid: mintLifecycleUid(),
    allowSubscribe: [">"], allowPublish: [">"], pluginChannelsEnabled: true });
  writeFileSync(pluginFile, chatOnly, { mode: 0o600 });
  const wildcardPlain = await run(["whoami", "--creds", pluginFile, "--plain"]);
  check("plain whoami limits a wildcard read to chat", wildcardPlain.status === 0 && /^\s*read:\s+all chat\s*$/m.test(wildcardPlain.stdout));
  check("plain whoami limits a wildcard post to chat", wildcardPlain.status === 0 && /^\s*post:\s+all chat\s*$/m.test(wildcardPlain.stdout));
  const chatJson = await run(["whoami", "--creds", pluginFile, "--json"]);
  check("JSON keeps the chat wildcard read value", chatJson.status === 0 && chatJson.envelope?.result?.read === "all");
  check("JSON keeps the chat wildcard post value", chatJson.status === 0 && chatJson.envelope?.result?.post === "all");
  await report([thread], [family], false);
  await report([thread], [family], true);
  await report([">", family], ["general", thread], true);
  const pluginPlain = await run(["whoami", "--creds", pluginFile, "--plain"]);
  check("plain whoami shows plugin grants alongside ordinary chat without claiming live access",
    pluginPlain.status === 0 && pluginPlain.stdout.includes(`all chat, ${family}`) && pluginPlain.stdout.includes(thread) &&
    pluginPlain.stdout.includes("no broker is contacted"));
  // The file is inspected offline. A denied family and another actor's post are not this agent's grants.
  const source = credsClaims(readFileSync(pluginFile, "utf8")).nats!;
  const other = newIdentity();
  const fixtureSigner = fromSeed(new TextEncoder().encode(auth.account.signingSeed));
  try {
    const jwt = await encodeUser("agent", fromPublic(other.id), fromPublic(auth.account.pub), {
      pub: source.pub, sub: { allow: source.sub!.allow, deny: source.sub!.allow },
      tags: ["owner:local", `actor:${other.id}`, `principal:local.${other.id}`],
    }, { signer: fixtureSigner, exp: Math.floor(Date.now() / 1000) + 600 });
    writeFileSync(pluginFile, credsFromJwt(jwt, other), { mode: 0o600 });
  } finally { fixtureSigner.clear(); }
  const excluded = await run(["whoami", "--creds", pluginFile, "--json"]);
  check("whoami omits denied plugin reads and another actor's plugin posts",
    excluded.status === 0 && !excluded.stdout.includes(family) && !excluded.stdout.includes(thread));
  for (const [profile, dms] of [["observer", "none"], ["admin", "all"]] as const) {
    const file = join(home, `whoami-${profile}.creds`);
    const credential = await mintCreds(auth, newIdentity(), profile);
    writeFileSync(file, credential, { mode: 0o600 });
    const rows = credsClaims(credential).nats?.sub?.allow ?? [];
    check(`${profile} provisioning grants the exact chat wildcard`,
      JSON.stringify(rows.filter((row) => row.includes(".chat."))) === JSON.stringify([`cotal.${space}.chat.>`]), rows);
    const r = await run(["whoami", "--creds", file, "--json"]);
    const result = r.envelope?.result;
    check(`whoami --creds on an ${profile} credential reads every channel, posts to none, has no lifecycle and DM history ${dms}`,
      r.status === 0 && result?.profile === profile && result.read === "all" && JSON.stringify(result.post) === "[]" && result.lifecycleUid === null && result.dms === dms, shown(r));
  }
  const agentPlain = await run(["whoami", "--creds", agentFile, "--plain"]);
  check("the plain report names the lifecycle and says the claims are not verified", agentPlain.status === 0 && agentPlain.stdout.includes(agentUid) && agentPlain.stdout.includes("its signature is not checked and no broker is contacted"), shown(agentPlain));
  const withSpace = await run(["whoami", "--creds", agentFile, "--space", space, "--json"]);
  check("whoami --creds takes no --space: it is a usage error", withSpace.status === 1 && withSpace.envelope?.error?.code === "USAGE_INVALID", shown(withSpace));

  // A prepared space has no broker yet; whoami reports the identity its folder's trust gives it.
  const prepFresh = join(home, "prep-fresh"), prepSigned = join(home, "prep-signed");
  mkdirSync(join(prepFresh, ".cotal"), { recursive: true });
  mkdirSync(join(prepSigned, ".cotal"), { recursive: true });
  saveSpaceAuth(authDir(prepSigned), await createSpaceAuth("prep-signed"));
  process.env.COTAL_HOME = isolatedEnv.COTAL_HOME;
  try {
    recordPreparedSpace({ space: "prep-fresh", root: prepFresh, ts: new Date().toISOString() });
    recordPreparedSpace({ space: "prep-signed", root: prepSigned, ts: new Date().toISOString() });
  } finally {
    if (priorHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = priorHome;
  }
  const fresh = await run(["whoami", "--space", "prep-fresh", "--json"]);
  const freshResult = fresh.envelope?.result as { mode?: unknown } & NonNullable<Envelope["result"]> | null | undefined;
  check("whoami on a prepared space before its first up reports no credential, with no server or mode",
    fresh.status === 0 && fresh.envelope?.outcome === "ok" && fresh.envelope.completeness === "complete" && freshResult?.identity?.kind === "no-credential" && freshResult.server === null && freshResult.mode === null &&
      fresh.envelope.target.space === "prep-fresh" && fresh.envelope.target.root === prepFresh, shown(fresh));
  const signed = await run(["whoami", "--space", "prep-signed", "--json"]);
  check("whoami on a prepared space whose folder holds its signer reports the signer", signed.status === 0 && signed.envelope?.result?.identity?.kind === "space-signer" && signed.envelope.result.read === "all" && signed.envelope.result.server === null, shown(signed));
  const freshPlain = await run(["whoami", "--space", "prep-fresh", "--plain"]);
  check("its report says the space is not started and where to start it",
    freshPlain.status === 0 && /server:\s+not started/.test(freshPlain.stdout) && ["cotal", "pnpm cotal"].some((cli) => freshPlain.stdout.includes(`start it with \`${cli} up\` in ${prepFresh}`)) && !freshPlain.stdout.includes("--creds"), shown(freshPlain));
  const preparedServer = await run(["whoami", "--space", "prep-fresh", "--server", "nats://127.0.0.1:3", "--json"]);
  check("control: a prepared space with --server is still refused", preparedServer.status === 2 && preparedServer.envelope?.error?.code === "TARGET_UNAVAILABLE", shown(preparedServer));
  const both = await run(["who", "--json", "--plain"]);
  check("who --json --plain is one USAGE_INVALID envelope", both.status === 1 && both.envelope?.error?.code === "USAGE_INVALID", shown(both));
} finally {
  for (const ep of endpoints) await ep.stop().catch(() => {});
  await provisioner?.stop().catch(() => {});
  await killAndAwaitExit(recoveryBroker);
  releaseRecoveryBroker();
  await killAndAwaitExit(broker);
  releaseBroker();
  releaseHome();
}

// ── the managed decision, from census answers ─────────────────────────────────────────────────────
{
  const { judgeSeats } = await import("../src/commands/who.js");
  const seat = (uid: string) => ({ lifecycleUid: uid });
  const every = judgeSeats({ items: [seat("u1")], target: { space: "s", scope: "all-managers" }, warnings: [] });
  check("every manager answered: a listed seat is managed and an unlisted one is not", every.managers === "complete" && every.runs(seat("u1")) === true && every.runs(seat("u2")) === false && every.runs({}) === false && every.warnings.length === 0 && every.labels.length === 0, every.managers);
  const some = judgeSeats({ items: [seat("u1")], target: { space: "s", scope: "all-managers" }, warnings: [{ code: "MANAGER_SILENT", target: {}, message: "m" }], partial: { message: "p", remedy: "r" } });
  check("an incomplete census can only say a listed seat is managed", some.managers === "partial" && some.runs(seat("u1")) === true && some.runs(seat("u2")) === null && some.warnings.length === 1, some.warnings);
  const one = judgeSeats({ items: [seat("u1")], target: { space: "s", scope: "manager", managerInstanceId: "i" }, warnings: [] });
  check("one manager's answer leaves other seats unknown and says so", one.managers === "partial" && one.runs(seat("u2")) === null && [...one.warnings, ...one.labels].some((w) => w.code === "MANAGED_SCOPE"), one);
  check("that answer is a label, not a part left unread", one.warnings.length === 0 && one.labels.length === 1, one);
}

// ── whoami for each user-auth grant state, through a stub provider ────────────────────────────────
{
  const userHome = mkdtempSync(join(tmpRoot, "cotal-whoami-user-"));
  const release = teardownPathOnSignal(userHome);
  mkdirSync(join(userHome, ".cotal"), { recursive: true });
  process.env.COTAL_HOME = join(userHome, ".cotal");
  let status: unknown = {};
  registry.register({ kind: "auth-provider", name: "whoami-smoke", async userStatus() { if (status instanceof Error) throw status; return status; } } as unknown as import("@cotal-ai/core").AuthProvider);
  recordMesh({ space: "usermesh", server: "nats://127.0.0.1:1", root: userHome, mode: "user", origin: "manual", userAuth: { provider: "cotal", idp: { url: "https://idp.example", issuer: "https://idp.example", audience: "cotal-mesh" } }, ts: new Date().toISOString() } as Parameters<typeof recordMesh>[0]);
  const { whoami } = await import("../src/commands/whoami.js");
  const call = async () => {
    const out: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => (out.push(String(chunk)), true)) as typeof process.stdout.write;
    process.exitCode = 0;
    try {
      await whoami({ positionals: [], values: { space: "usermesh", json: true }, raw: [] });
    } finally {
      process.stdout.write = write;
    }
    const code = process.exitCode;
    process.exitCode = 0;
    return { code, env: JSON.parse(out.join("").trim()) as Envelope };
  };
  const later = Math.floor(Date.now() / 1000) + 3600;
  status = { idpUrl: "https://idp.example" };
  const out = await call();
  check("a user who is not signed in has no principal and no grant", out.code === 0 && out.env.result?.identity?.principal === null && Array.isArray(out.env.result.read) && (out.env.result.read as unknown[]).length === 0, out.env.result);
  status = { idpUrl: "https://idp.example", login: { sub: "sub-1", expiresAt: later }, owner: "u_owner", grant: "not-granted" };
  const denied = await call();
  check("a signed-in user without a grant reads and posts nothing", denied.code === 0 && denied.env.result?.identity?.principal === "u_owner.cli" && denied.env.result.identity.grant === "not-granted" && (denied.env.result.post as unknown[]).length === 0, denied.env.result);
  status = { idpUrl: "https://idp.example", login: { sub: "sub-1", expiresAt: later }, owner: "u_owner", grant: { scope: ["spawn"], allowSubscribe: ["general"], allowPublish: ["general", "ops"] } };
  const granted = await call();
  check("a granted user reports the ledger's read, post and scope", granted.code === 0 && JSON.stringify(granted.env.result?.read) === '["general"]' && JSON.stringify(granted.env.result?.post) === '["general","ops"]' && JSON.stringify(granted.env.result?.capabilities) === '["spawn"]' && granted.env.result?.dms === false, granted.env.result);
  status = { idpUrl: "https://idp.example", login: { sub: "sub-1", expiresAt: later }, owner: "u_owner" };
  const remote = await call();
  check("a grant with no local row or issuer answer is a partial read, exit 4", remote.code === 4 && remote.env.outcome === "partial" && remote.env.warnings.some((w) => w.code === "GRANT_UNAVAILABLE") && remote.env.result?.read === null && remote.env.result?.dms === null, remote.env);
  release();
}


// ── a remote registration through the real provider and binary, not a provider-shaped stub ────────
{
  const remoteHome = mkdtempSync(join(tmpRoot, "cotal-whoami-remote-"));
  const release = teardownPathOnSignal(remoteHome);
  const remoteRoot = join(remoteHome, "mesh");
  mkdirSync(join(remoteRoot, ".cotal"), { recursive: true });
  const remoteEnv = { ...cleanEnv, HOME: remoteHome, USERPROFILE: remoteHome, TMPDIR: remoteHome, COTAL_HOME: join(remoteHome, ".cotal"), XDG_CONFIG_HOME: join(remoteHome, "xdg"), COTAL_SKIP_CONNECTOR_SEED: "1" };
  const remoteSpace = "remote-whoami";
  const idp = createServer((_req, res) => { res.writeHead(503); res.end("offline fixture"); });
  await new Promise<void>((resolve) => idp.listen(0, "127.0.0.1", resolve));
  const idpUrl = `http://127.0.0.1:${(idp.address() as AddressInfo).port}/auth`;
  const priorHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = remoteEnv.COTAL_HOME;
  // Import after the stub cells above: this registers the native provider only in this parent;
  // every CLI child starts with its own native provider and no stub.
  const { saveIdpSession } = await import("@cotal-ai/auth");
  const read = (format: "--json" | "--plain", command = "whoami"): Promise<{ code: number; stdout: string; stderr: string; env?: Envelope }> =>
    new Promise((resolve) => execFile(process.execPath, [BIN, command, "--space", remoteSpace, format], { cwd: remoteRoot, env: remoteEnv, timeout: 30_000 }, (err, stdout, stderr) => {
      resolve({ code: err && typeof err.code === "number" ? err.code : err ? 1 : 0, stdout, stderr, ...(format === "--json" && stdout.trim().startsWith("{") ? { env: JSON.parse(stdout) as Envelope } : {}) });
    }));
  try {
    const remoteMesh: Parameters<typeof recordMesh>[0] = { space: remoteSpace, server: "nats://127.0.0.1:1", root: remoteRoot, mode: "user", userAuth: { provider: "cotal", remote: true, idp: { url: idpUrl, issuer: idpUrl, audience: "cotal-mesh" }, endpoints: { url: `${idpUrl}/exchange` }, sentinelCredsPath: join(userAuthStateDir(remoteRoot, remoteSpace), "sentinel.creds") }, ts: new Date().toISOString() };
    recordMesh({ ...remoteMesh, origin: "manual" });
    const unsigned = await read("--plain");
    check("a remote registration without a cached login says not signed in", unsigned.code === 0 && /identity:\s+not signed in/.test(unsigned.stdout) && /sign in with `cotal login`/.test(unsigned.stdout), unsigned);
    const fixtureToken = "offline-whoami-fixture-not-a-live-credential";
    saveIdpSession(remoteEnv.COTAL_HOME, idpUrl, { token: fixtureToken, sub: "fixture-user", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
    const signed = await read("--json");
    check("an unavailable remote issuer leaves a logged-in user's grant unknown, not empty", signed.code === 4 && signed.env?.outcome === "partial" && signed.env.completeness === "partial" && signed.env.result?.identity?.grant === "not-local" && signed.env.result.identity.principal === null && signed.env.result.identity.owner === null && signed.env.result.identity.actor === "cli" && signed.env.result.identity.subject === "fixture-user" && signed.env.result.read === null && signed.env.result.post === null && signed.env.result.dms === null && signed.env.result.capabilities === null && signed.env.warnings.some((w) => w.code === "GRANT_UNAVAILABLE"), signed);
    const human = await read("--plain");
    check("a cached remote login with no locally derivable principal is not called signed out", human.code === 4 && /identity:\s+cached user login/.test(human.stdout) && /principal:\s+not known on this machine/.test(human.stdout) && !/not signed in|sign in with `cotal login`/.test(human.stdout), human);
    check("the remote reports never print the cached login token", ![signed.stdout, signed.stderr, human.stdout, human.stderr].some((text) => text.includes(fixtureToken)), {});
    // Preparing a target refreshes the catalog of a space registered from one, and refuses the command when that fails.
    recordMesh({ ...remoteMesh, origin: "catalog", catalogOwner: "fixture-account" });
    const prepared = await read("--json", "who");
    check("control: who refuses this catalog space because its catalog cannot be refreshed", prepared.env?.outcome === "refused" && prepared.env.error?.code === "DEPENDENCY_UNAVAILABLE" && prepared.env.error.message.startsWith(`space catalog for ${idpUrl} failed`), prepared);
    const unprepared = await read("--json");
    check("whoami reads a catalog space without refreshing its catalog", unprepared.code === 4 && unprepared.env?.outcome === "partial" && unprepared.env.result?.identity?.subject === "fixture-user", unprepared);
  } finally {
    if (priorHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = priorHome;
    await new Promise<void>((resolve) => idp.close(() => resolve()));
    release();
  }
}


// Malformed local registry data is known input failure, not an unknown or failed roster read.
{
  const brokenHome = mkdtempSync(join(tmpRoot, "cotal-who-bad-registry-"));
  const release = teardownPathOnSignal(brokenHome);
  const brokenSpace = "broken-registry";
  mkdirSync(join(brokenHome, ".cotal"), { recursive: true });
  const brokenEnv = { ...isolatedEnv, HOME: brokenHome, USERPROFILE: brokenHome, COTAL_HOME: join(brokenHome, "registry"), XDG_CONFIG_HOME: join(brokenHome, "config"), XDG_DATA_HOME: join(brokenHome, "data"), TMPDIR: brokenHome, TMP: brokenHome, TEMP: brokenHome };
  const previousHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = brokenEnv.COTAL_HOME;
  const record = { space: brokenSpace, server: servers, root: brokenHome, mode: "open" as const, origin: "manual" as const, ts: new Date().toISOString() };
  const read = (command: string, format: string | undefined) => new Promise<{ status: number | null; stdout: string; stderr: string; envelope?: Envelope }>(resolve => {
    execFile(process.execPath, [BIN, command, "--space", brokenSpace, ...(format ? [format] : [])], { cwd: brokenHome, env: brokenEnv, timeout: 30_000 }, (error, stdout, stderr) => {
      let envelope: Envelope | undefined;
      if (format === "--json") try { envelope = JSON.parse(stdout) as Envelope; } catch { /* The assertion below reports missing structured output. */ }
      resolve({ status: error && typeof error.code === "number" ? error.code : error ? null : 0, stdout, stderr, envelope });
    });
  });
  try {
    recordMesh(record);
    const ordinary = await read("whoami", "--json");
    check("control: the registry fixture selects its own valid offline identity", ordinary.status === 0 && ordinary.envelope?.target.space === brokenSpace, { status: ordinary.status });
    for (const field of ["empty", "mode"] as const) {
      if (field === "empty") recordMesh({ ...record, server: "" });
      else {
        // @ts-expect-error Deliberately persist an invalid mode to exercise the registry reader.
        recordMesh({ ...record, mode: urlPassword });
      }
      for (const command of ["whoami", "who"]) for (const format of ["--json", "--plain", undefined]) {
        const result = await read(command, format);
        check(`${command} ${format ?? "human"} classifies a malformed registry for ${field}`, result.status === 1 && (format !== "--json" || result.envelope?.outcome === "refused" && result.envelope.error?.code === "SCHEMA_INVALID"), { status: result.status, code: result.envelope?.error?.code });
        check(`${command} ${format ?? "human"} hides malformed registry data for ${field}`, !result.stdout.includes(urlPassword) && !result.stderr.includes(urlPassword), { status: result.status, stdout: redactUrlMarkers(result.stdout), stderr: redactUrlMarkers(result.stderr) });
      }
    }
  } finally {
    if (previousHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = previousHome;
    release();
  }
}

finish();
