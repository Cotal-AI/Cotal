/** Local-only sign-out through the public Desktop bridge and the daemon socket. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { loadIdpSession, saveIdpSession } from "@cotal-ai/auth";
import { registry } from "@cotal-ai/core";
import { peerCredentials } from "@cotal-ai/seat";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { meshFile, recordMesh, spaceKey, spaceSegment, type ConversationSignOut } from "@cotal-ai/workspace";
import { runDesktopBridge } from "../daemon/desktop.js";
import { daemonPathsFor } from "../daemon/endpoint.js";
import type { LogoutReview } from "../daemon/protocol.js";
import { serveDaemon } from "../daemon/server.js";

if (process.platform !== "linux") skipSuite("daemon-local-signout smoke: Linux only");

const root = mkdtempSync(join(tmpdir(), "dls-"));
const fixtureEnvKeys = ["HOME", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "DO_NOT_TRACK"];
const savedEnv = new Map(
  [...fixtureEnvKeys, ...Object.keys(process.env).filter(key => key.startsWith("COTAL_"))]
    .map(key => [key, process.env[key]] as const),
);
let revocations = 0;
const provider = createServer((req, res) => {
  if (req.method === "POST" && req.url === "/api/auth/sign-out") revocations++;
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
  async function bridge(body: Record<string, unknown>) {
    const output = new PassThrough();
    let text = "";
    output.setEncoding("utf8").on("data", chunk => { text += chunk; });
    await runDesktopBridge({ version: "0.188.0", resolveTarget: () => ({ paths, home }), peerUid: socket => peerCredentials(socket).uid,
      input: Readable.from([`${JSON.stringify({ idp, ...body })}\n`]), output });
    return JSON.parse(text.trim().split("\n").at(-1)!) as {
      ok: boolean;
      result?: { serverRevoked?: boolean; disconnectedSpaces?: string[]; removedRegistrations?: string[]; localLoginCleared?: boolean; conversationCheck?: "unavailable" };
      error?: { code?: string; message?: string; detail?: { file?: string; fix?: string; stateChanged?: boolean; disconnectedSpaces?: string[] } };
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
  return { home, config, idp, otherIdp, request, space, start };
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
