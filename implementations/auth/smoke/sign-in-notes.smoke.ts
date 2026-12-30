/**
 * The auth service removes the notes of sign-ins that have ended, and nothing else in their folder.
 *
 * The first cells call the shipped pass on a private folder, with notes written by the shipped writers. The last ones open
 * the real authority plane on a real nats-server and wait for its own schedule.
 *
 * STAND-IN: a note's age is set by hand, because a pass waits an hour before it removes one.
 *
 * Run: pnpm smoke:sign-in-notes   (needs nats-server on PATH)
 */
import nodeAssert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintCreds, mintGeneration, mintLifecycleUid, newIdentity, setupSpaceStreams, type IssuedBinding, type IssuedCaller } from "@cotal-ai/core";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { deriveOwnerToken, grantManagedActor, newActorToken, openAuthAuthorityPlane } from "../src/index.js";
import { attemptReceipt, readAttemptReceipt, recordAttemptReceipt } from "../src/managed-attempt-receipt.js";
import { captureGrantOccurrence, generationKey, readGenerationRoot, readParentAdmission, recordGenerationRoot, recordIssuedParentAdmission,
  recordParentAdmission, removeEndedSignInNotes } from "../src/managed-parent-admission.js";
import type { ValidatedUserToken } from "../src/token.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const HOUR = 60 * 60_000, space = "sign-in-notes", owner = deriveOwnerToken("s".repeat(32), "sign-in-notes|person");
const credentialId = "c".repeat(32), hex = (digit: string) => digit.repeat(64);
const folderOf = (dir: string) => join(dir, "parent-evidence");
const names = (dir: string) => readdirSync(folderOf(dir)).sort();
const setAge = (dir: string, name: string, ms: number) => { const at = new Date(Date.now() - ms); utimesSync(join(folderOf(dir), name), at, at); };

/** A sign-in with the three notes the callout writes for it. */
function signIn(dir: string, at: string, actor = "agent"): { caller: IssuedCaller; notes: string[]; read: () => unknown[] } {
  const before = new Set(names(dir)), caller = { owner, actor, uid: mintLifecycleUid(), generation: mintGeneration(4_000_000_000) } as IssuedCaller;
  recordGenerationRoot(dir, at, caller, credentialId);
  recordParentAdmission(dir, at, "generation", generationKey(caller), { owner, actor, lifecycleUid: caller.uid, grantOccurrence: "d".repeat(32) });
  const notes = names(dir).filter(name => !before.has(name));
  assert.deepEqual(notes.map(name => name.split(".")[0]).sort(), ["generation", "generation-root", "generation-seen"]);
  return { caller, notes, read: () => [readGenerationRoot(dir, at, caller), readParentAdmission(dir, at, "generation", generationKey(caller))?.lifecycleUid] };
}

async function privateFolder(run: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "cotal-sign-in-notes-"));
  mkdirSync(folderOf(dir), { mode: 0o700 });
  try { await run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const onlyOldNotesGo = () => privateFolder(async dir => {
  const old = signIn(dir, space), young = signIn(dir, space), ahead = signIn(dir, space);
  for (const name of old.notes) setAge(dir, name, HOUR + 60_000);
  for (const name of young.notes) setAge(dir, name, HOUR - 60_000);
  for (const name of ahead.notes) setAge(dir, name, -24 * HOUR);
  assert.deepEqual(old.read(), [credentialId, old.caller.uid]);
  await removeEndedSignInNotes(dir);
  assert.deepEqual(old.read(), [undefined, undefined]);
  assert.deepEqual(names(dir), [...young.notes, ...ahead.notes].sort(), "a note younger than an hour stays, and one with a time in the future too");
  assert.deepEqual([...young.read(), ...ahead.read()], [credentialId, young.caller.uid, credentialId, ahead.caller.uid]);
});

const everythingElseStays = () => privateFolder(async dir => {
  const started = signIn(dir, space);
  recordIssuedParentAdmission(dir, space, "spawn", "start", started.caller);
  recordIssuedParentAdmission(dir, space, "run", "workflow", started.caller);
  grantManagedActor(dir, { owner, actor: "granted", scope: [], allowSubscribe: [], allowPublish: [], lifecycleUid: mintLifecycleUid(), tokenHash: newActorToken().tokenHash, custody: { kind: "foreground" } });
  const receipt = attemptReceipt({ space, served: "start", lifecycleUid: started.caller.uid, tokenHash: hex("1"), instanceId: "manager", managerLifecycleUid: mintLifecycleUid(), final: {} });
  recordAttemptReceipt(dir, receipt);
  const kept = names(dir).filter(name => !started.notes.includes(name));
  assert.deepEqual(kept.map(name => name.split(".")[0]).sort(), ["attempt", "grant", "run", "run-seen", "spawn", "spawn-seen"]);
  const unknown = ["notes.txt", `generation-other.${hex("a")}.json`, `generation.${"a".repeat(63)}.json`, `generation.${hex("a")}.json.old`, `generation.${hex("G")}.json`, `x.generation.${hex("a")}.json`];
  for (const name of unknown) writeFileSync(join(folderOf(dir), name), "{}");
  const folder = `generation.${hex("b")}.json`, link = `generation.${hex("c")}.json`;
  mkdirSync(join(folderOf(dir), folder));
  symlinkSync(join(folderOf(dir), unknown[0]!), join(folderOf(dir), link));
  const all = names(dir);
  for (const name of all.filter(name => name !== link)) setAge(dir, name, 30 * 24 * HOUR);
  await removeEndedSignInNotes(dir);
  assert.deepEqual(names(dir), all.filter(name => !started.notes.includes(name)), "only the sign-in's own notes went");
  for (const [kind, key] of [["spawn", "start"], ["run", "workflow"]] as const)
    assert.equal(readParentAdmission(dir, space, kind, key)?.lifecycleUid, started.caller.uid, `the ${kind} keeps its own copy`);
  assert.deepEqual(readAttemptReceipt(dir, space, "start"), receipt);
});

const onePassIsLimited = () => privateFolder(async dir => {
  const notes = signIn(dir, space).notes;
  for (const name of notes) setAge(dir, name, 2 * HOUR);
  await removeEndedSignInNotes(dir, { limit: 2 });
  assert.equal(names(dir).length, 1);
  await removeEndedSignInNotes(dir, { limit: 2 });
  assert.deepEqual(names(dir), []);
});

const oneFailureHoldsUpNothing = () => privateFolder(async dir => {
  const notes = signIn(dir, space).notes;
  for (const name of notes) setAge(dir, name, 2 * HOUR);
  const refused = names(dir)[0]!, taken = names(dir)[1]!;
  await assert.rejects(removeEndedSignInNotes(dir, { remove: async file => {
    if (file.endsWith(refused)) throw new Error("the disk refuses");
    if (file.endsWith(taken)) unlinkSync(file); // Another pass was faster.
    await unlink(file);
  } }), { message: "old sign-in notes that could not be removed: 1; the first: the disk refuses" });
  assert.deepEqual(names(dir), [refused]);
  await removeEndedSignInNotes(dir);
  assert.deepEqual(names(dir), []);
  rmSync(folderOf(dir), { recursive: true });
  await removeEndedSignInNotes(dir);
});

async function until(what: string, done: () => boolean) {
  for (const end = Date.now() + 15_000; !done();) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

async function scheduledPass() {
  const fx = await startHostedAuthFixture("sign-in-notes", 1);
  const { space: hosted, stateDir: dir, auth, accountPublicKey } = fx.accounts[0]!;
  const open = async (log: (line: string) => void) => openAuthAuthorityPlane({ server: fx.servers, space: hosted, dir, identityRoot: dir,
    dataAccount: { pub: accountPublicKey, signingSeed: auth.account.signingSeed! }, log, chatSweepMs: 100 });
  try {
    await setupSpaceStreams({ space: hosted, servers: fx.servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    /** A real sign-in of a new agent through the plane. */
    const issue = async (plane: Awaited<ReturnType<typeof open>>, actor: string) => {
      const uid = mintLifecycleUid(), scope = ["tags"];
      grantManagedActor(dir, { owner, actor, scope, allowSubscribe: [], allowPublish: [], lifecycleUid: uid, tokenHash: newActorToken().tokenHash, custody: { kind: "foreground" } });
      const credential = await plane.mintConnectCredential({ owner, actor, lifecycleUid: uid }), grantOccurrence = captureGrantOccurrence(dir, { owner, actor, uid });
      assert.ok(grantOccurrence);
      const t: ValidatedUserToken = { owner, space: hosted, scope, ver: 1, exp: Math.floor(Date.now() / 1000) + 300, credentialId: credential, act: { owner, actor, scope, lifecycleUid: uid, credentialId: credential } };
      let generation = "";
      const mint = (issued: IssuedBinding) => { generation = issued.generation; return { pub: { allow: [`fixture.request.${generation}`] }, sub: { allow: [`fixture.reply.${generation}`] } }; };
      await plane.issueUserCaller({ t, connId: mintLifecycleUid(), mint, grantOccurrence });
      const caller = { owner, actor, uid, generation } as IssuedCaller;
      assert.equal(readGenerationRoot(dir, hosted, caller), credential);
      assert.equal(readParentAdmission(dir, hosted, "generation", generationKey(caller))?.lifecycleUid, uid);
    };

    mkdirSync(folderOf(dir), { recursive: true, mode: 0o700 });
    const old = signIn(dir, hosted, "earlier"), young = signIn(dir, hosted, "recent");
    for (const name of old.notes) setAge(dir, name, 2 * HOUR);
    const plane = await open(() => {});
    try {
      await until("the service's own schedule removes the old notes", () => old.notes.every(name => !names(dir).includes(name)));
      assert.deepEqual(young.read(), [credentialId, young.caller.uid]);
      await issue(plane, "worker");
    } finally { await plane.close(); }

    const lines: string[] = [], failed = () => lines.filter(line => line.includes("cleanup of old sign-in notes failed"));
    rmSync(folderOf(dir), { recursive: true });
    writeFileSync(folderOf(dir), "not a folder");
    const second = await open(line => lines.push(line));
    try {
      await until("the service logs the folder it can't read", () => failed().length > 0);
      await new Promise(resolve => setTimeout(resolve, 1_000));
      assert.equal(failed().length, 1, "one line, although the schedule came round several times");
      rmSync(folderOf(dir));
      await issue(second, "worker_after");
    } finally { await second.close(); }
  } finally { await fx.close(); }
}

let failures = 0;
for (const [name, run] of [
  ["the notes of an ended sign-in go, and younger ones stay", onlyOldNotesGo],
  ["the files of grants, starts and workflows stay, and so does every name the service doesn't know", everythingElseStays],
  ["one pass removes no more than its limit", onePassIsLimited],
  ["a note that can't be removed holds up no other", oneFailureHoldsUpNothing],
  ["the service does it on its own schedule, and a folder it can't read costs one log line", scheduledPass],
] as const) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failures++; console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`); }
}
emitSentinel({ passed: counted.cells(), failed: failures });
if (failures) process.exitCode = 1;
