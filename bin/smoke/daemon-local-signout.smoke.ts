/** Local-only sign-out through the public Desktop bridge and the daemon socket. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PassThrough, Readable } from "node:stream";
import { listIdpAccounts, loadIdpSession, saveIdpSession, signedInMachineAccounts } from "@cotal-ai/auth";
import { registry, type Command } from "@cotal-ai/core";
import { peerCredentials } from "@cotal-ai/seat";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { acquireLock, meshFile, recordMesh, spaceKey, spaceSegment, workspaceSecretStore, type ConversationSignOut } from "@cotal-ai/workspace";
import { logoutReviewViaDaemon, logoutViaDaemon, queryDaemon } from "../daemon/client.js";
import { runDesktopBridge } from "../daemon/desktop.js";
import { accountComputerId, accountRecordDir } from "../daemon/account-identity.js";
import { daemonPaths, daemonPathsFor } from "../daemon/endpoint.js";
import type { DaemonStatus, LogoutReview } from "../daemon/protocol.js";
import { logoutOutcome } from "../../desktop/src/logout-review.js";
import { requireResult, type Frame } from "../../desktop/src/model.js";
import { signInFile } from "../../desktop/src/sign-in-file.js";
import { managerCleanupFile } from "../daemon/manager-cleanup.js";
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
let revocations = 0, followed = 0, withdrawals = 0;
/** How the account's server answers a sign-out. Unset, it doesn't know the address. */
let answer: ((req: IncomingMessage, res: ServerResponse) => void) | undefined;
/** What it gives out as the proof of a sign-in. Unset, nothing. */
let token: string | undefined;
/** How a space's own server answers when this computer's Manager is withdrawn there. */
let withdrawal: ((req: IncomingMessage, res: ServerResponse) => void) | undefined;
let deviceRequests = 0;
const provider = createServer((req, res) => {
  if (req.url === "/elsewhere") followed++;
  if (req.url?.startsWith("/spaces/")) {
    if (!req.url.endsWith("/endpoint-deregister")) return res.writeHead(404).end();
    withdrawals++;
    return withdrawal?.(req, res);
  }
  if (req.url === "/api/auth/token" && token) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token }));
  if (req.method === "POST" && req.url === "/api/auth/sign-out") {
    revocations++;
    if (answer) return answer(req, res);
  }
  if (req.method === "POST" && req.url === "/api/auth/device/code") deviceRequests++;
  res.writeHead(404).end();
});
const localOnly = { stopAgents: true, localOnly: true };
const own = { token: "test-session-a", sub: "owner-a", expiresAt: Math.floor(Date.now() / 1000) + 3600 };
const other = { ...own, token: "test-session-b", sub: "owner-b" };
let passed = 0;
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
      result?: { outcome?: string; damagedSession?: string; account?: { unread?: string }; signInFile?: { kind: string; digest?: string; names?: string[] }; serverRevoked?: boolean; disconnectedSpaces?: string[]; unconfirmedSpaces?: string[]; removedRegistrations?: string[]; localLoginCleared?: boolean; conversationCheck?: "unavailable"; computerRecord?: string };
      error?: { code?: string; message?: string; review?: LogoutReview; detail?: { file?: string; fix?: string; stateChanged?: boolean; disconnectedSpaces?: string[]; signInFile?: { kind: string; digest?: string; names?: string[] }; damagedSessionKept?: boolean } };
    };
  }
  async function request(options: Record<string, unknown> = {}) {
    if (options.stopAgents === true) {
      const read = await bridge({ op: "logout-review", localOnly: options.localOnly, ...(options.idp ? { idp: options.idp } : {}) });
      if (!read.ok) return read;
      let review = read.result as unknown as LogoutReview;
      for (let turn = 0; ; turn++) {
        const { idp, mode, account, spaces } = review;
        const reviewed = { idp, mode, account, spaces: spaces.map(({ space, agents }) => ({ space, agents: agents?.map(agent => agent.id) ?? null })) };
        const reply = await bridge({ op: "logout", ...options, reviewed });
        // A space can begin to start between the list and the answer. The app then shows the new list and asks again.
        const changed = reply.error?.code === "REVIEW_REQUIRED" ? reply.error.review : undefined;
        if (!changed || turn === 3) return reply;
        review = changed;
      }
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
  return { home, config, paths, idp, otherIdp, bridge, request, space, start };
}

type Fixture = ReturnType<typeof fixture>;
async function check(name: string, run: (f: Fixture) => Promise<void>, asks = 0) {
  const before = revocations;
  answer = token = withdrawal = undefined;
  withdrawals = 0;
  try { await run(fixture()); assert.equal(revocations - before, asks, "how often the provider was asked to revoke the session"); passed++; console.log(`PASS ${name}`); }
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
    assert.equal(shown(review, true).deletion?.kind, "damaged", `recovery was not offered: ${review.error?.code}`);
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

function truncate(f: Fixture, missing: number) {
  const file = join(f.home, "idp-sessions.json");
  const truncated = JSON.stringify({ ver: 1, sessions: { [f.idp]: { ...own, label: "Ada" }, [f.otherIdp]: { ...other, label: "Grace" } } }).slice(0, -missing);
  writeFileSync(file, truncated);
  return { file, truncated };
}

/** What the app shows for the bridge's own answer, by the code of its window. */
function shown(reply: Awaited<ReturnType<Fixture["bridge"]>>, reading: boolean) {
  try { requireResult(reply as unknown as Frame); } catch (error) {
    return { deletion: signInFile(reply.error?.detail?.signInFile), ...logoutOutcome(error, space => space, reading, false) };
  }
  throw new Error("the sign-out was not refused");
}

async function truncatedSignOut(f: Fixture, missing: number) {
  const { file, truncated } = truncate(f, missing);
  const daemon = await f.start();
  try {
    for (const op of ["logout-review", "logout"]) {
      const { deletion, summary, action } = shown(await f.bridge({ op }), op === "logout-review");
      assert.equal(deletion, undefined, `${op}: the whole file is offered for deletion`);
      assert.equal(summary, "Cotal's saved sign-in on this computer is damaged, so it can't sign you out of your account.");
      assert.deepEqual(action, { kind: "local-only", label: "Sign out on this computer only", file: "session" });
    }
    assert.equal(readFileSync(file, "utf8"), truncated, "a refusal changes nothing");
    expectLocalSignout(await f.request(localOnly));
    assert.equal(loadIdpSession(f.home, f.idp), undefined);
    assert.deepEqual(loadIdpSession(f.home, f.otherIdp), { ...other, label: "Grace" }, "the other account is still signed in");
  } finally { await daemon.close(); }
}

async function truncatedSignIns(f: Fixture, missing: number) {
  const { file, truncated } = truncate(f, missing);
  const daemon = await f.start();
  const before = deviceRequests;
  try {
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
  for (const missing of [1, 2]) await check(`signing out with a truncated file keeps the other account (${missing} closing delimiters)`, f => truncatedSignOut(f, missing));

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
    const dir = f.space("own-damaged", f.idp, own), computer = damagedRecord(f);
    const damaged = join(dir, "manager-cleanup.json");
    writeFileSync(damaged, "{damaged", { mode: 0o600 });
    const daemon = await f.start();
    try {
      const reply = await f.request();
      assert.equal(reply.ok, false, "normal sign-out must refuse this damaged record");
      assert.equal(reply.error?.detail?.file, "daemon", `expected actionable Manager refusal, got ${reply.error?.code}: ${reply.error?.message}`);
      assert.equal(reply.error?.detail?.fix, "damaged");
      const ended = await f.request(localOnly);
      expectLocalSignout(ended);
      assert.equal(loadIdpSession(f.home, f.idp), undefined);
      assert.deepEqual([ended.result?.computerRecord, computer()], [undefined, [damagedBytes, undefined]], "signing out on this computer only leaves a damaged computer record");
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

  // The window's Sign out asks the account's server first. Where that doesn't confirm it, the sign-in still ends on this computer.
  const signOut = { stopAgents: true };
  const status = (code: number, headers = {}) => (_req: IncomingMessage, res: ServerResponse) => { res.writeHead(code, headers).end(); };
  /** Everything of the other account on this computer. */
  const others = (f: Fixture) => {
    const dir = f.space("other-space", f.otherIdp, other);
    writeFileSync(join(dir, "service-connect.json"), JSON.stringify({ v: 1, space: "other-space" }), { mode: 0o600 });
    return () => ({ session: loadIdpSession(f.home, f.otherIdp), mesh: readFileSync(meshFile("other-space"), "utf8"), marker: readFileSync(join(dir, "service-connect.json"), "utf8") });
  };
  async function endsHere(f: Fixture, idp = f.idp) {
    if (idp !== f.idp) saveIdpSession(f.home, idp, own);
    const read = others(f), before = read();
    const daemon = await f.start();
    try {
      const reply = await f.request({ ...signOut, idp });
      expectLocalSignout(reply);
      assert.equal(loadIdpSession(f.home, idp), undefined);
      assert.deepEqual(read(), before, "the other account keeps everything");
      return reply;
    } finally { await daemon.close(); }
  }
  /** A space of the account whose Manager is registered at the space's own server. */
  function hostedSpace(f: Fixture, space: string, idp = f.idp) {
    f.space(space, idp, own);
    const mesh = JSON.parse(readFileSync(meshFile(space), "utf8")) as Parameters<typeof recordMesh>[0] & { userAuth: object };
    recordMesh({ ...mesh, userAuth: { ...mesh.userAuth, remote: true, endpoints: { url: `${new URL(f.idp).origin}/spaces/${space}` } } } as Parameters<typeof recordMesh>[0]);
    const store = workspaceSecretStore(f.home).identity, cleanup = managerCleanupFile(f.home, space);
    assert(store.kind === "fs");
    writeFileSync(cleanup, JSON.stringify({ version: 1, space, provider: "cotal", root: store.root, storeIdentity: store, instanceId: "k".repeat(26), phase: "hosted" }), { mode: 0o600 });
    return () => existsSync(cleanup) || existsSync(meshFile(space));
  }
  /** Damages this computer's record of the account, and reads what is left of it. */
  function damagedRecord(f: Fixture) {
    const account = signedInMachineAccounts(f.home).find(item => item.idpUrl === f.idp)!, file = join(accountRecordDir(f.home, account), "computer.json"), aside = `${file}.set-aside`;
    accountComputerId(f.home, account);
    writeFileSync(file, damagedBytes);
    return () => [file, aside].map(path => existsSync(path) ? readFileSync(path, "utf8") : undefined);
  }
  /** Signs out of an account whose own server confirms it, with one space whose server answers as given. */
  async function withSpace(f: Fixture, space: string, answers: (req: IncomingMessage, res: ServerResponse) => void) {
    answer = status(200);
    token = "test.proof.only";
    withdrawal = answers;
    const stays = hostedSpace(f, space), daemon = await f.start();
    try {
      const began = Date.now(), reply = await f.request(signOut), took = Date.now() - began;
      assert.deepEqual([reply.ok, reply.result?.serverRevoked, reply.result?.localLoginCleared], [true, true, true], `${reply.error?.code}: ${reply.error?.message}`);
      assert.deepEqual([reply.result?.disconnectedSpaces, withdrawals], [[space], 1], "the space's server is asked once");
      assert.equal(loadIdpSession(f.home, f.idp), undefined);
      assert(!stays(), "nothing of the space stays here");
      return { took, unconfirmed: reply.result?.unconfirmedSpaces, record: reply.result?.computerRecord };
    } finally { await daemon.close(); }
  }
  await check("server-gone", async f => { await endsHere(f, "http://127.0.0.1:1/api/auth"); });
  await check("server-name-gone", async f => { await endsHere(f, "https://cotal-host.invalid/api/auth"); });
  for (const [name, reply] of [["503", status(503)], ["403", status(403)], ["429", status(429, { "retry-after": "600" })], ["302", status(302, { location: "/elsewhere" })]] as const)
    await check(`server-answers-${name}`, async f => { answer = reply; await endsHere(f); assert.equal(followed, 0, "a redirect is not followed"); }, 1);
  await check("server-never-answers", async f => {
    answer = () => {};
    const began = Date.now();
    await endsHere(f);
    const took = Date.now() - began;
    assert.ok(took >= 4_500 && took < 15_000, `it waited ${took} ms for the server`);
  }, 1);
  await check("a-space-that-never-answers-leaves-the-server-its-time", async f => {
    const { took, unconfirmed } = await withSpace(f, "silent-space", () => {});
    assert.deepEqual(unconfirmed, ["silent-space"]);
    assert.ok(took >= 14_000 && took < 30_000, `the sign-out took ${took} ms`);
  }, 1);
  await check("a-space-that-refuses-is-left-and-named", async f => {
    const { took, unconfirmed } = await withSpace(f, "refusing-space", status(503));
    assert.deepEqual(unconfirmed, ["refusing-space"]);
    assert.ok(took < 10_000, `the sign-out took ${took} ms`);
  }, 1);
  await check("a-space-that-confirms-is-not-named", async f => {
    const { unconfirmed } = await withSpace(f, "confirming-space", (req, res) => {
      let body = "";
      req.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
        const { request } = JSON.parse(body) as { request: Record<string, unknown> };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...request, state: "removed", removedSpecRevision: 1, removedStatusRevision: null }));
      });
    });
    assert.equal(unconfirmed, undefined);
  }, 1);
  await check("server-says-the-sign-in-is-over", async f => {
    answer = status(401);
    const daemon = await f.start();
    try {
      const reply = await f.request(signOut);
      assert.deepEqual([reply.ok, reply.result?.serverRevoked, reply.result?.localLoginCleared], [true, true, true]);
    } finally { await daemon.close(); }
  }, 1);
  await check("the-command-still-keeps-the-sign-in", async f => {
    answer = status(503);
    const daemon = await f.start();
    try {
      const read = await logoutReviewViaDaemon({ paths: f.paths, idp: f.idp });
      assert(read.ok);
      const { idp, mode, account, spaces } = read.result;
      const reply = await logoutViaDaemon({ paths: f.paths, idp: f.idp, stopAgents: true, reviewed: { idp, mode, account, spaces: spaces.map(({ space }) => ({ space, agents: [] })) } });
      assert.equal(!reply.ok && reply.code, "OPERATION_UNKNOWN");
      assert.deepEqual(loadIdpSession(f.home, f.idp), own);
    } finally { await daemon.close(); }
  }, 1);
  await check("a-newer-sign-in-is-kept", async f => {
    const newer = { ...own, token: "test-session-newer" };
    answer = (_req, res) => { saveIdpSession(f.home, f.idp, newer); res.writeHead(503).end(); };
    const daemon = await f.start();
    try {
      const reply = await f.request(signOut);
      assert.deepEqual([reply.ok, reply.result?.serverRevoked, reply.result?.localLoginCleared], [true, false, false]);
      assert.deepEqual(loadIdpSession(f.home, f.idp), newer);
    } finally { await daemon.close(); }
  }, 1);
  await check("a-space-whose-server-is-gone-is-left", async f => {
    // The same space as in the cases above, of an account whose own server is gone.
    const idp = "http://127.0.0.1:1/api/auth", stays = hostedSpace(f, "gone-space", idp);
    const reply = await endsHere(f, idp);
    assert.deepEqual([reply.result?.disconnectedSpaces, reply.result?.unconfirmedSpaces, withdrawals], [["gone-space"], ["gone-space"], 0]);
    assert(!stays(), "nothing of the space stays here");
  });
  await check("a-damaged-computer-record-goes-with-the-sign-in", async f => {
    const read = damagedRecord(f), reply = await endsHere(f);
    assert.deepEqual([reply.result?.computerRecord, read()], ["set-aside", [undefined, damagedBytes]]);
  }, 1);
  await check("a-damaged-computer-record-stays-while-a-space-may-still-list-the-manager", async f => {
    const read = damagedRecord(f), { unconfirmed, record } = await withSpace(f, "refusing-space", status(503));
    assert.deepEqual([unconfirmed, record, read()], [["refusing-space"], "kept", [damagedBytes, undefined]]);
  }, 1);
  await check("a-damaged-computer-record-stays-with-the-sign-in", async f => {
    const read = damagedRecord(f);
    answer = status(503);
    const daemon = await f.start();
    try {
      const reply = await logoutViaDaemon({ paths: f.paths, idp: f.idp });
      assert.equal(!reply.ok && reply.code, "OPERATION_UNKNOWN");
      assert.deepEqual([loadIdpSession(f.home, f.idp), read()], [own, [damagedBytes, undefined]]);
    } finally { await daemon.close(); }
  }, 1);
  await check("a-stopped-service-moves-a-damaged-computer-record-too", async f => {
    const read = damagedRecord(f);
    answer = status(200);
    const reply = await f.request(signOut);
    assert.deepEqual([reply.ok, reply.result?.serverRevoked, reply.result?.computerRecord, read()], [true, true, "set-aside", [undefined, damagedBytes]], `${reply.error?.code}: ${reply.error?.message}`);
  }, 1);
  await check("a-stopped-service-ends-it-too", async f => {
    answer = status(503);
    const reply = await f.request(signOut);
    expectLocalSignout(reply);
    assert.equal(loadIdpSession(f.home, f.idp), undefined);
    assert.deepEqual(loadIdpSession(f.home, f.otherIdp), other);
  }, 1);
  await check("a-signed-out-account-leaves-the-list-when-it-is-removed", async f => {
    answer = status(200);
    const record = join(f.home, "daemon", "signed-out-account.json"), kept = () => existsSync(record) ? (JSON.parse(readFileSync(record, "utf8")) as { idpUrl: string }).idpUrl : undefined;
    let daemon = await f.start();
    const listed = async (address: string | undefined, when: string) => {
      const account = (await f.bridge({ op: "status", idp: undefined })).result?.account as { mode?: string; idpUrl?: string } | undefined;
      assert.deepEqual([kept(), account?.mode, account?.idpUrl], [address, "signed-out", address], when);
    };
    const again = async () => { await daemon.close(); daemon = await f.start(); };
    const absent = async (idp: string) => {
      const reply = await f.request({ ...signOut, idp });
      assert.deepEqual([reply.ok, (reply.result as { localLogin?: string } | undefined)?.localLogin], [true, "absent"], `${reply.error?.code}: ${reply.error?.message}`);
    };
    try {
      expectLocalSignout(await f.request({ ...signOut, idp: f.otherIdp }));
      assert.equal((await f.request(signOut)).result?.serverRevoked, true);
      await listed(f.idp, "the account that was signed out last");
      const read = await logoutReviewViaDaemon({ paths: f.paths, idp: f.idp });
      assert(read.ok);
      const { idp, mode, account } = read.result, command = await logoutViaDaemon({ paths: f.paths, idp: f.idp, stopAgents: true, reviewed: { idp, mode, account, spaces: [] } });
      assert(command.ok);
      await listed(f.idp, "the command line's sign-out leaves it");
      await absent(f.otherIdp);
      await listed(f.idp, "another address says nothing about it");
      await again();
      await listed(f.idp, "after a restart");
      await absent(f.idp);
      await listed(undefined, "once it was removed");
      await again();
      await listed(undefined, "and it stays away");
    } finally { await daemon.close(); }
  }, 1);
  const CLOUD = "https://cotal.cloud/api/auth", OLD_CLOUD = "https://cloud.cotal.ai/api/auth";
  /** What this computer still has of the account: its sign-in, the spaces that are on here, and the account it names as signed out last. */
  function left(f: Fixture, idp: string) {
    const records = (name: string) => { const file = join(f.home, "daemon", name); return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as { spaces?: object; idpUrl?: string } : undefined; };
    return { signedIn: loadIdpSession(f.home, idp) !== undefined, spaces: Object.keys(records("account-spaces.json")?.spaces ?? {}), signedOut: records("signed-out-account.json")?.idpUrl };
  }
  type Asked = { url: string; method?: string; authorization: string | null; body: unknown; redirect?: string; left: ReturnType<typeof left> };
  /** Signs in `idp`'s account and no other, with one space that is on here. What an earlier sign-out in this home recorded is gone. */
  function onlyAccount(f: Fixture, idp: string) {
    rmSync(join(f.home, "idp-sessions.json"));
    rmSync(join(f.home, "daemon", "signed-out-account.json"), { force: true });
    saveIdpSession(f.home, idp, own);
    const [account] = signedInMachineAccounts(f.home);
    mkdirSync(join(f.home, "daemon"), { recursive: true, mode: 0o700 });
    writeFileSync(join(f.home, "daemon", "account-spaces.json"), JSON.stringify({ v: 1, spaces: { "window-space": { owner: account!.ownerKey, id: "window-space", revision: 1 } } }), { mode: 0o600 });
  }
  /** Runs a sign-out of `idp` with Cotal Cloud's answers given here: nothing leaves this computer. Returns what was asked about the app's window. */
  async function windowAsks<T>(f: Fixture, idp: string, run: () => Promise<T>, reply: (signal: AbortSignal) => Promise<Response> = async () => new Response('{"ended":1}')) {
    const real = globalThis.fetch, asked: Asked[] = [], began = Date.now();
    onlyAccount(f, idp);
    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("/handoff/")) {
        asked.push({ url, method: init?.method, authorization: new Headers(init?.headers).get("authorization"), body: init?.body, redirect: init?.redirect, left: left(f, idp) });
        return reply(init!.signal!);
      }
      return url.startsWith("http://127.0.0.1:") ? real(input, init) : new Response(null, { status: url.endsWith("/sign-out") ? 200 : 503 });
    };
    try { return { value: await run(), asked, took: Date.now() - began }; }
    finally { globalThis.fetch = real; }
  }
  /** Asked once, with the sign-in, when this computer has finished its own records of the sign-out. */
  const once = (idp: string, at: Partial<Asked["left"]> = {}): Asked[] =>
    [{ url: `${idp}/handoff/sessions/end`, method: "POST", authorization: `Bearer ${own.token}`, body: undefined, redirect: "manual", left: { signedIn: false, spaces: [], signedOut: idp, ...at } }];
  /** "Sign out on this computer only", which the app offers where the saved sign-in is cut off. */
  async function onlyHere(f: Fixture, idp: string, running = true) {
    const daemon = running ? await f.start() : undefined;
    try {
      assert.deepEqual(left(f, idp), { signedIn: true, spaces: ["window-space"], signedOut: undefined });
      const file = join(f.home, "idp-sessions.json");
      writeFileSync(file, readFileSync(file, "utf8").trimEnd().slice(0, -1));
      const reply = await f.request({ ...localOnly, idp });
      expectLocalSignout(reply);
      assert(!JSON.stringify(reply).includes(own.token), "the answer doesn't name the sign-in");
      return reply;
    } finally { await daemon?.close(); }
  }
  /** `cotal logout --local` with a running service. */
  async function commandLine(f: Fixture, idp: string) {
    const daemon = await f.start();
    try {
      const read = await logoutReviewViaDaemon({ paths: f.paths, idp, local: true });
      assert(read.ok);
      const { mode, account, spaces } = read.result;
      assert.deepEqual(spaces, [{ space: "window-space", agents: [] }]);
      const reply = await logoutViaDaemon({ paths: f.paths, idp, local: true, stopAgents: true, reviewed: { idp: read.result.idp, mode, account, spaces: [{ space: "window-space", agents: [] }] } });
      assert(!JSON.stringify(reply).includes(own.token), "the answer doesn't name the sign-in");
      return reply;
    } finally { await daemon.close(); }
  }
  for (const idp of [CLOUD, OLD_CLOUD]) await check(`the-cloud-window-is-signed-out-too: ${new URL(idp).host}`, async f => {
    assert.deepEqual((await windowAsks(f, idp, () => onlyHere(f, idp))).asked, once(idp));
  });
  await check("the-cloud-window-is-signed-out-too: stopped service", async f => {
    assert.deepEqual((await windowAsks(f, CLOUD, () => onlyHere(f, CLOUD, false))).asked, once(CLOUD));
  });
  await check("the-cloud-window-is-signed-out-too: command line", async f => {
    const { asked, value } = await windowAsks(f, CLOUD, () => commandLine(f, CLOUD));
    assert(value.ok && "localLoginCleared" in value.result && value.result.localLoginCleared);
    assert.deepEqual(asked, once(CLOUD));
  });
  for (const [name, reply] of [
    ["401", async () => new Response(null, { status: 401 })], ["503", async () => new Response("{}", { status: 503 })],
    ["302", async () => new Response(null, { status: 302, headers: { location: "/handoff/elsewhere" } })], ["no network", async () => { throw new TypeError("fetch failed"); }],
  ] as const) await check(`the-sign-out-is-finished-whatever-cloud-says: ${name}`, async f => {
    onlyAccount(f, f.idp);
    const control = await onlyHere(f, f.idp, false);
    const { asked, value } = await windowAsks(f, CLOUD, () => onlyHere(f, CLOUD, false), reply);
    assert.deepEqual([asked, value], [once(CLOUD), control]);
  });
  await check("the-sign-out-is-finished-whatever-cloud-says: no answer", async f => {
    const { asked, took } = await windowAsks(f, CLOUD, () => onlyHere(f, CLOUD, false), signal => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error))));
    assert.deepEqual(asked, once(CLOUD));
    assert.ok(took >= 4_500 && took < 15_000, `it waited ${took} ms for Cloud`);
  });
  await check("the-cloud-window-is-signed-out-also-where-the-spaces-stay-behind", async f => {
    const { asked, value } = await windowAsks(f, CLOUD, () => {
      writeFileSync(join(f.home, "space-catalogs.json"), damagedBytes, { mode: 0o600 });
      return commandLine(f, CLOUD);
    });
    assert.equal(!value.ok && value.code, "OPERATION_PARTIAL");
    assert.deepEqual(asked, once(CLOUD));
  });
  await check("the-cloud-window-is-signed-out-also-where-the-spaces-stay-behind: no service on this computer", async f => {
    const logout = registry.resolve<Command>("command", "logout");
    const { asked } = await windowAsks(f, CLOUD, () => {
      rmSync(join(f.home, "daemon"), { recursive: true });
      writeFileSync(join(f.home, "space-catalogs.json"), damagedBytes, { mode: 0o600 });
      return assert.rejects(async () => logout.run({ values: { idp: CLOUD, local: true, json: true }, positionals: [], raw: [] }), { code: "OPERATION_PARTIAL" });
    });
    assert.deepEqual(asked, once(CLOUD, { signedOut: undefined }));
  });
  await check("nobody-asks-about-the-window: another server", async f => {
    assert.deepEqual((await windowAsks(f, f.idp, () => onlyHere(f, f.idp))).asked, []);
  });
  await check("nobody-asks-about-the-window: the sign-in stays", async f => {
    const { asked, value } = await windowAsks(f, CLOUD, () => f.request({ ...localOnly, idp: CLOUD }));
    assert.deepEqual([asked, value.ok, loadIdpSession(f.home, CLOUD)], [[], false, own], "nothing is damaged, so this way isn't offered");
  });
  await check("nobody-asks-about-the-window: the sign-in ends at Cloud", async f => {
    const { asked, value } = await windowAsks(f, CLOUD, () => f.request({ ...signOut, idp: CLOUD }));
    assert.deepEqual([asked, value.ok, value.result?.serverRevoked, loadIdpSession(f.home, CLOUD)], [[], true, true, undefined], `${value.error?.code}: ${value.error?.message}`);
  });
  assert.equal(passed + failed, process.argv.includes("--connected") ? 61 : 59, "every case ran");
} finally {
  provider.closeAllConnections();
  await new Promise<void>(resolve => provider.close(() => resolve()));
  for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
}
if (failed) process.exitCode = 1;
