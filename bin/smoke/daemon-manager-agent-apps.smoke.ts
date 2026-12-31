// Real broker, exchange, hosted Manager and service socket. Only the native ownership
// observation and harness executables are fixtures. No sign-in or installer should run.
import { execFileSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { subscribe } from "node:diagnostics_channel";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CompactEncrypt, importJWK } from "jose";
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
const connections: Array<{ close(): Promise<void> }> = [], children: ChildProcess[] = [];
subscribe("child_process", message => { children.push((message as { process: ChildProcess }).process); });
try {
  fixture = await createFixtureSpace({ root: join(root, "space"), machineHome: cotalHome, runtime, node: process.execPath, env });
  // The service keeps the space for the account that is signed in on this computer, as after `cotal login`. It knows that account by a key of
  // its own, and the space knows the same person by another name.
  const account = createHash("sha256").update(`${new URL(fixture.idpUrl).origin}\0fixture-owner`).digest("hex"), savedSpaces = join(cotalHome, "daemon", "account-spaces.json");
  mkdirSync(join(cotalHome, "daemon"), { recursive: true, mode: 0o700 });
  writeFileSync(savedSpaces, JSON.stringify({ v: 1, spaces: { [fixture.space]: { owner: account, id: fixture.space, revision: 1 } } }), { mode: 0o600 });
  daemon = await serveDaemon({
    paths: daemonPaths(), version: JSON.parse(readFileSync(join(runtime, "package.json"), "utf8")).version,
    stopAllowed: () => { ownershipReads++; return ownership(); },
    log: (line) => appendFileSync(join(root, "daemon.log"), `${line}\n`),
  });
  const manager = await fixture.startManager();
  const managerPid = manager.pid, instanceId = manager.instanceId;
  const daemonPid = readLifetimeRecord(daemonPaths().lock)?.pid;
  const host = children.find(child => child.pid === managerPid);
  const says = await Promise.race([delay(10_000, undefined), new Promise<{ appStartHold?: boolean; person?: unknown }>(resolve => {
    host?.on("message", frame => { const answer = frame as { attemptId?: string; appStartHold?: boolean; person?: unknown }; if (answer.attemptId === "who") resolve(answer); });
    host?.send({ kind: "machine-generation", attemptId: "who", op: "inspect" });
  })]);
  check("the hosted Manager tells the service which account of this computer it runs for, and what its space calls that person",
    says?.appStartHold === true && JSON.stringify(says.person) === JSON.stringify({ account, owner: fixture.owner }), { host: host !== undefined, says });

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

  // The owner's changes: a right of its own, this computer's own switch, and an update that runs once.
  ownership = async () => ({ state: "owned" });
  const updates = join(home, "claude-updates"), ran = () => existsSync(updates) ? readFileSync(updates, "utf8").trim().split("\n").length : 0;
  writeFileSync(join(home, "claude-version"), "2.1.332 (Claude Code)\n");
  writeFileSync(join(makerDir, "claude"), `#!/bin/sh
case "$1" in
  --version) cat "$HOME/claude-version";;
  update) echo run >> "$HOME/claude-updates"; echo '2.2.0 (Claude Code)' > "$HOME/claude-version";;
  *) exit 2;;
esac
`, { mode: 0o700 });
  type AppChange = { operationId?: string; phase?: string; reason?: string; app?: { state: string; version?: string }; error?: string };
  const changeFrom = async (from: Awaited<ReturnType<typeof view>>, args: Record<string, unknown>): Promise<AppChange> => {
    const failure = (error: unknown): AppChange => { const { code, outcome } = error as { code?: string; outcome?: string }; return { error: `${code}/${outcome}` }; };
    return core.invokeCommand(from.nc, fixture!.space, from.service, "agent-app-manage", args, { deadlineMs: 45_000 })
      .then(({ reply }) => { const { ok, data, error } = reply as { ok: boolean; data?: AppChange; error?: unknown }; return ok ? data! : failure(error); }, failure);
  };
  const update = (version: string) => ({ op: "start", operationId: `${Date.now()}-${randomBytes(16).toString("hex")}`, name: "claude", action: "update", precondition: { state: "installed", version } });
  const settled = async (from: Awaited<ReturnType<typeof view>>, args: ReturnType<typeof update>): Promise<AppChange> => {
    let seen = await changeFrom(from, args);
    for (const until = Date.now() + 60_000; seen.phase === "pending" && Date.now() < until; await delay(200)) seen = await changeFrom(from, { op: "read", operationId: args.operationId });
    return seen;
  };
  const said = ({ phase, reason, error }: AppChange) => error ?? (reason ? `${phase}/${reason}` : phase);
  fixture.grant("apps", ["agent-apps-manage"]);
  fixture.grant("broad", ["spawn", "run", "admin", "agent-apps", "agent-skills", "role:default"]);
  const owner = await view("apps"), broad = await view("broad");
  const first = update("2.1.332"), updated = await settled(owner, first);
  check("the owner's client with the right updates an app through the Manager and the service", updated.phase === "succeeded" && updated.app?.version === "2.2.0" && updated.operationId === first.operationId && ran() === 1, updated);
  const again = await changeFrom(owner, first), foreignRead = await changeFrom(broad, { op: "read", operationId: first.operationId });
  check("the same request again gets the same answer and runs nothing", again.phase === "succeeded" && again.app?.version === "2.2.0" && ran() === 1, again);
  const withoutRight = [said(foreignRead), said(await changeFrom(broad, update("2.2.0"))), said(await changeFrom(holder, update("2.2.0")))];
  check("no other right reaches it: admin, spawn, run, the list of apps and the skills are refused before anything runs",
    withoutRight.every(answer => answer === "permission-denied/not-executed") && ran() === 1, withoutRight);
  const cotal = (...words: string[]) => JSON.parse(execFileSync(process.execPath, [cli, "host", "apps", ...words, "--json"], { env, cwd: root, encoding: "utf8", timeout: 60_000 })).result as
    { changes: string; history: { app: string; action: string; result: string; version?: string }[] };
  const off = cotal("deny"), blocked = await changeFrom(owner, update("2.2.0")), on = cotal("allow");
  check("this computer's own switch blocks it, and both the switch and the list of changes are read here",
    off.changes === "off" && said(blocked) === "refused/switched-off" && on.changes === "on" && ran() === 1 &&
    on.history.map(row => `${row.app} ${row.action} ${row.result} ${row.version}`).join() === "claude update done 2.2.0", { off, blocked, on });
  ownership = async () => ({ state: "unknown" });
  const unowned = await changeFrom(owner, update("2.2.0"));
  ownership = async () => ({ state: "owned" });
  check("a service that is not confirmed as this computer's own changes nothing", said(unowned) === "refused/not-authorized" && ran() === 1, unowned);
  fixture.changeScope("apps", ["agent-apps"]);
  const lost = await changeFrom(owner, update("2.2.0"));
  check("a right that was taken away is refused on the connection that is still open", lost.error === "permission-denied/not-executed" && ran() === 1, lost);

  // The owner's sign-in and sign-out of an app: a right of its own, and a link and a code that only the client which asked for them ever sees.
  writeFileSync(join(makerDir, "codex"), `#!${process.execPath}
const { createHash, randomBytes } = require('node:crypto');
const { existsSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const at = name => process.env.HOME + '/codex-' + name, [command, sub] = process.argv.slice(2);
if (command === '--version') { console.log('codex-cli 9.9.0'); process.exit(0); }
if (command === 'login' && sub === 'status') { if (existsSync(at('signed-in'))) process.exit(0); console.error('Not logged in'); process.exit(1); }
if (command === 'login' && sub === '--with-api-key') {
  const key = readFileSync(0, 'utf8').trim(), open = [process.argv, process.env].some(place => JSON.stringify(place).includes(key));
  console.error(key);
  writeFileSync(at('given'), createHash('sha256').update(key).digest('hex') + (open ? ' also in the open' : '')); writeFileSync(at('signed-in'), ''); process.exit(0);
}
if (command === 'logout') { rmSync(at('signed-in'), { force: true }); process.exit(0); }
if (command !== 'app-server') process.exit(3);
writeFileSync(at('pid'), String(process.pid));
const loginId = 'c0de0000-0000-4000-8000-000000000001', send = value => process.stdout.write(JSON.stringify(value) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: {} });
  if (method === 'account/login/start') {
    const raw = randomBytes(4).toString('hex').toUpperCase(), userCode = raw.slice(0, 4) + '-' + raw.slice(4);
    process.stderr.write(userCode + '\\n');
    send({ id, result: { type: 'chatgptDeviceCode', loginId, userCode, verificationUrl: 'https://auth.openai.com/codex/device' } });
    setInterval(() => { if (existsSync(at('approve'))) { rmSync(at('approve')); writeFileSync(at('signed-in'), ''); send({ method: 'account/login/completed', params: { loginId, success: true } }); } }, 50);
  }
  if (method === 'account/login/cancel') send({ id, result: { status: 'canceled' } });
});
`, { mode: 0o700 });
  type AppAccount = AppChange & { approval?: { url: string; userCode: string; expiresAt: number }; seal?: { key: { kty: string; crv: string; x: string; y: string }; expiresAt: number }; confirmation?: string; agents?: number; result?: string; reasons?: string[] };
  const accountFrom = async (from: Awaited<ReturnType<typeof view>>, args: Record<string, unknown>): Promise<AppAccount> => {
    const failure = (error: unknown): AppAccount => { const { code, outcome } = error as { code?: string; outcome?: string }; return { error: `${code}/${outcome}` }; };
    return core.invokeCommand(from.nc, fixture!.space, from.service, "agent-app-account", args, { deadlineMs: 45_000 })
      .then(({ reply }) => { const { ok, data, error } = reply as { ok: boolean; data?: AppAccount; error?: unknown }; return ok ? data! : failure(error); }, failure);
  };
  const begin = (action: "sign-in" | "sign-out" | "set-key") => ({ op: "start", action, name: "codex", operationId: `${Date.now()}-${randomBytes(16).toString("hex")}` });
  /** Read until it says more than that it runs, or until the link and the code are gone too. */
  const further = async (from: Awaited<ReturnType<typeof view>>, id: string, first: AppAccount, past: (seen: AppAccount) => boolean): Promise<AppAccount> => {
    let seen = first;
    for (const until = Date.now() + 60_000; !past(seen) && Date.now() < until; await delay(200)) seen = await accountFrom(from, { op: "read", operationId: id });
    return seen;
  };
  // A Manager whose starts are paused for a moment answers nothing at all.
  const running = (seen: AppAccount) => seen.phase === "pending" || seen.error?.startsWith("unavailable/") === true, open = (seen: AppAccount) => running(seen) || seen.reason === "approval-required";
  const signInOpen = async (from: Awaited<ReturnType<typeof view>>) => { const request = begin("sign-in"); return { id: request.operationId, seen: await further(from, request.operationId, await accountFrom(from, request), seen => !running(seen)) }; };
  const codexGone = () => { try { process.kill(Number(readFileSync(join(home, "codex-pid"), "utf8")), 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; } };
  /** Everything that this computer, its Manager, the sign-in service and the broker have written. */
  const written = (word: string) => {
    let files = 0;
    const found: string[] = [];
    for (const folder of [root, shortRoot]) for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      // The broker can remove one of its files between the two looks.
      try { if (readFileSync(file).includes(word)) found.push(file); files++; } catch { /* gone */ }
    }
    return { files, found };
  };
  fixture.grant("account", ["agent-apps-account"]);
  fixture.grant("second", ["agent-apps-account"]);
  fixture.grant("changer", ["agent-apps-manage"]);
  const signer = await view("account"), second = await view("second"), changer = await view("changer");
  const opened = await signInOpen(signer), code = opened.seen.approval?.userCode ?? "no code";
  check("the client that asked for a sign-in gets the provider's link and a code", opened.seen.phase === "needs-user" && opened.seen.approval?.url === "https://auth.openai.com/codex/device" &&
    /^[A-F0-9]{4}-[A-F0-9]{4}$/.test(code) && opened.seen.approval.expiresAt > Date.now(), { ...opened.seen, approval: Object.keys(opened.seen.approval ?? {}) });
  const others = [said(await accountFrom(second, { op: "read", operationId: opened.id })), said(await accountFrom(broad, { op: "read", operationId: opened.id })), said(await accountFrom(holder, { op: "read", operationId: opened.id })),
    said(await accountFrom(broad, begin("sign-in"))), said(await accountFrom(changer, begin("sign-out")))];
  check("another client of the same person sees nothing of it, and no other right reaches the command: admin, spawn, run and the right to change apps are refused",
    others.join() === ["unknown/unconfirmed", ...Array(4).fill("permission-denied/not-executed")].join(), others);
  const during = written(code);
  writeFileSync(join(home, "codex-approve"), "");
  const signedIn = await further(signer, opened.id, opened.seen, seen => !open(seen)), afterwards = written(code);
  check("the approval at the provider signs the app in, and the app says so itself", signedIn.phase === "succeeded" && signedIn.result === "signed-in" && codexGone(), signedIn);
  check("the code stands in no log, record, list, stream or other file here, during the sign-in and after it", during.files > 20 && during.found.length === 0 && afterwards.found.length === 0, { during, afterwards });
  const request = begin("sign-out"), question = await further(signer, request.operationId, await accountFrom(signer, request), seen => !running(seen));
  const signedOut = await further(signer, request.operationId, await accountFrom(signer, { op: "confirm", operationId: request.operationId, confirmation: question.confirmation }), seen => !running(seen));
  check("a sign-out asks with the number of agents, and the yes signs the app out", question.reason === "confirmation-required" && question.agents === 0 &&
    signedOut.phase === "succeeded" && signedOut.result === "signed-out" && !existsSync(join(home, "codex-signed-in")), { question, signedOut });
  // An API key: sealed by the client, opened only by this computer's service, and given to the app alone.
  const apiKey = `sk-made-up-${randomBytes(24).toString("base64url")}`, wanted = begin("set-key"), bytes = new TextEncoder();
  const asked = await further(signer, wanted.operationId, await accountFrom(signer, wanted), seen => !running(seen));
  const sealed = !asked.seal ? "no key pair" : await new CompactEncrypt(bytes.encode(apiKey)).setProtectedHeader({ alg: "ECDH-ES", enc: "A256GCM" })
    .setKeyManagementParameters({ apu: bytes.encode(wanted.operationId), apv: bytes.encode(instanceId) }).encrypt(await importJWK(asked.seal.key, "ECDH-ES"));
  const byAnother = said(await accountFrom(second, { op: "seal", operationId: wanted.operationId, sealed }));
  const keySet = await further(signer, wanted.operationId, await accountFrom(signer, { op: "seal", operationId: wanted.operationId, sealed }), seen => !running(seen) && seen.reason !== "key-required");
  const given = existsSync(join(home, "codex-given")) ? readFileSync(join(home, "codex-given"), "utf8") : "", anywhere = [written(apiKey), written(sealed)];
  check("a key that the owner's client sealed signs the app in, and neither it nor its sealed form stands in any file here", asked.reason === "key-required" && byAnother === "unknown/unconfirmed" && keySet.phase === "succeeded" && keySet.result === "key-set" &&
    given === createHash("sha256").update(apiKey).digest("hex") && anywhere.every(({ files, found }) => files > 20 && found.length === 0), { asked, byAnother, keySet, given, anywhere });
  rmSync(join(home, "codex-signed-in"), { force: true });
  const blockedSignIn = await signInOpen(signer);
  cotal("deny");
  const switchedOff = await further(signer, blockedSignIn.id, blockedSignIn.seen, seen => !open(seen)), refusedStart = await accountFrom(signer, begin("sign-in"));
  cotal("allow");
  check("this computer's own switch ends an open sign-in and refuses the next one", blockedSignIn.seen.phase === "needs-user" && said(switchedOff) === "refused/switched-off" && codexGone() && said(refusedStart) === "refused/switched-off", { switchedOff, refusedStart });
  // Nobody asks about this key question again, so only the Manager's own watch can end it.
  fixture.grant("keys", ["agent-apps-account"]);
  const keyHolder = await view("keys"), openKey = begin("set-key"), keyQuestion = await further(keyHolder, openKey.operationId, await accountFrom(keyHolder, openKey), seen => !running(seen));
  fixture.changeScope("keys", ["agent-apps"]);
  const keyChanges = () => cotal("allow").history.filter(({ action }) => action === "set-key").map(({ result }) => result).sort().join();
  let keysListed = keyChanges();
  for (const until = Date.now() + 90_000; keysListed !== "done,not-changed" && Date.now() < until; keysListed = keyChanges()) await delay(1_000);
  check("a right that is taken away ends an open question for a key on the computer within seconds", keyQuestion.reason === "key-required" && keysListed === "done,not-changed", { reason: keyQuestion.reason, keysListed });
  const lastSignIn = await signInOpen(signer);
  fixture.changeScope("account", ["agent-apps"]);
  const withheld = await accountFrom(signer, { op: "read", operationId: lastSignIn.id });
  for (const until = Date.now() + 60_000; !codexGone() && Date.now() < until;) await delay(200);
  check("a right that is taken away ends the open sign-in on the computer, and its link and code are not told again",
    lastSignIn.seen.phase === "needs-user" && withheld.error === "permission-denied/not-executed" && codexGone() && !existsSync(join(home, "codex-signed-in")), { withheld, gone: codexGone() });

  const kept = (JSON.parse(readFileSync(savedSpaces, "utf8")) as { spaces: Record<string, { owner: string }> }).spaces[fixture.space]?.owner;
  check("all of this ran for a space that the computer keeps for its signed-in account", kept === account && account !== fixture.owner, { kept, owner: fixture.owner });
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
