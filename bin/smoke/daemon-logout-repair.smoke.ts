import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs, { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { loadIdpSession, saveIdpSession } from "@cotal-ai/auth";
import { emitSentinel, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { logoutRepairViaDaemon, logoutReviewViaDaemon, logoutViaDaemon, openVerified } from "../daemon/client.js";
import { parseDesktopRequest, runDesktopBridge } from "../daemon/desktop.js";
import { DAEMON_PROTOCOL_VERSION, daemonPaths } from "../daemon/endpoint.js";
import { createDiskFullState } from "../daemon/disk-state.js";
import { recordLogoutCleanup, pendingLogoutCleanups } from "../daemon/logout-cleanup.js";
import { parseRequest } from "../daemon/protocol.js";
import { applyRepair, planRepair } from "../daemon/repair.js";
import { serveDaemon, type ServerCounters } from "../daemon/server.js";
import { createDaemonWorker } from "../daemon/worker.js";
import { DAEMON_OWNER_PROTOCOLS, type WorkerRequest } from "../daemon/worker-protocol.js";
import { workerRequestMutates } from "../daemon/worker-protocol.js";
import type { FileAccessTarget } from "../daemon/logout-entry-permissions.js";

/** The built worker of an earlier version, for the cell that needs one. */
const previousWorker = process.env.COTAL_PRE_REPAIR_WORKER;
// Whatever runs this suite may be a managed agent: no child inherits its Cotal settings or credentials.
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
Object.assign(process.env, smokeTelemetryOff);
const idp = "http://127.0.0.1:1/auth";
const mode = (path: string) => lstatSync(path).mode & 0o7777;
let passed = 0, failed = 0;

async function cell(name: string, test: (home: string, paths: ReturnType<typeof daemonPaths>) => Promise<string>) {
  const root = mkdtempSync(join(tmpdir(), "fra-"));
  const previous = { ...process.env };
  const home = join(root, "home"), runtime = join(root, "run");
  mkdirSync(home, { mode: 0o700 }); mkdirSync(runtime, { mode: 0o700 });
  mkdirSync(join(root, "config"), { mode: 0o700 });
  Object.assign(process.env, { HOME: root, XDG_CONFIG_HOME: join(root, "config"), COTAL_HOME: home, XDG_RUNTIME_DIR: runtime });
  try { const counts = await test(home, daemonPaths()); passed++; console.log(`PASS ${name}: ${counts}`); }
  catch (error) { failed++; const line = error instanceof Error ? /daemon-logout-repair\.smoke\.ts:(\d+)/.exec(error.stack ?? "")?.[1] : undefined; console.log(`FAIL ${name}: ${error instanceof Error ? error.name : "unknown"}${line ? ` at line ${line}` : ""}`); }
  finally {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    rmSync(root, { recursive: true, force: true });
  }
}

function save(home: string) {
  saveIdpSession(home, idp, { sub: "fixture-owner", token: "fixture-session", expiresAt: 2_000_000_000 });
  return join(home, "idp-sessions.json");
}

async function review(paths: ReturnType<typeof daemonPaths>) {
  const read = await logoutReviewViaDaemon({ paths, idp });
  assert.ok(!read.ok && read.detail?.fix === "permissions" && read.repair);
  return read.repair.targets;
}

await cell("running repair binds every reviewed field and preserves sign-in", async (home, paths) => {
  const file = save(home);
  const daemon = await serveDaemon({ paths, version: "0.221.0", sessionDir: home, log: () => {} });
  try {
    chmodSync(file, 0o200);
    const targets = await review(paths);
    const [target] = targets;
    assert.deepEqual(target, { path: "idp-sessions.json", kind: "file", from: "0200", to: "0600" });
    const variants: FileAccessTarget[][] = [
      [{ ...target!, path: "other" }], [{ ...target!, kind: "folder" }], [{ ...target!, from: "0300" }],
      [{ ...target!, to: "0700" }], [...targets, { ...target!, path: "extra" }],
    ];
    for (const changed of variants) {
      const denied = await logoutRepairViaDaemon({ paths, idp, targets: changed });
      assert.ok(!denied.ok && denied.code === "REVIEW_REQUIRED");
      assert.deepEqual(denied.repair?.targets, targets);
      assert.equal(mode(file), 0o200);
    }
    const done = await logoutRepairViaDaemon({ paths, idp, targets });
    assert.ok(done.ok); assert.deepEqual(done.result.targets, [{ ...target, outcome: "changed" }]);
    assert.equal(mode(file), 0o600); assert.ok(loadIdpSession(home, idp));
    const stale = await logoutRepairViaDaemon({ paths, idp, targets });
    assert.ok(!stale.ok && stale.detail?.stateChanged === true);
    return "refusals=6 writes=0; control writes=1 signouts=0";
  } finally { chmodSync(file, 0o600); await daemon.close(); }
});

function atOpen(path: string, action: () => void, accepts = (flags: number) => Boolean(flags & 0x200000)): () => void {
  const open = fs.openSync;
  fs.openSync = (name, flags, permissions) => {
    if (name === path && typeof flags === "number" && accepts(flags)) {
      fs.openSync = open; syncBuiltinESMExports(); action();
    }
    return open(name, flags, permissions);
  };
  syncBuiltinESMExports();
  return () => { fs.openSync = open; syncBuiltinESMExports(); };
}

for (const race of ["replace", "mode"] as const) await cell(`opened entry refuses ${race} race`, async (home, paths) => {
  const file = save(home);
  const daemon = await serveDaemon({ paths, version: "0.221.0", sessionDir: home, log: () => {} });
  try {
    chmodSync(file, 0o200);
    const targets = await review(paths);
    let fired = 0;
    const restore = atOpen(file, () => {
      fired++;
      if (race === "replace") { renameSync(file, `${file}.saved`); writeFileSync(file, "fixture replacement", { mode: 0o200 }); }
      else chmodSync(file, 0o300);
    });
    try {
      const done = await logoutRepairViaDaemon({ paths, idp, targets });
      assert.ok(done.ok && done.result.targets[0]?.outcome === "not-changed"); assert.equal(fired, 1);
      assert.equal(mode(file), race === "mode" ? 0o300 : 0o200);
    } finally { restore(); }
    if (race === "replace") renameSync(`${file}.saved`, file);
    chmodSync(file, 0o200);
    const control = await logoutRepairViaDaemon({ paths, idp, targets });
    assert.ok(control.ok && control.result.targets[0]?.outcome === "changed"); assert.ok(loadIdpSession(home, idp));
    return "race_fired=1 writes=0; control writes=1 signouts=0";
  } finally { chmodSync(file, 0o600); await daemon.close(); }
});

await cell("repair reports partial changes and never writes an omitted target", async (home, paths) => {
  const daemon = await serveDaemon({ paths, version: "0.221.0", sessionDir: home, log: () => {}, worker: (opts, machineHome, services, notifyStatusWatchers) => createDaemonWorker(DAEMON_OWNER_PROTOCOLS, {
    opts, machineHome, services, notifyStatusWatchers, diskFull: createDiskFullState(notifyStatusWatchers), counters: {} as ServerCounters,
  }) });
  await daemon.workerReady;
  const session = save(home);
  const spaces = join(paths.state, "account-spaces.json");
  const meshes = join(home, "meshes");
  writeFileSync(spaces, '{"v":1,"spaces":{}}', { mode: 0o200 });
  mkdirSync(meshes, { recursive: true, mode: 0o700 });
  chmodSync(meshes, 0o200);
  chmodSync(session, 0o200);
  try {
    const plain = await logoutViaDaemon({ paths, idp });
    assert.ok(!plain.ok && plain.code === "SCHEMA_INVALID" && plain.outcome === "refused");
    assert.equal(plain.message, "the cached login could not be read; nothing was cleared");
    assert.deepEqual(plain.detail, { file: "session", fix: "permissions" });
    assert.equal(plain.repair, undefined);
    assert.equal(mode(session), 0o200); assert.equal(mode(spaces), 0o200); assert.equal(mode(meshes), 0o200);
    const targets = await review(paths);
    assert.deepEqual(targets.map(row => row.path), ["idp-sessions.json", "meshes", "daemon/account-spaces.json"]);
    const omitted = await logoutRepairViaDaemon({ paths, idp, targets: targets.slice(0, 1) });
    assert.ok(!omitted.ok && omitted.code === "REVIEW_REQUIRED");
    assert.deepEqual(omitted.repair?.targets, targets);
    assert.equal(mode(session), 0o200); assert.equal(mode(spaces), 0o200); assert.equal(mode(meshes), 0o200);
    const unhook = atOpen(spaces, () => chmodSync(spaces, 0o300));
    try {
      const partial = await logoutRepairViaDaemon({ paths, idp, targets });
      assert.ok(partial.ok);
      assert.deepEqual(partial.result.targets, targets.map((row, index) => ({ ...row, outcome: index === 2 ? "not-changed" : "changed" })));
    } finally { unhook(); }
    assert.equal(mode(session), 0o600); assert.equal(mode(meshes), 0o700); assert.equal(mode(spaces), 0o300);
    for (const file of [session, meshes, spaces]) chmodSync(file, 0o200);
    assert.deepEqual(await review(paths), targets);
    const control = await logoutRepairViaDaemon({ paths, idp, targets });
    assert.ok(control.ok);
    assert.deepEqual(control.result.targets, targets.map(row => ({ ...row, outcome: "changed" })));
    assert.ok(loadIdpSession(home, idp));
    return "plain_first_refusal=1 omitted_writes=0 partial_changed=2 partial_unchanged=1; control writes=3 signouts=0";
  } finally { chmodSync(session, 0o600); chmodSync(meshes, 0o700); chmodSync(spaces, 0o600); await daemon.close(); }
});

await cell("repair reports a write whose access cannot be confirmed", async (home, paths) => {
  const file = save(home);
  const daemon = await serveDaemon({ paths, version: "0.221.0", sessionDir: home, log: () => {} });
  try {
    chmodSync(file, 0o200);
    const targets = await review(paths);
    const restore = atOpen(file, () => { throw Object.assign(new Error("fixture denies access confirmation"), { code: "EACCES" }); }, flags => Boolean(flags & fs.constants.O_NOFOLLOW) && !(flags & 0x200000));
    try {
      const reply = await logoutRepairViaDaemon({ paths, idp, targets });
      assert.ok(reply.ok && reply.result.targets[0]?.outcome === "changed-not-confirmed");
      assert.equal(mode(file), 0o600);
    } finally { restore(); }
    chmodSync(file, 0o200);
    const control = await logoutRepairViaDaemon({ paths, idp, targets });
    assert.ok(control.ok && control.result.targets[0]?.outcome === "changed");
    assert.ok(loadIdpSession(home, idp));
    return "writes=1 confirmed=0; control writes=1 confirmed=1 signouts=0";
  } finally { chmodSync(file, 0o600); await daemon.close(); }
});

async function bridge(paths: ReturnType<typeof daemonPaths>, body: object) {
  const output = new PassThrough();
  let text = "";
  output.on("data", chunk => { text += String(chunk); });
  await runDesktopBridge({ version: "0.221.0", resolveTarget: () => ({ paths }), input: Readable.from([JSON.stringify(body) + "\n"]), output });
  return JSON.parse(text.trim());
}

await cell("stopped repair reveals blocked child and preserves special bits", async (home, paths) => {
  save(home);
  const folder = dirname(paths.lock), file = join(folder, "account-spaces.json");
  mkdirSync(folder, { mode: 0o700 });
  writeFileSync(file, '{"v":1,"spaces":{}}', { mode: 0o200 });
  chmodSync(folder, 0o2000);
  try {
    const read = await bridge(paths, { op: "logout-review", idp });
    assert.deepEqual(read.error?.repair?.targets, [{ path: "daemon", kind: "folder", from: "2000", to: "2700" }]);
    const first = await bridge(paths, { op: "logout-repair", idp, targets: read.error.repair.targets });
    assert.equal(first.result?.targets?.[0]?.outcome, "changed"); assert.equal(mode(folder), 0o2700);
    const next = await bridge(paths, { op: "logout-review", idp });
    assert.deepEqual(next.error?.repair?.targets, [{ path: "daemon/account-spaces.json", kind: "file", from: "0200", to: "0600" }]);
    const second = await bridge(paths, { op: "logout-repair", idp, targets: next.error.repair.targets });
    assert.equal(second.result?.targets?.[0]?.outcome, "changed"); assert.equal(mode(file), 0o600); assert.ok(loadIdpSession(home, idp));
    return "reviews=2 writes=2 signouts=0 special_bits_kept=1";
  } finally { chmodSync(folder, 0o700); chmodSync(file, 0o600); }
});

await cell("linked and unsafe targets never reach the bridge or the writer", async (home, paths) => {
  const file = join(home, "idp-sessions.json"), outside = join(dirname(home), "other");
  writeFileSync(outside, "fixture", { mode: 0o200 });
  symlinkSync(outside, file);
  const read = await bridge(paths, { op: "logout-review", idp });
  assert.equal(read.error?.detail?.fix, "permissions"); assert.equal(read.error?.repair, undefined);
  assert.equal(mode(outside), 0o200);
  const request = { op: "logout-repair", idp, targets: [{ path: "idp-sessions.json", kind: "file", from: "0200", to: "0600" }] };
  assert.deepEqual(parseDesktopRequest(request), request);
  const invalid = ["/absolute", "inside/../other", "control\u0001", "C:/drive", "", "a//b"];
  for (const path of invalid) {
    const frame = { ...request, targets: [{ ...request.targets[0]!, path }] };
    assert.throws(() => parseDesktopRequest(frame));
    const parsed = parseRequest(JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, id: "fixture", ...frame }));
    assert.ok(!parsed.ok && parsed.code === "BAD_FIELD");
  }
  chmodSync(outside, 0o600);
  return `unsafe_refusals=${invalid.length + 1} writes=0; control parsed=1`;
});

await cell("linked ancestor and foreign owner suppress the repair offer", async (home, paths) => {
  save(home);
  const outside = join(dirname(home), "other"), daemon = join(home, "daemon");
  mkdirSync(outside, { mode: 0o700 });
  const file = join(outside, "account-spaces.json");
  writeFileSync(file, '{"v":1,"spaces":{}}', { mode: 0o200 });
  symlinkSync(outside, daemon);
  let answer = await bridge(paths, { op: "logout-review", idp });
  assert.equal(answer.error?.detail?.fix, "permissions"); assert.equal(answer.error?.repair, undefined);
  rmSync(daemon); renameSync(outside, daemon);
  const relocated = join(daemon, "account-spaces.json"), lstat = fs.lstatSync;
  const foreignLstat = ((path: fs.PathLike, options?: fs.StatOptions) => {
    const result = lstat(path, options);
    if (path === relocated && result) Object.defineProperty(result, "uid", { value: process.geteuid!() + 1 });
    return result;
  }) as typeof fs.lstatSync;
  Object.defineProperty(fs, "lstatSync", { value: foreignLstat });
  syncBuiltinESMExports();
  try {
    answer = await bridge(paths, { op: "logout-review", idp });
    assert.equal(answer.error?.detail?.fix, "permissions"); assert.equal(answer.error?.repair, undefined);
    assert.equal(mode(relocated), 0o200);
  } finally { Object.defineProperty(fs, "lstatSync", { value: lstat }); syncBuiltinESMExports(); }
  answer = await bridge(paths, { op: "logout-review", idp });
  assert.equal(answer.error?.repair?.targets?.[0]?.path, "daemon/account-spaces.json");
  return "linked_refused=1 foreign_owner_refused=1 writes=0; control offered=1";
});

await cell("saved catalog needs separate explicit consent", async (home, paths) => {
  const catalog = join(home, "space-catalogs.json");
  const opts = { paths, daemonHome: undefined, version: "0.221.0", onlyHostedRegistrations: true };
  recordLogoutCleanup(home, { idp, sub: "fixture-owner" });
  writeFileSync(catalog, '{"ver":1,"accounts":{}}', { mode: 0o200 });
  const native = join(dirname(home), "native");
  mkdirSync(native, { mode: 0o700 });
  writeFileSync(join(native, "systemctl"), '#!/bin/sh\ncase "$*" in\n*show-environment*) printf "XDG_CONFIG_HOME=%s\\n" "$XDG_CONFIG_HOME" ;;\n*show*) printf "LoadState=not-found\\nActiveState=inactive\\n" ;;\n*) exit 42 ;;\nesac\n', { mode: 0o700 });
  process.env.PATH = `${native}:${process.env.PATH}`;
  const daemon = await serveDaemon({ paths, version: "0.221.0", sessionDir: home, log: () => {} });
  const entry = process.argv[1];
  process.argv[1] = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
  try {
    const plan = await planRepair(opts);
    const step = plan.steps.find(row => row.step === "sign-out-cleanup");
    assert.equal(step?.consent, "fix-file-access");
    assert.deepEqual(step?.access, { path: "space-catalogs.json", kind: "file", from: "0200", to: "0600" });
    await assert.rejects(applyRepair({ ...opts, digest: plan.digest, consent: [] }));
    assert.equal(mode(catalog), 0o200); assert.equal(pendingLogoutCleanups(home).length, 1);
    renameSync(catalog, `${catalog}.saved`); writeFileSync(catalog, '{"ver":1,"accounts":{}}', { mode: 0o200 });
    await assert.rejects(applyRepair({ ...opts, digest: plan.digest, consent: ["fix-file-access"] }));
    assert.equal(mode(catalog), 0o200); assert.equal(pendingLogoutCleanups(home).length, 1);
    const beforeMode = await planRepair(opts);
    chmodSync(catalog, 0o300);
    await assert.rejects(applyRepair({ ...opts, digest: beforeMode.digest, consent: ["fix-file-access"] }));
    assert.equal(mode(catalog), 0o300); assert.equal(pendingLogoutCleanups(home).length, 1);
    chmodSync(catalog, 0o200);
    const fresh = await planRepair(opts);
    await applyRepair({ ...opts, digest: fresh.digest, consent: ["fix-file-access"], throwOnFailure: true });
    assert.deepEqual(pendingLogoutCleanups(home), []); assert.equal(mode(catalog), 0o600);
    recordLogoutCleanup(home, { idp, sub: "fixture-owner" });
    save(home);
    const readable = await planRepair(opts);
    assert.equal(readable.steps.find(row => row.step === "sign-out-cleanup")?.access, undefined);
    assert.equal(readable.steps.find(row => row.step === "sign-out-cleanup")?.consent, undefined);
    const bytes = readFileSync(catalog);
    await applyRepair({ ...opts, digest: readable.digest, consent: [], throwOnFailure: true });
    assert.deepEqual(readFileSync(catalog), bytes); assert.ok(loadIdpSession(home, idp));
    return "refusals=3 writes=0; control writes=1 cleanups=2 signouts=0";
  } finally { process.argv[1] = entry!; chmodSync(catalog, 0o600); await daemon.close(); }
});

await cell("the terminal's plan names the file and its access change, and applies nothing without --yes", async (home, paths) => {
  const catalog = join(home, "space-catalogs.json");
  recordLogoutCleanup(home, { idp, sub: "fixture-owner" });
  writeFileSync(catalog, '{"ver":1,"accounts":{}}', { mode: 0o200 });
  const native = join(dirname(home), "native");
  mkdirSync(native, { mode: 0o700 });
  writeFileSync(join(native, "systemctl"), '#!/bin/sh\ncase "$*" in\n*show-environment*) printf "XDG_CONFIG_HOME=%s\\n" "$XDG_CONFIG_HOME" ;;\n*show*) printf "LoadState=not-found\\nActiveState=inactive\\n" ;;\n*) exit 42 ;;\nesac\n', { mode: 0o700 });
  const env = { ...process.env, PATH: `${native}:${process.env.PATH}`, COTAL_SKIP_CONNECTOR_SEED: "1" };
  const entry = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
  const repair = (...args: string[]) => new Promise<{ code: number; stdout: string; shown: string }>(resolve => {
    execFile(process.execPath, [entry, "daemon", "repair", ...args], { env, cwd: dirname(home), timeout: 60_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? typeof error.code === "number" ? error.code : -1 : 0, stdout, shown: `${stdout}${stderr}`.replace(/\s+/g, " ") });
    });
  });
  // This process answers for the background service, so the commands run beside it and never block it.
  const daemon = await serveDaemon({ paths, version: "0.221.0", sessionDir: home, log: () => {} });
  try {
    const plain = await repair("--plain");
    assert.equal(plain.code, 0, plain.shown);
    assert.ok(plain.shown.includes("First give your account access again to the file space-catalogs.json in the Cotal folder: 0200 becomes 0600."), plain.shown);
    const plan = JSON.parse((await repair("--json")).stdout).result;
    assert.ok(plain.shown.includes(`--apply ${plan.digest} --yes`), plain.shown);
    const refused = await repair("--apply", plan.digest, "--json");
    assert.notEqual(refused.code, 0);
    assert.equal(JSON.parse(refused.stdout).error?.cause?.code, "CONSENT_REQUIRED", refused.shown);
    assert.equal(mode(catalog), 0o200); assert.equal(pendingLogoutCleanups(home).length, 1);
    chmodSync(catalog, 0o600);
    const readable = await repair("--plain");
    assert.ok(readable.shown.includes("Finish cleaning up after sign-out."), readable.shown);
    assert.ok(!readable.shown.includes("access again"), readable.shown);
    return "plans=2 refusals=1 writes=0; control plans=1";
  } finally { chmodSync(catalog, 0o600); await daemon.close(); }
});

await cell("repair is excluded during a sign-in", async (home, paths) => {
  const file = save(home);
  const blockedFile = join(paths.state, "account-spaces.json");
  let arrived!: () => void;
  const requested = new Promise<void>(resolve => { arrived = resolve; });
  const provider = createServer(() => { arrived(); });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const address = provider.address();
  assert.ok(address && typeof address !== "string");
  const daemon = await serveDaemon({ paths, version: "0.221.0", sessionDir: home, log: () => {} });
  try {
    writeFileSync(blockedFile, '{"v":1,"spaces":{}}', { mode: 0o200 });
    const targets = await review(paths);
    const socket = await openVerified({ paths });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      socket.write(JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, id: "fixture", op: "login-start", idp: `http://127.0.0.1:${address.port}/auth` }) + "\n");
      await Promise.race([requested, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("fixture sign-in did not reach provider")), 4000); })]);
      const blocked = await logoutRepairViaDaemon({ paths, idp, targets });
      assert.ok(!blocked.ok && blocked.code === "LOGIN_IN_PROGRESS"); assert.equal(mode(blockedFile), 0o200);
      assert.equal(workerRequestMutates({ v: DAEMON_PROTOCOL_VERSION, id: "fixture", op: "logout-repair", idp, targets }), true);
    } finally { clearTimeout(timer); socket.destroy(); }
    await daemon.close();
    const control = await bridge(paths, { op: "logout-repair", idp, targets });
    assert.equal(control.result?.targets?.[0]?.outcome, "changed"); assert.ok(loadIdpSession(home, idp));
    return "busy_refused=1 writes=0; control writes=1 signouts=0";
  } finally {
    chmodSync(file, 0o600);
    provider.closeAllConnections();
    await daemon.close();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
});

if (previousWorker) await cell("previous worker refuses unknown repair without starting sign-in", async (home, paths) => {
  const { createDaemonWorker } = await import(previousWorker) as typeof import("../daemon/worker.js");
  let dispatch!: (request: WorkerRequest) => Promise<import("../daemon/protocol.js").DaemonResponse>;
  const counters = { requestsRefused: 0, loginsStarted: 0 } as ServerCounters;
  const daemon = await serveDaemon({ paths, version: "0.221.0", sessionDir: home, log: () => {}, worker: async (opts, machineHome, services, notifyStatusWatchers) => {
    const worker = await createDaemonWorker(DAEMON_OWNER_PROTOCOLS, { opts, machineHome, services, counters, notifyStatusWatchers, diskFull: createDiskFullState(notifyStatusWatchers) });
    dispatch = request => new Promise(resolve => worker.handle(request, {
      write: async frame => { resolve(frame); }, replyTask: () => {}, restartOwner: () => "fixture",
      loginStarted: () => { throw new Error("unknown operation started sign-in"); }, loginFinished: () => {},
    }));
    return worker;
  } });
  try {
    const base = { v: DAEMON_PROTOCOL_VERSION, id: "fixture", idp } as const;
    const refused = await dispatch({ ...base, op: "logout-repair", targets: [{ path: "idp-sessions.json", kind: "file", from: "0200", to: "0600" }] });
    assert.ok(!refused.ok && refused.error.code === "UNKNOWN_OP");
    assert.equal(counters.loginsStarted, 0);
    assert.ok((await dispatch({ ...base, op: "logout-review" })).ok);
    return "unknown_ops=1 signins=0; control reviews=1";
  } finally { await daemon.close(); }
});

emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
