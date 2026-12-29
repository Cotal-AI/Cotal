import { strict as assert } from "node:assert";
import childProcess from "node:child_process";
import { promises as fs } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { cpus, platform, totalmem } from "node:os";
import { promisify } from "node:util";
import { EpEnvelopeError } from "@cotal-ai/core";
import {
  MANAGER_VITALS_MAX_MOUNTS,
  measureManagerVitals,
  measureComputerVitals,
  measureWatchedVitals,
  type ComputerVitalsDeps,
  type ManagerVitalsDeps,
} from "../src/vitals.js";

let passed = 0;
const cell = async (name: string, check: () => void | Promise<void>) => {
  try { await check(); passed++; console.log(`PASS ${name}`); }
  catch (error) { console.log(`FAIL ${name} - ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; }
};
const cpuWindow = (busy = 25) => {
  let reading = 0;
  return {
    cpuTimes: () => Array.from({ length: 8 }, () => ({ user: reading * busy, nice: 0, sys: 0, idle: reading * (100 - busy), irq: 0 })),
    wait: async () => { reading++; },
    clock: () => reading * 250,
  };
};
const deps = (overrides: Partial<ManagerVitalsDeps> = {}): ManagerVitalsDeps => ({
  ...cpuWindow(),
  platform: () => "linux",
  logicalCount: () => 8,
  load: () => [0.25, 0.5, 0.75],
  totalMemory: () => 16_000,
  freeMemory: () => 4_000,
  linuxMeminfo: async () => "MemTotal: 16 kB\nMemAvailable: 12 kB\n",
  mounts: async () => ["/data", "/"],
  // bfree also counts blocks reserved for root; the free bytes reported must be bavail.
  filesystem: async (mount) => mount === "/" ? { bsize: 10, blocks: 100, bfree: 50, bavail: 40 } : { bsize: 10, blocks: 50, bfree: 30, bavail: 20 },
  now: () => new Date("2026-10-21T22:00:00.000Z"),
  ...overrides,
});
const refusal = async (run: () => Promise<unknown>, code: string, text: RegExp) => {
  try { await run(); assert.fail("expected refusal"); }
  catch (error) {
    assert(error instanceof EpEnvelopeError);
    assert.equal(error.code, code);
    assert.equal(error.outcome, "not-executed");
    assert.match(error.message, text);
  }
};

await cell("Linux returns a complete, sorted, invocation-time sample", async () => {
  if (platform() === "linux") {
    const live = await measureManagerVitals();
    assert.equal(live.cpu.logicalCount, cpus().length);
    assert(live.memory && live.filesystems);
    assert.equal(live.memory.totalBytes, totalmem());
    assert(live.memory.availableBytes <= live.memory.totalBytes);
    assert(typeof live.cpu.utilisationPercent === "number" && live.cpu.utilisationPercent >= 0 && live.cpu.utilisationPercent <= 100);
    assert(live.filesystems.length <= MANAGER_VITALS_MAX_MOUNTS);
    assert.deepEqual(live.filesystems.map((row) => row.mount), [...live.filesystems.map((row) => row.mount)].sort());
    assert(live.filesystems.every((row) => row.freeBytes <= row.totalBytes));
  }
  const value = await measureManagerVitals(deps({ logicalCount: () => { throw new Error("two counter reads already gave the count"); } }));
  assert.equal(value.sampledAt, "2026-10-21T22:00:00.000Z");
  assert.deepEqual(value.cpu, { logicalCount: 8, load1: 0.25, load5: 0.5, load15: 0.75, utilisationPercent: 25, intervalMs: 250 });
  assert(value.filesystems);
  assert.deepEqual(value.memory, { totalBytes: 16_000, availableBytes: 12 * 1024 });
  assert.deepEqual(value.filesystems.map((row) => row.mount), ["/", "/data"]);
  assert.deepEqual(value.filesystems.map((row) => row.freeBytes), [400, 200], "free bytes are the blocks this account may write");
  assert(value.filesystems.every((row) => row.freeBytes <= row.totalBytes));
});
await cell("macOS uses defined free memory without enumerating protected user folders", async () => {
  let mounts: NodeJS.Platform | undefined;
  const value = await measureManagerVitals(deps({ platform: () => "darwin", mounts: async (os) => { mounts = os; return ["/"]; } }));
  assert.equal(mounts, "darwin");
  assert.equal(value.cpu.utilisationPercent, 25);
  assert.equal(value.memory?.availableBytes, 4_000);
  assert.deepEqual(value.filesystems?.map((row) => row.mount), ["/"]);
});
await cell("Windows returns CPU, memory and capacity and marks only its load averages unsupported", async () => {
  const value = await measureManagerVitals(deps({ platform: () => "win32", mounts: async () => ["C:\\"],
    load: () => { throw new Error("must not read the Windows load average"); } }));
  assert.deepEqual(value.cpu, { logicalCount: 8, utilisationPercent: 25, intervalMs: 250 });
  assert.deepEqual(value.unavailable, { loadAverage: "unsupported" });
  assert.deepEqual(value.memory, { totalBytes: 16_000, availableBytes: 4_000 });
  assert.deepEqual(value.filesystems?.map(row => row.mount), ["C:\\"]);
});
await cell("Windows marks failed memory and filesystem reads without hiding CPU", async () => {
  const value = await measureManagerVitals(deps({ platform: () => "win32", freeMemory: () => Number.NaN,
    mounts: async () => { throw new Error("private fixture error"); } }));
  assert.equal(value.cpu.utilisationPercent, 25);
  assert.equal(value.memory, undefined);
  assert.equal(value.filesystems, undefined);
  assert.deepEqual(value.unavailable, { loadAverage: "unsupported", memory: "unmeasurable", filesystems: "unmeasurable" });
  const noCpu = await measureManagerVitals(deps({ platform: () => "win32", cpuTimes: () => [], logicalCount: () => 0 }));
  assert.deepEqual(noCpu.cpu, {});
  assert.deepEqual(noCpu.unavailable, { loadAverage: "unsupported", cpuCount: "unmeasurable", cpuUtilisation: "unmeasurable" });
});
await cell("counter reset is unavailable while a measured zero percent stays zero", async () => {
  const idle = await measureManagerVitals(deps(cpuWindow(0)));
  assert.equal(idle.cpu.utilisationPercent, 0);
  const reset = cpuWindow();
  const value = await measureManagerVitals(deps({ ...reset, cpuTimes: () => reset.cpuTimes().map(times => ({ ...times, user: 100 - times.user })) }));
  assert.equal(value.cpu.utilisationPercent, undefined);
  assert.equal(value.cpu.intervalMs, undefined);
  assert.equal(value.cpu.load1, 0.25);
  assert.deepEqual(value.unavailable, { cpuUtilisation: "unmeasurable" });
});
await cell("large valid CPU deltas never yield more than 100 percent", async () => {
  let reading = 0;
  const large = await measureManagerVitals(deps({
    cpuTimes: () => [{ user: reading * 5_764_607_523_034_288, nice: 0, sys: 0, idle: 0, irq: 0 }],
    wait: async () => { reading++; }, clock: () => reading * 250,
  }));
  assert.equal(large.cpu.utilisationPercent, 100);
});

await cell("the Windows Manager measures the resolved home volume and refuses a UNC target", async () => {
  const saved = { platform: os.platform, homedir: os.homedir, realpath: fs.realpath, statfs: fs.statfs,
    execFile: childProcess.execFile, systemRoot: process.env.SystemRoot };
  const declaredHome = "C:\\Users\\alice";
  let resolvedHome = "D:\\Users\\alice";
  const measured: string[] = [];
  const classified: string[] = [];
  let classifierCalls = 0;
  let canonicalReads = 0;
  os.platform = () => "win32";
  os.homedir = () => declaredHome;
  fs.realpath = (async path => { assert.equal(path, declaredHome); canonicalReads++; return resolvedHome; }) as typeof fs.realpath;
  fs.statfs = (async path => { measured.push(String(path)); return { bsize: 10n, blocks: 10n, bavail: 4n }; }) as typeof fs.statfs;
  const fixedDrive = Object.assign(() => { throw new Error("expected a promisified volume check"); }, {
    [promisify.custom]: async (file: string, args: string[]) => {
      classifierCalls++;
      assert.equal(file, "powershell.exe");
      const root = /'([A-Z]:\\)'/.exec(args.at(-1) ?? "")?.[1];
      assert.ok(root, "only a local drive root reaches the classifier");
      classified.push(root);
      return { stdout: root === "E:\\" ? "2\n" : "3\n", stderr: "" };
    },
  });
  childProcess.execFile = fixedDrive as unknown as typeof childProcess.execFile;
  process.env.SystemRoot = "C:\\Windows";
  syncBuiltinESMExports();
  try {
    // Load a fresh copy so the production deps capture the simulated Windows builtins.
    const windowsModule = new URL("../src/vitals.ts?windows-review", import.meta.url);
    const { measureManagerVitals: measure } = await import(windowsModule.href) as typeof import("../src/vitals.js");
    const local = await measure();
    assert.deepEqual(local.filesystems?.map(row => row.mount), ["C:\\", "D:\\"]);
    assert.deepEqual(measured, ["C:\\", "D:\\"]);
    resolvedHome = "\\\\server\\share\\alice";
    const remote = await measure();
    assert.equal(remote.filesystems, undefined);
    assert.equal(remote.unavailable?.filesystems, "unmeasurable");
    assert.deepEqual(measured, ["C:\\", "D:\\"]);
    assert.equal(classifierCalls, 2, "the UNC target must be refused before invoking the classifier");
    resolvedHome = "E:\\alice";
    const removable = await measure();
    assert.equal(removable.filesystems, undefined);
    assert.equal(removable.unavailable?.filesystems, "unmeasurable");
    assert.deepEqual(measured, ["C:\\", "D:\\"]);
    assert.deepEqual(classified, ["C:\\", "D:\\", "E:\\"]);
    assert.equal(classifierCalls, classified.length, "classification failures must not hide an unexpected call");
    assert.equal(canonicalReads, 3);
  } finally {
    Object.assign(os, { platform: saved.platform, homedir: saved.homedir });
    Object.assign(fs, { realpath: saved.realpath, statfs: saved.statfs });
    childProcess.execFile = saved.execFile;
    if (saved.systemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = saved.systemRoot;
    syncBuiltinESMExports();
  }
});
await cell("unsupported operating systems refuse rather than returning partial data", () =>
  refusal(() => measureManagerVitals(deps({ platform: () => "aix" })), "unimplemented", /unsupported/));
await cell("Linux requires MemAvailable and never substitutes free memory", () =>
  refusal(() => measureManagerVitals(deps({ linuxMeminfo: async () => "MemFree: 12 kB\n" })), "unimplemented", /MemAvailable/));
await cell("invalid or control-character mount strings refuse", () =>
  refusal(() => measureManagerVitals(deps({ mounts: async () => ["/bad\nmount"] })), "unimplemented", /invalid mount/));
await cell("remote mount endpoints refuse without being returned", () =>
  refusal(() => measureManagerVitals(deps({ mounts: async () => ["//secret/share"] })), "unimplemented", /remote filesystem/));
await cell("mount row count is bounded and never truncated", () =>
  refusal(() => measureManagerVitals(deps({ mounts: async () => Array.from({ length: MANAGER_VITALS_MAX_MOUNTS + 1 }, (_, i) => `/m${i}`) })), "resource-exhausted", /maximum/));
await cell("unsafe byte totals refuse instead of losing precision", () =>
  refusal(() => measureManagerVitals(deps({ filesystem: async () => ({ bsize: Number.MAX_SAFE_INTEGER, blocks: 2, bavail: 1 }) })), "resource-exhausted", /safe integer/));
await cell("inconsistent memory and filesystem values refuse", async () => {
  await refusal(() => measureManagerVitals(deps({ totalMemory: () => 1, linuxMeminfo: async () => "MemAvailable: 2 kB\n" })), "unimplemented", /exceeds total/);
  await refusal(() => measureManagerVitals(deps({ filesystem: async () => ({ bsize: 1, blocks: 1, bavail: 2 }) })), "unimplemented", /free bytes exceed/);
});

console.log(`manager vitals acceptance: ${passed} passed, ${14 - passed} failed, 14 total`);
if (passed !== 14) process.exitCode = 1;

const liveComputer = await measureComputerVitals();
assert.equal(liveComputer.cpu.logicalCount, cpus().length);
assert.ok(liveComputer.cpu.utilisationPercent >= 0 && liveComputer.cpu.utilisationPercent <= 100);
assert.ok(liveComputer.filesystems.length > 0);
assert.ok(liveComputer.uptimeSeconds >= 0);
for (const os of ["linux", "darwin", "win32"] as const) {
  let read = 0, clock = 0;
  const fixture: ComputerVitalsDeps = {
    resources: deps({ platform: () => os }),
    cpuTimes: () => [{ user: read++ * 25, nice: 0, sys: 0, idle: (read - 1) * 75, irq: 0 }],
    wait: async () => {}, clock: () => clock++ * 250, uptime: () => 123.8,
  };
  const sample = await measureComputerVitals(fixture);
  assert.equal(sample.cpu.utilisationPercent, 25);
  assert.equal(sample.cpu.intervalMs, 250);
  assert.equal(sample.uptimeSeconds, 123);
  assert.equal(Object.hasOwn(sample.cpu, "load1"), os !== "win32");
  await assert.rejects(() => measureComputerVitals({ ...fixture, cpuTimes: () => [] }), /topology/);
  await assert.rejects(() => measureComputerVitals({ ...fixture, cpuTimes: () => [{ user: 0, nice: 0, sys: 0, idle: 0, irq: 0 }] }), /did not advance/);
}
for (const os of ["linux", "darwin", "win32"] as const) {
  // Nothing here may look for volumes or read one: on macOS and Windows that starts a program.
  const never = async () => { throw new Error("a sample for a viewer read a volume"); };
  const disks = [{ mount: "/", totalBytes: 100, freeBytes: 40 }];
  let read = 0;
  const fixture: ComputerVitalsDeps = {
    resources: deps({ platform: () => os, mounts: never, filesystem: never }),
    cpuTimes: () => [{ user: read++ * 25, nice: 0, sys: 0, idle: (read - 1) * 75, irq: 0 }],
    wait: never, clock: () => performance.now(), uptime: () => 123.8,
  };
  const sample = await measureWatchedVitals(disks, 60, new AbortController().signal, fixture);
  assert.deepEqual(sample.filesystems, disks);
  assert.equal(sample.cpu.utilisationPercent, 25);
  assert.ok(sample.cpu.intervalMs >= 55, `the CPU figure covers the interval: ${sample.cpu.intervalMs}`);
  assert.equal(Object.hasOwn(sample.cpu, "load1"), os !== "win32");
  assert.deepEqual(Object.keys(sample).sort(), Object.keys(liveComputer).sort());
  const stop = new AbortController(), from = performance.now(), cut = measureWatchedVitals(disks, 60_000, stop.signal, fixture);
  setTimeout(() => stop.abort(), 20);
  await assert.rejects(cut, /abort/i);
  assert.ok(performance.now() - from < 2_000, "a sample that is no longer wanted ends at once");
}
console.log("computer vitals live sample, cross-platform counter fixtures and samples for a viewer passed");
