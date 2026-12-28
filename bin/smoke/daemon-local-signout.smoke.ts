/** Local-only sign-out through the public Desktop bridge and the daemon socket. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PassThrough, Readable } from "node:stream";
import { listIdpAccounts, loadIdpSession, saveIdpSession } from "@cotal-ai/auth";
import { registry } from "@cotal-ai/core";
import { peerCredentials } from "@cotal-ai/seat";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { acquireLock, meshFile, recordMesh, spaceKey, spaceSegment, type ConversationSignOut } from "@cotal-ai/workspace";
import { runDesktopBridge } from "../daemon/desktop.js";
import { daemonPaths, daemonPathsFor } from "../daemon/endpoint.js";
import { queryDaemon } from "../daemon/client.js";
import type { DaemonStatus, LogoutReview } from "../daemon/protocol.js";
import { serveDaemon } from "../daemon/server.js";
import { createFixtureSpace } from "./_fixture-space.mjs";
import { installFixtureSeat } from "./_fixture-seat.mjs";

if (process.platform !== "linux") skipSuite("daemon-local-signout smoke: Linux only");

const root = mkdtempSync(join(tmpdir(), "dls-"));
const fixtureEnvKeys = ["HOME", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "DO_NOT_TRACK"];
const savedEnv = new Map(
  [...fixtureEnvKeys, ...Object.keys(process.env).filter(key => key.startsWith("COTAL_"))]
    .map(key => [key, process.env[key]] as const),
);
let revocations = 0;
let deviceRequests = 0;
const provider = createServer((req, res) => {
  if (req.method === "POST" && req.url === "/api/auth/sign-out") revocations++;
  if (req.method === "POST" && req.url === "/api/auth/device/code") deviceRequests++;
  res.writeHead(404).end();
});
const localOnly = { stopAgents: true, localOnly: true };
const own = { token: "test-session-a", sub: "owner-a", expiresAt: Math.floor(Date.now() / 1000) + 3600 };
const other = { ...own, token: "test-session-b", sub: "owner-b" };
let failed = 0;
let fixtureNumber = 0;

function fixture() {
  const home = join(root, String(++fixtureNumber));
  const runtime = join(home, "rt");
  const config = join(home, "config");
  for (const dir of [home, runtime, config]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
  process.env.COTAL_HOME = home;
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off" });
  const address = provider.address();
  assert(address && typeof address !== "string");
  const idp = `http://127.0.0.1:${address.port}/api/auth`;
  const otherIdp = `http://127.0.0.1:${address.port}/other/auth`;
  const paths = daemonPathsFor(home, { XDG_RUNTIME_DIR: runtime });
  saveIdpSession(home, idp, own);
  saveIdpSession(home, otherIdp, other);
  async function bridge(body: Record<string, unknown>, onFrame?: (frame: Record<string, unknown>) => void, target = paths, version = "0.188.0") {
    const output = new PassThrough();
    let text = "";
    output.setEncoding("utf8").on("data", chunk => { text += chunk; });
    await runDesktopBridge({ version, resolveTarget: () => ({ paths: target, home }), peerUid: socket => peerCredentials(socket).uid,
      input: Readable.from([`${JSON.stringify({ idp, ...body })}\n`]), output });
    const frames = text.trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
    if (onFrame) frames.forEach(onFrame);
    return frames.at(-1)! as {
      ok: boolean;
      result?: { outcome?: string; damagedSession?: string; account?: { unread?: string }; signInFile?: { kind: string; digest?: string; names?: string[] }; serverRevoked?: boolean; disconnectedSpaces?: string[]; removedRegistrations?: string[]; localLoginCleared?: boolean; conversationCheck?: "unavailable" };
      error?: { code?: string; message?: string; detail?: { file?: string; fix?: string; stateChanged?: boolean; disconnectedSpaces?: string[]; signInFile?: { kind: string; digest?: string; names?: string[] }; damagedSessionKept?: boolean } };
    };
  }
  async function request(options: Record<string, unknown> = {}) {
    if (options.stopAgents === true) {
      const read = await bridge({ op: "logout-review", localOnly: options.localOnly });
      if (!read.ok) return read;
      const { idp, mode, account, spaces } = read.result as unknown as LogoutReview;
      const reviewed = { idp, mode, account, spaces: spaces.map(({ space, agents }) => ({ space, agents: agents?.map(agent => agent.id) ?? null })) };
      return bridge({ op: "logout", ...options, reviewed });
    }
    return bridge({ op: "logout", ...options });
  }
  function space(name: string, url: string, session: typeof own) {
    const owner = createHash("sha256").update(`${new URL(url).origin}\0${session.sub}`).digest("hex");
    recordMesh({ space: name, server: "nats://127.0.0.1:1", root: home, mode: "user", origin: "catalog", catalogOwner: owner,
      userAuth: { provider: "cotal", idp: { url, issuer: url, audience: "cotal" } }, ts: new Date().toISOString() });
    const dir = join(home, "daemon", spaceSegment(name));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  function start() { return serveDaemon({ paths, sessionDir: home, version: "0.188.0", peerUid: socket => peerCredentials(socket).uid }); }
  return { home, config, idp, otherIdp, bridge, request, space, start };
}

type Fixture = ReturnType<typeof fixture>;
async function check(name: string, run: (f: Fixture) => Promise<void>) {
  const before = revocations;
  try { await run(fixture()); assert.equal(revocations, before, "no provider session was revoked"); console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}:`, error instanceof Error ? error.message : error); }
}

function expectLocalSignout(reply: Awaited<ReturnType<Fixture["request"]>>) {
  assert.equal(reply.ok, true, `expected local sign-out, got ${reply.error?.code}: ${reply.error?.message}`);
  assert.equal(reply.result?.serverRevoked, false);
  assert.equal(reply.result?.localLoginCleared, true);
}

async function observeUnreadableSignIns(f: Fixture, kind: string, bytes: string) {
  const file = join(f.home, "idp-sessions.json");
  const daemon = await f.start();
  try {
    writeFileSync(file, bytes);
    if (kind === "mode-000") {
      chmodSync(file, 0);
      assert.throws(() => readFileSync(file), { code: "EACCES" });
    }
    const before = deviceRequests;
    let prompts = 0;
    const login = await f.bridge({ op: "login" }, frame => { if (frame.event === "login-prompt") prompts++; });
    const logout = await f.request();
    const local = await f.request(localOnly);
    console.log(JSON.stringify({ kind, prompts, deviceRequests: deviceRequests - before, login, logout, local }));
    assert(login.ok === false || login.result?.outcome === "failed");
    assert.equal(prompts, 0);
    assert.equal(deviceRequests, before);
    assert.equal(logout.ok, false);
    assert.equal(local.ok, false);
    if (kind === "mode-000") {
      assert.equal(statSync(file).mode & 0o777, 0);
      chmodSync(file, 0o600);
    }
    assert.equal(readFileSync(file, "utf8"), bytes);
  } finally { await daemon.close(); }
}

const damagedBytes = "{ damaged";
const fingerprint = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

async function connectedSpaceAfterDeletion(f: Fixture, accountAfter: "owner" | "member") {
  const runtime = fileURLToPath(new URL("../", import.meta.url));
  const cli = join(runtime, "dist", "cotal.js"), entry = process.argv[1];
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
    COTAL_HOME: f.home, COTAL_TELEMETRY: "off", COTAL_SKIP_CONNECTOR_SEED: "1",
  };
  const file = join(f.home, "idp-sessions.json");
  rmSync(file);
  const space = await createFixtureSpace({ root: join(f.home, "space"), machineHome: f.home, runtime, node: process.execPath, env, signInAs: () => accountAfter });
  const idp = listIdpAccounts(f.home)[0]!.idp;
  const paths = daemonPaths();
  const version = JSON.parse(readFileSync(join(runtime, "package.json"), "utf8")).version as string;
  process.argv[1] = cli;
  let daemon: Awaited<ReturnType<typeof serveDaemon>> | undefined;
  try {
    process.env.COTAL_SKIP_CONNECTOR_SEED = "1";
    daemon = await serveDaemon({ paths, sessionDir: f.home, version });
    const manager = await space.startManager();
    const seat = await installFixtureSeat({ root: join(f.home, "running-seat"), runtime, node: process.execPath, env, cwd: space.participant, space: space.space, managerInstanceId: manager.instanceId });
    const { pid } = await seat.spawn();
    const processStart = () => readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)?.split(" ")[19];
    const started = processStart();
    assert(started, "the fixture process has a start time");
    const status = async () => {
      const reply = await queryDaemon({ paths });
      assert(reply.ok, JSON.stringify(reply));
      return reply.result;
    };
    const agent = (snapshot: DaemonStatus) => snapshot.agents?.find(row => row.space === space.space && row.state === "read");
    const liveAgent = (snapshot: DaemonStatus) => {
      const row = agent(snapshot);
      return row?.state === "read" ? row.agents.find(item => item.name === "upgrade_fixture" && item.state === "running") : undefined;
    };
    const first = liveAgent(await status());
    assert(first && first.lifecycleUid, "the fixture agent must be running before deletion");
    const registration = meshFile(space.space), original = readFileSync(registration);
    const sameAgent = async () => {
      const snapshot = await status();
      const current = snapshot.managers?.find(row => row.space === space.space);
      assert.equal(current?.instanceId, manager.instanceId);
      assert.equal(current?.pid, manager.pid);
      assert.equal(snapshot.account?.spaces.find(row => row.space === space.space)?.observed, "connected");
      assert.deepEqual(liveAgent(snapshot), first);
      assert.deepEqual(readFileSync(registration), original);
      assert.doesNotThrow(() => process.kill(pid, 0));
      assert.equal(processStart(), started);
    };
    const call = (op: string, extra: Record<string, unknown> = {}) => f.bridge({ op, idp, ...extra }, undefined, paths, version);
    writeFileSync(file, damagedBytes);
    for (const deadline = Date.now() + 10_000; !daemon.status().account?.unread && Date.now() < deadline;) await delay(50);
    assert.match(daemon.status().account?.unread ?? "", /idp-sessions\.json/);
    const deletion = await call("logout", { deleteDamagedSession: fingerprint(damagedBytes) });
    assert.equal(deletion.result?.damagedSession, "deleted", `deletion did not run: ${deletion.error?.code}`);
    assert(!existsSync(file));
    const immediate = daemon.status().account;
    assert.equal(immediate?.unread, undefined, "deletion clears the old account refusal before answering");
    assert.equal(immediate?.mode, "signed-out");
    assert.deepEqual(immediate?.accounts, []);
    await sameAgent();
    for (let round = 0; round < 2; round++) {
      await delay(5500);
      assert.equal((await status()).account?.mode, "signed-out");
      await sameAgent();
    }
    const login = await call("login");
    assert.equal(login.result?.outcome, "signed-in", `sign-in did not finish: ${JSON.stringify(login)}`);
    assert.equal(loadIdpSession(f.home, idp)?.sub, `fixture-${accountAfter}`);
    await delay(5500);
    await sameAgent();
  } finally {
    await daemon?.close();
    await space.close();
    process.argv[1] = entry!;
  }
}

async function keepsFile(f: Fixture, kind: string) {
  const file = join(f.home, "idp-sessions.json");
  const original = readFileSync(file, "utf8");
  const daemon = await f.start();
  try {
    writeFileSync(file, damagedBytes);
    const review = await f.bridge({ op: "logout-review" });
    assert.equal(review.error?.detail?.signInFile?.kind, "damaged", `recovery was not offered: ${review.error?.code}`);
    const protectedBytes = kind === "readable" ? original : kind === "changed" ? "{ other damage"
      : kind === "newer version" ? '{"ver":2}' : kind === "non-number version" ? '{"ver":"1"}'
      : kind === "unknown key" ? '{"ver":1,"sessions":{"unknown":null}}' : damagedBytes;
    if (kind === "link") {
      rmSync(file);
      writeFileSync(`${file}.target`, protectedBytes, { mode: 0o600 });
      symlinkSync(`${file}.target`, file);
    } else if (kind === "changed") {
      const replacement = `${file}.replacement`;
      writeFileSync(replacement, protectedBytes, { mode: 0o600 });
      renameSync(replacement, file);
    } else writeFileSync(file, protectedBytes);
    if (kind === "mode 000") chmodSync(file, 0);
    if (kind !== "cancel") {
      const lock = kind === "locked" ? acquireLock(join(f.home, "idp-sessions.lock"), { waitMs: 0 }) : undefined;
      const reply = await f.bridge({ op: "logout", deleteDamagedSession: review.error!.detail!.signInFile!.digest }).finally(() => lock?.release());
      if (kind === "readable") {
        assert.equal(reply.result?.damagedSession, "readable");
        assert.equal(daemon.status().account?.unread, undefined);
        assert.deepEqual(daemon.status().account?.accounts?.map(account => account.sub).sort(), [own.sub, other.sub]);
      }
      else if (["newer version", "non-number version", "unknown key"].includes(kind)) assert.equal(reply.error?.detail?.signInFile?.kind, "incompatible");
      else assert.equal(reply.error?.detail?.damagedSessionKept, true);
      if (kind === "changed") assert.equal(reply.error?.message, "Cotal couldn't delete the file. Nothing was changed.");
    }
    if (kind === "mode 000") { assert.equal(statSync(file).mode & 0o777, 0); chmodSync(file, 0o600); }
    if (kind === "link") assert.equal(lstatSync(file).isSymbolicLink(), true);
    assert.equal(readFileSync(file, "utf8"), protectedBytes);
  } finally { await daemon.close(); }
}

async function truncatedSignIns(f: Fixture, missing: number, local = false) {
  const file = join(f.home, "idp-sessions.json");
  const truncated = JSON.stringify({ ver: 1, sessions: { [f.idp]: { ...own, label: "Ada" }, [f.otherIdp]: { ...other, label: "Grace" } } }).slice(0, -missing);
  writeFileSync(file, truncated);
  const daemon = await f.start();
  const before = deviceRequests;
  try {
    if (local) {
      expectLocalSignout(await f.request(localOnly));
      assert.equal(loadIdpSession(f.home, f.idp), undefined);
      assert.deepEqual(loadIdpSession(f.home, f.otherIdp), { ...other, label: "Grace" });
      return;
    }
    const expected = { kind: "damaged", digest: fingerprint(truncated), names: ["Ada", "Grace"] };
    const readStatus = () => f.bridge({ op: "status", idp: undefined });
    let status = await readStatus();
    for (const deadline = Date.now() + 10_000; !status.result?.account?.unread && Date.now() < deadline;) {
      await delay(50);
      status = await readStatus();
    }
    assert.match(status.result?.account?.unread ?? "", /idp-sessions\.json/);
    const login = await f.bridge({ op: "login" }, frame => assert.notEqual(frame.event, "login-prompt"));
    assert.deepEqual(status.result?.signInFile, expected, "status offers recovery for the truncated file");
    assert.equal(login.ok, false);
    assert.deepEqual(login.error?.detail?.signInFile, expected);
    assert.equal(deviceRequests, before);
    assert.equal(readFileSync(file, "utf8"), truncated);
    assert.equal((await f.bridge({ op: "logout", deleteDamagedSession: expected.digest })).result?.damagedSession, "deleted");
    assert(!existsSync(file));
  } finally { await daemon.close(); }
}

try {
  await new Promise<void>((resolve, reject) => { provider.once("error", reject); provider.listen(0, "127.0.0.1", resolve); });

  for (const kind of ["damaged", "newer-version", "mode-000"]) {
    await check(`bridge responses: ${kind}`, f => observeUnreadableSignIns(f, kind, kind === "damaged" ? "{ damaged"
      : JSON.stringify({ ver: kind === "newer-version" ? 2 : 1, sessions: { [f.idp]: own, [f.otherIdp]: other } })));
  }

  for (const missing of [1, 2]) await check(`truncated sign-in file (${missing} closing delimiters)`, f => truncatedSignIns(f, missing));
  await check("local sign-out still preserves the other row in a truncated file", f => truncatedSignIns(f, 2, true));

  for (const kind of ["cancel", "readable", "changed", "newer version", "non-number version", "unknown key", "mode 000", "link", "locked"]) {
    await check(kind === "cancel" ? "reading a recovery offer leaves sign-in bytes unchanged" : `keeps sign-in bytes: ${kind}`, f => keepsFile(f, kind));
  }

  await check("status from a computer-name read uses the answering service's home", async f => {
    const daemon = await f.start();
    const ambient = join(f.home, "ambient");
    mkdirSync(ambient, { mode: 0o700 });
    try {
      process.env.COTAL_HOME = ambient;
      const read = async () => {
        const reply = await f.bridge({ op: "name", idp: undefined });
        assert(reply.ok, JSON.stringify(reply));
        return reply.result as Record<string, unknown> | undefined;
      };
      assert.equal((await read())?.signInFileReadable, true);
      writeFileSync(join(f.home, "idp-sessions.json"), damagedBytes);
      assert.deepEqual((await read())?.signInFile, { kind: "damaged", digest: fingerprint(damagedBytes), names: [] });
    } finally { process.env.COTAL_HOME = f.home; await daemon.close(); }
  });

  if (process.argv.includes("--connected")) {
    for (const person of ["owner", "member"] as const) await check(`same connected agent through deletion and sign-in as ${person}`, f => connectedSpaceAfterDeletion(f, person));
  }

  await check("only the running service can delete the confirmed bytes", async f => {
    const file = join(f.home, "idp-sessions.json");
    const contents = JSON.stringify({ ver: 1, sessions: { [f.idp]: { ...own, label: "Ada" }, [f.otherIdp]: null } });
    const request = { op: "logout", deleteDamagedSession: fingerprint(contents) };
    writeFileSync(file, contents);
    assert.equal((await f.bridge(request)).error?.code, "NOT_RUNNING");
    assert.equal(readFileSync(file, "utf8"), contents);
    const daemon = await f.start();
    try {
      const login = await f.bridge({ op: "login" });
      assert.deepEqual(login.error?.detail?.signInFile, { kind: "damaged", digest: request.deleteDamagedSession, names: ["Ada"] });
      assert(!JSON.stringify(login).includes(own.token));
      const before = readdirSync(f.home).sort();
      assert.deepEqual((await f.bridge(request)).result, { kind: "logout", damagedSession: "deleted", serverRevoked: false });
      assert.deepEqual(readdirSync(f.home).sort(), before.filter(name => name !== "idp-sessions.json"));
    } finally { await daemon.close(); }
  });

  await check("readable-again", async f => {
    const daemon = await f.start();
    try {
      const reply = await f.request(localOnly);
      assert.equal(reply.ok, false);
      assert.equal(reply.error?.detail?.stateChanged, true, `expected a no-change response, got ${reply.error?.code}`);
      assert.deepEqual(loadIdpSession(f.home, f.idp), own);
    } finally { await daemon.close(); }
  });

  await check("damaged-manager-record", async f => {
    const dir = f.space("own-damaged", f.idp, own);
    const damaged = join(dir, "manager-cleanup.json");
    writeFileSync(damaged, "{damaged", { mode: 0o600 });
    const daemon = await f.start();
    try {
      const reply = await f.request();
      assert.equal(reply.ok, false, "normal sign-out must refuse this damaged record");
      assert.equal(reply.error?.detail?.file, "daemon", `expected actionable Manager refusal, got ${reply.error?.code}: ${reply.error?.message}`);
      assert.equal(reply.error?.detail?.fix, "damaged");
      expectLocalSignout(await f.request(localOnly));
      assert.equal(loadIdpSession(f.home, f.idp), undefined);
    } finally { await daemon.close(); }
  });

  await check("service-only-disconnect-and-foreign-records", async f => {
    const dir = f.space("service-only", f.idp, own);
    const marker = join(dir, "service-connect.json");
    writeFileSync(marker, JSON.stringify({ v: 1, space: "service-only" }), { mode: 0o600 });
    const foreignDir = f.space("foreign-manager", f.otherIdp, other);
    const foreignMarker = join(foreignDir, "manager-host.json");
    const foreignData = Buffer.from('{"v":1,"space":"foreign-manager"}');
    writeFileSync(foreignMarker, foreignData, { mode: 0o600 });
    const daemon = await f.start();
    try {
      const sessions = join(f.home, "idp-sessions.json");
      writeFileSync(sessions, readFileSync(sessions, "utf8").trimEnd().slice(0, -1));
      const reply = await f.request(localOnly);
      expectLocalSignout(reply);
      assert(reply.result?.disconnectedSpaces?.includes("service-only"));
      assert(!reply.result?.disconnectedSpaces?.includes("foreign-manager"));
      assert(!existsSync(marker));
      assert(!existsSync(meshFile("service-only")));
      assert.deepEqual(readFileSync(foreignMarker), foreignData);
      assert.deepEqual(loadIdpSession(f.home, f.otherIdp), other);
    } finally { await daemon.close(); }
    const restarted = await f.start();
    try { assert(!existsSync(marker), "a restart must not resume the removed service connection"); }
    finally { await restarted.close(); }
  });

  await check("shared-service-sign-in-and-other-provider", async f => {
    const unitDir = join(f.config, "systemd", "user");
    const store = join(f.home, "service-store");
    const space = "shared-test";
    const envFile = join(unitDir, "shared-test.env");
    mkdirSync(unitDir, { recursive: true, mode: 0o700 });
    mkdirSync(store, { mode: 0o700 });
    const render = (name: string, values: Record<string, string>) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
      .replace(/@([A-Z_]+)@/g, (_, key: string) => values[key]!);
    writeFileSync(envFile, render("pre-cut-manager-unit.env", { PATH: "/usr/bin", SPACE: space, SERVER: "nats://127.0.0.1:1", STATE_DIR: store }), { mode: 0o600 });
    writeFileSync(join(unitDir, `cotal-manager@${spaceKey(space)}.service`), render("pre-cut-manager-unit.service", {
      MESH: space, ROOT: f.home, WORKING_DIRECTORY: f.home, ENVIRONMENT_FILE: envFile, ENTRY: `${process.execPath} --import tsx /fixture/bin/cotal.ts`,
    }), { mode: 0o600 });
    saveIdpSession(store, f.idp, own);
    saveIdpSession(store, f.otherIdp, other);
    // A truncated closing delimiter must not discard the other provider's entry.
    const file = join(f.home, "idp-sessions.json");
    writeFileSync(file, readFileSync(file, "utf8").trimEnd().slice(0, -1));
    const daemon = await f.start();
    try {
      expectLocalSignout(await f.request(localOnly));
      assert.equal(loadIdpSession(f.home, f.idp), undefined);
      assert.equal(loadIdpSession(store, f.idp), undefined, "shared service token must be cleared");
      assert.deepEqual(loadIdpSession(f.home, f.otherIdp), other);
      assert.deepEqual(loadIdpSession(store, f.otherIdp), other);
    } finally { await daemon.close(); }
  });

  await check("local-signout-leaves-conversations-at-their-authorities", async f => {
    const seen: unknown[] = [];
    const hook: ConversationSignOut = { kind: "conversation-sign-out", name: "local-signout-smoke", async retire(input) { seen.push(input); return []; } };
    registry.register(hook);
    const dir = f.space("own-damaged", f.idp, own);
    writeFileSync(join(dir, "manager-cleanup.json"), "{damaged", { mode: 0o600 });
    const daemon = await f.start();
    try {
      const reply = await f.request(localOnly);
      expectLocalSignout(reply);
      assert.deepEqual(seen, [], "local sign-out must not attempt conversation retirement");
      assert.equal(reply.result?.conversationCheck, "unavailable");
    } finally { registry.unregister(hook.kind, hook.name); await daemon.close(); }
  });

  await check("preserve-damaged-identity-during-disconnect", async f => {
    const space = "damaged-identity-space";
    const dir = f.space(space, f.idp, own);
    const daemonDir = join(f.home, "daemon");
    const catalog = join(daemonDir, "account-spaces.json");
    const marker = join(dir, "service-connect.json");
    const identity = join(dir, "service-identity.json");
    const sentinel = Buffer.from([0, 255, 42]);
    writeFileSync(marker, JSON.stringify({ v: 1, space }), { mode: 0o600 });
    mkdirSync(identity, { mode: 0o700 });
    writeFileSync(join(identity, "sentinel"), sentinel, { mode: 0o600 });
    const daemon = await f.start();
    try {
      writeFileSync(catalog, "{damaged", { mode: 0o600 });
      const before = readdirSync(daemonDir).sort();
      const reply = await f.request(localOnly);
      expectLocalSignout(reply);
      assert.deepEqual(reply.result?.disconnectedSpaces, [space]);
      assert.deepEqual(reply.result?.removedRegistrations, [space]);
      assert.equal(loadIdpSession(f.home, f.idp), undefined);
      assert.deepEqual(loadIdpSession(f.home, f.otherIdp), other);
      assert(!existsSync(meshFile(space)));
      assert(!existsSync(marker));
      assert(!existsSync(identity));
      const [saved, ...extra] = readdirSync(dir);
      assert.match(saved ?? "", /^\.damaged-service-identity-/);
      assert.deepEqual(extra, []);
      const privateDir = join(dir, saved!);
      assert.equal(statSync(privateDir).mode & 0o777, 0o700);
      assert.deepEqual(readFileSync(join(privateDir, "service-identity.json", "sentinel")), sentinel);
      assert.deepEqual(readdirSync(daemonDir).sort(), before);
      assert.equal(readFileSync(catalog, "utf8"), "{damaged");
    } finally { await daemon.close(); }
  });

  await check("report-partial-disconnect", async f => {
    const dir = f.space("partial-space", f.idp, own);
    const marker = join(dir, "service-connect.json");
    writeFileSync(marker, JSON.stringify({ v: 1, space: "partial-space" }), { mode: 0o600 });
    const obstructed = join(dir, "register-request.json");
    mkdirSync(obstructed, { mode: 0o700 });
    const daemon = await f.start();
    try {
      writeFileSync(join(f.home, "daemon", "account-spaces.json"), "{damaged", { mode: 0o600 });
      const reply = await f.request(localOnly);
      assert.equal(reply.ok, false, "a failed cleanup must not be reported as success");
      assert.equal(reply.error?.code, "OPERATION_PARTIAL");
      assert.match(reply.error?.message ?? "", /partial-space/);
      assert.deepEqual(reply.error?.detail?.disconnectedSpaces, ["partial-space"], "exactly one space was affected");
      assert.doesNotMatch(reply.error?.message ?? "", /nothing was changed/i);
      assert(!existsSync(marker), "the reconnect intent was already removed");
      assert(statSync(obstructed).isDirectory(), "the obstructed request stays in place");
      assert.deepEqual(loadIdpSession(f.home, f.idp), own, "failed disconnect must keep the login");
    } finally { await daemon.close(); }
  });
} finally {
  await new Promise<void>(resolve => provider.close(() => resolve()));
  for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
}
if (failed) process.exitCode = 1;
