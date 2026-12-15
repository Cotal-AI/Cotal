import assert from "node:assert/strict";
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { syncBuiltinESMExports } from "node:module";
import { acquireLock, writeSecretFileAtomic } from "@cotal-ai/core";
import { codexReplacementIdentity, preferredWindowsCodex, readCodexReplacementJournal } from "../src/codex-selection.js";
import { resolveOnPath } from "../src/bin-path.js";

const root = mkdtempSync(join(tmpdir(), "codex-selection-"));
const previous = process.env.COTAL_HOME;
const pathEqual = (actual: string | undefined, expected: string, message?: string) => {
  const normalize = (value: string | undefined) => process.platform === "win32" ? value?.toLowerCase() : value;
  assert.equal(normalize(actual), normalize(expected), message);
};
process.env.COTAL_HOME = root;
try {
  const parent = join(root, "Programs", "OpenAI", "Codex");
  const folder = join(parent, "bin");
  const release = join(root, "release");
  const terminal = join(root, "terminal");
  for (const dir of [parent, release, terminal]) mkdirSync(dir, { recursive: true });
  symlinkSync(release, folder, "junction");
  const executable = join(folder, "codex.exe");
  writeFileSync(executable, "standalone");
  const other = join(terminal, process.platform === "win32" ? "codex.exe" : "codex");
  writeFileSync(other, "other", { mode: 0o700 });
  const record = join(root, "codex-selection.json");
  const env = { LOCALAPPDATA: root, PATH: terminal };
  pathEqual(preferredWindowsCodex({ ...env, COTAL_CODEX_BIN: other }, "win32"), other);
  assert.equal(preferredWindowsCodex({ PATH: terminal }, "win32"), undefined);
  assert.equal(preferredWindowsCodex({ ...env, LOCALAPPDATA: join(root, "another-folder") }, "win32"), undefined);
  assert.equal(preferredWindowsCodex(env, "linux"), undefined);
  const stderr = process.stderr.write;
  let log = "";
  {
    const current = join(root, "packages", "standalone", "current");
    const previousRelease = join(dirname(current), "releases", "0.174.0-x86_64-pc-windows-msvc");
    const next = join(dirname(current), "releases", "0.175.0-x86_64-pc-windows-msvc");
    mkdirSync(previousRelease, { recursive: true });
    mkdirSync(next, { recursive: true });
    const previousExecutable = join(previousRelease, "codex.exe");
    writeFileSync(previousExecutable, "#!/bin/sh\necho 'codex-cli 0.174.0'\n", { mode: 0o700 });
    writeFileSync(join(next, "codex.exe"), "fixture; the selection reader must not execute it");
    rmSync(folder);
    symlinkSync(previousRelease, current, "junction");
    symlinkSync(current, folder, "junction");
    const journal = join(root, "codex-replacement.json");
    const created = Math.floor(lstatSync(folder).birthtimeMs);
    const managedRoot = realpathSync.native(dirname(current));
    const journalAt = (time: number) => writeSecretFileAtomic(journal, JSON.stringify({ folder, root: managedRoot, time: new Date(time).toISOString(), runId: "00000000-0000-4000-8000-000000000001" }));
    await delay(2_000);
    journalAt(Date.now());
    assert.equal(readCodexReplacementJournal(folder), undefined, "a junction that already existed when a journal was written cannot resume");
    assert.equal(existsSync(journal), false);
    journalAt(created - 30_010);
    assert.equal(readCodexReplacementJournal(folder), undefined, "a junction created after the replacement window cannot resume");
    assert.equal(existsSync(journal), false);
    journalAt(created - 1_000);
    const approvedRoot = readCodexReplacementJournal(folder);
    pathEqual(approvedRoot, managedRoot, "a junction created during the consented run can resume");
    const codexHome = process.env.CODEX_HOME;
    try {
      process.env.CODEX_HOME = terminal;
      assert.equal(codexReplacementIdentity(folder, approvedRoot!, { LOCALAPPDATA: root, CODEX_HOME: process.env.CODEX_HOME }, "win32")?.version, "0.174.0");
    } finally {
      if (codexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = codexHome;
    }
    rmSync(journal);
    writeSecretFileAtomic(journal, "invalid JSON");
    assert.equal(readCodexReplacementJournal(folder), undefined);
    assert.equal(existsSync(journal), false, "invalid journal is deleted");
    rmSync(folder);
    mkdirSync(folder);
    journalAt(Date.now() - 31_000);
    assert.equal(readCodexReplacementJournal(folder), undefined, "an expired journal is cleared even before a swap");
    assert.equal(existsSync(journal), false);
    rmdirSync(folder);
    symlinkSync(current, folder, "junction");
    const previousStat = statSync(previousExecutable, { bigint: true });
    const saved = { target: realpathSync.native(previousExecutable).toLowerCase(), identity: `${previousStat.dev}:${previousStat.ino}:${previousStat.size}:${previousStat.mtimeNs}`, executable, version: "0.174.0", verifiedAt: new Date().toISOString() };
    writeFileSync(record, JSON.stringify(saved), { mode: 0o600 });
    assert.equal(preferredWindowsCodex(env, "win32"), undefined, "a saved record without a managed root is ignored");
    writeFileSync(record, JSON.stringify({ ...saved, root: managedRoot }), { mode: 0o600 });
    const open = fs.openSync;
    let attempts = 0;
    fs.openSync = (...args) => {
      if (args[0] === record && ++attempts === 1) throw Object.assign(new Error("fixture sharing violation"), { code: "EBUSY" });
      return open(...args);
    };
    syncBuiltinESMExports();
    try {
      pathEqual(preferredWindowsCodex(env, "win32"), executable, "a transient record read error is retried");
      assert.equal(attempts, 2);
    } finally { fs.openSync = open; syncBuiltinESMExports(); }
    attempts = 0;
    fs.openSync = (...args) => {
      if (args[0] === record) {
        attempts++;
        throw Object.assign(new Error("fixture is a directory"), { code: "EISDIR" });
      }
      return open(...args);
    };
    syncBuiltinESMExports();
    try {
      assert.equal(preferredWindowsCodex(env, "win32"), undefined);
      assert.equal(attempts, 1, "a permanent record error is not retried");
    } finally { fs.openSync = open; syncBuiltinESMExports(); }
    const validLock = acquireLock(`${record}.lock`);
    try { pathEqual(preferredWindowsCodex(env, "win32"), executable, "a valid record needs no lock"); }
    finally { validLock.release(); }
    rmSync(current);
    const managedEnv = { ...env, CODEX_HOME: join(root, "agent-home") };
    const before = readFileSync(record, "utf8");
    assert.equal(preferredWindowsCodex(managedEnv, "win32"), undefined, "current is briefly missing");
    assert.equal(readFileSync(record, "utf8"), before, "a transient swap does not discard the record");
    symlinkSync(next, current, "junction");
    writeFileSync(`${record}.lock`, "interrupted lock");
    writeFileSync(`${record}.lock.reclaim`, "interrupted reclaim");
    try {
      pathEqual(preferredWindowsCodex(managedEnv, "win32"), executable, "an unreclaimable lock keeps the verified managed release");
      assert.equal(readFileSync(record, "utf8"), before, "an unreclaimable lock leaves the record alone");
    } finally {
      rmSync(`${record}.lock`);
      rmSync(`${record}.lock.reclaim`);
    }
    const held = acquireLock(`${record}.lock`);
    try {
      pathEqual(preferredWindowsCodex(managedEnv, "win32"), executable, "a contended read retains the managed selection");
      assert.equal(readFileSync(record, "utf8"), before, "a contended read cannot publish a new identity");
    } finally { held.release(); }
    log = "";
    process.stderr.write = (message) => { log += String(message); return true; };
    try {
      pathEqual(preferredWindowsCodex(managedEnv, "win32"), executable, "a newer managed release is reverified instead of dropped");
      const saved = JSON.parse(readFileSync(record, "utf8"));
      assert.equal(saved.version, "0.175.0");
      pathEqual(saved.executable, executable);
      assert.equal(saved.verifiedAt, JSON.parse(before).verifiedAt);
      assert.notEqual(saved.identity, JSON.parse(before).identity);
      assert.equal(log, "");
      rmSync(current);
      symlinkSync(release, current, "junction");
      assert.equal(preferredWindowsCodex(managedEnv, "win32"), undefined);
      assert.equal(existsSync(record), false);
      pathEqual(resolveOnPath("codex", env), other);
      assert.match(log, /dropped its Codex selection.*missing or changed/);
    } finally { process.stderr.write = stderr; }
  }
  console.log("Windows Codex selection: operator override and verified executable passed");
  console.log("Managed release: different CODEX_HOME, missing current, unreclaimable lock, contended read, unrelated target, and journal timing passed");
} finally {
  if (previous === undefined) delete process.env.COTAL_HOME;
  else process.env.COTAL_HOME = previous;
  rmSync(root, { force: true, recursive: true });
}
