import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { acquireLock, writeSecretFileAtomic } from "@cotal-ai/core";
import { preferredWindowsCodex, readCodexReplacementJournal } from "../src/codex-selection.js";
import { resolveOnPath } from "../src/bin-path.js";

const root = mkdtempSync(join(tmpdir(), "codex-selection-"));
const previous = process.env.COTAL_HOME;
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
  const file = statSync(executable, { bigint: true });
  const record = join(root, "codex-selection.json");
  writeFileSync(record, `${JSON.stringify({ target: realpathSync.native(executable).toLowerCase(), identity: `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}`, executable, version: "0.174.0", verifiedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
  const env = { LOCALAPPDATA: root, PATH: terminal };
  assert.equal(preferredWindowsCodex({ ...env, COTAL_CODEX_BIN: other }, "win32"), other);
  assert.equal(preferredWindowsCodex(env, "win32"), executable);
  assert.equal(preferredWindowsCodex({ PATH: terminal }, "win32"), undefined);
  assert.equal(preferredWindowsCodex({ ...env, LOCALAPPDATA: join(root, "another-folder") }, "win32"), undefined);
  assert.equal(existsSync(record), true);
  assert.equal(preferredWindowsCodex(env, "linux"), undefined);
  const lock = acquireLock(`${record}.lock`);
  try {
    assert.equal(preferredWindowsCodex(env, "win32"), executable, "a valid record needs no lock");
    writeFileSync(executable, "changed standalone executable");
    assert.equal(preferredWindowsCodex(env, "win32") ?? resolveOnPath("codex", env), other, "an invalid record falls back even when its lock is held");
    assert.equal(existsSync(record), true, "a contended read leaves the record alone");
  } finally { lock.release(); }
  const stderr = process.stderr.write;
  let log = "";
  process.stderr.write = (message) => { log += String(message); return true; };
  try { assert.equal(preferredWindowsCodex(env, "win32") ?? resolveOnPath("codex", env), other); }
  finally { process.stderr.write = stderr; }
  assert.equal(existsSync(record), true, "a changed legacy record is kept without inferring its root");
  assert.equal(log, "");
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
    const created = Math.floor(statSync(folder).birthtimeMs);
    const journalAt = (time: number) => writeSecretFileAtomic(journal, JSON.stringify({ folder, time: new Date(time).toISOString(), runId: "00000000-0000-4000-8000-000000000001" }));
    journalAt(created + 10_000);
    assert.equal(readCodexReplacementJournal(folder, 900_000), false, "a junction older than the journal cannot resume");
    assert.equal(existsSync(journal), false);
    journalAt(created - 900_010);
    assert.equal(readCodexReplacementJournal(folder, 900_000), false, "a junction created after the installer limit cannot resume");
    assert.equal(existsSync(journal), false);
    journalAt(created - 1_000);
    assert.equal(readCodexReplacementJournal(folder, 900_000), true, "a junction created during the consented run can resume");
    rmSync(journal);
    const previousStat = statSync(previousExecutable, { bigint: true });
    writeFileSync(record, JSON.stringify({ root: realpathSync.native(dirname(current)), target: realpathSync.native(previousExecutable).toLowerCase(), identity: `${previousStat.dev}:${previousStat.ino}:${previousStat.size}:${previousStat.mtimeNs}`, executable, version: "0.174.0", verifiedAt: new Date().toISOString() }), { mode: 0o600 });
    assert.equal(preferredWindowsCodex(env, "win32"), executable);
    rmSync(current);
    const managedEnv = { ...env, CODEX_HOME: join(root, "agent-home") };
    const before = readFileSync(record, "utf8");
    assert.equal(preferredWindowsCodex(managedEnv, "win32"), undefined, "current is briefly missing");
    assert.equal(readFileSync(record, "utf8"), before, "a transient swap does not discard the record");
    symlinkSync(next, current, "junction");
    writeFileSync(`${record}.lock`, "interrupted lock");
    writeFileSync(`${record}.lock.reclaim`, "interrupted reclaim");
    try {
      assert.equal(preferredWindowsCodex(managedEnv, "win32"), executable, "an unreclaimable lock keeps the verified managed release");
      assert.equal(readFileSync(record, "utf8"), before, "an unreclaimable lock leaves the record alone");
    } finally {
      rmSync(`${record}.lock`);
      rmSync(`${record}.lock.reclaim`);
    }
    const held = acquireLock(`${record}.lock`);
    try {
      assert.equal(preferredWindowsCodex(managedEnv, "win32"), executable, "a contended read retains the managed selection");
      assert.equal(readFileSync(record, "utf8"), before, "a contended read cannot publish a new identity");
    } finally { held.release(); }
    log = "";
    process.stderr.write = (message) => { log += String(message); return true; };
    try {
      assert.equal(preferredWindowsCodex(managedEnv, "win32"), executable, "a newer managed release is reverified instead of dropped");
      const saved = JSON.parse(readFileSync(record, "utf8"));
      assert.equal(saved.version, "0.175.0");
      assert.equal(saved.executable, executable);
      assert.notEqual(saved.identity, JSON.parse(before).identity);
      assert.equal(log, "");
      rmSync(current);
      symlinkSync(release, current, "junction");
      assert.equal(preferredWindowsCodex(managedEnv, "win32"), undefined);
      assert.equal(existsSync(record), false);
      assert.match(log, /dropped its Codex selection.*missing or changed/);
    } finally { process.stderr.write = stderr; }
  }
  console.log("Windows Codex selection: operator override, verified executable, and legacy record passed");
  console.log("Managed release: different CODEX_HOME, missing current, unreclaimable lock, contended read, unrelated target, and journal timing passed");
} finally {
  if (previous === undefined) delete process.env.COTAL_HOME;
  else process.env.COTAL_HOME = previous;
  rmSync(root, { force: true, recursive: true });
}
