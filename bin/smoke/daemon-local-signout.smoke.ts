/** Local-only sign-out through the public Desktop bridge and the daemon socket. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { loadIdpSession, saveIdpSession } from "@cotal-ai/auth";
import { registry } from "@cotal-ai/core";
import { peerCredentials } from "@cotal-ai/seat";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { acquireLock, meshFile, recordMesh, spaceKey, spaceSegment, type ConversationSignOut } from "@cotal-ai/workspace";
import { conversationAccountKey } from "../../implementations/auth/src/login.js";
import { runDesktopBridge } from "../daemon/desktop.js";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { serveDaemon } from "../daemon/server.js";

if (process.platform !== "linux") skipSuite("daemon-local-signout smoke: Linux only");

const root = mkdtempSync(join(tmpdir(), "dls-"));
const fixtureEnvKeys = ["HOME", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "DO_NOT_TRACK"];
const savedEnv = new Map(
  [...fixtureEnvKeys, ...Object.keys(process.env).filter(key => key.startsWith("COTAL_"))]
    .map(key => [key, process.env[key]] as const),
);
let revocations = 0;
const newSessionToken = "test-session-after-cache-deletion";
const provider = createServer((req, res) => {
  if (req.method === "POST" && req.url === "/api/auth/sign-out") revocations++;
  const send = (value: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
  if (req.method === "POST" && req.url === "/api/auth/device/code") {
    const verify = `http://${req.headers.host}/verify`;
    send({ device_code: "fixture-device", user_code: "FIXTURE", verification_uri: verify, verification_uri_complete: `${verify}?code=FIXTURE`, expires_in: 60, interval: 1 });
    return;
  }
  if (req.method === "POST" && req.url === "/api/auth/device/token") {
    send({ access_token: newSessionToken, expires_in: 3600 });
    return;
  }
  if (req.url === "/api/auth/token" && req.headers.authorization === `Bearer ${newSessionToken}`) {
    const claims = { sub: "owner-a", name: "Recovered account", iss: `http://${req.headers.host}`, exp: Math.floor(Date.now() / 1000) + 60 };
    const token = [{ alg: "none" }, claims].map(value => Buffer.from(JSON.stringify(value)).toString("base64url")).join(".") + ".fixture";
    send({ token });
    return;
  }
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
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, DO_NOT_TRACK: "1" });
  const address = provider.address();
  assert(address && typeof address !== "string");
  const idp = `http://127.0.0.1:${address.port}/api/auth`;
  const otherIdp = `http://127.0.0.1:${address.port}/other/auth`;
  const paths = daemonPathsFor(home, { XDG_RUNTIME_DIR: runtime });
  saveIdpSession(home, idp, own);
  saveIdpSession(home, otherIdp, other);
  async function request(options: Record<string, unknown> = {}, targetPaths = paths) {
    const output = new PassThrough();
    let text = "";
    output.setEncoding("utf8").on("data", chunk => { text += chunk; });
    await runDesktopBridge({ version: "0.188.0", resolveTarget: () => ({ paths: targetPaths, home }), peerUid: socket => peerCredentials(socket).uid,
      input: Readable.from([`${JSON.stringify({ op: "logout", idp, ...options })}\n`]), output });
    return JSON.parse(text.trim().split("\n").at(-1)!) as {
      ok: boolean;
      result?: { serverRevoked?: boolean | null; disconnectedSpaces?: string[]; localLoginCleared?: boolean; localLogin?: string; damagedSessionDeleted?: boolean; outcome?: string };
      error?: { code?: string; message?: string; detail?: { file?: string; fix?: string; stateChanged?: boolean; canDeleteDamagedSession?: boolean; affectedAccountNames?: string[] } };
    };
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
  return { home, config, idp, otherIdp, paths, request, space, start };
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

try {
  await new Promise<void>((resolve, reject) => { provider.once("error", reject); provider.listen(0, "127.0.0.1", resolve); });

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

  await check("retire-own-conversations", async f => {
    const seen: unknown[] = [];
    const hook: ConversationSignOut = { kind: "conversation-sign-out", name: "local-signout-smoke", async retire(input) { seen.push(input); return []; } };
    registry.register(hook);
    const dir = f.space("own-damaged", f.idp, own);
    writeFileSync(join(dir, "manager-cleanup.json"), "{damaged", { mode: 0o600 });
    const daemon = await f.start();
    try {
      expectLocalSignout(await f.request(localOnly));
      assert.deepEqual(seen, [{ dir: f.home, idp: f.idp, accountKey: conversationAccountKey(f.idp, own.sub) }]);
    } finally { registry.unregister(hook.kind, hook.name); await daemon.close(); }
  });

  await check("report-partial-disconnect", async f => {
    const dir = f.space("partial-space", f.idp, own);
    const marker = join(dir, "service-connect.json");
    writeFileSync(marker, JSON.stringify({ v: 1, space: "partial-space" }), { mode: 0o600 });
    mkdirSync(join(dir, "service-identity.json"), { mode: 0o700 });
    const daemon = await f.start();
    try {
      writeFileSync(join(f.home, "daemon", "account-spaces.json"), "{damaged", { mode: 0o600 });
      const reply = await f.request(localOnly);
      assert.equal(reply.ok, false, "a failed cleanup must not be reported as success");
      assert.equal(reply.error?.code, "OPERATION_PARTIAL");
      assert.match(reply.error?.message ?? "", /partial-space/);
      assert.doesNotMatch(reply.error?.message ?? "", /nothing was changed/i);
      assert(!existsSync(marker), "the reconnect intent was already removed");
      assert.deepEqual(loadIdpSession(f.home, f.idp), own, "failed disconnect must keep the login");
    } finally { await daemon.close(); }
  });

  await check("confirmed-unreadable-cache-deletion-and-next-sign-in", async f => {
    const cache = join(f.home, "idp-sessions.json");
    const damaged = Buffer.from('{"ver":1,"sessions":{broken');
    const otherDir = f.space("foreign-recovery", f.otherIdp, other);
    const mesh = meshFile("foreign-recovery");
    const meshBytes = readFileSync(mesh);
    const marker = join(otherDir, "service-connect.json");
    const harness = join(f.home, ".claude.json");
    writeFileSync(harness, "harness account fixture", { mode: 0o600 });
    const daemon = await f.start();
    try {
      const intent = JSON.stringify({ v: 1, space: "foreign-recovery" });
      writeFileSync(marker, intent, { mode: 0o600 });
      writeFileSync(cache, damaged);
      const refused = await f.request(localOnly);
      assert.equal(refused.ok, false);
      assert.deepEqual(readFileSync(cache), damaged);
      const consent = { stopAgents: true, deleteDamagedSession: true };
      const deletion = await f.request(consent);
      expectLocalSignout(deletion);
      assert.equal(deletion.result?.damagedSessionDeleted, true);
      assert(!existsSync(cache), "the damaged shared cache must be gone");
      assert(!readdirSync(f.home).some(name => name.startsWith("idp-sessions.json.")), "confirmed deletion must not make a backup");
      assert.deepEqual(readFileSync(mesh), meshBytes);
      assert.equal(readFileSync(marker, "utf8"), intent);
      assert.equal(readFileSync(harness, "utf8"), "harness account fixture");
      const login = await f.request({ op: "login" });
      assert.equal(login.result?.outcome, "signed-in", `the next sign-in failed: ${login.error?.code}: ${login.error?.message}`);
      assert.equal(loadIdpSession(f.home, f.idp)?.token, newSessionToken);
      assert.equal(loadIdpSession(f.home, f.idp)?.sub, own.sub);
    } finally { await daemon.close(); }
  });

  await check("cold-sign-in-offers-cache-deletion-with-readable-account-name-only", async f => {
    const cache = join(f.home, "idp-sessions.json");
    const damaged = JSON.stringify({ ver: 1, sessions: { [f.idp]: { ...own, label: "Alice" }, [f.otherIdp]: null } });
    writeFileSync(cache, damaged, { mode: 0o600 });
    const daemon = await f.start();
    try {
      const login = await f.request({ op: "login" });
      assert.equal(login.error?.detail?.canDeleteDamagedSession, true);
      assert(login.error?.detail?.affectedAccountNames?.includes(`Alice (${new URL(f.idp).host})`));
      assert(!JSON.stringify(login).includes(own.token));
      assert.equal(readFileSync(cache, "utf8"), damaged);
    } finally { await daemon.close(); }
  });

  await check("deletion-rechecks-readable-cache-and-preserves-working-logins", async f => {
    const cache = join(f.home, "idp-sessions.json");
    const original = readFileSync(cache, "utf8");
    const consent = { stopAgents: true, deleteDamagedSession: true };
    const daemon = await f.start();
    try {
      writeFileSync(cache, '{"ver":1,"sessions":{broken');
      const refusal = await f.request();
      assert.equal(refusal.error?.detail?.file, "session");
      writeFileSync(cache, original);
      expectLocalSignout(await f.request(consent));
      assert.equal(loadIdpSession(f.home, f.idp), undefined);
      assert.deepEqual(loadIdpSession(f.home, f.otherIdp), other);
      writeFileSync(cache, '{"ver":1,"sessions":{broken');
      assert.equal((await f.request()).error?.detail?.file, "session");
      writeFileSync(cache, original.slice(0, -1));
      expectLocalSignout(await f.request(consent));
      assert.equal(loadIdpSession(f.home, f.idp), undefined);
      assert.deepEqual(loadIdpSession(f.home, f.otherIdp), other);
      assert(!existsSync(`${cache}.bak`));
    } finally { await daemon.close(); }
  });

  for (const kind of ["newer-version", "different-provider-normalization"] as const) {
    await check(`incompatible-cache-is-never-offered-or-deleted: ${kind}`, async f => {
      const cache = join(f.home, "idp-sessions.json");
      const incompatible = JSON.stringify(kind === "newer-version"
        ? { ver: 2, sessions: { [f.idp]: own } }
        : { ver: 1, sessions: { [`${f.idp}/`]: own } });
      const daemon = await f.start();
      try {
        writeFileSync(cache, '{"ver":1,"sessions":{broken');
        assert.equal((await f.request()).error?.detail?.canDeleteDamagedSession, true);
        writeFileSync(cache, incompatible);
        const attempts: Awaited<ReturnType<Fixture["request"]>>[] = [];
        for (const options of [{ op: "login" }, {}, localOnly]) attempts.push(await f.request(options));
        const consent = await f.request({ stopAgents: true, deleteDamagedSession: true });
        assert(existsSync(cache), "confirmed deletion must never unlink an incompatible cache");
        assert.equal(readFileSync(cache, "utf8"), incompatible);
        for (const reply of [...attempts, consent]) {
          assert.equal(reply.ok, false);
          assert.equal(reply.error?.detail?.canDeleteDamagedSession, undefined);
          assert.match(reply.error?.message ?? "", /update Cotal/i);
        }
      } finally { await daemon.close(); }
    });
  }

  await check("confirmed-deletion-keeps-a-locked-cache", async f => {
    const cache = join(f.home, "idp-sessions.json");
    const damaged = '{"ver":1,"sessions":{broken';
    const daemon = await f.start();
    const lock = acquireLock(join(f.home, "idp-sessions.lock"), { label: "IdP session cache", waitMs: 0 });
    try {
      writeFileSync(cache, damaged);
      const reply = await f.request({ stopAgents: true, deleteDamagedSession: true });
      assert.equal(reply.ok, false);
      assert.match(reply.error?.message ?? "", /kept the file/i);
      assert.equal(readFileSync(cache, "utf8"), damaged);
    } finally { lock.release(); await daemon.close(); }
  });

  await check("confirmed-deletion-keeps-a-non-private-cache", async f => {
    const cache = join(f.home, "idp-sessions.json");
    const damaged = '{"ver":1,"sessions":{broken';
    const daemon = await f.start();
    try {
      writeFileSync(cache, damaged);
      chmodSync(cache, 0o644);
      assert.equal((await f.request()).error?.detail?.canDeleteDamagedSession, undefined);
      const reply = await f.request({ stopAgents: true, deleteDamagedSession: true });
      assert.equal(reply.ok, false);
      assert.equal(readFileSync(cache, "utf8"), damaged);
    } finally { await daemon.close(); }
  });

  await check("stopped-service-deletes-only-damaged-cache-without-starting", async f => {
    const cache = join(f.home, "idp-sessions.json");
    const stoppedMarker = join(f.paths.state, "service-stopped-by-you");
    writeFileSync(stoppedMarker, "stopped\n", { mode: 0o600 });
    writeFileSync(cache, '{"ver":1,"sessions":{broken');
    assert.equal((await f.request()).error?.detail?.canDeleteDamagedSession, true);
    const reply = await f.request({ stopAgents: true, deleteDamagedSession: true });
    expectLocalSignout(reply);
    assert.equal(reply.result?.damagedSessionDeleted, true);
    assert(!existsSync(cache));
    assert(!readdirSync(f.home).some(name => name.startsWith("idp-sessions.json.")));
    assert(!existsSync(f.paths.socket));
    assert.equal(readFileSync(stoppedMarker, "utf8"), "stopped\n");
  });

  await check("stopped-service-lock-obstruction-keeps-cache-with-next-step", async f => {
    const cache = join(f.home, "idp-sessions.json");
    const damaged = '{"ver":1,"sessions":{broken';
    const obstruction = join(f.home, "blocked-lock-folder");
    writeFileSync(obstruction, "obstruction", { mode: 0o600 });
    writeFileSync(cache, damaged);
    const reply = await f.request({ stopAgents: true, deleteDamagedSession: true }, { ...f.paths, lock: join(obstruction, "daemon.lock") });
    assert.equal(reply.ok, false);
    assert.equal(readFileSync(cache, "utf8"), damaged);
    assert.equal(readFileSync(obstruction, "utf8"), "obstruction");
    assert.match(reply.error?.message ?? "", /kept the sign-in file.*start the background service and try again/i);
  });

  await check("deletion-recheck-with-no-selected-row-is-not-a-sign-out", async f => {
    const cache = join(f.home, "idp-sessions.json");
    const daemon = await f.start();
    try {
      writeFileSync(cache, '{"ver":1,"sessions":{broken');
      assert.equal((await f.request()).error?.detail?.canDeleteDamagedSession, true);
      const restored = JSON.stringify({ ver: 1, sessions: { [f.otherIdp]: other } });
      writeFileSync(cache, restored);
      const reply = await f.request({ stopAgents: true, deleteDamagedSession: true });
      assert.equal(reply.ok, true);
      assert.equal(reply.result?.localLogin, "absent");
      assert.equal(reply.result?.damagedSessionDeleted, undefined);
      assert.equal(readFileSync(cache, "utf8"), restored);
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
