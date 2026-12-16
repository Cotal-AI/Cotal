import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NativeLane } from "@cotal-ai/connector-core";
import { LAUNCH_MATERIAL_ENV, readLaunchMaterial } from "@cotal-ai/core/launch-material";
import { attestLaunchOwner } from "../../../implementations/manager/src/launch-owner-match.js";
import { credentialCustodyCause, type CredentialCustodyRefusal } from "../src/credential-eligibility.js";
import { CREDENTIAL_MARKER, claimCredentialStore, clearCredentialStore, prepareCredentialDirectory } from "../src/credential-store.js";
import { opencodeNative2 } from "../src/native2.js";
import { clearOpencode2Launch, opencode2Launch } from "../src/opencode2-launch.js";
import { SEAT_CREDENTIAL_PROOF_ENV, SEAT_CREDENTIAL_REFUSAL_ENV } from "../src/seat-own-env.js";
import { persistSessionState, sessionWasQuiesced } from "../src/session-continuation.js";

const root = mkdtempSync(join(tmpdir(), "cotal-opencode-credential-store-"));
const uid = process.getuid!();
const lifecycle = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
const identity = { owner: "u_owner", actor: "seat", sentinelCredsPath: join(root, "sentinel.creds"), bearerCmd: ["unused"] };
const owner = { owner: identity.owner };
const host = { COTAL_MANAGER_INSTANCE: "bbbbbbbbbbbbbbbbbbbbbbbbbb", COTAL_MODEL: "openai/mock-model", OPENAI_API_KEY: "fixture-key" };
const material = join(root, "material.json");
const shim = resolve("extensions/connector-opencode/dist/serve.js");
let assertions = 0;

async function cell(name: string, run: () => void | Promise<void>): Promise<void> {
  await run();
  assertions++;
  console.log(`INFO PASS ${name}`);
}

function database(home: string): string {
  prepareCredentialDirectory(home, uid);
  const path = join(home, "opencode.db");
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT);
    CREATE TABLE session (id TEXT PRIMARY KEY);
    INSERT INTO session VALUES ('session-kept');
    INSERT INTO credential VALUES ('one', 'mcp_one', 'mcp-fixture-token'), ('two', 'shared_identity', 'identity-fixture-token');`);
  db.close();
  return path;
}

function counts(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return [db.prepare("SELECT count(*) AS n FROM credential").get()?.n, db.prepare("SELECT count(*) AS n FROM session").get()?.n];
  } finally { db.close(); }
}

function gate(credentialCustody: boolean) {
  return opencodeNative2({
    version: "2.4.3", credentialCustody, profileOwned: false,
    api: async () => { throw new Error("unexpected call"); }, signal: new AbortController().signal,
    session: () => undefined, sessionReady: async () => undefined, running: () => false,
  }).dispatcher;
}

function checkGate(proven: boolean): void {
  const dispatcher = gate(proven);
  assert.equal(dispatcher.kinds.has("accounts"), proven);
  assert.equal(dispatcher.actions?.has("mcp-sign-in"), proven);
}

async function checkLockedCredentialOffers(cause: CredentialCustodyRefusal, reason: string, version = "2.4.3"): Promise<void> {
  const { dispatcher } = opencodeNative2({
    version, credentialRefusal: cause, profileOwned: false,
    api: async <T>(path: string) => {
      assert.ok(/^\/api\/mcp\?/.test(path), "a locked credential control reached a harness route");
      return { location: { directory: root }, data: [
        { name: "oauth", status: { status: "needs_auth" }, integrationID: "mcp_aaaaaaaaaaaaaaaa" },
      ] } as T;
    },
    signal: new AbortController().signal, localDirectory: () => root,
    session: () => "session-kept", sessionReady: async () => "session-kept", running: () => false,
  });
  const lane = new NativeLane();
  const detach = lane.attach(dispatcher, true);
  const caller = { self: false, caller: "u_owner.cli.lifecycle", envelopeId: "fixture", runtimeId: "runtime" };
  const budget = { receivedAt: performance.now(), deadlineMs: 30_000 };
  try {
    const catalog = await lane.read({ runtimeId: caller.runtimeId, kind: "catalog" }, budget, caller);
    assert.ok(catalog.ok && catalog.data.kind === "catalog");
    assert.equal(catalog.data.items.some((item) => item.kind === "accounts"), false);
    const accounts = await lane.read({ runtimeId: caller.runtimeId, kind: "accounts" }, budget, caller);
    assert.ok(!accounts.ok && accounts.code === "unimplemented");
    const mcp = await lane.read({ runtimeId: caller.runtimeId, kind: "mcp" }, budget, caller);
    assert.ok(mcp.ok && mcp.data.kind === "mcp");
    assert.equal(mcp.data.items.length, 1);
    const row = mcp.data.items[0];
    assert.deepEqual(row.actions.find((offer) => offer.action === "mcp-sign-in"), {
      action: "mcp-sign-in", availability: "locked", reason,
    });
    const attempt = await lane.act({ runtimeId: caller.runtimeId, revision: mcp.data.revision, key: "locked", action: "mcp-sign-in", resourceId: row.id, args: {} }, budget, caller);
    assert.ok(!attempt.ok && attempt.code === "failed-precondition" && attempt.outcome === "not-executed");
  } finally { detach(); }
}

function fakeLaunch(home: string, fixture: string, modelKey = host.OPENAI_API_KEY) {
  writeFileSync(material, JSON.stringify({ userAuth: attestLaunchOwner(identity, owner) }), { mode: 0o600 });
  return spawnSync(process.execPath, [shim], {
    cwd: root, encoding: "utf8", timeout: 15_000,
    env: { ...host, OPENAI_API_KEY: modelKey, PATH: process.env.PATH, COTAL_OPENCODE_BIN: fixture,
      COTAL_OPENCODE_HOME: dirname(dirname(dirname(home))), COTAL_LIFECYCLE_UID: lifecycle,
      COTAL_SERVE_HEADLESS: "1", [LAUNCH_MATERIAL_ENV]: material },
  });
}

/** Use OpenCode's session-message storage shape with a disposable user/assistant transcript. */
function seedHistory(path: string, count: number): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES session(id), type TEXT NOT NULL,
      seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message(session_id, seq);
    CREATE INDEX session_message_session_type_seq_idx ON session_message(session_id, type, seq);
    CREATE INDEX session_message_session_time_created_id_idx ON session_message(session_id, time_created, id);
    CREATE INDEX session_message_time_created_idx ON session_message(time_created);
    BEGIN`);
    const insert = db.prepare("INSERT INTO session_message VALUES (?, 'session-kept', ?, ?, ?, ?, ?)");
    const text = "Read the selected file and summarize how this fixture verifies the session's transcript. ".repeat(12);
    for (let seq = 0; seq < count; seq++) {
      const time = 1700000000000 + seq;
      const type = seq % 2 === 0 ? "user" : "assistant";
      const data = type === "user" ? { text, time: { created: time } } : {
        content: [{ type: "text", text }], time: { created: time, completed: time },
      };
      insert.run(`msg_${seq}`, type, seq, time, time, JSON.stringify(data));
    }
    db.exec("COMMIT");
  } finally { db.close(); }
}

try {
  const same = attestLaunchOwner(identity, owner);
  await cell("hosted same owner is eligible", () => {
    assert.equal(same.managerOwnerMatch, true);
    assert.equal(credentialCustodyCause(same, "2.4.3", host, uid), undefined);
    checkGate(true);
  });
  await cell("hosted other owner and local user mode do not get custody", () => {
    for (const authority of [{ owner: "u_other" }, undefined]) {
      const launch = attestLaunchOwner(same, authority);
      assert.equal(launch.managerOwnerMatch, undefined);
      assert.equal(credentialCustodyCause(launch, "2.4.3", host, uid), "owner");
      checkGate(false);
    }
  });
  await cell("DB-only provider and unrelated provider key do not get custody", () => {
    assert.equal(credentialCustodyCause(same, "2.4.3", { ...host, OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "fixture" }, uid), "provider");
    checkGate(false);
  });
  await cell("different owner sees the private-store reason on locked MCP sign-in", async () => {
    const cause = credentialCustodyCause(attestLaunchOwner(identity, { owner: "u_other" }), "2.4.3", host, uid);
    assert.equal(cause, "owner");
    await checkLockedCredentialOffers(cause, "needs a private credential store, which this placement does not provide");
  });
  await cell("older Node sees the version reason on locked MCP sign-in", async () => {
    const cause = credentialCustodyCause(same, "2.4.3", host, uid, "22.12.0");
    assert.equal(cause, "node");
    await checkLockedCredentialOffers(cause, "needs Node 22.13 or later");
  });
  await cell("unqualified OpenCode sees the release reason on locked MCP sign-in", async () => {
    const cause = credentialCustodyCause(same, "2.5.1", host, uid);
    assert.equal(cause, "openCode");
    await checkLockedCredentialOffers(cause, "needs OpenCode 2.4.3", "2.5.1");
  });
  await cell("unsupported platform sees the platform reason on locked MCP sign-in", async () => {
    const cause = credentialCustodyCause(same, "2.4.3", host, undefined);
    assert.equal(cause, "platform");
    await checkLockedCredentialOffers(cause, "isn't available on this platform");
  });
  await cell("unlisted provider sees the model provider reason on locked MCP sign-in", async () => {
    const cause = credentialCustodyCause(same, "2.4.3", { ...host, COTAL_MODEL: "unlisted/mock-model" }, uid);
    assert.equal(cause, "provider");
    await checkLockedCredentialOffers(cause, "isn't available for this model provider");
  });
  await cell("launcher imports with SQLite disabled as a stand-in for Node 22.12", () => {
    assert.equal(credentialCustodyCause(same, "2.4.3", host, uid, "22.12.0"), "node");
    assert.equal(credentialCustodyCause(same, "2.4.3", host, uid, "22.13.0"), undefined);
    const script = `import { pathToFileURL } from 'node:url';
      try {
        const target = process.argv[1];
        await import(target === 'node:sqlite' ? target : pathToFileURL(target).href);
        const loaded = process.moduleLoadList.some((entry) => /sqlite/i.test(entry));
        console.log(loaded ? 'sqlite-loaded' : 'ok');
        if (loaded) process.exitCode = 2;
      } catch (error) {
        const code = error?.code ?? error?.name;
        const cause = /^Dynamic require of /.test(error?.message) ? ':dynamic-require' : '';
        console.log('import-failed:' + (/^[A-Za-z0-9_]{1,80}$/.test(code) ? code : 'Error') + cause);
        process.exitCode = 1;
      }`;
    const probe = (target: string) => {
      const child = spawnSync(process.execPath, ["--no-experimental-sqlite", "--input-type=module", "--eval", script, target], {
        encoding: "utf8", timeout: 15_000,
      });
      const line = child.stdout?.trim() ?? "";
      const outcome = /^(ok|sqlite-loaded|import-failed:[A-Za-z0-9_]{1,80}(?::dynamic-require)?)$/.test(line) ? line : "no-valid-outcome";
      return { status: child.status, outcome };
    };
    const loaded = probe(resolve("extensions/connector-opencode/dist/launch.js"));
    assert.deepEqual(loaded, { status: 0, outcome: "ok" });
    const control = probe("node:sqlite");
    assert.equal(control.status, 1, `disabled SQLite control: ${control.outcome}`);
    assert.match(control.outcome, /^import-failed:/);
    console.log(`INFO SQLite-disabled control: ${control.outcome}`);
  });
  await cell("private carrier preserves the boolean and rejects a non-boolean", () => {
    writeFileSync(material, JSON.stringify({ userAuth: same }), { mode: 0o600 });
    assert.equal(readLaunchMaterial(material).userAuth?.managerOwnerMatch, true);
    writeFileSync(material, JSON.stringify({ userAuth: { ...same, managerOwnerMatch: "true" } }));
    assert.throws(() => readLaunchMaterial(material), /managerOwnerMatch.*not a boolean/);
  });
  await cell("plugin reload retains the launcher proof after scrubbing the carrier", () => {
    writeFileSync(identity.sentinelCredsPath, "fixture", { mode: 0o600 });
    writeFileSync(material, JSON.stringify({ userAuth: same, servers: "nats://127.0.0.1:4222" }), { mode: 0o600 });
    const env = { ...host, COTAL_SPACE: "store", COTAL_NAME: "seat", COTAL_LIFECYCLE_UID: lifecycle,
      COTAL_OPENCODE_VERSION: "2.4.3", [LAUNCH_MATERIAL_ENV]: material, [SEAT_CREDENTIAL_PROOF_ENV]: lifecycle };
    const before = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    try {
      const url = "http://127.0.0.1:12345";
      assert.equal(opencode2Launch(url).credentialCustody, true);
      assert.equal(process.env[SEAT_CREDENTIAL_PROOF_ENV], undefined);
      assert.equal(opencode2Launch(url).credentialCustody, true);
      clearOpencode2Launch();
      writeFileSync(material, JSON.stringify({ userAuth: identity, servers: "nats://127.0.0.1:4222" }), { mode: 0o600 });
      const refusal = credentialCustodyCause(identity, "2.4.3", host, uid);
      assert.ok(refusal);
      process.env[LAUNCH_MATERIAL_ENV] = material;
      process.env[SEAT_CREDENTIAL_REFUSAL_ENV] = refusal;
      assert.equal(opencode2Launch(url).credentialRefusal, refusal);
      assert.equal(process.env[SEAT_CREDENTIAL_REFUSAL_ENV], undefined);
      assert.equal(opencode2Launch(url).credentialRefusal, refusal);
    } finally {
      clearOpencode2Launch();
      for (const [key, value] of before) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
  await cell("unrecognized refusal text never becomes a locked row reason", async () => {
    writeFileSync(material, JSON.stringify({ userAuth: identity, servers: "nats://127.0.0.1:4222" }), { mode: 0o600 });
    const env = { ...host, COTAL_SPACE: "store", COTAL_NAME: "seat", COTAL_LIFECYCLE_UID: lifecycle,
      COTAL_OPENCODE_VERSION: "2.4.3", [LAUNCH_MATERIAL_ENV]: material, [SEAT_CREDENTIAL_REFUSAL_ENV]: "/fixture/private" };
    const before = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    try {
      const launch = opencode2Launch("http://127.0.0.1:12345");
      assert.equal(launch.credentialRefusal, "owner");
      await checkLockedCredentialOffers(launch.credentialRefusal, "needs a private credential store, which this placement does not provide");
    } finally {
      clearOpencode2Launch();
      for (const [key, value] of before) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
  const home = join(root, "seat", ".cotal", "seat-stores", lifecycle);
  const path = database(home);
  const marker = join(home, CREDENTIAL_MARKER);
  await cell("foreign marker scrubs every credential and keeps the session", async () => {
    writeFileSync(marker, "foreign\n", { mode: 0o600 });
    await claimCredentialStore(home, path, lifecycle, uid);
    assert.deepEqual(counts(path), [0, 1]);
    assert.equal(readFileSync(marker, "utf8"), `${lifecycle}\n`);
    assert.equal(statSync(marker).mode & 0o777, 0o600);
    assert.ok(!readFileSync(path).includes("identity-fixture-token"));
  });
  await cell("matching marker preserves sign-in rows across relaunch", async () => {
    const db = new DatabaseSync(path);
    db.exec("INSERT INTO credential VALUES ('after', 'mcp_two', 'signed-in-fixture')");
    db.close();
    await claimCredentialStore(home, path, lifecycle, uid);
    assert.deepEqual(counts(path), [1, 1]);
  });
  await cell("cleanup drops the marker and credentials but not session rows", async () => {
    await clearCredentialStore(home, path, uid);
    assert.deepEqual(counts(path), [0, 1]);
    assert.throws(() => statSync(marker), { code: "ENOENT" });
  });
  await cell("a quiesced stop is distinguished from a clean retirement", () => {
    const state = join(root, "state.json");
    persistSessionState(state, "session-kept", "running", true);
    assert.equal(sessionWasQuiesced(state, "session-kept"), true);
    assert.equal(sessionWasQuiesced(state, "another-session"), false);
    persistSessionState(state, "session-kept", "quit");
    assert.equal(sessionWasQuiesced(state, "session-kept"), false);
  });
  const fixture = join(root, "opencode");
  writeFileSync(fixture, '#!/bin/sh\nif [ "$1" = --version ]; then echo 2.4.3; exit 0; fi\necho fixture-serve-was-started >&2\nexit 0\n', { mode: 0o700 });
  await cell("busy DB refuses before the serving child starts", () => {
    const db = new DatabaseSync(path);
    try {
      db.exec("BEGIN IMMEDIATE");
      const refused = fakeLaunch(home, fixture);
      assert.equal(refused.status, 1);
      assert.ok(/database is locked/i.test(refused.stderr), "busy DB did not reach the scrub refusal");
      assert.ok(!refused.stderr.includes("fixture-serve-was-started"));
      assert.throws(() => statSync(marker), { code: "ENOENT" });
    } finally { db.close(); }
  });
  await cell("a reader that blocks WAL truncation refuses before serve", () => {
    const db = new DatabaseSync(path);
    try {
      db.exec("INSERT INTO credential VALUES ('wal', 'shared_identity', 'wal-fixture'); BEGIN");
      assert.equal(db.prepare("SELECT count(*) AS n FROM credential").get()?.n, 1);
      const refused = fakeLaunch(home, fixture);
      assert.equal(refused.status, 1);
      assert.ok(/checkpoint did not finish/i.test(refused.stderr), "reader did not reach the checkpoint refusal");
      assert.ok(!refused.stderr.includes("fixture-serve-was-started"));
      assert.throws(() => statSync(marker), { code: "ENOENT" });
    } finally { db.close(); }
  });
  await cell("an unwritable marker refuses before serve after scrubbing rows", () => {
    mkdirSync(marker);
    const refused = fakeLaunch(home, fixture);
    assert.equal(refused.status, 1);
    assert.ok(/EISDIR|ENOTDIR/i.test(refused.stderr), "marker write did not reach the refusal");
    assert.ok(!refused.stderr.includes("fixture-serve-was-started"));
    assert.deepEqual(counts(path), [0, 1]);
    rmSync(marker, { recursive: true });
  });
  await cell("a symlinked marker is unclaimed without touching its target", async () => {
    const target = join(root, "other-marker");
    writeFileSync(target, `${lifecycle}\n`, { mode: 0o600 });
    symlinkSync(target, marker);
    await claimCredentialStore(home, path, lifecycle, uid);
    assert.equal(readFileSync(target, "utf8"), `${lifecycle}\n`);
    assert.equal(statSync(marker).nlink, 1);
  });
  await cell("lost custody names the reason and the store without starting serve", () => {
    const refused = fakeLaunch(home, fixture, "");
    assert.equal(refused.status, 1);
    assert.ok(refused.stderr.includes("the selected model does not have a supported provider key"));
    assert.ok(refused.stderr.includes(home));
    assert.ok(refused.stderr.includes("this discards its local session history"));
    assert.ok(!refused.stderr.includes("fixture-serve-was-started"));
  });
  await cell("the real shim pins private paths and scrubs credentials after serving exits cleanly", () => {
    const db = new DatabaseSync(path);
    db.exec("INSERT INTO credential VALUES ('new', 'shared_identity', 'exit-fixture')");
    db.close();
    writeFileSync(fixture, `#!/bin/sh
if [ "$1" = --version ]; then echo 2.4.3; exit 0; fi
test "$OPENCODE_DB" = '${path}' || exit 2
test "$XDG_DATA_HOME" = '${join(home, "opencode-private-data")}' || exit 3
test "$COTAL_OPENCODE_CREDENTIAL_LIFECYCLE" = '${lifecycle}' || exit 4
echo '[cotal-session] session-kept'
exit 0
`);
    const served = fakeLaunch(home, fixture);
    assert.equal(served.status, 0);
    assert.deepEqual(counts(path), [0, 1]);
    assert.throws(() => statSync(marker), { code: "ENOENT" });
  });
  await cell("clean stop preserves a populated OpenCode session history", async () => {
    const messageCount = 4_000;
    seedHistory(path, messageCount);
    await claimCredentialStore(home, path, lifecycle, uid);
    const db = new DatabaseSync(path);
    db.exec("INSERT INTO credential VALUES ('history', 'mcp_one', 'history-fixture')");
    db.close();
    const before = statSync(path).size;
    const exitTime = join(root, "serve-exit-time");
    writeFileSync(fixture, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === '--version') { console.log('2.4.3'); process.exit(0); }
console.log('[cotal-session] session-kept');
fs.writeFileSync(${JSON.stringify(exitTime)}, String(Date.now()));
`);
    const stopped = fakeLaunch(home, fixture);
    const finished = Date.now();
    assert.equal(stopped.status, 0);
    const elapsed = finished - Number(readFileSync(exitTime, "utf8"));
    assert.ok(Number.isInteger(elapsed) && elapsed >= 0);
    assert.deepEqual(counts(path), [0, 1]);
    const retained = new DatabaseSync(path, { readOnly: true });
    try { assert.equal(retained.prepare("SELECT count(*) AS n FROM session_message").get()?.n, messageCount); }
    finally { retained.close(); }
    console.log(`INFO OpenCode clean-stop stand-in: ${elapsed} ms; database ${before} bytes before stop, ${statSync(path).size} bytes after stop`);
  });
  console.log(`INFO OpenCode owner credential store: ${assertions} cells passed`);
} finally {
  rmSync(root, { force: true, recursive: true });
}
