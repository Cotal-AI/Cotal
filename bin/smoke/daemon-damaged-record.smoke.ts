/**
 * A damaged computer record of one account: what a sign-out does with it.
 *
 * On every system, against the files alone: which records count as damaged, what stays, that both records move or neither, and that the repair door
 * forgets the old computer's answer. On Linux also through the running service and the window's bridge, against a stand-in account host that keeps
 * its list of spaces per computer.
 *
 * Runs on Linux, macOS and Windows. It is in `smoke:daemon-sign-out` and `smoke:daemon-install-native`.
 *
 * Run: tsx bin/smoke/daemon-damaged-record.smoke.ts
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { deleteIdpSession, saveIdpSession, signedInMachineAccounts } from "@cotal-ai/auth";
import { peerCredentials, windowsUserSid } from "@cotal-ai/seat";
import { emitSentinel, privateUserHome } from "@cotal-ai/smoke-kit";
import { recordMesh } from "@cotal-ai/workspace";
import { accountComputerId, accountRecordDir } from "../daemon/account-identity.js";
import { createCloudRepair, type CloudRepairRunner } from "../daemon/cloud-repair.js";
import { computerRecordProblem, setComputerRecordAside, unusableComputerRecord } from "../daemon/computer-record.js";
import { exchangeDesktopRequest, runDesktopBridge } from "../daemon/desktop.js";
import { daemonPathsFor } from "../daemon/endpoint.js";
import type { LogoutReview } from "../daemon/protocol.js";
import type { RepairPlan } from "../daemon/repair.js";
import { serveDaemon } from "../daemon/server.js";

const IDP = "http://127.0.0.1:9/api/auth", SUB = "person";
const session = { token: "test-session", sub: SUB, expiresAt: Math.floor(Date.now() / 1000) + 3600 };
const COMPUTER = "computer.json", REPAIR = "repair.json", ASIDE = ".set-aside";

/** The rename as it is, but `at` runs before the computer's record is moved. */
function beforeComputerMoves(at: () => void): () => void {
  const real = fs.renameSync;
  fs.renameSync = ((from: string, to: string) => { if (String(from).endsWith(COMPUTER)) at(); real(from, to); }) as typeof fs.renameSync;
  syncBuiltinESMExports();
  return () => { fs.renameSync = real; syncBuiltinESMExports(); };
}

// This suite again, as a service that dies between the two moves.
if (process.argv[2] === "--dies-between") {
  const [home, issuer, ownerKey] = process.argv.slice(3) as [string, string, string];
  beforeComputerMoves(() => process.kill(process.pid, "SIGKILL"));
  await setComputerRecordAside(home, { idpUrl: IDP, issuer, sub: SUB, ownerKey });
  await delay(5_000);
  process.exit(3);
}

privateUserHome();
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_TELEMETRY = "off";
// The physical folder: on macOS the temporary folder lies behind a link, and Cotal reads no record through one.
const root = realpathSync(mkdtempSync(join(tmpdir(), "ddr-")));
let passed = 0, failed = 0, number = 0;
async function cell(name: string, body: () => Promise<void> | void) {
  try { await body(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}:`, error instanceof Error ? error.stack ?? error.message : error); }
}

/** On Windows an administrator's process makes files that belong to Administrators. The files of an ordinary account belong to the person, and these do too. */
function own(dir: string) {
  if (process.platform === "win32") execFileSync(join(process.env.SystemRoot!, "System32", "icacls.exe"), [dir, "/setowner", `*${windowsUserSid()}`, "/T"], { stdio: "ignore", windowsHide: true });
}

/** One person who is signed in, with the record that names this computer and the last repair that their account asked for. */
function person() {
  const home = join(root, String(++number));
  mkdirSync(home, { mode: 0o700 });
  process.env.COTAL_HOME = home;
  saveIdpSession(home, IDP, session);
  const account = signedInMachineAccounts(home)[0]!, dir = accountRecordDir(home, account), file = (name: string) => join(dir, name);
  const id = () => accountComputerId(home, account), first = id();
  const handled = JSON.stringify({ v: 1, handled: 4, ack: { revision: 4, state: "applied", completedAt: "2026-01-01T00:00:00.000Z", repaired: true } });
  writeFileSync(file(REPAIR), handled, { mode: 0o600 });
  const text = (name: string) => existsSync(file(name)) ? readFileSync(file(name), "utf8") : undefined;
  return {
    home, account, dir, file, id, first, handled, text,
    damage: (bytes: string) => writeFileSync(file(COMPUTER), bytes),
    signOut: () => { deleteIdpSession(home, IDP); },
    signIn: () => { saveIdpSession(home, IDP, session); },
    issue: () => { own(dir); return unusableComputerRecord(home, IDP, SUB)?.issue; },
    setAside: (repair?: Parameters<typeof setComputerRecordAside>[2]) => { own(dir); return setComputerRecordAside(home, account, repair); },
    /** Neither record was touched. */
    stays: (bytes: string | undefined) => { assert.deepEqual([text(COMPUTER), text(REPAIR), text(COMPUTER + ASIDE), text(REPAIR + ASIDE)], [bytes, handled, undefined, undefined]); },
  };
}

for (const [name, bytes] of [["two bytes", '{"'], ["an empty file", ""], ["a list", "[]"], ["a bare word", "null"], ["a file that ends early", '{"v":1,"kind":"cotal-account-computer"']] as const) {
  await cell(`damaged, and moved: ${name}`, async () => {
    const it = person();
    it.damage(bytes);
    assert.throws(it.id, "Cotal writes no new id over it");
    assert.equal(it.issue(), "damaged");
    assert.deepEqual(computerRecordProblem(it.home, it.account), { reason: "computer-record-damaged", message: "Cotal couldn't read this computer's record for this account, so changes from this account don't reach this computer. Sign out and sign in again to list this computer anew." });
    it.signOut();
    assert.equal(await it.setAside(), true);
    assert.deepEqual([it.text(COMPUTER), it.text(REPAIR), it.text(COMPUTER + ASIDE), it.text(REPAIR + ASIDE)], [undefined, undefined, bytes, it.handled]);
    it.signIn();
    assert.notEqual(it.id(), it.first, "the next sign-in lists the computer anew");
    assert.equal(it.issue(), undefined);
  });
}

const healthy = { v: 1, kind: "cotal-account-computer", machineId: "00000000-0000-4000-8000-000000000000" };
for (const [name, raw] of [["a newer version", { ...healthy, v: 2 }], ["another kind", { ...healthy, kind: "cotal-account-computer-2" }], ["one field more", { ...healthy, extra: true }]] as const) {
  await cell(`perhaps from a newer Cotal, and kept: ${name}`, async () => {
    const it = person(), bytes = JSON.stringify(raw);
    it.damage(bytes);
    assert.equal(it.issue(), "other-version");
    assert.equal(computerRecordProblem(it.home, it.account).reason, "computer-record-newer");
    it.signOut();
    assert.equal(await it.setAside(), false);
    it.stays(bytes);
  });
}

await cell("a record in order keeps its id through a sign-out and the next sign-in", async () => {
  const it = person(), bytes = it.text(COMPUTER);
  assert.equal(it.issue(), undefined);
  it.signOut();
  assert.equal(await it.setAside(), false);
  it.stays(bytes);
  it.signIn();
  assert.equal(it.id(), it.first);
});

/** A record that isn't this account's own plain file. Nobody can say what it holds, so nothing is offered and nothing moves. */
const strange: [string, (it: ReturnType<typeof person>) => void][] = [["a second name for the file", it => { linkSync(it.file(COMPUTER), join(it.home, "elsewhere")); }]];
if (process.platform !== "win32") strange.push(
  ["a link", it => { renameSync(it.file(COMPUTER), join(it.home, "elsewhere")); symlinkSync(join(it.home, "elsewhere"), it.file(COMPUTER)); }],
  ["a file that others can read", it => { chmodSync(it.file(COMPUTER), 0o644); }],
  ["a folder that others can write", it => { chmodSync(it.dir, 0o777); }],
);
if (process.platform !== "win32" && process.getuid!() !== 0) strange.push(["a file that can't be read", it => { chmodSync(it.file(COMPUTER), 0); }]);
for (const [name, change] of strange) await cell(`kept, and nothing is offered: ${name}`, async () => {
  const it = person();
  it.damage('{"');
  change(it);
  const before = lstatSync(it.file(COMPUTER));
  assert.equal(it.issue(), undefined);
  assert.equal(computerRecordProblem(it.home, it.account).reason, "computer-record-unreadable");
  it.signOut();
  assert.equal(await it.setAside(), false);
  const after = lstatSync(it.file(COMPUTER));
  assert.deepEqual([after.ino, after.mode, after.nlink], [before.ino, before.mode, before.nlink]);
  assert.deepEqual([existsSync(it.file(COMPUTER + ASIDE)), it.text(REPAIR), it.text(REPAIR + ASIDE)], [false, it.handled, undefined]);
});

await cell("somebody signed in again meanwhile, and the record stays", async () => {
  const it = person();
  it.damage('{"');
  it.signOut();
  it.signIn();
  assert.equal(await it.setAside(), false);
  it.stays('{"');
});

await cell("the same person is still signed in at another address of that server, and the record stays", async () => {
  const it = person();
  saveIdpSession(it.home, "http://127.0.0.1:9/other/auth", session);
  it.damage('{"');
  it.signOut();
  assert.equal(signedInMachineAccounts(it.home).length, 1);
  assert.equal(await it.setAside(), false);
  it.stays('{"');
});

await cell("the second move fails, and the first record is back", async () => {
  const it = person();
  it.damage('{"');
  it.signOut();
  const undo = beforeComputerMoves(() => { throw Object.assign(new Error("fixture"), { code: "EACCES" }); });
  try { assert.equal(await it.setAside(), false); } finally { undo(); }
  it.stays('{"');
  assert.equal(await it.setAside(), true, "the next try moves both");
});

await cell("the service dies between the two moves, and the next sign-out ends it", async () => {
  const it = person();
  it.damage('{"');
  it.signOut();
  own(it.dir);
  const child = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--dies-between", it.home, it.account.issuer, it.account.ownerKey],
    { env: process.env, encoding: "utf8", timeout: 60_000, windowsHide: true });
  assert.notEqual(child.status, 0, child.stderr);
  assert.deepEqual([it.text(COMPUTER), it.text(REPAIR), it.text(COMPUTER + ASIDE), it.text(REPAIR + ASIDE)], ['{"', undefined, undefined, it.handled], `the old answer goes first: ${child.stderr}`);
  it.signIn();
  assert.equal(it.issue(), "damaged", "it is still offered after a restart");
  it.signOut();
  assert.equal(await it.setAside(), true);
  assert.deepEqual([it.text(COMPUTER), it.text(COMPUTER + ASIDE)], [undefined, '{"']);
});

await cell("at most one moved copy stays", async () => {
  const it = person();
  for (const bytes of ['{"', "[]"]) {
    it.signIn();
    it.id();
    it.damage(bytes);
    it.signOut();
    assert.equal(await it.setAside(), true);
    assert.equal(it.text(COMPUTER + ASIDE), bytes);
  }
  assert.deepEqual(fs.readdirSync(it.dir).sort(), [COMPUTER + ASIDE, REPAIR + ASIDE]);
});

await cell("a repair is running, so both records wait; the new entry then never runs what the old one was asked", async () => {
  const it = person(), plan: RepairPlan = { digest: "a".repeat(64), steps: [{ step: "spaces", outcome: "ok", found: "Every space on this computer is running." }] };
  let applies = 0, end = () => {}, reached = () => {};
  const runner: CloudRepairRunner = {
    plan: async () => plan,
    apply: () => { applies++; reached(); return new Promise(resolve => { end = () => resolve({ result: { steps: plan.steps, repaired: true } }); }); },
    busy: () => false,
  };
  const door = createCloudRepair(runner, { scope: () => ({ spaces: new Set<string>(), spaceId: () => undefined }), settleMs: 10 });
  const account = { key: it.account.ownerKey, dir: it.dir };
  const until = async (test: () => boolean, what: string) => { for (let i = 0; i < 500 && !test(); i++) await delay(10); assert.ok(test(), what); };
  const starts = () => new Promise<void>(resolve => { reached = resolve; });
  let running = starts();
  door.offer(account, { revision: 5, request: "apply", digest: plan.digest, consent: [] }, true);
  await running;
  it.damage('{"');
  it.signOut();
  const during = it.text(REPAIR);
  assert.equal(await it.setAside(door), false);
  assert.deepEqual([it.text(COMPUTER), it.text(REPAIR), it.text(REPAIR + ASIDE)], ['{"', during, undefined]);
  end();
  await until(() => door.ack(account)?.revision === 5, "the run that was going is answered");
  await until(() => JSON.parse(it.text(REPAIR)!).handled === 5, "and saved");
  await delay(50);
  assert.equal(await it.setAside(door), true, "the next sign-out moves both");
  it.signIn();
  it.id();
  assert.equal(door.ack(account), undefined, "the new entry shows no answer of the old one");
  // The new entry's list starts at 1 again. Its first apply is answered and not run, because nobody can say whether it ran before.
  door.offer(account, { revision: 1, request: "apply", digest: plan.digest, consent: [] }, true);
  await until(() => door.ack(account)?.revision === 1, "the first apply is answered");
  assert.deepEqual([door.ack(account)?.state, applies], ["interrupted", 1]);
  running = starts();
  door.offer(account, { revision: 2, request: "apply", digest: door.ack(account)!.digest!, consent: [] }, true);
  await running;
  end();
  await until(() => door.ack(account)?.revision === 2, "the second one is answered");
  assert.deepEqual([door.ack(account)?.state, applies], ["applied", 2], "it runs once");
  await door.close();
});

if (process.platform === "linux") await cell("through the service: a space that was off for the old entry isn't on for the new one", async () => {
  /** What the account host holds for each computer. A computer that it didn't know has no space on. */
  const computers = new Map<string, { on: boolean; revision: number }>(), switched: string[] = [];
  let issuer = "", idp = "";
  const answer = (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("content-type", "application/json");
    const [, machine, list] = /^\/api\/cli\/machines\/([0-9a-f-]+)(\/spaces)?$/.exec(req.url ?? "") ?? [], intent = /^\/api\/machines\/([0-9a-f-]+)\/spaces\/room-id$/.exec(req.url ?? "")?.[1];
    if (req.url === "/api/auth/sign-out") { req.resume(); return void res.end("{}"); }
    if (req.url === "/api/auth/token") return void res.end(JSON.stringify({ token: "test.proof.only" }));
    if (intent && req.method === "PUT") {
      let body = "";
      return void req.on("data", chunk => { body += String(chunk); }).on("end", () => {
        const row = computers.get(intent)!;
        row.on = (JSON.parse(body) as { enabled: boolean }).enabled;
        row.revision++;
        switched.push(`${intent} ${row.on ? "on" : "off"}`);
        res.end(JSON.stringify({ v: 1, machineId: intent, revision: row.revision }));
      });
    }
    if (!machine) return void res.writeHead(404).end("{}");
    const row = computers.get(machine) ?? { on: false, revision: 1 };
    computers.set(machine, row);
    if (!list) { req.resume(); return void res.end(JSON.stringify({ v: 1, machine: { id: machine, lastSeenAt: new Date().toISOString(), revision: row.revision } })); }
    res.end(JSON.stringify({ v: 1, machineId: machine, revision: row.revision, account: { idpUrl: idp, issuer, sub: SUB }, bindingRevisions: row.on ? { "room-id": row.revision } : {},
      spaces: row.on ? [{ id: "room-id", slug: "room", name: "Room", kind: "team", role: "owner", unavailable: "fixture: no broker needed" }] : [] }));
  };
  const host = createServer(answer);
  await new Promise<void>(resolve => host.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${(host.address() as { port: number }).port}`;
  idp = `${issuer}/api/auth`;
  const home = join(root, "service"), runtime = join(home, "rt");
  for (const dir of [home, runtime]) mkdirSync(dir, { mode: 0o700 });
  Object.assign(process.env, { COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", XDG_RUNTIME_DIR: runtime, XDG_CONFIG_HOME: join(home, "config") });
  const paths = daemonPathsFor(home, { XDG_RUNTIME_DIR: runtime }), record = join(accountRecordDir(home, { issuer, sub: SUB }), COMPUTER);
  const signIn = () => {
    saveIdpSession(home, idp, session);
    recordMesh({ space: "room", server: "nats://127.0.0.1:1", root: home, mode: "user", origin: "catalog", ts: new Date().toISOString(), catalogId: "room-id", catalogRoot: home,
      catalogOwner: createHash("sha256").update(`${issuer}\0${SUB}`).digest("hex"), userAuth: { provider: "cotal", idp: { url: idp, issuer, audience: "fixture" } } });
  };
  signIn();
  const daemon = await serveDaemon({ paths, sessionDir: home, version: "0.188.0", peerUid: socket => peerCredentials(socket).uid });
  const row = () => daemon.status().account?.accounts?.find(account => account.sub === SUB);
  const until = async (test: () => boolean, what: string) => { for (const deadline = Date.now() + 20_000; !test() && Date.now() < deadline;) await delay(50); assert.ok(test(), `${what}: ${JSON.stringify([row(), [...computers]])}`); };
  const bridge = async (body: Record<string, unknown>) => {
    const output = new PassThrough();
    let text = "";
    output.setEncoding("utf8").on("data", chunk => { text += chunk; });
    await runDesktopBridge({ version: "0.188.0", resolveTarget: () => ({ paths, home }), peerUid: socket => peerCredentials(socket).uid, input: Readable.from([`${JSON.stringify({ idp, ...body })}\n`]), output });
    const reply = JSON.parse(text.trim().split("\n").at(-1)!) as { ok: boolean; result?: Record<string, unknown>; error?: { message?: string } };
    assert.ok(reply.ok, JSON.stringify(reply));
    return reply.result!;
  };
  /** The window's Sign out, with its review. */
  const signOut = async () => {
    const { idp: address, mode, account, spaces } = await bridge({ op: "logout-review" }) as unknown as LogoutReview;
    return bridge({ op: "logout", stopAgents: true, reviewed: { idp: address, mode, account, spaces: spaces.map(({ space, agents }) => ({ space, agents: agents?.map(agent => agent.id) ?? null })) } });
  };
  const off = () => daemon.status().account?.spaces.every(space => space.space !== "room" || !space.desired);
  try {
    await until(() => row()?.desiredRevision === 1, "the account knows this computer");
    const first = row()!.machineId!;
    for (const enabled of [true, false]) assert.ok((await exchangeDesktopRequest({ paths }, { op: "space-intent", space: "room", enabled })).ok);
    assert.deepEqual([switched, computers.get(first)?.on], [[`${first} on`, `${first} off`], false]);

    const same = await signOut();
    assert.deepEqual([same.localLoginCleared, same.computerRecord], [true, undefined], "a record in order isn't mentioned");
    signIn();
    await until(() => row()?.machineId === first && row()?.desiredRevision === 3, "and keeps its id");

    writeFileSync(record, '{"');
    await until(() => (row() as { reason?: string } | undefined)?.reason === "computer-record-damaged", "the status says what is wrong");
    assert.match(row()?.message ?? "", /Sign out and sign in again to list this computer anew\.$/);
    const refused = await exchangeDesktopRequest({ paths }, { op: "space-intent", space: "room", enabled: true });
    assert.ok(!refused.ok && refused.error.message.includes("Sign out and sign in again"), JSON.stringify(refused));

    const ended = await signOut();
    assert.deepEqual([ended.serverRevoked, ended.localLoginCleared, ended.computerRecord], [true, true, "set-aside"]);
    assert.deepEqual([existsSync(record), readFileSync(record + ASIDE, "utf8")], [false, '{"']);
    signIn();
    await until(() => row()?.machineId !== undefined && row()?.desiredRevision === 1, "the next sign-in lists the computer anew");
    const second = row()!.machineId!;
    assert.notEqual(second, first);
    await delay(6_000);
    assert.deepEqual([switched.length, computers.size, computers.get(second)?.on, off()], [2, 2, false, true], "nobody turned the space on for the new entry");
  } finally {
    await daemon.close();
    host.closeAllConnections();
    await new Promise<void>(resolve => host.close(() => resolve()));
  }
});

rmSync(root, { recursive: true, force: true });
emitSentinel({ passed, failed });
if (failed) process.exit(1);
