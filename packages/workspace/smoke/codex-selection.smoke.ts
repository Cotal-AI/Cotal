import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLock } from "@cotal-ai/core";
import { preferredWindowsCodex } from "../src/codex-selection.js";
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
  const other = join(terminal, "codex");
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
  assert.equal(existsSync(record), false);
  assert.match(log, /dropped its Codex selection.*missing or changed/);
  console.log("Windows Codex selection: operator override, verified executable, and invalidation passed");
} finally {
  if (previous === undefined) delete process.env.COTAL_HOME;
  else process.env.COTAL_HOME = previous;
  rmSync(root, { force: true, recursive: true });
}
