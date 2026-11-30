/**
 * The Manager `agent-apps` command end to end on a real machine daemon: a real user-auth space, the
 * daemon's own `daemon serve` process, the hosted Manager child it starts with its private parent
 * channel, and the person's exact-instance `manager-caller` view from the stock `/exchange`.
 *
 * What runs is the shipped path only: the caller invokes `agent-apps` on the selected instance, the
 * Manager forwards it over its real child IPC, and the daemon hop hands it to whatever agent-app
 * host the daemon generation attached through `createHostedManagers(..., { agentApps })`. No stub
 * replaces any of that.
 *
 *  E1 the person's own exact-instance view holding `agent-apps` lists through the hosted Manager into
 *     the attached host. With `--host-unattached` (a daemon with no host) it is unavailable /
 *     not-executed instead, and nothing runs.
 *  E2 the reply is pinned to the selected instance (the responder is that Manager).
 *  E3 a view of the same person without `agent-apps` is broker-denied `permission-denied` /
 *     `not-executed`, never `not-found`.
 *  E4 an exchange for an instance id this person does not own is refused 401, so no view exists.
 *  E5 the daemon and the hosted Manager keep their PIDs and instance: nothing restarted.
 *
 * No maker binary, installer, account or network install. Linux and macOS only (the fixture space).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connect } from "@nats-io/transport-node";
import { createSuite, killAndAwaitExit, skipSuite } from "@cotal-ai/smoke-kit";
import { createFixtureSpace } from "./_fixture-space.mjs";

if (process.platform !== "linux" && process.platform !== "darwin") skipSuite(`daemon-manager-agent-apps: POSIX fixture space only; skipped on ${process.platform}`);
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];

const { check, finish, passed, failed } = createSuite();
const runtime = fileURLToPath(new URL("..", import.meta.url));
const cli = join(runtime, "dist", "cotal.js");
if (!existsSync(cli)) { console.error(`✗ ${cli} missing - build first: pnpm --filter cotal-ai... build`); process.exit(1); }
const root = realpathSync(mkdtempSync(join(tmpdir(), "dmaa-")));
const home = join(root, "home"), cotalHome = join(root, "cotal"), configHome = join(root, "config"), runDir = join(root, "rt");
for (const dir of [home, cotalHome, configHome, runDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
Object.assign(process.env, { HOME: home, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: configHome, XDG_RUNTIME_DIR: runDir });
const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !["NODE_OPTIONS", "NODE_PATH", "NOTIFY_SOCKET"].includes(key))),
  HOME: home, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: configHome, XDG_RUNTIME_DIR: runDir, DO_NOT_TRACK: "1", NO_COLOR: "1", COTAL_SKIP_CONNECTOR_SEED: "1",
};

const coreDist = (file: string) => pathToFileURL(join(runtime, "node_modules", "@cotal-ai", "core", "dist", file)).href;
const core = await import(coreDist("index.js")) as typeof import("@cotal-ai/core");

let fixture: Awaited<ReturnType<typeof createFixtureSpace>> | undefined;
let daemon: ReturnType<typeof spawn> | undefined;
const connections: Array<{ close(): Promise<void> }> = [];
try {
  fixture = await createFixtureSpace({ root: join(root, "space"), machineHome: cotalHome, runtime, node: process.execPath, env });
  daemon = spawn(process.execPath, [cli, "daemon", "serve"], { env: { ...env, COTAL_DAEMON_NATIVE_SERVICE: "1" }, cwd: home, stdio: ["ignore", "pipe", "pipe"] });
  let daemonErr = "";
  daemon.stderr?.on("data", (chunk) => { daemonErr += String(chunk); });
  let manager: Awaited<ReturnType<typeof fixture.startManager>> | undefined;
  for (const deadline = Date.now() + 90_000; Date.now() < deadline && !manager;) {
    try { manager = await fixture.startManager(); } catch { await delay(300); }
  }
  if (!manager) throw new Error(`hosted Manager did not answer: ${daemonErr.slice(-2000)}`);
  const daemonPid = daemon.pid!, managerPid = manager.pid, instanceId = manager.instanceId;

  // The person's own rows, with and without the scope, written to the space's ledger the way an
  // operator grant writes them.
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
    // The accepted row is keyed by the name this connection presented, not a fresh one.
    const caller = await core.issuedUserCaller(nc, fixture!.space, String((opts as { name: string }).name), bound.caller);
    const service = await core.resolveService(nc, fixture!.space, core.BASELINE_LIFECYCLE_ENDPOINT, caller, { instanceId, deadlineMs: 15_000 });
    return { nc, service };
  };
  const codeOf = async (p: Promise<{ reply: { ok: boolean; error?: { code?: string; outcome?: string } } }>) => {
    try { const r = await p; return r.reply.ok === false ? `${r.reply.error?.code}/${r.reply.error?.outcome}` : "resolved"; }
    catch (e) { return e instanceof core.EpEnvelopeError ? `${e.code}/${e.outcome ?? ""}` : `error: ${(e as Error).message}`; }
  };

  const holder = await view("web");
  const listed = await core.invokeCommand(holder.nc, fixture.space, holder.service, "agent-apps", { op: "list" }, { deadlineMs: 30_000 }).catch((e: unknown) => ({ reply: { ok: false, error: { code: (e as { code?: string }).code, message: String(e) } }, responder: undefined }));
  const data = listed.reply as { ok: boolean; data?: { kind?: string; apps?: unknown[]; reason?: { code?: string } }; error?: { code?: string; outcome?: string } };
  // Without an attached host the hop refuses before anything runs; with one, the host answers a list.
  const unattached = process.argv.includes("--host-unattached");
  check(unattached
    ? "E1 with no agent-app host attached, the hosted Manager's answer is unavailable / not-executed"
    : "E1 the person's exact-instance view with agent-apps lists through the hosted Manager into the attached host",
    unattached ? data.ok === false && data.error?.code === "unavailable" && data.error.outcome === "not-executed" : data.ok === true && data.data?.kind === "list" && Array.isArray(data.data.apps), data);
  console.log(`  host answer: ${JSON.stringify(data.ok ? { kind: data.data?.kind, apps: data.data?.apps?.length, reason: data.data?.reason?.code } : data.error)}`);
  check("E2 the answer came from the selected instance", (listed as { responder?: { instanceId?: string } }).responder?.instanceId === instanceId, (listed as { responder?: unknown }).responder);

  const narrow = await view("narrow");
  const denied = await codeOf(core.invokeCommand(narrow.nc, fixture.space, narrow.service, "agent-apps", { op: "list" }, { deadlineMs: 15_000 }));
  check("E3 the same person's view without agent-apps is broker-denied before execution, never not-found", denied === "permission-denied/not-executed", denied);

  const foreignId = core.mintLifecycleUid();
  const foreign = await exchange("web", foreignId);
  check("E4 an instance this person does not own gets no view", foreign.status === 401 && typeof foreign.body.error === "string", foreign);

  // Read-only: daemon status, never a second manager-start.
  const readManager = async () => (await fixture!.call(["daemon", "status", "--space", fixture!.space, "--json"]) as { result: { pid: number; managers: Array<{ pid: number; instanceId: string; restarts?: number }> } }).result;
  const after = await readManager();
  check("E5 the daemon and the hosted Manager kept their PIDs and instance", daemon.exitCode === null && after.pid === daemonPid && after.managers[0]?.pid === managerPid && after.managers[0]?.instanceId === instanceId, { daemonPid, managerPid, instanceId, after });
} catch (error) {
  check("the daemon fixture ran to the end", false, error instanceof Error ? error.stack : error);
} finally {
  for (const nc of connections) await nc.close().catch(() => {});
  if (daemon) await killAndAwaitExit(daemon, "SIGTERM").catch(() => {});
  await fixture?.close().catch(() => {});
  rmSync(root, { recursive: true, force: true });
}
console.log(`daemon-manager-agent-apps: ${passed()} passed, ${failed()} failed`);
finish();
