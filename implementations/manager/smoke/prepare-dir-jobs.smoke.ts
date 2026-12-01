// The prepare-dir job engine on a real JWT-auth broker, with a fake folder source registered the way
// a plugin registers one. Each Manager instance holds the endpoint-serve executor credential the
// shipped grant builder mints, and parents resolve through the shipped `make-dir` resolution. Every
// expected name and number is written out here, never read back from the code under test. Every
// cell runs and is counted.
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { format } from "node:util";
import { createSpaceAuth, EpEnvelopeError, FolderSourceRefusal, mintCreds, mintLifecycleUid, newIdentity, registry, setupSpaceStreams, type FolderSource, type FolderSourceArgs } from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { PREPARE_DIR_JOB_LIMIT_MS, PrepareDirJobs, type PrepareDirAnswer, type PrepareDirRequest } from "../src/prepare-dir-jobs.js";
import { canonicalArgsDigest, type PrepareDirJobRecord } from "../src/prepare-dir-record.js";
import { PrepareDirStore } from "../src/prepare-dir-store.js";
import { FolderSourceCatalog } from "../src/folder-source-catalog.js";
import { SeatLaunch } from "../src/seat-launch.js";
import { PrepareDir } from "../src/prepare-dir.js";
import type { ManagerConfig } from "../src/manager-config.js";
import type { ManagerStartState } from "../src/manager-start-state.js";
import { bootBroker, bootBrokerAccounts, type Broker } from "./_boot-broker.js";

const EXPECTED_CELLS = 49;
let passed = 0, failed = 0;
const cell = (name: string, ok: boolean, seen?: unknown) => {
  if (ok) { passed++; console.log("PASS " + name); return; }
  failed++; console.log("FAIL " + name + (seen === undefined ? "" : " - " + JSON.stringify(seen)));
};
const thrown = async (run: () => Promise<unknown>): Promise<{ code?: string; message: string } | undefined> => {
  try { await run(); return undefined; } catch (error) {
    return { code: error instanceof EpEnvelopeError ? error.code : undefined, message: error instanceof Error ? error.message : String(error) };
  }
};
const until = async (check: () => Promise<boolean>, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await check()) return true;
  return false;
};
const gone = async (path: string) => { try { await realpath(path); return false; } catch { return true; } };

// What the Manager logs. The fake source writes to stderr directly, so it lands only in `stderr`.
const managerLog: string[] = [], stderr: string[] = [];
const consoleError = console.error.bind(console);
console.error = (...parts: unknown[]) => { managerLog.push(format(...parts)); consoleError(...parts); };
const stderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = ((chunk: string | Uint8Array, ...rest: never[]) => { stderr.push(String(chunk)); return stderrWrite(chunk, ...rest); }) as typeof process.stderr.write;

const SECRET_URL = "https://user:SECRET-TOKEN@host/x.git";
const outside = await realpath(await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "pd-outside-")));
const prepareCalls = new Map<string, number>(), abandonCalls = new Map<string, number>();
const gates = new Map<string, () => void>();
let sawAbort = false;

/** Modes: make, slow (waits for its gate), hang (honours only its signal), outside, symlink, secret,
 *  refuse, dirty (writes into the folder, then refuses), half (makes the folder, then refuses).
 *  Abandon fails for a target named `stuck-*`. */
const fake: FolderSource = {
  kind: "folder-source", name: "fake",
  args: [{ name: "name", required: true, label: "Folder" }, { name: "mode", required: false, label: "Mode" }, { name: "url", required: false, label: "URL" }],
  availability: async () => ({ available: true }),
  target: (args: FolderSourceArgs) => args.mode === "bad-target" ? "../escape" : args.name!,
  async prepare({ parent, target, args, signal }) {
    const path = join(parent, target);
    prepareCalls.set(path, (prepareCalls.get(path) ?? 0) + 1);
    const mode = args.mode ?? "make";
    if (mode === "dirty") { await writeFile(join(path, "half.txt"), "x"); throw new FolderSourceRefusal("folder-not-empty", "the folder is not empty"); }
    if (mode === "refuse") throw new FolderSourceRefusal("ref-not-found", "the branch was not found");
    if (mode === "half") { await mkdir(path); throw new FolderSourceRefusal("ref-not-found", "the branch was not found"); }
    await mkdir(path);
    if (mode === "slow") await new Promise<void>((resolve) => gates.set(path, resolve));
    if (mode === "hang") await new Promise((_, reject) => signal.addEventListener("abort", () => { sawAbort = true; reject(new Error("aborted")); }));
    if (mode === "secret") { process.stderr.write(`fatal: could not read from ${SECRET_URL}\n`); throw new Error(`git clone ${SECRET_URL} exited 128`); }
    if (mode === "outside") { await mkdir(join(outside, target)); return { path: join(outside, target), reused: false }; }
    if (mode === "symlink") { await rm(path, { recursive: true }); await symlink(outside, path); }
    return { path, reused: false };
  },
  async abandon({ path }) {
    abandonCalls.set(path, (abandonCalls.get(path) ?? 0) + 1);
    if (path.split("/").pop()!.startsWith("stuck-")) throw new Error("abandon failed");
    await rm(path, { recursive: true, force: true });
  },
};
registry.register(fake,
  { kind: "folder-source", name: "fake-missing", args: [], availability: async () => ({ available: false, reason: "tool-missing", tool: "faketool" }) } as unknown as FolderSource,
  { kind: "folder-source", name: "fake-off", args: [], availability: async () => ({ available: false, reason: "unavailable", detail: "the fake source is switched off" }) } as unknown as FolderSource);

// The shipped `make-dir` parent resolution, on a host-executing Manager.
const sources = new FolderSourceCatalog(() => false, () => "");
const parents = Object.assign(Object.create(SeatLaunch.prototype) as SeatLaunch, {
  config: { execution: "runtime" }, deps: { requiredRuntime: () => ({ kind: "pty", spawnDelegated: false }) },
});

const space = "preparedirjobs";
const auth = await createSpaceAuth(space);
const broker = await bootBrokerAccounts(auth, [auth]);
const connections: NatsConnection[] = [];
let bareBroker: Broker | undefined;
const storeFor = async (instanceId: string) => {
  const id = newIdentity();
  const creds = await mintCreds(auth, id, "endpoint-serve-executor", { endpointServeExecutor: { endpoint: "manager", instanceId } });
  const nc = await connect({ servers: broker.servers, authenticator: credsAuthenticator(new TextEncoder().encode(creds)), inboxPrefix: `_INBOX_${id.id}`, reconnect: false });
  connections.push(nc);
  return PrepareDirStore.open((fn) => fn(nc), space, instanceId);
};
const caller = { owner: `u_${"a".repeat(26)}`, actor: "launcher", uid: mintLifecycleUid() };
const callerKey = "1f4f6d0d1c5c7a3fe1b2bd4b9b7a0c5e2fcd8a3a7f0f7d1b5d1e6a1c9b0d3e2f";

try {
  await setupSpaceStreams({ servers: broker.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const root = await realpath(await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "pd-jobs-")));
  const parent = join(root, "projects"), otherParent = join(root, "elsewhere");
  await mkdir(parent); await mkdir(otherParent);
  const instanceA = mintLifecycleUid(), storeA = await storeFor(instanceA);
  const jobs = await PrepareDirJobs.start({ store: storeA, instanceId: instanceA, sources, parents });
  const ask = (requestKey: string, args: Record<string, string>, more: Partial<PrepareDirRequest> = {}) =>
    jobs.submit({ caller, requestKey, source: "fake", parent, args, ...more });
  const stored = async (answer: PrepareDirAnswer, store = storeA) =>
    "jobId" in answer ? (await store.list()).find((job) => job.record.jobId === answer.jobId)?.record : undefined;

  cell("the shipped job limit is 30 minutes", PREPARE_DIR_JOB_LIMIT_MS === 1_800_000, PREPARE_DIR_JOB_LIMIT_MS);

  // Refusals before any job.
  const unknown = await ask("r-unknown", { name: "u" }, { source: "nope" });
  cell("an unknown source is refused by name as unavailable", unknown.state === "refused" && unknown.reason === "unavailable" && unknown.detail.includes('"nope"'), unknown);
  const missing = await jobs.submit({ caller, requestKey: "r-missing", source: "fake-missing", parent, args: {} });
  cell("a source whose tool is missing is refused as tool-missing, naming the tool", missing.state === "refused" && missing.reason === "tool-missing" && missing.detail.includes("faketool"), missing);
  const off = await jobs.submit({ caller, requestKey: "r-off", source: "fake-off", parent, args: {} });
  cell("an unavailable source is refused as unavailable with its detail", off.state === "refused" && off.reason === "unavailable" && off.detail === "the fake source is switched off", off);
  const badTarget = await ask("r-bad-target", { name: "t", mode: "bad-target" });
  cell("a target that is not one folder name is refused as path-not-allowed before the source runs",
    badTarget.state === "refused" && badTarget.reason === "path-not-allowed" && !prepareCalls.has(join(root, "escape")), badTarget);
  const extra = await thrown(() => ask("r-extra", { name: "e", token: "SECRET-ARG" }));
  cell("an argument the source does not take is a bad request that quotes neither its name nor its value",
    extra?.code === "bad-request" && !extra.message.includes("SECRET-ARG") && !extra.message.includes("token"), extra);
  const noParent = await thrown(() => ask("r-no-parent", { name: "p" }, { parent: join(root, "absent") }));
  cell("a parent that does not resolve is refused by the make-dir resolution", noParent?.code === "failed-precondition" && noParent.message.includes("cwd does not resolve"), noParent);
  cell("no refusal wrote a job record", (await storeA.list()).length === 0, (await storeA.list()).length);

  // A quick job.
  const quick = await ask("r-quick", { name: "quick" });
  const quickRecord = await stored(quick);
  cell("a quick job answers done with the folder under the parent", quick.state === "done" && quick.path === join(parent, "quick") && quick.reused === false, quick);
  cell("a job without the test override gets a 30 minute deadline", quickRecord !== undefined && quickRecord.deadlineAt - quickRecord.createdAt === 1_800_000, quickRecord);
  cell("the record keeps the arguments' digest, the resolved parent and no caller principal",
    quickRecord?.argsDigest === canonicalArgsDigest({ name: "quick" }) && quickRecord.parent === parent && !JSON.stringify(quickRecord).includes(caller.actor), quickRecord);
  const again = await ask("r-quick", { name: "quick" });
  cell("the same key and arguments answer the same job and never run it again",
    again.state === "done" && quick.state === "done" && again.jobId === quick.jobId && prepareCalls.get(join(parent, "quick")) === 1, [again, prepareCalls.get(join(parent, "quick"))]);
  const changed = await thrown(() => ask("r-quick", { name: "quick", url: "https://example.com/changed.git" }));
  cell("the same key with other arguments is refused without quoting them",
    changed?.code === "failed-precondition" && changed.message.includes("different request") && !changed.message.includes("changed.git"), changed);
  const moved = await thrown(() => ask("r-quick", { name: "quick" }, { parent: otherParent }));
  cell("the same key under another parent is refused", moved?.code === "failed-precondition", moved);
  const otherCaller = await jobs.submit({ caller: { ...caller, actor: "someone" }, requestKey: "r-quick", source: "fake", parent, args: { name: "quick-2" } });
  cell("another caller's same request key is its own job", otherCaller.state === "done" && quick.state === "done" && otherCaller.jobId !== quick.jobId, otherCaller);

  // Concurrent duplicates and the one live job per target.
  const dupPath = join(parent, "dup");
  const dups = await Promise.all(Array.from({ length: 5 }, () => ask("r-dup", { name: "dup", mode: "slow" })));
  cell("five concurrent identical requests start exactly one prepare", prepareCalls.get(dupPath) === 1, prepareCalls.get(dupPath));
  cell("every duplicate answers the one running job", dups.every((a) => a.state === "running" && a.jobId === (dups[0] as { jobId: string }).jobId), dups);
  const rival = await ask("r-rival", { name: "dup", mode: "slow" });
  cell("a second job for a folder another job is preparing is refused", rival.state === "refused" && rival.reason === "path-not-allowed" && prepareCalls.get(dupPath) === 1, rival);
  gates.get(dupPath)!();
  cell("a job nobody waits on still runs to the end", await until(async () => (await stored(dups[0]!))?.state === "done"));
  const later = await ask("r-dup", { name: "dup", mode: "slow" });
  cell("asking again later reads done", later.state === "done" && later.path === dupPath, later);

  // A slow source answers within a few seconds.
  const slowStart = Date.now();
  const slow = await ask("r-slow", { name: "slow", mode: "slow" });
  const slowMs = Date.now() - slowStart;
  cell("a slow source answers running within a few seconds", slow.state === "running" && slowMs < 5_000, { slow, slowMs });
  gates.get(join(parent, "slow"))!();
  cell("the slow job then reads done", await until(async () => (await ask("r-slow", { name: "slow", mode: "slow" })).state === "done"));

  // Failures and their cleanup.
  const out = await ask("r-outside", { name: "out-2", mode: "outside" });
  cell("a source that returns a path outside the parent fails as path-not-allowed and its folder is removed",
    out.state === "failed" && out.reason === "path-not-allowed" && out.cleanup.outcome === "removed" && await gone(join(parent, "out-2")), out);
  const linked = await ask("r-link", { name: "link", mode: "symlink" });
  cell("a target that is a link out of the parent fails as path-not-allowed",
    linked.state === "failed" && linked.reason === "path-not-allowed" && linked.cleanup.outcome === "removed", linked);
  cell("the link's destination outside the parent is untouched", (await readdir(outside)).includes("out-2"), await readdir(outside));

  const existing = join(parent, "existing");
  await mkdir(existing); await writeFile(join(existing, "keep.txt"), "mine");
  const dirty = await ask("r-existing", { name: "existing", mode: "dirty" });
  cell("a failure on a folder that existed records its reason and cleanup not-needed",
    dirty.state === "failed" && dirty.reason === "folder-not-empty" && dirty.cleanup.outcome === "not-needed", dirty);
  cell("a folder that existed before the job is never removed",
    (await readdir(existing).catch((): string[] => [])).includes("keep.txt") && !abandonCalls.has(existing), [await readdir(existing).catch(() => "gone"), abandonCalls.get(existing)]);
  cell("the record says the folder existed", (await stored(dirty))?.preExisting === true);

  const refusedJob = await ask("r-refuse", { name: "ref", mode: "refuse" });
  cell("a source refusal is recorded with its reason", refusedJob.state === "failed" && refusedJob.reason === "ref-not-found" && refusedJob.cleanup.outcome === "removed", refusedJob);

  const secret = await ask("r-secret", { name: "sec", mode: "secret", url: SECRET_URL });
  const secretRecord = await stored(secret);
  cell("a source that throws an Error fails as source-failed and its folder is removed",
    secret.state === "failed" && secret.reason === "source-failed" && secret.cleanup.outcome === "removed" && await gone(join(parent, "sec")), secret);
  cell("the fake source did write the token to stderr", stderr.join("").includes("SECRET-TOKEN"));
  cell("the token is in neither the reply nor the stored record", !JSON.stringify(secret).includes("SECRET-TOKEN") && secretRecord !== undefined && !JSON.stringify(secretRecord).includes("SECRET-TOKEN"), secretRecord);
  const secretLines = managerLog.filter((line) => line.includes(secretRecord?.jobId ?? "no-job"));
  cell("the Manager logged the failure, and no Manager log line holds the token",
    secretLines.length === 1 && secretLines[0]!.includes("source-failed") && !managerLog.join("\n").includes("SECRET-TOKEN"), managerLog);

  const stuck = join(parent, "stuck-1");
  const left = await ask("r-stuck", { name: "stuck-1", mode: "half" });
  cell("an abandon that fails leaves the folder recorded as left",
    left.state === "failed" && left.cleanup.outcome === "left" && left.cleanup.path === stuck && await storeA.isLeft(stuck), left);
  const callsBefore = prepareCalls.get(stuck);
  const blocked = await ask("r-stuck-again", { name: "stuck-1" });
  cell("a later request for a left folder is refused before the source runs",
    blocked.state === "refused" && blocked.reason === "path-not-allowed" && prepareCalls.get(stuck) === callsBefore, blocked);
  const never = await ask("r-stuck-never", { name: "stuck-2", mode: "refuse" });
  cell("an abandon that fails on a folder the source never made records it removed, not left",
    never.state === "failed" && never.cleanup.outcome === "removed" && !await storeA.isLeft(join(parent, "stuck-2")), never);
  await rm(stuck, { recursive: true, force: true });
  const cleared = await ask("r-stuck-cleared", { name: "stuck-1" });
  cell("once a person removes the left folder, a request for it runs again",
    cleared.state === "done" && cleared.path === stuck && prepareCalls.get(stuck) === (callsBefore ?? 0) + 1, cleared);

  // The deadline, on a Manager whose limit the test shortens.
  const instanceT = mintLifecycleUid();
  const timed = await PrepareDirJobs.start({ store: await storeFor(instanceT), instanceId: instanceT, sources, parents, limitMs: 500 });
  const hang = await timed.submit({ caller, requestKey: "r-hang", source: "fake", parent, args: { name: "hang", mode: "hang" } });
  cell("a job past its limit fails as timed-out, through the source's signal",
    hang.state === "failed" && hang.reason === "timed-out" && sawAbort, hang);
  cell("the timed-out job's folder is removed", hang.state === "failed" && hang.cleanup.outcome === "removed" && await gone(join(parent, "hang")), hang);

  // Restart recovery: the state a Manager leaves when it stops mid-job. The first Manager's job
  // stays gated, as if its process had died; the second starts on the same instance's records.
  const instanceR = mintLifecycleUid(), storeR = await storeFor(instanceR);
  const stopped = await PrepareDirJobs.start({ store: storeR, instanceId: instanceR, sources, parents });
  const crashedPath = join(parent, "crashed");
  const crashedAnswer = await stopped.submit({ caller, requestKey: "r-crashed", source: "fake", parent, args: { name: "crashed", mode: "slow" } });
  await writeFile(join(crashedPath, "half.pack"), "x");
  const base = { v: 1 as const, instanceId: instanceR, callerKey, source: "fake", argsDigest: canonicalArgsDigest({ name: "x" }), parent, createdAt: 1_000, deadlineAt: 1_000 + 1_800_000 };
  const running = (requestKey: string, target: string, preExisting: boolean, source = "fake"): PrepareDirJobRecord =>
    ({ ...base, state: "running", jobId: `job_${requestKey}`, requestKey, target, preExisting, source });
  await mkdir(join(parent, "theirs")); await writeFile(join(parent, "theirs", "keep.txt"), "mine");
  await mkdir(join(parent, "orphan"));
  await storeR.create(running("r-theirs", "theirs", true));
  await storeR.create(running("r-orphan", "orphan", false, "uninstalled"));
  const doneRevision = await storeR.create({ ...base, state: "done", jobId: "job_r-done", requestKey: "r-done", target: "done", preExisting: false, path: join(parent, "done"), reused: false });
  const recovered = await PrepareDirJobs.start({ store: storeR, instanceId: instanceR, sources, parents });
  const after = new Map((await storeR.list()).map((job) => [job.record.requestKey, job]));
  const crashed = after.get("r-crashed")?.record, theirs = after.get("r-theirs")?.record, orphan = after.get("r-orphan")?.record;
  cell("restart fails a running job as source-failed and removes the folder it created",
    crashedAnswer.state === "running" && crashed?.state === "failed" && crashed.reason === "source-failed" && crashed.cleanup.outcome === "removed" && await gone(crashedPath), crashed);
  cell("restart never removes a folder that existed before the job",
    theirs?.state === "failed" && theirs.cleanup.outcome === "not-needed" && (await readdir(join(parent, "theirs")).catch((): string[] => [])).includes("keep.txt"), theirs);
  cell("restart leaves and records a folder whose source is gone",
    orphan?.state === "failed" && orphan.cleanup.outcome === "left" && await storeR.isLeft(join(parent, "orphan")), orphan);
  cell("restart does not touch a finished job", after.get("r-done")?.revision === doneRevision, after.get("r-done"));
  const reask = await recovered.submit({ caller, requestKey: "r-crashed", source: "fake", parent, args: { name: "crashed", mode: "slow" } });
  cell("asking again after a restart reads the failed job and never runs it again",
    reask.state === "failed" && reask.reason === "source-failed" && prepareCalls.get(crashedPath) === 1, [reask, prepareCalls.get(crashedPath)]);
  cell("the restart was logged as such", managerLog.some((line) => line.includes(crashed?.jobId ?? "no-job") && line.includes("restarted")), managerLog);

  // A space set up before the job bucket existed: the Manager refuses prepare-dir, naming the
  // bucket and the fix, and uses the bucket once setup adds it, without a restart.
  const bareSpace = "preparedirbare", bareAuth = await createSpaceAuth(bareSpace);
  bareBroker = await bootBroker(bareAuth);
  const bareInstance = mintLifecycleUid(), bareId = newIdentity();
  const bareCreds = await mintCreds(bareAuth, bareId, "endpoint-serve-executor", { endpointServeExecutor: { endpoint: "manager", instanceId: bareInstance } });
  const bareNc = await connect({ servers: bareBroker.servers, authenticator: credsAuthenticator(new TextEncoder().encode(bareCreds)), inboxPrefix: `_INBOX_${bareId.id}`, reconnect: false });
  connections.push(bareNc);
  const bare = new PrepareDir({ space: bareSpace, execution: "runtime", expectedConnectorGeneration: "" } as ManagerConfig, { installedExtensions: () => false },
    { brokerTransport: { withEndpointServeExecutor: (fn: (kvs: { nc: NatsConnection }) => Promise<unknown>) => fn({ nc: bareNc }) }, seatLaunch: parents } as never,
    { userMode: false, auth: bareAuth, managerInstanceId: bareInstance } as ManagerStartState);
  await bare.start();
  const bareRequest = { source: "fake", parent, args: { name: "bare" }, requestKey: "bare-1" };
  const bareAnswer = await bare.submit(caller, bareRequest);
  cell("a space without the job bucket refuses prepare-dir as unavailable, naming the bucket and the fix",
    bareAnswer.state === "refused" && bareAnswer.reason === "unavailable" && bareAnswer.detail.includes("cotal_preparedir_preparedirbare") && bareAnswer.detail.includes("`cotal up`")
      && !prepareCalls.has(join(parent, "bare")), bareAnswer);
  cell("the Manager's start logged that refusal", managerLog.some((line) => line.includes("prepare-dir is refused until its jobs start") && line.includes("cotal_preparedir_preparedirbare")), managerLog);
  await setupSpaceStreams({ servers: bareBroker.servers, space: bareSpace, creds: await mintCreds(bareAuth, newIdentity(), "provisioner") });
  const bareDone = await bare.submit(caller, bareRequest);
  cell("once setup adds the bucket, the same Manager prepares the folder without a restart",
    bareDone.state === "done" && bareDone.path === join(parent, "bare") && prepareCalls.get(join(parent, "bare")) === 1, bareDone);
} catch (error) {
  failed++;
  console.log("FAIL the run stopped early - " + (error instanceof Error ? error.stack : String(error)));
} finally {
  await Promise.all(connections.map((nc) => nc.close()));
  await broker.stop();
  await bareBroker?.stop();
  for (const release of gates.values()) release();
}

cell("every cell ran", passed + failed + 1 === EXPECTED_CELLS, passed + failed + 1);
console.log("prepare-dir jobs: " + passed + " passed, " + failed + " failed");
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
