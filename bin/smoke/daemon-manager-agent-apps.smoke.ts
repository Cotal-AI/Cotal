// Real broker, exchange, hosted Manager and service socket. Only the native ownership
// observation and harness executables are fixtures. No sign-in or installer should run.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connect } from "@nats-io/transport-node";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { createFixtureSpace } from "./_fixture-space.mjs";

if (process.platform !== "linux") skipSuite(`daemon-manager-agent-apps: private Linux runtime directory only; skipped on ${process.platform}`);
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
const probeLog = join(home, "probes.log");
const makerDir = join(home, ".local", "bin");
mkdirSync(makerDir, { recursive: true, mode: 0o700 });
const fake = (name: string, answer: string) => {
  const file = join(makerDir, name);
  writeFileSync(file, `#!/bin/sh\nprintf '%s %s:%s\\n' "$PPID" "${name}" "$*" >> "$HOME/probes.log"\n[ "$1" = --version ] || exit 2\nprintf '%s\\n' '${answer}'\n`);
  chmodSync(file, 0o700);
};
for (const shell of [".bash_profile", ".zprofile", ".zlogin"]) writeFileSync(join(home, shell), 'export PATH="$HOME/.local/bin:/usr/bin:/bin"\n');
fake("codex", "codex-cli 9.8.7");
fake("claude", "2.1.332 (Claude Code)");
fake("uv", "uv 1.2.3");
fake("jcode", "jcode v0.99.1 (123abc)");
fake("opencode", "2.4.3");
const ownProbes = (): string[] => existsSync(probeLog)
  ? readFileSync(probeLog, "utf8").split("\n").filter((line) => line.startsWith(`${process.pid} `)).map((line) => line.slice(String(process.pid).length + 1))
  : [];
const clearProbes = () => writeFileSync(probeLog, "");

const dist = (file: string) => pathToFileURL(join(runtime, "dist", file)).href;
const core = await import(pathToFileURL(join(runtime, "node_modules", "@cotal-ai", "core", "dist", "index.js")).href) as typeof import("@cotal-ai/core");
const { serveDaemon } = await import(dist("daemon/server.js")) as typeof import("../daemon/server.js");
const { daemonPaths } = await import(dist("daemon/endpoint.js")) as typeof import("../daemon/endpoint.js");
const { readLifetimeRecord } = await import(dist("daemon/lifetime.js")) as typeof import("../daemon/lifetime.js");
// The hosted Manager is this CLI's own child: re-exec resolves from the built entry. Set after the
// imports so no module reads this process as the CLI itself.
process.argv[1] = cli;

type Observation = boolean | { state: "owned" | "not-owned" | "unknown" };
let ownership: () => Promise<Observation> = async () => ({ state: "owned" });
let ownershipReads = 0;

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
  const manager = await fixture.startManager();
  const managerPid = manager.pid, instanceId = manager.instanceId;
  const daemonPid = readLifetimeRecord(daemonPaths().lock)?.pid;

  fixture.grant("web", ["agent-apps"]);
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
  type Reply = { ok: boolean; data?: import("../daemon/protocol.js").AgentAppVersions; error?: { code?: string; outcome?: string } };
  const holder = await view("web");
  const ask = async (args: Record<string, unknown>): Promise<{ reply: Reply; responder?: { instanceId?: string } }> =>
    await core.invokeCommand(holder.nc, fixture!.space, holder.service, "agent-apps", args, { deadlineMs: 45_000 })
      .catch((e: unknown) => ({ reply: { ok: false, error: { code: (e as { code?: string }).code, outcome: (e as { outcome?: string }).outcome } }, responder: undefined })) as { reply: Reply; responder?: { instanceId?: string } };
  const list = () => ask({ op: "list" });
  clearProbes();
  const listed = await list();
  const find = (reply: Reply, name: string) => reply.data?.apps.find(row => row.name === name);
  const version = (reply: Reply, name: string) => {
    const row = find(reply, name);
    return row?.state === "installed" ? row.version : undefined;
  };
  check("owned list returns only versions from the selected Manager", listed.reply.ok && listed.responder?.instanceId === instanceId &&
    version(listed.reply, "codex") === "9.8.7" && version(listed.reply, "claude") === "2.1.332" && version(listed.reply, "jcode") === "0.99.1" && version(listed.reply, "opencode") === "2.4.3", listed.reply);
  check("absent pi and unreported Hermes are distinct; uv is never probed", find(listed.reply, "pi")?.state === "missing" &&
    find(listed.reply, "hermes")?.state === "unreported" && ownProbes().sort().join() === "claude:--version,codex:--version,jcode:--version,opencode:--version", ownProbes());
  fake("codex", "codex-cli 9.9.0");
  fake("opencode", "warning: /private/node-2.7.4/bin");
  const changed = await list();
  check("a fresh read sees the replacement and never reports a version from a diagnostic", version(changed.reply, "codex") === "9.9.0" &&
    find(changed.reply, "opencode")?.state === "unreported" && !JSON.stringify(changed.reply).includes("private"), changed.reply);
  clearProbes();
  const before = ownershipReads;
  const narrow = await view("narrow");
  const deniedReply = await core.invokeCommand(narrow.nc, fixture.space, narrow.service, "agent-apps", { op: "list" }, { deadlineMs: 15_000 })
    .then((r) => (r.reply as Reply).ok === false ? `${(r.reply as Reply).error?.code}/${(r.reply as Reply).error?.outcome}` : "resolved", (e: unknown) => e instanceof core.EpEnvelopeError ? `${e.code}/${e.outcome ?? ""}` : String(e));
  check("E3 the same person's view without agent-apps is broker-denied before execution, never not-found", deniedReply === "permission-denied/not-executed", deniedReply);

  const foreign = await exchange("web", core.mintLifecycleUid());
  check("E4 an instance this person does not own gets no view", foreign.status === 401 && typeof foreign.body.error === "string", foreign.status);

  const install = await ask({ op: "install", app: "codex" });
  const extra = await ask({ op: "list", path: "/tmp" });
  check("denied, wrong instance and invalid requests reach no service probe", !install.reply.ok && !extra.reply.ok && ownershipReads === before && ownProbes().length === 0);
  const { agentAppVersionsViaDaemon } = await import(dist("daemon/client.js")) as typeof import("../daemon/client.js");
  const stalePid = await agentAppVersionsViaDaemon(daemonPaths(), fixture.space, instanceId).then(() => false, () => true);
  check("another process cannot substitute for the selected Manager PID", stalePid && ownershipReads === before && ownProbes().length === 0);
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
    unverifiedOk &&= !r.reply.ok && r.reply.error?.code === "unavailable" && ownershipReads === at + 1 && ran.length === 0;
  }
  check("unconfirmed ownership never reads as an empty inventory and probes nothing", unverifiedOk, rows);
  const after = daemon.status();
  check("E7 the daemon (this process, the lifetime lock's holder) and the hosted Manager kept their PIDs and instance",
    daemonPid === process.pid && readLifetimeRecord(daemonPaths().lock)?.pid === daemonPid
      && after.managers?.[0]?.pid === managerPid && after.managers?.[0]?.instanceId === instanceId,
    { daemonPid, lock: readLifetimeRecord(daemonPaths().lock)?.pid, managerPid, instanceId, after: after.managers });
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
