import assertBase from "node:assert/strict";
import fs from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { countedAssert, emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";

const counted = countedAssert(assertBase);
const assert: typeof assertBase = counted.assert as typeof assertBase;
const cells = counted.cells;

if (process.platform === "darwin") {
  const { acquireLock, acquireLockAsync, inspectLock, LockTimeoutError } = await import("../dist/advisory-lock.js");
  const root = fs.mkdtempSync(join(tmpdir(), "cotal-lock-start-"));
  const path = join(root, "owner.lock");
  const dist = new URL("../dist/advisory-lock.js", import.meta.url).href;
  const plain = Object.fromEntries(["HOME", "PATH", "TMPDIR", "USER"].map(key => [key, process.env[key]]));
  const german = { LANG: "de_DE.UTF-8" };
  try {
    for (const [label, writer, reader, differs] of [
      ["service to service", {}, {}, false],
      ["German to German", german, german, false],
      ["US to service", { LANG: "en_US.UTF-8" }, {}, false],
      ["German to service", german, {}, true],
      ["service to German", {}, german, true],
      ["Beirut to Berlin", { TZ: "Asia/Beirut" }, { TZ: "Europe/Berlin" }, true],
    ] as const) {
      const holder = childProcess.spawn(process.execPath, ["--input-type=module", "-e", `
        import { acquireLock } from ${JSON.stringify(dist)};
        const held = acquireLock(process.argv[1], { waitMs: 0 });
        process.stdin.on("end", () => held.release()).resume();
        console.log("held");
      `, path], { env: { ...plain, ...writer }, stdio: ["pipe", "pipe", "inherit"], timeout: 15_000 });
      const ended = new Promise<number | null>(resolve => holder.once("close", resolve));
      try {
        await new Promise<void>((resolve, reject) => {
          holder.once("error", reject);
          holder.stdout.once("data", () => resolve());
          holder.once("exit", () => reject(new Error(`${label}: holder exited before acquiring`)));
        });
        const bytes = fs.readFileSync(path, "utf8");
        const owner = JSON.parse(bytes);
        assert.equal(owner.pid, holder.pid);
        assert.ok(Number.isSafeInteger(owner.darwinStartMs) && owner.darwinStartMs > 0);
        const result = childProcess.spawnSync(process.execPath, ["--input-type=module", "-e", `
          import { acquireLock, inspectLock, LockTimeoutError, processStartToken } from ${JSON.stringify(dist)};
          const path = process.argv[1], pid = Number(process.argv[2]);
          const state = inspectLock(path).state;
          const start = processStartToken(pid);
          try { acquireLock(path, { waitMs: 100 }); throw new Error("took a live lock"); }
          catch (error) {
            if (!(error instanceof LockTimeoutError) || error.owner.pid !== pid || error.path !== path) throw error;
            console.log(JSON.stringify({ state, start }));
          }
        `, path, String(holder.pid)], { env: { ...plain, ...reader }, encoding: "utf8", timeout: 10_000 });
        assert.equal(result.status, 0, `${label}: ${result.stderr}`);
        const seen = JSON.parse(result.stdout);
        assert.ok(seen.start && owner.start);
        assert.equal(seen.start !== owner.start, differs, `${label}: ${owner.start} / ${seen.start}`);
        assert.equal(seen.state, "active");
        assert.equal(fs.readFileSync(path, "utf8"), bytes);
        console.log(`PASS ${label}: second process refused, owner unchanged`);
      } finally {
        holder.stdin.end();
        assert.equal(await ended, 0, `${label}: holder must stay alive until released`);
      }
      assert.equal(inspectLock(path).state, "absent");
    }
    const held = acquireLock(path, { waitMs: 0 });
    const owner = JSON.parse(fs.readFileSync(path, "utf8"));
    held.release();
    const legacy = { pid: owner.pid, nonce: owner.nonce, ts: owner.ts, start: "different local time" };
    fs.writeFileSync(path, JSON.stringify(legacy));
    assert.equal(inspectLock(path).state, "active");
    await assert.rejects(acquireLockAsync(path, { waitMs: 0 }), LockTimeoutError);
    const noStart = mock.method(childProcess, "execFileSync", () => { throw new Error("start unavailable"); });
    syncBuiltinESMExports();
    try {
      fs.writeFileSync(path, JSON.stringify({ ...owner, start: legacy.start }));
      assert.equal(inspectLock(path).state, "active");
    } finally {
      noStart.mock.restore();
      syncBuiltinESMExports();
    }
    fs.writeFileSync(path, JSON.stringify({ ...owner, darwinStartMs: owner.darwinStartMs - 1000 }));
    assert.equal(inspectLock(path).state, "stale");
    acquireLock(path, { waitMs: 0 }).release();
    assert.equal(inspectLock(path).state, "absent");
    console.log("PASS uncertain legacy start remains held; distinct UTC start permits reclaim");
    emitSentinel({ passed: cells(), failed: 0 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
} else if (process.platform !== "linux") {
  skipSuite("advisory-lock-stat requires Linux or macOS");
} else {
  // Exercise the shipped build, with real reads confined to this process's own stat and private locks.
  const { acquireLock, inspectLock, processStartToken } = await import("../dist/advisory-lock.js");
  const root = fs.mkdtempSync(join(tmpdir(), "cotal-lock-stat-"));
  const path = join(root, "owner.lock");
  const statPath = `/proc/${process.pid}/stat`;
  const realRead = fs.readFileSync;
  let statReads = 0;
  let psCalls = 0;
  let snapshot: (() => string) | undefined;
  const reader = mock.method(fs, "readFileSync", (file: fs.PathOrFileDescriptor, options?: unknown) => {
    if (String(file) === statPath) {
      statReads++;
      if (snapshot) return snapshot();
    }
    return Reflect.apply(realRead, fs, [file, options]);
  });
  const ps = mock.method(childProcess, "execFileSync", () => {
    psCalls++;
    throw new Error("Linux lock inspection must not invoke ps");
  });
  syncBuiltinESMExports();

  try {
    const held = acquireLock(path, { waitMs: 0 });
    const owner = JSON.parse(fs.readFileSync(path, "utf8"));
    assert.equal(owner.pid, process.pid);
    assert.match(owner.start, /^\d+$/);
    const inspectOnce = (state: "active" | "stale", reads: number) => {
      statReads = 0;
      assert.equal(inspectLock(path).state, state);
      assert.equal(statReads, reads, "each inspection reads one process snapshot at most");
    };
    try {
      inspectOnce("active", 1);
      inspectOnce("active", 1);
      statReads = 0;
      assert.equal(processStartToken(process.pid), owner.start);
      assert.equal(statReads, 1, "the public token reader uses one stat read");
    } finally {
      held.release();
    }
    assert.equal(inspectLock(path).state, "absent");
    console.log("PASS live acquired owner: repeated inspections and token reader each read stat once; release removes lock");

    const record = (start: string | undefined) => fs.writeFileSync(path, JSON.stringify({ ...owner, start }));
    record(undefined);
    inspectOnce("active", 0);
    record(`${owner.start}0`);
    inspectOnce("stale", 1);
    record(owner.start);
    assert.throws(() => acquireLock(path, { waitMs: 0 }), /held by a live process/);
    assert.equal(JSON.parse(fs.readFileSync(path, "utf8")).nonce, owner.nonce);
    console.log("PASS live controls: start-less owner needs no stat, mismatched token is stale, contention preserves the owner");

    // Synthetic records isolate parsing and race semantics. A second read would observe a reused PID.
    const stat = (state: string, start: string, pid = process.pid) =>
      `${pid} (a ) b (c)) ${[state, ...Array<string>(18).fill("0"), start].join(" \t ")}\n`;
    snapshot = () => stat("S", owner.start);
    statReads = 0;
    assert.equal(processStartToken(process.pid), owner.start, "comm spaces/parens and whitespace share one parser");
    assert.equal(statReads, 1);
    snapshot = () => stat("Z", owner.start);
    inspectOnce("stale", 1);
    snapshot = () => stat("Z", "reused");
    inspectOnce("stale", 1);
    snapshot = () => stat("S", statReads === 1 ? owner.start : "reused");
    inspectOnce("active", 1);
    console.log("PASS synthetic snapshots: tricky comm, zombie and reused identity use the same single record");

    for (const unavailable of [
      () => "no comm terminator",
      () => stat("Z", owner.start, process.pid + 1),
      () => `${process.pid} (short) Z 0\n`,
      () => { throw Object.assign(new Error("unreadable"), { code: "EACCES" }); },
      () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); },
    ]) {
      snapshot = unavailable;
      inspectOnce("active", 1);
      statReads = 0;
      assert.equal(processStartToken(process.pid), undefined);
      assert.equal(statReads, 1);
    }
    assert.equal(psCalls, 0, "unavailable Linux identity never falls back to ps");
    console.log("PASS synthetic failures: malformed, mismatched-PID, truncated, denied and absent stat remain active/unknown without ps");
    emitSentinel({ passed: cells(), failed: 0 });
  } finally {
    reader.mock.restore();
    ps.mock.restore();
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
