/**
 * The Manager `agent-apps` command end to end on a real machine daemon generation: a real user-auth
 * space, `serveDaemon` in this process with the generation's own read-only agent-app attachment, the
 * hosted Manager child it starts over its private parent channel, and the person's exact-instance
 * `manager-caller` view from the stock `/exchange`.
 *
 * Only the native ownership read is scripted (the `stopAllowed` a native `daemon serve` supplies), so
 * each cell chooses owned, unknown, not-owned or a failed read. The maker probe is a fake `codex` in
 * the account's seeded installer folder that records each run with its parent PID, so a probe this
 * daemon ran is told apart from anything else.
 *
 *  H  the guarded host alone: missing, unknown, not-owned, false and failed ownership callbacks reject
 *     with top-level LIFECYCLE_BLOCKED before the probe reader runs; the install callback refuses
 *     UNSUPPORTED without reading or probing; a lost caller after ownership probes nothing.
 *  E1 an owned list reaches the guarded host through the real child IPC and runs the account probe;
 *     the stored-login state is redacted for a Manager caller.
 *  E2 the reply is pinned to the selected instance.
 *  E3 a view of the same person without `agent-apps` is broker-denied `permission-denied` /
 *     `not-executed`, never `not-found`.
 *  E4 an exchange for an instance id this person does not own is refused 401, so no view exists.
 *  E5 unknown, not-owned and a failed ownership callback each answer `unavailable` / `not-executed`
 *     (a completed negative result), consult the callback again on every list, and run no probe.
 *  E6 a remote install answers an `unsupported` refusal with no operation id, consults no ownership
 *     and runs no maker, installer or probe. E6b a follow-up answers `not-found`.
 *  E7 the daemon (this process, holding its lifetime lock) and the hosted Manager kept their PIDs
 *     and instance through E1-E6.
 *  E8 the Manager child lost while ownership is being read: the list runs no probe afterwards.
 *
 * No real maker binary, installer, account or network install. Linux and macOS only.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connect } from "@nats-io/transport-node";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { createFixtureSpace } from "./_fixture-space.mjs";

if (process.platform !== "linux" && process.platform !== "darwin") skipSuite(`daemon-manager-agent-apps: POSIX fixture space only; skipped on ${process.platform}`);
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];

const { check, finish, passed, failed } = createSuite();
const runtime = fileURLToPath(new URL("..", import.meta.url));
const cli = join(runtime, "dist", "cotal.js");
if (!existsSync(cli)) { console.error(`✗ ${cli} missing - build first: pnpm --filter cotal-ai... build`); process.exit(1); }
const root = realpathSync(mkdtempSync(join(tmpdir(), "dmaa-")));
// A unix socket path is capped near 107 bytes, so the runtime directory stays short whatever TMPDIR is.
const shortRoot = realpathSync(mkdtempSync("/tmp/dmaa-"));
const home = join(root, "home"), cotalHome = join(root, "cotal"), configHome = join(root, "config"), runDir = join(shortRoot, "rt");
for (const dir of [home, cotalHome, configHome, runDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
Object.assign(process.env, { HOME: home, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: configHome, XDG_RUNTIME_DIR: runDir, DO_NOT_TRACK: "1", NO_COLOR: "1", COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_TELEMETRY: "off" });
const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !["NODE_OPTIONS", "NODE_PATH", "NOTIFY_SOCKET"].includes(key))),
};
// The fake maker sits in the account's seeded installer folder for codex (~/.local/bin).
const probeLog = join(root, "probes.log");
const makerDir = join(home, ".local", "bin");
mkdirSync(makerDir, { recursive: true, mode: 0o700 });
writeFileSync(join(makerDir, "codex"), `#!/bin/sh\nprintf '%s %s\\n' "$PPID" "$*" >> ${JSON.stringify(probeLog)}\ncase "$1" in --version) echo 'codex-cli 9.8.7';; login) exit 0;; esac\n`);
chmodSync(join(makerDir, "codex"), 0o700);
const ownProbes = (): string[] => existsSync(probeLog)
  ? readFileSync(probeLog, "utf8").split("\n").filter((line) => line.startsWith(`${process.pid} `)).map((line) => line.slice(String(process.pid).length + 1))
  : [];
const clearProbes = () => writeFileSync(probeLog, "");

const dist = (file: string) => pathToFileURL(join(runtime, "dist", file)).href;
const core = await import(pathToFileURL(join(runtime, "node_modules", "@cotal-ai", "core", "dist", "index.js")).href) as typeof import("@cotal-ai/core");
const { serveDaemon } = await import(dist("daemon/server.js")) as typeof import("../daemon/server.js");
const { daemonPaths } = await import(dist("daemon/endpoint.js")) as typeof import("../daemon/endpoint.js");
const { readLifetimeRecord } = await import(dist("daemon/lifetime.js")) as typeof import("../daemon/lifetime.js");
const { serviceAgentAppHost } = await import(dist("daemon/manager-agent-apps.js")) as typeof import("../daemon/manager-agent-apps.js");
// The hosted Manager is this CLI's own child: re-exec resolves from the built entry. Set after the
// imports so no module reads this process as the CLI itself.
process.argv[1] = cli;

type Observation = boolean | { state: "owned" | "not-owned" | "unknown" };
let ownership: () => Promise<Observation> = async () => ({ state: "owned" });
let ownershipReads = 0;

console.log("H. guarded host");
{
  let reads = 0;
  const read = async () => { reads++; return { apps: [], management: "service" as const }; };
  const refused = async (stopAllowed?: () => Promise<Observation>) => {
    try { await serviceAgentAppHost({ ...(stopAllowed ? { stopAllowed } : {}), read }).list(); return "listed"; }
    catch (e) { return (e as { code?: string }).code ?? "no-code"; }
  };
  const rows = [
    await refused(undefined), await refused(async () => ({ state: "unknown" })), await refused(async () => ({ state: "not-owned" })),
    await refused(async () => false), await refused(async () => { throw new Error("ownership worker failed"); }),
  ];
  check("H1 missing, unknown, not-owned, false and failed ownership reads reject with top-level LIFECYCLE_BLOCKED before the probe reader runs", rows.every((code) => code === "LIFECYCLE_BLOCKED") && reads === 0, { rows, reads });
  const owned = serviceAgentAppHost({ stopAllowed: async () => ({ state: "owned" }), read });
  const listed = await owned.list().catch(() => undefined);
  check("H2 an owned read reaches the probe reader once", reads === 1 && listed?.management === "service", { reads, listed });
  let installRefused: string | undefined;
  try { await owned.install("codex", () => {}, new AbortController().signal); }
  catch (e) { installRefused = (e as { code?: string }).code; }
  check("H3 the install callback refuses UNSUPPORTED without reading or probing", installRefused === "UNSUPPORTED" && reads === 1, { installRefused, reads });
  const lost = new AbortController(); lost.abort();
  check("H4 a lost caller after the ownership read runs no probe", !(await owned.list(undefined, lost.signal).then(() => true, () => false)) && reads === 1, reads);
}

let fixture: Awaited<ReturnType<typeof createFixtureSpace>> | undefined;
let daemon: Awaited<ReturnType<typeof serveDaemon>> | undefined;
const connections: Array<{ close(): Promise<void> }> = [];
try {
  fixture = await createFixtureSpace({ root: join(root, "space"), machineHome: cotalHome, runtime, node: process.execPath, env });
  daemon = await serveDaemon({
    paths: daemonPaths(), version: JSON.parse(readFileSync(join(runtime, "package.json"), "utf8")).version,
    stopAllowed: () => { ownershipReads++; return ownership(); },
    log: (line) => appendFileSync(join(root, "daemon.log"), `${line}\n`),
  });
  let manager: Awaited<ReturnType<typeof fixture.startManager>> | undefined;
  let lastStart: unknown;
  for (const deadline = Date.now() + 90_000; Date.now() < deadline && !manager;) {
    try { manager = await fixture.startManager(); } catch (e) { lastStart = e; await delay(300); }
  }
  if (!manager) throw new Error(`hosted Manager did not answer: ${String(lastStart)}`);
  const managerPid = manager.pid, instanceId = manager.instanceId;
  const daemonPid = readLifetimeRecord(daemonPaths().lock)?.pid;

  fixture.grant("web", ["spawn", "run", "agent-apps", "role:default"]);
  fixture.grant("narrow", ["spawn", "run", "role:default"]);

  const exchange = async (actor: string, managerInstanceId: string) => {
    const response = await fetch(`${fixture!.publicUrl}/exchange`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken: await fixture!.idpToken(), actor, view: "manager-caller", managerInstanceId }) });
    return { status: response.status, body: await response.json() as { token?: string; error?: string } };
  };
  const view = async (actor: string) => {
    const ex = await exchange(actor, instanceId);
    if (ex.status !== 200 || !ex.body.token) throw new Error(`exchange for ${actor}: ${ex.status} ${ex.body.error}`);
    const lifecycleUid = (JSON.parse(Buffer.from(ex.body.token.split(".")[1]!, "base64url").toString("utf8")) as { act: { lifecycleUid: string } }).act.lifecycleUid;
    const bound = core.managerCallerBinding(ex.body.token, { space: fixture!.space, owner: fixture!.owner, actor, lifecycleUid, instanceId });
    const opts = core.standaloneConnectOpts({ bearer: ex.body.token, sentinelCreds: fixture!.sentinelCreds, tls: false });
    const nc = await connect({ servers: fixture!.servers, ...opts, maxReconnectAttempts: 0 });
    connections.push(nc);
    const caller = await core.issuedUserCaller(nc, fixture!.space, String((opts as { name: string }).name), bound.caller);
    const service = await core.resolveService(nc, fixture!.space, core.BASELINE_LIFECYCLE_ENDPOINT, caller, { instanceId, deadlineMs: 15_000 });
    return { nc, service };
  };
  type Reply = { ok: boolean; data?: { kind?: string; apps?: Array<{ name?: string; state?: string; version?: string; actions?: string[] }>; reason?: { code?: string }; operationId?: string }; error?: { code?: string; outcome?: string } };
  const holder = await view("web");
  const ask = async (args: Record<string, unknown>): Promise<{ reply: Reply; responder?: { instanceId?: string } }> =>
    await core.invokeCommand(holder.nc, fixture!.space, holder.service, "agent-apps", args, { deadlineMs: 45_000 })
      .catch((e: unknown) => ({ reply: { ok: false, error: { code: (e as { code?: string }).code, outcome: (e as { outcome?: string }).outcome } }, responder: undefined })) as { reply: Reply; responder?: { instanceId?: string } };
  const notExecuted = (r: Reply) => r.ok === false && r.error?.code === "unavailable" && r.error.outcome === "not-executed";

  console.log("E. attached daemon");
  clearProbes();
  ownership = async () => ({ state: "owned" });
  const before = ownershipReads;
  const listed = await ask({ op: "list" });
  const codex = listed.reply.data?.apps?.find((row) => row.name === "codex");
  const probes = ownProbes();
  check("E1 an owned list reaches the guarded host over the real child IPC and runs the account probe",
    listed.reply.ok === true && listed.reply.data?.kind === "list" && ownershipReads > before && probes.includes("--version") && codex?.version === "9.8.7",
    { reply: listed.reply, probes, reads: ownershipReads - before });
  check("E1b a Manager caller sees no stored-login state and no install action", codex?.state === "installed" && (codex.actions ?? []).length === 0, codex);
  check("E2 the answer came from the selected instance", listed.responder?.instanceId === instanceId, listed.responder);

  const narrow = await view("narrow");
  const deniedReply = await core.invokeCommand(narrow.nc, fixture.space, narrow.service, "agent-apps", { op: "list" }, { deadlineMs: 15_000 })
    .then((r) => (r.reply as Reply).ok === false ? `${(r.reply as Reply).error?.code}/${(r.reply as Reply).error?.outcome}` : "resolved", (e: unknown) => e instanceof core.EpEnvelopeError ? `${e.code}/${e.outcome ?? ""}` : String(e));
  check("E3 the same person's view without agent-apps is broker-denied before execution, never not-found", deniedReply === "permission-denied/not-executed", deniedReply);

  const foreign = await exchange("web", core.mintLifecycleUid());
  check("E4 an instance this person does not own gets no view", foreign.status === 401 && typeof foreign.body.error === "string", foreign);

  const unverified: Array<[string, () => Promise<Observation>]> = [
    ["unknown", async () => ({ state: "unknown" })],
    ["not-owned", async () => ({ state: "not-owned" })],
    ["failed", async () => { throw new Error("ownership worker failed"); }],
  ];
  const rows: Record<string, unknown> = {};
  let unverifiedOk = true;
  for (const [name, read] of unverified) {
    clearProbes();
    ownership = read;
    const at = ownershipReads;
    const r = await ask({ op: "list" });
    const ran = ownProbes();
    rows[name] = { reply: r.reply, reads: ownershipReads - at, probes: ran };
    unverifiedOk &&= notExecuted(r.reply) && ownershipReads === at + 1 && ran.length === 0;
  }
  check("E5 unknown, not-owned and a failed ownership read each answer unavailable / not-executed, read again, and probe nothing", unverifiedOk, rows);

  clearProbes();
  ownership = async () => ({ state: "owned" });
  const beforeInstall = ownershipReads;
  const installReply = await ask({ op: "install", app: "codex" });
  const followUp = await ask({ op: "operation", operationId: "never-started" });
  check("E6 a remote install answers an unsupported refusal with no operation, no ownership read and no maker, installer or probe",
    installReply.reply.ok === true && installReply.reply.data?.kind === "refusal" && installReply.reply.data.reason?.code === "unsupported"
      && installReply.reply.data.operationId === undefined && ownershipReads === beforeInstall && ownProbes().length === 0,
    { reply: installReply.reply, reads: ownershipReads - beforeInstall, probes: ownProbes() });
  check("E6b a follow-up answers not-found because no operation was ever started",
    followUp.reply.ok === true && followUp.reply.data?.kind === "refusal" && followUp.reply.data.reason?.code === "not-found" && ownershipReads === beforeInstall,
    followUp.reply);

  const after = daemon.status();
  check("E7 the daemon (this process, the lifetime lock's holder) and the hosted Manager kept their PIDs and instance",
    daemonPid === process.pid && readLifetimeRecord(daemonPaths().lock)?.pid === daemonPid
      && after.managers?.[0]?.pid === managerPid && after.managers?.[0]?.instanceId === instanceId,
    { daemonPid, lock: readLifetimeRecord(daemonPaths().lock)?.pid, managerPid, instanceId, after: after.managers });

  // Hold the ownership read, lose the Manager child under it, then let ownership succeed.
  clearProbes();
  let release!: (value: Observation) => void;
  ownership = () => new Promise<Observation>((resolve) => { release = resolve; });
  const held = ownershipReads;
  const pending = ask({ op: "list" });
  for (let i = 0; i < 200 && ownershipReads === held; i++) await delay(25);
  const reading = ownershipReads > held;
  process.kill(managerPid, "SIGKILL");
  for (let i = 0; i < 200; i++) { if (daemon.status().managers?.[0]?.pid !== managerPid) break; await delay(25); }
  release({ state: "owned" });
  const lostReply = await pending;
  await delay(500);
  check("E8 a Manager child lost during the ownership read runs no probe afterwards",
    reading && lostReply.reply.ok === false && ownProbes().length === 0,
    { reading, reply: lostReply.reply, probes: ownProbes() });
} catch (error) {
  check("the daemon fixture ran to the end", false, error instanceof Error ? error.stack : error);
} finally {
  for (const nc of connections) await nc.close().catch(() => {});
  await daemon?.close().catch(() => {});
  await fixture?.close().catch(() => {});
  rmSync(root, { recursive: true, force: true });
  rmSync(shortRoot, { recursive: true, force: true });
}
console.log(`daemon-manager-agent-apps: ${passed()} passed, ${failed()} failed`);
finish();
