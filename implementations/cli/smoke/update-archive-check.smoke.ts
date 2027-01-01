/** The release archive check reads and downloads the first-party packages with a bounded number of npm processes at once, and
 * stays exactly as strict as when it ran them one batch after another: every package is read, every package's archive is
 * requested through npm with its own digest check, and the failure reported is the first in discovery order. Drives the real
 * checkReleaseArchives with an injected npm; starts no process and reaches no registry, except the last cells, which put a stand-in
 * npm that never exits on PATH and run the real runNpmAsync against it. Run: pnpm smoke:update-archive-check
 */
import assert from "node:assert/strict";
import childProcess, { ChildProcess, spawn } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import * as workspace from "@cotal-ai/workspace";
import { defaultStartToken, processGroupMembers, processStartToken, updateStep, withUpdateTiming, withWindowsUpdateIdentity } from "@cotal-ai/workspace";
import { checkReleaseArchives, ReleaseCheckTimedOut, ReleaseDateExcluded, ReleaseNotAvailable, startRecoveryArchiveCheck, waitForReleasePreflight } from "../src/commands/update-release.js";
import { collectUpdateCaches } from "../src/commands/update-caches.js";
import { runNpmAsync, type CommandResult } from "../src/commands/update-process.js";
import type { UpdateRuntime } from "../src/commands/update.js";

const VERSION = "9.9.9";
let passed = 0;
const check = (name: string, ok: boolean, detail?: unknown): void => {
  if (!ok) console.error(`  ✗ ${name}`, detail ?? "");
  assert.ok(ok, name);
  passed++;
  console.log(`  ✓ ${name}`);
};
let failedCells = 0;
/** A cell that reports its own failure and lets the suite go on, so one red does not hide the cells after it. Prints the label only. */
const softCheck = (name: string, ok: boolean): boolean => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); } else { failedCells++; console.error(`  ✗ ${name}`); }
  return ok;
};
/** A cell whose question was never put to the code. It adds no cell, so it cannot read as a pass. */
const notReached = (name: string, why: string): void => console.log(`  NOT REACHED ${name}: ${why}`);

const NAMES = ["cotal-ai", ...Array.from({ length: 11 }, (_, i) => `@cotal-ai/p${i + 1}`), "@cotal-ai/core"];
/** cotal-ai needs eleven packages; the first of those needs core. Thirteen in all: levels of 1, 11 and 1. */
const dependencies = (name: string, version: string): Record<string, string> =>
  name === "cotal-ai" ? Object.fromEntries(NAMES.slice(1, 12).map(dep => [dep, version])) : name === "@cotal-ai/p1" ? { "@cotal-ai/core": version } : {};
const ok = (stdout: string): CommandResult => ({ status: 0, signal: null, stdout, stderr: "" });
const failed = (stderr: string): CommandResult => ({ status: 1, signal: null, stdout: "", stderr });
/** npm's own JSON error, as `--json` prints it on stdout, with its text on stderr. */
const npmJsonError = (code: string, summary: string): CommandResult => ({ status: 1, signal: null, stdout: JSON.stringify({ error: { code, summary } }), stderr: `npm error code ${code}\nnpm error ${summary}\n` });
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
/** The package specs of a `cache add` call: the operands that name a first-party package, not its flags or their values. */
const specOperands = (args: readonly string[]): string[] => args.slice(2).filter(word => /^(?:@cotal-ai\/[a-z0-9]+|cotal-ai)@/.test(word));

interface Fake {
  readonly rt: UpdateRuntime;
  readonly calls: { readonly args: readonly string[]; readonly cache: string | undefined }[];
  readonly peak: { view: number; cache: number };
  active(): number;
}

/** Npm processes running now and the most there were at once, across every fake that was given the same gauge. */
interface Gauge { now: number; peak: number }

function fake(options: { view?: (name: string) => Promise<CommandResult | undefined>; cache?: (specs: readonly string[]) => Promise<CommandResult | undefined>; gauge?: Gauge } = {}): Fake {
  const calls: Fake["calls"][number][] = [];
  const peak = { view: 0, cache: 0 };
  let active = 0, views = 0, caches = 0;
  const track = async <T>(kind: "view" | "cache", work: () => Promise<T>): Promise<T> => {
    active++;
    if (options.gauge) options.gauge.peak = Math.max(options.gauge.peak, ++options.gauge.now);
    if (kind === "view") peak.view = Math.max(peak.view, ++views); else peak.cache = Math.max(peak.cache, ++caches);
    try { return await work(); } finally { active--; if (options.gauge) options.gauge.now--; if (kind === "view") views--; else caches--; }
  };
  const rt = {
    npmAsync: async (args: string[], cache?: string): Promise<CommandResult> => {
      calls.push({ args: [...args], cache });
      if (args[0] === "view") {
        const spec = args[1]!, name = spec.slice(0, spec.lastIndexOf("@")), version = spec.slice(spec.lastIndexOf("@") + 1);
        return track("view", async () => {
          await sleep(25);
          const override = await options.view?.(name);
          if (override) return override;
          return ok(JSON.stringify({ name, version, dist: { tarball: `http://registry.invalid/${name}.tgz`, integrity: "sha512-AA==" }, dependencies: dependencies(name, version) }));
        });
      }
      assert.equal(args[0], "cache");
      assert.equal(args[1], "add");
      const named = specOperands(args);
      return track("cache", async () => {
        await sleep(25);
        return (await options.cache?.(named)) ?? ok("[]");
      });
    },
  } as unknown as UpdateRuntime;
  return { rt, calls, peak, active: () => active };
}

const specsOf = (calls: Fake["calls"]): string[][] => calls.filter(call => call.args[0] === "cache").map(call => specOperands(call.args));

// A clean check: every package is read once, every archive is requested once, and the work overlaps but stays bounded.
{
  const run = fake();
  let owner = "";
  if (process.platform === "darwin") {
    const npm = run.rt.npmAsync;
    run.rt.npmAsync = (args, cache, forward, stop) => {
      if (!owner && cache) owner = readFileSync(join(cache, ".owner"), "utf8");
      return npm(args, cache, forward, stop);
    };
  }
  const pending = await checkReleaseArchives(VERSION, run.rt);
  if (process.platform === "darwin") check("a Mac release check records its UTC start before the first npm call", /\nutc:[1-9]\d+000\n$/.test(owner));
  check("clean check: the closure is every one of the thirteen packages", [...pending].sort().join() === [...NAMES].sort().join(), [...pending]);
  const viewed = run.calls.filter(call => call.args[0] === "view").map(call => call.args[1]);
  check("clean check: every package's metadata is read exactly once", viewed.length === NAMES.length && new Set(viewed).size === NAMES.length && NAMES.every(name => viewed.includes(`${name}@${VERSION}`)), viewed);
  const requested = specsOf(run.calls).flat();
  check("clean check: every package's archive is requested through npm exactly once, none skipped", requested.length === NAMES.length && NAMES.every(name => requested.includes(`${name}@${VERSION}`)), requested);
  check("clean check: archives go to npm in groups of at most six specs", specsOf(run.calls).every(group => group.length <= 6) && specsOf(run.calls).length === 3, specsOf(run.calls).map(group => group.length));
  check("clean check: more than one metadata read runs at once", run.peak.view > 1, run.peak);
  check("clean check: more than one archive group runs at once", run.peak.cache > 1, run.peak);
  check("clean check: no more than four npm processes of a kind run at once", run.peak.view <= 4 && run.peak.cache <= 4, run.peak);
  const caches = new Set(run.calls.map(call => call.cache));
  check("clean check: every npm call uses the one private cache, and the same digest-checking options", caches.size === 1 && !caches.has(undefined) && run.calls.every(call => call.args.includes("--prefer-online") && call.args.includes("--cache")), [...caches]);
  check("clean check: archive downloads run with scripts off, as before", run.calls.filter(call => call.args[0] === "cache").every(call => call.args.includes("--ignore-scripts") && call.args.includes("--json")));
}

if (process.platform === "darwin") {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "archive-cleanup-")));
  try {
    const cache = (start: string) => {
      const dir = mkdtempSync(join(root, "cotal-release-check-"));
      writeFileSync(join(dir, ".owner"), `${process.pid}\n${start}\n`, { mode: 0o600 });
      return dir;
    };
    const old = cache("another local time");
    const invalid = cache("another local time\nutc:bad");
    const reused = cache(`${processStartToken(process.pid)}\nutc:1000`);
    collectUpdateCaches(root);
    check("a legacy display difference keeps a running archive cache", existsSync(old));
    check("an invalid UTC line keeps the cache", existsSync(invalid));
    check("a distinct UTC start permits cleanup even when local text matches", !existsSync(reused));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

// The first failure in discovery order is the one reported, whichever request failed first, and nothing is left running.
{
  let leaked = -1;
  const run = fake({ view: async name => name === "@cotal-ai/p2" ? (await sleep(80), failed("slow failure")) : name === "@cotal-ai/p3" ? failed("quick failure") : undefined });
  await assert.rejects(checkReleaseArchives(VERSION, run.rt).catch(error => { leaked = run.active(); throw error; }), (error: Error) => {
    check("metadata failure: the failing package earliest in discovery order is named", error.message.includes("@cotal-ai/p2@") && !error.message.includes("@cotal-ai/p3@"), error.message);
    return true;
  });
  check("metadata failure: no npm process is left running when the check refuses", leaked === 0, leaked);
  check("metadata failure: no archive was requested after the metadata refused", run.calls.every(call => call.args[0] === "view"));
}
{
  const run = fake({ view: async name => name === "@cotal-ai/p4" ? ok("{ not json") : undefined });
  await assert.rejects(checkReleaseArchives(VERSION, run.rt), /metadata for @cotal-ai\/p4@9\.9\.9 is incomplete or invalid/);
  check("invalid metadata is refused as before", true);
}
{
  const run = fake({ view: async name => name === "@cotal-ai/p5" ? ok(JSON.stringify({ name, version: VERSION, dist: { tarball: "http://registry.invalid/x.tgz", integrity: "sha512-AA==" }, dependencies: { "@cotal-ai/core": "1.0.0" } })) : undefined });
  await assert.rejects(checkReleaseArchives(VERSION, run.rt), /invalid first-party dependency in @cotal-ai\/p5@9\.9\.9/);
  check("a first-party dependency that is not at the release version is refused as before", true);
}

// An archive group that fails: the first failing group in order is named, all groups settle first, and the check refuses.
{
  let leaked = -1;
  let calls = 0;
  const run = fake({ cache: async specs => (calls++, specs.includes("cotal-ai@9.9.9") ? failed("group failure") : specs.includes("@cotal-ai/core@9.9.9") ? failed("later group failure") : undefined) });
  await assert.rejects(checkReleaseArchives(VERSION, run.rt).catch(error => { leaked = run.active(); throw error; }), (error: Error) => {
    const first = specsOf(run.calls).find(group => group.includes("cotal-ai@9.9.9"))!;
    check("archive failure: the failing group first in order is named, with its specs", first.every(spec => error.message.includes(spec)), error.message);
    check("archive failure: the message does not name a later failing group", !error.message.includes("@cotal-ai/core@9.9.9"), error.message);
    check("archive failure: every group was started before the check refused", calls === 3, calls);
    return true;
  });
  check("archive failure: no npm process is left running when the check refuses", leaked === 0, leaked);
}
{
  const run = fake({ cache: async specs => specs.includes("@cotal-ai/p9@9.9.9") ? failed("npm error code ECONNRESET\nnpm error request to http://registry.invalid failed, reason: read ECONNRESET") : undefined });
  await assert.rejects(checkReleaseArchives(VERSION, run.rt), (error: Error) => {
    check("a network failure of an archive group is still reported as the registry being unreachable", error.constructor.name === "RegistryUnavailable", error.constructor.name);
    return true;
  });
}
{
  const calls: string[] = [];
  const rt = { npmAsync: async (args: string[]): Promise<CommandResult> => { calls.push(args[0]!); throw new Error("spawn failed"); } } as unknown as UpdateRuntime;
  await assert.rejects(checkReleaseArchives(VERSION, rt), /metadata for cotal-ai@9\.9\.9 is unavailable/);
  check("an npm call that rejects is reported as unavailable metadata, as before", calls.length === 1 && calls[0] === "view");
}

// The check of the release being left starts when the target's does and is waited for afterwards. It uses its own private cache,
// reads the same way, and cannot change which refusal is reported or leave an npm process running.
{
  const slowTarget = fake();
  const recoveryRun = fake();
  const recovery = startRecoveryArchiveCheck("8.8.8", recoveryRun.rt);
  const target = checkReleaseArchives(VERSION, slowTarget.rt);
  await sleep(10);
  check("recovery check: it is already reading before anything waits for it, alongside the target's check", recoveryRun.calls.length > 0 && slowTarget.calls.length > 0 && recoveryRun.active() + slowTarget.active() > 1);
  await target;
  await recovery.wait();
  const recoveryViews = recoveryRun.calls.filter(call => call.args[0] === "view");
  check("recovery check: it read the previous release's packages, at its own version", recoveryViews.length > 0 && recoveryViews.every(call => call.args[1]!.endsWith("@8.8.8")), recoveryViews.map(call => call.args[1]));
  const targetCaches = new Set(slowTarget.calls.map(call => call.cache)), recoveryCaches = new Set(recoveryRun.calls.map(call => call.cache));
  check("recovery check: it never shares a cache with the target's check", [...targetCaches].every(cache => !recoveryCaches.has(cache)), { targetCaches: [...targetCaches], recoveryCaches: [...recoveryCaches] });
  check("recovery check: the target's check made no call at the previous version", slowTarget.calls.every(call => !call.args.some(word => word.endsWith("@8.8.8"))));
}
{
  // Both checks fail: waiting for the recovery check is only done after the target's was accepted, so the target's refusal is the one seen.
  const targetRun = fake({ view: async name => name === "cotal-ai" ? failed("target refusal") : undefined });
  const recoveryRun = fake({ view: async name => name === "cotal-ai" ? (await sleep(40), failed("recovery refusal")) : undefined });
  const recovery = startRecoveryArchiveCheck("8.8.8", recoveryRun.rt);
  let reported = "";
  try { await checkReleaseArchives(VERSION, targetRun.rt); } catch (error) { reported = (error as Error).message; }
  await recovery.settle();
  check("recovery check: when both fail, the target's refusal is the one reported", reported.includes("cotal-ai@9.9.9") && !reported.includes("8.8.8"), reported);
  check("recovery check: settle() waits for the check and does not throw", recoveryRun.active() === 0);
}
{
  const recoveryRun = fake({ view: async name => name === "@cotal-ai/p3" ? failed("recovery failure") : undefined });
  const recovery = startRecoveryArchiveCheck("8.8.8", recoveryRun.rt);
  await assert.rejects(recovery.wait(), /metadata for @cotal-ai\/p3@8\.8\.8 is unavailable/);
  check("recovery check: its own failure is reported by wait(), with its own version", true);
  await recovery.settle();
  check("recovery check: no npm process is left running after a failure", recoveryRun.active() === 0);
}

// What the registry's metadata for a package must carry, and each way it can be wrong. Each is refused while the metadata is read,
// so no archive is requested, with the package named and without being taken for a registry that is unreachable.
{
  const dist = { tarball: "http://registry.invalid/x.tgz", integrity: "sha512-AA==" };
  const wrongMetadata: [string, (name: string) => Record<string, unknown>, RegExp][] = [
    ["a different package name", () => ({ name: "@cotal-ai/other", version: VERSION, dist }), /metadata for @cotal-ai\/p6@9\.9\.9 is incomplete or invalid/],
    ["a different version", name => ({ name, version: "9.9.8", dist }), /metadata for @cotal-ai\/p6@9\.9\.9 is incomplete or invalid/],
    ["an empty tarball address", name => ({ name, version: VERSION, dist: { ...dist, tarball: "" } }), /metadata for @cotal-ai\/p6@9\.9\.9 is incomplete or invalid/],
    ["an empty integrity value", name => ({ name, version: VERSION, dist: { ...dist, integrity: "" } }), /metadata for @cotal-ai\/p6@9\.9\.9 is incomplete or invalid/],
    ["no dist at all", name => ({ name, version: VERSION }), /metadata for @cotal-ai\/p6@9\.9\.9 is incomplete or invalid/],
    ["a first-party optional dependency that is not pinned to the release", name => ({ name, version: VERSION, dist, optionalDependencies: { "@cotal-ai/core": "^9.0.0" } }), /invalid first-party dependency in @cotal-ai\/p6@9\.9\.9/],
    ["a first-party dependency with a name that is not a package name", name => ({ name, version: VERSION, dist, dependencies: { "@cotal-ai/Bad Name": VERSION } }), /invalid first-party dependency in @cotal-ai\/p6@9\.9\.9/],
    ["a first-party dependency that climbs out of the scope", name => ({ name, version: VERSION, dist, dependencies: { "@cotal-ai/../core": VERSION } }), /invalid first-party dependency in @cotal-ai\/p6@9\.9\.9/],
  ];
  for (const [what, metadata, expected] of wrongMetadata) {
    const run = fake({ view: async name => name === "@cotal-ai/p6" ? ok(JSON.stringify(metadata(name))) : undefined });
    const error = await checkReleaseArchives(VERSION, run.rt).then(() => undefined, (caught: Error) => caught);
    check(`wrong metadata, ${what}: refused with the package named`, error !== undefined && expected.test(error.message), error?.message);
    check(`wrong metadata, ${what}: no archive was requested, and it is not read as an unreachable registry`, run.calls.every(call => call.args[0] === "view") && error?.constructor.name === "Error", error?.constructor.name);
  }
}

// What npm reports, and how the check reads it. These pin the classification that was already there, so a later change to how the
// reads run cannot turn one kind of refusal into another.
{
  const classes: [string, (name: string) => Promise<CommandResult | undefined>, (specs: readonly string[]) => Promise<CommandResult | undefined>, (error: Error) => boolean][] = [
    ["a first-party archive whose digest differs from the registry's (EINTEGRITY from the download)", async () => undefined,
      async specs => specs.includes("@cotal-ai/p7@9.9.9") ? npmJsonError("EINTEGRITY", "sha512-AAAA integrity checksum failed when using sha512: wanted sha512-AAAA but got sha512-BBBB") : undefined,
      error => error.constructor === Error && error.message.includes("@cotal-ai/p7@9.9.9") && error.message.includes("could not be downloaded and verified") && error.message.includes("npm EINTEGRITY")],
    ["an archive the registry does not serve yet (E404 from the download)", async () => undefined,
      async specs => specs.includes("@cotal-ai/p8@9.9.9") ? npmJsonError("E404", "404 Not Found - GET http://registry.invalid/@cotal-ai/p8/-/p8-9.9.9.tgz") : undefined,
      error => error instanceof ReleaseNotAvailable],
    ["a version the registry does not list yet (ETARGET from the metadata read)", async name => name === "@cotal-ai/p2" ? npmJsonError("ETARGET", "No matching version found for @cotal-ai/p2@9.9.9.") : undefined, async () => undefined,
      error => error instanceof ReleaseNotAvailable],
    ["a release a date filter excludes (ETARGET naming a date)", async name => name === "cotal-ai" ? npmJsonError("ETARGET", "No matching version found for cotal-ai@9.9.9 with a date before 2020-01-01.") : undefined, async () => undefined,
      error => error instanceof ReleaseDateExcluded],
  ];
  for (const [what, view, cache, expected] of classes) {
    const run = fake({ view, cache });
    const error = await checkReleaseArchives(VERSION, run.rt).then(() => undefined, (caught: Error) => caught);
    check(`npm reports ${what}: refused and read as it was`, error !== undefined && expected(error), error ? `${error.constructor.name}: ${error.message}` : "passed");
    check(`npm reports ${what}: no npm process is left running`, run.active() === 0);
  }
}

// The check of the release being left runs beside the target's, and the two share the limit of four npm processes. Together they
// never have more than four running, and each still reads and requests every one of its packages.
{
  const gauge: Gauge = { now: 0, peak: 0 };
  const targetRun = fake({ gauge }), recoveryRun = fake({ gauge });
  const recovery = startRecoveryArchiveCheck("8.8.8", recoveryRun.rt);
  await checkReleaseArchives(VERSION, targetRun.rt);
  await recovery.wait();
  check("both checks together: no more than four npm processes run at once", gauge.peak > 1 && gauge.peak <= 4, gauge);
  check("both checks together: the target's check read and requested every package", targetRun.calls.filter(call => call.args[0] === "view").length === NAMES.length && specsOf(targetRun.calls).flat().length === NAMES.length);
  check("both checks together: so did the check of the release being left", recoveryRun.calls.filter(call => call.args[0] === "view").length === NAMES.length && specsOf(recoveryRun.calls).flat().length === NAMES.length);
  check("both checks together: nothing is left running", gauge.now === 0 && targetRun.active() === 0 && recoveryRun.active() === 0, gauge);
}

// The parts of the update record time the target's check. The check beside it runs partly after the archives step has ended, so
// charging it too would put more time in the parts than the step holds, which the packed-update script asserts it does not.
{
  const home = mkdtempSync(join(tmpdir(), "update-archive-check-home-"));
  const previousHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = home;
  const recorded = async (work: () => Promise<void>) => {
    await withUpdateTiming(async () => { updateStep("archives"); await work(); });
    return JSON.parse(readFileSync(join(home, "update-attempt.json"), "utf8")).lastAttemptTiming as { stepsMs: Record<string, number>; partsMs: Record<string, number> };
  };
  try {
    const both = await recorded(async () => {
      const recovery = startRecoveryArchiveCheck("8.8.8", fake().rt);
      await checkReleaseArchives(VERSION, fake().rt);
      await recovery.wait();
    });
    check("record: the target's check is charged to the archive parts", both.partsMs["archives-view"]! > 0 && both.partsMs["archives-cache"]! > 0, both.partsMs);
    check("record: with both checks running, the archive parts lie inside the archives step", both.partsMs["archives-view"]! + both.partsMs["archives-cache"]! <= both.stepsMs["archives"]! + 1, { parts: both.partsMs, archives: both.stepsMs["archives"] });
    const alone = await recorded(async () => { await startRecoveryArchiveCheck("8.8.8", fake().rt).wait(); });
    check("record: the check of the release being left charges no part", alone.partsMs["archives-view"] === 0 && alone.partsMs["archives-cache"] === 0, alone.partsMs);
  } finally {
    if (previousHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
}

// An npm process of the check that never exits. The stand-in npm below answers nothing and exits only when the cell releases it, so the check
// can end only through a limit of its own. It runs through the real runNpmAsync, in the process group the real gate makes. The cells race the
// check against a bound of their own, report what they saw, and always release the stand-in and stop its group, so a failing cell leaves no
// process behind. The limits the check is given are `archiveViewLimitMs` and `archiveCacheLimitMs` on the runtime.
if (process.platform === "win32") {
  // On Windows npm is npm.cmd: runNpmAsync starts cmd.exe, which starts node.exe. The stand-in below is that shape, and the real runNpmAsync
  // runs it. A batch file that ran proves cmd.exe ran it. Its processes are found only by the pids it recorded, each checked against its
  // start token before anything is ended. Nothing a child prints is shown: a cell prints its label.
  const BOUND_MS = 20_000;
  const FOLDER = "cotal-release-check-";
  const winRoot = mkdtempSync(join(tmpdir(), "update-archive-win-hang-"));
  const stubBin = join(winRoot, "bin");

  interface WinHung { readonly pid: number; readonly ppid: number }
  const winRecords = (dir: string): WinHung[] => readdirSync(dir).filter(name => name.startsWith("hung-")).flatMap(name => {
    try { return [JSON.parse(readFileSync(join(dir, name), "utf8")) as WinHung]; } catch { return []; }
  });
  const pollFor = async (test: () => boolean, ms: number): Promise<boolean> => {
    for (const end = Date.now() + ms; !test() && Date.now() < end;) await sleep(20);
    return test();
  };
  const winOutcome = (work: Promise<unknown>) => work.then(() => ({ settled: "passed" as const }), (error: Error) => ({ settled: "refused" as const, error }));
  type WinSettled = Awaited<ReturnType<typeof winOutcome>>;

  // Every helper the update starts for a native call is `node -e` (win32-process.ts, readWindowsBinding). Counted here, by its shape only.
  const helpers = { count: 0 };
  const realSpawnSync = childProcess.spawnSync;
  childProcess.spawnSync = ((file: string, args?: readonly string[], ...rest: unknown[]) => {
    if (file === process.execPath && args?.[0] === "-e") helpers.count++;
    return (realSpawnSync as (...all: unknown[]) => unknown)(file, args, ...rest);
  }) as typeof childProcess.spawnSync;
  const realSpawn = childProcess.spawn;
  const cmdChildren: ChildProcess[] = [];
  childProcess.spawn = ((file: string, ...rest: unknown[]) => {
    const child = (realSpawn as (...all: unknown[]) => ChildProcess)(file, ...rest);
    if (/(?:^|[\\/])cmd\.exe$/i.test(file)) cmdChildren.push(child);
    return child;
  }) as typeof childProcess.spawn;
  syncBuiltinESMExports();

  interface WinOptions {
    /** The stand-in answers npm as a registry would, so the check passes. */
    readonly answer?: boolean;
    /** The stand-in also leaves a process outside the tree it can be found by: its parent has exited. It holds the pipes and a file in the cache. */
    readonly orphan?: boolean;
    /** npm.cmd starts the stand-in with `start "" /b` and ends at once, so cmd.exe exits while the stand-in holds the pipes. The held stand-in
     *  counts as started only once the ChildProcess the check holds for cmd.exe has exited. */
    readonly detach?: boolean;
    /** The stand-in keeps starting children that exit at once, so a capture of its tree can race a member's exit. */
    readonly churn?: boolean;
    /** Run the check as `cotal update --self` does, with native calls in a helper process. */
    readonly helper?: boolean;
    readonly npm?: UpdateRuntime["npmAsync"];
    /** What runs instead of the target's check. `started` resolves once the held stand-in is running. */
    readonly work?: (rt: UpdateRuntime, started: Promise<void>) => Promise<unknown>;
    readonly limits?: { view?: number; cache?: number };
  }

  /** One check against the stand-in npm.cmd, with the stand-in first on PATH and the temporary directory inside the cell's own folder. A
   *  released stand-in exits 1 at once; a held one never exits. Whatever it started is released and ended by recorded pid before this returns. */
  const runWinCheck = async (name: string, held: boolean, options: WinOptions = {}) => {
    const dir = mkdtempSync(join(winRoot, `${name}-`));
    if (options.answer) writeFileSync(join(dir, "answer"), "1");
    if (options.orphan) writeFileSync(join(dir, "orphan"), "1");
    if (options.detach) writeFileSync(join(dir, "detach"), "1");
    if (options.churn) writeFileSync(join(dir, "churn"), "1");
    const saved = { PATH: process.env.PATH, SMOKE_HANG_DIR: process.env.SMOKE_HANG_DIR, SMOKE_NODE: process.env.SMOKE_NODE, TEMP: process.env.TEMP, TMP: process.env.TMP };
    process.env.PATH = `${stubBin}${delimiter}${saved.PATH ?? ""}`;
    process.env.SMOKE_HANG_DIR = dir;
    process.env.SMOKE_NODE = process.execPath;
    process.env.TEMP = dir;
    process.env.TMP = dir;
    if (!held) writeFileSync(join(dir, "release"), "1");
    const tokens = new Map<number, string | undefined>();
    const alive = (): number => [...tokens].filter(([pid, token]) => token !== undefined && defaultStartToken(pid) === token).length;
    const folders = (): string[] => readdirSync(dir).filter(entry => entry.startsWith(FOLDER));
    const seen = { folder: false, endedAt: undefined as number | undefined };
    const rt = { npmAsync: options.npm ?? runNpmAsync, archiveViewLimitMs: options.limits?.view ?? 2000, archiveCacheLimitMs: options.limits?.cache ?? 2000 } as unknown as UpdateRuntime;
    let markStarted!: () => void;
    const startedHung = new Promise<void>(done => { markStarted = done; });
    const work = () => options.work ? options.work(rt, startedHung) : checkReleaseArchives(VERSION, rt);
    helpers.count = 0;
    cmdChildren.length = 0;
    const started = performance.now();
    const pending: Promise<WinSettled> = winOutcome(options.helper ? withWindowsUpdateIdentity(work) : work()).then(result => { seen.endedAt = performance.now(); return result; });
    const keepers = (): number[] => readdirSync(dir).filter(entry => entry.startsWith("keeper-")).map(entry => Number(entry.slice("keeper-".length)));
    const keeperTokens = new Map<number, string | undefined>();
    let first: WinSettled | "hung" = "hung";
    let stillAlive = -1;
    let left: string[] = [];
    let records: WinHung[] = [];
    // cmd.exe is seen gone through the ChildProcess runNpmAsync itself holds for it: its exit is what that call's stop reads, and it does not
    // depend on a pid that Windows may keep readable while a handle to the exited process is open.
    const rootPid = (): number | undefined => records[0]?.ppid;
    const rootGone = (): boolean => { const cmd = cmdChildren[0]; return cmd !== undefined && (cmd.exitCode !== null || cmd.signalCode !== null); };
    let rootGoneBeforeStop = false;
    let rootAliveAfter: boolean | undefined;
    try {
      const watching = pollFor(() => {
        seen.folder ||= folders().length > 0;
        records = winRecords(dir);
        for (const record of records) for (const pid of [record.pid, record.ppid]) if (pid > 4 && pid !== process.pid && !tokens.has(pid)) tokens.set(pid, defaultStartToken(pid));
        for (const pid of keepers()) if (!keeperTokens.has(pid)) keeperTokens.set(pid, defaultStartToken(pid));
        const ready = records.length > 0 && (!options.orphan || keeperTokens.size > 0) && (!options.detach || rootGone());
        if (ready) { rootGoneBeforeStop ||= options.detach === true; markStarted(); }
        return ready || seen.endedAt !== undefined;
      }, BOUND_MS);
      first = await Promise.race([pending, sleep(BOUND_MS).then(() => "hung" as const)]);
      await watching;
      const root = rootPid(), rootToken = root === undefined ? undefined : tokens.get(root);
      if (first !== "hung" && rootToken !== undefined) rootAliveAfter = defaultStartToken(root!) === rootToken;
      if (first !== "hung") {
        await pollFor(() => alive() === 0, 5000);
        stillAlive = alive();
        left = folders();
      }
    } finally {
      writeFileSync(join(dir, "release"), "1");
      await Promise.race([pending, sleep(BOUND_MS)]);
      await pollFor(() => alive() === 0, BOUND_MS);
      for (const [pid, token] of [...tokens, ...keeperTokens]) if (token !== undefined && defaultStartToken(pid) === token) { try { process.kill(pid, "SIGKILL"); } catch { /* it ended first */ } }
      for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
    return { first, viaCmd: records.length > 0 && existsSync(join(dir, "ran-as-batch")), tracked: tokens.size > 0 && [...tokens.values()].every(token => token !== undefined),
      sawFolder: seen.folder, stillAlive, left, elapsed: seen.endedAt === undefined ? undefined : seen.endedAt - started, helpers: helpers.count, keepers: keeperTokens.size,
      rootGoneBeforeStop, rootAliveAfter, cmdStarted: cmdChildren.length, recorded: records.length > 0 };
  };
  const refusalOf = (run: { first: WinSettled | "hung" }): Error | undefined => run.first !== "hung" && run.first.settled === "refused" ? run.first.error : undefined;

  try {
    mkdirSync(stubBin);
    writeFileSync(join(stubBin, "hang.js"), [
      `const fs = require("node:fs");`,
      `const { spawn } = require("node:child_process");`,
      `const { join } = require("node:path");`,
      `const dir = process.env.SMOKE_HANG_DIR;`,
      `const args = process.argv.slice(2);`,
      // A registry answer: the metadata of the one package asked for, with no first-party dependencies, then an empty cache add.
      `if (fs.existsSync(join(dir, "answer"))) {`,
      `  if (args[0] === "view") { const spec = args[1]; const at = spec.lastIndexOf("@"); process.stdout.write(JSON.stringify({ name: spec.slice(0, at), version: spec.slice(at + 1), dist: { tarball: "http://registry.invalid/a.tgz", integrity: "sha512-AA==" } })); }`,
      `  else process.stdout.write("[]");`,
      `  process.exit(0);`,
      `}`,
      // A middle process starts the keeper and exits, so the keeper's parent is gone before any stop: it is outside the tree a stop can find.
      `if (fs.existsSync(join(dir, "orphan"))) {`,
      `  const cache = args[args.indexOf("--cache") + 1];`,
      `  const middle = "const c = require('node:child_process').spawn(process.execPath, [process.argv[1], process.argv[2]], { stdio: 'inherit', detached: true, windowsHide: true }); c.unref();";`,
      `  spawn(process.execPath, ["-e", middle, join(__dirname, "keeper.js"), cache], { stdio: "inherit", windowsHide: true });`,
      `}`,
      `fs.writeFileSync(join(dir, "hung-" + process.pid), JSON.stringify({ pid: process.pid, ppid: process.ppid }));`,
      // Children that exit at once, started without pause: a snapshot of this tree keeps naming members that are already gone.
      `if (fs.existsSync(join(dir, "churn"))) {`,
      `  const timer = setInterval(() => {`,
      `    if (fs.existsSync(join(dir, "release"))) { clearInterval(timer); setTimeout(() => process.exit(1), 200); return; }`,
      `    for (let i = 0; i < 4; i++) spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });`,
      `  }, 5);`,
      `} else {`,
      `  while (!fs.existsSync(join(dir, "release"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);`,
      `  process.exit(1);`,
      `}`,
      ``,
    ].join("\n"));
    writeFileSync(join(stubBin, "keeper.js"), [
      `const fs = require("node:fs");`,
      `const { join } = require("node:path");`,
      `const dir = process.env.SMOKE_HANG_DIR;`,
      `const held = fs.openSync(join(process.argv[2], "held-by-keeper"), "w");`,
      `fs.writeFileSync(join(dir, "keeper-" + process.pid), "");`,
      `while (!fs.existsSync(join(dir, "release"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);`,
      `fs.closeSync(held);`,
      `process.exit(0);`,
      ``,
    ].join("\n"));
    writeFileSync(join(stubBin, "npm.cmd"), ["@echo off", `type nul>"%SMOKE_HANG_DIR%\\ran-as-batch"`,
      `if exist "%SMOKE_HANG_DIR%\\detach" (`, `  start "" /b "%SMOKE_NODE%" "%~dp0hang.js" %*`, "  exit /b 0", ")",
      `"%SMOKE_NODE%" "%~dp0hang.js" %*`, "exit /b %ERRORLEVEL%", ""].join("\r\n"));
    const control = await runWinCheck("control", false);
    const controlError = control.first !== "hung" && control.first.settled === "refused" ? control.first.error : undefined;
    const reached = softCheck("win32 hung npm: control: a stand-in npm.cmd that exits 1 is started through cmd.exe and the check refuses, so the check reaches npm", control.viaCmd && controlError !== undefined && !(controlError instanceof ReleaseCheckTimedOut));
    if (!reached) notReached("win32 hung npm: every cell below", "the control did not reach npm through cmd.exe, so a held npm.cmd cannot be graded");
    else {
      const held = await runWinCheck("held", true);
      const refusal = held.first !== "hung" && held.first.settled === "refused" ? held.first.error : undefined;
      const started = softCheck("win32 hung npm: the stand-in npm.cmd was started through cmd.exe and its node.exe child is running", held.viaCmd);
      if (!started) notReached("win32 hung npm: the cells below", "the held stand-in was not started through cmd.exe");
      else {
        softCheck(`win32 hung npm: a check whose npm never exits ends within ${BOUND_MS} ms, and ends refused, not passed`, refusal !== undefined);
        softCheck("win32 hung npm: the refusal is the timeout's own error, in the agreed words", refusal instanceof ReleaseCheckTimedOut && refusal.message === "npm was still reading metadata for cotal-ai@9.9.9 after 2 seconds, so the release check was stopped");
        softCheck("win32 hung npm: the check ended at the limit it was given, 2 seconds, not at the 60 second default", held.elapsed !== undefined && held.elapsed >= 1800 && held.elapsed < BOUND_MS);
        if (refusal === undefined) notReached("win32 hung npm: no process of the npm tree is left, and no cotal-release-check folder is left", "the check did not refuse, so there is no refusal to look behind");
        else {
          if (!held.tracked) notReached("win32 hung npm: no process of the npm tree is left", "the start token of a stand-in process could not be read");
          else softCheck("win32 hung npm: no process of the npm tree is left when the check refuses", held.stillAlive === 0);
          if (!held.sawFolder) notReached("win32 hung npm: no cotal-release-check folder is left", "no such folder was seen while the check ran, so its absence proves nothing");
          else softCheck("win32 hung npm: no cotal-release-check folder is left in the temporary directory after the refusal", held.left.length === 0);
        }
        await windowsFollowUps();
      }
    }
  } finally {
    childProcess.spawnSync = realSpawnSync;
    childProcess.spawn = realSpawn;
    syncBuiltinESMExports();
    rmSync(winRoot, { recursive: true, force: true });
  }

  /** The cells that need the held stand-in to have worked once: the helper path, the budget in practice, a process outside the tree, the
   *  unconfirmed branch with cmd.exe already gone, the check of the release being left, and a process the stop must not touch. */
  async function windowsFollowUps(): Promise<void> {
    const happy = await runWinCheck("helper-happy", false, { answer: true, helper: true });
    const happyPassed = happy.first !== "hung" && happy.first.settled === "passed";
    softCheck("win32 helper path: a check whose npm answers passes when native calls run in a helper, as under `cotal update --self`", happyPassed);
    if (!happyPassed) notReached("win32 helper path: helper starts on a check where nothing hangs", "the check did not pass");
    else softCheck(`win32 helper path: a check where nothing hangs starts no helper process (saw ${happy.helpers})`, happy.helpers === 0);

    const viaHelper = await runWinCheck("helper-held", true, { helper: true });
    const helperRefusal = refusalOf(viaHelper);
    softCheck("win32 helper path: a check whose npm never exits ends refused with the timeout's own words", helperRefusal instanceof ReleaseCheckTimedOut && helperRefusal.message === "npm was still reading metadata for cotal-ai@9.9.9 after 2 seconds, so the release check was stopped");
    softCheck("win32 helper path: no process of the npm tree is left and no cotal-release-check folder is left", viaHelper.stillAlive === 0 && viaHelper.left.length === 0 && viaHelper.sawFolder);
    softCheck(`win32 helper path: the stop of one npm call starts one helper process (saw ${viaHelper.helpers})`, viaHelper.helpers === 1);

    const orphan = await runWinCheck("outside-tree", true, { orphan: true });
    if (orphan.keepers === 0) notReached("win32 process outside the tree: every cell", "the stand-in's keeper did not start");
    else {
      const orphanRefusal = refusalOf(orphan);
      softCheck(`win32 process outside the tree: a check whose pipes are still held by a process the stop cannot find ends within ${BOUND_MS} ms`, orphan.first !== "hung");
      softCheck("win32 process outside the tree: the refusal says the npm processes could not be confirmed stopped, not an error from removing a folder in use", orphanRefusal?.message === "npm process group could not be confirmed stopped");
      softCheck("win32 process outside the tree: the private cache the process still uses is kept", orphan.sawFolder && orphan.left.length === 1);
    }

    // npm.cmd starts the held process with `start "" /b` and ends, so cmd.exe is gone before the stop and there is no root to end a tree
    // from. The limit is far off; the check of the release being left is stopped only once cmd.exe is shown gone, or after 5 s at most.
    const rootGone = await runWinCheck("root-gone", true, { detach: true, limits: { view: 120_000, cache: 120_000 }, work: async (rt, started) => {
      const recovery = startRecoveryArchiveCheck("8.8.8", rt);
      await Promise.race([started, sleep(5000)]);
      await recovery.settle();
    } });
    const cmdGone = "win32 cmd.exe gone first: the cells below";
    if (!rootGone.rootGoneBeforeStop) notReached(cmdGone, !rootGone.recorded ? "the stand-in did not start" : rootGone.cmdStarted === 0 ? "the check started no cmd.exe, so there is no exit to wait for" : "the check's cmd.exe had not exited 5 s after the stand-in started, so the stop could not be placed after it");
    else {
      const rootGoneRefusal = refusalOf(rootGone);
      softCheck(`win32 cmd.exe gone first: a check whose pipes a process started by the batch still holds ends within ${BOUND_MS} ms`, rootGone.first !== "hung");
      softCheck("win32 cmd.exe gone first: the refusal says the npm processes could not be confirmed stopped", rootGoneRefusal?.message === "npm process group could not be confirmed stopped");
      softCheck("win32 cmd.exe gone first: the private cache is kept", rootGone.sawFolder && rootGone.left.length === 1);
    }

    // A tree whose capture keeps failing ends nothing, and the stop is unconfirmed while cmd.exe still runs. Whether a capture fails is a
    // race, so the cell grades only a run where it did: a timeout refusal means the capture succeeded, and then the cell was not reached.
    const churn = await runWinCheck("capture-race", true, { churn: true });
    const churnRefusal = refusalOf(churn);
    const captureFailed = churnRefusal?.message === "npm process group could not be confirmed stopped" && churn.rootAliveAfter === true;
    if (!captureFailed) notReached("win32 capture that keeps failing", churnRefusal instanceof ReleaseCheckTimedOut ? "the tree was captured and ended on this run" : "the stop did not end unconfirmed with cmd.exe still running");
    else {
      softCheck(`win32 capture that keeps failing: the check still ends within ${BOUND_MS} ms`, churn.first !== "hung");
      softCheck("win32 capture that keeps failing: the private cache is kept", churn.sawFolder && churn.left.length === 1);
    }

    const abandoned = await runWinCheck("abandoned", true, { limits: { view: 120_000, cache: 120_000 }, work: async (rt, started) => {
      const recovery = startRecoveryArchiveCheck("8.8.8", rt);
      await started;
      await recovery.settle();
    } });
    softCheck(`win32 abandoned check: settle() of the release being left returns within ${BOUND_MS} ms when its npm never exits`, abandoned.first !== "hung" && abandoned.first.settled === "passed");
    softCheck("win32 abandoned check: no process of its npm tree and no cotal-release-check folder is left", abandoned.stillAlive === 0 && abandoned.left.length === 0 && abandoned.sawFolder);

    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
    const bystanderToken = bystander.pid === undefined ? undefined : defaultStartToken(bystander.pid);
    try {
      const beside = await runWinCheck("bystander", true);
      softCheck("win32 bystander: a node.exe outside the npm tree is still running after the check's stop", refusalOf(beside) instanceof ReleaseCheckTimedOut && bystanderToken !== undefined && bystander.exitCode === null && defaultStartToken(bystander.pid!) === bystanderToken);
    } finally { bystander.kill(); }
  }
} else {
  const BOUND_MS = 6000;
  const hangRoot = mkdtempSync(join(tmpdir(), "update-archive-hang-"));
  const stubBin = join(hangRoot, "bin");
  mkdirSync(stubBin, { recursive: true, mode: 0o700 });
  symlinkSync(process.execPath, join(stubBin, "node"));
  writeFileSync(join(stubBin, "npm"), `#!/usr/bin/env node
const fs = require("node:fs");
const cp = require("node:child_process");
const dir = process.env.SMOKE_HANG_DIR;
let pgid = null;
if (process.platform === "linux") {
  const stat = fs.readFileSync("/proc/self/stat", "utf8");
  pgid = Number(stat.slice(stat.lastIndexOf(")") + 2).trim().split(" ")[2]);
} else {
  const out = cp.spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" });
  if (out.status === 0) pgid = Number(out.stdout.trim());
}
if (dir.includes("descendant")) {
  cp.spawn(process.execPath, ["-e", \`const fs = require("node:fs"); process.on("SIGTERM", () => {}); fs.writeFileSync(process.argv[1], String(process.pid)); setInterval(() => { if (fs.existsSync(process.argv[2])) process.exit(0); }, 20);\`, dir + "/descendant-ready", dir + "/release"], { stdio: "ignore" });
  while (!fs.existsSync(dir + "/descendant-ready")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
}
fs.writeFileSync(dir + "/hung-" + process.pid, JSON.stringify({ pid: process.pid, pgid, args: process.argv.slice(2) }));
while (!fs.existsSync(dir + "/release")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
process.stderr.write("npm error released by the test\\n");
process.exit(1);
`, { mode: 0o755 });

  interface Hung { readonly pid: number; readonly pgid: number | null }
  /** The stand-in npm processes that have started, from the record each writes. A record still being written is not counted yet. */
  const hungChildren = (dir: string): Hung[] => readdirSync(dir).filter(name => name.startsWith("hung-")).flatMap(name => {
    try { return [JSON.parse(readFileSync(join(dir, name), "utf8")) as Hung]; } catch { return []; }
  });
  const aliveIn = (children: readonly Hung[]): number => children.flatMap(child => child.pgid ? processGroupMembers(child.pgid) : []).length;
  const waitFor = async (test: () => boolean, ms: number): Promise<boolean> => {
    for (const end = Date.now() + ms; !test() && Date.now() < end;) await sleep(20);
    return test();
  };
  /** Run a scenario with the stand-in npm first on PATH, then release it and stop whatever group is left, so nothing outlives the cell. */
  const withHungNpm = async <T extends { pending: Promise<unknown> }>(name: string, scenario: (dir: string) => Promise<T>): Promise<T> => {
    const dir = mkdtempSync(join(hangRoot, `${name}-`));
    const saved = { PATH: process.env.PATH, SMOKE_HANG_DIR: process.env.SMOKE_HANG_DIR, TMPDIR: process.env.TMPDIR };
    process.env.PATH = `${stubBin}${delimiter}${saved.PATH ?? ""}`;
    process.env.SMOKE_HANG_DIR = dir;
    process.env.TMPDIR = dir;
    let result: T | undefined;
    try { result = await scenario(dir); }
    finally {
      writeFileSync(join(dir, "release"), "1");
      await result?.pending.catch(() => undefined);
      await waitFor(() => aliveIn(hungChildren(dir)) === 0, BOUND_MS);
      for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
    return result!;
  };
  const outcomeOf = (work: Promise<unknown>) => work.then(() => ({ settled: "passed" as const }), (error: Error) => ({ settled: "refused" as const, error }));
  const within = async <T>(work: Promise<T>): Promise<T | "hung"> => Promise.race([work, sleep(BOUND_MS).then(() => "hung" as const)]);

  // Abort after the real child's exit listeners have run, before its close can settle runNpmAsync.
  const exitRace = await withHungNpm("abort-after-exit", async dir => {
    const controller = new AbortController();
    const cache = mkdtempSync(join(dir, "cache-"));
    const emit = ChildProcess.prototype.emit;
    const kill = process.kill;
    const signals: unknown[] = [];
    let observedExit = false;
    let pgid: number | undefined;
    ChildProcess.prototype.emit = function (this: ChildProcess, event: string | symbol, ...args: unknown[]): boolean {
      const emitted = Reflect.apply(emit, this, [event, ...args]) as boolean;
      if (event === "exit" && pgid !== undefined && this.pid === pgid) {
        observedExit = true;
        controller.abort();
      }
      return emitted;
    };
    process.kill = (pid, signal) => {
      if (pgid !== undefined && pid === -pgid) { signals.push(signal); return true; }
      return kill(pid, signal);
    };
    const pending = runNpmAsync(["view", `cotal-ai@${VERSION}`], cache, false, controller.signal);
    try {
      assert(await waitFor(() => hungChildren(dir).length > 0, BOUND_MS), "stand-in started");
      pgid = hungChildren(dir)[0]?.pgid ?? undefined;
      assert(pgid !== undefined, "stand-in group identified");
      writeFileSync(join(dir, "release"), "1");
      assert(await within(pending) !== "hung", "npm call closed");
      return { observedExit, signals, pending };
    } finally {
      writeFileSync(join(dir, "release"), "1");
      await pending;
      ChildProcess.prototype.emit = emit;
      process.kill = kill;
      for (const name of readdirSync(dir).filter(name => name.startsWith("hung-"))) rmSync(join(dir, name));
    }
  });
  check("abort after exit: the real child's exit was observed", exitRace.observedExit);
  check("abort after exit: no signal is sent to the reaped child's group", exitRace.signals.length === 0, exitRace.signals);

  const defaultReader = await withHungNpm("default-reader", async dir => {
    const cache = mkdtempSync(join(dir, "cache-"));
    const controller = new AbortController();
    const pending = runNpmAsync(["view", `cotal-ai@${VERSION}`], cache, false, controller.signal);
    assert(await waitFor(() => hungChildren(dir).length > 0, BOUND_MS));
    const group = hungChildren(dir)[0]?.pgid;
    assert(group && defaultStartToken(group));
    controller.abort();
    const result = await within(pending);
    return { result, pending };
  });
  check("default group reader confirms a real archive cancellation", defaultReader.result !== "hung" && defaultReader.result.stopped === true && defaultReader.result.stopUnconfirmed !== true, defaultReader.result);

  const unknown = await withHungNpm("unknown-descendant", async dir => {
    let term = false;
    const signals: unknown[] = [];
    const kill = process.kill;
    process.kill = (pid, signal) => {
      if (pid < 0) { signals.push(signal); if (signal === "SIGTERM") term = true; }
      return kill(pid, signal);
    };
    let ownedCache: string | undefined;
    const rt = { npmAsync: (args: string[], cache?: string, forward?: boolean, stop?: AbortSignal) => { ownedCache = cache; return runNpmAsync(args, cache, forward, stop, {
      members: pgid => term && processStartToken(pgid) === undefined ? [process.pid] : processGroupMembers(pgid),
      start: processStartToken,
    }); }, archiveViewLimitMs: 2000 } as unknown as UpdateRuntime;
    const pending = outcomeOf(checkReleaseArchives(VERSION, rt));
    try {
      const result = await within(pending);
      assert(ownedCache);
      const retained = existsSync(join(ownedCache, ".owner"));
      const alive = aliveIn(hungChildren(dir));
      writeFileSync(join(dir, "release"), "1");
      assert(await waitFor(() => aliveIn(hungChildren(dir)) === 0, BOUND_MS));
      rmSync(ownedCache, { recursive: true, force: true });
      return { result, signals, pending, retained, alive };
    } finally { process.kill = kill; }
  });
  check("unknown group members: check refuses without escalation", unknown.result !== "hung" && unknown.result.settled === "refused" && unknown.result.error.message.includes("could not be confirmed stopped"), unknown.result);
  check("unknown group members: no SIGKILL", !unknown.signals.includes("SIGKILL"), unknown.signals);

  const recycled = await withHungNpm("recycled-descendant", async dir => {
    const controller = new AbortController();
    const cache = mkdtempSync(join(dir, "cache-"));
    let leader: number | undefined;
    let leaderToken: string | undefined;
    let exited = false;
    const signals: unknown[] = [];
    const kill = process.kill;
    const emit = ChildProcess.prototype.emit;
    ChildProcess.prototype.emit = function (this: ChildProcess, event: string | symbol, ...args: unknown[]): boolean {
      const result = Reflect.apply(emit, this, [event, ...args]) as boolean;
      if (event === "exit" && this.pid === leader) exited = true;
      return result;
    };
    process.kill = (pid, signal) => {
      if (leader !== undefined && pid === -leader) {
        signals.push(signal);
        if (signal === "SIGKILL") return true;
      }
      return kill(pid, signal);
    };
    const pending = runNpmAsync(["view", `cotal-ai@${VERSION}`], cache, false, controller.signal, {
      members: pgid => { leader = pgid; return exited ? [pgid] : processGroupMembers(pgid); },
      start: pid => {
        if (exited && pid === leader) return leaderToken;
        const token = processStartToken(pid);
        if (pid === leader) leaderToken = token;
        return token;
      },
    });
    try {
      assert(await waitFor(() => hungChildren(dir).length > 0, BOUND_MS));
      controller.abort();
      const result = await within(pending);
      return { result, signals, pending, exited };
    } finally {
      writeFileSync(join(dir, "release"), "1");
      await pending;
      process.kill = kill;
      ChildProcess.prototype.emit = emit;
    }
  });
  check("recycled leader token: real exit observed and stop unconfirmed", recycled.exited && recycled.result !== "hung" && recycled.result.stopUnconfirmed === true);

  // A member that exits between the moment the group is listed and the moment its start token is read has left no process behind. After the TERM
  // the reader below reports an exited helper process of the cell's own as a member, and what the next listings hold depends on the plan:
  // "stale-once" lists it once, "stale-always" lists it in every listing, and "stale-then-live" lists it once and then, in every later listing,
  // a live helper process of the cell's own that the cell holds by its child handle. After the plan the real group is read, which ends from
  // the TERM. The start token is read with the reader the product uses by default.
  type StalePlan = "stale-once" | "stale-always" | "stale-then-live";
  const staleRun = (name: string, plan: StalePlan) => withHungNpm(name, async dir => {
    const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    const stalePid = gone.pid;
    await new Promise<void>(done => gone.once("exit", () => done()));
    const live = plan === "stale-then-live" ? spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }) : undefined;
    const usable = stalePid !== undefined && stalePid > 1 && defaultStartToken(stalePid) === undefined;
    const listing = (index: number): number[] | undefined =>
      stalePid === undefined ? undefined : plan === "stale-once" ? (index === 0 ? [stalePid] : undefined) : plan === "stale-always" ? [stalePid]
        : live?.pid === undefined ? undefined : index === 0 ? [stalePid] : [live.pid];
    const planned = plan === "stale-once" ? 1 : 2;
    let term = false, injections = 0;
    const kill = process.kill;
    process.kill = (pid, signal) => {
      if (pid < 0 && signal === "SIGTERM") term = true;
      return kill(pid, signal);
    };
    let ownedCache: string | undefined;
    const seen: { call?: CommandResult } = {};
    const rt = { npmAsync: async (args: string[], cache?: string, forward?: boolean, stop?: AbortSignal) => {
      ownedCache = cache;
      const call = seen.call = await runNpmAsync(args, cache, forward, stop, {
        members: pgid => {
          const planned = usable && term ? listing(injections) : undefined;
          if (planned === undefined) return processGroupMembers(pgid);
          injections++;
          return planned;
        },
        start: defaultStartToken,
      });
      return call;
    }, archiveViewLimitMs: 2000 } as unknown as UpdateRuntime;
    const pending = outcomeOf(checkReleaseArchives(VERSION, rt));
    try {
      const result = await within(pending);
      assert(ownedCache);
      const retained = existsSync(join(ownedCache, ".owner"));
      const liveAlive = live === undefined ? undefined : live.exitCode === null && live.signalCode === null;
      const groupGone = await waitFor(() => aliveIn(hungChildren(dir)) === 0, BOUND_MS);
      rmSync(ownedCache, { recursive: true, force: true });
      return { result, pending, retained, groupGone, usable, injections, planned, liveAlive, call: seen.call };
    } finally {
      process.kill = kill;
      if (live && live.exitCode === null && live.signalCode === null) {
        live.kill();
        await new Promise<void>(done => live.once("exit", () => done()));
      }
    }
  });
  type StaleRun = Awaited<ReturnType<typeof staleRun>>;
  /** The reason a stale-member cell was not put to the code, or undefined when it was. Fixed words; nothing a child printed. */
  const staleNotReached = (run: StaleRun): string | undefined =>
    !run.usable ? "the exited helper's start token was still readable" : run.injections < run.planned ? "the listings after the TERM were not all consulted"
      : run.result === "hung" ? "the check did not end" : run.call === undefined ? "npm was not called" : undefined;

  const staleMember = await staleRun("stale-member", "stale-once");
  const staleCell = "stale group member listed once after the stop";
  const staleWhy = staleNotReached(staleMember) ?? (!staleMember.groupGone ? "the group still had a live member" : undefined);
  if (staleWhy !== undefined) notReached(staleCell, staleWhy);
  else {
    softCheck(`${staleCell}: the stop is confirmed, since no process of the group is left`, staleMember.call!.stopped === true && staleMember.call!.stopUnconfirmed !== true);
    softCheck(`${staleCell}: the private cache is removed, not retained`, !staleMember.retained);
  }
  // The other direction of the same rule. This cell was never red: the code already held it. A member that every listing holds is taken for a
  // live one even though its start token cannot be read, so the stop stays unconfirmed and the cache stays.
  const listedMember = await staleRun("listed-member", "stale-always");
  const listedCell = "group member with an unreadable start token that every listing holds";
  const listedWhy = staleNotReached(listedMember);
  if (listedWhy !== undefined) notReached(listedCell, listedWhy);
  else softCheck(`${listedCell}: the stop stays unconfirmed and the private cache is retained`, listedMember.call!.stopUnconfirmed === true && listedMember.retained);
  // A live process that only the second and later listings hold. The first listing has the exited member, whose start token cannot be read,
  // and every listing after it has a process that is running. The stop may not be confirmed while that process runs, so it ends unconfirmed
  // once the grace is spent, and the private cache has to stay.
  const onlySecond = await staleRun("only-second-listing", "stale-then-live");
  const onlySecondCell = "live member that only the later listings hold";
  const onlySecondWhy = staleNotReached(onlySecond) ?? (onlySecond.liveAlive !== true ? "the live helper process had ended" : undefined);
  if (onlySecondWhy !== undefined) notReached(onlySecondCell, onlySecondWhy);
  else softCheck(`${onlySecondCell}: the stop is not confirmed and the private cache is retained`, onlySecond.call!.stopUnconfirmed === true && onlySecond.retained);
  const redFailures: string[] = [];
  if (!(unknown.alive > 0 && unknown.retained)) redFailures.push("unknown group members: retain owner record while a member lives");
  if (recycled.signals.includes("SIGKILL")) redFailures.push("recycled leader token: no SIGKILL");

  {
    for (const unconfirmed of [false, true]) {
      let retainedCache: string | undefined;
      const rt = { npmAsync: async (_args: string[], cache: string, _forward: boolean, stop: AbortSignal) => {
        retainedCache = cache;
        if (!stop.aborted) await new Promise<void>(resolve => stop.addEventListener("abort", () => resolve(), { once: true }));
        return { ...failed(""), stopped: true, ...(unconfirmed ? { stopUnconfirmed: true } : {}) };
      } } as unknown as UpdateRuntime;
      const recovery = startRecoveryArchiveCheck(VERSION, rt);
      await sleep(0);
      const result = await outcomeOf(recovery.settle());
      if (unconfirmed ? !(result.settled === "refused" && result.error.message.includes("could not be confirmed stopped")) : result.settled !== "passed") redFailures.push(`recovery cancellation: ${unconfirmed ? "unconfirmed stop refuses" : "confirmed stop stays silent"}`);
      if (retainedCache) rmSync(retainedCache, { recursive: true, force: true });
    }
  }
  check("archive stop safety regressions", redFailures.length === 0, redFailures);

  {
    const signals: AbortSignal[] = [];
    const fixture = fake({ view: async () => { await sleep(150); return undefined; }, cache: async () => { await sleep(150); return ok(""); } });
    const npm = fixture.rt.npmAsync;
    fixture.rt.npmAsync = (args, cache, forward, stop) => {
      if (stop) signals.push(stop);
      return npm(args, cache, forward, stop);
    };
    fixture.rt.archiveViewLimitMs = 500;
    fixture.rt.archiveCacheLimitMs = 500;
    const started = performance.now();
    await checkReleaseArchives(VERSION, fixture.rt);
    check("healthy archive check takes longer than one call limit", performance.now() - started > 500);
    await sleep(600);
    check("healthy archive checks finish before their limits and never abort late", signals.length > 0 && signals.every(signal => !signal.aborted));
  }

  // The target's check reads cotal-ai and its npm never exits. The check is given a limit of 2 s on each npm call.
  /** The check's private cache folders in the temporary directory. A folder that was there before the cell started is not the cell's. */
  const checkFolders = (): string[] => readdirSync(tmpdir()).filter(name => name.startsWith("cotal-release-check-"));
  const alone = await withHungNpm("alone-descendant", async dir => {
    const rt = { npmAsync: runNpmAsync, archiveViewLimitMs: 2000 } as unknown as UpdateRuntime;
    const foldersBefore = checkFolders();
    const kill = process.kill;
    const signals: unknown[] = [];
    process.kill = (pid, signal) => { if (pid < 0) signals.push(signal); return kill(pid, signal); };
    const pending = outcomeOf(checkReleaseArchives(VERSION, rt));
    const first = await within(pending).finally(() => { process.kill = kill; });
    const children = hungChildren(dir);
    const descendant = Number(readFileSync(join(dir, "descendant-ready"), "utf8"));
    return { first, children: children.length, descendant, signals, alive: aliveIn(children), left: checkFolders().filter(name => !foldersBefore.includes(name)), pending };
  });
  // The previous release's check has a child that never exits, and the target's preflight refuses. Its limits are far longer than this cell
  // waits, so only abandoning it can end it; the update waits for it with settle() on every path out (update.ts, the finally after the preflight).
  const abandoned = await withHungNpm("abandoned", async dir => {
    const hungRt = { npmAsync: runNpmAsync, archiveViewLimitMs: 120_000, archiveCacheLimitMs: 120_000 } as unknown as UpdateRuntime;
    const targetRun = fake({ view: async name => name === "cotal-ai" ? failed("target refusal") : undefined });
    const targetRt = { ...targetRun.rt, out: () => {} } as UpdateRuntime;
    const foldersBefore = checkFolders();
    const recovery = startRecoveryArchiveCheck("8.8.8", hungRt);
    const started = await waitFor(() => hungChildren(dir).length > 0, BOUND_MS);
    let refused: Error | undefined;
    try { await waitForReleasePreflight(VERSION, "8.8.8", targetRt, () => true); } catch (error) { refused = error as Error; }
    const pending = recovery.settle();
    const settled = await within(pending);
    const children = hungChildren(dir);
    return { started, refused, settled, children: children.length, alive: aliveIn(children), left: checkFolders().filter(name => !foldersBefore.includes(name)), pending };
  });

  try {
    console.log(`  hung npm, target's check: ${alone.first === "hung" ? `still running after ${BOUND_MS} ms` : alone.first.settled}; npm processes alive: ${alone.alive}`);
    console.log(`  hung npm, target refused: ${abandoned.settled === "hung" ? `settle() still waiting after ${BOUND_MS} ms` : "settle() returned"}; npm processes alive: ${abandoned.alive}`);
    check("hung npm: the stand-in npm was started by the check", alone.children >= 1 && abandoned.started, { alone: alone.children, abandoned: abandoned.started });
    check(`hung npm: a check whose npm never exits ends within ${BOUND_MS} ms, and ends refused, not passed`, alone.first !== "hung" && alone.first.settled === "refused", alone.first === "hung" ? "hung" : alone.first.settled);
    const refusal = alone.first !== "hung" && alone.first.settled === "refused" ? alone.first.error : undefined;
    check("hung npm: the refusal names the package that was being read", refusal?.message.includes("cotal-ai@9.9.9") === true, refusal?.message);
    check("hung npm: the refusal is the timeout's own error, not a wait for the release or a registry outage, which would be retried or deferred", refusal instanceof ReleaseCheckTimedOut && !(refusal instanceof ReleaseNotAvailable) && refusal.constructor.name !== "RegistryUnavailable", refusal?.constructor.name);
    check("hung npm: the refusal says which package was being read and for how long, in the agreed words", refusal?.message === "npm was still reading metadata for cotal-ai@9.9.9 after 2 seconds, so the release check was stopped", refusal?.message);
    check("hung npm: no npm process is left running when the check refuses", alone.alive === 0, alone.alive);
    check("hung npm: a separate SIGTERM-resistant descendant started", alone.descendant > 1);
    check("hung npm: group SIGTERM escalated to group SIGKILL", alone.signals.includes("SIGTERM") && alone.signals.includes("SIGKILL"), alone.signals);
    // These two assertions would pass on a check that never created a folder, and have no red of their own: the cells above are the red.
    check("hung npm: no cotal-release-check folder is left in the temporary directory after the refusal", alone.left.length === 0, alone.left);
    check("hung npm, target refused: no cotal-release-check folder is left in the temporary directory once settle() has returned", abandoned.left.length === 0, abandoned.left);
    check("hung npm, target refused: the previous release's check had a child that never exited", abandoned.refused instanceof Error, abandoned.refused?.message);
    check(`hung npm, target refused: settle() returns within ${BOUND_MS} ms, so the update is not held by a check nobody wants`, abandoned.settled !== "hung", "settle() did not return");
    check("hung npm, target refused: no npm process is left running once settle() has returned", abandoned.alive === 0, abandoned.alive);
  } finally { rmSync(hangRoot, { recursive: true, force: true }); }
}

{
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const fixture = fake();
  const signals: (AbortSignal | undefined)[] = [];
  fixture.rt.archiveViewLimitMs = 50;
  fixture.rt.npmAsync = (_args, _cache, _forward, stop) => {
    signals.push(stop);
    return new Promise<CommandResult>(resolve => {
      if (!stop) return;
      stop.addEventListener("abort", () => resolve({ status: null, stdout: "", stderr: "", stopped: true }), { once: true });
    });
  };
  let refusal: unknown;
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    await Promise.race([checkReleaseArchives(VERSION, fixture.rt).catch((error: unknown) => { refusal = error; }), sleep(5000)]);
  } finally { Object.defineProperty(process, "platform", platform); }
  check("Windows archive checks pass the check's abort signal to npm", signals.length > 0 && signals.every(signal => signal instanceof AbortSignal), signals.length);
  check("Windows archive checks apply the limit and refuse with its sentence", refusal instanceof ReleaseCheckTimedOut && refusal.message.startsWith("npm was still reading metadata for cotal-ai@9.9.9 after"), refusal);
}

// The Windows tree end's budget and capture rule, graded on every system through the function the helper runs, with a binding of the test's own.
{
  const ws = workspace as unknown as Record<string, unknown>;
  const deadline = ws.WINDOWS_TREE_END_DEADLINE_MS, helperLimit = ws.WINDOWS_TREE_END_HELPER_MS;
  softCheck("Windows tree end: the helper's own limit leaves at least 10 seconds beyond the tree deadline for node start, the addon load and the capture",
    typeof deadline === "number" && typeof helperLimit === "number" && helperLimit - deadline >= 10_000);
  type TreeEnd = (binding: unknown, args: [number, string | null, number, number]) => boolean;
  const end = ws.endProcessTreeWith as TreeEnd | undefined;
  const fakeBinding = (failures: number, exits: boolean) => {
    const seen = { captures: 0, terminated: 0 };
    const binding = {
      creationToken: () => "7",
      processTree: () => {
        if (++seen.captures <= failures) throw new Error("process tree changed during capture");
        return [1, 2].map(pid => {
          let ended = false;
          return { pid, token: "7", exited: () => exits && ended, terminate: () => { seen.terminated++; ended = true; }, close: () => {} };
        });
      },
    };
    return { binding, seen };
  };
  if (typeof end !== "function") softCheck("Windows tree end: a capture that fails is retried, and a capture that keeps failing ends nothing and reports unconfirmed", false);
  else {
    const retried = fakeBinding(2, true);
    softCheck("Windows tree end: a capture that fails twice is retried and the tree is then ended", end(retried.binding, [100, null, 200, 3]) === true && retried.seen.captures === 3 && retried.seen.terminated === 2);
    const failing = fakeBinding(99, true);
    softCheck("Windows tree end: a capture that keeps failing is tried three times, ends nothing, and reports unconfirmed", end(failing.binding, [100, "7", 200, 3]) === false && failing.seen.captures === 3 && failing.seen.terminated === 0);
    const ending = fakeBinding(0, true), tree = ending.binding.processTree;
    ending.binding.processTree = () => tree().map(member => ({ ...member, terminate: () => { member.terminate(); if (member.pid === 2) throw new Error("TerminateProcess retained tree member failed (Windows error 5)"); } }));
    softCheck("Windows tree end: a member that was already ending does not keep the others running", end(ending.binding, [100, "7", 200, 3]) === true && ending.seen.terminated === 2);
    const stubborn = fakeBinding(0, false);
    softCheck("Windows tree end: members that do not exit by the deadline report unconfirmed", end(stubborn.binding, [100, "7", 50, 3]) === false);
  }
}

// A refused check whose private cache cannot be removed still refuses with its own error. A directory without write permission stands in for a
// file Windows keeps in use; the permission does not stop the owner on Windows, nor root anywhere, so the cell runs on Linux and macOS as a user.
if (process.platform !== "win32" && process.getuid?.() !== 0) {
  const fixture = fake();
  let locked: string | undefined;
  fixture.rt.archiveViewLimitMs = 50;
  fixture.rt.npmAsync = (_args, cache, _forward, stop) => {
    if (cache && !locked) { locked = join(cache, "in-use"); mkdirSync(locked); writeFileSync(join(locked, "file"), ""); chmodSync(locked, 0o500); }
    return new Promise<CommandResult>(resolve => stop?.addEventListener("abort", () => resolve({ status: null, stdout: "", stderr: "", stopped: true }), { once: true }));
  };
  let refusal: unknown;
  try { await Promise.race([checkReleaseArchives(VERSION, fixture.rt).catch((error: unknown) => { refusal = error; }), sleep(5000)]); }
  finally { if (locked) { chmodSync(locked, 0o700); rmSync(join(locked, ".."), { recursive: true, force: true }); } }
  softCheck("a refused check whose private cache cannot be removed refuses with the timeout's own error, not the removal's", refusal instanceof ReleaseCheckTimedOut);
}

// The words of the limits as a person reads them: the constants' own values, in natural units.
{
  const { ARCHIVE_VIEW_LIMIT_MS, ARCHIVE_CACHE_LIMIT_MS } = await import("../src/commands/update-release.js");
  check("the limits are a backstop, not a speed bound: 60 seconds for a metadata read and 10 minutes for a group of archives", ARCHIVE_VIEW_LIMIT_MS === 60_000 && ARCHIVE_CACHE_LIMIT_MS === 600_000, { ARCHIVE_VIEW_LIMIT_MS, ARCHIVE_CACHE_LIMIT_MS });
}

console.log(`\n${passed} passed, ${failedCells} failed`);
emitSentinel({ passed, failed: failedCells });
if (failedCells) process.exitCode = 1;
