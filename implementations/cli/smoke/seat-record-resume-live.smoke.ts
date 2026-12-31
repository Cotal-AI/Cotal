/** A stack with sleeping agents goes through a preserving stop and comes back. Run with `pnpm smoke:seat-record-resume:live` after a build. */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { Kvm } from "@nats-io/kv";
import { connect } from "@nats-io/transport-node";
import { DEV_OWNER, drainAndClose, epAuthBucket, isReachable, mintCreds, mintLifecycleUid, newIdentity, presenceAsleepKeySubject, principalKey, recordsBucket, standaloneConnectOpts, type Presence, type StaticManagedSlotRow } from "@cotal-ai/core";
import { getSpaceAuth, loadManagerInstanceIdentity, loadSeatWriterGeneration, maintenancePaths, readMaintenanceJournal, readMaintenanceResumeDocument, seatCheckpointDir, seatRecordPath, workspaceSecretStore } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { assertScratchHeld, makeScratch } from "../../../bin/smoke/_scratch.js";
import { activateStaticLifecycle, casStaticSlot, readStaticSlot, staticLifecycleTransport } from "../../manager/src/static-lifecycle.js";
import { captureSeatCheckpoint } from "../src/lib/seat-capture.js";
import { heldAsleep } from "../src/commands/down.js";

const binary = join(import.meta.dirname, "../../../bin/dist/cotal.js");
assert.ok(existsSync(binary), "build cotal-ai and its dependencies before running this smoke");
const scratch = makeScratch("cotal-seat-resume-");
const root = mkdtempSync(join(scratch, "root-"));
const home = mkdtempSync(join(scratch, "home-"));
const xdg = join(home, "xdg");
const space = "seat_resume_reader";
const server = `nats://127.0.0.1:${await freePort()}`;
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH, HOME: home, USERPROFILE: home, LANG: "C.UTF-8", NO_COLOR: "1",
  XDG_CONFIG_HOME: xdg, XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"),
  XDG_STATE_HOME: join(home, "state"), COTAL_HOME: join(home, ".cotal"),
  COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off",
};
const sandbox = recordSmokeSandbox({ root, cotalHome: env.COTAL_HOME!, xdgConfigHome: xdg });
process.env.COTAL_HOME = env.COTAL_HOME;
process.env.XDG_CONFIG_HOME = xdg;
const suite = createSuite();
const { check } = suite;
const run = (args: string[]) => {
  const options = { cwd: root, env, encoding: "utf8" as const, timeout: 120_000 };
  assertSmokeSandboxDown(sandbox, args, options);
  return spawnSync(process.execPath, [binary, ...args], options);
};
/** The same command without blocking this process. */
const runAside = async (args: string[]): Promise<{ status: unknown; output: string }> => {
  const options = { cwd: root, env, encoding: "utf8" as const, timeout: 120_000 };
  assertSmokeSandboxDown(sandbox, args, options);
  const ended = await promisify(execFile)(process.execPath, [binary, ...args], options)
    .then((said) => ({ ...said, code: 0 }), (error: { stdout: string; stderr: string; code: unknown }) => error);
  return { status: ended.code, output: `${ended.stdout}${ended.stderr}`.replace(/\s+/g, " ") };
};
const mustRun = (args: string[], description: string) => {
  const result = run(args);
  const output = `${result.stdout}${result.stderr}`.replace(/\s+/g, " ");
  const code = output.match(/\b(?:UNSUPPORTED|LIFECYCLE_BLOCKED|CONFLICT|USAGE_INVALID|TARGET_UNAVAILABLE|OPERATION_UNKNOWN|OPERATION_PARTIAL)\b/)?.[0];
  assert.equal(result.status, 0, `${description} failed (${code ?? "no code"})`);
  return result;
};
const exact = { alias: "exact-asleep", actor: newIdentity().id, uid: mintLifecycleUid() };
const mismatch = { alias: "mismatch-asleep", actor: newIdentity().id, uid: mintLifecycleUid() };
const linked = { alias: "linked-transfer", actor: newIdentity().id, uid: mintLifecycleUid() };
type Seat = typeof exact;
const unusedRef = { kind: "file", path: "/unused", sha256: "a".repeat(64) };
const transferEntry = (seat: Seat, lifecycleUid = seat.uid) => ({
  space, name: seat.alias,
  identity: { mode: "static", id: seat.actor, lifecycleUid, credential: unusedRef },
  launch: {
    connector: "not-installed", runtime: "pty", cwd: root, allowSubscribe: [], events: false,
    source: { kind: "persona", ref: seat.alias, configPath: unusedRef.path, configSha256: unusedRef.sha256 },
  },
  dependencies: [], spawner: "operator", startedAt: new Date().toISOString(),
});
const readSeatFile = (name: string) => readFileSync(seatRecordPath(root, space, name), "utf8");
const { resume, journal } = maintenancePaths(root);
let started = false;
try {
  mkdirSync(join(root, ".cotal"), { recursive: true });
  assertScratchHeld(root, "seat record resume fixture");
  // Fresh, unprepared roots use the retained launcher, which supports preservation.
  started = true;
  mustRun(["up", "--detach", "--server", server, "--space", space], "initial static boot");
  const instance = loadManagerInstanceIdentity(root, space)?.instanceId;
  assert.ok(instance, "manager instance was not recorded");
  const auth = await getSpaceAuth(workspaceSecretStore(root), space);
  assert.ok(auth, "static space signer was not found");
  const dial = async (creds: string) => connect({ servers: server, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  const plant = async ({ alias, actor, uid }: Seat) => {
    const nc = await dial(await mintCreds(auth, newIdentity(), "lifecycle-executor", {
      lifecycleExecutor: { owner: DEV_OWNER, alias, actor, lifecycleUid: uid },
    }));
    try {
      const kvm = new Kvm(nc);
      const transport = staticLifecycleTransport(await kvm.open(recordsBucket(space)), await kvm.open(epAuthBucket(space)));
      await activateStaticLifecycle(transport, { owner: DEV_OWNER, alias, actor, lifecycleUid: uid, managerInstance: instance, ownerInstanceId: instance });
      const slot = await readStaticSlot(transport, DEV_OWNER, alias);
      assert.ok(slot);
      await casStaticSlot(transport, { ...slot.row, phase: "active" }, slot.revision);
    } finally { await drainAndClose(nc); }
  };
  const slots = async (...seats: Seat[]): Promise<Array<StaticManagedSlotRow | undefined>> => {
    const nc = await dial(await mintCreds(auth, newIdentity(), "provisioner"));
    try {
      const kv = await new Kvm(nc).open(recordsBucket(space));
      const transport = staticLifecycleTransport(kv, kv);
      return await Promise.all(seats.map(async ({ alias }) => (await readStaticSlot(transport, DEV_OWNER, alias))?.row));
    } finally { await drainAndClose(nc); }
  };
  const sleeper = (seat: Seat, lifecycleUid = seat.uid) => {
    const path = seatRecordPath(root, space, seat.alias);
    mkdirSync(dirname(path), { recursive: true });
    const bytes = JSON.stringify({
      version: "cotal-seat-record/v2", instanceId: instance, crashes: [], state: "asleep", agent: transferEntry(seat, lifecycleUid),
      sleep: { at: Date.now(), sessionId: "fixture-session", reopen: true },
    });
    writeFileSync(path, bytes, { mode: 0o600 });
    return bytes;
  };
  await plant(exact);
  await plant(mismatch);
  const exactBytes = sleeper(exact);
  const mismatchBytes = sleeper(mismatch, mintLifecycleUid());
  const before = await slots(exact, mismatch);
  check("fixture has two active slots under their original lifecycles", before.every((row, i) => row?.phase === "active" && row.lifecycleUid === [exact.uid, mismatch.uid][i]));

  mustRun(["down", "--preserve-state", "--yes"], "preserved stop");
  const cut = readMaintenanceJournal(root);
  assert.equal(cut?.state, "ready", "preserved cut was not ready");
  const document = readMaintenanceResumeDocument(root, cut!.resume);
  const written = document.inventory as { version: string; agents: unknown[] };
  check("the narrow preservation cut writes v2 and omits both asleep seats", document.version === 1 && written.version === "cotal-manager-resume/v2" && written.agents.length === 0);
  check("the preserved stop keeps both v2 seat files byte-for-byte", readSeatFile(exact.alias) === exactBytes && readSeatFile(mismatch.alias) === mismatchBytes);

  mustRun(["up", "--detach"], "static preserved resume");
  check("the CLI finalized the preserved cut", readMaintenanceJournal(root) === undefined);
  const listed = () => JSON.parse(mustRun(["ps", "--json"], "resumed roster").stdout).result;
  let result = listed();
  for (let i = 0; i < 20 && result.items[0]?.presenceIdentityVerified !== true; i++) result = listed();
  check("the resumed manager lists the exact seat as asleep and does not list the mismatched one",
    result.managers.length === 1 && result.items.length === 1 && result.items[0].name === exact.alias && result.items[0].status === "asleep" && result.items[0].lifecycleUid === exact.uid, result.items);
  check("its presence is live, so the next stop has to account for it", result.items[0]?.presenceIdentityVerified === true);
  const after = await slots(exact, mismatch);
  check("the exact asleep record still holds its original active slot", after[0]?.phase === "active" && after[0].lifecycleUid === exact.uid && after[0].actor === exact.actor);
  check("the mismatched asleep record does not hold the original slot", after[1]?.phase === "retired" && after[1].lifecycleUid === mismatch.uid && after[1].actor === mismatch.actor);
  // The manager adds the credential it shows the sleeper with, and changes nothing else in the record.
  const withoutKeepers = (bytes: string) => {
    const record = JSON.parse(bytes);
    delete record.sleep.keepers;
    return record;
  };
  check("resume keeps the exact record asleep with its conversation, and the mismatched file as it was",
    isDeepStrictEqual(withoutKeepers(readSeatFile(exact.alias)), JSON.parse(exactBytes)) && readSeatFile(mismatch.alias) === mismatchBytes);

  // Another manager's sleeping agent. Presence shows it like the one held here, so only this manager can tell them apart.
  const foreign = { actor: newIdentity().id, uid: mintLifecycleUid() };
  const foreignKey = principalKey(DEV_OWNER, foreign.actor).key;
  const keeper = await dial(await mintCreds(auth, newIdentity(), "presence-keeper", { presenceKeeper: { owner: DEV_OWNER, actor: foreign.actor, lifecycleUid: foreign.uid } }));
  const show = () => keeper.publish(presenceAsleepKeySubject(space, DEV_OWNER, foreign.actor), JSON.stringify({
    card: { id: foreignKey, name: "foreign-sleeper", kind: "agent" }, lifecycleUid: foreign.uid, status: "asleep", sleep: { at: Date.now() }, ts: Date.now(),
  } satisfies Presence));
  show();
  const beat = setInterval(show, 1_000);
  const mixed = await runAside(["down", "--preserve-state", "--yes"]).finally(() => { clearInterval(beat); return drainAndClose(keeper); });
  check("a sleeping agent this manager doesn't hold refuses the stop, and is the only one named",
    mixed.status === 2 && mixed.output.includes(`unmanaged endpoints are live: foreign-sleeper (${foreignKey}) (manager lease holder: `), { status: mixed.status });
  const row = (status: Presence["status"]) => ({ card: { id: "local.held", name: "held", kind: "agent" }, status, ts: 0 }) as Presence;
  check("a held sleeper whose row shows it running isn't kept, and without the manager's list no row is",
    heldAsleep(row("asleep"), { asleep: ["local.held"] }) && !heldAsleep(row("working"), { asleep: ["local.held"] }) && !heldAsleep(row("asleep"), {}) && !heldAsleep(row("asleep"), { asleep: "local.held" }));

  await plant(linked);
  mustRun(["down", "--preserve-state", "--yes"], "second preserved stop");
  check("an agent the manager shows as asleep does not refuse a preserving stop, and stays asleep on disk",
    isDeepStrictEqual(withoutKeepers(readSeatFile(exact.alias)), JSON.parse(exactBytes)));
  const futureCut = readMaintenanceJournal(root);
  assert.equal(futureCut?.state, "ready");
  const original = readMaintenanceResumeDocument(root, futureCut!.resume);
  // Model output from a later writer. Supply a valid descriptor so the real CLI reaches the
  // manager's resume rail rather than failing at journal or document integrity validation.
  const agentUid = `ag_${"a".repeat(26)}`;
  const cwd = join(scratch, "linked-cwd");
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env, stdio: "ignore" });
  git("init", "-q");
  git("-c", "user.name=Smoke Fixture", "-c", "user.email=smoke@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
  const entry = transferEntry(linked);
  entry.launch.cwd = cwd;
  const linkedEntry = { ...entry, agentUid };
  captureSeatCheckpoint(join(seatCheckpointDir(root, futureCut!.cut.attemptId), linked.alias), linkedEntry, {
    cwd, space, name: linked.alias, lifecycleUid: linked.uid, generation: 0,
    profile: { configSha256: unusedRef.sha256 }, connector: { supportsFreshStart: true },
  });
  const future = { ...original, version: 2, inventory: { ...written, version: "cotal-manager-resume/v3", agents: [linkedEntry] } };
  const bytes = `${JSON.stringify(future, null, 2)}\n`;
  writeFileSync(resume, bytes);
  const journalBytes = `${JSON.stringify({ ...futureCut, resume: { version: 2, file: "resume.json", bytes: Buffer.byteLength(bytes), sha256: createHash("sha256").update(bytes).digest("hex") } }, null, 2)}\n`;
  writeFileSync(journal, journalBytes);
  const refused = run(["up", "--detach"]);
  const output = `${refused.stdout}${refused.stderr}`.replace(/\s+/g, " ");
  check("up refuses the unverified linked v3 entry with the held reason, not a schema error",
    refused.status === 2 && /linked-transfer.*is held: its agent ID cannot be verified/.test(output) && !/Unrecognized key/.test(output),
    { status: refused.status, rejectedAgentUidAsUnknown: /Unrecognized key.*agentUid/.test(output) });
  check("the refused attempt leaves both cut files unchanged and the broker offline",
    readFileSync(resume, "utf8") === bytes && readFileSync(journal, "utf8") === journalBytes && !await isReachable(server));
  check("the linked transfer is refused before claiming a writer generation",
    loadSeatWriterGeneration(root, space, linked.alias) === undefined && !existsSync(seatRecordPath(root, space, linked.alias)));
} finally {
  // Presence and the transports opened by the fixture are closed before invoking the stack's
  // scoped stop. Do not remove the sandbox if the stop did not succeed.
  const stopped = !started || run(["down", "--yes"]).status === 0;
  check("the isolated stack stops before the sandbox is removed", stopped);
  if (stopped) rmSync(scratch, { recursive: true, force: true });
}
assert.equal(suite.passed() + suite.failed(), 16, "all live assertions must run");
suite.finish();
